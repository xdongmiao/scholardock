import { TextLayer } from '../../node_modules/pdfjs-dist/build/pdf.min.mjs';

export const MAX_CONCURRENT_RENDERS = 2;
export const MAX_LIVE_CANVASES = 18;
export const MAX_PREVIEW_CACHE = 120;
export const PRELOAD_RADIUS = 3;

function isCancelledError(err) {
  return err && (err.name === 'RenderingCancelledException' || /cancel/i.test(String(err.message || err)));
}

export function createPdfScheduler({
  state,
  el,
  doc,
  paper,
  openReqId,
  renderGen,
  scale,
  initialViewport,
  attachRegionCropListeners,
  onActivePage,
  onScrollPageHint,
  onPageRendered,
  previewCache,
  previewOrder,
  previewObjectUrls,
}) {
  const initialPreviewCache = previewCache instanceof Map ? new Map(previewCache) : new Map();
  const initialPreviewOrder = Array.isArray(previewOrder)
    ? previewOrder.filter((page) => initialPreviewCache.has(page))
    : [...initialPreviewCache.keys()];
  const genState = {
    paperId: paper.id,
    openReqId,
    renderGen,
    doc,
    scale,
    initialViewport,
    renderedPages: new Set(),
    renderingPages: new Map(),
    renderTasks: new Map(),
    pendingPages: new Map(),
    visiblePages: new Map(),
    preloadPages: new Set(),
    liveCanvases: new Map(),
    previewCache: initialPreviewCache,
    previewOrder: initialPreviewOrder,
    previewObjectUrls: new Set(previewObjectUrls || []),
    previewTimers: new Map(),
    slotRefs: [],
    isFastScrolling: false,
    scrollSettleTimer: null,
    scrollListener: null,
    programmaticScrollUntil: 0,
    previousScrollTop: null,
    previousScrollTime: 0,
    lastScrollHintPage: null,
    thumbnailsBuilt: false,
    thumbnailRefs: new Map(),
    schedulerTimer: null,
    destroyed: false,
    stats: { maxConcurrentRenders: 0, cancelledPages: 0, canvasResets: 0 },
  };

  const isAlive = () =>
    !genState.destroyed &&
    state.currentRenderState === genState &&
    state.paperOpenSeq === openReqId &&
    state.pdfRenderGen === renderGen &&
    state.pdfDoc === doc;

  function pageWindow() {
    const visible = [...genState.visiblePages.keys()];
    if (visible.length) {
      return {
        min: Math.min(...visible),
        max: Math.max(...visible),
        center: visible.reduce((sum, page) => sum + page, 0) / visible.length,
      };
    }
    const current = Math.max(1, Number(state.currentPage) || 1);
    return { min: current, max: current, center: current };
  }

  function inActiveWindow(pageNum) {
    const window = pageWindow();
    return pageNum >= window.min - PRELOAD_RADIUS && pageNum <= window.max + PRELOAD_RADIUS;
  }

  function releaseCanvas(pageNum) {
    const live = genState.liveCanvases.get(pageNum);
    if (!live) return;
    const { canvas, slot } = live;
    const text = slot.querySelector('.textLayer');
    if (text) text.remove();
    if (canvas.parentNode === slot) canvas.remove();
    canvas.width = 0;
    canvas.height = 0;
    genState.stats.canvasResets += 1;
    genState.liveCanvases.delete(pageNum);
    genState.renderedPages.delete(pageNum);
  }

  function enforceCanvasLru() {
    while (genState.liveCanvases.size > MAX_LIVE_CANVASES) {
      const current = Number(state.currentPage) || 1;
      const candidates = [...genState.liveCanvases.keys()]
        .filter((page) => !genState.visiblePages.has(page) && page !== current)
        .sort((a, b) => Math.abs(b - current) - Math.abs(a - current));
      if (!candidates.length) break;
      releaseCanvas(candidates[0]);
    }
  }

  function attachPreviewImage(slot, preview) {
    let image = slot.querySelector('.pdf-page-preview');
    if (!image) {
      image = document.createElement('img');
      image.className = 'pdf-page-preview';
      image.alt = 'PDF 页面预览';
      image.draggable = false;
      slot.insertBefore(image, slot.firstChild);
    }
    image.src = preview;
    return image;
  }

  function revokePreviewUrl(url) {
    if (typeof url !== 'string' || !url.startsWith('blob:')) return;
    try { URL.revokeObjectURL(url); } catch (_) {}
    genState.previewObjectUrls.delete(url);
  }

  function cachePreviewUrl(pageNum, url, slot) {
    const previous = genState.previewCache.get(pageNum);
    if (previous && previous !== url) revokePreviewUrl(previous);
    genState.previewCache.set(pageNum, url);
    genState.previewOrder = genState.previewOrder.filter((page) => page !== pageNum);
    genState.previewOrder.push(pageNum);
    while (genState.previewOrder.length > MAX_PREVIEW_CACHE) {
      const old = genState.previewOrder.shift();
      const oldUrl = genState.previewCache.get(old);
      revokePreviewUrl(oldUrl);
      genState.previewCache.delete(old);
    }
    attachPreviewImage(slot, url);
    const thumbnail = genState.thumbnailRefs.get(pageNum);
    if (thumbnail) {
      thumbnail.style.backgroundImage = 'url("' + url + '")';
      thumbnail.classList.add('has-preview');
    }
  }

  function schedulePreview(pageNum, canvas, slot) {
    const oldTimer = genState.previewTimers.get(pageNum);
    if (oldTimer) clearTimeout(oldTimer);
    const timer = setTimeout(() => {
      genState.previewTimers.delete(pageNum);
      const buildPreview = () => {
        if (
          !isAlive() ||
          genState.isFastScrolling ||
          genState.renderingPages.size > 0 ||
          genState.liveCanvases.get(pageNum)?.canvas !== canvas
        ) return;
        const maxWidth = 220;
        const ratio = canvas.height / Math.max(1, canvas.width);
        const thumb = document.createElement('canvas');
        thumb.width = maxWidth;
        thumb.height = Math.max(1, Math.round(maxWidth * ratio));
        const ctx = thumb.getContext('2d', { alpha: false });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, thumb.width, thumb.height);
        ctx.drawImage(canvas, 0, 0, thumb.width, thumb.height);
        thumb.toBlob((blob) => {
          thumb.width = 0;
          thumb.height = 0;
          if (
            !blob ||
            !isAlive() ||
            genState.isFastScrolling ||
            genState.liveCanvases.get(pageNum)?.canvas !== canvas
          ) return;
          const url = URL.createObjectURL(blob);
          genState.previewObjectUrls.add(url);
          cachePreviewUrl(pageNum, url, slot);
        }, 'image/jpeg', 0.62);
      };
      if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(buildPreview, { timeout: 500 });
      } else {
        buildPreview();
      }
    }, 220);
    genState.previewTimers.set(pageNum, timer);
  }

  async function renderTextLayer(page, viewport, slot, canvas) {
    if (!isAlive() || genState.isFastScrolling || canvas.parentNode !== slot) return;
    const textContent = await page.getTextContent();
    if (!isAlive() || genState.isFastScrolling || canvas.parentNode !== slot) return;
    const old = slot.querySelector('.textLayer');
    if (old) old.remove();
    const textLayerDiv = document.createElement('div');
    textLayerDiv.className = 'textLayer';
    slot.appendChild(textLayerDiv);
    const textLayer = new TextLayer({
      textContentSource: textContent,
      container: textLayerDiv,
      viewport,
    });
    await textLayer.render();
  }

  async function drawRequest(request) {
    const pageNum = request.pageNum;
    const slotEl = request.slotEl;
    const page = await doc.getPage(pageNum);
    if (!isAlive() || request.cancelled || (!request.mustKeep && !inActiveWindow(pageNum))) return;

    const viewport = page.getViewport({ scale: genState.scale || 1.25 });
    const dpr = window.devicePixelRatio || 1;
    slotEl.style.width = Math.floor(viewport.width) + 'px';
    slotEl.style.height = Math.floor(viewport.height) + 'px';
    slotEl.style.setProperty('--scale-factor', String(viewport.scale));

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
    canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
    canvas.style.width = Math.floor(viewport.width) + 'px';
    canvas.style.height = Math.floor(viewport.height) + 'px';
    canvas.dataset.dpr = String(dpr);
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null;
    const renderTask = page.render({ canvasContext: ctx, transform, viewport });
    genState.renderTasks.set(pageNum, renderTask);
    request.renderTask = renderTask;

    try {
      await renderTask.promise;
    } finally {
      if (genState.renderTasks.get(pageNum) === renderTask) genState.renderTasks.delete(pageNum);
    }
    if (!isAlive() || request.cancelled || (!request.mustKeep && !inActiveWindow(pageNum))) {
      canvas.width = 0;
      canvas.height = 0;
      return;
    }

    const oldCanvas = [...slotEl.querySelectorAll('canvas')];
    slotEl.insertBefore(canvas, slotEl.firstChild);
    for (const old of oldCanvas) {
      if (old !== canvas) {
        old.width = 0;
        old.height = 0;
        old.remove();
      }
    }
    genState.liveCanvases.set(pageNum, { canvas, slot: slotEl });
    genState.renderedPages.add(pageNum);
    schedulePreview(pageNum, canvas, slotEl);
    enforceCanvasLru();
    onPageRendered?.(pageNum);

    const textPromise = renderTextLayer(page, viewport, slotEl, canvas);
    if (request.waitForText) {
      await textPromise;
    } else {
      textPromise.catch((err) => {
        if (!isCancelledError(err) && isAlive()) console.warn('PDF text layer failed', pageNum, err);
      });
    }
  }

  function sortRequests() {
    const window = pageWindow();
    return [...genState.pendingPages.values()].sort((a, b) => {
      if (a.priority !== b.priority) return a.priority ? -1 : 1;
      const aVisible = genState.visiblePages.has(a.pageNum);
      const bVisible = genState.visiblePages.has(b.pageNum);
      if (aVisible !== bVisible) return aVisible ? -1 : 1;
      const aDistance = Math.abs(a.pageNum - window.center);
      const bDistance = Math.abs(b.pageNum - window.center);
      return aDistance - bDistance;
    });
  }

  function pump(visibleOnly = false) {
    if (!isAlive() || genState.isFastScrolling) return;
    while (genState.renderingPages.size < MAX_CONCURRENT_RENDERS && genState.pendingPages.size) {
      const requests = sortRequests();
      const request = visibleOnly
        ? requests.find((item) => genState.visiblePages.has(item.pageNum))
        : requests[0];
      if (!request) break;
      genState.pendingPages.delete(request.pageNum);
      if (genState.renderedPages.has(request.pageNum) && genState.liveCanvases.has(request.pageNum)) {
        request.resolve();
        continue;
      }
      const job = drawRequest(request)
        .then(() => request.resolve())
        .catch((err) => {
          if (!isCancelledError(err) && isAlive()) {
            console.warn('PDF page render failed', request.pageNum, err);
          }
          request.resolve();
        })
        .finally(() => {
          if (genState.renderingPages.get(request.pageNum) === request) genState.renderingPages.delete(request.pageNum);
          pump();
        });
      genState.renderingPages.set(request.pageNum, request);
      genState.stats.maxConcurrentRenders = Math.max(genState.stats.maxConcurrentRenders, genState.renderingPages.size);
    }
  }

  function schedule(preferVisible = false) {
    if (genState.isFastScrolling && !preferVisible) return;
    if (preferVisible) {
      if (genState.schedulerTimer) clearTimeout(genState.schedulerTimer);
      genState.schedulerTimer = null;
      pump();
      return;
    }
    if (genState.schedulerTimer) return;
    genState.schedulerTimer = setTimeout(() => {
      genState.schedulerTimer = null;
      pump();
    }, 80);
  }

  function cancelOutsideWindow() {
    for (const [pageNum, request] of genState.pendingPages) {
      if (!request.mustKeep && !inActiveWindow(pageNum)) {
        request.cancelled = true;
        genState.pendingPages.delete(pageNum);
        request.resolve();
      }
    }
    for (const [pageNum, request] of genState.renderingPages) {
      if (!request.mustKeep && !inActiveWindow(pageNum)) {
        request.cancelled = true;
        genState.renderingPages.delete(pageNum);
        request.resolve();
        const task = genState.renderTasks.get(pageNum);
        if (task) {
          genState.stats.cancelledPages += 1;
          try { task.cancel(); } catch (_) {}
        }
      }
    }
  }

  function updatePreload() {
    const window = pageWindow();
    genState.preloadPages.clear();
    for (let page = Math.max(1, window.min - PRELOAD_RADIUS); page <= Math.min(state.totalPages, window.max + PRELOAD_RADIUS); page++) {
      genState.preloadPages.add(page);
      const slot = el.pdfPagesList.querySelector('.pdf-page-slot[data-page="' + page + '"]');
      if (slot && !genState.renderedPages.has(page) && !genState.pendingPages.has(page) && !genState.renderingPages.has(page)) {
        queue(page, slot, { mustKeep: false, waitForText: false });
      }
    }
  }

  function queue(pageNum, slotEl, options = {}) {
    if (!isAlive() || !slotEl) return Promise.resolve();
    if (genState.renderedPages.has(pageNum) && genState.liveCanvases.has(pageNum)) return Promise.resolve();
    const existing = genState.pendingPages.get(pageNum);
    if (existing) {
      existing.mustKeep = existing.mustKeep || Boolean(options.mustKeep);
      existing.waitForText = existing.waitForText || Boolean(options.waitForText);
      existing.priority = existing.priority || Boolean(options.priority);
      schedule(Boolean(options.mustKeep));
      return existing.promise;
    }
    const running = genState.renderingPages.get(pageNum);
    if (running) return running.promise;
    let resolveRequest;
    const promise = new Promise((resolve) => { resolveRequest = resolve; });
    const request = {
      pageNum,
      slotEl,
      mustKeep: Boolean(options.mustKeep),
      waitForText: Boolean(options.waitForText),
      priority: Boolean(options.priority),
      cancelled: false,
      resolve: resolveRequest,
      promise,
      renderTask: null,
    };
    genState.pendingPages.set(pageNum, request);
    schedule(Boolean(options.mustKeep));
    return promise;
  }

  function onEntries(entries) {
    let changed = false;
    for (const entry of entries) {
      const pageNum = Number(entry.target.dataset.page);
      if (!pageNum) continue;
      if (entry.isIntersecting && entry.intersectionRatio > 0) {
        genState.visiblePages.set(pageNum, entry.intersectionRatio);
        const slot = entry.target;
        if (!genState.isFastScrolling && !genState.renderedPages.has(pageNum) && !genState.pendingPages.has(pageNum) && !genState.renderingPages.has(pageNum)) {
          queue(pageNum, slot, { mustKeep: false, waitForText: false });
        }
        changed = true;
      } else if (genState.visiblePages.delete(pageNum)) {
        changed = true;
      }
    }
    if (!changed) return;
    cancelOutsideWindow();
    if (genState.isFastScrolling) return;
    updatePreload();
    pump(true);
    schedule(false);
  }

  function focusPage(pageNum) {
    if (genState.scrollSettleTimer) clearTimeout(genState.scrollSettleTimer);
    genState.scrollSettleTimer = null;
    genState.isFastScrolling = false;
    genState.programmaticScrollUntil = performance.now() + 1000;
    if (!isAlive()) return Promise.resolve();
    genState.visiblePages.clear();
    genState.visiblePages.set(pageNum, 1);
    updatePreload();
    cancelOutsideWindow();
    const slot = el.pdfPagesList.querySelector('.pdf-page-slot[data-page="' + pageNum + '"]');
    const promise = slot ? queue(pageNum, slot, { priority: true }) : Promise.resolve();
    pump(true);
    schedule(false);
    return promise;
  }

  function pageForScrollTop(scrollTop) {
    const target = Math.max(0, Number(scrollTop) || 0) + 16;
    const slots = genState.slotRefs;
    if (!slots.length) return null;
    let low = 0;
    let high = slots.length - 1;
    let best = 0;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (slots[mid].offsetTop <= target) {
        best = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return Number(slots[best].dataset.page) || null;
  }

  function updateScrollPageHint() {
    const page = pageForScrollTop(el.pdfScrollContainer.scrollTop);
    if (!page || page === genState.lastScrollHintPage) return;
    genState.lastScrollHintPage = page;
    state.currentPage = page;
    el.pageJumpInput.value = String(page);
    onScrollPageHint?.(page);
  }

  function armScrollSettleTimer() {
    if (genState.scrollSettleTimer) clearTimeout(genState.scrollSettleTimer);
    genState.scrollSettleTimer = setTimeout(() => {
      genState.scrollSettleTimer = null;
      genState.isFastScrolling = false;
      updateScrollPageHint();
      updatePreload();
      cancelOutsideWindow();
      pump(true);
      schedule(false);
    }, 85);
  }

  function handleScroll() {
    const now = performance.now();
    const top = el.pdfScrollContainer.scrollTop;
    const previousTop = genState.previousScrollTop ?? top;
    const previousTime = genState.previousScrollTime || now;
    const delta = Math.abs(top - previousTop);
    const dt = Math.max(1, now - previousTime);
    genState.previousScrollTop = top;
    genState.previousScrollTime = now;
    updateScrollPageHint();
    if (now <= genState.programmaticScrollUntil) return;
    const velocity = delta / dt;
    if (delta > 180 || velocity > 1.4) {
      genState.isFastScrolling = true;
    }
    if (genState.isFastScrolling) {
      cancelOutsideWindow();
      armScrollSettleTimer();
    }
  }

  function build() {
    el.pdfPagesList.replaceChildren();
    for (let pageNum = 1; pageNum <= state.totalPages; pageNum++) {
      const slot = document.createElement('div');
      slot.className = 'pdf-page-slot';
      slot.dataset.page = String(pageNum);
      slot.dataset.paperId = paper.id;
      slot.dataset.openSeq = String(openReqId);
      slot.dataset.renderGen = String(renderGen);
      if (initialViewport) {
        slot.style.width = Math.floor(initialViewport.width) + 'px';
        slot.style.height = Math.floor(initialViewport.height) + 'px';
      }
      slot.style.setProperty('--scale-factor', String(genState.scale || 1.25));
      const cachedPreview = genState.previewCache.get(pageNum);
      if (cachedPreview) attachPreviewImage(slot, cachedPreview);
      const badge = document.createElement('span');
      badge.className = 'pdf-page-badge';
      badge.textContent = 'P.' + pageNum;
      slot.appendChild(badge);
      attachRegionCropListeners(slot, pageNum, paper, openReqId);
      el.pdfPagesList.appendChild(slot);
      genState.slotRefs.push(slot);
    }

    state.pageObserver = new IntersectionObserver(onEntries, {
      root: el.pdfScrollContainer,
      rootMargin: '0px',
      threshold: [0, 0.15, 0.5, 0.9],
    });
    state.activePageObserver = new IntersectionObserver((entries) => {
      if (genState.isFastScrolling || performance.now() <= genState.programmaticScrollUntil) return;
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
        onActivePage(bestPage);
      }
    }, { root: el.pdfScrollContainer, threshold: [0.25, 0.5, 0.75] });

    for (const slot of el.pdfPagesList.querySelectorAll('.pdf-page-slot')) {
      state.pageObserver.observe(slot);
      state.activePageObserver.observe(slot);
    }
    el.pdfScrollContainer.addEventListener('scroll', handleScroll, { passive: true });
    genState.scrollListener = handleScroll;
    updatePreload();
    return genState;
  }

  function cancelAll({ preservePreviews = false } = {}) {
    genState.destroyed = true;
    if (genState.schedulerTimer) clearTimeout(genState.schedulerTimer);
    if (genState.scrollSettleTimer) clearTimeout(genState.scrollSettleTimer);
    for (const timer of genState.previewTimers.values()) clearTimeout(timer);
    genState.previewTimers.clear();
    if (genState.scrollListener) {
      el.pdfScrollContainer.removeEventListener('scroll', genState.scrollListener);
      genState.scrollListener = null;
    }
    if (state.pageObserver) state.pageObserver.disconnect();
    if (state.activePageObserver) state.activePageObserver.disconnect();
    for (const task of genState.renderTasks.values()) {
      try { task.cancel(); } catch (_) {}
    }
    for (const request of genState.renderingPages.values()) request.resolve();
    for (const live of genState.liveCanvases.values()) {
      live.canvas.width = 0;
      live.canvas.height = 0;
    }
    genState.renderTasks.clear();
    for (const request of genState.pendingPages.values()) request.resolve();
    genState.pendingPages.clear();
    genState.renderingPages.clear();
    genState.liveCanvases.clear();
    genState.renderedPages.clear();
    if (!preservePreviews) {
      for (const url of new Set([...genState.previewObjectUrls, ...genState.previewCache.values()])) {
        revokePreviewUrl(url);
      }
      genState.previewObjectUrls.clear();
      genState.previewCache.clear();
      genState.previewOrder = [];
    }
  }


  return {
    genState,
    build,
    queue,
    cancelAll,
    pump,
    updatePreload,
    focusPage,
  };
}
