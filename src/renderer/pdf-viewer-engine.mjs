import './pdfjs-init.mjs';
import {
  EventBus,
  PDFLinkService,
  PDFViewer,
  RenderingStates,
} from '../../node_modules/pdfjs-dist/web/pdf_viewer.mjs';

export const PAGE_BUFFER_KEEP_RECENT = 2;
export const MAX_WARM_BACKGROUND_TABS = 1;
export const MAX_LIVE_CANVASES = 6;

function isRenderingCancelled(error) {
  return Boolean(
    error &&
    (error.name === 'RenderingCancelledException' || /cancel/i.test(String(error.message || error)))
  );
}

function waitForEvent(tab, name, predicate = (_event) => true, timeout = 30000) {
  const {
    eventBus,
    abortController: { signal },
  } = tab;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let timer = null;
    const done = (value) => {
      eventBus.off(name, onEvent);
      signal.removeEventListener('abort', onAbort);
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const onEvent = (event) => {
      if (predicate(event)) done(event);
    };
    const onAbort = () => done(null);
    signal.addEventListener('abort', onAbort, { once: true });
    eventBus.on(name, onEvent);
    timer = setTimeout(() => done(null), timeout);
  });
}

function liveCanvasCount(viewerEl) {
  let count = 0;
  for (const canvas of viewerEl.querySelectorAll('.pdf-page-slot canvas')) {
    if (canvas.isConnected && canvas.width > 0 && canvas.height > 0) count += 1;
  }
  return count;
}

function pageHasCanvas(pageView) {
  const canvas = pageView?.canvas;
  return Boolean(canvas && canvas.isConnected && canvas.width > 0 && canvas.height > 0);
}

/**
 * Owns one official PDFViewer per paper and keeps the viewers alive while the
 * user changes reader tabs. The manager has no knowledge of Zotero or Zotero
 * protocols. It only consumes a PDF.js document supplied by reader.mjs.
 */
