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

function multiPagePdf(pageCount = 8) {
  const pageIds = Array.from({ length: pageCount }, (_, i) => 3 + i);
  const contentIds = Array.from({ length: pageCount }, (_, i) => 3 + pageCount + i);
  const fontId = 3 + pageCount * 2;
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [' + pageIds.map((id) => id + ' 0 R').join(' ') +
      '] /Count ' + pageCount + ' >>\nendobj\n',
  ];
  for (let i = 0; i < pageCount; i++) {
    objs.push(
      pageIds[i] + ' 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents ' +
      contentIds[i] + ' 0 R /Resources << /Font << /F1 ' + fontId + ' 0 R >> >> >>\nendobj\n'
    );
  }
  for (let i = 0; i < pageCount; i++) {
    const stream = 'BT /F1 8 Tf 10 100 Td (Page ' + (i + 1) + ') Tj ET';
    objs.push(contentIds[i] + ' 0 obj\n<< /Length ' + Buffer.byteLength(stream) +
      ' >>\nstream\n' + stream + '\nendstream\nendobj\n');
  }
  objs.push(fontId + ' 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(out));
    out += obj;
  }
  const xref = Buffer.byteLength(out);
  out += 'xref\n0 ' + (fontId + 1) + '\n0000000000 65535 f \n';
  for (let i = 1; i <= fontId; i++) out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  out += 'trailer\n<< /Size ' + (fontId + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(out);
}

async function main() {
  await app.whenReady();
  app.setPath('userData', path.join(root, 'user-data'));
  const storage = new StorageService({ userDataDir: path.join(root, 'user-data'), defaultDocumentsDir: root });
  const pdfOrig = path.join(root, 'paper-orig.pdf');
  const pdfZh = path.join(root, 'paper_zh.pdf');
  const pdfWide = path.join(root, 'paper-eight-pages.pdf');
  fs.writeFileSync(pdfOrig, pdf('Original English Text'));
  fs.writeFileSync(pdfZh, pdf('Chinese Translated Text'));
  fs.writeFileSync(pdfWide, multiPagePdf());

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

  // Verify there are no corrupted question-mark placeholders in index.html controls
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
  for (let i = 0; i < 120 && !(await run('window.__scholarDockDebug.getState().readyPdfPaperId === "zotero:1:ANN160::att:O1"')); i++) {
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

  // 1.6.1 race guards
  await run("(async () => { const ctl = window.__scholarDockAnnotations; const st = window.__scholarDockDebug.getState(); const orig = st.annotations.find((a) => a.id === 'ann:orig1'); const zh = st.annotations.find((a) => a.id === 'ann:zh1'); await ctl.openPopover(orig, null); const input = document.getElementById('ann-comment-input'); input.value = 'captured-on-original'; input.dispatchEvent(new Event('input', { bubbles: true })); await ctl.openPopover(zh, null); await new Promise((resolve) => setTimeout(resolve, 180)); input.value = 'must-not-resurrect'; input.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('btn-ann-delete').click(); await new Promise((resolve) => setTimeout(resolve, 180)); })()");
  const raceCheck = await run("({ comment: window.__scholarDockDebug.getState().annotations.find((a) => a.id === 'ann:orig1')?.comment, zhPresent: window.__scholarDockDebug.getState().annotations.some((a) => a.id === 'ann:zh1') })");
  assert.equal(raceCheck.comment, 'captured-on-original');
  assert.equal(raceCheck.zhPresent, false);

  // Markdown promotion escapes structural input.
  await run("(async () => { const ctl = window.__scholarDockAnnotations; const st = window.__scholarDockDebug.getState(); const ann = st.annotations.find((a) => a.id === 'ann:orig1'); await ctl.openPopover(ann, null); const input = document.getElementById('ann-comment-input'); input.value = '<img src=\"x\">\\n# injected heading'; input.dispatchEvent(new Event('input', { bubbles: true })); await ctl.flushPendingSaves(); document.getElementById('btn-ann-to-note').click(); await new Promise((resolve) => setTimeout(resolve, 180)); })()");
  const markdownCheck = await run("document.querySelector('#note-editor').value");
  assert.equal(markdownCheck.includes('\n# injected heading'), false);
  assert.equal(markdownCheck.includes('![x]'), false);

  // 1.6.1 three-page segmentation and badge placement
  const widePaper = {
    id: 'local:WIDE160',
    source: 'local',
    key: 'WIDE160',
    title: 'Eight Page Fixture',
    pdfPath: pdfWide,
    pdfExists: true,
    attachments: [],
  };
  const widePaperJson = JSON.stringify(widePaper);
  await run("(async () => { const p = " + widePaperJson + "; const st = window.__scholarDockDebug.getState(); st.localLibrary.items.push(p); window.__scholarDockRenderPaperList?.(); await window.__scholarDockOpenPaperVariant(p); })()");
  await run("(async () => { const st = window.__scholarDockDebug.getState(); st.annotations = [{ id: 'ann:wide', paperId: 'local:WIDE160', canonicalPaperId: 'local:WIDE160', paperTitle: 'Eight Page Fixture', page: 1, rects: [[10, 10, 100, 30]], pageSegments: [{ page: 1, rects: [[10, 10, 100, 30]] }, { page: 2, rects: [[10, 10, 100, 30]] }, { page: 3, rects: [[10, 10, 50, 30], [60, 10, 100, 30]] }], nextPageRects: [], text: 'three pages', comment: 'segmented', tags: [], color: '#ffd400', promoted: false }]; window.__scholarDockAnnotations.renderAll(); await new Promise((resolve) => setTimeout(resolve, 250)); })()");
  const segmentCheck = await run("({ pages: [1,2,3].map((p) => document.querySelectorAll('.pdf-page-slot[data-page=\"' + p + '\"] .sd-highlight-rect').length), badges: document.querySelectorAll('.sd-highlight-badge').length })");
  assert.deepEqual(segmentCheck.pages, [1, 1, 2]);
  assert.equal(segmentCheck.badges, 1);

  // 1.6.1 orphan attachment cards cannot navigate to another PDF and can be cleaned.
  await run("(async () => { const p = " + JSON.stringify(paper) + "; const st = window.__scholarDockDebug.getState(); await window.__scholarDockDebug.selectAndOpenPaper(p); st.annotations = [{ id: 'ann:orphan', paperId: p.id + '::att:MISSING_ATT', canonicalPaperId: p.id, attachmentKey: 'MISSING_ATT', paperTitle: p.title, page: 1, rects: [[1,1,2,2]], pageSegments: [], nextPageRects: [], text: 'orphan', comment: '', tags: [], color: '#ffd400', promoted: false }]; st.readerNavView = 'annotations'; window.__scholarDockAnnotations.renderPanel(); })()");
  const orphanBefore = await run("({ text: document.querySelector('#reader-annotations-panel .annotation-card')?.textContent || '', active: window.__scholarDockDebug.getState().activePaper.id })");
  assert.ok(orphanBefore.text.includes('源附件缺失'));
  await run("document.querySelector('#reader-annotations-panel .annotation-card').click(); document.querySelector('#reader-annotations-panel .annotation-card .link-btn').click()");
  await new Promise((resolve) => setTimeout(resolve, 180));
  const orphanAfter = await run("({ count: window.__scholarDockDebug.getState().annotations.filter((a) => a.id === 'ann:orphan').length, active: window.__scholarDockDebug.getState().activePaper.id })");
  assert.equal(orphanAfter.count, 0);
  assert.equal(orphanAfter.active, paper.id + '::att:O1');

  // 1.6.1 refresh merge keeps mutations recorded while a stale snapshot is pending.
  const refreshCheck = await run("(async () => { const st = window.__scholarDockDebug.getState(); const oldRefresh = window.scholarDock.refreshLibrary; const stale = [{ id: 'ann:refresh', paperId: 'local:WIDE160', canonicalPaperId: 'local:WIDE160', page: 1, rects: [], pageSegments: [], nextPageRects: [], text: 'old', comment: 'old', tags: [], color: '#ffd400', promoted: false }]; st.annotations = stale.slice(); window.scholarDock.refreshLibrary = () => new Promise((resolve) => setTimeout(() => resolve({ zoteroLibrary: st.zoteroLibrary, localLibrary: st.localLibrary, zoteroPing: st.zoteroPing, bindings: st.bindings, annotations: stale }), 80)); const pending = window.__scholarDockDebug.refreshLibrary(); st.annotationMutationSeq += 1; st.annotationMutationLog.push({ seq: st.annotationMutationSeq, operation: 'upsert', annotationId: 'ann:refresh', record: { ...stale[0], comment: 'during-refresh' } }); st.annotationMutationSeq += 1; st.annotationMutationLog.push({ seq: st.annotationMutationSeq, operation: 'delete', annotationId: 'ann:deleted-during-refresh', record: null }); await pending; window.scholarDock.refreshLibrary = oldRefresh; const current = st.annotations.find((a) => a.id === 'ann:refresh'); return { comment: current?.comment, deleted: st.annotations.some((a) => a.id === 'ann:deleted-during-refresh') }; })()");
  assert.equal(refreshCheck.comment, 'during-refresh');
  assert.equal(refreshCheck.deleted, false);

  // 1.6.1 hard canvas cap under a tiny scale and eight visible pages.
  await run("(async () => { const st = window.__scholarDockDebug.getState(); st.scaleMode = '0.25'; st.pdfViewerEngine.setScale(st.currentRenderState, '0.25'); st.currentRenderState.pdfViewer.update(); await new Promise((resolve) => setTimeout(resolve, 900)); })()");
  const capA = await run('window.__scholarDockDebug.getPdfRenderStats()');
  await new Promise((resolve) => setTimeout(resolve, 500));
  const capB = await run('window.__scholarDockDebug.getPdfRenderStats()');
  assert.ok(capA.liveCanvases <= 6, JSON.stringify(capA));
  assert.ok(capB.liveCanvases <= 6, JSON.stringify(capB));
  assert.ok(capB.renderedPages - capA.renderedPages < 8, JSON.stringify({ capA, capB }));

  // 1.7.0 eye-care reading themes (sepia warm yellow, sage soft green, mist, night dark paper)
  const themeCheck = await run(`(async () => {
    const swatches = [...document.querySelectorAll('#theme-switcher-bar [data-theme-option]')].map((b) => b.dataset.themeOption);
    const settingsCards = document.querySelectorAll('#settings-theme-grid [data-theme-option]').length;
    document.querySelector('#theme-switcher-bar [data-theme-option="sepia"]').click();
    const slot = document.querySelector('.pdf-page-slot');
    const wrapper = slot.querySelector('.canvasWrapper');
    const sepiaBg = getComputedStyle(slot).backgroundColor;
    const sepiaBlend = getComputedStyle(wrapper).mixBlendMode;
    const sepiaNoteBg = getComputedStyle(document.getElementById('note-editor')).backgroundColor;
    document.querySelector('#theme-switcher-bar [data-theme-option="sage"]').click();
    const sageBg = getComputedStyle(slot).backgroundColor;
    const sageBlend = getComputedStyle(wrapper).mixBlendMode;
    document.querySelector('#theme-switcher-bar [data-theme-option="night"]').click();
    const nightBtnVisible = !document.getElementById('btn-pdf-night-paper').classList.contains('hidden');
    const nightFilterOn = getComputedStyle(wrapper).filter.includes('invert');
    document.getElementById('btn-pdf-night-paper').click();
    const nightFilterOff = !getComputedStyle(wrapper).filter.includes('invert');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', code: 'KeyT', altKey: true, bubbles: true }));
    const cycledTheme = document.body.dataset.theme;
    const anims = document.getAnimations().length;
    return { swatches, settingsCards, sepiaBg, sepiaBlend, sepiaNoteBg, sageBg, sageBlend, nightBtnVisible, nightFilterOn, nightFilterOff, cycledTheme, anims };
  })()`);
  assert.deepEqual(themeCheck.swatches, ['day', 'sepia', 'sage', 'mist', 'night']);
  assert.equal(themeCheck.settingsCards, 5);
  assert.equal(themeCheck.sepiaBg, 'rgb(248, 240, 223)');
  assert.equal(themeCheck.sepiaBlend, 'multiply');
  assert.equal(themeCheck.sepiaNoteBg, 'rgb(248, 241, 225)');
  assert.equal(themeCheck.sageBg, 'rgb(228, 240, 230)');
  assert.equal(themeCheck.sageBlend, 'multiply');
  assert.equal(themeCheck.nightBtnVisible, true);
  assert.equal(themeCheck.nightFilterOn, true);
  assert.equal(themeCheck.nightFilterOff, true);
  assert.equal(themeCheck.cycledTheme, 'day');
  assert.equal(themeCheck.anims, 0);
  assert.equal(storage.getConfig().readingTheme, 'day');

  // 1.7.1 regression: opening paper at savedPage > 1 never deadlocks on Page 1, zoom controls enable promptly, and switching papers never leaks previous outline
  storage.bindings['local:WIDE171'] = { lastPage: 5, scale: 'page-width', sessions: {} };
  const wide171 = {
    id: 'local:WIDE171',
    source: 'local',
    key: 'WIDE171',
    title: 'Saved Page Five Book',
    pdfPath: pdfWide,
    pdfExists: true,
    attachments: [],
  };
  const tOpen5 = Date.now();
  const navAndZoomCheck = await run(`(async () => {
    const wide = ${JSON.stringify(wide171)};
    const st = window.__scholarDockDebug.getState();
    st.localLibrary.items.push(wide);
    // Seed fake stale outline node before switching to prove synchronous frame-0 outline cleanup
    const staleDiv = document.createElement('button');
    staleDiv.className = 'outline-item';
    staleDiv.textContent = 'STALE_PREVIOUS_BOOK_CHAPTER';
    document.getElementById('reader-outline-panel').appendChild(staleDiv);

    const openPromise = window.__scholarDockOpenPaperVariant(wide);
    const staleClearedImmediately = !document.getElementById('reader-outline-panel').textContent.includes('STALE_PREVIOUS_BOOK_CHAPTER');
    await openPromise;
    const pageVal = document.getElementById('page-jump-input').value;
    const totalVal = document.getElementById('page-total-label').textContent;
    const zoomDisabled = document.getElementById('zoom-select').disabled;
    const btnInDisabled = document.getElementById('btn-zoom-in').disabled;
    const fallbackItems = [...document.querySelectorAll('#reader-outline-panel .outline-fallback-item')].map((n) => n.textContent.trim());
    document.getElementById('btn-zoom-in').click();
    await new Promise((r) => setTimeout(r, 80));
    const zoomAfterClick = document.getElementById('zoom-select').value;
    return { staleClearedImmediately, pageVal, totalVal, zoomDisabled, btnInDisabled, fallbackCount: fallbackItems.length, zoomAfterClick };
  })()`);
  const open5Elapsed = Date.now() - tOpen5;
  assert.ok(open5Elapsed < 8000, `Expected savedPage=5 open < 8000ms, got ${open5Elapsed}ms`);
  assert.equal(navAndZoomCheck.staleClearedImmediately, true);
  assert.equal(navAndZoomCheck.pageVal, '5');
  assert.equal(navAndZoomCheck.totalVal, '8');
  assert.equal(navAndZoomCheck.zoomDisabled, false);
  assert.equal(navAndZoomCheck.btnInDisabled, false);
  assert.ok(navAndZoomCheck.fallbackCount >= 2);
  assert.notEqual(navAndZoomCheck.zoomAfterClick, 'page-width');

  fs.writeFileSync(report, JSON.stringify({ ok: true, passed: ['highlights', 'popover-note', 'annotation-sidebar', 'annotation-race-and-safety', 'segments-orphans-refresh-cap', 'eye-care-themes', 'saved-page-zoom-and-outline-isolation'] }));
  win.destroy();
  app.quit();
}

main().catch((error) => {
  try {
    fs.writeFileSync(report, JSON.stringify({ ok: false, error: String(error.stack || error) }));
  } catch (_) {}
  app.quit();
});
