import { setupReaderActions } from './reader-actions.mjs';
import { createReadingSession, displayedPaper } from './reading-session.mjs';
import { PDF_CMAP_URL, PDF_STANDARD_FONT_URL, pdfjsLib } from './pdfjs-init.mjs';
import { createPdfViewerEngine } from './pdf-viewer-engine.mjs';
import { getCanonicalPaperId, getPaperVariants, resolvePaperVariant } from './paper-variants.mjs';
import { setupReaderNavigation } from './reader-navigation.mjs';
import { setupRegionCrop } from './region-crop.mjs';
import { createReadingProgress } from './reading-progress.mjs';

const { getDocument } = pdfjsLib;

export function setupReader({
  state,
  api,
  el,
  showToast,
  notes,
  dispatchScreenshotForPaper,
  updateSessionBindUi,
  annotations,
  setViewMode,
  renderTopTabs,
  clampLayout,
  syncAiBounds,
}) {
  const session = createReadingSession(state);
  const progress = createReadingProgress({ state, api, showToast });
  const { flush: flushPendingProgress, schedule: persistReadingProgress } = progress;
  const {
    clearNavigationPanels,
    updateNavActivePage,
    renderOutline,
    renderThumbnails,
    filterOutlineTree,
    setReaderNavView,
  } = setupReaderNavigation({ state, el, scrollToPage, annotations });
  const pdfEngine = createPdfViewerEngine({
    state,
    el,
    attachRegionCropListeners: (slot, pageNum, paperId) =>
      attachRegionCropListeners(slot, pageNum, paperId),
    onActivePage: (page, tab) => {
      if (!tab || state.activePaper?.id !== tab.paper.id || state.pdfDoc !== tab.pdfDoc) return;
      state.currentPage = Math.max(1, Number(page) || 1);
      if (el.pageJumpInput) el.pageJumpInput.value = String(state.currentPage);
      updateNavActivePage(state.currentPage);
      persistReadingProgress({
        paperId: tab.paper.id,
        page: state.currentPage,
        scale: state.scaleMode,
      });
    },
  });
  state.pdfViewerEngine = pdfEngine;
  const { hideSelectionToolbar } = setupReaderActions({
    state,
    el,
    api,
    showToast,
    notes,
    annotations,
    isAiSendReadyForActivePaper,
    isNoteOperationReadyForActivePaper,
  });
  const { setCropMode, attachRegionCropListeners } = setupRegionCrop({
    state,
    el,
    showToast,
    pdfEngine,
    dispatchScreenshotForPaper,
    hideSelectionToolbar,
    isAiSendReadyForActivePaper,
  });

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
    if (!displayedPaper(state)) {
      return false;
    }
    if (state.isSwitchingNotesDir) {
      return false;
    }
    if (!state.aiState || !state.aiState.contextReady || state.aiState.boundSessionInvalid) {
      return false;
    }
    if (state.aiState.paperId && state.aiState.paperId !== getCanonicalPaperId(state.activePaper)) {
      return false;
    }
    return true;
  }

  function syncAiSendControlsEnabled() {
    const aiSendReady = isAiSendReadyForActivePaper();
    const pdfReady = Boolean(displayedPaper(state) && !state.isSwitchingNotesDir);
    const noteReady = Boolean(isNoteOperationReadyForActivePaper() && pdfReady);
    el.btnSendFullPdf.disabled = !aiSendReady;
    el.btnCropMode.disabled = !aiSendReady;
    if (!aiSendReady && state.cropMode) {
      setCropMode(false);
    }
    for (const btn of el.selectionToolbar.querySelectorAll('button[data-action]')) {
      if (btn.dataset.action === 'note') {
        btn.disabled = !noteReady;
      } else if (btn.dataset.action === 'annotate') {
        btn.disabled = !pdfReady;
      } else {
        btn.disabled = !aiSendReady;
      }
    }
    for (const btn of el.selectionToolbar.querySelectorAll('button[data-highlight-color]')) {
      btn.disabled = !pdfReady;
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

  function renderPaperVariantsBar(paper) {
    if (!el.paperVariantsBar) return;
    el.paperVariantsBar.replaceChildren();
    const variants = paper ? getPaperVariants(paper) : [];
    if (variants.length <= 1) {
      el.paperVariantsBar.classList.add('hidden');
      return;
    }
    el.paperVariantsBar.classList.remove('hidden');
    for (const v of variants) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'paper-variant-btn' + (paper && paper.id === v.id ? ' active' : '');
      const icon = v.attachmentVariant === 'zh' ? '🀄 ' : '📄 ';
      btn.textContent = icon + (v.attachmentLabel || '原版');
      btn.title = v.pdfPath || v.attachmentLabel || '';
      btn.disabled = !v.pdfExists;
      btn.addEventListener('click', () => {
        if (displayedPaper(state)?.id === v.id) return;
        selectAndOpenPaper(v);
      });
      el.paperVariantsBar.appendChild(btn);
    }
  }

  function clearPdfViewer({ destroyAll = false, loadingText = '' } = {}) {
    el.btnLegacyPosition.classList.add('hidden');
    el.btnLegacyPosition.onclick = null;
    el.contextStrip.classList.add('hidden');
    renderPaperVariantsBar(null);
    clearNavigationPanels({ loadingText });
    state.readyPdfPaperId = null;

    if (destroyAll) void pdfEngine.destroyAll();
    else {
      const active = pdfEngine.activeTab;
      if (active && !active.ready) void pdfEngine.destroyTab(active.paper.id, active);
      else pdfEngine.deactivateActive();
    }
    state.currentRenderState = null;

    if (state.activeLoadingTask) {
      const taskToDestroy = state.activeLoadingTask;
      state.activeLoadingTask = null;
      try {
        void taskToDestroy.destroy();
      } catch (_) {}
    }

    state.pdfDoc = null;

    state.totalPages = 0;
    state.currentPage = 1;
    el.pdfPagesList.replaceChildren();
    el.pdfScrollContainer.classList.remove('pdf-loaded');
    el.pageTotalLabel.textContent = '0';
    el.pageJumpInput.value = '1';
    setReaderControlsEnabled(false);
  }

  function updatePaperHeader(paper) {
    el.activePaperTitle.textContent =
      paper.attachmentLabel && paper.attachments?.length > 1
        ? paper.title + ' [' + paper.attachmentLabel + ']'
        : paper.title;
    el.activePaperTitle.title = paper.title;
    renderPaperVariantsBar(paper);
  }

  function refreshOpenPapers(papers, previousIds) {
    const invalid = session.refresh(papers, previousIds);
    if (invalid) {
      hideSelectionToolbar();
      clearPdfViewer();
      el.contextStrip.classList.add('hidden');
      el.emptyGuide.classList.remove('hidden');
      void pdfEngine.destroyTab(state.activePaper.id);
      showToast('当前附件已变更或移除，请重新打开文献。');
    }
    if (state.activePaper) updatePaperHeader(state.activePaper);
    renderTopTabs();
    syncAiSendControlsEnabled();
  }

  async function closePaperTab(paperId) {
    const original = state.openPaperTabs.find((tab) => tab.paper.id === paperId);
    if (!original || state.isSwitchingNotesDir) return;
    try {
      await annotations.flushPendingSaves();
      await flushPendingProgress();
      const result = await notes.flushPaperNoteDraft(paperId);
      if (!result.ok || !state.openPaperTabs.includes(original)) return;
    } catch (error) {
      showToast('保存失败，已保留标签页。' + error.message);
      return;
    }
    const closed = session.remove(paperId);
    if (!closed) return;
    if (closed.active) {
      state.notePath = '';
      clearPdfViewer();
      hideSelectionToolbar();
      el.noteEditor.disabled = el.btnCaptureAiReply.disabled = true;
    }
    progress.forget(paperId);
    const disposed = pdfEngine.destroyTab(paperId);
    if (!closed.active) renderTopTabs();
    else if (closed.next) await selectAndOpenPaper(closed.next);
    else setViewMode('workspace');
    await disposed;
  }

  async function selectAndOpenPaper(rawPaper) {
    const paper = resolvePaperVariant(rawPaper);
    if (!paper || !paper.id || state.isSwitchingNotesDir) return;
    const { previous: prevPaper, sequence: openReqId } = session.activate(paper);
    setViewMode('reader');
    const isSamePaper = Boolean(prevPaper && prevPaper.id === paper.id);
    const isSameCanonicalPaper = Boolean(
      prevPaper && getCanonicalPaperId(prevPaper) === getCanonicalPaperId(paper)
    );

    // Immediately reflect target paper selection and lock reader/send controls until ready
    state.noteReloadError = '';
    if (!isSamePaper) {
      state.notePath = '';
    }
    state.aiState = {
      ...state.aiState,
      contextReady: isSameCanonicalPaper ? state.aiState.contextReady : false,
      boundSessionInvalid: isSameCanonicalPaper ? state.aiState.boundSessionInvalid : false,
      paperId: getCanonicalPaperId(paper),
    };
    if (!isSameCanonicalPaper && state.readerNavView !== 'annotations' && el.outlineSearchInput) {
      el.outlineSearchInput.value = '';
    }
    hideSelectionToolbar();
    clearPdfViewer({ loadingText: paper.pdfExists ? '正在加载文献目录...' : '' });
    annotations.renderPanel();

    updatePaperHeader(paper);
    el.noteEditor.disabled = true;
    el.btnCaptureAiReply.disabled = true;

    try {
      await flushPendingProgress();
    } catch (error) {
      showToast('阅读进度尚未保存，稍后会重试。' + error.message);
    }
    if (openReqId !== state.paperOpenSeq) return;
    // 1. Flush any uncommitted note edits on the previous paper BEFORE loading the new paper
    if (prevPaper && prevPaper.id) {
      await notes.flushPaperNoteDraft(prevPaper.id);
      if (openReqId !== state.paperOpenSeq) return;
    }

    try {
      const openingEpoch = state.notesDirEpoch;
      const existingDraft = state.noteDrafts.get(getCanonicalPaperId(paper));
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
          paperId: getCanonicalPaperId(paper),
        };
      }
      updateSessionBindUi();
      syncAiSendControlsEnabled();
      if (openRes.aiSwitch && openRes.aiSwitch.switched && openRes.aiSwitch.mode === 'bound') {
        showToast('🔗 右侧已自动切换到本文献上次绑定的专属 AI 会话');
      }

      // 3. Load PDF if available
      if (!paper.pdfPath || !paper.pdfExists) {
        clearNavigationPanels({ loadingText: '当前条目暂无本地 PDF 附件' });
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

      const progressOverride = progress.get(paper.id);
      const savedScale = String(
        progressOverride?.scale || (openRes.binding && openRes.binding.scale) || 'page-width'
      );
      const savedPage = Math.max(
        1,
        Number(progressOverride?.page || (openRes.binding && openRes.binding.lastPage) || 1)
      );

      state.scaleMode = savedScale;
      if (savedScale !== 'page-width' && !Number.isNaN(Number(savedScale))) {
        state.numericScale = Number(savedScale);
      }
      syncZoomSelectUi(savedScale);

      progress.remember(paper.id, savedPage, savedScale);

      await loadPdfFromPath(paper, savedPage, openReqId);
      if (openReqId === state.paperOpenSeq && openRes.legacyPosition && displayedPaper(state)) {
        offerLegacyPosition(paper, openRes.legacyPosition);
      }
    } catch (err) {
      if (openReqId !== state.paperOpenSeq) return;
      showToast(`打开文献失败: ${err.message || err}`);
    }
  }

  function offerLegacyPosition(paper, { page, scale }) {
    if (page > state.totalPages) return;
    const button = el.btnLegacyPosition;
    button.textContent = '恢复旧版位置 · 第 ' + page + ' 页';
    button.classList.remove('hidden');
    button.onclick = async () => {
      if (displayedPaper(state)?.id !== paper.id) return;
      button.classList.add('hidden');
      state.scaleMode = String(scale);
      syncZoomSelectUi(state.scaleMode);
      pdfEngine.setScale(state.currentRenderState, state.scaleMode);
      scrollToPage(page, false, { persist: true });
      try {
        await flushPendingProgress();
      } catch (error) {
        showToast(error.message);
      }
    };
  }

  async function loadPdfFromPath(paper, initialPage = 1, openReqId = state.paperOpenSeq) {
    const cached = pdfEngine.hasReady(paper.id, paper.pdfPath);
    if (cached) {
      const tab = pdfEngine.getSession(paper.id);
      tab.paper = { ...paper };
      pdfEngine.activate(tab, { countCacheHit: true });
      state.pdfDoc = tab.pdfDoc;
      state.currentRenderState = tab;
      state.totalPages = tab.pdfDoc.numPages;
      state.currentPage = Math.min(state.totalPages, Math.max(1, Number(tab.savedPage) || initialPage));
      state.scaleMode = tab.savedScaleMode || state.scaleMode || 'page-width';
      state.numericScale = tab.pdfViewer.currentScale;
      el.pageTotalLabel.textContent = String(state.totalPages);
      el.pageJumpInput.max = String(state.totalPages);
      el.pageJumpInput.value = String(state.currentPage);
      syncZoomSelectUi(state.scaleMode);
      el.emptyGuide.classList.add('hidden');
      el.contextStrip.classList.remove('hidden');
      state.readyPdfPaperId = paper.id;
      setReaderControlsEnabled(true);
      void renderOutline(tab);
      annotations.renderAll();
      annotations.renderPanel();
      if (state.readerNavView === 'thumbnails') renderThumbnails(tab);
      if (state.currentPage !== tab.savedPage) {
        scrollToPage(state.currentPage, false, { persist: false });
      }
      return tab;
    }

    const rawBytes = await api.readPdfBytes(paper.pdfPath);
    if (openReqId !== state.paperOpenSeq) return;

    const loadingTask = getDocument({
      data: rawBytes,
      cMapUrl: PDF_CMAP_URL,
      cMapPacked: true,
      standardFontDataUrl: PDF_STANDARD_FONT_URL,
    });
    state.activeLoadingTask = loadingTask;

    let pdfDoc;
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

    let outlineStartedForTab = false;
    const tab = await pdfEngine.openLoaded(paper, pdfDoc, openReqId, {
      initialPage,
      scaleMode: state.scaleMode || 'page-width',
      onPagesReady: (readyTab) => {
        if (openReqId !== state.paperOpenSeq) return;
        state.pdfDoc = readyTab.pdfDoc;
        state.currentRenderState = readyTab;
        state.totalPages = readyTab.pdfDoc.numPages;
        state.currentPage = readyTab.savedPage;
        state.numericScale = readyTab.pdfViewer.currentScale || state.numericScale;
        el.pageTotalLabel.textContent = String(state.totalPages);
        el.pageJumpInput.max = String(state.totalPages);
        el.pageJumpInput.value = String(state.currentPage);
        setReaderControlsEnabled(true);
        outlineStartedForTab = true;
        void renderOutline(readyTab);
        if (state.readerNavView === 'thumbnails') renderThumbnails(readyTab);
      },
    });
    if (!tab) return;
    if (openReqId !== state.paperOpenSeq || tab.destroyed) {
      await pdfEngine.destroyTab(paper.id, tab);
      return;
    }
    state.pdfDoc = tab.pdfDoc;
    state.currentRenderState = tab;
    state.totalPages = tab.pdfDoc.numPages;
    state.currentPage = tab.savedPage;
    state.numericScale = tab.pdfViewer.currentScale;

    el.pageTotalLabel.textContent = String(state.totalPages);
    el.pageJumpInput.max = String(state.totalPages);
    el.pageJumpInput.value = String(state.currentPage);

    // Enable reader & AI send actions ONLY after title, PDF body, page count, and target paper match
    state.readyPdfPaperId = paper.id;
    setReaderControlsEnabled(true);
    if (!outlineStartedForTab) {
      void renderOutline(tab);
      if (state.readerNavView === 'thumbnails') renderThumbnails(tab);
    }
    annotations.renderAll();
    annotations.renderPanel();
  }

  async function openNotePage({ page, key }) {
    const paper = state.activePaper;
    if (!paper || state.isSwitchingNotesDir) return;
    const target = key ? getPaperVariants(paper).find((p) => p.attachmentKey === key) : paper;
    if (!target?.pdfExists) {
      showToast('找不到摘录对应的 PDF 附件，请检查文献库。');
      return;
    }
    if (displayedPaper(state)?.id !== target.id) {
      const opening = selectAndOpenPaper(target);
      const expected = state.paperOpenSeq;
      await opening;
      if (expected !== state.paperOpenSeq || displayedPaper(state)?.id !== target.id) return;
    }
    if (page > state.totalPages) {
      showToast('该页码超出当前 PDF 的范围。');
      return;
    }
    scrollToPage(page, true, { persist: true });
    showToast('📖 已跳转到 PDF 第 ' + page + ' 页');
  }

  async function rerenderAllPdfPages() {
    if (!state.pdfDoc || !state.activePaper || !state.currentRenderState) return;
    const keepPage = state.currentPage;
    pdfEngine.setScale(state.currentRenderState, state.scaleMode);
    state.numericScale = state.currentRenderState.pdfViewer.currentScale;
    scrollToPage(keepPage, false, { persist: false });
  }

  function scrollToPage(pageNum, _smooth = false, { persist = true } = {}) {
    const tab = state.currentRenderState;
    if (!state.pdfDoc || !tab?.pdfViewer) return;
    const clamped = Math.min(state.totalPages, Math.max(1, Number(pageNum) || 1));
    const pageView = tab.pdfViewer.getPageView(clamped - 1);
    const slot = pageView?.div;
    if (slot) {
      tab.savedPage = clamped;
      tab.programmaticScrollUntil = performance.now() + 100;
      tab.fastScrolling = false;
      pdfEngine.setPage(tab, clamped);
      el.pdfScrollContainer.scrollTop = Math.max(0, slot.offsetTop - 16);
      tab.pdfViewer.update();
      state.currentPage = clamped;
      updateNavActivePage(clamped);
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

  function toggleReaderNav(force) {
    state.readerNavOpen = typeof force === 'boolean' ? force : !state.readerNavOpen;
    document.body.classList.toggle('reader-nav-collapsed', !state.readerNavOpen);
    el.btnToggleNav.classList.toggle('active', state.readerNavOpen);
    el.btnToggleNav.setAttribute('aria-pressed', String(state.readerNavOpen));
    clampLayout();
    requestAnimationFrame(() => syncAiBounds());
    document.documentElement.style.setProperty(
      '--reader-nav-width',
      (state.readerNavOpen
        ? Number(state.desiredReaderNavWidth) || Number(state.config.readerNavWidth) || 240
        : 0) + 'px'
    );
    const readerNavWidth =
      Number(state.desiredReaderNavWidth) || Number(state.config.readerNavWidth) || 240;
    state.desiredReaderNavWidth = readerNavWidth;
    api.updateConfig({ readerNavOpen: state.readerNavOpen, readerNavWidth });
    syncAiSendControlsEnabled();
    if (state.pdfDoc && state.scaleMode === 'page-width') rerenderAllPdfPages();
  }

  // ==================== TOOLBAR BUTTONS & FULL-PDF CONTEXT BRIDGE ====================
  el.btnPrevPage.addEventListener('click', () =>
    scrollToPage(state.currentPage - 1, false, { persist: true })
  );
  el.btnNextPage.addEventListener('click', () =>
    scrollToPage(state.currentPage + 1, false, { persist: true })
  );
  el.pageJumpInput.addEventListener('change', () =>
    scrollToPage(Number(el.pageJumpInput.value), false, { persist: true })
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

  function resolveCurrentNumericScale() {
    const live = Number(state.currentRenderState?.pdfViewer?.currentScale);
    if (state.scaleMode === 'page-width' && Number.isFinite(live) && live > 0) return live;
    const stored = Number(state.numericScale);
    if (Number.isFinite(stored) && stored > 0) return stored;
    return Number.isFinite(live) && live > 0 ? live : 1.0;
  }

  function adjustZoom(delta) {
    const next = Math.round((resolveCurrentNumericScale() + delta) * 100) / 100;
    state.numericScale = Math.min(3, Math.max(0.5, next));
    state.scaleMode = String(state.numericScale);
    syncZoomSelectUi(state.scaleMode);
    persistReadingProgress({ scale: state.scaleMode });
    return rerenderAllPdfPages();
  }
  el.btnZoomIn.addEventListener('click', () => adjustZoom(0.2));
  el.btnZoomOut.addEventListener('click', () => adjustZoom(-0.2));

  el.btnCropMode.addEventListener('click', () => setCropMode(!state.cropMode));
  el.btnNavOutline.addEventListener('click', () => setReaderNavView('outline'));
  el.btnNavThumbnails.addEventListener('click', () => setReaderNavView('thumbnails'));
  el.btnNavAnnotations?.addEventListener('click', () => setReaderNavView('annotations'));
  el.outlineSearchInput.addEventListener('input', () => {
    if (state.readerNavView === 'annotations') annotations.filterPanel(el.outlineSearchInput.value);
    else filterOutlineTree(el.outlineSearchInput.value);
  });
  el.btnToggleNav.addEventListener('click', () => toggleReaderNav());
  el.btnCollapseNav?.addEventListener('click', () => toggleReaderNav(false));
  window.addEventListener('keydown', (event) => {
    if (event.ctrlKey && event.key.toLowerCase() === 'b' && !event.altKey) {
      event.preventDefault();
      toggleReaderNav();
    }
    if (
      event.ctrlKey &&
      event.shiftKey &&
      event.key.toLowerCase() === 's' &&
      !event.altKey &&
      state.viewMode === 'reader'
    ) {
      event.preventDefault();
      toggleReaderNav();
    }
  });

  return {
    selectAndOpenPaper,
    openNotePage,
    rerenderAllPdfPages,
    hideSelectionToolbar,
    clearPdfViewer,
    closePaperTab,
    refreshOpenPapers,
    getPdfRenderStats: () => pdfEngine.getStats(),
    toggleReaderNav,
    flushPendingProgress,
    scrollToPage,
    setCropMode,
    syncAiSendControlsEnabled,
    isNoteOperationReadyForActivePaper,
  };
}
