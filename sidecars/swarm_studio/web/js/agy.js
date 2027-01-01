/**
 * Swarm Studio Interactive `agy` ConPTY Console, Slash Command & Skill Palette,
 * Attachment Uploads (drag-drop & clipboard paste), New Project creator, and
 * Sidecar Web / LAN Bridge controller.
 *
 * Classic IIFE attached to `window.SwarmStudio` (no ES module syntax).
 */
(() => {
  const SS = window.SwarmStudio;
  const { apiGet, apiPost, esc, state } = SS;
  const showToast = (msg, kind = '') => {
    if (typeof SS.showToast === 'function') SS.showToast(msg, kind);
  };

  let slashItems = [];
  let slashLoaded = false;
  let activePaletteClose = null;

  let agySessions = [];
  let activePtyId = '';
  let agySeqByPty = new Map();
  let agyBufByPty = new Map();
  let agyPollTimer = null;
  let agyCmdHistory = [];
  let agyHistIdx = -1;
  let agyAttachments = [];
  let agyCallbacks = { onProjectsChanged: null, onBridgeChanged: null, onAgySessionsChanged: null };
  let usageData = null;
  let usageLoading = false;
  let usageLastFetch = 0;

  // ---------------------------------------------------------------------------
  // 0. Context Window & Model Usage Popover (`agy usage --json`)
  // ---------------------------------------------------------------------------

  function fmtCtxTok(n) {
    const v = Number(n || 0);
    if (v >= 1000000) return `${(v / 1000000).toFixed(1)}M`;
    if (v >= 100000) return v % 1000 === 0 ? `${v / 1000}K` : `${(v / 1000).toFixed(1)}K`;
    if (v >= 1000) return `${(v / 1000).toFixed(1)}K`;
    return String(Math.round(v));
  }

  function fmtResetEta(resetTs) {
    if (!resetTs || resetTs <= 0) return '';
    const diffMs = resetTs - Date.now();
    if (diffMs <= 0) return 'Resets soon';
    const totalMins = Math.floor(diffMs / 60000);
    const days = Math.floor(totalMins / (60 * 24));
    const hours = Math.floor((totalMins % (60 * 24)) / 60);
    const mins = totalMins % 60;
    if (days > 0) return `Resets in ${days}d ${hours}h`;
    if (hours > 0) return `Resets in ${hours}h ${mins}m`;
    return `Resets in ${Math.max(1, mins)}m`;
  }

  function renderUsageRingSvg(pct, { size = 18, disabled = false, isCtx = false } = {}) {
    const r = 7;
    const circ = 2 * Math.PI * r;
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    const offset = circ * (1 - clamped / 100);
    let tone = 'good';
    if (disabled || (!isCtx && clamped <= 0)) tone = 'empty';
    else if (isCtx) tone = clamped >= 85 ? 'danger' : clamped >= 65 ? 'warn' : 'ctx';
    else tone = clamped <= 20 ? 'warn' : 'good';
    return (
      `<svg class="usage-ring-svg ${tone}" width="${size}" height="${size}" viewBox="0 0 18 18" aria-hidden="true">` +
      `<circle cx="9" cy="9" r="${r}" class="u-bg"/>` +
      (clamped > 0 && !disabled
        ? `<circle cx="9" cy="9" r="${r}" class="u-fg" stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"/>`
        : '') +
      `</svg>`
    );
  }

  async function fetchModelUsage(force = false) {
    const now = Date.now();
    if (usageLoading) return usageData;
    if (!force && usageData && now - usageLastFetch < 25000) return usageData;
    usageLoading = true;
    try {
      const res = await apiGet(`/api/usage${force ? '?force=1' : ''}`);
      usageData = res;
      usageLastFetch = now;
    } catch (err) {
      if (!usageData) {
        usageData = { ok: false, error: err?.message || 'Could not load usage', groups: [] };
      }
    } finally {
      usageLoading = false;
      renderUsageWidget();
    }
    return usageData;
  }

  function renderUsageWidget() {
    const ctx = state.sessionSnap?.contextWindow || null;
    const btnRing = document.getElementById('usage-btn-ring');
    const btnPct = document.getElementById('usage-btn-pct');
    const btn = document.getElementById('usage-btn');

    let pillPct = null;
    let pillTone = 'ctx';
    if (ctx) {
      pillPct = ctx.usedPct;
      pillTone = ctx.usedPct >= 85 ? 'danger' : ctx.usedPct >= 65 ? 'warn' : 'ctx';
      if (btn) btn.title = `Context: ${ctx.usedPct}% used (${fmtCtxTok(ctx.used)} / ${fmtCtxTok(ctx.limit)}) · Click for Model Usage`;
    } else if (usageData?.ok && Array.isArray(usageData.groups) && usageData.groups.length) {
      const g0 = usageData.groups[0];
      const b5 = g0.buckets?.find((b) => b.window === '5h' && !b.disabled) || g0.buckets?.[0];
      if (b5) {
        pillPct = b5.remainingPct;
        pillTone = pillPct <= 20 ? 'warn' : 'good';
        if (btn) btn.title = `${g0.name} ${b5.label}: ${pillPct}% left`;
      }
    }
    if (btnPct) btnPct.textContent = pillPct !== null ? `${pillPct}%` : '—';
    if (btnRing) {
      const circ = 2 * Math.PI * 7;
      const fg = btnRing.querySelector('.u-fg');
      btnRing.className.baseVal = `usage-btn-ring ${pillTone}`;
      if (fg) {
        const clamped = pillPct !== null ? Math.max(0, Math.min(100, pillPct)) : 0;
        fg.setAttribute('stroke-dashoffset', (circ * (1 - clamped / 100)).toFixed(2));
      }
    }

    const ctxSlot = document.getElementById('usage-ctx-slot');
    if (ctxSlot) {
      if (ctx) {
        const instPct = Math.min(100, (ctx.instructions / ctx.limit) * 100);
        const convPct = Math.min(100 - instPct, (ctx.conversation / ctx.limit) * 100);
        ctxSlot.innerHTML =
          `<div class="popover-head" style="padding:2px 2px 6px">` +
          `<span class="popover-title muted" style="font-size:11.5px;font-weight:500">Context Window</span>` +
          (ctx.model ? `<span class="muted mono" style="font-size:10px">${esc(ctx.model)}</span>` : '') +
          `</div>` +
          `<div class="ctx-summary-row">` +
          `<strong class="ctx-used-pct">${ctx.usedPct}% used</strong>` +
          `<span class="muted mono" style="font-size:11px">${esc(fmtCtxTok(ctx.used))} of ${esc(fmtCtxTok(ctx.limit))} tokens</span>` +
          `</div>` +
          `<div class="ctx-bar-track">` +
          `<div class="ctx-seg-inst" style="width:${instPct.toFixed(2)}%"></div>` +
          `<div class="ctx-seg-conv" style="width:${convPct.toFixed(2)}%"></div>` +
          `</div>` +
          `<div class="ctx-rows">` +
          `<div class="ctx-row"><span class="ctx-dot inst"></span><span class="ctx-lbl">Instructions and tools</span><span class="ctx-val mono">${esc(fmtCtxTok(ctx.instructions))}</span></div>` +
          `<div class="ctx-row"><span class="ctx-dot conv"></span><span class="ctx-lbl">Conversation</span><span class="ctx-val mono">${esc(fmtCtxTok(ctx.conversation))}</span></div>` +
          `<div class="ctx-row"><span class="ctx-dot free"></span><span class="ctx-lbl">Free</span><span class="ctx-val mono">${esc(fmtCtxTok(ctx.free))}</span></div>` +
          `</div>`;
      } else {
        ctxSlot.innerHTML =
          `<div class="popover-head" style="padding:2px 2px 4px">` +
          `<span class="popover-title muted" style="font-size:11.5px;font-weight:500">Context Window</span>` +
          `</div>` +
          `<p class="muted" style="font-size:11px;margin:2px 2px 4px">Select a conversation (or open <strong>Workspace</strong>) to see its live context breakdown.</p>`;
      }
    }

    const qSlot = document.getElementById('usage-quota-slot');
    if (qSlot) {
      if (!usageData) {
        qSlot.innerHTML = `<p class="muted" style="font-size:11px;margin:4px 2px">${usageLoading ? 'Loading quota…' : 'Quota unavailable'}</p>`;
      } else if (!usageData.ok || !Array.isArray(usageData.groups) || !usageData.groups.length) {
        qSlot.innerHTML = `<p class="muted" style="font-size:11px;margin:4px 2px">${esc(usageData.error || 'No quota data (sign in via agy CLI).')}</p>`;
      } else {
        qSlot.innerHTML = usageData.groups.map((g) => (
          `<div class="usage-group">` +
          `<div class="usage-group-title">${esc(g.name)}</div>` +
          (g.buckets || []).map((b) => {
            const eta = b.disabled ? '' : fmtResetEta(b.resetTs);
            const pctCls = b.disabled ? 'disabled' : (b.remainingPct <= 15 ? 'warn' : '');
            const pctTxt = b.disabled ? '0% left' : `${b.remainingPct}% left`;
            return (
              `<div class="usage-bucket-row" title="${esc(b.description || '')}">` +
              `<div class="usage-bucket-left">` +
              `<div class="usage-bucket-lbl">${esc(b.label)}</div>` +
              (eta ? `<div class="usage-bucket-eta">${esc(eta)}</div>` : '') +
              `</div>` +
              `<div class="usage-bucket-right">` +
              `<span class="usage-pct mono ${pctCls}">${b.disabled ? 'disabled' : esc(pctTxt)}</span>` +
              renderUsageRingSvg(b.disabled ? 0 : b.remainingPct, { size: 17, disabled: b.disabled }) +
              `</div>` +
              `</div>`
            );
          }).join('') +
          `</div>`
        )).join('');
      }
    }
  }

  function openUsagePopover() {
    const menu = document.getElementById('usage-menu');
    const btn = document.getElementById('usage-btn');
    if (!menu || !btn) return;
    document.querySelectorAll('.popover').forEach((p) => { if (p !== menu) p.classList.add('hidden'); });
    menu.classList.remove('hidden');
    btn.setAttribute('aria-expanded', 'true');
    renderUsageWidget();
    fetchModelUsage(false);
  }

  function closeUsagePopover() {
    const menu = document.getElementById('usage-menu');
    const btn = document.getElementById('usage-btn');
    if (menu) menu.classList.add('hidden');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function initUsagePopover() {
    const btn = document.getElementById('usage-btn');
    const menu = document.getElementById('usage-menu');
    if (!btn || !menu) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = menu.classList.contains('hidden');
      if (willOpen) openUsagePopover();
      else closeUsagePopover();
    });
    document.getElementById('usage-refresh-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      fetchModelUsage(true);
    });
  }

  // ---------------------------------------------------------------------------
  // 1. Slash Commands & Skills Autocomplete Palette
  // ---------------------------------------------------------------------------

  async function loadSlashCommands() {
    try {
      const data = await apiGet('/api/slash-commands');
      const cmds = Array.isArray(data?.commands) ? data.commands : [];
      const skills = Array.isArray(data?.skills) ? data.skills : [];
      slashItems = [...cmds, ...skills];
      slashLoaded = true;
    } catch {
      if (!slashLoaded) {
        slashItems = [
          { cmd: '/btw', name: 'btw', description: 'Quick parallel side question (requires agy PTY)', category: 'command', ptyOnly: true },
          { cmd: '/plan', name: 'plan', description: 'Step-by-step plan before editing', category: 'command', ptyOnly: false },
          { cmd: '/swarm', name: 'swarm', description: 'Coordinate parallel agents on a shared board', category: 'command', ptyOnly: false },
          { cmd: '/boost', name: 'boost', description: 'Deep thinking and rigorous verification', category: 'command', ptyOnly: false },
          { cmd: '/goal', name: 'goal', description: 'Work until goal is fully achieved', category: 'command', ptyOnly: false },
          { cmd: '/compact', name: 'compact', description: 'Summarize long context window', category: 'command', ptyOnly: false },
        ];
      }
    }
    return slashItems;
  }

  function closeSlashPalette() {
    const pop = document.getElementById('slash-popover');
    if (pop) pop.classList.add('hidden');
    if (activePaletteClose) {
      const fn = activePaletteClose;
      activePaletteClose = null;
      fn();
    }
  }

  function attachSlashPalette(textareaEl, { allowPtyOnly = false, onInsert = null } = {}) {
    if (!textareaEl) return;
    let open = false;
    let selectedIdx = 0;
    let filtered = [];

    const pop = document.getElementById('slash-popover');
    if (!pop) return;

    const extractToken = () => {
      const pos = textareaEl.selectionStart ?? textareaEl.value.length;
      const before = textareaEl.value.slice(0, pos);
      const m = /(?:^|\s)(\/[a-zA-Z0-9_-]*)$/.exec(before);
      if (!m) return null;
      return { token: m[1], start: pos - m[1].length, end: pos };
    };

    const hide = () => {
      open = false;
      pop.classList.add('hidden');
    };

    const applyChoice = (item) => {
      const tok = extractToken();
      if (!tok || !item) return;
      const val = textareaEl.value;
      const insert = `${item.cmd} `;
      textareaEl.value = val.slice(0, tok.start) + insert + val.slice(tok.end);
      const nextPos = tok.start + insert.length;
      textareaEl.focus();
      try { textareaEl.setSelectionRange(nextPos, nextPos); } catch { /* ignore */ }
      hide();
      if (onInsert) onInsert(item);
      if (item.ptyOnly && !(typeof allowPtyOnly === 'function' ? allowPtyOnly() : allowPtyOnly)) {
        if (state.runtimeInfo?.agyPty) {
          showToast(`${item.cmd} runs interactively — opening agy PTY`, 'ok');
          openAgyModal({ prefill: `${item.cmd} ` });
        } else {
          showToast(`${item.cmd} requires interactive agy PTY (swarm-studio.exe)`, 'error');
        }
      }
    };

    const renderList = () => {
      if (!filtered.length) {
        hide();
        return;
      }
      pop.innerHTML = filtered.slice(0, 40).map((it, idx) => (
        `<button type="button" class="slash-item ${idx === selectedIdx ? 'active' : ''}" data-slash-idx="${idx}" role="option">` +
        `<span class="slash-cmd mono">${esc(it.cmd)}</span>` +
        `<span class="slash-desc">${esc(it.description || '')}</span>` +
        (it.ptyOnly
          ? `<span class="badge pty">agy PTY</span>`
          : it.category === 'skill'
          ? `<span class="badge role">skill</span>`
          : `<span class="badge">cmd</span>`) +
        `</button>`
      )).join('');
      if (pop.parentElement !== document.body) document.body.appendChild(pop);
      const rect = textareaEl.getBoundingClientRect();
      const popWidth = Math.min(640, Math.max(280, window.innerWidth - 28));
      const left = Math.max(14, Math.min(rect.left, window.innerWidth - popWidth - 14));
      const bottom = Math.max(12, window.innerHeight - rect.top + 8);
      pop.style.left = `${Math.round(left)}px`;
      pop.style.bottom = `${Math.round(bottom)}px`;
      pop.style.width = `${Math.round(popWidth)}px`;
      pop.classList.remove('hidden');
      open = true;
      activePaletteClose = hide;
      pop.querySelectorAll('[data-slash-idx]').forEach((btn) => {
        btn.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
          applyChoice(filtered[Number(btn.dataset.slashIdx)]);
        });
      });
    };

    const refresh = () => {
      if (!slashItems.length) return;
      const tok = extractToken();
      if (!tok) { hide(); return; }
      const q = tok.token.slice(1).toLowerCase();
      filtered = slashItems.filter((it) => {
        if (!q) return true;
        return it.name.toLowerCase().includes(q) || (it.description || '').toLowerCase().includes(q);
      });
      selectedIdx = 0;
      renderList();
    };

    textareaEl.addEventListener('input', refresh);
    textareaEl.addEventListener('blur', () => {
      setTimeout(() => { if (open && document.activeElement !== textareaEl) hide(); }, 120);
    });
    textareaEl.addEventListener('keydown', (e) => {
      if (!open || !filtered.length) return;
      const shown = Math.min(40, filtered.length);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        selectedIdx = (selectedIdx + 1) % shown;
        renderList();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        selectedIdx = (selectedIdx - 1 + shown) % shown;
        renderList();
      } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        applyChoice(filtered[selectedIdx]);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        hide();
      }
    }, true);
  }

  // ---------------------------------------------------------------------------
  // 2. File & Image Attachment Helpers (upload + chips)
  // ---------------------------------------------------------------------------

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(new Error(`Could not read ${file.name}`));
      fr.readAsDataURL(file);
    });
  }

  async function uploadFilesToServer(fileList) {
    const files = [...(fileList || [])].slice(0, 6);
    const uploaded = [];
    for (const file of files) {
      if (file.size > 8 * 1024 * 1024) {
        showToast(`${file.name} exceeds 8 MB limit`, 'error');
        continue;
      }
      try {
        const dataUrl = await readFileAsDataUrl(file);
        const res = await apiPost('/api/uploads', {
          name: file.name || `paste-${Date.now()}.png`,
          mimeType: file.type || 'application/octet-stream',
          dataBase64: dataUrl,
        });
        if (res?.ok && res.path) {
          uploaded.push(res);
        } else {
          showToast(res?.error || `Failed to upload ${file.name}`, 'error');
        }
      } catch (err) {
        showToast(err?.message || `Failed to upload ${file.name}`, 'error');
      }
    }
    return uploaded;
  }

  function renderAttachmentChips(containerEl, list, onRemove) {
    if (!containerEl) return;
    if (!Array.isArray(list) || !list.length) {
      containerEl.innerHTML = '';
      containerEl.classList.add('hidden');
      return;
    }
    containerEl.classList.remove('hidden');
    containerEl.innerHTML = list.map((item, idx) => (
      `<span class="attach-chip" title="${esc(item.path || item.name)}">` +
      (item.isImage && item.previewUrl
        ? `<img src="${esc(item.previewUrl)}" alt="" class="attach-thumb">`
        : `<span class="attach-icon">📄</span>`) +
      `<span class="attach-name">${esc(item.name || 'file')}</span>` +
      `<button type="button" class="attach-rm" data-attach-rm="${idx}" aria-label="Remove attachment">×</button>` +
      `</span>`
    )).join('');
    containerEl.querySelectorAll('[data-attach-rm]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (onRemove) onRemove(Number(btn.dataset.attachRm));
      });
    });
  }

  function wireDropAndPaste(dropZoneEl, pasteEl, onFiles) {
    if (dropZoneEl) {
      ['dragenter', 'dragover'].forEach((evName) => {
        dropZoneEl.addEventListener(evName, (e) => {
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            dropZoneEl.classList.add('drop-active');
          }
        });
      });
      ['dragleave', 'drop'].forEach((evName) => {
        dropZoneEl.addEventListener(evName, (e) => {
          if (evName === 'drop') {
            dropZoneEl.classList.remove('drop-active');
            const files = e.dataTransfer?.files;
            if (files && files.length) {
              e.preventDefault();
              onFiles(files);
            }
          } else if (!dropZoneEl.contains(e.relatedTarget)) {
            dropZoneEl.classList.remove('drop-active');
          }
        });
      });
    }
    if (pasteEl) {
      pasteEl.addEventListener('paste', (e) => {
        const items = [...(e.clipboardData?.items || [])];
        const files = items
          .filter((it) => it.kind === 'file')
          .map((it) => it.getAsFile())
          .filter(Boolean);
        if (files.length) {
          e.preventDefault();
          onFiles(files);
        }
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 3. Safe ANSI-to-HTML Renderer for ConPTY Terminal Output
  // ---------------------------------------------------------------------------

  const ANSI_SGR_MAP = {
    1: 'ansi-b',
    2: 'ansi-dim',
    3: 'ansi-i',
    30: 'ansi-blk', 31: 'ansi-red', 32: 'ansi-grn', 33: 'ansi-yel',
    34: 'ansi-blu', 35: 'ansi-mag', 36: 'ansi-cyn', 37: 'ansi-wht',
    90: 'ansi-brblk', 91: 'ansi-brred', 92: 'ansi-brgrn', 93: 'ansi-bryel',
    94: 'ansi-brblu', 95: 'ansi-brmag', 96: 'ansi-brcyn', 97: 'ansi-brwht',
  };

  function ansiToHtml(raw) {
    // Strip OSC sequences and non-SGR CSI cursor controls safely before escaping.
    let cleaned = String(raw || '')
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
      .replace(/\x1b\[[0-9;?]*[A-LN-Za-ln-z]/g, (seq) => (seq.endsWith('H') || seq.endsWith('J') ? '\n' : ''))
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n');

    // Limit terminal buffer display to the last 120 KB for smooth rendering.
    if (cleaned.length > 120000) cleaned = cleaned.slice(-120000);

    const parts = cleaned.split(/(\x1b\[[0-9;]*m)/g);
    let openSpans = 0;
    let out = '';
    for (const part of parts) {
      if (part.startsWith('\x1b[') && part.endsWith('m')) {
        const codes = part.slice(2, -1).split(';').map((n) => Number(n || 0));
        const classes = [];
        let reset = false;
        for (const c of codes) {
          if (c === 0 || c === 39 || c === 49) reset = true;
          else if (ANSI_SGR_MAP[c]) classes.push(ANSI_SGR_MAP[c]);
        }
        if (reset && openSpans > 0) {
          out += '</span>'.repeat(openSpans);
          openSpans = 0;
        }
        if (classes.length) {
          out += `<span class="${classes.join(' ')}">`;
          openSpans++;
        }
      } else {
        out += esc(part);
      }
    }
    if (openSpans > 0) out += '</span>'.repeat(openSpans);
    return out;
  }

  // ---------------------------------------------------------------------------
  // 4. Interactive `agy` ConPTY Modal (`/btw` & Slash Commands)
  // ---------------------------------------------------------------------------

  function isAgyModalOpen() {
    const m = document.getElementById('agy-modal');
    return Boolean(m && !m.classList.contains('hidden'));
  }

  function populateProjectSelect(selectEl, defaultPathOrId = '') {
    if (!selectEl) return;
    const opts = [`<option value="">Current directory</option>`];
    for (const p of state.projects || []) {
      if (p.workspacePath) {
        opts.push(`<option value="${esc(p.workspacePath)}">${esc(p.name)} — ${esc(p.workspacePath.slice(-38))}</option>`);
      }
    }
    selectEl.innerHTML = opts.join('');
    if (defaultPathOrId) {
      const match = [...selectEl.options].find((o) => o.value === defaultPathOrId);
      if (match) selectEl.value = defaultPathOrId;
    }
  }

  function renderAgyTabs() {
    const bar = document.getElementById('agy-tabs-bar');
    if (!bar) return;
    if (!agySessions.length) {
      bar.innerHTML = `<span class="muted" style="font-size:11px">No active agy PTY sessions yet.</span>`;
      return;
    }
    bar.innerHTML = agySessions.map((s) => (
      `<button type="button" class="agy-tab ${s.id === activePtyId ? 'active' : ''}" data-agy-tab="${esc(s.id)}">` +
      `<span class="state-dot ${s.running ? 'working' : 'waiting'}"></span>` +
      `<span>${esc(s.title || s.id.slice(0, 8))}</span>` +
      `</button>`
    )).join('');
    bar.querySelectorAll('[data-agy-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activePtyId = btn.dataset.agyTab;
        renderAgyTabs();
        renderAgyTerminal();
      });
    });
  }

  function renderAgyTerminal() {
    const outEl = document.getElementById('agy-terminal-out');
    if (!outEl) return;
    if (!activePtyId) {
      outEl.textContent = 'Start a session above to launch interactive agy CLI (supports /btw, /plan, /swarm, /compact, /model, /effort, /usage and all skills).';
      return;
    }
    const raw = agyBufByPty.get(activePtyId) || '';
    const nearBottom = outEl.scrollHeight - outEl.scrollTop - outEl.clientHeight < 90;
    outEl.innerHTML = raw ? ansiToHtml(raw) : '<span class="muted">Waiting for agy output…</span>';
    if (nearBottom) outEl.scrollTop = outEl.scrollHeight;
  }

  async function refreshAgyStatus() {
    const banner = document.getElementById('agy-unavailable-banner');
    const startBtn = document.getElementById('agy-start-btn');
    const badge = document.getElementById('agy-status-badge');
    try {
      const st = await apiGet('/api/agy/status');
      agySessions = Array.isArray(st?.sessions) ? st.sessions : [];
      if (!st?.ptySupported) {
        if (banner) {
          banner.classList.remove('hidden');
          banner.textContent = st?.note || 'Interactive ConPTY agy sessions require the Rust standalone binary (swarm-studio.exe).';
        }
        if (startBtn) startBtn.disabled = true;
        if (badge) { badge.textContent = 'Rust binary required'; badge.className = 'badge waiting'; }
      } else {
        if (banner) banner.classList.add('hidden');
        if (startBtn) startBtn.disabled = false;
        if (badge) {
          const live = agySessions.filter((s) => s.running).length;
          badge.textContent = live > 0 ? `${live} live PTY` : 'ConPTY ready';
          badge.className = `badge ${live > 0 ? 'done' : 'role'}`;
        }
      }
      if (!activePtyId && agySessions.length) activePtyId = agySessions[0].id;
      renderAgyTabs();
    } catch {
      if (banner) {
        banner.classList.remove('hidden');
        banner.textContent = 'Could not reach /api/agy/status. Launch swarm-studio.exe (Rust) for live ConPTY /btw sessions.';
      }
    }
  }

  async function pollAgyOutput() {
    if (!isAgyModalOpen() || !activePtyId || !state.runtimeInfo?.agyPty) return;
    const since = agySeqByPty.get(activePtyId) || 0;
    try {
      const res = await apiGet(`/api/agy/output?id=${encodeURIComponent(activePtyId)}&since=${since}`);
      if (Array.isArray(res?.chunks) && res.chunks.length) {
        const prev = agyBufByPty.get(activePtyId) || '';
        const merged = (prev + res.chunks.join('')).slice(-256000);
        agyBufByPty.set(activePtyId, merged);
        agySeqByPty.set(activePtyId, Number(res.seq) || since);
        renderAgyTerminal();
      }
      const sess = agySessions.find((s) => s.id === activePtyId);
      if (sess && typeof res?.running === 'boolean' && sess.running !== res.running) {
        sess.running = res.running;
        renderAgyTabs();
      }
    } catch (err) {
      if (String(err?.message || '').includes('HTTP 404')) {
        stopAgyPolling();
        if (activePtyId) {
          agyBufByPty.delete(activePtyId);
          agySeqByPty.delete(activePtyId);
          activePtyId = '';
        }
        renderAgyTabs();
        renderAgyTerminal();
      }
    }
  }

  function startAgyPolling() {
    stopAgyPolling();
    agyPollTimer = setInterval(pollAgyOutput, 320);
  }

  function stopAgyPolling() {
    if (agyPollTimer) {
      clearInterval(agyPollTimer);
      agyPollTimer = null;
    }
  }

  async function startAgySession({ cwd = '', newProject = false } = {}) {
    const startBtn = document.getElementById('agy-start-btn');
    const chosenCwd = cwd || document.getElementById('agy-project')?.value || '';
    const model = document.getElementById('agy-model')?.value || '';
    const mode = document.getElementById('agy-mode')?.value || '';
    const effort = document.getElementById('agy-effort')?.value || '';
    const isNewProj = newProject || Boolean(document.getElementById('agy-new-proj')?.checked);
    if (startBtn) { startBtn.disabled = true; startBtn.textContent = 'Starting…'; }
    try {
      const res = await apiPost('/api/agy/start', { cwd: chosenCwd, model, mode, effort, newProject: isNewProj });
      if (!res?.ok || !res.session?.id) {
        showToast(res?.error || 'Could not start agy PTY session', 'error');
        return;
      }
      activePtyId = res.session.id;
      agySeqByPty.set(activePtyId, 0);
      agyBufByPty.set(activePtyId, '');
      await refreshAgyStatus();
      renderAgyTabs();
      renderAgyTerminal();
      startAgyPolling();
      showToast('agy PTY session started', 'ok');
      agyCallbacks.onAgySessionsChanged?.({ ptyId: activePtyId });
      setTimeout(() => document.getElementById('agy-input')?.focus(), 60);
    } catch (err) {
      showToast(err?.message || 'Failed to start agy PTY', 'error');
    } finally {
      if (startBtn) { startBtn.disabled = false; startBtn.textContent = 'Start Session'; }
    }
  }

  async function sendAgyInput(text, { sendEnter = true, rawKey = '' } = {}) {
    if (!activePtyId) {
      showToast('Start an agy PTY session first', 'error');
      return;
    }
    let finalText = text;
    if (!rawKey && agyAttachments.length) {
      const suffix = agyAttachments.map((a) => `[Attached file: ${a.path}]`).join(' ');
      finalText = `${String(text || '').trim()} ${suffix}`.trim();
    }
    try {
      const res = await apiPost('/api/agy/input', {
        id: activePtyId,
        text: finalText,
        sendEnter,
        rawKey,
      });
      if (!res?.ok) {
        showToast(res?.error || 'Failed to send input', 'error');
        return;
      }
      if (!rawKey && finalText) {
        agyCmdHistory.push(text);
        if (agyCmdHistory.length > 50) agyCmdHistory.shift();
        agyHistIdx = agyCmdHistory.length;
        agyAttachments = [];
        renderAttachmentChips(document.getElementById('agy-attachments'), agyAttachments, removeAgyAttachment);
      }
      setTimeout(pollAgyOutput, 100);
    } catch (err) {
      showToast(err?.message || 'Failed to send PTY input', 'error');
    }
  }

  function removeAgyAttachment(idx) {
    agyAttachments.splice(idx, 1);
    renderAttachmentChips(document.getElementById('agy-attachments'), agyAttachments, removeAgyAttachment);
  }

  let agyModelsLoaded = false;
  let agyModelsList = [];
  let composerModelId = '';
  let expandedModelFamily = '';

  try { composerModelId = localStorage.getItem('ss_composer_model') || ''; } catch { /* ignore */ }

  function modelBrandIconSvg(name) {
    const s = String(name || '');
    if (/^gemini/i.test(s)) {
      return (
        `<svg class="cm-brand-svg cm-brand-gemini" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">` +
        `<defs><linearGradient id="cmGemGrad" x1="0" y1="0" x2="1" y2="1">` +
        `<stop offset="0%" stop-color="#4285f4"/><stop offset="45%" stop-color="#2dd4bf"/><stop offset="78%" stop-color="#fbbc05"/><stop offset="100%" stop-color="#ea4335"/>` +
        `</linearGradient></defs>` +
        `<path fill="url(#cmGemGrad)" d="M12 2c.6 5.2 4.8 9.4 10 10-5.2.6-9.4 4.8-10 10-.6-5.2-4.8-9.4-10-10 5.2-.6 9.4-4.8 10-10Z"/>` +
        `</svg>`
      );
    }
    if (/^orchestrator/i.test(s)) {
      return (
        `<svg class="cm-brand-svg cm-brand-orch" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
        `<circle cx="5" cy="12" r="2.2"/><circle cx="19" cy="6" r="2.2"/><circle cx="19" cy="18" r="2.2"/>` +
        `<path d="M7.2 12H12l4.8-5M12 12l4.8 5"/>` +
        `</svg>`
      );
    }
    if (/^claude/i.test(s)) {
      return (
        `<svg class="cm-brand-svg cm-brand-claude" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">` +
        `<path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4"/>` +
        `</svg>`
      );
    }
    return (
      `<svg class="cm-brand-svg cm-brand-auto" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" aria-hidden="true">` +
      `<path d="M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6L4.5 10.5l5.6-1.9L12 3Z"/>` +
      `</svg>`
    );
  }

  function normalizeEffortDisplay(effort) {
    const e = String(effort || '').trim();
    if (/^xhigh$/i.test(e)) return 'Extra High';
    return e;
  }

  function effortRank(effort) {
    const e = String(effort || '').toLowerCase();
    if (e === 'low') return 0;
    if (e === 'medium') return 1;
    if (e === 'high') return 2;
    if (e === 'xhigh' || e === 'extra high') return 3;
    if (e === 'neon') return 0;
    if (e === 'carbon') return 1;
    return 9;
  }

  function parseModelEntry(m) {
    const id = String(m?.id || '').trim();
    const label = String(m?.label || id).trim();
    const match = /^(.+?)\s*\(([^)]+)\)$/.exec(label);
    if (match) {
      const family = match[1].trim();
      const effort = match[2].trim();
      return { id, label, family, effort, effortDisplay: normalizeEffortDisplay(effort) };
    }
    return { id, label, family: label, effort: '', effortDisplay: '' };
  }

  function groupModelsByFamily(list) {
    const src = Array.isArray(list) && list.length ? list : [
      { id: 'flash', label: 'Flash (Fast)' },
      { id: 'pro', label: 'Pro (Reasoning)' },
      { id: 'flash_lite', label: 'Flash Lite (Light)' },
    ];
    const groupsMap = new Map();
    for (const raw of src) {
      const parsed = parseModelEntry(raw);
      if (!parsed.id) continue;
      if (!groupsMap.has(parsed.family)) {
        groupsMap.set(parsed.family, {
          family: parsed.family,
          isNew: /^(gemini neon|gemini helium|orchestrator)$/i.test(parsed.family),
          variants: [],
        });
      }
      groupsMap.get(parsed.family).variants.push(parsed);
    }
    const groups = [...groupsMap.values()];
    for (const g of groups) {
      g.variants.sort((a, b) => effortRank(a.effort) - effortRank(b.effort));
    }
    return groups;
  }

  function humanizeFallbackModelId(id) {
    const s = String(id || '').trim();
    if (!s) return { family: 'Auto', effortDisplay: '' };
    if (s === 'flash') return { family: 'Flash', effortDisplay: '' };
    if (s === 'pro') return { family: 'Pro', effortDisplay: '' };
    if (s === 'flash_lite') return { family: 'Flash Lite', effortDisplay: '' };
    const parts = s.split(/[-_]+/).filter(Boolean).map((p) => p.charAt(0).toUpperCase() + p.slice(1));
    if (parts.length > 1 && /^(low|medium|high|xhigh|neon|carbon)$/i.test(parts[parts.length - 1])) {
      const eff = parts.pop();
      return { family: parts.join(' '), effortDisplay: normalizeEffortDisplay(eff) };
    }
    return { family: parts.join(' '), effortDisplay: '' };
  }

  function renderComposerModelTrigger() {
    const hiddenInp = document.getElementById('composer-model');
    if (hiddenInp) hiddenInp.value = composerModelId;
    const iconEl = document.getElementById('composer-model-icon');
    const lblEl = document.getElementById('composer-model-label');
    const effEl = document.getElementById('composer-model-effort');
    if (!lblEl) return;

    if (!composerModelId) {
      if (iconEl) iconEl.innerHTML = modelBrandIconSvg('Auto');
      lblEl.textContent = 'Auto';
      if (effEl) { effEl.textContent = ''; effEl.classList.add('hidden'); }
      return;
    }
    const found = agyModelsList.find((m) => m.id === composerModelId);
    const info = found ? parseModelEntry(found) : humanizeFallbackModelId(composerModelId);
    if (iconEl) iconEl.innerHTML = modelBrandIconSvg(info.family);
    lblEl.textContent = info.family;
    if (effEl) {
      effEl.textContent = info.effortDisplay || '';
      effEl.classList.toggle('hidden', !info.effortDisplay);
    }
  }

  function setComposerModel(id, { close = true } = {}) {
    composerModelId = String(id || '').trim();
    try { localStorage.setItem('ss_composer_model', composerModelId); } catch { /* ignore */ }
    renderComposerModelTrigger();
    renderComposerModelMenu();
    if (close) closeComposerModelPopover();
  }

  function renderComposerModelMenu() {
    const listEl = document.getElementById('composer-model-list');
    if (!listEl) return;
    const groups = groupModelsByFamily(agyModelsList);
    const checkSvg = `<svg class="icon-xs cm-check" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.4l3 3 6.6-6.8"/></svg>`;
    const chevSvg = `<svg class="icon-xs cm-row-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>`;

    const autoActive = !composerModelId;
    let html = (
      `<button type="button" class="cm-row ${autoActive ? 'active' : ''}" data-cm-pick="">` +
      `<span class="cm-icon">${modelBrandIconSvg('Auto')}</span>` +
      `<span class="cm-row-title">Auto</span>` +
      `<span class="cm-row-effort">Default</span>` +
      `<span class="spacer"></span>` +
      (autoActive ? checkSvg : '') +
      `</button>`
    );

    for (const g of groups) {
      const activeVar = g.variants.find((v) => v.id === composerModelId) || null;
      const previewVar = activeVar
        || g.variants.find((v) => /^medium$/i.test(v.effort))
        || g.variants.find((v) => /^high$/i.test(v.effort))
        || g.variants[0];
      const hasMulti = g.variants.length > 1;
      const isExpanded = hasMulti && expandedModelFamily === g.family;

      html += (
        `<button type="button" class="cm-row ${activeVar ? 'active' : ''} ${isExpanded ? 'expanded' : ''}" ` +
        (hasMulti ? `data-cm-family="${esc(g.family)}"` : `data-cm-pick="${esc(previewVar?.id || '')}"`) +
        `>` +
        `<span class="cm-icon">${modelBrandIconSvg(g.family)}</span>` +
        `<span class="cm-row-title">${esc(g.family)}</span>` +
        (previewVar?.effortDisplay ? `<span class="cm-row-effort">${esc(previewVar.effortDisplay)}</span>` : '') +
        (g.isNew ? `<span class="cm-new-pill">New</span>` : '') +
        `<span class="spacer"></span>` +
        (activeVar ? checkSvg : '') +
        (hasMulti ? chevSvg : '') +
        `</button>`
      );

      if (isExpanded) {
        html += `<div class="cm-effort-strip">` + g.variants.map((v) => {
          const vActive = v.id === composerModelId;
          return (
            `<button type="button" class="cm-effort-pill ${vActive ? 'active' : ''}" data-cm-pick="${esc(v.id)}">` +
            `<span>${esc(v.effortDisplay || v.label)}</span>` +
            `</button>`
          );
        }).join('') + `</div>`;
      }
    }

    listEl.innerHTML = html;
    listEl.querySelectorAll('[data-cm-family]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const fam = btn.dataset.cmFamily || '';
        expandedModelFamily = expandedModelFamily === fam ? '' : fam;
        renderComposerModelMenu();
      });
    });
    listEl.querySelectorAll('[data-cm-pick]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        setComposerModel(btn.dataset.cmPick || '', { close: true });
      });
    });
  }

  function closeComposerModelPopover() {
    document.getElementById('composer-model-menu')?.classList.add('hidden');
    document.getElementById('composer-model-btn')?.setAttribute('aria-expanded', 'false');
  }

  function openComposerModelPopover() {
    const menu = document.getElementById('composer-model-menu');
    const btn = document.getElementById('composer-model-btn');
    if (!menu || !btn) return;
    document.querySelectorAll('.popover').forEach((p) => { if (p !== menu) p.classList.add('hidden'); });
    const found = agyModelsList.find((m) => m.id === composerModelId);
    if (found) {
      expandedModelFamily = parseModelEntry(found).family;
    }
    renderComposerModelMenu();
    menu.classList.remove('hidden');
    btn.setAttribute('aria-expanded', 'true');
    if (!agyModelsLoaded) loadAgyModels(false);
  }

  function initComposerModelPopover() {
    renderComposerModelTrigger();
    renderComposerModelMenu();
    const btn = document.getElementById('composer-model-btn');
    const menu = document.getElementById('composer-model-menu');
    if (!btn || !menu) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (menu.classList.contains('hidden')) openComposerModelPopover();
      else closeComposerModelPopover();
    });
    document.getElementById('composer-model-refresh')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const rb = e.currentTarget;
      rb.classList.add('spinning');
      try {
        await loadAgyModels(true);
      } finally {
        setTimeout(() => rb.classList.remove('spinning'), 320);
      }
    });
    document.getElementById('composer-model-usage-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      closeComposerModelPopover();
      openUsagePopover();
    });
  }

  async function loadAgyModels(force = false) {
    if (agyModelsLoaded && !force) return;
    try {
      const res = await apiGet(`/api/agy/models${force ? '?force=1' : ''}`);
      const list = Array.isArray(res?.models) ? res.models : [];
      if (!list.length) return;
      agyModelsLoaded = true;
      agyModelsList = list;
      const agySel = document.getElementById('agy-model');
      if (agySel) {
        const prev = agySel.value;
        agySel.innerHTML =
          `<option value="">Default model</option>` +
          list.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('');
        if (prev && [...agySel.options].some((o) => o.value === prev)) agySel.value = prev;
      }
      const ncSel = document.getElementById('nc-model');
      if (ncSel) {
        const prev = ncSel.value;
        ncSel.innerHTML =
          `<option value="">Default (Auto)</option>` +
          `<option value="flash">Flash</option>` +
          `<option value="pro">Pro</option>` +
          `<option value="flash_lite">Flash Lite</option>` +
          `<optgroup label="agy CLI Models">` +
          list.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('') +
          `</optgroup>`;
        if (prev && [...ncSel.options].some((o) => o.value === prev)) ncSel.value = prev;
      }
      renderComposerModelTrigger();
      renderComposerModelMenu();
    } catch {
      // Keep fallback model options if agy models is unavailable.
    }
  }

  async function refreshAgyServerStatus() {
    const pill = document.getElementById('agy-server-pill');
    const toggle = document.getElementById('agy-server-toggle');
    if (!pill && !toggle) return;
    try {
      const st = await apiGet('/api/agy/server');
      const run = Boolean(st?.running);
      if (pill) {
        pill.textContent = run ? 'CLI Server: Active' : 'CLI Server: Off';
        pill.className = `badge ${run ? 'done' : ''}`;
        pill.title = st?.statusText || '';
      }
      if (toggle) {
        toggle.textContent = run ? 'Stop' : 'Start';
        toggle.dataset.running = run ? '1' : '0';
      }
    } catch {
      if (pill) pill.textContent = 'CLI Server: N/A';
    }
  }

  async function startAgyForConversation({ cwd = '', conversationId = '', model = '', prompt = '' } = {}) {
    const res = await apiPost('/api/agy/start', { cwd, conversationId, model, prompt });
    if (!res?.ok || !res.session?.id) {
      throw new Error(res?.error || 'Could not start agy PTY session');
    }
    activePtyId = res.session.id;
    agySeqByPty.set(activePtyId, 0);
    agyBufByPty.set(activePtyId, '');
    await refreshAgyStatus();
    agyCallbacks.onAgySessionsChanged?.({ selectPtyId: activePtyId });
    return res.session;
  }

  async function openAgyModal({ cwd = '', prefill = '', autoStart = false } = {}) {
    const modal = document.getElementById('agy-modal');
    if (!modal) return;
    populateProjectSelect(document.getElementById('agy-project'), cwd || state.sessionSnap?.workspacePath || '');
    modal.classList.remove('hidden');
    loadAgyModels(false);
    refreshAgyServerStatus();
    await refreshAgyStatus();
    if (prefill) {
      const inp = document.getElementById('agy-input');
      if (inp) { inp.value = prefill; setTimeout(() => inp.focus(), 40); }
    }
    if (autoStart && state.runtimeInfo?.agyPty) {
      await startAgySession({ cwd });
    } else if (state.runtimeInfo?.agyPty && activePtyId) {
      startAgyPolling();
      pollAgyOutput();
    }
  }

  async function focusAgyPty(ptyId) {
    if (!ptyId) {
      await openAgyModal();
      return;
    }
    activePtyId = ptyId;
    await openAgyModal();
    renderAgyTabs();
    renderAgyTerminal();
    if (state.runtimeInfo?.agyPty) {
      startAgyPolling();
      pollAgyOutput();
    }
  }

  function closeAgyModal() {
    document.getElementById('agy-modal')?.classList.add('hidden');
    stopAgyPolling();
  }

  function wireAgyModalEvents() {
    document.getElementById('agy-close')?.addEventListener('click', closeAgyModal);
    document.getElementById('agy-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'agy-modal') closeAgyModal();
    });
    document.getElementById('agy-start-btn')?.addEventListener('click', () => startAgySession());
    document.getElementById('agy-server-toggle')?.addEventListener('click', async () => {
      const btn = document.getElementById('agy-server-toggle');
      const run = btn?.dataset?.running === '1';
      const action = run ? 'stop' : 'start';
      if (btn) { btn.disabled = true; btn.textContent = run ? 'Stopping…' : 'Starting…'; }
      try {
        const res = await apiPost('/api/agy/server', { action });
        showToast(res?.ok ? `agy CLI server ${action}ed` : (res?.error || 'Server action failed'), res?.ok ? 'ok' : 'error');
        await refreshAgyServerStatus();
      } catch (err) {
        showToast(err?.message || 'CLI server toggle failed', 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    });
    document.querySelectorAll('[data-agy-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        sendAgyInput('', { rawKey: btn.dataset.agyKey || '', sendEnter: false });
      });
    });
    document.getElementById('agy-pin-workspace-btn')?.addEventListener('click', () => {
      const targetId = activePtyId;
      closeAgyModal();
      if (targetId) {
        agyCallbacks.onAgySessionsChanged?.({ selectPtyId: targetId });
      } else {
        showToast('Start an agy PTY session first', 'error');
      }
    });
    document.getElementById('agy-login-btn')?.addEventListener('click', async () => {
      try {
        const res = await apiPost('/api/agy/login', {});
        showToast(res?.ok ? 'Opened agy sign-in terminal window' : (res?.error || 'Could not launch agy sign-in'), res?.ok ? 'ok' : 'error');
      } catch (err) {
        showToast(err?.message || 'Sign-in launcher requires swarm-studio.exe (Rust)', 'error');
      }
    });
    document.getElementById('agy-ctrlc-btn')?.addEventListener('click', () => sendAgyInput('', { rawKey: 'ctrl-c', sendEnter: false }));
    document.getElementById('agy-clear-btn')?.addEventListener('click', () => {
      if (activePtyId) agyBufByPty.set(activePtyId, '');
      renderAgyTerminal();
    });
    document.getElementById('agy-stop-btn')?.addEventListener('click', async () => {
      if (!activePtyId) return;
      const stoppingId = activePtyId;
      stopAgyPolling();
      activePtyId = '';
      try {
        await apiPost('/api/agy/stop', { id: stoppingId });
        agyBufByPty.delete(stoppingId);
        agySeqByPty.delete(stoppingId);
        showToast('Session stopped', 'ok');
        agyCallbacks.onAgySessionsChanged?.({ stoppedPtyId: stoppingId });
        await refreshAgyStatus();
        renderAgyTerminal();
      } catch (err) {
        showToast(err?.message || 'Could not stop session', 'error');
      }
    });
    document.querySelectorAll('[data-agy-quick]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cmd = btn.dataset.agyQuick || '';
        const inp = document.getElementById('agy-input');
        if (cmd.endsWith(' ')) {
          if (inp) { inp.value = cmd; inp.focus(); }
        } else {
          sendAgyInput(cmd, { sendEnter: true });
        }
      });
    });

    const agyInp = document.getElementById('agy-input');
    const doSend = () => {
      const val = agyInp?.value || '';
      if (!val.trim() && !agyAttachments.length) return;
      sendAgyInput(val, { sendEnter: true });
      if (agyInp) agyInp.value = '';
    };
    document.getElementById('agy-send-btn')?.addEventListener('click', doSend);
    agyInp?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        doSend();
      } else if (e.key === 'ArrowUp' && !agyInp.value && agyCmdHistory.length) {
        agyHistIdx = Math.max(0, agyHistIdx - 1);
        agyInp.value = agyCmdHistory[agyHistIdx] || '';
      } else if (e.key === 'ArrowDown' && agyHistIdx >= 0) {
        agyHistIdx = Math.min(agyCmdHistory.length, agyHistIdx + 1);
        agyInp.value = agyCmdHistory[agyHistIdx] || '';
      }
    });

    document.getElementById('agy-attach-btn')?.addEventListener('click', () => {
      document.getElementById('agy-file-input')?.click();
    });
    document.getElementById('agy-file-input')?.addEventListener('change', async (e) => {
      const up = await uploadFilesToServer(e.target.files);
      if (up.length) {
        agyAttachments.push(...up);
        renderAttachmentChips(document.getElementById('agy-attachments'), agyAttachments, removeAgyAttachment);
      }
      e.target.value = '';
    });
    wireDropAndPaste(document.getElementById('agy-modal'), agyInp, async (files) => {
      const up = await uploadFilesToServer(files);
      if (up.length) {
        agyAttachments.push(...up);
        renderAttachmentChips(document.getElementById('agy-attachments'), agyAttachments, removeAgyAttachment);
      }
    });
    if (agyInp) attachSlashPalette(agyInp, { allowPtyOnly: true });
  }

  // ---------------------------------------------------------------------------
  // 5. New Project Modal (`+ Project` + Native Folder Picker)
  // ---------------------------------------------------------------------------

  function openNewProjectModal() {
    const modal = document.getElementById('new-project-modal');
    if (!modal) return;
    const launchTick = document.getElementById('np-launch-agy');
    if (launchTick) launchTick.checked = Boolean(state.runtimeInfo?.agyPty);
    const note = document.getElementById('np-note');
    if (note) note.textContent = '';
    modal.classList.remove('hidden');
    setTimeout(() => document.getElementById('np-path')?.focus(), 30);
  }

  function closeNewProjectModal() {
    document.getElementById('new-project-modal')?.classList.add('hidden');
  }

  function wireNewProjectModalEvents() {
    document.getElementById('np-close')?.addEventListener('click', closeNewProjectModal);
    document.getElementById('np-cancel')?.addEventListener('click', closeNewProjectModal);
    document.getElementById('new-project-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'new-project-modal') closeNewProjectModal();
    });
    document.getElementById('np-browse-btn')?.addEventListener('click', async () => {
      const btn = document.getElementById('np-browse-btn');
      if (btn) { btn.disabled = true; btn.textContent = 'Picking…'; }
      try {
        const res = await apiPost('/api/pick-folder', {});
        if (res?.ok && res.path) {
          const inp = document.getElementById('np-path');
          if (inp) inp.value = res.path;
        } else if (!res?.cancelled && res?.error) {
          showToast(res.error, 'error');
        }
      } catch (err) {
        showToast(err?.message || 'Folder picker unavailable', 'error');
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Browse…'; }
      }
    });
    document.getElementById('np-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const folderPath = (document.getElementById('np-path')?.value || '').trim();
      const createDir = Boolean(document.getElementById('np-create-dir')?.checked);
      const launchAgy = Boolean(document.getElementById('np-launch-agy')?.checked);
      const btn = document.getElementById('np-submit');
      if (!folderPath) return;
      if (btn) { btn.disabled = true; btn.textContent = 'Adding…'; }
      try {
        const res = await apiPost('/api/projects/create', { folderPath, createDir, runAgyInit: launchAgy });
        if (!res?.ok) {
          showToast(res?.error || 'Could not add project', 'error');
          return;
        }
        if (res.project) {
          state.projects = state.projects.filter((p) => p.id !== res.project.id);
          state.projects.unshift(res.project);
        }
        closeNewProjectModal();
        showToast(`Added project "${res.project?.name || folderPath}"`, 'ok');
        if (agyCallbacks.onProjectsChanged) await agyCallbacks.onProjectsChanged(res.project);
        if (launchAgy) {
          await openAgyModal({ cwd: res.project?.workspacePath || folderPath, autoStart: true });
        }
      } catch (err) {
        showToast(err?.message || 'Failed to add project', 'error');
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Add Project'; }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 6. Sidecar External Web / LAN Bridge Popover
  // ---------------------------------------------------------------------------

  async function refreshBridgeStatus() {
    const badge = document.getElementById('bridge-status-badge');
    const titleEl = document.getElementById('bridge-menu-title');
    const hostPane = document.getElementById('bridge-host-pane');
    const clientPane = document.getElementById('bridge-client-pane');
    const bridgeBtn = document.getElementById('bridge-btn');
    const toggleBtn = document.getElementById('bridge-toggle-btn');
    const urlBox = document.getElementById('bridge-url-box');
    const portInp = document.getElementById('bridge-port');
    const lanTick = document.getElementById('bridge-lan');
    const connUrlInp = document.getElementById('bridge-connect-url');
    const connBtn = document.getElementById('bridge-connect-btn');
    const discBtn = document.getElementById('bridge-disconnect-btn');
    try {
      const st = await apiGet('/api/bridge/status');
      const isClient = st?.mode === 'client' || Boolean(state.runtimeInfo?.bridgeClientSupported && !state.runtimeInfo?.bridgeSupported);
      if (hostPane) hostPane.classList.toggle('hidden', isClient);
      if (clientPane) clientPane.classList.toggle('hidden', !isClient);
      if (titleEl) titleEl.textContent = isClient ? 'Connect Desktop Bridge' : 'Web / LAN Bridge';

      if (isClient) {
        const connected = Boolean(st?.connected);
        const diagNote = document.getElementById('bridge-diag-note');
        if (badge) {
          badge.textContent = connected
            ? (st?.autoConnected ? 'Connected (Auto)' : 'Connected')
            : 'Disconnected';
          badge.className = `badge ${connected ? 'done' : ''}`;
        }
        if (bridgeBtn) bridgeBtn.classList.toggle('active', connected);
        if (connUrlInp && connected && st?.url) connUrlInp.value = st.url;
        if (connBtn) connBtn.textContent = connected ? 'Reconnect' : 'Connect';
        if (discBtn) discBtn.classList.toggle('hidden', !connected);
        if (diagNote) {
          if (connected) {
            diagNote.textContent = st?.autoConnected
              ? 'Paired automatically with Antigravity Desktop.'
              : 'Connected to bridge URL.';
            diagNote.classList.remove('hidden');
          } else if (st?.desktopBridgeInstalled) {
            diagNote.textContent = 'Antigravity Desktop Bridge waiting… If Antigravity is already open, reload the Swarm Studio plugin once (or restart Antigravity).';
            diagNote.classList.remove('hidden');
          } else {
            diagNote.textContent = 'Run install.ps1 to install the background Desktop Bridge sidecar.';
            diagNote.classList.remove('hidden');
          }
        }
        return;
      }

      const running = Boolean(st?.running);
      const isDaemon = st?.managedBy === 'desktop_bridge';
      if (badge) {
        badge.textContent = running
          ? (isDaemon ? `Auto Daemon :${st.port}` : `Live :${st.port}`)
          : 'Stopped';
        badge.className = `badge ${running ? 'done' : ''}`;
      }
      if (bridgeBtn) bridgeBtn.classList.toggle('active', running);
      if (toggleBtn) {
        toggleBtn.textContent = running && !isDaemon ? 'Stop Bridge' : (isDaemon ? 'Start LAN Bridge' : 'Start Bridge');
        toggleBtn.dataset.running = running && !isDaemon ? '1' : '0';
      }
      if (portInp && !running && st?.port) portInp.value = String(st.port);
      if (lanTick && !running) lanTick.checked = Boolean(st?.lan);
      if (urlBox) {
        if (running && st.localUrl) {
          const urls = [st.localUrl, ...(st.lanUrls || [])];
          urlBox.classList.remove('hidden');
          urlBox.innerHTML = urls.map((u) => (
            `<div class="bridge-url-row">` +
            `<code class="mono">${esc(u)}</code>` +
            `<button type="button" class="btn-ghost sm" data-copy-url="${esc(u)}">Copy</button>` +
            `</div>`
          )).join('');
          urlBox.querySelectorAll('[data-copy-url]').forEach((b) => {
            b.addEventListener('click', () => {
              navigator.clipboard?.writeText(b.dataset.copyUrl).then(() => showToast('URL copied', 'ok'));
            });
          });
        } else {
          urlBox.classList.add('hidden');
          urlBox.innerHTML = '';
        }
      }
    } catch {
      // Ignore if backend does not expose bridge endpoints.
    }
  }

  function openBridgePopover() {
    const btn = document.getElementById('bridge-btn');
    const menu = document.getElementById('bridge-menu');
    if (!btn || !menu) return;
    document.querySelectorAll('.popover').forEach((p) => { if (p !== menu) p.classList.add('hidden'); });
    menu.classList.remove('hidden');
    btn.setAttribute('aria-expanded', 'true');
    refreshBridgeStatus();
  }

  function initBridgePopover() {
    const btn = document.getElementById('bridge-btn');
    const menu = document.getElementById('bridge-menu');
    if (!btn || !menu) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = menu.classList.contains('hidden');
      if (willOpen) openBridgePopover();
      else {
        menu.classList.add('hidden');
        btn.setAttribute('aria-expanded', 'false');
      }
    });
    document.getElementById('bridge-toggle-btn')?.addEventListener('click', async () => {
      const tb = document.getElementById('bridge-toggle-btn');
      const running = tb?.dataset?.running === '1';
      try {
        if (running) {
          await apiPost('/api/bridge/stop', {});
          showToast('Web bridge stopped', 'ok');
        } else {
          const port = Number(document.getElementById('bridge-port')?.value) || 4790;
          const lan = Boolean(document.getElementById('bridge-lan')?.checked);
          const res = await apiPost('/api/bridge/start', { port, lan });
          showToast(res?.ok ? `Web bridge live on :${res.port}` : (res?.error || 'Failed to start bridge'), res?.ok ? 'ok' : 'error');
        }
        await refreshBridgeStatus();
        agyCallbacks.onBridgeChanged?.();
      } catch (err) {
        showToast(err?.message || 'Bridge toggle failed', 'error');
      }
    });
    document.getElementById('bridge-auto-btn')?.addEventListener('click', async () => {
      const ab = document.getElementById('bridge-auto-btn');
      if (ab) ab.disabled = true;
      try {
        const res = await apiPost('/api/bridge/autoconnect', {});
        showToast(res?.ok ? `Auto-connected to ${res.url}` : (res?.error || 'No local Antigravity bridge found'), res?.ok ? 'ok' : 'error');
        await refreshBridgeStatus();
        agyCallbacks.onBridgeChanged?.();
      } catch (err) {
        showToast(err?.message || 'Auto-connect failed', 'error');
      } finally {
        if (ab) ab.disabled = false;
      }
    });
    document.getElementById('bridge-connect-btn')?.addEventListener('click', async () => {
      const url = (document.getElementById('bridge-connect-url')?.value || '').trim();
      if (!url) {
        showToast('Paste the Sidecar Bridge URL first', 'error');
        document.getElementById('bridge-connect-url')?.focus();
        return;
      }
      const cbtn = document.getElementById('bridge-connect-btn');
      if (cbtn) { cbtn.disabled = true; cbtn.textContent = 'Connecting…'; }
      try {
        const res = await apiPost('/api/bridge/connect', { url });
        if (res?.ok) {
          showToast(`Connected to Desktop Bridge (${res.url})`, 'ok');
        } else {
          showToast(res?.error || 'Connection failed', 'error');
        }
        await refreshBridgeStatus();
        agyCallbacks.onBridgeChanged?.();
      } catch (err) {
        showToast(err?.message || 'Could not connect to bridge', 'error');
      } finally {
        if (cbtn) cbtn.disabled = false;
      }
    });
    document.getElementById('bridge-disconnect-btn')?.addEventListener('click', async () => {
      try {
        await apiPost('/api/bridge/disconnect', {});
        showToast('Disconnected from Desktop Bridge', 'ok');
        await refreshBridgeStatus();
        agyCallbacks.onBridgeChanged?.();
      } catch (err) {
        showToast(err?.message || 'Disconnect failed', 'error');
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 7. Native Workspace /btw Drawer & Structured `agy` Stream-JSON Runner
  // ---------------------------------------------------------------------------

  let btwState = {
    turns: [], // [{ question, runId, run }]
    activeRunId: '',
    conversationId: '',
    cwd: '',
    model: '',
    timer: null,
  };
  let activeChatTimers = new Map();

  function renderBtwDrawer() {
    const drawer = document.getElementById('btw-drawer');
    const body = document.getElementById('btw-body');
    const titleEl = document.getElementById('btw-title');
    const modelEl = document.getElementById('btw-model-pill');
    const statusEl = document.getElementById('btw-status-pill');
    const stopBtn = document.getElementById('btw-stop-btn');
    const openBtn = document.getElementById('btw-open-conv-btn');
    const metaEl = document.getElementById('btw-meta');
    if (!drawer || !body) return;

    const latestTurn = btwState.turns[btwState.turns.length - 1] || null;
    const latestRun = latestTurn?.run || null;
    const isRunning = Boolean(latestRun?.running);

    if (titleEl) titleEl.textContent = btwState.turns[0]?.question?.slice(0, 72) || 'Side question';
    if (modelEl) {
      const m = latestRun?.model || btwState.model || '';
      modelEl.textContent = m;
      modelEl.classList.toggle('hidden', !m);
    }
    if (statusEl) {
      statusEl.textContent = isRunning ? 'Streaming…' : (latestRun?.status === 'ERROR' ? 'Error' : latestRun?.status === 'CANCELED' ? 'Stopped' : 'Done');
      statusEl.className = `badge ${isRunning ? 'live' : latestRun?.status === 'ERROR' ? 'blocked' : 'done'}`;
    }
    stopBtn?.classList.toggle('hidden', !isRunning);
    openBtn?.classList.toggle('hidden', !btwState.conversationId);

    const html = btwState.turns.map((t) => {
      const r = t.run || {};
      const md = r.text
        ? (typeof SS.renderMarkdown === 'function' ? SS.renderMarkdown(r.text) : `<pre>${esc(r.text)}</pre>`)
        : '';
      const activeHint = r.running
        ? `<div class="btw-thinking-line"><span class="state-dot working"></span><span class="activity-shimmer">${esc(r.activeTool ? `Running ${r.activeTool}…` : (r.activeStepType === 'starting' ? 'Starting agy…' : 'Thinking…'))}</span></div>`
        : '';
      const errBox = r.error ? `<div class="step-error-box mono" style="margin-top:6px">${esc(r.error)}</div>` : '';
      const toolRow = Array.isArray(r.toolsUsed) && r.toolsUsed.length
        ? `<div class="btw-tools">${r.toolsUsed.map((tn) => `<span class="badge mono" style="font-size:9.5px">${esc(tn)}</span>`).join('')}</div>`
        : '';
      return (
        `<div class="btw-turn">` +
        `<div class="btw-q">${esc(t.question)}</div>` +
        `<div class="btw-a msg-body">${md}${activeHint}${errBox}${toolRow}</div>` +
        `</div>`
      );
    }).join('');
    body.innerHTML = html || `<p class="muted" style="font-size:12px;margin:0">Ask a quick side question without opening a terminal.</p>`;
    body.scrollTop = body.scrollHeight;

    if (metaEl) {
      const u = latestRun?.usage || {};
      const parts = [];
      if (latestRun?.durationSec > 0) parts.push(`${latestRun.durationSec.toFixed(1)}s`);
      if (u.total_tokens) parts.push(`${Math.round(u.total_tokens).toLocaleString()} tok`);
      else if (u.input_tokens || u.output_tokens) parts.push(`${(u.input_tokens || 0) + (u.output_tokens || 0)} tok`);
      metaEl.textContent = parts.join(' · ');
    }
  }

  function stopBtwPoll() {
    if (btwState.timer) {
      clearInterval(btwState.timer);
      btwState.timer = null;
    }
  }

  function closeBtwDrawer() {
    stopBtwPoll();
    document.getElementById('btw-drawer')?.classList.add('hidden');
  }

  async function pollBtwRun(runId) {
    try {
      const res = await apiGet(`/api/agy/turn?id=${encodeURIComponent(runId)}`);
      if (!res?.run) return;
      const turn = btwState.turns.find((t) => t.runId === runId);
      if (turn) turn.run = res.run;
      if (res.run.conversationId) btwState.conversationId = res.run.conversationId;
      renderBtwDrawer();
      if (res.run.done) {
        stopBtwPoll();
        agyCallbacks.onAgySessionsChanged?.({});
      }
    } catch {
      stopBtwPoll();
    }
  }

  async function askBtwInWorkspace({ question = '', cwd = '', contextTitle = '', contextSnippet = '', model = '', conversationId = '', append = false } = {}) {
    const q = String(question || '').trim();
    if (!q) return;
    const drawer = document.getElementById('btw-drawer');
    if (drawer) drawer.classList.remove('hidden');

    if (!append) {
      stopBtwPoll();
      btwState.turns = [];
      btwState.conversationId = conversationId || '';
      btwState.cwd = cwd || '';
      btwState.model = model || '';
    }
    const turn = { question: q, runId: '', run: { running: true, activeStepType: 'starting', text: '', toolsUsed: [] } };
    btwState.turns.push(turn);
    renderBtwDrawer();

    try {
      const res = await apiPost('/api/btw/ask', {
        question: q,
        cwd: append ? btwState.cwd : cwd,
        contextTitle: append ? '' : contextTitle,
        contextSnippet: append ? '' : contextSnippet,
        model: append ? btwState.model : model,
        conversationId: append ? btwState.conversationId : conversationId,
      });
      if (!res?.ok || !res.run?.runId) {
        turn.run = { running: false, done: true, status: 'ERROR', error: res?.error || 'Could not start /btw turn' };
        renderBtwDrawer();
        return;
      }
      turn.runId = res.run.runId;
      turn.run = res.run;
      btwState.activeRunId = res.run.runId;
      if (res.run.conversationId) btwState.conversationId = res.run.conversationId;
      renderBtwDrawer();
      stopBtwPoll();
      btwState.timer = setInterval(() => pollBtwRun(turn.runId), 260);
    } catch (err) {
      turn.run = { running: false, done: true, status: 'ERROR', error: err?.message || '/btw request failed' };
      renderBtwDrawer();
    }
  }

  function wireBtwDrawerEvents() {
    document.getElementById('btw-close-btn')?.addEventListener('click', closeBtwDrawer);
    document.getElementById('btw-stop-btn')?.addEventListener('click', async () => {
      if (!btwState.activeRunId) return;
      try { await apiPost('/api/agy/turn/stop', { id: btwState.activeRunId }); } catch { /* ignore */ }
      pollBtwRun(btwState.activeRunId);
    });
    document.getElementById('btw-open-conv-btn')?.addEventListener('click', () => {
      const cid = btwState.conversationId;
      if (!cid) return;
      closeBtwDrawer();
      agyCallbacks.onAgySessionsChanged?.({ selectSessionId: cid });
    });
    const sendFollowup = () => {
      const inp = document.getElementById('btw-followup-input');
      const val = (inp?.value || '').trim();
      if (!val) return;
      inp.value = '';
      askBtwInWorkspace({ question: val, append: Boolean(btwState.conversationId) });
    };
    document.getElementById('btw-followup-send')?.addEventListener('click', sendFollowup);
    document.getElementById('btw-followup-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendFollowup();
      }
    });
  }

  function watchStreamRun(runId, { onUpdate = null, onDone = null } = {}) {
    if (!runId) return;
    if (activeChatTimers.has(runId)) clearInterval(activeChatTimers.get(runId));
    const tick = async () => {
      try {
        const res = await apiGet(`/api/agy/turn?id=${encodeURIComponent(runId)}`);
        if (!res?.run) return;
        state.activeStreamRun = res.run;
        onUpdate?.(res.run);
        if (res.run.done) {
          const t = activeChatTimers.get(runId);
          if (t) { clearInterval(t); activeChatTimers.delete(runId); }
          onDone?.(res.run);
          setTimeout(() => {
            if (state.activeStreamRun?.runId === runId && state.activeStreamRun.done) {
              state.activeStreamRun = null;
              onDone?.(res.run);
            }
          }, 900);
        }
      } catch {
        const t = activeChatTimers.get(runId);
        if (t) { clearInterval(t); activeChatTimers.delete(runId); }
      }
    };
    tick();
    activeChatTimers.set(runId, setInterval(tick, 280));
  }

  async function startNativeAgyTurn({ prompt = '', cwd = '', conversationId = '', model = '', mode = '', effort = '', attachments = [], onUpdate = null, onDone = null } = {}) {
    const res = await apiPost('/api/agy/turn', { prompt, cwd, conversationId, model, mode, effort, attachments });
    if (!res?.ok || !res.run?.runId) {
      throw new Error(res?.error || 'Could not start agy streaming turn');
    }
    state.activeStreamRun = res.run;
    onUpdate?.(res.run);
    watchStreamRun(res.run.runId, { onUpdate, onDone });
    return res.run;
  }

  async function stopNativeAgyTurn(runId) {
    if (!runId) return;
    try { await apiPost('/api/agy/turn/stop', { id: runId }); } catch { /* ignore */ }
  }

  function initAgyExtras({ onProjectsChanged, onBridgeChanged, onAgySessionsChanged } = {}) {
    agyCallbacks.onProjectsChanged = onProjectsChanged || null;
    agyCallbacks.onBridgeChanged = onBridgeChanged || null;
    agyCallbacks.onAgySessionsChanged = onAgySessionsChanged || null;
    wireAgyModalEvents();
    wireNewProjectModalEvents();
    wireBtwDrawerEvents();
    initBridgePopover();
    initUsagePopover();
    initComposerModelPopover();
  }

  Object.assign(SS, {
    ansiToHtml,
    askBtwInWorkspace,
    attachSlashPalette,
    closeAgyModal,
    closeBtwDrawer,
    closeComposerModelPopover,
    closeNewProjectModal,
    closeSlashPalette,
    closeUsagePopover,
    fetchModelUsage,
    fmtCtxTok,
    focusAgyPty,
    getLoadedModels: () => agyModelsList.slice(),
    initAgyExtras,
    isAgyModalOpen,
    loadAgyModels,
    loadSlashCommands,
    openAgyModal,
    openBridgePopover,
    openNewProjectModal,
    openUsagePopover,
    refreshBridgeStatus,
    renderAttachmentChips,
    renderUsageWidget,
    startAgyForConversation,
    startNativeAgyTurn,
    stopNativeAgyTurn,
    uploadFilesToServer,
    watchStreamRun,
    wireDropAndPaste,
  });
})();
