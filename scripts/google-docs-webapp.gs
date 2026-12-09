/**
 * Smart Screen OCR - Google Docs 單字卡自動同步腳本 (Google Apps Script)
 *
 * 30 秒部署步驟：
 * 1. 前往 https://script.new 建立新專案，刪除預設程式碼後貼上本檔全部內容。
 * 2. 點擊右上角「部署」→「新增部署作業」→ 類型選「網頁應用程式」。
 * 3. 「執行身分」選「我」，「誰可以存取」選「所有人」→ 按「部署」並完成 Google 授權。
 * 4. 複製產出的網頁應用程式網址（https://script.google.com/macros/s/.../exec），
 *    貼回 Smart Screen OCR（Windows / Mac 桌面版或 iPhone / iPad PWA）的設定頁面即可！
 */

/**
 * 處理 GET 探測請求，方便於瀏覽器驗證部署是否生效
 */
function doGet() {
  return buildJsonResponse({
    ok: true,
    service: 'Smart Screen OCR Google Docs Sync',
    message: 'Web App 運作正常，請於 Smart Screen OCR 設定頁貼上此網址。'
  });
}

/**
 * 處理 POST 請求：將 KZ 單字卡或整句翻譯插入指定 Google Docs 文件最上方
 */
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

    // 將最新卡片以獨立外框表格插入文件最上方（索引 0），方便複習無需捲動到底
    var cardTable = body.insertTable(0, [['']]);
    cardTable.setBorderColor('#cbd5e1');
    cardTable.setBorderWidth(1);

    var cell = cardTable.getCell(0, 0);
    cell.setBackgroundColor('#ffffff');
    cell.setPaddingTop(10);
    cell.setPaddingBottom(10);
    cell.setPaddingLeft(12);
    cell.setPaddingRight(12);

    if (card.mode === 'word') {
      renderWordCardInCell(cell, card, savedAt);
    } else {
      renderSentenceCardInCell(cell, card, sourceText, savedAt);
    }

    // 在卡片表格下方插入空白間距段，避免多張卡片緊黏在一起
    var spacer = body.insertParagraph(1, '');
    spacer.setSpacingBefore(0);
    spacer.setSpacingAfter(6);

    doc.saveAndClose();

    return buildJsonResponse({
      ok: true,
      docId: doc.getId(),
      docName: doc.getName(),
      docUrl: doc.getUrl(),
      savedAt: savedAt
    });
  } catch (err) {
    return buildJsonResponse({
      ok: false,
      error: (err && err.message) ? err.message : String(err)
    });
  } finally {
    try {
      lock.releaseLock();
    } catch (_) {}
  }
}

/**
 * 依文件名稱尋找既有 Google Docs（排除垃圾桶）；若不存在則自動新建
 */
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

/**
 * 依詞素類型取得對應 KZ 色塊背景色（字首紅 / 字根藍 / 字尾綠）
 */
function getMorphemeColor(type) {
  var t = String(type || '').toLowerCase();
  if (t === 'prefix' || t === '字首') return '#c01818';
  if (t === 'suffix' || t === '字尾') return '#059669';
  return '#0088cc';
}

/**
 * 於儲存格內繪製 KZ 單字字根彩色卡片與 2 句實用例句
 */
