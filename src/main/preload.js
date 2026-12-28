'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

/** @type {import('../../types/bridge').ScholarDockBridge} */
const scholarDock = {
  bootstrap: () => ipcRenderer.invoke('app:bootstrap'),
  notifyCloseFlushDone: (result) => ipcRenderer.send('app:close-flush-done', result),
  refreshLibrary: () => ipcRenderer.invoke('library:refresh'),
  importPdfs: (opts) => ipcRenderer.invoke('library:import-pdfs', opts),
  removeLocalItem: (paperId) => ipcRenderer.invoke('library:remove-local', paperId),
  updateLocalMeta: (paperId, patch) =>
    ipcRenderer.invoke('library:update-local-meta', { paperId, patch }),
  upsertAnnotation: (payload) => ipcRenderer.invoke('annotations:upsert', payload),
  deleteAnnotation: (id) => ipcRenderer.invoke('annotations:delete', id),
  sendAnnotationToAi: (payload) => ipcRenderer.invoke('ai:send-annotation', payload),

  getPathForDroppedFile: (file) => {
    if (webUtils && typeof webUtils.getPathForFile === 'function') {
      return webUtils.getPathForFile(file);
    }
    return file && file.path ? file.path : '';
  },

  readNoteImage: (src) => ipcRenderer.invoke('note:read-image', src),
  openNoteLink: (url) => ipcRenderer.invoke('note:open-link', url),
  readPdfBytes: (pdfPath) => ipcRenderer.invoke('pdf:read-bytes', pdfPath),
  openPaper: (paper, openSeq, options = {}) =>
    ipcRenderer.invoke('paper:open', { paper, openSeq, ...options }),
  reloadPaperNote: (paper) => ipcRenderer.invoke('paper:reload-note', paper),
  updatePaperProgress: (paperId, lastPage, scale) =>
    ipcRenderer.invoke('paper:update-progress', { paperId, lastPage, scale }),
  revealFile: (filePath) => ipcRenderer.invoke('paper:reveal-file', filePath),
  copyFilePath: (filePath) => ipcRenderer.invoke('paper:copy-path', filePath),

  saveNote: (paper, content, options) => ipcRenderer.invoke('note:save', { paper, content, options }),
  appendNote: (paper, markdownBlock, options) =>
    ipcRenderer.invoke('note:append', { paper, markdownBlock, options }),
  captureClipboardToNote: (paper, page, options) =>
    ipcRenderer.invoke('note:capture-clipboard', { paper, page, options }),
  saveScreenshotToNoteOnly: (payload) => ipcRenderer.invoke('note:save-screenshot-only', payload),

  setAiBounds: (rect) => ipcRenderer.invoke('ai:set-bounds', rect),
  setAiVisible: (visible) => ipcRenderer.invoke('ai:set-visible', visible),
  switchAiProvider: (provider) => ipcRenderer.invoke('ai:switch-provider', provider),
  navigateAi: (actionOrUrl) => ipcRenderer.invoke('ai:navigate', actionOrUrl),
  openAiExternal: () => ipcRenderer.invoke('ai:open-external'),
  bindCurrentAiUrl: (paperIdOrPayload) =>
    ipcRenderer.invoke(
      'ai:bind-current-url',
      typeof paperIdOrPayload === 'string' ? { paperId: paperIdOrPayload } : paperIdOrPayload
    ),
  unbindAiUrl: (paperIdOrPayload) =>
    ipcRenderer.invoke(
      'ai:unbind-url',
      typeof paperIdOrPayload === 'string' ? { paperId: paperIdOrPayload } : paperIdOrPayload
    ),
  retryBoundAiUrl: (paperIdOrPayload) =>
    ipcRenderer.invoke(
      'ai:retry-bound-url',
      typeof paperIdOrPayload === 'string' ? { paperId: paperIdOrPayload } : paperIdOrPayload || {}
    ),

  sendQuoteToAi: (payload) => ipcRenderer.invoke('ai:send-quote', payload),
  sendScreenshotToAi: (payload) => ipcRenderer.invoke('ai:send-screenshot', payload),
  sendFullPdfToAi: (payload) =>
    ipcRenderer.invoke('ai:send-full-pdf', typeof payload === 'string' ? { pdfPath: payload } : payload),
  startPdfNativeDrag: (pdfPath) => ipcRenderer.send('ai:start-pdf-drag', pdfPath),

  changeNotesDir: (opts) => ipcRenderer.invoke('config:change-notes-dir', opts),
  updateConfig: (patch) => ipcRenderer.invoke('config:update', patch),
  pickDirectory: (opts) => ipcRenderer.invoke('config:pick-dir', opts),

  onAiStateChanged: (callback) => {
    /** @type {(event: Electron.IpcRendererEvent, state: Parameters<typeof callback>[0])=>void} */
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('ai:state-changed', listener);
    return () => ipcRenderer.removeListener('ai:state-changed', listener);
  },

  onFlushBeforeClose: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('app:flush-before-close', listener);
    return () => ipcRenderer.removeListener('app:flush-before-close', listener);
  },
};

/** @typedef {typeof scholarDock} ScholarDockBridge */
contextBridge.exposeInMainWorld('scholarDock', scholarDock);
