'use strict';

const fs = require('fs');
const path = require('path');
const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  clipboard,
  nativeImage,
  shell,
} = require('electron');

const {
  detectZoteroPathsFromProfile,
  loadZoteroSqliteLibrary,
  overlayRecentItemsFromLocalApi,
  probeZoteroLocalApi,
} = require('./zotero-service');
const { StorageService } = require('./storage-service');
const { AiWebViewManager } = require('./ai-bridge');

// Valid 16x16 blue PDF badge PNG for Electron native OS file drag-and-drop (startDrag)
const DRAG_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAOklEQVQ4T2NkoBAwUqifYdQABhqac//+fUYWVlZGBgYGRkZGRvL8S64BowaMGjBqwKgBowaQagAA5f4MEd22W6AAAAAASUVORK5CYII=';

let mainWindow = null;
let storage = null;
let aiManager = null;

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
      error: err.message || String(err),
      collections: [],
      items: [],
    })),
    probeZoteroLocalApi(),
  ]);

  const zoteroLibrary =
    rawZoteroLib.connected && zoteroPing && zoteroPing.localApiEnabled
      ? await overlayRecentItemsFromLocalApi(rawZoteroLib, {
          dataDir: cfg.zoteroDataDir,
          attachmentBaseDir: cfg.zoteroAttachmentBaseDir,
        })
      : rawZoteroLib;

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
  // Default 'quote' mode: insert clean citation quote block and leave trailing newline for user's own question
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
    const buf = fs.readFileSync(pdfPath);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  });

  ipcMain.handle('paper:open', async (_event, paper) => {
    if (!paper || !paper.id) throw new Error('无效的文献对象');
    storage.updateBinding(paper.id, { lastOpenedAt: new Date().toISOString() });
    const note = storage.loadOrInitNote(paper);
    const binding = storage.getBinding(paper.id);
    const aiSwitch = aiManager ? aiManager.setActivePaper(paper.id) : { switched: false };
    return {
      note,
      binding,
      aiSwitch,
      allBindings: storage.getAllBindings(),
    };
  });

  ipcMain.handle('paper:update-progress', async (_event, { paperId, lastPage, scale }) => {
    if (!paperId) return null;
    const patch = {};
    if (lastPage != null) patch.lastPage = Number(lastPage);
    if (scale != null) patch.scale = scale;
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

  // --- Notes IPC ---
  ipcMain.handle('note:save', async (_event, { paper, content }) => {
    return storage.saveNote(paper, content);
  });

  ipcMain.handle('note:append', async (_event, { paper, markdownBlock }) => {
    return storage.appendToNote(paper, markdownBlock);
  });

  ipcMain.handle('note:capture-clipboard', async (_event, { paper, page }) => {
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
    return storage.appendToNote(paper, block);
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
    const res = aiManager.switchProvider(provider);
    if (aiManager.currentPaperId) {
      aiManager.setActivePaper(aiManager.currentPaperId);
    }
    return res;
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
    const url = aiManager.getCurrentUrl();
    const binding = storage.bindSessionUrl(paperId, aiManager.activeProvider, url);
    return {
      binding,
      allBindings: storage.getAllBindings(),
      url,
      provider: aiManager.activeProvider,
    };
  });

  ipcMain.handle('ai:unbind-url', async (_event, { paperId }) => {
    if (!aiManager || !paperId) return null;
    const binding = storage.bindSessionUrl(paperId, aiManager.activeProvider, null);
    return {
      binding,
      allBindings: storage.getAllBindings(),
      provider: aiManager.activeProvider,
    };
  });

  ipcMain.handle('ai:send-quote', async (_event, { paper, page, selectedText, mode }) => {
    if (!aiManager) throw new Error('AI 视图尚未就绪');
    const formatted = buildQuotePrompt({ paper, page, selectedText, mode });
    return aiManager.pasteTextToAi(formatted);
  });

  ipcMain.handle('ai:send-screenshot', async (_event, { paper, page, dataUrl, alsoSaveToNote, caption }) => {
    if (!aiManager) throw new Error('AI 视图尚未就绪');
    const title = (paper && paper.title) || '当前文献';
    const textHint =
      caption !== undefined
        ? caption
        : `请帮我解析论文《${title}》（第 ${page || 1} 页）中的这张截图（公式/图表/架构细节）：`;

    const pasteRes = await aiManager.pasteImageToAi(dataUrl, textHint);
    let noteRes = null;
    if (alsoSaveToNote && paper) {
      const savedImg = storage.saveCroppedImageAsset(paper, dataUrl, page || 1);
      const mdBlock = `#### 📸 截图摘录 ([P.${page || 1}](#page=${page || 1}))\n![P.${page || 1} 截图](${savedImg.relMarkdownPath})\n`;
      noteRes = storage.appendToNote(paper, mdBlock);
    }
    return { ...pasteRes, noteRes };
  });

  ipcMain.handle('ai:send-full-pdf', async (_event, { pdfPath }) => {
    if (!aiManager) throw new Error('AI 视图尚未就绪');
    return aiManager.pastePdfFileToAi(pdfPath);
  });

  ipcMain.on('ai:start-pdf-drag', (event, pdfPath) => {
    if (!pdfPath || !fs.existsSync(pdfPath)) return;
    const icon = nativeImage.createFromDataURL(DRAG_ICON_DATA_URL);
    event.sender.startDrag({
      file: pdfPath,
      icon,
    });
  });

  // --- Config & Directory Pickers ---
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
  mainWindow = new BrowserWindow({
    width: 1520,
    height: 940,
    minWidth: 1024,
    minHeight: 640,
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
    aiManager.init();
  });

  mainWindow.on('close', () => {
    if (aiManager) {
      aiManager.destroy();
      aiManager = null;
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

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
