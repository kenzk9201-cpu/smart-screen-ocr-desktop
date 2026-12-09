/**
 * Smart Screen OCR - iPhone / iPad 觸控版 PWA 自動化測試與合規驗證套件
 * 零外部依賴，僅使用 Node.js 內建模組 (assert / fs / path / crypto / vm / child_process)。
 * 執行方式：node tests/test-ios-pwa.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { execFileSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const DOCS_DIR = path.join(ROOT_DIR, 'docs');
const WORKSPACE_DIR = path.resolve(ROOT_DIR, '..');
const ORIGINAL_EXT_DIR = path.join(WORKSPACE_DIR, 'smart-screen-ocr-gemini');

// 測試結果統計陣列
const results = [];

/**
 * 執行單一測試項目並記錄耗時與狀態
 * @param {string} category 測試分類
 * @param {string} name 測試名稱
 * @param {Function} fn 測試邏輯（支援同步與非同步）
 */
async function runTest(category, name, fn) {
  const start = Date.now();
  try {
    await fn();
    const ms = Date.now() - start;
    results.push({ category, name, passed: true, ms });
    console.log(`  ✅ [${category}] ${name} (${ms}ms)`);
  } catch (err) {
    const ms = Date.now() - start;
    results.push({ category, name, passed: false, ms, error: err.message || String(err) });
    console.error(`  ❌ [${category}] ${name} (${ms}ms)`);
    console.error(`     ↳ ${err.message || err}`);
  }
}

/**
 * 計算檔案 SHA-256 雜湊值（大寫十六進位）
 * @param {string} filePath 檔案路徑
 */
function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').toUpperCase();
}

/**
 * 讀取並驗證 PNG 檔案的魔術位元組與 IHDR 寬高尺寸
 * @param {string} filePath PNG 檔案路徑
 * @returns {{ width: number, height: number, colorType: number, size: number }}
 */
function inspectPng(filePath) {
  assert.ok(fs.existsSync(filePath), `找不到圖示檔案: ${path.relative(ROOT_DIR, filePath)}`);
  const buf = fs.readFileSync(filePath);
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.length > 64, `${path.basename(filePath)} 檔案過小 (${buf.length} bytes)`);
  assert.ok(buf.subarray(0, 8).equals(pngMagic), `${path.basename(filePath)} PNG magic bytes 無效`);
  assert.strictEqual(buf.subarray(12, 16).toString('ascii'), 'IHDR', `${path.basename(filePath)} 缺少 IHDR chunk`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    colorType: buf[25],
    size: buf.length
  };
}

/**
 * 以 UMD 沙盒方式載入瀏覽器/Node 共用模組（如 docs/aiClient.js、docs/themeHelper.js）
 * @param {string} relPath 相對於專案根目錄的腳本路徑
 * @param {string} globalKey 瀏覽器全域掛載名稱
 */
function loadUmdModule(relPath, globalKey) {
  const fullPath = path.join(ROOT_DIR, relPath);
  assert.ok(fs.existsSync(fullPath), `缺少檔案: ${relPath}`);
  const code = fs.readFileSync(fullPath, 'utf8');
  const sandbox = {
    window: {},
    globalThis: {},
    module: { exports: {} },
    exports: {},
    Buffer,
    Uint8Array,
    DataView,
    ArrayBuffer,
    TextEncoder,
    TextDecoder,
    URL,
    Blob: typeof Blob !== 'undefined' ? Blob : undefined,
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    btoa: (bin) => Buffer.from(bin, 'binary').toString('base64'),
    console
  };
  sandbox.globalThis = sandbox.window;
  vm.runInNewContext(code, sandbox, { filename: path.basename(fullPath) });
  if (sandbox.module.exports && Object.keys(sandbox.module.exports).length > 0) {
    return sandbox.module.exports;
  }
  return sandbox.window[globalKey] || sandbox.window;
}

/**
 * 遞迴收集指定目錄下所有文字原始碼與設定檔
 * @param {string} dir 目錄路徑
 */
function collectDocsTextFiles(dir) {
  const exts = new Set(['.html', '.css', '.js', '.json', '.webmanifest', '.md', '.txt', '.yml', '.yaml']);
  const out = [];
  function walk(curr) {
    if (!fs.existsSync(curr)) return;
    for (const entry of fs.readdirSync(curr, { withFileTypes: true })) {
      const full = path.join(curr, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && exts.has(path.extname(entry.name).toLowerCase())) {
        out.push(full);
      }
    }
  }
  walk(dir);
  return out;
}

