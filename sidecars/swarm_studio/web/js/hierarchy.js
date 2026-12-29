/**
 * Recursive Agent Hierarchy Tree (`added_by`) renderer.
 * Uses event delegation, stable toolbar shell, and debounced search so
 * filtering 130+ agents stays smooth without losing input focus.
 */
(() => {
  const SS = window.SwarmStudio;
  const { esc, fmtNum, fmtRel, getEffectiveShowKilled, getMemberMap, state } = SS;

  const CHAT_ICON = `<svg class="icon-xs" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5h11a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1H6.5L3 14v-3h-.5a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z"/></svg>`;
  const STEPS_ICON = `<svg class="icon-xs" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5h11M2.5 8h7M2.5 12.5h9"/><circle cx="12.8" cy="8" r="1.5" class="fill"/></svg>`;
  const OPEN_ICON = `<svg class="icon-xs" viewBox="0 0 16 16" aria-hidden="true"><path d="M7 3.5H4.2a1 1 0 0 0-1 1v7.3a1 1 0 0 0 1 1h7.3a1 1 0 0 0 1-1V9"/><path d="M9.5 3h3.5v3.5M13 3L7.5 8.5"/></svg>`;
  const FILTER_ICON = `<svg class="icon-xs" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3.5h12l-4.6 5.2v4.1l-2.8-1.4V8.7L2 3.5Z"/></svg>`;

  let searchDebounceTimer = null;

  function matchesFilter(m, query, status, showKilled) {
    if (!showKilled && m.status === 'killed') return false;
    if (status !== 'all' && m.status !== status) return false;
    if (query) {
      const q = query.toLowerCase();
      const hay = `${m.name} ${m.role} ${m.modelLabel} ${m.task} ${m.activity}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function renderTreeNodes(nodes, memberMap, { compact = false, query = '', status = 'all', showKilled = true, depth = 0 } = {}) {
    const items = [];
    for (const node of nodes) {
      const m = memberMap.get(node.name);
      if (!m) continue;
      const childHtml = renderTreeNodes(node.children || [], memberMap, {
        compact,
        query,
        status,
        showKilled,
        depth: depth + 1,
      });
      const selfVisible = matchesFilter(m, query, status, showKilled);
      if (!selfVisible && !childHtml) continue;

      const hasKids = (node.children || []).length > 0 && Boolean(childHtml);
      const collapsed = state.collapsedNodes.has(m.name);
      const canOpenChat = Boolean(window.sidecar?.ui?.toggleConversation && m.conversation_id);
      const statusLabel = m.status === 'working' ? 'Active' : m.status === 'killed' ? 'Killed' : 'Waiting';

      const badges = [];
      if (m.role === 'coordinator') badges.push(`<span class="badge role">coord</span>`);
      else if (m.role && m.role !== 'worker') badges.push(`<span class="badge role">${esc(m.role)}</span>`);
      if (m.isYou) badges.push(`<span class="badge role">you</span>`);
      if (m.modelLabel) badges.push(`<span class="badge model">${esc(m.modelLabel)}</span>`);
      if (!compact && m.failure) badges.push(`<span class="badge blocked">${esc(m.failure.kind)}</span>`);
      if (m.unread > 0) badges.push(`<span class="badge unread" title="Unread posts">${m.unread}</span>`);

      const metaParts = [];
      if (!compact && m.steps > 0) metaParts.push(`<span class="mono">${fmtNum(m.steps)} steps</span>`);
      if (!compact && m.posts > 0) metaParts.push(`<span class="mono">${m.posts} posts</span>`);
      if (!compact && m.lastPostTs) metaParts.push(`<span>${fmtRel(m.lastPostTs)}</span>`);
      if (m.status === 'working' && m.activity) {
        metaParts.push(`<span class="activity-shimmer">${esc(m.activity)}</span>`);
      } else if (!compact && m.task) {
        metaParts.push(`<span title="${esc(m.task)}">${esc(m.task.slice(0, 74))}${m.task.length > 74 ? '…' : ''}</span>`);
      }

      items.push(
        `<li>` +
        `<div class="agent-node ${esc(m.status)} ${compact ? 'compact' : ''}" data-agent-node="${esc(m.name)}">` +
        `<div class="agent-row">` +
        (hasKids
          ? `<button type="button" class="tree-toggle" data-toggle-node="${esc(m.name)}" aria-expanded="${!collapsed}" title="${collapsed ? 'Expand' : 'Collapse'}">${collapsed ? '▸' : '▾'}</button>`
          : `<span style="width:12px;flex-shrink:0"></span>`) +
        `<span class="state-dot ${esc(m.status)}" title="${statusLabel}"></span>` +
        `<span class="agent-name ${esc(m.status)}" title="${esc(m.name)}">${esc(m.name)}</span>` +
        badges.join('') +
        `<span class="spacer"></span>` +
        `<div class="agent-actions">` +
        (m.conversation_id ? `<button type="button" class="agent-act-btn" data-inspect-session="${esc(m.conversation_id)}" title="Inspect live steps">${STEPS_ICON}</button>` : '') +
        `<button type="button" class="agent-act-btn" data-msg-agent="${esc(m.name)}" title="Message @${esc(m.name)}">${CHAT_ICON}</button>` +
        (!compact ? `<button type="button" class="agent-act-btn" data-filter-agent="${esc(m.name)}" title="Filter board by ${esc(m.name)}">${FILTER_ICON}</button>` : '') +
        (canOpenChat ? `<button type="button" class="agent-act-btn" data-open-conv="${esc(m.conversation_id)}" title="Open conversation">${OPEN_ICON}</button>` : '') +
        `</div>` +
        `</div>` +
        (metaParts.length ? `<div class="agent-meta-line">${metaParts.join('')}</div>` : '') +
        `</div>` +
        (hasKids && !collapsed ? `<ul class="tree-children">${childHtml}</ul>` : '') +
        `</li>`
      );
    }
    return items.join('');
  }

  function ensureTreeDelegation(container, getAction) {
    if (!container || container.__ssTreeDelegated) return;
    container.__ssTreeDelegated = true;
    container.addEventListener('click', (e) => {
      const showKilledBtn = e.target.closest('#ov-hier-show-killed');
      if (showKilledBtn && container.contains(showKilledBtn)) {
        state.showKilled = true;
        getAction()?.({ type: 'rerender' });
        return;
      }

      const moreBtn = e.target.closest('[data-org-more]');
      if (moreBtn && container.contains(moreBtn)) {
        getAction()?.({ type: 'switchTab', tab: 'hierarchy' });
        return;
      }

      const toggleBtn = e.target.closest('[data-toggle-node]');
      if (toggleBtn && container.contains(toggleBtn)) {
        e.stopPropagation();
        const name = toggleBtn.dataset.toggleNode;
        if (state.collapsedNodes.has(name)) state.collapsedNodes.delete(name);
        else state.collapsedNodes.add(name);
        const treeSlot = container.querySelector('#hier-tree-slot');
        if (treeSlot) renderHierarchyTreeOnly(container);
        else getAction()?.({ type: 'rerender' });
        return;
      }

      const msgBtn = e.target.closest('[data-msg-agent]');
      if (msgBtn && container.contains(msgBtn)) {
        e.stopPropagation();
        getAction()?.({ type: 'message', agent: msgBtn.dataset.msgAgent });
        return;
      }

      const filterBtn = e.target.closest('[data-filter-agent]');
      if (filterBtn && container.contains(filterBtn)) {
        e.stopPropagation();
        getAction()?.({ type: 'filterBoard', agent: filterBtn.dataset.filterAgent });
        return;
      }

      const inspectBtn = e.target.closest('[data-inspect-session]');
      if (inspectBtn && container.contains(inspectBtn)) {
        e.stopPropagation();
        getAction()?.({
          type: 'inspectSession',
          id: inspectBtn.dataset.inspectSession,
          parentId: state.snap?.swarmId || '',
          parentTitle: state.snap?.title || '',
        });
        return;
      }

      const openBtn = e.target.closest('[data-open-conv]');
      if (openBtn && container.contains(openBtn)) {
        e.stopPropagation();
        if (window.sidecar?.ui?.toggleConversation) {
          window.sidecar.ui.toggleConversation(openBtn.dataset.openConv);
        }
      }
    });
  }

  function renderCompactHierarchy(container, { maxHeight = 320, onAction } = {}) {
    if (!container) return;
    if (!state.snap) {
      container.innerHTML = `<p class="muted">No agents loaded.</p>`;
      return;
    }
    container.__ssHierAction = onAction;
    ensureTreeDelegation(container, () => container.__ssHierAction);

    const memberMap = getMemberMap();
    const showKilled = getEffectiveShowKilled();
    const treeHtml = renderTreeNodes(state.snap.hierarchy || [], memberMap, {
      compact: true,
      showKilled,
    });
    const counts = state.snap?.counts || { killed: 0, total: 0 };
    const hiddenNote = !showKilled && counts.killed > 0
      ? `<button type="button" class="btn-ghost sm" id="ov-hier-show-killed" style="width:100%;margin-top:6px">Show ${counts.killed} completed / killed agents</button>`
      : '';
    container.innerHTML =
      `<div style="max-height:${maxHeight}px;overflow-y:auto;padding-right:2px">` +
      (treeHtml ? `<ul class="tree-root">${treeHtml}</ul>` : `<p class="muted">All members are killed.</p>`) +
      hiddenNote +
      `</div>`;
  }

  function renderHierarchyTreeOnly(container) {
    const slot = container.querySelector('#hier-tree-slot');
    if (!slot || !state.snap) return;

    const memberMap = getMemberMap();
    const showKilled = getEffectiveShowKilled();
    const counts = state.snap.counts || { active: 0, waiting: 0, killed: 0, total: 0 };

    const labelMap = {
      all: `All (${counts.total})`,
      working: `Active (${counts.active})`,
      waiting: `Waiting (${counts.waiting})`,
      killed: `Killed (${counts.killed})`,
    };
    container.querySelectorAll('[data-hstatus]').forEach((btn) => {
      const st = btn.dataset.hstatus;
      btn.classList.toggle('active', state.hierarchyStatus === st);
      if (labelMap[st]) btn.textContent = labelMap[st];
    });

    const toggleKilledBtn = container.querySelector('#hier-toggle-killed');
    if (toggleKilledBtn) {
      toggleKilledBtn.classList.toggle('active', showKilled);
      toggleKilledBtn.textContent = `${showKilled ? 'Showing' : 'Show'} killed (${counts.killed})`;
    }

    const searchInput = container.querySelector('#hier-search');
    if (searchInput && document.activeElement !== searchInput && searchInput.value !== state.hierarchySearch) {
      searchInput.value = state.hierarchySearch;
    }

    const treeHtml = renderTreeNodes(state.snap.hierarchy || [], memberMap, {
      compact: false,
      query: state.hierarchySearch,
      status: state.hierarchyStatus,
      showKilled,
    });
    slot.innerHTML = treeHtml
      ? `<ul class="tree-root">${treeHtml}</ul>`
      : `<p class="muted" style="padding:18px 0;text-align:center">No agents match your filter.</p>`;
  }

  function renderHierarchyTab(container, onAction) {
    if (!state.snap) {
      delete container.dataset.hierSwarmId;
      container.innerHTML = '';
      return;
    }
    container.__ssHierAction = onAction;
    ensureTreeDelegation(container, () => container.__ssHierAction);

    const existingShell = container.querySelector('[data-hier-shell]');
    if (!existingShell || container.dataset.hierSwarmId !== state.snap.swarmId) {
      const counts = state.snap.counts || { active: 0, waiting: 0, killed: 0, total: 0 };
      const showKilled = getEffectiveShowKilled();

      container.innerHTML =
        `<div class="card" data-hier-shell="1">` +
        `<div class="toolbar-row">` +
        `<div class="filter-group">` +
        `<div class="search-box">` +
        `<svg class="icon-xs" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.2"/><path d="M10.4 10.4L13.5 13.5"/></svg>` +
        `<input id="hier-search" type="search" placeholder="Filter agents…" value="${esc(state.hierarchySearch)}">` +
        `</div>` +
        `<div class="segmented" role="group" aria-label="Status filter">` +
        `<button type="button" class="seg-btn ${state.hierarchyStatus === 'all' ? 'active' : ''}" data-hstatus="all">All (${counts.total})</button>` +
        `<button type="button" class="seg-btn ${state.hierarchyStatus === 'working' ? 'active' : ''}" data-hstatus="working">Active (${counts.active})</button>` +
        `<button type="button" class="seg-btn ${state.hierarchyStatus === 'waiting' ? 'active' : ''}" data-hstatus="waiting">Waiting (${counts.waiting})</button>` +
        `<button type="button" class="seg-btn ${state.hierarchyStatus === 'killed' ? 'active' : ''}" data-hstatus="killed">Killed (${counts.killed})</button>` +
        `</div>` +
        `</div>` +
        `<div class="filter-group">` +
        `<button type="button" class="btn-ghost sm ${showKilled ? 'active' : ''}" id="hier-toggle-killed">${showKilled ? 'Showing' : 'Show'} killed (${counts.killed})</button>` +
        `<button type="button" class="btn-ghost sm" id="hier-expand-all">Expand all</button>` +
        `<button type="button" class="btn-ghost sm" id="hier-collapse-helpers">Collapse subtrees</button>` +
        `</div>` +
        `</div>` +
        `<div id="hier-tree-slot"></div>` +
        `</div>`;

      container.dataset.hierSwarmId = state.snap.swarmId;

      const searchInput = container.querySelector('#hier-search');
      searchInput?.addEventListener('input', (e) => {
        const val = e.target.value;
        if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(() => {
          searchDebounceTimer = null;
          state.hierarchySearch = val;
          renderHierarchyTreeOnly(container);
        }, 120);
      });

      container.querySelectorAll('[data-hstatus]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.hierarchyStatus = btn.dataset.hstatus;
          if (state.hierarchyStatus === 'killed') state.showKilled = true;
          renderHierarchyTreeOnly(container);
        });
      });

      container.querySelector('#hier-toggle-killed')?.addEventListener('click', () => {
        state.showKilled = !getEffectiveShowKilled();
        renderHierarchyTreeOnly(container);
      });

      container.querySelector('#hier-expand-all')?.addEventListener('click', () => {
        state.collapsedNodes.clear();
        renderHierarchyTreeOnly(container);
      });

      container.querySelector('#hier-collapse-helpers')?.addEventListener('click', () => {
        for (const m of state.snap.members || []) {
          if (m.role !== 'coordinator') state.collapsedNodes.add(m.name);
        }
        renderHierarchyTreeOnly(container);
      });
    }

    renderHierarchyTreeOnly(container);
  }

  function renderOrgDiagram(container, { onAction } = {}) {
    if (!container || !state.snap) {
      if (container) container.innerHTML = '';
      return;
    }
    container.__ssHierAction = onAction;
    ensureTreeDelegation(container, () => container.__ssHierAction);

    const memberMap = getMemberMap();
    const roots = state.snap.hierarchy || [];
    const rootNode = roots[0];
    const rootMember = rootNode ? memberMap.get(rootNode.name) : state.snap.members?.[0];
    if (!rootMember) {
      container.innerHTML = `<p class="muted">No agents loaded.</p>`;
      return;
    }

    const pickNodeHtml = (m, isRoot = false) => {
      const canOpen = Boolean(window.sidecar?.ui?.toggleConversation && m.conversation_id);
      return (
        `<div class="org-pill-node ${isRoot ? 'root' : ''}" data-org-agent="${esc(m.name)}" title="${esc(m.name)} (${esc(m.status)})">` +
        `<span class="state-dot ${esc(m.status)}"></span>` +
        `<span class="org-pill-name">${esc(m.name)}</span>` +
        `<span class="spacer"></span>` +
        (m.modelLabel ? `<span class="org-pill-model">${esc(m.modelLabel)}</span>` : '') +
        (canOpen
          ? `<button type="button" class="agent-act-btn" data-open-conv="${esc(m.conversation_id)}" title="Open chat" style="width:18px;height:18px">${CHAT_ICON}</button>`
          : `<button type="button" class="agent-act-btn" data-msg-agent="${esc(m.name)}" title="Message @${esc(m.name)}" style="width:18px;height:18px">${CHAT_ICON}</button>`) +
        `</div>`
      );
    };

    const allKids = (rootNode?.children || []).map((ch) => ({ node: ch, m: memberMap.get(ch.name) })).filter((x) => x.m);
    const rankedKids = [...allKids].sort((a, b) => {
      const sr = (a.m.status === 'working' ? 0 : a.m.status === 'waiting' ? 1 : 2) - (b.m.status === 'working' ? 0 : b.m.status === 'waiting' ? 1 : 2);
      return sr !== 0 ? sr : b.m.posts - a.m.posts;
    });
    const shownKids = rankedKids.slice(0, 6);
    const hiddenCount = Math.max(0, (state.snap.counts?.total || 0) - 1 - shownKids.length);

    const colsHtml = shownKids.map(({ node, m }) => {
      const subKids = (node.children || []).map((sk) => memberMap.get(sk.name)).filter(Boolean).slice(0, 2);
      return (
        `<div class="org-col">` +
        pickNodeHtml(m, false) +
        (subKids.length ? `<div class="org-sub-kids">${subKids.map((sm) => pickNodeHtml(sm, false)).join('')}</div>` : '') +
        `</div>`
      );
    }).join('');

    container.innerHTML =
      `<div class="org-diagram">` +
      pickNodeHtml(rootMember, true) +
      (shownKids.length
        ? `<div class="org-stem-v"></div><div class="org-branches-wrap"><div class="org-grid">${colsHtml}</div></div>`
        : '') +
      (hiddenCount > 0
        ? `<div class="org-more-row"><button type="button" class="btn-ghost sm" data-org-more="1">+${hiddenCount} more agents · Open tree</button></div>`
        : '') +
      `</div>`;
  }

  Object.assign(SS, { renderCompactHierarchy, renderOrgDiagram, renderHierarchyTab });
})();
