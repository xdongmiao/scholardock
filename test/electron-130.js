'use strict';

process.env.SCHOLARDOCK_SKIP_AUTO_BOOT = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { StorageService } = require('../src/main/storage-service');
const { registerIpcHandlers } = require('../src/main/main');
const { protectMainWindow } = require('../src/main/window-policy');

const root = process.argv[2] || fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'sd-130-'));
const resultFile = process.argv[3] || path.join(root, 'electron-130-result.json');
const passed = [];
let finished = false;

function finish(err) {
  if (finished) return;
  finished = true;
  const payload = { passed, error: err ? String(err.stack || err) : null };
  try { fs.writeFileSync(resultFile, JSON.stringify(payload, null, 2)); } catch (_) {}
  if (err) console.error(err.stack || err);
  app.quit();
}

function buildSyntheticPdf(pageCount) {
  const objects = [];
  const add = (body) => { objects.push(body); return objects.length; };
  const fontId = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesId = add('');
  const pageIds = [];
  for (let i = 1; i <= pageCount; i++) {
    const text = 'ScholarDock page ' + i;
    const stream = 'BT /F1 16 Tf 56 760 Td (' + text + ') Tj ET';
    const contentId = add('<< /Length ' + Buffer.byteLength(stream, 'ascii') + ' >>\nstream\n' + stream + '\nendstream');
    const pageId = add('<< /Type /Page /Parent ' + pagesId + ' 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ' + fontId + ' 0 R >> >> /Contents ' + contentId + ' 0 R >>');
    pageIds.push(pageId);
  }
  objects[pagesId - 1] = '<< /Type /Pages /Kids [' + pageIds.map((id) => id + ' 0 R').join(' ') + '] /Count ' + pageCount + ' >>';

  const outlineRoot = add('');
  const intro = add('');
  const methods = add('');
  const results = add('');
  const catalog = add('');
  objects[outlineRoot - 1] = '<< /Type /Outlines /First ' + intro + ' 0 R /Last ' + methods + ' 0 R /Count 3 >>';
  objects[intro - 1] = '<< /Title (Introduction) /Parent ' + outlineRoot + ' 0 R /Dest [' + pageIds[0] + ' 0 R /Fit] /Next ' + methods + ' 0 R >>';
  objects[methods - 1] = '<< /Title (Methods) /Parent ' + outlineRoot + ' 0 R /Dest [' + pageIds[69] + ' 0 R /Fit] /First ' + results + ' 0 R /Last ' + results + ' 0 R /Count 1 >>';
  objects[results - 1] = '<< /Title (Results) /Parent ' + methods + ' 0 R /Dest [' + pageIds[144] + ' 0 R /Fit] >>';
  objects[catalog - 1] = '<< /Type /Catalog /Pages ' + pagesId + ' 0 R /Outlines ' + outlineRoot + ' 0 R /PageMode /UseOutlines >>';

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += (i + 1) + ' 0 obj\n' + objects[i] + '\nendobj\n';
  }
  const xref = Buffer.byteLength(pdf, 'ascii');
  pdf += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  pdf += 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root ' + catalog + ' 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(pdf, 'ascii');
}

async function until(fn, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error('Timed out waiting for ' + label + (last ? ': ' + String(last) : ''));
}

