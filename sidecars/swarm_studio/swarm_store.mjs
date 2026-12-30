/**
 * Swarm Studio read-only data engine.
 *
 * Scans Antigravity brain directories safely (realpath containment), caches
 * parsed JSON/JSONL/transcript tails by mtime:size:ino, and produces enriched
 * snapshots for all 4 themes and all 5 views (Overview, Hierarchy, Board,
 * Graph, Timeline).
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path';

const ID_RE = /^[0-9a-f-]{8,}$/i;
const V1_REALM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const V2_HINT_RE = /^[A-Za-z0-9_-]{1,255}$/;
const V1_ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/;
const V1_LEAF_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const NAME_RUNE = /[\p{L}\p{Nd}_-]/u;
const ROLE_WORKER_RE = /^(?:narrator|monitor)(?:-\d+)?$/;
const DONE_TAG_RE = /\[\s*done\s*\]/i;
const DONE_RE = /\[\s*done\s*\]|\b(?:100%\s+PASS|ALL\s+PASS|verified\s+complete|ready\s+to\s+ship|completed\s+successfully)\b/i;
const BLOCKED_RE = /\[\s*blocked\s*\]|\b(?:BLOCKED|FATAL)\s*:|\bfailed\s+twice\b|\bcannot\s+proceed\b/i;
const QUOTA_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;
const BACKGROUND_TASK_RE = /background task with task id: (\S+)/;
const TASKS_STOPPED_RE = /^\[Notice\] All your (?:subagents and )?background tasks have been stopped/;
const SYSTEM_MSG_TAG = '\n<SYSTEM_MESSAGE>\n';
const MESSAGE_ENVELOPE_RE = /^\[Message\] (?:timestamp=\S+ )?sender=(\S+) (?:priority=\S+ )?content=([\s\S]*)$/;
const SEQ_REF_RE = /#(\d{1,6})\b/g;
const SHOT_RE = /^\s*(?:[-*]\s*)?screenshot:\s*`?([A-Za-z]:[\\/][^\s`|]+\.(?:png|jpe?g|webp)|\/[^\s`|]+\.(?:png|jpe?g|webp))`?\s*(?:\|\s*(.+?))?\s*$/gim;

const FS_META_TTL_MS = 2000;
const ROSTER_SCAN_TTL_MS = 3000;
const STUCK_MS = 10 * 60 * 1000;
const STEP_ERROR_SETTLE_MS = 60 * 1000;
const TRANSCRIPT_TAIL_BYTES = 96 * 1024;
const TRANSCRIPT_MAX_TAIL_BYTES = 512 * 1024;
const BOARD_RAW_MAX_BYTES = 180 * 1024;
const SPAN_MERGE_GAP_MS = 3 * 60 * 1000;
const DEFAULT_SPAN_MIN_MS = 60 * 1000;
const MAX_POSTED_FRAMES = 24;

const BOARD_ACTIVITY = {
  swarm_wait: 'Waiting for posts',
  read_board: 'Reading the board',
  post_message: 'Posting to the board',
};

const FRAME_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

// ---------------------------------------------------------------------------
// Small LRU & stat helpers
// ---------------------------------------------------------------------------

function lruSet(map, key, val, limit) {
  map.delete(key);
  map.set(key, val);
  if (map.size > limit) map.delete(map.keys().next().value);
}

function statOf(path) {
  try {
    const s = statSync(path);
    return { mtime: Math.floor(s.mtimeMs), size: s.size, ino: s.ino };
  } catch {
    return { mtime: 0, size: -1, ino: 0 };
  }
}

function safeReaddir(path) {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function isQualifiedId(id) {
  if (typeof id !== 'string' || id.includes('..')) return false;
  const parts = id.split('/');
  if (parts[0] === 'v1' && parts.length === 4) {
    return V1_REALM_RE.test(parts[1]) && V1_ACTOR_RE.test(parts[2]) && V1_LEAF_RE.test(parts[3]);
  }
  if (parts[0] === 'v2' && parts.length === 5) {
    return (
      V1_REALM_RE.test(parts[1]) &&
      V1_ACTOR_RE.test(parts[2]) &&
      V2_HINT_RE.test(parts[3]) &&
      V1_LEAF_RE.test(parts[4])
    );
  }
  return false;
}

export const isValidId = (id) => typeof id === 'string' && (ID_RE.test(id) || isQualifiedId(id));

// ---------------------------------------------------------------------------
// App data discovery & brain containment
// ---------------------------------------------------------------------------

const brainPrefixes = new Map();
const safeBrainPaths = new Map();
let appDataCache = { key: '', at: 0, dirs: [] };

function sidecarAppDataDir() {
  const raw = process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  if (!raw) return null;
  if (raw.trim() !== raw || /[\0,;]/.test(raw) || !isAbsolute(raw)) return '';
  const rest = /^[A-Za-z]:[\\/]/.test(raw) ? raw.slice(2) : raw;
  return rest.includes(':') ? '' : resolvePath(raw);
}

function resolveAppDataDirs() {
  const override = sidecarAppDataDir();
  if (override !== null) {
    return override && existsSync(join(override, 'brain')) ? [override] : [];
  }
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      if (existsSync(join(appData, 'brain'))) return [appData];
    }
  }
  const root = join(homedir(), '.gemini');
  return safeReaddir(root)
    .sort()
    .map((name) => join(root, name))
    .filter((c) => existsSync(join(c, 'brain')));
}

export function findAppDataDirs() {
  const now = Date.now();
  const key = `${process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR || ''}\0${process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || ''}`;
  if (appDataCache.key === key && now - appDataCache.at < FS_META_TTL_MS) return appDataCache.dirs;
  const dirs = resolveAppDataDirs();
  if (dirs.length) appDataCache = { key, at: now, dirs };
  return dirs;
}

function brainPrefix(appData) {
  const now = Date.now();
  const hit = brainPrefixes.get(appData);
  if (hit && now - hit.at < FS_META_TTL_MS) return hit.prefix;
  try {
    const real = realpathSync(join(appData, 'brain'));
    const prefix = real.endsWith(sep) ? real : real + sep;
    lruSet(brainPrefixes, appData, { prefix, at: now }, 64);
    return prefix;
  } catch {
    brainPrefixes.delete(appData);
    return '';
  }
}

function withinBrain(appData, targetPath, fileOnly = false) {
  const prefix = appData && targetPath ? brainPrefix(appData) : '';
  if (!prefix) return false;
  const ck = `${prefix}\0${targetPath}`;
  let s;
  try {
    s = statSync(targetPath);
  } catch {
    safeBrainPaths.delete(ck);
    return false;
  }
  const isFile = s.isFile();
  const now = Date.now();
  if (fileOnly && !isFile) {
    safeBrainPaths.delete(ck);
    return false;
  }
  const hit = safeBrainPaths.get(ck);
  if (hit && hit.dev === s.dev && hit.ino === s.ino && now - hit.at < FS_META_TTL_MS) {
    lruSet(safeBrainPaths, ck, hit, 4096);
    return true;
  }
  try {
    const real = realpathSync(targetPath);
    const matches = process.platform === 'win32'
      ? real.toLowerCase().startsWith(prefix.toLowerCase())
      : real.startsWith(prefix);
    if (!matches) {
      safeBrainPaths.delete(ck);
      return false;
    }
  } catch {
    safeBrainPaths.delete(ck);
    return false;
  }
  lruSet(safeBrainPaths, ck, { dev: s.dev, ino: s.ino, at: now }, 4096);
  return true;
}

function brainPath(appData, id, ...rel) {
  if (!appData || !isValidId(id)) return null;
  const root = resolvePath(appData, 'brain');
  const sub = resolvePath(root, ...id.split('/'));
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  const inside = process.platform === 'win32'
    ? sub.toLowerCase().startsWith(rootPrefix.toLowerCase())
    : sub.startsWith(rootPrefix);
  return inside ? join(sub, ...rel) : null;
}

const swarmDir = (appData, conv) => brainPath(appData, conv, '.system_generated', 'swarm');
const transcriptPath = (appData, conv) => brainPath(appData, conv, '.system_generated', 'logs', 'transcript.jsonl');
const messagesDir = (appData, conv) => brainPath(appData, conv, '.system_generated', 'messages');
const okBrainFile = (appData, path) => Boolean(path && withinBrain(appData, path, true));

// ---------------------------------------------------------------------------
// File / Board / Transcript caches
// ---------------------------------------------------------------------------

const fileCache = new Map();
const boardCache = new Map();
const transcriptCache = new Map();
const undeliveredCache = new Map();

function readCached(path, maxBytes = Infinity) {
  const s = statOf(path);
  if (s.size < 0) {
    fileCache.delete(path);
    return { text: null, ...s };
  }
  if (s.size > maxBytes) {
    fileCache.delete(path);
    return { text: null, tooLarge: true, ...s };
  }
  const key = `${s.mtime}:${s.size}:${s.ino}`;
  const hit = fileCache.get(path);
  if (hit && hit.key === key) {
    lruSet(fileCache, path, hit, 512);
    return { text: hit.text, ...s };
  }
  try {
    const text = readFileSync(path, 'utf-8');
    lruSet(fileCache, path, { key, text }, 512);
    return { text, ...s };
  } catch {
    return { text: null, ...s };
  }
}

function readBrainFile(appData, path, max = Infinity) {
  return okBrainFile(appData, path) ? readCached(path, max) : { text: null, mtime: 0, size: -1, ino: 0 };
}

function parseJsonSafe(text) {
  if (!text) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

function parseBoardTime(t) {
  if (!t || typeof t !== 'string') return NaN;
  const iso = t.includes('T') ? t : t.replace(' ', 'T');
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : NaN;
}

function readBoardCached(appData, path) {
  if (!okBrainFile(appData, path)) return { msgs: [], mtime: 0, size: -1, ino: 0, key: '' };
  const s = statOf(path);
  if (s.size < 0) {
    boardCache.delete(path);
    return { msgs: [], ...s, key: '' };
  }
  const key = `${s.mtime}:${s.size}:${s.ino}`;
  const hit = boardCache.get(path);
  if (hit && hit.key === key) {
    lruSet(boardCache, path, hit, 64);
    return hit;
  }
  let raw = '';
  try {
    raw = readFileSync(path, 'utf-8');
  } catch {
    return { msgs: [], ...s, key: '' };
  }
  const msgs = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const m = JSON.parse(line);
      if (!m || typeof m !== 'object') continue;
      const ts = Number.isFinite(m.ts) ? m.ts : parseBoardTime(m.time);
      msgs.push({
        seq: Number.isFinite(m.seq) ? m.seq : msgs.length + 1,
        agent: typeof m.agent === 'string' ? m.agent : 'unknown',
        text: typeof m.text === 'string' ? m.text : '',
        time: typeof m.time === 'string' ? m.time : '',
        ts: Number.isFinite(ts) ? ts : null,
        channel: typeof m.channel === 'string' && m.channel ? m.channel : 'main',
        kind: typeof m.kind === 'string' ? m.kind : '',
        control: m.control && typeof m.control === 'object' && !Array.isArray(m.control) ? m.control : null,
      });
    } catch {
      // Ignore partial/torn trailing line during live writes.
    }
  }
  const entry = { msgs, mtime: s.mtime, size: s.size, ino: s.ino, key };
  lruSet(boardCache, path, entry, 64);
  return entry;
}

// ---------------------------------------------------------------------------
// Text / Mentions / Model formatting helpers
// ---------------------------------------------------------------------------

function unquote(v) {
  if (typeof v !== 'string') return v == null ? '' : String(v);
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function oneLine(s, maxLen = 96) {
  const out = String(s || '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > maxLen ? `${out.slice(0, maxLen - 1).trimEnd()}…` : out;
}

function capFirst(s) {
  if (!s) return '';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function humanizeModel(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const s = raw.trim().toLowerCase();
  if (s === 'inherit' || s === 'default') return capFirst(s);
  const cleaned = s
    .replace(/^gemini[-_\s]*\d*(?:\.\d+)?[-_\s]*/, '')
    .replace(/^claude[-_\s]*/, 'Claude ')
    .replace(/-/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const tokens = (cleaned || s).split(' ').map((tok) => {
    if (tok === 'xhigh') return 'XHigh';
    if (tok === 'lite') return 'Lite';
    if (tok === 'pro') return 'Pro';
    if (tok === 'flash') return 'Flash';
    if (tok === 'high') return 'High';
    if (tok === 'medium' || tok === 'med') return 'Med';
    if (tok === 'low') return 'Low';
    return capFirst(tok);
  });
  return tokens.join(' ').slice(0, 28);
}

