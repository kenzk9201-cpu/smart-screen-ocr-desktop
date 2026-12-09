// aiClient.js - Smart Screen OCR iPhone / iPad PWA 核心 AI 與官方自然語音客戶端
// 採 UMD 匯出：支援瀏覽器 (window.SmartOcrAiClient) 與 Node.js (module.exports) 單元測試

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (typeof root !== 'undefined') {
    root.SmartOcrAiClient = api;
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  // 預設模型、端點與語音常數
  const DEFAULT_MODEL = 'gemini-2.5-flash-lite';
  const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
  const GEMINI_TTS_MODEL = 'gemini-2.5-flash-preview-tts';

  // Google Gemini 官方自然語音預建聲線清單
  const GEMINI_TTS_VOICES = Object.freeze([
    { id: 'Kore', label: 'Kore（清亮自然・推薦）' },
    { id: 'Aoede', label: 'Aoede（溫潤柔和）' },
    { id: 'Puck', label: 'Puck（輕快活潑）' },
    { id: 'Charon', label: 'Charon（低沉穩重）' },
    { id: 'Fenrir', label: 'Fenrir（清晰俐落）' },
    { id: 'Leda', label: 'Leda（優雅知性）' }
  ]);

  // 行動版 AI 對話系統提示詞（預設以繁體中文回答）
  const MOBILE_CHAT_SYSTEM_PROMPT = `你是一個整合在行動版「畫面截圖與文字辨識 (Smart Screen OCR)」應用程式中的智慧助手。
使用者從 iPhone 或 iPad 截圖／照片中框選並擷取了一段文字（或區域圖片）向你提問。
請預設使用繁體中文回答（除非使用者要求其他語言），回答請清晰、有條理、適合手機閱讀。`;

  // 局部框選 OCR 專用精簡提示詞（減少輸入 Token 以加速推論）
  const CROP_OCR_PROMPT = `請精準擷取圖片中的所有文字，保留原始換行與段落，直接輸出文字，勿加開場白、引號或說明；若無文字請簡短描述圖案。`;

  /**
   * 判斷指定模型所屬的 API 供應商 ('gemini' | 'openai')
   */
  function resolveProvider(modelId, selectedOption, customProvider) {
    if (selectedOption === '__custom__' && (customProvider === 'gemini' || customProvider === 'openai')) {
      return customProvider;
    }
    return /^gemini/i.test(modelId || '') ? 'gemini' : 'openai';
  }

  /**
   * 從設定物件解析實際 AI API 呼叫組態
   */
  function resolveAiConfig(rawSettings) {
    const data = rawSettings && typeof rawSettings === 'object' ? rawSettings : {};
    const selectedOption = String(data.geminiModel || DEFAULT_MODEL).trim();
    const customModelId = String(data.customModelId || '').trim();
    const model = selectedOption === '__custom__' ? (customModelId || DEFAULT_MODEL) : selectedOption;
    const provider = resolveProvider(model, selectedOption, data.customProvider);
    const rawBaseUrl = String(data.openaiBaseUrl || DEFAULT_OPENAI_BASE_URL).trim();
    const openaiBaseUrl = rawBaseUrl.replace(/\/+$/, '') || DEFAULT_OPENAI_BASE_URL;

    return {
      provider,
      model,
      geminiApiKey: String(data.geminiApiKey || '').trim(),
      openaiApiKey: String(data.openaiApiKey || '').trim(),
      openaiBaseUrl
    };
  }

  /**
   * 解析 Base64 圖片 Data URL 為 { mimeType, base64Data }
   */
  function parseDataUrl(dataUrl) {
    if (typeof dataUrl !== 'string') {
      throw new Error('無效的圖片格式');
    }
    const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
    if (!match) {
      throw new Error('無效的圖片格式');
    }
    return {
      mimeType: match[1],
      base64Data: match[2]
    };
  }

  /**
   * 建立針對極速 OCR 最佳化的 GenerationConfig（temperature: 0，Gemini 2.5 Flash 關閉思考預算）
   */
  function buildFastOcrGenerationConfig(model) {
    const config = { temperature: 0 };
    if (/gemini-2\.5-flash/i.test(model || '')) {
      config.thinkingConfig = { thinkingBudget: 0 };
    }
    return config;
  }

  /**
   * 逐段解析 SSE (Server-Sent Events) 回應串流並即時回報文字增量
   * 若端點未回傳串流則優雅降級為單次 JSON 解析
   */
  async function readSseTextStream(response, extractDelta, onChunk) {
    const contentType =
      response.headers && typeof response.headers.get === 'function'
        ? String(response.headers.get('content-type') || '').toLowerCase()
        : '';

    if (!response.body || typeof response.body.getReader !== 'function' || contentType.includes('application/json')) {
      const data = await response.json();
      const full = String(extractDelta(data) || '').trim();
      if (full && typeof onChunk === 'function') {
        onChunk(full, full);
      }
      return full;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let accumulated = '';

    const processLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line || !line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      try {
        const parsed = JSON.parse(payload);
        const delta = extractDelta(parsed);
        if (delta) {
          accumulated += delta;
          if (typeof onChunk === 'function') {
            onChunk(accumulated, delta);
          }
        }
      } catch {
        // 略過非 JSON 的 SSE 資料行
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        processLine(line);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const line of buffer.split(/\r?\n/)) {
        processLine(line);
      }
    }

    return accumulated.trim();
  }

  /**
   * 從失敗的 HTTP 回應中萃取可讀錯誤訊息
   */
  async function extractApiError(response, label) {
    let errText = '';
    try {
      errText = await response.text();
    } catch {
      errText = '';
    }
    let errMsg = `${label} 錯誤 (${response.status})`;
    try {
      const errJson = JSON.parse(errText);
      if (errJson && errJson.error && errJson.error.message) {
        errMsg = errJson.error.message;
      }
    } catch {
      // 非 JSON 內容沿用狀態碼訊息
    }
    return errMsg;
  }

  /**
   * 跨環境 Base64 轉 Uint8Array（相容瀏覽器 atob 與 Node.js Buffer）
   */
  function base64ToUint8Array(base64) {
    const clean = String(base64 || '').replace(/\s+/g, '');
    if (typeof atob === 'function') {
      const binary = atob(clean);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes;
    }
    if (typeof Buffer !== 'undefined') {
      return new Uint8Array(Buffer.from(clean, 'base64'));
    }
    throw new Error('目前環境不支援 Base64 解碼');
  }

  /**
   * 跨環境 Uint8Array 轉 Base64 字串（相容瀏覽器 btoa 與 Node.js Buffer）
   */
  function uint8ArrayToBase64(bytes) {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (typeof Buffer !== 'undefined' && typeof btoa !== 'function') {
      return Buffer.from(arr).toString('base64');
    }
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < arr.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, arr.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }

  /**
   * 為原始 24kHz 16-bit mono PCM 位元組補上標準 44-byte RIFF/WAVE 標頭
   * @param {Uint8Array} pcmBytes - 原始線性 PCM 音訊位元組
   * @param {number} [sampleRate=24000] - 取樣率（Hz）
   * @param {number} [channels=1] - 聲道數
   * @param {number} [bitsPerSample=16] - 位元深度
   * @returns {Uint8Array} 含 44-byte RIFF/WAVE 檔頭的完整 WAV 位元組
   */
  function pcmToWavBytes(pcmBytes, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
    const pcm = pcmBytes instanceof Uint8Array ? pcmBytes : new Uint8Array(pcmBytes);
    const dataLength = pcm.byteLength;
    const wavBuffer = new ArrayBuffer(44 + dataLength);
    const view = new DataView(wavBuffer);

    const writeAscii = (offset, str) => {
      for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };

    const blockAlign = (channels * bitsPerSample) / 8;
    const byteRate = sampleRate * blockAlign;

    // 寫入標準 RIFF / WAVE / fmt / data 標頭（共 44 bytes）
    writeAscii(0, 'RIFF');
    view.setUint32(4, 36 + dataLength, true);
    writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true); // PCM fmt chunk 長度
    view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
    view.setUint16(22, channels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);
    writeAscii(36, 'data');
    view.setUint32(40, dataLength, true);

    const out = new Uint8Array(wavBuffer);
    out.set(pcm, 44);
    return out;
  }

  /**
   * 將 Gemini TTS 回傳的 Base64 PCM 轉換為瀏覽器可播放的 WAV Blob URL 與 Data URL
   */
  function pcmToWavBlobUrl(base64Pcm, sampleRate = 24000) {
    const pcmBytes = base64ToUint8Array(base64Pcm);
    const wavBytes = pcmToWavBytes(pcmBytes, sampleRate, 1, 16);
    const dataUrl = `data:audio/wav;base64,${uint8ArrayToBase64(wavBytes)}`;

    let blobUrl = '';
    if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const blob = new Blob([wavBytes], { type: 'audio/wav' });
      blobUrl = URL.createObjectURL(blob);
    }

    return { wavBytes, blobUrl, dataUrl };
  }

  /**
   * 執行圖片 OCR 文字辨識（支援 Gemini 2.5/4.0/3.8-flash-lite 與 OpenAI 相容端點；傳入 options.onChunk 時啟用 SSE 即時串流）
   */
  async function ocrImage(imageDataUrl, rawSettings, options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new Error('執行環境缺少 fetch 函式');
    }

    const config = resolveAiConfig(rawSettings);
    const useStream = typeof options.onChunk === 'function';

    // OpenAI / 相容 API 路線
    if (config.provider === 'openai') {
      if (!config.openaiApiKey) {
        throw new Error('NO_OPENAI_API_KEY');
      }

      const endpoint = `${config.openaiBaseUrl}/chat/completions`;
      const bodyObj = {
        model: config.model,
        temperature: 0,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: CROP_OCR_PROMPT },
              { type: 'image_url', image_url: { url: imageDataUrl } }
            ]
          }
        ]
      };
      if (useStream) {
        bodyObj.stream = true;
      }

      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.openaiApiKey}`
        },
        body: JSON.stringify(bodyObj),
        signal: options.signal
      });

      if (!response.ok) {
        throw new Error(await extractApiError(response, 'OpenAI API'));
      }

      if (useStream) {
        const text = await readSseTextStream(
          response,
          (chunk) => chunk?.choices?.[0]?.delta?.content || chunk?.choices?.[0]?.message?.content || '',
          options.onChunk
        );
        return { text };
      }

      const data = await response.json();
      const text = String(data?.choices?.[0]?.message?.content || '').trim();
      return { text };
    }

    // Google Gemini API 路線
    if (!config.geminiApiKey) {
      throw new Error('NO_API_KEY');
    }

    const { mimeType, base64Data } = parseDataUrl(imageDataUrl);
    const actionMethod = useStream ? 'streamGenerateContent?alt=sse&' : 'generateContent?';
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:${actionMethod}key=${encodeURIComponent(config.geminiApiKey)}`;

    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType, data: base64Data } },
              { text: CROP_OCR_PROMPT }
            ]
          }
        ],
        generationConfig: buildFastOcrGenerationConfig(config.model)
      }),
      signal: options.signal
    });

    if (!response.ok) {
      throw new Error(await extractApiError(response, 'Gemini API'));
    }

    if (useStream) {
      const text = await readSseTextStream(
        response,
        (chunk) =>
          chunk?.candidates?.[0]?.content?.parts
            ?.map((part) => part.text || '')
            .join('') || '',
        options.onChunk
      );
      return { text };
    }

    const data = await response.json();
    const text =
      data?.candidates?.[0]?.content?.parts
        ?.map((part) => part.text || '')
        .join('')
        .trim() || '';
    return { text };
  }

  /**
   * 多輪 AI 查找與翻譯對話（支援選取文字 + 裁切圖片多模態上下文）
   */
  async function chatWithAi(payload, rawSettings, options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new Error('執行環境缺少 fetch 函式');
    }

    const config = resolveAiConfig(rawSettings);
    const {
      selectedText = '',
      croppedImageDataUrl = '',
      history = [],
      userPrompt = ''
    } = payload || {};

    // OpenAI / 相容 API 路線
    if (config.provider === 'openai') {
      if (!config.openaiApiKey) {
        throw new Error('NO_OPENAI_API_KEY');
      }

      const messages = [{ role: 'system', content: MOBILE_CHAT_SYSTEM_PROMPT }];
      const buildFirstUserContent = (promptText) => {
        const textPart = selectedText
          ? `【使用者選取的文字】：\n"""\n${selectedText}\n"""\n\n【使用者問題】：\n${promptText}`
          : promptText;
        if (croppedImageDataUrl) {
          return [
            { type: 'text', text: textPart },
            { type: 'image_url', image_url: { url: croppedImageDataUrl } }
          ];
        }
        return textPart;
      };

      if (history.length === 0) {
        messages.push({ role: 'user', content: buildFirstUserContent(userPrompt) });
      } else {
        history.forEach((turn, idx) => {
          const role = turn.role === 'model' || turn.role === 'assistant' ? 'assistant' : 'user';
          messages.push({
            role,
            content: idx === 0 ? buildFirstUserContent(turn.text) : turn.text
          });
        });
        messages.push({ role: 'user', content: userPrompt });
      }

      const endpoint = `${config.openaiBaseUrl}/chat/completions`;
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.openaiApiKey}`
        },
        body: JSON.stringify({
          model: config.model,
          temperature: 0.3,
          messages
        })
      });

      if (!response.ok) {
        throw new Error(await extractApiError(response, 'OpenAI API'));
      }

      const data = await response.json();
      const reply = String(data?.choices?.[0]?.message?.content || '').trim() || '（無回應內容）';
      return { reply };
    }

    // Google Gemini API 路線
    if (!config.geminiApiKey) {
      throw new Error('NO_API_KEY');
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;
    const systemInstruction = { parts: [{ text: MOBILE_CHAT_SYSTEM_PROMPT }] };
    const contents = [];

    const contextParts = [];
    if (croppedImageDataUrl) {
      try {
        const { mimeType, base64Data } = parseDataUrl(croppedImageDataUrl);
        contextParts.push({ inlineData: { mimeType, data: base64Data } });
      } catch {
        // 圖片格式無效時略過圖片上下文
      }
    }

    if (history.length === 0) {
      const fullFirstPrompt = selectedText
        ? `【使用者選取的文字】：\n"""\n${selectedText}\n"""\n\n【使用者問題】：\n${userPrompt}`
        : userPrompt;
      contextParts.push({ text: fullFirstPrompt });
      contents.push({ role: 'user', parts: contextParts });
    } else {
      history.forEach((turn, idx) => {
        const parts = [];
        if (idx === 0) {
          if (contextParts.length > 0) parts.push(...contextParts);
          const firstText = selectedText
            ? `【使用者選取的文字】：\n"""\n${selectedText}\n"""\n\n【使用者問題】：\n${turn.text}`
            : turn.text;
          parts.push({ text: firstText });
        } else {
          parts.push({ text: turn.text });
        }
        contents.push({
          role: turn.role === 'model' || turn.role === 'assistant' ? 'model' : 'user',
          parts
        });
      });

      contents.push({
        role: 'user',
        parts: [{ text: userPrompt }]
      });
    }

    const generationConfig = { temperature: 0.3 };
    if (/gemini-2\.5-flash/i.test(config.model)) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction,
        contents,
        generationConfig
      })
    });

    if (!response.ok) {
      throw new Error(await extractApiError(response, 'Gemini API'));
    }

    const data = await response.json();
    const reply =
      data?.candidates?.[0]?.content?.parts
        ?.map((part) => part.text || '')
        .join('')
        .trim() || '（無回應內容）';
    return { reply };
  }

  /**
   * 呼叫 Google Gemini 官方自然語音模型 (gemini-2.5-flash-preview-tts) 合成高品質 WAV 音訊
   * 嚴禁使用舊式非官方機械 TTS；缺金鑰或失敗時回傳 fallbackToLocal: true 供前端優雅備援
   */
  async function synthesizeGeminiSpeech(params, options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const text = String(params?.text || '').trim();
    const settings = params?.settings || {};
    const apiKey = String(params?.geminiApiKey || settings.geminiApiKey || '').trim();
    const voiceName = String(params?.voiceName || settings.geminiTtsVoice || 'Kore').trim() || 'Kore';

    if (!text) {
      return { ok: false, error: '沒有可朗讀的文字', fallbackToLocal: true };
    }
    if (!apiKey) {
      return { ok: false, error: 'NO_API_KEY', fallbackToLocal: true };
    }
    if (typeof fetchImpl !== 'function') {
      return { ok: false, error: '執行環境缺少 fetch 函式', fallbackToLocal: true };
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_TTS_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;

    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [{ text: `請自然流暢地朗讀以下內容，不要添加額外說明：\n${text}` }]
            }
          ],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName }
              }
            }
          }
        })
      });

      if (!response.ok) {
        const errMsg = await extractApiError(response, 'Gemini TTS');
        return { ok: false, error: errMsg, fallbackToLocal: true };
      }

      const data = await response.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const audioPart = parts.find((p) => p?.inlineData?.data);
      if (!audioPart) {
        return { ok: false, error: 'Gemini TTS 未回傳音訊資料', fallbackToLocal: true };
      }

      const mime = String(audioPart.inlineData.mimeType || 'audio/L16;rate=24000');
      const rateMatch = /rate=(\d+)/i.exec(mime);
      const sampleRate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;

      // 若已是封裝好的 WAV/MP3 直接封裝回傳，否則將原始 24kHz PCM 補上 44-byte RIFF/WAVE 檔頭
      if (/audio\/(wav|mpeg|mp3|ogg)/i.test(mime)) {
        const rawBytes = base64ToUint8Array(audioPart.inlineData.data);
        const dataUrl = `data:${mime};base64,${audioPart.inlineData.data}`;
        let blobUrl = '';
        if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
          blobUrl = URL.createObjectURL(new Blob([rawBytes], { type: mime }));
        }
        return { ok: true, wavBytes: rawBytes, blobUrl, dataUrl, voiceUsed: voiceName, mimeType: mime };
      }

      const { wavBytes, blobUrl, dataUrl } = pcmToWavBlobUrl(audioPart.inlineData.data, sampleRate);
      return {
        ok: true,
        wavBytes,
        blobUrl,
        dataUrl,
        voiceUsed: voiceName,
        mimeType: 'audio/wav'
      };
    } catch (err) {
      return { ok: false, error: err?.message || '網路連線異常', fallbackToLocal: true };
    }
  }

  /**
   * 判斷輸入文字是否為單一英文單字（決定 KZ 翻譯輸出「字根記憶卡片」或「純粹精簡翻譯」）
   * @param {string} rawText - 使用者選取的原始文字
   * @returns {{ isWord: boolean, cleanWord: string }}
   */
  function detectSingleEnglishWord(rawText) {
    const trimmed = String(rawText || '').trim();
    const stripped = trimmed.replace(/^[\s"'“”‘’「」『』()\[\]{}<>,.!?;:：，。！？]+|[\s"'“”‘’「」『』()\[\]{}<>,.!?;:：，。！？]+$/g, '');
    const isWord = /^[A-Za-z][A-Za-z'-]{0,35}$/.test(stripped);
    return { isWord, cleanWord: stripped };
  }

  /**
   * 建構 KZ 翻譯格式專用提示詞
   * @param {string} text - 待翻譯文字
   * @returns {{ mode: 'word' | 'sentence', cleanTarget: string, prompt: string }}
   */
  function buildKzTranslatePrompt(text) {
    const cleanText = String(text || '').trim();
    const { isWord, cleanWord } = detectSingleEnglishWord(cleanText);

    if (isWord) {
      const prompt = `請針對英文單字「${cleanWord}」以嚴格 JSON 物件輸出 KZ 字根記憶翻譯卡片（禁止輸出 Markdown 標記、程式碼框或任何前言結語）：
{
  "mode": "word",
  "word": "${cleanWord}",
  "phonetic": "KK 或 IPA 音標（例如 [ʌnˈklɪr]）",
  "pos": "常見詞性縮寫（例如 adj. / n. / v. / adv.）",
  "meaning": "極簡繁體中文釋義，以分號分隔（例如 不清楚的;不明確的;模糊的），禁止冗長解釋",
  "memoryTip": "精簡一句話字根記憶技巧（例如 un-＝否定、反轉，un-clear 表示「不清楚的」。）",
  "morphemes": [
    { "type": "prefix", "label": "字首", "part": "un", "meaning": "否定、反轉" },
    { "type": "root", "label": "字根", "part": "clear", "meaning": "核心字幹" }
  ],
  "examples": [
    { "en": "自然實用的英文例句 1（目標單字勿加引號）", "zh": "繁體中文翻譯 1" },
    { "en": "自然實用的英文例句 2（目標單字勿加引號）", "zh": "繁體中文翻譯 2" }
  ]
}
規則：
1. morphemes 陣列依單字拼字順序拆解（type 僅限 "prefix"、"root"、"suffix"；label 對應「字首」、「字根」、「字尾」）；若無字首或字尾只列實際存在部分，且至少須有 1 個 root。
2. examples 固定提供 2 句自然實用英文例句與對應繁體中文翻譯。
3. 全程使用繁體中文，嚴禁簡體中文、開場白或額外說明文字。`;
      return { mode: 'word', cleanTarget: cleanWord, prompt };
    }

    const prompt = `請將以下文字自然流暢地翻譯成繁體中文（若原文已是繁體中文，則翻譯成自然流暢的英文）。
