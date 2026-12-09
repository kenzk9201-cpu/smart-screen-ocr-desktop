// app.js - Smart Screen OCR iPhone / iPad 觸控版 PWA 主應用邏輯

(() => {
  'use strict';

  const STORAGE_KEY = 'smart_screen_ocr_pwa_settings_v1';
  const DEFAULT_MODEL = 'gemini-2.5-flash-lite';
  const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
  const DEFAULT_SPEECH_RATE = 1.0;

  const DEFAULT_CUSTOM_THEME = {
    bgPrimary: '#0f172a',
    bgSurface: '#1e293b',
    accentColor: '#38bdf8',
    accentSecondary: '#7c3aed',
    textPrimary: '#f8fafc'
  };

  // 應用程式設定狀態（儲存於本機 localStorage）
  let settings = loadSettingsFromStorage();

  // 圖片與框選狀態（以圖片顯示區相對比例 0..1 儲存，確保旋轉螢幕時精準對齊）
  let sourceImageDataUrl = '';
  let cropRectNorm = null; // { x, y, w, h } 範圍皆在 0..1
  let lastCroppedOcrDataUrl = '';
  let chatHistory = [];
  let activeOcrReqId = 0;
  let activeOcrAbortController = null;
  let toastTimer = null;

  // iOS Safari 專用音訊解鎖與語音播放控制狀態
  let sharedAudioEl = null;
  let activeAudioBlobUrl = '';
  let activeSpeakReqId = 0;
  let speakState = 'idle'; // 'idle' | 'loading' | 'speaking'

  // DOM 快捷查詢函式
  const $ = (id) => document.getElementById(id);

  /**
   * 從本機 localStorage 載入設定並補齊預設值
   */
  function loadSettingsFromStorage() {
    const defaults = {
      geminiApiKey: '',
      openaiApiKey: '',
      openaiBaseUrl: DEFAULT_OPENAI_BASE_URL,
      geminiModel: DEFAULT_MODEL,
      customModelId: '',
      customProvider: 'auto',
      ttsMode: 'google-gemini',
      geminiTtsVoice: 'Kore',
      preferredVoiceName: '',
      speechRate: DEFAULT_SPEECH_RATE,
      themePreset: 'midnight',
      customTheme: { ...DEFAULT_CUSTOM_THEME },
      googleDocsName: '單字卡',
      googleDocsWebAppUrl: ''
    };

    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw);
      return {
        ...defaults,
        ...parsed,
        customTheme: {
          ...DEFAULT_CUSTOM_THEME,
          ...(parsed.customTheme || {})
        }
      };
    } catch {
      return defaults;
    }
  }

  /**
   * 將設定儲存至本機 localStorage
   */
  function saveSettingsToStorage(nextSettings) {
    settings = {
      ...settings,
      ...nextSettings,
      customTheme: {
        ...DEFAULT_CUSTOM_THEME,
        ...(nextSettings.customTheme || settings.customTheme || {})
      }
    };
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      // 忽略私密瀏覽模式下的寫入限制
    }
    updateHeaderModelPill();
    applyActiveTheme(settings);
  }

  /**
   * 透過共用模組 themeHelper.js 即時套用全介面連動配色
   */
  function applyActiveTheme(targetSettings) {
    if (window.SmartOcrTheme && typeof window.SmartOcrTheme.applyThemeToDocument === 'function') {
      window.SmartOcrTheme.applyThemeToDocument(targetSettings || settings);
    }
  }

  /**
   * 更新頂部目前使用中的模型標籤
   */
  function updateHeaderModelPill() {
    const pill = $('activeModelPill');
    if (!pill) return;
    const model =
      settings.geminiModel === '__custom__'
        ? settings.customModelId || DEFAULT_MODEL
        : settings.geminiModel || DEFAULT_MODEL;
    pill.textContent = model;
  }

  /**
   * 顯示底部浮動短暫提示 Toast
   */
  function showToast(message) {
    const box = $('toastBox');
    if (!box) return;
    box.textContent = message;
    box.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      box.hidden = true;
    }, 2600);
  }

  /**
   * 限制語速在 0.7x ~ 1.5x 合法範圍內
   */
  function clampSpeechRate(rate) {
    const num = Number(rate);
    if (!Number.isFinite(num)) return DEFAULT_SPEECH_RATE;
    return Math.min(1.5, Math.max(0.7, Math.round(num * 10) / 10));
  }

  /**
   * 複製文字至剪貼簿（支援 iOS Safari 與傳統 execCommand 備援）
   */
  async function copyToClipboard(text) {
    if (!text) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return;
      }
    } catch {
      // 降級改用隱藏文字框複製
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    document.execCommand('copy');
    document.body.removeChild(ta);
  }

  /**
   * HTML 跳脫與簡易安全 Markdown 渲染
   */
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatSimpleMarkdown(md) {
    let safe = escapeHtml(md);
    safe = safe.replace(/```([\s\S]*?)```/g, (_, code) => `<pre><code>${code.trim()}</code></pre>`);
    safe = safe.replace(/`([^`]+)`/g, '<code>$1</code>');
    safe = safe.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    safe = safe.replace(/\n/g, '<br/>');
    return safe;
  }

  // ==================== 語音發音引擎（iOS Safari 音訊解鎖 + Google 地端優先） ====================

  function normalizeLang(lang) {
    return (lang || '').replace('_', '-').toLowerCase();
  }

  /**
   * 過濾語音清單：中文僅保留繁體中文（zh-TW / zh-HK / Hant）
   */
  function isAllowedVoice(voice) {
    if (!voice) return false;
    const lang = normalizeLang(voice.lang);
    if (lang.startsWith('zh') && lang !== 'zh-tw' && lang !== 'zh-hk' && !lang.includes('hant')) {
      return false;
    }
    return true;
  }

  /**
   * 語音排序優先權：
   * 1. Google + localService === true（最優先）
   * 2. Google 語音
   * 3. Enhanced / Premium / Natural（含 iOS 增強版 Siri 語音）
   * 4. 其他地端語音 (localService === true)
   */
  function getVoiceRank(voice) {
    const name = voice.name || '';
    const isGoogle = /google/i.test(name);
    const isEnhanced = /enhanced|premium|natural/i.test(name);
    const isLocal = voice.localService === true;

    if (isGoogle && isLocal) return 0;
    if (isGoogle) return 1;
    if (isEnhanced && isLocal) return 2;
    if (isEnhanced) return 3;
    if (isLocal) return 4;
    return 5;
  }

  function sortVoicesByPriority(voices) {
    return (voices || [])
      .filter(isAllowedVoice)
      .slice()
      .sort((a, b) => {
        const diff = getVoiceRank(a) - getVoiceRank(b);
        if (diff !== 0) return diff;
        return (a.name || '').localeCompare(b.name || '');
      });
  }

  function pickPreferredSystemVoice(voices, targetLang, preferredVoiceName = '') {
    const allowed = (voices || []).filter(isAllowedVoice);
    if (allowed.length === 0) return null;

    if (preferredVoiceName) {
      const exact = allowed.find((v) => v.name === preferredVoiceName);
      if (exact) return exact;
    }

    const normTarget = normalizeLang(targetLang);
    const baseLang = normTarget.split('-')[0];
    const isGoogle = (v) => /google/i.test(v.name || '');
    const isEnhanced = (v) => /enhanced|premium|natural/i.test(v.name || '');
    const isLocal = (v) => v.localService === true;
    const vLang = (v) => normalizeLang(v.lang);

    return (
      allowed.find((v) => isGoogle(v) && isLocal(v) && vLang(v) === normTarget) ||
      allowed.find((v) => isGoogle(v) && isLocal(v) && vLang(v).startsWith(baseLang)) ||
      allowed.find((v) => isGoogle(v) && vLang(v) === normTarget) ||
      allowed.find((v) => isGoogle(v) && vLang(v).startsWith(baseLang)) ||
      allowed.find((v) => isEnhanced(v) && vLang(v) === normTarget) ||
      allowed.find((v) => isEnhanced(v) && vLang(v).startsWith(baseLang)) ||
      allowed.find((v) => isLocal(v) && vLang(v) === normTarget) ||
      allowed.find((v) => isLocal(v) && vLang(v).startsWith(baseLang)) ||
      allowed.find((v) => vLang(v) === normTarget) ||
      allowed.find((v) => vLang(v).startsWith(baseLang)) ||
      allowed[0] ||
      null
    );
  }

  function detectSpeechLang(text) {
    if (/[\u3040-\u30ff]/.test(text)) return 'ja-JP';
    if (/[\uac00-\ud7af]/.test(text)) return 'ko-KR';
    if (/[\u4e00-\u9fff]/.test(text)) return 'zh-TW';
    return 'en-US';
  }

  function getVoicesAsync() {
    if (typeof window.speechSynthesis === 'undefined') return Promise.resolve([]);
    return new Promise((resolve) => {
      const list = window.speechSynthesis.getVoices();
      if (list && list.length > 0) {
        resolve(list);
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        window.speechSynthesis.removeEventListener('voiceschanged', onChanged);
        resolve(window.speechSynthesis.getVoices() || []);
      };
      const onChanged = () => done();
      window.speechSynthesis.addEventListener('voiceschanged', onChanged);
      setTimeout(done, 450);
    });
  }

  async function populateSystemVoiceSelect() {
    const sel = $('systemVoiceSelect');
    if (!sel) return;
    const voices = await getVoicesAsync();
    const sorted = sortVoicesByPriority(voices);
    sel.innerHTML = '';

    const autoOpt = document.createElement('option');
    autoOpt.value = '';
    autoOpt.textContent = '⭐ 自動選擇最佳 Google 地端語音';
    sel.appendChild(autoOpt);

    sorted.forEach((v) => {
      const opt = document.createElement('option');
      opt.value = v.name;
      const isGoogle = /google/i.test(v.name || '');
      const isEnhanced = /enhanced|premium|natural/i.test(v.name || '');
      const prefix = isGoogle && v.localService === true
        ? '⭐ [Google 地端] '
        : isGoogle
          ? '✨ [Google] '
          : isEnhanced
            ? '🌿 [增強語音] '
            : v.localService === true
              ? '💻 [地端] '
              : '';
      opt.textContent = `${prefix}${v.name} (${v.lang})`;
      sel.appendChild(opt);
    });

    const saved = settings.preferredVoiceName || '';
    if (Array.from(sel.options).some((o) => o.value === saved)) {
      sel.value = saved;
    }
  }

  /**
   * 在使用者點擊事件的同步階段解鎖 iOS Safari Audio 元素，
   * 避免非同步等待 Gemini TTS 回應後被 WebKit 擋下自動播放
   */
  function unlockIosAudioElement() {
    if (!sharedAudioEl) {
      sharedAudioEl = new Audio();
      sharedAudioEl.setAttribute('playsinline', 'true');
      sharedAudioEl.preload = 'auto';
    }
    try {
      // 以極短靜音 WAV 觸發同步解鎖（確保 iPhone / iPad Safari 授權音訊通道）
      const silentWav = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
      sharedAudioEl.src = silentWav;
      sharedAudioEl.muted = true;
      const p = sharedAudioEl.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          sharedAudioEl.pause();
          sharedAudioEl.muted = false;
        }).catch(() => {
          sharedAudioEl.muted = false;
        });
      }
    } catch {
      sharedAudioEl.muted = false;
    }
    return sharedAudioEl;
  }

  function updateSpeakButtons(state, triggerBtnId = 'speakOcrBtn') {
    speakState = state;
    const ocrBtn = $('speakOcrBtn');
    const testBtn = $('testVoiceBtn');

    if (ocrBtn) {
      if (triggerBtnId === 'speakOcrBtn' && state === 'loading') {
        ocrBtn.textContent = '⏳ 載入語音...';
        ocrBtn.classList.add('speaking');
      } else if (triggerBtnId === 'speakOcrBtn' && state === 'speaking') {
        ocrBtn.textContent = '⏹️ 停止';
        ocrBtn.classList.add('speaking');
      } else {
        ocrBtn.textContent = '🔊 發音';
        ocrBtn.classList.remove('speaking');
      }
    }

    if (testBtn) {
      if (triggerBtnId === 'testVoiceBtn' && state === 'loading') {
        testBtn.textContent = '⏳ 合成中...';
      } else if (triggerBtnId === 'testVoiceBtn' && state === 'speaking') {
        testBtn.textContent = '⏹️ 停止';
      } else {
        testBtn.textContent = '🔊 試聽';
      }
    }
  }

  function stopSpeaking() {
    activeSpeakReqId++;
    if (sharedAudioEl) {
      try {
        sharedAudioEl.pause();
        sharedAudioEl.onended = null;
        sharedAudioEl.onerror = null;
      } catch {
        // 忽略清理例外
      }
    }
    if (activeAudioBlobUrl) {
      try {
        URL.revokeObjectURL(activeAudioBlobUrl);
      } catch {
        // 忽略釋放例外
      }
      activeAudioBlobUrl = '';
    }
    if (typeof window.speechSynthesis !== 'undefined') {
      window.speechSynthesis.cancel();
    }
    updateSpeakButtons('idle');
  }

  async function speakWithSystemLocal(text, rate, reqId, triggerBtnId) {
    if (typeof window.speechSynthesis === 'undefined') {
      showToast('⚠️ 目前瀏覽器不支援系統語音朗讀');
      updateSpeakButtons('idle');
      return;
    }
    window.speechSynthesis.cancel();
    const targetLang = detectSpeechLang(text);
    const voices = await getVoicesAsync();
    if (reqId !== activeSpeakReqId) return;

    const chosen = pickPreferredSystemVoice(voices, targetLang, settings.preferredVoiceName);
    const utt = new SpeechSynthesisUtterance(text);
    utt.lang = chosen ? chosen.lang : targetLang;
    if (chosen) utt.voice = chosen;
    utt.rate = rate;

    utt.onstart = () => {
      if (reqId === activeSpeakReqId) updateSpeakButtons('speaking', triggerBtnId);
    };
    utt.onend = () => {
      if (reqId === activeSpeakReqId) updateSpeakButtons('idle', triggerBtnId);
    };
    utt.onerror = () => {
      if (reqId === activeSpeakReqId) updateSpeakButtons('idle', triggerBtnId);
    };

    updateSpeakButtons('speaking', triggerBtnId);
    window.speechSynthesis.speak(utt);
  }

  /**
   * 統一朗讀入口：依設定呼叫 Google Gemini 官方自然語音（同步解鎖 iOS Audio），
   * 缺金鑰或離線時平滑備援至系統地端語音（Google 地端優先）
   */
  async function speakText(text, triggerBtnId = 'speakOcrBtn', overrideConfig = null) {
    stopSpeaking();
    const reqId = ++activeSpeakReqId;
    const activeCfg = overrideConfig || settings;
    const rate = clampSpeechRate(activeCfg.speechRate);
    const mode = activeCfg.ttsMode || 'google-gemini';

    if (mode === 'system-local') {
      await speakWithSystemLocal(text, rate, reqId, triggerBtnId);
      return;
    }

    // 在使用者手勢同步堆疊中解鎖 iOS Safari Audio
    const audio = unlockIosAudioElement();
    updateSpeakButtons('loading', triggerBtnId);

    const res = await window.SmartOcrAiClient.synthesizeGeminiSpeech({
      text,
      voiceName: activeCfg.geminiTtsVoice || 'Kore',
      settings: activeCfg
    });

    if (reqId !== activeSpeakReqId) return;

    if (res && res.ok && (res.blobUrl || res.dataUrl)) {
      activeAudioBlobUrl = res.blobUrl || '';
      audio.muted = false;
      audio.src = res.blobUrl || res.dataUrl;
      audio.playbackRate = rate;
      audio.onended = () => {
        if (reqId === activeSpeakReqId) stopSpeaking();
      };
      audio.onerror = async () => {
        if (reqId !== activeSpeakReqId) return;
        showToast('⚠️ 音訊播放失敗，已自動切換系統地端語音');
        await speakWithSystemLocal(text, rate, reqId, triggerBtnId);
      };
      try {
        updateSpeakButtons('speaking', triggerBtnId);
        await audio.play();
        return;
      } catch {
        showToast('⚠️ iOS 音訊播放受限，已切換系統地端語音');
        await speakWithSystemLocal(text, rate, reqId, triggerBtnId);
        return;
      }
    }

    const reason = res?.error === 'NO_API_KEY' ? '尚未設定 Gemini API Key' : res?.error || '連線異常';
    showToast(`⚠️ Gemini 語音暫不可用（${reason}），已切換系統地端語音`);
    await speakWithSystemLocal(text, rate, reqId, triggerBtnId);
  }

  // ==================== 圖片載入、觸控框選（四角把手）與高解析裁切 ====================

  /**
   * 將 Blob / File 讀取為 Data URL
   */
  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('讀取圖片檔案失敗'));
      reader.readAsDataURL(blob);
    });
  }

  /**
   * 載入圖片進入觸控框選畫布並重設先前的選取框與辨識狀態
   */
  function loadImageIntoStage(dataUrl) {
    if (!dataUrl || !dataUrl.startsWith('data:image/')) {
      showToast('⚠️ 圖片格式無效，請選擇有效的圖片檔案');
      return;
    }

    stopSpeaking();
    sourceImageDataUrl = dataUrl;
    cropRectNorm = null;
    lastCroppedOcrDataUrl = '';
    chatHistory = [];

    const img = $('sourceImage');
    img.src = dataUrl;

    $('captureHub').hidden = true;
    $('cropStage').hidden = false;
    $('cropSelectionBox').hidden = true;
    $('cropSelectionBox').classList.remove('scanning');
    $('cropQuickBtns').hidden = true;
    $('stageGuideHint').textContent = '單指在圖片上拖曳框選文字區域，或點擊上方「辨識整張圖片」';
    $('ocrStatusLabel').textContent = '已載入圖片，請拖曳框選區域或點擊「🔍 辨識整張圖片」';
    $('chatMessages').innerHTML = '';

    // 載入圖片時提前預熱目前選用 AI 服務的 DNS/TLS 連線
    ensureAiPreconnect(settings);

    showToast('✅ 已載入圖片，請單指拖曳框選區域');
  }

  /**
   * 動態注入 <link rel="preconnect"> 預熱目前選用的 AI API 網域（相容 Gemini 與自訂 OpenAI Base URL）
   */
  function ensureAiPreconnect(targetSettings) {
    try {
      const cfg = window.SmartOcrAiClient?.resolveAiConfig?.(targetSettings || settings);
      const origin =
        cfg && cfg.provider === 'openai'
          ? new URL(cfg.openaiBaseUrl).origin
          : 'https://generativelanguage.googleapis.com';
      if (!origin || document.querySelector(`link[rel="preconnect"][href="${origin}"]`)) return;
      const link = document.createElement('link');
      link.rel = 'preconnect';
      link.href = origin;
      link.crossOrigin = 'anonymous';
      document.head.appendChild(link);
    } catch {
      // 忽略無效 URL 或不支援的環境
    }
  }

  /**
   * 清除目前圖片並返回 4 種快速匯入入口
   */
  function clearStage() {
    stopSpeaking();
    activeOcrReqId++;
    if (activeOcrAbortController) {
      try {
        activeOcrAbortController.abort();
      } catch {
        // 忽略中止例外
      }
      activeOcrAbortController = null;
    }
    sourceImageDataUrl = '';
    cropRectNorm = null;
    lastCroppedOcrDataUrl = '';
    $('sourceImage').src = '';
    $('cropSelectionBox').hidden = true;
    $('cropStage').hidden = true;
    $('captureHub').hidden = false;
  }

  /**
   * 透過標準 Clipboard API 讀取系統剪貼簿內的圖片（支援 iPhone / iPad 截圖拷貝）
   */
  async function readImageFromClipboard() {
    if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
      showToast('⚠️ 此瀏覽器不支援按鈕讀取剪貼簿，請直接按 Cmd+V 或從相簿選取');
      return;
    }
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imageType = item.types.find((t) => t.startsWith('image/'));
        if (imageType) {
          const blob = await item.getType(imageType);
          const dataUrl = await blobToDataUrl(blob);
          loadImageIntoStage(dataUrl);
          return;
        }
      }
      showToast('⚠️ 剪貼簿中沒有圖片，請先截圖並拷貝後再試');
    } catch (err) {
      if (err && err.name === 'NotAllowedError') {
        showToast('⚠️ 請在 Safari 跳出的提示中點選「貼上」以允許讀取截圖');
      } else {
        showToast('⚠️ 無法讀取剪貼簿圖片，可改用「相簿選取」或 Cmd+V 貼上');
      }
    }
  }

  /**
   * 依目前 cropRectNorm (0..1 比例) 渲染選取框與原生像素尺寸徽章
   */
  function renderSelectionBox() {
    const box = $('cropSelectionBox');
    const img = $('sourceImage');
    const quickBtns = $('cropQuickBtns');
    if (!cropRectNorm || cropRectNorm.w <= 0 || cropRectNorm.h <= 0) {
      box.hidden = true;
      quickBtns.hidden = true;
      return;
    }

    box.hidden = false;
    quickBtns.hidden = false;
    box.style.left = `${(cropRectNorm.x * 100).toFixed(3)}%`;
    box.style.top = `${(cropRectNorm.y * 100).toFixed(3)}%`;
    box.style.width = `${(cropRectNorm.w * 100).toFixed(3)}%`;
    box.style.height = `${(cropRectNorm.h * 100).toFixed(3)}%`;

    const badge = $('cropDimensionBadge');
    if (badge && img.naturalWidth > 0 && img.naturalHeight > 0) {
      const pxW = Math.max(1, Math.round(cropRectNorm.w * img.naturalWidth));
      const pxH = Math.max(1, Math.round(cropRectNorm.h * img.naturalHeight));
      badge.textContent = `${pxW} × ${pxH}`;
    }
  }

  /**
   * 依 img.naturalWidth / displayedRect.width 精準換算原始高解析像素並輸出裁切 JPEG
   */
  function cropImageToDataUrl(rectNorm, maxDim = 1600, quality = 0.9) {
    const img = $('sourceImage');
    if (!img || !img.naturalWidth || !img.naturalHeight) return null;

    const displayedRect = img.getBoundingClientRect();
    const scaleX = displayedRect.width > 0 ? img.naturalWidth / displayedRect.width : 1;
    const scaleY = displayedRect.height > 0 ? img.naturalHeight / displayedRect.height : 1;

    const targetNorm = rectNorm || { x: 0, y: 0, w: 1, h: 1 };
    const dispLeft = targetNorm.x * displayedRect.width;
    const dispTop = targetNorm.y * displayedRect.height;
    const dispW = targetNorm.w * displayedRect.width;
    const dispH = targetNorm.h * displayedRect.height;

    const sx = Math.max(0, Math.min(img.naturalWidth - 1, Math.round(dispLeft * scaleX)));
    const sy = Math.max(0, Math.min(img.naturalHeight - 1, Math.round(dispTop * scaleY)));
    const sw = Math.max(1, Math.min(img.naturalWidth - sx, Math.round(dispW * scaleX)));
    const sh = Math.max(1, Math.min(img.naturalHeight - sy, Math.round(dispH * scaleY)));

    let outW = sw;
    let outH = sh;
    if (maxDim > 0 && (outW > maxDim || outH > maxDim)) {
      const ratio = Math.min(maxDim / outW, maxDim / outH);
      outW = Math.max(1, Math.round(outW * ratio));
      outH = Math.max(1, Math.round(outH * ratio));
    }

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d', { colorSpace: 'srgb', alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, outW, outH);
    return canvas.toDataURL('image/jpeg', quality);
  }

  /**
   * 將指定框選區域以原始高解析度同步輸出為無損 PNG Blob（供直接寫入系統剪貼簿貼上使用）
   * 採同步轉換以保留 iOS / iPadOS Safari 在 pointerup / click 手勢中的剪貼簿寫入授權
   * @param {{ x: number, y: number, w: number, h: number } | null} rectNorm - 正規化框選座標 (0..1)
   * @returns {Blob | null}
   */
  function cropImageToPngBlob(rectNorm) {
    const img = $('sourceImage');
    if (!img || !img.naturalWidth || !img.naturalHeight) return null;

    const displayedRect = img.getBoundingClientRect();
    const scaleX = displayedRect.width > 0 ? img.naturalWidth / displayedRect.width : 1;
    const scaleY = displayedRect.height > 0 ? img.naturalHeight / displayedRect.height : 1;

    const targetNorm = rectNorm || { x: 0, y: 0, w: 1, h: 1 };
    const dispLeft = targetNorm.x * displayedRect.width;
    const dispTop = targetNorm.y * displayedRect.height;
    const dispW = targetNorm.w * displayedRect.width;
    const dispH = targetNorm.h * displayedRect.height;

    const sx = Math.max(0, Math.min(img.naturalWidth - 1, Math.round(dispLeft * scaleX)));
    const sy = Math.max(0, Math.min(img.naturalHeight - 1, Math.round(dispTop * scaleY)));
    const sw = Math.max(1, Math.min(img.naturalWidth - sx, Math.round(dispW * scaleX)));
    const sh = Math.max(1, Math.min(img.naturalHeight - sy, Math.round(dispH * scaleY)));

    const canvas = document.createElement('canvas');
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext('2d', { colorSpace: 'srgb', alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, sw, sh);
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);

    try {
      const pngDataUrl = canvas.toDataURL('image/png');
      const { base64Data } = window.SmartOcrAiClient.parseDataUrl(pngDataUrl);
      const bytes = window.SmartOcrAiClient.base64ToUint8Array(base64Data);
      return new Blob([bytes], { type: 'image/png' });
    } catch {
      return null;
    }
  }

  /**
   * 將框選區域圖片同步寫入系統剪貼簿（方便直接切換至其他 App 貼上圖片）
   * @param {{ x: number, y: number, w: number, h: number } | null} rectNorm - 正規化框選座標 (0..1)
   * @returns {Promise<{ ok: boolean, error?: string }>}
   */
  function copyCroppedRegionToClipboard(rectNorm) {
    if (
      typeof navigator === 'undefined' ||
      !navigator.clipboard ||
      typeof navigator.clipboard.write !== 'function' ||
      typeof ClipboardItem === 'undefined'
    ) {
      return Promise.resolve({ ok: false, error: 'UNSUPPORTED' });
    }

    const pngBlob = cropImageToPngBlob(rectNorm);
    if (!pngBlob) {
      return Promise.resolve({ ok: false, error: 'EMPTY_IMAGE' });
    }

    try {
      // 於手勢事件同步階段呼叫 clipboard.write，符合 Safari / Chrome 安全規範
      const clipboardItem = new ClipboardItem({ 'image/png': pngBlob });
      return navigator.clipboard
        .write([clipboardItem])
        .then(() => ({ ok: true }))
        .catch((err) => ({ ok: false, error: err?.name || err?.message || String(err) }));
    } catch (err) {
      return Promise.resolve({ ok: false, error: err?.name || err?.message || String(err) });
    }
  }

  /**
   * 另存裁切圖（iPhone / iPad 優先呼叫原生 navigator.share 方便一鍵存入「照片」相簿，不支援時降級下載）
   */
  async function saveOrShareCroppedImage() {
    if (!sourceImageDataUrl) {
      showToast('⚠️ 尚無可儲存的圖片');
      return;
    }

    const highResDataUrl = cropImageToDataUrl(cropRectNorm, 0, 0.95);
    if (!highResDataUrl) {
      showToast('⚠️ 裁切圖片失敗，請重試');
      return;
    }

    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const fileName = `smart-ocr-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.jpg`;

    try {
      const { base64Data } = window.SmartOcrAiClient.parseDataUrl(highResDataUrl);
      const bytes = window.SmartOcrAiClient.base64ToUint8Array(base64Data);
      const file = new File([bytes], fileName, { type: 'image/jpeg' });

      if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: 'Smart Screen OCR 截圖'
        });
        showToast('✅ 已開啟系統分享選單，可選擇「儲存影像」');
        return;
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      // 降級執行一般瀏覽器下載
    }

    const a = document.createElement('a');
    a.href = highResDataUrl;
    a.download = fileName;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    showToast('✅ 已下載高畫質 JPG 圖片');
  }

  /**
   * 啟用 Pointer Events 單指觸控框選（支援新建框選、四角落把手微調與拖曳移動框選區）
   */
  function setupTouchCropInteraction() {
    const wrapper = $('cropImageWrapper');
    const img = $('sourceImage');
    let dragMode = null; // 'new' | 'move' | 'nw' | 'ne' | 'sw' | 'se'
    let startNormX = 0;
    let startNormY = 0;
    let initialRect = null;
    let activePointerId = null;

    const getNormPoint = (e) => {
      const rect = img.getBoundingClientRect();
      const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width)));
      const y = Math.min(1, Math.max(0, (e.clientY - rect.top) / Math.max(1, rect.height)));
      return { x, y, rect };
    };

    wrapper.addEventListener('pointerdown', (e) => {
      if (!sourceImageDataUrl || e.button > 0) return;
      const rect = img.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      e.preventDefault();
      activePointerId = e.pointerId;
      wrapper.setPointerCapture(e.pointerId);

      const handleEl = e.target.closest('.crop-handle');
      const boxEl = e.target.closest('#cropSelectionBox');
      const pt = getNormPoint(e);
      startNormX = pt.x;
      startNormY = pt.y;

      if (handleEl && cropRectNorm) {
        dragMode = handleEl.dataset.handle;
        initialRect = { ...cropRectNorm };
      } else if (boxEl && cropRectNorm) {
        dragMode = 'move';
        initialRect = { ...cropRectNorm };
      } else {
        dragMode = 'new';
        cropRectNorm = { x: pt.x, y: pt.y, w: 0, h: 0 };
        initialRect = { ...cropRectNorm };
        $('cropSelectionBox').classList.remove('scanning');
        renderSelectionBox();
      }
    });

    wrapper.addEventListener('pointermove', (e) => {
      if (!dragMode || e.pointerId !== activePointerId) return;
      e.preventDefault();
      const { x, y, rect } = getNormPoint(e);
      const minW = Math.min(0.2, 24 / Math.max(1, rect.width));
      const minH = Math.min(0.2, 24 / Math.max(1, rect.height));

      if (dragMode === 'new') {
        cropRectNorm = {
          x: Math.min(startNormX, x),
          y: Math.min(startNormY, y),
          w: Math.abs(x - startNormX),
          h: Math.abs(y - startNormY)
        };
      } else if (dragMode === 'move' && initialRect) {
        const dx = x - startNormX;
        const dy = y - startNormY;
        const nx = Math.min(1 - initialRect.w, Math.max(0, initialRect.x + dx));
        const ny = Math.min(1 - initialRect.h, Math.max(0, initialRect.y + dy));
        cropRectNorm = { x: nx, y: ny, w: initialRect.w, h: initialRect.h };
      } else if (initialRect) {
        let left = initialRect.x;
        let top = initialRect.y;
        let right = initialRect.x + initialRect.w;
        let bottom = initialRect.y + initialRect.h;

        if (dragMode.includes('w')) left = Math.min(right - minW, Math.max(0, x));
        if (dragMode.includes('e')) right = Math.max(left + minW, Math.min(1, x));
        if (dragMode.includes('n')) top = Math.min(bottom - minH, Math.max(0, y));
        if (dragMode.includes('s')) bottom = Math.max(top + minH, Math.min(1, y));

        cropRectNorm = { x: left, y: top, w: right - left, h: bottom - top };
      }

      renderSelectionBox();
    });

    const finishDrag = async (e) => {
      if (!dragMode || e.pointerId !== activePointerId) return;
      const modeEnded = dragMode;
      dragMode = null;
      activePointerId = null;
      try {
        wrapper.releasePointerCapture(e.pointerId);
      } catch {
        // 忽略已釋放例外
      }

      const rect = img.getBoundingClientRect();
      const pxW = (cropRectNorm?.w || 0) * rect.width;
      const pxH = (cropRectNorm?.h || 0) * rect.height;

      if (pxW < 16 || pxH < 16) {
        cropRectNorm = null;
        renderSelectionBox();
        return;
      }

      // 於 pointerup 同步手勢內立即將圈選圖片寫入系統剪貼簿（涵蓋新建框選、移動與四角微調）
      copyCroppedRegionToClipboard(cropRectNorm).then((clipRes) => {
        if (clipRes && clipRes.ok) {
          showToast('📋 已將圈選圖片存入剪貼簿，可直接貼上！');
        }
      });

      $('stageGuideHint').textContent = '可拖曳四角把手微調範圍，或點擊「✨ 辨識框選區域」';

      // 新建框選完成後自動執行辨識，帶來零等待體驗
      if (modeEnded === 'new') {
        await triggerCropOcr(false);
      }
    };

    wrapper.addEventListener('pointerup', finishDrag);
    wrapper.addEventListener('pointercancel', finishDrag);
  }

  // ==================== OCR 辨識與 Gemini 查找 / 翻譯多輪對話 ====================

  function switchInspectorTab(tabName) {
    const isOcr = tabName === 'ocr';
    $('tabOcrBtn').classList.toggle('active', isOcr);
    $('tabOcrBtn').setAttribute('aria-selected', String(isOcr));
    $('tabChatBtn').classList.toggle('active', !isOcr);
    $('tabChatBtn').setAttribute('aria-selected', String(!isOcr));
    $('ocrPanel').hidden = !isOcr;
    $('chatPanel').hidden = isOcr;
    setSheetExpanded(true);
  }

  function setSheetExpanded(expanded) {
    const sheet = $('inspectorSheet');
    const btn = $('sheetToggleBtn');
    if (!sheet || !btn) return;
    sheet.classList.toggle('collapsed', !expanded);
    btn.setAttribute('aria-expanded', String(expanded));
  }

  function getTargetTextFromOcrBox() {
    const area = $('ocrResultTextarea');
    if (!area) return '';
    const s = area.selectionStart;
    const e = area.selectionEnd;
    if (typeof s === 'number' && typeof e === 'number' && e > s) {
      const sub = area.value.substring(s, e).trim();
      if (sub) return sub;
    }
    return area.value.trim();
  }

  /**
   * 對目前框選區域（或整張圖片）執行 AI 極速串流 OCR 文字辨識
   */
  async function triggerCropOcr(useFullImage = false) {
    if (!sourceImageDataUrl) {
      showToast('⚠️ 請先貼上或選取一張圖片');
      return;
    }

    // 最佳化 OCR 圖片尺寸至 1024px / Q0.80，顯著降低上傳體積與 Vision Token 延遲（另存與剪貼簿仍為原解析度）
    const croppedUrl = cropImageToDataUrl(useFullImage ? null : cropRectNorm, 1024, 0.8);
    if (!croppedUrl) {
      showToast('⚠️ 圖片尚未載入完成，請稍候重試');
      return;
    }

    lastCroppedOcrDataUrl = croppedUrl;
    const reqId = ++activeOcrReqId;

    if (activeOcrAbortController) {
      try {
        activeOcrAbortController.abort();
      } catch {
        // 忽略中止例外
      }
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    activeOcrAbortController = controller;

    switchInspectorTab('ocr');
    if (!useFullImage && cropRectNorm) {
      $('cropSelectionBox').classList.add('scanning');
    }
    $('ocrSpinner').hidden = false;
    $('ocrStatusLabel').textContent = useFullImage ? '🔍 正在辨識整張圖片文字...' : '🔍 正在極速辨識框選區域...';
    $('ocrResultTextarea').value = '';

    try {
      const res = await window.SmartOcrAiClient.ocrImage(croppedUrl, settings, {
        signal: controller ? controller.signal : undefined,
        onChunk: (partialText) => {
          if (reqId !== activeOcrReqId || !partialText) return;
          $('ocrResultTextarea').value = partialText;
          $('ocrStatusLabel').textContent = '⚡ 正在即時接收辨識文字...';
        }
      });
      if (reqId !== activeOcrReqId) return;

      $('cropSelectionBox').classList.remove('scanning');
      $('ocrSpinner').hidden = true;

      const text = (res?.text || '').trim();
      $('ocrResultTextarea').value = text;
      $('ocrStatusLabel').textContent = text
        ? '✅ 辨識完成（可反白局部字詞或點擊下方按鈕操作）'
        : 'ℹ️ 此區域未偵測到文字';
    } catch (err) {
      if (reqId !== activeOcrReqId || (err && err.name === 'AbortError')) return;
      $('cropSelectionBox').classList.remove('scanning');
      $('ocrSpinner').hidden = true;

      if (err.message === 'NO_API_KEY' || err.message === 'NO_OPENAI_API_KEY') {
        const label = err.message === 'NO_OPENAI_API_KEY' ? 'OpenAI' : 'Gemini';
        $('ocrStatusLabel').textContent = `⚠️ 請先於設定頁填入 ${label} API Key`;
        showToast(`⚠️ 請先設定 ${label} API Key`);
        openSettingsModal();
        return;
      }

      $('ocrStatusLabel').textContent = `⚠️ 辨識失敗：${err.message}`;
      showToast(`⚠️ 辨識失敗：${err.message}`);
    } finally {
      if (activeOcrAbortController === controller) {
        activeOcrAbortController = null;
      }
    }
  }

  function appendChatBubble(role, text) {
    const container = $('chatMessages');
    const div = document.createElement('div');
    div.className = `msg-bubble ${role === 'user' ? 'msg-user' : 'msg-model'}`;
    div.textContent = text;
    container.appendChild(div);
    container.scrollTop = container.scrollHeight;
    return div;
  }

  function renderModelBubble(bubbleEl, markdownText) {
    bubbleEl.innerHTML = `
      <div class="md-body">${formatSimpleMarkdown(markdownText)}</div>
      <div class="msg-actions">
        <button type="button" class="mini-btn copy-reply-btn">📋 複製回答</button>
      </div>
    `;
    const copyBtn = bubbleEl.querySelector('.copy-reply-btn');
    copyBtn.addEventListener('click', async () => {
      await copyToClipboard(markdownText);
      showToast('✅ 已複製 AI 回答！');
    });
    const container = $('chatMessages');
    container.scrollTop = container.scrollHeight;
  }

  async function sendChatMessage(userPrompt) {
    const selectedText = $('chatContextTextarea').value.trim();
    appendChatBubble('user', userPrompt);
    const loadingBubble = appendChatBubble('model', '✨ AI 思考中...');
    $('sendChatBtn').disabled = true;

    try {
      const res = await window.SmartOcrAiClient.chatWithAi(
        {
          selectedText,
          croppedImageDataUrl: lastCroppedOcrDataUrl,
          history: chatHistory,
          userPrompt
        },
        settings
      );

      $('sendChatBtn').disabled = false;
      const reply = res?.reply || '（無回應內容）';
      chatHistory.push({ role: 'user', text: userPrompt });
      chatHistory.push({ role: 'model', text: reply });
      renderModelBubble(loadingBubble, reply);
    } catch (err) {
      $('sendChatBtn').disabled = false;
      if (err.message === 'NO_API_KEY' || err.message === 'NO_OPENAI_API_KEY') {
        const label = err.message === 'NO_OPENAI_API_KEY' ? 'OpenAI' : 'Gemini';
        loadingBubble.textContent = `⚠️ 請先點擊右上角「⚙️ 設定」填入 ${label} API Key。`;
        openSettingsModal();
        return;
      }
      loadingBubble.textContent = `⚠️ 錯誤：${err.message}`;
    }
  }

  function openChatWithText(text, initialPrompt) {
    switchInspectorTab('chat');
    $('chatContextTextarea').value = (text || '').trim();
    $('chatInput').value = '';
    chatHistory = [];
    $('chatMessages').innerHTML = '';
    if (initialPrompt) {
      sendChatMessage(initialPrompt);
    }
  }

  /**
   * 執行 KZ 結構化翻譯並以字根色塊卡片／純粹翻譯呈現（不含冗餘解釋）
   * @param {string} [overrideText] - 可選指定翻譯文字
   */
  async function runKzTranslation(overrideText) {
    const selectedText = (typeof overrideText === 'string' ? overrideText : $('chatContextTextarea').value).trim();
    if (!selectedText) {
      showToast('⚠️ 尚無可翻譯的文字');
      return;
    }

    const loadingBubble = appendChatBubble('model', '🌐 KZ 翻譯中...');
    loadingBubble.classList.add('kz-bubble-host');
    $('sendChatBtn').disabled = true;

    try {
      const kzData = await window.SmartOcrAiClient.kzTranslate({ selectedText }, settings);
      $('sendChatBtn').disabled = false;

      if (window.SmartOcrKzCard && typeof window.SmartOcrKzCard.renderKzCardInto === 'function') {
        window.SmartOcrKzCard.renderKzCardInto(loadingBubble, kzData, {
          onSpeak: (textToSpeak) => speakText(textToSpeak, 'speakOcrBtn'),
          onCopy: async (textToCopy, toastMsg) => {
            await copyToClipboard(textToCopy);
            showToast(toastMsg || '✅ 已複製！');
          },
          onSaveGoogleDocs: async (cardData) => {
            return await handleSaveKzCardToGoogleDocs(cardData, selectedText);
          }
        });
        const plainSummary = window.SmartOcrKzCard.formatKzPlainText(kzData);
        chatHistory.push({ role: 'user', text: `請翻譯：${selectedText}` });
        chatHistory.push({ role: 'model', text: plainSummary });
      } else {
        renderModelBubble(loadingBubble, kzData?.translation || kzData?.meaning || '（無翻譯內容）');
      }

      // 將捲軸精準置頂至本次 KZ 翻譯卡片開頭，讓使用者直接看到單字與字根色塊（避免捲到最底例句）
      const container = $('chatMessages');
      requestAnimationFrame(() => {
        if (container.children.length <= 1) {
          container.scrollTop = 0;
        } else {
          loadingBubble.scrollIntoView({ behavior: 'auto', block: 'start' });
        }
      });
    } catch (err) {
      $('sendChatBtn').disabled = false;
      if (err.message === 'NO_API_KEY' || err.message === 'NO_OPENAI_API_KEY') {
        const label = err.message === 'NO_OPENAI_API_KEY' ? 'OpenAI' : 'Gemini';
        loadingBubble.textContent = `⚠️ 請先點擊右上角「⚙️ 設定」填入 ${label} API Key。`;
        openSettingsModal();
        return;
      }
      loadingBubble.textContent = `⚠️ 翻譯失敗：${err.message}`;
    }
  }

  /**
   * 將 KZ 單字卡或翻譯結果同步儲存至 Google Docs 指定文件（預設「單字卡」）
   */
  async function handleSaveKzCardToGoogleDocs(kzData, sourceText) {
    try {
      const res = await window.SmartOcrAiClient.saveCardToGoogleDocs(
        { kzData, sourceText },
        settings
      );
      const savedName = res?.docName || settings.googleDocsName || '單字卡';
      showToast(`✅ 已存至 Google Docs「${savedName}」最上方！`);
      return true;
    } catch (err) {
      if (err.message === 'NO_GDOCS_URL') {
        showToast('⚠️ 請先至設定頁填入 Google Docs Web App URL');
        openSettingsModal();
        return false;
      }
      showToast(`⚠️ 儲存失敗：${err.message}`);
      return false;
    }
  }

  /**
   * 切換至 AI 對話頁籤並立即以 KZ 翻譯格式呈現結果
   */
  function openKzTranslateWithText(text) {
    const cleanText = (text || '').trim();
    if (!cleanText) {
      showToast('⚠️ 尚無可翻譯的文字');
      return;
    }
    openChatWithText(cleanText, '');
    runKzTranslation(cleanText);
  }

  // ==================== 設定與捷徑教學彈窗 ====================

  let previewThemePreset = 'midnight';

  function readCustomThemePickers() {
    return {
      bgPrimary: $('customBgPrimary').value || DEFAULT_CUSTOM_THEME.bgPrimary,
      bgSurface: $('customBgSurface').value || DEFAULT_CUSTOM_THEME.bgSurface,
      accentColor: $('customAccentColor').value || DEFAULT_CUSTOM_THEME.accentColor,
      accentSecondary: $('customAccentSecondary').value || DEFAULT_CUSTOM_THEME.accentSecondary,
      textPrimary: $('customTextPrimary').value || DEFAULT_CUSTOM_THEME.textPrimary
    };
  }

  function syncThemeChipsAndPreview(presetId, customObj) {
    previewThemePreset = presetId || 'midnight';
    document.querySelectorAll('.theme-chip').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.themePreset === previewThemePreset);
    });
    $('customThemeBox').hidden = previewThemePreset !== 'custom';
    applyActiveTheme({
      ...settings,
      themePreset: previewThemePreset,
      customTheme: customObj || readCustomThemePickers()
    });
  }

  function syncVoiceBoxes() {
    const mode = $('ttsModeSelect').value;
    $('geminiVoiceBox').hidden = mode !== 'google-gemini';
    $('systemVoiceBox').hidden = mode !== 'system-local';
  }

  async function openSettingsModal() {
    const sel = $('modelSelect');
    const savedModel = settings.geminiModel || DEFAULT_MODEL;
    if (Array.from(sel.options).some((o) => o.value === savedModel)) {
      sel.value = savedModel;
      $('customModelIdInput').value = settings.customModelId || '';
    } else {
      sel.value = '__custom__';
      $('customModelIdInput').value = settings.customModelId || savedModel;
    }
    $('customProviderSelect').value = settings.customProvider || 'auto';
    $('customModelBox').hidden = sel.value !== '__custom__';

    $('geminiApiKeyInput').value = settings.geminiApiKey || '';
    $('openaiApiKeyInput').value = settings.openaiApiKey || '';
    $('openaiBaseUrlInput').value = settings.openaiBaseUrl || DEFAULT_OPENAI_BASE_URL;

    $('ttsModeSelect').value = settings.ttsMode || 'google-gemini';
    $('geminiTtsVoiceSelect').value = settings.geminiTtsVoice || 'Kore';
    const rate = clampSpeechRate(settings.speechRate);
    $('speechRateRange').value = String(rate);
    $('speechRateValue').textContent = `${rate.toFixed(1)}x`;
    syncVoiceBoxes();
    await populateSystemVoiceSelect();

    const ct = { ...DEFAULT_CUSTOM_THEME, ...(settings.customTheme || {}) };
    $('customBgPrimary').value = ct.bgPrimary;
    $('customBgSurface').value = ct.bgSurface;
    $('customAccentColor').value = ct.accentColor;
    $('customAccentSecondary').value = ct.accentSecondary;
    $('customTextPrimary').value = ct.textPrimary;
    syncThemeChipsAndPreview(settings.themePreset || 'midnight', ct);

    $('googleDocsNameInput').value = settings.googleDocsName || '單字卡';
    $('googleDocsWebAppUrlInput').value = settings.googleDocsWebAppUrl || '';
    $('gdocsStatusText').hidden = true;
    $('gdocsStatusText').textContent = '';

    $('settingsModal').hidden = false;
  }

  function closeSettingsModal(restoreTheme = true) {
    $('settingsModal').hidden = true;
    if (restoreTheme) {
      applyActiveTheme(settings);
    }
  }

  function openShortcutGuideModal() {
    const shortcutUrl = `${window.location.origin}${window.location.pathname}?from=shortcut`;
    $('shortcutUrlInput').value = shortcutUrl;
    $('shortcutGuideModal').hidden = false;
  }

  /**
   * 檢查網址啟動參數 (?from=shortcut / ?autostart=paste / #img=data:image/...)
   */
  function handleLaunchParams() {
    try {
      const params = new URLSearchParams(window.location.search);
      const fromShortcut = params.get('from') === 'shortcut' || params.get('autostart') === 'paste';
      if (fromShortcut) {
        $('shortcutAutoPasteBanner').hidden = false;
      }

      const rawHash = window.location.hash || '';
      if (rawHash.startsWith('#img=')) {
        const encoded = rawHash.slice(5);
        const decoded = encoded.startsWith('data:image/') ? encoded : decodeURIComponent(encoded);
        if (decoded.startsWith('data:image/')) {
          loadImageIntoStage(decoded);
          // 清除網址列冗長的 Base64 Hash，避免重新整理重複載入
          if (window.history && typeof window.history.replaceState === 'function') {
            window.history.replaceState(null, '', window.location.pathname + window.location.search);
          }
        }
      }
    } catch {
      // 忽略異常網址參數
    }
  }

  /**
   * 註冊 PWA Service Worker 以提供離線 App 殼快速載入
   */
  function registerServiceWorker() {
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(() => {
          // 在 file:// 或非 HTTPS 開發環境下優雅略過
        });
      });
    }
  }

  // ==================== 事件綁定與應用程式啟動 ====================

  function bindEvents() {
    // 4 種圖片匯入按鈕
    $('pasteClipboardBtn').addEventListener('click', readImageFromClipboard);
    $('shortcutPasteHeroBtn').addEventListener('click', readImageFromClipboard);
    $('pasteAgainBtn').addEventListener('click', readImageFromClipboard);

    $('pickPhotoBtn').addEventListener('click', () => $('photoFileInput').click());
    $('replaceImageBtn').addEventListener('click', () => $('photoFileInput').click());
    $('takePhotoBtn').addEventListener('click', () => $('cameraFileInput').click());

    const handleFileSelect = async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        const dataUrl = await blobToDataUrl(file);
        loadImageIntoStage(dataUrl);
      } catch (err) {
        showToast(`⚠️ ${err.message}`);
      }
    };
    $('photoFileInput').addEventListener('change', handleFileSelect);
    $('cameraFileInput').addEventListener('change', handleFileSelect);

    // 支援 iPad 外接鍵盤 Cmd+V / Ctrl+V 直接貼上截圖
    window.addEventListener('paste', async (e) => {
      const activeTag = document.activeElement?.tagName;
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type && item.type.startsWith('image/')) {
          e.preventDefault();
          const blob = item.getAsFile();
          if (blob) {
            const dataUrl = await blobToDataUrl(blob);
            loadImageIntoStage(dataUrl);
          }
          return;
        }
      }
    });

    // 支援 iPad 分割畫面拖放圖片
    const stagePane = $('stagePane');
    stagePane.addEventListener('dragover', (e) => {
      e.preventDefault();
      stagePane.classList.add('drag-over');
    });
    stagePane.addEventListener('dragleave', () => {
      stagePane.classList.remove('drag-over');
    });
    stagePane.addEventListener('drop', async (e) => {
      e.preventDefault();
      stagePane.classList.remove('drag-over');
      const file = e.dataTransfer?.files && e.dataTransfer.files[0];
      if (file && file.type.startsWith('image/')) {
        const dataUrl = await blobToDataUrl(file);
        loadImageIntoStage(dataUrl);
      }
    });

    // 畫布工具列與快速框選操作
    $('ocrFullImageBtn').addEventListener('click', () => triggerCropOcr(true));
    $('runCropOcrBtn').addEventListener('click', () => triggerCropOcr(false));
    $('saveCropImgBtn').addEventListener('click', saveOrShareCroppedImage);
    $('resetCropBtn').addEventListener('click', () => {
      cropRectNorm = null;
      renderSelectionBox();
      $('stageGuideHint').textContent = '單指在圖片上拖曳框選文字區域，或拖曳四角把手微調範圍';
    });
    $('clearStageBtn').addEventListener('click', clearStage);

    // 手機底部抽屜展開切換與分頁切換
    $('sheetToggleBtn').addEventListener('click', () => {
      const isCollapsed = $('inspectorSheet').classList.contains('collapsed');
      setSheetExpanded(isCollapsed);
    });
    $('tabOcrBtn').addEventListener('click', () => switchInspectorTab('ocr'));
    $('tabChatBtn').addEventListener('click', () => switchInspectorTab('chat'));

    // OCR 結果動作按鈕
    $('copyOcrBtn').addEventListener('click', async () => {
      const text = getTargetTextFromOcrBox();
      if (!text) return showToast('⚠️ 尚無可複製的文字');
      await copyToClipboard(text);
      showToast('✅ 已複製文字到剪貼簿！');
    });

    $('speakOcrBtn').addEventListener('click', () => {
      if (speakState !== 'idle' || (typeof window.speechSynthesis !== 'undefined' && window.speechSynthesis.speaking)) {
        stopSpeaking();
        return;
      }
      const text = getTargetTextFromOcrBox();
      if (!text) return showToast('⚠️ 尚無可朗讀的文字');
      speakText(text, 'speakOcrBtn');
    });

    $('askAiBtn').addEventListener('click', () => {
      openChatWithText(getTargetTextFromOcrBox(), '請解釋並分析這段內容');
    });

    $('translateOcrBtn').addEventListener('click', () => {
      openKzTranslateWithText(getTargetTextFromOcrBox());
    });

    $('shareCropBtn').addEventListener('click', saveOrShareCroppedImage);

    $('retryOcrBtn').addEventListener('click', () => {
      if (sourceImageDataUrl) {
        triggerCropOcr(!cropRectNorm);
      } else {
        showToast('⚠️ 請先載入圖片');
      }
    });

    // AI 查找／翻譯面板互動
    $('copyContextBtn').addEventListener('click', async () => {
      const val = $('chatContextTextarea').value.trim();
      if (val) {
        await copyToClipboard(val);
        showToast('✅ 已複製上下文文字！');
      }
    });

    document.querySelectorAll('.chip-btn').forEach((chip) => {
      chip.addEventListener('click', () => {
        if (chip.getAttribute('data-action') === 'kz-translate') {
          runKzTranslation();
          return;
        }
        const prompt = chip.getAttribute('data-prompt');
        if (prompt) sendChatMessage(prompt);
      });
    });

    $('sendChatBtn').addEventListener('click', () => {
      const val = $('chatInput').value.trim();
      if (val) {
        $('chatInput').value = '';
        sendChatMessage(val);
      }
    });

    $('chatInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        $('sendChatBtn').click();
      }
    });

    // 設定彈窗與即時連動配色控制
    $('openSettingsBtn').addEventListener('click', openSettingsModal);
    $('closeSettingsBtn').addEventListener('click', () => closeSettingsModal(true));
    $('cancelSettingsBtn').addEventListener('click', () => closeSettingsModal(true));

    $('modelSelect').addEventListener('change', () => {
      $('customModelBox').hidden = $('modelSelect').value !== '__custom__';
    });

    $('ttsModeSelect').addEventListener('change', syncVoiceBoxes);

    $('speechRateRange').addEventListener('input', () => {
      const r = clampSpeechRate($('speechRateRange').value);
      $('speechRateValue').textContent = `${r.toFixed(1)}x`;
    });

    $('testVoiceBtn').addEventListener('click', () => {
      if (speakState !== 'idle' || (typeof window.speechSynthesis !== 'undefined' && window.speechSynthesis.speaking)) {
        stopSpeaking();
        return;
      }
      const draftConfig = {
        ...settings,
        geminiApiKey: $('geminiApiKeyInput').value.trim() || settings.geminiApiKey,
        ttsMode: $('ttsModeSelect').value,
        geminiTtsVoice: $('geminiTtsVoiceSelect').value,
        preferredVoiceName: $('systemVoiceSelect').value,
        speechRate: clampSpeechRate($('speechRateRange').value)
      };
      speakText('您好，Smart Screen OCR 觸控版自然語音測試正常。', 'testVoiceBtn', draftConfig);
    });

    document.querySelectorAll('.theme-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncThemeChipsAndPreview(btn.dataset.themePreset, readCustomThemePickers());
      });
    });

    ['customBgPrimary', 'customBgSurface', 'customAccentColor', 'customAccentSecondary', 'customTextPrimary'].forEach(
      (id) => {
        $(id).addEventListener('input', () => {
          syncThemeChipsAndPreview('custom', readCustomThemePickers());
        });
      }
    );

    $('resetCustomThemeBtn').addEventListener('click', () => {
      $('customBgPrimary').value = DEFAULT_CUSTOM_THEME.bgPrimary;
      $('customBgSurface').value = DEFAULT_CUSTOM_THEME.bgSurface;
      $('customAccentColor').value = DEFAULT_CUSTOM_THEME.accentColor;
      $('customAccentSecondary').value = DEFAULT_CUSTOM_THEME.accentSecondary;
      $('customTextPrimary').value = DEFAULT_CUSTOM_THEME.textPrimary;
      syncThemeChipsAndPreview('custom', DEFAULT_CUSTOM_THEME);
    });

    $('copyGdocsScriptBtn').addEventListener('click', async () => {
      const code = window.SmartOcrAiClient.getGoogleDocsAppsScript();
      await copyToClipboard(code);
      showToast('✅ 已複製 Apps Script！請至 script.new 貼上部署');
    });

    $('openScriptNewBtn').addEventListener('click', () => {
      window.open('https://script.new', '_blank', 'noopener,noreferrer');
    });

    $('testGdocsBtn').addEventListener('click', async () => {
      const docName = $('googleDocsNameInput').value.trim() || '單字卡';
      const webAppUrl = $('googleDocsWebAppUrlInput').value.trim();
      const statusEl = $('gdocsStatusText');
      if (!webAppUrl) {
        showToast('⚠️ 請先貼上 Google Apps Script Web App URL');
        $('googleDocsWebAppUrlInput').focus();
        return;
      }

      $('testGdocsBtn').disabled = true;
      $('testGdocsBtn').textContent = '⏳ 測試中...';
      statusEl.hidden = false;
      statusEl.textContent = `⏳ 正在將測試單字卡寫入 Google Docs「${docName}」...`;

      try {
        const res = await window.SmartOcrAiClient.saveCardToGoogleDocs(
          { isTest: true, overrideDocName: docName, overrideWebAppUrl: webAppUrl },
          settings
        );
        statusEl.textContent = `✅ 測試成功！已將測試卡片插入 Google Docs「${res.docName || docName}」最上方。`;
        showToast(`✅ Google Docs「${res.docName || docName}」寫入成功！`);
      } catch (err) {
        statusEl.textContent = `⚠️ 測試失敗：${err.message}`;
        showToast(`⚠️ 測試失敗：${err.message}`);
      } finally {
        $('testGdocsBtn').disabled = false;
        $('testGdocsBtn').textContent = '🧪 測試寫入';
      }
    });

    $('saveSettingsBtn').addEventListener('click', () => {
      const geminiModel = $('modelSelect').value;
      const customModelId = $('customModelIdInput').value.trim();
      if (geminiModel === '__custom__' && !customModelId) {
        showToast('⚠️ 請輸入自訂模型 ID！');
        $('customModelIdInput').focus();
        return;
      }

      saveSettingsToStorage({
        geminiApiKey: $('geminiApiKeyInput').value.trim(),
        openaiApiKey: $('openaiApiKeyInput').value.trim(),
        openaiBaseUrl: $('openaiBaseUrlInput').value.trim() || DEFAULT_OPENAI_BASE_URL,
        geminiModel,
        customModelId,
        customProvider: $('customProviderSelect').value,
        ttsMode: $('ttsModeSelect').value,
        geminiTtsVoice: $('geminiTtsVoiceSelect').value,
        preferredVoiceName: $('systemVoiceSelect').value,
        speechRate: clampSpeechRate($('speechRateRange').value),
        themePreset: previewThemePreset,
        customTheme: readCustomThemePickers(),
        googleDocsName: $('googleDocsNameInput').value.trim() || '單字卡',
        googleDocsWebAppUrl: $('googleDocsWebAppUrlInput').value.trim()
      });

      closeSettingsModal(false);
      showToast('✅ 設定與連動配色已儲存至本機！');
    });

    // iOS 捷徑教學彈窗
    $('openShortcutGuideBtn').addEventListener('click', openShortcutGuideModal);
    $('hubShortcutTipBtn').addEventListener('click', openShortcutGuideModal);
    $('closeShortcutGuideBtn').addEventListener('click', () => {
      $('shortcutGuideModal').hidden = true;
    });
    $('doneShortcutGuideBtn').addEventListener('click', () => {
      $('shortcutGuideModal').hidden = true;
    });
    $('copyShortcutUrlBtn').addEventListener('click', async () => {
      await copyToClipboard($('shortcutUrlInput').value);
      showToast('✅ 已複製專屬捷徑啟動網址！');
    });

    // 點擊彈窗外部遮罩關閉彈窗
    $('settingsModal').addEventListener('click', (e) => {
      if (e.target === $('settingsModal')) closeSettingsModal(true);
    });
    $('shortcutGuideModal').addEventListener('click', (e) => {
      if (e.target === $('shortcutGuideModal')) $('shortcutGuideModal').hidden = true;
    });

    setupTouchCropInteraction();
  }

  document.addEventListener('DOMContentLoaded', () => {
    applyActiveTheme(settings);
    updateHeaderModelPill();
    bindEvents();
    handleLaunchParams();
    registerServiceWorker();

    if (typeof window.speechSynthesis !== 'undefined') {
      window.speechSynthesis.getVoices();
      window.speechSynthesis.addEventListener('voiceschanged', populateSystemVoiceSelect);
    }
  });
})();
