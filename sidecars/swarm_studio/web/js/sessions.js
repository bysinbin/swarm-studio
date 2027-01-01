/**
 * Normal Conversations & Live Step Tracker view (`Steps` tab).
 *
 * Features:
 * - Stable 2-column layout (conversation list + step-by-step inspector)
 * - Debounced search on both lists (never loses input focus during polling)
 * - Live KPIs (steps, tool calls, errors, token usage, model)
 * - Tool breakdown chips (click to filter steps)
 * - Spawned subagents drill-down with `<- Back` breadcrumb stack
 * - Artifacts strip
 * - Windowed step cards with paired tool calls, collapsible thinking blocks,
 *   exit code pills, in-place Show more/less, and event delegation
 * - Graceful notice when an older sidecar backend lacks `/api/sessions`
 */
(() => {
  const SS = window.SwarmStudio;
  const {
    apiGet,
    esc,
    fmtClockOnly,
    fmtDuration,
    fmtFull,
    fmtNum,
    fmtRel,
    fmtTokens,
    rebuildAllSessionSteps,
    renderMarkdown,
    setSessionsGroupByProject,
    state,
  } = SS;

  const FOLDER_ICON = `<svg class="icon-xs" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4.2a1.2 1.2 0 0 1 1.2-1.2h3.1l1.4 1.6h5.1A1.2 1.2 0 0 1 14 5.8v6A1.2 1.2 0 0 1 12.8 13H3.2A1.2 1.2 0 0 1 2 11.8Z"/></svg>`;
  const TRASH_ICON = `<svg class="icon-xs" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4.5 4.5l.6 8.5a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.5"/></svg>`;
  const RESTORE_ICON = `<svg class="icon-xs" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 7.5A4.8 4.8 0 1 1 5 11.8M3.2 4v3.5h3.5"/></svg>`;

  let pendingPermDeleteId = '';
  let pendingPermDeleteTimer = null;
  let pendingEmptyTrashArmed = false;
  let pendingEmptyTrashTimer = null;

  function armPermDelete(id, rerender) {
    if (pendingPermDeleteTimer) clearTimeout(pendingPermDeleteTimer);
    pendingPermDeleteId = id;
    rerender();
    pendingPermDeleteTimer = setTimeout(() => {
      pendingPermDeleteId = '';
      pendingPermDeleteTimer = null;
      rerender();
    }, 4000);
  }

  function clearPermDeleteArm() {
    if (pendingPermDeleteTimer) clearTimeout(pendingPermDeleteTimer);
    pendingPermDeleteTimer = null;
    pendingPermDeleteId = '';
  }

  function armEmptyTrash(rerender) {
    if (pendingEmptyTrashTimer) clearTimeout(pendingEmptyTrashTimer);
    pendingEmptyTrashArmed = true;
    rerender();
    pendingEmptyTrashTimer = setTimeout(() => {
      pendingEmptyTrashArmed = false;
      pendingEmptyTrashTimer = null;
      rerender();
    }, 4000);
  }

  function clearEmptyTrashArm() {
    if (pendingEmptyTrashTimer) clearTimeout(pendingEmptyTrashTimer);
    pendingEmptyTrashTimer = null;
    pendingEmptyTrashArmed = false;
  }

  let listSearchTimer = null;
  let stepSearchTimer = null;
  let loadingEarlierSteps = false;
  let headerDisclosureConvId = '';
  let headerThinkingOpen = false;
  let headerHistoryOpen = false;
  let lastSimpleScrollConvId = '';
  let lastSimpleEntryCount = 0;

  function isSimpleMode() {
    return state.viewMode === 'simple';
  }

  // Embedded inline live agy PTY output streaming state
  let inlinePtyId = '';
  let inlinePtyTimer = null;
  let inlinePtySeqMap = new Map();
  let inlinePtyBufMap = new Map();

  function stopInlinePtyPoll() {
    if (inlinePtyTimer) {
      clearInterval(inlinePtyTimer);
      inlinePtyTimer = null;
    }
  }

  async function pollInlinePtyNow() {
    if (!inlinePtyId || !state.runtimeInfo?.agyPty) return;
    const outEl = document.getElementById('inline-pty-out');
    if (!outEl) {
      stopInlinePtyPoll();
      return;
    }
    const targetId = inlinePtyId;
    const since = inlinePtySeqMap.get(targetId) || 0;
    try {
      const res = await apiGet(`/api/agy/output?id=${encodeURIComponent(targetId)}&since=${since}`);
      if (targetId !== inlinePtyId) return;
      if (Array.isArray(res?.chunks) && res.chunks.length) {
        const merged = ((inlinePtyBufMap.get(targetId) || '') + res.chunks.join('')).slice(-180000);
        inlinePtyBufMap.set(targetId, merged);
        inlinePtySeqMap.set(targetId, Number(res.seq) || since);
        const curEl = document.getElementById('inline-pty-out');
        if (curEl) {
          const nearBottom = curEl.scrollHeight - curEl.scrollTop - curEl.clientHeight < 90;
          curEl.innerHTML = typeof SS.ansiToHtml === 'function' ? SS.ansiToHtml(merged) : esc(merged);
          if (nearBottom) curEl.scrollTop = curEl.scrollHeight;
        }
      }
      const badge = document.getElementById('inline-pty-status');
      if (badge && typeof res?.running === 'boolean') {
        badge.textContent = res.running ? 'PTY Live' : 'Stopped';
        badge.className = `badge ${res.running ? 'done' : ''}`;
      }
    } catch (err) {
      if (String(err?.message || '').includes('HTTP 404')) {
        stopInlinePtyPoll();
      }
    }
  }

  function ensureInlinePtyPoll(ptyId) {
    if (!ptyId) {
      inlinePtyId = '';
      stopInlinePtyPoll();
      return;
    }
    if (inlinePtyId !== ptyId) {
      inlinePtyId = ptyId;
      stopInlinePtyPoll();
    }
    if (!inlinePtyTimer && state.runtimeInfo?.agyPty) {
      pollInlinePtyNow();
      inlinePtyTimer = setInterval(pollInlinePtyNow, 420);
    }
  }

  const TERM_ICON = `<svg class="icon-xs" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 4.5 3.5 3.5L3 11.5M8 11.5h5"/></svg>`;

  const OPEN_ICON = `<svg class="icon-xs" viewBox="0 0 16 16" aria-hidden="true"><path d="M7 3.5H4.2a1 1 0 0 0-1 1v7.3a1 1 0 0 0 1 1h7.3a1 1 0 0 0 1-1V9"/><path d="M9.5 3h3.5v3.5M13 3L7.5 8.5"/></svg>`;

  function checklistStatusIcon(status, isWorking) {
    if (status === 'done') {
      return `<svg class="check-icon done" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="m5.5 8.2 1.7 1.7 3.4-3.6"/></svg>`;
    }
    if (status === 'in_progress') {
      return `<svg class="check-icon in-progress${isWorking ? ' pulse' : ''}" viewBox="0 0 16 16" aria-hidden="true"><circle cx="5.4" cy="5.4" r="1.45" class="fill"/><circle cx="10.6" cy="5.4" r="1.45" class="fill"/><circle cx="5.4" cy="10.6" r="1.45" class="fill"/><circle cx="10.6" cy="10.6" r="1.45" class="fill"/></svg>`;
    }
    if (status === 'failed') {
      return `<svg class="check-icon failed" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="m5.8 5.8 4.4 4.4m0-4.4-4.4 4.4"/></svg>`;
    }
    if (status === 'skipped') {
      return `<svg class="check-icon skipped" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M5.4 8h5.2"/></svg>`;
    }
    return `<svg class="check-icon pending" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.6"/></svg>`;
  }

  function renderChecklistItemsHtml(items, isWorking) {
    if (!Array.isArray(items) || !items.length) return '';
    return (
      `<ul class="live-checklist-list">` +
      items.map((item) => {
        const st = item?.status || 'pending';
        return (
          `<li class="live-check-item st-${esc(st)}">` +
          checklistStatusIcon(st, isWorking) +
          `<span class="live-check-title">${esc(item?.title || '')}</span>` +
          `</li>`
        );
      }).join('') +
      `</ul>`
    );
  }

  function renderLiveChecklistCard(snap) {
    const cl = snap.checklist;
    const focus = snap.liveFocus;
    const thinking = snap.latestThinking;
    const history = Array.isArray(snap.checklistHistory) ? snap.checklistHistory : [];
    if (!cl && !focus) return '';

    const isWorking = snap.status === 'working';
    const hasCl = Boolean(cl && Array.isArray(cl.items) && cl.items.length);
    const allDone = hasCl && cl.done === cl.total;
    const pct = hasCl && cl.total > 0 ? Math.round((cl.done / cl.total) * 100) : 0;

    let focusBarHtml = '';
    if (focus?.text || hasCl) {
      const label = focus?.text || (allDone ? 'All steps completed' : cl.currentTitle || 'Task progress');
      const leadIcon = isWorking
        ? `<span class="state-dot working"></span>`
        : checklistStatusIcon('done', false);
      const countPill = hasCl
        ? `<span class="badge checklist-pill mono ${allDone ? 'done' : cl.inProgress > 0 ? 'live' : ''}">${cl.done}/${cl.total}</span>`
        : '';
      const stepRef = (cl?.stepIndex ?? focus?.stepIndex);
      focusBarHtml =
        `<div class="live-focus-bar">` +
        leadIcon +
        `<span class="live-focus-text" title="${esc(label)}">${esc(label)}${!isWorking && focus?.text ? ` <span class="live-focus-state">finished</span>` : ''}</span>` +
        `<span class="spacer"></span>` +
        countPill +
        (Number.isFinite(stepRef) && stepRef > 0 ? `<span class="muted mono" style="font-size:10px">#${stepRef}</span>` : '') +
        `</div>`;
    }

    const progressHtml = hasCl
      ? `<div class="live-checklist-progress" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100">` +
        `<div class="live-checklist-progress-fill ${allDone ? 'done' : ''}" style="width:${pct}%"></div>` +
        `</div>`
      : '';

    const boxHtml = hasCl
      ? `<div class="live-checklist-box">${renderChecklistItemsHtml(cl.items, isWorking)}</div>`
      : '';

    let thinkingHtml = '';
    if (thinking && thinking.text) {
      const dur = thinking.durationMs > 0 ? fmtDuration(thinking.durationMs) : '';
      thinkingHtml =
        `<details class="live-thinking-inline" data-header-toggle="thinking"${headerThinkingOpen ? ' open' : ''}>` +
        `<summary>` +
        `<span class="live-think-lbl">Thinking</span>` +
        (dur ? `<span class="muted mono" style="font-size:10.5px">${esc(dur)}</span>` : '') +
        (thinking.title && thinking.title !== 'Thinking' ? `<span class="live-think-title">· ${esc(thinking.title)}</span>` : '') +
        `</summary>` +
        `<pre class="step-think-pre">${esc(thinking.text)}</pre>` +
        `</details>`;
    }

    let historyHtml = '';
    if (history.length > 0) {
      historyHtml =
        `<details class="live-checklist-history" data-header-toggle="history"${headerHistoryOpen ? ' open' : ''}>` +
        `<summary>Previous checklists (${history.length})</summary>` +
        `<div class="live-history-list">` +
        history.map((h) => (
          `<div class="live-history-item">` +
          `<div class="live-history-head">` +
          `<span class="badge checklist-pill mono ${h.done === h.total ? 'done' : ''}">${h.done}/${h.total}</span>` +
          `<span class="live-history-title">${esc(h.currentTitle || (h.items?.[0]?.title || 'Checklist'))}</span>` +
          (Number.isFinite(h.stepIndex) && h.stepIndex > 0 ? `<span class="muted mono" style="font-size:10px">#${h.stepIndex}</span>` : '') +
          `</div>` +
          renderChecklistItemsHtml(h.items || [], false) +
          `</div>`
        )).join('') +
        `</div>` +
        `</details>`;
    }

    return (
      `<div class="live-checklist-wrap">` +
      focusBarHtml +
      progressHtml +
      boxHtml +
      thinkingHtml +
      historyHtml +
      `</div>`
    );
  }

  function statusLabel(st) {
    if (st === 'working') return 'Running';
    if (st === 'error') return 'Error';
    return 'Idle';
  }

  function statusDotClass(st) {
    if (st === 'working') return 'working';
    if (st === 'error') return 'error';
    return 'waiting';
  }

  function fmtBytes(bytes) {
    const b = Number(bytes || 0);
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${b} B`;
  }

  async function loadEarlierSessionSteps() {
    if (loadingEarlierSteps || !state.sessionSnap || state.sessionOffset <= 0) return;
    loadingEarlierSteps = true;
    try {
      const qs = new URLSearchParams({
        sessionId: state.sessionSnap.sessionId,
        before: String(state.sessionOffset),
        tail: '120',
      });
      const data = await apiGet(`/api/session?${qs.toString()}`);
      if (Array.isArray(data?.steps) && data.steps.length) {
        state.sessionExtraSteps = [...data.steps, ...state.sessionExtraSteps];
        state.sessionOffset = Number(data.offset) || 0;
        rebuildAllSessionSteps();
      }
    } finally {
      loadingEarlierSteps = false;
    }
  }

  function matchesSessionListFilter(s) {
    if (state.sessionProjectFilter && (s.projectId || 'outside-of-project') !== state.sessionProjectFilter) return false;
    if (state.sessionStatusFilter === 'working' && s.status !== 'working') return false;
    if (state.sessionStatusFilter === 'btw' && !s.isBtw) return false;
    if (state.sessionSearch) {
      const q = state.sessionSearch.toLowerCase();
      const hay = `${s.title} ${s.summary} ${s.projectName || ''} ${s.id} ${s.modelLabel} ${s.activity} ${s.isBtw ? 'btw side question' : ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function renderSessionItemCard(s, canOpen, showProjectChip = false) {
    const selected = s.id === state.selectedSessionId;
    const ptyId = s.ptyId || (s.isPty ? s.id : '');
    const isPtyLive = Boolean(ptyId && (s.ptyRunning !== false));
    if (isSimpleMode()) {
      return (
        `<div class="session-item is-simple ${selected ? 'selected' : ''} ${esc(s.status)}" data-pick-session="${esc(s.id)}" role="button" tabindex="0">` +
        `<div class="session-item-top">` +
        `<span class="state-dot ${statusDotClass(s.status)}"></span>` +
        (s.isBtw ? `<span class="badge btw" style="padding:0 5px;font-size:9px">BTW</span>` : '') +
        `<span class="session-item-title" title="${esc(s.title)}">${esc(s.title)}</span>` +
        (!s.isPty
          ? `<button type="button" class="agent-act-btn sess-del-btn" data-delete-session="${esc(s.id)}" data-delete-title="${esc(s.title)}" title="Konuşmayı sil (Çöp kutusuna taşı)" style="width:19px;height:19px">${TRASH_ICON}</button>`
          : '') +
        `</div>` +
        `<div class="session-item-meta">` +
        (s.checklist ? `<span class="badge checklist-pill mono ${s.checklist.done === s.checklist.total ? 'done' : s.checklist.inProgress > 0 ? 'live' : ''}" style="padding:0 5px;font-size:9.2px">${s.checklist.done}/${s.checklist.total}</span>` : '') +
        (showProjectChip && s.projectName ? `<span class="badge" style="padding:0 5px;font-size:9.5px">${esc(s.projectName)}</span>` : '') +
        `<span class="spacer"></span>` +
        `<span>${esc(fmtRel(s.updatedAt))}</span>` +
        `</div>` +
        `</div>`
      );
    }
    return (
      `<div class="session-item ${selected ? 'selected' : ''} ${esc(s.status)} ${s.isBtw ? 'is-btw' : ''} ${isPtyLive ? 'is-pty' : ''}" data-pick-session="${esc(s.id)}" role="button" tabindex="0">` +
      `<div class="session-item-top">` +
      `<span class="state-dot ${statusDotClass(s.status)}"></span>` +
      (ptyId ? `<span class="badge pty" style="padding:0 5px;font-size:9px">PTY</span>` : '') +
      (s.isBtw ? `<span class="badge btw" style="padding:0 5px;font-size:9px">BTW</span>` : '') +
      (s.source === 'cli' && !ptyId ? `<span class="badge role" style="padding:0 4px;font-size:8.6px">CLI</span>` : '') +
      `<span class="session-item-title" title="${esc(s.title)}">${esc(s.title)}</span>` +
      (ptyId
        ? `<button type="button" class="agent-act-btn" data-focus-pty="${esc(ptyId)}" title="Pop out agy PTY terminal" style="width:19px;height:19px">${TERM_ICON}</button>`
        : '') +
      (canOpen && !s.isPty
        ? `<button type="button" class="agent-act-btn" data-open-conv="${esc(s.id)}" title="Open in Antigravity" style="width:19px;height:19px">${OPEN_ICON}</button>`
        : '') +
      `<button type="button" class="agent-act-btn sess-del-btn" data-delete-session="${esc(s.id)}" data-delete-title="${esc(s.title)}" title="Konuşmayı sil (Çöp kutusuna taşı)" style="width:19px;height:19px">${TRASH_ICON}</button>` +
      `</div>` +
      (s.status === 'working' && (s.checklist?.currentTitle || s.focus || s.activity)
        ? `<div class="session-item-activity activity-shimmer">${esc(s.checklist?.currentTitle || s.focus || s.activity)}</div>`
        : '') +
      `<div class="session-item-meta">` +
      `<span class="mono">${fmtNum(s.steps)}s</span>` +
      (s.checklist ? `<span class="badge checklist-pill mono ${s.checklist.done === s.checklist.total ? 'done' : s.checklist.inProgress > 0 ? 'live' : ''}" style="padding:0 5px;font-size:9.2px" title="${esc(s.checklist.currentTitle || 'Checklist')}">${s.checklist.done}/${s.checklist.total}</span>` : '') +
      (s.isBtw && s.forkStepIndex > 0 ? `<span class="mono muted" title="Forked at step #${s.forkStepIndex}">@${s.forkStepIndex}</span>` : '') +
      (showProjectChip && s.projectName ? `<span class="badge" style="padding:0 5px;font-size:9.5px">${esc(s.projectName)}</span>` : '') +
      (s.modelLabel ? `<span class="badge model" style="padding:0 5px;font-size:9.5px">${esc(s.modelLabel)}</span>` : '') +
      (s.isCurrent ? `<span class="badge role" style="padding:0 5px;font-size:9.5px">current</span>` : '') +
      (s.activeWorkersCount > 0
        ? `<span class="badge done" style="padding:0 5px;font-size:9.5px">${s.activeWorkersCount} active</span>`
        : (s.isSwarm ? `<span class="badge" style="padding:0 5px;font-size:9.5px">swarm</span>` : '')) +
      `<span class="spacer"></span>` +
      `<span>${esc(fmtRel(s.updatedAt))}</span>` +
      `</div>` +
      `</div>`
    );
  }

  function matchesStepFilter(st) {
    if (state.sessionStepType === 'chat') {
      const isChat = st.category === 'user' || (st.category === 'model' && (Boolean(st.text) || (st.toolCalls && st.toolCalls.length > 0)));
      if (!isChat) return false;
    } else if (state.sessionStepType === 'user' && st.category !== 'user') return false;
    else if (state.sessionStepType === 'model' && st.category !== 'model') return false;
    else if (state.sessionStepType === 'tool' && st.category !== 'tool') return false;
    else if (state.sessionStepType === 'error' && st.category !== 'error') return false;
    if (state.sessionStepSearch) {
      const q = state.sessionStepSearch.toLowerCase();
      const toolCallsStr = (st.toolCalls || []).map((tc) => `${tc.name} ${tc.summary} ${tc.role}`).join(' ');
      const hay = `${st.toolName} ${st.toolSummary} ${toolCallsStr} ${st.text} ${st.thinkingTitle} ${st.error} #${st.index}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function renderSessionListSlot(container) {
    const slot = container.querySelector('#sess-list-slot');
    if (!slot) return;

    const badge = container.querySelector('#sess-list-badge');
    if (badge) {
      badge.textContent = state.sessionsRunningCount > 0
        ? `${state.sessionsRunningCount} live`
        : String(state.sessions.length);
      badge.className = `badge ${state.sessionsRunningCount > 0 ? 'done' : ''}`;
    }

    container.querySelectorAll('[data-sfilter]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.sfilter === state.sessionStatusFilter);
    });

    const swTick = container.querySelector('#sess-include-swarms');
    if (swTick && swTick.checked !== Boolean(state.sessionsIncludeSwarms)) {
      swTick.checked = Boolean(state.sessionsIncludeSwarms);
    }
    const btwTick = container.querySelector('#sess-include-btw');
    if (btwTick && btwTick.checked !== Boolean(state.sessionsIncludeBtw)) {
      btwTick.checked = Boolean(state.sessionsIncludeBtw);
    }
    const btwFilterBtn = container.querySelector('[data-sfilter="btw"]');
    if (btwFilterBtn) {
      btwFilterBtn.textContent = state.sessionsBtwCount > 0 ? `BTW (${state.sessionsBtwCount})` : 'BTW';
    }
    const trashFilterBtn = container.querySelector('[data-sfilter="trash"]');
    if (trashFilterBtn) {
      trashFilterBtn.textContent = state.sessionsTrashedCount > 0 ? `Çöp (${state.sessionsTrashedCount})` : 'Çöp';
    }

    const searchEl = container.querySelector('#sess-list-search');
    if (searchEl && document.activeElement !== searchEl && searchEl.value !== state.sessionSearch) {
      searchEl.value = state.sessionSearch;
    }

    const projSelect = container.querySelector('#sess-project-filter');
    if (projSelect) {
      const desired =
        `<option value="">All projects (${state.sessions.length})</option>` +
        (state.projects || []).map((p) => (
          `<option value="${esc(p.id)}">${esc(p.name)} (${p.count})${p.runningCount > 0 ? ` · ${p.runningCount} live` : ''}</option>`
        )).join('');
      if (projSelect.innerHTML !== desired) projSelect.innerHTML = desired;
      projSelect.value = state.sessionProjectFilter || '';
    }

    const groupBtn = container.querySelector('#sess-group-btn');
    if (groupBtn) groupBtn.classList.toggle('active', Boolean(state.sessionsGroupByProject));

    const simpleStrip = container.querySelector('#sess-simple-bar');
    if (simpleStrip) {
      if (isSimpleMode()) {
        simpleStrip.classList.remove('hidden');
        simpleStrip.innerHTML =
          (state.sessionsRunningCount > 0 || state.sessionsTrashedCount > 0 || state.sessionStatusFilter === 'trash'
            ? `<div class="segmented" role="group" aria-label="Filter">` +
              `<button type="button" class="seg-btn ${state.sessionStatusFilter === 'all' ? 'active' : ''}" data-sfilter="all">All</button>` +
              (state.sessionsRunningCount > 0
                ? `<button type="button" class="seg-btn ${state.sessionStatusFilter === 'working' ? 'active' : ''}" data-sfilter="working">Run (${state.sessionsRunningCount})</button>`
                : '') +
              (state.sessionsTrashedCount > 0 || state.sessionStatusFilter === 'trash'
                ? `<button type="button" class="seg-btn ${state.sessionStatusFilter === 'trash' ? 'active' : ''}" data-sfilter="trash">Çöp${state.sessionsTrashedCount > 0 ? ` (${state.sessionsTrashedCount})` : ''}</button>`
                : '') +
              `</div>`
            : `<span class="muted" style="font-size:11px">Projects</span>`) +
          `<span class="spacer"></span>` +
          `<button type="button" class="btn-ghost sm" data-simple-new-proj="1" style="height:22px;padding:0 7px;font-size:10.5px">+ Project</button>`;
        simpleStrip.querySelectorAll('[data-sfilter]').forEach((b) => {
          b.addEventListener('click', () => {
            state.sessionStatusFilter = b.dataset.sfilter;
            renderSessionListSlot(container);
          });
        });
        simpleStrip.querySelector('[data-simple-new-proj]')?.addEventListener('click', () => {
          container.__ssSessAction?.({ type: 'openNewProject' });
        });
      } else {
        simpleStrip.classList.add('hidden');
        simpleStrip.innerHTML = '';
      }
    }

    if (state.sessionStatusFilter === 'trash') {
      const q = state.sessionSearch.trim().toLowerCase();
      const trashedList = (state.trashedSessions || []).filter((s) => {
        if (state.sessionProjectFilter && (s.projectId || 'outside-of-project') !== state.sessionProjectFilter) return false;
        if (q) {
          const hay = `${s.title} ${s.projectName || ''} ${s.id} ${s.source || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      if (!trashedList.length) {
        slot.innerHTML =
          `<div style="text-align:center;padding:18px 8px;font-size:11.5px">` +
          `<p class="muted" style="margin:0 0 8px">Çöp kutusu boş.</p>` +
          `<button type="button" class="btn-ghost sm" id="sess-show-all-btn">Tüm sohbetler</button>` +
          `</div>`;
        return;
      }
      const emptyBtnLabel = pendingEmptyTrashArmed ? 'Emin misin? Sil' : 'Çöpü Boşalt';
      slot.innerHTML =
        `<div class="trash-toolbar">` +
        `<button type="button" class="btn-ghost sm" id="sess-restore-all-btn" style="flex:1;justify-content:center">${RESTORE_ICON}<span>Tümünü Geri Al</span></button>` +
        `<button type="button" class="btn-ghost sm trash-empty-btn ${pendingEmptyTrashArmed ? 'is-armed' : ''}" id="sess-empty-trash-btn" style="justify-content:center">${emptyBtnLabel}</button>` +
        `</div>` +
        trashedList.map((s) => {
          const selected = s.id === state.selectedSessionId;
          const armed = pendingPermDeleteId === s.id;
          return (
            `<div class="session-item is-trashed ${selected ? 'selected' : ''}" data-pick-session="${esc(s.id)}" role="button" tabindex="0">` +
            `<div class="session-item-top">` +
            (s.source === 'cli' ? `<span class="badge role" style="padding:0 4px;font-size:8.6px">CLI</span>` : '') +
            `<span class="session-item-title" title="${esc(s.title)}">${esc(s.title)}</span>` +
            `</div>` +
            `<div class="session-item-meta">` +
            (s.projectName ? `<span class="badge" style="padding:0 5px;font-size:9.5px">${esc(s.projectName)}</span>` : '') +
            `<span class="muted">silindi: ${esc(fmtRel(s.deletedAt || s.updatedAt))}</span>` +
            `<span class="spacer"></span>` +
            `</div>` +
            `<div class="trashed-actions">` +
            `<button type="button" class="btn-ghost sm" data-restore-session="${esc(s.id)}" style="flex:1;justify-content:center;height:22px;font-size:10.5px">${RESTORE_ICON}<span>Geri Al</span></button>` +
            `<button type="button" class="btn-ghost sm trashed-perm-btn ${armed ? 'is-armed' : ''}" data-perm-delete-session="${esc(s.id)}" data-delete-title="${esc(s.title)}" style="justify-content:center;height:22px;font-size:10.5px">${armed ? 'Onayla?' : 'Kalıcı Sil'}</button>` +
            `</div>` +
            `</div>`
          );
        }).join('');
      return;
    }

    const filtered = state.sessions.filter(matchesSessionListFilter);
    if (!filtered.length) {
      if (state.sessionStatusFilter === 'working') {
        slot.innerHTML =
          `<div style="text-align:center;padding:18px 8px;font-size:11.5px">` +
          `<p class="muted" style="margin:0 0 8px">No conversations running right now.</p>` +
          `<button type="button" class="btn-ghost sm" id="sess-show-all-btn">Show all</button>` +
          `</div>`;
      } else {
        slot.innerHTML = `<p class="muted" style="text-align:center;padding:18px 8px;font-size:11.5px">No matching conversations.</p>`;
      }
      return;
    }

    const canOpen = Boolean(window.sidecar?.ui?.toggleConversation);
    if (state.sessionsGroupByProject && !state.sessionProjectFilter) {
      const groups = new Map();
      for (const s of filtered) {
        const pid = s.projectId || 'outside-of-project';
        let g = groups.get(pid);
        if (!g) {
          g = {
            id: pid,
            name: s.projectName || (pid === 'outside-of-project' ? 'General' : pid.slice(0, 8)),
            workspacePath: s.workspacePath || '',
            items: [],
            running: 0,
            latest: 0,
          };
          groups.set(pid, g);
        }
        g.items.push(s);
        if (s.status === 'working') g.running++;
        if (s.updatedAt > g.latest) g.latest = s.updatedAt;
      }
      const orderedGroups = [...groups.values()].sort((a, b) => {
        const aRun = a.running > 0;
        const bRun = b.running > 0;
        if (aRun !== bRun) return aRun ? -1 : 1;
        const aGen = a.id === 'outside-of-project';
        const bGen = b.id === 'outside-of-project';
        if (aGen !== bGen) return aGen ? 1 : -1;
        return b.latest - a.latest;
      });
      slot.innerHTML = orderedGroups.map((g) => {
        const expanded =
          Boolean(state.sessionSearch.trim()) ||
          state.sessionStatusFilter === 'working' ||
          state.sessionStatusFilter === 'btw' ||
          state.expandedProjects.has(g.id);
        const collapsed = !expanded;
        return (
          `<div class="project-group">` +
          `<div class="project-group-head" data-toggle-project="${esc(g.id)}" title="${esc(g.workspacePath || g.name)}">` +
          `<span class="project-group-chev">${collapsed ? '▸' : '▾'}</span>` +
          FOLDER_ICON +
          `<span class="project-group-name">${esc(g.name)}</span>` +
          (g.running > 0 ? `<span class="state-dot working" title="${g.running} running"></span>` : '') +
          `<span class="chip-count mono">${g.items.length}</span>` +
          `<button type="button" class="project-new-btn" data-new-in-project="${esc(g.id)}" title="New conversation in ${esc(g.name)}">+</button>` +
          `</div>` +
          (collapsed ? '' : `<div class="project-group-items">${g.items.map((s) => renderSessionItemCard(s, canOpen, false)).join('')}</div>`) +
          `</div>`
        );
      }).join('');
    } else {
      slot.innerHTML = filtered.map((s) => renderSessionItemCard(s, canOpen, !state.sessionProjectFilter)).join('');
    }
  }

  const pendingQuestionState = new Map(); // key -> { selections: Map<qIdx, Set<string>>, customText: Map<qIdx, string> }

  function getQuestionDraft(key) {
    if (!pendingQuestionState.has(key)) {
      pendingQuestionState.set(key, { selections: new Map(), customText: new Map() });
    }
    return pendingQuestionState.get(key);
  }

  function formatQuestionAnswers(questions, draft) {
    const bodyLines = [];
    (questions || []).forEach((q, idx) => {
      const vals = [];
      const set = draft?.selections?.get(idx);
      if (set && set.size) vals.push(...set);
      const custom = String(draft?.customText?.get(idx) || '').trim();
      if (custom) vals.push(custom);
      if (vals.length) {
        if (q?.question) bodyLines.push(`Q${idx + 1}: ${q.question}`);
        bodyLines.push(`A${idx + 1}: ${vals.join(', ')}`);
      }
    });
    if (!bodyLines.length) return '';
    return `[ask_question response]\n${bodyLines.join('\n')}`;
  }

  function renderStepMediaHtml(media) {
    if (!Array.isArray(media) || !media.length) return '';
    return (
      `<div class="step-media-grid">` +
      media.map((m) => {
        const url = String(m?.url || '');
        const name = String(m?.name || 'media');
        const kind = String(m?.kind || 'image');
        if (!url) return '';
        if (kind === 'video') {
          return (
            `<figure class="step-media-card is-av">` +
            `<video controls preload="metadata" src="${esc(url)}" class="step-media-av"></video>` +
            `<figcaption class="step-media-cap mono" title="${esc(name)}">${esc(name)}</figcaption>` +
            `</figure>`
          );
        }
        if (kind === 'audio') {
          return (
            `<figure class="step-media-card is-av">` +
            `<audio controls preload="metadata" src="${esc(url)}" class="step-media-audio"></audio>` +
            `<figcaption class="step-media-cap mono" title="${esc(name)}">${esc(name)}</figcaption>` +
            `</figure>`
          );
        }
        return (
          `<button type="button" class="step-media-thumb" data-media-url="${esc(url)}" data-media-name="${esc(name)}" title="Preview ${esc(name)}">` +
          `<img src="${esc(url)}" alt="${esc(name)}" loading="lazy">` +
          `<span class="step-media-cap mono">${esc(name)}</span>` +
          `</button>`
        );
      }).join('') +
      `</div>`
    );
  }

  function isOptionSelectedInAnswer(optText, answerStr, isMulti) {
    const ans = String(answerStr || '').trim();
    if (!ans) return false;
    const oLow = String(optText || '').trim().toLowerCase();
    const aLow = ans.toLowerCase();
    if (aLow === oLow) return true;
    if (isMulti) {
      return aLow.includes(oLow);
    }
    return false;
  }

  function renderAskQuestionCard(qObj, { sessionId = '', stepIndex = 0, isPending = false, isPty = false, scope = 'step' } = {}) {
    const questions = Array.isArray(qObj?.questions) ? qObj.questions : [];
    if (!questions.length) return '';
    const answers = qObj?.answers && typeof qObj.answers === 'object' ? qObj.answers : {};
    const answered = Boolean(qObj?.answered) && !isPending;
    const canceled = Boolean(qObj?.canceled) && !answered && !isPending;
    const key = `${sessionId}:${stepIndex}`;
    const draft = isPending ? getQuestionDraft(key) : null;
    const canOpenAg = Boolean(window.sidecar?.ui?.toggleConversation);

    const headBadge = isPending
      ? `<span class="badge live">Waiting for answer</span>`
      : answered
      ? `<span class="badge done">Answered</span>`
      : canceled
      ? `<span class="badge blocked">Canceled</span>`
      : `<span class="badge waiting">Questions</span>`;

    const body = questions.map((q, idx) => {
      const qNum = String(idx + 1);
      const isMulti = Boolean(q.isMultiSelect);
      const opts = Array.isArray(q.options) ? q.options : [];
      const ansStr = answered ? String(answers[qNum] || '') : '';
      const selSet = isPending ? (draft.selections.get(idx) || new Set()) : null;
      const customVal = isPending ? String(draft.customText.get(idx) || '') : '';

      let matchedAny = false;
      const optsHtml = opts.map((opt, oi) => {
        const selected = isPending
          ? selSet.has(opt)
          : isOptionSelectedInAnswer(opt, ansStr, isMulti);
        if (selected) matchedAny = true;
        if (isPending) {
          const inpType = isMulti ? 'checkbox' : 'radio';
          return (
            `<label class="ask-q-opt is-interactive ${selected ? 'selected' : ''}">` +
            `<input type="${inpType}" name="aq-${esc(scope)}-${esc(key)}-${idx}" value="${esc(opt)}" data-aq-key="${esc(key)}" data-aq-q="${idx}" data-aq-multi="${isMulti ? '1' : '0'}" data-aq-opt="${oi}" ${selected ? 'checked' : ''}>` +
            `<span>${esc(opt)}</span>` +
            `</label>`
          );
        }
        const mark = isMulti ? (selected ? '☑' : '☐') : (selected ? '●' : '○');
        return (
          `<div class="ask-q-opt ${selected ? 'selected' : ''}">` +
          `<span class="ask-q-mark">${mark}</span>` +
          `<span>${esc(opt)}</span>` +
          `</div>`
        );
      }).join('');

      const otherAnsHtml = !isPending && answered && ansStr && !matchedAny
        ? `<div class="ask-q-opt selected is-other"><span class="ask-q-mark">✎</span><span>${esc(ansStr)}</span></div>`
        : !isPending && answered && ansStr && isMulti
        ? `<div class="ask-q-answered-raw muted">Selected: ${esc(ansStr)}</div>`
        : '';

      const otherInpHtml = isPending
        ? `<input type="text" class="ask-q-other" placeholder="Other (custom answer)…" value="${esc(customVal)}" data-aq-key="${esc(key)}" data-aq-other="${idx}">`
        : '';

      return (
        `<div class="ask-q-item">` +
        `<div class="ask-q-title-row">` +
        `<span class="badge mono" style="font-size:9.5px">Q${qNum}</span>` +
        `<span class="badge ${isMulti ? 'role' : ''}" style="font-size:9px">${isMulti ? 'Multi-select' : 'Single-select'}</span>` +
        `<span class="ask-q-text">${esc(q.question || '')}</span>` +
        `</div>` +
        `<div class="ask-q-opts">${optsHtml}${otherAnsHtml}</div>` +
        otherInpHtml +
        `</div>`
      );
    }).join('');

    const footerHtml = isPending
      ? `<div class="ask-q-actions">` +
        `<button type="button" class="send-btn" style="height:28px;font-size:11.5px" data-aq-send="${esc(key)}">Send Answer</button>` +
        `<button type="button" class="btn-ghost sm" data-aq-copy="${esc(key)}">Copy</button>` +
        (canOpenAg ? `<button type="button" class="btn-ghost sm" data-aq-open-ag="${esc(sessionId)}">Open in Antigravity</button>` : '') +
        `</div>` +
        (!isPty
          ? `<div class="ask-q-note">Selecting options and clicking <strong>Send Answer</strong> sends your answers via Desktop Bridge (cancels the waiting prompt and resumes the agent immediately).</div>`
          : '')
      : '';

    return (
      `<div class="ask-q-card ${isPending ? 'is-pending' : ''}" data-aq-card="${esc(key)}">` +
      `<div class="ask-q-head">` +
      `<span class="badge role">ask_question</span>` +
      `<span class="muted mono" style="font-size:10px">${questions.length} question${questions.length === 1 ? '' : 's'}</span>` +
      `<span class="spacer"></span>` +
      headBadge +
      `</div>` +
      body +
      footerHtml +
      `</div>`
    );
  }

  function wireAskQuestionEvents(rootEl, snap, onAction) {
    if (!rootEl || rootEl.dataset.aqWired === '1') return;
    rootEl.dataset.aqWired = '1';

    rootEl.addEventListener('change', (e) => {
      const inp = e.target.closest('[data-aq-opt]');
      if (!inp) return;
      const key = inp.dataset.aqKey || '';
      const qIdx = Number(inp.dataset.aqQ);
      const isMulti = inp.dataset.aqMulti === '1';
      const val = inp.value;
      const draft = getQuestionDraft(key);
      if (isMulti) {
        const s = draft.selections.get(qIdx) || new Set();
        if (inp.checked) s.add(val);
        else s.delete(val);
        draft.selections.set(qIdx, s);
        inp.closest('.ask-q-opt')?.classList.toggle('selected', inp.checked);
      } else {
        draft.selections.set(qIdx, new Set(inp.checked ? [val] : []));
        inp.closest('.ask-q-opts')?.querySelectorAll('.ask-q-opt').forEach((lbl) => {
          const r = lbl.querySelector('input');
          lbl.classList.toggle('selected', Boolean(r?.checked));
        });
      }
    });

    rootEl.addEventListener('input', (e) => {
      const inp = e.target.closest('[data-aq-other]');
      if (!inp) return;
      const key = inp.dataset.aqKey || '';
      const qIdx = Number(inp.dataset.aqOther);
      getQuestionDraft(key).customText.set(qIdx, inp.value || '');
    });

    function lookupQuestionsByKey(key) {
      const curSnap = state.sessionSnap;
      const parts = String(key || '').split(':');
      const targetStepIdx = Number(parts[parts.length - 1]);
      if (curSnap?.pendingQuestion && Number(curSnap.pendingQuestion.stepIndex) === targetStepIdx) {
        return curSnap.pendingQuestion.questions || [];
      }
      const st = (state.sessionAllSteps || []).find((s) => Number(s.index) === targetStepIdx);
      const tc = (st?.toolCalls || []).find((c) => Array.isArray(c.questions) && c.questions.length);
      return tc?.questions || curSnap?.pendingQuestion?.questions || [];
    }

    rootEl.addEventListener('click', (e) => {
      const jumpBtn = e.target.closest('[data-aq-jump]');
      if (jumpBtn) {
        const key = jumpBtn.dataset.aqJump || '';
        const card = document.querySelector(`#sess-steps-slot [data-aq-card="${CSS.escape(key)}"]`);
        if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }
      const sendBtn = e.target.closest('[data-aq-send]');
      if (sendBtn) {
        const key = sendBtn.dataset.aqSend || '';
        const draft = getQuestionDraft(key);
        const curSnap = state.sessionSnap;
        const txt = formatQuestionAnswers(lookupQuestionsByKey(key), draft);
        if (!txt) {
          if (typeof SS.showToast === 'function') SS.showToast('Select an option or type an answer first.', 'error');
          return;
        }
        sendBtn.disabled = true;
        sendBtn.textContent = 'Sending…';
        pendingQuestionState.delete(key);
        onAction?.({ type: 'sendQuickMessage', text: txt, targetId: curSnap?.sessionId || '' });
        return;
      }
      const copyBtn = e.target.closest('[data-aq-copy]');
      if (copyBtn) {
        const key = copyBtn.dataset.aqCopy || '';
        const draft = getQuestionDraft(key);
        const txt = formatQuestionAnswers(lookupQuestionsByKey(key), draft);
        if (!txt) {
          if (typeof SS.showToast === 'function') SS.showToast('Nothing selected to copy.', 'error');
          return;
        }
        navigator.clipboard?.writeText(txt).then(() => {
          if (typeof SS.showToast === 'function') SS.showToast('Formatted answers copied', 'ok');
        });
        return;
      }
      const openBtn = e.target.closest('[data-aq-open-ag]');
      if (openBtn) {
        window.sidecar?.ui?.toggleConversation?.(openBtn.dataset.aqOpenAg);
      }
    });
  }

  function renderSessionHeaderSlot(container) {
    const slot = container.querySelector('#sess-header-slot');
    if (!slot) return;
    const snap = state.sessionSnap;
    if (!snap) {
      headerDisclosureConvId = '';
      headerThinkingOpen = false;
      headerHistoryOpen = false;
      slot.innerHTML =
        `<div class="card session-header-card">` +
        `<p class="muted" style="text-align:center;padding:18px 0">Select a conversation on the left to inspect its live steps.</p>` +
        `</div>`;
      return;
    }
    if (snap.sessionId !== headerDisclosureConvId) {
      headerDisclosureConvId = snap.sessionId;
      headerThinkingOpen = false;
      headerHistoryOpen = false;
    }

    const st = snap.stats || {};
    const toks = st.tokens || {};
    const canOpen = Boolean(window.sidecar?.ui?.toggleConversation);
    const parentTop = state.sessionParentStack.length
      ? state.sessionParentStack[state.sessionParentStack.length - 1]
      : null;

    const breadcrumbHtml = parentTop
      ? `<div class="session-breadcrumb">` +
        `<button type="button" class="btn-ghost sm" id="sess-back-parent">← Back to ${esc(parentTop.title || 'parent')}</button>` +
        `<span class="muted mono" style="font-size:10.5px">Subagent · ${esc(snap.sessionId.slice(0, 8))}</span>` +
        `</div>`
      : '';

    const toolsHtml = (st.toolBreakdown || []).length
      ? `<div class="session-chips-row">` +
        `<span class="session-row-label">Tools</span>` +
        st.toolBreakdown.map((tb) => (
          `<button type="button" class="tool-freq-chip ${state.sessionStepSearch === tb.name ? 'active' : ''}" data-tool-chip="${esc(tb.name)}" title="Filter steps by ${esc(tb.name)}">` +
          `<span class="mono">${esc(tb.name)}</span>` +
          `<span class="chip-count">${tb.count}</span>` +
          `</button>`
        )).join('') +
        `</div>`
      : '';

    const activeWorkers = (snap.subagents || []).filter((s) => s.status === 'working');
    const activeWorkersBannerHtml = activeWorkers.length
      ? `<div class="active-workers-banner">` +
        activeWorkers.map((w) => (
          `<button type="button" class="active-worker-card" data-drill-sub="${esc(w.id)}">` +
          `<div class="active-worker-top">` +
          `<span class="state-dot working"></span>` +
          `<strong>@${esc(w.role || w.id.slice(0, 8))}</strong>` +
          `<span class="badge done" style="height:18px;font-size:9.5px;padding:0 6px">${w.kind === 'swarm-worker' ? 'swarm worker' : 'subagent'}</span>` +
          `<span class="muted mono" style="font-size:10.5px">${fmtNum(w.steps)} steps</span>` +
          (w.checklist ? `<span class="badge checklist-pill mono ${w.checklist.done === w.checklist.total ? 'done' : w.checklist.inProgress > 0 ? 'live' : ''}" style="height:17px;font-size:9.2px;padding:0 5px">${w.checklist.done}/${w.checklist.total}</span>` : '') +
          `<span class="spacer"></span>` +
          `<span class="active-worker-cta">Inspect steps →</span>` +
          `</div>` +
          ((w.checklist?.currentTitle || w.focus || w.activity) ? `<div class="active-worker-act activity-shimmer">${esc(w.checklist?.currentTitle || w.focus || w.activity)}</div>` : '') +
          `</button>`
        )).join('') +
        `</div>`
      : '';

    const subagentsHtml = (snap.subagents || []).length
      ? `<div class="session-chips-row">` +
        `<span class="session-row-label">${snap.isSwarm ? 'Workers & Subagents' : 'Subagents'} (${snap.subagents.length})</span>` +
        snap.subagents.map((sub) => (
          `<button type="button" class="subagent-chip ${esc(sub.status)}" data-drill-sub="${esc(sub.id)}" title="${esc(sub.role)} (${esc(statusLabel(sub.status))} · ${sub.steps} steps${sub.activity ? ' · ' + sub.activity : ''})">` +
          `<span class="state-dot ${statusDotClass(sub.status)}"></span>` +
          `<span>${esc(sub.role || sub.id.slice(0, 8))}</span>` +
          `<span class="chip-count mono">${sub.steps}</span>` +
          `</button>`
        )).join('') +
        `</div>`
      : '';

    const btwThreadsHtml = (snap.btwThreads || []).length
      ? `<div class="session-chips-row">` +
        `<span class="session-row-label">BTW Side Questions (${snap.btwThreads.length})</span>` +
        snap.btwThreads.map((b) => (
          `<button type="button" class="btw-chip ${esc(b.status)}" data-drill-sub="${esc(b.id)}" title="${esc(b.title)} (forked at #${b.forkStepIndex} · ${b.steps} steps)">` +
          `<span class="state-dot ${statusDotClass(b.status)}"></span>` +
          `<span class="btw-chip-title">${esc(b.title)}</span>` +
          `<span class="chip-count mono">#${b.forkStepIndex}</span>` +
          `</button>`
        )).join('') +
        `</div>`
      : '';

    const tasksHtml = (snap.tasks || []).length
      ? `<div class="session-chips-row">` +
        `<span class="session-row-label">Tasks (${snap.tasks.length})</span>` +
        snap.tasks.slice(0, 10).map((t) => (
          `<button type="button" class="task-chip mono" data-open-task="${esc(t.name)}" title="${esc(t.name)} · ${esc(fmtBytes(t.size))}">${esc(t.name)}</button>`
        )).join('') +
        `</div>`
      : '';

    const artifactsHtml = (snap.artifacts || []).length
      ? `<div class="session-chips-row">` +
        `<span class="session-row-label">Artifacts (${snap.artifacts.length})</span>` +
        snap.artifacts.slice(0, 12).map((art) => (
          `<button type="button" class="artifact-chip mono" data-open-artifact="${esc(art.name)}" title="Preview ${esc(art.name)} · ${esc(fmtBytes(art.size))}">${esc(art.name)}</button>`
        )).join('') +
        `</div>`
      : '';

    const activeEl = document.activeElement;
    if (activeEl && slot.contains(activeEl) && activeEl.matches?.('[data-aq-other]')) {
      return;
    }
    const showStepsInline = ['all', 'chat', 'model'].includes(state.sessionStepType) && !state.sessionStepSearch;
    const pendingQHtml = snap.pendingQuestion
      ? showStepsInline
        ? `<button type="button" class="ask-q-jump-bar" data-aq-jump="${esc(`${snap.sessionId}:${snap.pendingQuestion.stepIndex}`)}">` +
          `<span class="state-dot working"></span>` +
          `<span>Waiting for your answer (<strong>#${snap.pendingQuestion.stepIndex}</strong>) — click to jump to interactive card</span>` +
          `<span class="spacer"></span>` +
          `<span class="badge live">Jump ↓</span>` +
          `</button>`
        : renderAskQuestionCard(snap.pendingQuestion, {
            sessionId: snap.sessionId,
            stepIndex: snap.pendingQuestion.stepIndex,
            isPending: true,
            isPty: Boolean(snap.isPty || snap.ptyId),
            scope: 'hdr',
          })
      : '';

    if (isSimpleMode()) {
      const simpleArtsHtml = (snap.artifacts || []).length
        ? `<div class="session-chips-row">` +
          `<span class="session-row-label">Artifacts</span>` +
          snap.artifacts.slice(0, 8).map((art) => (
            `<button type="button" class="artifact-chip mono" data-open-artifact="${esc(art.name)}" title="Preview ${esc(art.name)} · ${esc(fmtBytes(art.size))}">${esc(art.name)}</button>`
          )).join('') +
          `</div>`
        : '';

      const simpleActiveEl = document.activeElement;
      if (simpleActiveEl && slot.contains(simpleActiveEl) && simpleActiveEl.matches?.('[data-aq-other]')) {
        return;
      }

      const simplePendingQHtml = snap.pendingQuestion
        ? `<button type="button" class="ask-q-jump-bar" data-aq-jump="${esc(`${snap.sessionId}:${snap.pendingQuestion.stepIndex}`)}">` +
          `<span class="state-dot working"></span>` +
          `<span>Waiting for your answer — click to jump to question card</span>` +
          `<span class="spacer"></span>` +
          `<span class="badge live">Jump ↓</span>` +
          `</button>`
        : '';

      const trashedBannerHtml = snap.trashed
        ? (() => {
            const armed = pendingPermDeleteId === snap.sessionId;
            return (
              `<div class="trashed-banner">` +
              `<span>Bu konuşma çöp kutusunda.</span>` +
              `<span class="spacer"></span>` +
              `<button type="button" class="btn-ghost sm" data-restore-session="${esc(snap.sessionId)}" style="height:24px;font-size:11px">${RESTORE_ICON}<span>Geri Al</span></button>` +
              `<button type="button" class="btn-ghost sm trashed-perm-btn ${armed ? 'is-armed' : ''}" data-perm-delete-session="${esc(snap.sessionId)}" data-delete-title="${esc(snap.title)}" style="height:24px;font-size:11px">${armed ? 'Onayla?' : 'Kalıcı Sil'}</button>` +
              `</div>`
            );
          })()
        : '';

      slot.innerHTML =
        `<div class="card session-header-card simple-header-card">` +
        trashedBannerHtml +
        breadcrumbHtml +
        `<div class="session-head-top">` +
        `<div style="min-width:0;flex:1">` +
        `<div class="session-title-row">` +
        `<span class="status-pill ${snap.status === 'working' ? 'live' : snap.status === 'error' ? 'err' : 'archived'}" style="height:20px;font-size:10px;padding:0 7px">` +
        `<span class="status-dot"></span>${esc(statusLabel(snap.status))}` +
        `</span>` +
        (snap.isBtw ? `<span class="badge btw">BTW</span>` : '') +
        (snap.projectName ? `<span class="badge" title="${esc(snap.workspacePath || snap.projectName)}">${esc(snap.projectName)}</span>` : '') +
        `<h3 class="session-title" title="${esc(snap.title)}">${esc(snap.title)}</h3>` +
        `</div>` +
        `</div>` +
        `<div style="display:flex;align-items:center;gap:5px;flex-shrink:0">` +
        `<button type="button" class="btn-ghost sm" data-open-voice="1" title="Voice Assistant (Alt+Space)">🎙️ Voice Task</button>` +
        (snap.source === 'cli' && !snap.isPty && !snap.trashed
          ? `<button type="button" class="btn-ghost sm" data-resume-voice-conv="${esc(snap.sessionId)}" title="Bu sohbete Voice Assistant Canlı Sohbet'ten devam et">🎙️ Sesli Devam</button>`
          : '') +
        (canOpen && !snap.isPty
          ? `<button type="button" class="btn-ghost sm" data-open-conv="${esc(snap.sessionId)}">${OPEN_ICON}<span>Open</span></button>`
          : '') +
        (!snap.isPty && !snap.trashed
          ? `<button type="button" class="btn-ghost sm sess-hdr-del-btn" data-delete-session="${esc(snap.sessionId)}" data-delete-title="${esc(snap.title)}" title="Konuşmayı çöp kutusuna taşı">${TRASH_ICON}<span>Sil</span></button>`
          : '') +
        `<button type="button" class="btn-ghost sm" data-switch-detailed="1" title="Switch to Detailed view (V)">Detailed</button>` +
        `</div>` +
        `</div>` +
        activeWorkersBannerHtml +
        renderLiveChecklistCard(snap) +
        simplePendingQHtml +
        simpleArtsHtml +
        `</div>`;
      return;
    }

    const trashedBannerDet = snap.trashed
      ? (() => {
          const armed = pendingPermDeleteId === snap.sessionId;
          return (
            `<div class="trashed-banner">` +
            `<span>Bu konuşma çöp kutusunda.</span>` +
            `<span class="spacer"></span>` +
            `<button type="button" class="btn-ghost sm" data-restore-session="${esc(snap.sessionId)}" style="height:24px;font-size:11px">${RESTORE_ICON}<span>Geri Al</span></button>` +
            `<button type="button" class="btn-ghost sm trashed-perm-btn ${armed ? 'is-armed' : ''}" data-perm-delete-session="${esc(snap.sessionId)}" data-delete-title="${esc(snap.title)}" style="height:24px;font-size:11px">${armed ? 'Onayla?' : 'Kalıcı Sil'}</button>` +
            `</div>`
          );
        })()
      : '';

    slot.innerHTML =
      `<div class="card session-header-card">` +
      trashedBannerDet +
      breadcrumbHtml +
      `<div class="session-head-top">` +
      `<div style="min-width:0;flex:1">` +
      `<div class="session-title-row">` +
      `<span class="status-pill ${snap.status === 'working' ? 'live' : snap.status === 'error' ? 'err' : 'archived'}" style="height:20px;font-size:10px;padding:0 7px">` +
      `<span class="status-dot"></span>${esc(statusLabel(snap.status))}` +
      `</span>` +
      (snap.isBtw ? `<span class="badge btw" title="Antigravity /btw side question">BTW${snap.forkStepIndex > 0 ? ` · #${snap.forkStepIndex}` : ''}</span>` : '') +
      (snap.projectName ? `<span class="badge" title="${esc(snap.workspacePath || snap.projectName)}">${esc(snap.projectName)}</span>` : '') +
      `<h3 class="session-title" title="${esc(snap.title)}">${esc(snap.title)}</h3>` +
      `</div>` +
      (snap.status === 'working' && snap.activity
        ? `<div class="pulse-live-line" style="padding:3px 0 0"><span class="state-dot working"></span><span class="activity-shimmer">${esc(snap.activity)}</span></div>`
        : snap.summary && snap.summary !== snap.title
        ? `<div class="card-subtitle" style="margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(snap.summary)}</div>`
        : '') +
      `</div>` +
      `<div style="display:flex;align-items:center;gap:5px;flex-shrink:0">` +
      ((snap.isPty || snap.ptyId)
        ? `<button type="button" class="btn-ghost sm" data-focus-pty="${esc(snap.ptyId || snap.sessionId)}" title="Pop out agy PTY terminal modal">Pop out</button>`
        : '') +
      (snap.linkedConvId && snap.linkedConvId !== snap.sessionId
        ? `<button type="button" class="btn-ghost sm" data-sv-jump-conv="${esc(snap.linkedConvId)}" title="Inspect linked transcript">Transcript →</button>`
        : '') +
      (snap.isSwarm
        ? `<button type="button" class="btn-ghost sm" data-open-swarm="${esc(snap.sessionId)}" title="Open Swarm Board &amp; Agents">Swarm View</button>`
        : '') +
      (state.runtimeInfo?.agyPty && snap.source === 'cli' && !snap.isPty && !snap.ptyId
        ? `<button type="button" class="btn-ghost sm" data-resume-pty-conv="${esc(snap.sessionId)}" data-resume-pty-cwd="${esc(snap.workspacePath || '')}" title="Resume this CLI conversation inside live agy PTY">Resume in PTY</button>`
        : '') +
      (snap.source === 'cli' && !snap.isPty && !snap.trashed
        ? `<button type="button" class="btn-ghost sm" data-resume-voice-conv="${esc(snap.sessionId)}" title="Bu sohbete Voice Assistant Canlı Sohbet'ten devam et">🎙️ Sesli Devam</button>`
        : '') +
      (state.runtimeInfo?.agyPty && !snap.isPty && !snap.ptyId && snap.source !== 'cli'
        ? `<button type="button" class="btn-ghost sm" data-open-agy="${esc(snap.workspacePath || '')}" title="Open interactive agy PTY (/btw) in this project">agy PTY</button>`
        : '') +
      (canOpen && !snap.isPty
        ? `<button type="button" class="btn-ghost sm" data-open-conv="${esc(snap.sessionId)}" style="flex-shrink:0">${OPEN_ICON}<span>Open</span></button>`
        : '') +
      (!snap.isPty && !snap.trashed
        ? `<button type="button" class="btn-ghost sm sess-hdr-del-btn" data-delete-session="${esc(snap.sessionId)}" data-delete-title="${esc(snap.title)}" title="Konuşmayı çöp kutusuna taşı">${TRASH_ICON}<span>Sil</span></button>`
        : '') +
      `</div>` +
      `</div>` +
      `<div class="session-kpis">` +
      `<div class="session-kpi"><div class="val mono">${fmtNum(st.totalSteps || 0)}</div><div class="lbl">Steps</div></div>` +
      `<div class="session-kpi"><div class="val mono">${fmtNum(st.toolCalls || 0)}</div><div class="lbl">Tool calls</div></div>` +
      `<div class="session-kpi ${st.errorCount > 0 ? 'has-error' : ''}"><div class="val mono">${fmtNum(st.errorCount || 0)}</div><div class="lbl">Errors</div></div>` +
      `<div class="session-kpi" title="Input: ${fmtNum(toks.input)} · Cache read: ${fmtNum(toks.cacheRead)} · Output: ${fmtNum(toks.output)}"><div class="val mono">${fmtTokens(toks.total || 0)}</div><div class="lbl">Tokens</div></div>` +
      `<div class="session-kpi"><div class="val mono" style="font-size:12px">${esc(st.latestModel || '—')}</div><div class="lbl">Model</div></div>` +
      `</div>` +
      (snap.contextWindow
        ? (() => {
            const cw = snap.contextWindow;
            const instP = Math.min(100, (cw.instructions / cw.limit) * 100);
            const convP = Math.min(100 - instP, (cw.conversation / cw.limit) * 100);
            const fmtK = SS.fmtCtxTok || fmtTokens;
            return (
              `<button type="button" class="ctx-inline-bar" data-open-usage="1" title="Click for Context Window breakdown &amp; Model Usage quota">` +
              `<span class="ctx-inline-lbl">Context Window</span>` +
              `<div class="ctx-bar-track sm"><div class="ctx-seg-inst" style="width:${instP.toFixed(2)}%"></div><div class="ctx-seg-conv" style="width:${convP.toFixed(2)}%"></div></div>` +
              `<span class="ctx-inline-pct mono ${cw.usedPct >= 85 ? 'danger' : cw.usedPct >= 65 ? 'warn' : ''}">${cw.usedPct}%</span>` +
              `<span class="muted mono" style="font-size:10px">${esc(fmtK(cw.used))} / ${esc(fmtK(cw.limit))}</span>` +
              `</button>`
            );
          })()
        : '') +
      activeWorkersBannerHtml +
      renderLiveChecklistCard(snap) +
      pendingQHtml +
      btwThreadsHtml +
      toolsHtml +
      subagentsHtml +
      tasksHtml +
      artifactsHtml +
      `</div>`;

    slot.querySelectorAll('details[data-header-toggle]').forEach((el) => {
      el.addEventListener('toggle', () => {
        if (el.dataset.headerToggle === 'thinking') headerThinkingOpen = el.open;
        else if (el.dataset.headerToggle === 'history') headerHistoryOpen = el.open;
      });
    });
  }

  function renderStepCard(st, sessionId) {
    if (st.isMetaTool && state.sessionStepType !== 'tool' && !state.sessionStepSearch) {
      return (
        `<article class="step-card is-meta cat-tool" data-step-key="${esc(`${st.index}:${st.type}`)}">` +
        `<div class="step-head" style="margin-bottom:0">` +
        `<span class="step-index mono">#${st.index}</span>` +
        `<span class="badge step-cat-badge tool" style="font-size:9.5px">${esc(st.toolName)}</span>` +
        `<span class="muted step-meta-sum" title="${esc(st.toolSummary || 'OK')}">${esc(st.toolSummary || 'OK')}</span>` +
        `<span class="spacer"></span>` +
        (st.ts ? `<span class="muted mono" style="font-size:10px">${esc(fmtClockOnly(st.ts))}</span>` : '') +
        `</div>` +
        `</article>`
      );
    }

    const key = `${st.index}:${st.type}`;
    const expanded = state.expandedSteps.has(key);
    const catLabelMap = {
      user: 'User',
      model: 'Assistant',
      tool: st.toolName || 'Tool',
      error: st.toolName ? `${st.toolName} · Error` : 'Error',
      checkpoint: 'Checkpoint',
      system: st.toolSummary || 'System',
    };
    const catLabel = catLabelMap[st.category] || st.type;
    const isLongText = (st.text || '').length > 520 || (st.text || '').split('\n').length > 10;
    const showThinking = state.sessionShowThinking && Boolean(st.thinking);

    const askCards = [];
    const regularCalls = [];
    for (const tc of (st.toolCalls || [])) {
      if (Array.isArray(tc.questions) && tc.questions.length) askCards.push(tc);
      else regularCalls.push(tc);
    }

    const toolCallsHtml = regularCalls.length
      ? `<div class="step-tool-calls">` +
        regularCalls.map((tc) => (
          Array.isArray(tc.checklist) && tc.checklist.length
            ? `<details class="step-checklist-details">` +
              `<summary class="tool-call-badge mono" title="${esc(tc.summary || tc.name)}">` +
              `<strong>${esc(tc.name)}</strong>` +
              (tc.summary ? `<span class="tc-sum">${esc(tc.summary)}</span>` : '') +
              `</summary>` +
              renderChecklistItemsHtml(tc.checklist, false) +
              `</details>`
            : tc.argsPreview
            ? `<details class="tool-call-details">` +
              `<summary class="tool-call-badge mono" title="${esc(tc.summary || tc.name)}">` +
              `<strong>${esc(tc.name)}</strong>` +
              (tc.summary ? `<span class="tc-sum">${esc(tc.summary)}</span>` : '') +
              (tc.role ? `<span class="tc-role">${esc(tc.role)}</span>` : '') +
              `</summary>` +
              `<pre class="tool-args-pre mono">${esc(tc.argsPreview)}</pre>` +
              `</details>`
            : `<span class="tool-call-badge mono" title="${esc(tc.summary || tc.name)}">` +
              `<strong>${esc(tc.name)}</strong>` +
              (tc.summary ? `<span class="tc-sum">${esc(tc.summary)}</span>` : '') +
              (tc.role ? `<span class="tc-role">${esc(tc.role)}</span>` : '') +
              `</span>`
        )).join('') +
        `</div>`
      : '';

    const askCardsHtml = askCards.map((tc) => {
      const isStepPending = Boolean(
        !tc.answered &&
        !tc.canceled &&
        state.sessionSnap?.pendingQuestion?.stepIndex === st.index
      );
      return renderAskQuestionCard(tc, {
        sessionId,
        stepIndex: st.index,
        isPending: isStepPending,
        isPty: Boolean(state.sessionSnap?.isPty || state.sessionSnap?.ptyId),
        scope: 'step',
      });
    }).join('');

    const mediaHtml = renderStepMediaHtml(st.media);

    const thinkingHtml = showThinking
      ? `<details class="step-thinking">` +
        `<summary>${esc(st.thinkingTitle || 'Thinking')}</summary>` +
        `<pre class="step-think-pre">${esc(st.thinking)}</pre>` +
        `</details>`
      : '';

    let bodyHtml = '';
    if (st.text) {
      if (st.category === 'tool' || st.category === 'error') {
        bodyHtml = `<pre class="step-code-out mono">${esc(st.text)}</pre>`;
      } else {
        const cacheKey = `sess:${sessionId}:${st.index}:${st.text.length}`;
        bodyHtml = renderMarkdown(st.text, { cacheKey });
      }
    }

    const errHtml = st.error && (!st.text || !st.text.includes(st.error.slice(0, 40)))
      ? `<div class="step-error-box mono">${esc(st.error)}</div>`
      : '';

    const subagentJumpHtml = st.subagentId
      ? `<button type="button" class="btn-ghost sm" data-drill-sub="${esc(st.subagentId)}" style="margin-top:6px">Inspect subagent ${esc(st.subagentRole || st.subagentId.slice(0, 8))} →</button>`
      : '';

    const durStr = fmtDuration(st.durationMs);
    const tokStr = st.tokens
      ? `${fmtTokens(st.tokens.input)}+${fmtTokens(st.tokens.output)}${st.tokens.cacheRead ? ` · ${fmtTokens(st.tokens.cacheRead)}c` : ''}`
      : '';

    return (
      `<article class="step-card cat-${esc(st.category)}" data-step-key="${esc(key)}">` +
      `<div class="step-head">` +
      `<span class="step-index mono">#${st.index}</span>` +
      `<span class="badge step-cat-badge ${esc(st.category)}">${esc(catLabel)}</span>` +
      (st.toolSummary && st.toolSummary !== st.toolName
        ? `<span class="step-tool-sum" title="${esc(st.toolSummary)}">${esc(st.toolSummary)}</span>`
        : '') +
      (st.model ? `<span class="badge model">${esc(st.model)}</span>` : '') +
      (st.exitCode !== null && st.exitCode !== undefined
        ? `<span class="badge ${st.exitCode === 0 ? 'done' : 'blocked'} mono">exit ${st.exitCode}</span>`
        : '') +
      `<span class="spacer"></span>` +
      (tokStr ? `<span class="muted mono" style="font-size:10px" title="Input+Output tokens">${esc(tokStr)}</span>` : '') +
      (durStr ? `<span class="muted mono" style="font-size:10px">${esc(durStr)}</span>` : '') +
      (st.ts ? `<span class="muted mono" style="font-size:10px" title="${esc(fmtFull(st.ts))}">${esc(fmtClockOnly(st.ts))}</span>` : '') +
      `</div>` +
      toolCallsHtml +
      askCardsHtml +
      thinkingHtml +
      errHtml +
      (bodyHtml ? `<div class="step-body ${isLongText && !expanded ? 'collapsed' : ''}">${bodyHtml}</div>` : '') +
      mediaHtml +
      subagentJumpHtml +
      (isLongText
        ? `<button type="button" class="show-more-btn" data-toggle-step="${esc(key)}">${expanded ? 'Show less' : 'Show more'}</button>`
        : '') +
      `</article>`
    );
  }

  function buildSimpleChatEntries(steps) {
    const entries = [];
    let toolBuf = null;
    const flushTools = () => {
      if (toolBuf && toolBuf.count > 0) {
        entries.push(toolBuf);
        toolBuf = null;
      }
    };
    for (const st of steps || []) {
      if (!st) continue;
      if (st.category === 'checkpoint' || st.category === 'system' || st.isMetaTool) continue;
      const hasMedia = Array.isArray(st.media) && st.media.length > 0;
      const toolCalls = Array.isArray(st.toolCalls) ? st.toolCalls : [];
      const hasAsk = toolCalls.some((tc) => Array.isArray(tc.questions) && tc.questions.length);
      const hasText = Boolean(st.text && st.text.trim());

      if (st.category === 'tool' && !hasMedia) continue;

      if (st.category === 'model' && !hasText && !hasAsk && !hasMedia) {
        if (toolCalls.length) {
          if (!toolBuf) toolBuf = { kind: 'work', tools: [], toolSet: new Set(), count: 0, ts: st.ts || 0 };
          for (const tc of toolCalls) {
            if (!tc?.name) continue;
            if (tc.name === 'update_focus' || tc.name === 'update_steps') continue;
            toolBuf.count++;
            toolBuf.ts = st.ts || toolBuf.ts;
            if (!toolBuf.toolSet.has(tc.name)) {
              toolBuf.toolSet.add(tc.name);
              toolBuf.tools.push(tc.name);
            }
          }
        }
        continue;
      }
      flushTools();
      entries.push({ kind: 'step', st });
    }
    flushTools();
    return entries;
  }

  function renderSimpleChatItem(entry, sessionId) {
    if (entry.kind === 'work') {
      const preview = entry.tools.slice(0, 4).join(', ') + (entry.tools.length > 4 ? ` +${entry.tools.length - 4}` : '');
      return (
        `<details class="simple-work-pill">` +
        `<summary>` +
        `<span class="simple-work-icon">⚙</span>` +
        `<span>Used ${entry.count} tool${entry.count === 1 ? '' : 's'}${preview ? ` · ${esc(preview)}` : ''}</span>` +
        (entry.ts ? `<span class="spacer"></span><span class="muted mono" style="font-size:10px">${esc(fmtClockOnly(entry.ts))}</span>` : '') +
        `</summary>` +
        `<div class="simple-work-tools">${entry.tools.map((t) => `<span class="badge mono" style="font-size:10px">${esc(t)}</span>`).join('')}</div>` +
        `</details>`
      );
    }
    const st = entry.st;
    const isUser = st.category === 'user';
    const isErr = st.category === 'error';
    const askCards = (st.toolCalls || []).filter((tc) => Array.isArray(tc.questions) && tc.questions.length);
    const askCardsHtml = askCards.map((tc) => {
      const isStepPending = Boolean(
        !tc.answered &&
        !tc.canceled &&
        state.sessionSnap?.pendingQuestion?.stepIndex === st.index
      );
      return renderAskQuestionCard(tc, {
        sessionId,
        stepIndex: st.index,
        isPending: isStepPending,
        isPty: Boolean(state.sessionSnap?.isPty || state.sessionSnap?.ptyId),
        scope: 'simple',
      });
    }).join('');
    const mediaHtml = renderStepMediaHtml(st.media);
    const bodyHtml = st.text
      ? (isErr
          ? `<div class="step-error-box mono">${esc(st.text)}</div>`
          : renderMarkdown(st.text, { cacheKey: `simple:${sessionId}:${st.index}:${st.text.length}` }))
      : '';
    const timeStr = st.ts ? `<span class="simple-msg-time">${esc(fmtClockOnly(st.ts))}</span>` : '';

    return (
      `<article class="simple-msg ${isUser ? 'is-user' : isErr ? 'is-err' : 'is-assistant'}" data-step-key="${esc(`${st.index}:${st.type}`)}">` +
      (!isUser ? `<div class="simple-msg-head"><span class="simple-msg-who">${isErr ? 'Error' : 'Assistant'}</span><span class="spacer"></span>${timeStr}</div>` : '') +
      (bodyHtml ? `<div class="simple-msg-body">${bodyHtml}</div>` : '') +
      mediaHtml +
      askCardsHtml +
      (isUser ? `<div class="simple-msg-foot">${timeStr}</div>` : '') +
      `</article>`
    );
  }

  function renderSessionStepsSlot(container) {
    const slot = container.querySelector('#sess-steps-slot');
    if (!slot) return;
    const activeEl = document.activeElement;
    if (activeEl && slot.contains(activeEl) && activeEl.matches?.('[data-aq-other]')) {
      return;
    }
    const snap = state.sessionSnap;

    container.querySelectorAll('[data-stype]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.stype === state.sessionStepType);
    });
    const orderBtn = container.querySelector('#sess-order-btn');
    if (orderBtn) orderBtn.textContent = state.sessionNewestFirst ? 'Newest ↓' : 'Oldest ↑';
    const thinkBtn = container.querySelector('#sess-thinking-btn');
    if (thinkBtn) thinkBtn.classList.toggle('active', Boolean(state.sessionShowThinking));
    const stepSearchEl = container.querySelector('#sess-step-search');
    if (stepSearchEl && document.activeElement !== stepSearchEl && stepSearchEl.value !== state.sessionStepSearch) {
      stepSearchEl.value = state.sessionStepSearch;
    }

    if (!snap) {
      ensureInlinePtyPoll('');
      slot.innerHTML = '';
      const cnt = container.querySelector('#sess-step-count');
      if (cnt) cnt.textContent = '0 steps';
      return;
    }

    const activePty = snap.ptyId || (snap.isPty ? snap.sessionId : '');
    let inlinePtyHtml = '';
    if (activePty) {
      const cached = inlinePtyBufMap.get(activePty) || '';
      const rendered = cached
        ? (typeof SS.ansiToHtml === 'function' ? SS.ansiToHtml(cached) : esc(cached))
        : '<span class="muted">Connecting to live agy ConPTY output…</span>';
      const isRun = snap.ptyRunning !== false;
      inlinePtyHtml =
        `<div class="card inline-pty-card" id="inline-pty-panel">` +
        `<div class="inline-pty-bar">` +
        `<span id="inline-pty-status" class="badge ${isRun ? 'done' : ''}">${isRun ? 'PTY Live' : 'Stopped'}</span>` +
        `<button type="button" class="btn-ghost sm" data-inline-pty-prefill="/btw ">/btw</button>` +
        `<button type="button" class="btn-ghost sm" data-inline-pty-prefill="/plan ">/plan</button>` +
        `<button type="button" class="btn-ghost sm" data-inline-pty-cmd="/usage">/usage</button>` +
        `<button type="button" class="btn-ghost sm" data-inline-pty-cmd="/compact">/compact</button>` +
        `<span class="spacer"></span>` +
        `<button type="button" class="btn-ghost sm" data-inline-pty-key="up" title="Arrow Up">↑</button>` +
        `<button type="button" class="btn-ghost sm" data-inline-pty-key="down" title="Arrow Down">↓</button>` +
        `<button type="button" class="btn-ghost sm" data-inline-pty-key="tab" title="Tab">Tab</button>` +
        `<button type="button" class="btn-ghost sm" data-inline-pty-key="esc" title="Escape">Esc</button>` +
        `<button type="button" class="btn-ghost sm" data-inline-pty-key="enter" title="Enter">⏎</button>` +
        `<button type="button" class="btn-ghost sm" data-inline-pty-ctrlc="${esc(activePty)}">Ctrl+C</button>` +
        `<button type="button" class="btn-ghost sm" data-focus-pty="${esc(activePty)}">Pop out</button>` +
        `<button type="button" class="btn-ghost sm" data-inline-pty-stop="${esc(activePty)}">Stop</button>` +
        `</div>` +
        `<pre id="inline-pty-out" class="inline-pty-out mono">${rendered}</pre>` +
        `</div>`;
    }

    if (snap.isPty) {
      const cnt = container.querySelector('#sess-step-count');
      if (cnt) cnt.textContent = 'live PTY';
      slot.innerHTML = inlinePtyHtml;
      ensureInlinePtyPoll(activePty);
      return;
    }

    if (isSimpleMode()) {
      const entries = buildSimpleChatEntries(state.sessionAllSteps);
      const limit = Math.max(60, state.sessionRenderLimit || 60);
      const startIdx = Math.max(0, entries.length - limit);
      const visibleEntries = entries.slice(startIdx);
      const hiddenEarlier = startIdx;

      const earlierTranscriptBtn = state.sessionOffset > 0
        ? `<button type="button" class="btn-ghost load-earlier-btn" id="sess-load-earlier">${loadingEarlierSteps ? 'Loading…' : `Load earlier messages (${state.sessionOffset} older steps)`}</button>`
        : '';
      const showMoreWinBtn = hiddenEarlier > 0
        ? `<button type="button" class="btn-ghost load-earlier-btn" id="sess-show-more-window">Show ${Math.min(60, hiddenEarlier)} earlier messages (${hiddenEarlier} hidden)</button>`
        : '';

      const activeRun = state.activeStreamRun;
      let streamCardHtml = '';
      if (
        activeRun &&
        activeRun.kind === 'chat' &&
        (!activeRun.conversationId || activeRun.conversationId === snap.sessionId)
      ) {
        const sMd = activeRun.text
          ? renderMarkdown(activeRun.text)
          : `<div class="btw-thinking-line"><span class="state-dot working"></span><span class="activity-shimmer">${esc(activeRun.activeTool ? `Running ${activeRun.activeTool}…` : 'Working…')}</span></div>`;
        const sErr = activeRun.error ? `<div class="step-error-box mono">${esc(activeRun.error)}</div>` : '';
        streamCardHtml =
          `<article id="live-stream-card" class="simple-msg is-assistant live-stream-card">` +
          `<div class="simple-msg-head"><span class="badge ${activeRun.running ? 'live' : 'done'}">${activeRun.running ? 'Streaming' : 'Done'}</span><span class="spacer"></span>${activeRun.running ? `<button type="button" class="btn-ghost sm" data-stop-stream="${esc(activeRun.runId)}">Stop</button>` : ''}</div>` +
          `<div class="simple-msg-body">${sMd}${sErr}</div>` +
          `</article>`;
      }

      const workingBar = snap.status === 'working' && (snap.liveFocus?.text || snap.activity)
        ? `<div class="simple-working-bar"><span class="state-dot working"></span><span class="activity-shimmer">${esc(snap.liveFocus?.text || snap.activity)}</span></div>`
        : '';

      const mainEl = document.querySelector('.main-content');
      const wasConvChanged = lastSimpleScrollConvId !== snap.sessionId;
      const hadNewEntry = entries.length > lastSimpleEntryCount;
      const nearBottom = !mainEl || (mainEl.scrollHeight - mainEl.scrollTop - mainEl.clientHeight < 180);

      slot.innerHTML =
        inlinePtyHtml +
        `<div class="simple-chat-list">` +
        (hiddenEarlier > 0 ? showMoreWinBtn : earlierTranscriptBtn) +
        (visibleEntries.map((en) => renderSimpleChatItem(en, snap.sessionId)).join('') ||
          (!streamCardHtml ? `<div class="card muted" style="text-align:center;padding:28px">No messages yet. Type or speak a command below.</div>` : '')) +
        streamCardHtml +
        workingBar +
        `</div>`;
      ensureInlinePtyPoll(activePty);

      if (mainEl && (wasConvChanged || (hadNewEntry && nearBottom))) {
        requestAnimationFrame(() => {
          mainEl.scrollTop = mainEl.scrollHeight;
        });
      }
      lastSimpleScrollConvId = snap.sessionId;
      lastSimpleEntryCount = entries.length;
      return;
    }

    const filtered = state.sessionAllSteps.filter(matchesStepFilter);
    const ordered = state.sessionNewestFirst ? [...filtered].reverse() : filtered;
    const limit = Math.max(80, state.sessionRenderLimit || 80);
    const visible = ordered.length > limit ? ordered.slice(0, limit) : ordered;
    const hiddenWindow = Math.max(0, ordered.length - visible.length);

    const cnt = container.querySelector('#sess-step-count');
    if (cnt) {
      cnt.textContent = `${filtered.length}/${snap.totalVisibleSteps || state.sessionAllSteps.length} steps`;
    }

    const earlierBtnHtml = state.sessionOffset > 0
      ? `<button type="button" class="btn-ghost load-earlier-btn" id="sess-load-earlier">${loadingEarlierSteps ? 'Loading…' : `Load earlier transcript (${state.sessionOffset} older)`}</button>`
      : '';
    const moreWinHtml = hiddenWindow > 0
      ? `<button type="button" class="btn-ghost load-earlier-btn" id="sess-show-more-window">Show ${Math.min(80, hiddenWindow)} more steps (${hiddenWindow} remaining)</button>`
      : '';

    const activeRun = state.activeStreamRun;
    let streamCardHtml = '';
    if (
      activeRun &&
      activeRun.kind === 'chat' &&
      (!activeRun.conversationId || activeRun.conversationId === snap.sessionId)
    ) {
      const sMd = activeRun.text
        ? renderMarkdown(activeRun.text)
        : `<div class="btw-thinking-line"><span class="state-dot working"></span><span class="activity-shimmer">${esc(activeRun.activeTool ? `Running ${activeRun.activeTool}…` : 'Streaming response from agy…')}</span></div>`;
      const sErr = activeRun.error ? `<div class="step-error-box mono">${esc(activeRun.error)}</div>` : '';
      streamCardHtml =
        `<article id="live-stream-card" class="step-card cat-model live-stream-card">` +
        `<div class="step-head">` +
        `<span class="badge ${activeRun.running ? 'live' : 'done'}">${activeRun.running ? 'Streaming' : 'Done'}</span>` +
        (activeRun.model ? `<span class="badge model">${esc(activeRun.model)}</span>` : '') +
        `<span class="step-tool-sum">${esc(activeRun.question || '')}</span>` +
        `<span class="spacer"></span>` +
        (activeRun.running
          ? `<button type="button" class="btn-ghost sm" data-stop-stream="${esc(activeRun.runId)}">Stop</button>`
          : '') +
        `</div>` +
        `<div class="step-body">${sMd}${sErr}</div>` +
        `</article>`;
    }

    const cardsHtml = visible.map((st) => renderStepCard(st, snap.sessionId)).join('');
    slot.innerHTML =
      inlinePtyHtml +
      (state.sessionNewestFirst ? streamCardHtml : '') +
      (state.sessionNewestFirst ? '' : earlierBtnHtml) +
      (cardsHtml
        ? `<div class="steps-list">${cardsHtml}</div>`
        : (!streamCardHtml ? `<div class="card" style="text-align:center;color:var(--ss-text-muted);padding:24px">No steps match current filter.</div>` : '')) +
      (state.sessionNewestFirst ? '' : streamCardHtml) +
      moreWinHtml +
      (state.sessionNewestFirst ? earlierBtnHtml : '');
    ensureInlinePtyPoll(activePty);
  }

  function renderSessionsTab(container, onAction) {
    container.__ssSessAction = onAction;

    if (state.sessionsApiUnavailable) {
      delete container.dataset.sessShell;
      container.innerHTML =
        `<div class="card" style="text-align:center;padding:30px 20px;max-width:560px;margin:18px auto">` +
        `<h3 style="margin:0 0 8px">Restart required to enable Step Tracking</h3>` +
        `<p class="muted" style="margin:0 0 14px;font-size:12.5px">The running Swarm Studio backend does not expose <code>/api/sessions</code> yet. Toggle Swarm Studio off/on in the Plugins Manager (or reload Antigravity) to load the updated backend.</p>` +
        `<button type="button" class="btn-ghost" id="sess-retry-api">Retry</button>` +
        `</div>`;
      container.querySelector('#sess-retry-api')?.addEventListener('click', () => {
        container.__ssSessAction?.({ type: 'retrySessions' });
      });
      return;
    }

    if (!container.querySelector('[data-sessions-shell]') || !container.dataset.sessShell) {
      container.innerHTML =
        `<div class="sessions-layout" data-sessions-shell="1">` +
        `<aside class="card sessions-sidebar">` +
        `<div class="card-head" style="margin-bottom:8px">` +
        `<span class="card-title">Conversations</span>` +
        `<div style="display:flex;align-items:center;gap:5px">` +
        `<span id="sess-list-badge" class="badge">0</span>` +
        `<button type="button" class="btn-ghost sm" id="sess-new-chat-btn" style="height:21px;padding:0 7px;font-size:10.5px" title="New conversation">+ New</button>` +
        `</div>` +
        `</div>` +
        `<div class="search-box" style="width:100%;margin-bottom:6px">` +
        `<svg class="icon-xs" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.2"/><path d="M10.4 10.4L13.5 13.5"/></svg>` +
        `<input id="sess-list-search" type="search" placeholder="Search conversations…" value="${esc(state.sessionSearch)}">` +
        `</div>` +
        `<div class="sess-project-bar">` +
        `<select id="sess-project-filter" class="sess-project-select" aria-label="Filter by project"><option value="">All projects</option></select>` +
        `<button type="button" class="btn-ghost sm" id="sess-new-project-btn" style="padding:0 7px" title="Add new project folder">+</button>` +
        `<button type="button" class="btn-ghost sm ${state.sessionsGroupByProject ? 'active' : ''}" id="sess-group-btn" title="Group conversations by project">By project</button>` +
        `</div>` +
        `<div class="sess-sidebar-controls">` +
        `<div class="segmented" role="group" aria-label="Conversation status">` +
        `<button type="button" class="seg-btn ${state.sessionStatusFilter === 'all' ? 'active' : ''}" data-sfilter="all">All</button>` +
        `<button type="button" class="seg-btn ${state.sessionStatusFilter === 'working' ? 'active' : ''}" data-sfilter="working">Running</button>` +
        `<button type="button" class="seg-btn ${state.sessionStatusFilter === 'btw' ? 'active' : ''}" data-sfilter="btw">BTW</button>` +
        `<button type="button" class="seg-btn ${state.sessionStatusFilter === 'trash' ? 'active' : ''}" data-sfilter="trash">Çöp</button>` +
        `</div>` +
        `<div style="display:flex;align-items:center;gap:7px">` +
        `<label class="sess-mini-tick" for="sess-include-btw" title="Show /btw side-question threads">` +
        `<input id="sess-include-btw" type="checkbox" ${state.sessionsIncludeBtw ? 'checked' : ''}>` +
        `<span>BTW</span>` +
        `</label>` +
        `<label class="sess-mini-tick" for="sess-include-swarms" title="Show Swarm coordinator conversations">` +
        `<input id="sess-include-swarms" type="checkbox" ${state.sessionsIncludeSwarms ? 'checked' : ''}>` +
        `<span>Swarms</span>` +
        `</label>` +
        `</div>` +
        `</div>` +
        `<div id="sess-simple-bar" class="simple-sidebar-strip hidden"></div>` +
        `<div id="sess-list-slot" class="sessions-list"></div>` +
        `</aside>` +
        `<div class="sessions-detail">` +
        `<div id="sess-header-slot"></div>` +
        `<div class="card steps-toolbar-card">` +
        `<div class="toolbar-row" style="margin-bottom:0">` +
        `<div class="filter-group" style="flex:1;min-width:180px">` +
        `<div class="search-box" style="flex:1;max-width:300px">` +
        `<svg class="icon-xs" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.2"/><path d="M10.4 10.4L13.5 13.5"/></svg>` +
        `<input id="sess-step-search" type="search" placeholder="Filter steps, tools, #idx…" value="${esc(state.sessionStepSearch)}">` +
        `</div>` +
        `<div class="segmented" role="group" aria-label="Step type">` +
        `<button type="button" class="seg-btn" data-stype="all">All</button>` +
        `<button type="button" class="seg-btn" data-stype="chat">Chat</button>` +
        `<button type="button" class="seg-btn" data-stype="user">User</button>` +
        `<button type="button" class="seg-btn" data-stype="model">Model</button>` +
        `<button type="button" class="seg-btn" data-stype="tool">Tools</button>` +
        `<button type="button" class="seg-btn" data-stype="error">Errors</button>` +
        `</div>` +
        `</div>` +
        `<div class="filter-group">` +
        `<button type="button" class="btn-ghost sm" id="sess-thinking-btn">Thinking</button>` +
        `<button type="button" class="btn-ghost sm" id="sess-order-btn">Newest ↓</button>` +
        `<span id="sess-step-count" class="muted mono" style="font-size:11px">0 steps</span>` +
        `</div>` +
        `</div>` +
        `</div>` +
        `<div id="sess-steps-slot"></div>` +
        `</div>` +
        `</div>`;

      container.dataset.sessShell = '1';

      container.querySelector('#sess-list-search')?.addEventListener('input', (e) => {
        const val = e.target.value;
        if (listSearchTimer) clearTimeout(listSearchTimer);
        listSearchTimer = setTimeout(() => {
          listSearchTimer = null;
          state.sessionSearch = val;
          renderSessionListSlot(container);
        }, 140);
      });

      container.querySelectorAll('[data-sfilter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.sessionStatusFilter = btn.dataset.sfilter;
          renderSessionListSlot(container);
        });
      });

      container.querySelector('#sess-include-swarms')?.addEventListener('change', (e) => {
        container.__ssSessAction?.({ type: 'toggleSessionsIncludeSwarms', value: e.target.checked });
      });

      container.querySelector('#sess-include-btw')?.addEventListener('change', (e) => {
        container.__ssSessAction?.({ type: 'toggleSessionsIncludeBtw', value: e.target.checked });
      });

      container.querySelector('#sess-new-chat-btn')?.addEventListener('click', () => {
        container.__ssSessAction?.({
          type: 'openNewChat',
          projectId: state.sessionProjectFilter || state.sessionSnap?.projectId || '',
        });
      });

      container.querySelector('#sess-new-project-btn')?.addEventListener('click', () => {
        container.__ssSessAction?.({ type: 'openNewProject' });
      });

      container.querySelector('#sess-project-filter')?.addEventListener('change', (e) => {
        state.sessionProjectFilter = e.target.value;
        renderSessionListSlot(container);
      });

      container.querySelector('#sess-group-btn')?.addEventListener('click', () => {
        setSessionsGroupByProject(!state.sessionsGroupByProject);
        renderSessionListSlot(container);
      });

      container.querySelector('#sess-list-slot')?.addEventListener('click', (e) => {
        const newInProjBtn = e.target.closest('[data-new-in-project]');
        if (newInProjBtn) {
          e.stopPropagation();
          container.__ssSessAction?.({ type: 'openNewChat', projectId: newInProjBtn.dataset.newInProject });
          return;
        }
        const toggleProjHead = e.target.closest('[data-toggle-project]');
        if (toggleProjHead) {
          const pid = toggleProjHead.dataset.toggleProject;
          if (state.expandedProjects.has(pid)) state.expandedProjects.delete(pid);
          else state.expandedProjects.add(pid);
          renderSessionListSlot(container);
          return;
        }
        const showAllBtn = e.target.closest('#sess-show-all-btn');
        if (showAllBtn) {
          state.sessionStatusFilter = 'all';
          renderSessionListSlot(container);
          return;
        }
        const openUsageBtn = e.target.closest('[data-open-usage]');
        if (openUsageBtn) {
          e.stopPropagation();
          container.__ssSessAction?.({ type: 'openUsage' });
          return;
        }
        const openVoiceBtn = e.target.closest('[data-open-voice]');
        if (openVoiceBtn) {
          e.stopPropagation();
          container.__ssSessAction?.({ type: 'openVoice' });
          return;
        }
        const switchDetBtn = e.target.closest('[data-switch-detailed]');
        if (switchDetBtn) {
          e.stopPropagation();
          container.__ssSessAction?.({ type: 'setViewMode', mode: 'detailed' });
          return;
        }
        const focusPtyBtn = e.target.closest('[data-focus-pty]');
        if (focusPtyBtn) {
          e.stopPropagation();
          container.__ssSessAction?.({ type: 'focusAgyPty', ptyId: focusPtyBtn.dataset.focusPty });
          return;
        }
        const jumpConvBtn = e.target.closest('[data-sv-jump-conv]');
        if (jumpConvBtn) {
          container.__ssSessAction?.({ type: 'selectSession', id: jumpConvBtn.dataset.svJumpConv });
          return;
        }
        const openSwarmBtn = e.target.closest('[data-open-swarm]');
        if (openSwarmBtn) {
          container.__ssSessAction?.({ type: 'switchToSwarm', id: openSwarmBtn.dataset.openSwarm });
          return;
        }
        const resumeBtn = e.target.closest('[data-resume-pty-conv]');
        if (resumeBtn) {
          container.__ssSessAction?.({
            type: 'resumePty',
            conversationId: resumeBtn.dataset.resumePtyConv,
            cwd: resumeBtn.dataset.resumePtyCwd || '',
          });
          return;
        }
        const openAgyBtn = e.target.closest('[data-open-agy]');
        if (openAgyBtn) {
          container.__ssSessAction?.({ type: 'openAgyPty', cwd: openAgyBtn.dataset.openAgy || '' });
          return;
        }
        const delBtn = e.target.closest('[data-delete-session]');
        if (delBtn) {
          e.stopPropagation();
          container.__ssSessAction?.({
            type: 'deleteSession',
            id: delBtn.dataset.deleteSession,
            title: delBtn.dataset.deleteTitle || '',
          });
          return;
        }
        const restoreBtn = e.target.closest('[data-restore-session]');
        if (restoreBtn) {
          e.stopPropagation();
          clearPermDeleteArm();
          container.__ssSessAction?.({
            type: 'restoreSession',
            id: restoreBtn.dataset.restoreSession,
          });
          return;
        }
        const permDelBtn = e.target.closest('[data-perm-delete-session]');
        if (permDelBtn) {
          e.stopPropagation();
          const id = permDelBtn.dataset.permDeleteSession;
          if (pendingPermDeleteId === id) {
            clearPermDeleteArm();
            container.__ssSessAction?.({
              type: 'permDeleteSession',
              id,
              title: permDelBtn.dataset.deleteTitle || '',
            });
          } else {
            armPermDelete(id, () => {
              renderSessionListSlot(container);
              renderSessionHeaderSlot(container);
            });
          }
          return;
        }
        const restoreAllBtn = e.target.closest('#sess-restore-all-btn');
        if (restoreAllBtn) {
          e.stopPropagation();
          clearEmptyTrashArm();
          clearPermDeleteArm();
          container.__ssSessAction?.({ type: 'restoreAllTrash' });
          return;
        }
        const emptyTrashBtn = e.target.closest('#sess-empty-trash-btn');
        if (emptyTrashBtn) {
          e.stopPropagation();
          if (pendingEmptyTrashArmed) {
            clearEmptyTrashArm();
            container.__ssSessAction?.({ type: 'emptyTrash' });
          } else {
            armEmptyTrash(() => renderSessionListSlot(container));
          }
          return;
        }
        const openBtn = e.target.closest('[data-open-conv]');
        if (openBtn) {
          e.stopPropagation();
          window.sidecar?.ui?.toggleConversation?.(openBtn.dataset.openConv);
          return;
        }
        const row = e.target.closest('[data-pick-session]');
        if (row) {
          container.__ssSessAction?.({ type: 'selectSession', id: row.dataset.pickSession });
        }
      });

      container.querySelector('#sess-header-slot')?.addEventListener('click', (e) => {
        const backBtn = e.target.closest('#sess-back-parent');
        if (backBtn) {
          container.__ssSessAction?.({ type: 'popSessionParent' });
          return;
        }
        const openUsageBtn = e.target.closest('[data-open-usage]');
        if (openUsageBtn) {
          e.stopPropagation();
          container.__ssSessAction?.({ type: 'openUsage' });
          return;
        }
        const openVoiceBtn = e.target.closest('[data-open-voice]');
        if (openVoiceBtn) {
          e.stopPropagation();
          container.__ssSessAction?.({ type: 'openVoice' });
          return;
        }
        const switchDetBtn = e.target.closest('[data-switch-detailed]');
        if (switchDetBtn) {
          e.stopPropagation();
          container.__ssSessAction?.({ type: 'setViewMode', mode: 'detailed' });
          return;
        }
        const focusPtyBtn = e.target.closest('[data-focus-pty]');
        if (focusPtyBtn) {
          e.stopPropagation();
          container.__ssSessAction?.({ type: 'focusAgyPty', ptyId: focusPtyBtn.dataset.focusPty });
          return;
        }
        const jumpConvBtn = e.target.closest('[data-sv-jump-conv]');
        if (jumpConvBtn) {
          container.__ssSessAction?.({ type: 'selectSession', id: jumpConvBtn.dataset.svJumpConv });
          return;
        }
        const openSwarmBtn = e.target.closest('[data-open-swarm]');
        if (openSwarmBtn) {
          container.__ssSessAction?.({ type: 'switchToSwarm', id: openSwarmBtn.dataset.openSwarm });
          return;
        }
        const resumeBtn = e.target.closest('[data-resume-pty-conv]');
        if (resumeBtn) {
          container.__ssSessAction?.({
            type: 'resumePty',
            conversationId: resumeBtn.dataset.resumePtyConv,
            cwd: resumeBtn.dataset.resumePtyCwd || '',
          });
          return;
        }
        const openAgyBtn = e.target.closest('[data-open-agy]');
        if (openAgyBtn) {
          container.__ssSessAction?.({ type: 'openAgyPty', cwd: openAgyBtn.dataset.openAgy || '' });
          return;
        }
        const hdrDelBtn = e.target.closest('[data-delete-session]');
        if (hdrDelBtn) {
          container.__ssSessAction?.({
            type: 'deleteSession',
            id: hdrDelBtn.dataset.deleteSession,
            title: hdrDelBtn.dataset.deleteTitle || '',
          });
          return;
        }
        const hdrRestoreBtn = e.target.closest('[data-restore-session]');
        if (hdrRestoreBtn) {
          clearPermDeleteArm();
          container.__ssSessAction?.({
            type: 'restoreSession',
            id: hdrRestoreBtn.dataset.restoreSession,
          });
          return;
        }
        const hdrPermDelBtn = e.target.closest('[data-perm-delete-session]');
        if (hdrPermDelBtn) {
          const id = hdrPermDelBtn.dataset.permDeleteSession;
          if (pendingPermDeleteId === id) {
            clearPermDeleteArm();
            container.__ssSessAction?.({
              type: 'permDeleteSession',
              id,
              title: hdrPermDelBtn.dataset.deleteTitle || '',
            });
          } else {
            armPermDelete(id, () => {
              renderSessionListSlot(container);
              renderSessionHeaderSlot(container);
            });
          }
          return;
        }
        const openBtn = e.target.closest('[data-open-conv]');
        if (openBtn) {
          window.sidecar?.ui?.toggleConversation?.(openBtn.dataset.openConv);
          return;
        }
        const hdrResumeVoiceBtn = e.target.closest('[data-resume-voice-conv]');
        if (hdrResumeVoiceBtn) {
          container.__ssSessAction?.({
            type: 'resumeVoice',
            id: hdrResumeVoiceBtn.dataset.resumeVoiceConv,
          });
          return;
        }
        const toolChip = e.target.closest('[data-tool-chip]');
        if (toolChip) {
          const name = toolChip.dataset.toolChip;
          state.sessionStepSearch = state.sessionStepSearch === name ? '' : name;
          state.sessionRenderLimit = 80;
          const inp = container.querySelector('#sess-step-search');
          if (inp) inp.value = state.sessionStepSearch;
          renderSessionHeaderSlot(container);
          renderSessionStepsSlot(container);
          return;
        }
        const artBtn = e.target.closest('[data-open-artifact]');
        if (artBtn) {
          container.__ssSessAction?.({
            type: 'openArtifact',
            sessionId: state.sessionSnap?.sessionId || '',
            name: artBtn.dataset.openArtifact,
          });
          return;
        }
        const taskBtn = e.target.closest('[data-open-task]');
        if (taskBtn) {
          container.__ssSessAction?.({
            type: 'openTaskLog',
            sessionId: state.sessionSnap?.sessionId || '',
            name: taskBtn.dataset.openTask,
          });
          return;
        }
        const subChip = e.target.closest('[data-drill-sub]');
        if (subChip) {
          container.__ssSessAction?.({
            type: 'drillSubagent',
            id: subChip.dataset.drillSub,
            parentId: state.sessionSnap?.sessionId || '',
            parentTitle: state.sessionSnap?.title || 'Parent',
          });
        }
      });

      container.querySelector('#sess-step-search')?.addEventListener('input', (e) => {
        const val = e.target.value;
        if (stepSearchTimer) clearTimeout(stepSearchTimer);
        stepSearchTimer = setTimeout(() => {
          stepSearchTimer = null;
          state.sessionStepSearch = val;
          state.sessionRenderLimit = 80;
          renderSessionHeaderSlot(container);
          renderSessionStepsSlot(container);
        }, 140);
      });

      container.querySelectorAll('[data-stype]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.sessionStepType = btn.dataset.stype;
          state.sessionRenderLimit = 80;
          renderSessionStepsSlot(container);
        });
      });

      container.querySelector('#sess-order-btn')?.addEventListener('click', () => {
        state.sessionNewestFirst = !state.sessionNewestFirst;
        renderSessionStepsSlot(container);
      });

      container.querySelector('#sess-thinking-btn')?.addEventListener('click', () => {
        state.sessionShowThinking = !state.sessionShowThinking;
        renderSessionStepsSlot(container);
      });

      container.querySelector('#sess-steps-slot')?.addEventListener('click', (e) => {
        const mediaBtn = e.target.closest('[data-media-url]');
        if (mediaBtn) {
          container.__ssSessAction?.({
            type: 'openMediaPreview',
            url: mediaBtn.dataset.mediaUrl,
            name: mediaBtn.dataset.mediaName || 'media',
          });
          return;
        }
        const stopStreamBtn = e.target.closest('[data-stop-stream]');
        if (stopStreamBtn) {
          if (typeof SS.stopNativeAgyTurn === 'function') {
            SS.stopNativeAgyTurn(stopStreamBtn.dataset.stopStream);
          }
          return;
        }
        const prefillBtn = e.target.closest('[data-inline-pty-prefill]');
        if (prefillBtn) {
          const inp = document.getElementById('composer-input');
          if (inp) { inp.value = prefillBtn.dataset.inlinePtyPrefill || ''; inp.focus(); }
          return;
        }
        const cmdBtn = e.target.closest('[data-inline-pty-cmd]');
        if (cmdBtn) {
          const pty = state.sessionSnap?.ptyId || (state.sessionSnap?.isPty ? state.sessionSnap.sessionId : '');
          if (pty) {
            SS.apiPost('/api/agy/input', { id: pty, text: cmdBtn.dataset.inlinePtyCmd || '', sendEnter: true })
              .then(() => setTimeout(pollInlinePtyNow, 120));
          }
          return;
        }
        const keyBtn = e.target.closest('[data-inline-pty-key]');
        if (keyBtn) {
          const pty = state.sessionSnap?.ptyId || (state.sessionSnap?.isPty ? state.sessionSnap.sessionId : '');
          if (pty) {
            SS.apiPost('/api/agy/input', { id: pty, text: '', sendEnter: false, rawKey: keyBtn.dataset.inlinePtyKey || '' })
              .then(() => setTimeout(pollInlinePtyNow, 120));
          }
          return;
        }
        const ctrlcBtn = e.target.closest('[data-inline-pty-ctrlc]');
        if (ctrlcBtn) {
          SS.apiPost('/api/agy/input', { id: ctrlcBtn.dataset.inlinePtyCtrlc, text: '', sendEnter: false, rawKey: 'ctrl-c' })
            .then(() => setTimeout(pollInlinePtyNow, 120));
          return;
        }
        const focusPtyBtn = e.target.closest('[data-focus-pty]');
        if (focusPtyBtn) {
          container.__ssSessAction?.({ type: 'focusAgyPty', ptyId: focusPtyBtn.dataset.focusPty });
          return;
        }
        const stopBtn = e.target.closest('[data-inline-pty-stop]');
        if (stopBtn) {
          const pty = stopBtn.dataset.inlinePtyStop;
          stopInlinePtyPoll();
          SS.apiPost('/api/agy/stop', { id: pty }).then(() => {
            inlinePtyBufMap.delete(pty);
            inlinePtySeqMap.delete(pty);
            container.__ssSessAction?.({ type: 'ptyStopped', ptyId: pty });
          });
          return;
        }
        const toggleBtn = e.target.closest('[data-toggle-step]');
        if (toggleBtn) {
          const key = toggleBtn.dataset.toggleStep;
          const nowExp = !state.expandedSteps.has(key);
          if (nowExp) state.expandedSteps.add(key);
          else state.expandedSteps.delete(key);
          const body = toggleBtn.closest('.step-card')?.querySelector('.step-body');
          if (body) body.classList.toggle('collapsed', !nowExp);
          toggleBtn.textContent = nowExp ? 'Show less' : 'Show more';
          return;
        }
        const subBtn = e.target.closest('[data-drill-sub]');
        if (subBtn) {
          container.__ssSessAction?.({
            type: 'drillSubagent',
            id: subBtn.dataset.drillSub,
            parentId: state.sessionSnap?.sessionId || '',
            parentTitle: state.sessionSnap?.title || 'Parent',
          });
          return;
        }
        const moreBtn = e.target.closest('#sess-show-more-window');
        if (moreBtn) {
          state.sessionRenderLimit = (state.sessionRenderLimit || 80) + 80;
          renderSessionStepsSlot(container);
          return;
        }
        const earlierBtn = e.target.closest('#sess-load-earlier');
        if (earlierBtn) {
          earlierBtn.textContent = 'Loading…';
          container.__ssSessAction?.({ type: 'loadEarlierSteps' });
        }
      });
      wireAskQuestionEvents(container, state.sessionSnap, (act) => container.__ssSessAction?.(act));
    }

    renderSessionListSlot(container);
    renderSessionHeaderSlot(container);
    renderSessionStepsSlot(container);
  }

  Object.assign(SS, {
    renderSessionsTab,
    loadEarlierSessionSteps,
    renderLiveChecklistCard,
    renderChecklistItemsHtml,
    renderStepMediaHtml,
    renderAskQuestionCard,
    wireAskQuestionEvents,
    statusLabel,
    statusDotClass,
    fmtBytes,
    pollInlinePtyNow,
    stopInlinePtyPoll,
  });
})();
