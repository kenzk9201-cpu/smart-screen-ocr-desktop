/**
 * Smart Screen OCR - iPhone / iPad 觸控版 PWA Service Worker
 * 功能說明：
 *   1. 離線快取 App 殼靜態資源（HTML / CSS / JS / Manifest / 圖示），提升 iOS 啟動速度並支援離線開啟介面。
 *   2. 對所有外部 AI API 請求（Google Gemini API、OpenAI 與自訂相容端點）一律直接走網路，嚴禁快取。
 *   3. 每次更新版本號時自動清理舊版快取，確保使用者取得最新功能。
 */

'use strict';

// 快取版本前綴與目前版本號（更新靜態檔案時遞增版本以觸發自動清舊快取）
const CACHE_PREFIX = 'smart-screen-ocr-pwa-';
const CACHE_NAME = `${CACHE_PREFIX}v5`;

// 離線 App 殼必備靜態資產清單
const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './app.css',
  './app.js',
  './themeHelper.js',
  './aiClient.js',
  './kzCardRenderer.js',
  './manifest.webmanifest',
  './icons/apple-touch-icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/favicon.png',
];

// 外部 AI API 主機與路徑特徵清單（一律不快取，直接向網路請求）
const EXTERNAL_API_HOSTS = [
  'generativelanguage.googleapis.com',
  'api.openai.com',
];

/**
 * 判斷請求是否屬於外部 AI API 或不可快取之動態介面
 * @param {Request} request - Fetch 請求物件
 * @returns {boolean} 若為外部 API 或非 GET 請求則回傳 true
 */
function shouldBypassCache(request) {
  // 所有非 GET 請求（例如 POST OCR / AI 對話 / TTS 合成）一律直接走網路
  if (request.method !== 'GET') {
    return true;
  }

  const url = new URL(request.url);

  // 非 http/https 協定（例如 data:、blob:、chrome-extension:）不介入快取
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return true;
  }

  // 明確排除 Gemini / OpenAI 外部 API 網域與常見 API 路徑
  if (
    EXTERNAL_API_HOSTS.includes(url.hostname) ||
    url.pathname.includes(':generateContent') ||
    url.pathname.includes('/v1/chat/completions')
  ) {
    return true;
  }

  // 所有跨網域請求（含使用者自訂 OpenAI Base URL）一律直接走網路絕不快取
  if (url.origin !== self.location.origin) {
    return true;
  }

  return false;
}

// 安裝事件：預先快取 App 殼所有靜態檔案並立即進入啟用階段
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

// 啟用事件：自動清除所有舊版快取並立即接管所有開啟中的頁面
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((oldKey) => caches.delete(oldKey))
        )
      )
      .then(() => self.clients.claim())
  );
});

// 攔截請求事件：外部 API 直接走網路；同源 App 殼採「網路優先、離線回退快取」策略
self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Gemini / OpenAI 等外部 API 與非 GET 請求一律直接走網路絕不快取
  if (shouldBypassCache(request)) {
    return;
  }

  event.respondWith(
    fetch(request)
      .then((networkResponse) => {
        // 僅快取成功的同源基本回應，確保快取內容完整有效
        if (networkResponse && networkResponse.ok && networkResponse.type === 'basic') {
          const responseClone = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(request, responseClone);
          });
        }
        return networkResponse;
      })
      .catch(async () => {
        // 離線或網路異常時，改由本機快取回應
        const cached = await caches.match(request, { ignoreSearch: true });
        if (cached) {
          return cached;
        }
        // 若為頁面導航請求（如 ?from=shortcut），回退至快取的 index.html
        if (request.mode === 'navigate') {
          return caches.match('./index.html');
        }
        return new Response('離線狀態下無法取得此資源', {
          status: 503,
          statusText: 'Service Unavailable',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      })
  );
});
