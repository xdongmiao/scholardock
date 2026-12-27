export function setupReaderNavigation({ state, el, scrollToPage, annotations }) {
  let outlineNodeCache = [];
  let thumbnailNodeCache = [];
  let lastActiveOutlineNode = null;
  let lastActiveThumbnailNode = null;
  let thumbnailTab = null;

  function clearNavigationPanels({ loadingText = '' } = {}) {
    if (thumbnailTab) {
      thumbnailTab.thumbnailObserver?.disconnect();
      thumbnailTab.thumbnailQueue = [];
      thumbnailTab = null;
    }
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

    const activeThumbnail =
      thumbnailNodeCache.find((node) => Number(node.dataset.page) === currentPage) || null;
    if (lastActiveThumbnailNode && lastActiveThumbnailNode !== activeThumbnail) {
      lastActiveThumbnailNode.classList.remove('active');
    }
    if (activeThumbnail && lastActiveThumbnailNode !== activeThumbnail)
      activeThumbnail.classList.add('active');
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

  async function renderOutline(targetTab = state.currentRenderState) {
    const tab = targetTab;
    const doc = tab?.pdfDoc;
    if (!el.readerOutlinePanel || !doc || !tab || tab.destroyed) return;
    const outline = tab.outlineCache?.outline || (await doc.getOutline().catch(() => null));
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
        row.style.paddingLeft = depth * 12 + 'px';
        const hasChildren = Array.isArray(item.items) && item.items.length > 0;
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'outline-toggle';
        toggle.textContent = hasChildren ? '▸' : '';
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
            toggle.textContent = collapsed ? '▸' : '▾';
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
          await Promise.all(
            batch.map(async ({ item, button }) => {
              if (tab.outlineCache.resolved.has(item)) {
                button.dataset.page = String(tab.outlineCache.resolved.get(item));
                return;
              }
              const page = await resolveOutlinePage(item.dest, doc);
              if (page && !signal?.aborted && state.currentRenderState === tab) {
                tab.outlineCache.resolved.set(item, page);
                button.dataset.page = String(page);
              }
            })
          );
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
    const sortedCandidates = [...candidatePages]
      .filter((p) => p >= 1 && p <= total)
      .sort((a, b) => a - b);
    const fallbackEntries = [];
    for (const pageNum of sortedCandidates.slice(0, 20)) {
      if (tab.destroyed || state.currentRenderState !== tab || state.pdfDoc !== doc) return;
      try {
        const page = await doc.getPage(pageNum);
        const content = await page.getTextContent();
        const snippet = content.items
          .map((item) => String(item.str || '').trim())
          .filter(Boolean)
          .join(' ')
          .replace(/\s+/g, ' ')
          .slice(0, 64);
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
      if (tab?.previewCache.has(page))
        preview.style.backgroundImage = 'url("' + tab.previewCache.get(page) + '")';
      return;
    }
    const pdfPage = await tab.pdfDoc.getPage(page);
    if (tab.destroyed || thumbnailTab !== tab) return;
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
      if (tab.previewCache.size > 64) tab.previewCache.delete(tab.previewCache.keys().next().value);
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
    void renderThumbnail(tab, next.page, next.preview)
      .catch((error) => {
        if (!tab.destroyed) console.warn('无法生成缩略图', error.message);
      })
      .finally(() => {
        tab.thumbnailRunning = false;
        pumpThumbnailQueue(tab);
      });
  }

  function renderThumbnails(tab = state.currentRenderState) {
    if (!el.readerThumbnailsPanel || !tab || tab.destroyed) return;
    thumbnailTab = tab;
    tab.thumbnailObserver?.disconnect();
    tab.thumbnailQueue = [];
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
      fragment.appendChild(button);
    }
    el.readerThumbnailsPanel.appendChild(fragment);
    thumbnailNodeCache = [...el.readerThumbnailsPanel.querySelectorAll('.thumbnail-item')];
    lastActiveThumbnailNode = null;
    tab.thumbnailObserver =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(
            (entries) => {
              if (thumbnailTab !== tab || tab.destroyed) return;
              for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                const button = entry.target;
                const page = Number(button.getAttribute('data-page'));
                const preview = button.querySelector('.thumbnail-preview');
                if (!tab.previewCache.has(page) && preview) tab.thumbnailQueue.push({ page, preview });
                tab.thumbnailObserver.unobserve(button);
              }
              pumpThumbnailQueue(tab);
            },
            { root: el.readerThumbnailsPanel, rootMargin: '240px 0px' }
          )
        : null;
    const items = [...el.readerThumbnailsPanel.querySelectorAll('.thumbnail-item')];
    if (tab.thumbnailObserver) items.forEach((item) => tab.thumbnailObserver.observe(item));
    else
      items.slice(0, 12).forEach((item) =>
        tab.thumbnailQueue.push({
          page: Number(item.dataset.page),
          preview: item.querySelector('.thumbnail-preview'),
        })
      );
    pumpThumbnailQueue(tab);
    updateNavActivePage(state.currentPage);
  }

  function setReaderNavView(view) {
    state.readerNavView =
      view === 'thumbnails' ? 'thumbnails' : view === 'annotations' ? 'annotations' : 'outline';
    el.btnNavOutline.classList.toggle('active', state.readerNavView === 'outline');
    el.btnNavThumbnails.classList.toggle('active', state.readerNavView === 'thumbnails');
    el.btnNavAnnotations?.classList.toggle('active', state.readerNavView === 'annotations');
    el.readerOutlinePanel.classList.toggle('hidden', state.readerNavView !== 'outline');
    el.readerThumbnailsPanel.classList.toggle('hidden', state.readerNavView !== 'thumbnails');
    el.readerAnnotationsPanel?.classList.toggle('hidden', state.readerNavView !== 'annotations');
    el.outlineSearchInput.placeholder =
      state.readerNavView === 'annotations' ? '搜索本篇批注 / 原文 / #标签...' : '搜索目录...';
    if (state.readerNavView === 'thumbnails') renderThumbnails(state.currentRenderState);
    if (state.readerNavView === 'annotations') annotations.renderPanel();
  }

  function filterOutlineTree(query) {
    const list = el.readerOutlinePanel.querySelector('.outline-list');
    if (!list) return;
    el.readerOutlinePanel.querySelector('.outline-no-match')?.remove();
    const normalized = String(query || '')
      .trim()
      .toLowerCase();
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
      empty.textContent = '目录暂无匹配项';
      el.readerOutlinePanel.appendChild(empty);
    }
  }

  return {
    clearNavigationPanels,
    updateNavActivePage,
    renderOutline,
    renderThumbnails,
    filterOutlineTree,
    setReaderNavView,
  };
}