function roleOf(name, m) {
  const r = typeof m?.role === 'string' ? m.role : '';
  if (r && r !== 'worker') return r;
  const match = /^(narrator|monitor)(?:-\d+)?$/.exec(String(name ?? ''));
  return match ? match[1] : r || 'worker';
}

function isRoleWorker(name, m) {
  const r = roleOf(name, m);
  return Boolean((r && r !== 'worker' && r !== 'coordinator') || ROLE_WORKER_RE.test(String(name ?? '')));
}

function namedToken(lowerText, lowerName) {
  if (!lowerName) return false;
  for (let i = lowerText.indexOf('@'); i >= 0; i = lowerText.indexOf('@', i + 1)) {
    if (i > 0) {
      const before = [...lowerText.slice(Math.max(0, i - 2), i)].pop();
      if (NAME_RUNE.test(before)) continue;
    }
    if (!lowerText.startsWith(lowerName, i + 1)) continue;
    const j = i + 1 + lowerName.length;
    if (j >= lowerText.length) return true;
    if (!NAME_RUNE.test(String.fromCodePoint(lowerText.codePointAt(j)))) return true;
  }
  return false;
}

function named(lowerText, lowerName) {
  if (namedToken(lowerText, lowerName)) return true;
  const m = lowerName.match(/^(.+)-\d+$/);
  return m ? namedToken(lowerText, m[1]) : false;
}

function mentionsOf(text, names) {
  const lower = String(text || '').toLowerCase();
  const mentions = [];
  for (const n of names) {
    if (named(lower, String(n).toLowerCase())) mentions.push(n);
  }
  return { mentions, all: named(lower, 'all') };
}

function extractSeqRefs(text, selfSeq, maxSeq) {
  const out = new Set();
  for (const match of String(text || '').matchAll(SEQ_REF_RE)) {
    const n = Number(match[1]);
    if (Number.isInteger(n) && n > 0 && n !== selfSeq && n <= maxSeq) out.add(n);
  }
  return [...out].slice(0, 12);
}

