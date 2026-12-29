/**
 * Swarm Studio normal conversation & live step tracking engine.
 *
 * Combines live Antigravity `ConversationService` metadata (when available in
 * env) with read-only, realpath-contained disk `transcript.jsonl` parsing so
 * users can track regular conversations, tool calls, thinking blocks, errors,
 * token usage, artifacts, and spawned subagents alongside Swarms.
 */
import { execFile } from 'node:child_process';
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import {
  brainPath,
  describeToolCall,
  findAppDataDirs,
  getSwarmRegistrySets,
  humanizeModel,
  isUiOnlySystemMessage,
  isValidId,
  okBrainFile,
  oneLine,
  safeReaddir,
  statOf,
  summarizeTranscript,
  thinkingHeading,
  transcriptPath,
  unquote,
  withinBrain,
} from './swarm_store.mjs';

const LS_LIST_TTL_MS = 2500;
const LS_GET_TTL_MS = 1500;
const DISK_SCAN_TTL_MS = 4000;
const DISK_ACTIVE_MAX_AGE_MS = 5 * 60 * 1000;
const HEAD_READ_BYTES = 12 * 1024;
const MAX_FULL_READ_BYTES = 12 * 1024 * 1024;
const LARGE_TAIL_BYTES = 2 * 1024 * 1024;
const RAW_TAIL_BYTES = 180 * 1024;
const STEP_TEXT_CAP = 4000;
const STEP_THINKING_CAP = 2500;
const META_TOOLS = new Set(['update_focus', 'update_steps']);
const ALLOWED_MODELS = new Set(['', 'flash_lite', 'flash', 'pro']);

const swarmMembersCache = new Map();
const projectMetaCache = new Map();

function decodeWorkspaceUri(uri) {
  if (!uri || typeof uri !== 'string') return '';
  let s = uri.trim();
  if (!s) return '';
  if (s.toLowerCase().startsWith('file:///')) {
    s = s.slice(8);
  } else if (s.toLowerCase().startsWith('file://')) {
    s = s.slice(7);
  }
  try {
    s = decodeURIComponent(s);
  } catch {
    // Keep partially decoded value if invalid escape sequence exists.
  }
  s = s.replace(/[\\/]+$/, '');
  return s;
}

function parseProjectFromMetadata(meta, projectId) {
  if (!projectId || projectId === 'outside-of-project') {
    return { name: 'General', workspacePath: '' };
  }
  const uri =
    (Array.isArray(meta?.workspaceUris) && meta.workspaceUris[0]) ||
    (Array.isArray(meta?.workspaces) && meta.workspaces[0]?.workspaceFolderAbsoluteUri) ||
    '';
  const wsPath = decodeWorkspaceUri(uri);
  if (wsPath) {
    const clean = wsPath.replace(/\\/g, '/');
    const name = basename(clean) || clean;
    return { name, workspacePath: wsPath };
  }
  const reported = Array.isArray(meta?.workspaces) && meta.workspaces[0]?.repository?.reportedName;
  return {
    name: reported || `Project ${projectId.slice(0, 8)}`,
    workspacePath: '',
  };
}

