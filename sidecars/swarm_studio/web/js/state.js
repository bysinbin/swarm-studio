/**
 * Swarm Studio reactive state, theme registry, host scheme detection,
 * safe storage (iframe-proof), formatting helpers, and API client.
 * Loaded as a classic script onto window.SwarmStudio so it works inside
 * Antigravity's plugin:/sandboxed sidecar iframes.
 */
(() => {
  const SS = (window.SwarmStudio = window.SwarmStudio || {});

  const memStore = new Map();
  function safeGet(key) {
    try {
      const v = window.localStorage?.getItem(key);
      if (v != null) return v;
    } catch {
      // Sandboxed iframe may block localStorage.
    }
    return memStore.has(key) ? memStore.get(key) : null;
  }
  function safeSet(key, val) {
    memStore.set(key, val);
    try {
      window.localStorage?.setItem(key, val);
    } catch {
      // Ignore storage quota / SecurityError in sandboxed frames.
    }
  }

  const THEMES = [
    {
      id: 'obsidian',
      name: 'Obsidian Linear',
      desc: 'Minimal dark studio',
      dot: '#8b5cf6',
      swatchBg: '#0b0c0f',
      swatchCard: '#181b22',
      swatchAccent: '#8b5cf6',
      swatchSecondary: '#22c55e',
    },
    {
      id: 'aegis',
      name: 'Aegis Control',
      desc: 'Pro telemetry cockpit',
      dot: '#06b6d4',
      swatchBg: '#080c14',
      swatchCard: '#162033',
      swatchAccent: '#06b6d4',
      swatchSecondary: '#10b981',
    },
    {
      id: 'pulse',
      name: 'Pulse Stream',
      desc: 'Feed & code first',
      dot: '#6366f1',
      swatchBg: '#131316',
      swatchCard: '#24242b',
      swatchAccent: '#6366f1',
      swatchSecondary: '#fb923c',
    },
    {
      id: 'prism',
      name: 'Prism Bento',
      desc: 'Frosted glass grid',
      dot: '#38bdf8',
      swatchBg: 'linear-gradient(135deg,#0d1017 0%,#151e2f 60%,#1c1630 100%)',
      swatchCard: 'rgba(255,255,255,0.12)',
      swatchAccent: '#38bdf8',
      swatchSecondary: '#8b5cf6',
    },
  ];

  const LS_THEME = 'swarm-studio.theme';
  const LS_SCHEME = 'swarm-studio.scheme';
  const LS_VIEW_MODE = 'swarm-studio.viewMode';
  const LS_SWARM = 'swarm-studio.lastSwarm';
  const LS_INCLUDE_CHATS = 'swarm-studio.includeChats';
  const LS_GROUP_PROJECTS = 'swarm-studio.groupProjects';

  const VALID_THEMES = new Set(THEMES.map((t) => t.id));
  const VALID_SCHEMES = new Set(['dark', 'light', 'auto']);
  const VALID_VIEW_MODES = new Set(['simple', 'detailed']);

  const rawSearch =
    (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
      window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
    location.search ||
    '';
  const urlParams = new URLSearchParams(rawSearch);
  const savedTheme = urlParams.get('theme') || safeGet(LS_THEME) || 'obsidian';
  const savedScheme = urlParams.get('scheme') || safeGet(LS_SCHEME) || 'dark';
  const savedViewMode = urlParams.get('view') || safeGet(LS_VIEW_MODE) || 'detailed';
  const initialTab = ['overview', 'hierarchy', 'board', 'graph', 'timeline', 'sessions'].includes(urlParams.get('tab'))
    ? urlParams.get('tab')
    : 'overview';

  const state = {
    theme: VALID_THEMES.has(savedTheme) ? savedTheme : 'obsidian',
    scheme: VALID_SCHEMES.has(savedScheme) ? savedScheme : 'dark',
    viewMode: VALID_VIEW_MODES.has(savedViewMode) ? savedViewMode : 'detailed',
    lastDetailedTab: initialTab,
    tab: initialTab,
    activeKind: urlParams.get('sessionId') ? 'session' : (urlParams.get('swarmId') ? 'swarm' : 'auto'),
    swarmId: urlParams.get('swarmId') || '',
    swarms: [],
    currentSwarmId: null,
    snap: null,
    etag: '',
    loading: true,
    lastPollAt: 0,

    // Messages & paging (merged older + tail)
    extraMessages: [],
    messagesOffset: 0,
    allMessages: [],

    // Filters & view state
    showKilled: null,
    hierarchySearch: '',
    hierarchyStatus: 'all',
    collapsedNodes: new Set(),

    boardChannel: '',
    boardSearch: '',
    boardFrom: '',
    boardTo: '',
    boardKind: '',
    boardFollow: true,
    boardRenderLimit: 60,
    expandedMsgs: new Set(),
    highlightSeq: 0,

    graphMode: 'mentions',
    graphHideInactive: null,
    graphExpandAll: false,
    graphSelected: '',

    timelineHideInactive: null,

    // Unified replay state
    replayLive: true,
    replayIndex: 0,
    replayPlaying: false,
    replaySpeed: 1,

    composerTarget: '',

    // Normal conversation & step tracking state
    includeConversations: safeGet(LS_INCLUDE_CHATS) !== '0',
    sessionsIncludeSwarms: true,
    sessionsIncludeBtw: true,
    sessionsBtwCount: 0,
    runtimeInfo: null,
    sessionsGroupByProject: safeGet(LS_GROUP_PROJECTS) !== '0',
    projects: [],
    sessionProjectFilter: '',
    expandedProjects: new Set(),
    sessions: [],
    trashedSessions: [],
    sessionsTrashedCount: 0,
    lastDeletedSession: null,
    sessionsRunningCount: 0,
    sessionsApiUnavailable: false,
    selectedSessionId: urlParams.get('sessionId') || '',
    sessionParentStack: [],
    sessionSnap: null,
    sessionExtraSteps: [],
    sessionAllSteps: [],
    sessionOffset: 0,
    sessionEtag: '',
    sessionSearch: '',
    sessionStatusFilter: 'all',
    sessionStepType: 'all',
    sessionStepSearch: '',
    sessionNewestFirst: true,
    sessionShowThinking: true,
    sessionRenderLimit: 80,
    expandedSteps: new Set(),
  };

  const listeners = new Set();
  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }
  function emit(reason = 'update') {
    for (const fn of listeners) fn(reason);
  }

  // Keep reading host --background (NOT --ss-bg) for Auto polarity mode!
  function detectHostScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #0b0c0f)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length >= 3) {
      const scale = c.startsWith('color(') ? 1 : 255;
      const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      return lum < 0.5 ? 'dark' : 'light';
    }
    return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }

  function applyTheme(theme = state.theme, scheme = state.scheme) {
    if (VALID_THEMES.has(theme)) state.theme = theme;
    if (VALID_SCHEMES.has(scheme)) state.scheme = scheme;
    safeSet(LS_THEME, state.theme);
    safeSet(LS_SCHEME, state.scheme);

    const effectiveScheme = state.scheme === 'auto' ? detectHostScheme() : state.scheme;
    document.documentElement.dataset.style = state.theme;
    document.documentElement.dataset.scheme = effectiveScheme;

    const dot = document.getElementById('theme-active-dot');
    const meta = THEMES.find((t) => t.id === state.theme);
    if (dot && meta) dot.style.background = meta.dot;
    emit('theme');
  }

  function applyViewMode(mode = state.viewMode) {
    if (VALID_VIEW_MODES.has(mode)) state.viewMode = mode;
    safeSet(LS_VIEW_MODE, state.viewMode);
    document.documentElement.dataset.viewMode = state.viewMode;
    document.querySelectorAll('[data-view-mode-opt]').forEach((btn) => {
      const active = btn.dataset.viewModeOpt === state.viewMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    emit('viewMode');
  }

  function getLastSwarmId() {
    return safeGet(LS_SWARM) || '';
  }
  function setLastSwarmId(id) {
    if (id) safeSet(LS_SWARM, id);
  }
  function setIncludeConversations(val) {
    state.includeConversations = Boolean(val);
    safeSet(LS_INCLUDE_CHATS, state.includeConversations ? '1' : '0');
  }
  function setSessionsGroupByProject(val) {
    state.sessionsGroupByProject = Boolean(val);
    safeSet(LS_GROUP_PROJECTS, state.sessionsGroupByProject ? '1' : '0');
  }

  function rebuildAllSessionSteps() {
    const snapSteps = state.sessionSnap?.steps || [];
    if (!state.sessionExtraSteps.length) {
      state.sessionAllSteps = snapSteps;
      state.sessionOffset = state.sessionSnap?.offset || 0;
      return;
    }
    const seen = new Set();
    const merged = [];
    for (const s of [...state.sessionExtraSteps, ...snapSteps]) {
      const k = `${s.index}:${s.type}`;
      if (seen.has(k)) continue;
      seen.add(k);
      merged.push(s);
    }
    merged.sort((a, b) => a.index - b.index);
    state.sessionAllSteps = merged;
  }

  function fmtTokens(n) {
    const v = Number(n || 0);
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
    return String(v);
  }

  function fmtDuration(ms) {
    const v = Number(ms || 0);
    if (v <= 0) return '';
    if (v < 1000) return `${Math.round(v)}ms`;
    const s = v / 1000;
    if (s < 60) return `${s.toFixed(1)}s`;
    const m = Math.floor(s / 60);
    return `${m}m ${Math.round(s % 60)}s`;
  }

  async function apiGet(path) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(path, { method: 'GET' });
    if (res.status === 401 && location.pathname !== '/login') {
      location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
      throw new Error('Unauthorized');
    }
    if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
    return res.json();
  }

  async function apiPost(path, body) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    if (res.status === 401 && location.pathname !== '/login' && !String(path).startsWith('/api/auth/')) {
      location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
      throw new Error('Unauthorized');
    }
    const text = await res.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { error: text };
      }
    }
    if (!res.ok) throw new Error(data?.error || `${path} -> HTTP ${res.status}`);
    return data;
  }

  function getCurrentConvId() {
    return window.sidecar?.conversationId || urlParams.get('conversationId') || '';
  }

  function rebuildAllMessages() {
    const snapMsgs = state.snap?.messages || [];
    if (!state.extraMessages.length) {
      state.allMessages = snapMsgs;
      state.messagesOffset = state.snap?.messagesOffset || 0;
      return;
    }
    const seen = new Set();
    const merged = [];
    for (const m of [...state.extraMessages, ...snapMsgs]) {
      if (seen.has(m.seq)) continue;
      seen.add(m.seq);
      merged.push(m);
    }
    merged.sort((a, b) => a.seq - b.seq);
    state.allMessages = merged;
  }

  function getEffectiveShowKilled() {
    if (state.showKilled !== null) return state.showKilled;
    return Boolean(state.snap?.archived);
  }

  function getEffectiveGraphHideInactive() {
    if (state.graphHideInactive !== null) return state.graphHideInactive;
    return Boolean(state.snap && !state.snap.archived && (state.snap.members || []).length > 20);
  }

  function getEffectiveTimelineHideInactive() {
    if (state.timelineHideInactive !== null) return state.timelineHideInactive;
    return Boolean(state.snap && !state.snap.archived && (state.snap.timeline?.lanes || []).length > 15);
  }

  function getMemberMap() {
    const map = new Map();
    for (const m of state.snap?.members || []) map.set(m.name, m);
    return map;
  }

  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ESC_MAP[ch]);

  const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  const dayTimeFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  const fullFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

  function fmtTime(ts) {
    if (!Number.isFinite(ts) || ts <= 0) return '';
    const d = new Date(ts);
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    return sameDay ? timeFmt.format(d) : dayTimeFmt.format(d);
  }

  function fmtClockOnly(ts) {
    if (!Number.isFinite(ts) || ts <= 0) return '';
    return timeFmt.format(new Date(ts));
  }

  function fmtFull(ts) {
    if (!Number.isFinite(ts) || ts <= 0) return '';
    return fullFmt.format(new Date(ts));
  }

  function fmtRel(ts) {
    if (!Number.isFinite(ts) || ts <= 0) return '';
    const diff = Math.max(0, Date.now() - ts);
    const s = Math.floor(diff / 1000);
    if (s < 45) return 'just now';
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 48) return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
  }

  function fmtNum(n) {
    return Number(n || 0).toLocaleString();
  }

  Object.assign(SS, {
    THEMES,
    state,
    subscribe,
    emit,
    applyTheme,
    applyViewMode,
    getLastSwarmId,
    setLastSwarmId,
    setIncludeConversations,
    setSessionsGroupByProject,
    apiGet,
    apiPost,
    getCurrentConvId,
    rebuildAllMessages,
    rebuildAllSessionSteps,
    getEffectiveShowKilled,
    getEffectiveGraphHideInactive,
    getEffectiveTimelineHideInactive,
    getMemberMap,
    esc,
    fmtTime,
    fmtClockOnly,
    fmtFull,
    fmtRel,
    fmtNum,
    fmtTokens,
    fmtDuration,
  });
})();
