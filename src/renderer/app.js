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

const MIN_LEFT_PANE_WIDTH = 180;
const MAX_LEFT_PANE_WIDTH = 480;
const MIN_RIGHT_PANE_WIDTH = 280;
const MAX_RIGHT_PANE_WIDTH = 900;
const MIN_CENTER_PANE_WIDTH = 360;
const SPLITTERS_TOTAL_WIDTH = 10;

const state = {
  config: {},
  zoteroLibrary: { connected: false, collections: [], items: [], walWarning: null },
  localLibrary: { collections: [], items: [] },
  bindings: {},
  zoteroPing: { running: false },

  selectedCollectionId: 'all', // 'all' | 'local' | 'bound' | 'col:<id>'
  searchQuery: '',
  activePaper: null,

  // Monotonic request / generation tokens to isolate overlapping async opens & renders
  paperOpenSeq: 0,
  pdfRenderGen: 0,
  activeLoadingTask: null,
  readyPdfPaperId: null,
  currentRenderState: null,

  pdfDoc: null,
  totalPages: 0,
  currentPage: 1,
  scaleMode: 'page-width', // 'page-width' or number string
  numericScale: 1.25,
  pageObserver: null,
  activePageObserver: null,

  // Track last persisted reading progress separately from current UI state
  lastPersistedProgress: {
    paperId: null,
    page: null,
    scale: null,
  },
  pendingProgressPromise: Promise.resolve(),

  // User's preferred side-pane widths (preserved across temporary small-window clamping)
  desiredLeftWidth: 280,
  desiredRightWidth: 480,

  cropMode: false,
  pendingSelection: null, // { text, page, paperId, openSeq }

  // Per-paper versioned note draft ledger: paperId -> DraftEntry
  noteDrafts: new Map(),
  notePath: '',
  notePreviewMode: false,

  aiState: {
    provider: 'gemini',
    url: '',
    isSpecificThread: false,
  },
};

