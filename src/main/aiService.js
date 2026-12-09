// aiService.js - 桌面版 Smart Screen OCR 核心 AI 服務模組
// 支援 Google Gemini (2.5 / 4.0 / 3.8-flash-lite) 與 OpenAI 相容 API 及自訂模型 ID

'use strict';

// 預設 AI 模型與 OpenAI 預設端點
const DEFAULT_MODEL = 'gemini-2.5-flash-lite';
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

// 桌面版專屬 AI 對話系統提示詞（預設以繁體中文回答）
const DESKTOP_CHAT_SYSTEM_PROMPT = `你是一個整合在桌面版「畫面截圖與文字辨識 (Smart Screen OCR)」應用程式中的智慧助手。
使用者從電腦螢幕截圖中框選並擷取了一段文字（或區域截圖）向你提問。
請預設使用繁體中文回答（除非使用者要求其他語言），回答請清晰、有條理、重點明確。`;

// 局部框選 OCR 專用精簡提示詞（減少輸入 Token 以加速推論）
const CROP_OCR_PROMPT = `請精準擷取圖片中的所有文字，保留原始換行與段落，直接輸出文字，勿加開場白、引號或說明；若無文字請簡短描述圖案。`;

/**
 * 判斷指定模型所屬的 API 供應商 ('gemini' | 'openai')
 * @param {string} modelId - 實際要呼叫的模型 ID
 * @param {string} selectedOption - 下拉選單選中的選項值（可能為 '__custom__'）
 * @param {string} customProvider - 自訂模型供應商設定 ('auto' | 'gemini' | 'openai')
 * @returns {'gemini' | 'openai'}
 */
function resolveProvider(modelId, selectedOption, customProvider) {
  if (selectedOption === '__custom__' && (customProvider === 'gemini' || customProvider === 'openai')) {
    return customProvider;
  }
  return /^gemini/i.test(modelId || '') ? 'gemini' : 'openai';
}

/**
 * 從原始設定物件解析實際 AI 呼叫所需參數
 * @param {object} rawSettings - 設定儲存器提供的設定物件
 * @returns {{ provider: 'gemini'|'openai', model: string, geminiApiKey: string, openaiApiKey: string, openaiBaseUrl: string }}
 */
function resolveAiConfig(rawSettings) {
  const data = rawSettings && typeof rawSettings === 'object' ? rawSettings : {};
  const selectedOption = (data.geminiModel || DEFAULT_MODEL).trim();
  const customModelId = (data.customModelId || '').trim();
  const model = selectedOption === '__custom__' ? (customModelId || DEFAULT_MODEL) : selectedOption;
  const provider = resolveProvider(model, selectedOption, data.customProvider);
  const rawBaseUrl = (data.openaiBaseUrl || DEFAULT_OPENAI_BASE_URL).trim();
  const openaiBaseUrl = rawBaseUrl.replace(/\/+$/, '') || DEFAULT_OPENAI_BASE_URL;

  return {
    provider,
    model,
    geminiApiKey: (data.geminiApiKey || '').trim(),
    openaiApiKey: (data.openaiApiKey || '').trim(),
    openaiBaseUrl
  };
}

/**
 * 解析 Base64 圖片 Data URL 為 { mimeType, base64Data }
 * @param {string} dataUrl - 例如 data:image/jpeg;base64,...
 * @returns {{ mimeType: string, base64Data: string }}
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
 * 建立針對極速 OCR 最佳化的 GenerationConfig
 * 採用 temperature: 0 加速貪婪解碼；Gemini 2.5 Flash 關閉思考預算 (thinkingBudget: 0)
 * @param {string} model - 模型 ID
 * @returns {object} Gemini generationConfig 物件
 */
function buildFastOcrGenerationConfig(model) {
  const config = {
    temperature: 0
  };
  if (/gemini-2\.5-flash/i.test(model || '')) {
    config.thinkingConfig = { thinkingBudget: 0 };
  }
  return config;
}

/**
 * 預先對目前選用的 AI 服務端點發送輕量連線預熱（DNS + TCP + TLS Keep-Alive），
 * 讓使用者框選放開時可直接複用連線、省去首次握手延遲
 * @param {object} rawSettings - 應用程式設定物件
 * @param {{ fetchImpl?: Function }} [options] - 可選依賴注入
 * @returns {Promise<void>}
 */