export function createPdfViewerEngine({ state, el, attachRegionCropListeners, onActivePage }) {
  const tabs = new Map();
  const backgroundLru = [];
  let activeTab = null;
  let tabCacheHits = 0;

  function isCurrent(tab) {
    return tab && activeTab === tab && state.activePaper?.id === tab.paper.id;
  }

  function markActivity(tab, { scroll = false } = {}) {
    if (!tab || tab.destroyed) return;
    const now = performance.now();
    if (scroll) {
      const top = el.pdfScrollContainer.scrollTop;
      const dt = Math.max(1, now - tab.lastScrollTime);
      const delta = Math.abs(top - tab.lastScrollTop);
      if (now <= (tab.programmaticScrollUntil || 0)) tab.fastScrolling = false;
      else tab.fastScrolling = Boolean(delta > 180 || delta / dt > 1.4);
      tab.lastScrollTop = top;
      tab.lastScrollTime = now;
      if (tab.fastScrollTimer) clearTimeout(tab.fastScrollTimer);
      tab.fastScrollTimer = setTimeout(() => {
        tab.fastScrolling = false;
        if (tab.isActive && !tab.destroyed && !tab.suspended) tab.pdfViewer.update();
      }, 90);
    }
    if (tab.idleTimer) clearTimeout(tab.idleTimer);
    tab.idleTimer = setTimeout(() => {
      if (!tab.destroyed && tab.pdfDoc?.cleanup) {
        Promise.resolve(tab.pdfDoc.cleanup()).catch(() => {});
      }
    }, 30000);
  }

  function decoratePages(tab) {
    for (const pageView of tab.pdfViewer?._pages || []) {
      if (!pageView?.div) continue;
      const slot = pageView.div;
      slot.classList.add('pdf-page-slot');
      slot.dataset.page = String(pageView.id);
      slot.dataset.paperId = tab.paper.id;
      if (slot.dataset.cropBound !== '1') {
        slot.dataset.cropBound = '1';
        attachRegionCropListeners?.(slot, pageView.id, tab.paper.id);
      }
    }
  }

  function cappedVisiblePages(tab, visible) {
    const views = visible?.views || [];
    if (views.length <= MAX_LIVE_CANVASES) return visible;
    const current = Number(tab.pdfViewer?.currentPageNumber) || Number(views[0]?.id) || 1;
    const sorted = views.slice().sort((a, b) => Number(a.id) - Number(b.id));
    let core = sorted.slice(0, MAX_LIVE_CANVASES);
    let bestScore = Infinity;
    for (let start = 0; start <= sorted.length - MAX_LIVE_CANVASES; start++) {
      const candidate = sorted.slice(start, start + MAX_LIVE_CANVASES);
      const distance = candidate.reduce((sum, entry) => sum + Math.abs(Number(entry.id) - current), 0);
      const coverage = candidate.reduce((sum, entry) => sum + Number(entry.percent || 0), 0);
      const score = distance * 1000 - coverage;
      if (score < bestScore) {
        bestScore = score;
        core = candidate;
      }
    }
    return {
      ...visible,
      first: core[0],
      last: core[core.length - 1],
      views: core,
      ids: new Set(core.map((entry) => entry.id)),
    };
  }

  function visibleIds(tab) {
    const keep = new Set();
    const visible = cappedVisiblePages(tab, tab.pdfViewer?._getVisiblePages?.());
    const views = visible?.views || [];
    for (const entry of views) {
      const id = Number(entry.id);
      if (!id) continue;
      keep.add(id);
    }
    if (!keep.size && tab.pdfViewer?.currentPageNumber) {
      const id = Number(tab.pdfViewer.currentPageNumber);
      keep.add(id);
    }
    return keep;
  }

  function resetPageView(tab, pageView, { destroy = false } = {}) {
    if (!pageView) return false;
    const hadCanvas = pageHasCanvas(pageView);
    const wasRunning = pageView.renderingState === RenderingStates.RUNNING;
    try {
      if (destroy) pageView.destroy();
      else pageView.reset();
    } catch (_) {}
    if (hadCanvas) tab.stats.canvasResets += 1;
    if (wasRunning) tab.stats.cancelledPages += 1;
    tab.renderedPageIds.delete(pageView.id);
    tab.renderedPages.delete(pageView.id);
    tab.activeRenderPages?.delete(pageView.id);
    if (tab.activeRenderPages) tab.activeRenders = tab.activeRenderPages.size;
    return hadCanvas;
  }

  function recordPausedPages(tab) {
    const pausedNow = new Set();
    for (const pageView of tab.pdfViewer?._pages || []) {
      if (pageView.renderingState === RenderingStates.PAUSED) pausedNow.add(pageView.id);
    }
    for (const pageNumber of pausedNow) {
      if (!tab.pausedPageIds.has(pageNumber)) tab.stats.pausedPages += 1;
    }
    tab.pausedPageIds = pausedNow;
  }

  function trimPageBuffer(tab, keepRecent = PAGE_BUFFER_KEEP_RECENT) {
    if (!tab || tab.destroyed || !tab.pdfViewer) return;
    recordPausedPages(tab);
    const keepIds = visibleIds(tab);
    const cached = [...(tab.pdfViewer.getCachedPageViews?.() || [])].filter(
      (view) => view?.renderingState !== RenderingStates.INITIAL && !keepIds.has(view.id)
    );
    const live = [...(tab.pdfViewer._pages || [])].filter(
      (view) => pageHasCanvas(view) && !keepIds.has(view.id)
    );
    const order = [...new Set([...cached, ...live])].sort(
      (a, b) => (tab.lastRenderedAt.get(a.id) || 0) - (tab.lastRenderedAt.get(b.id) || 0)
    );
    const victims = order.slice(0, Math.max(0, order.length - keepRecent));
    for (const victim of victims) resetPageView(tab, victim);

    // The PDF.js buffer can retain an entry that was rendered immediately
    // before a large jump. Enforce the hard canvas cap even when the buffer's
    // own size has not been resized yet.
    let count = liveCanvasCount(tab.viewerEl);
    if (count > MAX_LIVE_CANVASES) {
      const extra = [...(tab.pdfViewer._pages || [])]
        .filter((view) => pageHasCanvas(view) && !keepIds.has(view.id))
        .sort((a, b) => (tab.lastRenderedAt.get(a.id) || 0) - (tab.lastRenderedAt.get(b.id) || 0));
      for (const victim of extra) {
        if (count <= MAX_LIVE_CANVASES) break;
        if (resetPageView(tab, victim)) count -= 1;
      }
    }
  }

  function attachScrollListener(tab) {
    if (tab.scrollListenerAttached || tab.destroyed) return;
    tab.scrollListener =
      tab.scrollListener ||
      (() => {
        if (!tab.isActive) return;
        markActivity(tab, { scroll: true });
        trimPageBuffer(tab);
      });
    el.pdfScrollContainer.addEventListener('scroll', tab.scrollListener, { passive: true });
    tab.scrollListenerAttached = true;
  }

  function detachScrollListener(tab) {
    if (!tab.scrollListenerAttached || !tab.scrollListener) return;
    el.pdfScrollContainer.removeEventListener('scroll', tab.scrollListener);
    tab.scrollListenerAttached = false;
  }

  function detachPdfViewerScroll(tab) {
    const handler = tab.pdfViewer?.scroll?._eventHandler;
    if (handler) el.pdfScrollContainer.removeEventListener('scroll', handler, true);
    tab.pdfViewerScrollDetached = true;
  }

  function attachPdfViewerScroll(tab) {
    const handler = tab.pdfViewer?.scroll?._eventHandler;
    if (handler && tab.pdfViewerScrollDetached) {
      el.pdfScrollContainer.addEventListener('scroll', handler, {
        capture: true,
        signal: tab.abortController.signal,
      });
    }
    tab.pdfViewerScrollDetached = false;
  }

  function suspendRendering(tab) {
    if (tab.suspended || tab.destroyed) return;
    tab.suspended = true;
    tab.isActive = false;
    detachScrollListener(tab);
    detachPdfViewerScroll(tab);
    if (!tab.originalRenderHighestPriority) {
      tab.originalRenderHighestPriority = tab.pdfViewer.renderingQueue.renderHighestPriority;
      tab.pdfViewer.renderingQueue.renderHighestPriority = () => {};
    }
    if (!tab.originalUpdate) {
      tab.originalUpdate = tab.pdfViewer.update;
      tab.pdfViewer.update = () => {};
    }
    if (tab.viewerEl.parentNode) tab.viewerEl.remove();
  }

  function resumeRendering(tab) {
    if (!tab.suspended || tab.destroyed) return;
    tab.suspended = false;
    tab.isActive = true;
    if (tab.originalRenderHighestPriority) {
      tab.pdfViewer.renderingQueue.renderHighestPriority = tab.originalRenderHighestPriority;
      tab.originalRenderHighestPriority = null;
    }
    if (tab.originalUpdate) {
      tab.pdfViewer.update = tab.originalUpdate;
      tab.originalUpdate = null;
    }
    attachPdfViewerScroll(tab);
    attachScrollListener(tab);
  }

  async function coldSuspend(tab) {
    if (!tab || tab.destroyed) return;
    tab.cold = true;
    for (const pageView of tab.pdfViewer?._pages || []) {
      if (pageView?.renderingState !== RenderingStates.INITIAL || pageHasCanvas(pageView)) {
        resetPageView(tab, pageView, { destroy: true });
      }
    }
    await Promise.resolve(tab.pdfDoc?.cleanup?.()).catch(() => {});
  }

  function rememberBackground(tab) {
    const old = backgroundLru.indexOf(tab);
    if (old >= 0) backgroundLru.splice(old, 1);
    backgroundLru.unshift(tab);
    for (const candidate of backgroundLru.slice(MAX_WARM_BACKGROUND_TABS)) {
      void coldSuspend(candidate);
    }
    backgroundLru.splice(MAX_WARM_BACKGROUND_TABS);
  }

  function saveTabView(tab) {
    if (!tab || tab.destroyed) return;
    tab.savedScrollTop = el.pdfScrollContainer.scrollTop;
    tab.savedScrollLeft = el.pdfScrollContainer.scrollLeft;
    tab.savedPage = Number(tab.pdfViewer?.currentPageNumber) || tab.savedPage || 1;
    tab.savedScaleMode = tab.scaleMode || state.scaleMode || 'page-width';
  }

  function deactivateActive() {
    if (!activeTab) return;
    saveTabView(activeTab);
    suspendRendering(activeTab);
    rememberBackground(activeTab);
    activeTab = null;
    el.pdfPagesList.replaceChildren();
  }

  function activate(tab, { countCacheHit = false } = {}) {
    if (!tab || tab.destroyed) return;
    if (activeTab && activeTab !== tab) deactivateActive();
    const wasReady = tab.ready;
    activeTab = tab;
    const lruIndex = backgroundLru.indexOf(tab);
    if (lruIndex >= 0) backgroundLru.splice(lruIndex, 1);
    resumeRendering(tab);
    tab.isActive = true;
    el.pdfPagesList.replaceChildren(tab.viewerEl);
    el.pdfScrollContainer.classList.add('pdf-loaded');
    const page = Math.min(tab.pdfDoc?.numPages || tab.savedPage || 1, Math.max(1, tab.savedPage || 1));
    if (tab.pdfViewer?._setCurrentPageNumber) tab.pdfViewer._setCurrentPageNumber(page, false);
    if (
      tab.savedScaleMode &&
      tab.pdfViewer?.currentScaleValue &&
      tab.pdfViewer.currentScaleValue !== tab.savedScaleMode
    ) {
      tab.pdfViewer.currentScaleValue = tab.savedScaleMode;
    }
    el.pdfScrollContainer.scrollTop = Math.max(0, Number(tab.savedScrollTop) || 0);
    el.pdfScrollContainer.scrollLeft = Math.max(0, Number(tab.savedScrollLeft) || 0);
    attachScrollListener(tab);
    tab.pdfViewer.update();
    markActivity(tab);
    if (countCacheHit && wasReady) {
      tabCacheHits += 1;
      tab.stats.tabCacheHits = tabCacheHits;
    }
  }

  function makeTab(paper, pdfDoc, openReqId, initialScaleMode) {
    const viewerEl = document.createElement('div');
    viewerEl.className = 'pdfViewer removePageBorders';
    const abortController = new AbortController();
    const eventBus = new EventBus();
    const linkService = new PDFLinkService({ eventBus });
    const tab = {
      paper: { ...paper },
      pdfPath: paper.pdfPath,
      pdfDoc,
      openReqId,
      viewerEl,
      abortController,
      eventBus,
      linkService,
      pdfViewer: null,
      ready: false,
      initializing: true,
      destroyed: false,
      isActive: false,
      suspended: false,
      cold: false,
      savedPage: 1,
      savedScrollTop: 0,
      savedScrollLeft: 0,
      savedScaleMode: initialScaleMode || 'page-width',
      scaleMode: initialScaleMode || 'page-width',
      outlineCache: null,
      previewCache: new Map(),
      stats: {
        liveCanvases: 0,
        renderedPages: 0,
        maxConcurrentRenders: 0,
        pausedPages: 0,
        cancelledPages: 0,
        canvasResets: 0,
        previewCache: 0,
        fastScrolling: false,
        tabCacheHits: 0,
      },
      renderedPageIds: new Set(),
      renderedPages: new Set(),
      lastRenderedAt: new Map(),
      activeRenders: 0,
      activeRenderPages: new Set(),
      pausedPageIds: new Set(),
      lastScrollTop: 0,
      lastScrollTime: performance.now(),
      scrollListener: null,
      scrollListenerAttached: false,
      pdfViewerScrollDetached: false,
      idleTimer: null,
      fastScrollTimer: null,
      outlineAbortController: new AbortController(),
      pagesInit: null,
    };
    tab._trimPageBuffer = (keepRecent = PAGE_BUFFER_KEEP_RECENT) => trimPageBuffer(tab, keepRecent);

    // PDF.js 4.10 uses abortSignal for its resize/scroll listeners at runtime.
    const viewerOptions = {
      container: el.pdfScrollContainer,
      viewer: viewerEl,
      eventBus,
      linkService,
      removePageBorders: true,
      enableHWA: false,
      annotationMode: 1,
      annotationEditorMode: -1,
      textLayerMode: 1,
      abortSignal: abortController.signal,
    };
    tab.pdfViewer = new PDFViewer(viewerOptions);
    const nativeUpdate = tab.pdfViewer.update.bind(tab.pdfViewer);
    tab.pdfViewer.update = (...args) => {
      if (tab.suspended || (tab.isActive && tab.fastScrolling)) return;
      return nativeUpdate(...args);
    };
    const nativeRenderHighestPriority = tab.pdfViewer.renderingQueue.renderHighestPriority.bind(
      tab.pdfViewer.renderingQueue
    );
    const nativeGetHighestPriority = tab.pdfViewer.renderingQueue.getHighestPriority.bind(
      tab.pdfViewer.renderingQueue
    );
    tab.pdfViewer.renderingQueue.getHighestPriority = (
      visible,
      views,
      scrolledDown,
      preRenderExtra = false
    ) => {
      const capped = cappedVisiblePages(tab, visible);
      const forceCap = (visible?.views?.length || 0) >= MAX_LIVE_CANVASES;
      return nativeGetHighestPriority(capped, views, scrolledDown, forceCap ? false : preRenderExtra);
    };
    tab.pdfViewer.renderingQueue.renderHighestPriority = (...args) => {
      if (
        tab.suspended ||
        (tab.isActive && tab.fastScrolling) ||
        (tab.pdfViewer._pages || []).some(
          (pageView) => pageView.renderingState === RenderingStates.RUNNING
        )
      )
        return;
      return nativeRenderHighestPriority(...args);
    };
    linkService.setViewer(tab.pdfViewer);

    eventBus.on(
      'pagesinit',
      () => {
        decoratePages(tab);
        tab.pagesInit?.resolve(tab);
      },
      { signal: abortController.signal }
    );
    eventBus.on(
      'pagesloaded',
      () => {
        decoratePages(tab);
      },
      { signal: abortController.signal }
    );
    eventBus.on(
      'pagerender',
      ({ source }) => {
        if (source !== tab.pdfViewer.getPageView(source.id - 1)) return;
        tab.activeRenderPages.add(source.id);
        tab.activeRenders = (tab.pdfViewer._pages || []).filter(
          (pageView) => pageView.renderingState === RenderingStates.RUNNING && pageView.renderTask
        ).length;
        tab.stats.maxConcurrentRenders = Math.max(tab.stats.maxConcurrentRenders, tab.activeRenders);
        if (source.renderingState === RenderingStates.PAUSED) tab.stats.pausedPages += 1;
        markActivity(tab);
      },
      { signal: abortController.signal }
    );
    eventBus.on(
      'pagerendered',
      ({ source, pageNumber, error }) => {
        tab.activeRenderPages.delete(source?.id || pageNumber);
        tab.activeRenders = (tab.pdfViewer._pages || []).filter(
          (pageView) => pageView.renderingState === RenderingStates.RUNNING && pageView.renderTask
        ).length;
        if (isRenderingCancelled(error)) tab.stats.cancelledPages += 1;
        if (!error && source?.renderingState === RenderingStates.FINISHED) {
          tab.renderedPageIds.add(pageNumber);
          tab.renderedPages.add(pageNumber);
          tab.lastRenderedAt.set(pageNumber, performance.now());
          tab.stats.renderedPages += 1;
        }
        decoratePages(tab);
        trimPageBuffer(tab);
        if (isCurrent(tab)) onActivePage?.(tab.pdfViewer.currentPageNumber, tab);
      },
      { signal: abortController.signal }
    );
    eventBus.on(
      'pagechanging',
      ({ pageNumber }) => {
        if (tab.initializing) return;
        tab.savedPage = pageNumber;
        if (isCurrent(tab)) onActivePage?.(pageNumber, tab);
        markActivity(tab);
      },
      { signal: abortController.signal }
    );
    eventBus.on(
      'updateviewarea',
      () => {
        if (tab.isActive) {
          markActivity(tab);
          trimPageBuffer(tab);
        }
      },
      { signal: abortController.signal }
    );

    tab.pagesInit = Promise.withResolvers();
    linkService.setDocument(pdfDoc, null);
    tab.pdfViewer.setDocument(pdfDoc);
    return tab;
  }

  async function waitUntilPageRendered(tab, pageNumber) {
    const pageView = tab.pdfViewer.getPageView(pageNumber - 1);
    if (pageView?.renderingState === RenderingStates.FINISHED && pageHasCanvas(pageView)) return;
    tab.pdfViewer.update();
    await waitForEvent(
      tab,
      'pagerendered',
      (event) => Number(event.pageNumber) === Number(pageNumber),
      30000
    );
  }

  async function openLoaded(
    paper,
    pdfDoc,
    openReqId,
    { initialPage = 1, scaleMode = 'page-width', onPagesReady = null } = {}
  ) {
    const existing = tabs.get(paper.id);
    if (existing && existing.pdfPath === paper.pdfPath && existing.ready && !existing.destroyed) {
      existing.paper = { ...paper };
      existing.savedPage = Math.min(
        existing.pdfDoc.numPages,
        Math.max(1, Number(existing.savedPage) || initialPage)
      );
      existing.scaleMode = existing.savedScaleMode || scaleMode;
      activate(existing, { countCacheHit: true });
      onPagesReady?.(existing);
      return existing;
    }
    if (existing) await destroyTab(paper.id, existing);
    if (openReqId !== state.paperOpenSeq) {
      await pdfDoc.destroy();
      return null;
    }
    const targetPage = Math.min(pdfDoc.numPages, Math.max(1, Number(initialPage) || 1));
    const tab = makeTab(paper, pdfDoc, openReqId, scaleMode);
    tab.savedPage = targetPage;
    tabs.set(paper.id, tab);
    activate(tab);
    await tab.pagesInit.promise;
    if (tab.destroyed || openReqId !== state.paperOpenSeq) return tab;

    tab.savedPage = targetPage;
    tab.savedScaleMode = scaleMode || 'page-width';
    tab.scaleMode = tab.savedScaleMode;
    if (tab.pdfViewer.currentScaleValue !== tab.savedScaleMode) {
      tab.pdfViewer.currentScaleValue = tab.savedScaleMode;
    }

    let targetScrollTop = 0;
    if (targetPage > 1) {
      const slot = tab.pdfViewer.getPageView(targetPage - 1)?.div;
      if (slot) targetScrollTop = Math.max(0, slot.offsetTop - 16);
      for (const pv of tab.pdfViewer._pages || []) {
        if (
          pv &&
          pv.id !== targetPage &&
          (pv.renderingState === RenderingStates.RUNNING || pv.renderingState === RenderingStates.PAUSED)
        ) {
          resetPageView(tab, pv);
        }
      }
    }

    // Position scroll container BEFORE releasing initializing or calling update()
    // so PDFViewer never sees scrollTop=0 and overwrites savedPage back to 1.
    tab.programmaticScrollUntil = performance.now() + 260;
    tab.fastScrolling = false;
    el.pdfScrollContainer.scrollTop = targetScrollTop;
    el.pdfScrollContainer.scrollLeft = 0;
    tab.lastScrollTop = el.pdfScrollContainer.scrollTop;
    tab.savedScrollTop = el.pdfScrollContainer.scrollTop;
    tab.savedPage = targetPage;
    tab.pdfViewer._setCurrentPageNumber(targetPage, false);
    tab.initializing = false;

    const targetView = tab.pdfViewer.getPageView(targetPage - 1);
    const hasRenderedTextLayer = () => {
      const tl = targetView?.div?.querySelector('.textLayer');
      return Boolean(tl && (tl.childNodes.length > 0 || targetView?.textLayer?.renderingDone));
    };
    const textLayerWait = hasRenderedTextLayer()
      ? Promise.resolve(true)
      : waitForEvent(
          tab,
          'textlayerrendered',
          (event) => Number(event.pageNumber) === Number(targetPage),
          2500
        );

    tab.pdfViewer.update();
    onPagesReady?.(tab);

    await waitUntilPageRendered(tab, targetPage);
    if (!hasRenderedTextLayer()) {
      await textLayerWait;
    }
    if (tab.destroyed || openReqId !== state.paperOpenSeq) return tab;
    decoratePages(tab);
    tab.ready = true;
    tab.cold = false;
    markActivity(tab);
    return tab;
  }

  async function renderPage(tab, pageNumber) {
    if (!tab || tab.destroyed) return;
    const pageView = tab.pdfViewer.getPageView(Math.max(0, Number(pageNumber) - 1));
    if (!pageView) return;
    if (pageView.renderingState === RenderingStates.FINISHED && pageHasCanvas(pageView)) return;
    if (
      pageView.renderingState === RenderingStates.RUNNING ||
      pageView.renderingState === RenderingStates.PAUSED
    ) {
      await waitForEvent(
        tab,
        'pagerendered',
        (event) => Number(event.pageNumber) === Number(pageNumber),
        30000
      );
      return;
    }
    if (pageView.renderingState === RenderingStates.FINISHED) pageView.reset();
    try {
      const rendered = waitForEvent(
        tab,
        'pagerendered',
        (event) => Number(event.pageNumber) === Number(pageNumber),
        30000
      );
      tab.pdfViewer.renderingQueue.renderView(pageView);
      await rendered;
    } catch (error) {
      if (!isRenderingCancelled(error)) throw error;
    }
  }

  function setScale(tab, scaleMode) {
    if (!tab || tab.destroyed) return;
    tab.scaleMode = String(scaleMode || 'page-width');
    tab.savedScaleMode = tab.scaleMode;
    tab.pdfViewer.currentScaleValue = tab.scaleMode;
    tab.pdfViewer.update();
    markActivity(tab);
  }

  function getSession(paperId) {
    return tabs.get(paperId) || null;
  }

  async function destroyTab(paperId, expected = null) {
    const tab = tabs.get(paperId);
    if (!tab || (expected && expected !== tab)) return;
    // Detach synchronously. A new session for this ID can start during pdfDoc.destroy().
    tabs.delete(paperId);
    tab.pagesInit?.resolve(null);
    if (activeTab === tab) {
      saveTabView(tab);
      activeTab = null;
      el.pdfPagesList.replaceChildren();
    }
    tab.destroyed = true;
    detachScrollListener(tab);
    detachPdfViewerScroll(tab);
    if (tab.idleTimer) clearTimeout(tab.idleTimer);
    if (tab.fastScrollTimer) clearTimeout(tab.fastScrollTimer);
    tab.thumbnailObserver?.disconnect();
    tab.thumbnailQueue = [];
    tab.outlineAbortController.abort();
    tab.abortController.abort();
    try {
      tab.pdfViewer.setDocument(null);
    } catch (_) {}
    try {
      tab.linkService.setDocument(null, null);
    } catch (_) {}
    for (const pageView of tab.pdfViewer?._pages || []) resetPageView(tab, pageView, { destroy: true });
    try {
      await tab.pdfDoc?.destroy?.();
    } catch (_) {}
    tab.viewerEl.replaceChildren();
    const i = backgroundLru.indexOf(tab);
    if (i >= 0) backgroundLru.splice(i, 1);
  }

  async function destroyAll() {
    await Promise.all([...tabs.keys()].map((id) => destroyTab(id)));
  }

  function getStats(tab = activeTab) {
    const stats = tab?.stats || {};
    return {
      liveCanvases: tab ? liveCanvasCount(tab.viewerEl) : 0,
      renderedPages: stats.renderedPages || 0,
      maxConcurrentRenders: stats.maxConcurrentRenders || 0,
      pausedPages: stats.pausedPages || 0,
      cancelledPages: stats.cancelledPages || 0,
      canvasResets: stats.canvasResets || 0,
      previewCache: tab?.previewCache?.size || 0,
      fastScrolling: Boolean(tab?.fastScrolling),
      tabCacheHits,
      renderingPages: tab?.activeRenders || 0,
      pendingPages: 0,
    };
  }

  return {
    tabs,
    setPage: (tab, page) => tab.pdfViewer._setCurrentPageNumber(page, false),
    get activeTab() {
      return activeTab;
    },
    getSession,
    hasReady: (paperId, pdfPath) => {
      const tab = tabs.get(paperId);
      return Boolean(tab && !tab.destroyed && tab.ready && tab.pdfPath === pdfPath);
    },
    openLoaded,
    activate,
    deactivateActive,
    destroyTab,
    destroyAll,
    renderPage,
    setScale,
    trimPageBuffer,
    _trimPageBuffer: (tab, keepRecent = PAGE_BUFFER_KEEP_RECENT) => trimPageBuffer(tab, keepRecent),
    getStats,
  };
}