嚴格只輸出以下 JSON 物件，禁止任何前言、補充說明、解析、條列或 Markdown 標記：
{
  "mode": "sentence",
  "translation": "純粹翻譯結果文字（保留原本必要換行，不含任何說明或外框引號）"
}
原文：
"""
${cleanText}
"""`;
    return { mode: 'sentence', cleanTarget: cleanText, prompt };
  }

  /**
   * 容錯解析 AI 回傳的 KZ 翻譯 JSON 字串
   * @param {string} rawReply - AI 原始回應文字
   * @param {string} originalText - 原始輸入文字
   * @param {'word' | 'sentence'} expectedMode - 預期模式
   * @returns {object}
   */
  function parseKzTranslateResponse(rawReply, originalText, expectedMode) {
    const raw = String(rawReply || '').trim();
    const stripped = raw
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    let parsed = null;
    try {
      parsed = JSON.parse(stripped);
    } catch {
      const start = stripped.indexOf('{');
      const end = stripped.lastIndexOf('}');
      if (start !== -1 && end > start) {
        try {
          parsed = JSON.parse(stripped.slice(start, end + 1));
        } catch {
          parsed = null;
        }
      }
    }

    const { cleanWord } = detectSingleEnglishWord(originalText);

    if (parsed && typeof parsed === 'object') {
      const mode = parsed.mode === 'word' || (expectedMode === 'word' && (parsed.meaning || parsed.morphemes))
        ? 'word'
        : 'sentence';

      if (mode === 'word') {
        const word = String(parsed.word || cleanWord || originalText || '').trim();
        const rawMorphemes = Array.isArray(parsed.morphemes) ? parsed.morphemes : [];
        const normalizedMorphemes = rawMorphemes
          .filter((m) => m && String(m.part || '').trim())
          .map((m) => {
            const t = String(m.type || '').trim().toLowerCase();
            const type = (t === 'prefix' || t === '字首') ? 'prefix' : (t === 'suffix' || t === '字尾') ? 'suffix' : 'root';
            const defaultLabel = type === 'prefix' ? '字首' : type === 'suffix' ? '字尾' : '字根';
            return {
              type,
              label: String(m.label || defaultLabel).trim(),
              part: String(m.part || '').trim(),
              meaning: String(m.meaning || '').trim()
            };
          });

        const finalMorphemes = normalizedMorphemes.length > 0
          ? normalizedMorphemes
          : [{ type: 'root', label: '字根', part: word, meaning: '核心字幹' }];

        const rawExamples = Array.isArray(parsed.examples) ? parsed.examples : [];
        const examples = rawExamples
          .filter((ex) => ex && (ex.en || ex.zh))
          .slice(0, 2)
          .map((ex) => ({
            en: String(ex.en || '').trim(),
            zh: String(ex.zh || '').trim()
          }));

        return {
          mode: 'word',
          word,
          phonetic: String(parsed.phonetic || '').trim(),
          pos: String(parsed.pos || '').trim(),
          meaning: String(parsed.meaning || parsed.translation || '').trim(),
          memoryTip: String(parsed.memoryTip || '').trim(),
          morphemes: finalMorphemes,
          examples
        };
      }

      const translation = String(parsed.translation || parsed.meaning || '').trim();
      if (translation) {
        return { mode: 'sentence', translation };
      }
    }

    const fallbackText = stripped
      .replace(/^(翻譯結果|翻譯|譯文)\s*[：:]\s*/i, '')
      .trim();
    return {
      mode: 'sentence',
      translation: fallbackText || '（無翻譯內容）'
    };
  }

  /**
   * KZ 翻譯專用客戶端方法（單字回傳字根記憶卡片＋2 句例句；整句／段落僅回傳純粹翻譯）
   */
  async function kzTranslate(payload, rawSettings, options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new Error('執行環境缺少 fetch 函式');
    }

    const selectedText = String(payload?.selectedText || '').trim();
    if (!selectedText) {
      throw new Error('請先框選或輸入要翻譯的文字');
    }

    const config = resolveAiConfig(rawSettings);
    const { mode, prompt } = buildKzTranslatePrompt(selectedText);

    if (config.provider === 'openai') {
      if (!config.openaiApiKey) {
        throw new Error('NO_OPENAI_API_KEY');
      }

      const endpoint = `${config.openaiBaseUrl}/chat/completions`;
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.openaiApiKey}`
        },
        body: JSON.stringify({
          model: config.model,
          temperature: 0.1,
          messages: [
            {
              role: 'system',
              content: '你是專業精簡的 KZ 翻譯引擎，僅依指定 JSON 結構輸出繁體中文結果，絕不附加任何額外說明或閒聊。'
            },
            { role: 'user', content: prompt }
          ]
        })
      });

      if (!response.ok) {
        throw new Error(await extractApiError(response, 'OpenAI API'));
      }

      const data = await response.json();
      const rawReply = String(data?.choices?.[0]?.message?.content || '').trim();
      return parseKzTranslateResponse(rawReply, selectedText, mode);
    }

    if (!config.geminiApiKey) {
      throw new Error('NO_API_KEY');
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;
    const generationConfig = {
      temperature: 0.1,
      responseMimeType: 'application/json'
    };
    if (/gemini-2\.5-flash/i.test(config.model)) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: '你是專業精簡的 KZ 翻譯引擎，僅依指定 JSON 結構輸出繁體中文結果，絕不附加任何額外說明或閒聊。' }]
        },
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig
      })
    });

    if (!response.ok) {
      throw new Error(await extractApiError(response, 'Gemini API'));
    }

    const data = await response.json();
    const rawReply =
      data?.candidates?.[0]?.content?.parts
        ?.map((part) => part.text || '')
        .join('')
        .trim() || '';
    return parseKzTranslateResponse(rawReply, selectedText, mode);
  }

  // ==================== Google Docs 單字卡自動同步（Apps Script Web App） ====================

  const DEFAULT_GOOGLE_DOCS_NAME = '單字卡';

  const SAMPLE_TEST_WORD_CARD = Object.freeze({
    mode: 'word',
    word: 'unclear',
    phonetic: '[ʌnˈklɪr]',
    pos: 'adj.',
    meaning: '不清楚的;不明確的;模糊的',
    memoryTip: 'un-＝否定、反轉，un-clear 表示「不清楚的」。',
    morphemes: [
      { type: 'prefix', label: '字首', part: 'un', meaning: '否定、反轉' },
      { type: 'root', label: '字根', part: 'clear', meaning: '核心字幹' }
    ],
    examples: [
      { en: 'The instructions were unclear.', zh: '說明不太清楚。' },
      { en: 'It remains unclear when the project will finish.', zh: '目前仍不清楚這個專案何時會完成。' }
    ]
  });

  // 內建可離線一鍵複製之 Google Apps Script 程式碼（最新卡片插入文件最上方）
  const GOOGLE_DOCS_APPS_SCRIPT_TEMPLATE = `/**
 * Smart Screen OCR - Google Docs 單字卡自動同步腳本 (Google Apps Script)
 * 部署方式：前往 https://script.new 貼上本程式碼 → 部署 → 新增部署作業 → 網頁應用程式
 * 「執行身分：我」、「誰可以存取：所有人」→ 複製 /exec 結尾網址貼回設定頁即可！
 */
function doGet() {
  return buildJsonResponse({ ok: true, service: 'Smart Screen OCR Google Docs Sync' });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    var rawBody = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var payload = JSON.parse(rawBody);
    var docName = String(payload.docName || '單字卡').trim() || '單字卡';
    var card = payload.card || {};
    var sourceText = String(payload.sourceText || '').trim();
    var savedAt = String(payload.savedAt || Utilities.formatDate(new Date(), Session.getScriptTimeZone() || 'Asia/Taipei', 'yyyy/MM/dd HH:mm'));

    var doc = findOrCreateGoogleDoc(docName);
    var body = doc.getBody();
    var cardTable = body.insertTable(0, [['']]);
    cardTable.setBorderColor('#cbd5e1');
    cardTable.setBorderWidth(1);
    var cell = cardTable.getCell(0, 0);
    cell.setBackgroundColor('#ffffff').setPaddingTop(10).setPaddingBottom(10).setPaddingLeft(12).setPaddingRight(12);

    if (card.mode === 'word') {
      renderWordCardInCell(cell, card, savedAt);
    } else {
      renderSentenceCardInCell(cell, card, sourceText, savedAt);
    }
    var spacer = body.insertParagraph(1, '');
    spacer.setSpacingBefore(0).setSpacingAfter(6);
    doc.saveAndClose();

    return buildJsonResponse({ ok: true, docId: doc.getId(), docName: doc.getName(), docUrl: doc.getUrl(), savedAt: savedAt });
  } catch (err) {
    return buildJsonResponse({ ok: false, error: (err && err.message) ? err.message : String(err) });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function findOrCreateGoogleDoc(docName) {
  var files = DriveApp.getFilesByName(docName);
  while (files.hasNext()) {
    var file = files.next();
    if (!file.isTrashed() && file.getMimeType() === MimeType.GOOGLE_DOCS) {
      return DocumentApp.openById(file.getId());
    }
  }
  return DocumentApp.create(docName);
}

function getMorphemeColor(type) {
  var t = String(type || '').toLowerCase();
  if (t === 'prefix' || t === '字首') return '#c01818';
  if (t === 'suffix' || t === '字尾') return '#059669';
  return '#0088cc';
}

function renderWordCardInCell(cell, card, savedAt) {
  var word = String(card.word || '').trim();
  var phonetic = String(card.phonetic || '').trim();
  var pos = String(card.pos || '').trim();
  var meaning = String(card.meaning || '').trim();
  var memoryTip = String(card.memoryTip || '').trim();
  var morphemes = Array.isArray(card.morphemes) && card.morphemes.length > 0
    ? card.morphemes : [{ type: 'root', label: '字根', part: word, meaning: '核心字幹' }];

  var headPara = cell.getChild(0).asParagraph();
  headPara.setSpacingBefore(0).setSpacingAfter(4);
  for (var i = 0; i < morphemes.length; i++) {
    var m = morphemes[i];
    var part = String(m.part || '').trim();
    if (!part) continue;
    headPara.appendText(' ' + part + ' ').setBackgroundColor(getMorphemeColor(m.type)).setForegroundColor('#ffffff').setBold(true).setFontSize(13);
  }
  if (phonetic) headPara.appendText('  ' + phonetic).setBackgroundColor(null).setForegroundColor('#475569').setBold(false).setFontSize(11);
  if (pos) headPara.appendText(' ' + pos).setBackgroundColor(null).setForegroundColor('#64748b').setItalic(true).setBold(false).setFontSize(11);
  if (meaning) headPara.appendText('  ' + meaning).setBackgroundColor(null).setForegroundColor('#0f172a').setItalic(false).setBold(true).setFontSize(11.5);

  if (memoryTip) {
    var tipPara = cell.appendParagraph('');
    tipPara.setSpacingBefore(2).setSpacingAfter(4);
    tipPara.appendText(' 記憶技巧 ').setBackgroundColor('#64748b').setForegroundColor('#ffffff').setBold(true).setFontSize(9);
    tipPara.appendText('  ' + memoryTip).setBackgroundColor(null).setForegroundColor('#334155').setBold(false).setFontSize(10);
  }

  var morphPara = cell.appendParagraph('');
  morphPara.setSpacingBefore(2).setSpacingAfter(6);
  for (var j = 0; j < morphemes.length; j++) {
    var item = morphemes[j];
    var pText = String(item.part || '').trim();
    if (!pText) continue;
    var label = String(item.label || (item.type === 'prefix' ? '字首' : item.type === 'suffix' ? '字尾' : '字根'));
    morphPara.appendText(' ' + label + ' ').setBackgroundColor(getMorphemeColor(item.type)).setForegroundColor('#ffffff').setBold(true).setFontSize(9);
    morphPara.appendText(' ' + pText + ' ').setBackgroundColor(null).setForegroundColor('#0f172a').setBold(true).setFontSize(10);
    morphPara.appendText(String(item.meaning || '').trim() + (j < morphemes.length - 1 ? '    ' : '')).setBackgroundColor(null).setForegroundColor('#475569').setBold(false).setFontSize(9.5);
  }

  var examples = Array.isArray(card.examples) ? card.examples.slice(0, 2) : [];
  if (examples.length > 0) {
    var exHeader = cell.appendParagraph('實用例句');
    exHeader.setSpacingBefore(3).setSpacingAfter(2).editAsText().setForegroundColor('#64748b').setBold(true).setFontSize(9);
    for (var k = 0; k < examples.length; k++) {
      var ex = examples[k] || {};
      if (ex.en) cell.appendParagraph((k + 1) + '. ' + String(ex.en).trim()).setSpacingBefore(1).setSpacingAfter(1).editAsText().setForegroundColor('#0f172a').setBold(false).setFontSize(10);
      if (ex.zh) cell.appendParagraph('    ' + String(ex.zh).trim()).setSpacingBefore(0).setSpacingAfter(3).editAsText().setForegroundColor('#475569').setBold(false).setFontSize(9.5);
    }
  }
  cell.appendParagraph('儲存時間：' + savedAt).setAlignment(DocumentApp.HorizontalAlignment.RIGHT).setSpacingBefore(2).setSpacingAfter(0).editAsText().setForegroundColor('#94a3b8').setFontSize(8.5);
}

function renderSentenceCardInCell(cell, card, sourceText, savedAt) {
  var firstPara = cell.getChild(0).asParagraph();
  firstPara.setSpacingBefore(0).setSpacingAfter(4);
  var translation = String(card.translation || '').trim() || '（無翻譯內容）';
  if (sourceText) {
    firstPara.appendText('原文：').setForegroundColor('#64748b').setBold(true).setFontSize(9.5);
    firstPara.appendText(sourceText).setForegroundColor('#475569').setBold(false).setFontSize(9.5);
    cell.appendParagraph(translation).setSpacingBefore(2).setSpacingAfter(4).editAsText().setForegroundColor('#0f172a').setBold(false).setFontSize(11);
  } else {
    firstPara.appendText(translation).setForegroundColor('#0f172a').setBold(false).setFontSize(11);
  }
  cell.appendParagraph('儲存時間：' + savedAt).setAlignment(DocumentApp.HorizontalAlignment.RIGHT).setSpacingBefore(2).setSpacingAfter(0).editAsText().setForegroundColor('#94a3b8').setFontSize(8.5);
}

function buildJsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}`;

  /**
   * 驗證 Google Apps Script Web App URL 格式
   */
  function validateGoogleDocsWebAppUrl(rawUrl) {
    const url = String(rawUrl || '').trim();
    if (!url) {
      return { valid: false, url: '', error: 'NO_GDOCS_URL' };
    }
    if (!/^https:\/\/script\.google\.com\/macros\/s\/[^/\s]+\/exec(?:\?.*)?$/i.test(url)) {
      return {
        valid: false,
        url,
        error: '網址格式不正確，請貼上以 https://script.google.com/macros/s/.../exec 結尾的網頁應用程式網址。'
      };
    }
    return { valid: true, url, error: '' };
  }

  /**
   * 取得可一鍵複製之 Google Apps Script 程式碼
   */
  function getGoogleDocsAppsScript() {
    return GOOGLE_DOCS_APPS_SCRIPT_TEMPLATE;
  }

  /**
   * 透過 CORS 友善之 text/plain POST 將 KZ 翻譯卡片寫入 Google Docs 最上方
   */
  async function saveCardToGoogleDocs(payload, rawSettings, options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new Error('執行環境缺少 fetch 函式');
    }

    const settings = rawSettings && typeof rawSettings === 'object' ? rawSettings : {};
    const docName = String(payload?.overrideDocName ?? settings.googleDocsName ?? DEFAULT_GOOGLE_DOCS_NAME).trim() || DEFAULT_GOOGLE_DOCS_NAME;
    const rawUrl = payload?.overrideWebAppUrl !== undefined ? payload.overrideWebAppUrl : settings.googleDocsWebAppUrl;
    const urlCheck = validateGoogleDocsWebAppUrl(rawUrl);
    if (!urlCheck.valid) {
      throw new Error(urlCheck.error);
    }

    const card = payload?.isTest ? SAMPLE_TEST_WORD_CARD : payload?.kzData;
    if (!card || typeof card !== 'object') {
      throw new Error('缺少要儲存的翻譯卡片資料');
    }

    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const savedAt = `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;

    const response = await fetchImpl(urlCheck.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      redirect: 'follow',
      body: JSON.stringify({
        docName,
        card,
        sourceText: String(payload?.sourceText || '').trim(),
        savedAt
      })
    });

    const rawText = await response.text();
    if (!response.ok) {
      throw new Error(`Google Docs 同步失敗 (${response.status})`);
    }

    let parsed = null;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error('Google Apps Script 回傳非 JSON，請確認部署「誰可以存取」已設為「所有人」。');
    }

    if (!parsed || !parsed.ok) {
      throw new Error(parsed?.error || 'Google Docs 寫入失敗');
    }

    return {
      ok: true,
      docId: parsed.docId || '',
      docName: parsed.docName || docName,
      docUrl: parsed.docUrl || '',
      savedAt: parsed.savedAt || savedAt
    };
  }

  return {
    DEFAULT_MODEL,
    DEFAULT_OPENAI_BASE_URL,
    DEFAULT_GOOGLE_DOCS_NAME,
    SAMPLE_TEST_WORD_CARD,
    GEMINI_TTS_MODEL,
    GEMINI_TTS_VOICES,
    MOBILE_CHAT_SYSTEM_PROMPT,
    CROP_OCR_PROMPT,
    resolveProvider,
    resolveAiConfig,
    parseDataUrl,
    buildFastOcrGenerationConfig,
    readSseTextStream,
    extractApiError,
    detectSingleEnglishWord,
    buildKzTranslatePrompt,
    parseKzTranslateResponse,
    validateGoogleDocsWebAppUrl,
    getGoogleDocsAppsScript,
    base64ToUint8Array,
    uint8ArrayToBase64,
    pcmToWavBytes,
    pcmToWavBlobUrl,
    ocrImage,
    handleCropOCR: ocrImage,
    chatWithAi,
    handleAIChat: chatWithAi,
    kzTranslate,
    handleKzTranslate: kzTranslate,
    saveCardToGoogleDocs,
    synthesizeGeminiSpeech
  };
});
