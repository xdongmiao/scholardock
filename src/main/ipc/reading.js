'use strict';
const fs = require('node:fs');
const { readNoteImage, requirePdf } = require('../local-files');
const { webLink } = require('../window-policy');
const { getProviderSpec } = require('../ai/providers');
const { getCanonicalPaperId, toCanonicalPaper, readingBinding } = require('../paper-variants');

function registerReading(ipcMain, { getStore, getAi, sh, clip, onBeforeReadPdf, storeScreenshot }) {
  let latestOpenSeq = 0;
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
    const note = await curStore.loadOrInitNote(canonicalPaper, {
      conflictCopyPath: payload && payload.conflictCopyPath,
      conflictCopyVersion: payload && payload.conflictCopyVersion,
    });
    const canonicalBinding = curStore.getBinding(canonicalId);
    const { binding, legacyPosition } = readingBinding(
      paper,
      canonicalBinding,
      curStore.findBinding(paper.id)
    );
    const aiSwitch =
      curAi && openSeq === latestOpenSeq
        ? curAi.setActivePaper(canonicalId)
        : { switched: false, stale: true };

    return {
      note,
      binding,
      legacyPosition,
      aiSwitch,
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
    const providerName =
      getProviderSpec(curAi?.activeProvider, curAi?.providers)?.name || curAi?.activeProvider || 'AI';
    const { pageLink } = await import('../../shared/attachments.mjs');
    const ts = new Date().toLocaleString('zh-CN', { hour12: false });
    const pageAnchor = page ? ' · ' + pageLink(page, paper.attachmentKey) : '';
    const block = `### 🤖 ${providerName} 解析${pageAnchor} (${ts})\n\n${clipText}\n`;
    return getStore().appendToNote(toCanonicalPaper(paper), block, options || {});
  });

  ipcMain.handle('note:save-screenshot-only', (_event, payload) => storeScreenshot(payload));
}
module.exports = { registerReading };
