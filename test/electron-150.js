'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const rootDir = process.argv[2];
const reportFile = process.argv[3];
app.setPath('userData', path.join(rootDir, 'user-data'));

const { StorageService } = require('../src/main/storage-service');
const { AiWebViewManager } = require('../src/main/ai-bridge');
const { registerIpcHandlers } = require('../src/main/main');
const { protectMainWindow } = require('../src/main/window-policy');

function makeMinimalPdf(label) {
  const stream = 'BT /F1 18 Tf 72 700 Td (' + label + ') Tj ET';
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    '4 0 obj\n<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + '\nendstream\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(out));
    out += obj;
  }
  const xrefPos = Buffer.byteLength(out);
  out += 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i += 1) {
    out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  out += 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n';
  return Buffer.from(out, 'utf8');
}

function createIsolatedClipboard() {
  let state = { kind: 'empty', value: '' };
  return {
    getState: () => ({ ...state }),
    readText: () => (state.kind === 'text' ? state.value : ''),
    writeText(t) { state = { kind: 'text', value: String(t) }; },
    writeImage(_img, url) { state = { kind: 'image', value: url }; },
    async writeFileDrop(f) { state = { kind: 'file', value: f }; return { method: 'mock-drop' }; },
    async pasteToWebContents(wc) {
      await wc.executeJavaScript(`window.__mockPaste(${JSON.stringify(state)})`, true);
    },
  };
}

