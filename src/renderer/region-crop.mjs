export function setupRegionCrop({
  state,
  el,
  showToast,
  pdfEngine,
  dispatchScreenshotForPaper,
  hideSelectionToolbar,
  isAiSendReadyForActivePaper,
}) {
  function setCropMode(active) {
    state.cropMode = Boolean(active);
    el.btnCropMode.classList.toggle('active', state.cropMode);
    el.pdfScrollContainer.classList.toggle('crop-cursor', state.cropMode);
    if (state.cropMode) {
      hideSelectionToolbar();
      showToast('✂️ 请在 PDF 页面上拖拽框选公式、图表或段落（按 Esc 取消）');
    }
  }

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.cropMode) {
      setCropMode(false);
    }
  });

  function attachRegionCropListeners(slotEl, pageNum, slotPaperId) {
    if (slotEl.dataset.cropBound === '1' && slotEl.__scholarDockCropBound) return;
    slotEl.dataset.cropBound = '1';
    slotEl.__scholarDockCropBound = true;
    slotEl.addEventListener('mousedown', async (e) => {
      if (e.button !== 0 || (!state.cropMode && !e.altKey)) return;
      if (
        state.isSwitchingNotesDir ||
        !state.activePaper ||
        state.activePaper.id !== slotPaperId ||
        state.readyPdfPaperId !== slotPaperId ||
        !isAiSendReadyForActivePaper()
      )
        return;
      e.preventDefault();
      e.stopPropagation();

      const tab = state.currentRenderState;
      if (!tab || state.pdfDoc !== tab.pdfDoc) return;
      try {
        await pdfEngine.renderPage(tab, pageNum);
      } catch (error) {
        if (state.currentRenderState === tab) showToast('截图页面渲染失败。' + error.message);
        return;
      }
      if (state.currentRenderState !== tab || state.activePaper?.id !== slotPaperId) return;
      const canvas = slotEl.querySelector('canvas');
      if (!canvas) return;

      const slotRect = slotEl.getBoundingClientRect();
      const canvasRect = canvas.getBoundingClientRect();
      const startX = Math.max(0, Math.min(slotRect.width, e.clientX - slotRect.left));
      const startY = Math.max(0, Math.min(slotRect.height, e.clientY - slotRect.top));
      const box = document.createElement('div');
      box.className = 'crop-rect-overlay';
      box.style.left = startX + 'px';
      box.style.top = startY + 'px';
      slotEl.appendChild(box);
      let rect = { x: startX, y: startY, w: 0, h: 0 };

      const onMove = (ev) => {
        const curX = Math.max(0, Math.min(slotRect.width, ev.clientX - slotRect.left));
        const curY = Math.max(0, Math.min(slotRect.height, ev.clientY - slotRect.top));
        rect = {
          x: Math.min(startX, curX),
          y: Math.min(startY, curY),
          w: Math.abs(curX - startX),
          h: Math.abs(curY - startY),
        };
        box.style.left = rect.x + 'px';
        box.style.top = rect.y + 'px';
        box.style.width = rect.w + 'px';
        box.style.height = rect.h + 'px';
      };

      const onUp = async () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        box.remove();
        setCropMode(false);
        if (rect.w < 12 || rect.h < 12) return;
        if (state.currentRenderState !== tab || state.activePaper?.id !== slotPaperId) return;

        // The CSS page can be scaled independently of the backing canvas by
        // PDF.js. Convert from CSS pixels to canvas pixels using both axes.
        const scaleX = canvas.width / Math.max(1, canvasRect.width);
        const scaleY = canvas.height / Math.max(1, canvasRect.height);
        const cropX = rect.x + slotRect.left - canvasRect.left;
        const cropY = rect.y + slotRect.top - canvasRect.top;
        const sx = Math.max(0, Math.round(cropX * scaleX));
        const sy = Math.max(0, Math.round(cropY * scaleY));
        const sw = Math.min(canvas.width - sx, Math.max(1, Math.round(rect.w * scaleX)));
        const sh = Math.min(canvas.height - sy, Math.max(1, Math.round(rect.h * scaleY)));
        if (sw <= 0 || sh <= 0) return;

        const off = document.createElement('canvas');
        off.width = sw;
        off.height = sh;
        const offCtx = off.getContext('2d');
        offCtx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
        const dataUrl = off.toDataURL('image/png');
        await dispatchScreenshotForPaper({
          originPaper: { ...state.activePaper },
          originOpenSeq: state.paperOpenSeq,
          pageNum,
          dataUrl,
          alsoSaveToNote: el.chkSaveCropNote.checked,
        });
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  }

  return { setCropMode, attachRegionCropListeners };
}
