/**
 * Swarm Studio Voice Assistant (`Sesli Asistan`) & Composer Dictation.
 *
 * Features:
 * - Turkish (`tr-TR`) & English (`en-US`) Web Speech API recognition with live
 *   interim transcript & optional mic level equalizer bars (getUserMedia + AudioContext)
 * - Turkish-aware fuzzy project matching & deterministic intent parser:
 *   new_task, send_current, btw, swarm, status_report, ui_view_mode, ui_theme
 * - Safe manual confirm by default + optional 3-second cancellable auto-run
 * - Voice confirm/cancel while a draft exists ("gönder"/"iptal" or "send"/"cancel")
 * - Optional SpeechSynthesis TTS replies
 * - Quick dictation mic button right inside the bottom composer
 * - Recent voice tasks history (last 5 dispatched tasks)
 *
 * Classic IIFE attached to `window.SwarmStudio` (no ES modules, zero deps).
 */
(() => {
  const SS = (window.SwarmStudio = window.SwarmStudio || {});

  const LS_LANG = 'swarm-studio.voiceLang';
  const LS_TTS = 'swarm-studio.voiceTts';
  const LS_AUTO = 'swarm-studio.voiceAutoRun';
  const LS_HIST = 'swarm-studio.voiceHistory';

  function safeGet(k, fallback = '') {
    try {
      const v = window.localStorage?.getItem(k);
      return v != null ? v : fallback;
    } catch {
      return fallback;
    }
  }
  function safeSet(k, v) {
    try {
      window.localStorage?.setItem(k, v);
    } catch {
      // Ignore storage failures in sandboxed frames.
    }
  }

  function loadHistory() {
    try {
      const raw = safeGet(LS_HIST, '[]');
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.slice(0, 5) : [];
    } catch {
      return [];
    }
  }
  function saveHistory(items) {
    safeSet(LS_HIST, JSON.stringify((items || []).slice(0, 5)));
  }

  function esc(s) {
    if (typeof SS.esc === 'function') return SS.esc(s);
    return String(s ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function foldTr(str) {
    let s = String(str || '');
    try {
      s = s.toLocaleLowerCase('tr-TR');
    } catch {
      s = s.toLowerCase();
    }
    return s
      .replace(/ç/g, 'c')
      .replace(/ğ/g, 'g')
      .replace(/ı/g, 'i')
      .replace(/i̇/g, 'i')
      .replace(/ö/g, 'o')
      .replace(/ş/g, 's')
      .replace(/ü/g, 'u')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function escapeRe(s) {
    return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function extractBaseName(pathStr) {
    const clean = String(pathStr || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (!clean) return '';
    const parts = clean.split('/');
    return parts[parts.length - 1] || '';
  }

  function buildProjectAliases(project) {
    const aliases = new Set();
    const rawName = String(project?.name || '').trim();
    const wsBase = extractBaseName(project?.workspacePath || '');
    for (const candidate of [rawName, wsBase]) {
      const f = foldTr(candidate);
      if (!f || f === 'general' || f.startsWith('project ')) continue;
      if (f.length >= 2) aliases.add(f);
      const spaced = f.replace(/[-_./]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (spaced.length >= 2) aliases.add(spaced);
      const compact = f.replace(/[^a-z0-9]+/g, '');
      if (compact.length >= 3) aliases.add(compact);
    }
    return [...aliases].sort((a, b) => b.length - a.length);
  }

  function matchProjectFromText(rawText, projects) {
    const raw = String(rawText || '').trim();
    const folded = foldTr(raw);
    if (!folded || !Array.isArray(projects) || !projects.length) {
      return { project: null, matchedAlias: '', cleanedText: raw };
    }

    const candidates = [];
    for (const p of projects) {
      if (!p || !p.id || p.id === 'outside-of-project') continue;
      for (const alias of buildProjectAliases(p)) {
        candidates.push({ project: p, alias });
      }
    }
    candidates.sort((a, b) => b.alias.length - a.alias.length);

    let best = null;
    for (const c of candidates) {
      // Allow Turkish suffixes after apostrophe or directly attached for >= 3-char aliases
      const re = c.alias.length <= 3
        ? new RegExp(`(?:^|[^a-z0-9])${escapeRe(c.alias)}(?:'?(?:de|da|te|ta|ye|ya|e|a|i|u|in|un|nin|nun|den|dan|ten|tan|li|lu))?(?:$|[^a-z0-9])`, 'i')
        : new RegExp(`(?:^|[^a-z0-9])${escapeRe(c.alias)}(?:'?[a-z]{0,5})?(?:$|[^a-z0-9])`, 'i');
      const m = re.exec(folded);
      if (m) {
        best = c;
        break;
      }
    }
    if (!best) return { project: null, matchedAlias: '', cleanedText: raw };

    // Strip only leading/routed project phrase from original text while keeping task content intact
    let cleaned = raw;
    const trChars = { c: '[cç]', g: '[gğ]', i: '[iıİI]', o: '[oö]', s: '[sş]', u: '[uü]' };
    const flexAlias = escapeRe(best.alias)
      .split('')
      .map((ch) => (trChars[ch] ? trChars[ch] : ch))
      .join('')
      .replace(/\\ /g, '[\\s\\-_.]+');

    const routePrefixRe = new RegExp(
      `^(?:(?:in|for|on|under)\\s+)?(?:the\\s+)?${flexAlias}(?:'?[a-zçğıöşü]{0,5})?(?:\\s+(?:projesinde|projesine|projesi|projesindeki|klasorunde|klasöründe|klasorune|klasörüne|için|icin|project|repo|folder))?\\s*[:,-]?\\s*`,
      'i'
    );
    const routeTrailRe = new RegExp(
      `\\s+(?:in|for|on|under)\\s+(?:the\\s+)?${flexAlias}(?:\\s+(?:project|repo|folder))?\\s*$`,
      'i'
    );
    const afterPrefix = cleaned.replace(routePrefixRe, '').trim();
    if (afterPrefix.length >= 3 && afterPrefix !== cleaned) {
      cleaned = afterPrefix;
    } else {
      const afterTrail = cleaned.replace(routeTrailRe, '').trim();
      if (afterTrail.length >= 3 && afterTrail !== cleaned) {
        cleaned = afterTrail;
      }
    }
    return { project: best.project, matchedAlias: best.alias, cleanedText: cleaned };
  }

  function matchModelFromText(rawText, models) {
    const raw = String(rawText || '').trim();
    const folded = foldTr(raw);
    const hints = [
      { re: /\b(?:orchestrator(?:\s+neon)?)\s+(?:ile|modeliyle)\b|\b(?:with|using)\s+orchestrator(?:\s+neon)?\b/i, key: 'orchestrator' },
      { re: /\b(?:flash\s*lite)\s+(?:ile|modeliyle)\b|\b(?:with|using)\s+flash\s*lite\b/i, key: 'flash_lite' },
      { re: /\b(?:flash)\s+(?:ile|modeliyle)\b|\b(?:with|using)\s+flash\b/i, key: 'flash' },
      { re: /\b(?:pro)\s+(?:ile|modeliyle)\b|\b(?:with|using)\s+pro\b/i, key: 'pro' },
      { re: /\b(?:neon)\s+(?:ile|modeliyle)\b|\b(?:with|using)\s+neon\b/i, key: 'neon' },
      { re: /\b(?:carbon)\s+(?:ile|modeliyle)\b|\b(?:with|using)\s+carbon\b/i, key: 'carbon' },
      { re: /\b(?:helium)\s+(?:ile|modeliyle)\b|\b(?:with|using)\s+helium\b/i, key: 'helium' },
      { re: /\b(?:hydrogen)\s+(?:ile|modeliyle)\b|\b(?:with|using)\s+hydrogen\b/i, key: 'hydrogen' },
    ];
    for (const h of hints) {
      if (!h.re.test(folded)) continue;
      let resolvedId = '';
      if (['flash', 'pro', 'flash_lite'].includes(h.key)) {
        resolvedId = h.key;
      } else if (Array.isArray(models) && models.length) {
        const hit = models.find((m) => foldTr(`${m.id} ${m.label}`).includes(h.key));
        if (hit) resolvedId = hit.id;
      }
      if (!resolvedId) continue;
      // Strip matching short phrase from original text
      const stripRe = new RegExp(
        `\\s*(?:${h.key.replace('_', '[\\s_]*')}(?:\\s+neon)?\\s+(?:ile|modeliyle)|(?:with|using)\\s+${h.key.replace('_', '[\\s_]*')}(?:\\s+neon)?)\\s*`,
        'i'
      );
      const stripped = raw.replace(stripRe, ' ').replace(/\s+/g, ' ').trim();
      return { model: resolvedId, cleanedText: stripped || raw };
    }
    return { model: '', cleanedText: raw };
  }

  function stripCommandVerbPrefix(text) {
    let s = String(text || '').trim();
    const verbRe = /^(?:yeni\s+(?:bir\s+)?(?:is|iş|gorev|görev|sohbet)(?:\s+(?:ac|aç|ekle|olustur|oluştur|baslat|başlat|ver))?|(?:is|iş|gorev|görev)\s+(?:ekle|olustur|oluştur|baslat|başlat|ac|aç|ver)|swarm\s+(?:baslat|başlat|ac|aç|olustur|oluştur)|bu\s+arada|yan\s+soru|by\s+the\s+way|btw|mevcut\s+sohbete|bu\s+sohbete|aktif\s+sohbete|devam\s+et|cevap\s+yaz|send\s+to\s+current|reply\s+to\s+chat|(?:create|add|start|new|launch|run)\s+(?:a\s+)?(?:new\s+)?(?:task|chat|conversation|swarm))\s*[:,-]?\s*/i;
    for (let i = 0; i < 2; i++) {
      const next = s.replace(verbRe, '').trim();
      if (next === s || next.length < 2) break;
      s = next;
    }
    return s.replace(/^[:,-]+\s*/, '').trim();
  }

  function makeTaskTitle(prompt) {
    const clean = String(prompt || '').replace(/^\/(?:swarm|btw)\s+/i, '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    const firstSentence = clean.split(/[.!?\n]/)[0].trim();
    const base = firstSentence.length >= 6 ? firstSentence : clean;
    if (base.length <= 64) return base;
    return `${base.slice(0, 61).trim()}…`;
  }

  function parseVoiceCommand(rawText, {
    projects = [],
    models = [],
    currentProjectId = '',
    currentSession = null,
    defaultMode = 'new_task',
  } = {}) {
    const raw = String(rawText || '').trim();
    const folded = foldTr(raw);
    const curProjObj = (projects || []).find((p) => p.id === currentProjectId) || null;
    const baseResult = {
      raw,
      action: defaultMode || 'new_task',
      projectId: currentProjectId || '',
      projectName: curProjObj?.name || currentSession?.projectName || 'General',
      projectMatched: false,
      title: '',
      prompt: raw,
      model: '',
      uiArg: null,
      autoExec: false,
      summary: '',
    };
    if (!folded) return baseResult;

    // 1. UI View Mode switches
    if (/(?:basit\s+gorunum|basit\s+mod|sade\s+gorunum|sade\s+mod|simple\s+view|simple\s+mode)/.test(folded)) {
      return { ...baseResult, action: 'ui_view_mode', uiArg: 'simple', autoExec: true, summary: 'Basit görünüm' };
    }
    if (/(?:detayli\s+gorunum|detayli\s+mod|ayrintili\s+gorunum|detailed\s+view|detailed\s+mode)/.test(folded)) {
      return { ...baseResult, action: 'ui_view_mode', uiArg: 'detailed', autoExec: true, summary: 'Detaylı görünüm' };
    }

    // 2. UI Theme / Color Scheme switches
    if (/(?:karanlik\s+mod|koyu\s+tema|koyu\s+mod|dark\s+mode)/.test(folded)) {
      return { ...baseResult, action: 'ui_theme', uiArg: { scheme: 'dark' }, autoExec: true, summary: 'Dark mode' };
    }
    if (/(?:aydinlik\s+mod|acik\s+tema|acik\s+mod|light\s+mode)/.test(folded)) {
      return { ...baseResult, action: 'ui_theme', uiArg: { scheme: 'light' }, autoExec: true, summary: 'Light mode' };
    }
    const themeMatch = /\b(obsidian|aegis|pulse|prism)\b/.exec(folded);
    if (themeMatch && /(?:tema|theme|gec|switch|kullan|use|yap|ac|set)/.test(folded)) {
      const th = themeMatch[1];
      return { ...baseResult, action: 'ui_theme', uiArg: { theme: th }, autoExec: true, summary: `Theme: ${th}` };
    }

    // 3. Status Report queries
    if (/(?:durum\s+ne|durum\s+nedir|ne\s+calisiyor|kac\s+is|calisan\s+is|ozet\s+ver|son\s+durum|\bstatus\b|what\s+is\s+running|how\s+many\s+running)/.test(folded) && folded.length <= 60) {
      return { ...baseResult, action: 'status_report', autoExec: true, summary: 'Live status report' };
    }

    // Extract optional model hint first
    const modelRes = matchModelFromText(raw, models);
    const textAfterModel = modelRes.cleanedText;

    // Extract optional fuzzy project match
    const projRes = matchProjectFromText(textAfterModel, projects);
    const matchedProj = projRes.project;
    const projectId = matchedProj?.id || currentProjectId || '';
    const projectName = matchedProj?.name || baseResult.projectName;
    const projectMatched = Boolean(matchedProj);
    const cleanedCore = stripCommandVerbPrefix(projRes.cleanedText);
    const finalText = cleanedCore || projRes.cleanedText || textAfterModel;
    const fAfterModel = foldTr(textAfterModel);

    // 4. Parallel /btw side question
    if (/^(?:bu\s+arada|yan\s+soru|btw|by\s+the\s+way)\b/.test(fAfterModel)) {
      return {
        ...baseResult,
        action: 'btw',
        projectId,
        projectName,
        projectMatched,
        model: modelRes.model,
        prompt: finalText,
        summary: 'Parallel /btw',
      };
    }

    // 5. Swarm launch
    if (/(?:swarm\s+(?:baslat|ac|olustur)|(?:start|launch|run)\s+swarm)/.test(fAfterModel)) {
      const prompt = /^\/swarm\b/i.test(finalText) ? finalText : `/swarm ${finalText}`;
      return {
        ...baseResult,
        action: 'swarm',
        projectId,
        projectName,
        projectMatched,
        model: modelRes.model,
        title: makeTaskTitle(finalText),
        prompt,
        summary: `Swarm in ${projectName}`,
      };
    }

    // 6. Send to current active chat
    if (/^(?:mevcut\s+sohbete|bu\s+sohbete|aktif\s+sohbete|devam\s+et|cevap\s+yaz|send\s+to\s+current|reply\s+to\s+chat)\b/.test(fAfterModel)) {
      return {
        ...baseResult,
        action: 'send_current',
        projectId: currentProjectId || projectId,
        projectName: baseResult.projectName,
        projectMatched: false,
        model: modelRes.model,
        prompt: finalText,
        summary: 'Send to active chat',
      };
    }

    // 7. Explicit New Task OR routed to a specific different project
    const explicitNewTask = /(?:yeni\s+(?:bir\s+)?(?:is|gorev|sohbet)|is\s+(?:ekle|baslat|ac|ver)|gorev\s+(?:ekle|olustur|baslat|ac|ver)|new\s+task|add\s+task|create\s+task|start\s+task|new\s+chat)/.test(fAfterModel);
    if (explicitNewTask || (projectMatched && matchedProj.id !== currentProjectId)) {
      return {
        ...baseResult,
        action: 'new_task',
        projectId,
        projectName,
        projectMatched,
        model: modelRes.model,
        title: makeTaskTitle(finalText),
        prompt: finalText,
        summary: `New task in ${projectName}`,
      };
    }

    // 8. Default fallback
    const action = defaultMode || 'new_task';
    const prompt = action === 'swarm' && !/^\/swarm\b/i.test(finalText) ? `/swarm ${finalText}` : finalText;
    return {
      ...baseResult,
      action,
      projectId,
      projectName,
      projectMatched,
      model: modelRes.model,
      title: action === 'new_task' || action === 'swarm' ? makeTaskTitle(finalText) : '',
      prompt,
      summary: action === 'new_task' ? `New task in ${projectName}` : action,
    };
  }

  // ---------------------------------------------------------------------------
  // Voice Assistant UI Controller
  // ---------------------------------------------------------------------------

  const voiceState = {
    open: false,
    lang: safeGet(LS_LANG, 'tr-TR') === 'en-US' ? 'en-US' : 'tr-TR',
    tts: safeGet(LS_TTS, '1') !== '0',
    autoRun: safeGet(LS_AUTO, '0') === '1',
    listening: false,
    dictating: false,
    overrideMode: '', // '' = auto parse, or 'new_task'|'send_current'|'btw'|'swarm'
    overrideProjectId: '',
    transcript: '',
    lastParsed: null,
    history: loadHistory(),
    running: false,
    statusReply: '',
  };

  let callbacks = {};
  let recognition = null;
  let dictRecognition = null;
  let audioCtx = null;
  let analyser = null;
  let micStream = null;
  let meterRaf = 0;
  let countdownTimer = null;
  let countdownLeft = 0;
  let lastAutoExecSig = '';

  const $ = (id) => document.getElementById(id);

  function getSpeechCtor() {
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function isTr() {
    return voiceState.lang === 'tr-TR';
  }

  function speakReply(text) {
    if (!voiceState.tts || !text || !window.speechSynthesis) return;
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(String(text).slice(0, 260));
      u.lang = voiceState.lang;
      const voices = window.speechSynthesis.getVoices?.() || [];
      const prefix = isTr() ? 'tr' : 'en';
      const match = voices.find((v) => String(v.lang || '').toLowerCase().startsWith(prefix));
      if (match) u.voice = match;
      u.rate = 1.04;
      window.speechSynthesis.speak(u);
    } catch {
      // Ignore speechSynthesis errors.
    }
  }

  function stopMicMeter() {
    if (meterRaf) {
      cancelAnimationFrame(meterRaf);
      meterRaf = 0;
    }
    if (micStream) {
      try {
        micStream.getTracks().forEach((t) => t.stop());
      } catch { /* ignore */ }
      micStream = null;
    }
    if (audioCtx) {
      try {
        audioCtx.close();
      } catch { /* ignore */ }
      audioCtx = null;
    }
    analyser = null;
    document.querySelectorAll('#va-orb-btn .va-bar').forEach((bar) => {
      bar.style.transform = 'scaleY(0.28)';
    });
  }

  async function startMicMeter() {
    stopMicMeter();
    if (!navigator.mediaDevices?.getUserMedia) return;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      audioCtx = new AC();
      const src = audioCtx.createMediaStreamSource(micStream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 64;
      src.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (!voiceState.listening || !analyser) return;
        analyser.getByteFrequencyData(data);
        const bars = document.querySelectorAll('#va-orb-btn .va-bar');
        bars.forEach((bar, i) => {
          const val = data[Math.min(data.length - 1, 1 + i * 2)] || 0;
          const scale = Math.max(0.24, Math.min(1.65, 0.24 + (val / 255) * 1.45));
          bar.style.transform = `scaleY(${scale.toFixed(2)})`;
        });
        meterRaf = requestAnimationFrame(tick);
      };
      meterRaf = requestAnimationFrame(tick);
    } catch {
      // SpeechRecognition can still operate without AudioContext meter.
      stopMicMeter();
    }
  }

  function cancelCountdown() {
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
    countdownLeft = 0;
    const box = $('va-countdown');
    if (box) box.classList.add('hidden');
  }

  function startCountdown() {
    cancelCountdown();
    if (!voiceState.autoRun) return;
    countdownLeft = 3;
    const box = $('va-countdown');
    const lbl = $('va-countdown-label');
    const fill = $('va-countdown-fill');
    if (box) box.classList.remove('hidden');
    if (lbl) lbl.textContent = isTr() ? `3s içinde başlatılıyor…` : `Running in 3s…`;
    if (fill) {
      fill.style.transition = 'none';
      fill.style.width = '100%';
      requestAnimationFrame(() => {
        fill.style.transition = 'width 3s linear';
        fill.style.width = '0%';
      });
    }
    countdownTimer = setInterval(() => {
      countdownLeft--;
      if (countdownLeft <= 0) {
        cancelCountdown();
        executeCurrentPlan();
      } else if (lbl) {
        lbl.textContent = isTr() ? `${countdownLeft}s içinde başlatılıyor…` : `Running in ${countdownLeft}s…`;
      }
    }, 1000);
  }

  function syncTopButtons() {
    const vBtn = $('voice-btn');
    const vDot = $('voice-btn-dot');
    if (vBtn) vBtn.classList.toggle('is-listening', voiceState.listening);
    if (vBtn) vBtn.classList.toggle('active', voiceState.open);
    if (vDot) vDot.classList.toggle('hidden', !voiceState.listening);

    const orb = $('va-orb-btn');
    if (orb) orb.classList.toggle('is-listening', voiceState.listening);

    const micBtn = $('composer-mic-btn');
    if (micBtn) micBtn.classList.toggle('is-listening', voiceState.dictating);
  }

  function setStatusText(txt) {
    const el = $('va-status-text');
    if (el) el.textContent = txt;
  }

  function isInsecureRemoteHttp() {
    const h = location.hostname;
    return location.protocol === 'http:' && h !== '127.0.0.1' && h !== 'localhost' && h !== '::1';
  }

  function renderCompatNote() {
    const note = $('va-compat-note');
    if (!note) return;
    if (isInsecureRemoteHttp()) {
      const targetHttps = `https://${location.host}${location.pathname}${location.search}`;
      note.classList.remove('hidden');
      note.innerHTML = isTr()
        ? `Mikrofon ve sesli komut için tarayıcı <strong>HTTPS</strong> gerektirir. <a href="${esc(targetHttps)}" style="color:var(--ss-accent);font-weight:600;text-decoration:underline;margin-left:4px">HTTPS’e Geç →</a>`
        : `Browser requires <strong>HTTPS</strong> for Microphone &amp; Voice input. <a href="${esc(targetHttps)}" style="color:var(--ss-accent);font-weight:600;text-decoration:underline;margin-left:4px">Switch to HTTPS →</a>`;
      return;
    }
    const supported = Boolean(getSpeechCtor());
    if (supported) {
      note.classList.add('hidden');
      return;
    }
    note.classList.remove('hidden');
    note.textContent = isTr()
      ? 'Mikrofon API’si bu çerçevede kapalı — https:// veya http://127.0.0.1:4789 üzerinden Chrome/Edge’de sesli konuşabilir veya aşağıya yazarak akıllı görev yönlendirmesini kullanabilirsin.'
      : 'SpeechRecognition is unavailable in this frame — open HTTPS or http://127.0.0.1:4789 in Chrome/Edge for voice input, or type a command below.';
  }

  function refreshVoiceProjects() {
    const sel = $('va-project-select');
    if (!sel) return;
    const projects = SS.state?.projects || [];
    const curVal = voiceState.overrideProjectId || voiceState.lastParsed?.projectId || SS.state?.sessionSnap?.projectId || '';
    const opts = projects.map((p) => (
      `<option value="${esc(p.id)}">${esc(p.name)}</option>`
    ));
    if (!projects.some((p) => p.id === 'outside-of-project')) {
      opts.push(`<option value="outside-of-project">General</option>`);
    }
    const desired = opts.join('');
    if (sel.innerHTML !== desired) sel.innerHTML = desired;
    if (curVal && [...sel.options].some((o) => o.value === curVal)) {
      sel.value = curVal;
    }
  }

  function renderExamples() {
    const wrap = $('va-examples');
    if (!wrap) return;
    const show = !voiceState.transcript.trim();
    wrap.classList.toggle('hidden', !show);
    if (!show) return;
    const items = isTr()
      ? [
          'ERP projesinde yeni görev aç: fatura çıktısını kontrol et',
          'Durum ne?',
          'Bu arada son değişiklikleri özetle',
          'Basit görünüm',
        ]
      : [
          'Add task in ERP: check invoice PDF export',
          'What is running?',
          'BTW summarize the latest changes',
          'Simple view',
        ];
    wrap.innerHTML = items.map((t) => (
      `<button type="button" class="va-example-chip" data-va-example="${esc(t)}">${esc(t)}</button>`
    )).join('');
  }

  function renderHistory() {
    const wrap = $('va-history');
    if (!wrap) return;
    if (!voiceState.history.length) {
      wrap.innerHTML = '';
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    wrap.innerHTML =
      `<div class="va-section-lbl">${isTr() ? 'Son sesli görevler' : 'Recent voice tasks'}</div>` +
      `<div class="va-history-list">` +
      voiceState.history.slice(0, 5).map((h) => (
        `<button type="button" class="va-hist-item" data-va-open-conv="${esc(h.conversationId || '')}" title="${esc(h.prompt || '')}">` +
        `<span class="badge mono" style="font-size:9px;padding:0 5px">${esc(h.projectName || 'General')}</span>` +
        `<span class="va-hist-text">${esc(h.title || h.prompt || '')}</span>` +
        `</button>`
      )).join('') +
      `</div>`;
  }

  function updateControlsUi() {
    const langBtn = $('va-lang-btn');
    if (langBtn) langBtn.textContent = isTr() ? 'TR' : 'EN';
    const ttsBtn = $('va-tts-btn');
    if (ttsBtn) {
      ttsBtn.classList.toggle('active', voiceState.tts);
      ttsBtn.title = voiceState.tts
        ? (isTr() ? 'Sesli yanıt açık' : 'Voice reply ON')
        : (isTr() ? 'Sesli yanıt kapalı' : 'Voice reply OFF');
    }
    const autoBtn = $('va-auto-btn');
    if (autoBtn) {
      autoBtn.classList.toggle('active', voiceState.autoRun);
      autoBtn.textContent = isTr() ? 'Oto 3s' : 'Auto 3s';
    }
    const ta = $('va-transcript');
    if (ta) {
      ta.placeholder = isTr()
        ? 'Konuş veya komut yaz… örn: "ERP projesinde yeni görev aç: login hatasını düzelt"'
        : 'Speak or type a command… e.g. "Add task in ERP: fix login error"';
    }
    renderCompatNote();
    renderExamples();
    renderHistory();
  }

  function renderPlanCard() {
    const card = $('va-plan-card');
    if (!card) return;
    const p = voiceState.lastParsed;
    const hasText = Boolean(voiceState.transcript.trim());
    if (!hasText || !p) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');

    const effectiveAction = voiceState.overrideMode || p.action;
    card.querySelectorAll('[data-va-mode]').forEach((b) => {
      b.classList.toggle('active', b.dataset.vaMode === effectiveAction);
    });

    const isUiCmd = effectiveAction === 'ui_view_mode' || effectiveAction === 'ui_theme' || effectiveAction === 'status_report';
    const routeRow = $('va-route-row');
    if (routeRow) routeRow.classList.toggle('hidden', isUiCmd);

    refreshVoiceProjects();
    const matchedBadge = $('va-matched-badge');
    if (matchedBadge) {
      const showMatch = Boolean(p.projectMatched && !voiceState.overrideProjectId);
      matchedBadge.classList.toggle('hidden', !showMatch);
      matchedBadge.textContent = isTr() ? 'Eşleşti' : 'Matched';
    }

    const modelBadge = $('va-model-badge');
    if (modelBadge) {
      const m = p.model || ($('composer-model')?.value || '').trim();
      modelBadge.textContent = m || 'Auto';
      modelBadge.classList.toggle('hidden', isUiCmd);
    }

    const promptPreview = $('va-parsed-prompt');
    if (promptPreview) {
      promptPreview.textContent = isUiCmd
        ? p.summary
        : (p.prompt || voiceState.transcript);
    }

    const runBtn = $('va-run-btn');
    if (runBtn) {
      runBtn.disabled = voiceState.running;
      if (effectiveAction === 'status_report') runBtn.textContent = isTr() ? 'Durumu Göster' : 'Check Status';
      else if (effectiveAction === 'ui_view_mode' || effectiveAction === 'ui_theme') runBtn.textContent = isTr() ? 'Uygula' : 'Apply';
      else if (effectiveAction === 'btw') runBtn.textContent = isTr() ? '/btw Sor' : 'Ask /btw';
      else if (effectiveAction === 'send_current') runBtn.textContent = isTr() ? 'Sohbete Gönder' : 'Send to Chat';
      else if (effectiveAction === 'swarm') runBtn.textContent = isTr() ? 'Swarm Başlat' : 'Start Swarm';
      else runBtn.textContent = isTr() ? 'Görevi Başlat' : 'Run Task';
    }
    const compBtn = $('va-to-composer-btn');
    if (compBtn) compBtn.textContent = isTr() ? 'Yazma Alanına' : 'To Composer';
    const clrBtn = $('va-clear-btn');
    if (clrBtn) clrBtn.textContent = isTr() ? 'Temizle' : 'Clear';
  }

  function parseAndRender({ fromFinalSpeech = false } = {}) {
    const raw = voiceState.transcript || '';
    const statusBox = $('va-status-reply');
    if (!raw.trim()) {
      voiceState.lastParsed = null;
      if (statusBox && !voiceState.statusReply) statusBox.classList.add('hidden');
      renderExamples();
      renderPlanCard();
      return;
    }

    const parsed = parseVoiceCommand(raw, {
      projects: SS.state?.projects || [],
      models: typeof SS.getLoadedModels === 'function' ? SS.getLoadedModels() : [],
      currentProjectId: SS.state?.sessionSnap?.projectId || SS.state?.sessionProjectFilter || '',
      currentSession: SS.state?.sessionSnap || null,
      defaultMode: voiceState.overrideMode || 'new_task',
    });
    voiceState.lastParsed = parsed;
    renderExamples();
    renderPlanCard();

    if (fromFinalSpeech) {
      if (parsed.autoExec) {
        const sig = `${parsed.action}:${JSON.stringify(parsed.uiArg || '')}:${foldTr(raw)}`;
        if (sig !== lastAutoExecSig) {
          lastAutoExecSig = sig;
          executeCurrentPlan();
        }
      } else if (voiceState.autoRun && (parsed.prompt || '').length >= 4) {
        startCountdown();
      }
    }
  }

  function clearDraft() {
    cancelCountdown();
    voiceState.transcript = '';
    voiceState.overrideMode = '';
    voiceState.overrideProjectId = '';
    voiceState.lastParsed = null;
    voiceState.statusReply = '';
    lastAutoExecSig = '';
    const ta = $('va-transcript');
    if (ta) ta.value = '';
    const sb = $('va-status-reply');
    if (sb) sb.classList.add('hidden');
    renderExamples();
    renderPlanCard();
    setStatusText(isTr() ? 'Konuşmaya hazır' : 'Ready to listen');
  }

  async function executeCurrentPlan() {
    cancelCountdown();
    const p = voiceState.lastParsed;
    if (!p || voiceState.running) return;
    const action = voiceState.overrideMode || p.action;
    const projectId = voiceState.overrideProjectId || $('va-project-select')?.value || p.projectId || 'outside-of-project';
    const projObj = (SS.state?.projects || []).find((x) => x.id === projectId);
    const projectName = projObj?.name || p.projectName || 'General';
    const model = p.model || ($('composer-model')?.value || '').trim();
    const sb = $('va-status-reply');

    try {
      voiceState.running = true;
      renderPlanCard();

      if (action === 'ui_view_mode') {
        callbacks.onSetViewMode?.(p.uiArg);
        const msg = p.uiArg === 'simple'
          ? (isTr() ? 'Basit görünüme geçildi.' : 'Switched to Simple view.')
          : (isTr() ? 'Detaylı görünüme geçildi.' : 'Switched to Detailed view.');
        speakReply(msg);
        SS.showToast?.(msg, 'ok');
        clearDraft();
        return;
      }

      if (action === 'ui_theme') {
        callbacks.onSetTheme?.(p.uiArg);
        const msg = isTr() ? 'Görünüm güncellendi.' : 'Theme updated.';
        speakReply(msg);
        SS.showToast?.(msg, 'ok');
        clearDraft();
        return;
      }

      if (action === 'status_report') {
        const reply = callbacks.onGetStatusSummary?.(voiceState.lang) || (isTr() ? 'Durum bilgisi alınamadı.' : 'Status unavailable.');
        voiceState.statusReply = reply;
        if (sb) {
          sb.textContent = reply;
          sb.classList.remove('hidden');
        }
        speakReply(reply);
        setStatusText(isTr() ? 'Durum raporu hazır' : 'Status report ready');
        return;
      }

      if (action === 'btw') {
        await callbacks.onAskBtw?.({ question: p.prompt, model });
        const msg = isTr() ? '/btw yan sorusu başlatıldı.' : 'Started /btw side question.';
        speakReply(msg);
        SS.showToast?.(msg, 'ok');
        clearDraft();
        closeVoicePanel();
        return;
      }

      if (action === 'send_current') {
        const res = await callbacks.onSendCurrent?.({ prompt: p.prompt, model });
        if (res?.ok !== false) {
          const msg = isTr() ? 'Mesaj aktif sohbete gönderildi.' : 'Message sent to active chat.';
          speakReply(msg);
          SS.showToast?.(msg, 'ok');
          clearDraft();
          closeVoicePanel();
        }
        return;
      }

      // new_task or swarm
      const res = await callbacks.onCreateTask?.({
        projectId,
        projectName,
        title: p.title || makeTaskTitle(p.prompt),
        prompt: p.prompt,
        model,
        isSwarm: action === 'swarm',
      });
      if (res?.ok) {
        const rec = {
          conversationId: res.conversationId || '',
          projectName,
          title: res.title || p.title || makeTaskTitle(p.prompt),
          prompt: p.prompt,
          at: Date.now(),
        };
        voiceState.history = [rec, ...voiceState.history.filter((x) => !rec.conversationId || x.conversationId !== rec.conversationId)].slice(0, 5);
        saveHistory(voiceState.history);
        const msg = isTr()
          ? `${projectName} projesinde görev başlatıldı.`
          : `Started task in ${projectName}.`;
        speakReply(msg);
        SS.showToast?.(msg, 'ok');
        clearDraft();
        renderHistory();
      } else {
        SS.showToast?.(res?.error || (isTr() ? 'Görev başlatılamadı.' : 'Failed to start task.'), 'error');
      }
    } catch (err) {
      SS.showToast?.(err?.message || 'Voice action failed', 'error');
    } finally {
      voiceState.running = false;
      renderPlanCard();
    }
  }

  function stopVoiceListening() {
    if (recognition) {
      try { recognition.onend = null; recognition.stop(); } catch { /* ignore */ }
      recognition = null;
    }
    voiceState.listening = false;
    stopMicMeter();
    syncTopButtons();
  }

  function startVoiceListening() {
    cancelCountdown();
    stopComposerDictation();
    if (isInsecureRemoteHttp()) {
      renderCompatNote();
      SS.showToast?.(
        isTr()
          ? `Mikrofon için HTTPS adresine geçin: https://${location.host}`
          : `Switch to HTTPS for microphone: https://${location.host}`,
        'error'
      );
      setStatusText(isTr() ? 'HTTPS gerekli' : 'HTTPS required');
      return;
    }
    const Ctor = getSpeechCtor();
    if (!Ctor) {
      renderCompatNote();
      setStatusText(isTr() ? 'Yazarak komut verebilirsin' : 'Type a command below');
      $('va-transcript')?.focus();
      return;
    }
    stopVoiceListening();
    const prefixDraft = voiceState.transcript.trim();
    const rec = new Ctor();
    rec.lang = voiceState.lang;
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;
    recognition = rec;
    voiceState.listening = true;
    syncTopButtons();
    setStatusText(isTr() ? 'Dinliyorum…' : 'Listening…');
    startMicMeter();

    let finalAccum = '';
    rec.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        const txt = res[0]?.transcript || '';
        if (res.isFinal) finalAccum += `${txt} `;
        else interim += txt;
      }
      const spoken = `${finalAccum}${interim}`.replace(/\s+/g, ' ').trim();
      const spokenFolded = foldTr(spoken);

      // Voice confirmation/cancel shortcut when a draft already exists
      if (prefixDraft && !interim && /^(?:gonder|baslat|onayla|send|confirm|run)$/.test(spokenFolded)) {
        executeCurrentPlan();
        return;
      }
      if (prefixDraft && !interim && /^(?:iptal|vazgec|cancel|temizle)$/.test(spokenFolded)) {
        clearDraft();
        return;
      }

      voiceState.transcript = spoken;
      const ta = $('va-transcript');
      if (ta) ta.value = spoken;
      parseAndRender({ fromFinalSpeech: false });
    };

    rec.onerror = (ev) => {
      const code = ev?.error || '';
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        setStatusText(isTr() ? 'Mikrofon izni reddedildi' : 'Microphone permission denied');
      } else if (code !== 'no-speech' && code !== 'aborted') {
        setStatusText(isTr() ? `Hata: ${code}` : `Error: ${code}`);
      }
    };

    rec.onend = () => {
      const hadFinal = Boolean(finalAccum.trim() || voiceState.transcript.trim());
      recognition = null;
      voiceState.listening = false;
      stopMicMeter();
      syncTopButtons();
      if (hadFinal && voiceState.transcript.trim()) {
        setStatusText(isTr() ? 'Plan hazır — kontrol et veya başlat' : 'Plan ready — review or run');
        parseAndRender({ fromFinalSpeech: true });
      } else {
        setStatusText(isTr() ? 'Ses algılanmadı' : 'No speech detected');
      }
    };

    try {
      rec.start();
    } catch {
      stopVoiceListening();
      setStatusText(isTr() ? 'Mikrofon başlatılamadı' : 'Could not start microphone');
    }
  }

  function toggleVoiceListening() {
    if (voiceState.listening) {
      stopVoiceListening();
      setStatusText(isTr() ? 'Durduruldu' : 'Stopped');
    } else {
      startVoiceListening();
    }
  }

  function stopComposerDictation() {
    if (dictRecognition) {
      try { dictRecognition.onend = null; dictRecognition.stop(); } catch { /* ignore */ }
      dictRecognition = null;
    }
    voiceState.dictating = false;
    syncTopButtons();
  }

  function toggleComposerDictation() {
    if (voiceState.dictating) {
      stopComposerDictation();
      return;
    }
    if (isInsecureRemoteHttp()) {
      openVoicePanel({ autoListen: false });
      SS.showToast?.(
        isTr()
          ? `Mikrofon için HTTPS adresine geçin: https://${location.host}`
          : `Switch to HTTPS for microphone: https://${location.host}`,
        'error'
      );
      return;
    }
    const Ctor = getSpeechCtor();
    if (!Ctor) {
      SS.showToast?.(
        isTr()
          ? 'Ses girişi bu çerçevede kapalı — Chrome/Edge’de http://127.0.0.1:4789 kullan.'
          : 'Speech API unavailable here — open http://127.0.0.1:4789 in Chrome/Edge.',
        'error'
      );
      return;
    }
    stopVoiceListening();
    const inp = $('composer-input');
    const baseText = inp ? inp.value.trim() : '';
    const rec = new Ctor();
    rec.lang = voiceState.lang;
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;
    dictRecognition = rec;
    voiceState.dictating = true;
    syncTopButtons();
    SS.showToast?.(isTr() ? 'Dinleniyor…' : 'Listening…', 'ok');

    let finalAccum = '';
    rec.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const txt = event.results[i][0]?.transcript || '';
        if (event.results[i].isFinal) finalAccum += `${txt} `;
        else interim += txt;
      }
      const spoken = `${finalAccum}${interim}`.replace(/\s+/g, ' ').trim();
      if (inp) {
        inp.value = baseText ? `${baseText} ${spoken}` : spoken;
        inp.focus();
      }
    };
    rec.onerror = (ev) => {
      if (ev?.error === 'not-allowed') {
        SS.showToast?.(isTr() ? 'Mikrofon izni gerekli.' : 'Microphone permission required.', 'error');
      }
    };
    rec.onend = () => {
      dictRecognition = null;
      voiceState.dictating = false;
      syncTopButtons();
    };
    try {
      rec.start();
    } catch {
      stopComposerDictation();
    }
  }

  function openVoicePanel({ autoListen = false } = {}) {
    const panel = $('voice-assistant-panel');
    if (!panel) return;
    voiceState.open = true;
    panel.classList.remove('hidden');
    updateControlsUi();
    refreshVoiceProjects();
    renderPlanCard();
    syncTopButtons();
    if (autoListen) {
      startVoiceListening();
    } else if (!getSpeechCtor()) {
      setStatusText(isTr() ? 'Yazarak komut verebilirsin' : 'Type a command below');
      setTimeout(() => $('va-transcript')?.focus(), 20);
    } else {
      setStatusText(isTr() ? 'Mikrofona dokun veya yaz' : 'Tap mic or type a command');
    }
  }

  function closeVoicePanel() {
    cancelCountdown();
    stopVoiceListening();
    voiceState.open = false;
    $('voice-assistant-panel')?.classList.add('hidden');
    syncTopButtons();
  }

  function toggleVoicePanel() {
    if (voiceState.open) closeVoicePanel();
    else openVoicePanel({ autoListen: false });
  }

  function initVoiceAssistant(cbs = {}) {
    callbacks = cbs || {};
    const panel = $('voice-assistant-panel');
    if (!panel) return;

    $('va-close-btn')?.addEventListener('click', closeVoicePanel);
    $('va-orb-btn')?.addEventListener('click', toggleVoiceListening);

    $('va-lang-btn')?.addEventListener('click', () => {
      voiceState.lang = isTr() ? 'en-US' : 'tr-TR';
      safeSet(LS_LANG, voiceState.lang);
      if (voiceState.listening) {
        stopVoiceListening();
        startVoiceListening();
      }
      updateControlsUi();
      renderPlanCard();
    });

    $('va-tts-btn')?.addEventListener('click', () => {
      voiceState.tts = !voiceState.tts;
      safeSet(LS_TTS, voiceState.tts ? '1' : '0');
      updateControlsUi();
    });

    $('va-auto-btn')?.addEventListener('click', () => {
      voiceState.autoRun = !voiceState.autoRun;
      safeSet(LS_AUTO, voiceState.autoRun ? '1' : '0');
      if (!voiceState.autoRun) cancelCountdown();
      updateControlsUi();
    });

    $('va-countdown-cancel')?.addEventListener('click', cancelCountdown);

    $('va-transcript')?.addEventListener('input', (e) => {
      cancelCountdown();
      voiceState.transcript = e.target.value;
      parseAndRender({ fromFinalSpeech: false });
    });
    $('va-transcript')?.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        executeCurrentPlan();
      }
    });

    $('va-project-select')?.addEventListener('change', (e) => {
      cancelCountdown();
      voiceState.overrideProjectId = e.target.value;
      renderPlanCard();
    });

    panel.addEventListener('click', (e) => {
      const modeBtn = e.target.closest('[data-va-mode]');
      if (modeBtn) {
        cancelCountdown();
        voiceState.overrideMode = modeBtn.dataset.vaMode;
        renderPlanCard();
        return;
      }
      const exBtn = e.target.closest('[data-va-example]');
      if (exBtn) {
        cancelCountdown();
        const txt = exBtn.dataset.vaExample || '';
        voiceState.transcript = txt;
        voiceState.overrideMode = '';
        voiceState.overrideProjectId = '';
        const ta = $('va-transcript');
        if (ta) ta.value = txt;
        parseAndRender({ fromFinalSpeech: false });
        return;
      }
      const histBtn = e.target.closest('[data-va-open-conv]');
      if (histBtn) {
        const cid = histBtn.dataset.vaOpenConv || '';
        if (cid) {
          closeVoicePanel();
          callbacks.onSelectSession?.(cid);
        }
      }
    });

    $('va-run-btn')?.addEventListener('click', executeCurrentPlan);
    $('va-clear-btn')?.addEventListener('click', clearDraft);
    $('va-to-composer-btn')?.addEventListener('click', () => {
      cancelCountdown();
      const txt = voiceState.lastParsed?.prompt || voiceState.transcript.trim();
      if (txt) {
        callbacks.onPutInComposer?.(txt);
        closeVoicePanel();
      }
    });

    updateControlsUi();
    syncTopButtons();
  }

  Object.assign(SS, {
    initVoiceAssistant,
    openVoicePanel,
    closeVoicePanel,
    toggleVoicePanel,
    toggleVoiceListening,
    toggleComposerDictation,
    parseVoiceCommand,
    refreshVoiceProjects,
  });
})();
