import { PDF_CMAP_URL, PDF_STANDARD_FONT_URL, pdfjsLib } from './pdfjs-init.mjs';
import { createPdfViewerEngine } from './pdf-viewer-engine.mjs';
import { getCanonicalPaperId, getPaperVariants } from './paper-variants.mjs';

const { getDocument } = pdfjsLib;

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
  let outlineNodeCache = [];
  let thumbnailNodeCache = [];
  let lastActiveOutlineNode = null;
  let lastActiveThumbnailNode = null;
  const explicitProgressByPaper = new Map();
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

  let progressTimer = null;
  let pendingProgress = null;
  let progressWritePromise = Promise.resolve();

  function flushPendingProgress() {
    if (progressTimer) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
    if (!pendingProgress) return progressWritePromise;
    const pending = pendingProgress;
    pendingProgress = null;
    progressWritePromise = progressWritePromise
      .catch(() => {})
      .then(() => api.updatePaperProgress(pending.paperId, pending.page, pending.scale));
    state.pendingProgressPromise = progressWritePromise;
    return progressWritePromise;
  }

  function persistReadingProgress({
    paperId = state.activePaper && state.activePaper.id,
    page,
    scale = state.scaleMode,
  } = {}) {
    if (!paperId || state.readyPdfPaperId !== paperId) {
      return state.pendingProgressPromise;
    }
    const effectivePage = page == null ? (explicitProgressByPaper.get(paperId)?.page ?? state.currentPage) : page;
    const normalizedPage = Math.max(1, Number(effectivePage) || 1);
    const normalizedScale = String(scale || 'page-width');
    const last = state.lastPersistedProgress;
    if (
      last.paperId === paperId &&
      last.page === normalizedPage &&
      last.scale === normalizedScale &&
      !pendingProgress
    ) {
      return state.pendingProgressPromise;
    }

    state.lastPersistedProgress = {
      paperId,
      page: normalizedPage,
      scale: normalizedScale,
    };
    explicitProgressByPaper.set(paperId, { page: normalizedPage, scale: normalizedScale });
    state.bindings[paperId] = {
      ...(state.bindings[paperId] || {}),
      lastPage: normalizedPage,
      scale: normalizedScale,
    };
    pendingProgress = { paperId, page: normalizedPage, scale: normalizedScale };
    if (progressTimer) clearTimeout(progressTimer);
    progressTimer = setTimeout(() => {
      progressTimer = null;
      void flushPendingProgress();
    }, 350);
    state.pendingProgressPromise = progressWritePromise;
    return progressWritePromise;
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
    if (state.aiState.paperId && state.aiState.paperId !== getCanonicalPaperId(state.activePaper)) {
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
        if (paper && paper.id === v.id) return;
        const opener = window.__scholarDockOpenPaperVariant || selectAndOpenPaper;
        opener(v);
      });
      el.paperVariantsBar.appendChild(btn);
    }
  }

  function clearNavigationPanels({ loadingText = '' } = {}) {
    outlineNodeCache = [];
    thumbnailNodeCache = [];
    lastActiveOutlineNode = null;
    lastActiveThumbnailNode = null;
    if (el.readerOutlinePanel) {
      el.readerOutlinePanel.replaceChildren();
      if (loadingText) {
        const placeholder = document.createElement('div');
        placeholder.className = 'outline-empty';
        placeholder.textContent = loadingText;
        el.readerOutlinePanel.appendChild(placeholder);
      }
    }
    if (el.readerThumbnailsPanel) {
      el.readerThumbnailsPanel.replaceChildren();
    }
  }

  function clearPdfViewer({ destroyAll = false, loadingText = '' } = {}) {
    renderPaperVariantsBar(null);
    clearNavigationPanels({ loadingText });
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
    if (destroyAll) void pdfEngine.destroyAll();
    else pdfEngine.deactivateActive();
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

  async function selectAndOpenPaper(paper) {
    if (!paper || !paper.id || state.isSwitchingNotesDir) return;
    if (!state.activePaper || state.activePaper.id !== paper.id) {
      clearNavigationPanels({ loadingText: paper.pdfExists ? '正在加载文献目录...' : '' });
    }
    const explicitProgress = state.activePaper ? explicitProgressByPaper.get(state.activePaper.id) : null;
    if (explicitProgress && state.activePaper && state.readyPdfPaperId === state.activePaper.id) {
      pendingProgress = { paperId: state.activePaper.id, page: explicitProgress.page, scale: state.lastPersistedProgress.scale || state.scaleMode };
      state.lastPersistedProgress = { ...pendingProgress };
    }
    await flushPendingProgress();
    if (window.__scholarDockSetViewMode) {
      window.__scholarDockSetViewMode('reader');
    } else {
      state.viewMode = 'reader';
      document.body.classList.remove('workspace-mode');
      document.body.classList.add('reader-mode');
      document.body.classList.toggle('reader-nav-collapsed', !state.readerNavOpen);
      document.documentElement.style.setProperty('--reader-nav-width', (state.readerNavOpen ? (Number(state.desiredReaderNavWidth) || Number(state.config.readerNavWidth) || 240) : 0) + 'px');
      api.setAiVisible(true);
    }
    const prevPaper = state.activePaper;
    const isSamePaper = Boolean(prevPaper && prevPaper.id === paper.id);
    const isSameCanonicalPaper = Boolean(prevPaper && getCanonicalPaperId(prevPaper) === getCanonicalPaperId(paper));
    const openReqId = ++state.paperOpenSeq;

    // Immediately reflect target paper selection and lock reader/send controls until ready
    state.noteReloadError = '';
    if (!isSamePaper) {
      state.notePath = '';
    }
    state.activePaper = paper;
    if (Array.isArray(state.openPaperTabs) && !state.openPaperTabs.some((tab) => tab.paper.id === paper.id)) {
      state.openPaperTabs.push({ paper: { ...paper } });
    }
    window.__scholarDockRenderTopTabs?.();
    state.readyPdfPaperId = null;
    state.aiState = {
      ...state.aiState,
      contextReady: isSameCanonicalPaper ? state.aiState.contextReady : false,
      boundSessionInvalid: isSameCanonicalPaper ? state.aiState.boundSessionInvalid : false,
      paperId: getCanonicalPaperId(paper),
    };
    if (!isSameCanonicalPaper && state.readerNavView !== 'annotations' && el.outlineSearchInput) {
      el.outlineSearchInput.value = '';
    }
    renderPaperList();
    hideSelectionToolbar();
    clearPdfViewer({ loadingText: paper.pdfExists ? '正在加载文献目录...' : '' });
    window.__scholarDockAnnotations?.renderPanel();

    el.activePaperTitle.textContent = paper.attachmentLabel && (paper.attachments?.length || 0) > 1 ? `${paper.title} [${paper.attachmentLabel}]` : paper.title;
    renderPaperVariantsBar(paper);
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

      const explicitPaperProgress = explicitProgressByPaper.get(paper.id);
      const progressOverride = explicitPaperProgress || (state.lastPersistedProgress.paperId === paper.id ? state.lastPersistedProgress : null);
      const savedScale = String(progressOverride?.scale || (openRes.binding && openRes.binding.scale) || 'page-width');
      const savedPage = Math.max(1, Number(progressOverride?.page || (openRes.binding && openRes.binding.lastPage) || 1));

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
      explicitProgressByPaper.set(paper.id, { page: savedPage, scale: savedScale });

      await loadPdfFromPath(paper, savedPage, openReqId);
    } catch (err) {
      if (openReqId !== state.paperOpenSeq) return;
      showToast(`打开文献失败: ${err.message || err}`);
    }
  }

  async function loadPdfFromPath(paper, initialPage = 1, openReqId = state.paperOpenSeq) {
    const cached = pdfEngine.hasReady(paper.id, paper.pdfPath);
    if (cached) {
      const tab = pdfEngine.getSession(paper.id);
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
      window.__scholarDockAnnotations?.renderAll();
      window.__scholarDockAnnotations?.renderPanel();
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

    if (openReqId !== state.paperOpenSeq) {
      try { await pdfDoc.destroy(); } catch (_) {}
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
    if (openReqId !== state.paperOpenSeq) {
      await pdfEngine.destroyTab(paper.id);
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
    window.__scholarDockAnnotations?.renderAll();
    window.__scholarDockAnnotations?.renderPanel();
  }

  function isRenderGenAlive(genState) {
    return Boolean(
      genState &&
        state.currentRenderState === genState &&
        state.paperOpenSeq === genState.openReqId &&
        state.pdfDoc === genState.pdfDoc
    );
  }

  function renderSinglePdfPage(
    pageNum,
    slotEl,
    genState = state.currentRenderState,
    { mustKeep = false, waitForText = false } = {}
  ) {
    if (!genState || state.currentRenderState !== genState || state.pdfDoc !== genState.pdfDoc) {
      return Promise.resolve();
    }
    return pdfEngine.renderPage(genState, pageNum);
  }
  async function rerenderAllPdfPages() {
    if (!state.pdfDoc || !state.activePaper || !state.currentRenderState) return;
    const keepPage = state.currentPage;
    pdfEngine.setScale(state.currentRenderState, state.scaleMode);
    state.numericScale = state.currentRenderState.pdfViewer.currentScale;
    scrollToPage(keepPage, false, { persist: false });
  }

  function scrollToPage(pageNum, smooth = false, { persist = true } = {}) {
    const tab = state.currentRenderState;
    if (!state.pdfDoc || !tab?.pdfViewer) return;
    const clamped = Math.min(state.totalPages, Math.max(1, Number(pageNum) || 1));
    const pageView = tab.pdfViewer.getPageView(clamped - 1);
    const slot = pageView?.div;
    if (slot) {
      tab.savedPage = clamped;
      tab.programmaticScrollUntil = performance.now() + 100;
      tab.fastScrolling = false;
      tab.pdfViewer._setCurrentPageNumber?.(clamped, false);
      el.pdfScrollContainer.scrollTop = Math.max(0, slot.offsetTop - 16);
      tab.pdfViewer.update();
      state.currentPage = clamped;
      if (state.activePaper) explicitProgressByPaper.set(state.activePaper.id, { page: clamped });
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

  function updateNavActivePage(page) {
    const currentPage = Number(page) || 1;
    let activeOutline = outlineNodeCache.find((node) => Number(node.dataset.page) > 0) || null;
    for (const node of outlineNodeCache) {
      const entryPage = Number(node.dataset.page);
      if (Number.isFinite(entryPage) && entryPage > 0 && entryPage <= currentPage) activeOutline = node;
    }
    if (lastActiveOutlineNode && lastActiveOutlineNode !== activeOutline) {
      lastActiveOutlineNode.classList.remove('active');
    }
    if (activeOutline && lastActiveOutlineNode !== activeOutline) activeOutline.classList.add('active');
    lastActiveOutlineNode = activeOutline;

    const activeThumbnail = thumbnailNodeCache.find(
      (node) => Number(node.dataset.page) === currentPage
    ) || null;
    if (lastActiveThumbnailNode && lastActiveThumbnailNode !== activeThumbnail) {
      lastActiveThumbnailNode.classList.remove('active');
    }
    if (activeThumbnail && lastActiveThumbnailNode !== activeThumbnail) activeThumbnail.classList.add('active');
    lastActiveThumbnailNode = activeThumbnail;
  }


  async function resolveOutlinePage(destination, doc = state.pdfDoc) {
    try {
      const dest = typeof destination === 'string' ? await doc.getDestination(destination) : destination;
      if (!dest || !dest[0]) return null;
      const ref = dest[0];
      return typeof ref === 'number' ? ref + 1 : (await doc.getPageIndex(ref)) + 1;
    } catch (_) {
      return null;
    }
  }

  function flattenOutline(items, output = []) {
    for (const item of items || []) {
      output.push(item);
      flattenOutline(item.items, output);
    }
    return output;
  }

  async function renderOutline(targetTab = state.currentRenderState) {
    const tab = targetTab;
    const doc = tab?.pdfDoc;
    if (!el.readerOutlinePanel || !doc || !tab || tab.destroyed) return;
    const outline = tab.outlineCache?.outline || await doc.getOutline().catch(() => null);
    if (tab.destroyed || state.currentRenderState !== tab || state.pdfDoc !== doc) return;
    const items = Array.isArray(outline) && outline.length ? outline : [];
    if (!tab.outlineCache) tab.outlineCache = { outline: items, resolved: new Map() };
    else tab.outlineCache.outline = items;

    el.readerOutlinePanel.replaceChildren();
    const list = document.createElement('ul');
    list.className = 'outline-list';
    const pending = [];

    const addItems = (entries, parent, depth = 0) => {
      for (const item of entries || []) {
        const row = document.createElement('li');
        row.className = 'outline-row';
        row.style.paddingLeft = (depth * 12) + 'px';
        const hasChildren = Array.isArray(item.items) && item.items.length > 0;
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'outline-toggle';
        toggle.textContent = hasChildren ? '\u25B8' : '';
        toggle.disabled = !hasChildren;
        row.appendChild(toggle);

        const button = document.createElement('button');
        button.className = 'outline-item';
        button.textContent = item.title || 'Untitled section';
        button.title = item.title || '';
        const resolved = tab.outlineCache.resolved.get(item);
        if (resolved) button.dataset.page = String(resolved);
        button.addEventListener('click', async () => {
          let page = Number(button.dataset.page) || tab.outlineCache.resolved.get(item);
          if (!page) {
            page = await resolveOutlinePage(item.dest, doc);
            if (page) {
              tab.outlineCache.resolved.set(item, page);
              button.dataset.page = String(page);
            }
          }
          if (page && state.currentRenderState === tab && state.pdfDoc === doc) {
            scrollToPage(page, false, { persist: true });
          }
        });
        row.appendChild(button);
        parent.appendChild(row);
        pending.push({ item, button });

        if (hasChildren) {
          const children = document.createElement('ul');
          children.className = 'outline-children';
          addItems(item.items, children, depth + 1);
          parent.appendChild(children);
          toggle.addEventListener('click', (event) => {
            event.stopPropagation();
            const collapsed = children.classList.toggle('collapsed');
            toggle.textContent = collapsed ? '\u25B8' : '\u25BE';
          });
        }
      }
    };

    if (items.length) {
      addItems(items, list);
      el.readerOutlinePanel.appendChild(list);
      outlineNodeCache = [...list.querySelectorAll('.outline-item')];
      lastActiveOutlineNode = null;
      updateNavActivePage(state.currentPage);
      if (state.readerNavView === 'outline' && el.outlineSearchInput?.value?.trim()) {
        filterOutlineTree(el.outlineSearchInput.value);
      }

      // Resolve destinations in small asynchronous batches after the tree is
      // visible. This keeps large outlines responsive and lets the first click
      // resolve its destination on demand.
      const signal = tab.outlineAbortController?.signal;
      const resolveInBatches = async () => {
        for (let i = 0; i < pending.length; i += 15) {
          if (signal?.aborted || state.currentRenderState !== tab || state.pdfDoc !== doc) return;
          const batch = pending.slice(i, i + 15);
          await Promise.all(batch.map(async ({ item, button }) => {
            if (tab.outlineCache.resolved.has(item)) {
              button.dataset.page = String(tab.outlineCache.resolved.get(item));
              return;
            }
            const page = await resolveOutlinePage(item.dest, doc);
            if (page && !signal?.aborted && state.currentRenderState === tab) {
              tab.outlineCache.resolved.set(item, page);
              button.dataset.page = String(page);
            }
          }));
          updateNavActivePage(state.currentPage);
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      };
      void resolveInBatches();
      return;
    }

    const total = Number(doc.numPages) || 1;
    const step = total > 200 ? Math.max(25, Math.round(total / 16 / 10) * 10) : total > 40 ? 10 : 1;
    const candidatePages = new Set([...(tab.renderedPages || []), 1]);
    for (let p = 1; p <= total && candidatePages.size < 20; p += step) candidatePages.add(p);
    if (total > 1) candidatePages.add(total);
    const sortedCandidates = [...candidatePages].filter((p) => p >= 1 && p <= total).sort((a, b) => a - b);
    const fallbackEntries = [];
    for (const pageNum of sortedCandidates.slice(0, 20)) {
      if (tab.destroyed || state.currentRenderState !== tab || state.pdfDoc !== doc) return;
      try {
        const page = await doc.getPage(pageNum);
        const content = await page.getTextContent();
        const snippet = content.items.map((item) => String(item.str || '').trim()).filter(Boolean)
          .join(' ').replace(/\s+/g, ' ').slice(0, 64);
        fallbackEntries.push({
          page: pageNum,
          title: snippet ? `P.${pageNum}  ${snippet}` : `第 ${pageNum} 页`,
        });
      } catch (_) {
        fallbackEntries.push({ page: pageNum, title: `第 ${pageNum} 页` });
      }
    }
    if (tab.destroyed || state.currentRenderState !== tab || state.pdfDoc !== doc) return;
    el.readerOutlinePanel.replaceChildren();
    const heading = document.createElement('div');
    heading.className = 'outline-empty';
    heading.textContent = '该 PDF 未内嵌章节书签，已生成快捷页码索引';
    el.readerOutlinePanel.appendChild(heading);
    const switchToThumbs = document.createElement('button');
    switchToThumbs.className = 'outline-switch-thumbnails';
    switchToThumbs.type = 'button';
    switchToThumbs.textContent = '切换缩略图浏览';
    switchToThumbs.addEventListener('click', () => setReaderNavView('thumbnails'));
    el.readerOutlinePanel.appendChild(switchToThumbs);
    for (const entry of fallbackEntries) {
      const button = document.createElement('button');
      button.className = 'outline-item outline-fallback-item';
      button.dataset.page = String(entry.page);
      button.textContent = entry.title;
      button.title = entry.title;
      button.addEventListener('click', () => scrollToPage(entry.page, false, { persist: true }));
      el.readerOutlinePanel.appendChild(button);
    }
    outlineNodeCache = [...el.readerOutlinePanel.querySelectorAll('.outline-item')];
    lastActiveOutlineNode = null;
    updateNavActivePage(state.currentPage);
  }

  async function renderThumbnail(tab, page, preview) {
    if (!tab || tab.destroyed || tab.previewCache.has(page)) {
      if (tab?.previewCache.has(page)) preview.style.backgroundImage = 'url("' + tab.previewCache.get(page) + '")';
      return;
    }
    const pdfPage = await tab.pdfDoc.getPage(page);
    const base = pdfPage.getViewport({ scale: 1 });
    const viewport = pdfPage.getViewport({ scale: Math.min(1, 140 / Math.max(1, base.width)) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const context = canvas.getContext('2d', { alpha: false });
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    try {
      await pdfPage.render({ canvasContext: context, viewport }).promise;
      const dataUrl = canvas.toDataURL('image/jpeg', 0.65);
      tab.previewCache.set(page, dataUrl);
      tab.previewOrder = tab.previewOrder.filter((value) => value !== page);
      tab.previewOrder.push(page);
      preview.style.backgroundImage = 'url("' + dataUrl + '")';
    } catch (_) {
      // A thumbnail is optional and must never block the PDF viewer.
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  function pumpThumbnailQueue(tab) {
    if (!tab || tab.thumbnailRunning || !tab.thumbnailQueue?.length) return;
    tab.thumbnailRunning = true;
    const next = tab.thumbnailQueue.shift();
    void renderThumbnail(tab, next.page, next.preview).finally(() => {
      tab.thumbnailRunning = false;
      pumpThumbnailQueue(tab);
    });
  }

  function renderThumbnails(tab = state.currentRenderState) {
    if (!el.readerThumbnailsPanel || !tab || tab.destroyed) return;
    if (tab.thumbnailObserver) tab.thumbnailObserver.disconnect();
    tab.thumbnailQueue = [];
    tab.thumbnailRunning = false;
    el.readerThumbnailsPanel.replaceChildren();
    const fragment = document.createDocumentFragment();
    for (let page = 1; page <= tab.pdfDoc.numPages; page++) {
      const button = document.createElement('button');
      button.className = 'thumbnail-item';
      button.dataset.page = String(page);
      button.title = 'Page ' + page;
      const preview = document.createElement('span');
      preview.className = 'thumbnail-preview';
      const cached = tab.previewCache.get(page);
      if (cached) preview.style.backgroundImage = 'url("' + cached + '")';
      const label = document.createElement('span');
      label.textContent = 'P.' + page;
      button.append(preview, label);
      button.addEventListener('click', () => scrollToPage(page, false, { persist: true }));
      tab.thumbnailRefs.set(page, preview);
      fragment.appendChild(button);
    }
    el.readerThumbnailsPanel.appendChild(fragment);
    thumbnailNodeCache = [...el.readerThumbnailsPanel.querySelectorAll('.thumbnail-item')];
    lastActiveThumbnailNode = null;
    tab.thumbnailObserver = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const button = entry.target;
            const page = Number(button.dataset.page);
            const preview = button.querySelector('.thumbnail-preview');
            if (!tab.previewCache.has(page) && preview) tab.thumbnailQueue.push({ page, preview });
            tab.thumbnailObserver.unobserve(button);
          }
          pumpThumbnailQueue(tab);
        }, { root: el.readerThumbnailsPanel, rootMargin: '240px 0px' })
      : null;
    const items = [...el.readerThumbnailsPanel.querySelectorAll('.thumbnail-item')];
    if (tab.thumbnailObserver) items.forEach((item) => tab.thumbnailObserver.observe(item));
    else items.slice(0, 12).forEach((item) => tab.thumbnailQueue.push({
      page: Number(item.dataset.page),
      preview: item.querySelector('.thumbnail-preview'),
    }));
    pumpThumbnailQueue(tab);
    updateNavActivePage(state.currentPage);
  }

  function setReaderNavView(view) {
    state.readerNavView = view === 'thumbnails' ? 'thumbnails' : view === 'annotations' ? 'annotations' : 'outline';
    el.btnNavOutline.classList.toggle('active', state.readerNavView === 'outline');
    el.btnNavThumbnails.classList.toggle('active', state.readerNavView === 'thumbnails');
    el.btnNavAnnotations?.classList.toggle('active', state.readerNavView === 'annotations');
    el.readerOutlinePanel.classList.toggle('hidden', state.readerNavView !== 'outline');
    el.readerThumbnailsPanel.classList.toggle('hidden', state.readerNavView !== 'thumbnails');
    el.readerAnnotationsPanel?.classList.toggle('hidden', state.readerNavView !== 'annotations');
    el.outlineSearchInput.placeholder = state.readerNavView === 'annotations' ? '搜索本篇批注 / 原文 / #标签...' : '搜索目录...';
    if (state.readerNavView === 'thumbnails') renderThumbnails(state.currentRenderState);
    if (state.readerNavView === 'annotations') window.__scholarDockAnnotations?.renderPanel();
  }

  function filterOutlineTree(query) {
    const list = el.readerOutlinePanel.querySelector('.outline-list');
    if (!list) return;
    el.readerOutlinePanel.querySelector('.outline-no-match')?.remove();
    const normalized = String(query || '').trim().toLowerCase();
    const childrenLists = [...list.querySelectorAll('.outline-children')];
    if (!normalized) {
      for (const row of list.querySelectorAll('.outline-row')) row.classList.remove('hidden');
      for (const children of childrenLists) {
        children.classList.remove('hidden');
        if (children.dataset.preSearchCollapsed === '1') children.classList.add('collapsed');
        else if (children.dataset.preSearchCollapsed === '0') children.classList.remove('collapsed');
        delete children.dataset.preSearchCollapsed;
        delete children.dataset.searchExpanded;
      }
      return;
    }

    const filterList = (parent) => {
      let anyMatch = false;
      const rows = [...parent.children].filter((node) => node.classList.contains('outline-row'));
      for (const row of rows) {
        const item = row.querySelector(':scope > .outline-item');
        const ownMatch = Boolean(item && item.textContent.toLowerCase().includes(normalized));
        const sibling = row.nextElementSibling;
        const childList = sibling?.classList.contains('outline-children') ? sibling : null;
        const childMatch = childList ? filterList(childList) : false;
        const visible = ownMatch || childMatch;
        row.classList.toggle('hidden', !visible);
        if (childList) {
          if (!childList.dataset.preSearchCollapsed) {
            childList.dataset.preSearchCollapsed = childList.classList.contains('collapsed') ? '1' : '0';
          }
          childList.classList.toggle('hidden', !childMatch);
          if (childMatch) {
            childList.classList.remove('collapsed');
            childList.dataset.searchExpanded = '1';
          }
        }
        anyMatch = anyMatch || visible;
      }
      return anyMatch;
    };
    if (!filterList(list)) {
      const empty = document.createElement('div');
      empty.className = 'outline-empty outline-no-match';
      empty.textContent = '\u76ee\u5f55\u6682\u65e0\u5339\u914d\u9879';
      el.readerOutlinePanel.appendChild(empty);
    }
  }

  function toggleReaderNav(force) {
    state.readerNavOpen = typeof force === 'boolean' ? force : !state.readerNavOpen;
    document.body.classList.toggle('reader-nav-collapsed', !state.readerNavOpen);
    el.btnToggleNav.classList.toggle('active', state.readerNavOpen);
    el.btnToggleNav.setAttribute('aria-pressed', String(state.readerNavOpen));
    window.__scholarDockClampLayout?.();
    requestAnimationFrame(() => window.__scholarDockSyncAiBounds?.());
    document.documentElement.style.setProperty('--reader-nav-width', (state.readerNavOpen ? (Number(state.desiredReaderNavWidth) || Number(state.config.readerNavWidth) || 240) : 0) + 'px');
    const readerNavWidth = Number(state.desiredReaderNavWidth) || Number(state.config.readerNavWidth) || 240;
    state.desiredReaderNavWidth = readerNavWidth;
    api.updateConfig({ readerNavOpen: state.readerNavOpen, readerNavWidth });
    syncAiSendControlsEnabled();
    if (state.pdfDoc && state.scaleMode === 'page-width') rerenderAllPdfPages();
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

  document.addEventListener('mouseup', (e) => {
    if (el.selectionToolbar.contains(e.target)) return;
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

    if (action === 'annotate') {
      await window.__scholarDockAnnotations?.createFromSelection('#ffd400', { openEditor: true });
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
      ) return;
      e.preventDefault();
      e.stopPropagation();

      const tab = state.currentRenderState;
      await renderSinglePdfPage(pageNum, slotEl, tab);
      if (!tab || state.currentRenderState !== tab || state.activePaper?.id !== slotPaperId) return;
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

  el.btnZoomIn.addEventListener('click', async () => {
    const base = resolveCurrentNumericScale();
    state.numericScale = Math.min(3.0, Math.round((base + 0.2) * 100) / 100);
    state.scaleMode = String(state.numericScale);
    syncZoomSelectUi(state.scaleMode);
    persistReadingProgress({ scale: state.scaleMode });
    await rerenderAllPdfPages();
  });

  el.btnZoomOut.addEventListener('click', async () => {
    const base = resolveCurrentNumericScale();
    state.numericScale = Math.max(0.5, Math.round((base - 0.2) * 100) / 100);
    state.scaleMode = String(state.numericScale);
    syncZoomSelectUi(state.scaleMode);
    persistReadingProgress({ scale: state.scaleMode });
    await rerenderAllPdfPages();
  });

  el.btnCropMode.addEventListener('click', () => setCropMode(!state.cropMode));
  el.btnNavOutline.addEventListener('click', () => setReaderNavView('outline'));
  el.btnNavThumbnails.addEventListener('click', () => setReaderNavView('thumbnails'));
  el.btnNavAnnotations?.addEventListener('click', () => setReaderNavView('annotations'));
  el.outlineSearchInput.addEventListener('input', () => {
    if (state.readerNavView === 'annotations') window.__scholarDockAnnotations?.filterPanel(el.outlineSearchInput.value);
    else filterOutlineTree(el.outlineSearchInput.value);
  });
  for (const button of el.selectionToolbar.querySelectorAll('button[data-highlight-color]')) {
    button.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      await window.__scholarDockAnnotations?.createFromSelection(button.dataset.highlightColor, { openEditor: false });
      hideSelectionToolbar();
      window.getSelection()?.removeAllRanges();
    });
  }
  el.btnToggleNav.addEventListener('click', () => toggleReaderNav());
  el.btnCollapseNav?.addEventListener('click', () => toggleReaderNav(false));
  window.addEventListener('keydown', (event) => {
    if (event.ctrlKey && event.key.toLowerCase() === 'b' && !event.altKey) { event.preventDefault(); toggleReaderNav(); }
    if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 's' && !event.altKey && state.viewMode === 'reader') {
      event.preventDefault();
      toggleReaderNav();
    }
  });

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
    clearPdfViewer,
    closePaperTab: async (paperId) => {
      if (state.activePaper?.id === paperId) clearPdfViewer();
      await pdfEngine.destroyTab(paperId);
    },
    getPdfRenderStats: () => pdfEngine.getStats(),
    toggleReaderNav,
    flushPendingProgress,
    scrollToPage,
    setCropMode,
    syncAiSendControlsEnabled,
    isNoteOperationReadyForActivePaper,
  };
}