app.whenReady().then(async () => {
  const passed = [];
  const logs = [];
  let server = null;
  let win = null;
  let aiManager = null;
  try {
    const pdfOrig = path.join(rootDir, 'paper-orig.pdf');
    const pdfZh = path.join(rootDir, 'paper_zh_CN.pdf');
    fs.writeFileSync(pdfOrig, makeMinimalPdf('Original English Version'));
    fs.writeFileSync(pdfZh, makeMinimalPdf('Chinese Translation Version'));

    // Mock Gemini server with modern StyleX/Lexical form + role="textbox" + hidden file inputs
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <form id="lexical-form">
          <input type="file" multiple aria-hidden="true" tabindex="-1">
          <input type="file" accept="image/*" aria-hidden="true" tabindex="-1">
          <input type="file" webkitdirectory aria-hidden="true" tabindex="-1">
          <div id="chips"></div>
          <div class="x9f619" contenteditable="true" role="textbox" aria-label="\u95ee\u95ee Gemini"><p><br></p></div>
        </form>
        <script>
          window.__pastedLog = [];
          window.__mockPaste = (clip) => {
            window.__pastedLog.push(clip);
            const box = document.querySelector('[role="textbox"]');
            if (clip.kind === 'text') {
              box.textContent = (box.textContent || '') + clip.value;
            } else if (clip.kind === 'file') {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.setAttribute('aria-label', '\u79fb\u9664\u201c' + 'paper.pdf' + '\u201d');
              btn.textContent = 'close';
              document.getElementById('chips').appendChild(btn);
            }
          };
        </script>
      </body></html>`);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const origin = `http://127.0.0.1:${port}`;

    const storage = new StorageService({
      userDataDir: path.join(rootDir, 'store'),
      defaultNotesDir: path.join(rootDir, 'notes'),
    });
    storage.localLibrary.items = [
      {
        id: 'zotero:1:MULTI01',
        source: 'zotero',
        libraryID: 1,
        key: 'MULTI01',
        itemType: 'journalArticle',
        title: 'Attention Is All You Need',
        authors: ['Ashish Vaswani'],
        year: '2017',
        venue: 'NeurIPS',
        tags: [],
        collections: [],
        pdfPath: pdfOrig,
        pdfExists: true,
        attachments: [
          { id: 'att:ORIG1', attachmentKey: 'ORIG1', pdfPath: pdfOrig, exists: true, variant: 'orig', label: '\u539f\u7248', title: 'Original PDF' },
          { id: 'att:ZH1', attachmentKey: 'ZH1', pdfPath: pdfZh, exists: true, variant: 'zh', label: '\u4e2d\u8bd1\u7248', title: 'Chinese Translation PDF' },
        ],
      },
    ];

    win = new BrowserWindow({
      width: 1400,
      height: 900,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'src', 'main', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    win.webContents.on('console-message', (_e, _l, msg) => logs.push(msg)); protectMainWindow(win);

    const clip = createIsolatedClipboard();
    aiManager = new AiWebViewManager({
      mainWindow: win,
      storage,
      clipboardAdapter: clip,
      providers: {
        gemini: { homeUrl: `${origin}/app` },
      },
      onStateChange: (st) => {
        if (!win.isDestroyed()) win.webContents.send('ai:state-changed', st);
      },
    });

    registerIpcHandlers({
      getMainWindow: () => win,
      getStorage: () => storage,
      getAiManager: () => aiManager,
      clipboardAdapter: clip,
    });

    await win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
    await win.webContents.executeJavaScript(`new Promise((resolve) => {
      const check = () => window.__scholarDockReady ? resolve(true) : setTimeout(check, 30);
      check();
    })`);

    // Check 1: Workspace multi-PDF pills + workspace sidebar toggle + zero animations
    const wsInfo = await win.webContents.executeJavaScript(`(() => {
      const pills = [...document.querySelectorAll('.paper-card .paper-variant-btn')].map((b) => b.textContent.trim());
      const tip = document.querySelector('#btn-toggle-workspace-nav .kbd-tooltip')?.textContent || '';
      document.getElementById('btn-toggle-workspace-nav').click();
      const collapsed = document.body.classList.contains('workspace-nav-collapsed');
      const colDisplay = getComputedStyle(document.querySelector('#left-pane > .collections-section')).display;
      document.getElementById('btn-toggle-workspace-nav').click();
      const restored = !document.body.classList.contains('workspace-nav-collapsed');
      return { pills, tip, collapsed, colDisplay, restored, anims: document.getAnimations().length };
    })()`);
    assert.equal(wsInfo.pills.length, 2);
    assert.ok(wsInfo.pills[0].includes('\u539f\u7248'));
    assert.ok(wsInfo.pills[1].includes('\u4e2d\u8bd1\u7248'));
    assert.ok(wsInfo.tip.includes('Ctrl+Shift+S'));
    assert.equal(wsInfo.collapsed, true);
    assert.equal(wsInfo.colDisplay, 'none');
    assert.equal(wsInfo.restored, true);
    assert.equal(wsInfo.anims, 0);
    passed.push('workspace-variants-and-sidebar');

    // Check 2: Open Chinese translation directly from workspace pill, then switch to Original via reader bar, verify 2 tabs + unified note
    await win.webContents.executeJavaScript(`document.querySelectorAll('.paper-card .paper-variant-btn')[1].click()`);
    await win.webContents.executeJavaScript(`new Promise((resolve) => {
      const check = () => {
        const s = window.__scholarDockDebug.getState();
        if (s.readyPdfPaperId === 'zotero:1:MULTI01::att:ZH1' && s.notePath) resolve(true);
        else setTimeout(check, 40);
      };
      check();
    })`);

    // Write a note while reading Chinese translation
    await win.webContents.executeJavaScript(`(() => {
      const ed = document.getElementById('note-editor');
      ed.value = ed.value + ' Unified bilingual note check ';
      ed.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await win.webContents.executeJavaScript(`window.__scholarDockDebug.flushAllDirtyNoteDrafts()`);

    // Switch to Original PDF via #paper-variants-bar button 0
    await win.webContents.executeJavaScript(`document.querySelectorAll('#paper-variants-bar .paper-variant-btn')[0].click()`);
    const variantState = await win.webContents.executeJavaScript(`new Promise((resolve) => {
      const check = () => {
        const s = window.__scholarDockDebug.getState();
        if (s.readyPdfPaperId === 'zotero:1:MULTI01::att:ORIG1') {
          resolve({
            tabCount: s.openPaperTabs.length,
            tabTitles: [...document.querySelectorAll('.reader-tab-title')].map((n) => n.textContent.trim()),
            noteText: document.getElementById('note-editor').value,
            notePath: s.notePath,
          });
        } else setTimeout(check, 40);
      };
      check();
    })`);
    assert.equal(variantState.tabCount, 2);
    assert.ok(variantState.tabTitles.some((t) => t.includes('\u4e2d\u8bd1\u7248')));
    assert.ok(variantState.tabTitles.some((t) => t.includes('\u539f\u7248')));
    assert.ok(variantState.noteText.includes('Unified bilingual note check'));
    passed.push('multi-pdf-tabs-and-unified-note');

    // Check 3: Reader sidebar & Notes drawer show/hide buttons + restore strip + zero animations
    const panelState = await win.webContents.executeJavaScript(`(() => {
      document.getElementById('btn-collapse-nav').click();
      const navHidden = document.body.classList.contains('reader-nav-collapsed');
      document.getElementById('btn-toggle-nav').click();
      const navShown = !document.body.classList.contains('reader-nav-collapsed');

      document.getElementById('btn-collapse-notes').click();
      const notesHidden = document.getElementById('notes-drawer').classList.contains('hidden');
      const barVisible = getComputedStyle(document.getElementById('notes-collapsed-bar')).display !== 'none';
      document.getElementById('btn-expand-notes').click();
      const notesRestored = !document.getElementById('notes-drawer').classList.contains('hidden');
      const barHiddenAgain = getComputedStyle(document.getElementById('notes-collapsed-bar')).display === 'none';
      return { navHidden, navShown, notesHidden, barVisible, notesRestored, barHiddenAgain, anims: document.getAnimations().length };
    })()`);
    assert.deepEqual(panelState, {
      navHidden: true,
      navShown: true,
      notesHidden: true,
      barVisible: true,
      notesRestored: true,
      barHiddenAgain: true,
      anims: 0,
    });
    passed.push('reader-and-notes-toggles');

    // Check 4: Modern Gemini Lexical composer PDF feed & quote send
    aiManager.setBounds({ x: 900, y: 80, width: 480, height: 780 });
    aiManager.setVisible(true);
    await win.webContents.executeJavaScript(`new Promise((resolve) => {
      const check = () => window.__scholarDockDebug.getState().aiState.contextReady ? resolve(true) : setTimeout(check, 30);
      check();
    })`);
    const sendPdfRes = await win.webContents.executeJavaScript(`(() => {
      const p = window.__scholarDockDebug.getState().activePaper;
      return window.scholarDock.sendFullPdfToAi({ pdfPath: p.pdfPath, paperId: p.id, expectedProvider: 'gemini' })
        .catch((err) => ({ error: err.message || String(err) }));
    })()`);
    assert.equal(sendPdfRes.error, undefined, sendPdfRes.error);
    assert.equal(sendPdfRes.confirmed, true);
    const sendQuoteRes = await win.webContents.executeJavaScript(`window.scholarDock.sendQuoteToAi({
      paper: window.__scholarDockDebug.getState().activePaper,
      page: 1,
      selectedText: 'Scaled Dot-Product Attention',
      mode: 'explain',
      expectedProvider: 'gemini',
    }).catch((err) => ({ error: err.message || String(err) }))`);
    assert.equal(sendQuoteRes.error, undefined, sendQuoteRes.error);
    assert.equal(sendQuoteRes.confirmed, true);
    passed.push('gemini-lexical-pdf-and-quote');

    fs.writeFileSync(reportFile, JSON.stringify({ ok: true, passed, error: null }), 'utf8');
  } catch (err) {
    fs.writeFileSync(reportFile, JSON.stringify({ ok: false, passed, error: (err.stack || err.message || String(err)) + ' | passed=' + JSON.stringify(passed) + ' | logs=' + JSON.stringify(logs) }), 'utf8');
    process.exitCode = 1;
  } finally {
    try { aiManager?.destroy(); } catch (_) {}
    try { win?.destroy(); } catch (_) {}
    try { server?.close(); } catch (_) {}
    setTimeout(() => app.exit(process.exitCode || 0), 50);
  }
});
