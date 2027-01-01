/**
 * Swarm Studio Sidecar & Standalone Web App entry point.
 *
 * Dual-mode runtime:
 * - Inside Antigravity App: uses `sidecar_sdk` (SidecarApp), inheriting real
 *   `/preload.js`, token auth, and `/_sidecar/*` agent messaging routes.
 * - Standalone Web App (`node main.mjs --web [--port 4789] [--lan] [--token X] [--open]`):
 *   serves the full UI + REST API as an installable PWA over HTTP.
 *   When exposed on a non-loopback interface (`--lan` / `--host 0.0.0.0`), an
 *   access token is automatically enforced via cookie, header, or `?access=`.
 */
import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, get as httpGet } from 'node:http';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  controlAgyServer,
  createProject,
  createSession,
  deleteSession,
  emptyTrash,
  findAgentApiBinary,
  findAgyBinary,
  getAgyModels,
  getAgyServerStatus,
  getModelUsage,
  getSessionRaw,
  getSessionSnapshot,
  hasDesktopBridgeEnv,
  listSessions,
  listSlashCommands,
  lsSessionAction,
  pickFolderNative,
  readSessionArtifact,
  readSessionMedia,
  readSessionTaskLog,
  readUploadPreview,
  readWorkspaceFile,
  restoreSession,
  saveUpload,
  sendSessionMessage,
} from './session_store.mjs';
import {
  findAppDataDirs,
  getEarlierMessages,
  getRawFiles,
  getSwarmSnapshot,
  listAllSwarms,
  readFrameImage,
  resolveConversation,
} from './swarm_store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, 'web');
const LOGO_PATH = join(__dirname, '..', '..', 'assets', 'logo.svg');

const STATIC_FILES = {
  '/styles/themes.css': ['styles/themes.css', 'text/css; charset=utf-8'],
  '/styles/base.css': ['styles/base.css', 'text/css; charset=utf-8'],
  '/js/state.js': ['js/state.js', 'application/javascript; charset=utf-8'],
  '/js/markdown.js': ['js/markdown.js', 'application/javascript; charset=utf-8'],
  '/js/hierarchy.js': ['js/hierarchy.js', 'application/javascript; charset=utf-8'],
  '/js/board.js': ['js/board.js', 'application/javascript; charset=utf-8'],
  '/js/graph.js': ['js/graph.js', 'application/javascript; charset=utf-8'],
  '/js/timeline.js': ['js/timeline.js', 'application/javascript; charset=utf-8'],
  '/js/sessions.js': ['js/sessions.js', 'application/javascript; charset=utf-8'],
  '/js/session_views.js': ['js/session_views.js', 'application/javascript; charset=utf-8'],
  '/js/agy.js': ['js/agy.js', 'application/javascript; charset=utf-8'],
  '/js/voice.js': ['js/voice.js', 'application/javascript; charset=utf-8'],
  '/js/app.js': ['js/app.js', 'application/javascript; charset=utf-8'],
};

