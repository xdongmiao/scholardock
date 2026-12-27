'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain: electronIpc, dialog, clipboard, shell } = require('electron');

const {
  detectZoteroPathsFromProfile,
  loadZoteroSqliteLibrary,
  overlayRecentItemsFromLocalApi,
  probeZoteroLocalApi,
} = require('./zotero-service');
const { protectMainWindow, mainWindowIpc, webLink } = require('./window-policy');
const { attachContextMenu } = require('./context-menu');
const { readNoteImage, requirePdf } = require('./local-files');
const { StorageService } = require('./storage-service');
const { commitSettings } = require('./settings');
const { AiWebViewManager, getPdfDragIcon } = require('./ai-bridge');
const { getCanonicalPaperId, toCanonicalPaper } = require('./paper-variants');

// Keep conditional WebAuthn UI from opening a system passkey prompt while a
// login page is merely probing available credentials. Manual WebAuthn remains enabled.
app.commandLine.appendSwitch('disable-features', 'WebAuthenticationConditionalUI');

let mainWindow = null;
let storage = null;
let aiManager = null;
let latestOpenSeq = 0;
let pendingCloseFlushResolver = null;

function createServices() {
  const detectedZotero = detectZoteroPathsFromProfile();
  let docsDir = app.getPath('userData');
  try {
    docsDir = app.getPath('documents');
  } catch (_) {}

  storage = new StorageService({
    userDataDir: app.getPath('userData'),
    defaultZoteroInfo: detectedZotero,
    defaultDocumentsDir: docsDir,
  });
}

async function loadCombinedLibraries(activeStorage = storage, probeApi = probeZoteroLocalApi) {
  const cfg = activeStorage.getConfig();
  const [rawZoteroLib, zoteroPing] = await Promise.all([
    loadZoteroSqliteLibrary({
      dataDir: cfg.zoteroDataDir,
      attachmentBaseDir: cfg.zoteroAttachmentBaseDir,
    }).catch((err) => ({
      connected: false,
      source: 'error',
      dataDir: cfg.zoteroDataDir,
      walWarning: null,
      error: err.message || String(err),
      collections: [],
      items: [],
      annotations: [],
    })),
    probeApi(),
  ]);

  const zoteroLibrary =
    rawZoteroLib.connected && rawZoteroLib.walWarning && zoteroPing && zoteroPing.localApiEnabled
      ? await overlayRecentItemsFromLocalApi(rawZoteroLib, {
          dataDir: cfg.zoteroDataDir,
          attachmentBaseDir: cfg.zoteroAttachmentBaseDir,
        })
      : rawZoteroLib;

  if (zoteroLibrary && zoteroLibrary.connected && Array.isArray(zoteroLibrary.items)) {
    activeStorage.migrateLegacyZoteroBindings(zoteroLibrary.items);
  }

  const localLibrary = activeStorage.getLocalLibrary();
  return {
    zoteroLibrary,
    annotations: activeStorage.mergeAnnotations(zoteroLibrary.annotations || []),
    localLibrary,
    zoteroPing,
    bindings: activeStorage.getAllBindings(),
  };
}

function formatQuotedBlock(text) {
  return String(text || '')
    .trim()
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
}

function buildQuotePrompt({ paper, page, selectedText, mode }) {
  const title = (paper && paper.title) || '当前文献';
  const pageTag = page
    ? `第 ${page} 页${paper?.attachmentVariant === 'zh' ? ' · 中译版' : ''}`
    : '原文片段';
  const quoted = formatQuotedBlock(selectedText);

  if (mode === 'explain') {
    return `请结合论文《${title}》（${pageTag}）帮我深入解析下面这段内容（核心含义、论证逻辑或公式推导）：\n\n${quoted}\n`;
  }
  if (mode === 'translate') {
    return `请将论文《${title}》（${pageTag}）中的这段学术文本精准翻译为流畅中文，并保留关键专业术语的英文对照：\n\n${quoted}\n`;
  }
  if (mode === 'summary') {
    return `请提炼论文《${title}》（${pageTag}）这段内容的核心贡献、关键假设与方法要点：\n\n${quoted}\n`;
  }
  return `> 📄 **《${title}》 (${pageTag})**\n${quoted}\n\n`;
}