async function resolveOneProject(projectId, sampleConvId) {
  if (!projectId || projectId === 'outside-of-project') {
    return { name: 'General', workspacePath: '' };
  }
  if (projectMetaCache.has(projectId)) return projectMetaCache.get(projectId);
  if (!sampleConvId || !isValidId(sampleConvId)) {
    const fb = { name: `Project ${projectId.slice(0, 8)}`, workspacePath: '' };
    projectMetaCache.set(projectId, fb);
    return fb;
  }
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const file = exe || 'agentapi';
  const args = exe ? ['agentapi', 'get-conversation-metadata', sampleConvId] : ['get-conversation-metadata', sampleConvId];
  try {
    const { stdout } = await execFileAsync(file, args, {
      timeout: 2500,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    const parsed = JSON.parse(String(stdout || '{}'));
    const meta =
      parsed?.response?.conversationMetadata?.metadata ||
      parsed?.response?.conversation_metadata?.metadata ||
      null;
    const info = parseProjectFromMetadata(meta, projectId);
    projectMetaCache.set(projectId, info);
    return info;
  } catch {
    const fb = { name: `Project ${projectId.slice(0, 8)}`, workspacePath: '' };
    projectMetaCache.set(projectId, fb);
    return fb;
  }
}

async function resolveProjectNames(projectSamples) {
  const missing = [];
  for (const [pid, convId] of projectSamples.entries()) {
    if (!pid || pid === 'outside-of-project' || projectMetaCache.has(pid)) continue;
    missing.push([pid, convId]);
  }
  if (!missing.length) return;
  const concurrency = 5;
  for (let i = 0; i < missing.length; i += concurrency) {
    const batch = missing.slice(i, i + concurrency);
    await Promise.all(batch.map(([pid, cid]) => resolveOneProject(pid, cid)));
  }
}

function getCachedProjectInfo(projectId) {
  if (!projectId || projectId === 'outside-of-project') {
    return { name: 'General', workspacePath: '' };
  }
  return projectMetaCache.get(projectId) || { name: `Project ${projectId.slice(0, 8)}`, workspacePath: '' };
}

function resolveSessionStatus({ lsRunState = '', tr = null, now = Date.now() } = {}) {
  if (lsRunState === 'RUN_STATE_RUNNING' || lsRunState === 'RUN_STATE_CANCELLING') {
    return 'working';
  }
  const hasError = Boolean(tr?.last && (tr.last.type === 'ERROR_MESSAGE' || tr.last.status === 'ERROR'));
  if (lsRunState === 'RUN_STATE_IDLE') {
    return hasError ? 'error' : 'waiting';
  }
  // Disk-only fallback (no authoritative runState from ConversationService)
  if (tr && tr.key !== 'none') {
    if (tr.background === true) return 'working';
    if (!tr.idle && tr.mtime > 0 && now - tr.mtime <= DISK_ACTIVE_MAX_AGE_MS) {
      return 'working';
    }
  }
  return hasError ? 'error' : 'waiting';
}

function readLiveSwarmWorkers(appData, convId, now = Date.now()) {
  const membersPath = brainPath(appData, convId, '.system_generated', 'swarm', 'members.json');
  if (!membersPath || !okBrainFile(appData, membersPath)) return [];
  const st = statOf(membersPath);
  if (st.size <= 0) return [];
  const key = `${st.mtime}:${st.size}:${st.ino}`;
  let roster = swarmMembersCache.get(membersPath);
  if (!roster || roster.key !== key) {
    try {
      const parsed = JSON.parse(readFileSync(membersPath, 'utf-8'));
      const rawMembers = parsed && typeof parsed.members === 'object' ? parsed.members : {};
      const entries = Object.entries(rawMembers)
        .filter(([, m]) => m && typeof m === 'object' && !m.killed && m.conversation_id && m.conversation_id !== convId)
        .map(([name, m]) => ({
          name,
          role: m.role || 'worker',
          conversation_id: String(m.conversation_id),
          model: typeof m.model === 'string' ? m.model : '',
          task: typeof m.task === 'string' ? m.task : '',
        }));
      roster = { key, entries };
      lruSet(swarmMembersCache, membersPath, roster, 64);
    } catch {
      return [];
    }
  }

  const workers = roster.entries.map((entry) => {
    const wTr = summarizeTranscript(appData, entry.conversation_id, false);
    const status = resolveSessionStatus({ tr: wTr, now });
    return {
      id: entry.conversation_id,
      role: entry.name,
      typeName: entry.role,
      kind: 'swarm-worker',
      status,
      steps: wTr.steps || 0,
      activity: wTr.activity || oneLine(entry.task || '', 90),
      modelLabel: humanizeModel(entry.model || ''),
      updatedAt: wTr.mtime || 0,
    };
  });

  workers.sort((a, b) => {
    const ar = a.status === 'working' ? 0 : a.status === 'error' ? 1 : 2;
    const br = b.status === 'working' ? 0 : b.status === 'error' ? 1 : 2;
    if (ar !== br) return ar - br;
    return b.updatedAt - a.updatedAt;
  });
  return workers;
}

const USER_REQ_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const SUBAGENT_ID_RE = /"conversationId"\s*:\s*"([0-9a-f-]{8,})"/i;
const EXIT_CODE_RE = /Command exited with code (-?\d+)/i;

function lruSet(map, key, val, limit) {
  map.delete(key);
  map.set(key, val);
  if (map.size > limit) map.delete(map.keys().next().value);
}

// ---------------------------------------------------------------------------
// Optional Antigravity ConversationService client (graceful disk fallback)
// ---------------------------------------------------------------------------

let lsListCache = { at: 0, connected: false, map: new Map() };
const lsGetCache = new Map();

async function lsPost(method, body, timeoutMs = 1200) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !token) return null;
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': token,
      },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchLsConversations() {
  const now = Date.now();
  if (now - lsListCache.at < LS_LIST_TTL_MS && lsListCache.at > 0) return lsListCache;
  const data = await lsPost('ListConversations', { pageSize: 100, includeArchived: false });
  if (!data || !Array.isArray(data.conversations)) {
    lsListCache = { at: now, connected: false, map: new Map() };
    return lsListCache;
  }
  const map = new Map();
  for (const conv of data.conversations) {
    if (conv?.id && isValidId(conv.id)) map.set(conv.id, conv);
  }
  lsListCache = { at: now, connected: true, map };
  return lsListCache;
}

async function fetchLsConversation(convId) {
  if (!convId || !isValidId(convId)) return null;
  const now = Date.now();
  const hit = lsGetCache.get(convId);
  if (hit && now - hit.at < LS_GET_TTL_MS) return hit.data;
  const data = await lsPost('GetConversation', { conversationId: convId });
  const conv = data?.conversation || (data?.id ? data : null);
  lruSet(lsGetCache, convId, { at: now, data: conv }, 128);
  return conv;
}