// ---------------------------------------------------------------------------
// Transcript tail reading & activity summarization
// ---------------------------------------------------------------------------

const VALID_STEP_STATUSES = new Set(['pending', 'in_progress', 'done', 'skipped', 'failed']);

function parseChecklistSteps(raw) {
  let list = raw;
  if (typeof list === 'string') {
    const trimmed = list.trim();
    if (!trimmed) return [];
    try {
      list = JSON.parse(trimmed);
      if (typeof list === 'string') {
        list = JSON.parse(list);
      }
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const title = oneLine(typeof item.title === 'string' ? item.title : '', 160);
    if (!title) continue;
    const rawStatus = typeof item.status === 'string' ? item.status.trim().toLowerCase() : 'pending';
    const status = VALID_STEP_STATUSES.has(rawStatus) ? rawStatus : 'pending';
    out.push({ title, status });
    if (out.length >= 20) break;
  }
  return out;
}

function finalizeCompletedChecklistItems(items) {
  if (!Array.isArray(items) || !items.length) return items;
  let inProgress = 0;
  let pending = 0;
  let failed = 0;
  for (const it of items) {
    const st = String(it?.status || 'pending');
    if (st === 'done' || st === 'skipped') continue;
    if (st === 'in_progress') inProgress++;
    else if (st === 'failed') failed++;
    else pending++;
  }
  if (inProgress > 0 && pending === 0 && failed === 0) {
    return items.map((it) => (it?.status === 'in_progress' ? { ...it, status: 'done' } : it));
  }
  return items;
}

function summarizeChecklist(items) {
  if (!Array.isArray(items) || !items.length) return null;
  let done = 0;
  let inProgress = 0;
  let failed = 0;
  let skipped = 0;
  let currentTitle = '';
  let firstPending = '';
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.status === 'done') done++;
    else if (item.status === 'in_progress') {
      inProgress++;
      if (!currentTitle) currentTitle = item.title || '';
    } else if (item.status === 'failed') failed++;
    else if (item.status === 'skipped') skipped++;
    else if (!firstPending) firstPending = item.title || '';
  }
  const total = items.length;
  if (!currentTitle) {
    if (done === total) currentTitle = 'All steps completed';
    else if (firstPending) currentTitle = firstPending;
  }
  return { done, inProgress, failed, skipped, total, currentTitle };
}

function describeToolCall(tc) {
  const name = tc?.name || '';
  if (!name) return '';
  if (BOARD_ACTIVITY[name]) return BOARD_ACTIVITY[name];
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
  if (name === 'update_focus' && args.focus) {
    return oneLine(unquote(args.focus), 72);
  }
  if (name === 'update_steps' && args.steps) {
    const sum = summarizeChecklist(parseChecklistSteps(args.steps));
    if (sum) {
      return `Steps ${sum.done}/${sum.total}${sum.currentTitle ? ` · ${oneLine(sum.currentTitle, 52)}` : ''}`;
    }
  }
  const summary = unquote(args.toolSummary) || unquote(args.toolAction);
  if (summary) return oneLine(summary, 72);
  const path = unquote(args.Path || args.AbsolutePath || args.TargetFile);
  if (path) {
    const verb = { read_file: 'Read', write_file: 'Write', edit_file: 'Edit' }[name];
    if (verb) return `${verb} ${basename(path)}`;
  }
  if (name === 'code_search' && args.Query) return oneLine(`Search ${unquote(args.Query)}`, 72);
  if (name === 'swarm' && args.action) return oneLine(`swarm ${unquote(args.action)} ${unquote(args.name)}`, 72);
  return name;
}

function thinkingHeading(thinking) {
  if (typeof thinking !== 'string') return '';
  const hs = [...thinking.matchAll(/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g)];
  return hs.length ? oneLine(hs[hs.length - 1][1], 72) : '';
}

function isUiOnlySystemMessage(step) {
  return (
    step.type === 'SYSTEM_MESSAGE' &&
    step.source === 'SYSTEM_SDK' &&
    step.status === 'DONE' &&
    !step.error &&
    (step.content === undefined || step.content === null || step.content === '') &&
    (!Array.isArray(step.media) || step.media.length === 0)
  );
}

function turnEnded(lines) {
  const results = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      return false;
    }
    if (!step || typeof step !== 'object') return false;
    if (isUiOnlySystemMessage(step)) continue;
    if (step.type === 'GENERIC') {
      results.unshift(step);
      continue;
    }
    if (step.type !== 'PLANNER_RESPONSE') return false;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.length === 0) return results.length === 0;
    const wait = calls.findIndex((c) => c?.name === 'swarm_wait');
    return wait >= 0 && results.length >= calls.length && results[wait].status === 'DONE';
  }
  return false;
}

function stopFromMessage(sender, content) {
  return {
    all: sender === 'system' && TASKS_STOPPED_RE.test(content),
    taskId: sender && content.startsWith(`Task id "${sender}" `) ? sender : '',
  };
}

function stopFromSystemStep(stepContent) {
  let body = stepContent;
  if (body.startsWith('The following is a <SYSTEM_MESSAGE>')) {
    const tag = body.indexOf(SYSTEM_MSG_TAG);
    if (tag >= 0) body = body.slice(tag + SYSTEM_MSG_TAG.length);
  }
  const m = MESSAGE_ENVELOPE_RE.exec(body);
  return m ? stopFromMessage(m[1], m[2]) : null;
}

function backgroundCommands(lines) {
  if (!lines.some((line) => BACKGROUND_TASK_RE.test(line))) return [];
  const running = new Map();
  let calls = [];
  let plannerIndex = NaN;
  let results = 0;
  for (const line of lines) {
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (!step || typeof step !== 'object') continue;
    const content = typeof step.content === 'string' ? step.content : '';
    if (step.type === 'PLANNER_RESPONSE') {
      calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      plannerIndex = step.step_index;
      results = 0;
    } else if (step.type === 'GENERIC') {
      const byIndex = Number.isInteger(step.step_index) && Number.isInteger(plannerIndex);
      const call = calls[byIndex ? step.step_index - plannerIndex - 1 : results];
      results++;
      if (call?.name === 'manage_task' && step.status === 'DONE' && unquote(call.args?.Action) === 'kill') {
        const killed = unquote(call.args?.TaskId);
        for (const id of running.keys()) {
          if (id === killed || id.endsWith(`/${killed}`)) running.delete(id);
        }
      }
      const id = step.status === 'RUNNING' ? BACKGROUND_TASK_RE.exec(content)?.[1] : '';
      if (id && call?.name === 'run_command' && unquote(call.args?.IsDaemon) !== 'true') {
        running.set(id, describeToolCall(call));
      }
    } else if (step.type === 'SYSTEM_MESSAGE') {
      const stop = stopFromSystemStep(content);
      if (stop?.all) running.clear();
      if (stop?.taskId) running.delete(stop.taskId);
    }
  }
  return [...running.entries()];
}

function readTailLines(path, size, maxBytes) {
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  if (len <= 0) return { lines: [], isPartial: false };
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = readSync(fd, buf, 0, len, start);
    let text = buf.subarray(0, bytesRead).toString('utf-8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return {
      lines: text.split(/\r?\n/).filter(Boolean),
      isPartial: start > 0,
    };
  } finally {
    closeSync(fd);
  }
}

