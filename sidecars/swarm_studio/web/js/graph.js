/**
 * Interactive SVG Communication & Org Graph with multi-ring anti-overlap
 * layout, zoom/pan, hover spotlight, node inspector, and mini preview.
 */
(() => {
  const SS = window.SwarmStudio;
  const { esc, state } = SS;

  const viewBoxState = { x: 0, y: 0, w: 900, h: 420, autoFitSwarm: '' };
  const STATUS_COLOR = {
    working: 'var(--ss-active)',
    waiting: 'var(--ss-waiting)',
    killed: 'var(--ss-killed)',
  };

  function computeLayout(members, hierarchy, mode, width = 900, height = 420) {
    const positions = new Map();
    if (!members.length) return positions;

    if (mode === 'org' && hierarchy.length) {
      const levels = [];
      const visit = (node, depth) => {
        if (!levels[depth]) levels[depth] = [];
        levels[depth].push(node.name);
        for (const ch of node.children || []) visit(ch, depth + 1);
      };
      for (const root of hierarchy) visit(root, 0);

      const maxDepth = Math.max(1, levels.length - 1);
      for (let d = 0; d < levels.length; d++) {
        const row = levels[d].filter((n) => members.some((m) => m.name === n));
        const y = 64 + (d / maxDepth) * (height - 128);
        for (let i = 0; i < row.length; i++) {
          const x = ((i + 1) / (row.length + 1)) * width;
          positions.set(row[i], { x, y });
        }
      }
      const placed = new Set(positions.keys());
      const extra = members.filter((m) => !placed.has(m.name));
      extra.forEach((m, i) => {
        positions.set(m.name, { x: ((i + 1) / (extra.length + 1)) * width, y: height - 48 });
      });
      return positions;
    }

    const coord = members.find((m) => m.role === 'coordinator');
    const others = [...members.filter((m) => m !== coord)].sort((a, b) => {
      const sr = (a.status === 'working' ? 0 : a.status === 'waiting' ? 1 : 2) - (b.status === 'working' ? 0 : b.status === 'waiting' ? 1 : 2);
      return sr !== 0 ? sr : b.posts - a.posts;
    });
    const cx = width / 2;
    const cy = height / 2;
    if (coord) positions.set(coord.name, { x: cx, y: cy });

    if (others.length <= 12) {
      const rx = Math.min(width * 0.41, 355);
      const ry = Math.min(height * 0.39, 162);
      others.forEach((m, i) => {
        const angle = (i / Math.max(1, others.length)) * Math.PI * 2 - Math.PI / 2;
        positions.set(m.name, {
          x: cx + Math.cos(angle) * rx,
          y: cy + Math.sin(angle) * ry,
        });
      });
      return positions;
    }

    const ringCapacities = [10, 18, 28, 40, 60];
    let idx = 0;
    let ringIdx = 0;
    while (idx < others.length) {
      const cap =
        ringCapacities[Math.min(ringIdx, ringCapacities.length - 1)] +
        (ringIdx >= ringCapacities.length ? (ringIdx - ringCapacities.length + 1) * 20 : 0);
      const chunk = others.slice(idx, idx + cap);
      const rx = 185 + ringIdx * 175;
      const ry = 108 + ringIdx * 102;
      const phase = ringIdx % 2 === 1 ? Math.PI / chunk.length : 0;
      chunk.forEach((m, i) => {
        const angle = (i / chunk.length) * Math.PI * 2 - Math.PI / 2 + phase;
        positions.set(m.name, {
          x: cx + Math.cos(angle) * rx,
          y: cy + Math.sin(angle) * ry,
        });
      });
      idx += cap;
      ringIdx++;
    }
    return positions;
  }

  function getOrgEdges(hierarchy, visibleSet) {
    const edges = [];
    const walk = (node) => {
      for (const ch of node.children || []) {
        if (visibleSet.has(node.name) && visibleSet.has(ch.name)) {
          edges.push({ from: node.name, to: ch.name, count: 1, direct: 1, viaAll: 0 });
        }
        walk(ch);
      }
    };
    hierarchy.forEach(walk);
    return edges;
  }

  function filterGraphMembers(snap, hideInactive) {
    const allMembers = snap?.members || [];
    if (!hideInactive) return allMembers;

    const directNames = new Set();
    for (const e of snap?.edges || []) {
      if (e.direct > 0) {
        directNames.add(e.from);
        directNames.add(e.to);
      }
    }

    const hasLiveMembers = !snap?.archived && allMembers.some((m) => m.status !== 'killed');
    if (hasLiveMembers) {
      return allMembers.filter(
        (m) =>
          m.status !== 'killed' &&
          (m.status === 'working' || m.role === 'coordinator' || m.posts > 0 || directNames.has(m.name))
      );
    }
    return allMembers.filter((m) => m.posts > 0);
  }

  function buildGraphSvg(snap, {
    width = 900,
    height = 420,
    mode = 'mentions',
    hideInactive = false,
    expandAll = false,
    selected = '',
    activeSeq = 0,
    mini = false,
  } = {}) {
    const members = filterGraphMembers(snap, hideInactive);
    const shown = mini ? members.slice(0, 12) : members;
    const visibleSet = new Set(shown.map((m) => m.name));

    const positions = computeLayout(shown, snap?.hierarchy || [], mode, width, height);
    let edges = mode === 'org'
      ? getOrgEdges(snap?.hierarchy || [], visibleSet)
      : (snap?.edges || []).filter((e) => visibleSet.has(e.from) && visibleSet.has(e.to));
    if (mode === 'mentions' && !expandAll) {
      edges = edges.filter((e) => e.direct > 0);
    }

    const maxCount = Math.max(1, ...edges.map((e) => e.count));
    const neighbors = new Set();
    if (selected) {
      neighbors.add(selected);
      edges.forEach((e) => {
        if (e.from === selected) neighbors.add(e.to);
        if (e.to === selected) neighbors.add(e.from);
      });
    }

    const arrowId = mini ? 'arrow-mini' : 'arrow-main';
    const defs =
      `<defs>` +
      `<marker id="${arrowId}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">` +
      `<path d="M0 1.5L9 5L0 8.5Z" fill="var(--ss-accent)" opacity="0.85"/>` +
      `</marker>` +
      `</defs>`;

    const edgeEls = edges.map((e) => {
      const a = positions.get(e.from);
      const b = positions.get(e.to);
      if (!a || !b) return '';
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.hypot(dx, dy) || 1;
      const nx = -dy / dist;
      const ny = dx / dist;
      const curve = mode === 'org' ? 0 : Math.min(34, dist * 0.14);
      const mx = (a.x + b.x) / 2 + nx * curve;
      const my = (a.y + b.y) / 2 + ny * curve;

      const pad = mini ? 26 : 38;
      const sx = a.x + (dx / dist) * pad;
      const sy = a.y + (dy / dist) * pad;
      const ex = b.x - (dx / dist) * pad;
      const ey = b.y - (dy / dist) * pad;

      const sw = mode === 'org' ? 1.5 : (1.1 + (e.count / maxCount) * 3.1);
      const isDashed = mode === 'mentions' && e.direct === 0 && e.viaAll > 0;
      const isDimmed = selected && e.from !== selected && e.to !== selected;
      const isHot = activeSeq && e.lastSeq === activeSeq;
      const strokeColor = isHot ? 'var(--ss-active)' : isDashed ? 'var(--ss-text-muted)' : 'var(--ss-accent)';

      const label = !mini && mode === 'mentions' && e.count >= 2
        ? `<text x="${mx}" y="${my - 4}" text-anchor="middle" fill="var(--ss-text-2)" font-size="9.5" font-family="var(--ss-font-mono)">${e.count}</text>`
        : '';

      return (
        `<path class="graph-edge ${isDimmed ? 'dimmed' : ''}" d="M${sx.toFixed(1)},${sy.toFixed(1)} Q${mx.toFixed(1)},${my.toFixed(1)} ${ex.toFixed(1)},${ey.toFixed(1)}" ` +
        `stroke="${strokeColor}" stroke-width="${sw.toFixed(2)}" stroke-opacity="${isHot ? 1 : 0.62}" ` +
        `${isDashed ? 'stroke-dasharray="4 4"' : ''} marker-end="url(#${arrowId})"/>` +
        label
      );
    }).join('');

    const nodeEls = shown.map((m) => {
      const p = positions.get(m.name);
      if (!p) return '';
      const isDimmed = selected && !neighbors.has(m.name);
      const isSelected = selected === m.name;
      const col = STATUS_COLOR[m.status] || 'var(--ss-text-muted)';
      const label = m.name.length > (mini ? 12 : 16) ? `${m.name.slice(0, mini ? 11 : 15)}…` : m.name;
      const w = Math.max(mini ? 74 : 98, label.length * (mini ? 6.1 : 6.7) + 26);
      const h = mini ? 24 : 30;
      return (
        `<g class="graph-node ${isDimmed ? 'dimmed' : ''}" data-node-name="${esc(m.name)}" transform="translate(${p.x.toFixed(1)},${p.y.toFixed(1)})">` +
        `<rect x="${(-w / 2).toFixed(1)}" y="${(-h / 2).toFixed(1)}" width="${w.toFixed(1)}" height="${h}" rx="${h / 2}" ` +
        `stroke="${isSelected ? 'var(--ss-accent)' : col}" stroke-opacity="${isSelected ? 1 : 0.78}"/>` +
        `<circle cx="${(-w / 2 + 12).toFixed(1)}" cy="0" r="${mini ? 3.2 : 4}" fill="${col}"/>` +
        `<text x="${(-w / 2 + 21).toFixed(1)}" y="3.8" style="font-size:${mini ? 9.5 : 11}px">${esc(label)}</text>` +
        `</g>`
      );
    }).join('');

    const vb = mini
      ? `0 0 ${width} ${height}`
      : (() => {
        const fitKey = `${snap?.swarmId}:${mode}:${hideInactive}`;
        if (viewBoxState.autoFitSwarm !== fitKey) {
          if (shown.length <= 12) {
            viewBoxState.x = 0;
            viewBoxState.y = 0;
            viewBoxState.w = width;
            viewBoxState.h = height;
          } else {
            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            for (const p of positions.values()) {
              minX = Math.min(minX, p.x - 85);
              maxX = Math.max(maxX, p.x + 85);
              minY = Math.min(minY, p.y - 34);
              maxY = Math.max(maxY, p.y + 34);
            }
            viewBoxState.x = minX;
            viewBoxState.y = minY;
            viewBoxState.w = Math.max(width, maxX - minX);
            viewBoxState.h = Math.max(height, maxY - minY);
          }
          viewBoxState.autoFitSwarm = fitKey;
        }
        return `${viewBoxState.x} ${viewBoxState.y} ${viewBoxState.w} ${viewBoxState.h}`;
      })();

    return `<svg class="graph-svg" viewBox="${vb}" preserveAspectRatio="xMidYMid meet">${defs}${edgeEls}${nodeEls}</svg>`;
  }

  function renderOrbConstellation(container, { onAction } = {}) {
    if (!container || !state.snap) {
      if (container) container.innerHTML = '';
      return;
    }
    const members = state.snap.members || [];
    const coord = members.find((m) => m.role === 'coordinator');
    const ranked = [...members.filter((m) => m !== coord)].sort((a, b) => {
      const sr = (a.status === 'working' ? 0 : a.status === 'waiting' ? 1 : 2) - (b.status === 'working' ? 0 : b.status === 'waiting' ? 1 : 2);
      return sr !== 0 ? sr : b.posts - a.posts;
    });
    const pick = [coord, ...ranked].filter(Boolean).slice(0, 9);

    // Organic left-to-right flowing wave positions matching Concept 4 mockup
    const presets = [
      { x: 64, y: 78 },
      { x: 138, y: 50 },
      { x: 146, y: 112 },
      { x: 224, y: 34 },
      { x: 238, y: 88 },
      { x: 314, y: 124 },
      { x: 328, y: 56 },
      { x: 404, y: 82 },
      { x: 456, y: 46 },
    ];
    const orbPalette = [
      ['#5eead4', '#14b8a6'],
      ['#67e8f9', '#0284c7'],
      ['#93c5fd', '#6366f1'],
      ['#5eead4', '#06b6d4'],
      ['#818cf8', '#7c3aed'],
      ['#c4b5fd', '#8b5cf6'],
      ['#d8b4fe', '#9333ea'],
      ['#a5b4fc', '#6366f1'],
      ['#c084fc', '#7c3aed'],
    ];
    const pos = new Map();
    pick.forEach((m, i) => pos.set(m.name, presets[i] || { x: 80 + i * 44, y: 78 }));

    // Build smooth translucent S-curve edges
    const rawEdges = (state.snap.edges || []).filter((e) => pos.has(e.from) && pos.has(e.to)).slice(0, 14);
    const edges = rawEdges.length
      ? rawEdges
      : pick.slice(1).map((m, i) => ({ from: pick[i % Math.max(1, i)].name, to: m.name, count: 1 }));

    const edgePaths = edges.map((e, i) => {
      const a = pos.get(e.from);
      const b = pos.get(e.to);
      if (!a || !b) return '';
      const mx = (a.x + b.x) / 2;
      const bow = (i % 2 === 0 ? -1 : 1) * 14;
      return `<path d="M${a.x},${a.y} C${mx},${a.y + bow} ${mx},${b.y - bow} ${b.x},${b.y}" fill="none" stroke="url(#orb-edge-g)" stroke-width="1.35" stroke-opacity="0.58"/>`;
    }).join('');

    const orbNodes = pick.map((m, i) => {
      const p = pos.get(m.name);
      const [c1, c2] = orbPalette[i % orbPalette.length];
      const r = m.role === 'coordinator' ? 9.5 : (m.status === 'working' ? 9 : 7.5);
      return (
        `<g class="orb-node" data-orb-agent="${esc(m.name)}" data-orb-info="${esc(m.status)} · ${m.posts} posts" transform="translate(${p.x},${p.y})">` +
        `<title>${esc(m.name)} (${esc(m.status)} · ${m.posts} posts)</title>` +
        `<g class="orb-inner">` +
        `<circle r="${r + 7}" fill="${c1}" opacity="0.16"/>` +
        `<circle r="${r}" fill="url(#orb-g-${i})" filter="url(#orb-glow)"/>` +
        `</g>` +
        `</g>`
      );
    }).join('');

    const defs =
      `<defs>` +
      `<linearGradient id="orb-edge-g" x1="0" y1="0" x2="1" y2="0">` +
      `<stop offset="0%" stop-color="#2dd4bf" stop-opacity="0.7"/>` +
      `<stop offset="50%" stop-color="#38bdf8" stop-opacity="0.75"/>` +
      `<stop offset="100%" stop-color="#a78bfa" stop-opacity="0.7"/>` +
      `</linearGradient>` +
      `<filter id="orb-glow" x="-60%" y="-60%" width="220%" height="220%">` +
      `<feGaussianBlur stdDeviation="2.6" result="blur"/>` +
      `<feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>` +
      `</filter>` +
      pick.map((_, i) => {
        const [c1, c2] = orbPalette[i % orbPalette.length];
        return `<radialGradient id="orb-g-${i}" cx="35%" cy="30%" r="70%"><stop offset="0%" stop-color="#ffffff" stop-opacity="0.85"/><stop offset="40%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></radialGradient>`;
      }).join('') +
      `</defs>`;

    container.innerHTML =
      `<div class="orb-constellation-wrap" title="Click any node to open full Graph">` +
      `<div class="orb-hover-tip hidden" id="orb-hover-tip"></div>` +
      `<svg class="orb-svg" viewBox="0 0 510 156" preserveAspectRatio="xMidYMid meet">${defs}${edgePaths}${orbNodes}</svg>` +
      `</div>`;

    const tip = container.querySelector('#orb-hover-tip');
    container.querySelector('.orb-constellation-wrap')?.addEventListener('click', () => {
      onAction?.({ type: 'switchTab', tab: 'graph' });
    });
    container.querySelectorAll('[data-orb-agent]').forEach((el) => {
      el.addEventListener('mouseenter', () => {
        if (tip) {
          tip.textContent = `@${el.dataset.orbAgent} · ${el.dataset.orbInfo || ''}`;
          tip.classList.remove('hidden');
        }
      });
      el.addEventListener('mouseleave', () => {
        tip?.classList.add('hidden');
      });
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        state.graphSelected = el.dataset.orbAgent;
        onAction?.({ type: 'switchTab', tab: 'graph' });
      });
    });
  }

  function renderMiniGraph(container, { onAction } = {}) {
    if (!state.snap || !container) {
      if (container) container.innerHTML = '';
      return;
    }
    container.innerHTML =
      `<div class="graph-canvas-wrap mini" style="cursor:pointer" title="Open full Graph">` +
      buildGraphSvg(state.snap, { width: 520, height: 220, mode: 'mentions', mini: true }) +
      `</div>`;
    container.querySelector('.graph-canvas-wrap')?.addEventListener('click', () => {
      onAction?.({ type: 'switchTab', tab: 'graph' });
    });
  }

  function renderGraphTab(container, onAction) {
    if (!state.snap) {
      container.innerHTML = '';
      return;
    }
    const allMembers = state.snap.members || [];
    const filteredMembers = filterGraphMembers(state.snap, state.graphHideInactive);
    const activeMembersIfHidden = filterGraphMembers(state.snap, true);
    const inactiveCount = Math.max(0, allMembers.length - activeMembersIfHidden.length);
    const visibleSet = new Set(filteredMembers.map((m) => m.name));
    if (state.graphSelected && !visibleSet.has(state.graphSelected)) {
      state.graphSelected = '';
    }
    let visibleEdgesCount = 0;
    if (state.graphMode === 'org') {
      visibleEdgesCount = getOrgEdges(state.snap.hierarchy || [], visibleSet).length;
    } else {
      visibleEdgesCount = (state.snap.edges || []).filter(
        (e) => visibleSet.has(e.from) && visibleSet.has(e.to) && (state.graphExpandAll || e.direct > 0)
      ).length;
    }

    const selectedMember = state.graphSelected
      ? allMembers.find((m) => m.name === state.graphSelected)
      : null;
    const activePost = !state.replayLive && state.allMessages[state.replayIndex]
      ? state.allMessages[state.replayIndex]
      : null;

    container.innerHTML =
      `<div class="card">` +
      `<div class="toolbar-row">` +
      `<div class="filter-group">` +
      `<div class="segmented" role="group" aria-label="Graph layout">` +
      `<button type="button" class="seg-btn ${state.graphMode === 'mentions' ? 'active' : ''}" data-gmode="mentions">Mentions</button>` +
      `<button type="button" class="seg-btn ${state.graphMode === 'org' ? 'active' : ''}" data-gmode="org">Org Tree</button>` +
      `</div>` +
      `<button type="button" class="btn-ghost sm ${state.graphHideInactive ? 'active' : ''}" id="g-hide-inactive">Hide inactive${inactiveCount > 0 ? ` (${inactiveCount})` : ''}</button>` +
      (state.graphMode === 'mentions'
        ? `<button type="button" class="btn-ghost sm ${state.graphExpandAll ? 'active' : ''}" id="g-expand-all">Expand @all</button>`
        : '') +
      `</div>` +
      `<span class="muted mono" style="font-size:11px">${filteredMembers.length}/${allMembers.length} nodes · ${visibleEdgesCount} edges · Drag to pan · Scroll to zoom</span>` +
      `</div>` +
      `<div class="graph-canvas-wrap" id="graph-canvas-wrap">` +
      buildGraphSvg(state.snap, {
        mode: state.graphMode,
        hideInactive: state.graphHideInactive,
        expandAll: state.graphExpandAll,
        selected: state.graphSelected,
        activeSeq: activePost?.seq || 0,
      }) +
      `<div class="graph-zoom-controls">` +
      `<button type="button" id="gz-in" title="Zoom in">+</button>` +
      `<button type="button" id="gz-out" title="Zoom out">−</button>` +
      `<button type="button" id="gz-fit" title="Reset view">Fit</button>` +
      `</div>` +
      `</div>` +
      (selectedMember
        ? `<div class="graph-inspector">` +
          `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">` +
          `<span class="state-dot ${esc(selectedMember.status)}"></span>` +
          `<strong>${esc(selectedMember.name)}</strong>` +
          (selectedMember.modelLabel ? `<span class="badge model">${esc(selectedMember.modelLabel)}</span>` : '') +
          `<span class="muted mono" style="font-size:11px">${selectedMember.steps} steps · ${selectedMember.posts} posts</span>` +
          `</div>` +
          `<div class="filter-group">` +
          `<button type="button" class="btn-ghost sm" data-g-msg="${esc(selectedMember.name)}">Message</button>` +
          `<button type="button" class="btn-ghost sm" data-g-board="${esc(selectedMember.name)}">Board posts</button>` +
          `<button type="button" class="btn-ghost sm" id="g-clear-sel">Clear</button>` +
          `</div>` +
          `</div>`
        : '') +
      `</div>`;

    const applyViewBox = () => {
      const svg = container.querySelector('.graph-svg');
      if (svg) svg.setAttribute('viewBox', `${viewBoxState.x} ${viewBoxState.y} ${viewBoxState.w} ${viewBoxState.h}`);
    };

    container.querySelectorAll('[data-gmode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.graphMode = btn.dataset.gmode;
        renderGraphTab(container, onAction);
      });
    });
    container.querySelector('#g-hide-inactive')?.addEventListener('click', () => {
      state.graphHideInactive = !state.graphHideInactive;
      renderGraphTab(container, onAction);
    });
    container.querySelector('#g-expand-all')?.addEventListener('click', () => {
      state.graphExpandAll = !state.graphExpandAll;
      renderGraphTab(container, onAction);
    });
    container.querySelector('#g-clear-sel')?.addEventListener('click', () => {
      state.graphSelected = '';
      renderGraphTab(container, onAction);
    });
    container.querySelector('[data-g-msg]')?.addEventListener('click', (e) => {
      onAction?.({ type: 'message', agent: e.currentTarget.dataset.gMsg });
    });
    container.querySelector('[data-g-board]')?.addEventListener('click', (e) => {
      onAction?.({ type: 'filterBoard', agent: e.currentTarget.dataset.gBoard });
    });

    container.querySelectorAll('[data-node-name]').forEach((node) => {
      node.addEventListener('click', (e) => {
        e.stopPropagation();
        const name = node.dataset.nodeName;
        state.graphSelected = state.graphSelected === name ? '' : name;
        renderGraphTab(container, onAction);
      });
    });

    const zoom = (factor) => {
      const cx = viewBoxState.x + viewBoxState.w / 2;
      const cy = viewBoxState.y + viewBoxState.h / 2;
      viewBoxState.w = Math.max(260, Math.min(2600, viewBoxState.w * factor));
      viewBoxState.h = Math.max(140, Math.min(1600, viewBoxState.h * factor));
      viewBoxState.x = cx - viewBoxState.w / 2;
      viewBoxState.y = cy - viewBoxState.h / 2;
      applyViewBox();
    };
    container.querySelector('#gz-in')?.addEventListener('click', () => zoom(0.8));
    container.querySelector('#gz-out')?.addEventListener('click', () => zoom(1.25));
    container.querySelector('#gz-fit')?.addEventListener('click', () => {
      viewBoxState.autoFitSwarm = '';
      viewBoxState.x = 0; viewBoxState.y = 0; viewBoxState.w = 900; viewBoxState.h = 420;
      renderGraphTab(container, onAction);
    });

    const wrap = container.querySelector('#graph-canvas-wrap');
    if (wrap) {
      let dragging = false;
      let startX = 0, startY = 0, origX = 0, origY = 0;
      wrap.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.graph-zoom-controls') || e.target.closest('.graph-node')) return;
        dragging = true;
        startX = e.clientX; startY = e.clientY;
        origX = viewBoxState.x; origY = viewBoxState.y;
        wrap.setPointerCapture(e.pointerId);
      });
      wrap.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const rect = wrap.getBoundingClientRect();
        viewBoxState.x = origX - ((e.clientX - startX) / Math.max(1, rect.width)) * viewBoxState.w;
        viewBoxState.y = origY - ((e.clientY - startY) / Math.max(1, rect.height)) * viewBoxState.h;
        applyViewBox();
      });
      wrap.addEventListener('pointerup', () => { dragging = false; });
      wrap.addEventListener('wheel', (e) => {
        e.preventDefault();
        zoom(e.deltaY > 0 ? 1.12 : 0.89);
      }, { passive: false });
    }
  }

  Object.assign(SS, { renderMiniGraph, renderOrbConstellation, renderGraphTab });
})();
