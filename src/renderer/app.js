import {
  getDocument,
  GlobalWorkerOptions,
  TextLayer,
} from '../../node_modules/pdfjs-dist/build/pdf.min.mjs';

GlobalWorkerOptions.workerSrc = new URL(
  '../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

const api = window.scholarDock;

const state = {
  config: {},
  zoteroLibrary: { connected: false, collections: [], items: [] },
  localLibrary: { collections: [], items: [] },
  bindings: {},
  zoteroPing: { running: false },

  selectedCollectionId: 'all', // 'all' | 'local' | 'bound' | 'col:<id>'
  searchQuery: '',
  activePaper: null,

  pdfDoc: null,
  totalPages: 0,
  currentPage: 1,
  scaleMode: 'page-width', // 'page-width' or number string
  numericScale: 1.25,
  renderedPages: new Set(),
  renderingPages: new Map(),
  pageObserver: null,
  activePageObserver: null,

  cropMode: false,
  pendingSelection: null, // { text, page }

  notePath: '',
  notePreviewMode: false,
  noteSaveTimer: null,

  aiState: {
    provider: 'gemini',
    url: '',
    isSpecificThread: false,
  },
};

// ==================== DOM ELEMENTS ====================
const el = {
  leftPane: document.getElementById('left-pane'),
  rightPane: document.getElementById('right-pane'),
  splitterLeft: document.getElementById('splitter-left'),
  splitterRight: document.getElementById('splitter-right'),
  splitterNotes: document.getElementById('splitter-notes'),

  zoteroBadge: document.getElementById('zotero-status-badge'),
  btnRefreshLib: document.getElementById('btn-refresh-lib'),
  btnOpenSettings: document.getElementById('btn-open-settings'),
  searchInput: document.getElementById('search-input'),
  btnImportPdf: document.getElementById('btn-import-pdf'),
  collectionTree: document.getElementById('collection-tree'),
  paperListTitle: document.getElementById('paper-list-title'),
  paperCountBadge: document.getElementById('paper-count-badge'),
  paperList: document.getElementById('paper-list'),

  activePaperTitle: document.getElementById('active-paper-title'),
  btnPrevPage: document.getElementById('btn-prev-page'),
  btnNextPage: document.getElementById('btn-next-page'),
  pageJumpInput: document.getElementById('page-jump-input'),
  pageTotalLabel: document.getElementById('page-total-label'),
  btnZoomOut: document.getElementById('btn-zoom-out'),
  btnZoomIn: document.getElementById('btn-zoom-in'),
  zoomSelect: document.getElementById('zoom-select'),
  btnCropMode: document.getElementById('btn-crop-mode'),
  btnSendFullPdf: document.getElementById('btn-send-full-pdf'),
  btnToggleNotes: document.getElementById('btn-toggle-notes'),

  contextStrip: document.getElementById('context-bridge-bar'),
  contextStripText: document.getElementById('context-strip-text'),
  btnCopyPdfPath: document.getElementById('btn-copy-pdf-path'),
  btnRevealPdf: document.getElementById('btn-reveal-pdf'),

  pdfScrollContainer: document.getElementById('pdf-scroll-container'),
  emptyGuide: document.getElementById('empty-reader-guide'),
  pdfPagesList: document.getElementById('pdf-pages-list'),
  selectionToolbar: document.getElementById('selection-toolbar'),

  notesDrawer: document.getElementById('notes-drawer'),
  noteFileLabel: document.getElementById('note-file-label'),
  chkSaveCropNote: document.getElementById('chk-save-crop-note'),
  btnCaptureAiReply: document.getElementById('btn-capture-ai-reply'),
  btnToggleNotePreview: document.getElementById('btn-toggle-note-preview'),
  btnRevealNote: document.getElementById('btn-reveal-note'),
  noteEditor: document.getElementById('note-editor'),
  notePreview: document.getElementById('note-preview'),

  providerTabs: document.querySelectorAll('.provider-tab'),
  btnAiBack: document.getElementById('btn-ai-back'),
  btnAiForward: document.getElementById('btn-ai-forward'),
  btnAiReload: document.getElementById('btn-ai-reload'),
  btnAiNewChat: document.getElementById('btn-ai-newchat'),
  btnAiExternal: document.getElementById('btn-ai-external'),
  sessionBindIndicator: document.getElementById('session-bind-indicator'),
  btnBindSession: document.getElementById('btn-bind-session'),
  btnUnbindSession: document.getElementById('btn-unbind-session'),
  aiMount: document.getElementById('ai-webview-mount'),

  settingsModal: document.getElementById('settings-modal'),
  btnCloseSettings: document.getElementById('btn-close-settings'),
  btnCancelSettings: document.getElementById('btn-cancel-settings'),
  btnSaveSettings: document.getElementById('btn-save-settings'),
  cfgZoteroDir: document.getElementById('cfg-zotero-dir'),
  cfgZoteroAttDir: document.getElementById('cfg-zotero-att-dir'),
  cfgNotesDir: document.getElementById('cfg-notes-dir'),
  cfgAiProxy: document.getElementById('cfg-ai-proxy'),
  btnPickZoteroDir: document.getElementById('btn-pick-zotero-dir'),
  btnPickAttDir: document.getElementById('btn-pick-att-dir'),
  btnPickNotesDir: document.getElementById('btn-pick-notes-dir'),
  cfgAutoSwitchSession: document.getElementById('cfg-auto-switch-session'),
  cfgAutoBindSession: document.getElementById('cfg-auto-bind-session'),

  toastContainer: document.getElementById('toast-container'),
};

// ==================== TOAST HELPER ====================
function showToast(msg, durationMs = 2800) {
  const div = document.createElement('div');
  div.className = 'toast-msg';
  div.textContent = msg;
  el.toastContainer.appendChild(div);
  setTimeout(() => {
    div.remove();
  }, durationMs);
}

// ==================== LAYOUT & AI BOUNDS SYNC ====================
function applySavedLayout() {
  if (state.config.leftPaneWidth) {
    el.leftPane.style.width = `${state.config.leftPaneWidth}px`;
  }
  if (state.config.rightPaneWidth) {
    el.rightPane.style.width = `${state.config.rightPaneWidth}px`;
  }
  if (state.config.notesDrawerHeight) {
    el.notesDrawer.style.height = `${state.config.notesDrawerHeight}px`;
  }
  const open = state.config.notesDrawerOpen !== false;
  el.notesDrawer.classList.toggle('hidden', !open);
  el.splitterNotes.classList.toggle('hidden', !open);
}

function syncAiBounds() {
  const rect = el.aiMount.getBoundingClientRect();
  if (rect.width > 20 && rect.height > 20) {
    api.setAiBounds({
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
    });
  }
}

function setupSplitters() {
  // Left vertical splitter
  const bindDrag = (splitterEl, onMove, onDone) => {
    splitterEl.addEventListener('mousedown', (e) => {
      e.preventDefault();
      splitterEl.classList.add('dragging');
      // Hide selection bar during resize
      hideSelectionToolbar();
      const moveHandler = (ev) => onMove(ev);
      const upHandler = () => {
        splitterEl.classList.remove('dragging');
        window.removeEventListener('mousemove', moveHandler);
        window.removeEventListener('mouseup', upHandler);
        if (onDone) onDone();
      };
      window.addEventListener('mousemove', moveHandler);
      window.addEventListener('mouseup', upHandler);
    });
  };

  bindDrag(
    el.splitterLeft,
    (ev) => {
      const w = Math.min(480, Math.max(210, ev.clientX));
      el.leftPane.style.width = `${w}px`;
      syncAiBounds();
    },
    () => {
      const leftPaneWidth = Math.round(el.leftPane.getBoundingClientRect().width);
      api.updateConfig({ leftPaneWidth });
      if (state.pdfDoc && state.scaleMode === 'page-width') {
        rerenderAllPdfPages();
      }
    }
  );

  bindDrag(
    el.splitterRight,
    (ev) => {
      const w = Math.min(900, Math.max(320, window.innerWidth - ev.clientX));
      el.rightPane.style.width = `${w}px`;
      syncAiBounds();
    },
    () => {
      const rightPaneWidth = Math.round(el.rightPane.getBoundingClientRect().width);
      api.updateConfig({ rightPaneWidth });
      syncAiBounds();
      if (state.pdfDoc && state.scaleMode === 'page-width') {
        rerenderAllPdfPages();
      }
    }
  );

  bindDrag(
    el.splitterNotes,
    (ev) => {
      const centerRect = document.getElementById('center-pane').getBoundingClientRect();
      const h = Math.min(centerRect.height * 0.68, Math.max(110, centerRect.bottom - ev.clientY));
      el.notesDrawer.style.height = `${Math.round(h)}px`;
    },
    () => {
      const notesDrawerHeight = Math.round(el.notesDrawer.getBoundingClientRect().height);
      api.updateConfig({ notesDrawerHeight });
    }
  );

  const ro = new ResizeObserver(() => syncAiBounds());
  ro.observe(el.aiMount);
  window.addEventListener('resize', () => syncAiBounds());
}

// ==================== LIBRARY & COLLECTIONS ====================
function getAllPapersCombined() {
  const zItems = (state.zoteroLibrary && state.zoteroLibrary.items) || [];
  const lItems = (state.localLibrary && state.localLibrary.items) || [];
  return [...lItems, ...zItems];
}

function updateZoteroStatusBadge() {
  if (state.zoteroLibrary && state.zoteroLibrary.connected) {
    const count = state.zoteroLibrary.items.length;
    const live = state.zoteroPing && state.zoteroPing.running ? ' · 客户端在线' : '';
    el.zoteroBadge.textContent = `Zotero 已连接 (${count})${live}`;
    el.zoteroBadge.className = 'status-pill status-ok';
  } else {
    el.zoteroBadge.textContent = '未连接 Zotero (点 ⚙ 配置或直接导入 PDF)';
    el.zoteroBadge.className = 'status-pill status-warn';
  }
}

function buildCollectionHierarchy(collections) {
  const byParent = new Map();
  for (const c of collections) {
    const key = c.parentId || '__root__';
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(c);
  }
  const result = [];
  const walk = (parentId, depth) => {
    const list = byParent.get(parentId) || [];
    for (const item of list) {
      result.push({ ...item, depth });
      walk(item.id, depth + 1);
    }
  };
  walk('__root__', 0);
  return result;
}

function collectDescendantCollectionIds(rootId, collections) {
  const set = new Set([rootId]);
  let added = true;
  while (added) {
    added = false;
    for (const c of collections) {
      if (c.parentId && set.has(c.parentId) && !set.has(c.id)) {
        set.add(c.id);
        added = true;
      }
    }
  }
  return set;
}

function renderCollections() {
  el.collectionTree.innerHTML = '';

  const fixedEntries = [
    { id: 'all', label: '🗂 全部文献', depth: 0 },
    { id: 'bound', label: '🔗 已绑定 AI 会话', depth: 0 },
    { id: 'local', label: '📥 本地独立导入', depth: 0 },
  ];

  const zCols = buildCollectionHierarchy((state.zoteroLibrary && state.zoteroLibrary.collections) || []);
  const allEntries = [
    ...fixedEntries,
    ...zCols.map((c) => ({ id: c.id, label: `📁 ${c.name}`, depth: c.depth })),
  ];

  for (const entry of allEntries) {
    const li = document.createElement('li');
    li.className = `collection-item${state.selectedCollectionId === entry.id ? ' active' : ''}`;
    li.style.paddingLeft = `${12 + entry.depth * 14}px`;
    li.textContent = entry.label;
    li.addEventListener('click', () => {
      state.selectedCollectionId = entry.id;
      el.paperListTitle.textContent = entry.label.replace(/^[^\s]+\s/, '');
      renderCollections();
      renderPaperList();
    });
    el.collectionTree.appendChild(li);
  }
}

function getFilteredPapers() {
  let list = getAllPapersCombined();

  if (state.selectedCollectionId === 'local') {
    list = list.filter((p) => p.source === 'local');
  } else if (state.selectedCollectionId === 'bound') {
    list = list.filter((p) => {
      const b = state.bindings[p.id];
      return b && b.sessions && Object.keys(b.sessions).length > 0;
    });
  } else if (state.selectedCollectionId.startsWith('col:')) {
    const matchingCols = collectDescendantCollectionIds(
      state.selectedCollectionId,
      (state.zoteroLibrary && state.zoteroLibrary.collections) || []
    );
    list = list.filter((p) => (p.collections || []).some((cid) => matchingCols.has(cid)));
  }

  const q = state.searchQuery.trim().toLowerCase();
  if (q) {
    list = list.filter((p) => {
      const hay = [
        p.title,
        (p.authors || []).join(' '),
        p.year,
        p.venue,
        (p.tags || []).join(' '),
        p.doi,
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }
  return list;
}

function renderPaperList() {
  const papers = getFilteredPapers();
  el.paperCountBadge.textContent = String(papers.length);
  el.paperList.innerHTML = '';

  if (papers.length === 0) {
    const empty = document.createElement('div');
    empty.style.padding = '20px 12px';
    empty.style.color = '#94a3b8';
    empty.style.textAlign = 'center';
    empty.style.lineHeight = '1.6';
    empty.innerHTML =
      '暂无匹配文献。<br/>可点击上方 <strong>+ 导入 PDF</strong>、将 PDF 文件直接拖入此处，或在 <strong>⚙ 设置</strong> 中指定 Zotero 数据目录。';
    el.paperList.appendChild(empty);
    return;
  }

  for (const paper of papers) {
    const card = document.createElement('div');
    card.className = `paper-card${state.activePaper && state.activePaper.id === paper.id ? ' active' : ''}`;

    const titleDiv = document.createElement('div');
    titleDiv.className = 'paper-card-title';
    titleDiv.textContent = paper.title;

    const metaDiv = document.createElement('div');
    metaDiv.className = 'paper-card-meta';

    const authorShort =
      paper.authors && paper.authors.length
        ? `${paper.authors[0]}${paper.authors.length > 1 ? ' 等' : ''}`
        : paper.source === 'local'
        ? '本地 PDF'
        : '未知作者';
    const leftMeta = document.createElement('span');
    leftMeta.style.overflow = 'hidden';
    leftMeta.style.textOverflow = 'ellipsis';
    leftMeta.style.whiteSpace = 'nowrap';
    leftMeta.textContent = [authorShort, paper.year].filter(Boolean).join(' · ');

    const badges = document.createElement('div');
    badges.className = 'paper-badges';

    const binding = state.bindings[paper.id];
    const hasAiBound = binding && binding.sessions && Object.keys(binding.sessions).length > 0;
    if (hasAiBound) {
      const b = document.createElement('span');
      b.className = 'mini-badge ai-bound';
      b.textContent = '🔗 AI';
      b.title = '已绑定专属网页端 AI 会话';
      badges.appendChild(b);
    }

    const pdfBadge = document.createElement('span');
    pdfBadge.className = `mini-badge ${paper.pdfExists ? 'pdf-ok' : 'pdf-missing'}`;
    pdfBadge.textContent = paper.pdfExists ? 'PDF' : '无附件';
    badges.appendChild(pdfBadge);

    metaDiv.appendChild(leftMeta);
    metaDiv.appendChild(badges);

    card.appendChild(titleDiv);
    card.appendChild(metaDiv);

    card.addEventListener('click', () => selectAndOpenPaper(paper));
    card.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (paper.source === 'local') {
        if (confirm(`确定从独立导入列表中移除《${paper.title}》吗？（不会删除原 PDF 与已写笔记）`)) {
          api.removeLocalItem(paper.id).then((res) => {
            state.localLibrary = res.localLibrary;
            renderPaperList();
          });
        }
      } else if (paper.pdfPath) {
        api.revealFile(paper.pdfPath);
      }
    });

    el.paperList.appendChild(card);
  }
}

// ==================== PDF.JS READER, QUOTE & CROP ====================
function setReaderControlsEnabled(enabled) {
  el.btnPrevPage.disabled = !enabled;
  el.btnNextPage.disabled = !enabled;
  el.pageJumpInput.disabled = !enabled;
  el.btnZoomOut.disabled = !enabled;
  el.btnZoomIn.disabled = !enabled;
  el.zoomSelect.disabled = !enabled;
  el.btnCropMode.disabled = !enabled;
  el.btnSendFullPdf.disabled = !enabled;
}

async function selectAndOpenPaper(paper) {
  state.activePaper = paper;
  renderPaperList();
  hideSelectionToolbar();

  el.activePaperTitle.textContent = paper.title;
  el.activePaperTitle.title = paper.title;

  try {
    const openRes = await api.openPaper(paper);
    state.bindings = openRes.allBindings || state.bindings;

    // Load note into editor
    state.notePath = openRes.note.notePath;
    el.noteFileLabel.textContent = openRes.note.notePath.split(/[/\\]/).pop();
    el.noteFileLabel.title = openRes.note.notePath;
    el.noteEditor.disabled = false;
    el.noteEditor.value = openRes.note.content;
    el.btnCaptureAiReply.disabled = false;
    el.btnToggleNotePreview.disabled = false;
    el.btnRevealNote.disabled = false;
    if (state.notePreviewMode) {
      renderNotePreview();
    }

    updateSessionBindUi();
    if (openRes.aiSwitch && openRes.aiSwitch.switched) {
      showToast('🔗 右侧已自动切换到本文献上次绑定的专属 AI 会话');
    }

    // Load PDF if available
    if (!paper.pdfPath || !paper.pdfExists) {
      clearPdfViewer();
      el.emptyGuide.classList.remove('hidden');
      el.contextStrip.classList.add('hidden');
      showToast('该 Zotero 条目暂无本地 PDF 附件（若使用坚果云链接模式，请在 ⚙ 设置中配置链接附件根目录）', 4000);
      return;
    }

    el.contextStrip.classList.remove('hidden');
    el.contextStripText.textContent = `当前 PDF: ${paper.pdfPath}`;

    const savedScale = (openRes.binding && openRes.binding.scale) || 'page-width';
    state.scaleMode = savedScale;
    if (savedScale !== 'page-width' && !Number.isNaN(Number(savedScale))) {
      state.numericScale = Number(savedScale);
    }
    el.zoomSelect.value = [...el.zoomSelect.options].some((o) => o.value === String(savedScale))
      ? String(savedScale)
      : 'page-width';

    const targetPage = Math.max(1, Number((openRes.binding && openRes.binding.lastPage) || 1));
    await loadPdfFromPath(paper.pdfPath, targetPage);
  } catch (err) {
    showToast(`打开文献失败: ${err.message || err}`);
  }
}

function clearPdfViewer() {
  if (state.pageObserver) {
    state.pageObserver.disconnect();
    state.pageObserver = null;
  }
  if (state.activePageObserver) {
    state.activePageObserver.disconnect();
    state.activePageObserver = null;
  }
  if (state.pdfDoc) {
    state.pdfDoc.destroy();
    state.pdfDoc = null;
  }
  state.renderedPages.clear();
  state.renderingPages.clear();
  state.totalPages = 0;
  state.currentPage = 1;
  el.pdfPagesList.innerHTML = '';
  el.pageTotalLabel.textContent = '0';
  el.pageJumpInput.value = '1';
  setReaderControlsEnabled(false);
}

async function computeTargetScale(firstPage) {
  if (state.scaleMode !== 'page-width') {
    return state.numericScale || 1.25;
  }
  const baseVp = firstPage.getViewport({ scale: 1 });
  const containerWidth = Math.max(320, el.pdfScrollContainer.clientWidth - 44);
  const fit = containerWidth / baseVp.width;
  return Math.min(2.6, Math.max(0.6, fit));
}

async function loadPdfFromPath(pdfPath, initialPage = 1) {
  clearPdfViewer();
  el.emptyGuide.classList.add('hidden');

  const rawBytes = await api.readPdfBytes(pdfPath);
  const loadingTask = getDocument({ data: rawBytes });
  const pdfDoc = await loadingTask.promise;
  state.pdfDoc = pdfDoc;
  state.totalPages = pdfDoc.numPages;
  state.currentPage = Math.min(state.totalPages, Math.max(1, initialPage));

  el.pageTotalLabel.textContent = String(state.totalPages);
  el.pageJumpInput.max = String(state.totalPages);
  el.pageJumpInput.value = String(state.currentPage);
  setReaderControlsEnabled(true);

  await buildPdfPageSlots();
  if (state.currentPage > 1) {
    scrollToPage(state.currentPage, false);
  }
}

async function buildPdfPageSlots() {
  if (!state.pdfDoc) return;
  el.pdfPagesList.innerHTML = '';
  state.renderedPages.clear();
  state.renderingPages.clear();

  const firstPage = await state.pdfDoc.getPage(1);
  const targetScale = await computeTargetScale(firstPage);
  state.numericScale = targetScale;
  const defaultVp = firstPage.getViewport({ scale: targetScale });

  for (let pageNum = 1; pageNum <= state.totalPages; pageNum++) {
    const slot = document.createElement('div');
    slot.className = 'pdf-page-slot';
    slot.dataset.page = String(pageNum);
    slot.style.width = `${Math.floor(defaultVp.width)}px`;
    slot.style.height = `${Math.floor(defaultVp.height)}px`;
    slot.style.setProperty('--scale-factor', String(defaultVp.scale));

    const badge = document.createElement('span');
    badge.className = 'pdf-page-badge';
    badge.textContent = `P.${pageNum}`;
    slot.appendChild(badge);

    attachRegionCropListeners(slot, pageNum);
    el.pdfPagesList.appendChild(slot);
  }

  // Lazy-render visible & nearby pages
  state.pageObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const p = Number(entry.target.dataset.page);
          renderSinglePdfPage(p, entry.target);
        }
      }
    },
    {
      root: el.pdfScrollContainer,
      rootMargin: '900px 0px',
      threshold: 0.01,
    }
  );

  // Track current reading page
  state.activePageObserver = new IntersectionObserver(
    (entries) => {
      let bestPage = null;
      let bestRatio = 0;
      for (const entry of entries) {
        if (entry.isIntersecting && entry.intersectionRatio > bestRatio) {
          bestRatio = entry.intersectionRatio;
          bestPage = Number(entry.target.dataset.page);
        }
      }
      if (bestPage && bestPage !== state.currentPage) {
        state.currentPage = bestPage;
        el.pageJumpInput.value = String(bestPage);
        if (state.activePaper) {
          api.updatePaperProgress(state.activePaper.id, bestPage, state.scaleMode);
        }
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

async function renderSinglePdfPage(pageNum, slotEl) {
  if (!state.pdfDoc || state.renderedPages.has(pageNum) || state.renderingPages.has(pageNum)) {
    return state.renderingPages.get(pageNum);
  }

  const job = (async () => {
    const page = await state.pdfDoc.getPage(pageNum);
    const scale = state.numericScale || 1.25;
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
    slotEl.insertBefore(canvas, slotEl.firstChild);

    const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null;
    await page.render({ canvasContext: ctx, transform, viewport }).promise;

    const textLayerDiv = document.createElement('div');
    textLayerDiv.className = 'textLayer';
    slotEl.appendChild(textLayerDiv);

    const textContent = await page.getTextContent();
    const textLayer = new TextLayer({
      textContentSource: textContent,
      container: textLayerDiv,
      viewport,
    });
    await textLayer.render();

    state.renderedPages.add(pageNum);
    state.renderingPages.delete(pageNum);
  })().catch((err) => {
    state.renderingPages.delete(pageNum);
    console.error('Render PDF page failed:', pageNum, err);
  });

  state.renderingPages.set(pageNum, job);
  return job;
}

async function rerenderAllPdfPages() {
  if (!state.pdfDoc) return;
  const keepPage = state.currentPage;
  if (state.pageObserver) state.pageObserver.disconnect();
  if (state.activePageObserver) state.activePageObserver.disconnect();
  await buildPdfPageSlots();
  scrollToPage(keepPage, false);
}

function scrollToPage(pageNum, smooth = true) {
  if (!state.pdfDoc) return;
  const clamped = Math.min(state.totalPages, Math.max(1, Number(pageNum) || 1));
  const slot = el.pdfPagesList.querySelector(`.pdf-page-slot[data-page="${clamped}"]`);
  if (slot) {
    renderSinglePdfPage(clamped, slot);
    slot.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
    state.currentPage = clamped;
    el.pageJumpInput.value = String(clamped);
  }
}

// ==================== TEXT SELECTION -> QUOTE / EXPLAIN / TRANSLATE / NOTE ====================
function hideSelectionToolbar() {
  el.selectionToolbar.classList.add('hidden');
  state.pendingSelection = null;
}

function detectPageFromNode(node) {
  let curr = node && (node.nodeType === 1 ? node : node.parentElement);
  while (curr && curr !== document.body) {
    if (curr.classList && curr.classList.contains('pdf-page-slot')) {
      return Number(curr.dataset.page) || state.currentPage;
    }
    curr = curr.parentElement;
  }
  return state.currentPage;
}

el.pdfScrollContainer.addEventListener('mouseup', (e) => {
  if (state.cropMode || e.altKey) return;
  setTimeout(() => {
    const sel = window.getSelection();
    const rawText = sel ? sel.toString().replace(/\s+\n/g, '\n').trim() : '';
    if (!rawText || rawText.length < 2) {
      hideSelectionToolbar();
      return;
    }
    // Ensure selection is inside pdfPagesList
    if (!sel.anchorNode || !el.pdfPagesList.contains(sel.anchorNode)) {
      return;
    }
    const page = detectPageFromNode(sel.anchorNode);
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();

    state.pendingSelection = { text: rawText, page };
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
  // Keep text selection alive when clicking toolbar buttons
  e.preventDefault();
});

el.selectionToolbar.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn || !state.pendingSelection || !state.activePaper) return;

  const action = btn.dataset.action;
  const { text, page } = state.pendingSelection;
  hideSelectionToolbar();
  window.getSelection().removeAllRanges();

  if (action === 'note') {
    const quoted = text
      .split(/\r?\n/)
      .map((l) => `> ${l}`)
      .join('\n');
    const block = `#### 📌 原文摘录 ([P.${page}](#page=${page}))\n${quoted}\n`;
    const res = await api.appendNote(state.activePaper, block);
    el.noteEditor.value = res.content;
    if (state.notePreviewMode) renderNotePreview();
    showToast(`📝 已摘录第 ${page} 页片段到底部 Markdown 笔记`);
    return;
  }

  try {
    await api.sendQuoteToAi({
      paper: state.activePaper,
      page,
      selectedText: text,
      mode: action,
    });
    showToast(
      action === 'quote'
        ? `💬 已将第 ${page} 页引用粘贴至右侧输入框，输入你的问题按回车即可`
        : `✨ 已组装第 ${page} 页学术提示词并粘贴至右侧 AI 输入框，按回车即可发送`
    );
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

function attachRegionCropListeners(slotEl, pageNum) {
  slotEl.addEventListener('mousedown', async (e) => {
    // Trigger crop either when Crop Mode button is active OR user holds Alt + Left Drag
    if (e.button !== 0 || (!state.cropMode && !e.altKey)) return;
    e.preventDefault();
    e.stopPropagation();

    // Ensure page canvas is rendered before cropping
    await renderSinglePdfPage(pageNum, slotEl);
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

      try {
        const res = await api.sendScreenshotToAi({
          paper: state.activePaper,
          page: pageNum,
          dataUrl,
          alsoSaveToNote: el.chkSaveCropNote.checked,
        });
        if (res.noteRes && res.noteRes.content) {
          el.noteEditor.value = res.noteRes.content;
          if (state.notePreviewMode) renderNotePreview();
        }
        showToast(`📸 已将第 ${pageNum} 页高清截图直传至右侧 AI 输入框！按回车即可发送`);
      } catch (err) {
        showToast(`截图粘贴失败: ${err.message || err}`);
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
}

// ==================== NOTES DRAWER & BIDIRECTIONAL PAGE LINKS ====================
function toFileUrl(dirPath) {
  const normalized = String(dirPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.startsWith('/') ? `file://${normalized}/` : `file:///${normalized}/`;
}

function renderNotePreview() {
  const raw = el.noteEditor.value || '';
  const html = window.marked ? window.marked.parse(raw) : raw;
  el.notePreview.innerHTML = html;

  // Fix relative asset image paths (assets/<paperKey>/...) so saved screenshots display cleanly
  if (state.config.notesDir) {
    const baseUrl = toFileUrl(state.config.notesDir);
    for (const img of el.notePreview.querySelectorAll('img')) {
      const src = img.getAttribute('src') || '';
      if (src && !/^(https?:|file:|data:)/i.test(src)) {
        img.src = baseUrl + src.replace(/^\/+/, '');
      }
    }
  }
}

el.notePreview.addEventListener('click', (e) => {
  const link = e.target.closest('a');
  if (!link) return;
  const href = link.getAttribute('href') || '';
  const pageMatch = href.match(/^#page=(\d+)$/i);
  if (pageMatch) {
    e.preventDefault();
    const targetPage = Number(pageMatch[1]);
    scrollToPage(targetPage, true);
    showToast(`📖 已跳转到 PDF 第 ${targetPage} 页`);
  } else if (/^https?:\/\//i.test(href)) {
    e.preventDefault();
  }
});

el.noteEditor.addEventListener('input', () => {
  if (!state.activePaper) return;
  clearTimeout(state.noteSaveTimer);
  state.noteSaveTimer = setTimeout(() => {
    api.saveNote(state.activePaper, el.noteEditor.value);
  }, 450);
});

el.btnToggleNotePreview.addEventListener('click', () => {
  state.notePreviewMode = !state.notePreviewMode;
  el.noteEditor.classList.toggle('hidden', state.notePreviewMode);
  el.notePreview.classList.toggle('hidden', !state.notePreviewMode);
  if (state.notePreviewMode) {
    renderNotePreview();
  }
});

el.btnCaptureAiReply.addEventListener('click', async () => {
  if (!state.activePaper) return;
  try {
    const res = await api.captureClipboardToNote(state.activePaper, state.currentPage);
    el.noteEditor.value = res.content;
    if (state.notePreviewMode) renderNotePreview();
    showToast(`📋 已将剪贴板中的 AI 回复归档至笔记（已关联 [P.${state.currentPage}]）`);
  } catch (err) {
    showToast(err.message || String(err), 3600);
  }
});

el.btnRevealNote.addEventListener('click', () => {
  if (state.notePath) api.revealFile(state.notePath);
});

// ==================== AI RIGHT PANE CONTROLS & SESSION BINDING ====================
function updateProviderTabsUi(provider) {
  for (const tab of el.providerTabs) {
    tab.classList.toggle('active', tab.dataset.provider === provider);
  }
}

function updateSessionBindUi() {
  const provider = state.aiState.provider || 'gemini';
  const paper = state.activePaper;
  if (!paper) {
    el.sessionBindIndicator.textContent = '⚪ 未选择文献';
    el.sessionBindIndicator.className = 'bind-badge unbound';
    el.btnUnbindSession.classList.add('hidden');
    return;
  }
  const binding = state.bindings[paper.id];
  const boundUrl = binding && binding.sessions && binding.sessions[provider];
  if (boundUrl) {
    el.sessionBindIndicator.textContent = `🔗 已绑定专属 ${provider.toUpperCase()} 会话`;
    el.sessionBindIndicator.title = boundUrl;
    el.sessionBindIndicator.className = 'bind-badge bound';
    el.btnUnbindSession.classList.remove('hidden');
  } else {
    el.sessionBindIndicator.textContent = '⚪ 未绑定专属会话（发消息后自动绑定）';
    el.sessionBindIndicator.title = '';
    el.sessionBindIndicator.className = 'bind-badge unbound';
    el.btnUnbindSession.classList.add('hidden');
  }
}

for (const tab of el.providerTabs) {
  tab.addEventListener('click', async () => {
    const provider = tab.dataset.provider;
    updateProviderTabsUi(provider);
    const res = await api.switchAiProvider(provider);
    if (res) {
      state.aiState.provider = res.provider;
      state.aiState.url = res.url;
      updateSessionBindUi();
    }
  });
}

el.btnAiBack.addEventListener('click', () => api.navigateAi('back'));
el.btnAiForward.addEventListener('click', () => api.navigateAi('forward'));
el.btnAiReload.addEventListener('click', () => api.navigateAi('reload'));
el.btnAiNewChat.addEventListener('click', () => api.navigateAi('new-chat'));
el.btnAiExternal.addEventListener('click', () => api.openAiExternal());

el.btnBindSession.addEventListener('click', async () => {
  if (!state.activePaper) {
    showToast('请先在左侧打开一篇文献，再绑定对话');
    return;
  }
  const res = await api.bindCurrentAiUrl(state.activePaper.id);
  state.bindings = res.allBindings;
  updateSessionBindUi();
  renderPaperList();
  showToast(`🔗 已将当前 ${res.provider.toUpperCase()} 会话链接绑定到《${state.activePaper.title}》`);
});

el.btnUnbindSession.addEventListener('click', async () => {
  if (!state.activePaper) return;
  const res = await api.unbindAiUrl(state.activePaper.id);
  if (res) {
    state.bindings = res.allBindings;
    updateSessionBindUi();
    renderPaperList();
    showToast('已解除当前文献的会话绑定');
  }
});

api.onAiStateChanged((nextState) => {
  state.aiState = { ...state.aiState, ...nextState };
  updateProviderTabsUi(state.aiState.provider);
  if (nextState.allBindings) {
    state.bindings = nextState.allBindings;
    renderPaperList();
    if (nextState.autoBound) {
      showToast('🔗 已自动将右侧新建的 AI 会话与当前阅读文献绑定');
    }
  }
  updateSessionBindUi();
});

// ==================== TOOLBAR BUTTONS & FULL-PDF CONTEXT BRIDGE ====================
el.btnPrevPage.addEventListener('click', () => scrollToPage(state.currentPage - 1));
el.btnNextPage.addEventListener('click', () => scrollToPage(state.currentPage + 1));
el.pageJumpInput.addEventListener('change', () => scrollToPage(Number(el.pageJumpInput.value)));

el.zoomSelect.addEventListener('change', async () => {
  const val = el.zoomSelect.value;
  state.scaleMode = val;
  if (val !== 'page-width') {
    state.numericScale = Number(val);
  }
  if (state.activePaper) {
    api.updatePaperProgress(state.activePaper.id, state.currentPage, state.scaleMode);
  }
  await rerenderAllPdfPages();
});

el.btnZoomIn.addEventListener('click', async () => {
  state.numericScale = Math.min(3.0, Math.round((state.numericScale + 0.2) * 100) / 100);
  state.scaleMode = String(state.numericScale);
  el.zoomSelect.value = [...el.zoomSelect.options].some((o) => o.value === state.scaleMode)
    ? state.scaleMode
    : 'page-width';
  await rerenderAllPdfPages();
});

el.btnZoomOut.addEventListener('click', async () => {
  state.numericScale = Math.max(0.5, Math.round((state.numericScale - 0.2) * 100) / 100);
  state.scaleMode = String(state.numericScale);
  await rerenderAllPdfPages();
});

el.btnCropMode.addEventListener('click', () => setCropMode(!state.cropMode));

el.btnSendFullPdf.addEventListener('click', async () => {
  if (!state.activePaper || !state.activePaper.pdfPath) return;
  try {
    await api.sendFullPdfToAi(state.activePaper.pdfPath);
    showToast('📎 已将整篇 PDF 文件粘贴至右侧 AI（若网页未直接挂载，也可直接按住此按钮拖入右侧网页！）', 3800);
  } catch (err) {
    showToast(`投喂 PDF 失败: ${err.message || err}`);
  }
});

// Native OS File Drag-Out from the "📎 投喂整篇 PDF" button straight onto Gemini / ChatGPT!
el.btnSendFullPdf.addEventListener('dragstart', (e) => {
  e.preventDefault();
  if (state.activePaper && state.activePaper.pdfPath) {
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

el.btnToggleNotes.addEventListener('click', () => {
  const willOpen = el.notesDrawer.classList.contains('hidden');
  el.notesDrawer.classList.toggle('hidden', !willOpen);
  el.splitterNotes.classList.toggle('hidden', !willOpen);
  api.updateConfig({ notesDrawerOpen: willOpen });
});

// ==================== IMPORT, SEARCH & DRAG-DROP PDF INTO LIBRARY ====================
el.searchInput.addEventListener('input', () => {
  state.searchQuery = el.searchInput.value;
  renderPaperList();
});

el.btnRefreshLib.addEventListener('click', async () => {
  const libs = await api.refreshLibrary();
  state.zoteroLibrary = libs.zoteroLibrary;
  state.localLibrary = libs.localLibrary;
  state.zoteroPing = libs.zoteroPing;
  state.bindings = libs.bindings;
  updateZoteroStatusBadge();
  renderCollections();
  renderPaperList();
  showToast('文献库已刷新');
});

el.btnImportPdf.addEventListener('click', async () => {
  const res = await api.importPdfs({ copyFile: false });
  if (res.imported && res.imported.length) {
    state.localLibrary = res.localLibrary;
    renderCollections();
    renderPaperList();
    selectAndOpenPaper(res.imported[0]);
    showToast(`已导入 ${res.imported.length} 篇本地 PDF`);
  }
});

// Drag & drop PDF files onto left paper list or center reader
for (const dropZone of [el.paperList, el.pdfScrollContainer]) {
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    el.paperList.classList.add('drag-over');
  });
  dropZone.addEventListener('dragleave', () => {
    el.paperList.classList.remove('drag-over');
  });
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    el.paperList.classList.remove('drag-over');
    const files = [...(e.dataTransfer ? e.dataTransfer.files : [])];
    const pdfPaths = files
      .map((f) => api.getPathForDroppedFile(f))
      .filter((p) => p && p.toLowerCase().endsWith('.pdf'));
    if (!pdfPaths.length) return;
    const res = await api.importPdfs({ filePaths: pdfPaths, copyFile: false });
    if (res.imported && res.imported.length) {
      state.localLibrary = res.localLibrary;
      renderCollections();
      renderPaperList();
      selectAndOpenPaper(res.imported[0]);
      showToast(`已拖入导入 ${res.imported.length} 篇 PDF 文献`);
    }
  });
}

// ==================== SETTINGS MODAL (HIDES NATIVE WEBVIEW WHILE OPEN) ====================
function openSettingsModal() {
  el.cfgZoteroDir.value = state.config.zoteroDataDir || '';
  el.cfgZoteroAttDir.value = state.config.zoteroAttachmentBaseDir || '';
  el.cfgNotesDir.value = state.config.notesDir || '';
  el.cfgAiProxy.value = state.config.aiProxyRules || '';
  el.cfgAutoSwitchSession.checked = state.config.autoSwitchPaperSession !== false;
  el.cfgAutoBindSession.checked = state.config.autoBindNewSession !== false;

  api.setAiVisible(false);
  el.settingsModal.classList.remove('hidden');
}

function closeSettingsModal() {
  el.settingsModal.classList.add('hidden');
  api.setAiVisible(true);
  syncAiBounds();
}

el.btnOpenSettings.addEventListener('click', openSettingsModal);
el.btnCloseSettings.addEventListener('click', closeSettingsModal);
el.btnCancelSettings.addEventListener('click', closeSettingsModal);

el.btnPickZoteroDir.addEventListener('click', async () => {
  const res = await api.pickDirectory({
    title: '选择 Zotero 数据目录（含 zotero.sqlite）',
    defaultPath: el.cfgZoteroDir.value,
  });
  // Keep WebContentsView hidden while modal remains open
  api.setAiVisible(false);
  if (!res.canceled && res.dirPath) el.cfgZoteroDir.value = res.dirPath;
});

el.btnPickAttDir.addEventListener('click', async () => {
  const res = await api.pickDirectory({
    title: '选择链接附件根目录（如坚果云/OneDrive 文献目录）',
    defaultPath: el.cfgZoteroAttDir.value,
  });
  api.setAiVisible(false);
  if (!res.canceled && res.dirPath) el.cfgZoteroAttDir.value = res.dirPath;
});

el.btnPickNotesDir.addEventListener('click', async () => {
  const res = await api.pickDirectory({
    title: '选择 Markdown 笔记保存目录（可指向 Obsidian 库）',
    defaultPath: el.cfgNotesDir.value,
  });
  api.setAiVisible(false);
  if (!res.canceled && res.dirPath) el.cfgNotesDir.value = res.dirPath;
});

el.btnSaveSettings.addEventListener('click', async () => {
  state.config = await api.updateConfig({
    zoteroDataDir: el.cfgZoteroDir.value.trim(),
    zoteroAttachmentBaseDir: el.cfgZoteroAttDir.value.trim(),
    notesDir: el.cfgNotesDir.value.trim(),
    aiProxyRules: el.cfgAiProxy.value.trim(),
    autoSwitchPaperSession: el.cfgAutoSwitchSession.checked,
    autoBindNewSession: el.cfgAutoBindSession.checked,
  });
  closeSettingsModal();
  const libs = await api.refreshLibrary();
  state.zoteroLibrary = libs.zoteroLibrary;
  state.localLibrary = libs.localLibrary;
  state.zoteroPing = libs.zoteroPing;
  state.bindings = libs.bindings;
  updateZoteroStatusBadge();
  renderCollections();
  renderPaperList();
  showToast('设置已保存并重新同步文献库');
});

// ==================== BOOTSTRAP ====================
async function initApp() {
  setupSplitters();
  const boot = await api.bootstrap();
  state.config = boot.config || {};
  state.zoteroLibrary = boot.zoteroLibrary || { connected: false, collections: [], items: [] };
  state.localLibrary = boot.localLibrary || { collections: [], items: [] };
  state.bindings = boot.bindings || {};
  state.zoteroPing = boot.zoteroPing || { running: false };
  state.aiState = { ...state.aiState, ...(boot.aiState || {}) };

  applySavedLayout();
  updateProviderTabsUi(state.aiState.provider);
  updateZoteroStatusBadge();
  renderCollections();
  renderPaperList();
  syncAiBounds();
}

initApp();