const PWA_MANIFEST = JSON.stringify({
  name: 'Swarm Studio',
  short_name: 'Swarm Studio',
  description: 'Multi-theme live dashboard for Antigravity Swarms, Conversations, /btw Threads & Steps',
  start_url: '/?tab=sessions',
  display: 'standalone',
  background_color: '#0b0c0f',
  theme_color: '#0b0c0f',
  icons: [{ src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
});

const STANDALONE_PRELOAD = `(() => {
  const params = new URLSearchParams(location.search);
  const convId = params.get('conversationId') || '';
  window.sidecar = {
    standalone: true,
    conversationId: convId,
    fetch: (url, opts) => fetch(url, opts),
    getWorkspaceUris: async () => [],
    onWorkspaceChange: () => () => {},
    agent: {
      async sendMessage(message, targetConvId, opts = {}) {
        const res = await fetch('/api/sessions/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversationId: targetConvId || convId,
            message,
            model: opts?.model || '',
            attachments: Array.isArray(opts?.attachments) ? opts.attachments : [],
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) {
          const err = new Error(data.error || (res.ok ? 'Message send failed.' : 'Message send failed (HTTP ' + res.status + ').'));
          err.needsBridge = Boolean(data.needsBridge);
          throw err;
        }
        return data;
      },
      async getConversationMetadata() { return {}; }
    },
    ui: {
      setTabTitle(t) { if (t) document.title = t; },
      openExternal(url) { window.open(url, '_blank', 'noopener'); },
      toggleConversation: null,
      toggleAuxPane: null
    }
  };
})();`;

function readWeb(relPath) {
  return readFileSync(join(WEB_DIR, relPath), 'utf-8');
}

function readLogoSvg() {
  try {
    return readFileSync(LOGO_PATH, 'utf-8');
  } catch {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="#8b5cf6"/></svg>`;
  }
}

function parseCliArgs(argv) {
  const out = {
    standalone: false,
    bridgeDaemon: false,
    lan: false,
    open: false,
    port: Number(process.env.PORT) || 4789,
    host: process.env.HOST || '127.0.0.1',
    token: process.env.SWARM_STUDIO_TOKEN || '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--standalone' || a === '--web') out.standalone = true;
    else if (a === '--bridge-daemon') out.bridgeDaemon = true;
    else if (a === '--lan') { out.lan = true; out.host = '0.0.0.0'; }
    else if (a === '--open') out.open = true;
    else if (a === '--port' && argv[i + 1]) { out.port = Number(argv[++i]) || out.port; }
    else if (a === '--host' && argv[i + 1]) { out.host = argv[++i]; }
    else if (a === '--token' && argv[i + 1]) { out.token = argv[++i]; }
  }
  return out;
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function getLocalBridgeFile() {
  const dirs = findAppDataDirs();
  if (!dirs.length) return '';
  return join(dirs[0], 'sidecar_data', 'swarm-studio', 'local_bridge.json');
}

function writeLocalBridgeFile(port, kind = 'swarm_studio') {
  const file = getLocalBridgeFile();
  if (!file) return;
  const tmp = `${file}.tmp.${process.pid}`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    // Stores ONLY loopback URL, PID, timestamp, and kind — never tokens or secrets.
    writeFileSync(
      tmp,
      JSON.stringify({ url: `http://127.0.0.1:${port}`, pid: process.pid, startedAt: Date.now(), kind }),
      'utf-8'
    );
    renameSync(tmp, file);
  } catch {
    try { unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function readLocalBridgeRaw() {
  const file = getLocalBridgeFile();
  if (!file) return null;
  try {
    const text = readFileSync(file, 'utf-8').replace(/^\uFEFF/, '');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function probeLocalBridgeFile(timeoutMs = 700) {
  const raw = readLocalBridgeRaw();
  const url = String(raw?.url || '').trim();
  const m = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(url);
  if (!m) return Promise.resolve({ alive: false });
  if (Number(raw?.pid) === process.pid) return Promise.resolve({ alive: false, self: true });
  const port = Number(m[1]) || 0;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    const req = httpGet(`${url}/api/health`, { timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) {
          finish({ alive: false });
          return;
        }
        try {
          const j = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
          const lsOk = Boolean(j?.lsConnected || j?.canSend);
          if (j?.ok === true && lsOk) {
            finish({
              alive: true,
              url,
              port,
              pid: Number(raw?.pid) || 0,
              kind: String(raw?.kind || j?.bridgeKind || ''),
              lsConnected: Boolean(j?.lsConnected),
            });
          } else {
            finish({ alive: false });
          }
        } catch {
          finish({ alive: false });
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      finish({ alive: false });
    });
    req.on('error', () => finish({ alive: false }));
  });
}

function watchBackendFiles(onReload) {
  const files = [
    join(__dirname, 'main.mjs'),
    join(__dirname, 'session_store.mjs'),
    join(__dirname, 'swarm_store.mjs'),
  ];
  const boot = new Map();
  for (const f of files) {
    try { boot.set(f, statSync(f).mtimeMs); } catch { /* ignore */ }
  }
  const timer = setInterval(() => {
    for (const f of files) {
      try {
        const next = statSync(f).mtimeMs;
        const prev = boot.get(f);
        if (prev && next && next !== prev) {
          clearInterval(timer);
          onReload(f);
          return;
        }
      } catch { /* ignore */ }
    }
  }, 5000);
  timer.unref?.();
  return timer;
}

function clearLocalBridgeFile() {
  const file = getLocalBridgeFile();
  if (!file) return;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8').replace(/^\uFEFF/, ''));
    if (Number(raw?.pid) === process.pid) unlinkSync(file);
  } catch {
    // Ignore missing or concurrently replaced file.
  }
}

function getLanUrls(port) {
  const urls = [];
  const nets = networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const info of entries || []) {
      if (info && info.family === 'IPv4' && !info.internal) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return urls;
}

function safeTokenMatch(a, b) {
  if (!a || !b) return false;
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function parseCookieToken(cookieHeader) {
  if (!cookieHeader) return '';
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === 'ss_auth') return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return '';
}

function loginPageHtml() {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Swarm Studio — Access</title>` +
    `<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0c0f;color:#e2e8f0;font-family:Inter,system-ui,sans-serif;padding:20px}` +
    `.box{width:min(380px,100%);background:#141926;border:1px solid rgba(255,255,255,.12);border-radius:16px;padding:24px;box-shadow:0 20px 50px rgba(0,0,0,.45)}` +
    `h1{margin:0 0 8px;font-size:18px}p{margin:0 0 16px;font-size:13px;color:#94a3b8}` +
    `input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.16);background:#0b0c0f;color:#fff;font-size:13px;margin-bottom:10px}` +
    `button{width:100%;padding:10px;border:0;border-radius:10px;background:linear-gradient(135deg,#8b5cf6,#38bdf8);color:#fff;font-weight:600;cursor:pointer;font-size:13px}</style></head>` +
    `<body><form class="box" method="GET" action="/"><h1>Swarm Studio</h1><p>Enter the access token printed in your terminal to unlock this Web session.</p>` +
    `<input type="password" name="access" placeholder="Access token" autocomplete="off" autofocus required><button type="submit">Unlock</button></form></body></html>`;
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true });
    } else if (process.platform === 'darwin') {
      execFile('open', [url]);
    } else {
      execFile('xdg-open', [url]);
    }
  } catch {
    // Ignore if browser launcher is unavailable.
  }
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Payload too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const rawBody = Buffer.concat(chunks).toString('utf-8').trim();
  if (!rawBody) return {};
  try {
    return JSON.parse(rawBody);
  } catch {
    const err = new Error('Invalid JSON body');
    err.status = 400;
    throw err;
  }
}