async function preconnectAiEndpoint(rawSettings, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return;

  try {
    const config = resolveAiConfig(rawSettings);
    const targetOrigin =
      config.provider === 'openai'
        ? new URL(config.openaiBaseUrl).origin
        : 'https://generativelanguage.googleapis.com';

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 2500) : null;
    try {
      await fetchImpl(targetOrigin, {
        method: 'HEAD',
        signal: controller ? controller.signal : undefined
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch {
    // 預熱請求僅為加速 TLS 握手，任何錯誤（含 404/405/逾時）皆安全略過
  }
}

/**
 * 逐段解析 SSE (Server-Sent Events) 回應串流並即時回報文字增量
 * 若伺服器回傳一般 JSON 而非串流，會自動優雅降級為單次解析
 * @param {Response} response - Fetch 回應物件
 * @param {Function} extractDelta - 從單筆 JSON 物件萃取文字增量之函式
 * @param {Function} onChunk - 收到文字增量時的回呼函式 (accumulatedText, delta)
 * @returns {Promise<string>} 完整辨識結果文字
 */
async function readSseTextStream(response, extractDelta, onChunk) {
  const contentType =
    response.headers && typeof response.headers.get === 'function'
      ? String(response.headers.get('content-type') || '').toLowerCase()
      : '';

  // 若未提供 ReadableStream 或回傳標準 JSON，直接以單次 JSON 解析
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
      // 略過非完整或非 JSON 的 SSE 資料行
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

  // 處理串流尾端殘餘緩衝區
  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const line of buffer.split(/\r?\n/)) {
      processLine(line);
    }
  }

  return accumulated.trim();
}

/**
 * 從失敗的 API HTTP 回應中萃取可讀錯誤訊息
 * @param {Response} response - Fetch 回應物件
 * @param {string} label - API 來源名稱（例如 'Gemini API' 或 'OpenAI API'）
 * @returns {Promise<string>} 錯誤描述文字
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
    // 非 JSON 錯誤回應時沿用預設狀態碼訊息
  }
  return errMsg;
}

/**
 * 局部框選區域高精準度快速 OCR 文字辨識（傳入 options.onChunk 時自動啟用 SSE 即時串流輸出）
 * @param {string} imageDataUrl - 裁切後的圖片 Data URL
 * @param {object} rawSettings - 應用程式設定物件
 * @param {{ fetchImpl?: Function, onChunk?: Function, signal?: AbortSignal }} [options] - 可選參數與串流回呼
 * @returns {Promise<{ text: string }>}
 */
async function handleCropOCR(imageDataUrl, rawSettings, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('執行環境缺少 fetch 函式，無法呼叫 AI API');
  }

  const config = resolveAiConfig(rawSettings);
  const useStream = typeof options.onChunk === 'function';

  // OpenAI 或相容 API 路線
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
    const text = (data?.choices?.[0]?.message?.content || '').trim();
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
  const text = data?.candidates?.[0]?.content?.parts
    ?.map((part) => part.text || '')
    .join('')
    .trim() || '';
  return { text };
}

/**
 * 懸浮視窗多輪 AI 對話查詢（支援圖片與文字上下文、Gemini 與 OpenAI 相容端點）
 * @param {{ selectedText?: string, croppedImageDataUrl?: string, history?: Array<{ role: string, text: string }>, userPrompt: string }} payload
 * @param {object} rawSettings - 應用程式設定物件
 * @param {{ fetchImpl?: Function }} [options] - 可選依賴注入（供單元測試傳入 mock fetch）
 * @returns {Promise<{ reply: string }>}
 */
