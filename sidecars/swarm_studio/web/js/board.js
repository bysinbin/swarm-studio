/**
 * Rich Message Board renderer with channel tabs, search/filter drawer,
 * XSS-safe Markdown + code highlighting, #seq jump pills, unread divider,
 * and lazy earlier-history pagination.
 */
(() => {
  const SS = window.SwarmStudio;
  const { apiGet, copyCodeBlock, esc, fmtFull, fmtTime, getMemberMap, rebuildAllMessages, renderMarkdown, state } = SS;

  let filterDrawerOpen = false;
  let loadingEarlier = false;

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

  function renderMessageCard(m, memberMap, members, maxSeq, { compact = false } = {}) {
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
      `<div class="msg-body ${isLong && !expanded ? 'collapsed' : ''}">${renderMarkdown(textForBody, { members, maxSeq })}</div>` +
      (isLong
        ? `<button type="button" class="show-more-btn" data-toggle-expand="${m.seq}">${expanded ? 'Show less' : 'Show more'}</button>`
        : '') +
      `</article>`
    );
  }

  function wireBoardBodyEvents(container, onAction) {
    container.querySelectorAll('[data-copy-code]').forEach((btn) => {
      btn.addEventListener('click', () => copyCodeBlock(btn, container));
    });
    container.querySelectorAll('[data-toggle-expand]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const seq = Number(btn.dataset.toggleExpand);
        if (state.expandedMsgs.has(seq)) state.expandedMsgs.delete(seq);
        else state.expandedMsgs.add(seq);
        onAction?.({ type: 'rerender' });
      });
    });
    container.querySelectorAll('[data-mention]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const agent = btn.dataset.mention;
        if (agent && agent !== 'all') onAction?.({ type: 'filterBoard', agent });
      });
    });
    container.querySelectorAll('[data-jump-seq]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const seq = Number(btn.dataset.jumpSeq);
        onAction?.({ type: 'jumpSeq', seq });
      });
    });
  }

  function renderCompactBoard(container, { limit = 4, onAction } = {}) {
    if (!state.snap) {
      container.innerHTML = `<p class="muted">No messages.</p>`;
      return;
    }
    const memberMap = getMemberMap();
    const members = state.snap.members || [];
    const maxSeq = state.snap.head || 0;
    const recent = state.allMessages.filter((m) => m.kind !== 'control').slice(-limit).reverse();
    container.innerHTML = recent.length
      ? `<div class="feed-list">${recent.map((m) => renderMessageCard(m, memberMap, members, maxSeq, { compact: true })).join('')}</div>`
      : `<p class="muted">No board messages yet.</p>`;
    wireBoardBodyEvents(container, onAction);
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

  function renderBoardTab(container, onAction) {
    if (!state.snap) {
      container.innerHTML = '';
      return;
    }
    const memberMap = getMemberMap();
    const members = state.snap.members || [];
    const maxSeq = state.snap.head || 0;
    const channels = state.snap.channels || [];
    const filtered = state.allMessages.filter(matchesBoardFilters);
    const activeFiltersCount = [state.boardFrom, state.boardTo, state.boardKind, state.boardSearch, state.boardChannel].filter(Boolean).length;

    const channelHtml = channels.length > 1
      ? `<div class="channel-tabs">` +
        `<button type="button" class="channel-pill ${state.boardChannel === '' ? 'active' : ''}" data-channel="">All (${state.allMessages.length})</button>` +
        channels.map((c) => `<button type="button" class="channel-pill ${state.boardChannel === c.name ? 'active' : ''}" data-channel="${esc(c.name)}">#${esc(c.name)} (${c.count})</button>`).join('') +
        `</div>`
      : '';

    const agentOpts = members.map((m) => `<option value="${esc(m.name)}">${esc(m.name)}</option>`).join('');

    const feedItems = [];
    let unreadInserted = false;
    for (const m of filtered) {
      if (!unreadInserted && state.snap.firstUnreadSeq && m.seq >= state.snap.firstUnreadSeq) {
        feedItems.push(`<div class="unread-divider">New since last read</div>`);
        unreadInserted = true;
      }
      feedItems.push(renderMessageCard(m, memberMap, members, maxSeq));
    }

    container.innerHTML =
      `<div class="board-shell">` +
      `<div class="board-toolbar">` +
      `<div class="toolbar-row" style="margin-bottom:0">` +
      `<div class="filter-group" style="flex:1;min-width:180px">` +
      `<div class="search-box" style="flex:1;max-width:380px">` +
      `<svg class="icon-xs" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.2"/><path d="M10.4 10.4L13.5 13.5"/></svg>` +
      `<input id="board-search" type="search" placeholder="Search messages, @agent, #seq…" value="${esc(state.boardSearch)}">` +
      `</div>` +
      `<button id="board-filter-toggle" type="button" class="btn-ghost sm ${filterDrawerOpen || activeFiltersCount ? 'active' : ''}">Filters${activeFiltersCount ? ` (${activeFiltersCount})` : ''}</button>` +
      (activeFiltersCount ? `<button id="board-clear-filters" type="button" class="btn-ghost sm">Clear</button>` : '') +
      `</div>` +
      `<div class="filter-group">` +
      `<span class="muted mono" style="font-size:11px">${filtered.length}/${state.snap.totalMessages} posts</span>` +
      `</div>` +
      `</div>` +
      channelHtml +
      (filterDrawerOpen
        ? `<div class="filter-drawer">` +
          `<select id="bf-from" aria-label="From agent"><option value="">From: anyone</option>${agentOpts}</select>` +
          `<select id="bf-to" aria-label="To agent"><option value="">To: anyone</option>${agentOpts}</select>` +
          `<select id="bf-kind" aria-label="Message kind">` +
          `<option value="">Type: all</option>` +
          `<option value="done">Done / Pass</option>` +
          `<option value="blocked">Blocked / Error</option>` +
          `<option value="brief">Briefs</option>` +
          `</select>` +
          `</div>`
        : '') +
      `</div>` +
      (state.messagesOffset > 0
        ? `<button id="board-load-earlier" type="button" class="btn-ghost load-earlier-btn">${loadingEarlier ? 'Loading…' : `Load earlier posts (${state.messagesOffset} older)`}</button>`
        : '') +
      (feedItems.length
        ? `<div class="feed-list">${feedItems.join('')}</div>`
        : `<div class="card" style="text-align:center;color:var(--ss-text-muted);padding:26px">No posts match current filters.</div>`) +
      `</div>`;

    const bfFrom = container.querySelector('#bf-from');
    const bfTo = container.querySelector('#bf-to');
    const bfKind = container.querySelector('#bf-kind');
    if (bfFrom) {
      bfFrom.value = state.boardFrom;
      bfFrom.addEventListener('change', (e) => { state.boardFrom = e.target.value; renderBoardTab(container, onAction); });
    }
    if (bfTo) {
      bfTo.value = state.boardTo;
      bfTo.addEventListener('change', (e) => { state.boardTo = e.target.value; renderBoardTab(container, onAction); });
    }
    if (bfKind) {
      bfKind.value = state.boardKind;
      bfKind.addEventListener('change', (e) => { state.boardKind = e.target.value; renderBoardTab(container, onAction); });
    }

    const searchEl = container.querySelector('#board-search');
    if (searchEl) {
      searchEl.addEventListener('input', (e) => {
        state.boardSearch = e.target.value;
        renderBoardTab(container, onAction);
        const next = container.querySelector('#board-search');
        if (next) {
          next.focus();
          next.setSelectionRange(next.value.length, next.value.length);
        }
      });
    }

    container.querySelector('#board-filter-toggle')?.addEventListener('click', () => {
      filterDrawerOpen = !filterDrawerOpen;
      renderBoardTab(container, onAction);
    });

    container.querySelector('#board-clear-filters')?.addEventListener('click', () => {
      state.boardChannel = '';
      state.boardSearch = '';
      state.boardFrom = '';
      state.boardTo = '';
      state.boardKind = '';
      renderBoardTab(container, onAction);
    });

    container.querySelectorAll('[data-channel]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.boardChannel = btn.dataset.channel;
        renderBoardTab(container, onAction);
      });
    });

    container.querySelector('#board-load-earlier')?.addEventListener('click', async () => {
      await loadEarlier();
      renderBoardTab(container, onAction);
    });

    wireBoardBodyEvents(container, onAction);

    if (state.highlightSeq) {
      const seq = state.highlightSeq;
      requestAnimationFrame(() => {
        const scroller = document.getElementById('main-content');
        const target = container.querySelector(`[data-seq="${seq}"]`);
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

  Object.assign(SS, { renderCompactBoard, renderBoardTab, loadEarlier });
})();