/**
 * Register production IPC handlers. Accepts optional dependency getters/adapters so automated E2E tests
 * execute the exact same production handlers while isolating OS clipboard, dialogs, or file-read delays.
 */
function registerIpcHandlers(deps = {}) {
  const getWin = deps.getMainWindow || (() => mainWindow);
  const ipcMain = mainWindowIpc(electronIpc, getWin);
  // Test windows with injected stores must never query a running Zotero instance.
  const probeApi = deps.getStorage
    ? async () => ({ running: false, localApiEnabled: false })
    : probeZoteroLocalApi;
  const getStore = deps.getStorage || (() => storage);
  const getAi = deps.getAiManager || (() => aiManager);
  const clip = deps.clipboardAdapter || clipboard;
  const dlg = deps.dialogAdapter || dialog;
  const sh = deps.shellAdapter || shell;
  const onBeforeReadPdf = deps.onBeforeReadPdf || null;
  const onBeforeScreenshotNoteSave = deps.onBeforeScreenshotNoteSave || null;

  ipcMain.handle('app:bootstrap', async () => {
    const curStore = getStore();
    const curAi = getAi();
    const libs = await loadCombinedLibraries(curStore, probeApi);
    const activeView = curAi && curAi.views.get(curAi.activeProvider);
    const aiState =
      curAi && activeView
        ? curAi._buildPublicState(curAi.activeProvider, activeView)
        : {
            provider: curAi ? curAi.activeProvider : curStore.getConfig().activeAiProvider,
            url: curAi ? curAi.getCurrentUrl() : '',
            contextReady: false,
          };
    return {
      diagnostics: Boolean(deps.getStorage),
      config: curStore.getConfig(),
      ...libs,
      aiState,
    };
  });

  ipcMain.on('app:close-flush-done', (_event, payload) => {
    if (pendingCloseFlushResolver) {
      const resolve = pendingCloseFlushResolver;
      pendingCloseFlushResolver = null;
      resolve(payload || { ok: true });
    }
  });

  ipcMain.handle('library:refresh', async () => {
    return loadCombinedLibraries(getStore(), probeApi);
  });

  ipcMain.handle('library:import-pdfs', async (_event, payload = {}) => {
    const curStore = getStore();
    const curAi = getAi();
    const curWin = getWin();
    let filePaths = payload.filePaths;
    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      const wasAiVisible = Boolean(curAi && curAi.visible);
      if (curAi) curAi.setVisible(false);
      try {
        const res = await dlg.showOpenDialog(curWin, {
          title: '选择要导入的 PDF 文献',
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: 'PDF 文献', extensions: ['pdf'] }],
        });
        if (res.canceled || !res.filePaths.length) {
          return { imported: [], localLibrary: curStore.getLocalLibrary() };
        }
        filePaths = res.filePaths;
      } finally {
        if (curAi && wasAiVisible && !payload.keepAiHidden) curAi.setVisible(true);
      }
    }
    const imported = curStore.importLocalPdfs(filePaths, {
      copyFile: Boolean(payload.copyFile),
      collectionId: payload.collectionId || null,
    });
    return {
      imported,
      localLibrary: curStore.getLocalLibrary(),
    };
  });

  ipcMain.handle('library:remove-local', async (_event, paperId) => {
    const curStore = getStore();
    curStore.removeLocalItem(paperId);
    return { localLibrary: curStore.getLocalLibrary() };
  });

  ipcMain.handle('library:update-local-meta', async (_event, { paperId, patch }) => {
    const curStore = getStore();
    const updated = curStore.updateLocalItemMeta(paperId, patch);
    return { updated, localLibrary: curStore.getLocalLibrary() };
  });

  ipcMain.handle('annotations:upsert', async (_event, payload = {}) => {
    return getStore().upsertAnnotation(payload);
  });
  ipcMain.handle('annotations:delete', async (_event, id) => {
    return getStore().deleteAnnotation(id);
  });

  ipcMain.handle('pdf:read-bytes', async (_event, pdfPath) => {
    if (onBeforeReadPdf) {
      await onBeforeReadPdf(pdfPath);
    }
    const buf = await fs.promises.readFile(requirePdf(pdfPath));
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  });

  ipcMain.handle('note:read-image', (_event, src) =>
    readNoteImage(getStore().getConfig().notesDir, src)
  );
  ipcMain.handle('note:open-link', async (_event, url) => {
    await sh.openExternal(webLink(url));
    return { ok: true };
  });

  ipcMain.handle('paper:open', async (_event, payload) => {
    const curStore = getStore();
    const curAi = getAi();
    const paper = payload && payload.paper ? payload.paper : payload;
    const openSeq = payload && typeof payload.openSeq === 'number' ? payload.openSeq : ++latestOpenSeq;
    if (openSeq >= latestOpenSeq) {
      latestOpenSeq = openSeq;
    }
    if (!paper || !paper.id) throw new Error('无效的文献对象');

    const canonicalId = getCanonicalPaperId(paper);
    const canonicalPaper = toCanonicalPaper(paper);
    curStore.updateBinding(canonicalId, { lastOpenedAt: new Date().toISOString() });
    const note = await curStore.loadOrInitNote(canonicalPaper, {
      conflictCopyPath: payload && payload.conflictCopyPath,
      conflictCopyVersion: payload && payload.conflictCopyVersion,
    });
    const canonicalBinding = curStore.getBinding(canonicalId);
    const progressBinding = curStore.getBinding(paper.id);
    const binding =
      paper.id === canonicalId
        ? canonicalBinding
        : { ...canonicalBinding, lastPage: progressBinding.lastPage, scale: progressBinding.scale };
    const aiSwitch =
      curAi && openSeq === latestOpenSeq
        ? curAi.setActivePaper(canonicalId)
        : { switched: false, stale: true };

    return {
      note,
      binding,
      aiSwitch,
      allBindings: curStore.getAllBindings(),
    };
  });

  ipcMain.handle('paper:reload-note', async (_event, paper) => {
    if (!paper || !paper.id) throw new Error('无效的文献对象');
    return getStore().loadOrInitNote(toCanonicalPaper(paper));
  });

  ipcMain.handle('paper:update-progress', async (_event, { paperId, lastPage, scale }) => {
    if (!paperId) return null;
    const patch = {};
    if (lastPage != null) patch.lastPage = Number(lastPage);
    if (scale != null) patch.scale = String(scale);
    return getStore().updateBinding(paperId, patch);
  });

  ipcMain.handle('paper:reveal-file', async (_event, filePath) => {
    if (filePath && fs.existsSync(filePath)) {
      sh.showItemInFolder(filePath);
      return { ok: true };
    }
    return { ok: false, error: '文件不存在' };
  });

  ipcMain.handle('paper:copy-path', async (_event, filePath) => {
    if (!filePath) return { ok: false };
    clip.writeText(filePath);
    return { ok: true };
  });

  // --- Notes IPC (all serialized per paper via StorageService FIFO queue) ---
  ipcMain.handle('note:save', async (_event, { paper, content, options }) => {
    return getStore().saveNote(toCanonicalPaper(paper), content, options || {});
  });

  ipcMain.handle('note:append', async (_event, { paper, markdownBlock, options }) => {
    return getStore().appendToNote(toCanonicalPaper(paper), markdownBlock, options || {});
  });

  ipcMain.handle('note:capture-clipboard', async (_event, { paper, page, options }) => {
    const curAi = getAi();
    const clipText = String(clip.readText() || '').trim();
    if (!clipText) {
      throw new Error('当前系统剪贴板中没有文本内容（请先在右侧 AI 回复下方点击“复制”按钮）');
    }
    const providerName = curAi
      ? curAi.activeProvider === 'gemini'
        ? 'Gemini'
        : curAi.activeProvider === 'chatgpt'
          ? 'ChatGPT'
          : 'Claude'
      : 'AI';
    const ts = new Date().toLocaleString('zh-CN', { hour12: false });
    const pageAnchor = page ? ` · [P.${page}](#page=${page})` : '';
    const block = `### 🤖 ${providerName} 解析${pageAnchor} (${ts})\n\n${clipText}\n`;
    return getStore().appendToNote(toCanonicalPaper(paper), block, options || {});
  });

  // --- AI Right Pane & Native Context Bridge IPC ---
  ipcMain.handle('ai:set-bounds', async (_event, rect) => {
    const curAi = getAi();
    if (curAi) curAi.setBounds(rect);
    return { ok: true };
  });

  ipcMain.handle('ai:set-visible', async (_event, visible) => {
    const curAi = getAi();
    if (curAi) curAi.setVisible(visible);
    return { ok: true };
  });

  ipcMain.handle('ai:switch-provider', async (_event, provider) => {
    const curAi = getAi();
    if (!curAi) return null;
    return curAi.switchProvider(provider);
  });

  ipcMain.handle('ai:navigate', async (_event, actionOrUrl) => {
    const curAi = getAi();
    if (!curAi) return null;
    return curAi.navigate(actionOrUrl);
  });

  ipcMain.handle('ai:open-external', async () => {
    const curAi = getAi();
    if (!curAi) return { ok: false };
    const url = curAi.getCurrentUrl();
    if (url && /^https?:\/\//i.test(url)) {
      await sh.openExternal(webLink(url));
      return { ok: true };
    }
    return { ok: false };
  });

  ipcMain.handle('ai:bind-current-url', async (_event, payload = {}) => {
    const curAi = getAi();
    const paperId = getCanonicalPaperId(typeof payload === 'string' ? payload : payload.paperId);
    if (!curAi || !paperId) throw new Error('请先在左侧选择一篇文献');
    return curAi.bindCurrentUrlToPaper(paperId, {
      expectedProvider: payload && payload.expectedProvider,
      expectedEpoch: payload && payload.expectedEpoch,
    });
  });

  ipcMain.handle('ai:unbind-url', async (_event, payload = {}) => {
    const curAi = getAi();
    const paperId = getCanonicalPaperId(typeof payload === 'string' ? payload : payload.paperId);
    if (!curAi || !paperId) return null;
    return curAi.unbindPaperSession(paperId, {
      startNewChat: Boolean(payload && payload.startNewChat),
    });
  });

  ipcMain.handle('ai:retry-bound-url', async (_event, payload = {}) => {
    const curAi = getAi();
    const paperId = getCanonicalPaperId(typeof payload === 'string' ? payload : payload.paperId);
    if (!curAi) return null;
    return curAi.retryBoundSession(paperId);
  });

  async function storeScreenshot(payload) {
    if (!payload?.paper?.id) throw new Error('无效的文献对象');
    if (onBeforeScreenshotNoteSave) await onBeforeScreenshotNoteSave(payload.paper);
    return getStore().storeScreenshot({ ...payload, paper: toCanonicalPaper(payload.paper) });
  }

  ipcMain.handle('note:save-screenshot-only', (_event, payload) => storeScreenshot(payload));

  ipcMain.handle(
    'ai:send-quote',
    async (_event, { paper, page, selectedText, mode, expectedProvider }) => {
      const curAi = getAi();
      if (!curAi) throw new Error('AI 视图尚未就绪');
      const formatted = buildQuotePrompt({ paper, page, selectedText, mode });
      return curAi.pasteTextToAi(formatted, {
        expectedPaperId: getCanonicalPaperId(paper),
        expectedProvider,
      });
    }
  );

  ipcMain.handle('ai:send-screenshot', async (_event, payload) => {
    const { paper, page, dataUrl, alsoSaveToNote, caption, expectedProvider } = payload;
    const curAi = getAi();
    if (!curAi) throw new Error('AI 视图尚未就绪');

    const title = (paper && paper.title) || '当前文献';
    const textHint =
      caption !== undefined
        ? caption
        : `请帮我解析论文《${title}》（第 ${page || 1} 页）中的这张截图（公式/图表/架构细节）：`;

    let pasteRes = null;
    let pasteError = null;
    try {
      pasteRes = await curAi.pasteImageToAi(dataUrl, textHint, {
        expectedPaperId: getCanonicalPaperId(paper),
        expectedProvider,
      });
    } catch (err) {
      pasteError = err.message || String(err);
    }

    // Decoupled local note & asset persistence: ALWAYS save to origin paper's anchored directory
    // when `alsoSaveToNote` is checked, even if the user switched papers mid-paste!
    let noteRes = null;
    let noteError = null;
    if (alsoSaveToNote && paper) {
      try {
        noteRes = (await storeScreenshot(payload)).noteRes;
      } catch (nErr) {
        noteError = nErr.message || String(nErr);
      }
    }

    if (pasteError && !alsoSaveToNote) {
      throw new Error(pasteError);
    }

    return {
      ok: !pasteError && !noteError,
      pasteOk: !pasteError,
      partial: Boolean(pasteRes && pasteRes.partial),
      captionSkipped: Boolean(pasteRes && pasteRes.captionSkipped),
      captionError: (pasteRes && pasteRes.captionError) || null,
      provider: (pasteRes && pasteRes.provider) || curAi.activeProvider,
      status: pasteRes ? pasteRes.status : 'aborted',
      confirmed: Boolean(pasteRes && pasteRes.confirmed),
      pasteConfirmed: Boolean(pasteRes && pasteRes.confirmed),
      pasteError,
      noteSaved: Boolean(noteRes),
      noteRes,
      noteError,
    };
  });

  ipcMain.handle('ai:send-full-pdf', async (_event, { pdfPath, paperId, expectedProvider }) => {
    const curAi = getAi();
    if (!curAi) throw new Error('AI 视图尚未就绪');
    return curAi.pastePdfFileToAi(requirePdf(pdfPath), {
      expectedPaperId: getCanonicalPaperId(paperId),
      expectedProvider,
    });
  });

  ipcMain.handle('ai:send-annotation', async (_event, payload = {}) => {
    const curAi = getAi();
    if (!curAi) throw new Error('AI 视图尚未就绪');
    const page = Number(payload.page) || 1;
    const variant = payload.attachmentVariant === 'zh' ? ' · 中译版' : '';
    const quote = String(payload.text || '').trim();
    const comment = String(payload.comment || '').trim();
    const contextSnippet = String(payload.contextSnippet || '').trim();
    const tags =
      Array.isArray(payload.tags) && payload.tags.length ? `\n#${payload.tags.join(' #')}` : '';
    const prompt =
      payload.mode === 'knowledge-card'
        ? `请将下面的 PDF 批注整理为一张可独立复用的 Markdown 知识卡片。\n\n【核心命题/机制】\n【关键设计或指标】\n【我的批注延伸】\n【来源锚点 [P.${page}](#page=${page})】\n\n论文：${payload.paperTitle || '当前文献'}（第 ${page} 页${variant}）\n高亮原文：${quote}\n所在页上下文片段：${contextSnippet}\n我的批注：${comment}${tags}`
        : `请结合第 ${page} 页${variant} 的高亮原文回答我的批注或疑问。\n论文：${payload.paperTitle || '当前文献'}\n高亮原文：${quote}\n我的批注：${comment}\n上下文：${contextSnippet}`;
    return curAi.pasteTextToAi(prompt, {
      expectedPaperId: getCanonicalPaperId(payload.paperId || payload.paper),
      expectedProvider: payload.expectedProvider,
      expectedEpoch: payload.expectedEpoch,
    });
  });

  ipcMain.on('ai:start-pdf-drag', (event, pdfPath) => {
    try {
      pdfPath = requirePdf(pdfPath);
    } catch {
      return;
    }
    const icon = getPdfDragIcon();
    if (icon.isEmpty()) return;
    event.sender.startDrag({
      file: pdfPath,
      icon,
    });
  });

  // --- Config, Safe Notes Directory Migration & Directory Pickers ---
  ipcMain.handle('config:change-notes-dir', async (_event, { newNotesDir, migrate, patch = {} }) => {
    return commitSettings(getStore(), getAi(), patch, { path: newNotesDir, migrate });
  });

  ipcMain.handle('config:update', async (_event, patch) => {
    const result = await commitSettings(getStore(), getAi(), patch);
    return result.config;
  });

  ipcMain.handle('config:pick-dir', async (_event, { title, defaultPath }) => {
    const curAi = getAi();
    const curWin = getWin();
    const wasAiVisible = Boolean(curAi && curAi.visible);
    if (curAi) curAi.setVisible(false);
    try {
      const res = await dlg.showOpenDialog(curWin, {
        title: title || '选择目录',
        defaultPath: defaultPath || undefined,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (res.canceled || !res.filePaths.length) return { canceled: true };
      return { canceled: false, dirPath: res.filePaths[0] };
    } finally {
      if (curAi && wasAiVisible) curAi.setVisible(true);
    }
  });
}

/**
 * Attach window-close flush handshake with explicit timeout failure handling (never exits silently on timeout!).
 */
function attachWindowCloseFlushGuard(
  win,
  {
    getStorage = () => storage,
    getAiManager = () => aiManager,
    onConfirmedDestroy = null,
    dialogAdapter = dialog,
    flushTimeoutMs = 3000,
  } = {}
) {
  let isCloseConfirmed = false;
  let isFlushLoopActive = false;

  win.on('close', (e) => {
    if (isCloseConfirmed) {
      const curAi = getAiManager();
      if (curAi) curAi.destroy();
      if (onConfirmedDestroy) onConfirmedDestroy();
      return;
    }

    e.preventDefault();
    if (isFlushLoopActive) return;
    isFlushLoopActive = true;

    (async () => {
      try {
        while (true) {
          /** @type {{ok: boolean, timedOut?: boolean, error?: string}} */
          let flushResult = { ok: true };
          if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
            flushResult = await new Promise((resolve) => {
              pendingCloseFlushResolver = resolve;
              win.webContents.send('app:flush-before-close');
              setTimeout(() => {
                if (pendingCloseFlushResolver === resolve) {
                  pendingCloseFlushResolver = null;
                  resolve({
                    ok: false,
                    timedOut: true,
                    error: `等待渲染层提交未保存笔记草稿超时 (${flushTimeoutMs} ms)`,
                  });
                }
              }, flushTimeoutMs);
            });
          }

          const curStore = getStorage();
          if (curStore) {
            await curStore.flushAllNoteQueues();
          }

          if (!flushResult || flushResult.ok !== false || win.isDestroyed()) {
            break;
          }

          const choice = await dialogAdapter.showMessageBox(win, {
            type: 'warning',
            buttons: ['重试保存并关闭', '留在软件中处理', '强制退出（放弃未落盘草稿）'],
            defaultId: 0,
            cancelId: 1,
            title: '数据尚未确认保存到磁盘',
            message: flushResult.timedOut
              ? `等待编辑器提交未保存草稿超时：${flushResult.error}`
              : `笔记、批注或阅读进度保存失败：${flushResult.error || '磁盘写入错误'}`,
          });

          if (choice.response === 0) {
            // Retry flush handshake
            continue;
          }
          if (choice.response === 1) {
            // Stay in app
            return;
          }
          // response === 2 -> explicit user consent to force-quit
          break;
        }

        isCloseConfirmed = true;
        const curAi = getAiManager();
        if (curAi) curAi.destroy();
        if (onConfirmedDestroy) onConfirmedDestroy();
        if (!win.isDestroyed()) {
          win.close();
        }
      } finally {
        isFlushLoopActive = false;
      }
    })();
  });
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1520,
    height: 940,
    minWidth: 960,
    minHeight: 620,
    title: 'ScholarDock — Zotero 文献阅读与网页 AI 工作台',
    backgroundColor: '#0f172a',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  aiManager = new AiWebViewManager({
    mainWindow,
    storage,
    onStateChange: (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('ai:state-changed', {
          ...state,
          allBindings: state.autoBound ? storage.getAllBindings() : undefined,
        });
      }
    },
  });

  protectMainWindow(mainWindow);
  attachContextMenu(mainWindow.webContents, { getWindow: () => mainWindow });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.webContents.on('did-finish-load', () => {
    if (aiManager) aiManager.init();
  });

  attachWindowCloseFlushGuard(mainWindow, {
    getStorage: () => storage,
    getAiManager: () => aiManager,
    onConfirmedDestroy: () => {
      aiManager = null;
    },
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

if (!process.env.SCHOLARDOCK_SKIP_AUTO_BOOT) {
  app.whenReady().then(() => {
    try {
      createServices();
    } catch (error) {
      dialog.showErrorBox('ScholarDock 无法加载本地数据', error.message);
      app.quit();
      return;
    }
    registerIpcHandlers();
    createMainWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}

module.exports = {
  createServices,
  registerIpcHandlers,
  attachWindowCloseFlushGuard,
  createMainWindow,
  loadCombinedLibraries,
  buildQuotePrompt,
};