async function handleAIChat(payload, rawSettings, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('執行環境缺少 fetch 函式，無法呼叫 AI API');
  }

  const config = resolveAiConfig(rawSettings);
  const {
    selectedText = '',
    croppedImageDataUrl = '',
    history = [],
    userPrompt = ''
  } = payload || {};

  // OpenAI 或相容 API 路線
  if (config.provider === 'openai') {
    if (!config.openaiApiKey) {
      throw new Error('NO_OPENAI_API_KEY');
    }

    const messages = [{ role: 'system', content: DESKTOP_CHAT_SYSTEM_PROMPT }];

    // 組合首輪使用者訊息（附加辨識文字與裁切圖片上下文）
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
    const reply = (data?.choices?.[0]?.message?.content || '').trim() || '（無回應內容）';
    return { reply };
  }

  // Google Gemini API 路線
  if (!config.geminiApiKey) {
    throw new Error('NO_API_KEY');
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;
  const systemInstruction = { parts: [{ text: DESKTOP_CHAT_SYSTEM_PROMPT }] };
  const contents = [];

  // 若有裁切圖片則作為多模態上下文加入首輪對話
  const contextParts = [];
  if (croppedImageDataUrl) {
    try {
      const { mimeType, base64Data } = parseDataUrl(croppedImageDataUrl);
      contextParts.push({ inlineData: { mimeType, data: base64Data } });
    } catch {
      // 圖片格式異常時略過圖片上下文，仍保留文字提問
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
  const reply = data?.candidates?.[0]?.content?.parts
    ?.map((part) => part.text || '')
    .join('')
    .trim() || '（無回應內容）';
  return { reply };
}

/**
 * 判斷輸入文字是否為單一英文單字（決定 KZ 翻譯輸出「字根記憶卡片」或「純粹精簡翻譯」）
 * 會自動去除前後空白與常見外圍標點符號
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
 * 建構 KZ 翻譯格式專用提示詞（單字輸出字根色塊卡片＋2 句例句；整句／段落僅輸出純粹翻譯）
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
 * 容錯解析 AI 回傳的 KZ 翻譯 JSON 字串，確保輸出結構完整可用
 * @param {string} rawReply - AI 原始輸出文字
 * @param {string} originalText - 原始選取文字
 * @param {'word' | 'sentence'} expectedMode - 預期模式
 * @returns {object} 標準化 KZ 翻譯結構物件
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
    // 嘗試擷取第一組完整 JSON 物件區段以容忍模型前後多餘文字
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

  // 若自訂模型未回傳合法 JSON，自動優雅降級為純粹翻譯文字（移除多餘包裝）
  const fallbackText = stripped
    .replace(/^(翻譯結果|翻譯|譯文)\s*[：:]\s*/i, '')
    .trim();
  return {
    mode: 'sentence',
    translation: fallbackText || '（無翻譯內容）'
  };
}

/**
 * KZ 翻譯專用 API 服務：單字回傳結構化字根色塊卡片＋2 句例句；整句／段落僅回傳純粹翻譯
 * @param {{ selectedText?: string }} payload - 翻譯輸入
 * @param {object} rawSettings - 應用程式設定物件
 * @param {{ fetchImpl?: Function }} [options] - 可選相依注入（測試用）
 * @returns {Promise<object>} 標準化 KZ 翻譯資料
 */
async function handleKzTranslate(payload, rawSettings, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('執行環境缺少 fetch 函式，無法呼叫 AI API');
  }

  const selectedText = String(payload?.selectedText || '').trim();
  if (!selectedText) {
    throw new Error('請先框選或輸入要翻譯的文字');
  }

  const config = resolveAiConfig(rawSettings);
  const { mode, prompt } = buildKzTranslatePrompt(selectedText);

  // OpenAI 或相容 API 路線
  if (config.provider === 'openai') {
    if (!config.openaiApiKey) {
      throw new Error('NO_OPENAI_API_KEY');
    }

    const endpoint = `${config.openaiBaseUrl}/chat/completions`;
    const bodyObj = {
      model: config.model,
      temperature: 0.1,
      messages: [
        {
          role: 'system',
          content: '你是專業精簡的 KZ 翻譯引擎，僅依指定 JSON 結構輸出繁體中文結果，絕不附加任何額外說明或閒聊。'
        },
        { role: 'user', content: prompt }
      ]
    };

    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.openaiApiKey}`
      },
      body: JSON.stringify(bodyObj)
    });

    if (!response.ok) {
      throw new Error(await extractApiError(response, 'OpenAI API'));
    }

    const data = await response.json();
    const rawReply = (data?.choices?.[0]?.message?.content || '').trim();
    return parseKzTranslateResponse(rawReply, selectedText, mode);
  }

  // Google Gemini API 路線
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
  const rawReply = data?.candidates?.[0]?.content?.parts
    ?.map((part) => part.text || '')
    .join('')
    .trim() || '';
  return parseKzTranslateResponse(rawReply, selectedText, mode);
}

module.exports = {
  DEFAULT_MODEL,
  DEFAULT_OPENAI_BASE_URL,
  DESKTOP_CHAT_SYSTEM_PROMPT,
  resolveProvider,
  resolveAiConfig,
  parseDataUrl,
  buildFastOcrGenerationConfig,
  preconnectAiEndpoint,
  readSseTextStream,
  extractApiError,
  detectSingleEnglishWord,
  buildKzTranslatePrompt,
  parseKzTranslateResponse,
  handleCropOCR,
  handleAIChat,
  handleKzTranslate
};
