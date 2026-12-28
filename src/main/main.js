'use strict';

const path = require('path');
const { app, BrowserWindow, ipcMain: electronIpc, dialog, clipboard, shell } = require('electron');

const {
  detectZoteroPathsFromProfile,
  loadZoteroSqliteLibrary,
  overlayRecentItemsFromLocalApi,
  probeZoteroLocalApi,
} = require('./zotero-service');
const { protectMainWindow, mainWindowIpc } = require('./window-policy');
const { attachContextMenu } = require('./context-menu');
const { registerReading } = require('./ipc/reading');
const { registerAi, buildQuotePrompt } = require('./ipc/ai');
const { StorageService } = require('./storage-service');
const { commitSettings } = require('./settings');
const { providerList } = require('./ai/providers');
const { AiWebViewManager } = require('./ai-bridge');
const { toCanonicalPaper } = require('./paper-variants');

// Keep conditional WebAuthn UI from opening a system passkey prompt while a
// login page is merely probing available credentials. Manual WebAuthn remains enabled.
app.commandLine.appendSwitch('disable-features', 'WebAuthenticationConditionalUI');

let mainWindow = null;
let storage = null;
let aiManager = null;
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
    backgroundAnnotations: true,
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
    annotations: await activeStorage.mergeAnnotations(zoteroLibrary.annotations || []),
    localLibrary,
    zoteroPing,
    bindings: activeStorage.getAllBindings(),
  };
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
      providers: providerList(curAi?.providers),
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

  async function storeScreenshot(payload) {
    if (!payload?.paper?.id) throw new Error('无效的文献对象');
    if (onBeforeScreenshotNoteSave) await onBeforeScreenshotNoteSave(payload.paper);
    return getStore().storeScreenshot({ ...payload, paper: toCanonicalPaper(payload.paper) });
  }

  registerReading(ipcMain, { getStore, getAi, sh, clip, onBeforeReadPdf, storeScreenshot });
  registerAi(ipcMain, { getAi, sh, storeScreenshot });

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
            try {
              await curStore.flushAllNoteQueues();
            } catch (error) {
              flushResult = { ok: false, error: error.message };
            }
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

function startApplication() {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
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

  app.on('will-quit', () => {
    void storage?.close().catch(() => {});
  });
}

if (!process.env.SCHOLARDOCK_SKIP_AUTO_BOOT) startApplication();

module.exports = {
  createServices,
  registerIpcHandlers,
  attachWindowCloseFlushGuard,
  createMainWindow,
  loadCombinedLibraries,
  buildQuotePrompt,
};
