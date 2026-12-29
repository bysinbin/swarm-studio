/**
 * Horizontal per-agent Swimlane Timeline & unified Replay transport controls.
 */
(() => {
  const SS = window.SwarmStudio;
  const { esc, fmtClockOnly, fmtTime, state } = SS;

  let replayTimer = null;

  function stopReplayTimer() {
    if (replayTimer) {
      clearInterval(replayTimer);
      replayTimer = null;
    }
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

  function buildLanesHtml(timeline, playheadPct, maxLanes = 0) {
    const lanes = maxLanes > 0 ? timeline.lanes.slice(0, maxLanes) : timeline.lanes;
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

      const playhead = playheadPct !== null
        ? `<span class="lane-playhead" style="left:${playheadPct.toFixed(2)}%"></span>`
        : '';

      return (
        `<div class="lane-row">` +
        `<div class="lane-name" title="${esc(lane.agent)}"><span class="state-dot ${esc(lane.status)}"></span><span>${esc(lane.agent)}</span></div>` +
        `<div class="lane-track">${spansHtml}${dotsHtml}${playhead}</div>` +
        `</div>`
      );
    }).join('');

    return (
      `<div class="timeline-scroll">` +
      `<div class="timeline-grid">` +
      `<div class="timeline-axis">${ticks.map((t) => `<span>${esc(t)}</span>`).join('')}</div>` +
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
    const latest = state.allMessages[state.allMessages.length - 1];
    container.innerHTML =
      buildLanesHtml(tl, null, 7) +
      (latest
        ? `<div class="timeline-ticker mono">#${latest.seq} ${esc(latest.agent)}: ${esc(latest.text.replace(/\s+/g, ' ').slice(0, 90))}</div>`
        : '');
    container.querySelectorAll('[data-jump-seq]').forEach((el) => {
      el.addEventListener('click', () => onAction?.({ type: 'jumpSeq', seq: Number(el.dataset.jumpSeq) }));
    });
  }

  function renderTimelineTab(container, onAction) {
    const tl = state.snap?.timeline;
    if (!tl || !tl.lanes?.length) {
      container.innerHTML = `<div class="card"><p class="muted" style="text-align:center;padding:24px">No timestamped posts for timeline yet.</p></div>`;
      return;
    }

    const total = Math.max(1, state.allMessages.length);
    const idx = state.replayLive ? total - 1 : Math.max(0, Math.min(total - 1, state.replayIndex));
    const curMsg = state.allMessages[idx];
    const range = Math.max(1, tl.maxTs - tl.minTs);
    const playheadPct = curMsg && Number.isFinite(curMsg.ts)
      ? Math.max(0, Math.min(100, ((curMsg.ts - tl.minTs) / range) * 100))
      : null;

    container.innerHTML =
      `<div class="card">` +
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
      `<button type="button" class="btn-ghost sm ${state.replayLive ? 'active' : ''}" id="rp-live">● Live</button>` +
      `<span class="replay-label">${curMsg ? `#${curMsg.seq} · ${esc(fmtTime(curMsg.ts))}` : ''}</span>` +
      `</div>` +
      buildLanesHtml(tl, playheadPct) +
      (curMsg
        ? `<div class="timeline-ticker">` +
          `<button type="button" class="seq-pill" data-jump-seq="${curMsg.seq}">#${curMsg.seq}</button> ` +
          `<strong>${esc(curMsg.agent)}</strong>: ` +
          `${esc(curMsg.text.replace(/\s+/g, ' ').slice(0, 160))}` +
          `</div>`
        : '') +
      `</div>`;

    const rerender = () => renderTimelineTab(container, onAction);

    container.querySelector('#rp-prev')?.addEventListener('click', () => {
      state.replayPlaying = false; stopReplayTimer();
      state.replayLive = false;
      state.replayIndex = Math.max(0, idx - 1);
      rerender();
    });
    container.querySelector('#rp-next')?.addEventListener('click', () => {
      state.replayPlaying = false; stopReplayTimer();
      state.replayLive = false;
      state.replayIndex = Math.min(total - 1, idx + 1);
      rerender();
    });
    container.querySelector('#rp-play')?.addEventListener('click', () => toggleReplayPlay(rerender));
    container.querySelector('#rp-live')?.addEventListener('click', () => {
      state.replayPlaying = false; stopReplayTimer();
      state.replayLive = true;
      state.replayIndex = total - 1;
      rerender();
    });
    container.querySelector('#rp-speed')?.addEventListener('change', (e) => {
      state.replaySpeed = Number(e.target.value) || 1;
      if (state.replayPlaying) {
        state.replayPlaying = false;
        toggleReplayPlay(rerender);
      }
    });
    container.querySelector('#rp-slider')?.addEventListener('input', (e) => {
      state.replayPlaying = false; stopReplayTimer();
      state.replayLive = false;
      state.replayIndex = Number(e.target.value) || 0;
      rerender();
    });
    container.querySelectorAll('[data-jump-seq]').forEach((el) => {
      el.addEventListener('click', () => onAction?.({ type: 'jumpSeq', seq: Number(el.dataset.jumpSeq) }));
    });
  }

  Object.assign(SS, { renderCompactTimeline, renderTimelineTab, toggleReplayPlay });
})();
