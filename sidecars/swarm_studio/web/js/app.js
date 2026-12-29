/**
 * Swarm Studio main orchestrator (classic script, iframe-safe).
 */
(() => {
  const SS = window.SwarmStudio;
  const {
    THEMES,
    apiGet,
    applyTheme,
    clearMarkdownCache,
    esc,
    fmtNum,
    fmtRel,
    getCurrentConvId,
    getLastSwarmId,
    isGraphInteracting,
    isTimelineScrubbing,
    loadEarlier,
    rebuildAllMessages,
    renderBoardTab,
    renderCompactBoard,
    renderCompactHierarchy,
    renderCompactTimeline,
    renderGraphTab,
    renderHierarchyTab,
    renderMiniGraph,
    renderOrbConstellation,
    renderOrgDiagram,
    renderTimelineTab,
    setLastSwarmId,
    state,
    stopReplayTimer,
    toggleReplayPlay,
  } = SS;

  const $ = (id) => document.getElementById(id);
  let pollTimer = null;
  let rawData = null;
  let activeRawKey = 'members';
  let lastTabSig = { tab: '', sig: '' };
  let prismScrubbing = false;
  let prismSliderRaf = 0;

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

  function showToast(msg, kind = '') {
    const wrap = $('toast-container');
    if (!wrap) return;
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = msg;
    wrap.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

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

  function renderSwarmMenu(filter = '') {
    const list = $('swarm-menu-list');
    const countEl = $('swarm-menu-count');
    if (!list) return;
    const q = filter.trim().toLowerCase();
    const filtered = state.swarms.filter((s) => !q || `${s.title} ${s.goalTitle} ${s.id}`.toLowerCase().includes(q));
    if (countEl) countEl.textContent = `${filtered.length}`;
    list.innerHTML = filtered.length
      ? filtered.map((s) => (
        `<button type="button" class="swarm-item ${s.id === state.swarmId ? 'selected' : ''}" data-pick-swarm="${esc(s.id)}">` +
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
      : `<p class="muted" style="text-align:center;padding:12px">No matching swarms.</p>`;

    list.querySelectorAll('[data-pick-swarm]').forEach((btn) => {
      btn.addEventListener('click', () => {
        closeAllPopovers();
        selectSwarm(btn.dataset.pickSwarm);
      });
    });
  }

  async function selectSwarm(id) {
    if (!id || id === state.swarmId) return;
    stopReplayTimer();
    clearMarkdownCache();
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
    if (!['overview', 'hierarchy', 'board', 'graph', 'timeline'].includes(tab)) return;
    state.tab = tab;
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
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
    }
  }

  function renderPrismCenterTabs() {
    const host = $('topbar-center-tabs');
    if (!host) return;
    let dock = host.querySelector('.pill-dock');
    if (!dock) {
      const tabs = [
        ['overview', 'Overview'],
        ['hierarchy', 'Hierarchy'],
        ['board', 'Board'],
        ['graph', 'Graph'],
        ['timeline', 'Timeline'],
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
    dock?.querySelectorAll('[data-center-tab]').forEach((btn) => {
      const active = btn.dataset.centerTab === state.tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
  }

  function renderChrome() {
    const s = state.snap;
    const titleEl = $('swarm-title');
    const countBadge = $('swarm-count-badge');
    const livePill = $('live-pill');
    const liveLabel = $('live-label');
    const shell = $('app');

    if (shell) {
      shell.classList.toggle('prism-inline-composer', state.theme === 'prism' && state.tab === 'overview' && Boolean(s));
    }
    renderPrismCenterTabs();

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

    const wc = getWorkerCounts();
    $('kpi-active').textContent = String(wc.active);
    $('kpi-waiting').textContent = String(wc.waiting);
    $('kpi-steps').textContent = fmtNum(wc.steps);
    $('kpi-head').textContent = `#${s?.head ?? 0}`;
    $('tab-count-hierarchy').textContent = String(wc.total);
    $('tab-count-board').textContent = String(s?.totalMessages ?? 0);

    const strip = $('pulse-status-strip');
    if (strip) {
      const show = state.theme === 'pulse' && s && (s.members || []).length > 0;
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
    if (sel && s) {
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
    };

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

  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      if (document.hidden && Date.now() - state.lastPollAt < 14000) return;
      await fetchSwarm(false);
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

  async function openRawModal() {
    if (!state.swarmId) return;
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
    if (!text || !state.snap) return;

    const target = (state.snap.members || []).find((m) => m.name === state.composerTarget);
    if (!target?.conversation_id) {
      showToast('Selected agent has no conversation ID.', 'error');
      return;
    }
    if (!window.sidecar?.agent?.sendMessage) {
      showToast('Direct messaging requires Antigravity side pane.', 'error');
      return;
    }

    btn.disabled = true;
    try {
      await window.sidecar.agent.sendMessage(text, target.conversation_id);
      input.value = '';
      showToast(`Sent to @${target.name}`, 'ok');
    } catch (err) {
      showToast(err?.message || 'Message failed', 'error');
    } finally {
      btn.disabled = false;
    }
  }

  function wireEvents() {
    $('swarm-switcher-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      fetchSwarmsList();
      togglePopover('swarm-switcher-menu', 'swarm-switcher-btn');
    });
    $('swarm-search')?.addEventListener('input', (e) => renderSwarmMenu(e.target.value));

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
      if (!e.target.closest('.switcher-wrap') && !e.target.closest('.theme-wrap')) {
        closeAllPopovers();
      } else if (!e.target.closest('.switcher-wrap')) {
        $('swarm-switcher-menu')?.classList.add('hidden');
        $('swarm-switcher-btn')?.setAttribute('aria-expanded', 'false');
      } else if (!e.target.closest('.theme-wrap')) {
        $('theme-menu')?.classList.add('hidden');
        $('theme-btn')?.setAttribute('aria-expanded', 'false');
      }
    });

    $('refresh-btn')?.addEventListener('click', async () => {
      await fetchSwarmsList();
      await fetchSwarm(true);
      showToast('Refreshed', 'ok');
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
      if (e.target.matches('input, textarea, select')) {
        if (e.key === 'Escape') {
          e.target.blur();
          closeAllPopovers();
        }
        return;
      }
      if (e.key === 'Escape') {
        closeAllPopovers();
        $('raw-modal')?.classList.add('hidden');
      } else if (e.key.toLowerCase() === 't') {
        renderThemeMenu();
        togglePopover('theme-menu', 'theme-btn');
      } else if (e.key === '/') {
        e.preventDefault();
        switchTab('board');
        setTimeout(() => $('board-search')?.focus(), 40);
      } else if (['1', '2', '3', '4', '5'].includes(e.key)) {
        const map = ['overview', 'hierarchy', 'board', 'graph', 'timeline'];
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
      renderThemeMenu();
      wireEvents();
      switchTab(state.tab);
      await fetchSwarmsList();
      await fetchSwarm(true);
      startPolling();
    } catch (err) {
      showFatal(err);
    }
  })();
})();
