/**
 * Swarm Studio main orchestrator (classic script, iframe-safe).
 */
(() => {
  const SS = window.SwarmStudio;
  const {
    THEMES,
    apiGet,
    apiPost,
    applyTheme,
    applyViewMode,
    askBtwInWorkspace,
    attachSlashPalette,
    clearMarkdownCache,
    closeAgyModal,
    closeBtwDrawer,
    closeComposerModelPopover,
    closeNewProjectModal,
    closeSlashPalette,
    closeUsagePopover,
    closeVoicePanel,
    esc,
    fetchModelUsage,
    fmtNum,
    fmtRel,
    focusAgyPty,
    getCurrentConvId,
    getLastSwarmId,
    highlightCode,
    initAgyExtras,
    initVoiceAssistant,
    isGraphInteracting,
    isTimelineScrubbing,
    loadEarlier,
    loadEarlierSessionSteps,
    loadAgyModels,
    loadSlashCommands,
    openAgyModal,
    openBridgePopover,
    openNewProjectModal,
    openUsagePopover,
    openVoicePanel,
    rebuildAllMessages,
    rebuildAllSessionSteps,
    refreshVoiceProjects,
    renderAttachmentChips,
    renderBoardTab,
    renderCompactBoard,
    renderCompactHierarchy,
    renderCompactTimeline,
    renderGraphTab,
    renderHierarchyTab,
    renderMarkdown,
    renderMiniGraph,
    renderOrbConstellation,
    renderOrgDiagram,
    renderSessionChat,
    renderSessionGraph,
    renderSessionHierarchy,
    renderSessionOverview,
    renderSessionsTab,
    renderSessionTimeline,
    renderTimelineTab,
    renderUsageWidget,
    setIncludeConversations,
    setLastSwarmId,
    startAgyForConversation,
    startNativeAgyTurn,
    state,
    stopReplayTimer,
    toggleComposerDictation,
    toggleReplayPlay,
    toggleVoiceListening,
    toggleVoicePanel,
    uploadFilesToServer,
    watchStreamRun,
    wireDropAndPaste,
  } = SS;

  const $ = (id) => document.getElementById(id);
  let pollTimer = null;
  let rawData = null;
  let activeRawKey = 'members';
  let lastTabSig = { tab: '', sig: '' };
  let prismScrubbing = false;
  let prismSliderRaf = 0;
  let composerAttachments = [];
  let ncAttachments = [];

  function showFatal(err) {
    const el = $('loading-state');
    if (!el) return;
    el.classList.remove('hidden');
    el.innerHTML =
      `<div class="empty-card">` +
      `<h3 style="color:var(--ss-danger)">Swarm Studio failed to load</h3>` +
      `<p class="muted mono" style="font-size:11px;word-break:break-word">${esc(err?.message || String(err))}</p>` +
      `<button type="button" class="btn-ghost" id="ss-retry-btn" style="margin-top:8px">Retry</button>` +
      `</div>`;
    el.querySelector('#ss-retry-btn')?.addEventListener('click', () => location.reload());
  }

  window.addEventListener('error', (e) => {
    if (state.loading && !state.snap) showFatal(e.error || e.message);
  });

  function showToast(msg, kind = '', opts = {}) {
    const wrap = $('toast-container');
    if (!wrap) return;
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    const txt = document.createElement('span');
    txt.textContent = msg;
    el.appendChild(txt);
    const hasAction = Boolean(opts && opts.actionLabel && typeof opts.onAction === 'function');
    if (hasAction) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action-btn';
      btn.textContent = opts.actionLabel;
      btn.addEventListener('click', () => {
        el.remove();
        opts.onAction();
      });
      el.appendChild(btn);
    }
    wrap.appendChild(el);
    const duration = Number(opts?.durationMs) || (hasAction ? 8000 : 3200);
    setTimeout(() => el.remove(), duration);
  }
  SS.showToast = showToast;

  function renderThemeMenu() {
    const cardsEl = $('theme-cards');
    if (cardsEl) {
      cardsEl.innerHTML = THEMES.map((t) => {
        const active = state.theme === t.id;
        return (
          `<button type="button" class="theme-card ${active ? 'active' : ''}" data-pick-theme="${t.id}">` +
          `<div class="theme-swatch" style="background:${t.swatchBg}">` +
          `<div class="theme-swatch-row">` +
          `<span class="theme-swatch-dot" style="background:${t.swatchAccent}"></span>` +
          `<span class="theme-swatch-bar" style="background:${t.swatchCard}"></span>` +
          `</div>` +
          `<div class="theme-swatch-row">` +
          `<span class="theme-swatch-dot" style="background:${t.swatchSecondary}"></span>` +
          `<span class="theme-swatch-bar" style="background:${t.swatchAccent};opacity:0.55"></span>` +
          `</div>` +
          `</div>` +
          `<span class="theme-card-name">${esc(t.name)}</span>` +
          `<span class="theme-card-desc">${esc(t.desc)}</span>` +
          `</button>`
        );
      }).join('');
      cardsEl.querySelectorAll('[data-pick-theme]').forEach((btn) => {
        btn.addEventListener('click', () => {
          applyTheme(btn.dataset.pickTheme, state.scheme);
          renderThemeMenu();
          renderAll({ force: true });
        });
      });
    }
    document.querySelectorAll('[data-scheme-opt]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.schemeOpt === state.scheme);
    });
  }

  function closeAllPopovers() {
    ['swarm-switcher-menu', 'theme-menu'].forEach((id) => $(id)?.classList.add('hidden'));
    $('swarm-switcher-btn')?.setAttribute('aria-expanded', 'false');
    $('theme-btn')?.setAttribute('aria-expanded', 'false');
  }

  function togglePopover(menuId, btnId, forceState) {
    const menu = $(menuId);
    const btn = $(btnId);
    if (!menu || !btn) return;
    const open = forceState !== undefined ? forceState : menu.classList.contains('hidden');
    closeAllPopovers();
    if (open) {
      menu.classList.remove('hidden');
      btn.setAttribute('aria-expanded', 'true');
    }
  }

  function isViewingSession() {
    return state.tab === 'sessions' || state.activeKind === 'session';
  }

  function renderSwarmMenu(filter = '') {
    const list = $('swarm-menu-list');
    const countEl = $('swarm-menu-count');
    const chatsBadge = $('switcher-chats-badge');
    const tick = $('switcher-include-chats');
    if (tick && tick.checked !== Boolean(state.includeConversations)) {
      tick.checked = Boolean(state.includeConversations);
    }
    if (chatsBadge) {
      const c = state.sessionsRunningCount > 0 ? state.sessionsRunningCount : state.sessions.length;
      chatsBadge.textContent = state.sessionsRunningCount > 0 ? `${state.sessionsRunningCount} live` : String(c);
      chatsBadge.classList.toggle('hidden', c === 0);
    }
    if (!list) return;
    const q = filter.trim().toLowerCase();
    const filteredSwarms = state.swarms.filter((s) => !q || `${s.title} ${s.goalTitle} ${s.id}`.toLowerCase().includes(q));
    const filteredSessions = state.includeConversations
      ? state.sessions.filter((s) => !q || `${s.title} ${s.summary} ${s.id}`.toLowerCase().includes(q)).slice(0, 20)
      : [];

    if (countEl) {
      countEl.textContent = state.includeConversations
        ? `${filteredSwarms.length} / ${filteredSessions.length}`
        : `${filteredSwarms.length}`;
    }

    const swarmsHtml = filteredSwarms.length
      ? filteredSwarms.map((s) => (
        `<button type="button" class="swarm-item ${state.activeKind === 'swarm' && s.id === state.swarmId ? 'selected' : ''}" data-pick-swarm="${esc(s.id)}">` +
        `<div class="swarm-item-top">` +
        `<span class="swarm-item-name">${esc(s.title)}</span>` +
        `<span class="status-pill ${s.archived ? 'archived' : 'live'}" style="height:18px;font-size:9.5px;padding:0 6px">` +
        `<span class="status-dot"></span>${s.archived ? 'Archived' : 'Live'}` +
        `</span>` +
        `</div>` +
        `<div class="swarm-item-meta">` +
        `<span class="mono">${s.memberCounts.total} agents</span>` +
        `<span class="mono">${s.totalMessages} posts</span>` +
        `<span>${esc(fmtRel(s.updatedAt))}</span>` +
        (s.isCurrent ? `<span class="badge role" style="padding:0 5px">current</span>` : '') +
        `</div>` +
        `</button>`
      )).join('')
      : `<p class="muted" style="text-align:center;padding:8px;font-size:11px">No matching swarms.</p>`;

    let html = `<div class="switcher-section-label">Swarms</div>${swarmsHtml}`;
    if (state.includeConversations) {
      const sessHtml = filteredSessions.length
        ? filteredSessions.map((s) => (
          `<button type="button" class="swarm-item ${state.activeKind === 'session' && s.id === state.selectedSessionId ? 'selected' : ''}" data-pick-session="${esc(s.id)}">` +
          `<div class="swarm-item-top">` +
          `<span class="swarm-item-name"><span class="state-dot ${s.status === 'working' ? 'working' : s.status === 'error' ? 'error' : 'waiting'}" style="display:inline-block;margin-right:5px;vertical-align:middle"></span>${(s.isPty || s.ptyId) ? `<span class="badge pty" style="padding:0 4px;font-size:8.8px;margin-right:4px">PTY</span>` : ''}${s.isBtw ? `<span class="badge btw" style="padding:0 4px;font-size:9px;margin-right:4px">BTW</span>` : ''}${s.source === 'cli' && !s.isPty && !s.ptyId ? `<span class="badge role" style="padding:0 4px;font-size:8.8px;margin-right:4px">CLI</span>` : ''}${esc(s.title)}</span>` +
          `<span class="status-pill ${s.status === 'working' ? 'live' : s.status === 'error' ? 'err' : 'archived'}" style="height:18px;font-size:9.5px;padding:0 6px">` +
          `<span class="status-dot"></span>${s.status === 'working' ? 'Running' : s.status === 'error' ? 'Error' : 'Idle'}` +
          `</span>` +
          `</div>` +
          `<div class="swarm-item-meta">` +
          `<span class="mono">${fmtNum(s.steps)} steps</span>` +
          (s.projectName ? `<span class="badge" style="padding:0 5px;font-size:9.5px">${esc(s.projectName)}</span>` : '') +
          (s.modelLabel ? `<span class="mono">${esc(s.modelLabel)}</span>` : '') +
          `<span>${esc(fmtRel(s.updatedAt))}</span>` +
          (s.isCurrent ? `<span class="badge role" style="padding:0 5px">current</span>` : '') +
          `</div>` +
          `</button>`
        )).join('')
        : state.sessionsApiUnavailable
        ? `<p class="muted" style="text-align:center;padding:8px;font-size:11px">Restart plugin to enable conversations API.</p>`
        : `<p class="muted" style="text-align:center;padding:8px;font-size:11px">No matching conversations.</p>`;
      html += `<div class="switcher-section-label" style="margin-top:6px">Conversations</div>${sessHtml}`;
    }
    list.innerHTML = html;

    list.querySelectorAll('[data-pick-swarm]').forEach((btn) => {
      btn.addEventListener('click', () => {
        closeAllPopovers();
        const id = btn.dataset.pickSwarm;
        if (state.tab === 'sessions') {
          state.activeKind = 'swarm';
          state.swarmId = id;
          setLastSwarmId(id);
          selectSession(id);
          return;
        }
        selectSwarm(id);
      });
    });
    list.querySelectorAll('[data-pick-session]').forEach((btn) => {
      btn.addEventListener('click', () => {
        closeAllPopovers();
        state.activeKind = 'session';
        selectSession(btn.dataset.pickSession);
      });
    });
  }

  async function selectSwarm(id) {
    if (!id) return;
    if (id === state.swarmId && state.activeKind === 'swarm' && state.snap) return;
    stopReplayTimer();
    clearMarkdownCache();
    state.activeKind = 'swarm';
    state.swarmId = id;
    setLastSwarmId(id);
    state.etag = '';
    state.snap = null;
    state.extraMessages = [];
    state.allMessages = [];
    state.messagesOffset = 0;
    state.showKilled = null;
    state.graphHideInactive = null;
    state.timelineHideInactive = null;
    state.boardRenderLimit = 60;
    state.highlightSeq = 0;
    state.graphSelected = '';
    state.boardChannel = '';
    state.boardFrom = '';
    state.boardTo = '';
    state.boardKind = '';
    state.boardSearch = '';
    state.replayLive = true;
    state.composerTarget = '';
    state.loading = true;
    lastTabSig = { tab: '', sig: '' };
    renderAll({ force: true });
    await fetchSwarm(true);
  }

  function buildAttentionHtml() {
    const items = state.snap?.attention || [];
    if (!items.length) return '';
    return `<div class="attention-strip">${items.map((a) => (
      `<div class="attention-item ${a.kind === 'stuck' ? 'stuck' : ''}">` +
      `<span><strong>${esc(a.member)}</strong> · ${esc(a.kind.toUpperCase())}: ${esc(a.detail)}</span>` +
      `<button type="button" class="btn-ghost sm" data-msg-agent="${esc(a.member)}">Message</button>` +
      `</div>`
    )).join('')}</div>`;
  }

  const DONE_TAG_RE = /\[\s*done\s*\]/i;
  const ROLE_WORKER_NAME_RE = /^(?:narrator|monitor)(?:-\d+)?$/i;

  function isTaskWorker(m) {
    if (!m) return false;
    if (m.role === 'coordinator' || m.role === 'monitor' || m.role === 'narrator') return false;
    if (ROLE_WORKER_NAME_RE.test(String(m.name || ''))) return false;
    return !m.role || m.role === 'worker';
  }

  function getWorkerCounts() {
    const s = state.snap;
    const base = s?.counts || { active: 0, waiting: 0, killed: 0, total: 0, steps: 0, stuck: 0, errors: 0 };
    const members = s?.members || [];
    if (!members.length) return base;
    let active = 0;
    let waiting = 0;
    let killed = 0;
    for (const m of members) {
      if (!isTaskWorker(m)) continue;
      if (m.status === 'working') active++;
      else if (m.status === 'killed') killed++;
      else waiting++;
    }
    return {
      ...base,
      active,
      waiting,
      killed,
      workerTotal: active + waiting + killed,
      stuck: base.stuck || 0,
      errors: base.errors || 0,
    };
  }

  function computeLiveThreads() {
    const rawThreads = state.snap?.plan?.threads || [];
    if (!rawThreads.length) return [];
    const memberMap = new Map((state.snap?.members || []).map((m) => [m.name, m]));
    const lastPostByAgent = new Map();
    for (const m of state.allMessages || []) {
      if (m.kind === 'control') continue;
      const prev = lastPostByAgent.get(m.agent);
      if (!prev || m.seq >= prev.seq) lastPostByAgent.set(m.agent, m);
    }
    const archived = Boolean(state.snap?.archived);

    return rawThreads.slice(0, 12).map((t) => {
      const rawTasks = Array.isArray(t.tasks) ? t.tasks : [];
      if (!rawTasks.length) {
        return {
          ...t,
          doneCount: t.status === 'done' ? 1 : 0,
          totalTasks: 1,
        };
      }
      const tasks = rawTasks.map((tk) => {
        const name = typeof tk === 'string' ? tk : tk.name;
        const mem = memberMap.get(name);
        const lp = lastPostByAgent.get(name);
        const latestIsDone = Boolean(lp && DONE_TAG_RE.test(lp.text || ''));
        const hasPosted = Boolean(lp || (mem?.posts || 0) > 0);
        let pct = 0;
        let st = 'queued';
        let done = false;
        if (archived || mem?.status === 'killed') {
          pct = 100; st = 'done'; done = true;
        } else if (mem?.failure) {
          pct = 35; st = 'blocked';
        } else if (mem?.status === 'working') {
          pct = 55; st = 'active';
        } else if (latestIsDone) {
          pct = 100; st = 'done'; done = true;
        } else if (hasPosted) {
          pct = 70; st = 'review';
        } else if ((mem?.steps || 0) > 0) {
          pct = 25; st = 'active';
        }
        return { name, state: st, pct, done, status: mem?.status || 'unknown' };
      });
      const totalTasks = tasks.length;
      const doneCount = tasks.filter((x) => x.done).length;
      const progressPct = Math.round(tasks.reduce((sum, x) => sum + x.pct, 0) / totalTasks);
      let status = 'waiting';
      if (archived || doneCount === totalTasks) status = 'done';
      else if (tasks.some((x) => x.state === 'blocked')) status = 'blocked';
      else if (tasks.some((x) => x.state === 'active')) status = 'active';
      else if (tasks.some((x) => x.state === 'review')) status = 'review';
      return {
        ...t,
        tasks,
        totalTasks,
        doneCount,
        progressPct,
        status,
      };
    });
  }

  function buildThreadsHtml(mode = 'bars') {
    const threads = computeLiveThreads();
    const statusColor = {
      done: '#2dd4bf',
      review: '#8b5cf6',
      active: '#f59e0b',
      blocked: '#ef4444',
      waiting: '#64748b',
    };
    const labelMap = {
      done: 'Complete',
      review: 'In Review',
      active: 'Active',
      waiting: 'Pending',
      blocked: 'Blocked',
    };

    if (mode === 'rings') {
      const many = threads.length >= 5;
      const size = many ? 76 : 84;
      const r = many ? 31 : 35;
      const stroke = many ? 6.5 : 7.5;
      const circ = 2 * Math.PI * r;
      const c = size / 2;
      return `<div class="rings-row ${many ? 'many' : ''}">${threads.map((t) => {
        const pct = Math.max(0, Math.min(100, t.progressPct || 0));
        const offset = circ * (1 - pct / 100);
        const col = statusColor[t.status] || '#38bdf8';
        return (
          `<div class="ring-item" title="${esc(t.title)} — ${t.doneCount}/${t.totalTasks} done (${labelMap[t.status] || t.status})">` +
          `<div class="ring-wrap">` +
          `<svg class="ring-svg" viewBox="0 0 ${size} ${size}">` +
          `<circle class="ring-bg" cx="${c}" cy="${c}" r="${r}" style="stroke-width:${stroke}"/>` +
          `<circle class="ring-fg" cx="${c}" cy="${c}" r="${r}" stroke="${col}" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}" style="stroke-width:${stroke};filter:drop-shadow(0 0 7px ${col}66)"/>` +
          `</svg>` +
          `<span class="ring-label"><span>${pct}%</span><span class="ring-sub">${t.doneCount}/${t.totalTasks}</span></span>` +
          `</div>` +
          `<span class="ring-title">${esc(t.title)}</span>` +
          `</div>`
        );
      }).join('')}</div>`;
    }
    if (mode === 'checklist') {
      return `<div class="thread-list">${threads.map((t) => (
        `<div class="pulse-goal-row">` +
        `<div class="pulse-goal-left">` +
        `<span class="state-dot ${t.status === 'done' ? 'working' : t.status === 'blocked' ? 'killed' : 'waiting'}"></span>` +
        `<span class="pulse-goal-name" title="${esc(t.title)}">${esc(t.title)}</span>` +
        `</div>` +
        `<span class="pulse-status-pill ${esc(t.status)}">${labelMap[t.status] || t.status} · ${t.doneCount}/${t.totalTasks}</span>` +
        `</div>`
      )).join('')}</div>`;
    }
    return `<div class="thread-list">${threads.map((t) => (
      `<div class="thread-card">` +
      `<div class="thread-top">` +
      `<span class="thread-name"><span class="thread-dot ${esc(t.status)}"></span>${esc(t.title)}</span>` +
      `<span class="thread-pct">${t.doneCount}/${t.totalTasks} · ${t.progressPct}%</span>` +
      `</div>` +
      `<div class="progress-track"><div class="progress-fill ${esc(t.status)}" style="width:${t.progressPct}%"></div></div>` +
      (t.goal ? `<div class="thread-goal">${esc(t.goal)}</div>` : '') +
      `</div>`
    )).join('')}</div>`;
  }

  function buildSparklineSvg() {
    const raw = state.snap?.timeline?.activityBuckets || [];
    if (!raw.length) return '';
    // Gentle 3-tap moving average + small lift so curves always look smooth & organic
    const buckets = raw.map((v, i) => {
      const a = raw[Math.max(0, i - 1)];
      const b = raw[Math.min(raw.length - 1, i + 1)];
      return (a + v * 2 + b) / 4;
    });
    const max = Math.max(1, ...buckets);
    const w = 480, h = 68;
    const pts = buckets.map((v, i) => ({
      x: (i / Math.max(1, buckets.length - 1)) * w,
      y: h - 8 - (v / max) * (h - 18),
    }));

    // Catmull-Rom to smooth Cubic Bézier path
    let line = `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[Math.min(pts.length - 1, i + 2)];
      const cp1x = p1.x + (p2.x - p0.x) / 6;
      const cp1y = Math.max(4, Math.min(h - 4, p1.y + (p2.y - p0.y) / 6));
      const cp2x = p2.x - (p3.x - p1.x) / 6;
      const cp2y = Math.max(4, Math.min(h - 4, p2.y - (p3.y - p1.y) / 6));
      line += ` C${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
    }
    const area = `${line} L${w},${h} L0,${h} Z`;
    return (
      `<svg class="sparkline-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">` +
      `<defs>` +
      `<linearGradient id="spk-stroke" x1="0" y1="0" x2="1" y2="0">` +
      `<stop offset="0%" stop-color="#2dd4bf"/>` +
      `<stop offset="50%" stop-color="#38bdf8"/>` +
      `<stop offset="100%" stop-color="#a78bfa"/>` +
      `</linearGradient>` +
      `<linearGradient id="spk-fill" x1="0" y1="0" x2="1" y2="0">` +
      `<stop offset="0%" stop-color="#2dd4bf" stop-opacity="0.18"/>` +
      `<stop offset="55%" stop-color="#38bdf8" stop-opacity="0.22"/>` +
      `<stop offset="100%" stop-color="#a78bfa" stop-opacity="0.28"/>` +
      `</linearGradient>` +
      `</defs>` +
      `<path d="${area}" fill="url(#spk-fill)" style="mask-image:linear-gradient(to bottom,#000,transparent)"/>` +
      `<path d="${line}" fill="none" stroke="url(#spk-stroke)" stroke-width="2.2" stroke-linecap="round"/>` +
      `</svg>`
    );
  }

  function renderOverviewTab(container) {
    if (!state.snap) {
      container.innerHTML = '';
      return;
    }
    const c = getWorkerCounts();
    const attn = buildAttentionHtml();
    const goalTitle = state.snap.plan?.title || state.snap.title;
    const goalLine = state.snap.plan?.line || '';
    const activeWorker = (state.snap.members || []).find((m) => isTaskWorker(m) && m.status === 'working' && m.activity);

    if (state.theme === 'aegis') {
      container.innerHTML =
        attn +
        `<div class="ov-grid-aegis">` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Agent Hierarchy</span><button type="button" class="btn-ghost sm" data-goto="hierarchy">${c.total} total</button></div>` +
        `<div id="ov-hier-slot"></div>` +
        `</div>` +
        `<div class="ov-stack">` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Communication Graph</span><button type="button" class="btn-ghost sm" data-goto="graph">Full graph</button></div>` +
        `<div id="ov-graph-slot"></div>` +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Activity Swimlane Timeline</span><button type="button" class="btn-ghost sm" data-goto="timeline">Replay</button></div>` +
        `<div id="ov-timeline-slot"></div>` +
        `</div>` +
        `</div>` +
        `</div>`;
      renderCompactHierarchy($('ov-hier-slot'), { maxHeight: 480, onAction: handleAction });
      renderMiniGraph($('ov-graph-slot'), { onAction: handleAction });
      renderCompactTimeline($('ov-timeline-slot'), { onAction: handleAction });
    } else if (state.theme === 'pulse') {
      container.innerHTML =
        attn +
        `<div class="ov-grid-pulse">` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Live Message Stream</span><button type="button" class="btn-ghost sm" data-goto="board">All ${state.snap.totalMessages} posts</button></div>` +
        `<div id="ov-board-slot"></div>` +
        `</div>` +
        `<div class="ov-stack">` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Swarm Goal</span><span class="card-subtitle mono">${state.snap.plan?.hasPlan ? 'plan.json' : 'auto'}</span></div>` +
        buildThreadsHtml('checklist') +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Hierarchy</span><button type="button" class="btn-ghost sm" data-goto="hierarchy">Expand</button></div>` +
        `<div id="ov-hier-slot"></div>` +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Mention Graph</span><button type="button" class="btn-ghost sm" data-goto="graph">Open</button></div>` +
        `<div id="ov-graph-slot"></div>` +
        `</div>` +
        `</div>` +
        `</div>`;
      renderCompactBoard($('ov-board-slot'), { limit: 4, onAction: handleAction });
      renderCompactHierarchy($('ov-hier-slot'), { maxHeight: 220, onAction: handleAction });
      renderOrbConstellation($('ov-graph-slot'), { onAction: handleAction });
    } else if (state.theme === 'prism') {
      const prevInput = container.querySelector('#prism-composer-input');
      const prevDraft = prevInput ? prevInput.value : '';
      const prevFocused = Boolean(prevInput && document.activeElement === prevInput);
      const prevSelStart = prevFocused ? prevInput.selectionStart : null;
      const prevSelEnd = prevFocused ? prevInput.selectionEnd : null;

      const totalMsgs = Math.max(1, state.allMessages.length);
      const rIdx = state.replayLive ? totalMsgs - 1 : Math.max(0, Math.min(totalMsgs - 1, state.replayIndex));
      const recentRows = state.allMessages.filter((m) => m.kind !== 'control').slice(-3).reverse();
      const members = state.snap.members || [];
      const targetOpts = members.map((m) => `<option value="${esc(m.name)}" ${m.name === state.composerTarget ? 'selected' : ''}>To: @${esc(m.name)}</option>`).join('');
      const feedRowsHtml = recentRows.map((m) => {
        const cleanText = String(m.text || '')
          .replace(/```[\s\S]*?```/g, '[code]')
          .replace(/[`*_#]/g, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 165);
        const t = SS.fmtClockOnly(m.ts) || m.time || '';
        return (
          `<button type="button" class="prism-feed-row" data-prism-seq="${m.seq}">` +
          `<span class="prism-feed-time">${esc(t)}</span>` +
          `<span class="muted">·</span>` +
          `<span class="mention-chip">@${esc(m.agent)}</span>` +
          `<span class="muted">→</span>` +
          `<span class="prism-feed-text">${esc(cleanText)}</span>` +
          `<span class="seq-pill">#${m.seq}</span>` +
          `</button>`
        );
      }).join('');

      const liveThreads = computeLiveThreads();
      const threadsDone = liveThreads.filter((t) => t.status === 'done').length;

      container.innerHTML =
        attn +
        `<div class="ov-bento">` +
        `<div class="ov-bento-row">` +
        `<div class="card">` +
        `<div class="card-head"><div><div class="card-title" style="font-size:14px">Swarm Goal &amp; Threads</div>${goalTitle ? `<div class="card-subtitle">${esc(goalTitle)}</div>` : ''}</div><span class="badge mono">${threadsDone}/${liveThreads.length} done</span></div>` +
        buildThreadsHtml('rings') +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title" style="font-size:14px">Live Swarm Pulse</span><span class="badge ${c.errors + c.stuck > 0 ? 'blocked' : 'done'}">${c.errors + c.stuck > 0 ? `${c.errors + c.stuck} alerts` : `● All healthy · ${fmtNum(c.steps)} steps`}</span></div>` +
        `<div class="big-kpis">` +
        `<div class="big-kpi"><div class="val">${c.active}</div><div class="lbl">Active</div></div>` +
        `<div class="big-kpi"><div class="val">${c.waiting}</div><div class="lbl">Waiting</div></div>` +
        `<div class="big-kpi"><div class="val">${c.stuck + c.errors}</div><div class="lbl">Stuck</div></div>` +
        `</div>` +
        (activeWorker
          ? `<div class="pulse-live-line"><span class="state-dot working"></span><strong>@${esc(activeWorker.name)}</strong><span class="muted">·</span><span class="activity-shimmer">${esc(activeWorker.activity)}</span></div>`
          : '') +
        buildSparklineSvg() +
        `</div>` +
        `</div>` +
        `<div class="ov-bento-row">` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title" style="font-size:14px">Agent Hierarchy</span></div>` +
        `<div id="ov-hier-slot"></div>` +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title" style="font-size:14px">Graph &amp; Timeline</span></div>` +
        `<div id="ov-graph-slot"></div>` +
        `<div class="orb-scrubber">` +
        `<button type="button" class="orb-scrub-btn" id="prism-rp-prev" title="Previous">◀</button>` +
        `<button type="button" class="orb-scrub-btn" id="prism-rp-play" title="Play / Pause">${state.replayPlaying ? '⏸' : '▶'}</button>` +
        `<input type="range" class="orb-scrub-track" id="prism-rp-slider" min="0" max="${Math.max(0, totalMsgs - 1)}" value="${rIdx}" aria-label="Replay timeline">` +
        `<button type="button" class="orb-live-pill ${state.replayLive ? '' : 'paused'}" id="prism-rp-live">● Live</button>` +
        `</div>` +
        `</div>` +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title" style="font-size:14px">Live Board &amp; Quick Dispatch</span></div>` +
        `<div class="prism-feed-list">${feedRowsHtml || `<span class="muted">No messages yet.</span>`}</div>` +
        `<div class="inline-composer">` +
        `<select id="prism-composer-target" class="inline-composer-target" aria-label="Recipient">${targetOpts}</select>` +
        `<input id="prism-composer-input" type="text" class="inline-composer-input" placeholder="Message @${esc(state.composerTarget || 'coordinator')}…">` +
        `<button type="button" id="prism-composer-send" class="inline-send-btn">Send</button>` +
        `</div>` +
        `</div>` +
        `</div>`;

      renderOrgDiagram($('ov-hier-slot'), { onAction: handleAction });
      renderOrbConstellation($('ov-graph-slot'), { onAction: handleAction });

      container.querySelectorAll('[data-prism-seq]').forEach((row) => {
        row.addEventListener('click', () => handleAction({ type: 'jumpSeq', seq: Number(row.dataset.prismSeq) }));
      });
      container.querySelector('#prism-rp-prev')?.addEventListener('click', () => {
        state.replayLive = false;
        state.replayIndex = Math.max(0, rIdx - 1);
        renderOverviewTab(container);
      });
      container.querySelector('#prism-rp-play')?.addEventListener('click', () => {
        toggleReplayPlay(() => renderOverviewTab(container));
      });
      const prismSlider = container.querySelector('#prism-rp-slider');
      if (prismSlider) {
        prismSlider.addEventListener('pointerdown', () => { prismScrubbing = true; });
        const endPrismScrub = () => { prismScrubbing = false; };
        prismSlider.addEventListener('pointerup', endPrismScrub);
        prismSlider.addEventListener('pointercancel', endPrismScrub);
        prismSlider.addEventListener('change', endPrismScrub);
        prismSlider.addEventListener('input', (e) => {
          state.replayLive = false;
          state.replayIndex = Number(e.target.value) || 0;
          const liveBtn = container.querySelector('#prism-rp-live');
          if (liveBtn) liveBtn.classList.add('paused');
          if (!prismSliderRaf) {
            prismSliderRaf = requestAnimationFrame(() => {
              prismSliderRaf = 0;
              renderOrbConstellation($('ov-graph-slot'), { onAction: handleAction });
            });
          }
        });
      }
      container.querySelector('#prism-rp-live')?.addEventListener('click', () => {
        state.replayLive = true;
        state.replayIndex = totalMsgs - 1;
        renderOverviewTab(container);
      });
      const pTarget = container.querySelector('#prism-composer-target');
      const pInput = container.querySelector('#prism-composer-input');
      const pSend = container.querySelector('#prism-composer-send');
      if (pInput && prevDraft) pInput.value = prevDraft;
      if (pInput && prevFocused) {
        pInput.focus();
        if (prevSelStart !== null && prevSelEnd !== null) {
          pInput.setSelectionRange(prevSelStart, prevSelEnd);
        }
      }
      pTarget?.addEventListener('change', (e) => {
        state.composerTarget = e.target.value;
        if (pInput) pInput.placeholder = `Message @${state.composerTarget}…`;
        if ($('composer-target')) $('composer-target').value = state.composerTarget;
      });
      const sendInline = async () => {
        const val = (pInput?.value || '').trim();
        if (!val) return;
        $('composer-input').value = val;
        if ($('composer-target')) $('composer-target').value = state.composerTarget;
        await sendDirectMessage();
        pInput.value = '';
      };
      pSend?.addEventListener('click', sendInline);
      pInput?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          sendInline();
        }
      });
    } else {
      container.innerHTML =
        attn +
        `<div class="ov-grid-obsidian">` +
        `<div class="ov-stack">` +
        `<div class="card">` +
        `<div class="card-head"><div><div class="card-title">Workstream Threads</div>${goalLine ? `<div class="card-subtitle">${esc(goalLine)}</div>` : ''}</div><span class="badge mono">${state.snap.plan?.hasPlan ? 'plan.json' : 'auto'}</span></div>` +
        buildThreadsHtml('bars') +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Agent Hierarchy</span><button type="button" class="btn-ghost sm" data-goto="hierarchy">${c.total} agents</button></div>` +
        `<div id="ov-hier-slot"></div>` +
        `</div>` +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Board Feed</span><button type="button" class="btn-ghost sm" data-goto="board">All ${state.snap.totalMessages}</button></div>` +
        `<div id="ov-board-slot"></div>` +
        `</div>` +
        `</div>`;
      renderCompactHierarchy($('ov-hier-slot'), { maxHeight: 330, onAction: handleAction });
      renderCompactBoard($('ov-board-slot'), { limit: 4, onAction: handleAction });
    }

    container.querySelectorAll('[data-goto]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.goto));
    });
    container.querySelectorAll('[data-msg-agent]').forEach((btn) => {
      btn.addEventListener('click', () => focusComposerFor(btn.dataset.msgAgent));
    });
  }

  function switchTab(tab) {
    if (!['overview', 'hierarchy', 'board', 'graph', 'timeline', 'sessions'].includes(tab)) return;
    state.tab = tab;
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    if (tab === 'sessions' || state.activeKind === 'session') {
      if (!state.sessions.length && !state.sessionsApiUnavailable) {
        fetchSessionsList().then(() => {
          if (state.selectedSessionId && !state.sessionSnap) fetchSession(true);
        });
      } else if (state.selectedSessionId && (!state.sessionSnap || state.sessionSnap.sessionId !== state.selectedSessionId)) {
        fetchSession(true);
      }
    } else if (state.swarmId && !state.snap) {
      fetchSwarm(true);
    }
    renderAll({ force: true });
  }

  function focusComposerFor(agentName) {
    state.composerTarget = agentName;
    const sel = $('composer-target');
    if (sel) sel.value = agentName;
    const input = $('composer-input');
    if (input) {
      input.placeholder = `Message @${agentName}…`;
      input.focus();
    }
  }

  async function handleAction(evt) {
    if (!evt) return;
    if (evt.type === 'rerender') {
      renderAll({ force: true });
    } else if (evt.type === 'switchTab') {
      switchTab(evt.tab);
    } else if (evt.type === 'message') {
      focusComposerFor(evt.agent);
    } else if (evt.type === 'filterBoard') {
      state.boardFrom = evt.agent;
      state.boardTo = '';
      state.boardRenderLimit = 60;
      switchTab('board');
    } else if (evt.type === 'jumpSeq') {
      const seq = evt.seq;
      state.highlightSeq = seq;
      const exists = state.allMessages.some((m) => m.seq === seq);
      if (!exists && state.messagesOffset > 0) {
        await loadEarlier(seq);
      }
      switchTab('board');
      setTimeout(() => {
        if (state.highlightSeq === seq) {
          state.highlightSeq = 0;
          document.querySelector(`[data-seq="${seq}"]`)?.classList.remove('highlight');
        }
      }, 2800);
    } else if (evt.type === 'selectSession') {
      selectSession(evt.id);
    } else if (evt.type === 'inspectSession') {
      const parent = evt.parentId ? { id: evt.parentId, title: evt.parentTitle || 'Swarm' } : null;
      switchTab('sessions');
      selectSession(evt.id, { pushParent: parent });
    } else if (evt.type === 'drillSubagent') {
      selectSession(evt.id, { pushParent: { id: evt.parentId, title: evt.parentTitle } });
    } else if (evt.type === 'popSessionParent') {
      popSessionParent();
    } else if (evt.type === 'toggleSessionsIncludeSwarms') {
      state.sessionsIncludeSwarms = Boolean(evt.value);
      fetchSessionsList();
    } else if (evt.type === 'toggleSessionsIncludeBtw') {
      state.sessionsIncludeBtw = Boolean(evt.value);
      fetchSessionsList();
    } else if (evt.type === 'openArtifact') {
      openArtifactPreview(evt.sessionId, evt.name);
    } else if (evt.type === 'openMediaPreview') {
      openMediaPreview(evt.url, evt.name);
    } else if (evt.type === 'openTaskLog') {
      openTaskLogPreview(evt.sessionId, evt.name);
    } else if (evt.type === 'retrySessions') {
      state.sessionsApiUnavailable = false;
      fetchSessionsList().then(() => {
        if (state.selectedSessionId) fetchSession(true);
        renderAll({ force: true });
      });
    } else if (evt.type === 'loadEarlierSteps') {
      loadEarlierSessionSteps().then(() => {
        state.sessionRenderLimit = (state.sessionRenderLimit || 80) + 120;
        renderAll({ force: true });
      });
    } else if (evt.type === 'openNewChat') {
      openNewChatModal(evt.projectId || '');
    } else if (evt.type === 'openNewProject') {
      openNewProjectModal();
    } else if (evt.type === 'openAgyPty') {
      openAgyModal({ cwd: evt.cwd || '', autoStart: false });
    } else if (evt.type === 'resumePty') {
      startAgyForConversation({ cwd: evt.cwd || '', conversationId: evt.conversationId || '' })
        .then(() => showToast('Resumed conversation in live agy PTY', 'ok'))
        .catch((err) => showToast(err?.message || 'Failed to resume in PTY', 'error'));
    } else if (evt.type === 'focusAgyPty') {
      focusAgyPty(evt.ptyId || '');
    } else if (evt.type === 'ptyStopped') {
      fetchSessionsList().then(() => {
        if (state.selectedSessionId === evt.ptyId && state.sessions.length) {
          selectSession(state.sessions[0].id);
        } else {
          renderAll({ force: true });
        }
      });
    } else if (evt.type === 'switchToSwarm') {
      state.activeKind = 'swarm';
      if (state.tab === 'sessions') state.tab = 'overview';
      document.querySelectorAll('.tab-btn').forEach((btn) => {
        const active = btn.dataset.tab === state.tab;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
      });
      selectSwarm(evt.id);
    } else if (evt.type === 'filterWorkspaceTool') {
      state.sessionStepSearch = evt.tool || '';
      state.sessionStepType = 'all';
      state.sessionRenderLimit = 80;
      switchTab('sessions');
    } else if (evt.type === 'sendInlineSessionMessage') {
      const inp = $('composer-input');
      if (inp) inp.value = evt.text || '';
      if ($('composer-target') && evt.targetId) {
        state.composerTarget = evt.targetId;
        $('composer-target').value = evt.targetId;
      }
      sendDirectMessage();
    } else if (evt.type === 'sendQuickMessage') {
      const txt = String(evt.text || '').trim();
      const targetId = evt.targetId || state.sessionSnap?.sessionId || '';
      const model = ($('composer-model')?.value || '').trim();
      if (txt && targetId && window.sidecar?.agent?.sendMessage) {
        window.sidecar.agent.sendMessage(txt, targetId, model ? { model } : undefined)
          .then(() => showToast('Answer sent', 'ok'))
          .catch((err) => showToast(err?.message || 'Failed to send answer', 'error'));
      }
    } else if (evt.type === 'openUsage') {
      openUsagePopover();
    } else if (evt.type === 'openVoice') {
      openVoicePanel({ autoListen: false });
    } else if (evt.type === 'resumeVoice') {
      openVoicePanel({ autoListen: false, resumeConvId: evt.id });
    } else if (evt.type === 'setViewMode') {
      setViewMode(evt.mode);
    } else if (evt.type === 'deleteSession') {
      deleteSessionAction(evt.id, { permanent: false, title: evt.title || '' });
    } else if (evt.type === 'permDeleteSession') {
      deleteSessionAction(evt.id, { permanent: true, title: evt.title || '' });
    } else if (evt.type === 'restoreSession') {
      restoreSessionAction(evt.id, { restoreAll: false, selectAfter: Boolean(evt.selectAfter) });
    } else if (evt.type === 'restoreAllTrash') {
      restoreSessionAction('', { restoreAll: true, selectAfter: false });
    } else if (evt.type === 'emptyTrash') {
      emptyTrashAction();
    }
  }

  async function deleteSessionAction(id, { permanent = false, title = '' } = {}) {
    if (!id) return;
    try {
      const res = await apiPost('/api/sessions/delete', { conversationId: id, permanent });
      if (!res?.ok) {
        showToast(res?.error || 'Konuşma silinemedi.', 'error');
        return;
      }
      if (permanent) {
        if (state.lastDeletedSession?.id === id) state.lastDeletedSession = null;
        await fetchSessionsList();
        if (state.selectedSessionId === id) {
          state.sessionSnap = null;
          state.sessionAllSteps = [];
          state.selectedSessionId = state.sessions[0]?.id || '';
          if (state.selectedSessionId) fetchSession(true);
        }
        lastTabSig = { tab: '', sig: '' };
        renderAll({ force: true });
        showToast('Konuşma kalıcı olarak silindi.', 'ok');
        return;
      }
      const labelTitle = title || res.item?.title || '';
      state.lastDeletedSession = { id, title: labelTitle, at: Date.now() };
      await fetchSessionsList();
      if (state.selectedSessionId === id && state.sessionStatusFilter !== 'trash') {
        state.sessionSnap = null;
        state.sessionAllSteps = [];
        state.selectedSessionId = state.sessions[0]?.id || '';
        if (state.selectedSessionId) fetchSession(true);
      } else if (state.selectedSessionId === id) {
        await fetchSession(true);
      }
      lastTabSig = { tab: '', sig: '' };
      renderAll({ force: true });
      showToast('Konuşma çöp kutusuna taşındı.', 'ok', {
        actionLabel: 'Geri Al',
        durationMs: 8000,
        onAction: () => restoreSessionAction(id, { selectAfter: true }),
      });
    } catch (err) {
      showToast(err?.message || 'Konuşma silinemedi.', 'error');
      if (err?.needsBridge && state.runtimeInfo?.bridgeClientSupported && typeof openBridgePopover === 'function') {
        openBridgePopover();
      }
    }
  }

  async function restoreSessionAction(id, { restoreAll = false, selectAfter = false } = {}) {
    try {
      const res = await apiPost('/api/sessions/restore', restoreAll ? { restoreAll: true } : { conversationId: id });
      if (!res?.ok) {
        showToast(res?.error || 'Konuşma geri alınamadı.', 'error');
        return;
      }
      if (restoreAll || (id && state.lastDeletedSession?.id === id)) {
        state.lastDeletedSession = null;
      }
      await fetchSessionsList();
      if (selectAfter && id) {
        if (state.sessionStatusFilter === 'trash') state.sessionStatusFilter = 'all';
        state.activeKind = 'session';
        state.selectedSessionId = id;
        await fetchSession(true);
      } else if (restoreAll && state.sessionStatusFilter === 'trash') {
        state.sessionStatusFilter = 'all';
      } else if (id && state.selectedSessionId === id) {
        await fetchSession(true);
      }
      lastTabSig = { tab: '', sig: '' };
      renderAll({ force: true });
      showToast(restoreAll ? 'Tüm konuşmalar geri alındı.' : 'Konuşma geri alındı.', 'ok');
    } catch (err) {
      showToast(err?.message || 'Konuşma geri alınamadı.', 'error');
    }
  }

  async function emptyTrashAction() {
    try {
      const res = await apiPost('/api/sessions/trash/empty', {});
      const deletedCount = Array.isArray(res?.deleted) ? res.deleted.length : 0;
      const failedCount = Array.isArray(res?.failed) ? res.failed.length : 0;
      await fetchSessionsList();
      if (state.selectedSessionId && !state.trashedSessions.some((t) => t.id === state.selectedSessionId) && state.sessionSnap?.trashed) {
        state.sessionSnap = null;
        state.sessionAllSteps = [];
        state.selectedSessionId = state.sessions[0]?.id || '';
        if (state.selectedSessionId) fetchSession(true);
      }
      lastTabSig = { tab: '', sig: '' };
      renderAll({ force: true });
      if (failedCount > 0) {
        const firstErr = res.failed[0]?.error || '';
        showToast(`${deletedCount} silindi, ${failedCount} başarısız${firstErr ? `: ${firstErr}` : ''}`, 'error');
      } else {
        showToast(deletedCount > 0 ? `${deletedCount} konuşma kalıcı olarak silindi.` : 'Çöp kutusu zaten boş.', 'ok');
      }
    } catch (err) {
      showToast(err?.message || 'Çöp kutusu boşaltılamadı.', 'error');
    }
  }

  function setViewMode(mode) {
    const next = mode === 'simple' ? 'simple' : 'detailed';
    if (next === 'simple') {
      if (state.tab !== 'sessions') state.lastDetailedTab = state.tab;
      applyViewMode('simple');
      state.activeKind = 'session';
      state.tab = 'sessions';
      if (!state.selectedSessionId && state.sessions.length) {
        const cur = getCurrentConvId();
        const found = cur && state.sessions.find((s) => s.id === cur);
        state.selectedSessionId = found ? found.id : state.sessions[0].id;
      }
      lastTabSig = { tab: '', sig: '' };
      if (state.selectedSessionId && !state.sessionSnap) {
        fetchSession(true);
      }
      renderAll({ force: true });
      return;
    }
    applyViewMode('detailed');
    if (state.lastDetailedTab && state.lastDetailedTab !== 'sessions' && state.activeKind === 'swarm') {
      state.tab = state.lastDetailedTab;
    }
    lastTabSig = { tab: '', sig: '' };
    renderAll({ force: true });
  }

  function renderPrismCenterTabs() {
    const host = $('topbar-center-tabs');
    if (!host) return;
    let dock = host.querySelector('.pill-dock');
    const boardLabel = state.activeKind === 'session' ? 'Chat' : 'Board';
    if (!dock) {
      const tabs = [
        ['overview', 'Overview'],
        ['hierarchy', 'Hierarchy'],
        ['board', boardLabel],
        ['graph', 'Graph'],
        ['timeline', 'Timeline'],
        ['sessions', 'Workspace'],
      ];
      host.innerHTML = `<div class="pill-dock" role="tablist" aria-label="Primary views">${tabs.map(([id, label]) => (
        `<button type="button" role="tab" class="tab-btn" data-center-tab="${id}" aria-selected="false">${label}</button>`
      )).join('')}</div>`;
      dock = host.querySelector('.pill-dock');
      dock?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-center-tab]');
        if (btn) switchTab(btn.dataset.centerTab);
      });
    }
    const centerBoardBtn = dock?.querySelector('[data-center-tab="board"]');
    if (centerBoardBtn && centerBoardBtn.textContent !== boardLabel) {
      centerBoardBtn.textContent = boardLabel;
    }
    dock?.querySelectorAll('[data-center-tab]').forEach((btn) => {
      const active = btn.dataset.centerTab === state.tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
  }

  function renderChrome() {
    const s = state.snap;
    const sess = state.sessionSnap;
    const inSessions = isViewingSession();
    const titleEl = $('swarm-title');
    const countBadge = $('swarm-count-badge');
    const livePill = $('live-pill');
    const liveLabel = $('live-label');
    const shell = $('app');
    const boardLblEl = $('tab-label-board');
    if (boardLblEl) boardLblEl.textContent = state.activeKind === 'session' ? 'Chat' : 'Board';

    if (shell) {
      shell.classList.toggle(
        'prism-inline-composer',
        state.theme === 'prism' && state.tab === 'overview' && (inSessions ? Boolean(sess) : Boolean(s))
      );
    }
    renderPrismCenterTabs();

    if (inSessions) {
      if (titleEl) titleEl.textContent = sess ? sess.title : (state.sessions.length ? 'Select conversation' : 'Workspace');
      if (countBadge) {
        const cnt = state.sessions.length;
        countBadge.textContent = String(cnt);
        countBadge.classList.toggle('hidden', cnt < 2);
      }
      if (livePill && liveLabel) {
        const st = sess?.status || 'waiting';
        livePill.className = `status-pill ${st === 'working' ? 'live' : st === 'error' ? 'err' : 'archived'}`;
        liveLabel.textContent = st === 'working' ? 'Running' : st === 'error' ? 'Error' : 'Idle';
      }
    } else {
      if (titleEl) titleEl.textContent = s ? s.title : (state.loading ? 'Scanning…' : 'No swarm');
      if (countBadge) {
        countBadge.textContent = String(state.swarms.length);
        countBadge.classList.toggle('hidden', state.swarms.length < 2);
      }
      if (livePill && liveLabel) {
        const isArchived = Boolean(s?.archived);
        livePill.className = `status-pill ${isArchived ? 'archived' : 'live'}`;
        liveLabel.textContent = isArchived ? 'Archived' : 'Live';
      }
    }

    const wc = getWorkerCounts();
    if (inSessions && sess) {
      $('kpi-active').textContent = String(state.sessionsRunningCount);
      $('kpi-waiting').textContent = String(Math.max(0, state.sessions.length - state.sessionsRunningCount));
      $('kpi-steps').textContent = fmtNum(sess.stats?.totalSteps || 0);
      $('kpi-head').textContent = `${sess.stats?.toolCalls || 0}t`;
      $('tab-count-hierarchy').textContent = String(1 + (sess.subagents?.length || 0) + (sess.btwThreads?.length || 0));
      $('tab-count-board').textContent = String((sess.stats?.userTurns || 0) + (sess.stats?.plannerTurns || 0));
    } else {
      $('kpi-active').textContent = String(wc.active);
      $('kpi-waiting').textContent = String(wc.waiting);
      $('kpi-steps').textContent = fmtNum(wc.steps);
      $('kpi-head').textContent = `#${s?.head ?? 0}`;
      $('tab-count-hierarchy').textContent = String(wc.total);
      $('tab-count-board').textContent = String(s?.totalMessages ?? 0);
    }
    const sessTabCount = $('tab-count-sessions');
    if (sessTabCount) {
      sessTabCount.textContent = state.sessionsRunningCount > 0
        ? `${state.sessionsRunningCount}`
        : String(state.sessions.length);
    }
    if (typeof renderUsageWidget === 'function') renderUsageWidget();

    const strip = $('pulse-status-strip');
    if (strip) {
      const show = state.theme === 'pulse' && !inSessions && s && (s.members || []).length > 0;
      strip.classList.toggle('hidden', !show);
      if (show) {
        strip.innerHTML = s.members.slice(0, 12).map((m) => (
          `<button type="button" class="pulse-chip ${esc(m.status)}" data-strip-agent="${esc(m.name)}">` +
          `<span class="dot"></span><strong>${esc(m.name)}</strong>` +
          `<span class="snip">${esc(m.activity || m.status)}</span>` +
          `</button>`
        )).join('');
        strip.querySelectorAll('[data-strip-agent]').forEach((btn) => {
          btn.addEventListener('click', () => handleAction({ type: 'filterBoard', agent: btn.dataset.stripAgent }));
        });
      }
    }

    const sel = $('composer-target');
    if (sel) {
      if (inSessions && sess) {
        const opts = [{ id: sess.sessionId, label: sess.title.slice(0, 26) }]
          .concat((sess.subagents || []).map((sub) => ({ id: sub.id, label: `sub:${sub.role || sub.id.slice(0, 8)}` })));
        const desired = opts.map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`).join('');
        if (sel.innerHTML !== desired) sel.innerHTML = desired;
        sel.value = opts.some((o) => o.id === state.composerTarget) ? state.composerTarget : sess.sessionId;
        const input = $('composer-input');
        if (input) {
          input.placeholder = (sess.isPty || sess.ptyId)
            ? `Message or /btw <question> (live agy PTY)…`
            : `Message conversation…`;
        }
      } else if (s) {
        const members = s.members || [];
        const defaultTarget = s.members.find((m) => m.role === 'coordinator')?.name || members[0]?.name || '';
        if (!state.composerTarget || !members.some((m) => m.name === state.composerTarget)) {
          state.composerTarget = defaultTarget;
        }
        const desired = members.map((m) => `<option value="${esc(m.name)}">@${esc(m.name)}${m.status === 'killed' ? ' (killed)' : ''}</option>`).join('');
        if (sel.innerHTML !== desired) sel.innerHTML = desired;
        sel.value = state.composerTarget;
        const input = $('composer-input');
        if (input) input.placeholder = state.composerTarget ? `Message @${state.composerTarget}…` : 'Select an agent…';
      }
    }
  }

  function renderAll({ force = false } = {}) {
    renderChrome();

    const loadingEl = $('loading-state');
    const emptyEl = $('empty-state');
    const panels = {
      overview: $('panel-overview'),
      hierarchy: $('panel-hierarchy'),
      board: $('panel-board'),
      graph: $('panel-graph'),
      timeline: $('panel-timeline'),
      sessions: $('panel-sessions'),
    };

    if (state.tab === 'sessions') {
      loadingEl.classList.add('hidden');
      emptyEl.classList.add('hidden');
      for (const [key, el] of Object.entries(panels)) {
        const active = key === 'sessions';
        el.classList.toggle('hidden', !active);
        el.classList.toggle('active', active);
      }
      const sess = state.sessionSnap;
      const listFp = state.sessions
        .slice(0, 15)
        .map((s) => `${s.id.slice(0, 6)}:${s.status}:${s.steps}:${s.checklist ? `${s.checklist.done}/${s.checklist.total}` : ''}`)
        .join(',');
      const sig = `${state.viewMode}:${sess?.sessionId || ''}:${sess?.etag || ''}:${sess?.trashed ? 1 : 0}:${state.sessionAllSteps.length}:${state.sessions.length}:${state.sessionsTrashedCount}:${state.sessionStatusFilter}:${state.projects.length}:${state.sessionsRunningCount}:${state.sessionsApiUnavailable ? 1 : 0}:${state.theme}:${listFp}`;
      if (!force && lastTabSig.tab === 'sessions' && lastTabSig.sig === sig) return;
      renderSessionsTab(panels.sessions, handleAction);
      lastTabSig = { tab: 'sessions', sig };
      return;
    }

    if (state.tab !== 'sessions' && state.activeKind === 'session') {
      loadingEl.classList.add('hidden');
      emptyEl.classList.add('hidden');
      for (const [key, el] of Object.entries(panels)) {
        const active = key === state.tab;
        el.classList.toggle('hidden', !active);
        el.classList.toggle('active', active);
      }
      const activePanel = panels[state.tab];
      const sess = state.sessionSnap;
      if (!sess) {
        if (state.selectedSessionId) {
          activePanel.innerHTML = `<div class="center-state"><div class="spinner"></div><p>Loading conversation…</p></div>`;
        } else {
          activePanel.innerHTML = `<div class="center-state"><div class="empty-card"><h3>No conversation selected</h3><p class="muted">Pick a conversation from the switcher above or open Workspace.</p><button type="button" class="btn-ghost" id="sv-open-ws-btn" style="margin-top:8px">Open Workspace</button></div></div>`;
          activePanel.querySelector('#sv-open-ws-btn')?.addEventListener('click', () => switchTab('sessions'));
        }
        return;
      }
      const sig = `sess:${state.viewMode}:${state.tab}:${sess.sessionId}:${sess.etag || ''}:${state.sessionAllSteps.length}:${state.theme}:${state.runtimeInfo?.bridgeConnected ? 1 : 0}`;
      if (!force && lastTabSig.tab === `sess:${state.tab}` && lastTabSig.sig === sig) return;
      if (state.tab === 'overview') renderSessionOverview(activePanel, handleAction);
      else if (state.tab === 'hierarchy') renderSessionHierarchy(activePanel, handleAction);
      else if (state.tab === 'board') renderSessionChat(activePanel, handleAction);
      else if (state.tab === 'graph') renderSessionGraph(activePanel, handleAction);
      else if (state.tab === 'timeline') renderSessionTimeline(activePanel, handleAction);
      lastTabSig = { tab: `sess:${state.tab}`, sig };
      return;
    }

    if (state.loading && !state.snap) {
      loadingEl.classList.remove('hidden');
      emptyEl.classList.add('hidden');
      Object.values(panels).forEach((p) => p.classList.add('hidden'));
      return;
    }

    loadingEl.classList.add('hidden');

    if (!state.snap) {
      emptyEl.classList.remove('hidden');
      Object.values(panels).forEach((p) => p.classList.add('hidden'));
      const listEl = $('empty-swarm-list');
      if (listEl) {
        listEl.innerHTML = state.swarms.map((sw) => (
          `<button type="button" class="btn-ghost" data-empty-pick="${esc(sw.id)}" style="justify-content:space-between;width:100%">` +
          `<span>${esc(sw.title)}</span><span class="muted mono">${sw.totalMessages} posts</span>` +
          `</button>`
        )).join('') || `<span class="muted">No swarms found in local brain directories.</span>`;
        listEl.querySelectorAll('[data-empty-pick]').forEach((btn) => {
          btn.addEventListener('click', () => selectSwarm(btn.dataset.emptyPick));
        });
      }
      return;
    }

    emptyEl.classList.add('hidden');
    for (const [key, el] of Object.entries(panels)) {
      const active = key === state.tab;
      el.classList.toggle('hidden', !active);
      el.classList.toggle('active', active);
    }

    const snap = state.snap;
    if (state.tab === 'overview') {
      if (!force && prismScrubbing) return;
      renderOverviewTab(panels.overview);
      lastTabSig = { tab: 'overview', sig: '' };
    } else if (state.tab === 'hierarchy') {
      const sig = `${snap.swarmId}:${(snap.members || []).map((m) => `${m.name}:${m.status}:${m.steps}:${m.unread}:${m.activity || ''}`).join('|')}:${state.theme}`;
      if (!force && lastTabSig.tab === 'hierarchy' && lastTabSig.sig === sig) return;
      renderHierarchyTab(panels.hierarchy, handleAction);
      lastTabSig = { tab: 'hierarchy', sig };
    } else if (state.tab === 'board') {
      const sig = `${snap.swarmId}:${snap.head}:${state.allMessages.length}:${snap.firstUnreadSeq}:${state.messagesOffset}:${state.highlightSeq}:${state.theme}`;
      if (!force && lastTabSig.tab === 'board' && lastTabSig.sig === sig) return;
      renderBoardTab(panels.board, handleAction);
      lastTabSig = { tab: 'board', sig };
    } else if (state.tab === 'graph') {
      if (!force && isGraphInteracting()) return;
      const wc = getWorkerCounts();
      const sig = `${snap.swarmId}:${snap.head}:${state.allMessages.length}:${wc.active}:${wc.waiting}:${wc.killed}:${state.replayLive}:${state.replayIndex}:${state.theme}`;
      if (!force && lastTabSig.tab === 'graph' && lastTabSig.sig === sig) return;
      renderGraphTab(panels.graph, handleAction);
      lastTabSig = { tab: 'graph', sig };
    } else if (state.tab === 'timeline') {
      if (!force && isTimelineScrubbing()) return;
      renderTimelineTab(panels.timeline, handleAction);
      lastTabSig = { tab: 'timeline', sig: `${snap.swarmId}:${snap.head}` };
    }
  }

  async function fetchSwarmsList() {
    try {
      const conv = getCurrentConvId();
      const qs = conv ? `?conversationId=${encodeURIComponent(conv)}` : '';
      const data = await apiGet(`/api/swarms${qs}`);
      state.swarms = data.swarms || [];
      state.currentSwarmId = data.currentSwarmId || null;
      if (!state.swarmId) {
        state.swarmId = state.currentSwarmId || getLastSwarmId() || state.swarms[0]?.id || '';
        if (state.swarmId && !state.swarms.some((s) => s.id === state.swarmId)) {
          state.swarmId = state.swarms[0]?.id || '';
        }
      }
      renderSwarmMenu($('swarm-search')?.value || '');
    } catch (err) {
      console.warn('fetchSwarmsList error:', err);
    }
  }

  async function fetchSwarm(force = false) {
    if (!state.swarmId) {
      state.loading = false;
      renderAll();
      return;
    }
    try {
      const conv = getCurrentConvId();
      const qs = new URLSearchParams({ swarmId: state.swarmId, tail: '250' });
      if (conv) qs.set('conversationId', conv);
      if (!force && state.etag) qs.set('etag', state.etag);
      const data = await apiGet(`/api/swarm?${qs.toString()}`);
      state.lastPollAt = Date.now();
      if (data.unchanged) return;
      if (data.empty) {
        state.snap = null;
        state.loading = false;
        renderAll();
        return;
      }
      state.etag = data.etag || '';
      state.snap = data;
      state.loading = false;
      rebuildAllMessages();
      if (state.replayLive) state.replayIndex = Math.max(0, state.allMessages.length - 1);
      renderAll();
    } catch (err) {
      state.loading = false;
      showToast(`Failed to load swarm: ${err.message}`, 'error');
      renderAll();
    }
  }

  async function fetchSessionsList() {
    try {
      const conv = getCurrentConvId();
      const qs = new URLSearchParams({
        includeSwarms: state.sessionsIncludeSwarms ? '1' : '0',
        includeBtw: state.sessionsIncludeBtw ? '1' : '0',
        limit: '100',
      });
      if (conv) qs.set('conversationId', conv);
      const data = await apiGet(`/api/sessions?${qs.toString()}`);
      state.sessionsApiUnavailable = false;
      state.sessions = data.sessions || [];
      state.trashedSessions = data.trashed || [];
      state.sessionsTrashedCount = data.counts?.trashed ?? state.trashedSessions.length;
      state.projects = data.projects || [];
      state.sessionsRunningCount = data.counts?.running || 0;
      state.sessionsBtwCount = data.counts?.btw || 0;
      if (!state.selectedSessionId && state.sessions.length) {
        const cur = conv && state.sessions.find((s) => s.id === conv);
        state.selectedSessionId = cur ? cur.id : state.sessions[0].id;
      }
      renderSwarmMenu($('swarm-search')?.value || '');
      refreshVoiceProjects?.();
      renderChrome();
    } catch (err) {
      if (String(err?.message || '').includes('HTTP 404')) {
        state.sessionsApiUnavailable = true;
      } else {
        console.warn('fetchSessionsList error:', err);
      }
    }
  }

  async function fetchSession(force = false) {
    if (!state.selectedSessionId) return;
    try {
      const conv = getCurrentConvId();
      const qs = new URLSearchParams({ sessionId: state.selectedSessionId, tail: '120' });
      if (conv) qs.set('conversationId', conv);
      if (!force && state.sessionEtag) qs.set('etag', state.sessionEtag);
      const data = await apiGet(`/api/session?${qs.toString()}`);
      if (data.unchanged) return;
      if (data.empty) {
        state.sessionSnap = null;
        renderAll({ force: false });
        return;
      }
      state.sessionEtag = data.etag || '';
      state.sessionSnap = data;
      rebuildAllSessionSteps();
      renderAll({ force: false });
    } catch (err) {
      if (String(err?.message || '').includes('HTTP 404')) {
        state.sessionsApiUnavailable = true;
        renderAll({ force: true });
      }
    }
  }

  async function selectSession(id, { pushParent = null } = {}) {
    if (!id) return;
    if (pushParent && pushParent.id && pushParent.id !== id) {
      state.sessionParentStack.push(pushParent);
    } else if (!pushParent) {
      state.sessionParentStack = [];
    }
    state.activeKind = 'session';
    state.selectedSessionId = id;
    state.sessionEtag = '';
    state.sessionSnap = null;
    state.sessionExtraSteps = [];
    state.sessionAllSteps = [];
    state.sessionOffset = 0;
    state.sessionRenderLimit = 80;
    state.sessionStepSearch = '';
    state.expandedSteps.clear();
    lastTabSig = { tab: '', sig: '' };
    renderAll({ force: true });
    await fetchSession(true);
  }

  async function popSessionParent() {
    const prev = state.sessionParentStack.pop();
    if (!prev?.id) return;
    state.selectedSessionId = prev.id;
    state.sessionEtag = '';
    state.sessionSnap = null;
    state.sessionExtraSteps = [];
    state.sessionAllSteps = [];
    state.sessionOffset = 0;
    state.sessionRenderLimit = 80;
    lastTabSig = { tab: '', sig: '' };
    renderAll({ force: true });
    await fetchSession(true);
  }

  let pollTick = 0;
  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      if (document.hidden && Date.now() - state.lastPollAt < 14000) return;
      pollTick++;
      if (isViewingSession()) {
        await fetchSession(false);
        if (pollTick % 2 === 0) await fetchSessionsList();
      } else {
        await fetchSwarm(false);
        if (state.includeConversations && pollTick % 5 === 0) {
          await fetchSessionsList();
        }
      }
      if (pollTick % 28 === 0) fetchModelUsage(false);
      if ((!state.runtimeInfo?.lsConnected && pollTick % 4 === 0) || pollTick % 15 === 0) {
        fetchRuntimeInfo();
      }
    }, 2200);
  }

  function showRawContent() {
    if (!rawData) return;
    const code = $('raw-code');
    const meta = $('raw-meta');
    const text = rawData[activeRawKey] || '';
    code.textContent = text || '(empty)';
    if (activeRawKey === 'boardTail' && rawData.truncated) {
      meta.textContent = `Showing tail of board.jsonl (${fmtNum(rawData.boardTotalBytes)} bytes total)`;
    } else {
      meta.textContent = `${activeRawKey} · ${fmtNum(text.length)} chars`;
    }
  }

  let activePreview = null;

  function closePreviewModal() {
    $('preview-modal')?.classList.add('hidden');
    if ($('preview-copy')) $('preview-copy').textContent = 'Copy';
    activePreview = null;
  }

  async function openArtifactPreview(sessionId, name) {
    if (!sessionId || !name) return;
    activePreview = { kind: 'artifact', sessionId, name };
    const modal = $('preview-modal');
    const body = $('preview-body');
    $('preview-modal-kind').textContent = 'Artifact';
    $('preview-modal-kind').className = 'badge role';
    $('preview-modal-title').textContent = name;
    $('preview-meta').textContent = 'Loading…';
    body.innerHTML = '';
    modal.classList.remove('hidden');
    try {
      const qs = new URLSearchParams({ sessionId, name });
      const data = await apiGet(`/api/session/artifact?${qs.toString()}`);
      if (data.kind === 'image') {
        const imgUrl = `/api/session/artifact?${qs.toString()}&raw=1`;
        $('preview-meta').textContent = `${data.contentType} · ${fmtNum(data.size)} bytes`;
        body.innerHTML = `<div class="preview-img-wrap"><img src="${esc(imgUrl)}" alt="${esc(name)}"></div>`;
      } else {
        $('preview-meta').textContent = `${fmtNum(data.size)} bytes${data.truncated ? ' (truncated to first 512 KB)' : ''}`;
        const rawText = String(data.text || '');
        if (/\.md$/i.test(name)) {
          body.innerHTML = `<div class="msg-body" style="padding:14px">${renderMarkdown(rawText)}</div>`;
          body.dataset.copyText = rawText;
        } else {
          body.innerHTML = `<pre class="raw-code mono" style="height:100%">${esc(rawText)}</pre>`;
          body.dataset.copyText = rawText;
        }
      }
    } catch (err) {
      $('preview-meta').textContent = 'Error';
      body.innerHTML = `<p class="muted" style="padding:18px;color:var(--ss-danger)">${esc(err?.message || 'Could not load artifact')}</p>`;
    }
  }

  function openMediaPreview(url, name) {
    if (!url) return;
    activePreview = { kind: 'media', url, name: name || 'media' };
    const modal = $('preview-modal');
    const body = $('preview-body');
    $('preview-modal-kind').textContent = 'Media';
    $('preview-modal-kind').className = 'badge role';
    $('preview-modal-title').textContent = name || 'media';
    $('preview-meta').textContent = name || '';
    body.innerHTML = `<div class="preview-img-wrap"><img src="${esc(url)}" alt="${esc(name || 'media')}"></div>`;
    body.dataset.copyText = url;
    modal.classList.remove('hidden');
  }

  function langFromExt(ext = '') {
    const clean = String(ext || '').replace(/^\./, '').toLowerCase();
    const map = {
      js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'ts', tsx: 'ts',
      rs: 'rust', py: 'python', php: 'php', json: 'json', md: 'md',
      css: 'css', scss: 'css', html: 'html', htm: 'html', xml: 'html', svg: 'html',
      sh: 'sh', bash: 'sh', ps1: 'ps1', yml: 'yaml', yaml: 'yaml', toml: 'toml', sql: 'sql',
    };
    return map[clean] || clean;
  }

  async function openFilePreview(fileUri) {
    if (!fileUri) return;
    activePreview = { kind: 'file', uri: fileUri };
    const modal = $('preview-modal');
    const body = $('preview-body');
    const baseLabel = decodeURIComponent(fileUri.split('#')[0].split('?')[0].replace(/\\/g, '/').split('/').pop() || 'file');
    $('preview-modal-kind').textContent = 'File';
    $('preview-modal-kind').className = 'badge role';
    $('preview-modal-title').textContent = baseLabel;
    $('preview-meta').textContent = 'Loading…';
    if ($('preview-copy')) $('preview-copy').textContent = 'Copy Path';
    body.innerHTML = '';
    modal.classList.remove('hidden');
    try {
      const qs = new URLSearchParams({ uri: fileUri });
      const data = await apiGet(`/api/file/preview?${qs.toString()}`);
      $('preview-modal-title').textContent = data.name || baseLabel;
      body.dataset.copyText = data.path || fileUri;
      if (data.kind === 'image') {
        const imgUrl = `/api/file/preview?${qs.toString()}&raw=1`;
        $('preview-meta').textContent = `${data.path} · ${data.contentType} · ${fmtNum(data.size)} bytes`;
        body.innerHTML = `<div class="preview-img-wrap"><img src="${esc(imgUrl)}" alt="${esc(data.name || baseLabel)}"></div>`;
        return;
      }
      if (data.kind === 'binary') {
        $('preview-meta').textContent = `${data.path} · ${fmtNum(data.size)} bytes (binary)`;
        body.innerHTML = `<p class="muted" style="padding:18px">Binary file (${fmtNum(data.size)} bytes) — preview unavailable.</p>`;
        return;
      }
      const lineRangeLabel = data.startLine
        ? ` · L${data.startLine}${data.endLine && data.endLine > data.startLine ? `-L${data.endLine}` : ''}`
        : '';
      $('preview-meta').textContent = `${data.path} · ${fmtNum(data.totalLines || 0)} lines · ${fmtNum(data.size)} bytes${data.truncated ? ' (truncated to 512 KB)' : ''}${lineRangeLabel}`;
      const rawText = String(data.text || '');
      const lang = langFromExt(data.ext);
      if (lang === 'md' && !data.startLine) {
        body.innerHTML = `<div class="msg-body" style="padding:14px">${renderMarkdown(rawText)}</div>`;
      } else {
        const highlighted = typeof highlightCode === 'function' ? highlightCode(rawText, lang) : esc(rawText);
        const lines = highlighted.split('\n');
        const hlStart = Number(data.startLine) || 0;
        const hlEnd = Number(data.endLine) || hlStart;
        const rowsHtml = lines.map((lineHtml, idx) => {
          const ln = idx + 1;
          const isHl = hlStart > 0 && ln >= hlStart && ln <= hlEnd;
          return `<div class="code-line-row${isHl ? ' is-hl' : ''}" data-ln="${ln}"><span class="code-ln">${ln}</span><span class="code-src">${lineHtml || ' '}</span></div>`;
        }).join('');
        body.innerHTML = `<div class="code-line-view mono">${rowsHtml}</div>`;
        if (hlStart > 0) {
          requestAnimationFrame(() => {
            const targetRow = body.querySelector(`.code-line-row[data-ln="${hlStart}"]`);
            if (targetRow) targetRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
          });
        }
      }
    } catch (err) {
      $('preview-meta').textContent = 'Error';
      body.innerHTML = `<p class="muted" style="padding:18px;color:var(--ss-danger)">${esc(err?.message || 'Could not load file')}</p>`;
    }
  }

  async function openTaskLogPreview(sessionId, name) {
    if (!sessionId || !name) return;
    activePreview = { kind: 'task', sessionId, name };
    const modal = $('preview-modal');
    const body = $('preview-body');
    $('preview-modal-kind').textContent = 'Task Log';
    $('preview-modal-kind').className = 'badge done';
    $('preview-modal-title').textContent = name;
    $('preview-meta').textContent = 'Loading…';
    body.innerHTML = '';
    modal.classList.remove('hidden');
    try {
      const qs = new URLSearchParams({ sessionId, name });
      const data = await apiGet(`/api/session/task?${qs.toString()}`);
      $('preview-meta').textContent = data.truncated
        ? `Tail of ${name} (${fmtNum(data.totalBytes)} bytes total)`
        : `${name} · ${fmtNum(data.totalBytes)} bytes`;
      const rawText = String(data.text || '(empty)');
      body.innerHTML = `<pre class="raw-code mono" style="height:100%">${esc(rawText)}</pre>`;
      body.dataset.copyText = rawText;
    } catch (err) {
      $('preview-meta').textContent = 'Error';
      body.innerHTML = `<p class="muted" style="padding:18px;color:var(--ss-danger)">${esc(err?.message || 'Could not load task log')}</p>`;
    }
  }

  async function fetchRuntimeInfo() {
    try {
      const info = await apiGet('/api/health');
      state.runtimeInfo = info;
      const pill = $('runtime-pill');
      if (pill) {
        if (info.mode === 'web') {
          pill.classList.remove('hidden');
          const prefix = info.engine === 'rust' ? 'Rust' : 'Web';
          const live = Boolean(info.lsConnected || info.bridgeConnected);
          pill.textContent = `${prefix} · ${live ? 'Live' : 'Disk'}`;
          pill.classList.toggle('live', live);
          pill.title = info.bridgeConnected
            ? `Connected to Desktop Sidecar Bridge (${info.bridgeUrl || ''})`
            : info.lsConnected
            ? `Running via ${prefix} runtime (connected to Antigravity)`
            : `Running via ${prefix} runtime (disk read${info.agyPty ? ' + live agy ConPTY' : ''})`;
        } else {
          pill.classList.add('hidden');
        }
      }
      $('bridge-wrap')?.classList.toggle('hidden', !Boolean(info.bridgeSupported || info.bridgeClientSupported));
      $('bridge-btn')?.classList.toggle('active', Boolean(info.bridgeConnected));
      const authBtn = $('auth-btn');
      if (authBtn) {
        authBtn.classList.toggle('hidden', !Boolean(info.authSupported));
        authBtn.classList.toggle('active', Boolean(info.authConfigured && info.listenLan));
        authBtn.title = info.authConfigured
          ? (info.listenLan ? 'Remote Access & Login (LAN Enabled)' : 'Remote Access & Login (Password Set)')
          : 'Remote Access & Login (Setup Password)';
      }
      $('agy-pty-btn')?.classList.toggle('hidden', !(info.agyPty || info.agyInstalled));
    } catch {
      // Ignore health probe errors.
    }
  }

  async function openNewChatModal(defaultProjectId = '') {
    const modal = $('new-chat-modal');
    const projSel = $('nc-project');
    if (!modal || !projSel) return;
    if (!state.projects.length && !state.sessionsApiUnavailable) {
      await fetchSessionsList();
    }
    const opts = (state.projects || []).map((p) => (
      `<option value="${esc(p.id)}">${esc(p.name)}${p.workspacePath ? ` — ${esc(p.workspacePath.slice(-36))}` : ''}</option>`
    ));
    if (!state.projects.some((p) => p.id === 'outside-of-project')) {
      opts.push(`<option value="outside-of-project">General (No project)</option>`);
    }
    projSel.innerHTML = opts.join('');
    const pick = defaultProjectId || state.sessionProjectFilter || state.sessionSnap?.projectId || state.projects[0]?.id || 'outside-of-project';
    projSel.value = [...projSel.options].some((o) => o.value === pick) ? pick : (projSel.options[0]?.value || 'outside-of-project');
    if ($('nc-title')) $('nc-title').value = '';
    if ($('nc-prompt')) $('nc-prompt').value = '';
    ncAttachments = [];
    renderAttachmentChips($('nc-attachments'), ncAttachments, removeNcAttachment);
    modal.classList.remove('hidden');
    setTimeout(() => $('nc-prompt')?.focus(), 20);
  }

  function removeNcAttachment(idx) {
    ncAttachments.splice(idx, 1);
    renderAttachmentChips($('nc-attachments'), ncAttachments, removeNcAttachment);
  }

  function removeComposerAttachment(idx) {
    composerAttachments.splice(idx, 1);
    renderAttachmentChips($('composer-attachments'), composerAttachments, removeComposerAttachment);
  }

  function closeNewChatModal() {
    $('new-chat-modal')?.classList.add('hidden');
  }

  async function submitNewChat(e) {
    if (e) e.preventDefault();
    const submitBtn = $('nc-submit');
    const projectId = $('nc-project')?.value || '';
    const model = $('nc-model')?.value || '';
    const title = ($('nc-title')?.value || '').trim();
    const prompt = ($('nc-prompt')?.value || '').trim();
    const target = $('nc-target')?.value || 'auto';
    const openInAg = Boolean($('nc-open-in-ag')?.checked);

    const usePty = target === 'agy-pty';
    const useStream = target === 'agy-stream' || (
      target === 'auto' &&
      !state.runtimeInfo?.lsConnected &&
      Boolean(state.runtimeInfo?.agyInstalled)
    );

    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = usePty ? 'Starting PTY…' : useStream ? 'Starting…' : 'Creating…';
    }
    try {
      if (usePty || useStream) {
        const proj = (state.projects || []).find((p) => p.id === projectId);
        const attPaths = ncAttachments.map((a) => a.path);
        if (usePty) {
          const attSuffix = attPaths.length ? ` ${attPaths.map((p) => `[Attached file: ${p}]`).join(' ')}` : '';
          await startAgyForConversation({
            cwd: proj?.workspacePath || '',
            model,
            prompt: `${prompt}${attSuffix}`.trim(),
          });
          ncAttachments = [];
          renderAttachmentChips($('nc-attachments'), ncAttachments, removeNcAttachment);
          closeNewChatModal();
          showToast('Started live agy PTY conversation', 'ok');
          return;
        }
        let switchedTo = '';
        await startNativeAgyTurn({
          cwd: proj?.workspacePath || '',
          model,
          prompt: prompt || 'Hello',
          attachments: attPaths,
          onUpdate: (run) => {
            if (run?.conversationId && run.conversationId !== switchedTo) {
              switchedTo = run.conversationId;
              fetchSessionsList().then(() => {
                state.activeKind = 'session';
                switchTab('sessions');
                selectSession(run.conversationId);
              });
            } else {
              renderAll({ force: true });
            }
          },
          onDone: async (run) => {
            await fetchSessionsList();
            if (run?.conversationId) await fetchSession(true);
            renderAll({ force: true });
          },
        });
        ncAttachments = [];
        renderAttachmentChips($('nc-attachments'), ncAttachments, removeNcAttachment);
        closeNewChatModal();
        switchTab('sessions');
        showToast('Started native agy Workspace conversation', 'ok');
        return;
      }
      const res = await apiPost('/api/sessions/create', {
        projectId,
        model,
        title,
        prompt,
        attachments: ncAttachments.map((a) => a.path),
      });
      const convId = res?.conversation?.id || '';
      ncAttachments = [];
      renderAttachmentChips($('nc-attachments'), ncAttachments, removeNcAttachment);
      closeNewChatModal();
      showToast(title ? `Created "${title}"` : 'Conversation created', 'ok');
      await fetchSessionsList();
      if (convId) {
        switchTab('sessions');
        await selectSession(convId);
        if (openInAg && window.sidecar?.ui?.toggleConversation) {
          window.sidecar.ui.toggleConversation(convId);
        }
      }
    } catch (err) {
      showToast(err?.message || 'Failed to create conversation', 'error');
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Create & Open';
      }
    }
  }

  let lastAuthStatus = null;

  function renderAuthModal(status) {
    if (!status) return;
    lastAuthStatus = status;
    const netBadge = $('auth-net-badge');
    const lockBadge = $('auth-lock-badge');
    const lanChk = $('auth-lan-toggle');
    const locChk = $('auth-local-toggle');
    const urlsBox = $('auth-urls-box');
    const urlsNote = $('auth-urls-note');
    const userInp = $('auth-username');
    const curWrap = $('auth-cur-pw-wrap');
    const curInp = $('auth-cur-pw');
    const logoutBtn = $('auth-logout-btn');
    const revokeBtn = $('auth-revoke-all-btn');
    const caBtn = $('auth-ca-btn');

    const lanOn = Boolean(status.listenLan || (status.boundHost && status.boundHost !== '127.0.0.1' && status.boundHost !== 'localhost'));
    if (netBadge) {
      netBadge.textContent = lanOn ? 'LAN / External ON' : 'Local only';
      netBadge.className = `badge ${lanOn ? 'done' : ''}`;
    }
    if (lockBadge) {
      lockBadge.textContent = status.authConfigured ? `User: ${status.username || 'admin'}` : 'No password';
      lockBadge.className = `badge ${status.authConfigured ? 'live' : 'waiting'}`;
    }
    if (lanChk) lanChk.checked = Boolean(status.listenLan);
    if (locChk) locChk.checked = Boolean(status.requireLocalAuth);
    if (userInp && !userInp.value) userInp.value = status.username || 'admin';
    const needCur = Boolean(status.authConfigured && (!status.isLocal || status.requireLocalAuth));
    if (curWrap) curWrap.classList.toggle('hidden', !needCur);
    if (curInp) curInp.required = needCur;
    if (logoutBtn) logoutBtn.classList.toggle('hidden', !Boolean(status.authenticated));
    if (revokeBtn) revokeBtn.classList.toggle('hidden', !Boolean(status.authConfigured));
    if (caBtn) caBtn.classList.toggle('hidden', !Boolean(status.tlsEnabled && !status.tlsCustomCert));

    if (urlsBox) {
      const urls = Array.isArray(status.lanUrls) ? status.lanUrls : [];
      if (lanOn && urls.length) {
        if (urlsNote) {
          urlsNote.classList.remove('hidden');
          urlsNote.textContent = status.authConfigured
            ? 'VPN / LAN URLs (login active):'
            : 'Listening on 0.0.0.0 — locked externally until you save a password above.';
        }
        urlsBox.classList.remove('hidden');
        urlsBox.innerHTML = urls.map((u) => (
          `<div class="auth-url-row">` +
          `<code class="mono">${esc(u)}</code>` +
          `<button type="button" class="btn-ghost sm" data-copy-auth-url="${esc(u)}">Copy</button>` +
          `</div>`
        )).join('');
        urlsBox.querySelectorAll('[data-copy-auth-url]').forEach((b) => {
          b.addEventListener('click', () => {
            navigator.clipboard?.writeText(b.dataset.copyAuthUrl).then(() => showToast('URL copied', 'ok'));
          });
        });
      } else {
        if (urlsNote) {
          urlsNote.classList.add('hidden');
          urlsNote.textContent = '';
        }
        urlsBox.classList.add('hidden');
        urlsBox.innerHTML = '';
      }
    }
  }

  async function refreshAuthStatus() {
    const data = await apiGet('/api/auth/status');
    renderAuthModal(data);
    return data;
  }

  async function openAuthModal() {
    const modal = $('auth-modal');
    if (!modal) return;
    $('auth-net-note').textContent = '';
    $('auth-creds-note').textContent = '';
    modal.classList.remove('hidden');
    try {
      await refreshAuthStatus();
    } catch (err) {
      $('auth-net-note').textContent = err?.message || 'Could not load auth status';
    }
  }

  function closeAuthModal() {
    $('auth-modal')?.classList.add('hidden');
    if ($('auth-cur-pw')) $('auth-cur-pw').value = '';
    if ($('auth-new-pw')) $('auth-new-pw').value = '';
    if ($('auth-confirm-pw')) $('auth-confirm-pw').value = '';
  }

  async function saveAuthSettings() {
    const btn = $('auth-save-net-btn');
    const note = $('auth-net-note');
    const listenLan = Boolean($('auth-lan-toggle')?.checked);
    const requireLocalAuth = Boolean($('auth-local-toggle')?.checked);
    if (btn) btn.disabled = true;
    if (note) note.textContent = 'Saving…';
    try {
      const res = await apiPost('/api/auth/settings', { listenLan, requireLocalAuth });
      if (res?.rebinding) {
        if (note) note.textContent = `Re-binding to ${res.boundHost}…`;
        await new Promise((r) => setTimeout(r, 650));
      }
      for (let i = 0; i < 4; i++) {
        try {
          await refreshAuthStatus();
          await fetchRuntimeInfo();
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 350));
        }
      }
      if (note) note.textContent = listenLan ? 'External LAN access enabled.' : 'Localhost-only mode saved.';
      showToast('Network settings updated', 'ok');
    } catch (err) {
      if (note) note.textContent = err?.message || 'Failed to save settings';
      showToast(err?.message || 'Failed to save network settings', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function saveAuthCredentials(e) {
    e.preventDefault();
    const btn = $('auth-save-creds-btn');
    const note = $('auth-creds-note');
    const username = ($('auth-username')?.value || '').trim();
    const currentPassword = $('auth-cur-pw')?.value || '';
    const newPassword = $('auth-new-pw')?.value || '';
    const confirmPw = $('auth-confirm-pw')?.value || '';
    if (newPassword !== confirmPw) {
      if (note) note.textContent = 'Passwords do not match.';
      showToast('Passwords do not match.', 'error');
      return;
    }
    if (btn) btn.disabled = true;
    if (note) note.textContent = 'Hashing & saving…';
    const enableLan = Boolean($('auth-lan-toggle')?.checked);
    try {
      const res = await apiPost('/api/auth/setup', { username, currentPassword, password: newPassword, enableLan });
      if ($('auth-cur-pw')) $('auth-cur-pw').value = '';
      if ($('auth-new-pw')) $('auth-new-pw').value = '';
      if ($('auth-confirm-pw')) $('auth-confirm-pw').value = '';
      if (res?.rebinding) {
        if (note) note.textContent = `Applying & re-binding to ${res.boundHost}…`;
        await new Promise((r) => setTimeout(r, 650));
      }
      for (let i = 0; i < 4; i++) {
        try {
          await refreshAuthStatus();
          await fetchRuntimeInfo();
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 350));
        }
      }
      if (note) note.textContent = enableLan ? 'Password saved & LAN/VPN login enabled.' : 'Password saved.';
      showToast('Login credentials updated', 'ok');
    } catch (err) {
      if (note) note.textContent = err?.message || 'Failed to save password';
      showToast(err?.message || 'Failed to save credentials', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function doLogout() {
    try {
      await apiPost('/api/auth/logout', {});
      location.href = '/login';
    } catch (err) {
      showToast(err?.message || 'Logout failed', 'error');
    }
  }

  async function doRevokeAll() {
    try {
      await apiPost('/api/auth/revoke-all', {});
      showToast('All sessions revoked', 'ok');
      location.href = '/login';
    } catch (err) {
      showToast(err?.message || 'Revoke failed', 'error');
    }
  }

  async function openRawModal() {
    if (isViewingSession() && state.selectedSessionId) {
      $('raw-modal').classList.remove('hidden');
      $('raw-modal-title').textContent = 'Raw Transcript (transcript.jsonl)';
      $('raw-tabs')?.classList.add('hidden');
      $('raw-code').textContent = 'Loading…';
      try {
        const data = await apiGet(`/api/session/raw?sessionId=${encodeURIComponent(state.selectedSessionId)}`);
        $('raw-code').textContent = data.transcriptTail || '(empty)';
        $('raw-meta').textContent = data.truncated
          ? `Showing tail of transcript.jsonl (${fmtNum(data.totalBytes)} bytes total)`
          : `transcript.jsonl · ${fmtNum(data.totalBytes)} bytes`;
      } catch (err) {
        $('raw-code').textContent = `Error: ${err.message}`;
      }
      return;
    }
    if (!state.swarmId) return;
    $('raw-modal-title').textContent = 'Raw Swarm Files';
    $('raw-tabs')?.classList.remove('hidden');
    $('raw-modal').classList.remove('hidden');
    $('raw-code').textContent = 'Loading…';
    try {
      rawData = await apiGet(`/api/swarm/raw?swarmId=${encodeURIComponent(state.swarmId)}`);
      showRawContent();
    } catch (err) {
      $('raw-code').textContent = `Error: ${err.message}`;
    }
  }

  async function sendDirectMessage() {
    const input = $('composer-input');
    const btn = $('composer-send');
    const text = (input?.value || '').trim();
    if (!text && !composerAttachments.length) return;

    const selectedModel = ($('composer-model')?.value || '').trim();

    // Intercept `/btw <question>` natively in Workspace (no black terminal popup!)
    const isRawPtyTarget = Boolean(state.sessionSnap?.isPty || state.sessionSnap?.ptyId);
    if (!isRawPtyTarget && /^\/btw\s+/i.test(text)) {
      const q = text.replace(/^\/btw\s+/i, '').trim();
      if (q) {
        const lastModel = [...(state.sessionAllSteps || [])].reverse().find((s) => s.category === 'model' && s.text);
        input.value = '';
        askBtwInWorkspace({
          question: q,
          cwd: state.sessionSnap?.workspacePath || '',
          model: selectedModel,
          contextTitle: state.sessionSnap?.title || '',
          contextSnippet: lastModel ? String(lastModel.text).slice(0, 1600) : '',
        });
        return;
      }
    }

    if (!window.sidecar?.agent?.sendMessage) {
      showToast('Direct messaging requires Antigravity side pane.', 'error');
      return;
    }

    const attPaths = composerAttachments.map((a) => a.path);
    const fullTextForNative = attPaths.length
      ? `${text}\n\n${attPaths.map((p) => `[Attached file: ${p}]`).join('\n')}`.trim()
      : text;

    if (isViewingSession() && state.sessionSnap) {
      const targetId = $('composer-target')?.value || state.sessionSnap.sessionId;
      btn.disabled = true;
      try {
        if (window.sidecar.standalone) {
          const res = await window.sidecar.agent.sendMessage(text, targetId, { model: selectedModel, attachments: attPaths });
          if (res?.mode === 'agy-pty') {
            showToast('Sent to live agy PTY', 'ok');
            if (typeof SS.pollInlinePtyNow === 'function') setTimeout(SS.pollInlinePtyNow, 120);
          } else if (res?.mode === 'agy-stream' && res.runId) {
            showToast('Streaming response from agy…', 'ok');
            watchStreamRun(res.runId, {
              onUpdate: () => renderAll({ force: true }),
              onDone: async () => {
                await fetchSessionsList();
                await fetchSession(true);
                renderAll({ force: true });
              },
            });
          } else {
            showToast(res?.mode === 'agy-cli' ? 'Sent via agy CLI' : 'Sent to conversation', 'ok');
          }
        } else {
          await window.sidecar.agent.sendMessage(fullTextForNative, targetId, selectedModel ? { model: selectedModel } : undefined);
          showToast('Sent to conversation', 'ok');
        }
        input.value = '';
        composerAttachments = [];
        renderAttachmentChips($('composer-attachments'), composerAttachments, removeComposerAttachment);
      } catch (err) {
        showToast(err?.message || 'Message failed', 'error');
        if (err?.needsBridge && state.runtimeInfo?.bridgeClientSupported && typeof openBridgePopover === 'function') {
          openBridgePopover();
        }
      } finally {
        btn.disabled = false;
      }
      return;
    }

    if (!state.snap) return;

    const target = (state.snap.members || []).find((m) => m.name === state.composerTarget);
    if (!target?.conversation_id) {
      showToast('Selected agent has no conversation ID.', 'error');
      return;
    }

    btn.disabled = true;
    try {
      if (window.sidecar.standalone) {
        await window.sidecar.agent.sendMessage(text, target.conversation_id, { model: selectedModel, attachments: attPaths });
      } else {
        await window.sidecar.agent.sendMessage(fullTextForNative, target.conversation_id, selectedModel ? { model: selectedModel } : undefined);
      }
      input.value = '';
      composerAttachments = [];
      renderAttachmentChips($('composer-attachments'), composerAttachments, removeComposerAttachment);
      showToast(`Sent to @${target.name}`, 'ok');
    } catch (err) {
      showToast(err?.message || 'Message failed', 'error');
      if (err?.needsBridge && state.runtimeInfo?.bridgeClientSupported && typeof openBridgePopover === 'function') {
        openBridgePopover();
      }
    } finally {
      btn.disabled = false;
    }
  }

  function wireEvents() {
    $('swarm-switcher-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      fetchSwarmsList();
      if (state.includeConversations) fetchSessionsList();
      togglePopover('swarm-switcher-menu', 'swarm-switcher-btn');
    });
    $('swarm-search')?.addEventListener('input', (e) => renderSwarmMenu(e.target.value));
    $('switcher-include-chats')?.addEventListener('change', (e) => {
      setIncludeConversations(e.target.checked);
      if (state.includeConversations && !state.sessions.length) {
        fetchSessionsList();
      } else {
        renderSwarmMenu($('swarm-search')?.value || '');
      }
    });

    $('theme-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      renderThemeMenu();
      togglePopover('theme-menu', 'theme-btn');
    });
    document.querySelectorAll('[data-scheme-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        applyTheme(state.theme, btn.dataset.schemeOpt);
        renderThemeMenu();
        renderAll({ force: true });
      });
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.switcher-wrap') && !e.target.closest('.theme-wrap') && !e.target.closest('.bridge-wrap') && !e.target.closest('.usage-wrap') && !e.target.closest('#composer-model-wrap')) {
        closeAllPopovers();
        closeUsagePopover();
        closeComposerModelPopover();
        $('bridge-menu')?.classList.add('hidden');
        $('bridge-btn')?.setAttribute('aria-expanded', 'false');
      } else {
        if (!e.target.closest('.switcher-wrap')) {
          $('swarm-switcher-menu')?.classList.add('hidden');
          $('swarm-switcher-btn')?.setAttribute('aria-expanded', 'false');
        }
        if (!e.target.closest('.theme-wrap')) {
          $('theme-menu')?.classList.add('hidden');
          $('theme-btn')?.setAttribute('aria-expanded', 'false');
        }
        if (!e.target.closest('.bridge-wrap')) {
          $('bridge-menu')?.classList.add('hidden');
          $('bridge-btn')?.setAttribute('aria-expanded', 'false');
        }
        if (!e.target.closest('.usage-wrap')) {
          closeUsagePopover();
        }
        if (!e.target.closest('#composer-model-wrap')) {
          closeComposerModelPopover();
        }
      }
    });

    $('refresh-btn')?.addEventListener('click', async () => {
      await fetchSwarmsList();
      if (state.includeConversations || state.tab === 'sessions') {
        await fetchSessionsList();
        if (state.tab === 'sessions' && state.selectedSessionId) await fetchSession(true);
      }
      if (state.swarmId) await fetchSwarm(true);
      showToast('Refreshed', 'ok');
    });
    $('new-chat-btn')?.addEventListener('click', () => openNewChatModal());
    $('switcher-new-chat-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      closeAllPopovers();
      openNewChatModal();
    });
    $('nc-close')?.addEventListener('click', closeNewChatModal);
    $('nc-cancel')?.addEventListener('click', closeNewChatModal);
    $('new-chat-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'new-chat-modal') closeNewChatModal();
    });
    $('nc-form')?.addEventListener('submit', submitNewChat);
    $('nc-prompt')?.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        submitNewChat();
      }
    });
    $('nc-new-project-btn')?.addEventListener('click', () => {
      closeNewChatModal();
      openNewProjectModal();
    });
    $('nc-attach-btn')?.addEventListener('click', () => $('nc-file-input')?.click());
    $('nc-file-input')?.addEventListener('change', async (e) => {
      const up = await uploadFilesToServer(e.target.files);
      if (up.length) {
        ncAttachments.push(...up);
        renderAttachmentChips($('nc-attachments'), ncAttachments, removeNcAttachment);
      }
      e.target.value = '';
    });
    wireDropAndPaste($('new-chat-modal'), $('nc-prompt'), async (files) => {
      const up = await uploadFilesToServer(files);
      if (up.length) {
        ncAttachments.push(...up);
        renderAttachmentChips($('nc-attachments'), ncAttachments, removeNcAttachment);
      }
    });

    $('voice-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleVoicePanel();
    });
    $('composer-mic-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleComposerDictation();
    });
    document.querySelectorAll('[data-view-mode-opt]').forEach((btn) => {
      btn.addEventListener('click', () => setViewMode(btn.dataset.viewModeOpt));
    });

    initVoiceAssistant({
      onPollTrackedSession: async (convId) => apiGet(`/api/session?sessionId=${encodeURIComponent(convId)}&tail=20`),
      onCreateTask: async ({ projectId, title, prompt, model, isSwarm }) => {
        const cleanPrompt = isSwarm && !/^\/swarm\b/i.test(prompt) ? `/swarm ${prompt}` : prompt;
        const canLs = Boolean(state.runtimeInfo?.lsConnected || state.runtimeInfo?.bridgeConnected);
        if (canLs) {
          const res = await apiPost('/api/sessions/create', {
            projectId,
            model,
            title,
            prompt: cleanPrompt,
          });
          const convId = res?.conversation?.id || '';
          await fetchSessionsList();
          if (convId) {
            state.activeKind = 'session';
            state.tab = 'sessions';
            await selectSession(convId);
          }
          return { ok: true, conversationId: convId, title };
        }
        if (state.runtimeInfo?.agyInstalled) {
          const proj = (state.projects || []).find((p) => p.id === projectId);
          let switchedTo = '';
          const run = await startNativeAgyTurn({
            cwd: proj?.workspacePath || '',
            model,
            prompt: cleanPrompt || title || 'Hello',
            onUpdate: (r) => {
              if (r?.conversationId && r.conversationId !== switchedTo) {
                switchedTo = r.conversationId;
                SS.trackVoiceTask?.({
                  conversationId: r.conversationId,
                  title: title || cleanPrompt.slice(0, 60),
                  projectName: proj?.name || 'General',
                  actionType: isSwarm ? 'start_swarm' : 'create_task',
                });
                fetchSessionsList().then(() => {
                  state.activeKind = 'session';
                  state.tab = 'sessions';
                  selectSession(r.conversationId);
                });
              } else {
                renderAll({ force: true });
              }
            },
            onDone: async (r) => {
              await fetchSessionsList();
              if (r?.conversationId) await fetchSession(true);
              renderAll({ force: true });
            },
          });
          state.activeKind = 'session';
          state.tab = 'sessions';
          renderAll({ force: true });
          return { ok: true, conversationId: run?.conversationId || switchedTo, title };
        }
        return { ok: false, error: 'Neither Antigravity Desktop Bridge nor agy CLI is available.' };
      },
      onSendCurrent: async ({ prompt, model, targetId: explicitTargetId }) => {
        const targetId = explicitTargetId || state.sessionSnap?.sessionId || state.selectedSessionId || '';
        if (!targetId) {
          showToast('No active conversation selected.', 'error');
          return { ok: false };
        }
        if (!window.sidecar?.agent?.sendMessage) {
          showToast('Direct messaging requires Antigravity bridge or agy.', 'error');
          return { ok: false };
        }
        const res = await window.sidecar.agent.sendMessage(prompt, targetId, model ? { model } : undefined);
        if (res?.mode === 'agy-stream' && res.runId) {
          watchStreamRun(res.runId, {
            onUpdate: () => renderAll({ force: true }),
            onDone: async () => {
              await fetchSessionsList();
              await fetchSession(true);
              renderAll({ force: true });
            },
          });
        } else {
          setTimeout(() => fetchSession(true), 600);
        }
        return { ok: true, conversationId: targetId };
      },
      onOpenPty: async ({ cwd, prompt, model } = {}) => {
        const targetCwd = cwd || state.sessionSnap?.workspacePath || '';
        const cleanPrompt = String(prompt || '').trim();
        try {
          if (cleanPrompt) {
            const sess = await startAgyForConversation({
              cwd: targetCwd,
              model: model || '',
              prompt: cleanPrompt,
            });
            return { ok: true, ptyId: sess?.id || '' };
          }
          await openAgyModal({ cwd: targetCwd, autoStart: true });
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err?.message || 'Failed to open agy PTY' };
        }
      },
      onAskBtw: async ({ question, model }) => {
        const lastModel = [...(state.sessionAllSteps || [])].reverse().find((s) => s.category === 'model' && s.text);
        await askBtwInWorkspace({
          question,
          cwd: state.sessionSnap?.workspacePath || '',
          model,
          contextTitle: state.sessionSnap?.title || '',
          contextSnippet: lastModel ? String(lastModel.text).slice(0, 1600) : '',
        });
      },
      onSetViewMode: (mode) => setViewMode(mode),
      onSetTheme: ({ theme, scheme }) => {
        applyTheme(theme || state.theme, scheme || state.scheme);
        renderThemeMenu();
        renderAll({ force: true });
      },
      onPutInComposer: (text) => {
        const inp = $('composer-input');
        if (inp) {
          inp.value = text;
          inp.focus();
        }
      },
      onSelectSession: (id) => {
        if (!id) return;
        state.activeKind = 'session';
        state.tab = 'sessions';
        selectSession(id);
      },
      onUploadVoiceAudio: async (wavBlob) => {
        const r = await fetch('/api/voice/audio', {
          method: 'POST',
          headers: { 'Content-Type': 'audio/wav' },
          body: wavBlob,
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data?.ok) throw new Error(data?.error || `Audio upload failed (${r.status})`);
        return data;
      },
      onVoiceChatTurn: async (payload) => apiPost('/api/voice/chat', payload),
      onPollVoiceRun: async (runId) => apiGet(`/api/agy/turn?id=${encodeURIComponent(runId)}`),
      onStopVoiceRun: async (runId) => apiPost('/api/agy/turn/stop', { id: runId }),
      onLoadVoiceSession: async (convId) => apiGet(`/api/session?sessionId=${encodeURIComponent(convId)}&tail=80`),
      onVoiceActivitySync: (convId) => {
        fetchSessionsList();
        if (convId && state.selectedSessionId === convId) {
          fetchSession(true);
        }
      },
      onResumePty: (convId, cwd) => {
        startAgyForConversation({ cwd: cwd || state.sessionSnap?.workspacePath || '', conversationId: convId })
          .then(() => showToast('Resumed in live agy PTY', 'ok'))
          .catch((err) => showToast(err?.message || 'Failed to open PTY', 'error'));
      },
      onGetStatusSummary: (lang) => {
        const tr = lang === 'tr-TR';
        const running = state.sessionsRunningCount || 0;
        const active = state.sessionSnap;
        const cl = active?.checklist;
        const tracked = typeof SS.getTrackedVoiceTasks === 'function'
          ? SS.getTrackedVoiceTasks().filter((t) => ['watching', 'working', 'needs_input'].includes(t.status))
          : [];
        if (tr) {
          const parts = [running > 0 ? `Şu an ${running} sohbet çalışıyor.` : 'Şu an aktif çalışan iş yok.'];
          if (tracked.length) {
            const list = tracked.slice(0, 3).map((t) => t.title || t.projectName).join(', ');
            parts.push(`Sesli takip: ${tracked.length} görev (${list}).`);
          }
          if (active?.title) {
            parts.push(`Açık sohbet: ${active.title}${cl?.total ? ` (${cl.done}/${cl.total} adım tamamlandı)` : ''}.`);
          }
          return parts.join(' ');
        }
        const parts = [running > 0 ? `${running} conversation${running === 1 ? '' : 's'} currently running.` : 'No conversations are currently running.'];
        if (tracked.length) {
          const list = tracked.slice(0, 3).map((t) => t.title || t.projectName).join(', ');
          parts.push(`Voice tracking: ${tracked.length} task${tracked.length === 1 ? '' : 's'} (${list}).`);
        }
        if (active?.title) {
          parts.push(`Active: ${active.title}${cl?.total ? ` (${cl.done}/${cl.total} steps done)` : ''}.`);
        }
        return parts.join(' ');
      },
    });

    $('auth-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      openAuthModal();
    });
    $('auth-close')?.addEventListener('click', closeAuthModal);
    $('auth-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'auth-modal') closeAuthModal();
    });
    $('auth-save-net-btn')?.addEventListener('click', saveAuthSettings);
    $('auth-creds-form')?.addEventListener('submit', saveAuthCredentials);
    $('auth-logout-btn')?.addEventListener('click', doLogout);
    $('auth-revoke-all-btn')?.addEventListener('click', doRevokeAll);

    $('agy-pty-btn')?.addEventListener('click', () => openAgyModal());
    $('runtime-pill')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (typeof openBridgePopover === 'function') openBridgePopover();
    });

    $('composer-attach-btn')?.addEventListener('click', () => $('composer-file-input')?.click());
    $('composer-file-input')?.addEventListener('change', async (e) => {
      const up = await uploadFilesToServer(e.target.files);
      if (up.length) {
        composerAttachments.push(...up);
        renderAttachmentChips($('composer-attachments'), composerAttachments, removeComposerAttachment);
      }
      e.target.value = '';
    });
    wireDropAndPaste($('composer'), $('composer-input'), async (files) => {
      const up = await uploadFilesToServer(files);
      if (up.length) {
        composerAttachments.push(...up);
        renderAttachmentChips($('composer-attachments'), composerAttachments, removeComposerAttachment);
      }
    });

    attachSlashPalette($('composer-input'), {
      allowPtyOnly: () => Boolean(state.sessionSnap?.isPty || state.sessionSnap?.ptyId),
    });
    attachSlashPalette($('nc-prompt'), { allowPtyOnly: false });

    initAgyExtras({
      onProjectsChanged: async (proj) => {
        await fetchSessionsList();
        if (proj?.id) state.sessionProjectFilter = proj.id;
        renderAll({ force: true });
      },
      onBridgeChanged: async () => {
        await fetchRuntimeInfo();
        renderAll({ force: true });
      },
      onAgySessionsChanged: async (info) => {
        await fetchSessionsList();
        if (info?.selectPtyId) {
          state.activeKind = 'session';
          switchTab('sessions');
          await selectSession(info.selectPtyId);
        } else if (info?.selectSessionId) {
          state.activeKind = 'session';
          switchTab('sessions');
          await selectSession(info.selectSessionId);
        } else if (info?.stoppedPtyId && state.selectedSessionId === info.stoppedPtyId) {
          if (state.sessions.length) await selectSession(state.sessions[0].id);
          else renderAll({ force: true });
        } else {
          renderAll({ force: true });
        }
      },
    });

    $('preview-close')?.addEventListener('click', closePreviewModal);
    $('preview-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'preview-modal') closePreviewModal();
    });
    $('preview-refresh')?.addEventListener('click', () => {
      if (!activePreview) return;
      if (activePreview.kind === 'artifact') openArtifactPreview(activePreview.sessionId, activePreview.name);
      else if (activePreview.kind === 'media') openMediaPreview(activePreview.url, activePreview.name);
      else if (activePreview.kind === 'file') openFilePreview(activePreview.uri);
      else openTaskLogPreview(activePreview.sessionId, activePreview.name);
    });
    document.addEventListener('click', (e) => {
      const fileBtn = e.target.closest('[data-file-uri]');
      if (fileBtn) {
        e.preventDefault();
        openFilePreview(fileBtn.dataset.fileUri);
        return;
      }
      const convBtn = e.target.closest('[data-conv-link]');
      if (convBtn) {
        e.preventDefault();
        const cid = convBtn.dataset.convLink;
        if (cid) {
          state.activeKind = 'session';
          state.tab = 'sessions';
          selectSession(cid);
        }
      }
    });
    $('preview-copy')?.addEventListener('click', () => {
      const txt = $('preview-body')?.dataset?.copyText || $('preview-body')?.innerText || '';
      navigator.clipboard?.writeText(txt).then(() => showToast('Copied', 'ok'));
    });

    $('raw-btn')?.addEventListener('click', openRawModal);
    $('raw-close')?.addEventListener('click', () => $('raw-modal')?.classList.add('hidden'));
    $('raw-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'raw-modal') $('raw-modal').classList.add('hidden');
    });
    $('raw-copy')?.addEventListener('click', () => {
      navigator.clipboard?.writeText($('raw-code')?.textContent || '').then(() => showToast('Copied', 'ok'));
    });
    document.querySelectorAll('[data-raw]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeRawKey = btn.dataset.raw;
        document.querySelectorAll('[data-raw]').forEach((b) => b.classList.toggle('active', b === btn));
        showRawContent();
      });
    });

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    $('composer-target')?.addEventListener('change', (e) => {
      state.composerTarget = e.target.value;
      const inp = $('composer-input');
      if (inp) inp.placeholder = `Message @${state.composerTarget}…`;
    });
    $('composer-send')?.addEventListener('click', sendDirectMessage);
    $('composer-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendDirectMessage();
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.altKey && (e.code === 'Space' || e.key === ' ')) {
        e.preventDefault();
        openVoicePanel({ autoListen: true });
        return;
      }
      if (e.target.matches('input, textarea, select')) {
        if (e.key === 'Escape') {
          e.target.blur();
          closeAllPopovers();
          closeUsagePopover();
          closeComposerModelPopover();
          closeSlashPalette();
          closeNewChatModal();
          closeNewProjectModal();
          closeAgyModal();
          closeBtwDrawer();
          closeVoicePanel();
          closeAuthModal();
          closePreviewModal();
          $('raw-modal')?.classList.add('hidden');
        }
        return;
      }
      if (e.key === 'Escape') {
        closeAllPopovers();
        closeUsagePopover();
        closeComposerModelPopover();
        closeSlashPalette();
        $('raw-modal')?.classList.add('hidden');
        closeNewChatModal();
        closeNewProjectModal();
        closeAgyModal();
        closeBtwDrawer();
        closeVoicePanel();
        closeAuthModal();
        closePreviewModal();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        if (state.lastDeletedSession && Date.now() - state.lastDeletedSession.at < 30000) {
          e.preventDefault();
          restoreSessionAction(state.lastDeletedSession.id, { selectAfter: true });
        }
      } else if (e.key.toLowerCase() === 'v') {
        setViewMode(state.viewMode === 'simple' ? 'detailed' : 'simple');
      } else if (e.key.toLowerCase() === 'n') {
        openNewChatModal();
      } else if (e.key.toLowerCase() === 't') {
        renderThemeMenu();
        togglePopover('theme-menu', 'theme-btn');
      } else if (e.key === '/') {
        e.preventDefault();
        switchTab('board');
        setTimeout(() => $('board-search')?.focus(), 40);
      } else if (['1', '2', '3', '4', '5', '6'].includes(e.key)) {
        const map = ['overview', 'hierarchy', 'board', 'graph', 'timeline', 'sessions'];
        switchTab(map[Number(e.key) - 1]);
      }
    });

    new MutationObserver(() => {
      if (state.scheme === 'auto') applyTheme(state.theme, 'auto');
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
  }

  (async function init() {
    try {
      try {
        window.sidecar?.ui?.setTabTitle?.('Swarm Studio');
      } catch {
        // Ignore if host doesn't implement setTabTitle.
      }
      applyTheme(state.theme, state.scheme);
      applyViewMode(state.viewMode);
      if (state.viewMode === 'simple') {
        state.tab = 'sessions';
        state.activeKind = 'session';
      }
      renderThemeMenu();
      wireEvents();
      switchTab(state.tab);
      fetchRuntimeInfo();
      loadSlashCommands();
      loadAgyModels(false);
      fetchModelUsage(false);
      await fetchSwarmsList();
      if (state.includeConversations || state.tab === 'sessions' || state.activeKind === 'session') {
        await fetchSessionsList();
      }
      if (state.activeKind === 'auto') {
        const hasLiveSwarm = Boolean(state.currentSwarmId) || state.swarms.some((s) => !s.archived);
        state.activeKind = hasLiveSwarm ? 'swarm' : (state.sessions.length > 0 ? 'session' : 'swarm');
      }
      if (state.selectedSessionId && (state.activeKind === 'session' || state.tab === 'sessions')) {
        await fetchSession(true);
      }
      if (state.swarmId) {
        await fetchSwarm(true);
      }
      renderAll({ force: true });
      startPolling();
    } catch (err) {
      showFatal(err);
    }
  })();
})();