function createHandlers(defaultConvFn, meta = {}) {
  const resolveSwarmId = (data) => {
    const requested = typeof data.swarmId === 'string' ? data.swarmId.trim() : '';
    if (requested) return { swarmId: requested, viewerConv: data.conversationId || defaultConvFn() || '' };
    const conv = data.conversationId || defaultConvFn() || '';
    const resolved = resolveConversation(conv);
    return { swarmId: resolved.swarmId, viewerConv: conv };
  };

  return {
    health: () => {
      const lsConnected = hasDesktopBridgeEnv();
      const agyBin = findAgyBinary();
      return {
        ok: true,
        engine: meta.engine || 'node',
        mode: meta.mode || 'sidecar',
        bridgeKind: meta.bridgeKind || '',
        lsConnected,
        canSend: meta.mode === 'sidecar' || lsConnected,
        canCreate: lsConnected,
        bridgeSupported: meta.mode === 'sidecar',
        bridgeClientSupported: false,
        bridgeConnected: false,
        agyPty: false,
        agyInstalled: Boolean(agyBin),
        agyBinary: agyBin || '',
        host: meta.host || '127.0.0.1',
        port: meta.port || 0,
        lanUrls: meta.lanUrls || [],
        authRequired: Boolean(meta.authRequired),
        appDataDirs: findAppDataDirs(),
        time: new Date().toISOString(),
      };
    },
    swarms: (data) => {
      const conv = data.conversationId || defaultConvFn() || '';
      return listAllSwarms(conv);
    },
    swarm: (data) => {
      const { swarmId, viewerConv } = resolveSwarmId(data);
      if (!swarmId) {
        return { swarmId: null, viewerMember: null, empty: true, swarms: listAllSwarms(viewerConv).swarms };
      }
      const snap = getSwarmSnapshot(swarmId, viewerConv, {
        tail: Number(data.tail) || 250,
        etag: typeof data.etag === 'string' ? data.etag : '',
      });
      if (!snap) return { swarmId: null, empty: true, error: 'Swarm not found' };
      return snap;
    },
    messages: (data) => {
      const { swarmId } = resolveSwarmId(data);
      if (!swarmId) return { swarmId: null, messages: [] };
      return getEarlierMessages(swarmId, {
        before: data.before,
        limit: data.limit,
        fromSeq: data.fromSeq,
      });
    },
    raw: (data) => {
      const { swarmId } = resolveSwarmId(data);
      if (!swarmId) return { swarmId: null, error: 'Swarm not found' };
      return getRawFiles(swarmId) || { swarmId: null, error: 'Swarm not found' };
    },
    frame: (data) => {
      const { swarmId } = resolveSwarmId(data);
      if (!swarmId || !data.path) return null;
      return readFrameImage(swarmId, data.path);
    },
    sessions: async (data) => {
      const conv = data.conversationId || defaultConvFn() || '';
      return listSessions({
        currentConvId: conv,
        includeSwarms: data.includeSwarms !== '0' && data.includeSwarms !== 'false',
        includeBtw: data.includeBtw !== '0' && data.includeBtw !== 'false',
        includeSubagents: data.includeSubagents === '1' || data.includeSubagents === 'true',
        limit: Number(data.limit) || 100,
      });
    },
    session: async (data) => {
      const conv = data.conversationId || defaultConvFn() || '';
      const sessionId = String(data.sessionId || conv || '').trim();
      if (!sessionId) return { sessionId: null, empty: true };
      const snap = await getSessionSnapshot(sessionId, {
        tail: Number(data.tail) || 120,
        before: Number(data.before) || 0,
        etag: typeof data.etag === 'string' ? data.etag : '',
        currentConvId: conv,
      });
      if (!snap) return { sessionId: null, empty: true, error: 'Conversation not found' };
      return snap;
    },
    sessionRaw: (data) => {
      const conv = data.conversationId || defaultConvFn() || '';
      const sessionId = String(data.sessionId || conv || '').trim();
      if (!sessionId) return { sessionId: null, error: 'Conversation not found' };
      return getSessionRaw(sessionId) || { sessionId: null, error: 'Conversation not found' };
    },
    sessionArtifact: (data) => {
      const conv = data.conversationId || defaultConvFn() || '';
      const sessionId = String(data.sessionId || conv || '').trim();
      return readSessionArtifact(sessionId, data.name || '');
    },
    sessionMedia: (data) => {
      const conv = data.conversationId || defaultConvFn() || '';
      const sessionId = String(data.sessionId || conv || '').trim();
      return readSessionMedia(sessionId, data.ref || '');
    },
    sessionTask: (data) => {
      const conv = data.conversationId || defaultConvFn() || '';
      const sessionId = String(data.sessionId || conv || '').trim();
      return readSessionTaskLog(sessionId, data.name || '');
    },
    filePreview: (data) => readWorkspaceFile(data.uri || data.path || ''),
    createSession: (data) => createSession(data || {}),
    sendMessage: (data) => sendSessionMessage(data || {}),
    deleteSession: (data) => deleteSession(data || {}),
    restoreSession: (data) => restoreSession(data || {}),
    emptyTrash: () => emptyTrash(),
    lsSessionAction: (data) => lsSessionAction(data || {}),
    slashCommands: () => listSlashCommands(),
    upload: (data) => saveUpload(data || {}),
    uploadPreview: (data) => readUploadPreview(data?.name || ''),
    createProject: (data) => createProject(data || {}),
    pickFolder: () => pickFolderNative(),
    usage: (data) => getModelUsage({ force: data?.force === '1' || data?.force === 'true' }),
    agyModels: (data) => getAgyModels({ force: data?.force === '1' || data?.force === 'true' }),
    agyServerStatus: () => getAgyServerStatus(),
    agyServerControl: (data) => controlAgyServer(data?.action || 'status'),
    agyStatus: () => {
      const bin = findAgyBinary();
      return {
        available: false,
        installed: Boolean(bin),
        binary: bin || '',
        ptySupported: false,
        sessions: [],
        note: 'Launch swarm-studio.exe (Rust) for live ConPTY agy + /btw sessions.',
      };
    },
  };
}

