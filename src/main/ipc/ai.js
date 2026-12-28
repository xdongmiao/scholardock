'use strict';
const { getCanonicalPaperId } = require('../paper-variants');
const { requirePdf } = require('../local-files');
const { webLink } = require('../window-policy');
const { getPdfDragIcon } = require('../ai/drag-icon');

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

function registerAi(ipcMain, { getAi, sh, storeScreenshot }) {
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

  ipcMain.handle(
    'ai:send-quote',
    async (_event, { paper, page, selectedText, mode, expectedProvider, expectedEpoch }) => {
      const curAi = getAi();
      if (!curAi) throw new Error('AI 视图尚未就绪');
      const formatted = buildQuotePrompt({ paper, page, selectedText, mode });
      return curAi.pasteTextToAi(formatted, {
        expectedPaperId: getCanonicalPaperId(paper),
        expectedProvider,
        expectedEpoch,
      });
    }
  );

  ipcMain.handle('ai:send-screenshot', async (_event, payload) => {
    const { paper, page, dataUrl, alsoSaveToNote, caption, expectedProvider, expectedEpoch } = payload;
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
        expectedEpoch,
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

  ipcMain.handle(
    'ai:send-full-pdf',
    async (_event, { pdfPath, paperId, expectedProvider, expectedEpoch }) => {
      const curAi = getAi();
      if (!curAi) throw new Error('AI 视图尚未就绪');
      return curAi.pastePdfFileToAi(requirePdf(pdfPath), {
        expectedPaperId: getCanonicalPaperId(paperId),
        expectedProvider,
        expectedEpoch,
      });
    }
  );

  ipcMain.handle('ai:send-annotation', async (_event, payload = {}) => {
    const curAi = getAi();
    if (!curAi) throw new Error('AI 视图尚未就绪');
    const prompt = await buildAnnotationPrompt(payload);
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
}
async function buildAnnotationPrompt(payload = {}) {
  const { pageLink } = await import('../../shared/attachments.mjs');
  const page = Number(payload.page) || 1;
  const variant = payload.attachmentVariant === 'zh' ? ' · 中译版' : '';
  const quote = String(payload.text || '').trim();
  const comment = String(payload.comment || '').trim();
  const contextSnippet = String(payload.contextSnippet || '').trim();
  const tags = Array.isArray(payload.tags) && payload.tags.length ? `\n#${payload.tags.join(' #')}` : '';
  const anchor = pageLink(page, payload.attachmentKey || null);
  return payload.mode === 'knowledge-card'
    ? `请将下面的 PDF 批注整理为一张可独立复用的 Markdown 知识卡片。\n\n【核心命题/机制】\n【关键设计或指标】\n【我的批注延伸】\n【来源锚点 ${anchor}】\n\n论文：${payload.paperTitle || '当前文献'}（第 ${page} 页${variant}）\n高亮原文：${quote}\n所在页上下文片段：${contextSnippet}\n我的批注：${comment}${tags}`
    : `请结合第 ${page} 页${variant} 的高亮原文回答我的批注或疑问。\n论文：${payload.paperTitle || '当前文献'}\n高亮原文：${quote}\n我的批注：${comment}\n上下文：${contextSnippet}`;
}

module.exports = { registerAi, buildQuotePrompt, buildAnnotationPrompt };