function summarizeLines(lines, mtime, isPartial) {
  let steps = lines.length;
  let activity = '';
  let activityKind = '';
  let last = null;
  let sawStepIndex = false;
  let bounded = !isPartial;
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!step || typeof step !== 'object') continue;
    if (!sawStepIndex && Number.isFinite(step.step_index) && step.step_index >= 0) {
      steps = Math.max(steps, Math.floor(step.step_index) + 1 + (lines.length - 1 - i));
      sawStepIndex = true;
    }
    if (isUiOnlySystemMessage(step)) continue;
    if (!last) {
      last = {
        type: String(step.type || ''),
        status: String(step.status || ''),
        error: typeof step.error === 'string' ? oneLine(step.error, 200) : '',
      };
    }
    if (step.type === 'USER_INPUT') {
      bounded = true;
      break;
    }
    if (step.type !== 'PLANNER_RESPONSE') continue;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.some((tc) => tc?.name === 'swarm_wait')) {
      bounded = true;
      break;
    }
    const labeled = calls.filter((tc) => describeToolCall(tc)).pop();
    const label = labeled ? describeToolCall(labeled) : '';
    const heading = thinkingHeading(step.thinking);
    if (label) {
      activity = label;
      activityKind = 'tool';
    } else if (heading) {
      activity = heading;
      activityKind = 'thinking';
    } else {
      continue;
    }
    bounded = true;
    break;
  }
  const idle = turnEnded(lines);
  const cleanIdle = idle && last?.type !== 'ERROR_MESSAGE' && last?.status !== 'ERROR';
  const bgCommands = idle ? backgroundCommands(lines) : [];
  let checklistSummary = null;
  let focus = '';
  for (let i = lines.length - 1; i >= 0 && (!checklistSummary || !focus); i--) {
    const line = lines[i];
    const hasSteps = !checklistSummary && line.includes('"update_steps"');
    const hasFocus = !focus && line.includes('"update_focus"');
    if (!hasSteps && !hasFocus) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (!step || step.type !== 'PLANNER_RESPONSE' || !Array.isArray(step.tool_calls)) continue;
    for (let j = step.tool_calls.length - 1; j >= 0; j--) {
      const tc = step.tool_calls[j];
      if (!tc) continue;
      if (hasSteps && !checklistSummary && tc.name === 'update_steps') {
        const items = parseChecklistSteps(tc.args?.steps);
        checklistSummary = summarizeChecklist(cleanIdle ? finalizeCompletedChecklistItems(items) : items);
      } else if (hasFocus && !focus && tc.name === 'update_focus') {
        const f = oneLine(unquote(tc.args?.focus), 100);
        if (f) focus = f;
      }
    }
  }
  return { steps, activity, activityKind, last, idle, mtime, bgCommands, bounded, checklistSummary, focus };
}

function readUndeliveredStop(appData, path) {
  if (!okBrainFile(appData, path)) return null;
  const s = statOf(path);
  if (s.size < 0 || s.size > 512 * 1024) return null;
  const key = `${s.mtime}:${s.size}:${s.ino}`;
  const hit = undeliveredCache.get(path);
  if (hit && hit.key === key) return hit;
  const msg = parseJsonSafe(readFileSync(path, 'utf-8'));
  if (!msg) return null;
  const entry = {
    key,
    ...stopFromMessage(typeof msg.sender === 'string' ? msg.sender : '', typeof msg.content === 'string' ? msg.content : ''),
  };
  lruSet(undeliveredCache, path, entry, 512);
  return entry;
}

function activeBackgroundCommands(appData, conv, commands) {
  const dir = messagesDir(appData, conv);
  const undelivered = dir && join(dir, 'undelivered');
  if (!undelivered || !withinBrain(appData, undelivered)) return commands;
  const ids = safeReaddir(undelivered);
  if (!ids.length) return commands;
  const active = new Set(commands.map(([id]) => id));
  for (const id of ids) {
    if (!id || id.startsWith('.') || id.includes('/') || id.includes('\\')) continue;
    const stop = readUndeliveredStop(appData, join(dir, `${id}.json`));
    if (!stop) continue;
    if (stop.all) return [];
    if (stop.taskId && active.delete(stop.taskId) && !active.size) return [];
  }
  return commands.filter(([id]) => active.has(id));
}

const NO_TRANSCRIPT = {
  steps: 0,
  activity: '',
  activityKind: '',
  last: null,
  idle: true,
  mtime: 0,
  bgCommands: [],
  background: false,
  checklistSummary: null,
  focus: '',
  key: 'none',
};

function summarizeTranscript(appData, conv, skipRead = false) {
  if (!conv || !isValidId(conv)) return NO_TRANSCRIPT;
  const path = transcriptPath(appData, conv);
  if (!okBrainFile(appData, path)) return NO_TRANSCRIPT;
  const s = statOf(path);
  if (s.size <= 0) return NO_TRANSCRIPT;
  const baseKey = `${s.mtime}:${s.size}:${s.ino}`;
  const hit = transcriptCache.get(path);
  if (hit && hit.key === baseKey) {
    lruSet(transcriptCache, path, hit, 256);
    if (skipRead || !hit.bgCommands?.length) return hit;
    const cmds = activeBackgroundCommands(appData, conv, hit.bgCommands);
    if (!cmds.length) return hit;
    return {
      ...hit,
      idle: false,
      background: true,
      activity: cmds[cmds.length - 1][1],
      activityKind: 'bg',
    };
  }
  if (skipRead && hit) return hit;
  try {
    let tail = readTailLines(path, s.size, TRANSCRIPT_TAIL_BYTES);
    let summary = summarizeLines(tail.lines, s.mtime, tail.isPartial);
    if (!summary.bounded && tail.isPartial && s.size > TRANSCRIPT_TAIL_BYTES) {
      tail = readTailLines(path, s.size, TRANSCRIPT_MAX_TAIL_BYTES);
      summary = summarizeLines(tail.lines, s.mtime, tail.isPartial);
    }
    const entry = { ...summary, background: false, key: baseKey };
    lruSet(transcriptCache, path, entry, 256);
    if (entry.bgCommands?.length) {
      const cmds = activeBackgroundCommands(appData, conv, entry.bgCommands);
      if (cmds.length) {
        return {
          ...entry,
          idle: false,
          background: true,
          activity: cmds[cmds.length - 1][1],
          activityKind: 'bg',
        };
      }
    }
    return entry;
  } catch {
    return NO_TRANSCRIPT;
  }
}

function memberStatusOf(m, tr) {
  if (m.killed) return 'killed';
  if (tr && tr.key !== 'none') return tr.idle ? 'waiting' : 'working';
  return m.wake_mode === 'working' ? 'working' : 'waiting';
}