async function run() {
  await app.whenReady();
  app.setPath('userData', path.join(root, 'user-data'));
  app.setPath('sessionData', path.join(root, 'session-data'));
  const storage = new StorageService({
    userDataDir: path.join(root, 'user-data'),
    defaultDocumentsDir: root,
    defaultZoteroInfo: { dataDir: path.join(root, 'missing-zotero') },
  });
  const win = new BrowserWindow({
    show: false,
    width: 1024,
    height: 720,
    webPreferences: {
      backgroundThrottling: false,
      preload: path.resolve(__dirname, '../src/main/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  registerIpcHandlers({
    getStorage: () => storage,
    getMainWindow: () => win,
    getAiManager: () => null,
    shellAdapter: { openExternal: () => {} },
    clipboardAdapter: { readText: () => '' },
  });
  protectMainWindow(win);
  await win.loadFile(path.resolve(__dirname, '../src/renderer/index.html'));
  const runJs = (code) => win.webContents.executeJavaScript(code);
  await until(() => runJs('Boolean(window.__scholarDockReady)'), 'renderer startup');
  assert.equal(await runJs('document.body.classList.contains("workspace-mode")'), true);
  assert.equal(await runJs('document.body.classList.contains("reader-mode")'), false);
  assert.equal(await runJs('getComputedStyle(document.querySelector("#right-pane")).display === "none"'), true);

  const pdfPath = path.join(root, '150-page-outline.pdf');
  fs.writeFileSync(pdfPath, buildSyntheticPdf(150));
  const paperA = { id: 'local:LONG-130', source: 'local', key: 'LONG-130', title: '150 页测试文献', pdfPath, pdfExists: true };
  await runJs('window.__scholarDockDebug.selectAndOpenPaper(' + JSON.stringify(paperA) + ')');
  await until(() => runJs('window.__scholarDockDebug.getState().readyPdfPaperId === "local:LONG-130"'), 'initial PDF canvas and text layer');
  await until(() => runJs('document.querySelectorAll(".pdf-page-slot").length === 150'), '150 page slots');
  await until(() => runJs('document.querySelectorAll("#reader-outline-panel .outline-item").length >= 3'), 'PDF outline');
  assert.equal(await runJs('document.getAnimations().length'), 0);
  assert.equal(await runJs('document.querySelectorAll(".pdf-page-skeleton").length'), 0);
  assert.equal(await runJs('document.body.classList.contains("reader-mode")'), true);
  assert.equal(await runJs('document.body.classList.contains("workspace-mode")'), false);
  assert.equal(await runJs('getComputedStyle(document.querySelector("#left-pane")).display === "none"'), true);
  assert.equal(await runJs('document.body.classList.contains("reader-nav-collapsed")'), false);
  assert.equal(await runJs('document.querySelector("#reader-nav-pane").classList.contains("hidden")'), false);

  await runJs("document.querySelector('[data-page=\"145\"].outline-item').click()");
  const jumpGeometry = await runJs("(() => { const slot = document.querySelector('[data-page=\"145\"].pdf-page-slot'); return { top: document.querySelector('#pdf-scroll-container').scrollTop, expected: Math.max(0, slot.offsetTop - 16) }; })()");
  assert.equal(jumpGeometry.top, jumpGeometry.expected);
  await runJs('window.__scholarDockDebug.scrollToPage(70, false, { persist: false }); window.__scholarDockDebug.scrollToPage(145, false, { persist: false });');
  await until(() => runJs("document.querySelectorAll('.pdf-page-slot[data-page=\"145\"] canvas').length > 0"), 'page 145 canvas', 45000);
  const cancelledBeforeFastScroll = (await runJs('window.__scholarDockDebug.getPdfRenderStats()')).cancelledPages;
  await runJs("(() => { const box = document.querySelector('#pdf-scroll-container'); for (const page of [1, 20, 45, 70, 95, 120, 145]) { const slot = document.querySelector('.pdf-page-slot[data-page=\"' + page + '\"]'); box.scrollTop = slot.offsetTop; box.dispatchEvent(new Event('scroll')); } })()");
  assert.equal(await runJs('window.__scholarDockDebug.getPdfRenderStats().fastScrolling'), true);
  await new Promise((resolve) => setTimeout(resolve, 120));
  await until(() => runJs('window.__scholarDockDebug.getPdfRenderStats().fastScrolling === false'), 'scroll settle gate');
  await until(() => runJs("document.querySelectorAll('.pdf-page-slot[data-page=\"145\"] canvas').length > 0"), 'settled target page');
  assert.ok((await runJs('window.__scholarDockDebug.getPdfRenderStats().cancelledPages')) >= cancelledBeforeFastScroll);
  for (const page of [25, 50, 75, 100, 125, 145]) {
    await runJs('window.__scholarDockDebug.scrollToPage(' + page + ', false, { persist: false });');
    await until(() => runJs("document.querySelectorAll('.pdf-page-slot[data-page=\"" + page + "\"] canvas').length > 0"), 'LRU page ' + page, 45000);
    const jumpStats = await runJs('window.__scholarDockDebug.getPdfRenderStats()');
    assert.ok(jumpStats.liveCanvases <= 6);
    assert.equal(
      await runJs("getComputedStyle(document.querySelector('#pdf-scroll-container')).backgroundColor"),
      'rgb(223, 227, 234)'
    );
  }
  await until(() => runJs('window.__scholarDockDebug.getPdfRenderStats().maxConcurrentRenders >= 1'), 'render stats');
  const stats = await runJs('window.__scholarDockDebug.getPdfRenderStats()');
  assert.ok(stats.maxConcurrentRenders <= 2);
  assert.ok(stats.cancelledPages >= 1);
  assert.ok(stats.liveCanvases <= 6);
  assert.ok(stats.canvasResets >= 1);
  assert.equal(await runJs("getComputedStyle(document.querySelector('.pdf-page-slot[data-page=\"145\"]')).backgroundColor"), 'rgb(255, 255, 255)');
  const previewCacheBeforeZoom = (await runJs('window.__scholarDockDebug.getPdfRenderStats()')).previewCache;
  assert.equal(previewCacheBeforeZoom, 0);
  await runJs("(() => { const select = document.querySelector('#zoom-select'); select.value = '1.5'; select.dispatchEvent(new Event('change', { bubbles: true })); })()");
  await until(() => runJs('window.__scholarDockDebug.getState().scaleMode === "1.5" && document.querySelectorAll(".pdf-page-slot").length === 150'), 'zoom rebuild without duplicate slots', 45000);
  await runJs('document.querySelector("#btn-nav-thumbnails").click()');
  await until(() => runJs('window.__scholarDockDebug.getPdfRenderStats().previewCache > 0'), 'on-demand thumbnail preview', 45000);
  const previewCacheAfterThumbs = (await runJs('window.__scholarDockDebug.getPdfRenderStats()')).previewCache;
  await runJs("(() => { const select = document.querySelector('#zoom-select'); select.value = '1.75'; select.dispatchEvent(new Event('change', { bubbles: true })); })()");
  await until(() => runJs('window.__scholarDockDebug.getState().scaleMode === "1.75"'), 'second in-place zoom', 45000);
  assert.ok((await runJs('window.__scholarDockDebug.getPdfRenderStats()')).previewCache >= previewCacheAfterThumbs);
  assert.equal(await runJs('document.querySelectorAll(".pdf-page-slot").length'), 150);
  assert.ok((await runJs('window.__scholarDockDebug.getPdfRenderStats().previewCache')) >= previewCacheBeforeZoom);

  await runJs('window.__scholarDockDebug.scrollToPage(85, false, { persist: false });');
  await until(() => runJs('[...document.querySelectorAll(".outline-item.active")].some((node) => node.textContent.trim() === "Methods")'), 'Methods chapter highlight');
  const activeChapter = await runJs('[...document.querySelectorAll(".outline-item.active")].map((node) => node.textContent.trim())');
  assert.deepEqual(activeChapter, ['Methods']);

  await runJs("(() => { const input = document.querySelector('#outline-search-input'); input.value = 'Results'; input.dispatchEvent(new Event('input', { bubbles: true })); })()");
  await until(() => runJs('[...document.querySelectorAll(".outline-item")].some((node) => node.textContent.trim() === "Results" && !node.closest(".outline-row").classList.contains("hidden"))'), 'Results outline search');
  const searchSnapshot = await runJs('(() => [...document.querySelectorAll(".outline-row")].map((row) => ({ text: row.querySelector(".outline-item")?.textContent.trim(), hidden: row.classList.contains("hidden") })) )()');
  const introRow = searchSnapshot.find((row) => row.text === 'Introduction');
  const methodsRow = searchSnapshot.find((row) => row.text === 'Methods');
  const resultsRow = searchSnapshot.find((row) => row.text === 'Results');
  assert.equal(introRow.hidden, true);
  assert.equal(methodsRow.hidden, false);
  assert.equal(resultsRow.hidden, false);
  assert.equal(await runJs('document.querySelector(".outline-children").classList.contains("collapsed")'), false);
  await runJs("(() => { const input = document.querySelector('#outline-search-input'); input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); })()");
  passed.push('scheduler');

  const paperB = { id: 'local:SECOND-130', source: 'local', key: 'SECOND-130', title: '第二篇文献', pdfPath, pdfExists: true };
  await runJs('window.__scholarDockDebug.selectAndOpenPaper(' + JSON.stringify(paperB) + ')');
  await until(() => runJs('window.__scholarDockDebug.getOpenPaperTabs().length === 2'), 'two reader tabs');
  assert.equal(await runJs('document.querySelectorAll("#reader-tabs-list .reader-tab").length'), 2);
  await runJs('document.querySelector("#reader-tabs-list .reader-tab").click()');
  await until(() => runJs('window.__scholarDockDebug.getPdfRenderStats().tabCacheHits >= 1'), 'cached reader tab switch');
  assert.equal(await runJs('window.__scholarDockDebug.getState().currentPage'), 85);
  const paperC = { id: 'local:THIRD-130', source: 'local', key: 'THIRD-130', title: 'Third paper', pdfPath, pdfExists: true };
  await runJs('window.__scholarDockDebug.selectAndOpenPaper(' + JSON.stringify(paperC) + ')');
  await until(() => runJs('window.__scholarDockDebug.getOpenPaperTabs().length === 3'), 'three reader tabs');
  await runJs('document.querySelector("#tab-workspace").click()');
  assert.equal(await runJs('document.body.classList.contains("workspace-mode")'), true);
  assert.equal(await runJs('getComputedStyle(document.querySelector("#left-pane")).display'), "grid");
  await runJs('document.querySelector("#collection-tree .collection-item").click()');
  assert.equal(await runJs('document.querySelector("#tab-workspace").textContent'), "📁 全部文献");
  assert.equal(await runJs('getComputedStyle(document.querySelector("#right-pane")).display === "none"'), true);
  await runJs('document.querySelector("#reader-tabs-list .reader-tab").click()');
  await until(() => runJs('document.body.classList.contains("reader-mode")'), 'reader tab activation');
  await runJs('document.querySelector("#btn-toggle-nav").click()');
  assert.equal(await runJs('document.body.classList.contains("reader-nav-collapsed")'), true);
  assert.equal(await runJs('document.querySelector("#btn-toggle-nav").classList.contains("active")'), false);
  await runJs('document.querySelector("#btn-toggle-nav").click()');
  assert.equal(await runJs('document.body.classList.contains("reader-nav-collapsed")'), false);
  assert.equal(await runJs('document.querySelector("#btn-toggle-nav").classList.contains("active")'), true);
  await runJs('window.__scholarDockDebug.closePaperTab("local:THIRD-130")');
  await runJs('window.__scholarDockDebug.closePaperTab("local:SECOND-130")');
  await runJs('window.__scholarDockDebug.closePaperTab("local:LONG-130")');
  await until(() => runJs('document.body.classList.contains("workspace-mode")'), 'workspace after closing tabs');
  assert.equal(await runJs('window.__scholarDockDebug.getOpenPaperTabs().length'), 0);
  passed.push('workspace-tabs');
}

run().then(() => finish(), finish);
