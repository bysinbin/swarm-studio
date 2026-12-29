/**
 * Rich Message Board renderer with channel tabs, search/filter drawer,
 * XSS-safe cached Markdown + code highlighting, windowed tail rendering,
 * debounced search (stable focus), event delegation, #seq jump pills,
 * unread divider, and lazy earlier-history pagination.
 */
(() => {
  const SS = window.SwarmStudio;
  const { apiGet, copyCodeBlock, esc, fmtFull, fmtTime, getMemberMap, rebuildAllMessages, renderMarkdown, state } = SS;

  let filterDrawerOpen = false;
  let loadingEarlier = false;
  let searchDebounceTimer = null;

  function matchesBoardFilters(m) {
    if (state.boardChannel && m.channel !== state.boardChannel) return false;
    if (state.boardFrom && m.agent !== state.boardFrom) return false;
    if (state.boardTo) {
      if (!m.all && !(m.mentions || []).includes(state.boardTo)) return false;
    }
    if (state.boardKind === 'done' && !m.isDone) return false;
    if (state.boardKind === 'blocked' && !m.isBlocked) return false;
    if (state.boardKind === 'brief' && m.kind !== 'brief') return false;
    if (state.boardSearch) {
      const q = state.boardSearch.toLowerCase();
      const hay = `${m.agent} ${m.text} #${m.seq}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function buildNamesIndex(members) {
    const knownNamesSet = new Set(members.map((m) => String(m.name || '').toLowerCase()));
    return { knownNamesSet, knownNamesList: Array.from(knownNamesSet) };
  }

  function renderMessageCard(m, memberMap, members, namesIdx, maxSeq, { compact = false } = {}) {
    const author = memberMap.get(m.agent);
    const roleClass = author?.role === 'coordinator'
      ? 'role-coordinator'
      : author?.role === 'monitor'
      ? 'role-monitor'
      : 'role-worker';
    const mentionsMe = state.snap?.viewerMember && (m.mentions || []).includes(state.snap.viewerMember);
    const isLong = !compact && (m.text.length > 680 || m.text.split('\n').length > 14);
    const expanded = state.expandedMsgs.has(m.seq);
    const highlighted = state.highlightSeq === m.seq;

    const chips = [];
    if (m.kind === 'brief') chips.push(`<span class="badge role">brief</span>`);
    if (m.isDone) chips.push(`<span class="badge done">done</span>`);
    if (m.isBlocked) chips.push(`<span class="badge blocked">blocked</span>`);
    if (m.channel && m.channel !== 'main') chips.push(`<span class="badge">#${esc(m.channel)}</span>`);

    const recipients = (m.mentions || []).slice(0, 4);
    const recipientStr = m.all
      ? `→ @all`
      : recipients.length
      ? `→ ${recipients.map((r) => `@${esc(r)}`).join(' ')}${(m.mentions || []).length > 4 ? '…' : ''}`
      : '';

    const textForBody = compact && m.text.length > 320
      ? m.text.slice(0, 320).replace(/\s+\S*$/, '').replace(/[`*_~]+$/g, '') + '…'
      : m.text;

    const cacheKey = `${state.snap?.swarmId || ''}:${m.seq}:${m.text.length}:${compact ? 1 : 0}:${members.length}`;
    const bodyHtml = renderMarkdown(textForBody, {
      members,
      knownNamesSet: namesIdx.knownNamesSet,
      knownNamesList: namesIdx.knownNamesList,
      maxSeq,
      cacheKey,
    });

    return (
      `<article class="msg-card ${roleClass} ${m.isBlocked ? 'is-blocked' : ''} ${mentionsMe ? 'mentions-me' : ''} ${highlighted ? 'highlight' : ''}" data-seq="${m.seq}">` +
      `<div class="msg-head">` +
      `<span class="msg-author">${esc(m.agent)}</span>` +
      (recipientStr ? `<span class="muted mono" style="font-size:10.5px">${recipientStr}</span>` : '') +
      chips.join('') +
      `<span class="spacer"></span>` +
      `<span class="msg-time" title="${esc(fmtFull(m.ts) || m.time)}">${esc(fmtTime(m.ts) || m.time)}</span>` +
      `<button type="button" class="seq-pill" data-jump-seq="${m.seq}" title="Post #${m.seq}">#${m.seq}</button>` +
      `</div>` +
      `<div class="msg-body ${isLong && !expanded ? 'collapsed' : ''}">${bodyHtml}</div>` +
      (isLong
        ? `<button type="button" class="show-more-btn" data-toggle-expand="${m.seq}">${expanded ? 'Show less' : 'Show more'}</button>`
        : '') +
      `</article>`
    );
  }

  function ensureBoardDelegation(targetEl, getAction, extraHandler) {
    if (!targetEl || targetEl.__ssBoardDelegated) return;
    targetEl.__ssBoardDelegated = true;
    targetEl.addEventListener('click', (e) => {
      if (extraHandler && extraHandler(e)) return;

      const copyBtn = e.target.closest('[data-copy-code]');
      if (copyBtn && targetEl.contains(copyBtn)) {
        copyCodeBlock(copyBtn, targetEl);
        return;
      }

      const expandBtn = e.target.closest('[data-toggle-expand]');
      if (expandBtn && targetEl.contains(expandBtn)) {
        const seq = Number(expandBtn.dataset.toggleExpand);
        const nowExpanded = !state.expandedMsgs.has(seq);
        if (nowExpanded) state.expandedMsgs.add(seq);
        else state.expandedMsgs.delete(seq);
        const body = expandBtn.closest('.msg-card')?.querySelector('.msg-body');
        if (body) body.classList.toggle('collapsed', !nowExpanded);
        expandBtn.textContent = nowExpanded ? 'Show less' : 'Show more';
        return;
      }

      const mentionBtn = e.target.closest('[data-mention]');
      if (mentionBtn && targetEl.contains(mentionBtn)) {
        const agent = mentionBtn.dataset.mention;
        if (agent && agent !== 'all') getAction()?.({ type: 'filterBoard', agent });
        return;
      }

      const jumpBtn = e.target.closest('[data-jump-seq]');
      if (jumpBtn && targetEl.contains(jumpBtn)) {
        getAction()?.({ type: 'jumpSeq', seq: Number(jumpBtn.dataset.jumpSeq) });
      }
    });
  }

  function renderCompactBoard(container, { limit = 4, onAction } = {}) {
    if (!container) return;
    if (!state.snap) {
      container.innerHTML = `<p class="muted">No messages.</p>`;
      return;
    }
    container.__ssBoardCompactAction = onAction;
    ensureBoardDelegation(container, () => container.__ssBoardCompactAction);

    const memberMap = getMemberMap();
    const members = state.snap.members || [];
    const namesIdx = buildNamesIndex(members);
    const maxSeq = state.snap.head || 0;
    const recent = state.allMessages.filter((m) => m.kind !== 'control').slice(-limit).reverse();
    container.innerHTML = recent.length
      ? `<div class="feed-list">${recent.map((m) => renderMessageCard(m, memberMap, members, namesIdx, maxSeq, { compact: true })).join('')}</div>`
      : `<p class="muted">No board messages yet.</p>`;
  }

  async function loadEarlier(fromSeq = 0) {
    if (loadingEarlier || !state.snap || state.messagesOffset <= 0) return;
    loadingEarlier = true;
    try {
      const qs = new URLSearchParams({
        swarmId: state.snap.swarmId,
        before: String(state.messagesOffset),
        limit: '150',
      });
      if (fromSeq > 0) qs.set('fromSeq', String(fromSeq));
      const data = await apiGet(`/api/swarm/messages?${qs.toString()}`);
      if (Array.isArray(data.messages) && data.messages.length) {
        state.extraMessages = [...data.messages, ...state.extraMessages];
        state.messagesOffset = Number(data.offset) || 0;
        rebuildAllMessages();
      }
    } finally {
      loadingEarlier = false;
    }
  }

  function getActiveFiltersCount() {
    return [state.boardFrom, state.boardTo, state.boardKind, state.boardSearch, state.boardChannel].filter(Boolean).length;
  }

  function updateBoardToolbarState(container, filteredCount) {
    const activeFiltersCount = getActiveFiltersCount();
    const toggleBtn = container.querySelector('#board-filter-toggle');
    if (toggleBtn) {
      toggleBtn.classList.toggle('active', filterDrawerOpen || activeFiltersCount > 0);
      toggleBtn.textContent = `Filters${activeFiltersCount ? ` (${activeFiltersCount})` : ''}`;
    }
    const clearBtn = container.querySelector('#board-clear-filters');
    if (clearBtn) clearBtn.classList.toggle('hidden', activeFiltersCount === 0);

    const countEl = container.querySelector('#board-post-count');
    if (countEl && typeof filteredCount === 'number') {
      countEl.textContent = `${filteredCount}/${state.snap?.totalMessages ?? 0} posts`;
    }

    container.querySelectorAll('[data-channel]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.channel === state.boardChannel);
    });

    const searchEl = container.querySelector('#board-search');
    if (searchEl && document.activeElement !== searchEl && searchEl.value !== state.boardSearch) {
      searchEl.value = state.boardSearch;
    }

    renderBoardDrawer(container);
  }

  function renderBoardDrawer(container) {
    const slot = container.querySelector('#board-drawer-slot');
    if (!slot) return;
    if (!filterDrawerOpen) {
      if (slot.innerHTML) slot.innerHTML = '';
      return;
    }
    const members = state.snap?.members || [];
    if (!slot.querySelector('.filter-drawer')) {
      const agentOpts = members.map((m) => `<option value="${esc(m.name)}">${esc(m.name)}</option>`).join('');
      slot.innerHTML =
        `<div class="filter-drawer">` +
        `<select id="bf-from" aria-label="From agent"><option value="">From: anyone</option>${agentOpts}</select>` +
        `<select id="bf-to" aria-label="To agent"><option value="">To: anyone</option>${agentOpts}</select>` +
        `<select id="bf-kind" aria-label="Message kind">` +
        `<option value="">Type: all</option>` +
        `<option value="done">Done / Pass</option>` +
        `<option value="blocked">Blocked / Error</option>` +
        `<option value="brief">Briefs</option>` +
        `</select>` +
        `</div>`;
    }
    const bfFrom = slot.querySelector('#bf-from');
    const bfTo = slot.querySelector('#bf-to');
    const bfKind = slot.querySelector('#bf-kind');
    if (bfFrom && bfFrom.value !== state.boardFrom) bfFrom.value = state.boardFrom;
    if (bfTo && bfTo.value !== state.boardTo) bfTo.value = state.boardTo;
    if (bfKind && bfKind.value !== state.boardKind) bfKind.value = state.boardKind;
  }

  function renderBoardFeed(container) {
    const feedSlot = container.querySelector('#board-feed-slot');
    if (!feedSlot || !state.snap) return;

    const memberMap = getMemberMap();
    const members = state.snap.members || [];
    const namesIdx = buildNamesIndex(members);
    const maxSeq = state.snap.head || 0;
    const filtered = state.allMessages.filter(matchesBoardFilters);

    if (state.highlightSeq) {
      const idx = filtered.findIndex((m) => m.seq === state.highlightSeq);
      if (idx >= 0) {
        const needed = filtered.length - idx + 10;
        if (needed > (state.boardRenderLimit || 60)) {
          state.boardRenderLimit = needed;
        }
      }
    }

    const limit = Math.max(60, state.boardRenderLimit || 60);
    const visible = filtered.length > limit ? filtered.slice(-limit) : filtered;
    const hiddenInWindow = Math.max(0, filtered.length - visible.length);

    updateBoardToolbarState(container, filtered.length);

    const feedItems = [];
    let unreadInserted = false;
    for (const m of visible) {
      if (!unreadInserted && state.snap.firstUnreadSeq && m.seq >= state.snap.firstUnreadSeq) {
        feedItems.push(`<div class="unread-divider">New since last read</div>`);
        unreadInserted = true;
      }
      feedItems.push(renderMessageCard(m, memberMap, members, namesIdx, maxSeq));
    }

    const loadEarlierHtml = state.messagesOffset > 0
      ? `<button id="board-load-earlier" type="button" class="btn-ghost load-earlier-btn">${loadingEarlier ? 'Loading…' : `Load earlier posts (${state.messagesOffset} older)`}</button>`
      : '';
    const showMoreWindowHtml = hiddenInWindow > 0
      ? `<button id="board-show-more-window" type="button" class="btn-ghost load-earlier-btn">Show ${Math.min(60, hiddenInWindow)} older posts (${hiddenInWindow} more loaded)</button>`
      : '';

    feedSlot.innerHTML =
      loadEarlierHtml +
      showMoreWindowHtml +
      (feedItems.length
        ? `<div class="feed-list">${feedItems.join('')}</div>`
        : `<div class="card" style="text-align:center;color:var(--ss-text-muted);padding:26px">No posts match current filters.</div>`);

    if (state.highlightSeq) {
      const seq = state.highlightSeq;
      requestAnimationFrame(() => {
        const scroller = document.getElementById('main-content');
        const target = feedSlot.querySelector(`[data-seq="${seq}"]`);
        if (target && scroller) {
          const sRect = scroller.getBoundingClientRect();
          const tRect = target.getBoundingClientRect();
          const delta = tRect.top - sRect.top - Math.max(76, sRect.height * 0.25);
          scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + delta), behavior: 'smooth' });
        } else if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    }
  }

  function renderBoardTab(container, onAction) {
    if (!state.snap) {
      delete container.dataset.boardShellKey;
      container.innerHTML = '';
      return;
    }

    container.__ssBoardAction = onAction;
    const channels = state.snap.channels || [];
    const shellKey = `${state.snap.swarmId}:${channels.map((c) => `${c.name}:${c.count}`).join(',')}:${(state.snap.members || []).length}`;
    const existingShell = container.querySelector('[data-board-shell]');

    if (!existingShell || container.dataset.boardShellKey !== shellKey) {
      const prevSearchFocused = document.activeElement?.id === 'board-search';
      const prevSelStart = prevSearchFocused ? document.activeElement.selectionStart : null;
      const prevSelEnd = prevSearchFocused ? document.activeElement.selectionEnd : null;

      const channelHtml = channels.length > 1
        ? `<div class="channel-tabs">` +
          `<button type="button" class="channel-pill ${state.boardChannel === '' ? 'active' : ''}" data-channel="">All (${state.allMessages.length})</button>` +
          channels.map((c) => `<button type="button" class="channel-pill ${state.boardChannel === c.name ? 'active' : ''}" data-channel="${esc(c.name)}">#${esc(c.name)} (${c.count})</button>`).join('') +
          `</div>`
        : '';

      container.innerHTML =
        `<div class="board-shell" data-board-shell="1">` +
        `<div class="board-toolbar">` +
        `<div class="toolbar-row" style="margin-bottom:0">` +
        `<div class="filter-group" style="flex:1;min-width:180px">` +
        `<div class="search-box" style="flex:1;max-width:380px">` +
        `<svg class="icon-xs" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.2"/><path d="M10.4 10.4L13.5 13.5"/></svg>` +
        `<input id="board-search" type="search" placeholder="Search messages, @agent, #seq…" value="${esc(state.boardSearch)}">` +
        `</div>` +
        `<button id="board-filter-toggle" type="button" class="btn-ghost sm">Filters</button>` +
        `<button id="board-clear-filters" type="button" class="btn-ghost sm hidden">Clear</button>` +
        `</div>` +
        `<div class="filter-group">` +
        `<span id="board-post-count" class="muted mono" style="font-size:11px"></span>` +
        `</div>` +
        `</div>` +
        channelHtml +
        `<div id="board-drawer-slot"></div>` +
        `</div>` +
        `<div id="board-feed-slot"></div>` +
        `</div>`;

      container.dataset.boardShellKey = shellKey;

      const searchEl = container.querySelector('#board-search');
      if (searchEl) {
        if (prevSearchFocused) {
          searchEl.focus();
          if (prevSelStart !== null && prevSelEnd !== null) {
            searchEl.setSelectionRange(prevSelStart, prevSelEnd);
          }
        }
        searchEl.addEventListener('input', (e) => {
          const val = e.target.value;
          if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
          searchDebounceTimer = setTimeout(() => {
            searchDebounceTimer = null;
            state.boardSearch = val;
            state.boardRenderLimit = 60;
            renderBoardFeed(container);
          }, 140);
        });
      }

      container.querySelector('#board-filter-toggle')?.addEventListener('click', () => {
        filterDrawerOpen = !filterDrawerOpen;
        updateBoardToolbarState(container);
      });

      container.querySelector('#board-clear-filters')?.addEventListener('click', () => {
        if (searchDebounceTimer) {
          clearTimeout(searchDebounceTimer);
          searchDebounceTimer = null;
        }
        state.boardChannel = '';
        state.boardSearch = '';
        state.boardFrom = '';
        state.boardTo = '';
        state.boardKind = '';
        state.boardRenderLimit = 60;
        const sEl = container.querySelector('#board-search');
        if (sEl) sEl.value = '';
        renderBoardFeed(container);
      });

      container.querySelectorAll('[data-channel]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.boardChannel = btn.dataset.channel;
          state.boardRenderLimit = 60;
          renderBoardFeed(container);
        });
      });

      const drawerSlot = container.querySelector('#board-drawer-slot');
      drawerSlot?.addEventListener('change', (e) => {
        if (e.target.id === 'bf-from') state.boardFrom = e.target.value;
        else if (e.target.id === 'bf-to') state.boardTo = e.target.value;
        else if (e.target.id === 'bf-kind') state.boardKind = e.target.value;
        else return;
        state.boardRenderLimit = 60;
        renderBoardFeed(container);
      });

      const feedSlot = container.querySelector('#board-feed-slot');
      ensureBoardDelegation(feedSlot, () => container.__ssBoardAction, (e) => {
        const moreWinBtn = e.target.closest('#board-show-more-window');
        if (moreWinBtn && feedSlot.contains(moreWinBtn)) {
          state.boardRenderLimit = (state.boardRenderLimit || 60) + 60;
          renderBoardFeed(container);
          return true;
        }
        const earlierBtn = e.target.closest('#board-load-earlier');
        if (earlierBtn && feedSlot.contains(earlierBtn)) {
          earlierBtn.textContent = 'Loading…';
          loadEarlier().then(() => {
            state.boardRenderLimit = (state.boardRenderLimit || 60) + 150;
            renderBoardFeed(container);
          });
          return true;
        }
        return false;
      });
    }

    renderBoardFeed(container);
  }

  Object.assign(SS, { renderCompactBoard, renderBoardTab, loadEarlier });
})();