function failureOf(status, tr, now) {
  if (status === 'killed' || !tr || tr.key === 'none') return null;
  const last = tr.last;
  if (last) {
    if (last.type === 'ERROR_MESSAGE') {
      const kind = QUOTA_RE.test(last.error) ? 'quota' : 'error';
      return { kind, detail: last.error || 'Model returned an error', since: tr.mtime };
    }
    if (last.status === 'ERROR' && tr.mtime > 0 && now - tr.mtime >= STEP_ERROR_SETTLE_MS) {
      const kind = QUOTA_RE.test(last.error) ? 'quota' : 'error';
      return { kind, detail: last.error || 'Last tool step failed', since: tr.mtime };
    }
  }
  if (status === 'working' && tr.mtime > 0 && now - tr.mtime >= STUCK_MS) {
    return { kind: 'stuck', detail: 'No transcript progress for over 10m', since: tr.mtime };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Scanning all swarms on disk
// ---------------------------------------------------------------------------

let swarmScanCache = { at: 0, list: [] };
let swarmRegistryCache = { at: 0, swarmIds: new Set(), workerConvIds: new Set() };

export function getSwarmRegistrySets() {
  const now = Date.now();
  if (now - swarmRegistryCache.at < ROSTER_SCAN_TTL_MS && swarmRegistryCache.swarmIds.size) {
    return swarmRegistryCache;
  }
  const swarmIds = new Set();
  const workerConvIds = new Set();
  for (const { appData, id } of listSwarmDirs()) {
    swarmIds.add(id);
    const roster = parseJsonSafe(readBrainFile(appData, join(swarmDir(appData, id), 'members.json')).text);
    if (!roster?.members) continue;
    for (const m of Object.values(roster.members)) {
      if (m?.conversation_id && typeof m.conversation_id === 'string') {
        workerConvIds.add(m.conversation_id);
      }
    }
  }
  swarmRegistryCache = { at: now, swarmIds, workerConvIds };
  return swarmRegistryCache;
}

function listSwarmDirs() {
  const now = Date.now();
  if (now - swarmScanCache.at < ROSTER_SCAN_TTL_MS && swarmScanCache.list.length) {
    return swarmScanCache.list;
  }
  const seen = new Set();
  const list = [];
  for (const appData of findAppDataDirs()) {
    const brainRoot = join(appData, 'brain');
    for (const entry of safeReaddir(brainRoot)) {
      if (!ID_RE.test(entry) || seen.has(entry)) continue;
      if (okBrainFile(appData, brainPath(appData, entry, '.system_generated', 'swarm', 'members.json'))) {
        seen.add(entry);
        list.push({ appData, id: entry });
      }
    }
  }
  swarmScanCache = { at: now, list };
  return list;
}

function locateSwarm(id) {
  if (!id || !isValidId(id)) return null;
  for (const appData of findAppDataDirs()) {
    if (okBrainFile(appData, brainPath(appData, id, '.system_generated', 'swarm', 'members.json'))) {
      return { appData, id };
    }
  }
  return null;
}

function memberNamed(roster, conv) {
  if (!conv || !roster?.members) return null;
  for (const [name, m] of Object.entries(roster.members)) {
    if (m?.conversation_id === conv) return name;
  }
  return null;
}

export function resolveConversation(conv) {
  if (!conv || !isValidId(conv)) return { appData: null, swarmId: null, member: null };
  const own = locateSwarm(conv);
  if (own) {
    const roster = parseJsonSafe(readBrainFile(own.appData, join(swarmDir(own.appData, own.id), 'members.json')).text);
    return { appData: own.appData, swarmId: own.id, member: memberNamed(roster, conv) };
  }
  for (const { appData, id } of listSwarmDirs()) {
    const roster = parseJsonSafe(readBrainFile(appData, join(swarmDir(appData, id), 'members.json')).text);
    const member = memberNamed(roster, conv);
    if (member) return { appData, swarmId: id, member };
  }
  return { appData: null, swarmId: null, member: null };
}

export function listAllSwarms(currentConvId = '') {
  const dirs = listSwarmDirs();
  const current = resolveConversation(currentConvId);
  const items = [];
  for (const { appData, id } of dirs) {
    const dir = swarmDir(appData, id);
    const membersFile = readBrainFile(appData, join(dir, 'members.json'));
    const roster = parseJsonSafe(membersFile.text);
    if (!roster) continue;
    const planFile = readBrainFile(appData, join(dir, 'plan.json'));
    const plan = parseJsonSafe(planFile.text);
    const anchor = parseJsonSafe(readBrainFile(appData, join(dir, 'swarm.json')).text);
    const boardStat = statOf(join(dir, 'board.jsonl'));
    const board = readBoardCached(appData, join(dir, 'board.jsonl'));

    let active = 0;
    let waiting = 0;
    let killed = 0;
    const memberEntries = Object.entries(roster.members || {});
    for (const [, m] of memberEntries) {
      if (!m || typeof m !== 'object') continue;
      if (m.killed) {
        killed++;
      } else {
        const tr = summarizeTranscript(appData, m.conversation_id, true);
        const st = memberStatusOf(m, tr);
        if (st === 'working') active++;
        else waiting++;
      }
    }
    const lastMsg = board.msgs.length ? board.msgs[board.msgs.length - 1] : null;
    const updatedAt = Math.max(
      membersFile.mtime || 0,
      planFile.mtime || 0,
      boardStat.mtime || 0,
      lastMsg?.ts || 0
    );
    const createdAt = anchor?.created_at ? Date.parse(anchor.created_at) || 0 : (board.msgs[0]?.ts || updatedAt);
    const archived = memberEntries.length > 0 && killed === memberEntries.length;

    items.push({
      id,
      title: roster.title || plan?.goal?.title || `Swarm ${id.slice(0, 8)}`,
      goalTitle: plan?.goal?.title || '',
      goalLine: plan?.goal?.line || '',
      createdAt,
      updatedAt,
      head: lastMsg ? lastMsg.seq : 0,
      totalMessages: board.msgs.length,
      memberCounts: { active, waiting, killed, total: memberEntries.length },
      archived,
      isCurrent: current.swarmId === id,
      viewerMember: current.swarmId === id ? current.member : null,
    });
  }
  items.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if (a.archived !== b.archived) return a.archived ? 1 : -1;
    return b.updatedAt - a.updatedAt;
  });
  return {
    currentSwarmId: current.swarmId,
    currentMember: current.member,
    swarms: items,
  };
}

// ---------------------------------------------------------------------------
// Snapshot construction
// ---------------------------------------------------------------------------

function buildHierarchy(members) {
  const byName = new Map(members.map((m) => [m.name, { name: m.name, children: [] }]));
  const hasParent = new Set();
  const rootName = members.find((m) => m.role === 'coordinator')?.name || members[0]?.name || null;

  for (const m of members) {
    if (m.name === rootName) continue;
    const parentCandidate = m.added_by && byName.has(m.added_by) && m.added_by !== m.name ? m.added_by : rootName;
    if (!parentCandidate || parentCandidate === m.name) continue;
    // Guard against cycles
    let cursor = parentCandidate;
    const seen = new Set([m.name]);
    let cycle = false;
    while (cursor) {
      if (seen.has(cursor)) {
        cycle = true;
        break;
      }
      seen.add(cursor);
      const pm = members.find((x) => x.name === cursor);
      cursor = pm?.added_by && byName.has(pm.added_by) ? pm.added_by : null;
    }
    const targetParent = cycle ? rootName : parentCandidate;
    if (targetParent && targetParent !== m.name && byName.has(targetParent)) {
      byName.get(targetParent).children.push(byName.get(m.name));
      hasParent.add(m.name);
    }
  }

  const orderRank = (name) => {
    const m = members.find((x) => x.name === name);
    if (!m) return 9;
    if (m.role === 'coordinator') return 0;
    if (m.status === 'working') return 1;
    if (m.status === 'waiting') return 2;
    return 3;
  };

  function sortTree(node) {
    node.children.sort((a, b) => orderRank(a.name) - orderRank(b.name) || a.name.localeCompare(b.name));
    node.children.forEach(sortTree);
    return node;
  }

  const roots = [];
  for (const m of members) {
    if (!hasParent.has(m.name)) roots.push(sortTree(byName.get(m.name)));
  }
  roots.sort((a, b) => orderRank(a.name) - orderRank(b.name) || a.name.localeCompare(b.name));
  return roots;
}

