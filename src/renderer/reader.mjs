import {
  getDocument,
  GlobalWorkerOptions,
  TextLayer,
} from '../../node_modules/pdfjs-dist/build/pdf.min.mjs';

GlobalWorkerOptions.workerSrc = new URL(
  '../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

export function setupReader({
  state,
  api,
  el,
  showToast,
  notes,
  dispatchScreenshotForPaper,
  renderPaperList,
  updateSessionBindUi,
}) {
  // ==================== READING PROGRESS & CUSTOM ZOOM PERSISTENCE ====================
  function syncZoomSelectUi(scaleMode) {
    const modeStr = String(scaleMode || 'page-width');
    for (const opt of [...el.zoomSelect.querySelectorAll('option[data-custom-zoom="1"]')]) {
      opt.remove();
    }
    const hasPreset = [...el.zoomSelect.options].some((o) => o.value === modeStr);
    if (!hasPreset && modeStr !== 'page-width' && !Number.isNaN(Number(modeStr))) {
      const customOpt = document.createElement('option');
      customOpt.value = modeStr;
      customOpt.dataset.customZoom = '1';
      customOpt.textContent = `${Math.round(Number(modeStr) * 100)}%`;
      el.zoomSelect.appendChild(customOpt);
    }
    el.zoomSelect.value = modeStr;
  }

  function persistReadingProgress({
    paperId = state.activePaper && state.activePaper.id,
    page = state.currentPage,
    scale = state.scaleMode,
  } = {}) {
    if (!paperId || state.readyPdfPaperId !== paperId) {
      return state.pendingProgressPromise;
    }
    const normalizedPage = Math.max(1, Number(page) || 1);
    const normalizedScale = String(scale || 'page-width');

    const last = state.lastPersistedProgress;
    if (last.paperId === paperId && last.page === normalizedPage && last.scale === normalizedScale) {
      return state.pendingProgressPromise;
    }

    state.lastPersistedProgress = {
      paperId,
      page: normalizedPage,
      scale: normalizedScale,
    };

    state.bindings[paperId] = {
      ...(state.bindings[paperId] || {}),
      lastPage: normalizedPage,
      scale: normalizedScale,
    };

    state.pendingProgressPromise = state.pendingProgressPromise
      .catch(() => {})
      .then(() => api.updatePaperProgress(paperId, normalizedPage, normalizedScale));

    return state.pendingProgressPromise;
  }

  // ==================== PDF.JS READER, QUOTE & CROP ====================
  function isNoteOperationReadyForActivePaper() {
    return Boolean(
      state.activePaper &&
        !state.isSwitchingNotesDir &&
        !state.noteReloadError &&
        !el.noteEditor.disabled &&
        state.notePath
    );
  }

  function isAiSendReadyForActivePaper() {
    if (!state.activePaper || state.readyPdfPaperId !== state.activePaper.id) {
      return false;
    }
    if (state.isSwitchingNotesDir) {
      return false;
    }
    if (!state.aiState || !state.aiState.contextReady || state.aiState.boundSessionInvalid) {
      return false;
    }
    if (state.aiState.paperId && state.aiState.paperId !== state.activePaper.id) {
      return false;
    }
    return true;
  }

  function syncAiSendControlsEnabled() {
    const aiSendReady = isAiSendReadyForActivePaper();
    const noteReady = Boolean(
      isNoteOperationReadyForActivePaper() && state.readyPdfPaperId === state.activePaper.id
    );
    el.btnSendFullPdf.disabled = !aiSendReady;
    el.btnCropMode.disabled = !aiSendReady;
    if (!aiSendReady && state.cropMode) {
      setCropMode(false);
    }
    for (const btn of el.selectionToolbar.querySelectorAll('button[data-action]')) {
      if (btn.dataset.action === 'note') {
        btn.disabled = !noteReady;
      } else {
        btn.disabled = !aiSendReady;
      }
    }
  }

  function setReaderControlsEnabled(enabled) {
    el.btnPrevPage.disabled = !enabled;
    el.btnNextPage.disabled = !enabled;
    el.pageJumpInput.disabled = !enabled;
    el.btnZoomOut.disabled = !enabled;
    el.btnZoomIn.disabled = !enabled;
    el.zoomSelect.disabled = !enabled;
    syncAiSendControlsEnabled();
  }

  function clearPdfViewer() {
    state.pdfRenderGen += 1;
    state.readyPdfPaperId = null;

    if (state.pageObserver) {
      state.pageObserver.disconnect();
      state.pageObserver = null;
    }
    if (state.activePageObserver) {
      state.activePageObserver.disconnect();
      state.activePageObserver = null;
    }
    if (state.currentRenderState && state.currentRenderState.renderTasks) {
      for (const [, task] of state.currentRenderState.renderTasks.entries()) {
        try {
          task.cancel();
        } catch (_) {}
      }
      state.currentRenderState.renderTasks.clear();
    }
    state.currentRenderState = null;

    if (state.activeLoadingTask) {
      const taskToDestroy = state.activeLoadingTask;
      state.activeLoadingTask = null;
      try {
        taskToDestroy.destroy();
      } catch (_) {}
    }

    if (state.pdfDoc) {
      const docToDestroy = state.pdfDoc;
      state.pdfDoc = null;
      try {
        docToDestroy.destroy();
      } catch (_) {}
    }

    state.totalPages = 0;
    state.currentPage = 1;
    el.pdfPagesList.innerHTML = '';
    el.pageTotalLabel.textContent = '0';
    el.pageJumpInput.value = '1';
    setReaderControlsEnabled(false);
  }

  async function selectAndOpenPaper(paper) {
    if (!paper || !paper.id || state.isSwitchingNotesDir) return;
    const prevPaper = state.activePaper;
    const isSamePaper = Boolean(prevPaper && prevPaper.id === paper.id);
    const openReqId = ++state.paperOpenSeq;

    // Immediately reflect target paper selection and lock reader/send controls until ready
    state.noteReloadError = '';
    if (!isSamePaper) {
      state.notePath = '';
    }
    state.activePaper = paper;
    state.readyPdfPaperId = null;
    state.aiState = {
      ...state.aiState,
      contextReady: isSamePaper ? state.aiState.contextReady : false,
      boundSessionInvalid: isSamePaper ? state.aiState.boundSessionInvalid : false,
      paperId: paper.id,
    };
    renderPaperList();
    hideSelectionToolbar();
    clearPdfViewer();

    el.activePaperTitle.textContent = paper.title;
    el.activePaperTitle.title = paper.title;
    el.noteEditor.disabled = true;
    el.btnCaptureAiReply.disabled = true;

    // 1. Flush any uncommitted note edits on the previous paper BEFORE loading the new paper
    if (prevPaper && prevPaper.id) {
      await notes.flushPaperNoteDraft(prevPaper.id);
      if (openReqId !== state.paperOpenSeq) return;
    }

    try {
      const openingEpoch = state.notesDirEpoch;
      const existingDraft = state.noteDrafts.get(paper.id);
      const noteSession =
        existingDraft &&
        existingDraft.notesDirEpoch === state.notesDirEpoch &&
        existingDraft.conflictCopyPath
          ? {
              conflictCopyPath: existingDraft.conflictCopyPath,
              conflictCopyVersion: existingDraft.conflictCopyVersion,
            }
          : {};
      const openRes = await api.openPaper(paper, openReqId, noteSession);
      if (openReqId !== state.paperOpenSeq) return;

      state.bindings = openRes.allBindings || state.bindings;

      if (openingEpoch === state.notesDirEpoch) notes.showLoadedNote(paper, openRes.note);

      if (
        openRes.aiSwitch &&
        !openRes.aiSwitch.switched &&
        openRes.aiSwitch.mode &&
        openRes.aiSwitch.mode.endsWith('-ready')
      ) {
        state.aiState = {
          ...state.aiState,
          contextReady: true,
          paperId: paper.id,
        };
      }
      updateSessionBindUi();
      syncAiSendControlsEnabled();
      if (openRes.aiSwitch && openRes.aiSwitch.switched && openRes.aiSwitch.mode === 'bound') {
        showToast('🔗 右侧已自动切换到本文献上次绑定的专属 AI 会话');
      }

      // 3. Load PDF if available
      if (!paper.pdfPath || !paper.pdfExists) {
        el.emptyGuide.classList.remove('hidden');
        el.contextStrip.classList.add('hidden');
        showToast(
          '该 Zotero 条目暂无本地 PDF 附件（若使用坚果云链接模式，请在 ⚙ 设置中配置链接附件根目录）',
          4000
        );
        return;
      }

      el.emptyGuide.classList.add('hidden');
      el.contextStrip.classList.remove('hidden');
      el.contextStripText.textContent = `当前 PDF: ${paper.pdfPath}`;

      const savedScale = String((openRes.binding && openRes.binding.scale) || 'page-width');
      const savedPage = Math.max(1, Number((openRes.binding && openRes.binding.lastPage) || 1));

      state.scaleMode = savedScale;
      if (savedScale !== 'page-width' && !Number.isNaN(Number(savedScale))) {
        state.numericScale = Number(savedScale);
      }
      syncZoomSelectUi(savedScale);

      state.lastPersistedProgress = {
        paperId: paper.id,
        page: savedPage,
        scale: savedScale,
      };

      await loadPdfFromPath(paper, savedPage, openReqId);
    } catch (err) {
      if (openReqId !== state.paperOpenSeq) return;
      showToast(`打开文献失败: ${err.message || err}`);
    }
  }

  async function computeTargetScale(firstPage) {
    if (state.scaleMode !== 'page-width') {
      return state.numericScale || 1.25;
    }
    const baseVp = firstPage.getViewport({ scale: 1 });
    const containerWidth = Math.max(280, el.pdfScrollContainer.clientWidth - 44);
    const fit = containerWidth / baseVp.width;
    return Math.min(2.6, Math.max(0.6, fit));
  }

  async function loadPdfFromPath(paper, initialPage = 1, openReqId = state.paperOpenSeq) {
    const rawBytes = await api.readPdfBytes(paper.pdfPath);
    if (openReqId !== state.paperOpenSeq) return;

    const loadingTask = getDocument({ data: rawBytes });
    state.activeLoadingTask = loadingTask;

    let pdfDoc = null;
    try {
      pdfDoc = await loadingTask.promise;
    } catch (err) {
      if (state.activeLoadingTask === loadingTask) {
        state.activeLoadingTask = null;
      }
      if (openReqId !== state.paperOpenSeq) return;
      throw err;
    }

    if (state.activeLoadingTask === loadingTask) {
      state.activeLoadingTask = null;
    }

    if (openReqId !== state.paperOpenSeq) {
      try {
        await pdfDoc.destroy();
      } catch (_) {}
      return;
    }

    state.pdfDoc = pdfDoc;
    state.totalPages = pdfDoc.numPages;
    state.currentPage = Math.min(state.totalPages, Math.max(1, initialPage));

    el.pageTotalLabel.textContent = String(state.totalPages);
    el.pageJumpInput.max = String(state.totalPages);
    el.pageJumpInput.value = String(state.currentPage);

    const renderGen = ++state.pdfRenderGen;
    await buildPdfPageSlots(paper, openReqId, renderGen);
    if (openReqId !== state.paperOpenSeq || renderGen !== state.pdfRenderGen) return;

    const initialSlot = el.pdfPagesList.querySelector(
      `.pdf-page-slot[data-page="${state.currentPage}"]`
    );
    if (initialSlot) {
      await renderSinglePdfPage(state.currentPage, initialSlot, state.currentRenderState);
      if (openReqId !== state.paperOpenSeq || renderGen !== state.pdfRenderGen) return;
    }

    // Enable reader & AI send actions ONLY after title, PDF body, page count, and target paper match
    state.readyPdfPaperId = paper.id;
    setReaderControlsEnabled(true);

    if (state.currentPage > 1) {
      scrollToPage(state.currentPage, false, { persist: false });
    } else {
      el.pdfScrollContainer.scrollTop = 0;
    }
    el.pdfScrollContainer.scrollLeft = 0;
  }

  async function buildPdfPageSlots(
    paper = state.activePaper,
    openReqId = state.paperOpenSeq,
    renderGen = state.pdfRenderGen
  ) {
    const doc = state.pdfDoc;
    if (!doc || !paper) return;

    const firstPage = await doc.getPage(1);
    if (openReqId !== state.paperOpenSeq || renderGen !== state.pdfRenderGen || state.pdfDoc !== doc) {
      return;
    }

    const targetScale = await computeTargetScale(firstPage);
    if (openReqId !== state.paperOpenSeq || renderGen !== state.pdfRenderGen || state.pdfDoc !== doc) {
      return;
    }

    state.numericScale = targetScale;
    const defaultVp = firstPage.getViewport({ scale: targetScale });

    el.pdfPagesList.innerHTML = '';
    const genState = {
      paperId: paper.id,
      openReqId,
      renderGen,
      doc,
      scale: targetScale,
      renderedPages: new Set(),
      renderingPages: new Map(),
      renderTasks: new Map(),
    };
    state.currentRenderState = genState;

    for (let pageNum = 1; pageNum <= state.totalPages; pageNum++) {
      const slot = document.createElement('div');
      slot.className = 'pdf-page-slot';
      slot.dataset.page = String(pageNum);
      slot.dataset.paperId = paper.id;
      slot.dataset.openSeq = String(openReqId);
      slot.dataset.renderGen = String(renderGen);
      slot.style.width = `${Math.floor(defaultVp.width)}px`;
      slot.style.height = `${Math.floor(defaultVp.height)}px`;
      slot.style.setProperty('--scale-factor', String(defaultVp.scale));

      const badge = document.createElement('span');
      badge.className = 'pdf-page-badge';
      badge.textContent = `P.${pageNum}`;
      slot.appendChild(badge);

      attachRegionCropListeners(slot, pageNum, paper, openReqId);
      el.pdfPagesList.appendChild(slot);
    }

    state.pageObserver = new IntersectionObserver(
      (entries) => {
        if (openReqId !== state.paperOpenSeq || renderGen !== state.pdfRenderGen) {
          return;
        }
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const p = Number(entry.target.dataset.page);
            renderSinglePdfPage(p, entry.target, genState);
          }
        }
      },
      {
        root: el.pdfScrollContainer,
        rootMargin: '900px 0px',
        threshold: 0.01,
      }
    );

    state.activePageObserver = new IntersectionObserver(
      (entries) => {
        if (openReqId !== state.paperOpenSeq || renderGen !== state.pdfRenderGen) {
          return;
        }
        let bestPage = null;
        let bestRatio = 0;
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio > bestRatio) {
            bestRatio = entry.intersectionRatio;
            bestPage = Number(entry.target.dataset.page);
          }
        }
        if (bestPage) {
          state.currentPage = bestPage;
          el.pageJumpInput.value = String(bestPage);
          persistReadingProgress({
            paperId: paper.id,
            page: bestPage,
            scale: state.scaleMode,
          });
        }
      },
      {
        root: el.pdfScrollContainer,
        threshold: [0.25, 0.5, 0.75],
      }
    );

    for (const slot of el.pdfPagesList.querySelectorAll('.pdf-page-slot')) {
      state.pageObserver.observe(slot);
      state.activePageObserver.observe(slot);
    }
  }

  function isRenderGenAlive(genState) {
    return Boolean(
      genState &&
        state.currentRenderState === genState &&
        state.paperOpenSeq === genState.openReqId &&
        state.pdfRenderGen === genState.renderGen &&
        state.pdfDoc === genState.doc
    );
  }

  async function renderSinglePdfPage(pageNum, slotEl, genState = state.currentRenderState) {
    if (!isRenderGenAlive(genState)) return null;
    if (genState.renderedPages.has(pageNum)) return null;
    if (genState.renderingPages.has(pageNum)) {
      return genState.renderingPages.get(pageNum);
    }

    const job = (async () => {
      const page = await genState.doc.getPage(pageNum);
      if (!isRenderGenAlive(genState)) return;

      const scale = genState.scale || 1.25;
      const viewport = page.getViewport({ scale });
      const dpr = window.devicePixelRatio || 1;

      slotEl.style.width = `${Math.floor(viewport.width)}px`;
      slotEl.style.height = `${Math.floor(viewport.height)}px`;
      slotEl.style.setProperty('--scale-factor', String(viewport.scale));

      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = `${Math.floor(viewport.width)}px`;
      canvas.style.height = `${Math.floor(viewport.height)}px`;
      canvas.dataset.dpr = String(dpr);

      const ctx = canvas.getContext('2d', { alpha: false });
      const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null;
      const renderTask = page.render({ canvasContext: ctx, transform, viewport });
      genState.renderTasks.set(pageNum, renderTask);

      await renderTask.promise;
      genState.renderTasks.delete(pageNum);
      if (!isRenderGenAlive(genState)) return;

      slotEl.insertBefore(canvas, slotEl.firstChild);

      const textContent = await page.getTextContent();
      if (!isRenderGenAlive(genState)) return;

      const textLayerDiv = document.createElement('div');
      textLayerDiv.className = 'textLayer';
      slotEl.appendChild(textLayerDiv);

      const textLayer = new TextLayer({
        textContentSource: textContent,
        container: textLayerDiv,
        viewport,
      });
      await textLayer.render();
      if (!isRenderGenAlive(genState)) return;

      genState.renderedPages.add(pageNum);
      genState.renderingPages.delete(pageNum);
    })().catch((err) => {
      genState.renderTasks.delete(pageNum);
      genState.renderingPages.delete(pageNum);
      if (err && err.name === 'RenderingCancelledException') return;
      if (!isRenderGenAlive(genState)) return;
      console.error('Render PDF page failed:', pageNum, err);
    });

    genState.renderingPages.set(pageNum, job);
    return job;
  }

  async function rerenderAllPdfPages() {
    if (!state.pdfDoc || !state.activePaper) return;
    const keepPage = state.currentPage;
    const openReqId = state.paperOpenSeq;

    if (state.pageObserver) {
      state.pageObserver.disconnect();
      state.pageObserver = null;
    }
    if (state.activePageObserver) {
      state.activePageObserver.disconnect();
      state.activePageObserver = null;
    }
    if (state.currentRenderState && state.currentRenderState.renderTasks) {
      for (const [, task] of state.currentRenderState.renderTasks.entries()) {
        try {
          task.cancel();
        } catch (_) {}
      }
      state.currentRenderState.renderTasks.clear();
    }

    const renderGen = ++state.pdfRenderGen;
    await buildPdfPageSlots(state.activePaper, openReqId, renderGen);
    if (openReqId !== state.paperOpenSeq || renderGen !== state.pdfRenderGen) return;

    scrollToPage(keepPage, false, { persist: false });
  }

  function scrollToPage(pageNum, smooth = true, { persist = true } = {}) {
    if (!state.pdfDoc) return;
    const clamped = Math.min(state.totalPages, Math.max(1, Number(pageNum) || 1));
    const slot = el.pdfPagesList.querySelector(`.pdf-page-slot[data-page="${clamped}"]`);
    if (slot) {
      renderSinglePdfPage(clamped, slot, state.currentRenderState);
      slot.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
      state.currentPage = clamped;
      el.pageJumpInput.value = String(clamped);
      if (persist && state.activePaper) {
        persistReadingProgress({
          paperId: state.activePaper.id,
          page: clamped,
          scale: state.scaleMode,
        });
      }
    }
  }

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

  el.pdfScrollContainer.addEventListener('mouseup', (e) => {
    if (state.cropMode || e.altKey) return;
    setTimeout(() => {
      if (!state.activePaper || state.readyPdfPaperId !== state.activePaper.id) {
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

  el.selectionToolbar.addEventListener('mousedown', (e) => {
    e.preventDefault();
  });

  el.selectionToolbar.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn || !state.pendingSelection || !state.activePaper) return;

    const action = btn.dataset.action;
    const { text, page, paper: originPaper, openSeq: originOpenSeq } = state.pendingSelection;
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
      const block = `#### 📌 原文摘录 ([P.${page}](#page=${page}))\n${quoted}\n`;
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

  // ==================== REGION SCREENSHOT CROP -> PASTE PNG TO AI ====================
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

  function attachRegionCropListeners(slotEl, pageNum, slotPaper, slotOpenSeq) {
    slotEl.addEventListener('mousedown', async (e) => {
      if (e.button !== 0 || (!state.cropMode && !e.altKey)) return;
      if (
        state.isSwitchingNotesDir ||
        !state.activePaper ||
        state.activePaper.id !== slotPaper.id ||
        state.paperOpenSeq !== slotOpenSeq ||
        state.readyPdfPaperId !== slotPaper.id ||
        !isAiSendReadyForActivePaper()
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();

      await renderSinglePdfPage(pageNum, slotEl, state.currentRenderState);
      if (state.paperOpenSeq !== slotOpenSeq) return;
      const canvas = slotEl.querySelector('canvas');
      if (!canvas) return;

      const slotRect = slotEl.getBoundingClientRect();
      const startX = Math.max(0, Math.min(slotRect.width, e.clientX - slotRect.left));
      const startY = Math.max(0, Math.min(slotRect.height, e.clientY - slotRect.top));

      const box = document.createElement('div');
      box.className = 'crop-rect-overlay';
      box.style.left = `${startX}px`;
      box.style.top = `${startY}px`;
      box.style.width = '0px';
      box.style.height = '0px';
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
        box.style.left = `${rect.x}px`;
        box.style.top = `${rect.y}px`;
        box.style.width = `${rect.w}px`;
        box.style.height = `${rect.h}px`;
      };

      const onUp = async () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        box.remove();
        setCropMode(false);

        if (rect.w < 12 || rect.h < 12) return;
        if (
          state.paperOpenSeq !== slotOpenSeq ||
          !state.activePaper ||
          state.activePaper.id !== slotPaper.id
        ) {
          return;
        }

        const dpr = Number(canvas.dataset.dpr || window.devicePixelRatio || 1);
        const sx = Math.round(rect.x * dpr);
        const sy = Math.round(rect.y * dpr);
        const sw = Math.min(canvas.width - sx, Math.round(rect.w * dpr));
        const sh = Math.min(canvas.height - sy, Math.round(rect.h * dpr));
        if (sw <= 0 || sh <= 0) return;

        const off = document.createElement('canvas');
        off.width = sw;
        off.height = sh;
        const offCtx = off.getContext('2d');
        offCtx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
        const dataUrl = off.toDataURL('image/png');

        await dispatchScreenshotForPaper({
          originPaper: { ...slotPaper },
          originOpenSeq: slotOpenSeq,
          pageNum,
          dataUrl,
          alsoSaveToNote: el.chkSaveCropNote.checked,
        });
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  }

  // ==================== TOOLBAR BUTTONS & FULL-PDF CONTEXT BRIDGE ====================
  el.btnPrevPage.addEventListener('click', () =>
    scrollToPage(state.currentPage - 1, true, { persist: true })
  );
  el.btnNextPage.addEventListener('click', () =>
    scrollToPage(state.currentPage + 1, true, { persist: true })
  );
  el.pageJumpInput.addEventListener('change', () =>
    scrollToPage(Number(el.pageJumpInput.value), true, { persist: true })
  );

  el.zoomSelect.addEventListener('change', async () => {
    const val = el.zoomSelect.value;
    state.scaleMode = val;
    if (val !== 'page-width') {
      state.numericScale = Number(val);
    }
    syncZoomSelectUi(val);
    persistReadingProgress({ scale: state.scaleMode });
    await rerenderAllPdfPages();
  });

  el.btnZoomIn.addEventListener('click', async () => {
    state.numericScale = Math.min(3.0, Math.round((state.numericScale + 0.2) * 100) / 100);
    state.scaleMode = String(state.numericScale);
    syncZoomSelectUi(state.scaleMode);
    persistReadingProgress({ scale: state.scaleMode });
    await rerenderAllPdfPages();
  });

  el.btnZoomOut.addEventListener('click', async () => {
    state.numericScale = Math.max(0.5, Math.round((state.numericScale - 0.2) * 100) / 100);
    state.scaleMode = String(state.numericScale);
    syncZoomSelectUi(state.scaleMode);
    persistReadingProgress({ scale: state.scaleMode });
    await rerenderAllPdfPages();
  });

  el.btnCropMode.addEventListener('click', () => setCropMode(!state.cropMode));

  el.btnSendFullPdf.addEventListener('click', async () => {
    const targetPaper = state.activePaper;
    if (!targetPaper || !targetPaper.pdfPath || !isAiSendReadyForActivePaper()) return;
    try {
      const res = await api.sendFullPdfToAi({
        pdfPath: targetPaper.pdfPath,
        paperId: targetPaper.id,
        expectedProvider: state.aiState.provider,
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
    if (state.activePaper && state.activePaper.pdfPath && isAiSendReadyForActivePaper()) {
      api.startPdfNativeDrag(state.activePaper.pdfPath);
    }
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

  return {
    selectAndOpenPaper,
    rerenderAllPdfPages,
    hideSelectionToolbar,
    scrollToPage,
    setCropMode,
    syncAiSendControlsEnabled,
    isNoteOperationReadyForActivePaper,
  };
}
