/**
 * Unified Normal Conversation & /btw Renderers for all 5 Primary Tabs:
 * - Overview   (theme-aware Bento/Grid with checklist ring, sparkline, context bar, tools, subagents, /btw, recent chat)
 * - Hierarchy  (Conversation -> Subagents / Workers & Linked /btw tree, or execution breakdown)
 * - Chat       (Clean User <-> Assistant feed rendered inside #panel-board)
 * - Graph      (Interactive SVG hub-and-spoke graph connecting conversation, subagents, /btw & top tools)
 * - Timeline   (Chronological lane + subagent /btw swimlane spans with clickable step inspector)
 *
 * Classic IIFE attached to window.SwarmStudio (no ES modules).
 */
(() => {
  const SS = window.SwarmStudio;
  const {
    esc,
    fmtBytes,
    fmtClockOnly,
    fmtDuration,
    fmtFull,
    fmtNum,
    fmtRel,
    fmtTokens,
    loadEarlierSessionSteps,
    renderAskQuestionCard,
    renderChecklistItemsHtml,
    renderLiveChecklistCard,
    renderMarkdown,
    renderStepMediaHtml,
    state,
    statusDotClass,
    statusLabel,
    wireAskQuestionEvents,
  } = SS;

  // Persistent local view state across polls
  const vState = {
    chatSearch: '',
    chatNewestFirst: true,
    chatShowThinking: true,
    chatLimit: 60,
    expandedChatKeys: new Set(),

    hierSearch: '',
    hierStatus: 'all',

    graphMode: 'all', // 'all' | 'agents' | 'tools'
    graphSelectedId: '',

    tlSelectedIdx: null,
  };

  let chatSearchTimer = null;
  let hierSearchTimer = null;

  function fmtK(n) {
    return typeof SS.fmtCtxTok === 'function' ? SS.fmtCtxTok(n) : fmtTokens(n);
  }

  function stripSnippet(raw, maxLen = 180) {
    return String(raw || '')
      .replace(/```[\s\S]*?```/g, '[code]')
      .replace(/[`*_#]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen);
  }

  function isChatStep(st) {
    if (!st) return false;
    if (st.category === 'user') return true;
    if (Array.isArray(st.media) && st.media.length > 0) return true;
    if (st.category === 'model') {
      return Boolean(
        (st.text && st.text.trim()) ||
        (Array.isArray(st.toolCalls) && st.toolCalls.length > 0) ||
        (st.thinking && st.thinking.trim())
      );
    }
    if (st.category === 'error' && !st.toolName) return true;
    return false;
  }

  function buildSessionActionBar(snap, { showBack = true } = {}) {
    const parentTop = showBack && state.sessionParentStack?.length
      ? state.sessionParentStack[state.sessionParentStack.length - 1]
      : null;
    const canOpen = Boolean(window.sidecar?.ui?.toggleConversation);
    return (
      `<div class="sv-overview-header">` +
      `<div class="sv-head-left">` +
      (parentTop
        ? `<button type="button" class="btn-ghost sm" data-sv-act="popParent">← ${esc(parentTop.title || 'Parent')}</button>`
        : '') +
      `<span class="status-pill ${snap.status === 'working' ? 'live' : snap.status === 'error' ? 'err' : 'archived'}" style="height:20px;font-size:10px;padding:0 7px">` +
      `<span class="status-dot"></span>${esc(statusLabel(snap.status))}` +
      `</span>` +
      (snap.isBtw ? `<span class="badge btw">BTW${snap.forkStepIndex > 0 ? ` · #${snap.forkStepIndex}` : ''}</span>` : '') +
      (snap.source === 'cli' ? `<span class="badge role">CLI</span>` : '') +
      (snap.projectName ? `<span class="badge" title="${esc(snap.workspacePath || snap.projectName)}">${esc(snap.projectName)}</span>` : '') +
      `<strong class="sv-head-title" title="${esc(snap.title)}">${esc(snap.title)}</strong>` +
      `</div>` +
      `<div class="sv-head-actions">` +
      (state.runtimeInfo?.agyPty && snap.source === 'cli' && !snap.isPty && !snap.ptyId
        ? `<button type="button" class="btn-ghost sm" data-sv-act="resumePty">Resume in PTY</button>`
        : '') +
      (snap.isSwarm
        ? `<button type="button" class="btn-ghost sm" data-sv-act="openSwarm">Swarm View</button>`
        : '') +
      `<button type="button" class="btn-ghost sm" data-sv-act="gotoWorkspace">Workspace Trace →</button>` +
      (canOpen
        ? `<button type="button" class="btn-ghost sm" data-sv-act="openNative">Open</button>`
        : '') +
      `</div>` +
      `</div>`
    );
  }

  function wireCommonHeaderActions(container, snap, onAction) {
    container.querySelectorAll('[data-sv-act]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const act = btn.dataset.svAct;
        if (act === 'popParent') onAction({ type: 'popSessionParent' });
        else if (act === 'openSwarm') onAction({ type: 'switchToSwarm', id: snap.sessionId });
        else if (act === 'resumePty') onAction({ type: 'resumePty', conversationId: snap.sessionId, cwd: snap.workspacePath || '' });
        else if (act === 'gotoWorkspace') onAction({ type: 'switchTab', tab: 'sessions' });
        else if (act === 'gotoChat') onAction({ type: 'switchTab', tab: 'board' });
        else if (act === 'gotoHierarchy') onAction({ type: 'switchTab', tab: 'hierarchy' });
        else if (act === 'gotoGraph') onAction({ type: 'switchTab', tab: 'graph' });
        else if (act === 'gotoTimeline') onAction({ type: 'switchTab', tab: 'timeline' });
        else if (act === 'openUsage') onAction({ type: 'openUsage' });
        else if (act === 'openNative') window.sidecar?.ui?.toggleConversation?.(snap.sessionId);
      });
    });
    container.querySelectorAll('[data-sv-drill]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        onAction({
          type: 'drillSubagent',
          id: btn.dataset.svDrill,
          parentId: snap.sessionId,
          parentTitle: snap.title,
        });
      });
    });
    container.querySelectorAll('[data-sv-session]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        onAction({ type: 'selectSession', id: btn.dataset.svSession });
      });
    });
    container.querySelectorAll('[data-sv-tool]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        onAction({ type: 'filterWorkspaceTool', tool: btn.dataset.svTool });
      });
    });
    container.querySelectorAll('[data-sv-art]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        onAction({ type: 'openArtifact', sessionId: snap.sessionId, name: btn.dataset.svArt });
      });
    });
    container.querySelectorAll('[data-sv-task]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        onAction({ type: 'openTaskLog', sessionId: snap.sessionId, name: btn.dataset.svTask });
      });
    });
  }

  function buildStepSparklineSvg(steps) {
    const timestamps = (steps || []).map((s) => Number(s.ts) || 0).filter((t) => t > 0);
    if (!timestamps.length) return '';
    const minT = Math.min(...timestamps);
    const maxT = Math.max(...timestamps);
    const span = Math.max(1000, maxT - minT);
    const bucketCount = 16;
    const raw = new Array(bucketCount).fill(0);
    for (const ts of timestamps) {
      const idx = Math.min(bucketCount - 1, Math.floor(((ts - minT) / span) * (bucketCount - 1)));
      raw[idx]++;
    }
    const buckets = raw.map((v, i) => {
      const a = raw[Math.max(0, i - 1)];
      const b = raw[Math.min(raw.length - 1, i + 1)];
      return (a + v * 2 + b) / 4;
    });
    const max = Math.max(1, ...buckets);
    const w = 480;
    const h = 64;
    const pts = buckets.map((v, i) => ({
      x: (i / Math.max(1, buckets.length - 1)) * w,
      y: h - 8 - (v / max) * (h - 16),
    }));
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
      `<linearGradient id="sv-spk-s" x1="0" y1="0" x2="1" y2="0">` +
      `<stop offset="0%" stop-color="#2dd4bf"/><stop offset="50%" stop-color="#38bdf8"/><stop offset="100%" stop-color="#a78bfa"/>` +
      `</linearGradient>` +
      `<linearGradient id="sv-spk-f" x1="0" y1="0" x2="1" y2="0">` +
      `<stop offset="0%" stop-color="#2dd4bf" stop-opacity="0.18"/><stop offset="55%" stop-color="#38bdf8" stop-opacity="0.22"/><stop offset="100%" stop-color="#a78bfa" stop-opacity="0.28"/>` +
      `</linearGradient>` +
      `</defs>` +
      `<path d="${area}" fill="url(#sv-spk-f)" style="mask-image:linear-gradient(to bottom,#000,transparent)"/>` +
      `<path d="${line}" fill="none" stroke="url(#sv-spk-s)" stroke-width="2.2" stroke-linecap="round"/>` +
      `</svg>`
    );
  }

  function buildProgressRingHtml(snap) {
    const cl = snap.checklist;
    const st = snap.stats || {};
    const size = 90;
    const r = 36;
    const circ = 2 * Math.PI * r;
    if (cl && cl.total > 0) {
      const pct = Math.round((cl.done / cl.total) * 100);
      const col = cl.failed > 0 ? '#ef4444' : cl.done === cl.total ? '#2dd4bf' : '#38bdf8';
      const offset = circ * (1 - pct / 100);
      return (
        `<div class="sv-ring-row">` +
        `<div class="ring-wrap" style="width:${size}px;height:${size}px">` +
        `<svg class="ring-svg" viewBox="0 0 ${size} ${size}">` +
        `<circle class="ring-bg" cx="45" cy="45" r="${r}" style="stroke-width:7.5"/>` +
        `<circle class="ring-fg" cx="45" cy="45" r="${r}" stroke="${col}" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}" style="stroke-width:7.5;filter:drop-shadow(0 0 7px ${col}66)"/>` +
        `</svg>` +
        `<span class="ring-label"><span>${pct}%</span><span class="ring-sub">${cl.done}/${cl.total}</span></span>` +
        `</div>` +
        `<div class="sv-ring-meta">` +
        `<div class="sv-ring-title">${esc(cl.currentTitle || (cl.done === cl.total ? 'All checklist steps complete' : 'Active checklist'))}</div>` +
        `<div class="muted" style="font-size:11px">${cl.inProgress > 0 ? `${cl.inProgress} in progress · ` : ''}${cl.done} done of ${cl.total}</div>` +
        `</div>` +
        `</div>`
      );
    }
    const cw = snap.contextWindow;
    const pct = cw ? cw.usedPct : Math.min(100, Math.round(((st.userTurns || 0) / Math.max(1, (st.userTurns || 0) + (st.plannerTurns || 0))) * 100));
    const col = cw ? (cw.usedPct >= 85 ? '#ef4444' : cw.usedPct >= 65 ? '#f59e0b' : '#38bdf8') : '#8b5cf6';
    const offset = circ * (1 - pct / 100);
    return (
      `<div class="sv-ring-row">` +
      `<div class="ring-wrap" style="width:${size}px;height:${size}px">` +
      `<svg class="ring-svg" viewBox="0 0 ${size} ${size}">` +
      `<circle class="ring-bg" cx="45" cy="45" r="${r}" style="stroke-width:7.5"/>` +
      `<circle class="ring-fg" cx="45" cy="45" r="${r}" stroke="${col}" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}" style="stroke-width:7.5;filter:drop-shadow(0 0 7px ${col}66)"/>` +
      `</svg>` +
      `<span class="ring-label"><span>${cw ? `${pct}%` : fmtNum(st.totalSteps || 0)}</span><span class="ring-sub">${cw ? 'ctx' : 'steps'}</span></span>` +
      `</div>` +
      `<div class="sv-ring-meta">` +
      `<div class="sv-ring-title">${cw ? `Context: ${esc(fmtK(cw.used))} / ${esc(fmtK(cw.limit))}` : esc(snap.title)}</div>` +
      `<div class="muted" style="font-size:11px">${fmtNum(st.userTurns || 0)} user · ${fmtNum(st.plannerTurns || 0)} model · ${fmtNum(st.toolCalls || 0)} tools</div>` +
      `</div>` +
      `</div>`
    );
  }

  function buildContextBarHtml(snap) {
    const cw = snap.contextWindow;
    if (!cw) return '';
    const instP = Math.min(100, (cw.instructions / cw.limit) * 100);
    const convP = Math.min(100 - instP, (cw.conversation / cw.limit) * 100);
    return (
      `<button type="button" class="ctx-inline-bar" data-sv-act="openUsage" title="Click for Context Window breakdown &amp; Model Usage quota">` +
      `<span class="ctx-inline-lbl">Context</span>` +
      `<div class="ctx-bar-track sm"><div class="ctx-seg-inst" style="width:${instP.toFixed(2)}%"></div><div class="ctx-seg-conv" style="width:${convP.toFixed(2)}%"></div></div>` +
      `<span class="ctx-inline-pct mono ${cw.usedPct >= 85 ? 'danger' : cw.usedPct >= 65 ? 'warn' : ''}">${cw.usedPct}%</span>` +
      `<span class="muted mono" style="font-size:10px">${esc(fmtK(cw.used))} / ${esc(fmtK(cw.limit))}</span>` +
      `</button>`
    );
  }

  function buildToolsBarsHtml(snap) {
    const list = snap.stats?.toolBreakdown || [];
    if (!list.length) return `<p class="muted" style="font-size:11.5px;margin:4px 0">No tool calls recorded yet.</p>`;
    const max = Math.max(1, ...list.map((t) => t.count));
    return (
      `<div class="sv-tool-bars">` +
      list.slice(0, 7).map((t) => {
        const pct = Math.max(4, Math.round((t.count / max) * 100));
        return (
          `<button type="button" class="sv-tool-bar-row" data-sv-tool="${esc(t.name)}" title="Filter Workspace by ${esc(t.name)}">` +
          `<span class="mono sv-tool-name">${esc(t.name)}</span>` +
          `<div class="sv-tool-bar-track"><div class="sv-tool-bar-fill" style="width:${pct}%"></div></div>` +
          `<span class="mono muted sv-tool-cnt">${t.count}</span>` +
          `</button>`
        );
      }).join('') +
      `</div>`
    );
  }

  function buildAgentsAndBtwCardBody(snap) {
    const subs = snap.subagents || [];
    const btws = snap.btwThreads || [];
    if (!subs.length && !btws.length) {
      return `<p class="muted" style="font-size:11.5px;margin:4px 0">No subagents or linked /btw threads for this conversation.</p>`;
    }
    const subRows = subs.slice(0, 8).map((s) => (
      `<button type="button" class="sv-agent-mini ${esc(s.status)}" data-sv-drill="${esc(s.id)}">` +
      `<span class="state-dot ${statusDotClass(s.status)}"></span>` +
      `<span class="sv-agent-mini-name">${esc(s.role || s.id.slice(0, 8))}</span>` +
      (s.checklist ? `<span class="badge checklist-pill mono" style="padding:0 5px;font-size:9px">${s.checklist.done}/${s.checklist.total}</span>` : '') +
      `<span class="muted mono" style="font-size:10px">${fmtNum(s.steps)}s</span>` +
      `</button>`
    )).join('');
    const btwRows = btws.slice(0, 6).map((b) => (
      `<button type="button" class="sv-agent-mini is-btw" data-sv-session="${esc(b.id)}">` +
      `<span class="badge btw" style="padding:0 4px;font-size:8.8px">BTW</span>` +
      `<span class="sv-agent-mini-name">${esc(b.title)}</span>` +
      `<span class="muted mono" style="font-size:10px">#${b.forkStepIndex}</span>` +
      `</button>`
    )).join('');
    return `<div class="sv-agent-mini-list">${subRows}${btwRows}</div>`;
  }

  function buildArtifactsTasksHtml(snap) {
    const arts = snap.artifacts || [];
    const tasks = snap.tasks || [];
    if (!arts.length && !tasks.length) return '';
    return (
      `<div class="sv-chips-stack">` +
      (arts.length
        ? `<div class="session-chips-row"><span class="session-row-label">Artifacts</span>` +
          arts.slice(0, 8).map((a) => `<button type="button" class="artifact-chip mono" data-sv-art="${esc(a.name)}" title="${esc(fmtBytes(a.size))}">${esc(a.name)}</button>`).join('') +
          `</div>`
        : '') +
      (tasks.length
        ? `<div class="session-chips-row"><span class="session-row-label">Tasks</span>` +
          tasks.slice(0, 6).map((t) => `<button type="button" class="task-chip mono" data-sv-task="${esc(t.name)}" title="${esc(fmtBytes(t.size))}">${esc(t.name)}</button>`).join('') +
          `</div>`
        : '') +
      `</div>`
    );
  }

  function buildRecentChatRowsHtml(steps, limit = 4) {
    const recent = (steps || []).filter(isChatStep).slice(-limit).reverse();
    if (!recent.length) return `<p class="muted" style="font-size:11.5px;margin:4px 0">No chat turns loaded yet.</p>`;
    return (
      `<div class="prism-feed-list">` +
      recent.map((st) => {
        const who = st.category === 'user' ? 'You' : st.category === 'error' ? 'Error' : (st.model || 'Assistant');
        const txt = stripSnippet(st.text || (st.toolCalls?.[0] ? `${st.toolCalls[0].name} ${st.toolCalls[0].summary || ''}` : st.thinkingTitle || ''), 175)
          || (Array.isArray(st.media) && st.media.length ? `📷 ${st.media.length} media` : '');
        const t = fmtClockOnly(st.ts) || '';
        return (
          `<button type="button" class="prism-feed-row" data-sv-act="gotoChat">` +
          `<span class="prism-feed-time">${esc(t)}</span>` +
          `<span class="muted">·</span>` +
          `<span class="badge step-cat-badge ${esc(st.category)}" style="height:17px;font-size:9.2px;padding:0 5px">${esc(who)}</span>` +
          `<span class="prism-feed-text">${esc(txt || '(step)')}</span>` +
          `<span class="seq-pill">#${st.index}</span>` +
          `</button>`
        );
      }).join('') +
      `</div>`
    );
  }

  // ---------------------------------------------------------------------------
  // 1. OVERVIEW (All 4 Themes)
  // ---------------------------------------------------------------------------

  function renderSessionOverview(container, onAction) {
    const snap = state.sessionSnap;
    if (!snap) {
      container.innerHTML = '';
      return;
    }
    if (snap.isPty) {
      container.innerHTML =
        buildSessionActionBar(snap) +
        `<div class="card" style="padding:18px;margin-bottom:12px">` +
        `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">` +
        `<span class="badge pty">PTY ${snap.ptyRunning ? 'Live' : 'Stopped'}</span>` +
        `<strong>${esc(snap.title)}</strong>` +
        `<span class="spacer"></span>` +
        `<button type="button" class="btn-ghost sm" data-sv-act="gotoWorkspace">Open Live Terminal →</button>` +
        `</div>` +
        `<p class="muted" style="font-size:12px;margin:0 0 8px">${esc(snap.workspacePath || 'Interactive agy ConPTY session')}</p>` +
        `<div class="mono" style="font-size:11.5px;padding:8px 10px;border-radius:8px;background:var(--ss-surface-2);border:1px solid var(--ss-border)">${esc(snap.activity || 'Interactive agy PTY ready')}</div>` +
        `</div>` +
        ((snap.btwThreads?.length || 0) > 0
          ? `<div class="card"><div class="card-head"><span class="card-title">Linked /btw Threads in ${esc(snap.projectName || 'Project')}</span></div>${buildAgentsAndBtwCardBody(snap)}</div>`
          : '');
      wireCommonHeaderActions(container, snap, onAction);
      return;
    }

    const prevInput = container.querySelector('#prism-sess-input');
    const prevDraft = prevInput ? prevInput.value : '';
    const prevFocused = Boolean(prevInput && document.activeElement === prevInput);
    const prevSelStart = prevFocused ? prevInput.selectionStart : null;
    const prevSelEnd = prevFocused ? prevInput.selectionEnd : null;

    const st = snap.stats || {};
    const toks = st.tokens || {};
    const headBar = buildSessionActionBar(snap);
    const clHtml = renderLiveChecklistCard(snap);
    const ringHtml = buildProgressRingHtml(snap);
    const ctxHtml = buildContextBarHtml(snap);
    const spkHtml = buildStepSparklineSvg(state.sessionAllSteps);
    const toolsHtml = buildToolsBarsHtml(snap);
    const agentsHtml = buildAgentsAndBtwCardBody(snap);
    const artTasksHtml = buildArtifactsTasksHtml(snap);
    const recentChatHtml = buildRecentChatRowsHtml(state.sessionAllSteps, state.theme === 'pulse' ? 6 : 4);

    if (state.theme === 'prism') {
      const placeholder = snap.source === 'cli'
        ? 'Send via agy CLI…'
        : state.runtimeInfo?.bridgeConnected
        ? 'Send to Desktop conversation…'
        : 'Message conversation (connect 🌐 Bridge or use agy PTY)…';

      container.innerHTML =
        headBar +
        `<div class="ov-bento">` +
        `<div class="ov-bento-row">` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title" style="font-size:14px">Progress &amp; Checklist</span>` +
        `<button type="button" class="btn-ghost sm" data-sv-act="gotoWorkspace">Full Trace</button></div>` +
        ringHtml +
        (clHtml ? `<div style="margin-top:8px">${clHtml}</div>` : '') +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title" style="font-size:14px">Live Pulse &amp; Context</span>` +
        `<span class="badge mono">${esc(st.latestModel || '—')}</span></div>` +
        `<div class="big-kpis">` +
        `<div class="big-kpi"><div class="val">${fmtNum(st.totalSteps || 0)}</div><div class="lbl">Steps</div></div>` +
        `<div class="big-kpi"><div class="val">${fmtNum(st.toolCalls || 0)}</div><div class="lbl">Tools</div></div>` +
        `<div class="big-kpi"><div class="val">${fmtNum(st.errorCount || 0)}</div><div class="lbl">Errors</div></div>` +
        `</div>` +
        (ctxHtml ? `<div style="margin:6px 0">${ctxHtml}</div>` : '') +
        (snap.status === 'working' && (snap.liveFocus?.text || snap.activity)
          ? `<div class="pulse-live-line"><span class="state-dot working"></span><span class="activity-shimmer">${esc(snap.liveFocus?.text || snap.activity)}</span></div>`
          : '') +
        spkHtml +
        `</div>` +
        `</div>` +
        `<div class="ov-bento-row">` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title" style="font-size:14px">Subagents &amp; /btw Threads</span>` +
        `<button type="button" class="btn-ghost sm" data-sv-act="gotoHierarchy">${(snap.subagents?.length || 0) + (snap.btwThreads?.length || 0)} linked</button></div>` +
        agentsHtml +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title" style="font-size:14px">Top Tools &amp; Artifacts</span>` +
        `<button type="button" class="btn-ghost sm" data-sv-act="gotoGraph">Graph</button></div>` +
        toolsHtml +
        artTasksHtml +
        `</div>` +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title" style="font-size:14px">Recent Chat &amp; Quick Dispatch</span>` +
        `<button type="button" class="btn-ghost sm" data-sv-act="gotoChat">Open Chat →</button></div>` +
        recentChatHtml +
        `<div class="inline-composer">` +
        `<input id="prism-sess-input" type="text" class="inline-composer-input" placeholder="${esc(placeholder)}">` +
        `<button type="button" id="prism-sess-send" class="inline-send-btn">Send</button>` +
        `</div>` +
        `</div>` +
        `</div>`;

      const pInput = container.querySelector('#prism-sess-input');
      const pSend = container.querySelector('#prism-sess-send');
      if (pInput && prevDraft) pInput.value = prevDraft;
      if (pInput && prevFocused) {
        pInput.focus();
        if (prevSelStart !== null && prevSelEnd !== null) {
          pInput.setSelectionRange(prevSelStart, prevSelEnd);
        }
      }
      const sendInline = () => {
        const val = (pInput?.value || '').trim();
        if (!val) return;
        onAction({ type: 'sendInlineSessionMessage', text: val, targetId: snap.sessionId });
        if (pInput) pInput.value = '';
      };
      pSend?.addEventListener('click', sendInline);
      pInput?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          sendInline();
        }
      });
    } else if (state.theme === 'aegis') {
      container.innerHTML =
        headBar +
        `<div class="ov-grid-aegis">` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Status &amp; Checklist</span><span class="badge mono">${fmtNum(st.totalSteps || 0)}s</span></div>` +
        ringHtml +
        (ctxHtml ? `<div style="margin:10px 0">${ctxHtml}</div>` : '') +
        clHtml +
        `<div style="margin-top:10px"><div class="card-title" style="font-size:11.5px;margin-bottom:6px">Subagents &amp; /btw</div>${agentsHtml}</div>` +
        `</div>` +
        `<div class="ov-stack">` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Step Telemetry</span><span class="badge mono">${fmtTokens(toks.total || 0)} tok</span></div>` +
        `<div class="session-kpis" style="margin:0 0 8px">` +
        `<div class="session-kpi"><div class="val mono">${fmtNum(st.totalSteps || 0)}</div><div class="lbl">Steps</div></div>` +
        `<div class="session-kpi"><div class="val mono">${fmtNum(st.toolCalls || 0)}</div><div class="lbl">Tools</div></div>` +
        `<div class="session-kpi ${st.errorCount > 0 ? 'has-error' : ''}"><div class="val mono">${fmtNum(st.errorCount || 0)}</div><div class="lbl">Errors</div></div>` +
        `<div class="session-kpi"><div class="val mono" style="font-size:12px">${esc(st.latestModel || '—')}</div><div class="lbl">Model</div></div>` +
        `</div>` +
        spkHtml +
        toolsHtml +
        artTasksHtml +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Recent Chat</span><button type="button" class="btn-ghost sm" data-sv-act="gotoChat">Full Chat</button></div>` +
        recentChatHtml +
        `</div>` +
        `</div>` +
        `</div>`;
    } else if (state.theme === 'pulse') {
      container.innerHTML =
        headBar +
        `<div class="ov-grid-pulse">` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Conversation Stream</span><button type="button" class="btn-ghost sm" data-sv-act="gotoChat">Open Chat</button></div>` +
        recentChatHtml +
        `</div>` +
        `<div class="ov-stack">` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Checklist &amp; Context</span><span class="badge mono">${esc(st.latestModel || '—')}</span></div>` +
        ringHtml +
        (ctxHtml ? `<div style="margin:8px 0">${ctxHtml}</div>` : '') +
        clHtml +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Subagents &amp; /btw</span><button type="button" class="btn-ghost sm" data-sv-act="gotoHierarchy">Hierarchy</button></div>` +
        agentsHtml +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Top Tools</span><button type="button" class="btn-ghost sm" data-sv-act="gotoGraph">Graph</button></div>` +
        toolsHtml +
        `</div>` +
        `</div>` +
        `</div>`;
    } else {
      container.innerHTML =
        headBar +
        `<div class="ov-grid-obsidian">` +
        `<div class="ov-stack">` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Progress &amp; Context</span><span class="badge mono">${esc(st.latestModel || '—')}</span></div>` +
        ringHtml +
        (ctxHtml ? `<div style="margin:10px 0">${ctxHtml}</div>` : '') +
        clHtml +
        spkHtml +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Subagents &amp; /btw</span><button type="button" class="btn-ghost sm" data-sv-act="gotoHierarchy">Hierarchy</button></div>` +
        agentsHtml +
        `</div>` +
        `</div>` +
        `<div class="ov-stack">` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Recent Chat</span><button type="button" class="btn-ghost sm" data-sv-act="gotoChat">All turns</button></div>` +
        recentChatHtml +
        `</div>` +
        `<div class="card">` +
        `<div class="card-head"><span class="card-title">Tools, Artifacts &amp; Tasks</span><button type="button" class="btn-ghost sm" data-sv-act="gotoWorkspace">Workspace</button></div>` +
        toolsHtml +
        artTasksHtml +
        `</div>` +
        `</div>` +
        `</div>`;
    }

    wireCommonHeaderActions(container, snap, onAction);
  }

  // ---------------------------------------------------------------------------
  // 2. HIERARCHY (Conversation -> Subagents & Linked /btw Tree)
  // ---------------------------------------------------------------------------

  function renderSessionHierarchy(container, onAction) {
    const snap = state.sessionSnap;
    if (!snap) { container.innerHTML = ''; return; }
    const st = snap.stats || {};
    const subs = (snap.subagents || []).filter((s) => {
      if (vState.hierStatus !== 'all' && s.status !== vState.hierStatus) return false;
      if (vState.hierSearch) {
        const q = vState.hierSearch.toLowerCase();
        if (!`${s.role} ${s.typeName || ''} ${s.activity || ''} ${s.id}`.toLowerCase().includes(q)) return false;
      }
      return true;
    });
    const btws = (snap.btwThreads || []).filter((b) => {
      if (vState.hierStatus !== 'all' && b.status !== vState.hierStatus) return false;
      if (vState.hierSearch) {
        const q = vState.hierSearch.toLowerCase();
        if (!`${b.title} ${b.activity || ''} ${b.id}`.toLowerCase().includes(q)) return false;
      }
      return true;
    });

    const totalLinked = (snap.subagents?.length || 0) + (snap.btwThreads?.length || 0);

    const subCards = subs.map((s) => (
      `<div class="sv-hier-node ${esc(s.status)}">` +
      `<div class="sv-hier-node-head">` +
      `<span class="state-dot ${statusDotClass(s.status)}"></span>` +
      `<strong>${esc(s.role || s.id.slice(0, 8))}</strong>` +
      `<span class="badge ${s.kind === 'swarm-worker' ? 'role' : ''}" style="font-size:9.5px">${s.kind === 'swarm-worker' ? 'worker' : 'subagent'}</span>` +
      (s.checklist ? `<span class="badge checklist-pill mono ${s.checklist.done === s.checklist.total ? 'done' : ''}" style="font-size:9.5px">${s.checklist.done}/${s.checklist.total}</span>` : '') +
      `<span class="spacer"></span>` +
      `<span class="muted mono" style="font-size:10.5px">${fmtNum(s.steps)} steps</span>` +
      `<button type="button" class="btn-ghost sm" data-sv-drill="${esc(s.id)}">Inspect →</button>` +
      `</div>` +
      (s.activity || s.focus || s.checklist?.currentTitle
        ? `<div class="sv-hier-node-act ${s.status === 'working' ? 'activity-shimmer' : 'muted'}">${esc(s.checklist?.currentTitle || s.focus || s.activity)}</div>`
        : '') +
      `</div>`
    )).join('');

    const btwCards = btws.map((b) => (
      `<div class="sv-hier-node is-btw ${esc(b.status)}">` +
      `<div class="sv-hier-node-head">` +
      `<span class="state-dot ${statusDotClass(b.status)}"></span>` +
      `<span class="badge btw" style="font-size:9.5px">BTW · #${b.forkStepIndex}</span>` +
      `<strong style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(b.title)}</strong>` +
      `<span class="spacer"></span>` +
      `<span class="muted mono" style="font-size:10.5px">${fmtNum(b.steps)}s</span>` +
      `<button type="button" class="btn-ghost sm" data-sv-session="${esc(b.id)}">Open →</button>` +
      `</div>` +
      (b.activity ? `<div class="sv-hier-node-act muted">${esc(b.activity)}</div>` : '') +
      `</div>`
    )).join('');

    const breakdownFallback = totalLinked === 0
      ? `<div class="card" style="margin-top:12px">` +
        `<div class="card-head"><span class="card-title">Execution Breakdown</span><span class="muted" style="font-size:11px">Single-agent conversation</span></div>` +
        `<div class="session-kpis" style="margin:0 0 10px">` +
        `<div class="session-kpi"><div class="val mono">${fmtNum(st.userTurns || 0)}</div><div class="lbl">User turns</div></div>` +
        `<div class="session-kpi"><div class="val mono">${fmtNum(st.plannerTurns || 0)}</div><div class="lbl">Model turns</div></div>` +
        `<div class="session-kpi"><div class="val mono">${fmtNum(st.toolCalls || 0)}</div><div class="lbl">Tool calls</div></div>` +
        `<div class="session-kpi"><div class="val mono">${fmtNum(st.checkpointCount || 0)}</div><div class="lbl">Checkpoints</div></div>` +
        `</div>` +
        buildToolsBarsHtml(snap) +
        buildArtifactsTasksHtml(snap) +
        `</div>`
      : '';

    const pendingAlreadyVisible = Boolean(
      snap.pendingQuestion && visible.some((st) => st.index === snap.pendingQuestion.stepIndex)
    );
    const pendingQHtml = snap.pendingQuestion && !pendingAlreadyVisible
      ? renderAskQuestionCard(snap.pendingQuestion, {
          sessionId: snap.sessionId,
          stepIndex: snap.pendingQuestion.stepIndex,
          isPending: true,
          isPty: Boolean(snap.isPty || snap.ptyId),
          scope: 'chat-hdr',
        })
      : '';

    container.innerHTML =
      buildSessionActionBar(snap) +
      pendingQHtml +
      `<div class="toolbar-row">` +
      `<div class="filter-group" style="flex:1">` +
      `<div class="search-box" style="max-width:280px;flex:1">` +
      `<svg class="icon-xs" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.2"/><path d="M10.4 10.4L13.5 13.5"/></svg>` +
      `<input id="sv-hier-search" type="search" placeholder="Filter subagents or /btw…" value="${esc(vState.hierSearch)}">` +
      `</div>` +
      `<div class="segmented" role="group" aria-label="Status filter">` +
      ['all', 'working', 'waiting', 'error'].map((k) => (
        `<button type="button" class="seg-btn ${vState.hierStatus === k ? 'active' : ''}" data-sv-hstat="${k}">${k === 'all' ? 'All' : k === 'working' ? 'Running' : k === 'waiting' ? 'Idle' : 'Error'}</button>`
      )).join('') +
      `</div>` +
      `</div>` +
      `<span class="muted mono" style="font-size:11px">${subs.length + btws.length}/${totalLinked} linked</span>` +
      `</div>` +
      `<div class="card sv-hier-root ${esc(snap.status)}">` +
      `<div class="sv-hier-node-head">` +
      `<span class="state-dot ${statusDotClass(snap.status)}"></span>` +
      `<strong style="font-size:13.5px">${esc(snap.title)}</strong>` +
      `<span class="badge role">Root</span>` +
      (st.latestModel ? `<span class="badge model">${esc(st.latestModel)}</span>` : '') +
      `<span class="spacer"></span>` +
      `<span class="muted mono" style="font-size:11px">${fmtNum(st.totalSteps || 0)} steps · ${fmtNum(st.toolCalls || 0)} tools</span>` +
      `<button type="button" class="btn-ghost sm" data-sv-act="gotoChat">Chat</button>` +
      `<button type="button" class="btn-ghost sm" data-sv-act="gotoWorkspace">Trace</button>` +
      `</div>` +
      (snap.checklist?.currentTitle || snap.liveFocus?.text || snap.activity
        ? `<div class="sv-hier-node-act ${snap.status === 'working' ? 'activity-shimmer' : 'muted'}">${esc(snap.checklist?.currentTitle || snap.liveFocus?.text || snap.activity)}</div>`
        : '') +
      `</div>` +
      (subCards ? `<div class="sv-hier-group-title">Subagents &amp; Workers (${subs.length})</div><div class="sv-hier-branches">${subCards}</div>` : '') +
      (btwCards ? `<div class="sv-hier-group-title">Linked /btw Side Questions (${btws.length})</div><div class="sv-hier-branches">${btwCards}</div>` : '') +
      breakdownFallback;

    wireCommonHeaderActions(container, snap, onAction);
    const searchEl = container.querySelector('#sv-hier-search');
    searchEl?.addEventListener('input', (e) => {
      const val = e.target.value;
      if (hierSearchTimer) clearTimeout(hierSearchTimer);
      hierSearchTimer = setTimeout(() => {
        vState.hierSearch = val;
        renderSessionHierarchy(container, onAction);
        const inp = container.querySelector('#sv-hier-search');
        if (inp) { inp.focus(); inp.setSelectionRange(val.length, val.length); }
      }, 160);
    });
    container.querySelectorAll('[data-sv-hstat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        vState.hierStatus = btn.dataset.svHstat;
        renderSessionHierarchy(container, onAction);
      });
    });
  }

  // ---------------------------------------------------------------------------
  // 3. CHAT (Clean User <-> Assistant feed rendered inside #panel-board)
  // ---------------------------------------------------------------------------

  function renderSessionChat(container, onAction) {
    const snap = state.sessionSnap;
    if (!snap) { container.innerHTML = ''; return; }
    if (snap.isPty) {
      container.innerHTML =
        buildSessionActionBar(snap) +
        `<div class="card" style="text-align:center;padding:30px 20px">` +
        `<span class="badge pty" style="margin-bottom:8px">PTY ${snap.ptyRunning ? 'Live' : 'Stopped'}</span>` +
        `<h3 style="margin:6px 0">Interactive agy Terminal Session</h3>` +
        `<p class="muted" style="margin:0 0 12px;font-size:12px">Type directly in the composer below (including <code>/btw</code>, <code>/plan</code>, <code>/compact</code>) or open the live terminal view in Workspace.</p>` +
        `<button type="button" class="send-btn" data-sv-act="gotoWorkspace" style="height:30px">Open Live Terminal →</button>` +
        `</div>`;
      wireCommonHeaderActions(container, snap, onAction);
      return;
    }

    const allChat = (state.sessionAllSteps || []).filter((st) => {
      if (!isChatStep(st)) return false;
      if (!vState.chatSearch) return true;
      const q = vState.chatSearch.toLowerCase();
      const toolsStr = (st.toolCalls || []).map((tc) => `${tc.name} ${tc.summary || ''}`).join(' ');
      return `${st.text || ''} ${st.thinking || ''} ${toolsStr} #${st.index}`.toLowerCase().includes(q);
    });
    const ordered = vState.chatNewestFirst ? [...allChat].reverse() : allChat;
    const visible = ordered.slice(0, vState.chatLimit);
    const hiddenCount = Math.max(0, ordered.length - visible.length);

    const cardsHtml = visible.map((st) => {
      const key = `${snap.sessionId}:${st.index}:${st.type}`;
      const isUser = st.category === 'user';
      const isErr = st.category === 'error';
      const expanded = vState.expandedChatKeys.has(key);
      const longTxt = (st.text || '').length > 900;
      const toolCalls = Array.isArray(st.toolCalls) ? st.toolCalls : [];
      const askCards = toolCalls.filter((tc) => Array.isArray(tc.questions) && tc.questions.length);
      const regularCalls = toolCalls.filter((tc) => !(Array.isArray(tc.questions) && tc.questions.length));

      const toolPillsHtml = regularCalls.length
        ? `<div class="step-tool-calls">` +
          regularCalls.map((tc) => (
            Array.isArray(tc.checklist) && tc.checklist.length
              ? `<details class="step-checklist-details">` +
                `<summary class="tool-call-badge mono"><strong>${esc(tc.name)}</strong><span class="tc-sum">${esc(tc.summary || '')}</span></summary>` +
                renderChecklistItemsHtml(tc.checklist, false) +
                `</details>`
              : `<button type="button" class="tool-call-badge mono sv-tool-pill" data-sv-tool="${esc(tc.name)}" title="Filter Workspace by ${esc(tc.name)}">` +
                `<strong>${esc(tc.name)}</strong>` +
                (tc.summary ? `<span class="tc-sum">${esc(tc.summary)}</span>` : '') +
                `</button>`
          )).join('') +
          `</div>`
        : '';

      const askCardsHtml = askCards.map((tc) => {
        const isStepPending = Boolean(
          !tc.answered &&
          !tc.canceled &&
          snap.pendingQuestion?.stepIndex === st.index
        );
        return renderAskQuestionCard(tc, {
          sessionId: snap.sessionId,
          stepIndex: st.index,
          isPending: isStepPending,
          isPty: Boolean(snap.isPty || snap.ptyId),
          scope: 'chat',
        });
      }).join('');
      const mediaHtml = renderStepMediaHtml(st.media);

      const thinkHtml = vState.chatShowThinking && st.thinking
        ? `<details class="step-thinking"><summary>${esc(st.thinkingTitle || 'Thinking')}</summary><pre class="step-think-pre">${esc(st.thinking)}</pre></details>`
        : '';

      const bodyHtml = st.text
        ? renderMarkdown(st.text, { cacheKey: `chat:${snap.sessionId}:${st.index}:${st.text.length}` })
        : '';

      const badgeLabel = isUser
        ? 'You'
        : isErr
        ? 'Error'
        : st.category === 'tool'
        ? (st.toolName || 'Tool')
        : 'Assistant';

      return (
        `<article class="sv-chat-card ${isUser ? 'is-user' : isErr ? 'is-err' : 'is-model'}">` +
        `<div class="step-head">` +
        `<span class="badge step-cat-badge ${esc(st.category)}">${esc(badgeLabel)}</span>` +
        (st.model ? `<span class="badge model">${esc(st.model)}</span>` : '') +
        `<span class="step-index mono">#${st.index}</span>` +
        `<span class="spacer"></span>` +
        (st.tokens ? `<span class="muted mono" style="font-size:10px">${fmtTokens(st.tokens.input)}+${fmtTokens(st.tokens.output)}</span>` : '') +
        (st.ts ? `<span class="muted mono" style="font-size:10px" title="${esc(fmtFull(st.ts))}">${esc(fmtClockOnly(st.ts))}</span>` : '') +
        `</div>` +
        thinkHtml +
        (bodyHtml ? `<div class="sv-chat-body ${longTxt && !expanded ? 'collapsed' : ''}">${bodyHtml}</div>` : '') +
        (longTxt ? `<button type="button" class="show-more-btn" data-sv-chat-exp="${esc(key)}">${expanded ? 'Show less' : 'Show more'}</button>` : '') +
        mediaHtml +
        askCardsHtml +
        toolPillsHtml +
        `</article>`
      );
    }).join('');

    const earlierBtn = state.sessionOffset > 0
      ? `<button type="button" class="btn-ghost load-earlier-btn" id="sv-chat-earlier">Load earlier transcript (${state.sessionOffset} older steps)</button>`
      : '';
    const moreBtn = hiddenCount > 0
      ? `<button type="button" class="btn-ghost load-earlier-btn" id="sv-chat-more">Show ${Math.min(60, hiddenCount)} more turns (${hiddenCount} remaining)</button>`
      : '';

    const pendingAlreadyVisible = Boolean(
      snap.pendingQuestion && visible.some((st) => st.index === snap.pendingQuestion.stepIndex)
    );
    const pendingQHtml = snap.pendingQuestion && !pendingAlreadyVisible
      ? renderAskQuestionCard(snap.pendingQuestion, {
          sessionId: snap.sessionId,
          stepIndex: snap.pendingQuestion.stepIndex,
          isPending: true,
          isPty: Boolean(snap.isPty || snap.ptyId),
          scope: 'chat-hdr',
        })
      : '';

    container.innerHTML =
      buildSessionActionBar(snap) +
      pendingQHtml +
      `<div class="toolbar-row">` +
      `<div class="filter-group" style="flex:1">` +
      `<div class="search-box" style="max-width:320px;flex:1">` +
      `<svg class="icon-xs" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.2"/><path d="M10.4 10.4L13.5 13.5"/></svg>` +
      `<input id="sv-chat-search" type="search" placeholder="Search chat messages or tools…" value="${esc(vState.chatSearch)}">` +
      `</div>` +
      `</div>` +
      `<div class="filter-group">` +
      `<button type="button" class="btn-ghost sm ${vState.chatShowThinking ? 'active' : ''}" id="sv-chat-think">Thinking</button>` +
      `<button type="button" class="btn-ghost sm" id="sv-chat-order">${vState.chatNewestFirst ? 'Newest ↓' : 'Oldest ↑'}</button>` +
      `<span class="muted mono" style="font-size:11px">${allChat.length} turns</span>` +
      `</div>` +
      `</div>` +
      (vState.chatNewestFirst ? '' : earlierBtn) +
      `<div class="sv-chat-list">${cardsHtml || `<div class="card muted" style="text-align:center;padding:26px">No chat turns match current filter.</div>`}</div>` +
      moreBtn +
      (vState.chatNewestFirst ? earlierBtn : '');

    wireCommonHeaderActions(container, snap, onAction);
    const searchEl = container.querySelector('#sv-chat-search');
    searchEl?.addEventListener('input', (e) => {
      const val = e.target.value;
      if (chatSearchTimer) clearTimeout(chatSearchTimer);
      chatSearchTimer = setTimeout(() => {
        vState.chatSearch = val;
        vState.chatLimit = 60;
        renderSessionChat(container, onAction);
        const inp = container.querySelector('#sv-chat-search');
        if (inp) { inp.focus(); inp.setSelectionRange(val.length, val.length); }
      }, 150);
    });
    container.querySelector('#sv-chat-think')?.addEventListener('click', () => {
      vState.chatShowThinking = !vState.chatShowThinking;
      renderSessionChat(container, onAction);
    });
    container.querySelector('#sv-chat-order')?.addEventListener('click', () => {
      vState.chatNewestFirst = !vState.chatNewestFirst;
      renderSessionChat(container, onAction);
    });
    container.querySelectorAll('[data-sv-chat-exp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.svChatExp;
        if (vState.expandedChatKeys.has(k)) vState.expandedChatKeys.delete(k);
        else vState.expandedChatKeys.add(k);
        renderSessionChat(container, onAction);
      });
    });
    container.querySelector('#sv-chat-more')?.addEventListener('click', () => {
      vState.chatLimit += 60;
      renderSessionChat(container, onAction);
    });
    container.querySelector('#sv-chat-earlier')?.addEventListener('click', async () => {
      await loadEarlierSessionSteps();
      renderSessionChat(container, onAction);
    });
    container.querySelectorAll('[data-media-url]').forEach((btn) => {
      btn.addEventListener('click', () => {
        onAction({ type: 'openMediaPreview', url: btn.dataset.mediaUrl, name: btn.dataset.mediaName || 'media' });
      });
    });
    wireAskQuestionEvents(container, snap, onAction);
  }

  // ---------------------------------------------------------------------------
  // 4. GRAPH (Interactive SVG: Root <-> Subagents / BTW / Top Tools)
  // ---------------------------------------------------------------------------

  function renderSessionGraph(container, onAction) {
    const snap = state.sessionSnap;
    if (!snap) { container.innerHTML = ''; return; }
    const st = snap.stats || {};
    const subs = (snap.subagents || []).slice(0, 10);
    const btws = (snap.btwThreads || []).slice(0, 6);
    const tools = (st.toolBreakdown || []).slice(0, 8);

    const nodes = [];
    const showAgents = vState.graphMode !== 'tools';
    const showTools = vState.graphMode !== 'agents';

    const cx = 410;
    const cy = 220;

    if (showAgents) {
      subs.forEach((s) => nodes.push({
        id: `sub:${s.id}`,
        kind: 'subagent',
        rawId: s.id,
        label: s.role || s.id.slice(0, 8),
        sub: `${s.steps}s · ${statusLabel(s.status)}`,
        status: s.status,
        activity: s.activity || s.focus || '',
        color: s.status === 'working' ? '#2dd4bf' : s.status === 'error' ? '#ef4444' : '#38bdf8',
        r: s.status === 'working' ? 18 : 14,
      }));
      btws.forEach((b) => nodes.push({
        id: `btw:${b.id}`,
        kind: 'btw',
        rawId: b.id,
        label: `BTW · ${b.title.slice(0, 16)}`,
        sub: `Fork #${b.forkStepIndex} · ${b.steps}s`,
        status: b.status,
        activity: b.activity || '',
        color: '#a78bfa',
        r: 15,
      }));
    }
    if (showTools) {
      const maxC = Math.max(1, ...tools.map((t) => t.count));
      tools.forEach((t) => nodes.push({
        id: `tool:${t.name}`,
        kind: 'tool',
        rawId: t.name,
        label: t.name,
        sub: `${t.count} calls`,
        count: t.count,
        status: 'tool',
        activity: `Invoked ${t.count} times in this conversation`,
        color: '#818cf8',
        r: Math.round(13 + (t.count / maxC) * 11),
      }));
    }

    // Position agents on left hemisphere & tools on right hemisphere (or full ring in single mode)
    const leftNodes = nodes.filter((n) => n.kind !== 'tool');
    const rightNodes = nodes.filter((n) => n.kind === 'tool');

    const placeArc = (arr, startDeg, endDeg, rx, ry) => {
      if (!arr.length) return;
      arr.forEach((n, i) => {
        const frac = arr.length === 1 ? 0.5 : i / (arr.length - 1);
        const rad = ((startDeg + (endDeg - startDeg) * frac) * Math.PI) / 180;
        n.x = cx + Math.cos(rad) * rx;
        n.y = cy + Math.sin(rad) * ry;
      });
    };

    if (vState.graphMode === 'agents') {
      placeArc(leftNodes, -155, 155, 235, 166);
    } else if (vState.graphMode === 'tools') {
      placeArc(rightNodes, -155, 155, 235, 162);
    } else {
      placeArc(leftNodes, 108, 252, 265, 174);
      placeArc(rightNodes, -68, 68, 265, 166);
    }

    const selNode = nodes.find((n) => n.id === vState.graphSelectedId) || nodes[0] || null;
    if (selNode) vState.graphSelectedId = selNode.id;

    const edgesSvg = nodes.map((n) => {
      const mx = (cx + n.x) / 2;
      const my = (cy + n.y) / 2 - (n.y < cy ? 14 : -14);
      const isActive = n.status === 'working';
      const isSel = selNode && selNode.id === n.id;
      return (
        `<path class="sv-graph-edge ${isActive ? 'active' : ''} ${isSel ? 'selected' : ''}" ` +
        `d="M${cx},${cy} Q${mx.toFixed(1)},${my.toFixed(1)} ${n.x.toFixed(1)},${n.y.toFixed(1)}" ` +
        `stroke="${isActive ? '#2dd4bf' : isSel ? n.color : 'rgba(148,163,184,0.34)'}" ` +
        `stroke-width="${isActive ? 2.4 : isSel ? 2.2 : 1.4}" fill="none"/>`
      );
    }).join('');

    const nodesSvg = nodes.map((n) => {
      const isSel = selNode && selNode.id === n.id;
      const shortLbl = n.label.length > 18 ? `${n.label.slice(0, 17)}…` : n.label;
      const anchor = n.x < cx - 30 ? 'end' : n.x > cx + 30 ? 'start' : 'middle';
      const lx = n.x < cx - 30 ? n.x - n.r - 8 : n.x > cx + 30 ? n.x + n.r + 8 : n.x;
      const ly = n.x < cx - 30 || n.x > cx + 30 ? n.y + 4 : n.y + n.r + 15;
      return (
        `<g class="sv-graph-node ${isSel ? 'selected' : ''}" data-sv-gnode="${esc(n.id)}" style="cursor:pointer">` +
        (n.status === 'working'
          ? `<circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="${n.r + 6}" fill="none" stroke="#2dd4bf" stroke-width="1.5" opacity="0.55" class="sv-pulse-ring"/>`
          : '') +
        `<circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="${n.r}" fill="var(--ss-surface-2)" stroke="${n.color}" stroke-width="${isSel ? 2.8 : 2}"/>` +
        `<text x="${n.x.toFixed(1)}" y="${(n.y + 3.5).toFixed(1)}" text-anchor="middle" fill="var(--ss-text)" font-size="9.5" font-family="var(--ss-font-mono)">` +
        `${n.kind === 'tool' ? n.count : n.kind === 'btw' ? 'BTW' : 'SUB'}</text>` +
        `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" fill="var(--ss-text-2)" font-size="11" font-weight="500">${esc(shortLbl)}</text>` +
        `</g>`
      );
    }).join('');

    const hubCol = snap.status === 'working' ? '#2dd4bf' : snap.status === 'error' ? '#ef4444' : '#38bdf8';
    const detailHtml = selNode
      ? `<div class="card sv-graph-detail">` +
        `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">` +
        `<span class="badge ${selNode.kind === 'btw' ? 'btw' : 'role'}">${esc(selNode.kind.toUpperCase())}</span>` +
        `<strong>${esc(selNode.label)}</strong>` +
        `<span class="muted mono" style="font-size:11px">${esc(selNode.sub)}</span>` +
        `<span class="spacer"></span>` +
        (selNode.kind === 'subagent'
          ? `<button type="button" class="btn-ghost sm" data-sv-drill="${esc(selNode.rawId)}">Inspect Subagent →</button>`
          : selNode.kind === 'btw'
          ? `<button type="button" class="btn-ghost sm" data-sv-session="${esc(selNode.rawId)}">Open BTW →</button>`
          : `<button type="button" class="btn-ghost sm" data-sv-tool="${esc(selNode.rawId)}">Filter Tool in Workspace →</button>`) +
        `</div>` +
        (selNode.activity ? `<div class="muted" style="font-size:11.5px;margin-top:6px">${esc(selNode.activity)}</div>` : '') +
        `</div>`
      : '';

    const pendingAlreadyVisible = Boolean(
      snap.pendingQuestion && visible.some((st) => st.index === snap.pendingQuestion.stepIndex)
    );
    const pendingQHtml = snap.pendingQuestion && !pendingAlreadyVisible
      ? renderAskQuestionCard(snap.pendingQuestion, {
          sessionId: snap.sessionId,
          stepIndex: snap.pendingQuestion.stepIndex,
          isPending: true,
          isPty: Boolean(snap.isPty || snap.ptyId),
          scope: 'chat-hdr',
        })
      : '';

    container.innerHTML =
      buildSessionActionBar(snap) +
      pendingQHtml +
      `<div class="toolbar-row">` +
      `<div class="segmented" role="group" aria-label="Graph mode">` +
      `<button type="button" class="seg-btn ${vState.graphMode === 'all' ? 'active' : ''}" data-sv-gmode="all">All</button>` +
      `<button type="button" class="seg-btn ${vState.graphMode === 'agents' ? 'active' : ''}" data-sv-gmode="agents">Agents &amp; BTW</button>` +
      `<button type="button" class="seg-btn ${vState.graphMode === 'tools' ? 'active' : ''}" data-sv-gmode="tools">Tools</button>` +
      `</div>` +
      `<span class="muted mono" style="font-size:11px">${subs.length} subagents · ${btws.length} /btw · ${tools.length} tools</span>` +
      `</div>` +
      `<div class="card sv-graph-wrap">` +
      (nodes.length
        ? `<svg class="sv-graph-svg" viewBox="0 0 820 440" preserveAspectRatio="xMidYMid meet">` +
          edgesSvg +
          nodesSvg +
          `<g class="sv-graph-hub">` +
          (snap.status === 'working' ? `<circle cx="${cx}" cy="${cy}" r="42" fill="none" stroke="${hubCol}" stroke-width="1.6" opacity="0.45" class="sv-pulse-ring"/>` : '') +
          `<circle cx="${cx}" cy="${cy}" r="34" fill="var(--ss-surface)" stroke="${hubCol}" stroke-width="2.6"/>` +
          `<text x="${cx}" y="${cy - 2}" text-anchor="middle" fill="var(--ss-text)" font-size="11.5" font-weight="600">${esc(snap.isBtw ? 'BTW' : 'ROOT')}</text>` +
          `<text x="${cx}" y="${cy + 13}" text-anchor="middle" fill="var(--ss-text-muted)" font-size="10" font-family="var(--ss-font-mono)">${fmtNum(st.totalSteps || 0)}s</text>` +
          `</g>` +
          `</svg>`
        : `<p class="muted" style="text-align:center;padding:48px 0">No subagents, /btw threads, or tools to graph yet.</p>`) +
      `</div>` +
      detailHtml;

    wireCommonHeaderActions(container, snap, onAction);
    container.querySelectorAll('[data-sv-gmode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        vState.graphMode = btn.dataset.svGmode;
        renderSessionGraph(container, onAction);
      });
    });
    container.querySelectorAll('[data-sv-gnode]').forEach((g) => {
      g.addEventListener('click', () => {
        vState.graphSelectedId = g.dataset.svGnode;
        renderSessionGraph(container, onAction);
      });
    });
  }

  // ---------------------------------------------------------------------------
  // 5. TIMELINE (Main Lane + Subagent / BTW Swimlane Spans + Step Inspector)
  // ---------------------------------------------------------------------------

  function renderSessionTimeline(container, onAction) {
    const snap = state.sessionSnap;
    if (!snap) { container.innerHTML = ''; return; }
    const steps = (state.sessionAllSteps || []).filter((s) => Number(s.ts) > 0);
    const subs = snap.subagents || [];
    const btws = snap.btwThreads || [];

    const allTs = steps.map((s) => s.ts);
    subs.forEach((s) => { if (s.spawnedAt > 0) allTs.push(s.spawnedAt); if (s.updatedAt > 0) allTs.push(s.updatedAt); });
    btws.forEach((b) => { if (b.updatedAt > 0) allTs.push(b.updatedAt); });

    if (!allTs.length) {
      container.innerHTML = buildSessionActionBar(snap) + `<div class="card muted" style="text-align:center;padding:30px">No timestamped steps available for timeline.</div>`;
      wireCommonHeaderActions(container, snap, onAction);
      return;
    }

    const minTs = Math.min(...allTs);
    const maxTs = Math.max(minTs + 1000, ...allTs);
    const span = maxTs - minTs;
    const pctOf = (ts) => Math.max(0.5, Math.min(99.5, ((ts - minTs) / span) * 100));

    const sampled = steps.length > 90
      ? steps.filter((s, i) => s.category === 'user' || s.category === 'error' || s.category === 'checkpoint' || i % Math.ceil(steps.length / 70) === 0)
      : steps;

    const selStep = sampled.find((s) => s.index === vState.tlSelectedIdx) || sampled[sampled.length - 1] || null;

    const mainMarkersHtml = sampled.map((s) => {
      const left = pctOf(s.ts).toFixed(2);
      const isSel = selStep && selStep.index === s.index;
      return `<button type="button" class="sv-tl-marker cat-${esc(s.category)} ${isSel ? 'selected' : ''}" style="left:${left}%" data-sv-tl="${s.index}" title="#${s.index} ${esc(s.toolName || s.category)} · ${esc(fmtClockOnly(s.ts))}"></button>`;
    }).join('');

    const subLanesHtml = subs.slice(0, 10).map((s) => {
      const a = s.spawnedAt > 0 ? pctOf(s.spawnedAt) : 10;
      const b = s.updatedAt > 0 ? pctOf(s.updatedAt) : Math.min(99, a + 10);
      const left = Math.min(a, b);
      const width = Math.max(3, Math.abs(b - a));
      return (
        `<div class="sv-tl-lane">` +
        `<button type="button" class="sv-tl-label" data-sv-drill="${esc(s.id)}" title="${esc(s.role)}">` +
        `<span class="state-dot ${statusDotClass(s.status)}"></span><span>${esc(s.role || s.id.slice(0, 8))}</span>` +
        `</button>` +
        `<div class="sv-tl-track">` +
        `<button type="button" class="sv-tl-span ${esc(s.status)}" style="left:${left.toFixed(1)}%;width:${width.toFixed(1)}%" data-sv-drill="${esc(s.id)}" title="${esc(s.role)} · ${fmtNum(s.steps)} steps">${fmtNum(s.steps)}s</button>` +
        `</div>` +
        `</div>`
      );
    }).join('');

    const btwLanesHtml = btws.slice(0, 5).map((b) => {
      const left = b.updatedAt > 0 ? Math.max(2, pctOf(b.updatedAt) - 5) : 50;
      return (
        `<div class="sv-tl-lane">` +
        `<button type="button" class="sv-tl-label" data-sv-session="${esc(b.id)}" title="${esc(b.title)}">` +
        `<span class="badge btw" style="padding:0 4px;font-size:8.5px">BTW</span><span>${esc(b.title.slice(0, 18))}</span>` +
        `</button>` +
        `<div class="sv-tl-track">` +
        `<button type="button" class="sv-tl-span is-btw" style="left:${left.toFixed(1)}%;width:6%" data-sv-session="${esc(b.id)}" title="BTW forked at #${b.forkStepIndex}">#${b.forkStepIndex}</button>` +
        `</div>` +
        `</div>`
      );
    }).join('');

    const detailHtml = selStep
      ? `<div class="card sv-tl-detail">` +
        `<div class="step-head">` +
        `<span class="step-index mono">#${selStep.index}</span>` +
        `<span class="badge step-cat-badge ${esc(selStep.category)}">${esc(selStep.toolName || selStep.category)}</span>` +
        (selStep.toolSummary ? `<span class="step-tool-sum">${esc(selStep.toolSummary)}</span>` : '') +
        `<span class="spacer"></span>` +
        `<span class="muted mono" style="font-size:10.5px">${esc(fmtFull(selStep.ts))}</span>` +
        `<button type="button" class="btn-ghost sm" data-sv-act="gotoWorkspace">Open in Workspace →</button>` +
        `</div>` +
        `<div class="sv-tl-excerpt muted">${esc(stripSnippet(selStep.text || selStep.error || selStep.thinkingTitle || '(step)', 380))}</div>` +
        `</div>`
      : '';

    const pendingAlreadyVisible = Boolean(
      snap.pendingQuestion && visible.some((st) => st.index === snap.pendingQuestion.stepIndex)
    );
    const pendingQHtml = snap.pendingQuestion && !pendingAlreadyVisible
      ? renderAskQuestionCard(snap.pendingQuestion, {
          sessionId: snap.sessionId,
          stepIndex: snap.pendingQuestion.stepIndex,
          isPending: true,
          isPty: Boolean(snap.isPty || snap.ptyId),
          scope: 'chat-hdr',
        })
      : '';

    container.innerHTML =
      buildSessionActionBar(snap) +
      pendingQHtml +
      `<div class="toolbar-row">` +
      `<div class="sv-tl-legend">` +
      `<span><i class="lg-dot user"></i>User</span>` +
      `<span><i class="lg-dot model"></i>Model</span>` +
      `<span><i class="lg-dot tool"></i>Tool</span>` +
      `<span><i class="lg-dot error"></i>Error</span>` +
      `<span><i class="lg-dot checkpoint"></i>Checkpoint</span>` +
      `</div>` +
      `<span class="muted mono" style="font-size:11px">Elapsed ${esc(fmtDuration(span) || '<1s')} · ${steps.length} timed steps</span>` +
      `</div>` +
      `<div class="card sv-tl-wrap">` +
      `<div class="sv-tl-axis muted mono"><span>${esc(fmtClockOnly(minTs))}</span><span>${esc(fmtRel(maxTs))}</span><span>${esc(fmtClockOnly(maxTs))}</span></div>` +
      `<div class="sv-tl-lane main">` +
      `<div class="sv-tl-label"><span class="state-dot ${statusDotClass(snap.status)}"></span><strong>Conversation</strong></div>` +
      `<div class="sv-tl-track">${mainMarkersHtml}</div>` +
      `</div>` +
      subLanesHtml +
      btwLanesHtml +
      `</div>` +
      detailHtml;

    wireCommonHeaderActions(container, snap, onAction);
    container.querySelectorAll('[data-sv-tl]').forEach((btn) => {
      btn.addEventListener('click', () => {
        vState.tlSelectedIdx = Number(btn.dataset.svTl);
        renderSessionTimeline(container, onAction);
      });
    });
  }

  Object.assign(SS, {
    renderSessionOverview,
    renderSessionHierarchy,
    renderSessionChat,
    renderSessionGraph,
    renderSessionTimeline,
  });
})();