function buildPlanThreads(plan, rosterTitle, members, doneAgents, postedAgents, archived) {
  const memberByName = new Map(members.map((m) => [m.name, m]));
  const rawThreads = Array.isArray(plan?.threads) ? plan.threads : [];

  if (rawThreads.length > 0) {
    const threads = rawThreads.map((t, idx) => {
      const taskNames = Array.isArray(t.tasks) ? t.tasks.filter((x) => typeof x === 'string') : [];
      const tasks = taskNames.map((name) => {
        const mem = memberByName.get(name);
        let pct = 0;
        let state = 'queued';
        let done = false;
        if (archived || mem?.status === 'killed') {
          pct = 100;
          state = 'done';
          done = true;
        } else if (mem?.failure) {
          pct = 35;
          state = 'blocked';
        } else if (mem?.status === 'working') {
          pct = 55;
          state = 'active';
        } else if (doneAgents.has(name)) {
          pct = 100;
          state = 'done';
          done = true;
        } else if (postedAgents.has(name)) {
          pct = 70;
          state = 'review';
        } else if ((mem?.steps || 0) > 0) {
          pct = 25;
          state = 'active';
        }
        return {
          name,
          label: typeof plan?.tasks?.[name] === 'string' ? plan.tasks[name] : '',
          state,
          pct,
          done,
          status: mem?.status || 'unknown',
        };
      });
      const totalTasks = tasks.length;
      const doneCount = tasks.filter((x) => x.done).length;
      const progressPct = totalTasks
        ? Math.round(tasks.reduce((sum, x) => sum + x.pct, 0) / totalTasks)
        : (archived ? 100 : 0);
      let status = 'waiting';
      if (archived || (totalTasks > 0 && doneCount === totalTasks)) status = 'done';
      else if (tasks.some((x) => x.state === 'blocked')) status = 'blocked';
      else if (tasks.some((x) => x.state === 'active')) status = 'active';
      else if (tasks.some((x) => x.state === 'review')) status = 'review';
      return {
        id: typeof t.id === 'string' ? t.id : `thread-${idx}`,
        title: typeof t.title === 'string' ? t.title : `Thread ${idx + 1}`,
        goal: typeof t.goal === 'string' ? t.goal : '',
        progressPct,
        doneCount,
        totalTasks,
        status,
        tasks,
      };
    });
    return {
      title: plan?.goal?.title || rosterTitle || 'Swarm Goal',
      line: plan?.goal?.line || '',
      tasksMap: plan?.tasks && typeof plan.tasks === 'object' ? plan.tasks : {},
      threads,
      hasPlan: true,
    };
  }

  // Fallback synthetic thread when no plan.json exists.
  const workers = members.filter((m) => m.role !== 'coordinator' && !isRoleWorker(m.name, m));
  const total = workers.length || 1;
  const doneCount = workers.filter((m) => archived || m.status === 'killed' || doneAgents.has(m.name)).length;
  const workingCount = workers.filter((m) => m.status === 'working').length;
  const progressPct = Math.round(((doneCount * 100) + (workingCount * 55)) / total);
  return {
    title: rosterTitle || 'Swarm Execution',
    line: `${members.length} members collaborating across the board`,
    tasksMap: {},
    threads: [
      {
        id: 'auto-main',
        title: 'Overall Swarm Progress',
        goal: `${doneCount}/${workers.length} workers completed`,
        progressPct: Math.min(100, archived ? 100 : progressPct),
        status: archived ? 'done' : workingCount > 0 ? 'active' : 'waiting',
        tasks: workers.slice(0, 8).map((m) => ({
          name: m.name,
          label: m.activity || '',
          state: archived || m.status === 'killed' || doneAgents.has(m.name) ? 'done' : m.status === 'working' ? 'active' : 'waiting',
          pct: archived || m.status === 'killed' || doneAgents.has(m.name) ? 100 : m.status === 'working' ? 60 : 25,
          status: m.status,
        })),
      },
    ],
    hasPlan: false,
  };
}

function buildTimeline(members, enrichedMsgs) {
  const validTs = enrichedMsgs.map((m) => m.ts).filter((t) => Number.isFinite(t));
  if (!validTs.length) {
    return { minTs: 0, maxTs: 0, activityBuckets: new Array(16).fill(0), lanes: [] };
  }
  const minTs = Math.min(...validTs);
  const rawMax = Math.max(...validTs);
  const maxTs = rawMax > minTs ? rawMax : minTs + 60 * 1000;
  const range = Math.max(1, maxTs - minTs);

  const buckets = new Array(16).fill(0);
  const byAgent = new Map();
  for (const m of enrichedMsgs) {
    if (!Number.isFinite(m.ts)) continue;
    const bi = Math.min(15, Math.max(0, Math.floor(((m.ts - minTs) / range) * 16)));
    buckets[bi]++;
    if (!byAgent.has(m.agent)) byAgent.set(m.agent, []);
    byAgent.get(m.agent).push(m);
  }

  const memberSet = new Map(members.map((m) => [m.name, m]));
  const orderedAgents = members.map((m) => m.name).filter((n) => byAgent.has(n));
  for (const a of byAgent.keys()) {
    if (!memberSet.has(a)) orderedAgents.push(a);
  }

  const lanes = orderedAgents.map((agent) => {
    const mem = memberSet.get(agent);
    const msgs = byAgent.get(agent) || [];
    const spans = [];
    for (const m of msgs) {
      const prev = spans[spans.length - 1];
      const msgKind = m.isBlocked ? 'blocked' : m.isDone ? 'done' : m.kind === 'brief' ? 'brief' : 'active';
      if (prev && m.ts - prev.endTs <= SPAN_MERGE_GAP_MS) {
        prev.endTs = Math.max(prev.endTs, m.ts + Math.min(DEFAULT_SPAN_MIN_MS, range * 0.02));
        prev.count++;
        if (msgKind === 'blocked') prev.kind = 'blocked';
        else if (msgKind === 'done' && prev.kind !== 'blocked') prev.kind = 'done';
      } else {
        spans.push({
          startTs: m.ts,
          endTs: m.ts + Math.min(DEFAULT_SPAN_MIN_MS, Math.max(15000, range * 0.015)),
          count: 1,
          kind: msgKind,
        });
      }
    }
    return {
      agent,
      role: mem?.role || 'worker',
      status: mem?.status || 'waiting',
      modelLabel: mem?.modelLabel || '',
      postCount: msgs.length,
      spans,
      posts: msgs.map((m) => ({
        seq: m.seq,
        ts: m.ts,
        kind: m.kind,
        isDone: m.isDone,
        isBlocked: m.isBlocked,
        mentions: m.mentions,
        channel: m.channel,
        preview: oneLine(m.text, 96),
      })),
    };
  });

  return { minTs, maxTs, activityBuckets: buckets, lanes };
}

