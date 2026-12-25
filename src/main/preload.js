'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('scholarDock', {
  bootstrap: () => ipcRenderer.invoke('app:bootstrap'),
  refreshLibrary: () => ipcRenderer.invoke('library:refresh'),
  importPdfs: (opts) => ipcRenderer.invoke('library:import-pdfs', opts),
  removeLocalItem: (paperId) => ipcRenderer.invoke('library:remove-local', paperId),
  updateLocalMeta: (paperId, patch) => ipcRenderer.invoke('library:update-local-meta', { paperId, patch }),

  getPathForDroppedFile: (file) => {
    if (webUtils && typeof webUtils.getPathForFile === 'function') {
      return webUtils.getPathForFile(file);
    }
    return file && file.path ? file.path : '';
  },

  readPdfBytes: (pdfPath) => ipcRenderer.invoke('pdf:read-bytes', pdfPath),
  openPaper: (paper) => ipcRenderer.invoke('paper:open', paper),
  updatePaperProgress: (paperId, lastPage, scale) =>
    ipcRenderer.invoke('paper:update-progress', { paperId, lastPage, scale }),
  revealFile: (filePath) => ipcRenderer.invoke('paper:reveal-file', filePath),
  copyFilePath: (filePath) => ipcRenderer.invoke('paper:copy-path', filePath),

  saveNote: (paper, content) => ipcRenderer.invoke('note:save', { paper, content }),
  appendNote: (paper, markdownBlock) => ipcRenderer.invoke('note:append', { paper, markdownBlock }),
  captureClipboardToNote: (paper, page) => ipcRenderer.invoke('note:capture-clipboard', { paper, page }),

  setAiBounds: (rect) => ipcRenderer.invoke('ai:set-bounds', rect),
  setAiVisible: (visible) => ipcRenderer.invoke('ai:set-visible', visible),
  switchAiProvider: (provider) => ipcRenderer.invoke('ai:switch-provider', provider),
  navigateAi: (actionOrUrl) => ipcRenderer.invoke('ai:navigate', actionOrUrl),
  openAiExternal: () => ipcRenderer.invoke('ai:open-external'),
  bindCurrentAiUrl: (paperId) => ipcRenderer.invoke('ai:bind-current-url', { paperId }),
  unbindAiUrl: (paperId) => ipcRenderer.invoke('ai:unbind-url', { paperId }),

  sendQuoteToAi: (payload) => ipcRenderer.invoke('ai:send-quote', payload),
  sendScreenshotToAi: (payload) => ipcRenderer.invoke('ai:send-screenshot', payload),
  sendFullPdfToAi: (pdfPath) => ipcRenderer.invoke('ai:send-full-pdf', { pdfPath }),
  startPdfNativeDrag: (pdfPath) => ipcRenderer.send('ai:start-pdf-drag', pdfPath),

  updateConfig: (patch) => ipcRenderer.invoke('config:update', patch),
  pickDirectory: (opts) => ipcRenderer.invoke('config:pick-dir', opts),

  onAiStateChanged: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('ai:state-changed', listener);
    return () => ipcRenderer.removeListener('ai:state-changed', listener);
  },
});