const cli = parseCliArgs(process.argv.slice(2));
const hasSidecarEnv = Boolean(
  process.env.ANTIGRAVITY_SIDECAR_WEB_PORT &&
  process.env.ANTIGRAVITY_LS_ADDRESS &&
  process.env.ANTIGRAVITY_CSRF_TOKEN
);

async function startSidecar() {
  const sdk = await import('sidecar_sdk').catch(() => null);
  if (!sdk?.SidecarApp) return false;

  const { SidecarApp, Response } = sdk;
  const app = new SidecarApp();
  const h = createHandlers(() => app.config.conversationId || '', {
    mode: 'sidecar',
    host: '127.0.0.1',
    port: Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) || 0,
  });

  app.page('/', () => readWeb('index.html'));
  app.api('/favicon.svg', () => new Response(readLogoSvg(), {
    contentType: 'image/svg+xml',
    headers: { 'Cache-Control': 'public, max-age=86400' },
  }), 'GET');
  app.api('/manifest.webmanifest', () => new Response(PWA_MANIFEST, {
    contentType: 'application/manifest+json; charset=utf-8',
    headers: { 'Cache-Control': 'no-cache' },
  }), 'GET');

  for (const [route, [file, contentType]] of Object.entries(STATIC_FILES)) {
    app.api(route, () => new Response(readWeb(file), {
      contentType,
      headers: { 'Cache-Control': 'no-cache' },
    }), 'GET');
  }

  app.api('/api/health', (data) => h.health(data), 'GET');
  app.api('/api/swarms', (data) => h.swarms(data), 'GET');
  app.api('/api/swarm', (data) => h.swarm(data), 'GET');
  app.api('/api/swarm/messages', (data) => h.messages(data), 'GET');
  app.api('/api/swarm/raw', (data) => h.raw(data), 'GET');
  app.api('/api/sessions', (data) => h.sessions(data), 'GET');
  app.api('/api/session', (data) => h.session(data), 'GET');
  app.api('/api/session/raw', (data) => h.sessionRaw(data), 'GET');
  app.api('/api/session/artifact', (data) => {
    const res = h.sessionArtifact(data);
    if (!res) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, contentType: 'application/json' });
    if (res.error) return new Response(JSON.stringify({ error: res.error }), { status: res.status || 400, contentType: 'application/json' });
    if (res.kind === 'image' && data.raw === '1') {
      return new Response(res.buffer, { contentType: res.contentType, headers: { 'Cache-Control': 'private, max-age=3600' } });
    }
    if (res.kind === 'image') {
      return { kind: 'image', name: res.name, contentType: res.contentType, size: res.size };
    }
    return res;
  }, 'GET');
  app.api('/api/session/media', (data) => {
    const res = h.sessionMedia(data);
    if (!res) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, contentType: 'application/json' });
    if (res.error) return new Response(JSON.stringify({ error: res.error }), { status: res.status || 400, contentType: 'application/json' });
    return new Response(res.buffer, { contentType: res.contentType, headers: { 'Cache-Control': 'private, max-age=3600' } });
  }, 'GET');
  app.api('/api/session/task', (data) => {
    const res = h.sessionTask(data);
    if (!res) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, contentType: 'application/json' });
    if (res.error) return new Response(JSON.stringify({ error: res.error }), { status: res.status || 400, contentType: 'application/json' });
    return res;
  }, 'GET');
  app.api('/api/file/preview', async (data) => {
    const res = await h.filePreview(data);
    if (!res) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, contentType: 'application/json' });
    if (res.error) return new Response(JSON.stringify({ error: res.error }), { status: res.status || 400, contentType: 'application/json' });
    if (res.kind === 'image' && (data.raw === '1' || data.raw === 'true')) {
      return new Response(res.buffer, { contentType: res.contentType, headers: { 'Cache-Control': 'private, max-age=300' } });
    }
    if (res.kind === 'image') {
      return { kind: 'image', name: res.name, path: res.path, ext: res.ext, contentType: res.contentType, size: res.size };
    }
    return res;
  }, 'GET');
  app.api('/api/sessions/create', async (data) => {
    const out = await h.createSession(data);
    if (!out.ok && out.status) {
      return new Response(JSON.stringify(out), { status: out.status, contentType: 'application/json; charset=utf-8' });
    }
    return out;
  }, 'POST');
  app.api('/api/sessions/send', async (data) => {
    const out = await h.sendMessage(data);
    if (!out.ok && out.status) {
      return new Response(JSON.stringify(out), { status: out.status, contentType: 'application/json; charset=utf-8' });
    }
    return out;
  }, 'POST');
  app.api('/api/sessions/delete', async (data) => {
    const out = await h.deleteSession(data);
    if (!out.ok && out.status) {
      return new Response(JSON.stringify(out), { status: out.status, contentType: 'application/json; charset=utf-8' });
    }
    return out;
  }, 'POST');
  app.api('/api/sessions/restore', async (data) => {
    const out = await h.restoreSession(data);
    if (!out.ok && out.status) {
      return new Response(JSON.stringify(out), { status: out.status, contentType: 'application/json; charset=utf-8' });
    }
    return out;
  }, 'POST');
  app.api('/api/sessions/trash/empty', async () => {
    const out = await h.emptyTrash();
    if (!out.ok && out.status && out.status >= 400) {
      return new Response(JSON.stringify(out), { status: out.status, contentType: 'application/json; charset=utf-8' });
    }
    return out;
  }, 'POST');
  app.api('/api/sessions/ls-action', async (data) => {
    const out = await h.lsSessionAction(data);
    if (!out.ok && out.status) {
      return new Response(JSON.stringify(out), { status: out.status, contentType: 'application/json; charset=utf-8' });
    }
    return out;
  }, 'POST');
  app.api('/api/slash-commands', () => h.slashCommands(), 'GET');
  app.api('/api/uploads', (data) => {
    const out = h.upload(data);
    if (!out.ok && out.status) {
      return new Response(JSON.stringify(out), { status: out.status, contentType: 'application/json; charset=utf-8' });
    }
    return out;
  }, 'POST');
  app.api('/api/uploads/preview', (data) => {
    const out = h.uploadPreview(data);
    if (!out) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, contentType: 'application/json' });
    if (out.error) return new Response(JSON.stringify({ error: out.error }), { status: out.status || 400, contentType: 'application/json' });
    return new Response(out.buffer, { contentType: out.contentType, headers: { 'Cache-Control': 'private, max-age=3600' } });
  }, 'GET');
  app.api('/api/projects/create', async (data) => {
    const out = await h.createProject(data);
    if (!out.ok && out.status) {
      return new Response(JSON.stringify(out), { status: out.status, contentType: 'application/json; charset=utf-8' });
    }
    return out;
  }, 'POST');
  app.api('/api/pick-folder', () => h.pickFolder(), 'POST');
  app.api('/api/usage', (data) => h.usage(data), 'GET');
  app.api('/api/agy/models', (data) => h.agyModels(data), 'GET');
  app.api('/api/agy/server', () => h.agyServerStatus(), 'GET');
  app.api('/api/agy/server', async (data) => {
    const out = await h.agyServerControl(data);
    if (!out.ok && out.status) {
      return new Response(JSON.stringify(out), { status: out.status, contentType: 'application/json; charset=utf-8' });
    }
    return out;
  }, 'POST');
  app.api('/api/agy/status', () => h.agyStatus(), 'GET');

  // Sidecar External Web / LAN Bridge (auto-starts strictly on 127.0.0.1 unless background desktop_bridge daemon owns it)
  let bridgeState = { server: null, port: 0, host: '127.0.0.1', lan: false, token: '', lanUrls: [] };
  let externalDaemon = null;
  const bridgeStatusPayload = () => {
    const running = Boolean(bridgeState.server);
    if (!running && externalDaemon?.alive) {
      return {
        running: true,
        managedBy: 'desktop_bridge',
        port: externalDaemon.port,
        host: '127.0.0.1',
        lan: false,
        authRequired: false,
        localUrl: externalDaemon.url,
        lanUrls: [],
        tokenHint: '',
      };
    }
    const tokQ = bridgeState.token ? `/?access=${encodeURIComponent(bridgeState.token)}` : '';
    return {
      running,
      managedBy: running ? 'swarm_studio' : '',
      port: running ? bridgeState.port : 4790,
      host: bridgeState.host,
      lan: bridgeState.lan,
      authRequired: Boolean(bridgeState.token),
      localUrl: running ? `http://127.0.0.1:${bridgeState.port}${tokQ}` : '',
      lanUrls: running ? bridgeState.lanUrls.map((u) => `${u}${tokQ}`) : [],
      tokenHint: bridgeState.token ? `${bridgeState.token.slice(0, 4)}…${bridgeState.token.slice(-4)}` : '',
    };
  };
  const stopBridgeInternal = () => {
    if (bridgeState.server) {
      try { bridgeState.server.close(); } catch { /* ignore */ }
      bridgeState = { server: null, port: 0, host: '127.0.0.1', lan: false, token: '', lanUrls: [] };
    }
    clearLocalBridgeFile();
  };
  const startBridgeInternal = async ({ port = 4790, lan = false, tryRange = false } = {}) => {
    const reqLan = Boolean(lan);
    const reqHost = reqLan ? '0.0.0.0' : '127.0.0.1';
    stopBridgeInternal();
    const candidates = tryRange && !reqLan
      ? Array.from({ length: 10 }, (_, idx) => 4790 + idx)
      : [Math.max(1024, Math.min(65535, Number(port) || 4790))];
    let lastErr = null;
    for (const candidatePort of candidates) {
      const bridgeToken = reqLan ? randomBytes(16).toString('hex') : '';
      const lanUrls = reqLan ? getLanUrls(candidatePort) : [];
      const bh = createHandlers(() => app.config.conversationId || '', {
        mode: 'web',
        engine: 'node-bridge',
        bridgeKind: 'swarm_studio',
        host: reqHost,
        port: candidatePort,
        lanUrls,
        authRequired: Boolean(bridgeToken),
      });
      const srv = createStandaloneHttpServer(bh, { port: candidatePort, host: reqHost, token: bridgeToken });
      try {
        await new Promise((resolve, reject) => {
          srv.once('error', reject);
          srv.listen(candidatePort, reqHost, () => {
            srv.off('error', reject);
            resolve();
          });
        });
        bridgeState = { server: srv, port: candidatePort, host: reqHost, lan: reqLan, token: bridgeToken, lanUrls };
        if (!reqLan) writeLocalBridgeFile(candidatePort, 'swarm_studio');
        return { ok: true, ...bridgeStatusPayload() };
      } catch (err) {
        lastErr = err;
        try { srv.close(); } catch { /* ignore */ }
      }
    }
    return { ok: false, error: lastErr?.message || 'Failed to bind loopback bridge port' };
  };

  app.api('/api/bridge/status', async () => {
    if (!bridgeState.server) {
      const existing = await probeLocalBridgeFile();
      externalDaemon = existing.alive && existing.kind === 'desktop_bridge' ? existing : null;
    }
    return bridgeStatusPayload();
  }, 'GET');
  app.api('/api/bridge/start', async (data) => {
    const out = await startBridgeInternal({ port: Number(data?.port) || 4790, lan: Boolean(data?.lan), tryRange: false });
    if (!out.ok) {
      return new Response(JSON.stringify(out), { status: 500, contentType: 'application/json; charset=utf-8' });
    }
    return out;
  }, 'POST');
  app.api('/api/bridge/stop', async () => {
    stopBridgeInternal();
    const existing = await probeLocalBridgeFile();
    externalDaemon = existing.alive && existing.kind === 'desktop_bridge' ? existing : null;
    return { ok: true, ...bridgeStatusPayload() };
  }, 'POST');
  app.api('/api/frame', (data) => {
    const img = h.frame(data);
    if (!img) return new Response('Not found', { status: 404 });
    return new Response(img.buffer, {
      contentType: img.contentType,
      headers: { 'Cache-Control': 'private, max-age=3600' },
    });
  }, 'GET');

  process.on('exit', clearLocalBridgeFile);
  process.on('SIGINT', () => { clearLocalBridgeFile(); process.exit(0); });
  process.on('SIGTERM', () => { clearLocalBridgeFile(); process.exit(0); });

  watchBackendFiles((changedFile) => {
    console.log(`[swarm-studio] backend file updated (${changedFile}), restarting sidecar cleanly`);
    stopBridgeInternal();
    process.exit(0);
  });

  const existingDaemon = await probeLocalBridgeFile();
  if (existingDaemon.alive && existingDaemon.kind === 'desktop_bridge') {
    externalDaemon = existingDaemon;
    console.log(`[swarm-studio] using background desktop_bridge at ${existingDaemon.url}`);
  } else {
    const autoRes = await startBridgeInternal({ port: 4790, lan: false, tryRange: true });
    if (autoRes.ok) {
      console.log(`[swarm-studio] auto loopback bridge ready at ${autoRes.localUrl}`);
    } else {
      console.warn(`[swarm-studio] auto loopback bridge skipped: ${autoRes.error}`);
    }
  }
  console.log(`[swarm-studio] sidecar starting with appData: ${findAppDataDirs().join(', ')}`);
  await app.run();
  return true;
}

