'use strict';

/**
 * Production-IPC Hidden-Window Electron 33 Integration & Regression Suite
 * Exercises real `registerIpcHandlers` & `attachWindowCloseFlushGuard` from `src/main/main.js`
 * and real `AiWebViewManager` + `StorageService`, isolating only local HTTP & an in-memory clipboard adapter.
 */

process.env.SCHOLARDOCK_SKIP_AUTO_BOOT = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const initSqlJs = require('sql.js');
const { app, BrowserWindow, clipboard: osClipboard } = require('electron');

const { StorageService } = require('../src/main/storage-service');
const { AiWebViewManager, getPdfDragIcon } = require('../src/main/ai-bridge');
const { registerIpcHandlers, attachWindowCloseFlushGuard } = require('../src/main/main');

const profile = process.argv[3] || fs.mkdtempSync(path.join(os.tmpdir(), 'sd-test-profile-'));
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const resultFile = process.argv[2] || path.join(os.tmpdir(), 'scholardock-e2e-result.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildSyntheticPdfBuffer(pageTexts) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesPlaceholderId = addObj('');
  const kidIds = [];

  for (const rawText of pageTexts) {
    const escaped = String(rawText).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const stream = `BT /F1 20 Tf 56 760 Td (${escaped}) Tj ET`;
    const contentId = addObj(
      `<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}\nendstream`
    );
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesPlaceholderId} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    kidIds.push(pageId);
  }

  objects[pagesPlaceholderId - 1] = `<< /Type /Pages /Kids [${kidIds
    .map((id) => `${id} 0 R`)
    .join(' ')}] /Count ${kidIds.length} >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesPlaceholderId} 0 R >>`);

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}

/**
 * Isolated in-memory clipboard + WebContents paste adapter so automated tests NEVER touch
 * the user's Windows system clipboard while exercising real AiWebViewManager paste pipelines.
 */
function createIsolatedClipboardAdapter(hooks) {
  const state = {
    kind: 'empty',
    text: '',
    imageDataUrl: '',
    filePath: '',
    fileHistory: [],
  };

  return {
    getState: () => ({ ...state, fileHistory: [...state.fileHistory] }),
    readText: () => (state.kind === 'text' ? state.text : ''),
    writeText: (text) => {
      state.kind = 'text';
      state.text = String(text ?? '');
    },
    writeImage: (_img, dataUrl = '') => {
      state.kind = 'image';
      state.imageDataUrl = String(dataUrl || 'data:image/png;base64,isolated');
    },
    writeFileDrop: (filePath) => {
      if (!filePath || !fs.existsSync(filePath)) {
        throw new Error(`文件不存在: ${filePath}`);
      }
      state.kind = 'file';
      state.filePath = filePath;
      state.fileHistory.push(filePath);
      return { method: 'isolated-file-drop', ok: true };
    },
    pasteToWebContents: async (wc) => {
      if (hooks.pasteDelayMs > 0) {
        await sleep(hooks.pasteDelayMs);
      }
      if (!wc || wc.isDestroyed()) return;
      const snap = { ...state };
      await wc.executeJavaScript(
        `(() => {
          const payload = ${JSON.stringify(snap)};
          const active = document.activeElement;
          if (payload.kind === 'text') {
            if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
              const start = active.selectionStart ?? active.value.length;
              const end = active.selectionEnd ?? active.value.length;
              active.value = active.value.slice(0, start) + payload.text + active.value.slice(end);
              active.dispatchEvent(new Event('input', { bubbles: true }));
            } else if (active && active.isContentEditable) {
              active.innerText = (active.innerText || '') + payload.text;
              active.dispatchEvent(new Event('input', { bubbles: true }));
            }
          } else if (payload.kind === 'image' || payload.kind === 'file') {
            const host = document.getElementById('attachments') || document.body;
            const chip = document.createElement('div');
            chip.setAttribute('data-attachment', '1');
            chip.dataset.kind = payload.kind;
            chip.textContent = payload.kind === 'file' ? payload.filePath : 'pasted-image';
            host.appendChild(chip);
          }
        })();`,
        true
      );
    },
  };
}

/**
 * Local offline AI server supporting delayed routes (e.g. `/app/slowA` taking 700ms).
 */