// ---------------------------------------------------------------------------
// Disk conversation scanner & head-title extractor
// ---------------------------------------------------------------------------

let diskScanCache = { at: 0, list: [] };
const sessionHeadCache = new Map();
const sessionTranscriptCache = new Map();

function scanTranscriptDirs() {
  const now = Date.now();
  if (now - diskScanCache.at < DISK_SCAN_TTL_MS && diskScanCache.at > 0) return diskScanCache.list;
  const seen = new Set();
  const list = [];
  for (const appData of findAppDataDirs()) {
    const brainRoot = join(appData, 'brain');
    for (const entry of safeReaddir(brainRoot)) {
      if (entry.startsWith('.') || entry === 'tempmediaStorage' || seen.has(entry) || !isValidId(entry)) continue;
      const trPath = transcriptPath(appData, entry);
      if (!okBrainFile(appData, trPath)) continue;
      const st = statOf(trPath);
      if (st.size <= 0) continue;
      seen.add(entry);
      list.push({ appData, id: entry, mtime: st.mtime, size: st.size, ino: st.ino });
    }
  }
  list.sort((a, b) => b.mtime - a.mtime);
  diskScanCache = { at: now, list };
  return list;
}

function locateConversationAppData(convId) {
  if (!convId || !isValidId(convId)) return null;
  for (const appData of findAppDataDirs()) {
    const trPath = transcriptPath(appData, convId);
    if (okBrainFile(appData, trPath)) {
      return { appData, trPath, st: statOf(trPath) };
    }
  }
  return null;
}

function stripUserRequestWrapper(raw) {
  const text = String(raw || '');
  const m = USER_REQ_RE.exec(text);
  if (m && m[1]) return m[1].trim();
  // Strip trailing <ADDITIONAL_METADATA> blocks if present without wrapper
  const metaIdx = text.indexOf('<ADDITIONAL_METADATA>');
  const cleaned = metaIdx >= 0 ? text.slice(0, metaIdx) : text;
  return cleaned.trim();
}

function readSessionHead(appData, convId, st) {
  const trPath = transcriptPath(appData, convId);
  if (!okBrainFile(appData, trPath) || st.size <= 0) {
    return { title: '', firstModel: '', createdAt: 0, hasUserInput: false };
  }
  const key = `${st.mtime}:${st.size}:${st.ino}`;
  const hit = sessionHeadCache.get(trPath);
  if (hit && hit.key === key) {
    lruSet(sessionHeadCache, trPath, hit, 512);
    return hit;
  }
  let raw = '';
  const len = Math.min(st.size, HEAD_READ_BYTES);
  const fd = openSync(trPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = readSync(fd, buf, 0, len, 0);
    raw = buf.subarray(0, bytesRead).toString('utf-8');
  } catch {
    return { title: '', firstModel: '', createdAt: 0, hasUserInput: false };
  } finally {
    closeSync(fd);
  }
  let title = '';
  let firstModel = '';
  let createdAt = 0;
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (!createdAt && step.created_at) {
      createdAt = Date.parse(step.created_at) || 0;
    }
    if (!title && step.type === 'USER_INPUT' && step.content) {
      title = oneLine(stripUserRequestWrapper(step.content), 96);
    }
    if (!firstModel && typeof step.model === 'string' && step.model) {
      firstModel = step.model;
    }
    if (title && firstModel && createdAt) break;
  }
  const entry = { key, title, firstModel, createdAt, hasUserInput: Boolean(title) };
  lruSet(sessionHeadCache, trPath, entry, 512);
  return entry;
}

// ---------------------------------------------------------------------------
// Listing sessions (merged ConversationService + disk transcripts)
// ---------------------------------------------------------------------------

