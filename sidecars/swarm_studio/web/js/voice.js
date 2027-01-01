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
  const LS_VA_MODE = 'swarm-studio.voiceMode';
  const LS_HANDSFREE = 'swarm-studio.voiceHandsFree';
  const LS_LIVE_MODEL = 'swarm-studio.voiceLiveModelV2';
  const LS_LIVE_EXEC_MODE = 'swarm-studio.voiceExecMode';
  const LS_LIVE_CONV_ID = 'swarm-studio.voiceLiveConvId';
  const LS_TRACKED = 'swarm-studio.voiceTrackedTasks';
  const LS_STT_MODE = 'swarm-studio.voiceSttMode';

  function loadTrackedTasks() {
    try {
      const raw = safeGet(LS_TRACKED, '[]');
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      const now = Date.now();
      return arr
        .filter((t) => {
          if (!t || !t.id) return false;
          const active = ['watching', 'working', 'needs_input'].includes(t.status);
          const maxAge = active ? 60 * 60 * 1000 : 30 * 60 * 1000;
          const refTs = active ? (t.startedAt || 0) : (t.completedAt || t.startedAt || 0);
          return now - refTs <= maxAge;
        })
        .slice(0, 8);
    } catch {
      return [];
    }
  }
  function saveTrackedTasks() {
    safeSet(LS_TRACKED, JSON.stringify((voiceState.trackedTasks || []).slice(0, 8)));
  }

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
    vaMode: safeGet(LS_VA_MODE, 'live') === 'task' ? 'task' : 'live',
    sttMode: safeGet(LS_STT_MODE, 'gemini') === 'browser' ? 'browser' : 'gemini',
    handsFree: safeGet(LS_HANDSFREE, '1') !== '0',
    liveModel: safeGet(LS_LIVE_MODEL, 'flash') || 'flash',
    liveExecMode: ['auto', 'accept-edits', 'plan'].includes(safeGet(LS_LIVE_EXEC_MODE, 'auto')) ? safeGet(LS_LIVE_EXEC_MODE, 'auto') : 'auto',
    liveConvId: safeGet(LS_LIVE_CONV_ID, '') || '',
    liveCwd: '',
    liveLoadingConv: false,
    liveMessages: [],
    livePhase: 'idle', // 'idle' | 'listening' | 'thinking' | 'speaking'
    liveRunId: '',
    userStopped: false,
    pendingConfirm: null,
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
    trackedTasks: loadTrackedTasks(),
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
  let livePollTimer = null;
  let silenceTimer = null;
  let activeSpokenBuffer = '';
  let commitListeningNow = null;
  let dictSilenceTimer = null;
  let hdRec = null;
  let taskWatchTimer = null;
  let taskWatchBusy = false;
  let relistenTimer = null;
  let ttsQueue = [];
  let ttsSpeaking = false;
  let ttsSessionGen = 0;
  let spokenOffset = 0;
  let liveRunDone = true;
  let liveMsgSeq = 0;

  const $ = (id) => document.getElementById(id);

  function getSpeechCtor() {
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function isTr() {
    return voiceState.lang === 'tr-TR';
  }

  function encodeWav16k(chunks, inputSampleRate) {
    const targetRate = 16000;
    const srcRate = Math.max(8000, Number(inputSampleRate) || 48000);
    let totalLen = 0;
    for (const c of (chunks || [])) totalLen += c ? c.length : 0;
    const merged = new Float32Array(totalLen);
    let offset = 0;
    for (const c of (chunks || [])) {
      if (!c || !c.length) continue;
      merged.set(c, offset);
      offset += c.length;
    }

    let mono = merged;
    if (srcRate !== targetRate && merged.length > 1) {
      const ratio = srcRate / targetRate;
      const outLen = Math.max(1, Math.floor(merged.length / ratio));
      mono = new Float32Array(outLen);
      for (let i = 0; i < outLen; i++) {
        const srcIdx = i * ratio;
        const i0 = Math.floor(srcIdx);
        const i1 = Math.min(merged.length - 1, i0 + 1);
        const frac = srcIdx - i0;
        mono[i] = merged[i0] * (1 - frac) + merged[i1] * frac;
      }
    }

    const pcmBytes = mono.length * 2;
    const buf = new ArrayBuffer(44 + pcmBytes);
    const view = new DataView(buf);
    const writeStr = (pos, s) => {
      for (let i = 0; i < s.length; i++) view.setUint8(pos + i, s.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + pcmBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, targetRate, true);
    view.setUint32(28, targetRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, pcmBytes, true);
    let p = 44;
    for (let i = 0; i < mono.length; i++) {
      const s = Math.max(-1, Math.min(1, mono[i]));
      view.setInt16(p, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      p += 2;
    }
    return new Uint8Array(buf);
  }

  function splitVoiceTags(rawText) {
    let working = String(rawText || '');
    let heardText = '';

    // 1. Parse/strip [[SS_HEARD:...]]
    const heardMarker = '[[SS_HEARD:';
    const hStart = working.indexOf(heardMarker);
    if (hStart >= 0) {
      const hEnd = working.indexOf(']]', hStart + heardMarker.length);
      if (hEnd < 0) {
        return { visibleText: working.slice(0, hStart).trim(), heardText: '', action: null, rawTag: '' };
      }
      heardText = working.slice(hStart + heardMarker.length, hEnd).replace(/\s+/g, ' ').trim();
      working = `${working.slice(0, hStart)}${working.slice(hEnd + 2)}`.trim();
    }

    // 2. Parse/strip [[SS_ACTION:{...}]]
    const marker = '[[SS_ACTION:';
    const start = working.indexOf(marker);
    if (start < 0) {
      const partialIdx = working.lastIndexOf('[[SS_');
      if (partialIdx >= 0 && working.indexOf(']]', partialIdx) < 0) {
        return { visibleText: working.slice(0, partialIdx).trimEnd(), heardText, action: null, rawTag: '' };
      }
      if (working.endsWith('[[S') || working.endsWith('[[SS') || working.endsWith('[[')) {
        const idx = working.lastIndexOf('[[');
        return { visibleText: working.slice(0, idx).trimEnd(), heardText, action: null, rawTag: '' };
      }
      return { visibleText: working, heardText, action: null, rawTag: '' };
    }

    const jsonStart = working.indexOf('{', start + marker.length);
    let endIdx = -1;
    let jsonStr = '';
    if (jsonStart >= 0) {
      let depth = 0;
      let inStr = false;
      let escape = false;
      for (let i = jsonStart; i < working.length; i++) {
        const ch = working[i];
        if (inStr) {
          if (escape) escape = false;
          else if (ch === '\\') escape = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            const closeIdx = working.indexOf(']]', i + 1);
            if (closeIdx >= 0) {
              jsonStr = working.slice(jsonStart, i + 1);
              endIdx = closeIdx + 2;
            }
            break;
          }
        }
      }
    }

    if (endIdx < 0) {
      return { visibleText: working.slice(0, start).trimEnd(), heardText, action: null, rawTag: '' };
    }

    const before = working.slice(0, start);
    const after = working.slice(endIdx);
    const visibleText = `${before}${after}`.replace(/\n{3,}/g, '\n\n').trim();
    const rawTag = working.slice(start, endIdx);
    let action = null;
    try {
      const obj = JSON.parse(jsonStr);
      const validTypes = ['create_task', 'send_current', 'start_swarm', 'open_pty'];
      const type = String(obj?.type || '').trim();
      if (validTypes.includes(type)) {
        const prompt = String(obj?.prompt || '').trim();
        const project = String(obj?.project || '').trim();
        const title = String(obj?.title || '').trim();
        if (type === 'open_pty' || prompt) {
          action = { type, project, title, prompt };
        }
      }
    } catch {
      action = null;
    }
    return { visibleText, heardText, action, rawTag };
  }

  function splitVoiceAction(rawText) {
    return splitVoiceTags(rawText);
  }

  function resolveProjectByName(name) {
    const projects = SS.state?.projects || [];
    const target = foldTr(name);
    if (!target) return null;
    const exact = projects.find((p) => foldTr(p.name) === target || foldTr(extractBaseName(p.workspacePath || '')) === target);
    if (exact) return exact;
    const match = matchProjectFromText(name, projects);
    return match.project || null;
  }

  function actionTypeLabel(type) {
    const tr = isTr();
    if (type === 'send_current') return tr ? 'Aktif Sohbete Gönder' : 'Send to Active Chat';
    if (type === 'start_swarm') return '/swarm';
    if (type === 'open_pty') return 'agy PTY';
    return tr ? 'Yeni Görev' : 'New Task';
  }

  function isVoiceChatSession(s) {
    const t = String(s?.title || '');
    return t.startsWith('🎙️') || t.startsWith('[Swarm Studio Canlı Sesli Asistan') || t.startsWith('[Swarm Studio Live Voice Assistant');
  }

  function speechToPlainText(md) {
    const tr = isTr();
    return String(md || '')
      .replace(/\[\[SS_HEARD:[\s\S]*?\]\]/g, '')
      .replace(/\[\[SS_ACTION:[\s\S]*$/g, '')
      .replace(/\[\[SS_[\s\S]*$/g, '')
      .replace(/```[\s\S]*?```/g, tr ? ' kod bloğu eklendi. ' : ' code block omitted. ')
      .replace(/\[([^\]]+)\]\((?:file|conversation|https?):\/\/[^)]+\)/gi, '$1')
      .replace(/https?:\/\/\S+/gi, '')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/^[#>\-*+|:\s]+/gm, '')
      .replace(/[*_~]+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function pickVoiceForLang() {
    const voices = window.speechSynthesis?.getVoices?.() || [];
    const prefix = isTr() ? 'tr' : 'en';
    return voices.find((v) => String(v.lang || '').toLowerCase().startsWith(prefix)) || null;
  }

  const STT_TECH_TERMS = [
    'agy', 'pty', 'swarm', 'btw', 'git', 'commit', 'push', 'test',
    'api', 'erp', 'rust', 'cargo', 'php', 'sql', 'docker', 'build',
  ];

  function normalizeVoiceStt(raw) {
    return String(raw || '')
      .replace(/\b(?:agy|agi|ege)\s*(?:ptt|pty|pt)\b/gi, 'agy PTY')
      .replace(/\b(?:sivorm|suvorm|svorm|suarm|sivarm)\b/gi, 'swarm')
      .replace(/\bbt\s+w\b/gi, 'btw')
      .replace(/\bver\s+taban(i|ı|in|ın|ini|ını|ina|ına|inda|ında|indan|ından)?\b/gi, 'veri taban$1')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function pickBestSpeechAlternative(result, projects = []) {
    if (!result || !result.length) return '';
    if (result.length === 1) return String(result[0]?.transcript || '');
    const aliasList = [];
    for (const p of (Array.isArray(projects) ? projects : [])) {
      if (!p || !p.id || p.id === 'outside-of-project') continue;
      for (const a of buildProjectAliases(p)) {
        if (a.length >= 2) aliasList.push(a);
      }
    }
    let bestIdx = 0;
    let bestScore = -1;
    for (let i = 0; i < result.length; i++) {
      const txt = String(result[i]?.transcript || '');
      const folded = foldTr(txt);
      let score = i === 0 ? 0.5 : 0;
      const seenAliases = new Set();
      for (const a of aliasList) {
        if (seenAliases.has(a)) continue;
        const re = new RegExp(`(?:^|[^a-z0-9])${escapeRe(a)}(?:'?[a-z]{0,4})?(?:$|[^a-z0-9])`, 'i');
        if (re.test(folded)) {
          seenAliases.add(a);
          score += 2.0;
        }
      }
      for (const term of STT_TECH_TERMS) {
        const re = new RegExp(`(?:^|[^a-z0-9])${term}(?:$|[^a-z0-9])`, 'i');
        if (re.test(folded)) score += 1.0;
      }
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    return String(result[bestIdx]?.transcript || '');
  }

  function computeSilenceDelayMs(spoken, hasInterim) {
    if (hasInterim) return 3000;
    const clean = foldTr(spoken).replace(/[.!?,;:]+$/g, '').trim();
    if (clean.length < 4) return 2700;
    if (/\b(?:ve|ama|fakat|ancak|cunku|yani|sey|sonra|bir|bir de|de|da|ki|icin|ile|ya|ya da|veya|hatta|mesela|ornegin|eger|bunu|sunu|orada|burada|and|but|or|so|because|then|that|with|for|to|the|uh|um)$/i.test(clean)) {
      return 2700;
    }
    return 1900;
  }

  function clearSilenceTimer() {
    if (silenceTimer) {
      clearTimeout(silenceTimer);
      silenceTimer = null;
    }
  }

  function clearRelistenTimer() {
    if (relistenTimer) {
      clearTimeout(relistenTimer);
      relistenTimer = null;
    }
  }

  function canListenInCurrentMode() {
    if (voiceState.vaMode === 'live' && voiceState.sttMode === 'gemini' && callbacks.onUploadVoiceAudio) {
      return Boolean(navigator.mediaDevices?.getUserMedia);
    }
    return Boolean(getSpeechCtor());
  }

  function scheduleHandsFreeRelisten(delayMs = 900) {
    clearRelistenTimer();
    if (
      !voiceState.handsFree ||
      !voiceState.open ||
      voiceState.vaMode !== 'live' ||
      voiceState.userStopped ||
      voiceState.listening ||
      !canListenInCurrentMode() ||
      isInsecureRemoteHttp()
    ) {
      return;
    }
    relistenTimer = setTimeout(() => {
      relistenTimer = null;
      if (
        voiceState.open &&
        voiceState.vaMode === 'live' &&
        voiceState.handsFree &&
        !voiceState.userStopped &&
        !voiceState.listening &&
        !ttsSpeaking &&
        liveRunDone
      ) {
        startVoiceListening();
      }
    }, delayMs);
  }

  function stopTtsQueue() {
    ttsSessionGen += 1;
    ttsQueue = [];
    ttsSpeaking = false;
    clearRelistenTimer();
    try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
  }

  function pumpTtsQueue(gen) {
    if (gen !== ttsSessionGen) return;
    if (ttsSpeaking) return;
    if (!ttsQueue.length) {
      if (liveRunDone) {
        if (voiceState.livePhase === 'speaking' || voiceState.livePhase === 'thinking') {
          voiceState.livePhase = 'idle';
          renderLiveUiState();
        }
        scheduleHandsFreeRelisten(900);
      }
      return;
    }
    if (!voiceState.tts || !window.speechSynthesis) {
      ttsQueue = [];
      if (liveRunDone) {
        voiceState.livePhase = 'idle';
        renderLiveUiState();
        scheduleHandsFreeRelisten(600);
      }
      return;
    }
    const nextText = ttsQueue.shift();
    if (!nextText) {
      pumpTtsQueue(gen);
      return;
    }
    try {
      const u = new SpeechSynthesisUtterance(nextText);
      u.lang = voiceState.lang;
      const v = pickVoiceForLang();
      if (v) u.voice = v;
      u.rate = 1.05;
      ttsSpeaking = true;
      voiceState.livePhase = 'speaking';
      renderLiveUiState();
      const finish = () => {
        if (gen !== ttsSessionGen) return;
        ttsSpeaking = false;
        pumpTtsQueue(gen);
      };
      u.onend = finish;
      u.onerror = finish;
      window.speechSynthesis.speak(u);
    } catch {
      ttsSpeaking = false;
      pumpTtsQueue(gen);
    }
  }

  function enqueueTts(text, gen = ttsSessionGen) {
    const clean = speechToPlainText(text);
    if (!clean) return;
    if (!voiceState.tts || !window.speechSynthesis) return;
    ttsQueue.push(clean.slice(0, 320));
    pumpTtsQueue(gen);
  }

  function speakReply(text) {
    if (!voiceState.tts || !text || !window.speechSynthesis) return;
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(speechToPlainText(text).slice(0, 260));
      u.lang = voiceState.lang;
      const match = pickVoiceForLang();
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
  }

  function startMicMeter() {
    // Pure CSS wave animation avoids competing getUserMedia mic handles on Windows/Bluetooth headsets.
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
    const vTrack = $('voice-track-badge');
    const activeTracked = (voiceState.trackedTasks || []).filter((t) => ['watching', 'working', 'needs_input'].includes(t.status)).length;
    if (vBtn) vBtn.classList.toggle('is-listening', voiceState.listening);
    if (vBtn) vBtn.classList.toggle('active', voiceState.open);
    if (vBtn) vBtn.classList.toggle('has-tracked', activeTracked > 0);
    if (vDot) vDot.classList.toggle('hidden', !voiceState.listening);
    if (vTrack) {
      vTrack.textContent = String(activeTracked);
      vTrack.classList.toggle('hidden', activeTracked === 0);
      vTrack.title = isTr()
        ? `${activeTracked} takip edilen görev`
        : `${activeTracked} tracked task${activeTracked === 1 ? '' : 's'}`;
    }

    const orb = $('va-orb-btn');
    if (orb) orb.classList.toggle('is-listening', voiceState.listening);

    const liveOrb = $('va-live-orb-btn');
    if (liveOrb) {
      liveOrb.classList.toggle('is-listening', voiceState.listening);
      liveOrb.classList.toggle('is-speaking', voiceState.livePhase === 'speaking');
      liveOrb.classList.toggle('is-thinking', voiceState.livePhase === 'thinking');
    }

    const micBtn = $('composer-mic-btn');
    if (micBtn) micBtn.classList.toggle('is-listening', voiceState.dictating);
  }

  function renderLiveUiState() {
    const badge = $('va-live-state');
    const stopBtn = $('va-live-stop-btn');
    const openConvBtn = $('va-live-open-conv');
    const phase = voiceState.listening ? 'listening' : voiceState.livePhase;
    const activeBot = [...voiceState.liveMessages].reverse().find((m) => m.role === 'assistant' && m.streaming);
    if (badge) {
      if (phase === 'listening') {
        badge.textContent = isTr() ? 'Dinliyor…' : 'Listening…';
        badge.className = 'badge mono va-live-state is-listening';
      } else if (phase === 'thinking') {
        const elapsed = activeBot?.startedAt ? Math.max(0, Math.floor((Date.now() - activeBot.startedAt) / 1000)) : 0;
        const toolLabel = activeBot?.diskTrace?.focus || activeBot?.diskTrace?.activeLabel || activeBot?.activeTool || '';
        const baseLbl = toolLabel
          ? (isTr() ? 'Çalışıyor' : 'Working')
          : (isTr() ? 'Düşünüyor' : 'Thinking');
        badge.textContent = elapsed > 0 ? `${baseLbl} · ${elapsed}s` : `${baseLbl}…`;
        badge.className = 'badge mono va-live-state is-thinking';
      } else if (phase === 'speaking') {
        badge.textContent = isTr() ? 'Konuşuyor' : 'Speaking';
        badge.className = 'badge mono va-live-state is-speaking';
      } else {
        badge.textContent = isTr() ? 'Hazır' : 'Ready';
        badge.className = 'badge mono va-live-state';
      }
    }
    if (openConvBtn) {
      openConvBtn.classList.toggle('hidden', !voiceState.liveConvId);
      openConvBtn.textContent = isTr() ? 'Sohbeti Aç ↗' : 'Open Chat ↗';
    }
    if (stopBtn) {
      const busy = phase === 'thinking' || phase === 'speaking' || phase === 'listening';
      stopBtn.classList.toggle('hidden', !busy);
    }
    syncTopButtons();
  }

  function buildActivityHtml(m) {
    const dt = m.diskTrace || null;
    const steps = Array.isArray(dt?.steps) && dt.steps.length
      ? dt.steps
      : (Array.isArray(m.toolsUsed) ? m.toolsUsed.map((name) => ({ name, label: name, status: m.streaming ? 'RUNNING' : 'DONE', error: '' })) : []);
    const errors = [];
    if (Array.isArray(dt?.errors)) {
      for (const e of dt.errors) if (e && !errors.includes(e)) errors.push(e);
    }
    if (m.runError && !errors.includes(m.runError)) errors.push(m.runError);

    const hasAnything = Boolean(m.streaming || steps.length || errors.length || dt?.checklist?.total);
    if (!hasAnything) return '';

    const dotCls = m.streaming
      ? 'working'
      : (errors.length || m.error ? 'error' : 'done');
    const elapsed = m.streaming && m.startedAt
      ? Math.max(0, Math.floor((Date.now() - m.startedAt) / 1000))
      : (m.elapsedSec > 0 ? Math.round(m.elapsedSec) : 0);
    const headerLabel = m.streaming
      ? (dt?.focus || dt?.activeLabel || m.activeTool || (isTr() ? 'İşleniyor…' : 'Working…'))
      : (errors.length ? (isTr() ? 'Araç hatası oluştu' : 'Tool error') : (isTr() ? `${steps.length || 0} adım tamamlandı` : `${steps.length || 0} steps done`));
    const convId = m.conversationId || voiceState.liveConvId || '';
    const hasPermError = errors.some((e) => /permission check failed|user denied permission/i.test(e));

    const ptyBtn = hasPermError && convId
      ? `<button type="button" class="va-watch-link" data-va-resume-pty="${esc(convId)}" title="${isTr() ? 'Komutları onaylayabilmek için agy PTY terminalinde aç' : 'Open in interactive agy PTY to approve commands'}">${isTr() ? "agy PTY'de Aç" : 'Open in agy PTY'}</button>`
      : '';
    const watchBtn = convId
      ? `<button type="button" class="va-watch-link" data-va-watch-conv="${esc(convId)}" title="${isTr() ? 'Workspace\'te canlı izle' : 'Watch live in Workspace'}">${isTr() ? 'İzle ↗' : 'Watch ↗'}</button>`
      : '';

    const chipsHtml = steps.length
      ? `<div class="va-tool-chips">` + steps.map((st) => {
          const s = String(st.status || '').toUpperCase();
          const isErr = s === 'ERROR' || s === 'CANCELED';
          const isRun = s === 'RUNNING';
          const cls = isErr ? 'is-err' : (isRun ? 'is-running' : 'is-done');
          const ico = isErr ? '✕' : (isRun ? '⏳' : '✓');
          const rawLbl = String(st.label || st.name || '');
          const dispLbl = /voice_audio[\\/]/i.test(rawLbl)
            ? (isTr() ? '🎙️ Ses kaydı dinlendi' : '🎙️ Listened to voice')
            : rawLbl;
          const title = st.error ? `${dispLbl}: ${st.error}` : dispLbl;
          return `<span class="va-tool-chip ${cls}" title="${esc(title)}"><span class="va-chip-ico">${ico}</span><span class="va-chip-lbl">${esc(dispLbl)}</span></span>`;
        }).join('') + `</div>`
      : '';

    const cl = dt?.checklist;
    const clHtml = cl && cl.total > 0
      ? `<div class="va-checklist-mini">${cl.done}/${cl.total}${cl.currentTitle ? ` · ${esc(cl.currentTitle)}` : ''}</div>`
      : '';

    const errHtml = errors.length
      ? `<div class="va-tool-error">${errors.slice(0, 3).map((e) => `<div>${esc(e)}</div>`).join('')}</div>`
      : '';

    return (
      `<div class="va-activity-box">` +
      `<div class="va-activity-head">` +
      `<span class="state-dot ${dotCls}"></span>` +
      `<span class="va-activity-lbl">${esc(headerLabel)}</span>` +
      (elapsed > 0 ? `<span class="va-activity-time mono">${elapsed}s</span>` : '') +
      ptyBtn +
      watchBtn +
      `</div>` +
      clHtml +
      chipsHtml +
      errHtml +
      `</div>`
    );
  }

  function setLiveConvId(cid) {
    voiceState.liveConvId = String(cid || '').trim();
    safeSet(LS_LIVE_CONV_ID, voiceState.liveConvId);
  }

  function getResumableVoiceSessions() {
    const all = (SS.state?.sessions || []).filter((s) => s && s.source === 'cli' && !s.isPty && !s.trashed);
    const voiceChats = [];
    const otherCli = [];
    for (const s of all) {
      const t = String(s.title || '');
      if (t.startsWith('🎙️') || t.startsWith('[Swarm Studio Canlı Sesli Asistan') || t.startsWith('[Swarm Studio Live Voice Assistant')) {
        voiceChats.push(s);
      } else {
        otherCli.push(s);
      }
    }
    voiceChats.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    otherCli.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return { voiceChats: voiceChats.slice(0, 15), otherCli: otherCli.slice(0, 15) };
  }

  function stripVoicePromptPrefix(raw) {
    const s = String(raw || '').trim();
    if (
      s.startsWith('[Swarm Studio Canlı Sesli Asistan') ||
      s.startsWith('[Swarm Studio Live Voice Assistant') ||
      s.startsWith('[Swarm Studio Voice Bridge')
    ) {
      const idx = s.toLowerCase().lastIndexOf('\nuser:');
      if (idx >= 0) {
        const after = s.slice(idx + 6).trim();
        if (after) return after;
      }
    }
    return s;
  }

  function stepsToLiveMessages(snap) {
    const steps = [...(snap?.steps || [])].sort((a, b) => (a.index || 0) - (b.index || 0));
    const msgs = [];
    let pendingBot = null;
    const flushBot = () => {
      if (!pendingBot) return;
      if (pendingBot.text) {
        const parsed = splitVoiceTags(pendingBot.text);
        pendingBot.text = parsed.visibleText;
        if (parsed.heardText && msgs.length) {
          const prevUser = msgs[msgs.length - 1];
          if (prevUser?.role === 'user' && /sesli mesaj|voice message|voice audio/i.test(prevUser.text)) {
            prevUser.text = parsed.heardText;
          }
        }
        if (parsed.action) {
          pendingBot.dispatchedAction = parsed.action;
        }
      }
      const hasContent = Boolean(
        pendingBot.text ||
        pendingBot.dispatchedAction ||
        pendingBot.diskTrace.steps.length ||
        pendingBot.diskTrace.errors.length
      );
      if (hasContent) {
        msgs.push({ id: ++liveMsgSeq, ...pendingBot });
      }
      pendingBot = null;
    };
    const ensureBot = () => {
      if (!pendingBot) {
        pendingBot = {
          role: 'assistant',
          text: '',
          streaming: false,
          conversationId: snap?.sessionId || voiceState.liveConvId || '',
          toolsUsed: [],
          diskTrace: { steps: [], errors: [] },
          runError: '',
          error: false,
        };
      }
      return pendingBot;
    };

    for (const st of steps) {
      if (st.category === 'user') {
        const clean = stripVoicePromptPrefix(st.text);
        if (!clean) continue;
        flushBot();
        msgs.push({ id: ++liveMsgSeq, role: 'user', text: clean });
      } else if (st.category === 'model') {
        const bot = ensureBot();
        if (st.text) {
          bot.text = bot.text ? `${bot.text}\n${st.text}` : st.text;
        }
        if (Array.isArray(st.toolCalls)) {
          for (const tc of st.toolCalls) {
            const nm = String(tc.name || '').trim();
            if (!nm || nm === 'update_focus' || nm === 'update_steps') continue;
            if (!bot.toolsUsed.includes(nm)) bot.toolsUsed.push(nm);
            const lbl = tc.summary ? `${nm} ${tc.summary}` : nm;
            bot.diskTrace.steps.push({ name: nm, label: lbl.slice(0, 64), status: 'DONE', error: '' });
          }
        }
      } else if (st.category === 'error' || st.status === 'ERROR') {
        const bot = ensureBot();
        const rawErr = String(st.error || st.text || '').trim();
        const cleanErr = rawErr.split('Do not attempt to circumvent')[0].trim().slice(0, 200);
        if (cleanErr && !bot.diskTrace.errors.includes(cleanErr)) {
          bot.diskTrace.errors.push(cleanErr);
        }
        if (bot.diskTrace.steps.length) {
          const last = bot.diskTrace.steps[bot.diskTrace.steps.length - 1];
          if (last.status === 'DONE') {
            last.status = 'ERROR';
            last.error = cleanErr;
          }
        }
      }
    }
    flushBot();
    return msgs.slice(-30);
  }

  function refreshVoiceSessionsSelect() {
    const sel = $('va-live-session-select');
    if (!sel) return;
    const { voiceChats, otherCli } = getResumableVoiceSessions();
    const parts = [`<option value="">${isTr() ? '+ Yeni Sesli Sohbet' : '+ New Voice Chat'}</option>`];
    const fmtOpt = (s) => {
      const cleanTitle = String(s.title || s.id.slice(0, 8)).slice(0, 48);
      const proj = s.projectName ? ` · ${s.projectName}` : '';
      return `<option value="${esc(s.id)}">${esc(cleanTitle)}${esc(proj)}</option>`;
    };
    if (voiceChats.length) {
      parts.push(`<optgroup label="${isTr() ? 'Önceki Sesli Sohbetler' : 'Previous Voice Chats'}">${voiceChats.map(fmtOpt).join('')}</optgroup>`);
    }
    if (otherCli.length) {
      parts.push(`<optgroup label="${isTr() ? 'Diğer CLI Sohbetleri' : 'Other CLI Chats'}">${otherCli.map(fmtOpt).join('')}</optgroup>`);
    }
    const desired = parts.join('');
    if (sel.innerHTML !== desired) sel.innerHTML = desired;
    if (voiceState.liveConvId && ![...sel.options].some((o) => o.value === voiceState.liveConvId)) {
      const opt = document.createElement('option');
      opt.value = voiceState.liveConvId;
      opt.textContent = isTr() ? `🎙️ Aktif Sohbet (${voiceState.liveConvId.slice(0, 8)})` : `🎙️ Active (${voiceState.liveConvId.slice(0, 8)})`;
      sel.appendChild(opt);
    }
    sel.value = voiceState.liveConvId || '';
  }

  async function loadLiveConversation(convId, { openPanel = false } = {}) {
    await interruptLiveAssistant({ userPaused: false });
    voiceState.pendingConfirm = null;
    voiceState.userStopped = false;
    const targetId = String(convId || '').trim();
    if (openPanel) {
      voiceState.vaMode = 'live';
      safeSet(LS_VA_MODE, 'live');
      voiceState.open = true;
      $('voice-assistant-panel')?.classList.remove('hidden');
      updateControlsUi();
    }
    if (!targetId) {
      setLiveConvId('');
      voiceState.liveCwd = '';
      voiceState.liveLoadingConv = false;
      voiceState.liveMessages = [];
      refreshVoiceSessionsSelect();
      renderLiveChatLog();
      renderLiveUiState();
      return;
    }

    setLiveConvId(targetId);
    voiceState.liveLoadingConv = true;
    voiceState.liveMessages = [];
    refreshVoiceSessionsSelect();
    renderLiveChatLog();
    renderLiveUiState();

    try {
      const snap = await callbacks.onLoadVoiceSession?.(targetId);
      if (voiceState.liveConvId !== targetId) return;
      if (!snap || snap.empty || snap.error) {
        setLiveConvId('');
        voiceState.liveCwd = '';
        voiceState.liveMessages = [];
        SS.showToast?.(isTr() ? 'Önceki sesli sohbet bulunamadı.' : 'Previous voice chat not found.', 'error');
      } else {
        voiceState.liveCwd = snap.workspacePath || '';
        voiceState.liveMessages = stepsToLiveMessages(snap);
      }
    } catch {
      if (voiceState.liveConvId === targetId) {
        setLiveConvId('');
        voiceState.liveCwd = '';
        voiceState.liveMessages = [];
        SS.showToast?.(isTr() ? 'Sohbet geçmişi yüklenemedi.' : 'Could not load chat history.', 'error');
      }
    } finally {
      if (voiceState.liveConvId === targetId || !voiceState.liveConvId) {
        voiceState.liveLoadingConv = false;
        refreshVoiceSessionsSelect();
        renderLiveChatLog();
        renderLiveUiState();
      }
    }
  }

  function clipTaskSummary(raw, maxLen = 360) {
    const clean = String(raw || '')
      .replace(/\[\[SS_ACTION:[\s\S]*?\]\]/g, '')
      .replace(/\[\[SS_[\s\S]*$/g, '')
      .replace(/```[\s\S]*?```/g, isTr() ? '[kod bloğu]' : '[code block]')
      .replace(/Do not attempt to circumvent[\s\S]*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, maxLen - 1).trim()}…`;
  }

  function speakNotification(text) {
    if (!voiceState.tts || !text || !window.speechSynthesis) return;
    if (voiceState.listening || !liveRunDone || ttsSpeaking) return;
    const clean = speechToPlainText(text).slice(0, 280);
    if (!clean) return;
    try {
      const u = new SpeechSynthesisUtterance(clean);
      u.lang = voiceState.lang;
      const v = pickVoiceForLang();
      if (v) u.voice = v;
      u.rate = 1.05;
      window.speechSynthesis.speak(u);
    } catch {
      // Ignore speechSynthesis errors.
    }
  }

  function trackedStatusLabel(status) {
    const tr = isTr();
    if (status === 'working') return tr ? 'Çalışıyor' : 'Working';
    if (status === 'needs_input') return tr ? 'Soru bekliyor' : 'Needs input';
    if (status === 'done') return tr ? 'Tamamlandı' : 'Completed';
    if (status === 'error') return tr ? 'Hata' : 'Error';
    if (status === 'stopped') return tr ? 'Süre doldu' : 'Stopped';
    return tr ? 'İzleniyor' : 'Watching';
  }

  function renderTrackedStrip() {
    const strip = $('va-tracked-strip');
    if (!strip) return;
    const list = (voiceState.trackedTasks || []).filter((t) => t && t.status !== 'stopped').slice(0, 4);
    if (!list.length) {
      strip.innerHTML = '';
      strip.classList.add('hidden');
      return;
    }
    const tr = isTr();
    strip.classList.remove('hidden');
    strip.innerHTML = list.map((t) => {
      const cls = t.status === 'working'
        ? 'is-working'
        : t.status === 'needs_input'
        ? 'is-question'
        : t.status === 'done'
        ? 'is-done'
        : t.status === 'error'
        ? 'is-err'
        : '';
      const dotCls = t.status === 'working'
        ? 'working'
        : t.status === 'needs_input'
        ? 'waiting'
        : t.status === 'done'
        ? 'done'
        : t.status === 'error'
        ? 'error'
        : 'waiting';
      const metaParts = [trackedStatusLabel(t.status)];
      if (t.checklist && t.checklist.total > 0) metaParts.push(`${t.checklist.done}/${t.checklist.total}`);
      if (t.elapsedSec > 0) metaParts.push(`${t.elapsedSec}s`);
      if (t.status === 'working' && (t.focus || t.activity)) metaParts.push(t.focus || t.activity);
      return (
        `<div class="va-tracked-pill ${cls}">` +
        `<span class="state-dot ${dotCls}"></span>` +
        `<div class="va-tracked-main">` +
        `<div class="va-tracked-top">` +
        `<span class="badge mono" style="font-size:9px;padding:0 4px">${esc(t.projectName || 'General')}</span>` +
        `<span class="va-tracked-title" title="${esc(t.title || t.id)}">${esc(t.title || t.id.slice(0, 8))}</span>` +
        `</div>` +
        `<div class="va-tracked-meta">${esc(metaParts.join(' · '))}</div>` +
        `</div>` +
        `<button type="button" class="va-watch-link" data-va-watch-conv="${esc(t.id)}">${tr ? 'İzle ↗' : 'Watch ↗'}</button>` +
        `<button type="button" class="va-tracked-untrack" data-va-untrack="${esc(t.id)}" title="${tr ? 'Takibi bırak' : 'Stop tracking'}" aria-label="${tr ? 'Takibi bırak' : 'Stop tracking'}">×</button>` +
        `</div>`
      );
    }).join('');
  }

  function getTrackedVoiceTasks() {
    return (voiceState.trackedTasks || []).slice();
  }

  function getTrackedTasksForPrompt() {
    return (voiceState.trackedTasks || []).slice(0, 5).map((t) => ({
      title: String(t.title || t.id.slice(0, 8)),
      project: String(t.projectName || 'General'),
      status: String(t.status || 'watching'),
      progress: t.checklist && t.checklist.total > 0 ? `${t.checklist.done}/${t.checklist.total}` : '',
      focus: String(t.focus || t.activity || '').slice(0, 80),
      elapsedSec: Number(t.elapsedSec || 0),
      summary: String(t.lastSummary || '').slice(0, 180),
    }));
  }

  function syncLinkedDispatchCard(task) {
    if (!task) return;
    for (const m of voiceState.liveMessages) {
      if (!m.dispatchState) continue;
      if ((task.msgId && m.id === task.msgId) || (m.dispatchState.conversationId && m.dispatchState.conversationId === task.id)) {
        m.dispatchState.track = {
          status: task.status,
          activity: task.activity || '',
          focus: task.focus || '',
          checklist: task.checklist || null,
          elapsedSec: task.elapsedSec || 0,
          summary: task.lastSummary || '',
        };
      }
    }
  }

  function emitTaskNotification(task, kind, summary) {
    const tr = isTr();
    appendLiveMsg({
      role: 'assistant',
      text: '',
      notifyTask: {
        kind,
        conversationId: task.id,
        projectName: task.projectName || 'General',
        title: task.title || task.id.slice(0, 8),
        elapsedSec: task.elapsedSec || 0,
        checklist: task.checklist || null,
        summary: String(summary || '').trim(),
      },
    });
    callbacks.onVoiceActivitySync?.(task.id);

    const shortTitle = task.title || task.projectName || 'Görev';
    let toastMsg = '';
    let toastKind = 'ok';
    let ttsText = '';
    if (kind === 'needs_input') {
      toastMsg = tr ? `${shortTitle}: yanıt bekliyor` : `${shortTitle}: needs input`;
      toastKind = '';
      ttsText = tr
        ? `${shortTitle} görevi sizden yanıt bekliyor. ${summary ? clipTaskSummary(summary, 140) : ''}`
        : `${shortTitle} is waiting for your input. ${summary ? clipTaskSummary(summary, 140) : ''}`;
    } else if (kind === 'error') {
      toastMsg = tr ? `${shortTitle}: hata oluştu` : `${shortTitle}: error occurred`;
      toastKind = 'error';
      ttsText = tr
        ? `${shortTitle} görevinde hata oluştu.`
        : `${shortTitle} encountered an error.`;
    } else {
      toastMsg = tr ? `✓ ${shortTitle} tamamlandı` : `✓ ${shortTitle} completed`;
      ttsText = tr
        ? `${task.projectName || ''} projesindeki ${shortTitle} görevi tamamlandı. ${summary ? clipTaskSummary(summary, 140) : ''}`
        : `${shortTitle} in ${task.projectName || 'your project'} is complete. ${summary ? clipTaskSummary(summary, 140) : ''}`;
    }
    SS.showToast?.(toastMsg, toastKind, {
      actionLabel: tr ? 'İzle ↗' : 'Watch ↗',
      onAction: () => callbacks.onSelectSession?.(task.id),
      durationMs: 10000,
    });
    speakNotification(ttsText);
  }

  function untrackVoiceTask(convId) {
    const id = String(convId || '').trim();
    if (!id) return;
    voiceState.trackedTasks = (voiceState.trackedTasks || []).filter((t) => t.id !== id);
    saveTrackedTasks();
    renderTrackedStrip();
    syncTopButtons();
    renderLiveChatLog();
    const hasActive = voiceState.trackedTasks.some((t) => ['watching', 'working', 'needs_input'].includes(t.status));
    if (!hasActive && taskWatchTimer) {
      clearInterval(taskWatchTimer);
      taskWatchTimer = null;
    }
  }

  function trackVoiceTask({
    conversationId = '',
    title = '',
    projectName = 'General',
    actionType = 'create_task',
    msgId = 0,
    baselineStepIndex = 0,
    baselineTotalSteps = 0,
  } = {}) {
    const id = String(conversationId || '').trim();
    if (!id) return null;
    const existing = (voiceState.trackedTasks || []).find((t) => t.id === id);
    if (existing) {
      if (msgId) existing.msgId = msgId;
      if (title) existing.title = title;
      if (projectName) existing.projectName = projectName;
      if (['done', 'error', 'stopped'].includes(existing.status)) {
        existing.status = 'watching';
        existing.seenWorking = false;
        existing.idleStreak = 0;
        existing.startedAt = Date.now();
        existing.completedAt = 0;
        existing.baselineStepIndex = Number(baselineStepIndex || 0);
        existing.baselineTotalSteps = Number(baselineTotalSteps || 0);
      }
      syncLinkedDispatchCard(existing);
      saveTrackedTasks();
      renderTrackedStrip();
      syncTopButtons();
      renderLiveChatLog();
      ensureTaskWatchLoop();
      return existing;
    }

    const entry = {
      id,
      title: String(title || '').trim() || id.slice(0, 8),
      projectName: String(projectName || '').trim() || 'General',
      actionType: String(actionType || 'create_task'),
      msgId: Number(msgId || 0),
      baselineStepIndex: Number(baselineStepIndex || 0),
      baselineTotalSteps: Number(baselineTotalSteps || 0),
      startedAt: Date.now(),
      completedAt: 0,
      status: 'watching',
      seenWorking: false,
      idleStreak: 0,
      activity: '',
      focus: '',
      checklist: null,
      stepCount: Number(baselineTotalSteps || 0),
      elapsedSec: 0,
      notifiedQuestionStep: 0,
      lastSummary: '',
    };
    voiceState.trackedTasks = [entry, ...(voiceState.trackedTasks || [])].slice(0, 8);
    syncLinkedDispatchCard(entry);
    saveTrackedTasks();
    renderTrackedStrip();
    syncTopButtons();
    renderLiveChatLog();
    ensureTaskWatchLoop();
    return entry;
  }

  async function pollTrackedTasks() {
    if (taskWatchBusy || !callbacks.onPollTrackedSession) return;
    const activeList = (voiceState.trackedTasks || []).filter((t) => ['watching', 'working', 'needs_input'].includes(t.status));
    if (!activeList.length) {
      if (taskWatchTimer) {
        clearInterval(taskWatchTimer);
        taskWatchTimer = null;
      }
      return;
    }
    taskWatchBusy = true;
    let changed = false;
    try {
      for (const t of activeList) {
        const now = Date.now();
        t.elapsedSec = Math.max(0, Math.floor((now - (t.startedAt || now)) / 1000));
        if (now - (t.startedAt || now) > 60 * 60 * 1000) {
          t.status = 'stopped';
          syncLinkedDispatchCard(t);
          changed = true;
          continue;
        }
        let snap = null;
        try {
          snap = await callbacks.onPollTrackedSession(t.id);
        } catch {
          continue;
        }
        if (!snap || snap.empty || snap.error) {
          changed = true;
          continue;
        }
        changed = true;
        if (snap.title) t.title = snap.title;
        if (snap.projectName) t.projectName = snap.projectName;
        t.activity = snap.activity || '';
        t.focus = snap.liveFocus?.text || '';
        t.checklist = snap.checklist || null;
        t.stepCount = Number(snap.stats?.totalSteps || 0);

        const steps = Array.isArray(snap.steps) ? snap.steps : [];
        const newSteps = steps.filter((s) => {
          if (t.baselineStepIndex > 0) return (s.index || 0) > t.baselineStepIndex;
          if (t.actionType === 'send_current') return (s.ts || 0) >= t.startedAt - 3000;
          return true;
        });
        const latestModelWithText = [...newSteps].reverse().find((s) => s.category === 'model' && String(s.text || '').trim());
        const latestErrStep = [...newSteps].reverse().find((s) => s.category === 'error' || s.status === 'ERROR');
        const hasNewActivity = newSteps.length > 0 || t.stepCount > (t.baselineTotalSteps || 0);

        // 1. Check pending ask_question newer than baseline
        const pq = snap.pendingQuestion;
        if (pq && pq.stepIndex) {
          const isNewQ = t.baselineStepIndex > 0
            ? pq.stepIndex > t.baselineStepIndex
            : ((pq.ts || 0) >= t.startedAt - 3000 || t.actionType !== 'send_current');
          if (isNewQ) {
            t.status = 'needs_input';
            t.idleStreak = 0;
            syncLinkedDispatchCard(t);
            if (t.notifiedQuestionStep !== pq.stepIndex) {
              t.notifiedQuestionStep = pq.stepIndex;
              const firstQ = String(pq.questions?.[0]?.question || '').trim();
              emitTaskNotification(t, 'needs_input', firstQ);
            }
            continue;
          }
        }

        // 2. Working state
        if (snap.status === 'working') {
          t.status = 'working';
          t.seenWorking = true;
          t.idleStreak = 0;
          syncLinkedDispatchCard(t);
          continue;
        }

        // 3. Error state
        if (snap.status === 'error' && hasNewActivity) {
          t.idleStreak = (t.idleStreak || 0) + 1;
          if (t.idleStreak >= 1) {
            t.status = 'error';
            t.completedAt = Date.now();
            t.lastSummary = clipTaskSummary(latestErrStep?.error || latestErrStep?.text || '', 300);
            syncLinkedDispatchCard(t);
            emitTaskNotification(t, 'error', t.lastSummary);
          }
          continue;
        }

        // 4. Waiting / Completed state (2 consecutive idle polls to avoid premature exit_plan_mode handoff alerts)
        if (snap.status === 'waiting') {
          const eligible = (t.seenWorking && (hasNewActivity || t.elapsedSec >= 4))
            || (Boolean(latestModelWithText) && t.elapsedSec >= 3);
          if (eligible) {
            t.idleStreak = (t.idleStreak || 0) + 1;
            if (t.idleStreak >= 2) {
              t.status = 'done';
              t.completedAt = Date.now();
              t.lastSummary = clipTaskSummary(latestModelWithText?.text || '', 360);
              syncLinkedDispatchCard(t);
              emitTaskNotification(t, 'done', t.lastSummary);
              continue;
            }
          }
          syncLinkedDispatchCard(t);
        }
      }
    } finally {
      taskWatchBusy = false;
      if (changed) {
        saveTrackedTasks();
        renderTrackedStrip();
        syncTopButtons();
        renderLiveChatLog();
      }
      const stillActive = (voiceState.trackedTasks || []).some((t) => ['watching', 'working', 'needs_input'].includes(t.status));
      if (!stillActive && taskWatchTimer) {
        clearInterval(taskWatchTimer);
        taskWatchTimer = null;
      }
    }
  }

  function ensureTaskWatchLoop() {
    const hasActive = (voiceState.trackedTasks || []).some((t) => ['watching', 'working', 'needs_input'].includes(t.status));
    if (!hasActive) {
      if (taskWatchTimer) {
        clearInterval(taskWatchTimer);
        taskWatchTimer = null;
      }
      return;
    }
    if (!taskWatchTimer) {
      taskWatchTimer = setInterval(pollTrackedTasks, 2500);
    }
  }

  function buildDispatchCardHtml(m) {
    const tr = isTr();
    if (m.pendingAction && !m.dispatchState) {
      const a = m.pendingAction;
      const projLabel = a.project || SS.state?.sessionSnap?.projectName || 'General';
      return (
        `<div class="va-dispatch-card is-pending">` +
        `<div class="va-dispatch-head">` +
        `<span class="badge mono">${esc(projLabel)}</span>` +
        `<span class="badge role">${esc(actionTypeLabel(a.type))}</span>` +
        `<span class="va-dispatch-status">${tr ? 'Onay bekliyor' : 'Awaiting confirmation'}</span>` +
        `</div>` +
        (a.title ? `<div class="va-dispatch-title">${esc(a.title)}</div>` : '') +
        (a.prompt ? `<div class="va-dispatch-prompt">${esc(a.prompt)}</div>` : '') +
        `<div class="va-dispatch-foot">` +
        `<button type="button" class="send-btn" style="height:24px;padding:0 10px;font-size:11px" data-va-confirm-action="${m.id}">${tr ? 'Başlat' : 'Start'}</button>` +
        `<button type="button" class="btn-ghost sm" style="height:24px;font-size:11px" data-va-cancel-action="${m.id}">${tr ? 'İptal' : 'Cancel'}</button>` +
        `</div>` +
        `</div>`
      );
    }

      const ds = m.dispatchState;
    if (ds) {
      const a = ds.action || {};
      const trk = ds.track || (ds.conversationId ? (voiceState.trackedTasks || []).find((t) => t.id === ds.conversationId) : null);
      const projLabel = ds.projectName || a.project || 'General';
      const isErr = ds.status === 'error' || trk?.status === 'error';
      const isRun = ds.status === 'running';
      const isCancel = ds.status === 'cancelled';
      const cls = isErr ? 'is-err' : (isRun ? 'is-running' : (isCancel ? 'is-cancelled' : 'is-done'));
      let statusTxt = isRun
        ? (tr ? 'Başlatılıyor…' : 'Dispatching…')
        : ds.status === 'error'
        ? (ds.error || (tr ? 'Başlatılamadı' : 'Dispatch failed'))
        : isCancel
        ? (tr ? 'İptal edildi' : 'Cancelled')
        : a.type === 'open_pty'
        ? (tr ? '✓ agy PTY açıldı' : '✓ agy PTY opened')
        : a.type === 'send_current'
        ? (tr ? '✓ Sohbete gönderildi' : '✓ Sent to chat')
        : (tr ? '✓ Görev başlatıldı' : '✓ Task started');
      if (trk && ds.status === 'done') {
        const elTxt = trk.elapsedSec > 0 ? ` ${trk.elapsedSec}s` : '';
        if (trk.status === 'watching' || trk.status === 'working') {
          statusTxt = tr ? `Takip · ${trackedStatusLabel(trk.status)}${elTxt}` : `Tracking · ${trackedStatusLabel(trk.status)}${elTxt}`;
        } else if (trk.status === 'needs_input') {
          statusTxt = tr ? `? Soru bekliyor${elTxt}` : `? Needs input${elTxt}`;
        } else if (trk.status === 'done') {
          statusTxt = tr ? `✓ Tamamlandı${elTxt}` : `✓ Completed${elTxt}`;
        } else if (trk.status === 'error') {
          statusTxt = tr ? `✕ Hata${elTxt}` : `✕ Error${elTxt}`;
        }
      }
      const watchBtn = ds.conversationId && ds.status === 'done'
        ? `<button type="button" class="va-watch-link" data-va-watch-conv="${esc(ds.conversationId)}">${tr ? 'Canlı İzle ↗' : 'Watch Live ↗'}</button>`
        : '';
      const retryBtn = ds.status === 'error'
        ? `<button type="button" class="btn-ghost sm" style="height:22px;padding:0 8px;font-size:10.5px" data-va-retry-dispatch="${m.id}">${tr ? 'Tekrar Dene' : 'Retry'}</button>`
        : '';
      let progressHtml = '';
      if (trk && ds.status === 'done') {
        const cl = trk.checklist;
        const pct = cl && cl.total > 0 ? Math.min(100, Math.round((cl.done / cl.total) * 100)) : 0;
        const focusLine = trk.status === 'working' ? (trk.focus || trk.activity || '') : '';
        const resLine = (trk.status === 'done' || trk.status === 'error') ? (trk.lastSummary || trk.summary || '') : '';
        if ((cl && cl.total > 0) || focusLine || resLine) {
          progressHtml =
            `<div class="va-dispatch-progress">` +
            (cl && cl.total > 0
              ? `<div class="va-dispatch-prog-track"><div class="va-dispatch-prog-fill" style="width:${pct}%"></div></div>` +
                `<div class="va-dispatch-focus">${cl.done}/${cl.total}${cl.currentTitle ? ` · ${esc(cl.currentTitle)}` : ''}</div>`
              : '') +
            (focusLine ? `<div class="va-dispatch-focus">${esc(focusLine)}</div>` : '') +
            (resLine ? `<div class="va-dispatch-result">${esc(resLine)}</div>` : '') +
            `</div>`;
        }
      }
      return (
        `<div class="va-dispatch-card ${cls}">` +
        `<div class="va-dispatch-head">` +
        `<span class="badge mono">${esc(projLabel)}</span>` +
        `<span class="badge role">${esc(actionTypeLabel(a.type))}</span>` +
        `<span class="va-dispatch-status">${esc(statusTxt)}</span>` +
        watchBtn +
        `</div>` +
        (a.title ? `<div class="va-dispatch-title">${esc(a.title)}</div>` : '') +
        (a.prompt ? `<div class="va-dispatch-prompt">${esc(a.prompt)}</div>` : '') +
        progressHtml +
        (retryBtn ? `<div class="va-dispatch-foot">${retryBtn}</div>` : '') +
        `</div>`
      );
    }

    if (m.dispatchedAction) {
      const a = m.dispatchedAction;
      return (
        `<div class="va-dispatch-card is-history">` +
        `<div class="va-dispatch-head">` +
        `<span class="badge mono">${esc(a.project || 'General')}</span>` +
        `<span class="badge">${esc(actionTypeLabel(a.type))}</span>` +
        `<span class="va-dispatch-status">${tr ? 'Önceki eylem' : 'Previous action'}</span>` +
        `</div>` +
        (a.title ? `<div class="va-dispatch-title">${esc(a.title)}</div>` : '') +
        (a.prompt ? `<div class="va-dispatch-prompt">${esc(a.prompt)}</div>` : '') +
        `</div>`
      );
    }
    return '';
  }

  function renderLiveChatLog() {
    const log = $('va-chat-log');
    if (!log) return;
    if (voiceState.liveLoadingConv) {
      log.innerHTML = `<div class="va-chat-empty"><span class="va-typing-dots"><span></span><span></span><span></span></span><div style="margin-top:8px">${isTr() ? 'Önceki sesli sohbet yükleniyor…' : 'Loading previous voice chat…'}</div></div>`;
      return;
    }
    if (!voiceState.liveMessages.length) {
      const { voiceChats } = getResumableVoiceSessions();
      const quickHtml = voiceChats.length && !voiceState.liveConvId
        ? `<div class="va-recent-resume">` +
          `<div class="va-section-lbl">${isTr() ? 'Önceki sohbete devam et' : 'Resume previous chat'}</div>` +
          voiceChats.slice(0, 3).map((s) => (
            `<button type="button" class="va-resume-chip" data-va-resume-conv="${esc(s.id)}" title="${esc(s.title || '')}">` +
            `<span class="badge mono" style="font-size:9px;padding:0 5px">${esc(s.projectName || 'General')}</span>` +
            `<span class="va-hist-text">${esc(String(s.title || '').replace(/^🎙️\s*/, ''))}</span>` +
            `</button>`
          )).join('') +
          `</div>`
        : '';
      log.innerHTML = `<div class="va-chat-empty">${
        isTr()
          ? '<strong>Canlı Sesli Sohbet</strong><br>Mikrofona dokun veya aşağıya yaz — asistan anlık yanıt verir, dosya okuyup düzenleyebilir ve sesli konuşur.<br><span class="muted">İpucu: "Durum ne?", "Basit görünüm" veya yukarıdan önceki bir sohbeti seçip devam et.</span>'
          : '<strong>Live Voice Chat</strong><br>Tap the mic or type below for real-time two-way conversation.<br><span class="muted">Tip: pick a previous voice chat above to resume where you left off.</span>'
      }${quickHtml}</div>`;
      return;
    }
    const mdRender = typeof SS.renderMarkdown === 'function' ? SS.renderMarkdown : (s) => esc(s);
    log.innerHTML = voiceState.liveMessages.map((m) => {
      if (m.notifyTask) {
        const n = m.notifyTask;
        const tr = isTr();
        const isQ = n.kind === 'needs_input';
        const isErr = n.kind === 'error';
        const cls = isErr ? 'is-err' : (isQ ? 'is-question' : 'is-done');
        const badgeCls = isErr ? 'blocked' : (isQ ? 'role' : 'done');
        const badgeTxt = isErr
          ? (tr ? '✕ Hata' : '✕ Error')
          : isQ
          ? (tr ? '? Yanıt Bekliyor' : '? Needs Input')
          : (tr ? '✓ Tamamlandı' : '✓ Completed');
        const sumHtml = n.summary ? mdRender(n.summary) : (isQ ? esc(tr ? 'Görev sizden seçim/yanıt bekliyor.' : 'Waiting for your input.') : '');
        const elTxt = n.elapsedSec > 0 ? `<span class="va-activity-time mono">${n.elapsedSec}s</span>` : '';
        const clTxt = n.checklist && n.checklist.total > 0 ? `<span class="badge mono" style="font-size:9px;padding:0 4px">${n.checklist.done}/${n.checklist.total}</span>` : '';
        return (
          `<div class="va-bubble is-assistant is-notify ${cls}">` +
          `<div class="va-notify-head">` +
          `<span class="badge ${badgeCls}">${badgeTxt}</span>` +
          `<span class="badge mono" style="font-size:9.5px;padding:0 5px">${esc(n.projectName || 'General')}</span>` +
          clTxt +
          `<span class="spacer"></span>` +
          elTxt +
          `</div>` +
          `<div class="va-notify-title">${esc(n.title || n.conversationId.slice(0, 8))}</div>` +
          (sumHtml ? `<div class="va-notify-body">${sumHtml}</div>` : '') +
          `<div class="va-notify-foot">` +
          `<button type="button" class="va-watch-link" data-va-watch-conv="${esc(n.conversationId)}">${tr ? 'Sohbeti Aç ↗' : 'Open Chat ↗'}</button>` +
          `</div>` +
          `</div>`
        );
      }
      if (m.confirmPlan) {
        const p = m.confirmPlan;
        const done = Boolean(m.resolved);
        const watchBtn = done && m.conversationId
          ? `<button type="button" class="btn-ghost sm" style="height:22px;padding:0 8px;font-size:10.5px;margin-top:4px;align-self:flex-start" data-va-watch-conv="${esc(m.conversationId)}">${isTr() ? "Workspace'te İzle ↗" : 'Watch in Workspace ↗'}</button>`
          : '';
        return (
          `<div class="va-bubble is-assistant">` +
          `<div class="va-bubble-text">${esc(m.text)}</div>` +
          `<div class="va-inline-confirm">` +
          `<div class="va-confirm-meta">` +
          `<span class="badge mono">${esc(p.projectName || 'General')}</span>` +
          `<span class="badge">${p.action === 'swarm' ? '/swarm' : (isTr() ? 'Yeni Görev' : 'New Task')}</span>` +
          `</div>` +
          `<div class="va-confirm-prompt">${esc(p.prompt)}</div>` +
          (done
            ? `<div class="muted" style="font-size:10.5px">${esc(m.resolvedLabel || '')}</div>${watchBtn}`
            : `<div class="va-confirm-actions">` +
              `<button type="button" class="send-btn" style="height:24px;padding:0 10px;font-size:11px" data-va-confirm-msg="${m.id}">${isTr() ? 'Başlat' : 'Start'}</button>` +
              `<button type="button" class="btn-ghost sm" style="height:24px;font-size:11px" data-va-cancel-msg="${m.id}">${isTr() ? 'İptal' : 'Cancel'}</button>` +
              `</div>`) +
          `</div>` +
          `</div>`
        );
      }
      const cls = m.role === 'user'
        ? `is-user${m.pendingAudio ? ' is-transcribing' : ''}`
        : (m.error ? 'is-assistant is-error' : 'is-assistant');
      const activityHtml = m.role === 'assistant' ? buildActivityHtml(m) : '';
      const dispatchHtml = m.role === 'assistant' ? buildDispatchCardHtml(m) : '';
      const audioBadge = m.role === 'user' && m.audioDuration > 0 && !m.pendingAudio
        ? `<span class="va-audio-badge mono">🎙️ ${Number(m.audioDuration).toFixed(1)}s</span>`
        : '';
      const body = m.role === 'user'
        ? `${audioBadge}${esc(m.text)}`
        : (m.text
            ? mdRender(m.text)
            : (m.streaming ? `<span class="va-typing-dots"><span></span><span></span><span></span></span>` : ''));
      return `<div class="va-bubble ${cls}">${activityHtml}${body ? `<div class="va-bubble-text">${body}</div>` : ''}${dispatchHtml}</div>`;
    }).join('');
    log.scrollTop = log.scrollHeight;
  }

  function appendLiveMsg(msg) {
    const id = ++liveMsgSeq;
    const entry = { id, ...msg };
    voiceState.liveMessages.push(entry);
    if (voiceState.liveMessages.length > 60) {
      voiceState.liveMessages.splice(0, voiceState.liveMessages.length - 60);
    }
    renderLiveChatLog();
    return entry;
  }

  function stopLivePolling() {
    if (livePollTimer) {
      clearInterval(livePollTimer);
      livePollTimer = null;
    }
  }

  async function interruptLiveAssistant({ userPaused = false } = {}) {
    stopTtsQueue();
    stopLivePolling();
    liveRunDone = true;
    if (voiceState.liveRunId) {
      const rid = voiceState.liveRunId;
      voiceState.liveRunId = '';
      try { await callbacks.onStopVoiceRun?.(rid); } catch { /* ignore */ }
    }
    voiceState.livePhase = 'idle';
    if (userPaused) {
      voiceState.userStopped = true;
      stopVoiceListening();
    }
    renderLiveUiState();
  }

  async function resolveInlineConfirm(msgId, accepted) {
    const msg = voiceState.liveMessages.find((m) => m.id === msgId) || voiceState.pendingConfirm?.msg;
    const plan = msg?.confirmPlan || voiceState.pendingConfirm?.plan;
    if (!msg || !plan || msg.resolved) return;
    msg.resolved = true;
    voiceState.pendingConfirm = null;
    if (!accepted) {
      msg.resolvedLabel = isTr() ? 'İptal edildi.' : 'Cancelled.';
      renderLiveChatLog();
      const reply = isTr() ? 'Tamam, iptal ettim.' : 'Okay, cancelled.';
      enqueueAndFinish(reply);
      return;
    }
    msg.resolvedLabel = isTr() ? 'Başlatılıyor…' : 'Starting…';
    renderLiveChatLog();
    try {
      const res = await callbacks.onCreateTask?.({
        projectId: plan.projectId || 'outside-of-project',
        projectName: plan.projectName || 'General',
        title: plan.title || makeTaskTitle(plan.prompt),
        prompt: plan.prompt,
        model: plan.model || ($('composer-model')?.value || '').trim(),
        isSwarm: plan.action === 'swarm',
      });
      if (res?.ok) {
        const rec = {
          conversationId: res.conversationId || '',
          projectName: plan.projectName || 'General',
          title: res.title || plan.title || makeTaskTitle(plan.prompt),
          prompt: plan.prompt,
          at: Date.now(),
        };
        voiceState.history = [rec, ...voiceState.history.filter((x) => !rec.conversationId || x.conversationId !== rec.conversationId)].slice(0, 5);
        saveHistory(voiceState.history);
        msg.conversationId = res.conversationId || '';
        msg.resolvedLabel = isTr() ? `✓ ${plan.projectName} projesinde başlatıldı` : `✓ Started in ${plan.projectName}`;
        renderLiveChatLog();
        callbacks.onVoiceActivitySync?.(res.conversationId || '');
        if (res.conversationId) {
          trackVoiceTask({
            conversationId: res.conversationId,
            title: res.title || plan.title || makeTaskTitle(plan.prompt),
            projectName: plan.projectName || 'General',
            actionType: plan.action === 'swarm' ? 'start_swarm' : 'create_task',
            msgId: msg.id,
          });
        }
        enqueueAndFinish(isTr() ? `${plan.projectName} projesinde görevi başlattım. Bitince buraya bildirim düşecek.` : `Started the task in ${plan.projectName}. I'll notify you here when it finishes.`);
      } else {
        msg.resolvedLabel = res?.error || (isTr() ? 'Başlatılamadı.' : 'Failed to start.');
        renderLiveChatLog();
      }
    } catch (err) {
      msg.resolvedLabel = err?.message || (isTr() ? 'Hata oluştu.' : 'Error occurred.');
      renderLiveChatLog();
    }
  }

  function enqueueAndFinish(replyText) {
    liveRunDone = true;
    const gen = ttsSessionGen;
    if (voiceState.tts && window.speechSynthesis) {
      enqueueTts(replyText, gen);
    } else {
      voiceState.livePhase = 'idle';
      renderLiveUiState();
      scheduleHandsFreeRelisten(600);
    }
  }

  function extractCompletedSentences(buffer) {
    const sentences = [];
    let consumed = 0;
    const re = /[.!?…\n]+(?:\s+|$)/g;
    let m;
    while ((m = re.exec(buffer)) !== null) {
      const end = m.index + m[0].length;
      const seg = buffer.slice(consumed, end).trim();
      if (seg.length >= 12) {
        sentences.push(seg);
        consumed = end;
      }
    }
    return { sentences, consumed };
  }

  async function executeVoiceBridgeAction(botMsg, action) {
    if (!botMsg || !action) return;
    const tr = isTr();
    const active = SS.state?.sessionSnap || null;
    const matchedProj = resolveProjectByName(action.project);
    const fallbackProjId = active?.projectId || SS.state?.sessionProjectFilter || 'outside-of-project';
    const fallbackProjObj = (SS.state?.projects || []).find((p) => p.id === fallbackProjId);
    const projectId = matchedProj?.id || fallbackProjId;
    const projectName = matchedProj?.name || action.project || fallbackProjObj?.name || active?.projectName || 'General';
    const cwd = matchedProj?.workspacePath || fallbackProjObj?.workspacePath || active?.workspacePath || '';
    const model = ($('composer-model')?.value || '').trim();
    const title = action.title || makeTaskTitle(action.prompt || '');

    botMsg.pendingAction = null;
    botMsg.dispatchState = {
      status: 'running',
      action,
      projectName,
      conversationId: '',
      ptyId: '',
      error: '',
    };
    renderLiveChatLog();

    try {
      if (action.type === 'open_pty') {
        if (!callbacks.onOpenPty) {
          throw new Error(tr ? 'agy PTY köprüsü kullanılamıyor.' : 'agy PTY bridge unavailable.');
        }
        const res = await callbacks.onOpenPty({ cwd, prompt: action.prompt || '', model });
        if (res?.ok === false) {
          throw new Error(res?.error || (tr ? 'agy PTY açılamadı.' : 'Failed to open agy PTY.'));
        }
        botMsg.dispatchState = {
          ...botMsg.dispatchState,
          status: 'done',
          ptyId: res?.ptyId || '',
        };
        renderLiveChatLog();
        SS.showToast?.(tr ? 'agy PTY açıldı.' : 'agy PTY opened.', 'ok');
        return;
      }

      if (action.type === 'send_current') {
        let targetId = active?.sessionId || '';
        if (targetId && targetId === voiceState.liveConvId) {
          targetId = '';
        }
        if (!targetId) {
          const fallbackTarget = (SS.state?.sessions || []).find(
            (s) => s && !s.trashed && !s.isPty && s.id !== voiceState.liveConvId && !isVoiceChatSession(s) && (!projectId || projectId === 'outside-of-project' || s.projectId === projectId)
          );
          targetId = fallbackTarget?.id || '';
        }
        if (targetId && callbacks.onSendCurrent) {
          const isSameActive = targetId === active?.sessionId;
          const baselineStepIndex = isSameActive
            ? (SS.state?.sessionAllSteps || []).reduce((mx, s) => Math.max(mx, Number(s?.index || 0)), 0)
            : 0;
          const baselineTotalSteps = isSameActive
            ? Number(active?.stats?.totalSteps || 0)
            : 0;
          const res = await callbacks.onSendCurrent({ prompt: action.prompt, model, targetId });
          if (res?.ok === false) {
            throw new Error(res?.error || (tr ? 'Aktif sohbete gönderilemedi.' : 'Failed to send to active chat.'));
          }
          const finalCid = res?.conversationId || targetId;
          botMsg.dispatchState = {
            ...botMsg.dispatchState,
            status: 'done',
            conversationId: finalCid,
          };
          renderLiveChatLog();
          callbacks.onVoiceActivitySync?.(finalCid);
          trackVoiceTask({
            conversationId: finalCid,
            title: action.title || (isSameActive ? active?.title : '') || makeTaskTitle(action.prompt),
            projectName,
            actionType: 'send_current',
            msgId: botMsg.id,
            baselineStepIndex,
            baselineTotalSteps,
          });
          SS.showToast?.(tr ? 'Aktif sohbete gönderildi ve takibe alındı.' : 'Sent to active chat and tracking.', 'ok');
          return;
        }
        // Fallback to creating a new task when no non-voice target chat exists
      }

      // create_task or start_swarm (or fallback from send_current)
      if (!callbacks.onCreateTask) {
        throw new Error(tr ? 'Görev başlatma köprüsü kullanılamıyor.' : 'Task dispatch bridge unavailable.');
      }
      const res = await callbacks.onCreateTask({
        projectId,
        projectName,
        title,
        prompt: action.prompt,
        model,
        isSwarm: action.type === 'start_swarm',
      });
      if (!res?.ok) {
        throw new Error(res?.error || (tr ? 'Görev başlatılamadı.' : 'Failed to start task.'));
      }
      const rec = {
        conversationId: res.conversationId || '',
        projectName,
        title: res.title || title,
        prompt: action.prompt,
        at: Date.now(),
      };
      voiceState.history = [rec, ...voiceState.history.filter((x) => !rec.conversationId || x.conversationId !== rec.conversationId)].slice(0, 5);
      saveHistory(voiceState.history);
      botMsg.dispatchState = {
        ...botMsg.dispatchState,
        status: 'done',
        conversationId: res.conversationId || '',
      };
      renderLiveChatLog();
      callbacks.onVoiceActivitySync?.(res.conversationId || '');
      if (res.conversationId) {
        trackVoiceTask({
          conversationId: res.conversationId,
          title: res.title || title,
          projectName,
          actionType: action.type === 'start_swarm' ? 'start_swarm' : 'create_task',
          msgId: botMsg.id,
        });
      }
      SS.showToast?.(tr ? `${projectName} projesinde görev başlatıldı ve takibe alındı.` : `Started and tracking task in ${projectName}.`, 'ok');
    } catch (err) {
      botMsg.dispatchState = {
        ...botMsg.dispatchState,
        status: 'error',
        error: err?.message || (tr ? 'Görev gönderilemedi.' : 'Dispatch failed.'),
      };
      renderLiveChatLog();
      SS.showToast?.(botMsg.dispatchState.error, 'error');
    }
  }

  async function sendLiveChatMessage(rawText, { audioId = '', audioDurationSec = 0 } = {}) {
    const text = String(rawText || '').trim();
    const isAudioTurn = Boolean(audioId);
    if (!text && !isAudioTurn) return;
    const folded = foldTr(text);

    // Handle pending inline confirmation via voice ("evet"/"başlat"/"iptal")
    if (!isAudioTurn && voiceState.pendingConfirm) {
      if (/^(?:evet|tamam|baslat|gonder|onayla|yes|ok|start|confirm|run)$/.test(folded)) {
        appendLiveMsg({ role: 'user', text });
        await resolveInlineConfirm(voiceState.pendingConfirm.msg.id, true);
        return;
      }
      if (/^(?:hayir|iptal|vazgec|no|cancel|stop)$/.test(folded)) {
        appendLiveMsg({ role: 'user', text });
        await resolveInlineConfirm(voiceState.pendingConfirm.msg.id, false);
        return;
      }
    }

    // Stop phrases
    if (!isAudioTurn && /^(?:dur|sus|stop|bekle|pause)$/.test(folded)) {
      await interruptLiveAssistant({ userPaused: true });
      appendLiveMsg({ role: 'assistant', text: isTr() ? 'Tamam, sustum. Konuşmak için mikrofona dokun.' : 'Paused. Tap the mic to resume.' });
      return;
    }
    if (!isAudioTurn && /^(?:kapat|gorusuruz|bye|goodbye|cikis)$/.test(folded)) {
      await interruptLiveAssistant({ userPaused: true });
      closeVoicePanel();
      return;
    }

    // Stop any previous speech/run before starting new turn
    await interruptLiveAssistant({ userPaused: false });
    voiceState.userStopped = false;
    const durLabel = audioDurationSec > 0 ? Number(audioDurationSec).toFixed(1) : '0.0';
    const userMsg = isAudioTurn
      ? appendLiveMsg({
          role: 'user',
          text: isTr() ? `🎙️ Ses kaydı (${durLabel}s) dinleniyor…` : `🎙️ Listening to audio (${durLabel}s)…`,
          pendingAudio: true,
          audioDuration: audioDurationSec,
        })
      : appendLiveMsg({ role: 'user', text });
    const inp = $('va-live-input');
    if (inp) inp.value = '';
    const interimEl = $('va-live-interim');
    if (interimEl) { interimEl.innerHTML = ''; interimEl.classList.add('hidden'); }

    // Instant deterministic shortcut for opening agy PTY (also tolerates STT typo "PTT")
    const ptyFolded = folded.replace(/[.!?]+$/g, '').trim();
    if (!isAudioTurn && /^(?:agy\s*(?:pty|ptt|terminal)(?:'?(?:yi|yu|i|u|ni))?\s*(?:ac|baslat)|(?:open|start)\s*(?:agy\s*)?(?:pty|terminal))$/.test(ptyFolded)) {
      const cwd = voiceState.liveCwd || SS.state?.sessionSnap?.workspacePath || '';
      if (callbacks.onOpenPty) {
        const res = await callbacks.onOpenPty({ cwd, prompt: '' });
        const reply = res?.ok === false
          ? (res?.error || (isTr() ? 'agy PTY açılamadı.' : 'Could not open agy PTY.'))
          : (isTr() ? 'agy PTY terminalini açtım.' : 'Opened the agy PTY terminal.');
        appendLiveMsg({ role: 'assistant', error: res?.ok === false, text: reply });
        enqueueAndFinish(reply);
      } else {
        const reply = isTr() ? 'agy PTY köprüsü aktif değil.' : 'agy PTY bridge is unavailable.';
        appendLiveMsg({ role: 'assistant', error: true, text: reply });
      }
      return;
    }

    // Instant deterministic shortcut for tracking the currently open Workspace task
    if (!isAudioTurn && /^(?:bu\s+)?(?:gorevi|isi|sohbeti)\s+takip\s+et$|^track\s+(?:this\s+)?(?:task|chat|conversation)$/.test(ptyFolded)) {
      const activeSess = SS.state?.sessionSnap;
      if (activeSess?.sessionId) {
        const baselineStepIndex = (SS.state?.sessionAllSteps || []).reduce((mx, s) => Math.max(mx, Number(s?.index || 0)), 0);
        trackVoiceTask({
          conversationId: activeSess.sessionId,
          title: activeSess.title || activeSess.sessionId.slice(0, 8),
          projectName: activeSess.projectName || 'General',
          actionType: 'manual',
          baselineStepIndex,
          baselineTotalSteps: Number(activeSess.stats?.totalSteps || 0),
        });
        const reply = isTr()
          ? `${activeSess.title || 'Bu görev'} takibe alındı. Bittiğinde, soru sorduğunda veya hata oluştuğunda buraya bildirim düşecek.`
          : `Now tracking ${activeSess.title || 'this task'}. I'll notify you here when it finishes, asks a question, or errors.`;
        appendLiveMsg({ role: 'assistant', text: reply });
        enqueueAndFinish(reply);
      } else {
        const reply = isTr() ? 'Takip edilecek açık bir görev sohbeti seçili değil.' : 'No open conversation selected to track.';
        appendLiveMsg({ role: 'assistant', error: true, text: reply });
      }
      return;
    }

    // Check quick deterministic UI/status commands & explicit task creation
    const parsed = parseVoiceCommand(text, {
      projects: SS.state?.projects || [],
      models: typeof SS.getLoadedModels === 'function' ? SS.getLoadedModels() : [],
      currentProjectId: SS.state?.sessionSnap?.projectId || SS.state?.sessionProjectFilter || '',
      currentSession: SS.state?.sessionSnap || null,
      defaultMode: 'chat',
    });

    if (parsed.action === 'ui_view_mode') {
      callbacks.onSetViewMode?.(parsed.uiArg);
      const reply = parsed.uiArg === 'simple'
        ? (isTr() ? 'Basit görünüme geçtim.' : 'Switched to Simple view.')
        : (isTr() ? 'Detaylı görünüme geçtim.' : 'Switched to Detailed view.');
      appendLiveMsg({ role: 'assistant', text: reply });
      enqueueAndFinish(reply);
      return;
    }
    if (parsed.action === 'ui_theme') {
      callbacks.onSetTheme?.(parsed.uiArg);
      const reply = isTr() ? 'Görünümü güncelledim.' : 'Theme updated.';
      appendLiveMsg({ role: 'assistant', text: reply });
      enqueueAndFinish(reply);
      return;
    }
    if (parsed.action === 'status_report') {
      const reply = callbacks.onGetStatusSummary?.(voiceState.lang) || (isTr() ? 'Durum bilgisi alınamadı.' : 'Status unavailable.');
      appendLiveMsg({ role: 'assistant', text: reply });
      enqueueAndFinish(reply);
      return;
    }

    const explicitTaskRe = /(?:yeni\s+(?:bir\s+)?(?:is|gorev|sohbet)|is\s+(?:ekle|baslat|ac|ver)|gorev\s+(?:ekle|olustur|baslat|ac|ver)|swarm\s+(?:baslat|ac|olustur)|(?:new|add|create|start|launch)\s+(?:a\s+)?(?:new\s+)?(?:task|chat|swarm))/i;
    if (!isAudioTurn && (parsed.action === 'new_task' || parsed.action === 'swarm') && explicitTaskRe.test(folded)) {
      const confirmText = isTr()
        ? `${parsed.projectName || 'General'} projesinde bu görevi başlatayım mı? "Evet" veya "İptal" diyebilirsin.`
        : `Should I start this task in ${parsed.projectName || 'General'}? Say "yes" or "cancel".`;
      const msgObj = appendLiveMsg({ role: 'assistant', text: confirmText, confirmPlan: parsed, resolved: false });
      voiceState.pendingConfirm = { msg: msgObj, plan: parsed };
      enqueueAndFinish(confirmText);
      return;
    }

    // Real-time two-way AI conversation turn via /api/voice/chat
    if (!callbacks.onVoiceChatTurn || !callbacks.onPollVoiceRun) {
      appendLiveMsg({ role: 'assistant', error: true, text: isTr() ? 'Canlı sesli sohbet yalnızca Rust Web uygulamasında aktif.' : 'Live voice chat requires the Rust standalone backend.' });
      return;
    }

    const botMsg = appendLiveMsg({
      role: 'assistant',
      text: '',
      streaming: true,
      startedAt: Date.now(),
      elapsedSec: 0,
      conversationId: voiceState.liveConvId || '',
      activeTool: '',
      toolsUsed: [],
      diskTrace: null,
      runError: '',
    });
    voiceState.livePhase = 'thinking';
    liveRunDone = false;
    spokenOffset = 0;
    const myGen = ++ttsSessionGen;
    let lastSyncAt = 0;
    renderLiveUiState();

    try {
      const active = SS.state?.sessionSnap;
      const recentChat = (SS.state?.sessionAllSteps || [])
        .filter((s) => (s.category === 'user' || s.category === 'model') && s.text)
        .slice(-3)
        .map((s) => `${s.category === 'user' ? 'User' : 'Assistant'}: ${String(s.text).slice(0, 620)}`)
        .join('\n\n')
        .slice(0, 2000);
      const availableProjects = (SS.state?.projects || [])
        .map((p) => String(p?.name || '').trim())
        .filter((n) => n && n.toLowerCase() !== 'general')
        .slice(0, 25);
      const startRes = await callbacks.onVoiceChatTurn({
        message: text,
        audioId,
        audioDurationSec,
        conversationId: voiceState.liveConvId || '',
        cwd: voiceState.liveCwd || (voiceState.liveConvId ? '' : (active?.workspacePath || '')),
        model: voiceState.liveModel || 'flash',
        mode: voiceState.liveExecMode || 'auto',
        lang: voiceState.lang,
        projectName: active?.projectName || '',
        contextTitle: active?.title || '',
        activeChatTitle: active?.title || '',
        activeChatProject: active?.projectName || '',
        availableProjects,
        bridgeConnected: Boolean(SS.state?.runtimeInfo?.lsConnected || SS.state?.runtimeInfo?.bridgeConnected),
        agyPtyAvailable: Boolean(SS.state?.runtimeInfo?.agyPty),
        trackedTasks: getTrackedTasksForPrompt(),
        contextSnippet: recentChat,
      });
      const runId = startRes?.run?.runId || '';
      if (!runId) {
        throw new Error(startRes?.error || (isTr() ? 'Sesli yanıt başlatılamadı.' : 'Failed to start voice reply.'));
      }
      voiceState.liveRunId = runId;

      livePollTimer = setInterval(async () => {
        if (myGen !== ttsSessionGen || voiceState.liveRunId !== runId) {
          stopLivePolling();
          return;
        }
        try {
          const poll = await callbacks.onPollVoiceRun(runId);
          const run = poll?.run;
          if (!run) return;
          if (run.conversationId && !voiceState.liveConvId) {
            setLiveConvId(run.conversationId);
            refreshVoiceSessionsSelect();
          }
          botMsg.conversationId = run.conversationId || voiceState.liveConvId || '';
          botMsg.activeTool = run.activeTool || '';
          botMsg.toolsUsed = Array.isArray(run.toolsUsed) ? run.toolsUsed : [];
          botMsg.diskTrace = run.diskTrace || null;
          botMsg.runError = run.error || '';
          botMsg.elapsedSec = run.durationSec || Math.max(0, (Date.now() - botMsg.startedAt) / 1000);

          const nowTs = Date.now();
          if (botMsg.conversationId && nowTs - lastSyncAt >= 2000) {
            lastSyncAt = nowTs;
            callbacks.onVoiceActivitySync?.(botMsg.conversationId);
          }

          const fullText = String(run.text || '');
          const parsedAct = splitVoiceTags(fullText);
          if (parsedAct.heardText && userMsg?.pendingAudio) {
            userMsg.text = parsedAct.heardText;
            userMsg.pendingAudio = false;
          }
          const visibleText = parsedAct.visibleText;
          if (visibleText) {
            botMsg.text = visibleText;
            const unsp = visibleText.slice(spokenOffset);
            const { sentences, consumed } = extractCompletedSentences(unsp);
            if (sentences.length) {
              spokenOffset += consumed;
              for (const s of sentences) enqueueTts(s, myGen);
            }
          }
          renderLiveChatLog();
          renderLiveUiState();

          if (run.done) {
            stopLivePolling();
            voiceState.liveRunId = '';
            botMsg.streaming = false;
            botMsg.elapsedSec = run.durationSec || botMsg.elapsedSec;
            liveRunDone = true;
            if (userMsg?.pendingAudio) {
              userMsg.text = parsedAct.heardText || (isTr() ? `🎙️ Sesli mesaj (${durLabel}s)` : `🎙️ Voice message (${durLabel}s)`);
              userMsg.pendingAudio = false;
            }
            if (botMsg.conversationId) callbacks.onVoiceActivitySync?.(botMsg.conversationId);

            if (parsedAct.action) {
              const act = parsedAct.action;
              if (!visibleText.trim()) {
                botMsg.text = isTr()
                  ? (voiceState.liveExecMode === 'plan'
                      ? `${act.project || 'General'} için aksiyon hazır. Başlatayım mı?`
                      : `${act.project || 'General'} için aksiyonu gönderiyorum.`)
                  : (voiceState.liveExecMode === 'plan'
                      ? `Action ready for ${act.project || 'General'}. Should I start it?`
                      : `Dispatching action for ${act.project || 'General'}.`);
              } else {
                botMsg.text = visibleText;
              }
              if (voiceState.liveExecMode === 'plan') {
                botMsg.pendingAction = act;
                renderLiveChatLog();
              } else {
                renderLiveChatLog();
                executeVoiceBridgeAction(botMsg, act);
              }
              const tail = botMsg.text.slice(spokenOffset).trim();
              spokenOffset = botMsg.text.length;
              if (tail && voiceState.tts && window.speechSynthesis) {
                enqueueTts(tail, myGen);
              } else if (!ttsSpeaking && !ttsQueue.length) {
                voiceState.livePhase = 'idle';
                renderLiveUiState();
                scheduleHandsFreeRelisten(voiceState.tts ? 900 : 600);
              }
              return;
            }

            if (!visibleText.trim()) {
              const diskErrs = Array.isArray(botMsg.diskTrace?.errors) ? botMsg.diskTrace.errors : [];
              const firstErr = run.error || diskErrs[0] || '';
              const didTools = Boolean(botMsg.diskTrace?.steps?.length || botMsg.toolsUsed.length);
              if (firstErr) {
                const isPermErr = /permission check failed|user denied permission/i.test(firstErr);
                botMsg.error = true;
                botMsg.text = isPermErr
                  ? (isTr()
                      ? "Terminal komutu canlı sesli sohbette güvenlik izni gerektiriyor; dosya okuma ve düzenleme doğrudan çalışır. Komut çalıştırmak için yukarıdan 'agy PTY'de Aç' ile devam edebilirsin."
                      : "Terminal commands require interactive permission outside headless voice chat; file reads and edits work directly. Click 'Open in agy PTY' above to run commands.")
                  : (isTr()
                      ? 'İşlem araç hatası nedeniyle tamamlanamadı.'
                      : 'Action could not complete due to a tool error.');
                renderLiveChatLog();
                enqueueTts(
                  isPermErr
                    ? (isTr()
                        ? 'Terminal komutu izin gerektiriyor. İstersen agy PTY içinde açıp onaylayabilirsin.'
                        : 'That terminal command needs permission. You can open it in agy PTY to approve.')
                    : (isTr()
                        ? 'Bir araç hatası nedeniyle işlem tamamlanamadı. Detayı sohbet balonunda görebilirsin.'
                        : 'A tool error prevented completion. Check the chat bubble for details.'),
                  myGen
                );
                if (!voiceState.tts || !window.speechSynthesis) {
                  voiceState.livePhase = 'idle';
                  renderLiveUiState();
                }
                return;
              }
              if (didTools) {
                botMsg.text = isTr() ? '✓ İşlem tamamlandı.' : '✓ Completed.';
                renderLiveChatLog();
                enqueueTts(isTr() ? 'İşlem tamamlandı.' : 'Completed.', myGen);
                if (!voiceState.tts || !window.speechSynthesis) {
                  voiceState.livePhase = 'idle';
                  renderLiveUiState();
                  scheduleHandsFreeRelisten(600);
                }
                return;
              }
              botMsg.error = true;
              botMsg.text = isTr() ? 'Asistan metin yanıtı döndürmedi.' : 'No text response returned.';
              renderLiveChatLog();
              voiceState.livePhase = 'idle';
              renderLiveUiState();
              return;
            }
            const tail = visibleText.slice(spokenOffset).trim();
            spokenOffset = visibleText.length;
            renderLiveChatLog();
            if (tail && voiceState.tts && window.speechSynthesis) {
              enqueueTts(tail, myGen);
            } else if (!ttsSpeaking && !ttsQueue.length) {
              voiceState.livePhase = 'idle';
              renderLiveUiState();
              scheduleHandsFreeRelisten(voiceState.tts ? 900 : 600);
            }
          }
        } catch {
          // Keep polling transiently unless cancelled.
        }
      }, 200);
    } catch (err) {
      stopLivePolling();
      liveRunDone = true;
      voiceState.liveRunId = '';
      botMsg.streaming = false;
      botMsg.error = true;
      botMsg.text = err?.message || (isTr() ? 'Bağlantı hatası.' : 'Connection error.');
      voiceState.livePhase = 'idle';
      renderLiveChatLog();
      renderLiveUiState();
    }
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
    const isHd = voiceState.vaMode === 'live' && voiceState.sttMode === 'gemini' && Boolean(callbacks.onUploadVoiceAudio);
    const supported = isHd ? Boolean(navigator.mediaDevices?.getUserMedia) : Boolean(getSpeechCtor());
    if (supported) {
      note.classList.add('hidden');
      return;
    }
    note.classList.remove('hidden');
    note.textContent = isHd
      ? (isTr()
          ? 'Mikrofon erişimi bu çerçevede kapalı — HTTPS veya http://127.0.0.1:4789 üzerinden Chrome/Edge’de HD Ses kullanabilir veya aşağıya yazabilirsin.'
          : 'Microphone access is unavailable here — open HTTPS or http://127.0.0.1:4789 in Chrome/Edge for HD Audio, or type below.')
      : (isTr()
          ? 'Mikrofon API’si bu çerçevede kapalı — https:// veya http://127.0.0.1:4789 üzerinden Chrome/Edge’de sesli konuşabilir veya aşağıya yazarak akıllı görev yönlendirmesini kullanabilirsin.'
          : 'SpeechRecognition is unavailable in this frame — open HTTPS or http://127.0.0.1:4789 in Chrome/Edge for voice input, or type a command below.');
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
    refreshVoiceSessionsSelect();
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
      autoBtn.classList.toggle('hidden', voiceState.vaMode === 'live');
    }
    const sttBtn = $('va-stt-mode-btn');
    if (sttBtn) {
      const isHd = voiceState.sttMode === 'gemini';
      sttBtn.classList.toggle('active', isHd);
      sttBtn.classList.toggle('hidden', voiceState.vaMode !== 'live');
      sttBtn.textContent = isHd ? 'HD Ses' : 'Web STT';
      sttBtn.title = isHd
        ? (isTr() ? 'HD Ses aktif: sesi doğrudan Gemini dinler (tıkla → Web STT)' : 'HD Audio active: Gemini listens directly (click → Web STT)')
        : (isTr() ? 'Tarayıcı STT aktif (tıkla → HD Ses)' : 'Browser STT active (click → HD Audio)');
    }
    const hfBtn = $('va-handsfree-btn');
    if (hfBtn) {
      hfBtn.classList.toggle('active', voiceState.handsFree);
      hfBtn.classList.toggle('hidden', voiceState.vaMode !== 'live');
      hfBtn.textContent = isTr() ? 'Karşılıklı' : 'Hands-free';
    }
    const isLive = voiceState.vaMode === 'live';
    $('va-tab-live')?.classList.toggle('active', isLive);
    $('va-tab-live')?.setAttribute('aria-selected', String(isLive));
    $('va-tab-task')?.classList.toggle('active', !isLive);
    $('va-tab-task')?.setAttribute('aria-selected', String(!isLive));
    $('va-live-pane')?.classList.toggle('hidden', !isLive);
    $('va-task-pane')?.classList.toggle('hidden', isLive);

    const speedSel = $('va-speed-select');
    if (speedSel && speedSel.value !== voiceState.liveModel) {
      speedSel.value = voiceState.liveModel;
    }
    const modeSel = $('va-exec-mode-select');
    if (modeSel && modeSel.value !== voiceState.liveExecMode) {
      modeSel.value = voiceState.liveExecMode;
    }
    const liveInp = $('va-live-input');
    if (liveInp) {
      liveInp.placeholder = isTr() ? 'Konuş veya mesaj yaz…' : 'Speak or type a message…';
    }
    const liveSend = $('va-live-send');
    if (liveSend) liveSend.textContent = isTr() ? 'Gönder' : 'Send';
    const liveReset = $('va-live-reset-btn');
    if (liveReset) liveReset.textContent = isTr() ? 'Yeni' : 'New';
    const liveStop = $('va-live-stop-btn');
    if (liveStop) liveStop.textContent = isTr() ? 'Durdur' : 'Stop';

    const ta = $('va-transcript');
    if (ta) {
      ta.placeholder = isTr()
        ? 'Konuş veya komut yaz… örn: "ERP projesinde yeni görev aç: login hatasını düzelt"'
        : 'Speak or type a command… e.g. "Add task in ERP: fix login error"';
    }
    renderCompatNote();
    renderTrackedStrip();
    renderLiveChatLog();
    renderLiveUiState();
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
        const active = SS.state?.sessionSnap;
        const targetId = active?.sessionId || SS.state?.selectedSessionId || '';
        const baselineStepIndex = (SS.state?.sessionAllSteps || []).reduce((mx, s) => Math.max(mx, Number(s?.index || 0)), 0);
        const baselineTotalSteps = Number(active?.stats?.totalSteps || 0);
        const res = await callbacks.onSendCurrent?.({ prompt: p.prompt, model });
        if (res?.ok !== false) {
          const finalCid = res?.conversationId || targetId;
          if (finalCid) {
            trackVoiceTask({
              conversationId: finalCid,
              title: active?.title || makeTaskTitle(p.prompt),
              projectName: active?.projectName || projectName,
              actionType: 'send_current',
              baselineStepIndex,
              baselineTotalSteps,
            });
          }
          const msg = isTr() ? 'Mesaj aktif sohbete gönderildi ve takibe alındı.' : 'Message sent and tracking active chat.';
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
        if (res.conversationId) {
          trackVoiceTask({
            conversationId: res.conversationId,
            title: res.title || p.title || makeTaskTitle(p.prompt),
            projectName,
            actionType: action === 'swarm' ? 'start_swarm' : 'create_task',
          });
        }
        const msg = isTr()
          ? `${projectName} projesinde görev başlatıldı ve takibe alındı.`
          : `Started and tracking task in ${projectName}.`;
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

  function cleanupHdRec(rec) {
    if (!rec) return;
    if (rec.uiTimer) {
      clearInterval(rec.uiTimer);
      rec.uiTimer = null;
    }
    try { rec.proc?.disconnect(); } catch { /* ignore */ }
    try { rec.src?.disconnect(); } catch { /* ignore */ }
    try { rec.stream?.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    try { rec.ctx?.close(); } catch { /* ignore */ }
  }

  function stopHdAudioRecording({ discard = true } = {}) {
    const rec = hdRec;
    if (!rec) return;
    if (discard) {
      rec.done = true;
      hdRec = null;
      cleanupHdRec(rec);
      const il = $('va-live-interim');
      if (il) { il.innerHTML = ''; il.classList.add('hidden'); }
      voiceState.listening = false;
      commitListeningNow = null;
      activeSpokenBuffer = '';
      renderLiveUiState();
    } else if (typeof rec.finalize === 'function') {
      rec.finalize(false);
    }
  }

  async function startHdAudioRecording() {
    if (isInsecureRemoteHttp()) {
      renderCompatNote();
      SS.showToast?.(
        isTr()
          ? `Mikrofon için HTTPS adresine geçin: https://${location.host}`
          : `Switch to HTTPS for microphone: https://${location.host}`,
        'error'
      );
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      if (getSpeechCtor()) {
        voiceState.sttMode = 'browser';
        updateControlsUi();
        startVoiceListening();
      } else {
        renderCompatNote();
        $('va-live-input')?.focus();
      }
      return;
    }
    if (ttsSpeaking || !liveRunDone) {
      await interruptLiveAssistant({ userPaused: false });
    }
    try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
    voiceState.userStopped = false;
    stopVoiceListening({ discard: true });

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
    } catch {
      SS.showToast?.(isTr() ? 'Mikrofon izni reddedildi.' : 'Microphone permission denied.', 'error');
      setStatusText(isTr() ? 'Mikrofon izni reddedildi' : 'Microphone permission denied');
      return;
    }

    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) {
      stream.getTracks().forEach((t) => t.stop());
      SS.showToast?.('AudioContext unavailable.', 'error');
      return;
    }

    const ctx = new AC();
    if (ctx.state === 'suspended') {
      try { await ctx.resume(); } catch { /* ignore */ }
    }
    const src = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    const rec = {
      stream,
      ctx,
      src,
      proc,
      chunks: [],
      sampleRate: ctx.sampleRate || 48000,
      startedAt: Date.now(),
      speechStartAt: 0,
      lastVoiceAt: 0,
      heardSpeech: false,
      noiseFloor: 0.006,
      noiseSum: 0,
      noiseCount: 0,
      uiTimer: null,
      done: false,
      finalize: null,
    };
    hdRec = rec;
    voiceState.listening = true;
    activeSpokenBuffer = '__hd__';
    renderLiveUiState();

    const finalize = async (discard = false) => {
      if (rec.done) return;
      rec.done = true;
      hdRec = null;
      commitListeningNow = null;
      activeSpokenBuffer = '';
      cleanupHdRec(rec);
      voiceState.listening = false;
      renderLiveUiState();
      const il = $('va-live-interim');
      if (discard || !rec.heardSpeech) {
        if (il) { il.innerHTML = ''; il.classList.add('hidden'); }
        setStatusText(discard ? (isTr() ? 'Durduruldu' : 'Stopped') : (isTr() ? 'Ses algılanmadı' : 'No speech detected'));
        return;
      }

      // Trim leading/trailing silence (250ms pre-roll & post-roll)
      const sr = rec.sampleRate;
      const chunkSec = 4096 / sr;
      const startSec = Math.max(0, (rec.speechStartAt - rec.startedAt) / 1000 - 0.25);
      const endSec = ((rec.lastVoiceAt - rec.startedAt) / 1000) + 0.25;
      const iStart = Math.max(0, Math.floor(startSec / chunkSec));
      const iEnd = Math.min(rec.chunks.length, Math.ceil(endSec / chunkSec) + 1);
      const trimmed = rec.chunks.slice(iStart, Math.max(iStart + 1, iEnd));
      const totalSamples = trimmed.reduce((acc, c) => acc + c.length, 0);
      const durSec = totalSamples / sr;
      if (durSec < 0.25) {
        if (il) { il.innerHTML = ''; il.classList.add('hidden'); }
        setStatusText(isTr() ? 'Ses çok kısaydı' : 'Audio too short');
        return;
      }

      if (il) {
        il.innerHTML = esc(isTr() ? `🎙️ Ses gönderiliyor (${durSec.toFixed(1)}s)…` : `🎙️ Uploading audio (${durSec.toFixed(1)}s)…`);
        il.classList.remove('hidden');
      }
      try {
        const wavBytes = encodeWav16k(trimmed, sr);
        const blob = new Blob([wavBytes], { type: 'audio/wav' });
        const up = await callbacks.onUploadVoiceAudio(blob);
        if (il) { il.innerHTML = ''; il.classList.add('hidden'); }
        await sendLiveChatMessage('', { audioId: up.audioId, audioDurationSec: durSec });
      } catch (err) {
        if (il) { il.innerHTML = ''; il.classList.add('hidden'); }
        SS.showToast?.(err?.message || (isTr() ? 'Ses yüklenemedi.' : 'Audio upload failed.'), 'error');
      }
    };

    rec.finalize = finalize;
    commitListeningNow = () => finalize(false);

    proc.onaudioprocess = (ev) => {
      if (rec.done) return;
      const data = ev.inputBuffer.getChannelData(0);
      const copy = new Float32Array(data.length);
      copy.set(data);
      rec.chunks.push(copy);

      let sumSq = 0;
      for (let i = 0; i < data.length; i++) sumSq += data[i] * data[i];
      const rms = Math.sqrt(sumSq / Math.max(1, data.length));
      const now = Date.now();
      const elapsed = now - rec.startedAt;

      if (elapsed <= 350 && !rec.heardSpeech) {
        rec.noiseSum += rms;
        rec.noiseCount += 1;
        const avg = rec.noiseSum / rec.noiseCount;
        rec.noiseFloor = Math.min(0.04, Math.max(0.004, avg));
      }
      const threshold = Math.max(0.015, rec.noiseFloor * 2.5);
      if (rms >= threshold) {
        if (!rec.heardSpeech) {
          rec.heardSpeech = true;
          rec.speechStartAt = now;
        }
        rec.lastVoiceAt = now;
      }

      if (rec.heardSpeech && now - rec.lastVoiceAt >= 1850 && now - rec.speechStartAt >= 300) {
        finalize(false);
      } else if (elapsed >= 60000) {
        finalize(false);
      } else if (!rec.heardSpeech && elapsed >= 10000) {
        finalize(true);
      }
    };

    src.connect(proc);
    proc.connect(ctx.destination);

    rec.uiTimer = setInterval(() => {
      if (rec.done) return;
      const il = $('va-live-interim');
      if (!il) return;
      if (!rec.heardSpeech) {
        il.innerHTML = esc(isTr() ? '🎙️ HD Dinliyor… (konuşmaya başla)' : '🎙️ HD Listening… (start speaking)');
      } else {
        const s = Math.max(0, (Date.now() - rec.speechStartAt) / 1000).toFixed(1);
        il.innerHTML = `${esc(isTr() ? `🎙️ HD Kayıt · ${s}s` : `🎙️ HD Recording · ${s}s`)}<span class="va-interim-hint">${esc(isTr() ? ' • durunca gönderilir (veya mikrofona bas)' : ' • sends after pause (or tap mic)')}</span>`;
      }
      il.classList.remove('hidden');
    }, 150);
  }

  function stopVoiceListening({ discard = true } = {}) {
    clearSilenceTimer();
    commitListeningNow = null;
    if (hdRec) {
      stopHdAudioRecording({ discard });
      return;
    }
    if (discard) activeSpokenBuffer = '';
    if (recognition) {
      try { recognition.onend = null; recognition.stop(); } catch { /* ignore */ }
      recognition = null;
    }
    voiceState.listening = false;
    stopMicMeter();
    syncTopButtons();
  }

  function startVoiceListening() {
    if (voiceState.vaMode === 'live' && voiceState.sttMode === 'gemini' && callbacks.onUploadVoiceAudio) {
      startHdAudioRecording();
      return;
    }
    cancelCountdown();
    clearRelistenTimer();
    clearSilenceTimer();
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
      (voiceState.vaMode === 'live' ? $('va-live-input') : $('va-transcript'))?.focus();
      return;
    }
    // Barge-in: interrupt AI speech/stream immediately when user starts listening in live mode
    if (voiceState.vaMode === 'live' && (ttsSpeaking || !liveRunDone)) {
      interruptLiveAssistant({ userPaused: false });
    }
    try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
    voiceState.userStopped = false;
    stopVoiceListening({ discard: true });
    const isLiveMode = voiceState.vaMode === 'live';
    const prefixDraft = !isLiveMode ? voiceState.transcript.trim() : '';

    let committedPrefix = '';
    let finalAccum = '';
    let lastHeard = '';
    let lastSpeechAt = 0;
    let autoRestartCount = 0;
    let doneHandled = false;
    let discardOnStop = false;

    const finalizeUtterance = ({ discard = false } = {}) => {
      if (doneHandled) return;
      doneHandled = true;
      clearSilenceTimer();
      commitListeningNow = null;
      const rawFinal = [committedPrefix, finalAccum].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim() || lastHeard;
      activeSpokenBuffer = '';
      if (recognition) {
        try { recognition.onend = null; recognition.stop(); } catch { /* ignore */ }
        recognition = null;
      }
      voiceState.listening = false;
      stopMicMeter();
      renderLiveUiState();
      if (isLiveMode) {
        const il = $('va-live-interim');
        if (il) { il.innerHTML = ''; il.classList.add('hidden'); }
      }
      if (discard) {
        setStatusText(isTr() ? 'Durduruldu' : 'Stopped');
        return;
      }
      const spokenFinal = normalizeVoiceStt(rawFinal);
      if (isLiveMode) {
        if (spokenFinal) {
          sendLiveChatMessage(spokenFinal);
        } else {
          setStatusText(isTr() ? 'Ses algılanmadı' : 'No speech detected');
        }
        return;
      }
      if (spokenFinal) {
        voiceState.transcript = spokenFinal;
        const ta = $('va-transcript');
        if (ta) ta.value = spokenFinal;
        setStatusText(isTr() ? 'Plan hazır — kontrol et veya başlat' : 'Plan ready — review or run');
        parseAndRender({ fromFinalSpeech: true });
      } else {
        setStatusText(isTr() ? 'Ses algılanmadı' : 'No speech detected');
      }
    };

    commitListeningNow = () => finalizeUtterance({ discard: false });

    const attachRecHandlers = (rec) => {
      rec.onresult = (event) => {
        if (doneHandled) return;
        const projects = SS.state?.projects || [];
        let turnFinal = '';
        let turnInterim = '';
        for (let i = 0; i < event.results.length; i++) {
          const res = event.results[i];
          if (!res) continue;
          if (res.isFinal) {
            const best = pickBestSpeechAlternative(res, projects);
            if (best) turnFinal += `${best} `;
          } else {
            const txt = res[0]?.transcript || '';
            if (txt) turnInterim += `${txt} `;
          }
        }
        finalAccum = turnFinal.replace(/\s+/g, ' ').trim();
        const interimClean = turnInterim.replace(/\s+/g, ' ').trim();
        const spoken = [committedPrefix, finalAccum, interimClean].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
        lastHeard = spoken;
        activeSpokenBuffer = spoken;
        lastSpeechAt = Date.now();

        if (isLiveMode) {
          const il = $('va-live-interim');
          if (il) {
            if (spoken) {
              const hint = isTr() ? ' • durunca gönderilir' : ' • sends after pause';
              il.innerHTML = `${esc(spoken)}<span class="va-interim-hint">${esc(hint)}</span>`;
              il.classList.remove('hidden');
            } else {
              il.innerHTML = '';
              il.classList.add('hidden');
            }
          }
        } else {
          const spokenFolded = foldTr(spoken);
          // Voice confirmation/cancel shortcut when a draft already exists
          if (prefixDraft && !interimClean && /^(?:gonder|baslat|onayla|send|confirm|run)$/.test(spokenFolded)) {
            voiceState.transcript = prefixDraft;
            clearSilenceTimer();
            stopVoiceListening({ discard: true });
            doneHandled = true;
            executeCurrentPlan();
            return;
          }
          if (prefixDraft && !interimClean && /^(?:iptal|vazgec|cancel|temizle)$/.test(spokenFolded)) {
            clearSilenceTimer();
            stopVoiceListening({ discard: true });
            doneHandled = true;
            clearDraft();
            return;
          }
          voiceState.transcript = spoken;
          const ta = $('va-transcript');
          if (ta) ta.value = spoken;
          parseAndRender({ fromFinalSpeech: false });
        }

        clearSilenceTimer();
        if (spoken) {
          const waitMs = computeSilenceDelayMs(spoken, Boolean(interimClean));
          silenceTimer = setTimeout(() => {
            silenceTimer = null;
            finalizeUtterance({ discard: false });
          }, waitMs);
        }
      };

      rec.onerror = (ev) => {
        const code = ev?.error || '';
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          voiceState.userStopped = true;
          discardOnStop = true;
          setStatusText(isTr() ? 'Mikrofon izni reddedildi' : 'Microphone permission denied');
          SS.showToast?.(isTr() ? 'Mikrofon izni reddedildi.' : 'Microphone permission denied.', 'error');
          finalizeUtterance({ discard: true });
        } else if (code !== 'no-speech' && code !== 'aborted') {
          setStatusText(isTr() ? `Hata: ${code}` : `Error: ${code}`);
        }
      };

      rec.onend = () => {
        if (doneHandled) return;
        if (discardOnStop || voiceState.userStopped) {
          finalizeUtterance({ discard: true });
          return;
        }
        // Seamless auto-restart if browser closes continuous session mid-sentence
        if (activeSpokenBuffer && Date.now() - lastSpeechAt < 2200 && autoRestartCount < 5) {
          committedPrefix = activeSpokenBuffer;
          finalAccum = '';
          autoRestartCount += 1;
          try {
            const nextRec = new Ctor();
            nextRec.lang = voiceState.lang;
            nextRec.interimResults = true;
            nextRec.continuous = true;
            nextRec.maxAlternatives = 3;
            recognition = nextRec;
            attachRecHandlers(nextRec);
            nextRec.start();
            return;
          } catch {
            // Fall through to finalize with captured speech
          }
        }
        finalizeUtterance({ discard: false });
      };
    };

    const rec = new Ctor();
    rec.lang = voiceState.lang;
    rec.interimResults = true;
    rec.continuous = true;
    rec.maxAlternatives = 3;
    recognition = rec;
    voiceState.listening = true;
    renderLiveUiState();
    setStatusText(isTr() ? 'Dinliyorum…' : 'Listening…');
    startMicMeter();
    attachRecHandlers(rec);

    try {
      rec.start();
    } catch {
      stopVoiceListening({ discard: true });
      renderLiveUiState();
      setStatusText(isTr() ? 'Mikrofon başlatılamadı' : 'Could not start microphone');
    }
  }

  function toggleVoiceListening() {
    if (voiceState.listening) {
      if (activeSpokenBuffer.trim() && typeof commitListeningNow === 'function') {
        commitListeningNow();
      } else {
        voiceState.userStopped = true;
        stopVoiceListening({ discard: true });
        renderLiveUiState();
        setStatusText(isTr() ? 'Durduruldu' : 'Stopped');
      }
    } else if (voiceState.vaMode === 'live' && (ttsSpeaking || !liveRunDone)) {
      // Barge-in directly on orb tap
      interruptLiveAssistant({ userPaused: false }).then(() => startVoiceListening());
    } else {
      startVoiceListening();
    }
  }

  function stopComposerDictation() {
    if (dictSilenceTimer) {
      clearTimeout(dictSilenceTimer);
      dictSilenceTimer = null;
    }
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
    stopVoiceListening({ discard: true });
    const inp = $('composer-input');
    const baseText = inp ? inp.value.trim() : '';
    const rec = new Ctor();
    rec.lang = voiceState.lang;
    rec.interimResults = true;
    rec.continuous = true;
    rec.maxAlternatives = 3;
    dictRecognition = rec;
    voiceState.dictating = true;
    syncTopButtons();
    SS.showToast?.(isTr() ? 'Dinleniyor…' : 'Listening…', 'ok');

    rec.onresult = (event) => {
      const projects = SS.state?.projects || [];
      let turnFinal = '';
      let turnInterim = '';
      for (let i = 0; i < event.results.length; i++) {
        const res = event.results[i];
        if (!res) continue;
        if (res.isFinal) turnFinal += `${pickBestSpeechAlternative(res, projects)} `;
        else turnInterim += `${res[0]?.transcript || ''} `;
      }
      const spoken = normalizeVoiceStt(`${turnFinal} ${turnInterim}`);
      if (inp && spoken) {
        inp.value = baseText ? `${baseText} ${spoken}` : spoken;
        inp.focus();
      }
      if (dictSilenceTimer) clearTimeout(dictSilenceTimer);
      dictSilenceTimer = setTimeout(() => {
        stopComposerDictation();
      }, 2200);
    };
    rec.onerror = (ev) => {
      if (ev?.error === 'not-allowed') {
        SS.showToast?.(isTr() ? 'Mikrofon izni gerekli.' : 'Microphone permission required.', 'error');
      }
    };
    rec.onend = () => {
      if (dictSilenceTimer) {
        clearTimeout(dictSilenceTimer);
        dictSilenceTimer = null;
      }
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

  function openVoicePanel({ autoListen = false, resumeConvId = '' } = {}) {
    const panel = $('voice-assistant-panel');
    if (!panel) return;
    if (resumeConvId) {
      voiceState.vaMode = 'live';
      safeSet(LS_VA_MODE, 'live');
    }
    voiceState.open = true;
    panel.classList.remove('hidden');
    updateControlsUi();
    refreshVoiceProjects();
    renderPlanCard();
    syncTopButtons();
    if (resumeConvId) {
      loadLiveConversation(resumeConvId);
    } else if (voiceState.vaMode === 'live' && voiceState.liveConvId && !voiceState.liveMessages.length && !voiceState.liveLoadingConv) {
      loadLiveConversation(voiceState.liveConvId);
    }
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
    clearRelistenTimer();
    stopTtsQueue();
    stopLivePolling();
    stopVoiceListening();
    voiceState.userStopped = true;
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
    $('va-live-orb-btn')?.addEventListener('click', toggleVoiceListening);

    $('va-tab-live')?.addEventListener('click', () => {
      voiceState.vaMode = 'live';
      safeSet(LS_VA_MODE, 'live');
      cancelCountdown();
      updateControlsUi();
    });
    $('va-tab-task')?.addEventListener('click', () => {
      voiceState.vaMode = 'task';
      safeSet(LS_VA_MODE, 'task');
      clearRelistenTimer();
      stopTtsQueue();
      updateControlsUi();
      renderPlanCard();
    });

    $('va-stt-mode-btn')?.addEventListener('click', () => {
      if (voiceState.listening) stopVoiceListening({ discard: true });
      voiceState.sttMode = voiceState.sttMode === 'gemini' ? 'browser' : 'gemini';
      safeSet(LS_STT_MODE, voiceState.sttMode);
      updateControlsUi();
    });

    $('va-handsfree-btn')?.addEventListener('click', () => {
      voiceState.handsFree = !voiceState.handsFree;
      safeSet(LS_HANDSFREE, voiceState.handsFree ? '1' : '0');
      if (!voiceState.handsFree) clearRelistenTimer();
      updateControlsUi();
    });

    $('va-speed-select')?.addEventListener('change', (e) => {
      voiceState.liveModel = e.target.value || 'flash';
      safeSet(LS_LIVE_MODEL, voiceState.liveModel);
    });
    $('va-exec-mode-select')?.addEventListener('change', (e) => {
      const val = e.target.value;
      voiceState.liveExecMode = ['auto', 'accept-edits', 'plan'].includes(val) ? val : 'auto';
      safeSet(LS_LIVE_EXEC_MODE, voiceState.liveExecMode);
    });
    $('va-live-open-conv')?.addEventListener('click', () => {
      if (voiceState.liveConvId) {
        callbacks.onSelectSession?.(voiceState.liveConvId);
      }
    });

    $('va-live-stop-btn')?.addEventListener('click', () => {
      interruptLiveAssistant({ userPaused: true });
    });

    $('va-live-reset-btn')?.addEventListener('click', () => {
      loadLiveConversation('');
    });
    $('va-live-session-select')?.addEventListener('change', (e) => {
      loadLiveConversation(e.target.value || '');
    });

    const submitLiveInput = () => {
      const val = ($('va-live-input')?.value || '').trim();
      if (val) {
        sendLiveChatMessage(val);
      } else if (voiceState.listening && activeSpokenBuffer.trim() && typeof commitListeningNow === 'function') {
        commitListeningNow();
      }
    };
    $('va-live-send')?.addEventListener('click', submitLiveInput);
    $('va-live-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        submitLiveInput();
      }
    });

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
      if (!voiceState.tts) stopTtsQueue();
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
      const confirmActBtn = e.target.closest('[data-va-confirm-action]');
      if (confirmActBtn) {
        const m = voiceState.liveMessages.find((x) => x.id === Number(confirmActBtn.dataset.vaConfirmAction));
        if (m?.pendingAction) executeVoiceBridgeAction(m, m.pendingAction);
        return;
      }
      const cancelActBtn = e.target.closest('[data-va-cancel-action]');
      if (cancelActBtn) {
        const m = voiceState.liveMessages.find((x) => x.id === Number(cancelActBtn.dataset.vaCancelAction));
        if (m?.pendingAction) {
          const act = m.pendingAction;
          m.pendingAction = null;
          m.dispatchState = { status: 'cancelled', action: act, projectName: act.project || 'General' };
          renderLiveChatLog();
        }
        return;
      }
      const retryDispatchBtn = e.target.closest('[data-va-retry-dispatch]');
      if (retryDispatchBtn) {
        const m = voiceState.liveMessages.find((x) => x.id === Number(retryDispatchBtn.dataset.vaRetryDispatch));
        if (m?.dispatchState?.action) executeVoiceBridgeAction(m, m.dispatchState.action);
        return;
      }
      const confirmBtn = e.target.closest('[data-va-confirm-msg]');
      if (confirmBtn) {
        resolveInlineConfirm(Number(confirmBtn.dataset.vaConfirmMsg), true);
        return;
      }
      const cancelBtn = e.target.closest('[data-va-cancel-msg]');
      if (cancelBtn) {
        resolveInlineConfirm(Number(cancelBtn.dataset.vaCancelMsg), false);
        return;
      }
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
      const resumeConvBtn = e.target.closest('[data-va-resume-conv]');
      if (resumeConvBtn) {
        const cid = resumeConvBtn.dataset.vaResumeConv || '';
        if (cid) loadLiveConversation(cid);
        return;
      }
      const resumePtyBtn = e.target.closest('[data-va-resume-pty]');
      if (resumePtyBtn) {
        const cid = resumePtyBtn.dataset.vaResumePty || '';
        if (cid) {
          callbacks.onResumePty?.(cid, SS.state?.sessionSnap?.workspacePath || '');
        }
        return;
      }
      const untrackBtn = e.target.closest('[data-va-untrack]');
      if (untrackBtn) {
        untrackVoiceTask(untrackBtn.dataset.vaUntrack || '');
        return;
      }
      const watchBtn = e.target.closest('[data-va-watch-conv]');
      if (watchBtn) {
        const cid = watchBtn.dataset.vaWatchConv || '';
        if (cid) {
          callbacks.onSelectSession?.(cid);
        }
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
    renderTrackedStrip();
    syncTopButtons();
    ensureTaskWatchLoop();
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
    refreshVoiceSessionsSelect,
    loadLiveConversation,
    trackVoiceTask,
    untrackVoiceTask,
    getTrackedVoiceTasks,
    normalizeVoiceStt,
    pickBestSpeechAlternative,
    computeSilenceDelayMs,
    encodeWav16k,
    splitVoiceTags,
  });
})();
