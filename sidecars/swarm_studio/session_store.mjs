/**
 * Swarm Studio normal conversation, `/btw` side-question & live step tracking engine.
 *
 * Combines live Antigravity `ConversationService` metadata (when available in
 * env) with read-only, realpath-contained disk `transcript.jsonl` parsing so
 * users can track regular conversations, `/btw` side questions, live swarm
 * workers, subagents, background task logs, artifacts, tool arguments, thinking
 * blocks, errors, and token usage — both inside Antigravity and in standalone
 * Web App mode.
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import { promisify } from 'node:util';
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
  parseChecklistSteps,
  safeReaddir,
  statOf,
  summarizeChecklist,
  summarizeTranscript,
  thinkingHeading,
  transcriptPath,
  unquote,
  withinBrain,
} from './swarm_store.mjs';

const execFileAsync = promisify(execFile);

const LS_LIST_TTL_MS = 2500;
const LS_GET_TTL_MS = 1500;
const DISK_SCAN_TTL_MS = 4000;
const DISK_ACTIVE_MAX_AGE_MS = 5 * 60 * 1000;
const HEAD_READ_BYTES = 12 * 1024;
const MAX_FULL_READ_BYTES = 12 * 1024 * 1024;
const LARGE_TAIL_BYTES = 2 * 1024 * 1024;
const RAW_TAIL_BYTES = 180 * 1024;
const TASK_LOG_MAX_BYTES = 120 * 1024;
const ARTIFACT_TEXT_MAX_BYTES = 512 * 1024;
const ARTIFACT_IMG_MAX_BYTES = 8 * 1024 * 1024;
const STEP_TEXT_CAP = 4000;
const STEP_THINKING_CAP = 2500;
const META_TOOLS = new Set(['update_focus', 'update_steps']);

function finalizeChecklistObj(cl) {
  if (!cl || !Array.isArray(cl.items) || !cl.items.length) return cl;
  let done = 0;
  let inProgress = 0;
  let pending = 0;
  let failed = 0;
  for (const it of cl.items) {
    const st = String(it?.status || 'pending');
    if (st === 'done') done++;
    else if (st === 'in_progress') inProgress++;
    else if (st === 'failed') failed++;
    else if (st !== 'skipped') pending++;
  }
  if (inProgress > 0 && pending === 0 && failed === 0) {
    return {
      ...cl,
      items: cl.items.map((it) => (it?.status === 'in_progress' ? { ...it, status: 'done' } : it)),
      done: done + inProgress,
      inProgress: 0,
      currentTitle: 'All steps completed',
    };
  }
  return cl;
}
const MODEL_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
function isValidModelId(m) {
  return !m || MODEL_ID_RE.test(String(m));
}
const UPLOAD_MAX_BYTES = 8 * 1024 * 1024;
const UPLOAD_FILE_RE = /^\d+-[0-9a-f]{8}-[A-Za-z0-9._-]+$/;
const TASK_LOG_RE = /^task-[A-Za-z0-9_-]+\.log$/;
const IMG_EXT_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};
const MEDIA_EXT_MAP = {
  ...IMG_EXT_MAP,
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.opus': 'audio/opus',
};
const SESSION_MEDIA_MAX_BYTES = 16 * 1024 * 1024;
const UPLOAD_PATH_RE = /sidecar_data\/swarm-studio\/uploads\/(\d+-[0-9a-f]{8}-[A-Za-z0-9._-]+)/gi;

function mediaMimeAndKind(pathStr) {
  const low = String(pathStr || '').trim().toLowerCase();
  for (const [ext, mime] of Object.entries(MEDIA_EXT_MAP)) {
    if (low.endsWith(ext)) {
      const kind = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'audio';
      return { mime, kind };
    }
  }
  return null;
}

export function readSessionMedia(convId, relRef) {
  const safeId = String(convId || '').trim();
  const clean = String(relRef || '').trim().replace(/\\/g, '/');
  if (!safeId || !isValidId(safeId)) return { error: 'Invalid sessionId', status: 400 };
  if (!clean || clean.startsWith('/') || clean.includes('\0') || clean.includes(':')) {
    return { error: 'Invalid media path', status: 400 };
  }
  const segs = clean.split('/').filter(Boolean);
  if (!segs.length || segs.some((s) => s === '..' || s === '.')) {
    return { error: 'Invalid media path', status: 400 };
  }
  const info = mediaMimeAndKind(clean);
  if (!info) return { error: 'Unsupported media type', status: 400 };
  const loc = locateConversationAppData(safeId);
  if (!loc) return null;
  const convRoot = join(loc.appData, 'brain', safeId);
  const target = join(convRoot, ...segs);
  if (!okBrainFile(loc.appData, target) || !isWithinDir(convRoot, target)) return null;
  let st;
  try {
    st = statSync(target);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }
  if (st.size > SESSION_MEDIA_MAX_BYTES) return { error: 'Media exceeds 16 MB limit', status: 413 };
  return { contentType: info.mime, kind: info.kind, size: st.size, buffer: readFileSync(target) };
}

function extractStepMedia(appData, convId, rawText) {
  if (!rawText) return [];
  const norm = String(rawText).replace(/\\/g, '/').replace(/file:\/\/\//gi, '');
  const low = norm.toLowerCase();
  const convRoot = join(appData, 'brain', convId);
  const needle = `/brain/${String(convId).toLowerCase()}/`;
  const out = [];
  const seen = new Set();

  let pos = 0;
  while (out.length < 12) {
    const relIdx = low.indexOf(needle, pos);
    if (relIdx < 0) break;
    const start = relIdx + needle.length;
    const rest = norm.slice(start);
    const stopMatch = /[\n\r\t "'`)\]>,]/.exec(rest);
    const endOff = stopMatch ? stopMatch.index : rest.length;
    const relRaw = rest.slice(0, endOff).trim().replace(/\.+$/, '');
    pos = start + Math.max(1, endOff);
    if (!relRaw || relRaw.includes('..') || relRaw.includes(':')) continue;
    const info = mediaMimeAndKind(relRaw);
    if (!info) continue;
    const segs = relRaw.split('/').filter(Boolean);
    if (segs.some((s) => s === '..' || s === '.')) continue;
    const target = join(convRoot, ...segs);
    if (!okBrainFile(appData, target) || !isWithinDir(convRoot, target)) continue;
    const url = `/api/session/media?sessionId=${encodeURIComponent(convId)}&ref=${encodeURIComponent(relRaw)}`;
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ kind: info.kind, name: segs[segs.length - 1] || relRaw, ref: relRaw, url });
  }

  const upRoot = getUploadsDir();
  if (upRoot) {
    UPLOAD_PATH_RE.lastIndex = 0;
    let m;
    while (out.length < 12 && (m = UPLOAD_PATH_RE.exec(norm))) {
      const fname = m[1].replace(/\.+$/, '');
      const target = join(upRoot, fname);
      if (!existsSync(target) || !isWithinDir(upRoot, target)) continue;
      const info = mediaMimeAndKind(fname);
      if (!info) continue;
      const url = `/api/uploads/preview?name=${encodeURIComponent(fname)}`;
      if (seen.has(url)) continue;
      seen.add(url);
      const parts = fname.split('-');
      const displayName = parts.length >= 3 ? parts.slice(2).join('-') : fname;
      out.push({ kind: info.kind, name: displayName, url });
    }
  }
  return out;
}

function stripRenderedUploadLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      const low = t.toLowerCase().replace(/\\/g, '/');
      return !(t.startsWith('[Attached file:') && low.includes('sidecar_data/swarm-studio/uploads/'));
    })
    .join('\n')
    .trim();
}

function parseAskQuestions(rawQ) {
  let arr = null;
  if (Array.isArray(rawQ)) arr = rawQ;
  else if (typeof rawQ === 'string') {
    try {
      const parsed = JSON.parse(rawQ.trim());
      if (Array.isArray(parsed)) arr = parsed;
    } catch { /* ignore */ }
  }
  if (!arr) return [];
  const out = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const question = String(item.question || '').trim();
    const isMultiSelect = Boolean(item.is_multi_select ?? item.isMultiSelect);
    const options = Array.isArray(item.options)
      ? item.options.map((o) => String(o || '').trim()).filter(Boolean)
      : [];
    if (question || options.length) out.push({ question, isMultiSelect, options });
  }
  return out;
}

function parseAskAnswers(content) {
  const map = {};
  for (const line of String(content || '').split(/\r?\n/)) {
    const m = /^A(\d+):\s*(.+)$/.exec(line.trim());
    if (m) map[m[1]] = m[2].trim();
  }
  return map;
}