export async function listSessions({
  currentConvId = '',
  includeSwarms = true,
  includeSubagents = false,
  limit = 80,
} = {}) {
  const safeLimit = Math.max(10, Math.min(200, Number(limit) || 80));
  const [lsRes, diskList] = await Promise.all([
    fetchLsConversations(),
    Promise.resolve(scanTranscriptDirs()),
  ]);
  const { swarmIds, workerConvIds } = getSwarmRegistrySets();
  const diskMap = new Map(diskList.map((d) => [d.id, d]));

  const candidateIds = new Set();
  for (const id of lsRes.map.keys()) candidateIds.add(id);
  if (currentConvId && isValidId(currentConvId)) candidateIds.add(currentConvId);
  for (const d of diskList) {
    if (candidateIds.size >= safeLimit * 2) break;
    candidateIds.add(d.id);
  }

  const prelim = [];
  for (const id of candidateIds) {
    const lsMeta = lsRes.map.get(id) || null;
    const disk = diskMap.get(id) || null;
    if (!lsMeta && !disk) continue;

    const isSwarm = swarmIds.has(id);
    const isSwarmWorker = !isSwarm && workerConvIds.has(id);
    const parentId = lsMeta?.metadata?.parentConversationId || '';
    const isSubagent = Boolean(parentId) || isSwarmWorker;

    if (!includeSwarms && (isSwarm || isSwarmWorker)) continue;
    if (!includeSubagents && isSubagent && id !== currentConvId) continue;
    // When ConversationService is connected, exclude unindexed disk-only transcripts
    // (child subagents / deleted / archived chats) from the top-level list.
    if (lsRes.connected && !includeSubagents && !lsMeta && id !== currentConvId && !(includeSwarms && isSwarm)) {
      continue;
    }

    const lsUpd = lsMeta?.state?.updateTime ? Date.parse(lsMeta.state.updateTime) || 0 : 0;
    const updatedAt = Math.max(lsUpd, disk?.mtime || 0);
    prelim.push({ id, lsMeta, disk, isSwarm, isSwarmWorker, isSubagent, parentId, updatedAt });
  }

  prelim.sort((a, b) => {
    const aCur = a.id === currentConvId;
    const bCur = b.id === currentConvId;
    if (aCur !== bCur) return aCur ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });

  const now = Date.now();
  const projectSamples = new Map();
  const sessions = [];
  let running = 0;
  let idle = 0;
  let error = 0;

  for (const item of prelim) {
    if (sessions.length >= safeLimit) break;
    const { id, lsMeta, disk, isSwarm, isSwarmWorker, isSubagent, parentId, updatedAt } = item;
    const head = disk
      ? readSessionHead(disk.appData, id, disk)
      : { title: '', firstModel: '', createdAt: 0, hasUserInput: false };

    // Disk-only fallback: filter out child subagents that have no USER_INPUT entry
    if (!lsRes.connected && !includeSubagents && !head.hasUserInput && id !== currentConvId) {
      continue;
    }

    const tr = disk ? summarizeTranscript(disk.appData, id, false) : null;
    const lsRunState = lsMeta?.state?.runState || '';
    let status = resolveSessionStatus({ lsRunState, tr, now });
    let activity = tr?.activity || '';
    let activityKind = tr?.activityKind || '';
    let effUpdatedAt = updatedAt;
    let activeWorkersCount = 0;
    let liveWorkersCount = 0;

    if (isSwarm && disk) {
      const liveWorkers = readLiveSwarmWorkers(disk.appData, id, now);
      liveWorkersCount = liveWorkers.length;
      const activeWorkers = liveWorkers.filter((w) => w.status === 'working');
      activeWorkersCount = activeWorkers.length;
      if (activeWorkers.length > 0) {
        status = 'working';
        effUpdatedAt = Math.max(effUpdatedAt, ...activeWorkers.map((w) => w.updatedAt || 0));
        if (!activity || META_TOOLS.has(activity)) {
          activity = `@${activeWorkers[0].role}: ${activeWorkers[0].activity || 'Working…'}`;
          activityKind = 'worker';
        }
      }
    }

    if (status === 'working') running++;
    else if (status === 'error') error++;
    else idle++;

    const projectId = lsMeta?.metadata?.projectId || 'outside-of-project';
    if (projectId !== 'outside-of-project' && !projectSamples.has(projectId)) {
      projectSamples.set(projectId, id);
    }

    const title =
      lsMeta?.annotations?.title ||
      oneLine(lsMeta?.state?.summary || '', 84) ||
      head.title ||
      `Conversation ${id.slice(0, 8)}`;

    const summary = oneLine(lsMeta?.state?.summary || head.title || '', 120);
    const modelLabel = humanizeModel(head.firstModel || '');

    sessions.push({
      id,
      projectId,
      projectName: '',
      workspacePath: '',
      title,
      summary: summary !== title ? summary : '',
      status,
      runState: lsRunState,
      steps: tr?.steps || 0,
      activity,
      activityKind,
      activeWorkersCount,
      liveWorkersCount,
      modelLabel,
      pinned: Boolean(lsMeta?.annotations?.pinned),
      starred: Boolean(lsMeta?.annotations?.starred),
      tags: Array.isArray(lsMeta?.annotations?.tags) ? lsMeta.annotations.tags : [],
      isCurrent: id === currentConvId,
      isSwarm,
      isSwarmWorker,
      isSubagent,
      parentId,
      createdAt: lsMeta?.metadata?.createTime ? Date.parse(lsMeta.metadata.createTime) || head.createdAt : head.createdAt,
      updatedAt: effUpdatedAt,
      transcriptBytes: disk?.size || 0,
    });
  }

  await resolveProjectNames(projectSamples);

  const projectMap = new Map();
  for (const s of sessions) {
    const info = getCachedProjectInfo(s.projectId);
    s.projectName = info.name;
    s.workspacePath = info.workspacePath;
    let p = projectMap.get(s.projectId);
    if (!p) {
      p = {
        id: s.projectId,
        name: info.name,
        workspacePath: info.workspacePath,
        count: 0,
        runningCount: 0,
        latestUpdatedAt: 0,
      };
      projectMap.set(s.projectId, p);
    }
    p.count++;
    if (s.status === 'working') p.runningCount++;
    if (s.updatedAt > p.latestUpdatedAt) p.latestUpdatedAt = s.updatedAt;
  }

  const projects = [...projectMap.values()].sort((a, b) => {
    const aRun = a.runningCount > 0;
    const bRun = b.runningCount > 0;
    if (aRun !== bRun) return aRun ? -1 : 1;
    const aGen = a.id === 'outside-of-project';
    const bGen = b.id === 'outside-of-project';
    if (aGen !== bGen) return aGen ? 1 : -1;
    return b.latestUpdatedAt - a.latestUpdatedAt;
  });

  sessions.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    const aRun = a.status === 'working';
    const bRun = b.status === 'working';
    if (aRun !== bRun) return aRun ? -1 : 1;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });

  return {
    currentConvId,
    lsConnected: lsRes.connected,
    counts: { running, idle, error, total: sessions.length },
    projects,
    sessions,
  };
}

