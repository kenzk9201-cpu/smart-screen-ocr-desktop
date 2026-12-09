// kzCardRenderer.js - KZ 翻譯格式卡片共用渲染模組（桌面版與自動化測試共用）
// 支援單字「字首/字根/字尾色塊＋音標詞性釋義＋記憶技巧＋2 句實用例句（附發音/複製）」與整句「純粹精簡翻譯」

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.SmartOcrKzCard = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
   * HTML 特殊字元安全跳脫，防止 XSS 注入
   * @param {string} str - 原始文字
   * @returns {string} 安全跳脫後的 HTML 字串
   */
  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * 跳脫正則表達式特殊字元
   * @param {string} str
   * @returns {string}
   */
  function escapeRegExp(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /**
   * 依詞素類型回傳標準繁體中文標籤（字首 / 字根 / 字尾）
   * @param {string} type
   * @returns {string}
   */
  function getMorphemeLabel(type) {
    if (type === 'prefix') return '字首';
    if (type === 'suffix') return '字尾';
    return '字根';
  }

  /**
   * 依詞素類型正規化型別名稱
   * @param {string} rawType
   * @returns {'prefix' | 'root' | 'suffix'}
   */
  function normalizeMorphemeType(rawType) {
    const t = String(rawType || '').trim().toLowerCase();
    if (t === 'prefix' || t === '字首') return 'prefix';
    if (t === 'suffix' || t === '字尾') return 'suffix';
    return 'root';
  }

  /**
   * 標亮記憶技巧中的字首／字尾片段（例如 un-），還原附圖視覺重點
   * @param {string} tip - 記憶技巧純文字
   * @param {Array<{type: string, part: string}>} morphemes - 詞素陣列
   * @returns {string} 帶重點標色之安全 HTML
   */
  function highlightMemoryTipHtml(tip, morphemes) {
    let html = escapeHtml(tip || '');
    if (!html || !Array.isArray(morphemes) || morphemes.length === 0) {
      return html;
    }

    // 優先標亮字首（紅字）與字尾（綠字）詞素標記（例如 un-、-ly）
    for (const m of morphemes) {
      const part = String(m?.part || '').trim();
      if (!part) continue;
      const type = normalizeMorphemeType(m.type);
      if (type === 'prefix') {
        const re = new RegExp(`(^|[\\s，,、。；;：:「(（])(${escapeRegExp(part)}-)`, 'i');
        html = html.replace(re, '$1<span class="kz-tip-prefix">$2</span>');
      } else if (type === 'suffix') {
        const re = new RegExp(`(^|[\\s，,、。；;：:「(（])(-${escapeRegExp(part)})`, 'i');
        html = html.replace(re, '$1<span class="kz-tip-suffix">$2</span>');
      }
    }
    return html;
  }

  /**
   * 在英文例句中以柔和底色標亮目標單字
   * @param {string} sentence - 英文例句
   * @param {string} word - 查詢的目標單字
   * @returns {string} 安全 HTML
   */
  function highlightWordInExample(sentence, word) {
    const safeSentence = escapeHtml(sentence || '');
    const cleanWord = String(word || '').trim();
    if (!cleanWord || cleanWord.length < 2) return safeSentence;

    const re = new RegExp(`\\b(${escapeRegExp(cleanWord)}[a-zA-Z]*)\\b`, 'gi');
    return safeSentence.replace(re, '<mark class="kz-ex-hl">$1</mark>');
  }

  /**
   * 將結構化 KZ 翻譯物件轉為乾淨純文字（供一鍵複製與多輪對話上下文使用）
   * @param {object} kzData - 結構化 KZ 翻譯資料
   * @returns {string}
   */
  function formatKzPlainText(kzData) {
    if (!kzData || typeof kzData !== 'object') return '';

    if (kzData.mode !== 'word') {
      return String(kzData.translation || '').trim();
    }

    const lines = [];
    const headerParts = [kzData.word, kzData.phonetic, kzData.pos, kzData.meaning]
      .map((s) => String(s || '').trim())
      .filter(Boolean);
    if (headerParts.length > 0) {
      lines.push(headerParts.join(' '));
    }

    if (kzData.memoryTip) {
      lines.push(`記憶技巧：${String(kzData.memoryTip).trim()}`);
    }

    if (Array.isArray(kzData.morphemes) && kzData.morphemes.length > 0) {
      const morphText = kzData.morphemes
        .map((m) => `[${m.label || getMorphemeLabel(normalizeMorphemeType(m.type))}] ${m.part} ${m.meaning || ''}`.trim())
        .join(' | ');
      lines.push(morphText);
    }

    if (Array.isArray(kzData.examples) && kzData.examples.length > 0) {
      lines.push('實用例句：');
      kzData.examples.slice(0, 2).forEach((ex, idx) => {
        if (ex?.en) {
          lines.push(`${idx + 1}. ${ex.en}`);
        }
        if (ex?.zh) {
          lines.push(`   ${ex.zh}`);
        }
      });
    }

    return lines.join('\n').trim();
  }

  /**
   * 產生 KZ 翻譯卡片 HTML 字串（完整還原字首/字根/字尾色塊、音標釋義、記憶技巧與 2 句例句）
   * @param {object} kzData - 結構化 KZ 翻譯結果
   * @returns {string} 卡片 HTML
   */
  function buildKzCardHtml(kzData) {
    if (!kzData || typeof kzData !== 'object') {
      return '<div class="kz-sentence-card"><div class="kz-sentence-text">（無翻譯內容）</div></div>';
    }

    // 整句／段落模式：極簡純粹翻譯，不夾雜任何多餘說明
    if (kzData.mode !== 'word') {
      const pureText = String(kzData.translation || '').trim() || '（無翻譯內容）';
      return `
        <div class="kz-sentence-card">
          <div class="kz-sentence-text">${escapeHtml(pureText)}</div>
          <div class="kz-card-footer-actions">
            <button class="kz-mini-btn kz-speak-translation-btn" type="button" title="朗讀翻譯內容">🔊 朗讀譯文</button>
            <button class="kz-mini-btn kz-copy-all-btn" type="button" title="複製翻譯文字">📋 複製翻譯</button>
            <button class="kz-mini-btn kz-save-gdocs-btn" type="button" title="將翻譯卡片儲存到 Google Docs（最新插在最上方）">📄 存到 Google Docs</button>
          </div>
        </div>
      `;
    }

    // 單字模式：色塊字根拆解卡片 + 2 句實用例句
    const word = String(kzData.word || '').trim();
    const phonetic = String(kzData.phonetic || '').trim();
    const pos = String(kzData.pos || '').trim();
    const meaning = String(kzData.meaning || '').trim();
    const memoryTip = String(kzData.memoryTip || '').trim();

    const rawMorphemes = Array.isArray(kzData.morphemes) && kzData.morphemes.length > 0
      ? kzData.morphemes
      : [{ type: 'root', label: '字根', part: word, meaning: '核心字幹' }];

    const morphemes = rawMorphemes
      .filter((m) => m && String(m.part || '').trim())
      .map((m) => {
        const type = normalizeMorphemeType(m.type);
        return {
          type,
          label: String(m.label || getMorphemeLabel(type)).trim(),
          part: String(m.part || '').trim(),
          meaning: String(m.meaning || '').trim()
        };
      });

    // 左上角無縫拼接字首／字根／字尾色塊（如 [un][clear]）
    const blocksHtml = morphemes
      .map((m) => `<span class="kz-seg kz-seg-${m.type}">${escapeHtml(m.part)}</span>`)
      .join('');

    // 下方字首／字根／字尾膠囊拆解小卡
    const chipsHtml = morphemes
      .map(
        (m) => `
          <div class="kz-morpheme-chip">
            <span class="kz-m-tag kz-m-${m.type}">${escapeHtml(m.label)}</span>
            <strong class="kz-m-part">${escapeHtml(m.part)}</strong>
            <span class="kz-m-meaning">${escapeHtml(m.meaning)}</span>
          </div>
        `
      )
      .join('');

    // 2 句實用例句（每句皆附獨立 🔊 發音與 📋 複製按鈕）
    const examples = Array.isArray(kzData.examples)
      ? kzData.examples.filter((ex) => ex && (ex.en || ex.zh)).slice(0, 2)
      : [];

    const examplesHtml = examples.length > 0
      ? `
        <div class="kz-examples-box">
          <div class="kz-examples-title">實用例句</div>
          ${examples
            .map(
              (ex, idx) => `
                <div class="kz-example-item" data-ex-index="${idx}">
                  <div class="kz-example-en-row">
                    <div class="kz-example-en">${idx + 1}. ${highlightWordInExample(ex.en || '', word)}</div>
                    <div class="kz-example-btns">
                      <button class="kz-icon-btn kz-ex-speak-btn" type="button" data-ex-index="${idx}" title="發音此例句" aria-label="發音此例句">🔊</button>
                      <button class="kz-icon-btn kz-ex-copy-btn" type="button" data-ex-index="${idx}" title="複製此例句" aria-label="複製此例句">📋</button>
                    </div>
                  </div>
                  ${ex.zh ? `<div class="kz-example-zh">${escapeHtml(ex.zh)}</div>` : ''}
                </div>
              `
            )
            .join('')}
        </div>
      `
      : '';

    return `
      <div class="kz-card">
        <div class="kz-word-top">
          <div class="kz-word-blocks" title="${escapeHtml(word)}">${blocksHtml}</div>
          <div class="kz-word-meta">
            <div class="kz-word-head">
              ${phonetic ? `<span class="kz-phonetic">${escapeHtml(phonetic)}</span>` : ''}
              ${pos ? `<em class="kz-pos">${escapeHtml(pos)}</em>` : ''}
              ${meaning ? `<span class="kz-meaning">${escapeHtml(meaning)}</span>` : ''}
              <button class="kz-icon-btn kz-speak-word-btn" type="button" title="發音單字" aria-label="發音單字">🔊</button>
            </div>
            ${
              memoryTip
                ? `<div class="kz-tip-row"><span class="kz-tip-badge">記憶技巧</span><span class="kz-tip-text">${highlightMemoryTipHtml(memoryTip, morphemes)}</span></div>`
                : ''
            }
          </div>
        </div>
        <div class="kz-morpheme-list">${chipsHtml}</div>
        ${examplesHtml}
        <div class="kz-card-footer-actions">
          <button class="kz-mini-btn kz-copy-all-btn" type="button">📋 複製單字卡片</button>
          <button class="kz-mini-btn kz-save-gdocs-btn" type="button" title="將此單字卡儲存到 Google Docs（最新插在最上方）">📄 存到 Google Docs</button>
        </div>
      </div>
    `;
  }

  /**
   * 將 KZ 翻譯卡片掛載進指定容器元素，並綁定發音與複製互動回呼
   * @param {HTMLElement} containerEl - 目標氣泡或容器 DOM
   * @param {object} kzData - 結構化 KZ 翻譯結果
   * @param {{ onSpeak?: Function, onCopy?: Function }} [handlers] - 外部發音與複製回呼
   */
  function renderKzCardInto(containerEl, kzData, handlers = {}) {
    if (!containerEl) return;
    const onSpeak = typeof handlers.onSpeak === 'function' ? handlers.onSpeak : () => {};
    const onCopy = typeof handlers.onCopy === 'function' ? handlers.onCopy : () => {};
    const onSaveGoogleDocs = typeof handlers.onSaveGoogleDocs === 'function' ? handlers.onSaveGoogleDocs : null;

    containerEl.classList.add('kz-bubble-host');
    containerEl.innerHTML = buildKzCardHtml(kzData);

    const plainText = formatKzPlainText(kzData);

    // 複製全部按鈕
    const copyAllBtn = containerEl.querySelector('.kz-copy-all-btn');
    if (copyAllBtn) {
      copyAllBtn.addEventListener('click', () => {
        onCopy(plainText, kzData.mode === 'word' ? '✅ 已複製 KZ 單字卡片！' : '✅ 已複製翻譯結果！');
      });
    }

    // 儲存到 Google Docs 按鈕（防止連點重複寫入，顯示即時儲存進度）
    const saveGdocsBtn = containerEl.querySelector('.kz-save-gdocs-btn');
    if (saveGdocsBtn && onSaveGoogleDocs) {
      saveGdocsBtn.addEventListener('click', async () => {
        if (saveGdocsBtn.disabled) return;
        const originalText = saveGdocsBtn.textContent;
        saveGdocsBtn.disabled = true;
        saveGdocsBtn.textContent = '⏳ 儲存中...';
        try {
          const ok = await onSaveGoogleDocs(kzData, saveGdocsBtn);
          if (ok) {
            saveGdocsBtn.textContent = '✅ 已存至 Google Docs';
            setTimeout(() => {
              saveGdocsBtn.disabled = false;
              saveGdocsBtn.textContent = originalText;
            }, 2200);
          } else {
            saveGdocsBtn.disabled = false;
            saveGdocsBtn.textContent = originalText;
          }
        } catch {
          saveGdocsBtn.disabled = false;
          saveGdocsBtn.textContent = originalText;
        }
      });
    }

    // 整句模式：朗讀譯文按鈕
    const speakTransBtn = containerEl.querySelector('.kz-speak-translation-btn');
    if (speakTransBtn) {
      speakTransBtn.addEventListener('click', () => {
        const text = String(kzData.translation || '').trim();
        if (text) onSpeak(text);
      });
    }

    // 單字模式：發音單字按鈕
    const speakWordBtn = containerEl.querySelector('.kz-speak-word-btn');
    if (speakWordBtn && kzData.word) {
      speakWordBtn.addEventListener('click', () => {
        onSpeak(String(kzData.word).trim());
      });
    }

    // 單字模式：例句個別發音與複製按鈕
    const examples = Array.isArray(kzData.examples) ? kzData.examples.slice(0, 2) : [];
    containerEl.querySelectorAll('.kz-ex-speak-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-ex-index'));
        const ex = examples[idx];
        if (ex && ex.en) {
          onSpeak(String(ex.en).trim());
        }
      });
    });

    containerEl.querySelectorAll('.kz-ex-copy-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-ex-index'));
        const ex = examples[idx];
        if (ex) {
          const text = [ex.en, ex.zh].filter(Boolean).join('\n').trim();
          onCopy(text, '✅ 已複製例句！');
        }
      });
    });
  }

  return {
    escapeHtml,
    getMorphemeLabel,
    normalizeMorphemeType,
    highlightMemoryTipHtml,
    highlightWordInExample,
    formatKzPlainText,
    buildKzCardHtml,
    renderKzCardInto
  };
});