function renderWordCardInCell(cell, card, savedAt) {
  var word = String(card.word || '').trim();
  var phonetic = String(card.phonetic || '').trim();
  var pos = String(card.pos || '').trim();
  var meaning = String(card.meaning || '').trim();
  var memoryTip = String(card.memoryTip || '').trim();
  var morphemes = Array.isArray(card.morphemes) && card.morphemes.length > 0
    ? card.morphemes
    : [{ type: 'root', label: '字根', part: word, meaning: '核心字幹' }];

  // 第一行：字首/字根/字尾彩色拼塊 + 音標 + 詞性 + 精簡釋義
  var headPara = cell.getChild(0).asParagraph();
  headPara.setSpacingBefore(0);
  headPara.setSpacingAfter(4);

  for (var i = 0; i < morphemes.length; i++) {
    var m = morphemes[i];
    var part = String(m.part || '').trim();
    if (!part) continue;
    var seg = headPara.appendText(' ' + part + ' ');
    seg.setBackgroundColor(getMorphemeColor(m.type));
    seg.setForegroundColor('#ffffff');
    seg.setBold(true);
    seg.setFontSize(13);
  }

  if (phonetic) {
    var ph = headPara.appendText('  ' + phonetic);
    ph.setBackgroundColor(null);
    ph.setForegroundColor('#475569');
    ph.setBold(false);
    ph.setFontSize(11);
  }
  if (pos) {
    var posEl = headPara.appendText(' ' + pos);
    posEl.setBackgroundColor(null);
    posEl.setForegroundColor('#64748b');
    posEl.setItalic(true);
    posEl.setBold(false);
    posEl.setFontSize(11);
  }
  if (meaning) {
    var meanEl = headPara.appendText('  ' + meaning);
    meanEl.setBackgroundColor(null);
    meanEl.setForegroundColor('#0f172a');
    meanEl.setItalic(false);
    meanEl.setBold(true);
    meanEl.setFontSize(11.5);
  }

  // 第二行：記憶技巧膠囊與說明
  if (memoryTip) {
    var tipPara = cell.appendParagraph('');
    tipPara.setSpacingBefore(2);
    tipPara.setSpacingAfter(4);
    var tipBadge = tipPara.appendText(' 記憶技巧 ');
    tipBadge.setBackgroundColor('#64748b');
    tipBadge.setForegroundColor('#ffffff');
    tipBadge.setBold(true);
    tipBadge.setFontSize(9);

    var tipText = tipPara.appendText('  ' + memoryTip);
    tipText.setBackgroundColor(null);
    tipText.setForegroundColor('#334155');
    tipText.setBold(false);
    tipText.setFontSize(10);
  }

  // 第三行：字首／字根／字尾詞素拆解標籤
  var morphPara = cell.appendParagraph('');
  morphPara.setSpacingBefore(2);
  morphPara.setSpacingAfter(6);
  for (var j = 0; j < morphemes.length; j++) {
    var item = morphemes[j];
    var pText = String(item.part || '').trim();
    if (!pText) continue;
    var label = String(item.label || (item.type === 'prefix' ? '字首' : item.type === 'suffix' ? '字尾' : '字根'));
    var tag = morphPara.appendText(' ' + label + ' ');
    tag.setBackgroundColor(getMorphemeColor(item.type));
    tag.setForegroundColor('#ffffff');
    tag.setBold(true);
    tag.setFontSize(9);

    var partTxt = morphPara.appendText(' ' + pText + ' ');
    partTxt.setBackgroundColor(null);
    partTxt.setForegroundColor('#0f172a');
    partTxt.setBold(true);
    partTxt.setFontSize(10);

    var meanTxt = morphPara.appendText(String(item.meaning || '').trim() + (j < morphemes.length - 1 ? '    ' : ''));
    meanTxt.setBackgroundColor(null);
    meanTxt.setForegroundColor('#475569');
    meanTxt.setBold(false);
    meanTxt.setFontSize(9.5);
  }

  // 第四段：2 句實用例句
  var examples = Array.isArray(card.examples) ? card.examples.slice(0, 2) : [];
  if (examples.length > 0) {
    var exHeader = cell.appendParagraph('實用例句');
    exHeader.setSpacingBefore(3);
    exHeader.setSpacingAfter(2);
    exHeader.editAsText().setForegroundColor('#64748b').setBold(true).setFontSize(9);

    for (var k = 0; k < examples.length; k++) {
      var ex = examples[k] || {};
      if (ex.en) {
        var enPara = cell.appendParagraph((k + 1) + '. ' + String(ex.en).trim());
        enPara.setSpacingBefore(1);
        enPara.setSpacingAfter(1);
        enPara.editAsText().setForegroundColor('#0f172a').setBold(false).setFontSize(10);
      }
      if (ex.zh) {
        var zhPara = cell.appendParagraph('    ' + String(ex.zh).trim());
        zhPara.setSpacingBefore(0);
        zhPara.setSpacingAfter(3);
        zhPara.editAsText().setForegroundColor('#475569').setBold(false).setFontSize(9.5);
      }
    }
  }

  // 右下角儲存時間戳記
  var foot = cell.appendParagraph('儲存時間：' + savedAt);
  foot.setAlignment(DocumentApp.HorizontalAlignment.RIGHT);
  foot.setSpacingBefore(2);
  foot.setSpacingAfter(0);
  foot.editAsText().setForegroundColor('#94a3b8').setFontSize(8.5);
}

/**
 * 於儲存格內繪製整句／段落純粹翻譯卡片
 */
function renderSentenceCardInCell(cell, card, sourceText, savedAt) {
  var firstPara = cell.getChild(0).asParagraph();
  firstPara.setSpacingBefore(0);

  var translation = String(card.translation || '').trim() || '（無翻譯內容）';
  if (sourceText) {
    firstPara.setSpacingAfter(4);
    var srcLabel = firstPara.appendText('原文：');
    srcLabel.setForegroundColor('#64748b').setBold(true).setFontSize(9.5);
    var srcBody = firstPara.appendText(sourceText);
    srcBody.setForegroundColor('#475569').setBold(false).setFontSize(9.5);

    var transPara = cell.appendParagraph(translation);
    transPara.setSpacingBefore(2);
    transPara.setSpacingAfter(4);
    transPara.editAsText().setForegroundColor('#0f172a').setBold(false).setFontSize(11);
  } else {
    firstPara.setSpacingAfter(4);
    var onlyTrans = firstPara.appendText(translation);
    onlyTrans.setForegroundColor('#0f172a').setBold(false).setFontSize(11);
  }

  var foot = cell.appendParagraph('儲存時間：' + savedAt);
  foot.setAlignment(DocumentApp.HorizontalAlignment.RIGHT);
  foot.setSpacingBefore(2);
  foot.setSpacingAfter(0);
  foot.editAsText().setForegroundColor('#94a3b8').setFontSize(8.5);
}

/**
 * 封裝標準 JSON 回應給前端或桌面主程序
 */
function buildJsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