// ---------------------------------------------------------------------------
// Detailed transcript step parser
// ---------------------------------------------------------------------------

function clipText(raw, cap) {
  const s = String(raw ?? '');
  if (s.length <= cap) return s;
  return `${s.slice(0, cap)}\n… [truncated ${s.length - cap} chars]`;
}

function listSessionArtifacts(appData, convId) {
  const dir = brainPath(appData, convId);
  if (!dir || !withinBrain(appData, dir)) return [];
  const skip = new Set(['.system_generated', '.user_uploaded', 'browser_sandbox', 'scratch', 'tempmediaStorage']);
  const out = [];
  for (const name of safeReaddir(dir)) {
    if (name.startsWith('.') || name.endsWith('.metadata.json') || skip.has(name)) continue;
    const full = join(dir, name);
    try {
      const s = statSync(full);
      if (!s.isFile()) continue;
      out.push({ name, size: s.size, mtime: Math.floor(s.mtimeMs) });
    } catch {
      // Ignore unreadable entries.
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out.slice(0, 20);
}

function parseSessionTranscript(appData, convId, st) {
  const trPath = transcriptPath(appData, convId);
  const key = `${st.mtime}:${st.size}:${st.ino}`;
  const hit = sessionTranscriptCache.get(trPath);
  if (hit && hit.key === key) {
    lruSet(sessionTranscriptCache, trPath, hit, 24);
    return hit;
  }

  let raw = '';
  let truncatedHead = false;
  if (st.size <= MAX_FULL_READ_BYTES) {
    raw = readFileSync(trPath, 'utf-8');
  } else {
    truncatedHead = true;
    const start = Math.max(0, st.size - LARGE_TAIL_BYTES);
    const len = st.size - start;
    const fd = openSync(trPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = readSync(fd, buf, 0, len, start);
      raw = buf.subarray(0, bytesRead).toString('utf-8');
      const nl = raw.indexOf('\n');
      if (nl >= 0) raw = raw.slice(nl + 1);
    } finally {
      closeSync(fd);
    }
  }

  const lines = raw.split(/\r?\n/);
  const steps = [];
  const toolFreq = new Map();
  const modelsSeen = new Set();
  const subagentMap = new Map();

  let plannerCalls = [];
  let plannerIndex = NaN;
  let plannerResults = 0;

  let userTurns = 0;
  let plannerTurns = 0;
  let totalToolCalls = 0;
  let errorCount = 0;
  let checkpointCount = 0;
  let tokInput = 0;
  let tokCache = 0;
  let tokOutput = 0;
  let latestModel = '';
  let startedAt = 0;
  let updatedAt = st.mtime || 0;
  let maxStepIndex = 0;
  let prevTs = 0;
  let fallbackTitle = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (!step || typeof step !== 'object') continue;
    if (isUiOnlySystemMessage(step)) continue;

    const stepIndex = Number.isFinite(step.step_index) ? Math.floor(step.step_index) : i;
    if (stepIndex > maxStepIndex) maxStepIndex = stepIndex;
    const ts = step.created_at ? Date.parse(step.created_at) || 0 : 0;
    if (ts > 0) {
      if (!startedAt) startedAt = ts;
      if (ts > updatedAt) updatedAt = ts;
    }
    const durationMs = ts > 0 && prevTs > 0 && ts >= prevTs ? ts - prevTs : 0;
    if (ts > 0) prevTs = ts;

    const modelRaw = typeof step.model === 'string' && step.model ? step.model : '';
    if (modelRaw) {
      latestModel = modelRaw;
      modelsSeen.add(humanizeModel(modelRaw));
    }

    const inTok = Number(step.input_tokens) || 0;
    const cacheTok = Number(step.cache_read_tokens) || 0;
    const outTok = Number(step.output_tokens) || 0;
    tokInput += inTok;
    tokCache += cacheTok;
    tokOutput += outTok;
    const tokens = inTok || cacheTok || outTok ? { input: inTok, cacheRead: cacheTok, output: outTok } : null;

    const status = String(step.status || 'DONE');
    const type = String(step.type || 'UNKNOWN');
    const error = typeof step.error === 'string' && step.error ? clipText(step.error, 800) : '';
    if (type === 'ERROR_MESSAGE' || status === 'ERROR') errorCount++;

    if (type === 'USER_INPUT') {
      userTurns++;
      const clean = stripUserRequestWrapper(step.content || '');
      if (!fallbackTitle && clean) fallbackTitle = oneLine(clean, 96);
      steps.push({
        index: stepIndex,
        type,
        category: 'user',
        status,
        ts,
        durationMs: 0,
        model: '',
        tokens: null,
        thinking: '',
        thinkingTitle: '',
        text: clipText(clean, STEP_TEXT_CAP),
        toolName: '',
        toolSummary: '',
        exitCode: null,
        toolCalls: [],
        subagentId: '',
        subagentRole: '',
        error,
      });
    } else if (type === 'PLANNER_RESPONSE') {
      plannerTurns++;
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      plannerCalls = calls;
      plannerIndex = stepIndex;
      plannerResults = 0;

      const callBadges = [];
      for (const tc of calls) {
        const name = tc?.name || '';
        if (!name) continue;
        totalToolCalls++;
        toolFreq.set(name, (toolFreq.get(name) || 0) + 1);
        const summary = describeToolCall(tc);
        const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
        callBadges.push({
          name,
          summary: summary && summary !== name ? summary : '',
          role: name === 'invoke_subagent' ? unquote(args.Role) : '',
        });
      }

      const thinking = typeof step.thinking === 'string' ? clipText(step.thinking.trim(), STEP_THINKING_CAP) : '';
      const thinkTitle = thinkingHeading(step.thinking || '');
      const text = typeof step.content === 'string' ? clipText(step.content.trim(), STEP_TEXT_CAP) : '';

      steps.push({
        index: stepIndex,
        type,
        category: error || status === 'ERROR' ? 'error' : 'model',
        status,
        ts,
        durationMs,
        model: modelRaw ? humanizeModel(modelRaw) : '',
        tokens,
        thinking,
        thinkingTitle: thinkTitle,
        text,
        toolName: '',
        toolSummary: '',
        exitCode: null,
        toolCalls: callBadges,
        subagentId: '',
        subagentRole: '',
        error,
      });
    } else if (type === 'GENERIC') {
      const byIndex = Number.isInteger(stepIndex) && Number.isInteger(plannerIndex);
      const callIdx = byIndex ? stepIndex - plannerIndex - 1 : plannerResults;
      const call = callIdx >= 0 && callIdx < plannerCalls.length ? plannerCalls[callIdx] : null;
      plannerResults++;

      const toolName = call?.name || '';
      const toolSummary = call ? describeToolCall(call) : '';
      const content = typeof step.content === 'string' ? step.content : '';
      const exitMatch = EXIT_CODE_RE.exec(content);
      const exitCode = Number.isFinite(step.exit_code)
        ? step.exit_code
        : exitMatch
        ? Number(exitMatch[1])
        : null;

      let subagentId = '';
      let subagentRole = '';
      if (toolName === 'invoke_subagent') {
        const sidMatch = SUBAGENT_ID_RE.exec(content);
        if (sidMatch) {
          subagentId = sidMatch[1];
          const args = call?.args && typeof call.args === 'object' ? call.args : {};
          subagentRole = unquote(args.Role) || unquote(args.TypeName) || 'Subagent';
          subagentMap.set(subagentId, {
            id: subagentId,
            role: subagentRole,
            typeName: unquote(args.TypeName) || '',
            spawnedAt: ts,
            spawnStep: stepIndex,
          });
        }
      }

      const isErr = status === 'ERROR' || (exitCode !== null && exitCode !== 0);
      if (isErr && status !== 'ERROR') errorCount++;

      steps.push({
        index: stepIndex,
        type,
        category: isErr ? 'error' : 'tool',
        status,
        ts,
        durationMs,
        model: '',
        tokens: null,
        thinking: '',
        thinkingTitle: '',
        text: clipText(content, STEP_TEXT_CAP),
        toolName,
        toolSummary,
        isMetaTool: !isErr && META_TOOLS.has(toolName),
        exitCode,
        toolCalls: [],
        subagentId,
        subagentRole,
        error,
      });
    } else if (type === 'CHECKPOINT') {
      checkpointCount++;
      steps.push({
        index: stepIndex,
        type,
        category: 'checkpoint',
        status,
        ts,
        durationMs: 0,
        model: '',
        tokens: null,
        thinking: '',
        thinkingTitle: '',
        text: clipText(typeof step.content === 'string' ? step.content : 'Context checkpoint created', 1200),
        toolName: '',
        toolSummary: 'Context checkpoint',
        exitCode: null,
        toolCalls: [],
        subagentId: '',
        subagentRole: '',
        error,
      });
    } else if (type === 'ERROR_MESSAGE') {
      steps.push({
        index: stepIndex,
        type,
        category: 'error',
        status: status || 'ERROR',
        ts,
        durationMs,
        model: modelRaw ? humanizeModel(modelRaw) : '',
        tokens: null,
        thinking: '',
        thinkingTitle: '',
        text: clipText(typeof step.content === 'string' ? step.content : error || 'Error', STEP_TEXT_CAP),
        toolName: '',
        toolSummary: '',
        exitCode: null,
        toolCalls: [],
        subagentId: '',
        subagentRole: '',
        error,
      });
    } else {
      const content = typeof step.content === 'string' ? step.content.trim() : '';
      if (!content && !error) continue;
      steps.push({
        index: stepIndex,
        type,
        category: 'system',
        status,
        ts,
        durationMs,
        model: '',
        tokens: null,
        thinking: '',
        thinkingTitle: '',
        text: clipText(content, 2000),
        toolName: '',
        toolSummary: '',
        exitCode: null,
        toolCalls: [],
        subagentId: '',
        subagentRole: '',
        error,
      });
    }
  }

  const toolBreakdown = [...toolFreq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, count]) => ({ name, count }));

  const entry = {
    key,
    fallbackTitle,
    truncatedHead,
    steps,
    subagentMeta: [...subagentMap.values()],
    stats: {
      totalSteps: Math.max(steps.length, maxStepIndex + 1),
      parsedSteps: steps.length,
      userTurns,
      plannerTurns,
      toolCalls: totalToolCalls,
      errorCount,
      checkpointCount,
      tokens: {
        input: tokInput,
        cacheRead: tokCache,
        output: tokOutput,
        total: tokInput + tokOutput,
      },
      latestModel: latestModel ? humanizeModel(latestModel) : '',
      models: [...modelsSeen].slice(0, 6),
      startedAt,
      updatedAt,
      toolBreakdown,
    },
  };
  lruSet(sessionTranscriptCache, trPath, entry, 24);
  return entry;
}