// ============================================================================
// 1. PWA 資產與設定驗證
// ============================================================================
async function testPwaAssetsAndConfig() {
  const cat = 'PWA 資產與設定';

  await runTest(cat, 'docs/.nojekyll 與 docs/manifest.webmanifest 設定完整合法', () => {
    assert.ok(fs.existsSync(path.join(DOCS_DIR, '.nojekyll')), '缺少 docs/.nojekyll');

    const manifestPath = path.join(DOCS_DIR, 'manifest.webmanifest');
    assert.ok(fs.existsSync(manifestPath), '缺少 docs/manifest.webmanifest');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    assert.strictEqual(manifest.name, 'Smart Screen OCR');
    assert.strictEqual(manifest.short_name, 'Smart OCR');
    assert.strictEqual(manifest.display, 'standalone');
    assert.strictEqual(manifest.start_url, './');
    assert.strictEqual(manifest.scope, './');
    assert.strictEqual((manifest.background_color || '').toLowerCase(), '#0f172a');
    assert.strictEqual((manifest.theme_color || '').toLowerCase(), '#0f172a');
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2, 'manifest 至少應註冊 192 與 512 圖示');

    const sizes = manifest.icons.map((i) => i.sizes);
    assert.ok(sizes.some((s) => s.includes('192x192')), 'manifest 缺少 192x192 圖示設定');
    assert.ok(sizes.some((s) => s.includes('512x512')), 'manifest 缺少 512x512 圖示設定');

    // 確認 manifest 內每個 icon src 路徑皆實際存在於 docs/
    for (const icon of manifest.icons) {
      const cleanSrc = String(icon.src || '').replace(/^\.\//, '');
      assert.ok(fs.existsSync(path.join(DOCS_DIR, cleanSrc)), `manifest 圖示路徑不存在: ${icon.src}`);
    }
  });

  await runTest(cat, 'iOS / PWA 圖示檔案 PNG magic bytes 與精準尺寸皆正確', () => {
    const specs = [
      { rel: 'icons/apple-touch-icon-180.png', w: 180, h: 180 },
      { rel: 'icons/icon-192.png', w: 192, h: 192 },
      { rel: 'icons/icon-512.png', w: 512, h: 512 },
      { rel: 'icons/favicon.png', w: 64, h: 64 }
    ];

    for (const spec of specs) {
      const info = inspectPng(path.join(DOCS_DIR, spec.rel));
      assert.strictEqual(info.width, spec.w, `${spec.rel} 寬度應為 ${spec.w}，實際為 ${info.width}`);
      assert.strictEqual(info.height, spec.h, `${spec.rel} 高度應為 ${spec.h}，實際為 ${info.height}`);
    }
  });

  await runTest(cat, 'docs/sw.js 語法正確、快取 App 殼且嚴格排除 Gemini / OpenAI 外部 API', () => {
    const swPath = path.join(DOCS_DIR, 'sw.js');
    assert.ok(fs.existsSync(swPath), '缺少 docs/sw.js');
    execFileSync(process.execPath, ['--check', swPath], { stdio: 'pipe' });

    const code = fs.readFileSync(swPath, 'utf8');
    for (const asset of ['index.html', 'app.css', 'app.js', 'themeHelper.js', 'aiClient.js', 'manifest.webmanifest']) {
      assert.ok(code.includes(asset), `sw.js 快取清單缺少核心 App 殼資源: ${asset}`);
    }
    // 驗證對跨網域或 AI API 請求採略過快取設計
    assert.ok(
      /generativelanguage\.googleapis\.com|origin\s*!==|url\.origin\s*!==|openai/i.test(code),
      'sw.js 必須排除 Gemini / OpenAI 外部 API 請求不進行快取'
    );
    assert.ok(/caches\.delete/i.test(code), 'sw.js 必須支援版本升級自動清除舊快取');
  });
}

