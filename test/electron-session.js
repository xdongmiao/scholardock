'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
async function exercise(root, electron) {
  const { BrowserWindow } = electron;
  const moduleAt = (name) => require(path.resolve('src/main', name));
  const { StorageService } = moduleAt('storage-service');
  const { registerIpcHandlers } = moduleAt('main');
  const { protectMainWindow } = moduleAt('window-policy');
  const { classifyAndSortPdfAttachments } = moduleAt('zotero/metadata');
  const store = new StorageService({
    userDataDir: path.join(root, 'store'),
    backgroundAnnotations: true,
    defaultZoteroInfo: { dataDir: path.join(root, 'no-real-library') },
  });
  const checks = [];
  const check = (name, ok, details) => checks.push({ name, ok, details });
  const source = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  async function fixture(attachmentKey, title) {
    const pdfPath = path.join(root, attachmentKey + '.pdf');
    const html = [1, 2, 3]
      .map((page) => '<div style="break-before:page">' + attachmentKey + ' page ' + page + '</div>')
      .join('');
    await source.loadURL('data:text/html,' + encodeURIComponent(html));
    fs.writeFileSync(pdfPath, await source.webContents.printToPDF({ pageSize: 'A4' }));
    return { attachmentKey, title, pdfPath, exists: true };
  }
  const zh = await fixture('ZH1', 'Chinese Translation');
  const orig = await fixture('ORIG1', 'Original PDF');
  const article = {
    id: 'zotero:1:DEMO',
    key: 'DEMO',
    libraryID: 1,
    title: 'Demo',
    source: 'zotero',
    pdfPath: zh.pdfPath,
    attachments: classifyAndSortPdfAttachments([zh]),
  };
  store.localLibrary.items = [article];
  const deliveries = [];
  const ai = {
    activeProvider: 'gemini',
    views: new Map(),
    getCurrentUrl: () => '',
    setVisible() {},
    setBounds() {},
    setActivePaper() {
      return { switched: false, mode: 'stub-ready' };
    },
    pastePdfFileToAi(file) {
      deliveries.push(path.basename(file));
      return { confirmed: true };
    },
  };
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    show: false,
    webPreferences: {
      preload: path.resolve('src/main/preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  source.destroy();
  protectMainWindow(win);
  let pauseRead = false,
    resumed,
    reached;
  const blocked = new Promise((resolve) => {
    reached = resolve;
  });
  const gate = new Promise((resolve) => {
    resumed = resolve;
  });
  registerIpcHandlers({
    getStorage: () => store,
    getAiManager: () => ai,
    getMainWindow: () => win,
    onBeforeReadPdf: async () => {
      if (pauseRead) {
        reached();
        await gate;
      }
    },
  });
  const js = (code) => win.webContents.executeJavaScript(code);
  async function readView() {
    const state = window.__scholarDockDebug.getState();
    const page = state.currentPage;
    const pdfPage = state.pdfDoc && (await state.pdfDoc.getPage(page));
    const content = pdfPage && (await pdfPage.getTextContent());
    return {
      key: state.activePaper?.attachmentKey ?? null,
      viewer: state.pdfViewerEngine.activeTab?.paper.attachmentKey ?? null,
      tabCount: state.openPaperTabs.length,
      page,
      ready: state.readyPdfPaperId,
      text: content
        ? content.items
            .map((item) => item.str)
            .join('')
            .trim()
        : null,
      canSend: !document.getElementById('btn-send-full-pdf').disabled,
    };
  }
  const snapshot = () => js(`(${readView.toString()})()`);
  const close = () => js('window.s.activePaper ? d.closePaperTab(s.activePaper.id) : undefined');
  const open = 'window.__scholarDockOpenPaperVariant(s.localLibrary.items[0])';
  try {
    await win.loadFile(path.resolve('src/renderer/index.html'));
    await js(`new Promise(resolve=>{
      const poll=()=>window.__scholarDockReady?resolve(true):setTimeout(poll,25);
      poll();
    })`);
    await js('window.d=window.__scholarDockDebug; window.s=d.getState();void 0');
    await js(open);
    const before = await snapshot();
    if (!before.text?.includes('ZH1') || !before.canSend) throw new Error('译版或模拟发送按钮未就绪');
    win.webContents.send('ai:state-changed', {
      provider: 'gemini',
      url: 'https://gemini.google.com/app',
      contextReady: false,
      paperId: 'zotero:1:DEMO',
      paperContextEpoch: 1,
    });
    const offlineToolbar = await js(`(() => ({
      sendPdfDisabled: document.getElementById('btn-send-full-pdf').disabled,
      quoteDisabled: document.querySelector('#selection-toolbar button[data-action="quote"]').disabled,
      noteDisabled: document.querySelector('#selection-toolbar button[data-action="note"]').disabled,
      annotateDisabled: document.querySelector('#selection-toolbar button[data-action="annotate"]').disabled,
      highlightDisabled: document.querySelector('#selection-toolbar button[data-highlight-color]').disabled,
    }))()`);
    check(
      'AI 未就绪时禁用投喂与提问，但保留本地批注、高亮与摘录笔记可用',
      offlineToolbar.sendPdfDisabled &&
        offlineToolbar.quoteDisabled &&
        !offlineToolbar.noteDisabled &&
        !offlineToolbar.annotateDisabled &&
        !offlineToolbar.highlightDisabled,
      offlineToolbar
    );
    win.webContents.send('ai:state-changed', {
      provider: 'gemini',
      url: 'https://gemini.google.com/app',
      contextReady: true,
      paperId: 'zotero:1:DEMO',
      paperContextEpoch: 1,
    });
    await js('d.scrollToPage(3, false, {persist:true})');
    for (let i = 0; i < 100; i++) {
      if (Object.values(store.getAllBindings()).some((b) => b.lastPage === 3)) break;
      await wait(25);
    }
    const progress = await snapshot();
    if (progress.page !== 3) throw new Error('未成功设置译版第 3 页');
    article.attachments = classifyAndSortPdfAttachments([zh, orig]);
    article.pdfPath = orig.pdfPath;
    await js('d.refreshLibrary()');
    const after = await snapshot();
    await js("document.getElementById('btn-send-full-pdf').click()");
    for (let i = 0; i < 40 && after.canSend && !deliveries.length; i++) await wait(25);
    const sent = deliveries[0] || null;
    const coherent = after.viewer === after.key && !!after.text?.includes(after.key);
    const sentCorrectly = !sent || (coherent && sent === after.viewer + '.pdf');
    check(
      '刷新后，启用投喂时显示的 PDF、活动附件和交给 AI 的文件一致',
      (!after.canSend || coherent) && sentCorrectly,
      { before: progress, after, sent }
    );
    await close();
    await js(open);
    const reopened = await snapshot();
    if (reopened.viewer !== 'ORIG1' || !reopened.text?.includes('ORIG1')) {
      throw new Error('未能独立打开新原版');
    }
    check('新原版从第 1 页开始，不继承译版第 3 页', reopened.page === 1, reopened);
    const pathBefore = await js('s.notePath');
    const linked = await js(`(async()=>{
      const ed=document.getElementById('note-editor');
      ed.value+='\\n\\n[译版页码](#page=2&att=ZH1)\\n';
      ed.dispatchEvent(new Event('input'));
      await d.flushAllDirtyNoteDrafts();
      document.getElementById('btn-toggle-note-preview').click();
      const link=document.querySelector('#note-preview a[href*="att="]');
      if(!link) return false;
      link.click();
      return true;
    })()`);
    for (let i = 0; linked && i < 150; i++) {
      if (await js("s.activePaper?.attachmentKey==='ZH1' && s.readyPdfPaperId && s.currentPage===2"))
        break;
      await wait(25);
    }
    const jumped = await snapshot();
    check(
      '共享笔记中的附件锚点回到译版指定页，笔记文件保持不变',
      linked && jumped.viewer === 'ZH1' && jumped.page === 2 && (await js('s.notePath')) === pathBefore,
      jumped
    );
    await js('Promise.all(s.openPaperTabs.map(t=>t.paper.id).map(id=>d.closePaperTab(id)))');
    pauseRead = true;
    await js('window.pendingOpen=' + open + '; void 0');
    await blocked;
    await close();
    const closed = await snapshot();
    if (closed.tabCount !== 0) throw new Error('未能关闭最后一个标签');
    resumed();
    await js(
      'window.openSettled=false; window.pendingOpen.then(()=>window.openSettled=true,()=>window.openSettled=true); void 0'
    );
    // 检测迟到的读取是否重新挂载页面。等待请求结算，或等到出现不一致的观察值。
    for (let i = 0; i < 120; i++) {
      if (await js('window.openSettled || !!s.pdfDoc || !!s.pdfViewerEngine.activeTab')) break;
      await wait(25);
    }
    const late = await snapshot();
    const settled = await js('window.openSettled');
    if (!settled && !late.viewer && !late.text) throw new Error('读取未结算，无法判断是否已取消');
    check(
      '关闭最后一个加载中的标签后，迟到结果不重新挂载 PDF',
      late.tabCount === 0 && !late.viewer && !late.text && !late.ready,
      { closed, late }
    );
    return checks;
  } finally {
    resumed();
    win.destroy();
    await store.close();
  }
}

{
  const electron = require('electron');
  const { app } = electron;
  const root = process.argv[2];
  app.setPath('userData', root);
  app.setPath('sessionData', root);
  const finish = (data) => {
    fs.writeFileSync(path.join(root, 'report.json'), JSON.stringify(data));
    app.exit(data.error ? 2 : 0);
  };
  const timer = setTimeout(() => finish({ error: '检查超时' }), 35000);
  app
    .whenReady()
    .then(() => exercise(root, electron))
    .then(
      (checks) => {
        clearTimeout(timer);
        finish({ checks });
      },
      (error) => {
        clearTimeout(timer);
        finish({ error: error.stack || String(error) });
      }
    );
}