async function startBridgeDaemon() {
  const hasLs = Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN);
  const hasAgentApi = Boolean(findAgentApiBinary());
  console.log(`[swarm-studio:bridge] starting (ls=${hasLs}, agentapi=${hasAgentApi})`);
  if (!hasLs && !hasAgentApi && !process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    console.warn('[swarm-studio:bridge] no Antigravity sidecar env detected; exiting cleanly');
    process.exit(0);
  }

  let server = null;
  let boundPort = 0;

  const closeDaemon = () => {
    if (server) {
      try { server.close(); } catch { /* ignore */ }
      server = null;
      boundPort = 0;
    }
    clearLocalBridgeFile();
  };

  const ensureListening = async () => {
    if (server && boundPort > 0) {
      const cur = readLocalBridgeRaw();
      if (!cur || Number(cur.pid) !== process.pid) {
        const probe = await probeLocalBridgeFile();
        if (!probe.alive) {
          writeLocalBridgeFile(boundPort, 'desktop_bridge');
        }
      }
      return;
    }
    const existing = await probeLocalBridgeFile();
    if (existing.alive && existing.kind === 'desktop_bridge') {
      return;
    }
    for (let candidatePort = 4790; candidatePort <= 4799; candidatePort++) {
      const bh = createHandlers(() => '', {
        mode: 'web',
        engine: 'node-bridge',
        bridgeKind: 'desktop_bridge',
        host: '127.0.0.1',
        port: candidatePort,
        lanUrls: [],
        authRequired: false,
      });
      const srv = createStandaloneHttpServer(bh, { port: candidatePort, host: '127.0.0.1', token: '' });
      try {
        await new Promise((resolve, reject) => {
          srv.once('error', reject);
          srv.listen(candidatePort, '127.0.0.1', () => {
            srv.off('error', reject);
            resolve();
          });
        });
        server = srv;
        boundPort = candidatePort;
        writeLocalBridgeFile(boundPort, 'desktop_bridge');
        console.log(`[swarm-studio:bridge] auto loopback bridge ready at http://127.0.0.1:${boundPort}`);
        return;
      } catch {
        try { srv.close(); } catch { /* ignore */ }
      }
    }
  };

  process.on('exit', clearLocalBridgeFile);
  process.on('SIGINT', () => { closeDaemon(); process.exit(0); });
  process.on('SIGTERM', () => { closeDaemon(); process.exit(0); });

  watchBackendFiles((changedFile) => {
    console.log(`[swarm-studio:bridge] backend file updated (${changedFile}), restarting daemon cleanly`);
    closeDaemon();
    process.exit(0);
  });

  await ensureListening();
  const keepalive = setInterval(() => {
    ensureListening().catch(() => { /* ignore */ });
  }, 15000);
  keepalive.unref?.();

  // Keep event loop alive inside Antigravity sidecar supervisor.
  await new Promise(() => {});
}