export async function getSessionSnapshot(convId, {
  tail = 120,
  before = 0,
  etag = '',
  currentConvId = '',
} = {}) {
  const safeId = String(convId || '').trim();
  if (!safeId || !isValidId(safeId)) return null;

  const loc = locateConversationAppData(safeId);
  if (!loc || loc.st.size <= 0) return null;

  const { appData, st } = loc;
  const now = Date.now();
  const lsConv = await fetchLsConversation(safeId);
  const lsRunState = lsConv?.state?.runState || '';
  const liveWorkers = readLiveSwarmWorkers(appData, safeId, now);
  const workersSig = liveWorkers.map((w) => `${w.role}:${w.status}:${w.updatedAt}`).join(',');
  const safeTail = Math.max(20, Math.min(400, Number(tail) || 120));
  const safeBefore = Math.max(0, Number(before) || 0);
  const nextEtag = `${st.mtime}:${st.size}:${st.ino}:${lsRunState}:${workersSig}:${safeTail}:${safeBefore}`;

  if (etag && etag === nextEtag) {
    return { unchanged: true, etag: nextEtag };
  }

  const parsed = parseSessionTranscript(appData, safeId, st);
  const tr = summarizeTranscript(appData, safeId, false);
  const { swarmIds } = getSwarmRegistrySets();

  const totalVisible = parsed.steps.length;
  const end = safeBefore > 0 ? Math.min(totalVisible, safeBefore) : totalVisible;
  const start = Math.max(0, end - safeTail);
  const slice = parsed.steps.slice(start, end);

  const histSubs = parsed.subagentMeta.map((sub) => {
    const subTr = summarizeTranscript(appData, sub.id, false);
    const stName = resolveSessionStatus({ tr: subTr, now });
    return {
      ...sub,
      kind: 'subagent',
      status: stName,
      steps: subTr.steps || 0,
      activity: subTr.activity || '',
      updatedAt: subTr.mtime || sub.spawnedAt || 0,
    };
  });

  // Merge live swarm workers (first, active-sorted) with historical invoke_subagent items
  const seenSub = new Set();
  const subagents = [];
  for (const w of [...liveWorkers, ...histSubs]) {
    if (!w?.id || seenSub.has(w.id)) continue;
    seenSub.add(w.id);
    subagents.push(w);
  }
  subagents.sort((a, b) => {
    const ar = a.status === 'working' ? 0 : a.status === 'error' ? 1 : 2;
    const br = b.status === 'working' ? 0 : b.status === 'error' ? 1 : 2;
    if (ar !== br) return ar - br;
    const ak = a.kind === 'swarm-worker' ? 0 : 1;
    const bk = b.kind === 'swarm-worker' ? 0 : 1;
    if (ak !== bk) return ak - bk;
    return b.updatedAt - a.updatedAt;
  });

  let status = resolveSessionStatus({ lsRunState, tr, now });
  let activity = tr.activity || '';
  let activityKind = tr.activityKind || '';
  let activeWorkerName = '';
  const activeSub = subagents.find((s) => s.status === 'working');
  if (activeSub && status !== 'working') {
    status = 'working';
    activeWorkerName = activeSub.role;
    if (!activity || META_TOOLS.has(activity)) {
      activity = `@${activeSub.role}: ${activeSub.activity || 'Working…'}`;
      activityKind = 'worker';
    }
  }

  const projectId = lsConv?.metadata?.projectId || 'outside-of-project';
  if (projectId !== 'outside-of-project' && !projectMetaCache.has(projectId)) {
    await resolveOneProject(projectId, safeId);
  }
  const projectInfo = getCachedProjectInfo(projectId);

  const title =
    lsConv?.annotations?.title ||
    oneLine(lsConv?.state?.summary || '', 84) ||
    parsed.fallbackTitle ||
    `Conversation ${safeId.slice(0, 8)}`;

  return {
    sessionId: safeId,
    projectId,
    projectName: projectInfo.name,
    workspacePath: projectInfo.workspacePath,
    title,
    summary: oneLine(lsConv?.state?.summary || '', 160),
    isCurrent: safeId === currentConvId,
    isSwarm: swarmIds.has(safeId),
    parentConversationId: lsConv?.metadata?.parentConversationId || '',
    pinned: Boolean(lsConv?.annotations?.pinned),
    starred: Boolean(lsConv?.annotations?.starred),
    tags: Array.isArray(lsConv?.annotations?.tags) ? lsConv.annotations.tags : [],
    status,
    runState: lsRunState,
    activity,
    activityKind,
    activeWorkerName,
    stats: parsed.stats,
    subagents,
    artifacts: listSessionArtifacts(appData, safeId),
    truncatedHead: parsed.truncatedHead,
    offset: start,
    before: end,
    totalVisibleSteps: totalVisible,
    steps: slice,
    etag: nextEtag,
    updatedAt: Math.max(
      st.mtime || 0,
      lsConv?.state?.updateTime ? Date.parse(lsConv.state.updateTime) || 0 : 0,
      activeSub?.updatedAt || 0
    ),
  };
}

