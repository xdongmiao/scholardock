import {
  getDocument,
  GlobalWorkerOptions,
} from '../../node_modules/pdfjs-dist/build/pdf.min.mjs';
import { createPdfScheduler } from './pdf-scheduler.mjs';

GlobalWorkerOptions.workerSrc = new URL(
  '../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();
const PDF_CMAP_URL = new URL('../../node_modules/pdfjs-dist/cmaps/', import.meta.url).toString();
const PDF_STANDARD_FONT_URL = new URL(
  '../../node_modules/pdfjs-dist/standard_fonts/',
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
  let outlineNodeCache = [];
  let thumbnailNodeCache = [];
  let lastActiveOutlineNode = null;
  let lastActiveThumbnailNode = null;
  const explicitProgressByPaper = new Map();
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
    if (state.currentRenderState?.scheduler) state.currentRenderState.scheduler.cancelAll();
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

    state.pdfDoc = pdfDoc;
    state.totalPages = pdfDoc.numPages;
    state.currentPage = Math.min(state.totalPages, Math.max(1, initialPage));
    const requestedInitialPage = state.currentPage;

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
      await renderSinglePdfPage(state.currentPage, initialSlot, state.currentRenderState, { mustKeep: true, waitForText: true });
      if (openReqId !== state.paperOpenSeq || renderGen !== state.pdfRenderGen) return;
    }

    state.currentPage = requestedInitialPage;
    el.pageJumpInput.value = String(requestedInitialPage);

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
    renderGen = state.pdfRenderGen,
    reusePreview = null,
    renderOutlineOnBuild = true
  ) {
    const doc = state.pdfDoc;
    if (!doc || !paper) return null;
    const firstPage = await doc.getPage(1);
    if (openReqId !== state.paperOpenSeq || renderGen !== state.pdfRenderGen || state.pdfDoc !== doc) {
      return null;
    }
    const targetScale = await computeTargetScale(firstPage);
    if (openReqId !== state.paperOpenSeq || renderGen !== state.pdfRenderGen || state.pdfDoc !== doc) {
      return null;
    }
    state.numericScale = targetScale;
    const scheduler = createPdfScheduler({
      state,
      el,
      doc,
      paper,
      openReqId,
      renderGen,
      scale: targetScale,
      initialViewport: firstPage.getViewport({ scale: targetScale }),
      attachRegionCropListeners,
      onActivePage: (page) => {
        persistReadingProgress({ paperId: paper.id, page, scale: state.scaleMode });
        updateNavActivePage(page);
      },
      onScrollPageHint: (page) => {
        state.currentPage = page;
        el.pageJumpInput.value = String(page);
        updateNavActivePage(page);
      },
      onPageRendered: () => {
        if (!state.currentRenderState?.outlineEmbedded) {
          clearTimeout(state.currentRenderState?.outlineFallbackTimer);
          state.currentRenderState.outlineFallbackTimer = setTimeout(() => { void renderOutline(); }, 80);
        }
      },
      previewCache: reusePreview?.cache,
      previewOrder: reusePreview?.order,
      previewObjectUrls: reusePreview?.objectUrls,
    });
    const genState = scheduler.genState;
    genState.scheduler = scheduler;
    state.currentRenderState = genState;
    genState.outlineEmbedded = !renderOutlineOnBuild;
    scheduler.build();
    if (state.readerNavView === 'thumbnails') renderThumbnails(genState);
    if (renderOutlineOnBuild) void renderOutline();
    return genState;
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

  function renderSinglePdfPage(
    pageNum,
    slotEl,
    genState = state.currentRenderState,
    { mustKeep = false, waitForText = false } = {}
  ) {
    if (!isRenderGenAlive(genState) || !genState.scheduler) return Promise.resolve();
    return genState.scheduler.queue(pageNum, slotEl, { mustKeep, waitForText });
  }
  async function rerenderAllPdfPages() {
    if (!state.pdfDoc || !state.activePaper) return;
    const keepPage = state.currentPage;
    const reusePreview = state.currentRenderState ? {
      cache: state.currentRenderState.previewCache,
      order: state.currentRenderState.previewOrder,
      objectUrls: state.currentRenderState.previewObjectUrls,
    } : null;
    const openReqId = state.paperOpenSeq;

    if (state.pageObserver) {
      state.pageObserver.disconnect();
      state.pageObserver = null;
    }
    if (state.activePageObserver) {
      state.activePageObserver.disconnect();
      state.activePageObserver = null;
    }
    if (state.currentRenderState?.scheduler) state.currentRenderState.scheduler.cancelAll({ preservePreviews: true });

    const renderGen = ++state.pdfRenderGen;
    await buildPdfPageSlots(state.activePaper, openReqId, renderGen, reusePreview, false);
    if (openReqId !== state.paperOpenSeq || renderGen !== state.pdfRenderGen) return;

    scrollToPage(keepPage, false, { persist: false });
  }

  function scrollToPage(pageNum, smooth = false, { persist = true } = {}) {
    if (!state.pdfDoc) return;
    const clamped = Math.min(state.totalPages, Math.max(1, Number(pageNum) || 1));
    const slot = el.pdfPagesList.querySelector(`.pdf-page-slot[data-page="${clamped}"]`);
    if (slot) {
      if (state.currentRenderState?.scheduler?.focusPage) state.currentRenderState.scheduler.focusPage(clamped);
      el.pdfScrollContainer.scrollTop = Math.max(0, slot.offsetTop - 16);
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


  async function resolveOutlinePage(destination) {
    try {
      const dest = typeof destination === 'string' ? await state.pdfDoc.getDestination(destination) : destination;
      if (!dest || !dest[0]) return null;
      const ref = dest[0];
      return typeof ref === 'number' ? ref + 1 : (await state.pdfDoc.getPageIndex(ref)) + 1;
    } catch (_) { return null; }
  }

  async function renderOutline() {
    if (!el.readerOutlinePanel || !state.pdfDoc) return;
    el.readerOutlinePanel.replaceChildren();
    const list = document.createElement('ul');
    list.className = 'outline-list';
    const outline = await state.pdfDoc.getOutline().catch(() => null);
    const items = Array.isArray(outline) && outline.length ? outline : [];
    if (state.currentRenderState) state.currentRenderState.outlineEmbedded = items.length > 0;

    const addItems = async (entries, parent, depth = 0) => {
      for (const item of entries) {
        const row = document.createElement('li');
        row.className = 'outline-row';
        row.style.paddingLeft = (depth * 12) + 'px';

        const hasChildren = Array.isArray(item.items) && item.items.length > 0;
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'outline-toggle';
        toggle.textContent = hasChildren ? '▾' : '';
        toggle.disabled = !hasChildren;
        toggle.setAttribute('aria-label', hasChildren ? '展开或折叠子目录' : '');
        row.appendChild(toggle);

        const page = await resolveOutlinePage(item.dest);
        const button = document.createElement('button');
        button.className = 'outline-item';
        button.dataset.page = String(page || '');
        button.textContent = item.title || '未命名章节';
        button.title = item.title || '';
        if (page) button.addEventListener('click', () => scrollToPage(page, false, { persist: true }));
        row.appendChild(button);
        parent.appendChild(row);

        if (hasChildren) {
          const children = document.createElement('ul');
          children.className = 'outline-children';
          await addItems(item.items, children, depth + 1);
          parent.appendChild(children);
          toggle.addEventListener('click', (event) => {
            event.stopPropagation();
            const collapsed = children.classList.toggle('collapsed');
            toggle.textContent = collapsed ? '▸' : '▾';
          });
        }
      }
    };

    if (items.length) {
      await addItems(items, list);
    } else {
      const renderedPages = [...(state.currentRenderState?.renderedPages || [])].sort((a, b) => a - b);
      const fallbackEntries = [];
      for (const pageNum of renderedPages.slice(0, 24)) {
        try {
          const page = await state.pdfDoc.getPage(pageNum);
          const content = await page.getTextContent();
          const title = content.items
            .map((item) => String(item.str || '').trim())
            .filter(Boolean)
            .join(' ')
            .replace(/\s+/g, ' ')
            .slice(0, 96);
          if (title) fallbackEntries.push({ page: pageNum, title });
        } catch (_) {}
      }
      if (fallbackEntries.length) {
        const heading = document.createElement('div');
        heading.className = 'outline-empty';
        heading.textContent = 'PDF 没有内嵌书签，以下章节来自已加载页面';
        list.appendChild(heading);
        const switchToThumbs = document.createElement('button');
        switchToThumbs.className = 'outline-switch-thumbnails';
        switchToThumbs.type = 'button';
        switchToThumbs.textContent = '查看页面缩略图';
        switchToThumbs.addEventListener('click', () => setReaderNavView('thumbnails'));
        list.appendChild(switchToThumbs);
        for (const entry of fallbackEntries) {
          const button = document.createElement('button');
          button.className = 'outline-item outline-fallback-item';
          button.dataset.page = String(entry.page);
          button.textContent = entry.title;
          button.title = '第 ' + entry.page + ' 页';
          button.addEventListener('click', () => scrollToPage(entry.page, false, { persist: true }));
          list.appendChild(button);
        }
      } else {
        const fallback = document.createElement('div');
        fallback.className = 'outline-empty';
        fallback.textContent = 'PDF 没有内嵌书签，已切换到页面缩略图。';
        list.appendChild(fallback);
        const switchToThumbs = document.createElement('button');
        switchToThumbs.className = 'outline-switch-thumbnails';
        switchToThumbs.type = 'button';
        switchToThumbs.textContent = '查看页面缩略图';
        switchToThumbs.addEventListener('click', () => setReaderNavView('thumbnails'));
        list.appendChild(switchToThumbs);
      }
    }
    el.readerOutlinePanel.appendChild(list);
    outlineNodeCache = [...list.querySelectorAll('.outline-item')];
    lastActiveOutlineNode = null;
    updateNavActivePage(state.currentPage);
  }
  function renderThumbnails(genState = state.currentRenderState) {
    if (!el.readerThumbnailsPanel || !genState || genState.thumbnailsBuilt) return;

    el.readerThumbnailsPanel.replaceChildren();
    const fragment = document.createDocumentFragment();
    for (let page = 1; page <= state.totalPages; page++) {
      const button = document.createElement('button');
      button.className = 'thumbnail-item';
      button.dataset.page = String(page);
      button.title = '第 ' + page + ' 页';
      const preview = document.createElement('span');
      preview.className = 'thumbnail-preview';
      const cached = genState.previewCache.get(page);
      if (cached) preview.style.backgroundImage = 'url("' + cached + '")';
      const label = document.createElement('span');
      label.textContent = 'P.' + page;
      button.append(preview, label);
      button.addEventListener('click', () => scrollToPage(page, false, { persist: true }));
      genState.thumbnailRefs.set(page, preview);
      fragment.appendChild(button);
    }
    el.readerThumbnailsPanel.appendChild(fragment);
    thumbnailNodeCache = [...el.readerThumbnailsPanel.querySelectorAll('.thumbnail-item')];
    lastActiveThumbnailNode = null;
    genState.thumbnailsBuilt = true;
    updateNavActivePage(state.currentPage);
  }

  function setReaderNavView(view) {
    state.readerNavView = view === 'thumbnails' ? 'thumbnails' : 'outline';
    el.btnNavOutline.classList.toggle('active', state.readerNavView === 'outline');
    el.btnNavThumbnails.classList.toggle('active', state.readerNavView === 'thumbnails');
    el.readerOutlinePanel.classList.toggle('hidden', state.readerNavView !== 'outline');
    el.readerThumbnailsPanel.classList.toggle('hidden', state.readerNavView !== 'thumbnails');
    if (state.readerNavView === 'thumbnails') renderThumbnails(state.currentRenderState);
  }

  function filterOutlineTree(query) {
    const list = el.readerOutlinePanel.querySelector('.outline-list');
    if (!list) return;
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
    filterList(list);
  }

  function toggleReaderNav(force) {
    state.readerNavOpen = typeof force === 'boolean' ? force : !state.readerNavOpen;
    document.body.classList.toggle('reader-nav-collapsed', !state.readerNavOpen);
    el.btnToggleNav.classList.toggle('active', state.readerNavOpen);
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
  el.btnNavOutline.addEventListener('click', () => setReaderNavView('outline'));
  el.btnNavThumbnails.addEventListener('click', () => setReaderNavView('thumbnails'));
  el.outlineSearchInput.addEventListener('input', () => filterOutlineTree(el.outlineSearchInput.value));
  el.btnToggleNav.addEventListener('click', () => toggleReaderNav());
  window.addEventListener('keydown', (event) => {
    if (event.ctrlKey && event.key.toLowerCase() === 'b' && !event.altKey) { event.preventDefault(); toggleReaderNav(); }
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
    toggleReaderNav,
    flushPendingProgress,
    scrollToPage,
    setCropMode,
    syncAiSendControlsEnabled,
    isNoteOperationReadyForActivePaper,
  };
}