function createStandaloneHttpServer(h, { port, host, token = '' }) {
  const authToken = token || '';
  return createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    const data = Object.fromEntries(url.searchParams.entries());

    try {
      // Allow public PWA icon & manifest without auth prompt
      if (url.pathname === '/favicon.svg') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
        res.end(readLogoSvg());
        return;
      }
      if (url.pathname === '/manifest.webmanifest') {
        res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(PWA_MANIFEST);
        return;
      }

      // Loopback-only CSRF & DNS-rebinding protection when no bearer token is active
      if (!authToken && isLoopbackHost(host)) {
        const hostHdr = String(req.headers.host || '').trim();
        if (hostHdr && !/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(hostHdr)) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Forbidden host header' }));
          return;
        }
        if (req.method === 'POST') {
          const origin = String(req.headers.origin || '').trim();
          if (origin && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin)) {
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Forbidden cross-origin POST request' }));
            return;
          }
        }
      }

      // Enforce access token when configured (always auto-enabled for --lan / 0.0.0.0)
      if (authToken) {
        const qTok = url.searchParams.get('access') || '';
        if (qTok && safeTokenMatch(qTok, authToken)) {
          res.writeHead(302, {
            'Set-Cookie': `ss_auth=${encodeURIComponent(authToken)}; HttpOnly; SameSite=Lax; Path=/`,
            Location: url.pathname === '/' ? '/' : url.pathname,
          });
          res.end();
          return;
        }
        const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
        const headerTok = String(req.headers['x-swarm-token'] || '').trim();
        const cookieTok = parseCookieToken(req.headers.cookie);
        const authed =
          safeTokenMatch(bearer, authToken) ||
          safeTokenMatch(headerTok, authToken) ||
          safeTokenMatch(cookieTok, authToken);
        if (!authed) {
          if (url.pathname.startsWith('/api/')) {
            res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Unauthorized: access token required' }));
          } else {
            res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(loginPageHtml());
          }
          return;
        }
      }

      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(readWeb('index.html'));
        return;
      }
      if (url.pathname === '/preload.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(STANDALONE_PRELOAD);
        return;
      }
      if (STATIC_FILES[url.pathname]) {
        const [file, contentType] = STATIC_FILES[url.pathname];
        res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
        res.end(readWeb(file));
        return;
      }
      if (url.pathname === '/api/frame') {
        const img = h.frame(data);
        if (!img) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        res.writeHead(200, { 'Content-Type': img.contentType, 'Cache-Control': 'private, max-age=3600' });
        res.end(img.buffer);
        return;
      }
      if (url.pathname === '/api/session/artifact') {
        const out = h.sessionArtifact(data);
        if (!out) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Artifact not found' }));
          return;
        }
        if (out.error) {
          res.writeHead(out.status || 400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: out.error }));
          return;
        }
        if (out.kind === 'image' && data.raw === '1') {
          res.writeHead(200, { 'Content-Type': out.contentType, 'Cache-Control': 'private, max-age=3600' });
          res.end(out.buffer);
          return;
        }
        const payload = out.kind === 'image'
          ? { kind: 'image', name: out.name, contentType: out.contentType, size: out.size }
          : out;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(payload));
        return;
      }
      if (url.pathname === '/api/session/media') {
        const out = h.sessionMedia(data);
        if (!out) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Media not found' }));
          return;
        }
        if (out.error) {
          res.writeHead(out.status || 400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: out.error }));
          return;
        }
        res.writeHead(200, { 'Content-Type': out.contentType, 'Cache-Control': 'private, max-age=3600' });
        res.end(out.buffer);
        return;
      }
      if (url.pathname === '/api/session/task') {
        const out = h.sessionTask(data);
        if (!out) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Task log not found' }));
          return;
        }
        if (out.error) {
          res.writeHead(out.status || 400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: out.error }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(out));
        return;
      }
      if (url.pathname === '/api/file/preview') {
        const out = await h.filePreview(data);
        if (!out) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'File not found' }));
          return;
        }
        if (out.error) {
          res.writeHead(out.status || 400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: out.error }));
          return;
        }
        if (out.kind === 'image' && (data.raw === '1' || data.raw === 'true')) {
          res.writeHead(200, { 'Content-Type': out.contentType, 'Cache-Control': 'private, max-age=300' });
          res.end(out.buffer);
          return;
        }
        const payload = out.kind === 'image'
          ? { kind: 'image', name: out.name, path: out.path, ext: out.ext, contentType: out.contentType, size: out.size }
          : out;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(payload));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/sessions/create') {
        const bodyObj = await readJsonBody(req);
        const out = await h.createSession(bodyObj);
        res.writeHead(out.status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(out));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/sessions/send') {
        const bodyObj = await readJsonBody(req);
        const out = await h.sendMessage(bodyObj);
        res.writeHead(out.status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(out));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/sessions/delete') {
        const bodyObj = await readJsonBody(req);
        const out = await h.deleteSession(bodyObj);
        res.writeHead(out.status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(out));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/sessions/restore') {
        const bodyObj = await readJsonBody(req);
        const out = await h.restoreSession(bodyObj);
        res.writeHead(out.status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(out));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/sessions/trash/empty') {
        const out = await h.emptyTrash();
        res.writeHead(out.status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(out));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/sessions/ls-action') {
        const bodyObj = await readJsonBody(req);
        const out = await h.lsSessionAction(bodyObj);
        res.writeHead(out.status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(out));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/uploads') {
        const bodyObj = await readJsonBody(req, 14 * 1024 * 1024);
        const out = h.upload(bodyObj);
        res.writeHead(out.status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(out));
        return;
      }
      if (url.pathname === '/api/uploads/preview') {
        const out = h.uploadPreview(data);
        if (!out) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Upload not found' }));
          return;
        }
        if (out.error) {
          res.writeHead(out.status || 400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: out.error }));
          return;
        }
        res.writeHead(200, { 'Content-Type': out.contentType, 'Cache-Control': 'private, max-age=3600' });
        res.end(out.buffer);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/projects/create') {
        const bodyObj = await readJsonBody(req);
        const out = await h.createProject(bodyObj);
        res.writeHead(out.status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(out));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/pick-folder') {
        const out = await h.pickFolder();
        res.writeHead(out.status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(out));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/agy/server') {
        const bodyObj = await readJsonBody(req);
        const out = await h.agyServerControl(bodyObj);
        res.writeHead(out.status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(out));
        return;
      }
      const routeMap = {
        '/api/health': h.health,
        '/api/swarms': h.swarms,
        '/api/swarm': h.swarm,
        '/api/swarm/messages': h.messages,
        '/api/swarm/raw': h.raw,
        '/api/sessions': h.sessions,
        '/api/session': h.session,
        '/api/session/raw': h.sessionRaw,
        '/api/slash-commands': h.slashCommands,
        '/api/usage': h.usage,
        '/api/agy/models': h.agyModels,
        '/api/agy/server': h.agyServerStatus,
        '/api/agy/status': h.agyStatus,
      };
      if (routeMap[url.pathname]) {
        const payload = await routeMap[url.pathname](data);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(payload));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (err) {
      res.writeHead(err?.status || 500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err?.message || 'Internal error' }));
    }
  });
}

