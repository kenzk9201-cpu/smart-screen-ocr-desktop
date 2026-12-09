// googleDocsService.js - Google Docs 單字卡自動同步服務（桌面主程序版）
// 透過 Google Apps Script Web App 將 KZ 單字卡或整句翻譯直接插入使用者指定之 Google Docs 文件最上方

'use strict';

const fs = require('fs');
const path = require('path');

// 預設儲存的 Google Docs 文件名稱
const DEFAULT_GOOGLE_DOCS_NAME = '單字卡';

// Apps Script 腳本參考檔路徑（亦內建 fallback 確保封裝後必能取得）
const APPS_SCRIPT_FILE_PATH = path.join(__dirname, '..', '..', 'scripts', 'google-docs-webapp.gs');

// 內建測試單字卡資料（於設定頁按下「測試寫入 Google Docs」時使用）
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

/**
 * 驗證 Google Apps Script Web App URL 格式是否正確
 * @param {string} rawUrl - 使用者填寫的 Web App 網址
 * @returns {{ valid: boolean, url: string, error: string }}
 */
function validateGoogleDocsWebAppUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url) {
    return {
      valid: false,
      url: '',
      error: 'NO_GDOCS_URL'
    };
  }
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[^/\s]+\/exec(?:\?.*)?$/i.test(url)) {
    return {
      valid: false,
      url,
      error: '網址格式不正確，請貼上以 https://script.google.com/macros/s/.../exec 結尾的網頁應用程式網址（非編輯器網址）。'
    };
  }
  return { valid: true, url, error: '' };
}

/**
 * 格式化目前時間字串（yyyy/MM/dd HH:mm）供寫入 Google Docs 卡片頁尾
 * @param {Date} [date]
 * @returns {string}
 */
function formatSavedTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 取得完整可一鍵複製貼上的 Google Apps Script 程式碼
 * @returns {string}
 */
function getGoogleDocsAppsScript() {
  try {
    if (fs.existsSync(APPS_SCRIPT_FILE_PATH)) {
      return fs.readFileSync(APPS_SCRIPT_FILE_PATH, 'utf8');
    }
  } catch {
    // 若找不到檔案則走內建精簡備援腳本
  }
  return `// 請從專案 scripts/google-docs-webapp.gs 取得完整腳本\nfunction doPost(e){return ContentService.createTextOutput(JSON.stringify({ok:false,error:'腳本檔案遺失'})).setMimeType(ContentService.MimeType.JSON);}`;
}

/**
 * 將 KZ 翻譯卡片送至使用者部署的 Google Apps Script Web App，自動插入指定 Google Docs 文件最上方
 * @param {{ kzData?: object, sourceText?: string, overrideDocName?: string, overrideWebAppUrl?: string, isTest?: boolean }} payload
 * @param {object} rawSettings - 應用程式設定物件
 * @param {{ fetchImpl?: Function }} [options] - 可選依賴注入（單元測試用）
 * @returns {Promise<{ ok: boolean, docId?: string, docName?: string, docUrl?: string, savedAt?: string, error?: string }>}
 */
async function saveCardToGoogleDocs(payload, rawSettings, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('執行環境缺少 fetch 函式，無法連線 Google Docs 服務');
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

  const savedAt = formatSavedTimestamp();
  const requestBody = JSON.stringify({
    docName,
    card,
    sourceText: String(payload?.sourceText || '').trim(),
    savedAt
  });

  // 採用 text/plain;charset=utf-8 傳送 JSON，與瀏覽器/iOS PWA 相同且免除 CORS preflight
  const response = await fetchImpl(urlCheck.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain;charset=utf-8'
    },
    redirect: 'follow',
    body: requestBody
  });

  const rawText = await response.text();
  if (!response.ok) {
    throw new Error(`Google Docs 同步失敗 (${response.status})：${rawText.slice(0, 120)}`);
  }

  let parsed = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('Google Apps Script 回傳非 JSON 格式，請確認部署權限「誰可以存取」已設為「所有人」。');
  }

  if (!parsed || !parsed.ok) {
    throw new Error(parsed?.error || 'Google Docs 寫入失敗，請檢查 Apps Script 授權狀態');
  }

  return {
    ok: true,
    docId: parsed.docId || '',
    docName: parsed.docName || docName,
    docUrl: parsed.docUrl || '',
    savedAt: parsed.savedAt || savedAt
  };
}

module.exports = {
  DEFAULT_GOOGLE_DOCS_NAME,
  SAMPLE_TEST_WORD_CARD,
  validateGoogleDocsWebAppUrl,
  formatSavedTimestamp,
  getGoogleDocsAppsScript,
  saveCardToGoogleDocs
};