function extractFrames(roster, msgs) {
  const out = new Map();
  for (const m of msgs) {
    const who = roster.members?.[m.agent];
    if (!who || who.role === 'coordinator' || isRoleWorker(m.agent, who)) continue;
    for (const g of String(m.text || '').matchAll(SHOT_RE)) {
      out.delete(g[1]);
      out.set(g[1], {
        path: g[1],
        seq: m.seq,
        caption: String(g[2] || '').slice(0, 80),
        agent: m.agent,
      });
    }
  }
  return [...out.values()].slice(-MAX_POSTED_FRAMES);
}

export function getSwarmSnapshot(swarmId, viewerConvId = '', { tail = 250, etag: clientEtag = '' } = {}) {
  const loc = locateSwarm(swarmId);
  if (!loc) return null;
  const { appData, id } = loc;
  const dir = swarmDir(appData, id);
  const now = Date.now();

  const membersFile = readBrainFile(appData, join(dir, 'members.json'));
  const roster = parseJsonSafe(membersFile.text);
  if (!roster) return null;
  const planFile = readBrainFile(appData, join(dir, 'plan.json'));
  const plan = parseJsonSafe(planFile.text);
  const anchor = parseJsonSafe(readBrainFile(appData, join(dir, 'swarm.json')).text);
  const board = readBoardCached(appData, join(dir, 'board.jsonl'));
  const viewerMember = memberNamed(roster, viewerConvId);

  const memberEntries = Object.entries(roster.members || {});
  const transcriptKeys = [];
  const transcriptMap = new Map();
  for (const [name, m] of memberEntries) {
    if (!m || typeof m !== 'object') continue;
    const tr = summarizeTranscript(appData, m.conversation_id, Boolean(m.killed));
    transcriptMap.set(name, tr);
    transcriptKeys.push(`${name}:${tr.key}`);
  }

  const etag = createHash('sha256')
    .update(`${id}|${viewerMember || ''}|${membersFile.mtime}:${membersFile.size}|${planFile.mtime}:${planFile.size}|${board.key}|${transcriptKeys.join(',')}`)
    .digest('hex')
    .slice(0, 28);

  if (clientEtag && clientEtag === etag) {
    return { unchanged: true, etag, swarmId: id, viewerMember };
  }

  const memberNames = memberEntries.map(([name]) => name);
  const maxSeq = board.msgs.length ? board.msgs[board.msgs.length - 1].seq : 0;

  // Enrich all messages once for counts, edges, timeline, and flags.
  const postsByAgent = new Map();
  const lastPostByAgent = new Map();
  const doneAgents = new Set();
  const postedAgents = new Set();
  const channelCounts = new Map();
  const edgeMap = new Map();
  const enrichedMsgs = [];

  for (const m of board.msgs) {
    const { mentions, all } = mentionsOf(m.text, memberNames);
    const seqRefs = extractSeqRefs(m.text, m.seq, maxSeq);
    const isDone = DONE_RE.test(m.text);
    const isBlocked = BLOCKED_RE.test(m.text) && !isDone;
    const kind = m.control ? 'control' : m.kind || 'post';

    enrichedMsgs.push({
      seq: m.seq,
      agent: m.agent,
      text: m.text,
      time: m.time,
      ts: m.ts,
      channel: m.channel,
      kind,
      control: m.control,
      mentions,
      all,
      seqRefs,
      isDone,
      isBlocked,
    });

    postsByAgent.set(m.agent, (postsByAgent.get(m.agent) || 0) + 1);
    lastPostByAgent.set(m.agent, m);
    postedAgents.add(m.agent);
    channelCounts.set(m.channel, (channelCounts.get(m.channel) || 0) + 1);

    if (kind !== 'control') {
      const directSet = new Set(mentions.filter((x) => x !== m.agent));
      for (const to of directSet) {
        const k = `${m.agent}\0${to}`;
        const cur = edgeMap.get(k) || { from: m.agent, to, count: 0, direct: 0, viaAll: 0, lastSeq: 0 };
        cur.count++;
        cur.direct++;
        cur.lastSeq = m.seq;
        edgeMap.set(k, cur);
      }
      if (all) {
        for (const to of memberNames) {
          if (to === m.agent || directSet.has(to)) continue;
          const k = `${m.agent}\0${to}`;
          const cur = edgeMap.get(k) || { from: m.agent, to, count: 0, direct: 0, viaAll: 0, lastSeq: 0 };
          cur.count++;
          cur.viaAll++;
          cur.lastSeq = m.seq;
          edgeMap.set(k, cur);
        }
      }
    }
  }

  // Derive worker completion strictly from each worker's LATEST post (matches native hive.js)
  for (const [agent, lp] of lastPostByAgent.entries()) {
    if (DONE_TAG_RE.test(lp?.text || '')) doneAgents.add(agent);
  }

  // Build thread lookup for member badges.
  const memberThread = new Map();
  if (Array.isArray(plan?.threads)) {
    for (const t of plan.threads) {
      for (const name of Array.isArray(t.tasks) ? t.tasks : []) {
        memberThread.set(name, t.id || t.title || '');
      }
    }
  }

  let totalSteps = 0;
  let activeCount = 0;
  let waitingCount = 0;
  let killedCount = 0;
  let totalKilledAll = 0;
  let workerTotal = 0;
  const attention = [];

  const members = memberEntries.map(([name, m]) => {
    const tr = transcriptMap.get(name) || NO_TRANSCRIPT;
    const role = roleOf(name, m);
    const status = memberStatusOf(m, tr);
    const lastRead = Number.isFinite(m.last_read_seq) ? m.last_read_seq : maxSeq;
    const unread = m.killed ? 0 : Math.max(0, maxSeq - lastRead);
    const lp = lastPostByAgent.get(name);
    const failure = failureOf(status, tr, now);
    const model = typeof m.model === 'string' ? m.model : (typeof m.applied_model === 'string' ? m.applied_model : '');
    const steps = tr.steps || 0;
    totalSteps += steps;
    if (status === 'killed') totalKilledAll++;
    const isTaskWorker = role === 'worker' && !isRoleWorker(name, m);
    if (isTaskWorker) {
      workerTotal++;
      if (status === 'working') activeCount++;
      else if (status === 'killed') killedCount++;
      else waitingCount++;
    }

    if (failure) {
      attention.push({
        id: `${name}-${failure.kind}`,
        kind: failure.kind,
        member: name,
        conversation_id: m.conversation_id || '',
        detail: failure.detail,
        since: failure.since,
      });
    }

    return {
      name,
      conversation_id: m.conversation_id || '',
      role,
      added_by: typeof m.added_by === 'string' ? m.added_by : '',
      model,
      modelLabel: humanizeModel(model),
      workspace_mode: typeof m.workspace_mode === 'string' ? m.workspace_mode : 'inherit',
      status,
      wake_mode: typeof m.wake_mode === 'string' ? m.wake_mode : '',
      steps,
      posts: postsByAgent.get(name) || 0,
      unread,
      lastReadSeq: lastRead,
      lastPostSeq: lp?.seq || 0,
      lastPostTime: lp?.time || '',
      lastPostTs: lp?.ts || null,
      activity: status === 'working' ? tr.activity : '',
      activityKind: status === 'working' ? tr.activityKind : '',
      failure,
      isDone: doneAgents.has(name),
      task: typeof plan?.tasks?.[name] === 'string' ? plan.tasks[name] : '',
      threadId: memberThread.get(name) || '',
      transcriptMtime: tr.mtime || 0,
      isYou: viewerMember === name,
    };
  });

  const statusRank = { working: 0, waiting: 1, killed: 2 };
  members.sort((a, b) => {
    if (a.role === 'coordinator' && b.role !== 'coordinator') return -1;
    if (b.role === 'coordinator' && a.role !== 'coordinator') return 1;
    const sr = (statusRank[a.status] ?? 9) - (statusRank[b.status] ?? 9);
    return sr !== 0 ? sr : a.name.localeCompare(b.name);
  });

  const archived = members.length > 0 && totalKilledAll === members.length;
  const hierarchy = buildHierarchy(members);
  const planData = buildPlanThreads(plan, roster.title || '', members, doneAgents, postedAgents, archived);
  const timeline = buildTimeline(members, enrichedMsgs);
  const frames = extractFrames(roster, board.msgs);
  const edges = [...edgeMap.values()].sort((a, b) => b.count - a.count);

  const channels = [...channelCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (a.name === 'main' ? -1 : b.name === 'main' ? 1 : b.count - a.count));

  const safeTail = Math.max(50, Math.min(1000, Number(tail) || 250));
  const messagesOffset = Math.max(0, enrichedMsgs.length - safeTail);
  const messages = messagesOffset > 0 ? enrichedMsgs.slice(messagesOffset) : enrichedMsgs;
  const viewerObj = viewerMember ? members.find((m) => m.name === viewerMember) : null;
  const firstUnreadSeq = viewerObj && !viewerObj.killed
    ? (enrichedMsgs.find((m) => m.seq > viewerObj.lastReadSeq && m.agent !== viewerMember)?.seq || 0)
    : 0;

  return {
    unchanged: false,
    etag,
    swarmId: id,
    title: roster.title || planData.title || `Swarm ${id.slice(0, 8)}`,
    viewerMember,
    archived,
    createdAt: anchor?.created_at ? Date.parse(anchor.created_at) || 0 : (enrichedMsgs[0]?.ts || 0),
    updatedAt: Math.max(membersFile.mtime || 0, planFile.mtime || 0, board.mtime || 0),
    head: maxSeq,
    totalMessages: enrichedMsgs.length,
    messagesOffset,
    firstUnreadSeq,
    counts: {
      active: activeCount,
      waiting: waitingCount,
      killed: killedCount,
      workerTotal,
      total: members.length,
      steps: totalSteps,
      stuck: attention.filter((a) => a.kind === 'stuck').length,
      errors: attention.filter((a) => a.kind === 'error' || a.kind === 'quota').length,
    },
    plan: planData,
    members,
    hierarchy,
    channels,
    edges,
    timeline,
    attention,
    frames,
    messages,
  };
}

