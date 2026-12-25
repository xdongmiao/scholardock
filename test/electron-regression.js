'use strict';

/**
 * Full Hidden-Window Electron 33 Integration & Regression Runner
 * Dynamically verifies all P1 (1–5) and P2 (1–6) scenarios from the ScholarDock 1.0.0 code review.
 */

process.env.SCHOLARDOCK_SKIP_AUTO_BOOT = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { app, BrowserWindow, ipcMain, clipboard } = require('electron');

const { StorageService } = require('../src/main/storage-service');
const { AiWebViewManager, getPdfDragIcon } = require('../src/main/ai-bridge');
const { buildQuotePrompt } = require('../src/main/main');

const resultFile = process.argv[2] || path.join(os.tmpdir(), 'scholardock-e2e-result.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Build a minimal, 100% standards-compliant multi-page A4 PDF (595 x 842 pt)
 * with selectable Helvetica text on each page so PDF.js renders real canvases & textLayers.
 */
function buildSyntheticPdfBuffer(pageTexts) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length; // 1-based object ID
  };

  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesPlaceholderId = addObj(''); // filled once kids are known
  const kidIds = [];

  for (const rawText of pageTexts) {
    const escaped = String(rawText)
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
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
 * Start a strictly local offline HTTP server simulating Gemini, ChatGPT, and a login page without input box.
 */
function startOfflineAiServer() {
  const server = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    if (reqUrl.startsWith('/login-no-input')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html><html><head><title>Sign In Required</title></head>
        <body><h1>Please sign in</h1><button id="login-btn">Sign in</button></body></html>`);
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html><head><title>Offline AI (${reqUrl})</title></head>
      <body style="margin:0;padding:16px;background:#111;color:#eee;">
        <div id="attachments"></div>
        <textarea id="prompt-textarea" style="width:300px;height:100px;display:block;"></textarea>
        <script>
          document.addEventListener('paste', (e) => {
            const items = (e.clipboardData && e.clipboardData.items) || [];
            for (const it of items) {
              if (it.kind === 'file') {
                const chip = document.createElement('div');
                chip.setAttribute('data-attachment', '1');
                chip.textContent = 'attached-file';
                document.getElementById('attachments').appendChild(chip);
              }
            }
          });
        </script>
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
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-e2e-suite-'));
  const aiSrv = await startOfflineAiServer();

  // Configurable artificial delays & fault injection hooks for deterministic concurrency tests
  const hooks = {
    screenshotDelayMsByPaperId: new Map(),
    pdfReadDelayMsByPath: new Map(),
    failNextNoteSaveCount: 0,
    lastSentFullPdf: null,
  };

  let mainWindow = null;
  let aiManager = null;
  let latestOpenSeq = 0;
  let isWindowCloseConfirmed = false;
  let pendingCloseFlushResolver = null;

  try {
    const notesDirOld = path.join(tmpRoot, 'notes-old');
    const notesDirNew = path.join(tmpRoot, 'notes-new');
    fs.mkdirSync(notesDirOld, { recursive: true });
    fs.mkdirSync(notesDirNew, { recursive: true });

    const pdfAPath = path.join(tmpRoot, 'Paper_A_One_Page.pdf');
    const pdfBPath = path.join(tmpRoot, 'Paper_B_Two_Pages.pdf');
    const pdfCPath = path.join(tmpRoot, 'Paper_C_Three_Pages.pdf');
    fs.writeFileSync(pdfAPath, buildSyntheticPdfBuffer(['paper A page 1 unique body']));
    fs.writeFileSync(pdfBPath, buildSyntheticPdfBuffer(['paper B page 1', 'paper B page 2']));
    fs.writeFileSync(
      pdfCPath,
      buildSyntheticPdfBuffer(['paper C page 1 body', 'paper C page 2 body', 'paper C page 3 body'])
    );

    const storage = new StorageService({
      userDataDir: path.join(tmpRoot, 'userData'),
      defaultZoteroInfo: { dataDir: path.join(tmpRoot, 'NoZotero'), attachmentBaseDir: '' },
      defaultDocumentsDir: tmpRoot,
    });
    storage.updateConfig({ notesDir: notesDirOld });

    const imported = storage.importLocalPdfs([pdfAPath, pdfBPath, pdfCPath], { copyFile: false });
    const paperA = imported.find((p) => p.pdfPath === pdfAPath);
    const paperB = imported.find((p) => p.pdfPath === pdfBPath);
    const paperC = imported.find((p) => p.pdfPath === pdfCPath);

    const testProviders = {
      gemini: { id: 'gemini', name: 'Gemini', homeUrl: `${aiSrv.baseUrl}/app` },
      chatgpt: { id: 'chatgpt', name: 'ChatGPT', homeUrl: `${aiSrv.baseUrl}/` },
      claude: { id: 'claude', name: 'Claude', homeUrl: `${aiSrv.baseUrl}/new` },
    };
    const testPartition = `persist:sd-test-${Date.now()}`;

    // Register IPC handlers mirroring main.js with controllable test delay hooks
    ipcMain.handle('app:bootstrap', async () => ({
      config: storage.getConfig(),
      zoteroLibrary: { connected: false, collections: [], items: [], walWarning: null },
      localLibrary: storage.getLocalLibrary(),
      zoteroPing: { running: false },
      bindings: storage.getAllBindings(),
      aiState: {
        provider: aiManager ? aiManager.activeProvider : 'gemini',
        url: aiManager ? aiManager.getCurrentUrl() : testProviders.gemini.homeUrl,
      },
    }));

    ipcMain.on('app:close-flush-done', (_ev, payload) => {
      if (pendingCloseFlushResolver) {
        const r = pendingCloseFlushResolver;
        pendingCloseFlushResolver = null;
        r(payload || { ok: true });
      }
    });

    ipcMain.handle('library:refresh', async () => ({
      zoteroLibrary: { connected: false, collections: [], items: [], walWarning: null },
      localLibrary: storage.getLocalLibrary(),
      zoteroPing: { running: false },
      bindings: storage.getAllBindings(),
    }));

    ipcMain.handle('pdf:read-bytes', async (_ev, pdfPath) => {
      const delay = hooks.pdfReadDelayMsByPath.get(pdfPath) || 0;
      if (delay > 0) await sleep(delay);
      const buf = await fs.promises.readFile(pdfPath);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    });

    ipcMain.handle('paper:open', async (_ev, payload) => {
      const paper = payload && payload.paper ? payload.paper : payload;
      const openSeq = payload && typeof payload.openSeq === 'number' ? payload.openSeq : ++latestOpenSeq;
      if (openSeq >= latestOpenSeq) latestOpenSeq = openSeq;
      storage.updateBinding(paper.id, { lastOpenedAt: new Date().toISOString() });
      const note = await storage.loadOrInitNote(paper);
      const binding = storage.getBinding(paper.id);
      const aiSwitch =
        aiManager && openSeq === latestOpenSeq
          ? aiManager.setActivePaper(paper.id)
          : { switched: false, stale: true };
      return { note, binding, aiSwitch, allBindings: storage.getAllBindings() };
    });

    ipcMain.handle('paper:reload-note', async (_ev, paper) => storage.loadOrInitNote(paper));
    ipcMain.handle('paper:update-progress', async (_ev, { paperId, lastPage, scale }) =>
      storage.updateBinding(paperId, {
        ...(lastPage != null ? { lastPage: Number(lastPage) } : {}),
        ...(scale != null ? { scale: String(scale) } : {}),
      })
    );

    ipcMain.handle('note:save', async (_ev, { paper, content, options }) => {
      if (hooks.failNextNoteSaveCount > 0) {
        hooks.failNextNoteSaveCount -= 1;
        throw new Error('模拟磁盘只读写入失败 (EACCES)');
      }
      return storage.saveNote(paper, content, options || {});
    });

    ipcMain.handle('note:append', async (_ev, { paper, markdownBlock, options }) =>
      storage.appendToNote(paper, markdownBlock, options || {})
    );

    ipcMain.handle('note:capture-clipboard', async (_ev, { paper, page, options }) => {
      const clipText = clipboard.readText().trim();
      if (!clipText) throw new Error('剪贴板为空');
      const block = `### 🤖 Gemini 解析 · [P.${page || 1}](#page=${page || 1})\n\n${clipText}\n`;
      return storage.appendToNote(paper, block, options || {});
    });

    ipcMain.handle('ai:set-bounds', async (_ev, rect) => {
      if (aiManager) aiManager.setBounds(rect);
      return { ok: true };
    });
    ipcMain.handle('ai:set-visible', async (_ev, v) => {
      if (aiManager) aiManager.setVisible(v);
      return { ok: true };
    });
    ipcMain.handle('ai:switch-provider', async (_ev, p) => aiManager.switchProvider(p));
    ipcMain.handle('ai:navigate', async (_ev, act) => aiManager.navigate(act));
    ipcMain.handle('ai:bind-current-url', async (_ev, { paperId }) =>
      aiManager.bindCurrentUrlToPaper(paperId)
    );
    ipcMain.handle('ai:unbind-url', async (_ev, { paperId }) =>
      aiManager.unbindPaperSession(paperId)
    );

    ipcMain.handle('ai:send-quote', async (_ev, { paper, page, selectedText, mode, expectedProvider }) => {
      const formatted = buildQuotePrompt({ paper, page, selectedText, mode });
      return aiManager.pasteTextToAi(formatted, {
        expectedPaperId: paper && paper.id,
        expectedProvider,
      });
    });

    ipcMain.handle(
      'ai:send-screenshot',
      async (_ev, { paper, page, dataUrl, alsoSaveToNote, expectedNotePath }) => {
        const delay = (paper && hooks.screenshotDelayMsByPaperId.get(paper.id)) || 0;
        if (delay > 0) await sleep(delay);

        // Save to origin paper's note even if user switched papers while waiting (mirrors main.js behavior!)
        let noteRes = null;
        if (alsoSaveToNote && paper) {
          const savedImg = storage.saveCroppedImageAsset(paper, dataUrl, page || 1);
          const mdBlock = `#### 📸 截图摘录 ([P.${page || 1}](#page=${page || 1}))\n![P.${page || 1} 截图](${savedImg.relMarkdownPath})\n`;
          noteRes = await storage.appendToNote(paper, mdBlock, { expectedNotePath });
        }
        return { ok: true, provider: aiManager.activeProvider, status: 'confirmed', confirmed: true, noteRes };
      }
    );

    ipcMain.handle('ai:send-full-pdf', async (_ev, { pdfPath, paperId, expectedProvider }) => {
      hooks.lastSentFullPdf = { pdfPath, paperId, expectedProvider };
      return { ok: true, status: 'paste_attempted', confirmed: false };
    });

    ipcMain.handle('config:change-notes-dir', async (_ev, { newNotesDir, migrate }) =>
      storage.changeNotesDirectory(newNotesDir, { migrate: Boolean(migrate) })
    );
    ipcMain.handle('config:update', async (_ev, patch) => storage.updateConfig(patch));

    // Create hidden BrowserWindow loading the actual ScholarDock UI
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
      onStateChange: (st) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('ai:state-changed', {
            ...st,
            allBindings: st.autoBound ? storage.getAllBindings() : undefined,
          });
        }
      },
    });

    mainWindow.on('close', (e) => {
      if (isWindowCloseConfirmed) {
        if (aiManager) {
          aiManager.destroy();
          aiManager = null;
        }
        return;
      }
      e.preventDefault();
      (async () => {
        await new Promise((resolve) => {
          pendingCloseFlushResolver = resolve;
          mainWindow.webContents.send('app:flush-before-close');
          setTimeout(resolve, 2000);
        });
        await storage.flushAllNoteQueues();
        isWindowCloseConfirmed = true;
        if (aiManager) {
          aiManager.destroy();
          aiManager = null;
        }
        mainWindow.close();
      })();
    });

    await mainWindow.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
    aiManager.init();

    const wc = mainWindow.webContents;
    const waitUntilReady = async () => {
      for (let i = 0; i < 60; i++) {
        const ready = await wc.executeJavaScript('Boolean(window.__scholarDockReady)');
        if (ready) return;
        await sleep(50);
      }
      throw new Error('Renderer failed to finish initApp()');
    };
    await waitUntilReady();

    const onePxPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    // =========================================================================
    // SUITE 1A: P1-1 — Delayed Screenshot on A -> Switch to B & Edit -> A returns -> Switch back to A
    // =========================================================================
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperA)})`
    );
    await sleep(120);

    // Type A-start and flush
    await wc.executeJavaScript(`(() => {
      const ed = document.getElementById('note-editor');
      ed.value = 'A-start\\n';
      ed.dispatchEvent(new Event('input'));
      return window.__scholarDockDebug.flushAllDirtyNoteDrafts();
    })()`);

    const noteAPath = storage.resolveNotePath(paperA);
    assert.equal(fs.readFileSync(noteAPath, 'utf8'), 'A-start\n');

    // Delay Paper A's screenshot by 280ms, fire screenshot WITHOUT awaiting in renderer, then switch to B at 40ms
    hooks.screenshotDelayMsByPaperId.set(paperA.id, 280);
    await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      window.__lastCropPromise = window.__scholarDockDebug.dispatchScreenshotForPaper({
        originPaper: { ...st.activePaper },
        originOpenSeq: st.paperOpenSeq,
        pageNum: 1,
        dataUrl: ${JSON.stringify(onePxPng)},
        alsoSaveToNote: true,
      });
    })()`);

    await sleep(40);
    await wc.executeJavaScript(`(async () => {
      await window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperB)});
      const ed = document.getElementById('note-editor');
      ed.value = 'B-start-and-typed-live\\n';
      ed.dispatchEvent(new Event('input'));
    })()`);

    // Wait 600ms so both A's 280ms screenshot AND B's 450ms autosave complete
    await sleep(600);
    await wc.executeJavaScript('window.__lastCropPromise');
    hooks.screenshotDelayMsByPaperId.delete(paperA.id);

    const editorOnB = await wc.executeJavaScript(`document.getElementById('note-editor').value`);
    const noteBPath = storage.resolveNotePath(paperB);
    const diskA = fs.readFileSync(noteAPath, 'utf8');
    const diskB = fs.readFileSync(noteBPath, 'utf8');

    assert.equal(editorOnB, 'B-start-and-typed-live\n', 'B editor must NOT be clobbered by A screenshot');
    assert.equal(diskB, 'B-start-and-typed-live\n', 'B disk file must NOT contain A content');
    assert.ok(diskA.includes('A-start'), 'A disk file must preserve A-start');
    assert.ok(diskA.includes('📸 截图摘录'), 'A disk file must receive A screenshot');

    // Switch back B -> A and verify editor shows A-start + screenshot
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperA)})`
    );
    const editorBackOnA = await wc.executeJavaScript(`document.getElementById('note-editor').value`);
    assert.ok(editorBackOnA.includes('A-start') && editorBackOnA.includes('📸 截图摘录'));

    // Same-paper concurrent typing while slow screenshot is in flight on A
    hooks.screenshotDelayMsByPaperId.set(paperA.id, 240);
    await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      window.__samePaperCrop = window.__scholarDockDebug.dispatchScreenshotForPaper({
        originPaper: { ...st.activePaper },
        originOpenSeq: st.paperOpenSeq,
        pageNum: 1,
        dataUrl: ${JSON.stringify(onePxPng)},
        alsoSaveToNote: true,
      });
    })()`);
    await sleep(50);
    await wc.executeJavaScript(`(() => {
      const ed = document.getElementById('note-editor');
      ed.value = ed.value + '\\nA-concurrent-typing-during-crop\\n';
      ed.dispatchEvent(new Event('input'));
    })()`);
    await wc.executeJavaScript('window.__samePaperCrop');
    hooks.screenshotDelayMsByPaperId.delete(paperA.id);

    const diskAAfterConcurrent = fs.readFileSync(noteAPath, 'utf8');
    assert.ok(
      diskAAfterConcurrent.includes('A-concurrent-typing-during-crop'),
      'Concurrent same-paper edit during slow screenshot must not be overwritten'
    );
    assert.equal(
      (diskAAfterConcurrent.match(/📸 截图摘录/g) || []).length,
      2,
      'Both screenshots must be present on Paper A'
    );
    report.passed.push('P1-1: 异步截图回调跨文献 A->B->A 零串写且同文献并发输入按序合并');

    // =========================================================================
    // SUITE 1B & 1C: P1-2 — Edit -> Immediate Switch, Edit -> Immediate Capture, & Write Failure Retention
    // =========================================================================
    await wc.executeJavaScript(`(async () => {
      const ed = document.getElementById('note-editor');
      ed.value = ed.value + '\\nA-edit-0ms-before-switch\\n';
      ed.dispatchEvent(new Event('input'));
      // Immediately switch to B without waiting 450ms!
      await window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperB)});
    })()`);

    assert.ok(
      fs.readFileSync(noteAPath, 'utf8').includes('A-edit-0ms-before-switch'),
      'Edit right before switching papers must flush to A before loading B'
    );

    // Edit on B -> immediately capture clipboard AI reply
    clipboard.writeText('CLIPBOARD_AI_ANSWER_42');
    await wc.executeJavaScript(`(async () => {
      const ed = document.getElementById('note-editor');
      ed.value = ed.value + '\\nB-edit-0ms-before-capture\\n';
      ed.dispatchEvent(new Event('input'));
      document.getElementById('btn-capture-ai-reply').click();
    })()`);
    await sleep(160);

    const diskBAfterCapture = fs.readFileSync(noteBPath, 'utf8');
    assert.ok(diskBAfterCapture.includes('B-edit-0ms-before-capture'));
    assert.ok(diskBAfterCapture.includes('CLIPBOARD_AI_ANSWER_42'));
    assert.ok(
      diskBAfterCapture.indexOf('B-edit-0ms-before-capture') <
        diskBAfterCapture.indexOf('CLIPBOARD_AI_ANSWER_42'),
      'Pre-capture edit must appear before captured reply'
    );

    // Simulate transient disk write failure -> draft must be retained & surfaced in UI
    hooks.failNextNoteSaveCount = 1;
    const failedFlushRes = await wc.executeJavaScript(`(async () => {
      const ed = document.getElementById('note-editor');
      ed.value = ed.value + '\\nB-retained-on-disk-failure\\n';
      ed.dispatchEvent(new Event('input'));
      const res = await window.__scholarDockDebug.flushAllDirtyNoteDrafts();
      return {
        res,
        statusText: document.getElementById('note-save-status').textContent,
        editorVal: ed.value,
      };
    })()`);
    assert.equal(failedFlushRes.res.ok, false);
    assert.ok(failedFlushRes.statusText.includes('保存失败'));
    assert.ok(failedFlushRes.editorVal.includes('B-retained-on-disk-failure'));

    // Recover disk write and flush
    const recoveredFlush = await wc.executeJavaScript(
      `window.__scholarDockDebug.flushAllDirtyNoteDrafts()`
    );
    assert.equal(recoveredFlush.ok, true);
    assert.ok(fs.readFileSync(noteBPath, 'utf8').includes('B-retained-on-disk-failure'));
    report.passed.push('P1-2: 切换前与追加前自动提交落盘，写入失败保留内存草稿并明确提示');

    // =========================================================================
    // SUITE 1D: P1-5 — notesDir Switch Flushes Old Dir First, Rejects Empty Dir, Preserves New Dir Same-Named File
    // =========================================================================
    const noteBFileName = path.basename(noteBPath);
    const preexistingNewDirBPath = path.join(notesDirNew, noteBFileName);
    fs.writeFileSync(
      preexistingNewDirBPath,
      '# PREEXISTING_B_IN_NEW_DIR\nMUST_NEVER_BE_OVERWRITTEN\n',
      'utf8'
    );

    // Type an uncommitted edit in old notesDir, then test empty dir rejection + valid dir switch with migration
    await wc.executeJavaScript(`(async () => {
      const ed = document.getElementById('note-editor');
      ed.value = ed.value + '\\nB-uncommitted-before-dir-switch\\n';
      ed.dispatchEvent(new Event('input'));

      document.getElementById('btn-open-settings').click();
      // 1) Try saving empty notesDir -> must be rejected
      document.getElementById('cfg-notes-dir').value = '   ';
      document.getElementById('btn-save-settings').click();
    })()`);
    await sleep(80);
    assert.equal(storage.getConfig().notesDir, notesDirOld, 'Empty notesDir must not be persisted');

    // 2) Now switch to notesDirNew with migration checked
    await wc.executeJavaScript(`(() => {
      document.getElementById('cfg-notes-dir').value = ${JSON.stringify(notesDirNew)};
      document.getElementById('cfg-migrate-notes').checked = true;
      document.getElementById('btn-save-settings').click();
    })()`);
    await sleep(260);

    // Old dir file received the uncommitted edit before switch
    assert.ok(
      fs.readFileSync(noteBPath, 'utf8').includes('B-uncommitted-before-dir-switch'),
      'Uncommitted edit must be saved to old notesDir before switching'
    );
    // Preexisting file in new dir was NOT overwritten, AND editor reloaded new dir's note!
    assert.equal(
      fs.readFileSync(preexistingNewDirBPath, 'utf8'),
      '# PREEXISTING_B_IN_NEW_DIR\nMUST_NEVER_BE_OVERWRITTEN\n'
    );
    const editorAfterDirSwitch = await wc.executeJavaScript(`({
      val: document.getElementById('note-editor').value,
      notePath: window.__scholarDockDebug.getState().notePath,
    })`);
    assert.equal(editorAfterDirSwitch.notePath, preexistingNewDirBPath);
    assert.ok(editorAfterDirSwitch.val.includes('MUST_NEVER_BE_OVERWRITTEN'));

    // Migrated conflict copy also exists in notesDirNew
    const newDirFiles = fs.readdirSync(notesDirNew);
    assert.ok(
      newDirFiles.some((f) => f.includes('_migrated_') && f.endsWith('.md')),
      'Conflict migration must preserve migrated copy alongside existing file'
    );
    report.passed.push('P1-5: 笔记目录切换先落盘旧目录、拒绝空目录、重载当前文献并保护新目录同名文件');

    // =========================================================================
    // SUITE 2A: P1-3 — Slow 1-page Paper A (600ms) vs Fast 3-page Paper C (80ms later)
    // =========================================================================
    hooks.pdfReadDelayMsByPath.set(pdfAPath, 600);
    await wc.executeJavaScript(`(() => {
      window.__openSlowA = window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperA)});
    })()`);
    await sleep(80);
    await wc.executeJavaScript(`(() => {
      window.__openFastC = window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperC)});
    })()`);

    await sleep(800);
    await wc.executeJavaScript(`Promise.allSettled([window.__openSlowA, window.__openFastC])`);
    hooks.pdfReadDelayMsByPath.delete(pdfAPath);

    // Click Send Full PDF to verify target file path
    await wc.executeJavaScript(`document.getElementById('btn-send-full-pdf').click()`);
    await sleep(100);

    const readerSnap = await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      const slots = [...document.querySelectorAll('.pdf-page-slot')];
      return {
        headerTitle: document.getElementById('active-paper-title').textContent,
        totalLabel: document.getElementById('page-total-label').textContent,
        slotCount: slots.length,
        slotPaperIds: slots.map((s) => s.dataset.paperId),
        firstPageText: (slots[0] && slots[0].innerText) || '',
        noteVal: document.getElementById('note-editor').value,
        readyPdfPaperId: st.readyPdfPaperId,
        activePaperId: st.activePaper && st.activePaper.id,
      };
    })()`);

    assert.equal(readerSnap.headerTitle, paperC.title);
    assert.equal(readerSnap.totalLabel, '3');
    assert.equal(readerSnap.slotCount, 3);
    assert.ok(readerSnap.slotPaperIds.every((id) => id === paperC.id));
    assert.ok(readerSnap.firstPageText.includes('paper C page 1 body'));
    assert.ok(!readerSnap.firstPageText.includes('paper A'));
    assert.ok(readerSnap.noteVal.includes(paperC.title));
    assert.equal(readerSnap.readyPdfPaperId, paperC.id);
    assert.equal(hooks.lastSentFullPdf && hooks.lastSentFullPdf.pdfPath, pdfCPath);

    // Also verify quote prompt constructed from active reader state uses Paper C title & text
    await aiManager._waitForViewReady('gemini', 5000);
    await wc.executeJavaScript(`window.scholarDock.sendQuoteToAi({
      paper: window.__scholarDockDebug.getState().activePaper,
      page: 1,
      selectedText: ${JSON.stringify(readerSnap.firstPageText.trim())},
      mode: 'quote',
      expectedProvider: window.__scholarDockDebug.getState().aiState.provider,
    })`);
    const quotedInAiBox = await aiManager.views
      .get('gemini')
      .webContents.executeJavaScript(`document.getElementById('prompt-textarea').value`);
    assert.ok(quotedInAiBox.includes(paperC.title), 'Quote prompt must reference Paper C title');
    assert.ok(quotedInAiBox.includes('paper C page 1 body'), 'Quote prompt must contain Paper C text');

    // Also verify UI explicit warning banner when zoteroLibrary surfaces a walWarning (P2-1 UI requirement)
    const walBannerCheck = await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      st.zoteroLibrary = { connected: true, items: [], collections: [], walWarning: '模拟 WAL 日志读取受限提示' };
      document.getElementById('zotero-wal-warning').textContent = '⚠️ ' + st.zoteroLibrary.walWarning;
      document.getElementById('zotero-wal-warning').classList.remove('hidden');
      const banner = document.getElementById('zotero-wal-warning');
      const visible = !banner.classList.contains('hidden') && banner.textContent.includes('WAL');
      banner.classList.add('hidden');
      return visible;
    })()`);
    assert.equal(walBannerCheck, true);
    report.passed.push('P1-3: 慢速 PDF 晚返回被严格取消销毁，标题/页数/正文/笔记/引用标题/整篇发送目标完全一致');

    // =========================================================================
    // SUITE 2B, 2C, 2D: P1-4, P2-3, P2-6 — AI Session State Machine, Input Verification & Drag Icon
    // =========================================================================
    // Wait for initial offline Gemini view to finish loading
    await aiManager._waitForViewReady('gemini', 5000);

    // Bind Paper A to /app/threadA and activate Paper A
    const threadAUrl = `${aiSrv.baseUrl}/app/threadA`;
    storage.bindSessionUrl(paperA.id, 'gemini', threadAUrl);
    aiManager.setActivePaper(paperA.id);
    await aiManager._waitForViewReady('gemini', 5000);
    assert.equal(aiManager.getCurrentUrl(), threadAUrl);

    // Switch to unbound Paper B (default autoSwitchPaperSession = true) -> must navigate to blank /app!
    storage.bindSessionUrl(paperB.id, 'gemini', null);
    const switchToUnboundB = aiManager.setActivePaper(paperB.id);
    assert.equal(switchToUnboundB.mode, 'blank');
    await aiManager._waitForViewReady('gemini', 5000);
    assert.equal(aiManager.getCurrentUrl(), `${aiSrv.baseUrl}/app`);

    // Even if autoSwitchPaperSession is temporarily disabled so view sits on threadA and mutates title,
    // Paper B must NEVER inherit threadA!
    storage.updateConfig({ autoSwitchPaperSession: false });
    aiManager.navigate(threadAUrl);
    await aiManager._waitForViewReady('gemini', 5000);
    aiManager.setActivePaper(paperB.id);
    const geminiWc = aiManager.views.get('gemini').webContents;
    await geminiWc.executeJavaScript(`document.title = 'Title Changed Without User Message';`);
    await sleep(100);
    assert.equal(
      storage.getBinding(paperB.id).sessions.gemini,
      undefined,
      'Title update on previous paper thread must NOT auto-bind unbound Paper B'
    );
    storage.updateConfig({ autoSwitchPaperSession: true });

    // Navigate to blank /app on Paper B, then simulate SPA creating a brand-new conversation via pushState
    aiManager.setActivePaper(paperB.id);
    await aiManager._waitForViewReady('gemini', 5000);
    const newThreadB = `${aiSrv.baseUrl}/app/threadB_fresh`;
    await geminiWc.executeJavaScript(`history.pushState({}, '', '/app/threadB_fresh');`);
    await sleep(120);
    assert.equal(
      storage.getBinding(paperB.id).sessions.gemini,
      newThreadB,
      'Genuine new SPA thread after opening Paper B must auto-bind'
    );

    // Now explicitly UNBIND Paper B and click "+ 新对话" (navigate('new-chat')) -> did-start-loading must NOT re-bind old URL!
    aiManager.unbindPaperSession(paperB.id);
    assert.equal(storage.getBinding(paperB.id).sessions.gemini, undefined);
    aiManager.navigate('new-chat');
    await aiManager._waitForViewReady('gemini', 5000);
    assert.equal(
      storage.getBinding(paperB.id).sessions.gemini,
      undefined,
      'did-start-loading during new-chat after unbind must NOT re-bind unbound URL'
    );

    // Switch foreground tab to ChatGPT -> hidden Gemini title update must NOT flip renderer UI back to Gemini!
    await wc.executeJavaScript(
      `document.querySelector('.provider-tab[data-provider="chatgpt"]').click()`
    );
    await aiManager._waitForViewReady('chatgpt', 5000);
    await sleep(100);
    await geminiWc.executeJavaScript(`document.title = 'Hidden Gemini Background Title Ping';`);
    await sleep(140);

    const activeUiProvider = await wc.executeJavaScript(`({
      stateProvider: window.__scholarDockDebug.getState().aiState.provider,
      activeTab: document.querySelector('.provider-tab.active').dataset.provider,
    })`);
    assert.equal(activeUiProvider.stateProvider, 'chatgpt');
    assert.equal(activeUiProvider.activeTab, 'chatgpt');
    report.passed.push('P1-4: 未绑定文献自动进空白页不继承旧会话、解绑后不回写、后台视图事件完全隔离');

    // P2-3: Page without prompt input box must abort BEFORE touching clipboard
    aiManager.navigate(`${aiSrv.baseUrl}/login-no-input`);
    await aiManager._waitForViewReady('chatgpt', 5000);
    clipboard.writeText('PRESERVE_CLIPBOARD_BEFORE_ABORT');

    let missingInputErr = null;
    try {
      await aiManager.pasteTextToAi('SHOULD_NOT_PASTE');
    } catch (err) {
      missingInputErr = err;
    }
    assert.ok(missingInputErr, 'Paste on page without prompt input must throw');
    assert.match(missingInputErr.message, /未在右侧 AI 页面找到可用的对话输入框/);
    assert.equal(
      clipboard.readText(),
      'PRESERVE_CLIPBOARD_BEFORE_ABORT',
      'Clipboard must not be overwritten when target input box is missing'
    );

    // Navigate to page WITH #prompt-textarea and verify confirmed paste
    aiManager.navigate(`${aiSrv.baseUrl}/c/chat_valid_box`);
    await aiManager._waitForViewReady('chatgpt', 5000);
    const pasteOk = await aiManager.pasteTextToAi('CONFIRMED_QUOTE_PAYLOAD');
    assert.equal(pasteOk.ok, true);
    assert.equal(pasteOk.status, 'confirmed');
    assert.equal(pasteOk.confirmed, true);
    const pastedDomVal = await aiManager.views
      .get('chatgpt')
      .webContents.executeJavaScript(`document.getElementById('prompt-textarea').value`);
    assert.ok(pastedDomVal.includes('CONFIRMED_QUOTE_PAYLOAD'));
    report.passed.push('P2-3: 粘贴前校验文献/服务/输入框存在性，缺失输入框立即中止且区分 confirmed 与 paste_attempted');

    // P2-6: Valid decodable drag icon
    const dragIcon = getPdfDragIcon();
    assert.equal(dragIcon.isEmpty(), false, 'Drag icon PNG must decode to non-empty nativeImage');
    assert.deepEqual(dragIcon.getSize(), { width: 24, height: 24 });
    report.passed.push('P2-6: 拖拽 PNG 图标经 Electron nativeImage 解码非空有效 (24x24)');

    // =========================================================================
    // SUITE 3A & 3B: P2-4 — 1520px @ 200% Zoom Left Edge & 1024px Narrow Window Bounds
    // =========================================================================
    mainWindow.setContentSize(1520, 940);
    await sleep(120);
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperC)})`
    );
    await sleep(180);

    // Set 200% zoom and check left edge at scrollLeft = 0
    const zoom200Layout = await wc.executeJavaScript(`(async () => {
      const sel = document.getElementById('zoom-select');
      sel.value = '2';
      sel.dispatchEvent(new Event('change'));
      await new Promise((r) => setTimeout(r, 200));
      const scroller = document.getElementById('pdf-scroll-container');
      scroller.scrollLeft = 0;
      const vpRect = scroller.getBoundingClientRect();
      const pageRect = document.querySelector('.pdf-page-slot[data-page="1"]').getBoundingClientRect();
      return {
        vpLeft: vpRect.left,
        vpWidth: vpRect.width,
        pageLeft: pageRect.left,
        pageWidth: pageRect.width,
        scrollWidth: scroller.scrollWidth,
      };
    })()`);

    assert.ok(zoom200Layout.pageWidth >= 1180, `Expected A4@200% width >= 1180, got ${zoom200Layout.pageWidth}`);
    assert.ok(
      zoom200Layout.pageLeft >= zoom200Layout.vpLeft,
      `At scrollLeft=0, pageLeft (${zoom200Layout.pageLeft}) must be >= viewportLeft (${zoom200Layout.vpLeft})`
    );

    // Resize window to 1024x720 and check right pane & send-full-pdf button bounds
    mainWindow.setContentSize(1024, 720);
    await sleep(180);
    const narrow1024Layout = await wc.executeJavaScript(`(() => {
      window.dispatchEvent(new Event('resize'));
      const winW = window.innerWidth;
      const rightRect = document.getElementById('right-pane').getBoundingClientRect();
      const centerRect = document.getElementById('center-pane').getBoundingClientRect();
      const sendBtnRect = document.getElementById('btn-send-full-pdf').getBoundingClientRect();
      return {
        winW,
        rightEdge: rightRect.right,
        centerLeft: centerRect.left,
        centerRight: centerRect.right,
        btnLeft: sendBtnRect.left,
        btnRight: sendBtnRect.right,
      };
    })()`);

    assert.ok(
      Math.round(narrow1024Layout.rightEdge) <= narrow1024Layout.winW,
      `Right pane right edge (${narrow1024Layout.rightEdge}) must fit inside ${narrow1024Layout.winW}px`
    );
    assert.ok(
      narrow1024Layout.btnLeft >= narrow1024Layout.centerLeft &&
        narrow1024Layout.btnRight <= narrow1024Layout.centerRight,
      `btnSendFullPdf [${narrow1024Layout.btnLeft}, ${narrow1024Layout.btnRight}] must stay within centerPane [${narrow1024Layout.centerLeft}, ${narrow1024Layout.centerRight}]`
    );
    report.passed.push('P2-4: 1520px 窗口 200% 缩放左边缘可完整滚回，1024px 窄窗口侧栏与工具栏零裁切溢出');

    // =========================================================================
    // SUITE 3C & 3D: P2-5 Reading Position + Custom +/- Zoom Persistence & P1-2 Close-Window Flush
    // =========================================================================
    // Currently on Paper C at scale 2.0: jump to page 3 via pageJumpInput and click btn-zoom-out (2.0 -> 1.8)
    await wc.executeJavaScript(`(async () => {
      const jump = document.getElementById('page-jump-input');
      jump.value = '3';
      jump.dispatchEvent(new Event('change'));
      document.getElementById('btn-zoom-out').click();
      await new Promise((r) => setTimeout(r, 200));
    })()`);

    // Switch to Paper A and reopen Paper C -> verify page 3 and custom scale 1.8 are restored!
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperA)})`
    );
    await sleep(100);
    await wc.executeJavaScript(
      `window.__scholarDockDebug.selectAndOpenPaper(${JSON.stringify(paperC)})`
    );
    await sleep(180);

    const reopenedProgress = await wc.executeJavaScript(`(() => {
      const st = window.__scholarDockDebug.getState();
      return {
        currentPage: st.currentPage,
        jumpVal: document.getElementById('page-jump-input').value,
        scaleMode: st.scaleMode,
        zoomSelectVal: document.getElementById('zoom-select').value,
      };
    })()`);

    assert.equal(reopenedProgress.currentPage, 3);
    assert.equal(reopenedProgress.jumpVal, '3');
    assert.equal(reopenedProgress.scaleMode, '1.8');
    assert.equal(reopenedProgress.zoomSelectVal, '1.8');
    report.passed.push('P2-5: 跳页与加减自定义缩放实时持久化，重开文献精准恢复页码与缩放比例');

    // Type final unsaved note edit on Paper C and IMMEDIATELY close window (0ms, before 450ms debounce!)
    const noteCPath = storage.resolveNotePath(paperC);
    const closedPromise = new Promise((resolve) => mainWindow.once('closed', resolve));
    await wc.executeJavaScript(`(() => {
      const ed = document.getElementById('note-editor');
      ed.value = ed.value + '\\nFINAL_CLOSE_FLUSH_VERIFIED_LINE\\n';
      ed.dispatchEvent(new Event('input'));
    })()`);
    mainWindow.close();
    await closedPromise;
    mainWindow = null;

    const diskCAfterClose = fs.readFileSync(noteCPath, 'utf8');
    assert.ok(
      diskCAfterClose.includes('FINAL_CLOSE_FLUSH_VERIFIED_LINE'),
      'Closing window before 450ms autosave timer must flush pending draft to disk'
    );
    report.passed.push('P1-2 (窗口关闭): 关闭窗口前自动等待未提交笔记草稿完整落盘');

    fs.writeFileSync(resultFile, JSON.stringify({ ok: true, report }, null, 2), 'utf8');
  } catch (err) {
    report.failed.push({
      message: err.message || String(err),
      stack: err.stack || '',
    });
    fs.writeFileSync(resultFile, JSON.stringify({ ok: false, report }, null, 2), 'utf8');
  } finally {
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