// ==================== DOM ELEMENTS ====================
const el = {
  leftPane: document.getElementById('left-pane'),
  centerPane: document.getElementById('center-pane'),
  rightPane: document.getElementById('right-pane'),
  splitterLeft: document.getElementById('splitter-left'),
  splitterRight: document.getElementById('splitter-right'),
  splitterNotes: document.getElementById('splitter-notes'),

  zoteroBadge: document.getElementById('zotero-status-badge'),
  zoteroWalWarning: document.getElementById('zotero-wal-warning'),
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
  noteSaveStatus: document.getElementById('note-save-status'),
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
  cfgMigrateNotes: document.getElementById('cfg-migrate-notes'),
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

// ==================== RESPONSIVE LAYOUT & AI BOUNDS SYNC ====================
function clampSideWidthsForWindow(desiredLeft, desiredRight, winWidth = window.innerWidth) {
  let leftW = Math.min(MAX_LEFT_PANE_WIDTH, Math.max(MIN_LEFT_PANE_WIDTH, Number(desiredLeft) || 280));
  let rightW = Math.min(MAX_RIGHT_PANE_WIDTH, Math.max(MIN_RIGHT_PANE_WIDTH, Number(desiredRight) || 480));

  const maxSidesBudget = Math.max(
    MIN_LEFT_PANE_WIDTH + MIN_RIGHT_PANE_WIDTH,
    winWidth - MIN_CENTER_PANE_WIDTH - SPLITTERS_TOTAL_WIDTH
  );

  if (leftW + rightW > maxSidesBudget) {
    const ratio = leftW / (leftW + rightW);
    leftW = Math.max(MIN_LEFT_PANE_WIDTH, Math.round(maxSidesBudget * ratio));
    rightW = Math.max(MIN_RIGHT_PANE_WIDTH, maxSidesBudget - leftW);
    if (leftW + rightW > maxSidesBudget) {
      if (rightW > MIN_RIGHT_PANE_WIDTH) {
        rightW = Math.max(MIN_RIGHT_PANE_WIDTH, maxSidesBudget - leftW);
      }
      if (leftW + rightW > maxSidesBudget) {
        leftW = Math.max(MIN_LEFT_PANE_WIDTH, maxSidesBudget - rightW);
      }
    }
  }
  return { leftW, rightW };
}

function clampLayoutToWindow() {
  const { leftW, rightW } = clampSideWidthsForWindow(
    state.desiredLeftWidth,
    state.desiredRightWidth,
    window.innerWidth
  );
  el.leftPane.style.width = `${leftW}px`;
  el.rightPane.style.width = `${rightW}px`;
}

function applySavedLayout() {
  state.desiredLeftWidth = Number(state.config.leftPaneWidth) || 280;
  state.desiredRightWidth = Number(state.config.rightPaneWidth) || 480;
  clampLayoutToWindow();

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
  const bindDrag = (splitterEl, onMove, onDone) => {
    splitterEl.addEventListener('mousedown', (e) => {
      e.preventDefault();
      splitterEl.classList.add('dragging');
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
      const currentRightW = el.rightPane.getBoundingClientRect().width;
      const maxLeftAllowed = Math.min(
        MAX_LEFT_PANE_WIDTH,
        Math.max(
          MIN_LEFT_PANE_WIDTH,
          window.innerWidth - currentRightW - MIN_CENTER_PANE_WIDTH - SPLITTERS_TOTAL_WIDTH
        )
      );
      const w = Math.min(maxLeftAllowed, Math.max(MIN_LEFT_PANE_WIDTH, ev.clientX));
      state.desiredLeftWidth = Math.round(w);
      el.leftPane.style.width = `${state.desiredLeftWidth}px`;
      syncAiBounds();
    },
    () => {
      const leftPaneWidth = Math.round(el.leftPane.getBoundingClientRect().width);
      state.desiredLeftWidth = leftPaneWidth;
      api.updateConfig({ leftPaneWidth });
      if (state.pdfDoc && state.scaleMode === 'page-width') {
        rerenderAllPdfPages();
      }
    }
  );

  bindDrag(
    el.splitterRight,
    (ev) => {
      const currentLeftW = el.leftPane.getBoundingClientRect().width;
      const maxRightAllowed = Math.min(
        MAX_RIGHT_PANE_WIDTH,
        Math.max(
          MIN_RIGHT_PANE_WIDTH,
          window.innerWidth - currentLeftW - MIN_CENTER_PANE_WIDTH - SPLITTERS_TOTAL_WIDTH
        )
      );
      const w = Math.min(
        maxRightAllowed,
        Math.max(MIN_RIGHT_PANE_WIDTH, window.innerWidth - ev.clientX)
      );
      state.desiredRightWidth = Math.round(w);
      el.rightPane.style.width = `${state.desiredRightWidth}px`;
      syncAiBounds();
    },
    () => {
      const rightPaneWidth = Math.round(el.rightPane.getBoundingClientRect().width);
      state.desiredRightWidth = rightPaneWidth;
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
      const centerRect = el.centerPane.getBoundingClientRect();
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
  window.addEventListener('resize', () => {
    clampLayoutToWindow();
    syncAiBounds();
  });
}

// ==================== PER-PAPER VERSIONED NOTE DRAFT QUEUE ====================
function ensureNoteDraft(paper, { notePath = '', content = '', resetClean = false } = {}) {
  if (!paper || !paper.id) return null;
  let draft = state.noteDrafts.get(paper.id);
  if (!draft) {
    draft = {
      paperId: paper.id,
      paperSnapshot: { ...paper },
      notePath: notePath || '',
      content: content || '',
      editRev: 0,
      persistedRev: 0,
      dirty: false,
      timer: null,
      inFlightFlush: null,
      lastSaveError: null,
    };
    state.noteDrafts.set(paper.id, draft);
    return draft;
  }

  draft.paperSnapshot = { ...paper };
  if (notePath) {
    draft.notePath = notePath;
  }
  if (resetClean && !draft.dirty) {
    draft.content = content;
    draft.persistedRev = draft.editRev;
    draft.lastSaveError = null;
  }
  return draft;
}

function updateNoteSaveStatusUi(draft) {
  if (!el.noteSaveStatus) return;
  if (!draft || !state.activePaper || draft.paperId !== state.activePaper.id) {
    el.noteSaveStatus.textContent = '';
    el.noteSaveStatus.className = 'note-save-status';
    return;
  }
  if (draft.lastSaveError) {
    el.noteSaveStatus.textContent = '⚠️ 保存失败（草稿已保留）';
    el.noteSaveStatus.title = draft.lastSaveError;
    el.noteSaveStatus.className = 'note-save-status error';
  } else if (draft.dirty) {
    el.noteSaveStatus.textContent = '● 待保存...';
    el.noteSaveStatus.title = '';
    el.noteSaveStatus.className = 'note-save-status dirty';
  } else {
    el.noteSaveStatus.textContent = '';
    el.noteSaveStatus.title = '';
    el.noteSaveStatus.className = 'note-save-status';
  }
}

function appendMarkdownBlockCleanly(baseText, markdownBlock) {
  const current = String(baseText ?? '');
  const trimmed = String(markdownBlock ?? '').trim();
  if (!trimmed) return current;
  const sep = current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n';
  return `${current}${sep}${trimmed}\n`;
}

async function flushPaperNoteDraft(paperId) {
  if (!paperId) return { ok: true, skipped: true };
  const draft = state.noteDrafts.get(paperId);
  if (!draft) return { ok: true, skipped: true };

  if (draft.timer) {
    clearTimeout(draft.timer);
    draft.timer = null;
  }

  if (!draft.dirty && !draft.inFlightFlush) {
    return { ok: true, skipped: true };
  }

  const runLoop = async () => {
    while (draft.dirty) {
      const targetRev = draft.editRev;
      const contentToWrite = draft.content;
      const expectedNotePath = draft.notePath || undefined;
      try {
        const res = await api.saveNote(draft.paperSnapshot, contentToWrite, {
          expectedNotePath,
        });
        if (res && res.notePath && !draft.notePath) {
          draft.notePath = res.notePath;
        }
        draft.lastSaveError = null;
        if (draft.persistedRev < targetRev) {
          draft.persistedRev = targetRev;
        }
        draft.dirty = draft.editRev > draft.persistedRev;
        updateNoteSaveStatusUi(draft);
      } catch (err) {
        draft.dirty = true;
        draft.lastSaveError = err.message || String(err);
        updateNoteSaveStatusUi(draft);
        showToast(`⚠️ 笔记保存失败，未落盘草稿已保留: ${draft.lastSaveError}`, 4500);
        return { ok: false, error: draft.lastSaveError };
      }
    }
    return { ok: true };
  };

  const prev = draft.inFlightFlush || Promise.resolve({ ok: true });
  const next = prev.catch(() => ({ ok: false })).then(() => runLoop());
  const tracked = next.finally(() => {
    if (draft.inFlightFlush === tracked) {
      draft.inFlightFlush = null;
    }
  });
  draft.inFlightFlush = tracked;
  return next;
}

async function flushAllDirtyNoteDrafts() {
  const ids = [...state.noteDrafts.keys()];
  let firstError = null;
  for (const paperId of ids) {
    const res = await flushPaperNoteDraft(paperId);
    if (!res.ok && !firstError) {
      firstError = res.error || '写入失败';
    }
  }
  return firstError ? { ok: false, error: firstError } : { ok: true };
}

/**
 * Reconcile an async note-append response (quote-to-note, clipboard capture, or screenshot-to-note)
 * safely against `(originPaperId, originOpenSeq, originEditRev)`:
 * - Never writes into `el.noteEditor` if the user switched to another paper!
 * - If still on the exact same open paper and `editRev` hasn't changed, sets `noteRes.content`.
 * - If the user typed concurrently on the SAME paper while the async operation was in flight,
 *   merges `noteRes.appendedBlock` onto the end of the user's newer editor text and flushes immediately.
 */
async function reconcileAppendedNoteResponse({
  originPaper,
  originOpenSeq,
  originEditRev,
  noteRes,
}) {
  if (!originPaper || !originPaper.id || !noteRes) return;
  const originPaperId = originPaper.id;
  const draft = ensureNoteDraft(originPaper, {
    notePath: noteRes.notePath || '',
  });

  const isSameActiveView = Boolean(
    state.activePaper &&
      state.activePaper.id === originPaperId &&
      state.paperOpenSeq === originOpenSeq
  );

  if (!isSameActiveView) {
    // User already switched away (e.g. A -> B): never overwrite B's editor!
    if (draft) {
      if (draft.editRev === originEditRev && !draft.dirty) {
        draft.content = noteRes.content;
        if (noteRes.notePath) draft.notePath = noteRes.notePath;
      } else if (noteRes.appendedBlock) {
        draft.content = appendMarkdownBlockCleanly(draft.content, noteRes.appendedBlock);
        draft.editRev += 1;
        draft.dirty = true;
        await flushPaperNoteDraft(originPaperId);
      }
    }
    return;
  }

  // Still on the same paper open instance
  if (draft.editRev === originEditRev && !draft.dirty) {
    draft.content = noteRes.content;
    if (noteRes.notePath) {
      draft.notePath = noteRes.notePath;
      state.notePath = noteRes.notePath;
    }
    el.noteEditor.value = noteRes.content;
    if (state.notePreviewMode) renderNotePreview();
    updateNoteSaveStatusUi(draft);
    return;
  }

  // Concurrent typing happened on the same paper while the append was in flight -> ordered merge!
  const selStart = el.noteEditor.selectionStart;
  const selEnd = el.noteEditor.selectionEnd;
  const merged = appendMarkdownBlockCleanly(el.noteEditor.value, noteRes.appendedBlock || '');
  el.noteEditor.value = merged;
  try {
    el.noteEditor.setSelectionRange(selStart, selEnd);
  } catch (_) {}

  draft.content = merged;
  draft.editRev += 1;
  draft.dirty = true;
  if (state.notePreviewMode) renderNotePreview();
  await flushPaperNoteDraft(originPaperId);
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

  const walWarn = state.zoteroLibrary && state.zoteroLibrary.walWarning;
  if (el.zoteroWalWarning) {
    if (walWarn) {
      el.zoteroWalWarning.textContent = `⚠️ ${walWarn}`;
      el.zoteroWalWarning.classList.remove('hidden');
    } else {
      el.zoteroWalWarning.textContent = '';
      el.zoteroWalWarning.classList.add('hidden');
    }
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
    card.dataset.paperId = paper.id;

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
  if (
    last.paperId === paperId &&
    last.page === normalizedPage &&
    last.scale === normalizedScale
  ) {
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
  if (!paper || !paper.id) return;
  const prevPaper = state.activePaper;
  const openReqId = ++state.paperOpenSeq;

  // Immediately reflect target paper selection and lock reader/send controls until ready
  state.activePaper = paper;
  state.readyPdfPaperId = null;
  renderPaperList();
  hideSelectionToolbar();
  clearPdfViewer();

  el.activePaperTitle.textContent = paper.title;
  el.activePaperTitle.title = paper.title;
  el.noteEditor.disabled = true;
  el.btnCaptureAiReply.disabled = true;

  // 1. Flush any uncommitted note edits on the previous paper BEFORE loading the new paper
  if (prevPaper && prevPaper.id) {
    await flushPaperNoteDraft(prevPaper.id);
    if (openReqId !== state.paperOpenSeq) return;
  }

  try {
    const openRes = await api.openPaper(paper, openReqId);
    if (openReqId !== state.paperOpenSeq) return;

    state.bindings = openRes.allBindings || state.bindings;

    // 2. Load note into editor (preferring any unpersisted in-memory error draft for this paper!)
    const existingDraft = state.noteDrafts.get(paper.id);
    const hasUnsavedErrorDraft = Boolean(existingDraft && existingDraft.dirty);
    state.notePath = openRes.note.notePath;

    const activeDraft = ensureNoteDraft(paper, {
      notePath: openRes.note.notePath,
      content: openRes.note.content,
      resetClean: !hasUnsavedErrorDraft,
    });

    el.noteFileLabel.textContent = openRes.note.notePath.split(/[/\\]/).pop();
    el.noteFileLabel.title = openRes.note.notePath;
    el.noteEditor.disabled = false;
    el.noteEditor.value = hasUnsavedErrorDraft ? activeDraft.content : openRes.note.content;
    el.btnCaptureAiReply.disabled = false;
    el.btnToggleNotePreview.disabled = false;
    el.btnRevealNote.disabled = false;
    updateNoteSaveStatusUi(activeDraft);
    if (state.notePreviewMode) {
      renderNotePreview();
    }

    updateSessionBindUi();
    if (openRes.aiSwitch && openRes.aiSwitch.switched && openRes.aiSwitch.mode === 'bound') {
      showToast('🔗 右侧已自动切换到本文献上次绑定的专属 AI 会话');
    }

    // 3. Load PDF if available
    if (!paper.pdfPath || !paper.pdfExists) {
      el.emptyGuide.classList.remove('hidden');
      el.contextStrip.classList.add('hidden');
      showToast('该 Zotero 条目暂无本地 PDF 附件（若使用坚果云链接模式，请在 ⚙ 设置中配置链接附件根目录）', 4000);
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
  if (
    openReqId !== state.paperOpenSeq ||
    renderGen !== state.pdfRenderGen ||
    state.pdfDoc !== doc
  ) {
    return;
  }

  const targetScale = await computeTargetScale(firstPage);
  if (
    openReqId !== state.paperOpenSeq ||
    renderGen !== state.pdfRenderGen ||
    state.pdfDoc !== doc
  ) {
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
      if (
        openReqId !== state.paperOpenSeq ||
        renderGen !== state.pdfRenderGen
      ) {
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
      if (
        openReqId !== state.paperOpenSeq ||
        renderGen !== state.pdfRenderGen
      ) {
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
    if (!sel.anchorNode || !el.pdfPagesList.contains(sel.anchorNode)) {
      return;
    }
    const slot = detectSlotFromNode(sel.anchorNode);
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

  if (!originPaper || originPaper.id !== state.activePaper.id || originOpenSeq !== state.paperOpenSeq) {
    return;
  }

  if (action === 'note') {
    const preFlush = await flushPaperNoteDraft(originPaper.id);
    if (!preFlush.ok) return;

    const draft = ensureNoteDraft(originPaper);
    const originEditRev = draft ? draft.editRev : 0;
    const expectedNotePath = draft ? draft.notePath : undefined;

    const quoted = text
      .split(/\r?\n/)
      .map((l) => `> ${l}`)
      .join('\n');
    const block = `#### 📌 原文摘录 ([P.${page}](#page=${page}))\n${quoted}\n`;
    try {
      const res = await api.appendNote(originPaper, block, { expectedNotePath });
      await reconcileAppendedNoteResponse({
        originPaper,
        originOpenSeq,
        originEditRev,
        noteRes: res,
      });
      showToast(`📝 已摘录第 ${page} 页片段到底部 Markdown 笔记`);
    } catch (err) {
      showToast(`写入摘录失败: ${err.message || err}`);
    }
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
      !state.activePaper ||
      state.activePaper.id !== slotPaper.id ||
      state.paperOpenSeq !== slotOpenSeq ||
      state.readyPdfPaperId !== slotPaper.id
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
      if (state.paperOpenSeq !== slotOpenSeq || !state.activePaper || state.activePaper.id !== slotPaper.id) {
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

async function dispatchScreenshotForPaper({
  originPaper,
  originOpenSeq,
  pageNum,
  dataUrl,
  alsoSaveToNote,
}) {
  if (!originPaper || !originPaper.id) return;
  if (alsoSaveToNote) {
    const preFlush = await flushPaperNoteDraft(originPaper.id);
    if (!preFlush.ok) return;
  }

  const draft = ensureNoteDraft(originPaper);
  const originEditRev = draft ? draft.editRev : 0;
  const expectedNotePath = draft ? draft.notePath : undefined;
  const expectedProvider = state.aiState.provider;

  try {
    const res = await api.sendScreenshotToAi({
      paper: originPaper,
      page: pageNum,
      dataUrl,
      alsoSaveToNote,
      expectedNotePath,
      expectedProvider,
    });

    if (res && res.noteRes && res.noteRes.content) {
      await reconcileAppendedNoteResponse({
        originPaper,
        originOpenSeq,
        originEditRev,
        noteRes: res.noteRes,
      });
    }

    if (res && res.confirmed) {
      showToast(`📸 第 ${pageNum} 页高清截图附件已在右侧 AI 输入框就绪，按回车即可发送`);
    } else {
      showToast(`📸 已尝试将第 ${pageNum} 页截图粘贴至右侧 AI 输入框（请确认附件就绪后发送）`);
    }
  } catch (err) {
    showToast(`截图粘贴失败: ${err.message || err}`);
  }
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
    scrollToPage(targetPage, true, { persist: true });
    showToast(`📖 已跳转到 PDF 第 ${targetPage} 页`);
  } else if (/^https?:\/\//i.test(href)) {
    e.preventDefault();
  }
});

// Synchronously capture paper snapshot, content, and revision AT INPUT TIME
el.noteEditor.addEventListener('input', () => {
  const paper = state.activePaper;
  if (!paper || !paper.id || el.noteEditor.disabled) return;
  const targetPaperId = paper.id;
  const draft = ensureNoteDraft(paper, { notePath: state.notePath });
  draft.content = el.noteEditor.value;
  draft.editRev += 1;
  draft.dirty = true;
  updateNoteSaveStatusUi(draft);

  if (draft.timer) {
    clearTimeout(draft.timer);
  }
  draft.timer = setTimeout(() => {
    draft.timer = null;
    flushPaperNoteDraft(targetPaperId).catch(() => {});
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
  const originPaper = { ...state.activePaper };
  const originOpenSeq = state.paperOpenSeq;
  const capturePage = state.currentPage;

  // Flush latest typed draft BEFORE appending clipboard reply so user edits are never overwritten!
  const preFlush = await flushPaperNoteDraft(originPaper.id);
  if (!preFlush.ok) return;

  const draft = ensureNoteDraft(originPaper);
  const originEditRev = draft ? draft.editRev : 0;
  const expectedNotePath = draft ? draft.notePath : undefined;

  try {
    const res = await api.captureClipboardToNote(originPaper, capturePage, {
      expectedNotePath,
    });
    await reconcileAppendedNoteResponse({
      originPaper,
      originOpenSeq,
      originEditRev,
      noteRes: res,
    });
    showToast(`📋 已将剪贴板中的 AI 回复归档至笔记（已关联 [P.${capturePage}]）`);
  } catch (err) {
    showToast(err.message || String(err), 3600);
  }
});

el.btnRevealNote.addEventListener('click', () => {
  if (state.notePath) api.revealFile(state.notePath);
});

// Flush all dirty notes & pending progress before window close!
api.onFlushBeforeClose(async () => {
  try {
    const [noteRes] = await Promise.all([
      flushAllDirtyNoteDrafts(),
      state.pendingProgressPromise.catch(() => {}),
    ]);
    api.notifyCloseFlushDone(noteRes);
  } catch (err) {
    api.notifyCloseFlushDone({ ok: false, error: err.message || String(err) });
  }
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
    state.aiState.provider = provider;
    updateProviderTabsUi(provider);
    updateSessionBindUi();
    const res = await api.switchAiProvider(provider);
    if (res && res.provider === state.aiState.provider) {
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
  // Defense-in-depth: ignore notifications from hidden background provider views
  if (nextState.provider && state.aiState.provider && nextState.provider !== state.aiState.provider) {
    return;
  }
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
el.btnPrevPage.addEventListener('click', () => scrollToPage(state.currentPage - 1, true, { persist: true }));
el.btnNextPage.addEventListener('click', () => scrollToPage(state.currentPage + 1, true, { persist: true }));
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
  if (!targetPaper || !targetPaper.pdfPath || state.readyPdfPaperId !== targetPaper.id) return;
  try {
    const res = await api.sendFullPdfToAi({
      pdfPath: targetPaper.pdfPath,
      paperId: targetPaper.id,
      expectedProvider: state.aiState.provider,
    });
    if (res && res.confirmed) {
      showToast('📎 整篇 PDF 附件已在右侧 AI 输入框确认就绪！', 3400);
    } else {
      showToast('📎 已尝试将整篇 PDF 粘贴至右侧 AI（若网页未直接挂载附件，可按住此按钮直接拖入右侧网页）', 4000);
    }
  } catch (err) {
    showToast(`投喂 PDF 失败: ${err.message || err}`);
  }
});

el.btnSendFullPdf.addEventListener('dragstart', (e) => {
  e.preventDefault();
  if (
    state.activePaper &&
    state.activePaper.pdfPath &&
    state.readyPdfPaperId === state.activePaper.id
  ) {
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

// ==================== SETTINGS MODAL (SAFE NOTES DIR SWITCH & MIGRATION) ====================
function openSettingsModal() {
  el.cfgZoteroDir.value = state.config.zoteroDataDir || '';
  el.cfgZoteroAttDir.value = state.config.zoteroAttachmentBaseDir || '';
  el.cfgNotesDir.value = state.config.notesDir || '';
  el.cfgMigrateNotes.checked = false;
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
  const nextNotesDir = el.cfgNotesDir.value.trim();
  if (!nextNotesDir) {
    showToast('⚠️ Markdown 笔记存储目录不能为空');
    el.cfgNotesDir.focus();
    return;
  }

  // 1. Always commit & await uncommitted edits to the OLD directory BEFORE switching directories!
  const flushRes = await flushAllDirtyNoteDrafts();
  if (!flushRes.ok) {
    return;
  }

  const oldNotesDir = state.config.notesDir || '';
  const dirChanged = nextNotesDir !== oldNotesDir;
  let migrationSummary = null;

  try {
    if (dirChanged) {
      migrationSummary = await api.changeNotesDir({
        newNotesDir: nextNotesDir,
        migrate: el.cfgMigrateNotes.checked,
      });
    }

    state.config = await api.updateConfig({
      zoteroDataDir: el.cfgZoteroDir.value.trim(),
      zoteroAttachmentBaseDir: el.cfgZoteroAttDir.value.trim(),
      notesDir: nextNotesDir,
      aiProxyRules: el.cfgAiProxy.value.trim(),
      autoSwitchPaperSession: el.cfgAutoSwitchSession.checked,
      autoBindNewSession: el.cfgAutoBindSession.checked,
    });
  } catch (err) {
    showToast(`保存设置失败: ${err.message || err}`, 4000);
    return;
  }

  closeSettingsModal();

  // 2. If notesDir changed, clear old-directory drafts and immediately reload active paper's note from the new directory!
  if (dirChanged) {
    state.noteDrafts.clear();
    if (state.activePaper) {
      const targetPaper = state.activePaper;
      const openSeqSnapshot = state.paperOpenSeq;
      try {
        const reloaded = await api.reloadPaperNote(targetPaper);
        if (state.activePaper && state.activePaper.id === targetPaper.id && state.paperOpenSeq === openSeqSnapshot) {
          state.notePath = reloaded.notePath;
          const freshDraft = ensureNoteDraft(targetPaper, {
            notePath: reloaded.notePath,
            content: reloaded.content,
            resetClean: true,
          });
          el.noteFileLabel.textContent = reloaded.notePath.split(/[/\\]/).pop();
          el.noteFileLabel.title = reloaded.notePath;
          el.noteEditor.value = reloaded.content;
          updateNoteSaveStatusUi(freshDraft);
          if (state.notePreviewMode) renderNotePreview();
        }
      } catch (err) {
        showToast(`重新加载新目录笔记失败: ${err.message || err}`);
      }
    }
  }

  const libs = await api.refreshLibrary();
  state.zoteroLibrary = libs.zoteroLibrary;
  state.localLibrary = libs.localLibrary;
  state.zoteroPing = libs.zoteroPing;
  state.bindings = libs.bindings;
  updateZoteroStatusBadge();
  renderCollections();
  renderPaperList();

  if (migrationSummary && migrationSummary.conflicts && migrationSummary.conflicts.length > 0) {
    showToast(
      `设置已保存：新目录存在 ${migrationSummary.conflicts.length} 个同名异文笔记，已保留新目录原件并另存迁移副本`,
      5000
    );
  } else {
    showToast('设置已保存并重新同步文献库');
  }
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

  window.__scholarDockReady = true;
}

// Expose read-only diagnostic & test trigger helpers on window for automated Electron integration tests
window.__scholarDockDebug = {
  getState: () => state,
  selectAndOpenPaper,
  dispatchScreenshotForPaper,
  flushAllDirtyNoteDrafts,
  scrollToPage,
};

initApp();
