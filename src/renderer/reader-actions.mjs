import { pageLink } from '../shared/attachments.mjs';
import { displayedPaper } from './reading-session.mjs';

export function setupReaderActions({
  state,
  el,
  api: bridge,
  showToast,
  notes,
  annotations,
  isAiSendReadyForActivePaper,
  isNoteOperationReadyForActivePaper,
}) {
  /** @type {import('../../types/bridge.js').ScholarDockBridge} */
  const api = bridge;
  // ==================== TEXT SELECTION -> QUOTE / EXPLAIN / TRANSLATE / NOTE ====================
  function hideSelectionToolbar() {
    el.selectionToolbar.classList.add('hidden');
    state.pendingSelection = null;
  }

  function detectSlotFromNode(node) {
    let curr = node && (node.nodeType === 1 ? node : node.parentElement);
    while (curr && curr !== document.body) {
      if (curr.classList && curr.classList.contains('pdf-page-slot')) {
        return curr;
      }
      curr = curr.parentElement;
    }
    return null;
  }

  document.addEventListener('mouseup', (e) => {
    if (typeof e.button === 'number' && e.button !== 0) return;
    if (el.selectionToolbar.contains(e.target)) return;
    if (state.cropMode || e.altKey) return;
    setTimeout(() => {
      if (!displayedPaper(state)) {
        hideSelectionToolbar();
        return;
      }
      const sel = window.getSelection();
      const rawText = sel ? sel.toString().replace(/\s+\n/g, '\n').trim() : '';
      if (!rawText || rawText.length < 2) {
        hideSelectionToolbar();
        return;
      }
      const selectionInsidePdf = [sel.anchorNode, sel.focusNode].some(
        (node) => node && el.pdfPagesList.contains(node)
      );
      if (!selectionInsidePdf) {
        return;
      }
      const slot = detectSlotFromNode(sel.anchorNode) || detectSlotFromNode(sel.focusNode);
      if (!slot || slot.dataset.paperId !== state.activePaper.id) {
        hideSelectionToolbar();
        return;
      }
      const page = Number(slot.dataset.page) || state.currentPage;
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();

      state.pendingSelection = {
        text: rawText,
        page,
        paper: { ...state.activePaper },
        openSeq: state.paperOpenSeq,
      };
      el.selectionToolbar.classList.remove('hidden');

      const barRect = el.selectionToolbar.getBoundingClientRect();
      let left = rect.left + rect.width / 2 - barRect.width / 2;
      left = Math.max(12, Math.min(window.innerWidth - barRect.width - 12, left));
      let top = rect.top - barRect.height - 10;
      if (top < 54) top = rect.bottom + 10;

      el.selectionToolbar.style.left = `${Math.round(left)}px`;
      el.selectionToolbar.style.top = `${Math.round(top)}px`;
    }, 15);
  });

  el.pdfScrollContainer.addEventListener('scroll', () => {
    if (!el.selectionToolbar.classList.contains('hidden')) {
      hideSelectionToolbar();
    }
  });

  el.pdfScrollContainer.addEventListener('contextmenu', () => {
    if (!el.selectionToolbar.classList.contains('hidden')) {
      el.selectionToolbar.classList.add('hidden');
    }
  });

  el.selectionToolbar.addEventListener('mousedown', (e) => {
    e.preventDefault();
  });

  el.selectionToolbar.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn || !state.pendingSelection || !displayedPaper(state)) return;

    const action = btn.dataset.action;
    const { text, page, paper: originPaper, openSeq: originOpenSeq } = state.pendingSelection;

    if (action === 'annotate') {
      await annotations.createFromSelection('#ffd400', { openEditor: true });
      hideSelectionToolbar();
      window.getSelection()?.removeAllRanges();
      return;
    }

    hideSelectionToolbar();
    window.getSelection().removeAllRanges();

    if (
      !originPaper ||
      originPaper.id !== state.activePaper.id ||
      originOpenSeq !== state.paperOpenSeq
    ) {
      return;
    }

    if (action === 'note') {
      if (!isNoteOperationReadyForActivePaper()) {
        showToast('笔记目录正在切换或尚未就绪，请稍候重试');
        return;
      }
      const quoted = text
        .split(/\r?\n/)
        .map((l) => `> ${l}`)
        .join('\n');
      const block = `#### 📌 原文摘录 (${pageLink(page, originPaper.attachmentKey)})\n${quoted}\n`;
      try {
        const ok = await notes.appendToCurrent(originPaper, originOpenSeq, (options) =>
          api.appendNote(originPaper, block, options)
        );
        if (!ok) return;
        showToast(`📝 已摘录第 ${page} 页片段到底部 Markdown 笔记`);
      } catch (err) {
        showToast(`写入摘录失败: ${err.message || err}`);
      }
      return;
    }

    if (!isAiSendReadyForActivePaper()) {
      showToast('右侧目标对话页面正在切换或尚未就绪，请稍候重试');
      return;
    }

    try {
      const res = await api.sendQuoteToAi({
        paper: originPaper,
        page,
        selectedText: text,
        mode: action,
        expectedProvider: state.aiState.provider,
        expectedEpoch: state.aiState.paperContextEpoch,
      });
      if (res && res.confirmed) {
        showToast(
          action === 'quote'
            ? `💬 已将第 ${page} 页引用填入右侧输入框，输入你的问题按回车即可`
            : `✨ 已将第 ${page} 页学术提示词填入右侧 AI 输入框，按回车即可发送`
        );
      } else {
        showToast(`💬 已尝试向右侧输入框粘贴第 ${page} 页引用（请确认内容已填入后发送）`);
      }
    } catch (err) {
      showToast(`发送引用失败: ${err.message || err}`);
    }
  });

  for (const button of el.selectionToolbar.querySelectorAll('button[data-highlight-color]')) {
    button.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      await annotations.createFromSelection(button.dataset.highlightColor, { openEditor: false });
      hideSelectionToolbar();
      window.getSelection()?.removeAllRanges();
    });
  }
  el.btnSendFullPdf.addEventListener('click', async () => {
    const targetPaper = displayedPaper(state);
    if (!targetPaper || !targetPaper.pdfPath || !isAiSendReadyForActivePaper()) return;
    try {
      const res = await api.sendFullPdfToAi({
        pdfPath: targetPaper.pdfPath,
        paperId: targetPaper.id,
        expectedProvider: state.aiState.provider,
        expectedEpoch: state.aiState.paperContextEpoch,
      });
      if (res && res.confirmed) {
        showToast('📎 整篇 PDF 附件已在右侧 AI 输入框确认就绪！', 3400);
      } else {
        showToast(
          '📎 已尝试将整篇 PDF 粘贴至右侧 AI（若网页未直接挂载附件，可按住此按钮直接拖入右侧网页）',
          4000
        );
      }
    } catch (err) {
      showToast(`投喂 PDF 失败: ${err.message || err}`);
    }
  });

  el.btnSendFullPdf.addEventListener('dragstart', (e) => {
    e.preventDefault();
    state.nativePdfDragActive = true;
    const clearNativePdfDrag = () => {
      state.nativePdfDragActive = false;
    };
    window.addEventListener('dragend', clearNativePdfDrag, { once: true });
    setTimeout(clearNativePdfDrag, 3000);
    const target = displayedPaper(state);
    if (target && isAiSendReadyForActivePaper()) api.startPdfNativeDrag(target.pdfPath);
  });

  el.btnCopyPdfPath.addEventListener('click', async () => {
    if (state.activePaper && state.activePaper.pdfPath) {
      await api.copyFilePath(state.activePaper.pdfPath);
      showToast('已复制 PDF 路径，点击右侧网页上传按钮后可直接 Ctrl+V 打开');
    }
  });

  el.btnRevealPdf.addEventListener('click', () => {
    if (state.activePaper && state.activePaper.pdfPath) {
      api.revealFile(state.activePaper.pdfPath);
    }
  });

  return { hideSelectionToolbar };
}