const USER_REQ_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const SUBAGENT_ID_RE = /"conversationId"\s*:\s*"([0-9a-f-]{8,})"/i;
const EXIT_CODE_RE = /Command exited with code (-?\d+)/i;
const SYS_HEADER_RE = /^The following is a <SYSTEM_MESSAGE>[\s\S]*?<SYSTEM_MESSAGE>\s*/i;
const MSG_TITLE_RE = /^\[Message\]\s*(?:timestamp=\S+\s*)?sender=(\S+)\s*(?:priority=\S+\s*)?content=([\s\S]*)$/;
const WS_PATH_RE = /([A-Za-z]:[\\/][^\s"'`<>|]{3,80}|\/(?:Users|home|workspace|projects)\/[^\s"'`<>|]{2,80})/;

const swarmMembersCache = new Map();
const subagentDirCache = new Map();
const projectMetaCache = new Map();
const persistedConvMeta = new Map(); // convId -> { title, projectId }
let globalSubIdsCache = { at: 0, set: new Set() };
let btwIndexCache = { at: 0, list: [] }; // cached summaries of /btw threads for parent linking
let metaCacheHydrated = false;
let metaSaveTimer = null;
let sqliteModPromise = null;
let summariesDbSync = { lastCheck: 0, sig: '' };

async function loadSqliteModule() {
  if (!sqliteModPromise) {
    sqliteModPromise = import('node:sqlite').catch(() => null);
  }
  return sqliteModPromise;
}

async function hydrateFromSummariesDb() {
  const now = Date.now();
  if (summariesDbSync.lastCheck > 0 && now - summariesDbSync.lastCheck < 10000 && projectMetaCache.size > 0) {
    return;
  }
  summariesDbSync.lastCheck = now;
  const appDirs = findAppDataDirs();
  const sigParts = [];
  for (const d of appDirs) {
    const dbSt = statOf(join(d, 'conversation_summaries.db'));
    const walSt = statOf(join(d, 'conversation_summaries.db-wal'));
    sigParts.push(`${dbSt.mtime}:${dbSt.size}`, `${walSt.mtime}:${walSt.size}`);
  }
  const curSig = sigParts.join('|');
  if (curSig === summariesDbSync.sig && projectMetaCache.size > 0) return;

  const sqlite = await loadSqliteModule();
  if (!sqlite?.DatabaseSync) return;

  let changed = false;
  const orderedDirs = [...appDirs].sort((a, b) => {
    const ac = String(a).toLowerCase().includes('cli') ? 1 : 0;
    const bc = String(b).toLowerCase().includes('cli') ? 1 : 0;
    return ac - bc;
  });
  const wsToPid = new Map();
  for (const [pid, info] of projectMetaCache.entries()) {
    if (!pid || pid === 'outside-of-project' || !info?.workspacePath) continue;
    const n = info.workspacePath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (n && !wsToPid.has(n)) wsToPid.set(n, pid);
  }

  for (const d of orderedDirs) {
    const dbPath = join(d, 'conversation_summaries.db');
    if (!existsSync(dbPath)) continue;
    let db;
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      const rows = db.prepare(
        'SELECT conversation_id, title, project_id, workspace_uris FROM conversation_summaries WHERE length(conversation_id) >= 8'
      ).all();
      for (const row of rows) {
        const cid = String(row.conversation_id || '');
        if (!cid) continue;
        let wsPath = '';
        const rawUris = String(row.workspace_uris || '');
        if (rawUris.trim().startsWith('[')) {
          try {
            const arr = JSON.parse(rawUris);
            if (Array.isArray(arr)) {
              const first = arr.find((u) => typeof u === 'string' && u.trim());
              if (first) wsPath = decodeWorkspaceUri(first);
            }
          } catch {
            // Ignore malformed workspace_uris JSON.
          }
        }
        const cleanWs = wsPath.replace(/\\/g, '/').replace(/\/+$/, '');
        const wsNorm = cleanWs.toLowerCase();
        const rawPid = String(row.project_id || '');
        const isPlaceholderPid = !rawPid || rawPid === 'outside-of-project' || rawPid === 'default-cli-project';
        let effPid = !isPlaceholderPid ? rawPid : '';
        if (!effPid && wsNorm) {
          effPid = wsToPid.get(wsNorm) || `ws-${createHash('sha256').update(wsNorm).digest('hex').slice(0, 12)}`;
        }
        if (effPid) {
          if (wsNorm && !wsToPid.has(wsNorm)) wsToPid.set(wsNorm, effPid);
          const name = cleanWs ? (basename(cleanWs) || cleanWs) : `Project ${effPid.slice(0, 8)}`;
          const prevP = projectMetaCache.get(effPid);
          if (!prevP) {
            projectMetaCache.set(effPid, { name, workspacePath: wsPath });
            changed = true;
          } else {
            const prevPlaceholder = !prevP.name || prevP.name.startsWith('Project ');
            if (prevPlaceholder && name && !name.startsWith('Project ')) {
              prevP.name = name;
              changed = true;
            }
            if (!prevP.workspacePath && wsPath) {
              prevP.workspacePath = wsPath;
              changed = true;
            }
          }
        }
        const cleanTitle = String(row.title || '').trim();
        const prevC = persistedConvMeta.get(cid) || { title: '', projectId: '' };
        const nextTitle = prevC.title || cleanTitle;
        const preserveLocal = prevC.projectId.startsWith('local-');
        const nextProj = (!preserveLocal && effPid && (!prevC.projectId || prevC.projectId === 'outside-of-project' || prevC.projectId === 'default-cli-project'))
          ? effPid
          : prevC.projectId;
        if (nextTitle !== prevC.title || nextProj !== prevC.projectId) {
          persistedConvMeta.set(cid, { title: nextTitle, projectId: nextProj });
          changed = true;
        }
      }
    } catch {
      // Ignore locked or incompatible SQLite file cleanly.
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }
  summariesDbSync.sig = curSig;
  if (changed) scheduleSaveMetaCache();
}

function lruSet(map, key, val, limit) {
  map.delete(key);
  map.set(key, val);
  if (map.size > limit) map.delete(map.keys().next().value);
}

// ---------------------------------------------------------------------------
// Persistent non-secret metadata cache (projects + conversation titles)
// Never stores tokens, credentials, or secrets.
// ---------------------------------------------------------------------------

function getMetaCachePath() {
  const dirs = findAppDataDirs();
  if (!dirs.length) return '';
  return join(dirs[0], 'sidecar_data', 'swarm-studio', 'meta_cache.json');
}

function hydrateMetaCache() {
  if (metaCacheHydrated) return;
  metaCacheHydrated = true;
  const p = getMetaCachePath();
  if (!p || !existsSync(p)) return;
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8'));
    if (raw?.projects && typeof raw.projects === 'object') {
      for (const [pid, info] of Object.entries(raw.projects)) {
        if (info && typeof info.name === 'string') {
          projectMetaCache.set(pid, {
            name: info.name,
            workspacePath: typeof info.workspacePath === 'string' ? info.workspacePath : '',
          });
        }
      }
    }
    if (raw?.convs && typeof raw.convs === 'object') {
      for (const [cid, info] of Object.entries(raw.convs)) {
        if (info && typeof info === 'object') {
          persistedConvMeta.set(cid, {
            title: typeof info.title === 'string' ? info.title : '',
            projectId: typeof info.projectId === 'string' ? info.projectId : '',
          });
        }
      }
    }
  } catch {
    // Self-heal corrupt or zero-byte meta_cache.json files.
    try { unlinkSync(p); } catch { /* ignore */ }
  }
}

function scheduleSaveMetaCache() {
  if (metaSaveTimer) return;
  metaSaveTimer = setTimeout(() => {
    metaSaveTimer = null;
    const p = getMetaCachePath();
    if (!p) return;
    const tmp = `${p}.tmp.${process.pid}`;
    try {
      mkdirSync(dirname(p), { recursive: true });
      const projects = {};
      for (const [pid, info] of projectMetaCache.entries()) {
        if (info && info.name && !info.name.startsWith('Project ')) {
          projects[pid] = { name: info.name, workspacePath: info.workspacePath || '' };
        }
      }
      const convs = {};
      let count = 0;
      for (const [cid, info] of persistedConvMeta.entries()) {
        if (count++ >= 500) break;
        if (info && (info.title || info.projectId)) {
          convs[cid] = { title: info.title || '', projectId: info.projectId || '' };
        }
      }
      writeFileSync(tmp, JSON.stringify({ projects, convs }, null, 2), 'utf-8');
      renameSync(tmp, p);
    } catch {
      try { unlinkSync(tmp); } catch { /* ignore */ }
    }
  }, 1500);
}

function rememberConvMeta(convId, { title = '', projectId = '' } = {}) {
  if (!convId || !isValidId(convId)) return;
  const prev = persistedConvMeta.get(convId) || { title: '', projectId: '' };
  const nextTitle = title || prev.title;
  const nextProj = (projectId && projectId !== 'outside-of-project') ? projectId : prev.projectId;
  if (nextTitle !== prev.title || nextProj !== prev.projectId) {
    persistedConvMeta.set(convId, { title: nextTitle, projectId: nextProj });
    scheduleSaveMetaCache();
  }
}

// ---------------------------------------------------------------------------
// Project resolution helpers
// ---------------------------------------------------------------------------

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

async function fetchAgentApiMeta(convId) {
  if (!convId || !isValidId(convId)) return null;
  if (!process.env.ANTIGRAVITY_LS_ADDRESS || !process.env.ANTIGRAVITY_CSRF_TOKEN) return null;
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const file = exe || 'agentapi';
  const args = exe ? ['agentapi', 'get-conversation-metadata', convId] : ['get-conversation-metadata', convId];
  try {
    const { stdout } = await execFileAsync(file, args, {
      timeout: 2500,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    const parsed = JSON.parse(String(stdout || '{}'));
    return (
      parsed?.response?.conversationMetadata?.metadata ||
      parsed?.response?.conversation_metadata?.metadata ||
      null
    );
  } catch {
    return null;
  }
}

async function resolveOneProject(projectId, sampleConvId) {
  hydrateMetaCache();
  if (!projectId || projectId === 'outside-of-project') {
    return { name: 'General', workspacePath: '' };
  }
  const cached = projectMetaCache.get(projectId);
  if (cached && !cached.name.startsWith('Project ')) return cached;
  const meta = await fetchAgentApiMeta(sampleConvId);
  if (meta) {
    const info = parseProjectFromMetadata(meta, projectId);
    projectMetaCache.set(projectId, info);
    scheduleSaveMetaCache();
    return info;
  }
  return cached || { name: `Project ${projectId.slice(0, 8)}`, workspacePath: '' };
}

async function resolveConvProjectMeta(convId) {
  hydrateMetaCache();
  const prev = persistedConvMeta.get(convId);
  if (prev?.projectId) {
    return { projectId: prev.projectId, ...getCachedProjectInfo(prev.projectId) };
  }
  const meta = await fetchAgentApiMeta(convId);
  const pid = meta?.projectId || meta?.project_id || '';
  if (pid && pid !== 'outside-of-project') {
    const info = parseProjectFromMetadata(meta, pid);
    projectMetaCache.set(pid, info);
    rememberConvMeta(convId, { projectId: pid });
    scheduleSaveMetaCache();
    return { projectId: pid, ...info };
  }
  return { projectId: 'outside-of-project', name: 'General', workspacePath: '' };
}

async function resolveProjectNames(projectSamples) {
  hydrateMetaCache();
  const missing = [];
  for (const [pid, convId] of projectSamples.entries()) {
    if (!pid || pid === 'outside-of-project') continue;
    const cached = projectMetaCache.get(pid);
    if (cached && !cached.name.startsWith('Project ')) continue;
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
  hydrateMetaCache();
  if (!projectId || projectId === 'outside-of-project') {
    return { name: 'General', workspacePath: '' };
  }
  return projectMetaCache.get(projectId) || { name: `Project ${projectId.slice(0, 8)}`, workspacePath: '' };
}

function inferProjectFromPath(inferredPath) {
  if (!inferredPath) return null;
  const norm = inferredPath.replace(/\\/g, '/').toLowerCase();
  for (const [pid, info] of projectMetaCache.entries()) {
    if (!info?.workspacePath) continue;
    const ws = info.workspacePath.replace(/\\/g, '/').toLowerCase();
    if (norm === ws || norm.startsWith(`${ws}/`)) {
      return { projectId: pid, name: info.name, workspacePath: info.workspacePath };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Status & Subagent/Swarm worker registries
// ---------------------------------------------------------------------------

function resolveSessionStatus({ lsRunState = '', tr = null, now = Date.now() } = {}) {
  if (lsRunState === 'RUN_STATE_RUNNING' || lsRunState === 'RUN_STATE_CANCELLING') {
    return 'working';
  }
  const hasError = Boolean(tr?.last && (tr.last.type === 'ERROR_MESSAGE' || tr.last.status === 'ERROR'));
  if (lsRunState === 'RUN_STATE_IDLE') {
    return hasError ? 'error' : 'waiting';
  }
  if (tr && tr.key !== 'none') {
    if (tr.background === true) return 'working';
    if (!tr.idle && tr.mtime > 0 && now - tr.mtime <= DISK_ACTIVE_MAX_AGE_MS) {
      return 'working';
    }
  }
  return hasError ? 'error' : 'waiting';
}

function readSubagentRegistry(appData, convId) {
  const dir = brainPath(appData, convId, '.system_generated', 'subagents');
  if (!dir || !withinBrain(appData, dir)) return [];
  const dirSt = statOf(dir);
  const key = `${dirSt.mtime}:${dirSt.ino}`;
  const hit = subagentDirCache.get(dir);
  if (hit && hit.key === key) return hit.entries;
  const entries = [];
  for (const f of safeReaddir(dir)) {
    if (!f.endsWith('.json')) continue;
    const fp = join(dir, f);
    if (!okBrainFile(appData, fp)) continue;
    try {
      const j = JSON.parse(readFileSync(fp, 'utf-8'));
      const id = String(j?.conversationId || f.slice(0, -5));
      if (!isValidId(id)) continue;
      entries.push({
        id,
        role: String(j?.subagentDescriptor?.role || j?.subagentDescriptor?.typeName || id.slice(0, 8)),
        typeName: String(j?.subagentDescriptor?.typeName || ''),
        state: String(j?.state || ''),
        spawnStep: Number.isFinite(j?.spawnStepIndex) ? j.spawnStepIndex : 0,
      });
    } catch {
      // Ignore malformed subagent descriptor.
    }
  }
  lruSet(subagentDirCache, dir, { key, entries }, 128);
  return entries;
}

function getAllSubagentConvIds() {
  const now = Date.now();
  if (now - globalSubIdsCache.at < DISK_SCAN_TTL_MS && globalSubIdsCache.at > 0) {
    return globalSubIdsCache.set;
  }
  const set = new Set();
  for (const appData of findAppDataDirs()) {
    const brainRoot = join(appData, 'brain');
    for (const entry of safeReaddir(brainRoot)) {
      if (!isValidId(entry)) continue;
      const subs = readSubagentRegistry(appData, entry);
      for (const s of subs) set.add(s.id);
    }
  }
  globalSubIdsCache = { at: now, set };
  return set;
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
      checklist: wTr.checklistSummary || null,
      focus: wTr.focus || '',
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
  let cleaned;
  if (m && m[1]) {
    cleaned = m[1].trim();
  } else {
    const metaIdx = text.indexOf('<ADDITIONAL_METADATA>');
    cleaned = (metaIdx >= 0 ? text.slice(0, metaIdx) : text).trim();
  }
  if (
    cleaned.startsWith('[Swarm Studio Canlı Sesli Asistan') ||
    cleaned.startsWith('[Swarm Studio Live Voice Assistant')
  ) {
    const low = cleaned.toLowerCase();
    const idx = low.lastIndexOf('\nuser:');
    if (idx >= 0) {
      const after = cleaned.slice(idx + 6).trim();
      if (after) cleaned = `🎙️ ${after}`;
    } else if (low.includes('\naudio:')) {
      cleaned = '🎙️ Sesli mesaj';
    }
  } else if (cleaned.startsWith('[Swarm Studio Voice Bridge')) {
    const low = cleaned.toLowerCase();
    const idx = low.lastIndexOf('\nuser:');
    if (idx >= 0) {
      const after = cleaned.slice(idx + 6).trim();
      if (after) cleaned = after;
    } else if (low.includes('\naudio:')) {
      cleaned = 'Sesli mesaj';
    }
  } else if (cleaned.startsWith('[Parallel /btw side question')) {
    const idx = cleaned.toLowerCase().lastIndexOf('\nquestion:');
    if (idx >= 0) {
      const after = cleaned.slice(idx + 10).trim();
      if (after) cleaned = `/btw ${after}`;
    }
  }
  return cleaned;
}

function readSessionHead(appData, convId, st) {
  const trPath = transcriptPath(appData, convId);
  if (!okBrainFile(appData, trPath) || st.size <= 0) {
    return { title: '', firstModel: '', createdAt: 0, hasUserInput: false, firstStepIndex: 0, inferredPath: '' };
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
    return { title: '', firstModel: '', createdAt: 0, hasUserInput: false, firstStepIndex: 0, inferredPath: '' };
  } finally {
    closeSync(fd);
  }
  let title = '';
  let firstModel = '';
  let createdAt = 0;
  let firstStepIndex = -1;
  let inferredPath = '';
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (firstStepIndex < 0 && Number.isFinite(step.step_index)) {
      firstStepIndex = Math.max(0, Math.floor(step.step_index));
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
    if (!inferredPath) {
      const pm = WS_PATH_RE.exec(line);
      if (pm) inferredPath = pm[1];
    }
    if (title && firstModel && createdAt && firstStepIndex >= 0 && inferredPath) break;
  }
  const entry = {
    key,
    title,
    firstModel,
    createdAt,
    hasUserInput: Boolean(title),
    firstStepIndex: firstStepIndex >= 0 ? firstStepIndex : 0,
    inferredPath,
  };
  lruSet(sessionHeadCache, trPath, entry, 512);
  return entry;
}

// ---------------------------------------------------------------------------
// Listing sessions (Conversations + Swarms + `/btw` Side Questions)
// ---------------------------------------------------------------------------

export async function listSessions({
  currentConvId = '',
  includeSwarms = true,
  includeBtw = true,
  includeSubagents = false,
  limit = 100,
} = {}) {
  hydrateMetaCache();
  await hydrateFromSummariesDb();
  const safeLimit = Math.max(10, Math.min(250, Number(limit) || 100));
  const [lsRes, diskList] = await Promise.all([
    fetchLsConversations(),
    Promise.resolve(scanTranscriptDirs()),
  ]);
  const { swarmIds, workerConvIds } = getSwarmRegistrySets();
  const globalSubIds = getAllSubagentConvIds();
  const diskMap = new Map(diskList.map((d) => [d.id, d]));

  const candidateIds = new Set();
  for (const id of lsRes.map.keys()) candidateIds.add(id);
  if (currentConvId && isValidId(currentConvId)) candidateIds.add(currentConvId);
  for (const d of diskList) {
    if (candidateIds.size >= safeLimit * 3) break;
    candidateIds.add(d.id);
  }

  const prelim = [];
  for (const id of candidateIds) {
    const lsMeta = lsRes.map.get(id) || null;
    const disk = diskMap.get(id) || null;
    if (!lsMeta && !disk) continue;

    const isSwarm = swarmIds.has(id);
    const isSwarmWorker = !isSwarm && workerConvIds.has(id);
    const isKnownSub = globalSubIds.has(id) || Boolean(lsMeta?.metadata?.parentConversationId) || isSwarmWorker;
    const head = disk
      ? readSessionHead(disk.appData, id, disk)
      : { title: '', firstModel: '', createdAt: 0, hasUserInput: false, firstStepIndex: 0, inferredPath: '' };
    const isBtw = !lsMeta && !isSwarm && !isKnownSub && head.hasUserInput && head.firstStepIndex > 0;

    if (!includeSwarms && (isSwarm || isSwarmWorker)) continue;
    if (!includeBtw && isBtw && id !== currentConvId) continue;
    if (!includeSubagents && isKnownSub && id !== currentConvId) continue;

    // When LS is connected, exclude unindexed disk-only folders EXCEPT `/btw` side questions and swarms.
    if (lsRes.connected && !includeSubagents && !lsMeta && !isBtw && id !== currentConvId && !(includeSwarms && isSwarm)) {
      continue;
    }
    // Disk-only fallback: exclude child subagents with no USER_INPUT entry
    if (!lsRes.connected && !includeSubagents && !head.hasUserInput && !isSwarm && id !== currentConvId) {
      continue;
    }

    const lsUpd = lsMeta?.state?.updateTime ? Date.parse(lsMeta.state.updateTime) || 0 : 0;
    const updatedAt = Math.max(lsUpd, disk?.mtime || 0);
    prelim.push({ id, lsMeta, disk, head, isSwarm, isSwarmWorker, isSubagent: isKnownSub, isBtw, parentId: lsMeta?.metadata?.parentConversationId || '', updatedAt });
  }

  prelim.sort((a, b) => {
    const aCur = a.id === currentConvId;
    const bCur = b.id === currentConvId;
    if (aCur !== bCur) return aCur ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });

  const now = Date.now();
  const projectSamples = new Map();
  const btwToResolve = [];
  const sessions = [];
  const trashed = [];
  const trashMap = loadTrashMap();
  let running = 0;
  let idle = 0;
  let error = 0;
  let btwCount = 0;

  for (const item of prelim) {
    const { id, lsMeta, disk, head, isSwarm, isSwarmWorker, isSubagent, isBtw, parentId, updatedAt } = item;
    if (trashMap[id]) {
      const te = trashMap[id];
      const tr = disk ? summarizeTranscript(disk.appData, id, false) : null;
      const persisted = persistedConvMeta.get(id);
      const projId = te.projectId || lsMeta?.metadata?.projectId || persisted?.projectId || 'outside-of-project';
      const info = getCachedProjectInfo(projId);
      const title =
        te.title ||
        lsMeta?.annotations?.title ||
        persisted?.title ||
        head.title ||
        `Conversation ${id.slice(0, 8)}`;
      trashed.push({
        id,
        projectId: projId,
        projectName: te.projectName || info.name,
        workspacePath: info.workspacePath,
        title,
        source: disk?.appData && String(disk.appData).toLowerCase().includes('cli') ? 'cli' : (te.source || 'desktop'),
        steps: tr?.steps || 0,
        modelLabel: humanizeModel(head.firstModel || ''),
        isSwarm,
        isBtw,
        updatedAt,
        deletedAt: te.deletedAt || 0,
        archivedOnLs: Boolean(te.archivedOnLs),
        trashed: true,
      });
      continue;
    }
    if (sessions.length >= safeLimit) continue;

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
    if (isBtw) btwCount++;

    const persisted = persistedConvMeta.get(id);
    let projectId = lsMeta?.metadata?.projectId || persisted?.projectId || 'outside-of-project';
    if (projectId !== 'outside-of-project' && !projectSamples.has(projectId)) {
      projectSamples.set(projectId, id);
    }
    if (isBtw && projectId === 'outside-of-project' && btwToResolve.length < 12) {
      btwToResolve.push({ id, inferredPath: head.inferredPath });
    }

    const title =
      lsMeta?.annotations?.title ||
      persisted?.title ||
      oneLine(lsMeta?.state?.summary || '', 84) ||
      head.title ||
      `Conversation ${id.slice(0, 8)}`;

    if (lsMeta?.annotations?.title || lsMeta?.metadata?.projectId) {
      rememberConvMeta(id, { title: lsMeta?.annotations?.title || '', projectId: lsMeta?.metadata?.projectId || '' });
    }

    const summary = oneLine(lsMeta?.state?.summary || head.title || '', 120);
    const modelLabel = humanizeModel(head.firstModel || '');
    const forkStepIndex = isBtw ? head.firstStepIndex : 0;
    const ownSteps = isBtw && tr?.steps > forkStepIndex ? (tr.steps - forkStepIndex) : (tr?.steps || 0);

    sessions.push({
      id,
      projectId,
      projectName: '',
      workspacePath: '',
      inferredPath: head.inferredPath || '',
      title,
      summary: summary !== title ? summary : '',
      status,
      runState: lsRunState,
      steps: ownSteps,
      totalTrajectorySteps: tr?.steps || 0,
      forkStepIndex,
      activity,
      activityKind,
      checklist: tr?.checklistSummary || null,
      focus: tr?.focus || '',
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
      isBtw,
      source: disk?.appData && String(disk.appData).toLowerCase().includes('cli') ? 'cli' : 'desktop',
      parentId,
      createdAt: lsMeta?.metadata?.createTime ? Date.parse(lsMeta.metadata.createTime) || head.createdAt : head.createdAt,
      updatedAt: effUpdatedAt,
      transcriptBytes: disk?.size || 0,
    });
  }

  await resolveProjectNames(projectSamples);

  // Resolve real projectId for recent `/btw` side questions (bounded concurrency)
  if (btwToResolve.length > 0 && process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    const resolvedMap = new Map();
    const concurrency = 4;
    for (let i = 0; i < btwToResolve.length; i += concurrency) {
      const batch = btwToResolve.slice(i, i + concurrency);
      const out = await Promise.all(batch.map(async (b) => [b.id, await resolveConvProjectMeta(b.id)]));
      for (const [bid, info] of out) resolvedMap.set(bid, info);
    }
    for (const s of sessions) {
      const hit = resolvedMap.get(s.id);
      if (hit && hit.projectId && hit.projectId !== 'outside-of-project') {
        s.projectId = hit.projectId;
        s.projectName = hit.name;
        s.workspacePath = hit.workspacePath;
      }
    }
  }

  const projectMap = new Map();
  const btwIndexList = [];
  for (const s of sessions) {
    if (s.projectId === 'outside-of-project' && s.inferredPath) {
      const guessed = inferProjectFromPath(s.inferredPath);
      if (guessed) {
        s.projectId = guessed.projectId;
        s.projectName = guessed.name;
        s.workspacePath = guessed.workspacePath;
      }
    }
    const info = getCachedProjectInfo(s.projectId);
    s.projectName = info.name;
    s.workspacePath = info.workspacePath;
    delete s.inferredPath;

    if (s.isBtw) {
      btwIndexList.push({
        id: s.id,
        projectId: s.projectId,
        title: s.title,
        status: s.status,
        steps: s.steps,
        forkStepIndex: s.forkStepIndex,
        activity: s.activity,
        updatedAt: s.updatedAt,
      });
    }

    let p = projectMap.get(s.projectId);
    if (!p) {
      p = {
        id: s.projectId,
        name: info.name,
        workspacePath: info.workspacePath,
        count: 0,
        runningCount: 0,
        btwCount: 0,
        latestUpdatedAt: 0,
      };
      projectMap.set(s.projectId, p);
    }
    p.count++;
    if (s.status === 'working') p.runningCount++;
    if (s.isBtw) p.btwCount++;
    if (s.updatedAt > p.latestUpdatedAt) p.latestUpdatedAt = s.updatedAt;
  }

  if (btwIndexList.length) {
    btwIndexCache = { at: now, list: btwIndexList };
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

  trashed.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));

  return {
    currentConvId,
    lsConnected: lsRes.connected,
    counts: { running, idle, error, btw: btwCount, trashed: trashed.length, total: sessions.length },
    projects,
    sessions,
    trashed,
  };
}

// ---------------------------------------------------------------------------
// Detailed transcript step parser, tasks, artifacts & BTW linking
// ---------------------------------------------------------------------------

function clipText(raw, cap) {
  const s = String(raw ?? '');
  if (s.length <= cap) return s;
  return `${s.slice(0, cap)}\n… [truncated ${s.length - cap} chars]`;
}

function summarizeToolArgs(args) {
  if (!args || typeof args !== 'object') return '';
  const pairs = [];
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null || v === '') continue;
    const valStr = typeof v === 'string' ? unquote(v) : JSON.stringify(v);
    pairs.push(`${k}: ${valStr.length > 160 ? `${valStr.slice(0, 160)}…` : valStr}`);
    if (pairs.join('\n').length > 380) break;
  }
  return pairs.join('\n').slice(0, 420);
}

function parseSystemMessage(rawContent) {
  const raw = String(rawContent || '').trim();
  const stripped = raw.replace(SYS_HEADER_RE, '').trim();
  const body = stripped.replace(/<\/SYSTEM_MESSAGE>\s*$/i, '').trim();
  const m = MSG_TITLE_RE.exec(body);
  if (m) {
    const sender = m[1];
    const msgContent = m[2].trim();
    if (/task-/i.test(sender)) {
      return { systemKind: 'task', systemLabel: `Task · ${sender.split('/').pop()}`, text: msgContent };
    }
    if (isValidId(sender)) {
      return { systemKind: 'subagent', systemLabel: `Subagent · ${sender.slice(0, 8)}`, text: msgContent };
    }
    return { systemKind: 'system', systemLabel: `System · ${sender}`, text: msgContent };
  }
  if (/^\[BROWSER_HOST_FACTS/i.test(body)) {
    return { systemKind: 'browser', systemLabel: 'Browser Facts', text: body };
  }
  if (/^\[plan review/i.test(body) || /^Plan mode is/i.test(body)) {
    return { systemKind: 'plan', systemLabel: 'Plan Review', text: body };
  }
  return { systemKind: 'system', systemLabel: 'System', text: body || raw };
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

function listSessionTasks(appData, convId) {
  const dir = brainPath(appData, convId, '.system_generated', 'tasks');
  if (!dir || !withinBrain(appData, dir)) return [];
  const out = [];
  for (const name of safeReaddir(dir)) {
    if (!TASK_LOG_RE.test(name)) continue;
    const full = join(dir, name);
    try {
      const s = statSync(full);
      if (!s.isFile()) continue;
      out.push({ name, size: s.size, mtime: Math.floor(s.mtimeMs) });
    } catch {
      // Ignore unreadable logs.
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out.slice(0, 15);
}

function findMatchingBtwThreads(convId, projectId, totalSteps) {
  if (!projectId || projectId === 'outside-of-project') return [];
  const out = [];
  for (const b of btwIndexCache.list || []) {
    if (b.id === convId) continue;
    if (b.projectId !== projectId) continue;
    if (b.forkStepIndex > 0 && b.forkStepIndex <= totalSteps + 250) {
      out.push(b);
    }
  }
  out.sort((a, b) => {
    const ar = a.status === 'working' ? 0 : 1;
    const br = b.status === 'working' ? 0 : 1;
    if (ar !== br) return ar - br;
    return b.updatedAt - a.updatedAt;
  });
  return out.slice(0, 15);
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
  let firstStepIndex = -1;
  let prevTs = 0;
  let fallbackTitle = '';
  let checklist = null;
  const checklistRuns = [];
  let liveFocus = null;
  let latestThinking = null;
  let firstPlannerIn = 0;
  let latestCtx = null;
  let pendingAskPos = null;
  let lastCanceledAskPos = null;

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
    if (firstStepIndex < 0) firstStepIndex = stepIndex;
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
      const rawContent = String(step.content || '');
      const media = extractStepMedia(appData, convId, rawContent);
      let clean = stripUserRequestWrapper(rawContent);
      if (media.length) clean = stripRenderedUploadLines(clean);
      const activeOrCanceledAsk = pendingAskPos || lastCanceledAskPos;
      if (activeOrCanceledAsk) {
        const ans = parseAskAnswers(clean);
        if (Object.keys(ans).length > 0) {
          const badge = steps[activeOrCanceledAsk.sIdx]?.toolCalls?.[activeOrCanceledAsk.bIdx];
          if (badge) {
            badge.answered = true;
            badge.canceled = false;
            badge.answers = ans;
          }
        }
        pendingAskPos = null;
        lastCanceledAskPos = null;
      }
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
        media,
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
      const ctxUsed = inTok + cacheTok + outTok;
      if (ctxUsed > 0) {
        if (!firstPlannerIn && firstStepIndex === 0 && (inTok + cacheTok) >= 4000 && (inTok + cacheTok) <= 65000) {
          firstPlannerIn = inTok + cacheTok;
        }
        latestCtx = { used: ctxUsed, model: modelRaw || latestModel, stepIndex };
      }
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      plannerCalls = calls;
      plannerIndex = stepIndex;
      plannerResults = 0;

      const callBadges = [];
      let mediaScanBuf = typeof step.content === 'string' ? step.content : '';
      let askBadgeIdx = -1;
      for (const tc of calls) {
        const name = tc?.name || '';
        if (!name) continue;
        totalToolCalls++;
        toolFreq.set(name, (toolFreq.get(name) || 0) + 1);
        const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
        for (const k of ['Path', 'TargetFile', 'AbsolutePath']) {
          if (typeof args[k] === 'string' && args[k]) mediaScanBuf += `\n${args[k]}`;
        }
        if (name === 'ask_question') {
          const qs = parseAskQuestions(args.questions);
          if (qs.length > 0) {
            askBadgeIdx = callBadges.length;
            callBadges.push({
              name,
              summary: `${qs.length} question${qs.length === 1 ? '' : 's'}`,
              role: '',
              argsPreview: '',
              questions: qs,
              answered: false,
              canceled: false,
              answers: {},
            });
            continue;
          }
        }
        if (name === 'update_steps') {
          const parsedItems = parseChecklistSteps(args.steps);
          if (parsedItems.length > 0) {
            const sum = summarizeChecklist(parsedItems);
            checklist = { items: parsedItems, ...sum, stepIndex, ts };
            const runKey = parsedItems.map((x) => x.title).join('\n');
            if (checklistRuns.length > 0 && checklistRuns[checklistRuns.length - 1].key === runKey) {
              checklistRuns[checklistRuns.length - 1].checklist = checklist;
            } else {
              checklistRuns.push({ key: runKey, checklist });
              if (checklistRuns.length > 8) checklistRuns.shift();
            }
            callBadges.push({
              name,
              summary: `${sum.done}/${sum.total}${sum.currentTitle ? ` · ${sum.currentTitle}` : ''}`,
              role: '',
              argsPreview: '',
              checklist: parsedItems,
            });
            continue;
          }
        } else if (name === 'update_focus') {
          const focusText = oneLine(unquote(args.focus), 140);
          if (focusText) {
            liveFocus = { text: focusText, stepIndex, ts };
            callBadges.push({ name, summary: focusText, role: '', argsPreview: '' });
            continue;
          }
        }
        const summary = describeToolCall(tc);
        callBadges.push({
          name,
          summary: summary && summary !== name ? summary : '',
          role: name === 'invoke_subagent' ? unquote(args.Role) : '',
          argsPreview: summarizeToolArgs(args),
        });
      }

      const thinking = typeof step.thinking === 'string' ? clipText(step.thinking.trim(), STEP_THINKING_CAP) : '';
      const thinkTitle = thinkingHeading(step.thinking || '');
      const text = typeof step.content === 'string' ? clipText(step.content.trim(), STEP_TEXT_CAP) : '';
      if (thinking) {
        latestThinking = { title: thinkTitle || 'Thinking', text: thinking, stepIndex, ts, durationMs };
      }
      const media = extractStepMedia(appData, convId, mediaScanBuf);
      if (askBadgeIdx >= 0) {
        lastCanceledAskPos = null;
        pendingAskPos = { sIdx: steps.length, bIdx: askBadgeIdx, askStepIdx: stepIndex, ts };
      }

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
        media,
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

      const isAskAnswer = toolName === 'ask_question';
      if (isAskAnswer && pendingAskPos && plannerIndex === pendingAskPos.askStepIdx) {
        const stUp = String(status || '').toUpperCase();
        const lowContent = String(content || '').toLowerCase();
        const isCanceledTxt = lowContent.includes('step was canceled') || lowContent.includes('tool execution was canceled');
        const badge = steps[pendingAskPos.sIdx]?.toolCalls?.[pendingAskPos.bIdx];
        if (stUp === 'CANCELED' || stUp === 'ERROR' || isCanceledTxt) {
          if (badge) badge.canceled = true;
          lastCanceledAskPos = pendingAskPos;
          pendingAskPos = null;
        } else if (stUp === 'DONE') {
          const answers = parseAskAnswers(content);
          if (badge) {
            badge.answered = true;
            badge.canceled = false;
            badge.answers = answers;
          }
          pendingAskPos = null;
          lastCanceledAskPos = null;
        }
        // If RUNNING/WAITING/PENDING, keep pendingAskPos active!
      }
      const media = extractStepMedia(appData, convId, content);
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
        media,
        toolName,
        toolSummary,
        isMetaTool: !isErr && META_TOOLS.has(toolName),
        isAskAnswer,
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
      const sys = parseSystemMessage(content);
      steps.push({
        index: stepIndex,
        type,
        category: 'system',
        systemKind: sys.systemKind,
        toolSummary: sys.systemLabel,
        status,
        ts,
        durationMs,
        model: '',
        tokens: null,
        thinking: '',
        thinkingTitle: '',
        text: clipText(sys.text, 2400),
        toolName: '',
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
    .slice(0, 10)
    .map(([name, count]) => ({ name, count }));

  const checklistHistory = checklistRuns.length > 1
    ? checklistRuns.slice(0, -1).reverse().slice(0, 6).map((r) => finalizeChecklistObj(r.checklist))
    : [];

  let contextWindow = null;
  if (latestCtx && latestCtx.used > 0) {
    const ml = String(latestCtx.model || '').toLowerCase();
    const limit = ml.includes('claude') ? 200000 : ml.includes('gpt') ? 256000 : 512000;
    const used = latestCtx.used;
    const instructions = firstPlannerIn > 0
      ? Math.min(used, firstPlannerIn)
      : (used > 26000 ? 26000 : Math.round(used * 0.25));
    const conversation = Math.max(0, used - instructions);
    const free = Math.max(0, limit - used);
    const usedPct = Math.min(100, Math.round((used / limit) * 100));
    contextWindow = {
      used,
      limit,
      usedPct,
      instructions,
      conversation,
      free,
      model: latestCtx.model ? humanizeModel(latestCtx.model) : '',
      stepIndex: latestCtx.stepIndex,
    };
  }

  const pendingQuestion = pendingAskPos
    ? {
        stepIndex: pendingAskPos.askStepIdx,
        ts: pendingAskPos.ts,
        questions: steps[pendingAskPos.sIdx]?.toolCalls?.[pendingAskPos.bIdx]?.questions || [],
      }
    : null;

  const entry = {
    key,
    fallbackTitle,
    truncatedHead,
    firstStepIndex: firstStepIndex >= 0 ? firstStepIndex : 0,
    steps,
    checklist,
    checklistHistory,
    liveFocus,
    latestThinking,
    pendingQuestion,
    contextWindow,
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
  hydrateMetaCache();
  await hydrateFromSummariesDb();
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
  const { swarmIds, workerConvIds } = getSwarmRegistrySets();
  const globalSubIds = getAllSubagentConvIds();
  const isBtw = !lsConv && !swarmIds.has(safeId) && !workerConvIds.has(safeId) && !globalSubIds.has(safeId) && parsed.firstStepIndex > 0;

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

  const regSubs = readSubagentRegistry(appData, safeId).map((sub) => {
    const subTr = summarizeTranscript(appData, sub.id, false);
    const stName = resolveSessionStatus({ tr: subTr, now });
    return {
      id: sub.id,
      role: sub.role,
      typeName: sub.typeName,
      kind: 'subagent',
      status: stName,
      steps: subTr.steps || 0,
      activity: subTr.activity || '',
      updatedAt: subTr.mtime || 0,
    };
  });

  // Merge live swarm workers + registry subagents + parsed invoke_subagent items
  const seenSub = new Set();
  const subagentsAll = [];
  for (const w of [...liveWorkers, ...histSubs, ...regSubs]) {
    if (!w?.id || seenSub.has(w.id)) continue;
    seenSub.add(w.id);
    subagentsAll.push(w);
  }
  subagentsAll.sort((a, b) => {
    const ar = a.status === 'working' ? 0 : a.status === 'error' ? 1 : 2;
    const br = b.status === 'working' ? 0 : b.status === 'error' ? 1 : 2;
    if (ar !== br) return ar - br;
    const ak = a.kind === 'swarm-worker' ? 0 : 1;
    const bk = b.kind === 'swarm-worker' ? 0 : 1;
    if (ak !== bk) return ak - bk;
    return b.updatedAt - a.updatedAt;
  });
  const subagents = subagentsAll.slice(0, 30);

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

  let projectId = lsConv?.metadata?.projectId || persistedConvMeta.get(safeId)?.projectId || 'outside-of-project';
  if (isBtw && projectId === 'outside-of-project') {
    const resolved = await resolveConvProjectMeta(safeId);
    projectId = resolved.projectId;
  } else if (projectId !== 'outside-of-project' && !projectMetaCache.has(projectId)) {
    await resolveOneProject(projectId, safeId);
  }
  const projectInfo = getCachedProjectInfo(projectId);

  const title =
    lsConv?.annotations?.title ||
    persistedConvMeta.get(safeId)?.title ||
    oneLine(lsConv?.state?.summary || '', 84) ||
    parsed.fallbackTitle ||
    `Conversation ${safeId.slice(0, 8)}`;

  const stats = isBtw
    ? {
        ...parsed.stats,
        totalSteps: Math.max(parsed.steps.length, parsed.stats.totalSteps - parsed.firstStepIndex),
      }
    : parsed.stats;

  const btwThreads = isBtw ? [] : findMatchingBtwThreads(safeId, projectId, stats.totalSteps);

  return {
    sessionId: safeId,
    projectId,
    projectName: projectInfo.name,
    workspacePath: projectInfo.workspacePath,
    title,
    summary: oneLine(lsConv?.state?.summary || '', 160),
    trashed: Boolean(loadTrashMap()[safeId]),
    isCurrent: safeId === currentConvId,
    isSwarm: swarmIds.has(safeId),
    isBtw,
    source: appData && String(appData).toLowerCase().includes('cli') ? 'cli' : 'desktop',
    forkStepIndex: isBtw ? parsed.firstStepIndex : 0,
    parentConversationId: lsConv?.metadata?.parentConversationId || '',
    pinned: Boolean(lsConv?.annotations?.pinned),
    starred: Boolean(lsConv?.annotations?.starred),
    tags: Array.isArray(lsConv?.annotations?.tags) ? lsConv.annotations.tags : [],
    status,
    runState: lsRunState,
    activity,
    activityKind,
    activeWorkerName,
    stats,
    contextWindow: parsed.contextWindow || null,
    checklist: parsed.checklist
      ? (status === 'waiting' ? finalizeChecklistObj(parsed.checklist) : parsed.checklist)
      : null,
    checklistHistory: parsed.checklistHistory || [],
    liveFocus: parsed.liveFocus || null,
    latestThinking: parsed.latestThinking || null,
    pendingQuestion: parsed.pendingQuestion || null,
    subagents,
    subagentsTotal: subagentsAll.length,
    btwThreads,
    tasks: listSessionTasks(appData, safeId),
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

// ---------------------------------------------------------------------------
// Artifact preview, Background task log viewer, Raw transcript & Agent actions
// ---------------------------------------------------------------------------

export function readSessionArtifact(convId, fileName) {
  const safeId = String(convId || '').trim();
  const safeName = String(fileName || '').trim();
  if (!safeId || !isValidId(safeId) || !safeName) return null;
  if (safeName.includes('/') || safeName.includes('\\') || safeName.includes('..') || safeName.startsWith('.')) {
    return { error: 'Invalid artifact filename', status: 400 };
  }
  const loc = locateConversationAppData(safeId);
  if (!loc) return null;
  const target = brainPath(loc.appData, safeId, safeName);
  if (!target || !okBrainFile(loc.appData, target)) return null;

  let st;
  try {
    st = statSync(target);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }
  const dot = safeName.lastIndexOf('.');
  const ext = dot >= 0 ? safeName.slice(dot).toLowerCase() : '';
  if (IMG_EXT_MAP[ext]) {
    if (st.size > ARTIFACT_IMG_MAX_BYTES) return { error: 'Image too large', status: 413 };
    return { kind: 'image', name: safeName, contentType: IMG_EXT_MAP[ext], size: st.size, buffer: readFileSync(target) };
  }
  if (st.size > ARTIFACT_TEXT_MAX_BYTES) {
    const fd = openSync(target, 'r');
    try {
      const buf = Buffer.allocUnsafe(ARTIFACT_TEXT_MAX_BYTES);
      const n = readSync(fd, buf, 0, ARTIFACT_TEXT_MAX_BYTES, 0);
      return { kind: 'text', name: safeName, ext, size: st.size, truncated: true, text: buf.subarray(0, n).toString('utf-8') };
    } finally {
      closeSync(fd);
    }
  }
  return { kind: 'text', name: safeName, ext, size: st.size, truncated: false, text: readFileSync(target, 'utf-8') };
}

export function readSessionTaskLog(convId, fileName) {
  const safeId = String(convId || '').trim();
  const safeName = String(fileName || '').trim();
  if (!safeId || !isValidId(safeId) || !TASK_LOG_RE.test(safeName)) {
    return { error: 'Invalid task log name', status: 400 };
  }
  const loc = locateConversationAppData(safeId);
  if (!loc) return null;
  const target = brainPath(loc.appData, safeId, '.system_generated', 'tasks', safeName);
  if (!target || !okBrainFile(loc.appData, target)) return null;
  const st = statOf(target);
  if (st.size < 0) return null;
  const totalBytes = Math.max(0, st.size);
  let text = '';
  let truncated = false;
  if (st.size > 0) {
    const len = Math.min(st.size, TASK_LOG_MAX_BYTES);
    const start = Math.max(0, st.size - len);
    truncated = start > 0;
    const fd = openSync(target, 'r');
    try {
      const buf = Buffer.allocUnsafe(len);
      const n = readSync(fd, buf, 0, len, start);
      text = buf.subarray(0, n).toString('utf-8');
      if (truncated) {
        const nl = text.indexOf('\n');
        if (nl >= 0) text = text.slice(nl + 1);
      }
    } finally {
      closeSync(fd);
    }
  }
  return { name: safeName, totalBytes, truncated, text };
}

const BLOCKED_SECRET_FILENAMES = new Set([
  'auth_config.json',
  'ca_key.pem',
  'server_key.pem',
  '.poseavsc-credentials.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
]);

function percentDecodeUtf8(input) {
  try {
    return decodeURIComponent(String(input || ''));
  } catch {
    return String(input || '');
  }
}

export function decodeFileUri(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { path: '', startLine: null, endLine: null };

  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const hashPart = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : '';

  let startLine = null;
  let endLine = null;
  const lm = /^L(\d+)(?:-L?(\d+))?$/i.exec(hashPart.trim());
  if (lm) {
    const s = Number(lm[1]);
    const e = lm[2] ? Number(lm[2]) : s;
    if (s > 0) {
      startLine = s;
      endLine = Math.max(s, e || s);
    }
  }

  const qIdx = beforeHash.indexOf('?');
  const noQuery = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;
  const low = noQuery.toLowerCase();
  const isFileUri = low.startsWith('file://');
  let stripped = noQuery;
  if (low.startsWith('file://localhost/')) stripped = noQuery.slice(16);
  else if (low.startsWith('file:///')) stripped = noQuery.slice(7);
  else if (low.startsWith('file://')) stripped = noQuery.slice(7);

  let decoded = isFileUri ? percentDecodeUtf8(stripped) : stripped;
  if (process.platform === 'win32') {
    if (/^\/[A-Za-z]:/.test(decoded)) decoded = decoded.slice(1);
    decoded = decoded.replace(/\//g, '\\');
  }
  return { path: decoded, startLine, endLine };
}

function listAllowedFileRoots() {
  const roots = [];
  const pushUnique = (dirPath) => {
    if (!dirPath) return;
    try {
      if (existsSync(dirPath) && statSync(dirPath).isDirectory() && !roots.includes(dirPath)) {
        roots.push(dirPath);
      }
    } catch { /* ignore */ }
  };
  for (const info of projectMetaCache.values()) {
    if (info?.workspacePath) pushUnique(info.workspacePath);
  }
  for (const appDir of findAppDataDirs()) {
    pushUnique(join(appDir, 'brain'));
    pushUnique(join(appDir, 'sidecar_data', 'swarm-studio', 'uploads'));
  }
  try { pushUnique(process.cwd()); } catch { /* ignore */ }
  return roots;
}

export async function readWorkspaceFile(rawUriOrPath) {
  const raw = String(rawUriOrPath || '').trim();
  if (!raw || raw.includes('\0')) {
    return { error: 'File URI or path is required.', status: 400 };
  }
  const { path: decoded, startLine, endLine } = decodeFileUri(raw);
  if (!decoded || decoded.includes('\0') || !isAbsolute(decoded)) {
    return { error: 'File path must be absolute.', status: 400 };
  }
  const base = basename(decoded);
  if (BLOCKED_SECRET_FILENAMES.has(base.toLowerCase())) {
    return { error: 'Access to sensitive credential/key files is blocked.', status: 403 };
  }
  if (!existsSync(decoded)) {
    return { error: 'File not found.', status: 404 };
  }
  let real;
  let st;
  try {
    st = statSync(decoded);
    if (!st.isFile()) return { error: 'Target path is not a regular file.', status: 400 };
    real = realpathSync(decoded);
  } catch {
    return { error: 'File could not be resolved.', status: 404 };
  }
  const realName = basename(real);
  if (BLOCKED_SECRET_FILENAMES.has(realName.toLowerCase())) {
    return { error: 'Access to sensitive credential/key files is blocked.', status: 403 };
  }
  await hydrateFromSummariesDb();
  const roots = listAllowedFileRoots();
  if (!roots.some((r) => isWithinDir(r, real))) {
    return { error: 'Path is outside allowed project workspaces and brain directories.', status: 403 };
  }
  const dot = realName.lastIndexOf('.');
  const ext = dot >= 0 ? realName.slice(dot).toLowerCase() : '';
  if (IMG_EXT_MAP[ext]) {
    if (st.size > ARTIFACT_IMG_MAX_BYTES) return { error: 'Image too large to preview (max 8 MB).', status: 413 };
    return {
      kind: 'image',
      name: realName,
      path: real,
      ext,
      contentType: IMG_EXT_MAP[ext],
      size: st.size,
      buffer: readFileSync(real),
    };
  }
  const truncated = st.size > ARTIFACT_TEXT_MAX_BYTES;
  const readLen = Math.min(st.size, ARTIFACT_TEXT_MAX_BYTES);
  const fd = openSync(real, 'r');
  let buf;
  try {
    buf = Buffer.allocUnsafe(readLen);
    const n = readSync(fd, buf, 0, readLen, 0);
    buf = buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
  const checkLen = Math.min(buf.length, 4096);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) {
      return {
        kind: 'binary',
        name: realName,
        path: real,
        ext,
        size: st.size,
        truncated,
        text: '',
        totalLines: 0,
        startLine,
        endLine,
      };
    }
  }
  const text = buf.toString('utf-8');
  const totalLines = text ? text.split(/\r?\n/).length : 0;
  const clampedStart = startLine != null ? (totalLines > 0 ? Math.min(startLine, totalLines) : startLine) : null;
  const clampedEnd = endLine != null ? (totalLines > 0 ? Math.min(Math.max(endLine, clampedStart || endLine), totalLines) : Math.max(endLine, clampedStart || endLine)) : null;
  return {
    kind: 'text',
    name: realName,
    path: real,
    ext,
    size: st.size,
    truncated,
    text,
    totalLines,
    startLine: clampedStart,
    endLine: clampedEnd,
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

function getUploadsDir() {
  const dirs = findAppDataDirs();
  if (!dirs.length) return '';
  return join(dirs[0], 'sidecar_data', 'swarm-studio', 'uploads');
}

function isWithinDir(baseDir, candidate) {
  if (!baseDir || !candidate) return false;
  try {
    const realBase = realpathSync(baseDir);
    const realTarget = realpathSync(candidate);
    const prefix = realBase.endsWith(sep) ? realBase : realBase + sep;
    return process.platform === 'win32'
      ? realTarget.toLowerCase().startsWith(prefix.toLowerCase())
      : realTarget.startsWith(prefix);
  } catch {
    return false;
  }
}

function formatAttachmentsSuffix(attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return '';
  const uploadsDir = getUploadsDir();
  if (!uploadsDir) return '';
  const lines = [];
  for (const item of attachments.slice(0, 10)) {
    const rawPath = typeof item === 'string' ? item : item?.path;
    if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) continue;
    const resolved = resolvePath(rawPath);
    if (!isWithinDir(uploadsDir, resolved)) continue;
    lines.push(`[Attached file: ${resolved}]`);
  }
  return lines.length ? `\n\n${lines.join('\n')}` : '';
}

export function findAgentApiBinary() {
  const envExe = String(process.env.ANTIGRAVITY_AGENTAPI_EXE || '').trim();
  if (envExe && existsSync(envExe)) return envExe;
  const names = process.platform === 'win32' ? ['agentapi.exe', 'agentapi'] : ['agentapi'];
  const pathDirs = String(process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':');
  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const name of names) {
      const full = join(dir, name);
      if (existsSync(full)) return full;
    }
  }
  return '';
}

export function hasDesktopBridgeEnv() {
  return Boolean(
    (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) ||
    findAgentApiBinary()
  );
}

export function findAgyBinary() {
  const candidates = [];
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      candidates.push(join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'));
    }
    candidates.push(join(homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe'));
    candidates.push('agy.exe', 'agy');
  } else {
    candidates.push(join(homedir(), '.local', 'bin', 'agy'));
    candidates.push('/usr/local/bin/agy', '/opt/homebrew/bin/agy', 'agy');
  }
  for (const c of candidates) {
    if (isAbsolute(c)) {
      if (existsSync(c)) return c;
    } else {
      const pathDirs = String(process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':');
      for (const dir of pathDirs) {
        if (!dir) continue;
        const full = join(dir, c);
        if (existsSync(full)) return full;
      }
    }
  }
  return '';
}

function parseSkillFrontmatter(filePath, fallbackName) {
  let raw = '';
  try {
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(2048);
      const n = readSync(fd, buf, 0, 2048, 0);
      raw = buf.subarray(0, n).toString('utf-8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  let name = fallbackName;
  let description = '';
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (fmMatch) {
    const fm = fmMatch[1];
    const nm = /^name:\s*(.+)$/m.exec(fm);
    if (nm) name = unquote(nm[1].trim()) || name;
    const dm = /^description:\s*(.+)$/m.exec(fm);
    if (dm) {
      const val = dm[1].trim();
      if (val && val !== '>' && val !== '>-' && val !== '|') {
        description = unquote(val);
      } else {
        const idx = fm.indexOf(dm[0]);
        const rest = fm.slice(idx + dm[0].length).split(/\r?\n/);
        const acc = [];
        for (const l of rest) {
          if (/^\s+\S/.test(l)) acc.push(l.trim());
          else if (l.trim()) break;
        }
        description = acc.join(' ');
      }
    }
  }
  return {
    cmd: `/${name}`,
    name,
    description: oneLine(description || `Installed skill: ${name}`, 140),
    category: 'skill',
    ptyOnly: false,
  };
}

export function listSlashCommands() {
  const commands = [
    { cmd: '/btw', name: 'btw', description: 'Ask a quick parallel side question right inside Workspace (no terminal popup)', category: 'command', ptyOnly: false },
    { cmd: '/plan', name: 'plan', description: 'Create a careful step-by-step plan before making edits', category: 'command', ptyOnly: false },
    { cmd: '/swarm', name: 'swarm', description: 'Coordinate multiple parallel agents on a shared board', category: 'command', ptyOnly: false },
    { cmd: '/boost', name: 'boost', description: 'Deep thinking, strategic planning, and rigorous verification', category: 'command', ptyOnly: false },
    { cmd: '/goal', name: 'goal', description: 'Autonomously work until the goal is fully achieved', category: 'command', ptyOnly: false },
    { cmd: '/grill-me', name: 'grill-me', description: 'Align on design decisions through an interactive interview', category: 'command', ptyOnly: false },
    { cmd: '/compact', name: 'compact', description: 'Summarize long context to free up the context window', category: 'command', ptyOnly: false },
    { cmd: '/schedule', name: 'schedule', description: 'Run an instruction on a recurring schedule or one-time timer', category: 'command', ptyOnly: false },
    { cmd: '/learn', name: 'learn', description: 'Persist lessons or setup instructions for future tasks', category: 'command', ptyOnly: false },
    { cmd: '/teamwork', name: 'teamwork', description: 'Delegate a large project across a team of autonomous agents', category: 'command', ptyOnly: false },
    { cmd: '/browser', name: 'browser', description: 'Browse, search, or interact with live web pages', category: 'command', ptyOnly: false },
    { cmd: '/model', name: 'model', description: 'Switch the active model mid-session (agy PTY)', category: 'command', ptyOnly: true },
    { cmd: '/effort', name: 'effort', description: 'Adjust reasoning effort level: low/medium/high/xhigh/max (agy PTY)', category: 'command', ptyOnly: true },
    { cmd: '/usage', name: 'usage', description: 'Show plan quota and usage summary (agy PTY)', category: 'command', ptyOnly: true },
    { cmd: '/clear', name: 'clear', description: 'Start a fresh session in agy CLI (agy PTY)', category: 'command', ptyOnly: true },
  ];

  const seenSkills = new Set();
  const skills = [];
  const cfgRoot = join(homedir(), '.gemini', 'config');

  const scanSkillRoot = (rootDir) => {
    for (const entry of safeReaddir(rootDir)) {
      if (entry.startsWith('.') || seenSkills.has(entry)) continue;
      const skillFile = join(rootDir, entry, 'SKILL.md');
      if (!existsSync(skillFile)) continue;
      const parsed = parseSkillFrontmatter(skillFile, entry);
      if (parsed && !seenSkills.has(parsed.name)) {
        seenSkills.add(parsed.name);
        skills.push(parsed);
      }
    }
  };

  scanSkillRoot(join(cfgRoot, 'skills'));
  const pluginsRoot = join(cfgRoot, 'plugins');
  for (const pluginName of safeReaddir(pluginsRoot)) {
    if (pluginName.startsWith('.')) continue;
    scanSkillRoot(join(pluginsRoot, pluginName, 'skills'));
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));
  return { commands, skills };
}

export function saveUpload({ name = 'attachment', mimeType = 'application/octet-stream', dataBase64 = '' } = {}) {
  const uploadsDir = getUploadsDir();
  if (!uploadsDir) return { ok: false, status: 500, error: 'AppData directory unavailable.' };
  const rawB64 = String(dataBase64 || '').replace(/^data:[^;]+;base64,/i, '').trim();
  if (!rawB64) return { ok: false, status: 400, error: 'Missing file data.' };

  let buf;
  try {
    buf = Buffer.from(rawB64, 'base64');
  } catch {
    return { ok: false, status: 400, error: 'Invalid base64 payload.' };
  }
  if (!buf.length) return { ok: false, status: 400, error: 'Uploaded file is empty.' };
  if (buf.length > UPLOAD_MAX_BYTES) {
    return { ok: false, status: 413, error: 'File exceeds 8 MB upload limit.' };
  }

  const safeOrig = basename(String(name || 'file')).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 80) || 'file';
  const fileName = `${Date.now()}-${randomBytes(4).toString('hex')}-${safeOrig}`;
  try {
    mkdirSync(uploadsDir, { recursive: true });
    const fullPath = join(uploadsDir, fileName);
    writeFileSync(fullPath, buf);
    const cleanMime = String(mimeType || 'application/octet-stream').slice(0, 120);
    const isImage = /^image\//i.test(cleanMime) || /\.(png|jpe?g|webp|gif|svg)$/i.test(safeOrig);
    return {
      ok: true,
      status: 200,
      fileName,
      name: safeOrig,
      path: fullPath,
      size: buf.length,
      mimeType: cleanMime,
      isImage,
      previewUrl: isImage ? `/api/uploads/preview?name=${encodeURIComponent(fileName)}` : '',
    };
  } catch (err) {
    return { ok: false, status: 500, error: err?.message || 'Could not save uploaded file.' };
  }
}

export function readUploadPreview(fileName) {
  const safeName = String(fileName || '').trim();
  if (!safeName || !UPLOAD_FILE_RE.test(safeName)) {
    return { error: 'Invalid upload filename', status: 400 };
  }
  const uploadsDir = getUploadsDir();
  if (!uploadsDir) return null;
  const fullPath = join(uploadsDir, safeName);
  if (!existsSync(fullPath) || !isWithinDir(uploadsDir, fullPath)) return null;
  try {
    const st = statSync(fullPath);
    if (!st.isFile() || st.size > UPLOAD_MAX_BYTES) return null;
    const dot = safeName.lastIndexOf('.');
    const ext = dot >= 0 ? safeName.slice(dot).toLowerCase() : '';
    const contentType = IMG_EXT_MAP[ext] || 'application/octet-stream';
    return { buffer: readFileSync(fullPath), contentType, size: st.size, name: safeName };
  } catch {
    return null;
  }
}

export async function createProject({ folderPath = '', createDir = false, runAgyInit = false } = {}) {
  hydrateMetaCache();
  const raw = String(folderPath || '').trim();
  if (!raw || raw.includes('\0')) {
    return { ok: false, status: 400, error: 'Project folder path is required.' };
  }
  if (!isAbsolute(raw)) {
    return { ok: false, status: 400, error: 'Folder path must be absolute.' };
  }
  const segs = raw.split(/[\\/]+/);
  if (segs.includes('..')) {
    return { ok: false, status: 400, error: 'Path traversal segments (..) are not allowed.' };
  }
  const resolved = resolvePath(raw);
  try {
    if (!existsSync(resolved)) {
      if (createDir) {
        mkdirSync(resolved, { recursive: true });
      } else {
        return { ok: false, status: 400, error: 'Folder does not exist. Check "Create folder if missing".' };
      }
    }
    if (!statSync(resolved).isDirectory()) {
      return { ok: false, status: 400, error: 'Selected path is not a directory.' };
    }
  } catch (err) {
    return { ok: false, status: 400, error: err?.message || 'Invalid folder path.' };
  }

  const norm = resolved.replace(/\\/g, '/').toLowerCase();
  const projectId = `local-${createHash('sha256').update(norm).digest('hex').slice(0, 12)}`;
  const name = basename(resolved) || resolved;
  const info = { name, workspacePath: resolved };
  projectMetaCache.set(projectId, info);
  scheduleSaveMetaCache();

  let agyNote = '';
  if (runAgyInit) {
    const agyBin = findAgyBinary();
    if (!agyBin) {
      agyNote = 'Saved locally. agy binary not found in PATH.';
    } else {
      agyNote = 'Saved locally. Launch agy PTY in this project to initialize an interactive CLI project.';
    }
  }

  return {
    ok: true,
    status: 200,
    project: {
      id: projectId,
      name,
      workspacePath: resolved,
      count: 0,
      runningCount: 0,
      btwCount: 0,
      latestUpdatedAt: Date.now(),
    },
    agyNote,
  };
}

export async function pickFolderNative() {
  if (process.platform !== 'win32') {
    return { ok: false, status: 501, error: 'Native folder picker is supported on Windows.' };
  }
  const psScript = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$dlg.Description = 'Select project folder for Swarm Studio'",
    '$dlg.ShowNewFolderButton = $true',
    'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }',
  ].join('; ');
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', psScript],
      { timeout: 60000, windowsHide: false }
    );
    const picked = String(stdout || '').trim();
    if (!picked) return { ok: false, cancelled: true, status: 200 };
    return { ok: true, path: picked, status: 200 };
  } catch (err) {
    return { ok: false, status: 500, error: err?.message || 'Folder picker failed.' };
  }
}

export async function createSession({
  projectId = '',
  title = '',
  model = '',
  prompt = '',
  attachments = [],
} = {}) {
  const cleanModel = String(model || '').trim();
  if (!isValidModelId(cleanModel)) {
    return { ok: false, status: 400, error: 'Unsupported model selection.' };
  }
  const cleanProj = String(projectId || '').trim();
  const isLocalProj = /^local-[0-9a-f]{12}$/i.test(cleanProj);
  if (cleanProj && cleanProj !== 'outside-of-project' && !isLocalProj && !isValidId(cleanProj)) {
    return { ok: false, status: 400, error: 'Invalid projectId.' };
  }
  const cleanTitle = String(title || '').trim().slice(0, 160);
  const attachSuffix = formatAttachmentsSuffix(attachments);
  const cleanPrompt = `${String(prompt || '').trim()}${attachSuffix}`.trim().slice(0, 14000);

  const payload = {};
  if (cleanProj && cleanProj !== 'outside-of-project' && !isLocalProj) payload.projectId = cleanProj;
  if (cleanTitle) payload.title = cleanTitle;
  if (cleanModel) payload.model = cleanModel;
  if (cleanPrompt) payload.prompt = [{ text: cleanPrompt }];

  const hasLs = Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN);
  if (hasLs) {
    const res = await lsPost('CreateConversation', payload, 5000);
    if (res) {
      lsListCache.at = 0;
      diskScanCache.at = 0;
      const conversation = res.conversation || res;
      if (isLocalProj && conversation?.id) {
        rememberConvMeta(conversation.id, { projectId: cleanProj });
      }
      return { ok: true, status: 200, conversation };
    }
  }
  const agentApiExe = findAgentApiBinary();
  if (agentApiExe) {
    const useEnvPrefix = Boolean(
      process.env.ANTIGRAVITY_AGENTAPI_EXE &&
      agentApiExe === String(process.env.ANTIGRAVITY_AGENTAPI_EXE).trim()
    );
    const args = useEnvPrefix ? ['agentapi', 'new-conversation'] : ['new-conversation'];
    args.push(cleanPrompt || cleanTitle || 'New conversation');
    try {
      await execFileAsync(agentApiExe, args, { timeout: 15000, windowsHide: true });
      lsListCache.at = 0;
      diskScanCache.at = 0;
      return { ok: true, status: 200, mode: 'agentapi', conversation: {} };
    } catch (err) {
      return { ok: false, status: 502, error: err?.message || 'Failed to create conversation via agentapi.' };
    }
  }
  return { ok: false, status: 503, error: 'Could not reach Antigravity ConversationService.' };
}

export async function sendSessionMessage({ conversationId = '', message = '', model = '', attachments = [] } = {}) {
  const safeId = String(conversationId || '').trim();
  const attachSuffix = formatAttachmentsSuffix(attachments);
  const cleanMsg = `${String(message || '').trim()}${attachSuffix}`.trim().slice(0, 14000);
  const cleanModel = String(model || '').trim();
  if (!safeId || !isValidId(safeId)) {
    return { ok: false, status: 400, error: 'Invalid conversationId.' };
  }
  if (!cleanMsg) {
    return { ok: false, status: 400, error: 'Message cannot be empty.' };
  }
  if (cleanModel && !isValidModelId(cleanModel)) {
    return { ok: false, status: 400, error: 'Unsupported model selection.' };
  }
  if (!hasDesktopBridgeEnv()) {
    const loc = locateConversationAppData(safeId);
    const isCli = Boolean(loc?.appData && String(loc.appData).toLowerCase().includes('cli'));
    const agyBin = isCli ? findAgyBinary() : null;
    if (isCli && agyBin) {
      const cliArgs = ['--conversation', safeId, '-p', cleanMsg];
      if (cleanModel) cliArgs.push('--model', cleanModel);
      try {
        const child = spawn(agyBin, cliArgs, { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
        return { ok: true, status: 200, mode: 'agy-cli' };
      } catch (err) {
        return { ok: false, status: 502, error: err?.message || 'Failed to launch agy CLI.' };
      }
    }
    return {
      ok: false,
      status: 503,
      needsBridge: true,
      error: 'Desktop conversation needs Antigravity Sidecar Bridge (click 🌐 in topbar to connect) or open agy PTY.',
    };
  }
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const file = exe || findAgentApiBinary() || 'agentapi';
  const baseArgs = exe ? ['agentapi', 'send-message'] : ['send-message'];
  const argsWithUser = [...baseArgs, '--as-user'];
  if (cleanModel) argsWithUser.push(`--model=${cleanModel}`);
  argsWithUser.push(safeId, cleanMsg);
  try {
    await execFileAsync(file, argsWithUser, { timeout: 10000, windowsHide: true });
    return { ok: true, status: 200 };
  } catch (err) {
    const outErr = `${err?.stderr || ''}\n${err?.stdout || ''}`.trim();
    const outErrLower = outErr.toLowerCase();
    const extractAgentApiErr = (rawOut, fallbackErr) => {
      for (const candidate of [rawOut, String(fallbackErr?.stdout || ''), String(fallbackErr?.stderr || '')]) {
        const t = candidate.trim();
        if (t.startsWith('{')) {
          try {
            const parsed = JSON.parse(t);
            if (parsed?.error) return String(parsed.error);
          } catch { /* ignore */ }
        }
      }
      return rawOut || fallbackErr?.message || 'Failed to send message.';
    };
    if (!cleanModel && (outErrLower.includes('unknown flag') || outErrLower.includes('only be used by a sidecar'))) {
      const fallbackArgs = [...baseArgs, safeId, cleanMsg];
      try {
        await execFileAsync(file, fallbackArgs, { timeout: 10000, windowsHide: true });
        return { ok: true, status: 200 };
      } catch (retryErr) {
        const retryOut = `${retryErr?.stderr || ''}\n${retryErr?.stdout || ''}`.trim();
        return { ok: false, status: 502, error: extractAgentApiErr(retryOut, retryErr) };
      }
    }
    return { ok: false, status: 502, error: extractAgentApiErr(outErr, err) };
  }
}

let modelUsageCache = { at: 0, payload: null };
const MODEL_USAGE_TTL_MS = 30000;

export async function getModelUsage({ force = false } = {}) {
  const now = Date.now();
  if (!force && modelUsageCache.payload && now - modelUsageCache.at < MODEL_USAGE_TTL_MS) {
    return modelUsageCache.payload;
  }
  const bin = findAgyBinary();
  if (!bin) {
    return { ok: false, error: 'agy CLI not found', groups: [] };
  }
  try {
    const { stdout } = await execFileAsync(bin, ['usage', '--json'], {
      timeout: 10000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    const parsed = JSON.parse(String(stdout || '{}'));
    const data = parsed?.command?.data || {};
    const rawGroups = Array.isArray(data.groups) ? data.groups : [];
    const groups = rawGroups.map((g) => ({
      name: String(g?.name || 'Models'),
      description: String(g?.description || ''),
      buckets: (Array.isArray(g?.buckets) ? g.buckets : []).map((b) => {
        const win = String(b?.window || '');
        const label = win === 'weekly' ? 'Weekly limit' : win === '5h' ? '5h limit' : String(b?.name || win || 'Limit');
        const disabled = Boolean(b?.disabled);
        const frac = Number.isFinite(b?.remaining_fraction) ? Math.max(0, Math.min(1, b.remaining_fraction)) : 0;
        const resetTime = typeof b?.reset_time === 'string' ? b.reset_time : '';
        const resetTs = resetTime ? Date.parse(resetTime) || 0 : 0;
        return {
          id: String(b?.id || ''),
          window: win,
          label,
          remainingFraction: frac,
          remainingPct: Math.round(frac * 100),
          resetTime,
          resetTs,
          disabled,
          description: String(b?.description || ''),
        };
      }),
    }));
    const payload = {
      ok: true,
      fetchedAt: now,
      description: String(data.description || ''),
      groups,
    };
    modelUsageCache = { at: now, payload };
    return payload;
  } catch (err) {
    const msg = String(err?.stderr || err?.message || 'Failed to read model usage').trim();
    return { ok: false, error: msg.slice(0, 260), groups: [] };
  }
}

let agyModelsCache = { at: 0, payload: null };
const AGY_MODELS_TTL_MS = 5 * 60 * 1000;

export async function getAgyModels({ force = false } = {}) {
  const now = Date.now();
  if (!force && agyModelsCache.payload && now - agyModelsCache.at < AGY_MODELS_TTL_MS) {
    return agyModelsCache.payload;
  }
  const bin = findAgyBinary();
  if (!bin) return { ok: false, error: 'agy CLI not found', models: [] };
  try {
    const { stdout } = await execFileAsync(bin, ['models'], {
      timeout: 12000,
      maxBuffer: 512 * 1024,
      windowsHide: true,
    });
    const models = [];
    for (const rawLine of String(stdout || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || !line.includes('\t')) continue;
      const [id, ...rest] = line.split('\t');
      const cleanId = id.trim();
      const label = rest.join(' ').trim() || cleanId;
      if (cleanId) models.push({ id: cleanId, label });
    }
    const payload = { ok: true, fetchedAt: now, models };
    agyModelsCache = { at: now, payload };
    return payload;
  } catch (err) {
    return { ok: false, error: String(err?.message || 'Failed to list agy models').slice(0, 200), models: [] };
  }
}

export async function getAgyServerStatus() {
  const bin = findAgyBinary();
  if (!bin) return { ok: false, running: false, statusText: 'agy CLI not found' };
  try {
    const { stdout, stderr } = await execFileAsync(bin, ['server', 'status'], {
      timeout: 8000,
      windowsHide: true,
    });
    const text = `${stdout || ''} ${stderr || ''}`.trim();
    const lower = text.toLowerCase();
    const running = lower.includes('running') || (lower.includes('active') && !lower.includes('inactive'));
    return { ok: true, running, statusText: oneLine(text || (running ? 'active' : 'inactive'), 180) };
  } catch (err) {
    const text = `${err?.stdout || ''} ${err?.stderr || err?.message || ''}`.trim();
    const lower = text.toLowerCase();
    const running = lower.includes('running') || (lower.includes('active') && !lower.includes('inactive'));
    return { ok: true, running, statusText: oneLine(text || 'inactive', 180) };
  }
}

export async function controlAgyServer(action = 'status') {
  const clean = String(action || '').trim().toLowerCase();
  if (clean === 'status') return getAgyServerStatus();
  if (!['start', 'stop', 'restart'].includes(clean)) {
    return { ok: false, status: 400, error: 'Unsupported server action.' };
  }
  const bin = findAgyBinary();
  if (!bin) return { ok: false, status: 404, error: 'agy CLI not found.' };
  try {
    const { stdout, stderr } = await execFileAsync(bin, ['server', clean], {
      timeout: 15000,
      windowsHide: true,
    });
    const st = await getAgyServerStatus();
    const note = oneLine(`${stdout || ''} ${stderr || ''}`.trim(), 180);
    return { ...st, ok: true, status: 200, action: clean, note };
  } catch (err) {
    return { ok: false, status: 500, error: oneLine(String(err?.stderr || err?.message || 'Server command failed'), 200) };
  }
}

// ---------------------------------------------------------------------------
// Reversible Trash Store (soft delete / restore / permanent delete)
// ---------------------------------------------------------------------------

function getTrashFilePath() {
  const dirs = findAppDataDirs();
  if (!dirs.length) return '';
  return join(dirs[0], 'sidecar_data', 'swarm-studio', 'trash.json');
}

function loadTrashMap() {
  const file = getTrashFilePath();
  if (!file) return {};
  try {
    const raw = readFileSync(file, 'utf-8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.items === 'object' && parsed.items ? parsed.items : {};
  } catch {
    return {};
  }
}

function saveTrashMap(map) {
  const file = getTrashFilePath();
  if (!file) throw new Error('Swarm Studio app data directory not found.');
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  try {
    writeFileSync(tmp, JSON.stringify({ items: map }, null, 2), 'utf-8');
    renameSync(tmp, file);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export async function lsSessionAction({ action = '', conversationId = '' } = {}) {
  const cleanAction = String(action || '').trim().toLowerCase();
  const convId = String(conversationId || '').trim();
  if (!isValidId(convId)) return { ok: false, status: 400, error: 'Invalid conversationId.' };
  if (!process.env.ANTIGRAVITY_LS_ADDRESS || !process.env.ANTIGRAVITY_CSRF_TOKEN) {
    return { ok: false, status: 503, error: 'Antigravity LS environment not available.' };
  }
  let res = null;
  if (cleanAction === 'archive') {
    res = await lsPost('UpdateConversation', { conversationId: convId, annotations: { archived: true } }, 5000);
  } else if (cleanAction === 'unarchive') {
    res = await lsPost('UpdateConversation', { conversationId: convId, annotations: { archived: false } }, 5000);
  } else if (cleanAction === 'delete') {
    res = await lsPost('DeleteConversation', { conversationId: convId }, 5000);
  } else {
    return { ok: false, status: 400, error: 'Unsupported LS action.' };
  }
  if (!res) return { ok: false, status: 502, error: `LS ${cleanAction} failed.` };
  lsListCache.at = 0;
  diskScanCache.at = 0;
  return { ok: true, status: 200 };
}

export async function deleteSession({ conversationId = '', permanent = false } = {}) {
  const convId = String(conversationId || '').trim();
  if (!isValidId(convId)) return { ok: false, status: 400, error: 'Invalid conversationId.' };
  const trashMap = loadTrashMap();
  const existing = trashMap[convId] || null;
  const loc = locateConversationAppData(convId);
  const source = loc?.appData
    ? (String(loc.appData).toLowerCase().includes('cli') ? 'cli' : 'desktop')
    : (existing?.source || 'desktop');

  if (!permanent) {
    const persisted = persistedConvMeta.get(convId);
    const head = loc?.transcriptPath ? readSessionHead(loc.appData, convId, statOf(loc.transcriptPath)) : { title: '' };
    const projectId = persisted?.projectId || existing?.projectId || 'outside-of-project';
    const info = getCachedProjectInfo(projectId);
    const title = persisted?.title || existing?.title || head.title || `Conversation ${convId.slice(0, 8)}`;
    let archivedOnLs = Boolean(existing?.archivedOnLs);
    if (source !== 'cli' && !archivedOnLs && process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
      const lsRes = await lsSessionAction({ action: 'archive', conversationId: convId });
      archivedOnLs = Boolean(lsRes.ok);
    }
    const entry = {
      id: convId,
      title,
      projectId,
      projectName: info.name,
      source,
      deletedAt: Date.now(),
      archivedOnLs,
    };
    trashMap[convId] = entry;
    saveTrashMap(trashMap);
    diskScanCache.at = 0;
    return { ok: true, status: 200, trashed: true, archivedOnLs, item: entry };
  }

  if (source === 'cli') {
    const bin = findAgyBinary();
    if (!bin) return { ok: false, status: 404, error: 'agy executable not found.' };
    try {
      await execFileAsync(bin, ['conversations', 'clean', '--yes', convId], { timeout: 20000, windowsHide: true });
    } catch (err) {
      const errTxt = String(err?.stderr || err?.stdout || err?.message || '');
      if (!errTxt.toLowerCase().includes('not found')) {
        return { ok: false, status: 502, error: oneLine(errTxt || 'agy conversations clean failed', 240) };
      }
    }
    // `agy conversations clean` removes the CLI index entry but may leave the brain/<id> folder on disk.
    if (loc?.appData && String(loc.appData).toLowerCase().includes('cli') && isValidId(convId)) {
      const brainRoot = join(loc.appData, 'brain');
      const convDir = join(brainRoot, convId);
      if (existsSync(convDir) && isWithinDir(brainRoot, convDir)) {
        try { rmSync(convDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  } else {
    const lsRes = await lsSessionAction({ action: 'delete', conversationId: convId });
    if (!lsRes.ok) return lsRes;
  }
  delete trashMap[convId];
  saveTrashMap(trashMap);
  diskScanCache.at = 0;
  return { ok: true, status: 200, permanent: true, conversationId: convId };
}

export async function restoreSession({ conversationId = '', restoreAll = false } = {}) {
  const trashMap = loadTrashMap();
  const ids = restoreAll ? Object.keys(trashMap) : (isValidId(conversationId) ? [String(conversationId).trim()] : []);
  if (!restoreAll && !ids.length) return { ok: false, status: 400, error: 'Invalid conversationId.' };
  const restored = [];
  for (const id of ids) {
    const entry = trashMap[id];
    if (!entry) continue;
    if ((entry.archivedOnLs || entry.source !== 'cli') && process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
      await lsSessionAction({ action: 'unarchive', conversationId: id });
    }
    delete trashMap[id];
    restored.push(id);
  }
  saveTrashMap(trashMap);
  diskScanCache.at = 0;
  return { ok: true, status: 200, restored };
}

export async function emptyTrash() {
  const ids = Object.keys(loadTrashMap());
  const deleted = [];
  const failed = [];
  for (const id of ids) {
    const out = await deleteSession({ conversationId: id, permanent: true });
    if (out.ok) deleted.push(id);
    else failed.push({ id, error: out.error || 'Delete failed' });
  }
  return { ok: failed.length === 0, status: 200, deleted, failed };
}