function startOfflineAiServer(hooks) {
  const server = http.createServer(async (req, res) => {
    const reqUrl = req.url || '/';
    hooks.httpHitCountByPath.set(reqUrl, (hooks.httpHitCountByPath.get(reqUrl) || 0) + 1);

    const routeDelay = hooks.httpDelayMsByPath.get(reqUrl) || 0;
    if (routeDelay > 0) {
      await sleep(routeDelay);
    }
    if (res.writableEnded || res.destroyed) return;

    if (reqUrl === '/app/gone') {
      res.writeHead(302, { Location: '/app' });
      res.end();
      return;
    }

    if (reqUrl === '/app/queryThread') {
      res.writeHead(302, { Location: '/app/queryThread?hl=zh-CN&pli=1' });
      res.end();
      return;
    }

    if (reqUrl.startsWith('/login-no-input') || reqUrl.startsWith('/no-input-page')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html><html><head><title>No Input Page</title></head>
        <body><h1>Page without prompt textarea</h1><button id="login-btn">Action</button></body></html>`);
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html><head><title>Offline AI (${reqUrl})</title></head>
      <body style="margin:0;padding:16px;background:#111;color:#eee;">
        <div id="route-banner">${reqUrl}</div>
        <div id="attachments"></div>
        <textarea id="prompt-textarea" style="width:300px;height:100px;display:block;"></textarea>
      </body></html>`);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function runAllSuites() {
  const report = { passed: [], failed: [] };
  const unhandledRejections = [];
  const onUnhandledRejection = (reason) => {
    unhandledRejections.push(reason ? reason.stack || reason.message || String(reason) : 'unknown');
  };
  process.on('unhandledRejection', onUnhandledRejection);

  // Guard OS clipboard write methods WITHOUT ever reading or writing/rolling back the user's real clipboard!
  let osClipboardWriteCalls = 0;
  const origOsClipFns = {};
  for (const fnName of [
    'writeText',
    'writeImage',
    'writeBuffer',
    'write',
    'clear',
    'writeHTML',
    'writeRTF',
  ]) {
    if (typeof osClipboard[fnName] === 'function') {
      origOsClipFns[fnName] = osClipboard[fnName];
      osClipboard[fnName] = () => {
        osClipboardWriteCalls += 1;
      };
    }
  }

  const hooks = {
    httpDelayMsByPath: new Map(),
    httpHitCountByPath: new Map(),
    pdfReadDelayMsByPath: new Map(),
    screenshotNoteSaveDelayMs: 0,
    screenshotSaveGate: null,
    pasteDelayMs: 0,
    dialogResponsesQueue: [],
    dialogCalls: [],
  };

  const isolatedClipboard = createIsolatedClipboardAdapter(hooks);
  const testDialogAdapter = {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showMessageBox: async (_win, opts) => {
      hooks.dialogCalls.push({ title: opts.title, message: opts.message, buttons: opts.buttons });
      const nextResp = hooks.dialogResponsesQueue.length ? hooks.dialogResponsesQueue.shift() : 1;
      return { response: nextResp };
    },
  };

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-audit2-e2e-'));
  const aiSrv = await startOfflineAiServer(hooks);

  let mainWindow = null;
  let aiManager = null;
  let storage = null;

  try {
    const notesDirOld = path.join(tmpRoot, 'notes-old');
    const notesDirNew = path.join(tmpRoot, 'notes-new');
    const notesDirThird = path.join(tmpRoot, 'notes-third');
    fs.mkdirSync(notesDirOld, { recursive: true });
    fs.mkdirSync(notesDirNew, { recursive: true });
    fs.mkdirSync(notesDirThird, { recursive: true });

    const pdfAPath = path.join(tmpRoot, 'Paper_A_One_Page.pdf');
    const pdfBPath = path.join(tmpRoot, 'Paper_B_Two_Pages.pdf');
    const pdfCPath = path.join(tmpRoot, 'Paper_C_Three_Pages.pdf');
    fs.writeFileSync(pdfAPath, buildSyntheticPdfBuffer(['paper A page 1 unique body']));
    fs.writeFileSync(pdfBPath, buildSyntheticPdfBuffer(['paper B page 1', 'paper B page 2']));
    fs.writeFileSync(
      pdfCPath,
      buildSyntheticPdfBuffer(['paper C page 1 body', 'paper C page 2 body', 'paper C page 3 body'])
    );

    storage = new StorageService({
      userDataDir: path.join(tmpRoot, 'userData'),
      defaultZoteroInfo: { dataDir: path.join(tmpRoot, 'NoZotero'), attachmentBaseDir: '' },
      defaultDocumentsDir: tmpRoot,
    });
    storage.updateConfig({ notesDir: notesDirOld, aiProxyRules: 'direct' });

    const imported = storage.importLocalPdfs([pdfAPath, pdfBPath, pdfCPath], { copyFile: false });
    const paperA = imported.find((p) => p.pdfPath === pdfAPath);
    const paperB = imported.find((p) => p.pdfPath === pdfBPath);
    const paperC = imported.find((p) => p.pdfPath === pdfCPath);

    const testProviders = {
      gemini: { id: 'gemini', name: 'Gemini', homeUrl: `${aiSrv.baseUrl}/app` },
      chatgpt: { id: 'chatgpt', name: 'ChatGPT', homeUrl: `${aiSrv.baseUrl}/` },
      claude: { id: 'claude', name: 'Claude', homeUrl: `${aiSrv.baseUrl}/new` },
    };
    const testPartition = `persist:sd-audit2-${Date.now()}`;

    // Register 100% PRODUCTION IPC handlers from src/main/main.js
    registerIpcHandlers({
      getMainWindow: () => mainWindow,
      getStorage: () => storage,
      getAiManager: () => aiManager,
      clipboardAdapter: isolatedClipboard,
      dialogAdapter: testDialogAdapter,
      onBeforeReadPdf: async (pdfPath) => {
        const d = hooks.pdfReadDelayMsByPath.get(pdfPath) || 0;
        if (d > 0) await sleep(d);
      },
      onBeforeScreenshotNoteSave: async () => {
        if (hooks.screenshotSaveGate) {
          await hooks.screenshotSaveGate;
        }
        if (hooks.screenshotNoteSaveDelayMs > 0) {
          await sleep(hooks.screenshotNoteSaveDelayMs);
        }
      },
    });

    mainWindow = new BrowserWindow({
      width: 1520,
      height: 940,
      useContentSize: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'src', 'main', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });

    aiManager = new AiWebViewManager({
      mainWindow,
      storage,
      providers: testProviders,
      partitionName: testPartition,
      clipboardAdapter: isolatedClipboard,
      onStateChange: (st) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('ai:state-changed', {
            ...st,
            allBindings: st.autoBound ? storage.getAllBindings() : undefined,
          });
        }
      },
    });

    // Attach 100% PRODUCTION window-close flush guard with 240ms timeout so we can test timeout & normal flush
    attachWindowCloseFlushGuard(mainWindow, {
      getStorage: () => storage,
      getAiManager: () => aiManager,
      onConfirmedDestroy: () => {
        aiManager = null;
      },
      dialogAdapter: testDialogAdapter,
      flushTimeoutMs: 240,
    });

    await mainWindow.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
    aiManager.init();

    const wc = mainWindow.webContents;
    await wc.executeJavaScript(`(() => {
      window.__rendererUnhandledRejections = [];
      window.addEventListener('unhandledrejection', (ev) => {
        const r = ev && ev.reason;
        window.__rendererUnhandledRejections.push(r ? (r.stack || r.message || String(r)) : 'unknown');
      });
    })()`);
    for (let i = 0; i < 60; i++) {
      if (await wc.executeJavaScript('Boolean(window.__scholarDockReady)')) break;
      await sleep(50);
    }
    await aiManager._waitForViewReady('gemini', 5000);

    const onePxPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    // =========================================================================
    // 1. Audit-1 P1-1 & Audit-2 P1-3:
    //    (a) A slow screenshot -> switch to B & edit -> A finishes -> B untouched
    //    (b) Fast A -> B -> A BEFORE screenshot callback finishes, then user types "-EDIT" -> screenshot NOT lost & NOT duplicated!
    // =========================================================================
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperA)})`
    );
    await aiManager._waitForViewReady('gemini', 5000);

    await wc.executeJavaScript(`(() => {
      const ed = document.getElementById('note-editor');
      ed.value = 'A-base';
      ed.dispatchEvent(new Event('input'));
      return window.__scholarDockDebug.flushAllDirtyNoteDrafts();
    })()`);
    const noteAPathOld = storage.resolveNotePath(paperA, notesDirOld);
    const noteBPathOld = storage.resolveNotePath(paperB, notesDirOld);
    assert.equal(fs.readFileSync(noteAPathOld, 'utf8'), 'A-base');

    // (1a) A slow screenshot -> switch to B & stay on B while A finishes -> B editor & disk untouched!
    let releaseStayOnBGate;
    hooks.screenshotSaveGate = new Promise((r) => {
      releaseStayOnBGate = r;
    });
    await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      window.__stayOnBCropPromise = window.__scholarDockDebug.dispatchScreenshotForPaper({
        originPaper: { ...st.activePaper },
        originOpenSeq: st.paperOpenSeq,
        pageNum: 1,
        dataUrl: ${JSON.stringify(onePxPng)},
        alsoSaveToNote: true,
      });
    })()`);
    await sleep(35);
    await wc.executeJavaScript(`(async () => {
      await window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperB)});
      const ed = document.getElementById('note-editor');
      ed.value = 'B-stay-on-B-body\\n';
      ed.dispatchEvent(new Event('input'));
    })()`);
    hooks.screenshotSaveGate = null;
    releaseStayOnBGate();
    await wc.executeJavaScript('window.__stayOnBCropPromise');
    await wc.executeJavaScript('window.__scholarDockDebug.flushAllDirtyNoteDrafts()');

    assert.equal(fs.readFileSync(noteBPathOld, 'utf8'), 'B-stay-on-B-body\n');
    assert.equal(
      (fs.readFileSync(noteAPathOld, 'utf8').match(/📸 截图摘录/g) || []).length,
      1,
      'A disk note must receive screenshot 1 while user stayed on B'
    );

    // Reopen A (now has A-base + 1 screenshot) and reset to clean 'A-base-reopen' for clean 1b test
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperA)})`
    );
    await aiManager._waitForViewReady('gemini', 5000);
    await wc.executeJavaScript(`(() => {
      const ed = document.getElementById('note-editor');
      ed.value = 'A-base';
      ed.dispatchEvent(new Event('input'));
      return window.__scholarDockDebug.flushAllDirtyNoteDrafts();
    })()`);
    assert.equal(fs.readFileSync(noteAPathOld, 'utf8'), 'A-base');

    // (1b) Fast A -> B -> A BEFORE screenshot callback returns!
    let releaseFastReopenGate;
    hooks.screenshotSaveGate = new Promise((r) => {
      releaseFastReopenGate = r;
    });
    await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      window.__fastReopenCropDone = false;
      window.__fastReopenCropPromise = window.__scholarDockDebug
        .dispatchScreenshotForPaper({
          originPaper: { ...st.activePaper },
          originOpenSeq: st.paperOpenSeq,
          pageNum: 1,
          dataUrl: ${JSON.stringify(onePxPng)},
          alsoSaveToNote: true,
        })
        .then(() => { window.__fastReopenCropDone = true; });
    })()`);

    // Switch to B, edit B, then switch BACK to A while screenshot callback is gated mid-flight!
    await sleep(35);
    await wc.executeJavaScript(`(async () => {
      await window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperB)});
      const ed = document.getElementById('note-editor');
      ed.value = 'B-isolated-body\\n';
      ed.dispatchEvent(new Event('input'));
    })()`);
    await sleep(35);
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperA)})`
    );

    const cropAlreadyDoneAtReopen = await wc.executeJavaScript('Boolean(window.__fastReopenCropDone)');
    assert.equal(
      cropAlreadyDoneAtReopen,
      false,
      'Must have returned to Paper A BEFORE screenshot callback finished'
    );

    // Release gate so screenshot callback arrives while reopened A is active, THEN type "-EDIT" at end!
    hooks.screenshotSaveGate = null;
    releaseFastReopenGate();
    await wc.executeJavaScript('window.__fastReopenCropPromise');

    await wc.executeJavaScript(`(async () => {
      const ed = document.getElementById('note-editor');
      ed.value = ed.value + '\\n-EDIT-AFTER-REOPEN\\n';
      ed.dispatchEvent(new Event('input'));
      await window.__scholarDockDebug.flushAllDirtyNoteDrafts();
    })()`);

    const diskAAfterFastABA = fs.readFileSync(noteAPathOld, 'utf8');
    const diskBAfterFastABA = fs.readFileSync(noteBPathOld, 'utf8');

    assert.ok(diskAAfterFastABA.startsWith('A-base'), 'A-base must remain at start of A note');
    assert.equal(
      (diskAAfterFastABA.match(/📸 截图摘录/g) || []).length,
      1,
      'Screenshot must appear ONCE in A note after fast A->B->A + edit (neither wiped nor duplicated)'
    );
    assert.ok(
      diskAAfterFastABA.includes('-EDIT-AFTER-REOPEN'),
      'Subsequent edit after fast A->B->A must persist alongside screenshot'
    );
    assert.equal(diskBAfterFastABA, 'B-isolated-body\n', 'B note must remain completely isolated');
    report.passed.push(
      'Audit-2 P1-3 & Audit-1 P1-1: 快速 A->B->A 早于截图返回后再编辑，截图链接精准保留 1 次且 B 零串写'
    );

    // =========================================================================
    // 2. Audit-2 P1-2: Screenshot Crossing `notesDir` Switch (Unchecked Migration, Both Edited & Unedited)
    // =========================================================================
    const noteFileNameA = path.basename(noteAPathOld);
    const noteAPathNew = path.join(notesDirNew, noteFileNameA);
    const noteAPathThird = path.join(notesDirThird, noteFileNameA);
    fs.writeFileSync(noteAPathNew, '# NEW_DIR_PREEXISTING_A\nDO_NOT_MIX_WITH_OLD_DIR\n', 'utf8');
    fs.writeFileSync(noteAPathThird, '# THIRD_DIR_PREEXISTING_A\n', 'utf8');

    // Case 2A: Edit old note & save once, initiate slow screenshot, switch notesDir to notesDirNew BEFORE callback returns
    await aiManager._waitForViewReady('gemini', 5000);
    await wc.executeJavaScript(`(async () => {
      const ed = document.getElementById('note-editor');
      ed.value = 'OLD_DIR_EDITED_ONCE\\n';
      ed.dispatchEvent(new Event('input'));
      await window.__scholarDockDebug.flushAllDirtyNoteDrafts();
    })()`);

    let releaseCrossDirGate1;
    hooks.screenshotSaveGate = new Promise((r) => {
      releaseCrossDirGate1 = r;
    });
    await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      window.__crossDirCrop1Done = false;
      window.__crossDirCrop1 = window.__scholarDockDebug
        .dispatchScreenshotForPaper({
          originPaper: { ...st.activePaper },
          originOpenSeq: st.paperOpenSeq,
          pageNum: 1,
          dataUrl: ${JSON.stringify(onePxPng)},
          alsoSaveToNote: true,
        })
        .then(() => { window.__crossDirCrop1Done = true; });
    })()`);

    await sleep(45);
    // Switch directory to notesDirNew WITHOUT migration while screenshot is still in flight!
    await wc.executeJavaScript(`(() => {
      document.getElementById('btn-open-settings').click();
      document.getElementById('cfg-notes-dir').value = ${JSON.stringify(notesDirNew)};
      document.getElementById('cfg-migrate-notes').checked = false;
      document.getElementById('btn-save-settings').click();
    })()`);
    await sleep(160);

    // Confirm new dir note is already loaded in editor while old screenshot callback is STILL in flight
    const midFlightDirCheck = await wc.executeJavaScript(`({
      cropDone: Boolean(window.__crossDirCrop1Done),
      editorVal: document.getElementById('note-editor').value,
      notePath: window.__scholarDockDebug.getState().notePath,
      labelTitle: document.getElementById('note-file-label').title,
    })`);
    assert.equal(
      midFlightDirCheck.cropDone,
      false,
      'Directory switch must complete before slow screenshot finishes'
    );
    assert.equal(midFlightDirCheck.notePath, noteAPathNew);
    assert.ok(midFlightDirCheck.editorVal.includes('NEW_DIR_PREEXISTING_A'));

    // Release gate so slow screenshot callback finishes AFTER new directory is active, then edit & flush in new directory
    hooks.screenshotSaveGate = null;
    releaseCrossDirGate1();
    await wc.executeJavaScript('window.__crossDirCrop1');

    await wc.executeJavaScript(`(async () => {
      const ed = document.getElementById('note-editor');
      ed.value = ed.value + 'ADDED_IN_NEW_DIR\\n';
      ed.dispatchEvent(new Event('input'));
      await window.__scholarDockDebug.flushAllDirtyNoteDrafts();
    })()`);

    const oldMdContent = fs.readFileSync(noteAPathOld, 'utf8');
    const newMdContent = fs.readFileSync(noteAPathNew, 'utf8');

    assert.ok(oldMdContent.includes('OLD_DIR_EDITED_ONCE'), 'Old dir Markdown must retain old text');
    assert.ok(oldMdContent.includes('📸 截图摘录'), 'Old dir Markdown must receive old screenshot');
    assert.ok(
      !oldMdContent.includes('NEW_DIR_PREEXISTING_A') && !oldMdContent.includes('ADDED_IN_NEW_DIR'),
      'Old dir Markdown must NEVER be overwritten with new dir content'
    );
    assert.ok(
      newMdContent.includes('NEW_DIR_PREEXISTING_A') && newMdContent.includes('ADDED_IN_NEW_DIR'),
      'New dir Markdown must hold new dir content + edits'
    );
    assert.ok(
      !newMdContent.includes('📸 截图摘录'),
      'New dir Markdown must not receive old dir screenshot'
    );

    // Verify relative image path inside oldMdContent resolves inside notesDirOld (NOT notesDirNew!)
    const imgRelMatch = oldMdContent.match(/!\[[^\]]*\]\((assets\/[^)]+)\)/);
    assert.ok(imgRelMatch, 'Old dir Markdown must contain relative assets/... image link');
    const imgResolvedInOld = path.resolve(path.dirname(noteAPathOld), imgRelMatch[1]);
    const imgResolvedInNew = path.resolve(path.dirname(noteAPathNew), imgRelMatch[1]);
    assert.equal(
      fs.existsSync(imgResolvedInOld),
      true,
      'Screenshot PNG must exist relative to old Markdown dir'
    );
    assert.equal(
      fs.existsSync(imgResolvedInNew),
      false,
      'Screenshot PNG must NOT be misplaced into new dir'
    );

    // Case 2B: Unedited note in notesDirNew -> initiate slow screenshot -> switch to notesDirThird -> verify label & state path stay in notesDirThird
    await aiManager._waitForViewReady('gemini', 5000);
    let releaseCrossDirGate2;
    hooks.screenshotSaveGate = new Promise((r) => {
      releaseCrossDirGate2 = r;
    });
    await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      window.__crossDirCrop2 = window.__scholarDockDebug.dispatchScreenshotForPaper({
        originPaper: { ...st.activePaper },
        originOpenSeq: st.paperOpenSeq,
        pageNum: 1,
        dataUrl: ${JSON.stringify(onePxPng)},
        alsoSaveToNote: true,
      });
    })()`);
    await sleep(45);
    await wc.executeJavaScript(`(() => {
      document.getElementById('btn-open-settings').click();
      document.getElementById('cfg-notes-dir').value = ${JSON.stringify(notesDirThird)};
      document.getElementById('cfg-migrate-notes').checked = false;
      document.getElementById('btn-save-settings').click();
    })()`);
    await sleep(160);
    hooks.screenshotSaveGate = null;
    releaseCrossDirGate2();
    await wc.executeJavaScript('window.__crossDirCrop2');

    const thirdDirUiCheck = await wc.executeJavaScript(`(async () => {
      const ed = document.getElementById('note-editor');
      ed.value = ed.value + 'SAVED_STRICTLY_TO_THIRD_DIR\\n';
      ed.dispatchEvent(new Event('input'));
      await window.__scholarDockDebug.flushAllDirtyNoteDrafts();
      const st = window.__scholarDockDebug.getState();
      return {
        stateNotePath: st.notePath,
        draftNotePath: st.noteDrafts.get(st.activePaper.id).notePath,
        labelTitle: document.getElementById('note-file-label').title,
      };
    })()`);
    assert.equal(thirdDirUiCheck.stateNotePath, noteAPathThird);
    assert.equal(thirdDirUiCheck.draftNotePath, noteAPathThird);
    assert.equal(thirdDirUiCheck.labelTitle, noteAPathThird);
    assert.ok(fs.readFileSync(noteAPathThird, 'utf8').includes('SAVED_STRICTLY_TO_THIRD_DIR'));
    assert.ok(!fs.readFileSync(noteAPathNew, 'utf8').includes('SAVED_STRICTLY_TO_THIRD_DIR'));
    report.passed.push(
      'Audit-2 P1-2: 截图跨越笔记目录切换时，旧操作严格锚定旧目录及旧 assets，新目录路径与内容零污染'
    );

    // =========================================================================
    // 3. Audit-2 P2-1: Switch Papers Mid-Paste (After Image Paste, Before Caption Paste) -> Local Note Still Saved!
    // =========================================================================
    await aiManager._waitForViewReady('gemini', 5000);
    aiManager.captionDelayMs = 300;
    const beforeP21NoteA = fs.readFileSync(noteAPathThird, 'utf8');
    const beforeCropCountA = (beforeP21NoteA.match(/📸 截图摘录/g) || []).length;

    await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      window.__midPasteSwitchCrop = window.__scholarDockDebug.dispatchScreenshotForPaper({
        originPaper: { ...st.activePaper },
        originOpenSeq: st.paperOpenSeq,
        pageNum: 1,
        dataUrl: ${JSON.stringify(onePxPng)},
        alsoSaveToNote: true,
      });
    })()`);

    // Wait 150ms (image paste finished, currently paused inside 300ms captionDelayMs!), then switch to Paper B!
    await sleep(150);
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperB)})`
    );
    await wc.executeJavaScript('window.__midPasteSwitchCrop');
    aiManager.captionDelayMs = 120;
    await aiManager._waitForViewReady('gemini', 5000);

    const afterP21NoteA = fs.readFileSync(noteAPathThird, 'utf8');
    assert.equal(
      (afterP21NoteA.match(/📸 截图摘录/g) || []).length,
      beforeCropCountA + 1,
      'Local note excerpt on Paper A must still be saved even when user switches to B mid-paste'
    );
    const bPromptVal = await aiManager.views
      .get('gemini')
      .webContents.executeJavaScript(`document.getElementById('prompt-textarea').value`);
    assert.equal(bPromptVal, '', 'Paper A caption must NOT be pasted into Paper B blank prompt');
    report.passed.push(
      'Audit-2 P2-1: 截图粘贴中途切走取消后段网页粘贴，但勾选的原文献本地截图摘录依然完整落盘'
    );

    // =========================================================================
    // 4. Audit-1 P1-2 & Audit-2 P2-3: Pre-Switch/Capture Flush + Real Filesystem EISDIR Without unhandledRejection
    // =========================================================================
    // Currently on Paper B in notesDirThird
    const noteBPathThird = storage.resolveNotePath(paperB, notesDirThird);
    isolatedClipboard.writeText('ISOLATED_CLIPBOARD_AI_REPLY_99');

    await wc.executeJavaScript(`(async () => {
      const ed = document.getElementById('note-editor');
      ed.value = 'B-pre-capture-edit\\n';
      ed.dispatchEvent(new Event('input'));
      document.getElementById('btn-capture-ai-reply').click();
    })()`);
    await sleep(160);
    const diskBCaptured = fs.readFileSync(noteBPathThird, 'utf8');
    assert.ok(
      diskBCaptured.indexOf('B-pre-capture-edit') <
        diskBCaptured.indexOf('ISOLATED_CLIPBOARD_AI_REPLY_99')
    );

    // Replace noteBPathThird on disk with a DIRECTORY so real StorageService.saveNote triggers genuine libuv EISDIR!
    const backupBPath = `${noteBPathThird}.bak`;
    fs.renameSync(noteBPathThird, backupBPath);
    fs.mkdirSync(noteBPathThird, { recursive: true });

    const realEisdirRes = await wc.executeJavaScript(`(async () => {
      const ed = document.getElementById('note-editor');
      ed.value = ed.value + '\\nB-REAL-EISDIR-DRAFT-PRESERVED\\n';
      ed.dispatchEvent(new Event('input'));
      const res = await window.__scholarDockDebug.flushAllDirtyNoteDrafts();
      return {
        res,
        statusText: document.getElementById('note-save-status').textContent,
        editorVal: ed.value,
      };
    })()`);
    await sleep(60);

    assert.equal(realEisdirRes.res.ok, false);
    assert.match(realEisdirRes.res.error, /EISDIR|illegal operation on a directory/i);
    assert.ok(realEisdirRes.statusText.includes('保存失败'));
    assert.ok(realEisdirRes.editorVal.includes('B-REAL-EISDIR-DRAFT-PRESERVED'));
    assert.equal(
      unhandledRejections.length,
      0,
      'Real EISDIR in StorageService queue must produce 0 unhandledRejections'
    );

    // Remove directory obstacle, restore file, and verify retained draft saves cleanly!
    fs.rmSync(noteBPathThird, { recursive: true, force: true });
    fs.renameSync(backupBPath, noteBPathThird);
    const recoveredEisdir = await wc.executeJavaScript(
      `window.__scholarDockDebug.flushAllDirtyNoteDrafts()`
    );
    assert.equal(recoveredEisdir.ok, true);
    assert.ok(fs.readFileSync(noteBPathThird, 'utf8').includes('B-REAL-EISDIR-DRAFT-PRESERVED'));
    report.passed.push(
      'Audit-2 P2-3 & Audit-1 P1-2: 真实文件系统 EISDIR 队列拒绝零 unhandledRejection，草稿保留并可恢复落盘'
    );

    // =========================================================================
    // 5. Audit-2 P1-1: Slow Old Thread Navigation (/app/slowA, 700ms) -> Switch to Unbound C / Bound C + Draft Clearing + Send Gate
    // =========================================================================
    hooks.httpDelayMsByPath.set('/app/slowA', 700);
    const slowAUrl = `${aiSrv.baseUrl}/app/slowA`;
    const fastCUrl = `${aiSrv.baseUrl}/app/fastC`;
    storage.bindSessionUrl(paperA.id, 'gemini', slowAUrl);
    storage.bindSessionUrl(paperC.id, 'gemini', null);

    // 5a: Start from blank /app -> open A (/app/slowA takes 700ms) -> check send disabled -> at 120ms switch to unbound C!
    await wc.executeJavaScript(`(() => {
      window.__openAForSlowNav = window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperA)});
    })()`);
    await sleep(110);

    // Verify send-full-pdf is disabled while /app/slowA target context has NOT yet settled!
    const sendDisabledWhileSlowLoading = await wc.executeJavaScript(
      `document.getElementById('btn-send-full-pdf').disabled`
    );
    assert.equal(
      sendDisabledWhileSlowLoading,
      true,
      'Send controls must stay disabled before target AI page & context are confirmed ready'
    );

    // Switch to unbound C BEFORE /app/slowA commits!
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperC)})`
    );
    // Wait 800ms (past the 700ms /app/slowA server delay)
    await sleep(800);

    assert.equal(
      storage.getBinding(paperC.id).sessions.gemini,
      undefined,
      'Unbound Paper C must NEVER inherit slow in-flight /app/slowA from Paper A'
    );
    assert.equal(aiManager.getCurrentUrl(), `${aiSrv.baseUrl}/app`);
    const cCleanCheck = await aiManager.views.get('gemini').webContents.executeJavaScript(`({
      promptVal: document.getElementById('prompt-textarea').value,
      attCount: document.querySelectorAll('[data-attachment]').length,
    })`);
    assert.equal(cCleanCheck.promptVal, '');
    assert.equal(cCleanCheck.attCount, 0);

    // Switch back to Paper A -> must still load & continue /app/slowA, then enable send button once settled!
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperA)})`
    );
    await aiManager._waitForViewReady('gemini', 5000);
    await sleep(120);
    assert.equal(aiManager.getCurrentUrl(), slowAUrl);
    assert.equal(storage.getBinding(paperA.id).sessions.gemini, slowAUrl);
    const sendEnabledOnceReady = await wc.executeJavaScript(
      `!document.getElementById('btn-send-full-pdf').disabled`
    );
    assert.equal(
      sendEnabledOnceReady,
      true,
      'Send button must enable once PDF & /app/slowA are both ready'
    );

    // 5b: Both A (/app/slowA, 700ms) and C (/app/fastC) bound -> switch A -> C while A is mid-load
    storage.bindSessionUrl(paperC.id, 'gemini', fastCUrl);
    aiManager.navigate('new-chat');
    await aiManager._waitForViewReady('gemini', 5000);

    await wc.executeJavaScript(`(() => {
      window.__openSlowABound = window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperA)});
    })()`);
    await sleep(100);
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperC)})`
    );
    await sleep(800);

    assert.equal(aiManager.getCurrentUrl(), fastCUrl);
    assert.equal(storage.getBinding(paperA.id).sessions.gemini, slowAUrl);
    assert.equal(storage.getBinding(paperC.id).sessions.gemini, fastCUrl);
    hooks.httpDelayMsByPath.delete('/app/slowA');

    // 5c: Unsent draft text & attachment on blank /app for unbound Paper B -> switch to unbound Paper C -> wiped clean!
    storage.bindSessionUrl(paperB.id, 'gemini', null);
    storage.bindSessionUrl(paperC.id, 'gemini', null);
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperB)})`
    );
    await aiManager._waitForViewReady('gemini', 5000);
    await aiManager.views.get('gemini').webContents.executeJavaScript(`(() => {
      const ta = document.getElementById('prompt-textarea');
      ta.value = 'UNSENT_DRAFT_TEXT_FOR_PAPER_B';
      const chip = document.createElement('div');
      chip.setAttribute('data-attachment', '1');
      document.getElementById('attachments').appendChild(chip);
    })()`);

    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperC)})`
    );
    await aiManager._waitForViewReady('gemini', 5000);
    const afterUnboundToUnbound = await aiManager.views.get('gemini').webContents.executeJavaScript(`({
      promptVal: document.getElementById('prompt-textarea').value,
      attCount: document.querySelectorAll('[data-attachment]').length,
    })`);
    assert.equal(
      afterUnboundToUnbound.promptVal,
      '',
      'Unsent prompt draft on blank home must not leak to next unbound paper'
    );
    assert.equal(
      afterUnboundToUnbound.attCount,
      0,
      'Unsent attachments on blank home must not leak to next unbound paper'
    );
    report.passed.push(
      'Audit-2 P1-1: 慢加载取消与 epoch 隔离（A 慢加载切未绑定/已绑定 C、切回 A 续聊、未绑定间草稿清空、未就绪禁用发送）'
    );

    // =========================================================================
    // 6. Audit-1 P1-3: Out-of-Order PDF Loading (Slow 1-Page A [600ms] vs Fast 3-Page C [80ms])
    // =========================================================================
    hooks.pdfReadDelayMsByPath.set(pdfAPath, 600);
    await wc.executeJavaScript(`(() => {
      window.__slowPdfA = window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperA)});
    })()`);
    await sleep(80);
    await wc.executeJavaScript(`(() => {
      window.__fastPdfC = window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperC)});
    })()`);
    await sleep(820);
    await wc.executeJavaScript(`Promise.allSettled([window.__slowPdfA, window.__fastPdfC])`);
    hooks.pdfReadDelayMsByPath.delete(pdfAPath);
    await aiManager._waitForViewReady('gemini', 5000);
    await sleep(80);

    await wc.executeJavaScript(`document.getElementById('btn-send-full-pdf').click()`);
    await sleep(140);

    const outOfOrderPdfSnap = await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      const slots = [...document.querySelectorAll('.pdf-page-slot')];
      return {
        headerTitle: document.getElementById('active-paper-title').textContent,
        totalLabel: document.getElementById('page-total-label').textContent,
        slotCount: slots.length,
        firstPageText: (slots[0] && slots[0].innerText) || '',
        noteVal: document.getElementById('note-editor').value,
      };
    })()`);
    assert.equal(outOfOrderPdfSnap.headerTitle, paperC.title);
    assert.equal(outOfOrderPdfSnap.totalLabel, '3');
    assert.equal(outOfOrderPdfSnap.slotCount, 3);
    assert.ok(outOfOrderPdfSnap.firstPageText.includes('paper C page 1 body'));
    assert.ok(outOfOrderPdfSnap.noteVal.includes(paperC.title));
    assert.equal(isolatedClipboard.getState().fileHistory.pop(), pdfCPath);
    report.passed.push(
      'Audit-1 P1-3: 慢速 PDF 乱序晚返回被销毁隔离，标题/页数/正文/笔记/整篇发送文件完全一致'
    );

    // =========================================================================
    // 7. Audit-1 P1-4, P2-3, P2-6 & Real Corrupted WAL Library Refresh Warning Rendering
    // =========================================================================
    // SPA pushState auto-binds Paper C on ready blank page; explicit unbind + new-chat does not re-bind
    const geminiWc = aiManager.views.get('gemini').webContents;
    const freshCThread = `${aiSrv.baseUrl}/app/threadC_auto`;
    await geminiWc.executeJavaScript(`history.pushState({}, '', '/app/threadC_auto');`);
    await sleep(120);
    assert.equal(storage.getBinding(paperC.id).sessions.gemini, freshCThread);

    aiManager.unbindPaperSession(paperC.id);
    aiManager.navigate('new-chat');
    await aiManager._waitForViewReady('gemini', 5000);
    assert.equal(storage.getBinding(paperC.id).sessions.gemini, undefined);

    // Switch foreground tab to ChatGPT -> background Gemini title update stays isolated
    await wc.executeJavaScript(
      `document.querySelector('.provider-tab[data-provider="chatgpt"]').click()`
    );
    await aiManager._waitForViewReady('chatgpt', 5000);
    await sleep(80);
    await geminiWc.executeJavaScript(`document.title = 'Background Gemini Title Mutation';`);
    await sleep(100);
    assert.equal(
      await wc.executeJavaScript(`document.querySelector('.provider-tab.active').dataset.provider`),
      'chatgpt'
    );

    // Auth page & missing input box both abort paste without mutating isolated clipboard
    aiManager.navigate(`${aiSrv.baseUrl}/login-no-input`);
    await aiManager._waitForViewReady('chatgpt', 5000);
    isolatedClipboard.writeText('DO_NOT_CLOBBER_CLIPBOARD');
    await assert.rejects(aiManager.pasteTextToAi('ABORT_ME'), /登录或非对话页面/);
    assert.equal(isolatedClipboard.readText(), 'DO_NOT_CLOBBER_CLIPBOARD');

    aiManager.navigate(`${aiSrv.baseUrl}/no-input-page`);
    await aiManager._waitForViewReady('chatgpt', 5000);
    await assert.rejects(
      aiManager.pasteTextToAi('ABORT_ME_NO_DOM_INPUT'),
      /未在右侧 AI 页面找到可用的对话输入框/
    );
    assert.equal(isolatedClipboard.readText(), 'DO_NOT_CLOBBER_CLIPBOARD');

    // Drag icon PNG validity
    const icon = getPdfDragIcon();
    assert.equal(icon.isEmpty(), false);
    assert.deepEqual(icon.getSize(), { width: 24, height: 24 });

    // Real corrupted WAL database loaded through production `config:update` + `btn-refresh-lib` -> renders #zotero-wal-warning!
    const realWalDir = path.join(tmpRoot, 'RealCorruptWalZotero');
    fs.mkdirSync(realWalDir, { recursive: true });
    const SQL = await initSqlJs({
      locateFile: (file) => path.join(__dirname, '..', 'node_modules', 'sql.js', 'dist', file),
    });
    const zDb = new SQL.Database();
    zDb.run(`
      CREATE TABLE itemTypes (itemTypeID INT PRIMARY KEY, typeName TEXT);
      CREATE TABLE items (itemID INT PRIMARY KEY, itemTypeID INT, dateAdded TEXT, dateModified TEXT, key TEXT, libraryID INT DEFAULT 1);
      CREATE TABLE collections (collectionID INT PRIMARY KEY, collectionName TEXT, parentCollectionID INT, key TEXT, libraryID INT DEFAULT 1);
    `);
    const exportedWalDbBuf = Buffer.from(zDb.export());
    // Set SQLite format read/write version bytes to 2 (real WAL-mode header) to verify fallback downgrade!
    exportedWalDbBuf[18] = 2;
    exportedWalDbBuf[19] = 2;
    fs.writeFileSync(path.join(realWalDir, 'zotero.sqlite'), exportedWalDbBuf);
    zDb.close();
    fs.writeFileSync(path.join(realWalDir, 'zotero.sqlite-wal'), Buffer.alloc(96, 0xee));

    await wc.executeJavaScript(`(async () => {
      await window.scholarDock.updateConfig({ zoteroDataDir: ${JSON.stringify(realWalDir)} });
      document.getElementById('btn-refresh-lib').click();
    })()`);

    let walUiRendered = { visible: false, text: '' };
    for (let i = 0; i < 40; i++) {
      await sleep(50);
      walUiRendered = await wc.executeJavaScript(`(() => {
        const b = document.getElementById('zotero-wal-warning');
        return {
          visible: !b.classList.contains('hidden'),
          text: b.textContent,
        };
      })()`);
      if (walUiRendered.visible) break;
    }
    assert.equal(
      walUiRendered.visible,
      true,
      'Real corrupted WAL must render warning banner via production refresh pipeline'
    );
    assert.match(walUiRendered.text, /WAL/);
    report.passed.push(
      'Audit-1 P1-4, P2-1, P2-3, P2-6: 会话解绑/后台隔离、缺失输入框保护、有效拖拽图标及真实损坏 WAL 告警渲染'
    );

    // =========================================================================
    // 8. Audit-1 P2-4 & P2-5: 1520px @ 200% Zoom Left Edge, 1024px Narrow Window, & Page/Custom Zoom Persistence
    // =========================================================================
    aiManager.navigate(`${aiSrv.baseUrl}/c/chat_ready_for_layout`);
    await aiManager._waitForViewReady('chatgpt', 5000);

    mainWindow.setContentSize(1520, 940);
    await sleep(100);
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperC)})`
    );
    await aiManager._waitForViewReady('chatgpt', 5000);
    await sleep(140);

    const zoom200 = await wc.executeJavaScript(`(async () => {
      const sel = document.getElementById('zoom-select');
      sel.value = '2';
      sel.dispatchEvent(new Event('change'));
      await new Promise((r) => setTimeout(r, 180));
      const scroller = document.getElementById('pdf-scroll-container');
      scroller.scrollLeft = 0;
      const vp = scroller.getBoundingClientRect();
      const pg = document.querySelector('.pdf-page-slot[data-page="1"]').getBoundingClientRect();
      return { vpLeft: vp.left, pgLeft: pg.left, pgWidth: pg.width };
    })()`);
    assert.ok(zoom200.pgWidth >= 1180);
    assert.ok(zoom200.pgLeft >= zoom200.vpLeft);

    mainWindow.setContentSize(1024, 720);
    await sleep(150);
    const narrow1024 = await wc.executeJavaScript(`(() => {
      window.dispatchEvent(new Event('resize'));
      const right = document.getElementById('right-pane').getBoundingClientRect();
      const center = document.getElementById('center-pane').getBoundingClientRect();
      const sendBtn = document.getElementById('btn-send-full-pdf').getBoundingClientRect();
      return {
        winW: window.innerWidth,
        rightEdge: right.right,
        centerLeft: center.left,
        centerRight: center.right,
        btnLeft: sendBtn.left,
        btnRight: sendBtn.right,
      };
    })()`);
    assert.ok(Math.round(narrow1024.rightEdge) <= narrow1024.winW);
    assert.ok(
      narrow1024.btnLeft >= narrow1024.centerLeft && narrow1024.btnRight <= narrow1024.centerRight
    );

    // Jump to Page 3 + click zoom-out (2.0 -> 1.8) -> switch to A -> reopen C
    await wc.executeJavaScript(`(async () => {
      const jump = document.getElementById('page-jump-input');
      jump.value = '3';
      jump.dispatchEvent(new Event('change'));
      document.getElementById('btn-zoom-out').click();
      await new Promise((r) => setTimeout(r, 180));
    })()`);
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperA)})`
    );
    await sleep(100);
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperC)})`
    );
    await sleep(160);

    const restoredProgress = await wc.executeJavaScript(`({
      page: window.__scholarDockDebug.getState().currentPage,
      scale: window.__scholarDockDebug.getState().scaleMode,
      selectVal: document.getElementById('zoom-select').value,
    })`);
    assert.equal(restoredProgress.page, 3);
    assert.equal(restoredProgress.scale, '1.8');
    assert.equal(restoredProgress.selectVal, '1.8');
    report.passed.push(
      'Audit-1 P2-4 & P2-5: 200% 缩放左边缘可滚回、1024px 窄窗口零溢出、跳页与自定义加减缩放持久化'
    );

    // =========================================================================
    // 8B (Suite 9/10). Audit-3 (1.1.1 Re-Audit) Full Verification:
    //    - P1-2: Bound `/app/gone` 302 -> `/app` stays not-ready & blocks PDF paste; `/app/queryThread` 302 -> `?hl=zh-CN` hits once & enables send
    //    - P2-3: Slow home load disables `#btn-bind-session` & blocks binding old conversation to new paper
    //    - Finding 6A: Re-selecting same unbound paper preserves unsent draft text on home page
    //    - P2-5: Regular file blocking `assets` surfaces `noteError` + 1-click local-only retry without duplicate AI paste
    //    - Finding 6B: Empty clipboard `#btn-capture-ai-reply` produces 0 renderer `unhandledrejection`
    //    - P1-1 Reload Error: `reloadPaperNote` failure locks editor read-only so old text cannot overwrite new directory
    // =========================================================================
    await wc.executeJavaScript(
      `document.querySelector('.provider-tab[data-provider="gemini"]').click()`
    );
    await aiManager._waitForViewReady('gemini', 5000);
    await sleep(80);

    // (a) Bound `/app/gone` -> 302 -> `/app`
    const goneUrl = `${aiSrv.baseUrl}/app/gone`;
    storage.bindSessionUrl(paperA.id, 'gemini', goneUrl);
    const fileHistLenBeforeGone = isolatedClipboard.getState().fileHistory.length;

    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperA)})`
    );
    await aiManager._waitForViewReady('gemini', 5000);
    await sleep(120);

    const goneStateSnap = await wc.executeJavaScript(`({
      contextReady: window.__scholarDockDebug.getState().aiState.contextReady,
      boundInvalid: window.__scholarDockDebug.getState().aiState.boundSessionInvalid,
      sendDisabled: document.getElementById('btn-send-full-pdf').disabled,
      retryVisible: !document.getElementById('btn-retry-bound-session').classList.contains('hidden'),
      switchNewVisible: !document.getElementById('btn-switch-new-session').classList.contains('hidden'),
    })`);
    assert.equal(
      goneStateSnap.contextReady,
      false,
      '302 redirect from bound thread to /app must NOT be contextReady'
    );
    assert.equal(
      goneStateSnap.boundInvalid,
      true,
      '302 redirect from bound thread to /app must flag boundSessionInvalid'
    );
    assert.equal(
      goneStateSnap.sendDisabled,
      true,
      'Send PDF button must stay disabled when bound thread fell back to home'
    );
    assert.equal(goneStateSnap.retryVisible, true);
    assert.equal(goneStateSnap.switchNewVisible, true);

    // Direct IPC call to sendFullPdfToAi must ALSO reject without writing PDF to clipboard!
    await assert.rejects(
      wc.executeJavaScript(
        `window.scholarDock.sendFullPdfToAi({ pdfPath: ${JSON.stringify(pdfAPath)}, paperId: ${JSON.stringify(paperA.id)}, expectedProvider: 'gemini' })`
      )
    );
    assert.equal(
      isolatedClipboard.getState().fileHistory.length,
      fileHistLenBeforeGone,
      'Blocked paste on invalid bound session must NOT touch clipboard'
    );

    // Clicking "改用新会话" clears stale binding and makes blank home ready
    await wc.executeJavaScript(`document.getElementById('btn-switch-new-session').click()`);
    await aiManager._waitForViewReady('gemini', 5000);
    await sleep(120);
    assert.equal(storage.getBinding(paperA.id).sessions.gemini, undefined);
    assert.equal(
      await wc.executeJavaScript(`!document.getElementById('btn-send-full-pdf').disabled`),
      true
    );

    // (b) Same-thread query-parameter redirect: `/app/queryThread` -> 302 -> `/app/queryThread?hl=zh-CN&pli=1`
    hooks.httpHitCountByPath.set('/app/queryThread', 0);
    const queryThreadUrl = `${aiSrv.baseUrl}/app/queryThread`;
    storage.bindSessionUrl(paperA.id, 'gemini', queryThreadUrl);
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperA)})`
    );
    await aiManager._waitForViewReady('gemini', 5000);
    await sleep(120);

    assert.equal(
      hooks.httpHitCountByPath.get('/app/queryThread'),
      1,
      'Same-thread query-string redirect must hit /app/queryThread ONCE without reload loop'
    );
    const queryRedirectSnap = await wc.executeJavaScript(`({
      contextReady: window.__scholarDockDebug.getState().aiState.contextReady,
      boundInvalid: window.__scholarDockDebug.getState().aiState.boundSessionInvalid,
      sendEnabled: !document.getElementById('btn-send-full-pdf').disabled,
    })`);
    assert.equal(queryRedirectSnap.contextReady, true);
    assert.equal(queryRedirectSnap.boundInvalid, false);
    assert.equal(queryRedirectSnap.sendEnabled, true);

    // (c) Audit-3 P2-3: Manual bind button disabled & IPC blocked while switching to unbound Paper B (slow 600ms /app load)
    storage.bindSessionUrl(paperB.id, 'gemini', null);
    hooks.httpDelayMsByPath.set('/app', 600);
    await wc.executeJavaScript(`(() => {
      window.__openBWithSlowHome = window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperB)});
    })()`);
    await sleep(120);

    const bindBtnDisabledMidSwitch = await wc.executeJavaScript(
      `document.getElementById('btn-bind-session').disabled`
    );
    assert.equal(
      bindBtnDisabledMidSwitch,
      true,
      '#btn-bind-session must be disabled during paper switch load'
    );
    await assert.rejects(
      wc.executeJavaScript(
        `window.scholarDock.bindCurrentAiUrl({ paperId: ${JSON.stringify(paperB.id)} })`
      )
    );
    await sleep(620);
    hooks.httpDelayMsByPath.delete('/app');
    await aiManager._waitForViewReady('gemini', 5000);
    assert.equal(
      storage.getBinding(paperB.id).sessions.gemini,
      undefined,
      'Previous conversation must NEVER be manually bound to new paper during slow home load'
    );

    // (d) Audit-3 Finding 6A: Unsent draft on unbound Paper B home page preserved on re-selecting same Paper B!
    await aiManager.views.get('gemini').webContents.executeJavaScript(`(() => {
      document.getElementById('prompt-textarea').value = 'KEEP_SAME_PAPER_DRAFT_123';
    })()`);
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperB)})`
    );
    await aiManager._waitForViewReady('gemini', 5000);
    await sleep(100);
    const preservedSamePaperDraft = await aiManager.views
      .get('gemini')
      .webContents.executeJavaScript(`document.getElementById('prompt-textarea').value`);
    assert.equal(
      preservedSamePaperDraft,
      'KEEP_SAME_PAPER_DRAFT_123',
      'Re-selecting same unbound paper must preserve unsent home-page draft'
    );

    // (e) Audit-3 P2-5: Regular file blocking `assets` -> AI paste succeeds, noteError surfaced, 1-click retry saves local note ONLY!
    const assetsBlockerFile = path.join(notesDirThird, 'assets');
    // Move existing `assets` directory temporarily if present, and place a regular file at `notesDirThird/assets`
    const assetsBackupDir = path.join(tmpRoot, 'assets-backup-temp');
    if (fs.existsSync(assetsBlockerFile)) {
      fs.renameSync(assetsBlockerFile, assetsBackupDir);
    }
    fs.writeFileSync(assetsBlockerFile, 'REGULAR_FILE_BLOCKING_MKDIR', 'utf8');

    const attBeforeBlock = await aiManager.views
      .get('gemini')
      .webContents.executeJavaScript(`document.querySelectorAll('[data-attachment]').length`);

    await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      return window.__scholarDockDebug.dispatchScreenshotForPaper({
        originPaper: { ...st.activePaper },
        originOpenSeq: st.paperOpenSeq,
        pageNum: 1,
        dataUrl: ${JSON.stringify(onePxPng)},
        alsoSaveToNote: true,
      });
    })()`);

    const attAfterBlockedSave = await aiManager.views
      .get('gemini')
      .webContents.executeJavaScript(`document.querySelectorAll('[data-attachment]').length`);
    assert.equal(attAfterBlockedSave, attBeforeBlock + 1, 'AI image paste must have succeeded');

    const noteErrUi = await wc.executeJavaScript(`({
      statusText: document.getElementById('note-save-status').textContent,
      retryBtnVisible: !document.getElementById('btn-retry-screenshot-note').classList.contains('hidden'),
    })`);
    assert.match(noteErrUi.statusText, /截图入笔记失败/);
    assert.equal(
      noteErrUi.retryBtnVisible,
      true,
      'Retry local screenshot save button must appear on noteError'
    );

    // Remove regular file blocker, restore assets dir if backed up, and click `#btn-retry-screenshot-note`
    fs.unlinkSync(assetsBlockerFile);
    if (fs.existsSync(assetsBackupDir)) {
      fs.renameSync(assetsBackupDir, assetsBlockerFile);
    }

    await wc.executeJavaScript(`document.getElementById('btn-retry-screenshot-note').click()`);
    await sleep(160);

    const attAfterLocalRetry = await aiManager.views
      .get('gemini')
      .webContents.executeJavaScript(`document.querySelectorAll('[data-attachment]').length`);
    assert.equal(
      attAfterLocalRetry,
      attAfterBlockedSave,
      'Retrying local note save must NOT re-paste image into AI chat'
    );
    const noteBAfterRetry = fs.readFileSync(storage.resolveNotePath(paperB, notesDirThird), 'utf8');
    assert.ok(noteBAfterRetry.includes('📸 截图摘录'), 'Local note must contain retried screenshot');
    const retryHiddenAfterFix = await wc.executeJavaScript(
      `document.getElementById('btn-retry-screenshot-note').classList.contains('hidden')`
    );
    assert.equal(retryHiddenAfterFix, true);

    // (f) Audit-3 Finding 6B: Empty clipboard capture produces 0 renderer unhandledrejection
    isolatedClipboard.writeText('');
    await wc.executeJavaScript(`document.getElementById('btn-capture-ai-reply').click()`);
    await sleep(120);
    const rendererRejections = await wc.executeJavaScript(`window.__rendererUnhandledRejections`);
    assert.deepEqual(
      rendererRejections,
      [],
      'Empty clipboard capture must produce 0 renderer unhandledrejections'
    );

    // (g) Audit-3 P1-1 Reload Failure Lock: If `loadOrInitNote` fails on dir switch, editor locks read-only!
    const notesDirBroken = path.join(tmpRoot, 'notes-broken-reload');
    fs.mkdirSync(notesDirBroken, { recursive: true });
    const origLoadOrInit = storage.loadOrInitNote.bind(storage);
    let failOnce = true;
    storage.loadOrInitNote = async (...args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('SIMULATED_NEW_DIR_READ_FAILURE');
      }
      return origLoadOrInit(...args);
    };
    await wc.executeJavaScript(`(() => {
      document.getElementById('btn-open-settings').click();
      document.getElementById('cfg-notes-dir').value = ${JSON.stringify(notesDirBroken)};
      document.getElementById('cfg-migrate-notes').checked = false;
      document.getElementById('btn-save-settings').click();
    })()`);
    await sleep(220);
    const lockedOnReloadErr = await wc.executeJavaScript(`({
      disabled: document.getElementById('note-editor').disabled,
      val: document.getElementById('note-editor').value,
      status: document.getElementById('note-save-status').textContent,
    })`);
    assert.equal(lockedOnReloadErr.disabled, true, 'Editor must lock read-only on reload failure');
    assert.equal(
      lockedOnReloadErr.val,
      '',
      'Old note text must not stay editable after failed dir switch'
    );
    assert.match(lockedOnReloadErr.status, /加载失败/);
    storage.loadOrInitNote = origLoadOrInit;

    // Switch back cleanly to notesDirThird and open Paper C for Suite 9 close-window guard test
    await wc.executeJavaScript(`(() => {
      document.getElementById('btn-open-settings').click();
      document.getElementById('cfg-notes-dir').value = ${JSON.stringify(notesDirThird)};
      document.getElementById('cfg-migrate-notes').checked = false;
      document.getElementById('btn-save-settings').click();
    })()`);
    await sleep(220);
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperC)})`
    );
    await aiManager._waitForViewReady('gemini', 5000);
    await sleep(100);
    report.passed.push(
      'Audit-3 (1.1.1 复审): 失效绑定拦截/同线程查询参数重定向、切换中禁绑、同篇草稿保留、截图写笔记失败单重试、渲染零未处理拒绝、重载失败只读锁定'
    );

    // =========================================================================
    // 8C (Suite 10/11). Audit-4 (1.1.2 第四轮审查) Additional Edge Cases:
    //    - Unbound paper screenshot paste: blank `/app` jumps via SPA pushState to `/app/hijackedFromBlank`
    //      right after image paste -> caption paste MUST abort, clipboard MUST NOT receive caption text,
    //      and local note excerpt MUST still be preserved!
    //    - Settings save failure (`changeNotesDir` error) MUST unlock editor & buttons cleanly without losing state
    // =========================================================================
    storage.bindSessionUrl(paperC.id, 'gemini', null);
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperC)})`
    );
    await aiManager._waitForViewReady('gemini', 5000);
    await sleep(100);

    // Install one-shot MutationObserver on `#attachments` in unbound `/app` to simulate SPA navigation right after image paste
    await aiManager.views.get('gemini').webContents.executeJavaScript(`(() => {
      document.getElementById('prompt-textarea').value = '';
      const host = document.getElementById('attachments');
      const obs = new MutationObserver(() => {
        obs.disconnect();
        history.pushState({}, '', '/app/hijackedFromBlank');
        document.getElementById('prompt-textarea').value = '';
      });
      obs.observe(host, { childList: true });
    })()`);

    await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      return window.__scholarDockDebug.dispatchScreenshotForPaper({
        originPaper: { ...st.activePaper },
        originOpenSeq: st.paperOpenSeq,
        pageNum: 2,
        dataUrl: ${JSON.stringify(onePxPng)},
        alsoSaveToNote: true,
      });
    })()`);
    await sleep(120);

    const unboundHijackPromptVal = await aiManager.views
      .get('gemini')
      .webContents.executeJavaScript(`document.getElementById('prompt-textarea').value`);
    assert.equal(
      unboundHijackPromptVal,
      '',
      'Caption text must NOT be pasted after unbound /app jumped to /app/hijackedFromBlank'
    );
    assert.equal(
      isolatedClipboard.getState().kind,
      'image',
      'Clipboard must not be overwritten with caption text when Phase-2 target changed'
    );
    const noteCAfterPartial = fs.readFileSync(storage.resolveNotePath(paperC, notesDirThird), 'utf8');
    assert.ok(
      noteCAfterPartial.includes('[P.2](#page=2)'),
      'Local note excerpt must still be saved when caption paste is skipped due to thread change'
    );

    // Settings save error unlock: if `changeNotesDir` throws, editor and buttons must unlock cleanly
    const origChangeNotesDir = storage.changeNotesDirectory.bind(storage);
    storage.changeNotesDirectory = async () => {
      throw new Error('SIMULATED_CHANGE_NOTES_DIR_ERROR');
    };
    try {
      const failTargetDir = path.join(tmpRoot, 'notes-should-not-switch');
      await wc.executeJavaScript(`(() => {
        document.getElementById('btn-open-settings').click();
        document.getElementById('cfg-notes-dir').value = ${JSON.stringify(failTargetDir)};
        document.getElementById('cfg-migrate-notes').checked = false;
        document.getElementById('btn-save-settings').click();
      })()`);
      await sleep(180);

      const unlockedAfterSaveErr = await wc.executeJavaScript(`({
        isSaving: window.__scholarDockDebug.getState().isSavingSettings,
        isSwitching: window.__scholarDockDebug.getState().isSwitchingNotesDir,
        editorDisabled: document.getElementById('note-editor').disabled,
        saveBtnDisabled: document.getElementById('btn-save-settings').disabled,
        cancelBtnDisabled: document.getElementById('btn-cancel-settings').disabled,
        notesDir: window.__scholarDockDebug.getState().config.notesDir,
      })`);
      assert.equal(unlockedAfterSaveErr.isSaving, false);
      assert.equal(unlockedAfterSaveErr.isSwitching, false);
      assert.equal(
        unlockedAfterSaveErr.editorDisabled,
        false,
        'Editor must unlock on settings save failure'
      );
      assert.equal(unlockedAfterSaveErr.saveBtnDisabled, false);
      assert.equal(unlockedAfterSaveErr.cancelBtnDisabled, false);
      assert.equal(unlockedAfterSaveErr.notesDir, notesDirThird);

      await wc.executeJavaScript(`document.getElementById('btn-cancel-settings').click()`);
      await sleep(60);
    } finally {
      storage.changeNotesDirectory = origChangeNotesDir;
    }
    report.passed.push(
      'Audit-4 (1.1.2 第四轮审查补充): 未绑定首页中途切入新线程阻断说明文字串会话且保留本地笔记、目录切换异常返回完整解锁'
    );

    // =========================================================================
    // 8D (Suite 11/12). Audit-5 (1.1.3 第五轮审查) Additional Edge Cases:
    //    - Cancel during `waiting-precommit` AFTER 1st screenshot already appended to active paper
    //      while 2nd mutation is still pending -> editor immediately contains 1st screenshot link
    //      on cancel, and typing + flushing preserves screenshot + edit with 0 false conflict!
    //    - Phase 2 caption paste when `#prompt-textarea` is removed/unfocusable after image paste
    //      while `#feedback` holds focus on the same URL -> aborts caption paste (`partial: true`)
    //      so `#feedback` stays empty and clipboard is NOT overwritten with caption text!
    // =========================================================================
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperC)})`
    );
    await aiManager._waitForViewReady('gemini', 5000);
    await sleep(100);

    // (a) Remove `#prompt-textarea` & focus `#feedback` right after image paste -> caption must abort cleanly
    await aiManager.views.get('gemini').webContents.executeJavaScript(`(() => {
      const host = document.getElementById('attachments');
      const obs = new MutationObserver(() => {
        obs.disconnect();
        const pt = document.getElementById('prompt-textarea');
        if (pt) pt.remove();
        const fb = document.createElement('textarea');
        fb.id = 'feedback';
        fb.style.width = '200px';
        fb.style.height = '60px';
        document.body.appendChild(fb);
        fb.focus();
      });
      obs.observe(host, { childList: true });
    })()`);

    await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      return window.__scholarDockDebug.dispatchScreenshotForPaper({
        originPaper: { ...st.activePaper },
        originOpenSeq: st.paperOpenSeq,
        pageNum: 3,
        dataUrl: ${JSON.stringify(onePxPng)},
        alsoSaveToNote: true,
      });
    })()`);
    await sleep(120);

    const feedbackValAfterAbort = await aiManager.views.get('gemini').webContents
      .executeJavaScript(`(() => {
        const fb = document.getElementById('feedback');
        return fb ? fb.value : null;
      })()`);
    assert.equal(
      feedbackValAfterAbort,
      '',
      'Caption must NEVER paste into #feedback when main composer vanished'
    );
    assert.equal(
      isolatedClipboard.getState().kind,
      'image',
      'Clipboard must not be overwritten with caption when main composer cannot confirm focus'
    );

    // Restore clean `/app` view for cancel-after-completed-append test
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperC)})`
    );
    await aiManager._waitForViewReady('gemini', 5000);
    await sleep(80);

    // (b) Cancel settings save AFTER an append completed during `waiting-precommit`
    const noteCBeforeCancelTest = fs.readFileSync(
      storage.resolveNotePath(paperC, notesDirThird),
      'utf8'
    );
    const linksBeforeCancelTest = (noteCBeforeCancelTest.match(/!\[.*?\]\(assets\//g) || []).length;

    await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      let releaseHold;
      const holdP = new Promise((r) => { releaseHold = r; });
      st.pendingNoteMutations.add(holdP);
      window.__releaseCancelHold = () => {
        st.pendingNoteMutations.delete(holdP);
        releaseHold();
      };
    })()`);

    // Start screenshot BEFORE clicking Save Settings (delayed 260ms on note write),
    // then open Settings & click Save, let the screenshot finish while `holdP` keeps
    // settings in `waiting-precommit`, and THEN click Cancel synchronously!
    hooks.screenshotNoteSaveDelayMs = 260;
    await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      window.__cancelTestCrop = window.__scholarDockDebug.dispatchScreenshotForPaper({
        originPaper: { ...st.activePaper },
        originOpenSeq: st.paperOpenSeq,
        pageNum: 1,
        dataUrl: ${JSON.stringify(onePxPng)},
        alsoSaveToNote: true,
      });
    })()`);
    await sleep(40);

    const tempCancelDir = path.join(tmpRoot, 'notes-cancel-after-append');
    await wc.executeJavaScript(`(() => {
      document.getElementById('btn-open-settings').click();
      document.getElementById('cfg-notes-dir').value = ${JSON.stringify(tempCancelDir)};
      document.getElementById('cfg-migrate-notes').checked = true;
      document.getElementById('btn-save-settings').click();
    })()`);

    await wc.executeJavaScript(`window.__cancelTestCrop`);
    hooks.screenshotNoteSaveDelayMs = 0;

    // Now click Cancel synchronously while `holdP` was keeping settings in `waiting-precommit`!
    await wc.executeJavaScript(`document.getElementById('btn-cancel-settings').click()`);
    await wc.executeJavaScript(`window.__releaseCancelHold()`);

    const cancelSnap = await wc.executeJavaScript(`({
      edLinks: (document.getElementById('note-editor').value.match(/!\\[.*?\\]\\(assets\\//g) || []).length,
      disabled: document.getElementById('note-editor').disabled,
    })`);
    assert.equal(cancelSnap.disabled, false);
    assert.equal(
      cancelSnap.edLinks,
      linksBeforeCancelTest + 1,
      'Cancelling during pre-commit wait must synchronously merge completed screenshot into editor'
    );

    await wc.executeJavaScript(`(() => {
      const ed = document.getElementById('note-editor');
      ed.value += '\\nAFTER_CANCEL_USER_EDIT\\n';
      ed.dispatchEvent(new Event('input'));
      return window.__scholarDockDebug.flushAllDirtyNoteDrafts();
    })()`);
    const noteCAfterCancelFlush = fs.readFileSync(
      storage.resolveNotePath(paperC, notesDirThird),
      'utf8'
    );
    assert.equal(
      (noteCAfterCancelFlush.match(/!\[.*?\]\(assets\//g) || []).length,
      linksBeforeCancelTest + 1,
      'Subsequent edit after cancel must preserve completed screenshot link without conflict'
    );
    assert.ok(noteCAfterCancelFlush.includes('AFTER_CANCEL_USER_EDIT'));
    report.passed.push(
      'Audit-5 (1.1.3 第五轮审查补充): 主输入框移除时阻断说明贴入其他文本框、等待期取消同步合并已落盘截图且无伪冲突'
    );

    // =========================================================================
    // 9. Audit-2 Static Gap 1: Close-Window Renderer Flush Timeout Blocks Silent Exit & Prompts User, Then Flushes on Retry/Close
    // =========================================================================
    const noteCPathThird = storage.resolveNotePath(paperC, notesDirThird);

    // Inject a one-time stall in renderer before `flushAllDirtyNoteDrafts` finishes during close (> 240ms flushTimeoutMs)
    // Queue dialog response `1` ("留在软件中处理") so close is aborted when timeout triggers!
    hooks.dialogResponsesQueue.push(1);
    hooks.dialogCalls.length = 0;

    await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      let releaseStall;
      const stallPromise = new Promise((r) => { releaseStall = r; });
      st.pendingNoteMutations.add(stallPromise);
      window.__releaseCloseStall = () => {
        st.pendingNoteMutations.delete(stallPromise);
        releaseStall();
      };
      const ed = document.getElementById('note-editor');
      ed.value = ed.value + '\\nCLOSE_TIMEOUT_GUARDED_DRAFT\\n';
      ed.dispatchEvent(new Event('input'));
    })()`);

    mainWindow.close();
    await sleep(420);

    // Window MUST still be alive (NOT silently closed on timeout!) and timeout warning dialog MUST have been shown
    assert.equal(
      mainWindow.isDestroyed(),
      false,
      'Window must NOT close silently when renderer flush times out'
    );
    assert.equal(hooks.dialogCalls.length, 1, 'Timeout warning dialog must be presented to user');
    assert.match(hooks.dialogCalls[0].message, /超时/);

    // Now release the stall and close the window normally -> pending edit must flush to disk before exit!
    const closedPromise = new Promise((resolve) => mainWindow.once('closed', resolve));
    await wc.executeJavaScript(`window.__releaseCloseStall()`);
    await sleep(40);
    await wc.executeJavaScript(`(() => {
      const ed = document.getElementById('note-editor');
      ed.value = ed.value + 'FINAL_CLEAN_CLOSE_FLUSH\\n';
      ed.dispatchEvent(new Event('input'));
    })()`);
    const finalRendererRejections = await wc.executeJavaScript(`window.__rendererUnhandledRejections`);
    assert.deepEqual(finalRendererRejections, []);
    mainWindow.close();
    await closedPromise;
    mainWindow = null;

    const finalDiskC = fs.readFileSync(noteCPathThird, 'utf8');
    assert.ok(finalDiskC.includes('CLOSE_TIMEOUT_GUARDED_DRAFT'));
    assert.ok(finalDiskC.includes('FINAL_CLEAN_CLOSE_FLUSH'));

    // Assert zero calls to OS system clipboard write APIs (without ever reading or rolling back OS clipboard!)
    assert.equal(
      osClipboardWriteCalls,
      0,
      'Automated tests must never invoke OS system clipboard write methods'
    );
    assert.equal(
      unhandledRejections.length,
      0,
      `Expected 0 unhandledRejections, got: ${unhandledRejections.join('; ')}`
    );
    report.passed.push(
      'Audit-2 关窗超时与测试隔离: 渲染器刷盘超时阻断静默退出并弹窗确认，恢复后完整落盘且系统剪贴板零写入'
    );

    fs.writeFileSync(resultFile, JSON.stringify({ ok: true, report }, null, 2), 'utf8');
  } catch (err) {
    report.failed.push({
      message: err.message || String(err),
      stack: err.stack || '',
      unhandledRejections,
    });
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, report }, null, 2), 'utf8');
  } finally {
    process.removeListener('unhandledRejection', onUnhandledRejection);
    for (const [fnName, origFn] of Object.entries(origOsClipFns)) {
      osClipboard[fnName] = origFn;
    }
    try {
      if (aiManager) aiManager.destroy();
    } catch (_) {}
    try {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
    } catch (_) {}
    try {
      aiSrv.server.close();
    } catch (_) {}
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch (_) {}
  }
}

app.whenReady().then(async () => {
  await runAllSuites();
  app.exit(0);
});
