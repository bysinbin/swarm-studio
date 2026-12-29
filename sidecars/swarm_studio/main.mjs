/**
 * Swarm Studio Sidecar entry point.
 *
 * Dual-mode runtime:
 * - Inside Antigravity App: uses `sidecar_sdk` (SidecarApp), inheriting real
 *   `/preload.js`, token auth, and `/_sidecar/*` agent messaging routes.
 * - Standalone (`node main.mjs --standalone`): serves the exact same HTTP API
 *   and static assets on 127.0.0.1:${PORT || 4789} with a lightweight
 *   `/preload.js` shim for instant local browser testing.
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSession,
  getSessionRaw,
  getSessionSnapshot,
  listSessions,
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
  '/js/app.js': ['js/app.js', 'application/javascript; charset=utf-8'],
};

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
      async sendMessage() {
        throw new Error('Direct messaging works inside the Antigravity side pane.');
      },
      async getConversationMetadata() { return {}; }
    },
    ui: {
      setTabTitle() {},
      openExternal(url) { window.open(url, '_blank', 'noopener'); },
      toggleConversation: null,
      toggleAuxPane: null
    }
  };
})();`;

function readWeb(relPath) {
  return readFileSync(join(WEB_DIR, relPath), 'utf-8');
}

function createHandlers(defaultConvFn) {
  const resolveSwarmId = (data) => {
    const requested = typeof data.swarmId === 'string' ? data.swarmId.trim() : '';
    if (requested) return { swarmId: requested, viewerConv: data.conversationId || defaultConvFn() || '' };
    const conv = data.conversationId || defaultConvFn() || '';
    const resolved = resolveConversation(conv);
    return { swarmId: resolved.swarmId, viewerConv: conv };
  };

  return {
    health: () => ({
      ok: true,
      appDataDirs: findAppDataDirs(),
      time: new Date().toISOString(),
    }),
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
        includeSubagents: data.includeSubagents === '1' || data.includeSubagents === 'true',
        limit: Number(data.limit) || 80,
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
    createSession: (data) => createSession(data || {}),
  };
}

const isStandaloneArg = process.argv.includes('--standalone');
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
  const h = createHandlers(() => app.config.conversationId || '');

  app.page('/', () => readWeb('index.html'));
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
  app.api('/api/sessions/create', async (data) => {
    const out = await h.createSession(data);
    if (!out.ok && out.status) {
      return new Response(JSON.stringify(out), {
        status: out.status,
        contentType: 'application/json; charset=utf-8',
      });
    }
    return out;
  }, 'POST');
  app.api('/api/frame', (data) => {
    const img = h.frame(data);
    if (!img) return new Response('Not found', { status: 404 });
    return new Response(img.buffer, {
      contentType: img.contentType,
      headers: { 'Cache-Control': 'private, max-age=3600' },
    });
  }, 'GET');

  console.log(`[swarm-studio] sidecar starting with appData: ${findAppDataDirs().join(', ')}`);
  await app.run();
  return true;
}

function startStandalone() {
  const port = Number(process.env.PORT) || 4789;
  const host = '127.0.0.1';
  const h = createHandlers(() => '');

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${host}:${port}`);
    const data = Object.fromEntries(url.searchParams.entries());

    try {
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
      if (req.method === 'POST' && url.pathname === '/api/sessions/create') {
        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > 64 * 1024) {
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
            return;
          }
          chunks.push(chunk);
        }
        const rawBody = Buffer.concat(chunks).toString('utf-8').trim();
        let bodyObj = {};
        if (rawBody) {
          try {
            bodyObj = JSON.parse(rawBody);
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
            return;
          }
        }
        const out = await h.createSession(bodyObj);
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
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err?.message || 'Internal error' }));
    }
  });

  server.listen(port, host, () => {
    console.log(`[swarm-studio] standalone preview on http://${host}:${port}`);
    console.log(`[swarm-studio] appData dirs: ${findAppDataDirs().join(', ')}`);
  });
}

(async () => {
  if (!isStandaloneArg && hasSidecarEnv) {
    const started = await startSidecar();
    if (started) return;
  }
  startStandalone();
})();