export function getSessionRaw(convId) {
  const safeId = String(convId || '').trim();
  if (!safeId || !isValidId(safeId)) return null;
  const loc = locateConversationAppData(safeId);
  if (!loc || loc.st.size < 0) return null;

  const { trPath, st } = loc;
  const totalBytes = Math.max(0, st.size);
  let transcriptTail = '';
  let truncated = false;
  if (st.size > 0) {
    const len = Math.min(st.size, RAW_TAIL_BYTES);
    const start = Math.max(0, st.size - len);
    truncated = start > 0;
    const fd = openSync(trPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = readSync(fd, buf, 0, len, start);
      let text = buf.subarray(0, bytesRead).toString('utf-8');
      if (truncated) {
        const nl = text.indexOf('\n');
        if (nl >= 0) text = text.slice(nl + 1);
      }
      transcriptTail = text;
    } finally {
      closeSync(fd);
    }
  }
  return { sessionId: safeId, transcriptTail, totalBytes, truncated };
}

export async function createSession({
  projectId = '',
  title = '',
  model = '',
  prompt = '',
} = {}) {
  const cleanModel = String(model || '').trim();
  if (!ALLOWED_MODELS.has(cleanModel)) {
    return { ok: false, status: 400, error: 'Unsupported model selection.' };
  }
  const cleanProj = String(projectId || '').trim();
  if (cleanProj && cleanProj !== 'outside-of-project' && !isValidId(cleanProj)) {
    return { ok: false, status: 400, error: 'Invalid projectId.' };
  }
  const cleanTitle = String(title || '').trim().slice(0, 160);
  const cleanPrompt = String(prompt || '').trim().slice(0, 12000);

  const payload = {};
  if (cleanProj && cleanProj !== 'outside-of-project') payload.projectId = cleanProj;
  if (cleanTitle) payload.title = cleanTitle;
  if (cleanModel) payload.model = cleanModel;
  if (cleanPrompt) payload.prompt = [{ text: cleanPrompt }];

  const res = await lsPost('CreateConversation', payload, 5000);
  if (!res) {
    return { ok: false, status: 503, error: 'Could not reach Antigravity ConversationService.' };
  }
  lsListCache.at = 0;
  diskScanCache.at = 0;
  const conversation = res.conversation || res;
  return { ok: true, status: 200, conversation };
}