// ============================================================================
// 2. 核心邏輯單元測試 (docs/aiClient.js & docs/themeHelper.js)
// ============================================================================
async function testCoreModules() {
  const cat = '核心模組單元測試';
  const sampleImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  /**
   * 建立模擬 Fetch Response 物件
   */
  function makeResp(status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => text,
      json: async () => JSON.parse(text)
    };
  }

  /**
   * 呼叫 aiClient 的 OCR 函式（相容常見命名與參數順序）
   */
  function getOcrFn(ai) {
    const fn = ai.ocrImage || ai.handleCropOCR;
    assert.strictEqual(typeof fn, 'function', `docs/aiClient.js 找不到 ocrImage 函式，目前匯出: ${Object.keys(ai).join(', ')}`);
    return fn;
  }

  /**
   * 呼叫 aiClient 的多輪對話函式
   */
  function getChatFn(ai) {
    const fn = ai.chatWithAi || ai.handleAIChat;
    assert.strictEqual(typeof fn, 'function', `docs/aiClient.js 找不到 chatWithAi 函式，目前匯出: ${Object.keys(ai).join(', ')}`);
    return fn;
  }

  await runTest(cat, 'aiClient.js：Gemini 2.5 Flash OCR (thinkingBudget: 0) 與 Gemini 4.0 OCR 正確運作', async () => {
    const ai = loadUmdModule('docs/aiClient.js', 'SmartOcrAiClient');
    const ocrFn = getOcrFn(ai);

    // 1. Gemini 2.5 Flash-Lite 必帶 thinkingBudget: 0
    let url25 = '';
    let body25 = null;
    const res25 = await ocrFn(
      sampleImg,
      { geminiApiKey: 'AIza-PWA-25', geminiModel: 'gemini-2.5-flash-lite', customProvider: 'auto' },
      {
        fetchImpl: async (u, opts) => {
          url25 = u;
          body25 = JSON.parse(opts.body);
          return makeResp(200, { candidates: [{ content: { parts: [{ text: 'iOS PWA 辨識成功' }] } }] });
        }
      }
    );
    assert.strictEqual(res25.text, 'iOS PWA 辨識成功');
    assert.ok(url25.includes('gemini-2.5-flash-lite:generateContent'));
    assert.strictEqual(body25.generationConfig?.thinkingConfig?.thinkingBudget, 0, 'Gemini 2.5 Flash 必須設定 thinkingBudget: 0');

    // 2. Gemini 4.0 不強制加入 2.5 專屬 thinkingBudget
    let url40 = '';
    let body40 = null;
    const res40 = await ocrFn(
      sampleImg,
      { geminiApiKey: 'AIza-PWA-40', geminiModel: 'gemini-4.0-hydrogen', customProvider: 'auto' },
      {
        fetchImpl: async (u, opts) => {
          url40 = u;
          body40 = JSON.parse(opts.body);
          return makeResp(200, { candidates: [{ content: { parts: [{ text: 'Gemini 4.0 PWA' }] } }] });
        }
      }
    );
    assert.strictEqual(res40.text, 'Gemini 4.0 PWA');
    assert.ok(url40.includes('gemini-4.0-hydrogen:generateContent'));
    assert.strictEqual(body40.generationConfig?.thinkingConfig, undefined);
  });

  await runTest(cat, 'aiClient.js：OpenAI 相容 OCR、自訂模型 (__custom__) 與缺 Key 錯誤碼正確', async () => {
    const ai = loadUmdModule('docs/aiClient.js', 'SmartOcrAiClient');
    const ocrFn = getOcrFn(ai);

    // 1. OpenAI 相容端點
    let capturedUrl = '';
    let capturedAuth = '';
    let capturedModel = '';
    const resOai = await ocrFn(
      sampleImg,
      {
        openaiApiKey: 'sk-pwa-test',
        openaiBaseUrl: 'https://proxy.example.com/v1/',
        geminiModel: 'gpt-4o-mini',
        customProvider: 'auto'
      },
      {
        fetchImpl: async (u, opts) => {
          capturedUrl = u;
          capturedAuth = opts.headers.Authorization;
          capturedModel = JSON.parse(opts.body).model;
          return makeResp(200, { choices: [{ message: { content: 'OpenAI PWA 文字' } }] });
        }
      }
    );
    assert.strictEqual(resOai.text, 'OpenAI PWA 文字');
    assert.strictEqual(capturedUrl, 'https://proxy.example.com/v1/chat/completions');
    assert.strictEqual(capturedAuth, 'Bearer sk-pwa-test');
    assert.strictEqual(capturedModel, 'gpt-4o-mini');

    // 2. 自訂模型 ID (__custom__)
    let customModelSeen = '';
    const resCustom = await ocrFn(
      sampleImg,
      {
        openaiApiKey: 'sk-custom-pwa',
        openaiBaseUrl: 'https://api.openai.com/v1',
        geminiModel: '__custom__',
        customModelId: 'my-vision-model',
        customProvider: 'openai'
      },
      {
        fetchImpl: async (_u, opts) => {
          customModelSeen = JSON.parse(opts.body).model;
          return makeResp(200, { choices: [{ message: { content: 'Custom OK' } }] });
        }
      }
    );
    assert.strictEqual(resCustom.text, 'Custom OK');
    assert.strictEqual(customModelSeen, 'my-vision-model');

    // 3. 缺 Key 錯誤碼 (NO_API_KEY / NO_OPENAI_API_KEY)
    await assert.rejects(
      () => ocrFn(sampleImg, { geminiApiKey: '', geminiModel: 'gemini-2.5-flash-lite' }, { fetchImpl: async () => { throw new Error('不應呼叫 fetch'); } }),
      (err) => err.message === 'NO_API_KEY',
      '缺少 Gemini Key 必須拋出 NO_API_KEY'
    );
    await assert.rejects(
      () => ocrFn(sampleImg, { openaiApiKey: '', geminiModel: 'gpt-4.1-nano' }, { fetchImpl: async () => { throw new Error('不應呼叫 fetch'); } }),
      (err) => err.message === 'NO_OPENAI_API_KEY',
      '缺少 OpenAI Key 必須拋出 NO_OPENAI_API_KEY'
    );
  });

  await runTest(cat, 'aiClient.js：OCR SSE 串流加速 (Gemini & OpenAI) 逐字即時回傳正確', async () => {
    const ai = loadUmdModule('docs/aiClient.js', 'SmartOcrAiClient');
    const ocrFn = getOcrFn(ai);

    function makeSseResp(lines) {
      const encoder = new TextEncoder();
      const chunks = lines.map((l) => encoder.encode(l));
      let idx = 0;
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
        body: {
          getReader() {
            return {
              async read() {
                if (idx >= chunks.length) return { done: true, value: undefined };
                return { done: false, value: chunks[idx++] };
              }
            };
          }
        }
      };
    }

    let capturedUrl = '';
    const progress = [];
    const res = await ocrFn(
      sampleImg,
      { geminiApiKey: 'AIza-PWA-Stream', geminiModel: 'gemini-2.5-flash-lite' },
      {
        fetchImpl: async (url) => {
          capturedUrl = url;
          return makeSseResp([
            'data: {"candidates":[{"content":{"parts":[{"text":"行動版"}]}}]}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"text":"即時串流"}]}}]}\n\n'
          ]);
        },
        onChunk: (acc) => progress.push(acc)
      }
    );
    assert.ok(capturedUrl.includes('streamGenerateContent?alt=sse'), `PWA Gemini 串流端點錯誤: ${capturedUrl}`);
    assert.deepStrictEqual(progress, ['行動版', '行動版即時串流']);
    assert.strictEqual(res.text, '行動版即時串流');
  });

  await runTest(cat, 'aiClient.js：多輪對話歷史組裝正確（Gemini 與 OpenAI 雙供應商）', async () => {
    const ai = loadUmdModule('docs/aiClient.js', 'SmartOcrAiClient');
    const chatFn = getChatFn(ai);

    const chatPayload = {
      selectedText: 'iPad Touch OCR',
      croppedImageDataUrl: sampleImg,
      history: [
        { role: 'user', text: '請摘要重點' },
        { role: 'model', text: '這是 iPad 觸控辨識功能。' }
      ],
      userPrompt: '翻成英文'
    };

    // Gemini 多輪
    let gBody = null;
    const gRes = await chatFn(
      chatPayload,
      { geminiApiKey: 'AIza-Chat-PWA', geminiModel: 'gemini-2.5-flash-lite' },
      {
        fetchImpl: async (_u, opts) => {
          gBody = JSON.parse(opts.body);
          return makeResp(200, { candidates: [{ content: { parts: [{ text: 'Gemini PWA 回覆' }] } }] });
        }
      }
    );
    assert.strictEqual(gRes.reply, 'Gemini PWA 回覆');
    assert.strictEqual(gBody.contents.length, 3);
    assert.ok(gBody.contents[0].parts.some((p) => p.inlineData), '首輪應夾帶裁切圖片上下文');

    // OpenAI 多輪
    let oBody = null;
    const oRes = await chatFn(
      chatPayload,
      { openaiApiKey: 'sk-Chat-PWA', openaiBaseUrl: 'https://api.openai.com/v1', geminiModel: 'gpt-4o-mini' },
      {
        fetchImpl: async (_u, opts) => {
          oBody = JSON.parse(opts.body);
          return makeResp(200, { choices: [{ message: { content: 'OpenAI PWA 回覆' } }] });
        }
      }
    );
    assert.strictEqual(oRes.reply, 'OpenAI PWA 回覆');
    assert.strictEqual(oBody.messages.length, 4);
    assert.strictEqual(oBody.messages[0].role, 'system');
    assert.strictEqual(oBody.messages[2].role, 'assistant');
  });

  await runTest(cat, 'aiClient.js：Google Gemini 官方 TTS 請求格式與 44-byte RIFF/WAV 轉換正確', async () => {
    const ai = loadUmdModule('docs/aiClient.js', 'SmartOcrAiClient');
    const ttsFn = ai.synthesizeGeminiSpeech || ai.synthesizeSpeech || ai.geminiTts;
    assert.strictEqual(typeof ttsFn, 'function', `docs/aiClient.js 找不到 Gemini TTS 函式，目前匯出: ${Object.keys(ai).join(', ')}`);

    // 建立模擬 24kHz 16-bit mono PCM 資料 (1024 bytes)
    const fakePcm = Buffer.alloc(1024, 0x2a);
    let capturedUrl = '';
    let capturedBody = null;

    const mockFetch = async (url, opts) => {
      capturedUrl = url;
      capturedBody = JSON.parse(opts.body);
      return makeResp(200, {
        candidates: [
          {
            content: {
              parts: [
                {
                  inlineData: {
                    mimeType: 'audio/L16;codec=pcm;rate=24000',
                    data: fakePcm.toString('base64')
                  }
                }
              ]
            }
          }
        ]
      });
    };

    const res = await ttsFn(
      {
        text: '你好，這是 iOS Gemini 自然語音測試',
        voiceName: 'Aoede',
        geminiApiKey: 'AIza-TTS-PWA',
        settings: { geminiApiKey: 'AIza-TTS-PWA', geminiTtsVoice: 'Kore' }
      },
      { fetchImpl: mockFetch }
    );

    assert.strictEqual(res.ok, true, `Gemini TTS 回傳失敗: ${res.error || '未知錯誤'}`);
    assert.ok(capturedUrl.includes('gemini-2.5-flash-preview-tts:generateContent'), `Gemini TTS 端點錯誤: ${capturedUrl}`);
    assert.ok(
      Array.isArray(capturedBody?.generationConfig?.responseModalities) &&
        capturedBody.generationConfig.responseModalities.includes('AUDIO'),
      'Gemini TTS 請求必須帶 responseModalities: ["AUDIO"]'
    );
    assert.strictEqual(
      capturedBody?.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName,
      'Aoede',
      'Gemini TTS 請求應傳遞正確 voiceName'
    );

    // 取出 WAV 二進位緩衝區（支援 wavBytes / wavBuffer / dataUrl / audioDataUrl）
    let wavBuf = null;
    if (res && (res.wavBytes || res.wavBuffer)) {
      wavBuf = Buffer.from(res.wavBytes || res.wavBuffer);
    } else if (res && typeof (res.dataUrl || res.audioDataUrl) === 'string') {
      const dUrl = res.dataUrl || res.audioDataUrl;
      wavBuf = Buffer.from(dUrl.slice('data:audio/wav;base64,'.length), 'base64');
    }
    assert.ok(wavBuf && wavBuf.length === 44 + fakePcm.length, `WAV 長度應為 ${44 + fakePcm.length}，實際: ${wavBuf ? wavBuf.length : 'null'}`);
    assert.strictEqual(wavBuf.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.strictEqual(wavBuf.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.strictEqual(wavBuf.subarray(12, 16).toString('ascii'), 'fmt ');
    assert.strictEqual(wavBuf.readUInt16LE(20), 1, 'WAV AudioFormat 應為 PCM (1)');
    assert.strictEqual(wavBuf.readUInt16LE(22), 1, 'WAV 應為單聲道 (1)');
    assert.strictEqual(wavBuf.readUInt32LE(24), 24000, 'WAV 取樣率應為 24000Hz');
    assert.strictEqual(wavBuf.readUInt16LE(34), 16, 'WAV 位元深度應為 16-bit');
    assert.strictEqual(wavBuf.subarray(36, 40).toString('ascii'), 'data');
    assert.strictEqual(wavBuf.readUInt32LE(40), fakePcm.length);

    // 缺少 Gemini Key 時必須明確回傳 ok: false、error: 'NO_API_KEY' 與 fallbackToLocal: true
    const noKeyRes = await ttsFn(
      { text: '測試', voiceName: 'Kore', geminiApiKey: '' },
      { fetchImpl: async () => { throw new Error('不應呼叫 fetch'); } }
    );
    assert.strictEqual(noKeyRes.ok, false, 'Gemini TTS 缺少 API Key 必須回傳 ok: false');
    assert.strictEqual(noKeyRes.error, 'NO_API_KEY', 'Gemini TTS 缺少 API Key 錯誤碼應為 NO_API_KEY');
    assert.strictEqual(noKeyRes.fallbackToLocal, true, 'Gemini TTS 缺少 API Key 必須回傳 fallbackToLocal: true');
  });

  await runTest(cat, 'docs/themeHelper.js：6 組預設主題與 custom 5 色自訂配色皆輸出完整 CSS 變數並套用至 DOM', () => {
    const theme = loadUmdModule('docs/themeHelper.js', 'SmartOcrTheme');
    assert.ok(theme.THEME_PRESETS, 'docs/themeHelper.js 缺少 THEME_PRESETS');
    assert.strictEqual(typeof theme.resolveThemeTokens, 'function', 'docs/themeHelper.js 缺少 resolveThemeTokens');
    assert.strictEqual(typeof theme.applyThemeToDocument, 'function', 'docs/themeHelper.js 缺少 applyThemeToDocument');

    const presetIds = ['midnight', 'aurora-emerald', 'violet-nebula', 'amber-obsidian', 'daylight-clean', 'paper-warm'];
    for (const id of presetIds) {
      assert.ok(theme.THEME_PRESETS[id], `docs/themeHelper.js 缺少主題: ${id}`);
      const tokens = theme.resolveThemeTokens({ themePreset: id });
      const vars = (tokens && tokens.cssVars) || tokens || {};
      const varCount = Object.keys(vars).filter((k) => k.startsWith('--')).length;
      assert.ok(varCount >= 20, `主題 ${id} 輸出的 CSS 變數不足: ${varCount}`);
    }

    assert.strictEqual(theme.THEME_PRESETS.midnight.bgPrimary.toLowerCase(), '#0f172a');
    assert.strictEqual(theme.THEME_PRESETS.midnight.accentColor.toLowerCase(), '#38bdf8');
    assert.strictEqual(theme.resolveThemeTokens({ themePreset: 'daylight-clean' }).isLight, true);

    const applied = {};
    const mockRoot = { dataset: {}, style: { setProperty: (k, v) => { applied[k] = v; } } };
    theme.applyThemeToDocument(
      {
        themePreset: 'custom',
        customTheme: {
          bgPrimary: '#ffffff',
          bgSurface: '#f8fafc',
          accentColor: '#0284c7',
          accentSecondary: '#6366f1',
          textPrimary: '#0f172a'
        }
      },
      mockRoot
    );
    assert.ok(Object.keys(applied).length >= 20, 'applyThemeToDocument 寫入之 CSS 變數不足');
    assert.strictEqual(mockRoot.dataset.themePreset, 'custom');
  });

  await runTest(cat, 'docs/aiClient.js 與 docs/kzCardRenderer.js：KZ 翻譯單字字根卡片＋例句與整句純翻譯驗證', async () => {
    const ai = loadUmdModule('docs/aiClient.js', 'SmartOcrAiClient');
    const card = loadUmdModule('docs/kzCardRenderer.js', 'SmartOcrKzCard');

    const mockFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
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
                      { en: 'The future remains unclear.', zh: '未來仍不明朗。' }
                    ]
                  })
                }
              ]
            }
          }
        ]
      })
    });

    const wordData = await ai.kzTranslate(
      { selectedText: 'unclear' },
      { geminiApiKey: 'AIzaSyPwaTest', geminiModel: 'gemini-2.5-flash-lite' },
      { fetchImpl: mockFetch }
    );
    assert.strictEqual(wordData.mode, 'word');
    assert.strictEqual(wordData.morphemes.length, 2);
    assert.strictEqual(wordData.examples.length, 2);

    const wordHtml = card.buildKzCardHtml(wordData);
    assert.ok(wordHtml.includes('kz-seg-prefix') && wordHtml.includes('kz-seg-root') && wordHtml.includes('記憶技巧'));
    assert.ok(wordHtml.includes('kz-ex-speak-btn') && wordHtml.includes('kz-ex-copy-btn') && wordHtml.includes('kz-save-gdocs-btn'));

    const sentHtml = card.buildKzCardHtml({ mode: 'sentence', translation: '這是純粹的翻譯結果。' });
    assert.ok(sentHtml.includes('kz-sentence-card') && sentHtml.includes('kz-save-gdocs-btn') && !sentHtml.includes('kz-examples-box'));

    // 驗證 PWA Google Docs 同步客戶端（預設文件名稱「單字卡」、text/plain 防 CORS preflight、捲軸置頂）
    assert.strictEqual(ai.DEFAULT_GOOGLE_DOCS_NAME, '單字卡');
    assert.ok(ai.getGoogleDocsAppsScript().includes('insertTable(0'), 'PWA 內建 Apps Script 必須將最新卡片插在最上方');
    let sentBody = null;
    const mockGdocsFetch = async (_url, opts) => {
      sentBody = JSON.parse(opts.body);
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, docName: sentBody.docName, docUrl: 'https://docs.google.com/document/d/pwa/edit' }) };
    };
    const saveRes = await ai.saveCardToGoogleDocs(
      { kzData: wordData, sourceText: 'unclear' },
      { googleDocsName: '單字卡', googleDocsWebAppUrl: 'https://script.google.com/macros/s/AKfycbPwa/exec' },
      { fetchImpl: mockGdocsFetch }
    );
    assert.strictEqual(saveRes.ok, true);
    assert.strictEqual(sentBody.docName, '單字卡');

    const pwaAppJs = fs.readFileSync(path.join(DOCS_DIR, 'app.js'), 'utf8');
    assert.ok(pwaAppJs.includes("scrollIntoView({ behavior: 'auto', block: 'start' })"), 'PWA 翻譯卡片渲染後必須將捲軸置頂至卡片開頭');
  });
}

