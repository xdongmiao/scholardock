'use strict';

const fs = require('fs');
const path = require('path');
const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  clipboard,
  shell,
} = require('electron');

const {
  detectZoteroPathsFromProfile,
  loadZoteroSqliteLibrary,
  overlayRecentItemsFromLocalApi,
  probeZoteroLocalApi,
} = require('./zotero-service');
const { StorageService } = require('./storage-service');
const { AiWebViewManager, getPdfDragIcon } = require('./ai-bridge');

let mainWindow = null;
let storage = null;
let aiManager = null;
let latestOpenSeq = 0;
let isWindowCloseConfirmed = false;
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

async function loadCombinedLibraries() {
  const cfg = storage.getConfig();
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
    })),
    probeZoteroLocalApi(),
  ]);

  const zoteroLibrary =
    rawZoteroLib.connected && rawZoteroLib.walWarning && zoteroPing && zoteroPing.localApiEnabled
      ? await overlayRecentItemsFromLocalApi(rawZoteroLib, {
          dataDir: cfg.zoteroDataDir,
          attachmentBaseDir: cfg.zoteroAttachmentBaseDir,
        })
      : rawZoteroLib;

  if (zoteroLibrary && zoteroLibrary.connected && Array.isArray(zoteroLibrary.items)) {
    storage.migrateLegacyZoteroBindings(zoteroLibrary.items);
  }

  const localLibrary = storage.getLocalLibrary();
  return {
    zoteroLibrary,
    localLibrary,
    zoteroPing,
    bindings: storage.getAllBindings(),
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
  const pageTag = page ? `第 ${page} 页` : '原文片段';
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

function registerIpcHandlers() {
  ipcMain.handle('app:bootstrap', async () => {
    const libs = await loadCombinedLibraries();
    return {
      config: storage.getConfig(),
      ...libs,
      aiState: {
        provider: aiManager ? aiManager.activeProvider : storage.getConfig().activeAiProvider,
        url: aiManager ? aiManager.getCurrentUrl() : '',
      },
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
    return loadCombinedLibraries();
  });

  ipcMain.handle('library:import-pdfs', async (_event, payload = {}) => {
    let filePaths = payload.filePaths;
    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      if (aiManager) aiManager.setVisible(false);
      try {
        const res = await dialog.showOpenDialog(mainWindow, {
          title: '选择要导入的 PDF 文献',
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: 'PDF 文献', extensions: ['pdf'] }],
        });
        if (res.canceled || !res.filePaths.length) {
          return { imported: [], localLibrary: storage.getLocalLibrary() };
        }
        filePaths = res.filePaths;
      } finally {
        if (aiManager && !payload.keepAiHidden) aiManager.setVisible(true);
      }
    }
    const imported = storage.importLocalPdfs(filePaths, {
      copyFile: Boolean(payload.copyFile),
      collectionId: payload.collectionId || null,
    });
    return {
      imported,
      localLibrary: storage.getLocalLibrary(),
    };
  });

  ipcMain.handle('library:remove-local', async (_event, paperId) => {
    storage.removeLocalItem(paperId);
    return { localLibrary: storage.getLocalLibrary() };
  });

  ipcMain.handle('library:update-local-meta', async (_event, { paperId, patch }) => {
    const updated = storage.updateLocalItemMeta(paperId, patch);
    return { updated, localLibrary: storage.getLocalLibrary() };
  });

  ipcMain.handle('pdf:read-bytes', async (_event, pdfPath) => {
    if (!pdfPath || !fs.existsSync(pdfPath)) {
      throw new Error(`找不到 PDF 文件: ${pdfPath || '(未关联附件)'}`);
    }
    const buf = await fs.promises.readFile(pdfPath);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  });

  ipcMain.handle('paper:open', async (_event, payload) => {
    const paper = payload && payload.paper ? payload.paper : payload;
    const openSeq = payload && typeof payload.openSeq === 'number' ? payload.openSeq : ++latestOpenSeq;
    if (openSeq >= latestOpenSeq) {
      latestOpenSeq = openSeq;
    }
    if (!paper || !paper.id) throw new Error('无效的文献对象');

    storage.updateBinding(paper.id, { lastOpenedAt: new Date().toISOString() });
    const note = await storage.loadOrInitNote(paper);
    const binding = storage.getBinding(paper.id);
    const aiSwitch =
      aiManager && openSeq === latestOpenSeq
        ? aiManager.setActivePaper(paper.id)
        : { switched: false, stale: true };

    return {
      note,
      binding,
      aiSwitch,
      allBindings: storage.getAllBindings(),
    };
  });

  ipcMain.handle('paper:reload-note', async (_event, paper) => {
    if (!paper || !paper.id) throw new Error('无效的文献对象');
    return storage.loadOrInitNote(paper);
  });

  ipcMain.handle('paper:update-progress', async (_event, { paperId, lastPage, scale }) => {
    if (!paperId) return null;
    const patch = {};
    if (lastPage != null) patch.lastPage = Number(lastPage);
    if (scale != null) patch.scale = String(scale);
    return storage.updateBinding(paperId, patch);
  });

  ipcMain.handle('paper:reveal-file', async (_event, filePath) => {
    if (filePath && fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath);
      return { ok: true };
    }
    return { ok: false, error: '文件不存在' };
  });

  ipcMain.handle('paper:copy-path', async (_event, filePath) => {
    if (!filePath) return { ok: false };
    clipboard.writeText(filePath);
    return { ok: true };
  });

  // --- Notes IPC (all serialized per paper via StorageService FIFO queue) ---
  ipcMain.handle('note:save', async (_event, { paper, content, options }) => {
    return storage.saveNote(paper, content, options || {});
  });

  ipcMain.handle('note:append', async (_event, { paper, markdownBlock, options }) => {
    return storage.appendToNote(paper, markdownBlock, options || {});
  });

  ipcMain.handle('note:capture-clipboard', async (_event, { paper, page, options }) => {
    const clipText = clipboard.readText().trim();
    if (!clipText) {
      throw new Error('当前系统剪贴板中没有文本内容（请先在右侧 AI 回复下方点击“复制”按钮）');
    }
    const providerName = aiManager
      ? aiManager.activeProvider === 'gemini'
        ? 'Gemini'
        : aiManager.activeProvider === 'chatgpt'
        ? 'ChatGPT'
        : 'Claude'
      : 'AI';
    const ts = new Date().toLocaleString('zh-CN', { hour12: false });
    const pageAnchor = page ? ` · [P.${page}](#page=${page})` : '';
    const block = `### 🤖 ${providerName} 解析${pageAnchor} (${ts})\n\n${clipText}\n`;
    return storage.appendToNote(paper, block, options || {});
  });

  // --- AI Right Pane & Native Context Bridge IPC ---
  ipcMain.handle('ai:set-bounds', async (_event, rect) => {
    if (aiManager) aiManager.setBounds(rect);
    return { ok: true };
  });

  ipcMain.handle('ai:set-visible', async (_event, visible) => {
    if (aiManager) aiManager.setVisible(visible);
    return { ok: true };
  });

  ipcMain.handle('ai:switch-provider', async (_event, provider) => {
    if (!aiManager) return null;
    return aiManager.switchProvider(provider);
  });

  ipcMain.handle('ai:navigate', async (_event, actionOrUrl) => {
    if (!aiManager) return null;
    return aiManager.navigate(actionOrUrl);
  });

  ipcMain.handle('ai:open-external', async () => {
    if (!aiManager) return { ok: false };
    const url = aiManager.getCurrentUrl();
    if (url && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
      return { ok: true };
    }
    return { ok: false };
  });

  ipcMain.handle('ai:bind-current-url', async (_event, { paperId }) => {
    if (!aiManager || !paperId) throw new Error('请先在左侧选择一篇文献');
    return aiManager.bindCurrentUrlToPaper(paperId);
  });

  ipcMain.handle('ai:unbind-url', async (_event, { paperId }) => {
    if (!aiManager || !paperId) return null;
    return aiManager.unbindPaperSession(paperId);
  });

  ipcMain.handle('ai:send-quote', async (_event, { paper, page, selectedText, mode, expectedProvider }) => {
    if (!aiManager) throw new Error('AI 视图尚未就绪');
    const formatted = buildQuotePrompt({ paper, page, selectedText, mode });
    return aiManager.pasteTextToAi(formatted, {
      expectedPaperId: paper && paper.id,
      expectedProvider,
    });
  });

  ipcMain.handle('ai:send-screenshot', async (_event, { paper, page, dataUrl, alsoSaveToNote, caption, expectedNotePath, expectedProvider }) => {
      if (!aiManager) throw new Error('AI 视图尚未就绪');
      const title = (paper && paper.title) || '当前文献';
      const textHint =
        caption !== undefined
          ? caption
          : `请帮我解析论文《${title}》（第 ${page || 1} 页）中的这张截图（公式/图表/架构细节）：`;

      const pasteRes = await aiManager.pasteImageToAi(dataUrl, textHint, {
        expectedPaperId: paper && paper.id,
        expectedProvider,
      });

      let noteRes = null;
      if (alsoSaveToNote && paper) {
        const savedImg = storage.saveCroppedImageAsset(paper, dataUrl, page || 1);
        const mdBlock = `#### 📸 截图摘录 ([P.${page || 1}](#page=${page || 1}))\n![P.${page || 1} 截图](${savedImg.relMarkdownPath})\n`;
        noteRes = await storage.appendToNote(paper, mdBlock, {
          expectedNotePath,
        });
      }
      return { ...pasteRes, noteRes };
  });

  ipcMain.handle('ai:send-full-pdf', async (_event, { pdfPath, paperId, expectedProvider }) => {
    if (!aiManager) throw new Error('AI 视图尚未就绪');
    return aiManager.pastePdfFileToAi(pdfPath, {
      expectedPaperId: paperId,
      expectedProvider,
    });
  });

  ipcMain.on('ai:start-pdf-drag', (event, pdfPath) => {
    if (!pdfPath || !fs.existsSync(pdfPath)) return;
    const icon = getPdfDragIcon();
    if (icon.isEmpty()) return;
    event.sender.startDrag({
      file: pdfPath,
      icon,
    });
  });

  // --- Config, Safe Notes Directory Migration & Directory Pickers ---
  ipcMain.handle('config:change-notes-dir', async (_event, { newNotesDir, migrate }) => {
    return storage.changeNotesDirectory(newNotesDir, { migrate: Boolean(migrate) });
  });

  ipcMain.handle('config:update', async (_event, patch) => {
    const prevProxy = storage.getConfig().aiProxyRules;
    const updated = storage.updateConfig(patch);
    if (aiManager && patch && patch.aiProxyRules !== undefined && patch.aiProxyRules !== prevProxy) {
      await aiManager.applyProxyConfig();
      aiManager.navigate('home');
    }
    return updated;
  });

  ipcMain.handle('config:pick-dir', async (_event, { title, defaultPath }) => {
    if (aiManager) aiManager.setVisible(false);
    try {
      const res = await dialog.showOpenDialog(mainWindow, {
        title: title || '选择目录',
        defaultPath: defaultPath || undefined,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (res.canceled || !res.filePaths.length) return { canceled: true };
      return { canceled: false, dirPath: res.filePaths[0] };
    } finally {
      if (aiManager) aiManager.setVisible(true);
    }
  });
}

function createMainWindow() {
  isWindowCloseConfirmed = false;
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
      sandbox: false,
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

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.webContents.on('did-finish-load', () => {
    if (aiManager) aiManager.init();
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
      let flushResult = { ok: true };
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        flushResult = await new Promise((resolve) => {
          pendingCloseFlushResolver = resolve;
          mainWindow.webContents.send('app:flush-before-close');
          setTimeout(() => {
            if (pendingCloseFlushResolver === resolve) {
              pendingCloseFlushResolver = null;
              resolve({ ok: true, timedOut: true });
            }
          }, 3000);
        });
      }

      if (storage) {
        await storage.flushAllNoteQueues();
      }

      if (flushResult && flushResult.ok === false && mainWindow && !mainWindow.isDestroyed()) {
        const choice = await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          buttons: ['留在软件中处理', '仍然退出（放弃未落盘草稿）'],
          defaultId: 0,
          cancelId: 0,
          title: '笔记尚未成功保存到磁盘',
          message: `有未保存的文献笔记写入失败：${flushResult.error || '磁盘写入错误'}`,
        });
        if (choice.response === 0) {
          return;
        }
      }

      isWindowCloseConfirmed = true;
      if (aiManager) {
        aiManager.destroy();
        aiManager = null;
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.close();
      }
    })();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

if (!process.env.SCHOLARDOCK_SKIP_AUTO_BOOT) {
  app.whenReady().then(() => {
    createServices();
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
  createMainWindow,
  loadCombinedLibraries,
  buildQuotePrompt,
};
