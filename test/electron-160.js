'use strict';

process.env.SCHOLARDOCK_SKIP_AUTO_BOOT = '1';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { StorageService } = require('../src/main/storage-service');
const { registerIpcHandlers } = require('../src/main/main');
const { protectMainWindow } = require('../src/main/window-policy');

const root = process.argv[2];
const report = process.argv[3];

function pdf(text = 'Annotation fixture') {
  const stream = `BT /F1 18 Tf 72 700 Td (${text}) Tj ET`;
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(out));
    out += obj;
  }
  const xref = Buffer.byteLength(out);
  out += 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i++) out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  out += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out);
}

async function main() {
  await app.whenReady();
  app.setPath('userData', path.join(root, 'user-data'));
  const storage = new StorageService({ userDataDir: path.join(root, 'user-data'), defaultDocumentsDir: root });
  const pdfOrig = path.join(root, 'paper-orig.pdf');
  const pdfZh = path.join(root, 'paper_zh.pdf');
  fs.writeFileSync(pdfOrig, pdf('Original English Text'));
  fs.writeFileSync(pdfZh, pdf('Chinese Translated Text'));

  const paper = {
    id: 'zotero:1:ANN160',
    source: 'zotero',
    libraryID: 1,
    key: 'ANN160',
    itemType: 'journalArticle',
    title: 'Moshi Full-Duplex Speech LLM',
    authors: ['Neil Zeghidour'],
    year: '2024',
    pdfPath: pdfOrig,
    pdfExists: true,
    attachments: [
      { id: 'att:O1', attachmentKey: 'O1', pdfPath: pdfOrig, exists: true, variant: 'orig', label: '\u539f\u7248', title: 'Orig' },
      { id: 'att:Z1', attachmentKey: 'Z1', pdfPath: pdfZh, exists: true, variant: 'zh', label: '\u4e2d\u8bd1\u7248', title: 'Zh' },
    ],
  };

  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 860,
    webPreferences: {
      preload: path.join(__dirname, '..', 'src/main/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  storage.localLibrary.items = [paper];
  registerIpcHandlers({ getStorage: () => storage, getMainWindow: () => win, getAiManager: () => null });
  protectMainWindow(win);
  await win.loadFile(path.join(__dirname, '..', 'src/renderer/index.html'));
  const run = (code) => win.webContents.executeJavaScript(code);
  for (let i = 0; i < 120 && !(await run('!!window.__scholarDockReady')); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }

  // Verify zero corrupted '???' placeholders in index.html controls
  const btnTexts = await run(`({
    navTitle: document.getElementById('btn-nav-annotations').title,
    annBtn: document.querySelector('#selection-toolbar button[data-action="annotate"]').textContent.trim(),
    starBtn: document.getElementById('btn-ann-star').textContent.trim(),
    collections: [...document.querySelectorAll('#collection-tree .collection-item')].map((n) => n.textContent.trim()),
  })`);
  assert.ok(!btnTexts.navTitle.includes('?'), btnTexts.navTitle);
  assert.ok(btnTexts.annBtn.includes('\u6279\u6ce8'), btnTexts.annBtn);
  assert.ok(btnTexts.starBtn.includes('\u77e5\u8bc6'), btnTexts.starBtn);
  assert.ok(btnTexts.collections.some((c) => c.includes('\u6838\u5fc3\u77e5\u8bc6\u5361\u7247')));
  assert.ok(btnTexts.collections.some((c) => c.includes('\u5168\u90e8\u539f\u6587\u6279\u6ce8')));

  // Open Original variant
  await run('document.querySelectorAll(".paper-card .paper-variant-btn")[0].click()');
  for (let i = 0; i < 120 && !(await run('window.__scholarDockDebug.getState().readyPdfPaperId === "zotero:1:ANN160"')); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const before = await run('document.querySelector("#note-editor").value');
  assert.equal(before.includes('Important result'), false);

  // Create 2 annotations: 1 on Original (promoted via 收入笔记), 1 context-only margin comment on Chinese Translation
  await run(`(async () => {
    const annOrig = await window.scholarDock.upsertAnnotation({
      id: 'ann:orig1',
      paperId: 'zotero:1:ANN160',
      canonicalPaperId: 'zotero:1:ANN160',
      paperTitle: 'Moshi Full-Duplex Speech LLM',
      attachmentLabel: '\u539f\u7248',
      attachmentVariant: 'orig',
      page: 1,
      rects: [[72, 680, 280, 705]],
      text: 'Important result on 160ms latency',
      contextSnippet: 'Theoretical latency is 160ms vs 230ms natural turn-taking',
      comment: 'Core multi-stream architecture insight',
      tags: ['full-duplex'],
      color: '#5fb236',
      promoted: false,
    });
    const annZh = await window.scholarDock.upsertAnnotation({
      id: 'ann:zh1',
      paperId: 'zotero:1:ANN160::att:Z1',
      canonicalPaperId: 'zotero:1:ANN160',
      paperTitle: 'Moshi Full-Duplex Speech LLM',
      attachmentLabel: '\u4e2d\u8bd1\u7248',
      attachmentVariant: 'zh',
      page: 1,
      rects: [[100, 500, 320, 520]],
      text: 'Context-only Chinese margin trace',
      comment: 'Local reading trace that stays out of note',
      tags: ['trace'],
      color: '#ffd400',
      promoted: false,
    });
    const st = window.__scholarDockDebug.getState();
    st.annotations = [annOrig, annZh];
    window.__scholarDockAnnotations.renderAll();
    window.__scholarDockAnnotations.renderPanel();
    window.__scholarDockAnnotations.openPopover(annOrig, document.querySelector('.sd-highlight-rect'));
  })()`);

  // Verify ONLY annOrig is painted on the Original PDF page (no variant bleed!), while nav count is 2!
  const overlayCheck = await run(`({
    rectCount: document.querySelectorAll('.sd-highlight-rect').length,
    rectIds: [...document.querySelectorAll('.sd-highlight-rect')].map((n) => n.dataset.annId),
    navCount: document.getElementById('nav-ann-count').textContent.trim(),
    swatchCount: document.querySelectorAll('#annotation-popover .ann-color-dot').length,
  })`);
  assert.equal(overlayCheck.rectCount, 1);
  assert.deepEqual(overlayCheck.rectIds, ['ann:orig1']);
  assert.equal(overlayCheck.navCount, '2');
  assert.equal(overlayCheck.swatchCount, 4);

  // Promote annOrig to note via 1-click button; verify annZh is NOT in note and newlines are real
  await run('document.querySelector("#btn-ann-to-note").click()');
  for (let i = 0; i < 60 && !(await run('document.querySelector("#note-editor").value.includes("[P.1](#page=1)")')); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const noteVal = await run('document.querySelector("#note-editor").value');
  assert.ok(noteVal.includes('Core multi-stream architecture insight'));
  assert.ok(noteVal.includes('#full-duplex'));
  assert.equal(noteVal.includes('\\n'), false, 'No literal double-escaped \\n in note');
  assert.equal(noteVal.includes('Local reading trace'), false, 'Unpromoted margin trace stays out of note');

  // Verify Reader sidebar 3rd tab shows BOTH Original and Chinese annotations (2 cards) and filters to 1 on ⭐知识
  await run('document.querySelector("#btn-nav-annotations").click()');
  assert.equal(await run('document.querySelectorAll("#reader-annotations-panel .annotation-card:not(.hidden)").length'), 2);
  await run('document.querySelectorAll("#reader-annotations-panel .annotation-filter-btn")[1].click()');
  assert.equal(await run('document.querySelectorAll("#reader-annotations-panel .annotation-card:not(.hidden)").length'), 1);

  // Switch back to Workspace and verify Two-Tier views: ⭐ 核心知识卡片 (1) vs 🖍 全部原文批注 (2)
  await run('document.getElementById("tab-workspace").click()');
  const wsCounts = await run(`(() => {
    const items = [...document.querySelectorAll('#collection-tree .collection-item')];
    const kItem = items.find((n) => n.textContent.includes('\u6838\u5fc3\u77e5\u8bc6\u5361\u7247'));
    const aItem = items.find((n) => n.textContent.includes('\u5168\u90e8\u539f\u6587\u6279\u6ce8'));
    kItem.click();
    const kCount = document.querySelectorAll('#paper-list .annotation-global-card').length;
    aItem.click();
    const aCount = document.querySelectorAll('#paper-list .annotation-global-card').length;
    return { kCount, aCount, anims: document.getAnimations().length };
  })()`);
  assert.equal(wsCounts.kCount, 1);
  assert.equal(wsCounts.aCount, 2);
  assert.equal(wsCounts.anims, 0);

  fs.writeFileSync(report, JSON.stringify({ ok: true, passed: ['highlights', 'popover-note', 'annotation-sidebar'] }));
  win.destroy();
  app.quit();
}

main().catch((error) => {
  try {
    fs.writeFileSync(report, JSON.stringify({ ok: false, error: String(error.stack || error) }));
  } catch (_) {}
  app.quit();
});