// ============================================================================
// 3. HTML / CSS / JS 整合與強制規範合規檢查
// ============================================================================
async function testIntegrationAndCompliance() {
  const cat = '整合與強制規範';

  await runTest(cat, 'docs/ 下全部 JS 檔案 (app.js / aiClient.js / themeHelper.js / kzCardRenderer.js / sw.js) 語法零錯誤', () => {
    for (const file of ['app.js', 'aiClient.js', 'themeHelper.js', 'kzCardRenderer.js', 'sw.js']) {
      const full = path.join(DOCS_DIR, file);
      assert.ok(fs.existsSync(full), `缺少 docs/${file}`);
      execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
    }
  });

  await runTest(cat, 'docs/index.html 具備完整 iOS PWA meta 與安全區/Service Worker 設定', () => {
    const html = fs.readFileSync(path.join(DOCS_DIR, 'index.html'), 'utf8');
    assert.ok(/viewport-fit=cover/i.test(html), 'index.html 缺少 viewport-fit=cover');
    assert.ok(/apple-mobile-web-app-capable/i.test(html), 'index.html 缺少 apple-mobile-web-app-capable');
    assert.ok(/apple-touch-icon/i.test(html) && /apple-touch-icon-180\.png/i.test(html), 'index.html 缺少 apple-touch-icon-180.png');
    assert.ok(/manifest\.webmanifest/i.test(html), 'index.html 缺少 manifest.webmanifest 連結');
    assert.ok(/themeHelper\.js/i.test(html) && /aiClient\.js/i.test(html) && /kzCardRenderer\.js/i.test(html) && /app\.js/i.test(html), 'index.html 缺少核心腳本引入');
  });

  await runTest(cat, 'docs/app.js 存取的所有 DOM ID 皆 100% 存在於 docs/index.html', () => {
    const html = fs.readFileSync(path.join(DOCS_DIR, 'index.html'), 'utf8');
    const js = fs.readFileSync(path.join(DOCS_DIR, 'app.js'), 'utf8');

    const htmlIds = new Set([...html.matchAll(/\bid=["']([^"']+)["']/g)].map((m) => m[1]));
    const referencedIds = new Set([
      ...[...js.matchAll(/document\.getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]),
      ...[...js.matchAll(/(?:^|[^\w$.])\$\(\s*['"]([^'"]+)['"]\s*\)/gm)].map((m) => m[1])
    ]);

    assert.ok(referencedIds.size >= 15, `app.js 存取之 DOM ID 數量異常偏少: ${referencedIds.size}`);
    const missing = [...referencedIds].filter((id) => !htmlIds.has(id));
    assert.strictEqual(missing.length, 0, `docs/index.html 缺少 app.js 引用的 DOM ID: ${missing.join(', ')}`);
  });

  await runTest(cat, 'docs/index.html AI 模型選單嚴格符合強制清單（預設 gemini-2.5-flash-lite、無冗餘 3.x）', () => {
    const html = fs.readFileSync(path.join(DOCS_DIR, 'index.html'), 'utf8');
    const expectedModels = [
      'gemini-2.5-flash-lite',
      'gemini-2.5-flash',
      'gemini-4.0-hydrogen',
      'gemini-4.0-flash-lite',
      'gemini-4.0-flash',
      'gemini-3.8-flash-lite',
      'gpt-4o-mini',
      'gpt-4.1-nano',
      '__custom__'
    ];

    for (const m of expectedModels) {
      const rx = new RegExp(`<option[^>]*value=["']${m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`, 'i');
      assert.ok(rx.test(html), `docs/index.html 缺少必要 AI 模型選項: ${m}`);
    }

    assert.ok(
      /<option[^>]*value=["']gemini-2\.5-flash-lite["'][^>]*\bselected\b|<option[^>]*\bselected\b[^>]*value=["']gemini-2\.5-flash-lite["']/i.test(html),
      'docs/index.html 必須預設選中 gemini-2.5-flash-lite'
    );

    // 檢查 3.x 模型嚴格僅限 gemini-3.8-flash-lite
    const all3x = [...html.matchAll(/value=["'](gemini-3\.[^"']+)["']/gi)].map((m) => m[1]);
    for (const m3 of all3x) {
      assert.strictEqual(m3, 'gemini-3.8-flash-lite', `docs/index.html 禁止包含非 Flash-Lite 的 3.x 模型: ${m3}`);
    }

    // 確認 model select 不含額外冗餘模型
    const selectMatch = html.match(/<select[^>]*id=["'][^"']*model[^"']*["'][^>]*>([\s\S]*?)<\/select>/i);
    assert.ok(selectMatch, 'docs/index.html 找不到 AI 模型 <select>');
    const actualModels = [...selectMatch[1].matchAll(/<option[^>]*value=["']([^"']+)["']/gi)].map((m) => m[1]);
    for (const v of actualModels) {
      assert.ok(expectedModels.includes(v), `docs/index.html 模型選單包含規定以外的冗餘模型: ${v}`);
    }
  });

  await runTest(cat, 'docs/、README.md 與 workflow 嚴禁簡體中文與簡體語系代碼', () => {
    const filesToScan = [
      ...collectDocsTextFiles(DOCS_DIR),
      path.join(ROOT_DIR, 'README.md'),
      path.join(ROOT_DIR, '.github/workflows/build-desktop.yml')
    ];
    // 使用跳脫序列表示禁止之簡體語系代碼與簡體詞彙，避免被外層測試掃描誤判
    const forbiddenRegex = /\x7a\x68[-_]\x43\x4e|\u7b80\u4f53|\u8bbe\u7f6e|\u8bc6\u522b|\u622a\u56fe|\u5feb\u6377\u952e|\u8bed\u97f3|\u590d\u5236|\u6a21\u578b\u9009\u62e9|\u5173\u95ed|\u91cd\u8bd5/i;
    const violations = [];
    for (const file of filesToScan) {
      if (!fs.existsSync(file)) continue;
      const match = fs.readFileSync(file, 'utf8').match(forbiddenRegex);
      if (match) {
        violations.push(`${path.relative(ROOT_DIR, file)} (發現: "${match[0]}")`);
      }
    }
    assert.strictEqual(violations.length, 0, `發現違規簡體字或簡體語系代碼：\n${violations.join('\n')}`);
  });

  await runTest(cat, '語音發音使用 Google + localService 優先排序且無外部機械 TTS 網址', () => {
    const appJs = fs.readFileSync(path.join(DOCS_DIR, 'app.js'), 'utf8');
    const aiJs = fs.readFileSync(path.join(DOCS_DIR, 'aiClient.js'), 'utf8');
    const bannedTtsUrl = /translate\.google\.[^/'"]+\/translate_tts|ttsmp3|voicerss|responsivevoice/i;

    assert.ok(/speechSynthesis/.test(appJs), 'docs/app.js 必須實作 window.speechSynthesis 地端語音');
    assert.ok(/Google/i.test(appJs) && /localService/.test(appJs), 'docs/app.js 必須優先排序 Google + localService 地端語音');
    assert.ok(!bannedTtsUrl.test(appJs) && !bannedTtsUrl.test(aiJs), '嚴禁出現任何外部機械式 TTS 網址');
  });

  await runTest(cat, 'docs/app.js 框選放開當下同步將無損 PNG 裁切圖片寫入系統剪貼簿', () => {
    const appJs = fs.readFileSync(path.join(DOCS_DIR, 'app.js'), 'utf8');
    assert.ok(appJs.includes('cropImageToPngBlob'), 'docs/app.js 必須實作 cropImageToPngBlob');
    assert.ok(appJs.includes('copyCroppedRegionToClipboard'), 'docs/app.js 必須實作 copyCroppedRegionToClipboard');
    assert.ok(/new\s+ClipboardItem\s*\(\s*\{\s*['"]image\/png['"]/.test(appJs), '必須使用 ClipboardItem 寫入 image/png 至系統剪貼簿');
    const finishIdx = appJs.indexOf('const finishDrag = async');
    const clipCallIdx = appJs.indexOf('copyCroppedRegionToClipboard(cropRectNorm)', finishIdx);
    const ocrCallIdx = appJs.indexOf('await triggerCropOcr(false)', finishIdx);
    assert.ok(finishIdx > 0 && clipCallIdx > finishIdx && ocrCallIdx > clipCallIdx, 'finishDrag 必須在 await triggerCropOcr 前同步呼叫 copyCroppedRegionToClipboard 以保留 Safari 手勢授權');
  });

  await runTest(cat, 'docs/app.css 符合設計底線（CSS 變數、overflow-x: clip、prefers-reduced-motion、無 transition: all）', () => {
    const css = fs.readFileSync(path.join(DOCS_DIR, 'app.css'), 'utf8');
    assert.ok(/var\(--[a-z0-9-]+/i.test(css), 'docs/app.css 必須使用 CSS 變數');
    assert.ok(/overflow-x\s*:\s*clip/i.test(css), 'docs/app.css 必須對 html/body 設定 overflow-x: clip');
    assert.ok(/prefers-reduced-motion\s*:\s*reduce/i.test(css), 'docs/app.css 必須加上 prefers-reduced-motion: reduce 降級');
    assert.ok(!/transition\s*:\s*all\b/i.test(css), 'docs/app.css 嚴禁使用 transition: all');
    assert.ok(/safe-area-inset/i.test(css), 'docs/app.css 必須使用 env(safe-area-inset-*) 適配 iPhone 動態島與 Home 條');
    assert.ok(/touch-action\s*:\s*none/i.test(css), 'docs/app.css 觸控畫布應設 touch-action: none');
  });

  await runTest(cat, 'GitHub Actions workflow 與 README.md 正確整合 PWA 說明且保留桌面建置規則', () => {
    const wf = fs.readFileSync(path.join(ROOT_DIR, '.github/workflows/build-desktop.yml'), 'utf8');
    assert.ok(/paths-ignore/i.test(wf) && /docs\/\*\*/.test(wf), 'workflow 應在 push 加上 paths-ignore: docs/**');
    assert.ok(wf.includes('windows-latest') && wf.includes('macos-latest'), 'workflow 不可遺失雙平台建置設定');
    assert.ok(wf.includes('package-mac-portable.sh') && wf.includes('Portable.zip'), 'workflow 不可遺失 macOS 行動免安裝版設定');

    const readme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8');
    assert.ok(/iPhone|iPad/.test(readme) && /GitHub Pages/i.test(readme), 'README.md 應包含 iPhone / iPad PWA 與 GitHub Pages 說明');
  });
}

// ============================================================================
// 4. 既有機制與原始專案未受影響保護檢查
// ============================================================================
async function testExistingProjectsProtected() {
  const cat = '既有專案保護';

  await runTest(cat, '桌面版 src/ 核心檔案完整且語法零錯誤', () => {
    for (const rel of ['src/main/main.js', 'src/main/aiService.js', 'src/preload/preload.js', 'src/renderer/overlay.js', 'src/renderer/kzCardRenderer.js']) {
      const full = path.join(ROOT_DIR, rel);
      assert.ok(fs.existsSync(full), `缺少桌面版核心檔案: ${rel}`);
      execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
    }
  });

  await runTest(cat, 'smart-screen-ocr-gemini/ 原始 Chrome 擴充功能 9 個檔案 SHA-256 100% 未變動', () => {
    if (!fs.existsSync(ORIGINAL_EXT_DIR)) {
      if (process.env.CI) return;
      assert.fail(`找不到原始擴充功能目錄: ${ORIGINAL_EXT_DIR}`);
    }
    const expectedHashes = {
      'background.js': 'F71B0153E6857E908FE04A0F5FADC1AE46C782F4E8A4BBA72EE7C8E501EA3084',
      'content.js': '53EC13CD8FB04E3AF66FF13B37A2FBCD6C194B57D263561C9FEBDF6B35331911',
      'manifest.json': 'AA2D60DAB5C6359E9016FE8DC7A05ACEE6697E464871F88994D27A39E7F43360',
      'options.html': '228F6042EAAE8A1D072CE4E97F98F9195BA08EEB942F720D6A2C3E73C6B2E6B3',
      'options.js': '4289DEDC9010000C76655BFC6DA97679F065474B8F73D7C235FD9FD174410591',
      'README.md': '709B3FB74494E59B3B1B97F498FD14C9973A766AF2D27D8EF6F96B31E1B9AC58',
      'icons/icon128.png': '5B6ADE9E8FB6072FED31D81114C0F5EC28E5C82A0C0064090852E482338B5C8B',
      'icons/icon16.png': '274D22EA96BB77832E606D2B0272BBEE5BBE061DC2B2535E2A77143A569745C6',
      'icons/icon48.png': '2524AE8C5427F06E7B38ECCA30BF84E244C728DE99E0AC76D824EB51CE245210'
    };

    for (const [rel, expected] of Object.entries(expectedHashes)) {
      const full = path.join(ORIGINAL_EXT_DIR, rel);
      assert.ok(fs.existsSync(full), `原始檔案遺失: ${rel}`);
      assert.strictEqual(sha256File(full), expected, `原始擴充功能檔案遭修改: ${rel}`);
    }
  });
}

// ============================================================================
// 主執行進入點
// ============================================================================
async function main() {
  console.log('\n📱 Smart Screen OCR - iPhone / iPad PWA 自動化測試套件啟動...\n');

  await testPwaAssetsAndConfig();
  await testCoreModules();
  await testIntegrationAndCompliance();
  await testExistingProjectsProtected();

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;

  console.log('\n============================================================');
  console.log(`📊 iOS PWA 測試總結：共 ${results.length} 項｜✅ 通過 ${passed} 項｜❌ 失敗 ${failed} 項`);
  console.log('============================================================\n');

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('測試執行器發生未預期錯誤:', err);
  process.exit(1);
});
