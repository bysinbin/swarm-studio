/**
 * Horizontal per-agent Swimlane Timeline & unified Replay transport controls.
 * Uses a single overlay playhead and zero-rebuild playhead/ticker updates so
 * scrubbing & playback stay silky smooth even on 130+ agent swarms.
 */
(() => {
  const SS = window.SwarmStudio;
  const { esc, fmtClockOnly, fmtTime, getEffectiveTimelineHideInactive, state } = SS;

  let replayTimer = null;
  let sliderRafId = 0;
  let timelineScrubbing = false;

  function stopReplayTimer() {
    if (replayTimer) {
      clearInterval(replayTimer);
      replayTimer = null;
    }
  }

  function isTimelineScrubbing() {
    return timelineScrubbing;
  }

  function toggleReplayPlay(onTick) {
    state.replayPlaying = !state.replayPlaying;
    stopReplayTimer();
    if (state.replayPlaying) {
      state.replayLive = false;
      const total = state.allMessages.length;
      if (total > 0 && state.replayIndex >= total - 1) state.replayIndex = 0;
      const interval = Math.max(160, Math.round(900 / (state.replaySpeed || 1)));
      replayTimer = setInterval(() => {
        if (state.replayIndex < state.allMessages.length - 1) {
          state.replayIndex++;
          onTick?.();
        } else {
          state.replayPlaying = false;
          stopReplayTimer();
          onTick?.();
        }
      }, interval);
    }
    onTick?.();
  }

  function getVisibleLanes(timeline, hideInactive) {
    const all = timeline?.lanes || [];
    if (!hideInactive) return all;
    const hasLive = all.some((lane) => lane.status !== 'killed');
    return hasLive ? all.filter((lane) => lane.status !== 'killed') : all;
  }

  function buildLanesHtml(timeline, { maxLanes = 0, lanesOverride = null, includePlayhead = false, playheadPct = null } = {}) {
    const sourceLanes = lanesOverride || timeline.lanes || [];
    const lanes = maxLanes > 0 ? sourceLanes.slice(0, maxLanes) : sourceLanes;
    const range = Math.max(1, timeline.maxTs - timeline.minTs);
    const pct = (ts) => Math.max(0, Math.min(100, ((ts - timeline.minTs) / range) * 100));

    const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => fmtClockOnly(timeline.minTs + range * f));

    const rows = lanes.map((lane) => {
      const spansHtml = (lane.spans || []).map((sp) => {
        const left = pct(sp.startTs);
        const width = Math.max(1.2, pct(sp.endTs) - left);
        return `<span class="lane-span ${esc(sp.kind)}" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%" title="${esc(lane.agent)}: ${sp.count} post(s)"></span>`;
      }).join('');

      const dotsHtml = (lane.posts || []).map((p) => {
        const left = pct(p.ts);
        const cls = p.isBlocked ? 'blocked' : p.isDone ? 'done' : p.kind === 'brief' ? 'brief' : '';
        return (
          `<button type="button" class="lane-dot ${cls}" style="left:${left.toFixed(2)}%" ` +
          `data-jump-seq="${p.seq}" title="#${p.seq} ${esc(lane.agent)} (${esc(fmtTime(p.ts))}): ${esc(p.preview)}"></button>`
        );
      }).join('');

      return (
        `<div class="lane-row">` +
        `<div class="lane-name" title="${esc(lane.agent)}"><span class="state-dot ${esc(lane.status)}"></span><span>${esc(lane.agent)}</span></div>` +
        `<div class="lane-track">${spansHtml}${dotsHtml}</div>` +
        `</div>`
      );
    }).join('');

    const playheadOverlay = includePlayhead
      ? `<div class="timeline-playhead-overlay"><span class="timeline-playhead-line" id="tl-playhead" style="${playheadPct !== null ? `left:${playheadPct.toFixed(2)}%` : 'display:none'}"></span></div>`
      : '';

    return (
      `<div class="timeline-scroll">` +
      `<div class="timeline-grid">` +
      `<div class="timeline-axis">${ticks.map((t) => `<span>${esc(t)}</span>`).join('')}</div>` +
      playheadOverlay +
      rows +
      `</div>` +
      `</div>`
    );
  }

  function renderCompactTimeline(container, { onAction } = {}) {
    if (!container) return;
    const tl = state.snap?.timeline;
    if (!tl || !tl.lanes?.length) {
      container.innerHTML = `<p class="muted">No timeline data yet.</p>`;
      return;
    }
    container.__ssCompactTlAction = onAction;
    if (!container.__ssCompactTlWired) {
      container.__ssCompactTlWired = true;
      container.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-jump-seq]');
        if (btn && container.contains(btn)) {
          container.__ssCompactTlAction?.({ type: 'jumpSeq', seq: Number(btn.dataset.jumpSeq) });
        }
      });
    }
    const latest = state.allMessages[state.allMessages.length - 1];
    container.innerHTML =
      buildLanesHtml(tl, { maxLanes: 7 }) +
      (latest
        ? `<div class="timeline-ticker mono">#${latest.seq} ${esc(latest.agent)}: ${esc(latest.text.replace(/\s+/g, ' ').slice(0, 90))}</div>`
        : '');
  }

  function computePlayheadState(tl) {
    const total = Math.max(1, state.allMessages.length);
    const idx = state.replayLive ? total - 1 : Math.max(0, Math.min(total - 1, state.replayIndex));
    const curMsg = state.allMessages[idx];
    const range = Math.max(1, tl.maxTs - tl.minTs);
    const playheadPct = curMsg && Number.isFinite(curMsg.ts)
      ? Math.max(0, Math.min(100, ((curMsg.ts - tl.minTs) / range) * 100))
      : null;
    return { total, idx, curMsg, playheadPct };
  }

  function updateTimelinePlayhead(container) {
    const tl = state.snap?.timeline;
    if (!tl || !container) return;
    const { total, idx, curMsg, playheadPct } = computePlayheadState(tl);

    const slider = container.querySelector('#rp-slider');
    if (slider) {
      const maxStr = String(Math.max(0, total - 1));
      if (slider.max !== maxStr) slider.max = maxStr;
      if (slider.value !== String(idx)) slider.value = String(idx);
    }

    const playBtn = container.querySelector('#rp-play');
    if (playBtn) {
      playBtn.textContent = state.replayPlaying ? 'Pause' : 'Play';
      playBtn.classList.toggle('active', Boolean(state.replayPlaying));
    }

    const liveBtn = container.querySelector('#rp-live');
    if (liveBtn) {
      liveBtn.classList.toggle('active', Boolean(state.replayLive));
    }

    const label = container.querySelector('#rp-label');
    if (label) {
      label.textContent = curMsg ? `#${curMsg.seq} · ${fmtTime(curMsg.ts)}` : '';
    }

    const playhead = container.querySelector('#tl-playhead');
    if (playhead) {
      if (playheadPct !== null) {
        playhead.style.display = '';
        playhead.style.left = `${playheadPct.toFixed(2)}%`;
      } else {
        playhead.style.display = 'none';
      }
    }

    const ticker = container.querySelector('#tl-ticker');
    if (ticker) {
      if (curMsg) {
        ticker.style.display = '';
        ticker.innerHTML =
          `<button type="button" class="seq-pill" data-jump-seq="${curMsg.seq}">#${curMsg.seq}</button> ` +
          `<strong>${esc(curMsg.agent)}</strong>: ` +
          `${esc(curMsg.text.replace(/\s+/g, ' ').slice(0, 160))}`;
      } else {
        ticker.style.display = 'none';
        ticker.innerHTML = '';
      }
    }
  }

  function renderTimelineTab(container, onAction) {
    const tl = state.snap?.timeline;
    if (!tl || !tl.lanes?.length) {
      delete container.dataset.tlSig;
      container.innerHTML = `<div class="card"><p class="muted" style="text-align:center;padding:24px">No timestamped posts for timeline yet.</p></div>`;
      return;
    }

    container.__ssTimelineAction = onAction;
    const hideInactive = getEffectiveTimelineHideInactive();
    const visibleLanes = getVisibleLanes(tl, hideInactive);
    const activeCountWhenHidden = getVisibleLanes(tl, true).length;
    const inactiveCount = Math.max(0, tl.lanes.length - activeCountWhenHidden);
    const lanesSig = `${state.snap?.swarmId}:${state.snap?.head}:${hideInactive}:${visibleLanes.length}:${tl.minTs}:${tl.maxTs}`;

    const existingRoot = container.querySelector('[data-tl-root]');
    if (!existingRoot || container.dataset.tlSig !== lanesSig) {
      const { total, idx, playheadPct } = computePlayheadState(tl);
      const toggleBtnHtml = inactiveCount > 0
        ? `<button type="button" class="btn-ghost sm ${hideInactive ? 'active' : ''}" id="tl-hide-inactive">${hideInactive ? `Show all (${tl.lanes.length})` : `Hide inactive (${inactiveCount})`}</button>`
        : '';

      container.innerHTML =
        `<div class="card" data-tl-root="1">` +
        `<div class="replay-bar">` +
        `<button type="button" class="btn-ghost sm" id="rp-prev" title="Previous post">◀</button>` +
        `<button type="button" class="btn-ghost sm ${state.replayPlaying ? 'active' : ''}" id="rp-play">${state.replayPlaying ? 'Pause' : 'Play'}</button>` +
        `<button type="button" class="btn-ghost sm" id="rp-next" title="Next post">▶</button>` +
        `<input type="range" class="replay-slider" id="rp-slider" min="0" max="${Math.max(0, total - 1)}" value="${idx}">` +
        `<select id="rp-speed" class="btn-ghost sm" aria-label="Replay speed">` +
        `<option value="0.5" ${state.replaySpeed === 0.5 ? 'selected' : ''}>0.5×</option>` +
        `<option value="1" ${state.replaySpeed === 1 ? 'selected' : ''}>1×</option>` +
        `<option value="2" ${state.replaySpeed === 2 ? 'selected' : ''}>2×</option>` +
        `<option value="4" ${state.replaySpeed === 4 ? 'selected' : ''}>4×</option>` +
        `</select>` +
        toggleBtnHtml +
        `<button type="button" class="btn-ghost sm ${state.replayLive ? 'active' : ''}" id="rp-live">● Live</button>` +
        `<span class="replay-label" id="rp-label"></span>` +
        `</div>` +
        buildLanesHtml(tl, { lanesOverride: visibleLanes, includePlayhead: true, playheadPct }) +
        `<div class="timeline-ticker" id="tl-ticker"></div>` +
        `</div>`;

      container.dataset.tlSig = lanesSig;

      const root = container.querySelector('[data-tl-root]');
      root?.addEventListener('click', (e) => {
        const jumpBtn = e.target.closest('[data-jump-seq]');
        if (jumpBtn && root.contains(jumpBtn)) {
          container.__ssTimelineAction?.({ type: 'jumpSeq', seq: Number(jumpBtn.dataset.jumpSeq) });
        }
      });

      const tickUpdate = () => updateTimelinePlayhead(container);

      container.querySelector('#tl-hide-inactive')?.addEventListener('click', () => {
        state.timelineHideInactive = !getEffectiveTimelineHideInactive();
        renderTimelineTab(container, container.__ssTimelineAction);
      });

      container.querySelector('#rp-prev')?.addEventListener('click', () => {
        state.replayPlaying = false;
        stopReplayTimer();
        state.replayLive = false;
        const { idx: cur } = computePlayheadState(state.snap?.timeline || tl);
        state.replayIndex = Math.max(0, cur - 1);
        tickUpdate();
      });

      container.querySelector('#rp-next')?.addEventListener('click', () => {
        state.replayPlaying = false;
        stopReplayTimer();
        state.replayLive = false;
        const { total: tot, idx: cur } = computePlayheadState(state.snap?.timeline || tl);
        state.replayIndex = Math.min(tot - 1, cur + 1);
        tickUpdate();
      });

      container.querySelector('#rp-play')?.addEventListener('click', () => {
        toggleReplayPlay(tickUpdate);
      });

      container.querySelector('#rp-live')?.addEventListener('click', () => {
        state.replayPlaying = false;
        stopReplayTimer();
        state.replayLive = true;
        state.replayIndex = Math.max(0, state.allMessages.length - 1);
        tickUpdate();
      });

      container.querySelector('#rp-speed')?.addEventListener('change', (e) => {
        state.replaySpeed = Number(e.target.value) || 1;
        if (state.replayPlaying) {
          state.replayPlaying = false;
          toggleReplayPlay(tickUpdate);
        }
      });

      const slider = container.querySelector('#rp-slider');
      if (slider) {
        slider.addEventListener('pointerdown', () => { timelineScrubbing = true; });
        const endScrub = () => { timelineScrubbing = false; };
        slider.addEventListener('pointerup', endScrub);
        slider.addEventListener('pointercancel', endScrub);
        slider.addEventListener('change', endScrub);
        slider.addEventListener('input', (e) => {
          state.replayPlaying = false;
          stopReplayTimer();
          state.replayLive = false;
          state.replayIndex = Number(e.target.value) || 0;
          if (!sliderRafId) {
            sliderRafId = requestAnimationFrame(() => {
              sliderRafId = 0;
              tickUpdate();
            });
          }
        });
      }
    }

    updateTimelinePlayhead(container);
  }

  Object.assign(SS, {
    renderCompactTimeline,
    renderTimelineTab,
    updateTimelinePlayhead,
    toggleReplayPlay,
    stopReplayTimer,
    isTimelineScrubbing,
  });
})();