function startStandalone() {
  const port = cli.port;
  const host = cli.host;
  const exposed = !isLoopbackHost(host);
  const authToken = cli.token || (exposed ? randomBytes(16).toString('hex') : '');
  const lanUrls = exposed ? getLanUrls(port) : [];

  const h = createHandlers(() => '', {
    mode: 'web',
    engine: 'node',
    host,
    port,
    lanUrls,
    authRequired: Boolean(authToken),
  });

  const server = createStandaloneHttpServer(h, { port, host, token: authToken });

  server.listen(port, host, () => {
    const localUrl = `http://127.0.0.1:${port}${authToken ? `/?access=${encodeURIComponent(authToken)}` : ''}`;
    console.log(`[swarm-studio] Web App running at ${localUrl}`);
    if (exposed) {
      for (const u of lanUrls) {
        console.log(`[swarm-studio] LAN access URL: ${u}/?access=${encodeURIComponent(authToken)}`);
      }
      console.log(`[swarm-studio] Access token enabled (auto-generated for LAN exposure).`);
    }
    console.log(`[swarm-studio] appData dirs: ${findAppDataDirs().join(', ')}`);
    if (cli.open) openBrowser(localUrl);
  });
}

(async () => {
  if (cli.bridgeDaemon) {
    await startBridgeDaemon();
    return;
  }
  if (!cli.standalone && hasSidecarEnv) {
    const started = await startSidecar();
    if (started) return;
  }
  startStandalone();
})();