export function getEarlierMessages(swarmId, { before, limit = 150, fromSeq = 0 } = {}) {
  const loc = locateSwarm(swarmId);
  if (!loc) return { messages: [], offset: 0, before: 0, totalMessages: 0 };
  const { appData, id } = loc;
  const dir = swarmDir(appData, id);
  const roster = parseJsonSafe(readBrainFile(appData, join(dir, 'members.json')).text);
  const board = readBoardCached(appData, join(dir, 'board.jsonl'));
  const memberNames = Object.keys(roster?.members || {});
  const maxSeq = board.msgs.length ? board.msgs[board.msgs.length - 1].seq : 0;

  const end = Number.isInteger(Number(before))
    ? Math.max(0, Math.min(board.msgs.length, Number(before)))
    : board.msgs.length;
  let start = Math.max(0, end - Math.max(20, Math.min(500, Number(limit) || 150)));
  const targetSeq = Number(fromSeq);
  if (Number.isInteger(targetSeq) && targetSeq > 0) {
    const idx = board.msgs.findIndex((m) => m.seq >= targetSeq);
    if (idx >= 0 && idx < end) start = Math.max(0, Math.min(start, idx - 10));
  }

  const slice = board.msgs.slice(start, end).map((m) => {
    const { mentions, all } = mentionsOf(m.text, memberNames);
    return {
      seq: m.seq,
      agent: m.agent,
      text: m.text,
      time: m.time,
      ts: m.ts,
      channel: m.channel,
      kind: m.control ? 'control' : m.kind || 'post',
      control: m.control,
      mentions,
      all,
      seqRefs: extractSeqRefs(m.text, m.seq, maxSeq),
      isDone: DONE_RE.test(m.text),
      isBlocked: BLOCKED_RE.test(m.text),
    };
  });

  return {
    swarmId: id,
    offset: start,
    before: end,
    totalMessages: board.msgs.length,
    messages: slice,
  };
}

export function getRawFiles(swarmId) {
  const loc = locateSwarm(swarmId);
  if (!loc) return null;
  const { appData, id } = loc;
  const dir = swarmDir(appData, id);
  const members = readBrainFile(appData, join(dir, 'members.json')).text || '';
  const plan = readBrainFile(appData, join(dir, 'plan.json')).text || '';
  const swarm = readBrainFile(appData, join(dir, 'swarm.json')).text || '';
  const view = readBrainFile(appData, join(dir, 'view.json')).text || '';
  const boardPath = join(dir, 'board.jsonl');
  let boardTail = '';
  let boardTotalBytes = 0;
  let truncated = false;
  if (okBrainFile(appData, boardPath)) {
    const s = statOf(boardPath);
    boardTotalBytes = Math.max(0, s.size);
    if (s.size > 0) {
      const len = Math.min(s.size, BOARD_RAW_MAX_BYTES);
      const start = Math.max(0, s.size - len);
      truncated = start > 0;
      const fd = openSync(boardPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(len);
        const bytesRead = readSync(fd, buf, 0, len, start);
        let text = buf.subarray(0, bytesRead).toString('utf-8');
        if (truncated) {
          const nl = text.indexOf('\n');
          if (nl >= 0) text = text.slice(nl + 1);
        }
        boardTail = text;
      } finally {
        closeSync(fd);
      }
    }
  }
  return { swarmId: id, members, plan, swarm, view, boardTail, boardTotalBytes, truncated };
}

export {
  brainPath,
  describeToolCall,
  finalizeCompletedChecklistItems,
  isUiOnlySystemMessage,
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
};

export function readFrameImage(swarmId, targetPath) {
  const loc = locateSwarm(swarmId);
  if (!loc || !targetPath || typeof targetPath !== 'string') return null;
  const { appData, id } = loc;
  const extMatch = targetPath.match(/\.[a-z]+$/i);
  const contentType = extMatch ? FRAME_EXT[extMatch[0].toLowerCase()] : null;
  if (!contentType) return null;
  if (!okBrainFile(appData, targetPath)) return null;
  const dir = swarmDir(appData, id);
  const roster = parseJsonSafe(readBrainFile(appData, join(dir, 'members.json')).text);
  const board = readBoardCached(appData, join(dir, 'board.jsonl'));
  const frames = extractFrames(roster || { members: {} }, board.msgs);
  if (!frames.some((f) => f.path === targetPath)) return null;
  try {
    const s = statSync(targetPath);
    if (s.size > 8 * 1024 * 1024) return null;
    return { contentType, buffer: readFileSync(targetPath) };
  } catch {
    return null;
  }
}
