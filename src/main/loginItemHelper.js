// loginItemHelper.js - 跨平台開機自動啟動設定與 Windows 可攜版路徑修復輔助模組
// 解決 electron-builder Portable .exe 每次啟動解壓至 AppData\Local\Temp 造成登錄檔路徑失效的問題

'use strict';

const { execFileSync } = require('child_process');

// Windows 目前使用者的開機啟動登錄檔機碼路徑
const WINDOWS_RUN_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

// 開機自動啟動時附加的靜默啟動參數（常駐系統匣，不主動彈出設定視窗）
const AUTOSTART_ARG = '--autostart';

/**
 * 解析實際應註冊至系統開機啟動項目的執行檔路徑
 * - Windows (`win32`)：若為 electron-builder 可攜版 (存在 PORTABLE_EXECUTABLE_FILE)，
 *   優先採用真實可攜版 .exe 路徑，避免寫入關閉即刪除的 AppData\Local\Temp 暫存路徑。
 * - macOS (`darwin`) 與其他平台：直接回傳 execPath。
 * @param {{ platform?: string, execPath?: string, env?: object }} [options]
 * @returns {string} 執行檔完整路徑
 */
function resolveLoginExecutablePath(options = {}) {
  const platform = options.platform || process.platform;
  const execPath = typeof options.execPath === 'string'
    ? options.execPath.trim()
    : (process.execPath || '').trim();
  const env = options.env || process.env || {};

  if (platform === 'win32') {
    const portableFile = typeof env.PORTABLE_EXECUTABLE_FILE === 'string'
      ? env.PORTABLE_EXECUTABLE_FILE.trim()
      : '';
    if (portableFile) {
      return portableFile;
    }
  }

  return execPath;
}

/**
 * 建構傳入 Electron app.setLoginItemSettings(...) 的跨平台參數物件
 * - Windows：顯式指定真實 path 與 args: ['--autostart']，確保含空白路徑自動加雙引號且開機靜默常駐。
 * - macOS：指定 openAsHidden: true，讓開機自動啟動時隱藏於選單列。
 * @param {boolean} enabled - 是否啟用開機自動啟動
 * @param {{ platform?: string, execPath?: string, env?: object }} [options]
 * @returns {object} Electron LoginItemSettings 參數物件
 */
function buildLoginItemSettings(enabled, options = {}) {
  const platform = options.platform || process.platform;
  const openAtLogin = Boolean(enabled);

  if (platform === 'win32') {
    const resolvedPath = resolveLoginExecutablePath(options);
    return {
      openAtLogin,
      path: resolvedPath,
      args: [AUTOSTART_ARG]
    };
  }

  if (platform === 'darwin') {
    return {
      openAtLogin,
      openAsHidden: true
    };
  }

  return { openAtLogin };
}

/**
 * 建構傳入 Electron app.getLoginItemSettings(...) 的查詢選項
 * 確保 Windows 查詢與寫入完全對齊同一組 path 與 args
 * @param {{ platform?: string, execPath?: string, env?: object }} [options]
 * @returns {object}
 */
function buildLoginItemQueryOptions(options = {}) {
  const platform = options.platform || process.platform;

  if (platform === 'win32') {
    const resolvedPath = resolveLoginExecutablePath(options);
    return {
      path: resolvedPath,
      args: [AUTOSTART_ARG]
    };
  }

  return {};
}

/**
 * 判斷本次啟動是否為系統開機自動觸發的靜默啟動
 * - 任一平台若啟動參數 argv 包含 '--autostart'，即為靜默啟動
 * - macOS 若 loginItemSettings.wasOpenedAtLogin === true，亦為靜默啟動
 * @param {{ argv?: string[], platform?: string, loginItemSettings?: object }} [options]
 * @returns {boolean}
 */
function isSilentAutoStart(options = {}) {
  const argv = Array.isArray(options.argv) ? options.argv : process.argv;
  const platform = options.platform || process.platform;
  const loginItemSettings = options.loginItemSettings || null;

  if (argv.includes(AUTOSTART_ARG)) {
    return true;
  }

  if (platform === 'darwin' && Boolean(loginItemSettings && loginItemSettings.wasOpenedAtLogin)) {
    return true;
  }

  return false;
}

/**
 * 判斷 Windows Run 登錄檔數值是否為舊版可攜版殘留的失效暫存路徑
 * 條件：路徑位於 \AppData\Local\Temp\ 底下且指向 Smart Screen OCR.exe
 * @param {string} val - 登錄檔數值字串
 * @returns {boolean}
 */
function isStaleTempPortableRegistryValue(val) {
  if (typeof val !== 'string' || !val.trim()) {
    return false;
  }
  const normalized = val.replace(/\//g, '\\');
  return /\\appdata\\local\\temp\\[^"\r\n]*smart screen ocr\.exe/i.test(normalized);
}

/**
 * 清理 Windows HKCU\...\Run 登錄檔中舊版殘留的失效暫存路徑項目（例如 electron.app.Electron 指向 Temp）
 * 若 alsoRemoveLegacyName 為 true（取消勾選開機啟動時），也會移除指向本應用程式的舊 electron.app.Electron 鍵值
 * 全程包覆在 try/catch 中，絕不中斷主程序運作
 * @param {{ platform?: string, alsoRemoveLegacyName?: boolean, execFileSyncImpl?: Function }} [options]
 * @returns {string[]} 已移除的登錄檔值名稱清單
 */
function cleanupStaleWindowsRunEntries(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32') {
    return [];
  }

  const runExecFileSync = options.execFileSyncImpl || execFileSync;
  const alsoRemoveLegacyName = Boolean(options.alsoRemoveLegacyName);
  const removedNames = [];

  try {
    const stdout = runExecFileSync('reg', ['query', WINDOWS_RUN_REG_KEY], {
      encoding: 'utf8',
      windowsHide: true
    });

    const lines = String(stdout || '').split(/\r?\n/);
    for (const line of lines) {
      // reg query 輸出格式：<縮排><值名稱>    REG_SZ    <數值資料>
      const match = /^\s+(.+?)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/i.exec(line);
      if (!match) continue;

      const valueName = match[1].trim();
      const valueData = match[2].trim();

      const isStaleTemp = isStaleTempPortableRegistryValue(valueData);
      const isLegacyAppEntry =
        alsoRemoveLegacyName &&
        valueName.toLowerCase() === 'electron.app.electron' &&
        /smart screen ocr/i.test(valueData);

      if (isStaleTemp || isLegacyAppEntry) {
        try {
          runExecFileSync('reg', ['delete', WINDOWS_RUN_REG_KEY, '/v', valueName, '/f'], {
            encoding: 'utf8',
            windowsHide: true
          });
          removedNames.push(valueName);
        } catch {
          // 單一項目刪除失敗不影響其餘流程
        }
      }
    }
  } catch {
    // 查詢登錄檔失敗或機碼不存在時安全略過
  }

  return removedNames;
}

module.exports = {
  AUTOSTART_ARG,
  WINDOWS_RUN_REG_KEY,
  resolveLoginExecutablePath,
  buildLoginItemSettings,
  buildLoginItemQueryOptions,
  isSilentAutoStart,
  isStaleTempPortableRegistryValue,
  cleanupStaleWindowsRunEntries
};
