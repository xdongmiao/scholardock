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
  notesDirEpoch: 0,
  isSwitchingNotesDir: false,
  isSavingSettings: false,
  settingsSavePhase: 'idle', // 'idle' | 'waiting-precommit' | 'committing'
  settingsSaveToken: 0,
  cancelSettingsWaiters: new Set(),
  preSaveSnapshot: null,
  noteReloadError: '',
  screenshotRetrySeq: 0,
  failedScreenshotNoteQueue: [],
  isRetryingScreenshotNotes: false,
  pendingNoteMutations: new Set(),
  pendingReconcileBlocks: new Map(), // paperId -> Array<{ notePath, notesDirEpoch, appendedBlock }>
  notePath: '',
  notePreviewMode: false,

  aiState: {
    provider: 'gemini',
    url: '',
    isSpecificThread: false,
    isLoading: false,
    contextReady: false,
    boundSessionInvalid: false,
    boundSessionExpectedUrl: '',
    boundSessionReason: '',
    paperContextEpoch: 0,
    confirmedPaperId: null,
    paperId: null,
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
  btnRetryScreenshotNote: document.getElementById('btn-retry-screenshot-note'),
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
  btnRetryBoundSession: document.getElementById('btn-retry-bound-session'),
  btnSwitchNewSession: document.getElementById('btn-switch-new-session'),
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
function normalizePathForCompare(filePath) {
  const cleaned = String(filePath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return cleaned.toLowerCase();
}

function trackNoteMutation(promise) {
  const p = Promise.resolve(promise);
  const cleanup = () => {
    state.pendingNoteMutations.delete(settled);
  };
  // Attach both fulfillment & rejection handlers to internal tracker Promise so a rejected `p`
  // caught by caller NEVER produces an unhandledrejection in the renderer!
  const settled = p.then(cleanup, cleanup);
  state.pendingNoteMutations.add(settled);
  return p;
}

async function waitForPendingNoteMutations() {
  while (state.pendingNoteMutations.size > 0) {
    await Promise.all([...state.pendingNoteMutations]);
  }
}

async function waitForPendingNoteMutationsOrCancel(expectedSaveToken) {
  while (
    state.pendingNoteMutations.size > 0 &&
    state.settingsSaveToken === expectedSaveToken
  ) {
    let wakeCancel = null;
    const cancelPromise = new Promise((resolve) => {
      wakeCancel = resolve;
      state.cancelSettingsWaiters.add(wakeCancel);
    });
    try {
      await Promise.race([
        Promise.all([...state.pendingNoteMutations]),
        cancelPromise,
      ]);
    } finally {
      if (wakeCancel) {
        state.cancelSettingsWaiters.delete(wakeCancel);
      }
    }
  }
}

function clearAllNoteDraftTimers() {
  for (const draft of state.noteDrafts.values()) {
    if (draft && draft.timer) {
      clearTimeout(draft.timer);
      draft.timer = null;
    }
  }
}

function ensureNoteDraft(
  paper,
  {
    notePath = '',
    notesDir = state.config.notesDir || '',
    notesDirEpoch = state.notesDirEpoch,
    content = '',
    baseDiskVersion = '',
    resetClean = false,
  } = {}
) {
  if (!paper || !paper.id) return null;
  if (notesDirEpoch !== state.notesDirEpoch) return null;

  let draft = state.noteDrafts.get(paper.id);
  if (!draft || draft.notesDirEpoch !== state.notesDirEpoch) {
    draft = {
      paperId: paper.id,
      paperSnapshot: { ...paper },
      notePath: notePath || '',
      notesDir: notesDir || (notePath ? notePath.replace(/[/\\][^/\\]+$/, '') : ''),
      notesDirEpoch: state.notesDirEpoch,
      content: content || '',
      baseDiskVersion: baseDiskVersion || '',
      conflictCopyPath: '',
      conflictMessage: '',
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

  // NEVER silently mutate `notePath` or `notesDir` in-place on an unsaved dirty draft to a different target!
  if (draft.dirty) {
    const pathDiffers =
      notePath &&
      draft.notePath &&
      normalizePathForCompare(notePath) !== normalizePathForCompare(draft.notePath);
    const dirDiffers =
      notesDir &&
      draft.notesDir &&
      normalizePathForCompare(notesDir) !== normalizePathForCompare(draft.notesDir);
    if (pathDiffers || dirDiffers) {
      return draft;
    }
    if (!draft.notePath && notePath) draft.notePath = notePath;
    if (!draft.notesDir && notesDir) draft.notesDir = notesDir;
    if (!draft.baseDiskVersion && baseDiskVersion) draft.baseDiskVersion = baseDiskVersion;
    return draft;
  }

  if (notePath && (resetClean || !draft.notePath)) {
    draft.notePath = notePath;
  }
  if (notesDir && (resetClean || !draft.notesDir)) {
    draft.notesDir = notesDir;
  }
  if (baseDiskVersion && (resetClean || !draft.baseDiskVersion)) {
    draft.baseDiskVersion = baseDiskVersion;
  }
  if (resetClean) {
    if (draft.timer) {
      clearTimeout(draft.timer);
      draft.timer = null;
    }
    draft.content = content;
    if (baseDiskVersion) {
      draft.baseDiskVersion = baseDiskVersion;
    }
    draft.conflictCopyPath = '';
    draft.conflictMessage = '';
    draft.persistedRev = draft.editRev;
    draft.lastSaveError = null;
  }
  return draft;
}

function getRelevantFailedScreenshotsForActiveDir() {
  const curDir = normalizePathForCompare(state.config.notesDir || '');
  return state.failedScreenshotNoteQueue.filter((item) => {
    if (!item.originNotesDir || !curDir) return true;
    return normalizePathForCompare(item.originNotesDir) === curDir;
  });
}

function syncRetryScreenshotNoteUi() {
  if (!el.btnRetryScreenshotNote) return;
  const relevant = getRelevantFailedScreenshotsForActiveDir();
  const show = Boolean(relevant.length > 0 && !state.isSwitchingNotesDir);
  el.btnRetryScreenshotNote.classList.toggle('hidden', !show);
  el.btnRetryScreenshotNote.disabled = Boolean(state.isRetryingScreenshotNotes);
  if (show) {
    const countSuffix = relevant.length > 1 ? ` (${relevant.length})` : '';
    el.btnRetryScreenshotNote.textContent = `↻ 重试截图入笔记${countSuffix}`;
    const lastErr = relevant[relevant.length - 1].error;
    el.btnRetryScreenshotNote.title = `有 ${relevant.length} 张截图写入笔记失败 (${lastErr})，点击仅重试本地保存（不向 AI 重复粘贴）`;
  }
}

function updateNoteSaveStatusUi(draft) {
  syncRetryScreenshotNoteUi();
  if (!el.noteSaveStatus) return;
  if (state.noteReloadError) {
    el.noteSaveStatus.textContent = '⚠️ 新目录加载失败（已锁定只读）';
    el.noteSaveStatus.title = state.noteReloadError;
    el.noteSaveStatus.className = 'note-save-status error';
    return;
  }
  const relevantFailed = state.activePaper
    ? getRelevantFailedScreenshotsForActiveDir().filter(
        (x) => x.originPaper.id === state.activePaper.id
      )
    : [];
  if (relevantFailed.length > 0) {
    el.noteSaveStatus.textContent =
      relevantFailed.length > 1
        ? `⚠️ ${relevantFailed.length} 张截图入笔记失败`
        : '⚠️ 截图入笔记失败';
    el.noteSaveStatus.title = relevantFailed[relevantFailed.length - 1].error;
    el.noteSaveStatus.className = 'note-save-status error';
    return;
  }
  if (!draft || !state.activePaper || draft.paperId !== state.activePaper.id) {
    el.noteSaveStatus.textContent = '';
    el.noteSaveStatus.className = 'note-save-status';
    return;
  }
  if (draft.lastSaveError) {
    el.noteSaveStatus.textContent = '⚠️ 保存失败（草稿已保留）';
    el.noteSaveStatus.title = draft.lastSaveError;
    el.noteSaveStatus.className = 'note-save-status error';
  } else if (draft.conflictMessage) {
    el.noteSaveStatus.textContent = '⚠️ 检测到外部修改（已另存冲突副本）';
    el.noteSaveStatus.title = draft.conflictMessage;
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
      const expectedNotesDir = draft.notesDir || undefined;
      const baseVersion = draft.baseDiskVersion || undefined;
      const conflictCopyPath = draft.conflictCopyPath || undefined;
      try {
        const res = await api.saveNote(draft.paperSnapshot, contentToWrite, {
          expectedNotePath,
          expectedNotesDir,
          baseVersion,
          conflictCopyPath,
        });
        if (res && res.notePath && !draft.notePath && draft.notesDirEpoch === state.notesDirEpoch) {
          draft.notePath = res.notePath;
        }
        draft.lastSaveError = null;
        if (res && res.conflict) {
          const firstConflictNotice = !draft.conflictCopyPath;
          draft.conflictCopyPath = res.conflictCopyPath || draft.conflictCopyPath;
          const copyName = draft.conflictCopyPath
            ? draft.conflictCopyPath.split(/[/\\]/).pop()
            : '冲突副本';
          draft.conflictMessage = `检测到外部修改（如 Obsidian）：原文件已保留外部内容，当前草稿已另存至 ${copyName}`;
          if (draft.persistedRev < targetRev) {
            draft.persistedRev = targetRev;
          }
          // Do NOT mark dirty or auto-retry overwriting the externally modified file!
          draft.dirty = draft.editRev > draft.persistedRev;
          if (draft.notesDirEpoch === state.notesDirEpoch) {
            updateNoteSaveStatusUi(draft);
          }
          if (firstConflictNotice) {
            showToast(`⚠️ ${draft.conflictMessage}`, 5200);
          }
        } else {
          if (res && res.diskVersion) {
            draft.baseDiskVersion = res.diskVersion;
          }
          draft.conflictCopyPath = '';
          draft.conflictMessage = '';
          if (draft.persistedRev < targetRev) {
            draft.persistedRev = targetRev;
          }
          draft.dirty = draft.editRev > draft.persistedRev;
          if (draft.notesDirEpoch === state.notesDirEpoch) {
            updateNoteSaveStatusUi(draft);
          }
        }
      } catch (err) {
        draft.dirty = true;
        draft.lastSaveError = err.message || String(err);
        if (draft.notesDirEpoch === state.notesDirEpoch) {
          updateNoteSaveStatusUi(draft);
        }
        showToast(`⚠️ 笔记保存失败，未落盘草稿已保留: ${draft.lastSaveError}`, 4500);
        return { ok: false, error: draft.lastSaveError };
      }
    }
    return { ok: true };
  };

  const prev = draft.inFlightFlush || Promise.resolve({ ok: true });
  const next = prev.catch(() => ({ ok: false })).then(() => runLoop());
  const clearInFlight = (val) => {
    if (draft.inFlightFlush === tracked) {
      draft.inFlightFlush = null;
    }
    return val;
  };
  const tracked = trackNoteMutation(next.then(clearInFlight));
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

function drainQueuedBlocksForNotePath(
  paperId,
  targetNotePath,
  initialContent,
  initialDiskVersion = ''
) {
  const queued = state.pendingReconcileBlocks.get(paperId);
  if (!queued || queued.length === 0) {
    return {
      content: initialContent,
      diskVersion: initialDiskVersion || '',
      drainedCount: 0,
      lastFullDiskContent: '',
    };
  }

  const targetNorm = normalizePathForCompare(targetNotePath);
  const remaining = [];
  let mergedContent = initialContent;
  let curDiskVersion = initialDiskVersion || '';
  let drainedCount = 0;
  let lastFullDiskContent = '';

  for (const item of queued) {
    const itemNorm = normalizePathForCompare(item.notePath || '');
    if (!itemNorm || itemNorm === targetNorm) {
      drainedCount += 1;
      if (item.fullContent) {
        lastFullDiskContent = item.fullContent;
      }
      if (
        item.diskVersion &&
        (!curDiskVersion ||
          !item.previousDiskVersion ||
          curDiskVersion === item.previousDiskVersion)
      ) {
        curDiskVersion = item.diskVersion;
      }
      if (item.appendedBlock && !mergedContent.includes(item.appendedBlock)) {
        mergedContent = appendMarkdownBlockCleanly(mergedContent, item.appendedBlock);
      }
    } else {
      remaining.push(item);
    }
  }

  if (remaining.length > 0) {
    state.pendingReconcileBlocks.set(paperId, remaining);
  } else {
    state.pendingReconcileBlocks.delete(paperId);
  }
  return {
    content: mergedContent,
    diskVersion: curDiskVersion,
    drainedCount,
    lastFullDiskContent,
  };
}

/**
 * Reconcile an async note-append response safely across:
 * 1) Active different directory (`X -> Y` staying in `Y` -> never touch `Y`'s drafts or editor)
 * 2) Directory round-trip (`X -> Y -> X` back to the exact same physical `notePath` -> deduplicated version merge into `X`)
 * 3) Different active paper (`A -> B` -> update `A`'s background draft in matching directory only)
 * 4) Fast reopen (`A -> B -> A`) or concurrent typing -> merge `appendedBlock` without duplicate appends!
 */
async function reconcileAppendedNoteResponse({
  originPaper,
  originOpenSeq,
  originEditRev,
  originNotePath,
  originNotesDir,
  originNotesDirEpoch,
  noteRes,
}) {
  if (!originPaper || !originPaper.id || !noteRes) return;

  if (
    originNotePath &&
    noteRes.notePath &&
    normalizePathForCompare(originNotePath) !== normalizePathForCompare(noteRes.notePath)
  ) {
    return;
  }

  const originPaperId = originPaper.id;
  const block = String(noteRes.appendedBlock || '').trim();
  const writtenNotePath = noteRes.notePath || originNotePath || '';
  const writtenNotesDir =
    noteRes.notesDir ||
    originNotesDir ||
    (writtenNotePath ? writtenNotePath.replace(/[/\\][^/\\]+$/, '') : '');

  const makeQueuedRecord = () => ({
    notePath: writtenNotePath,
    notesDir: writtenNotesDir,
    appendedBlock: block,
    fullContent: noteRes.content || '',
    previousDiskVersion: noteRes.previousDiskVersion || '',
    diskVersion: noteRes.diskVersion || '',
  });

  // If a directory switch is currently mid-flight, queue by physical `writtenNotePath` so whichever exit wins (reload, cancel, or failed migration) merges cleanly!
  if (state.isSwitchingNotesDir) {
    if (block && writtenNotePath) {
      const list = state.pendingReconcileBlocks.get(originPaperId) || [];
      list.push(makeQueuedRecord());
      state.pendingReconcileBlocks.set(originPaperId, list);
    }
    return;
  }

  // Guard 1: If the active configured notes directory is DIFFERENT from where this append wrote, do not touch active directory drafts/editor!
  const currentActiveDir = state.config.notesDir || '';
  if (
    writtenNotesDir &&
    currentActiveDir &&
    normalizePathForCompare(writtenNotesDir) !== normalizePathForCompare(currentActiveDir)
  ) {
    return;
  }

  const isSamePaperSelected = Boolean(
    state.activePaper && state.activePaper.id === originPaperId
  );

  // Guard 2: User is viewing a DIFFERENT paper in the same directory
  if (!isSamePaperSelected) {
    const existingBgDraft = state.noteDrafts.get(originPaperId);
    if (!existingBgDraft && originNotesDirEpoch !== state.notesDirEpoch) {
      // Directory round-tripped while another paper is open; disk already holds the latest content for next open.
      return;
    }
    const bgDraft = ensureNoteDraft(originPaper, {
      notePath: writtenNotePath,
      notesDir: writtenNotesDir || currentActiveDir,
      notesDirEpoch: state.notesDirEpoch,
      baseDiskVersion: noteRes.diskVersion || '',
    });
    if (
      bgDraft &&
      (!bgDraft.notePath ||
        !writtenNotePath ||
        normalizePathForCompare(bgDraft.notePath) === normalizePathForCompare(writtenNotePath))
    ) {
      if (
        originNotesDirEpoch === state.notesDirEpoch &&
        bgDraft.editRev === originEditRev &&
        !bgDraft.dirty &&
        !bgDraft.conflictCopyPath
      ) {
        bgDraft.content = noteRes.content;
        if (noteRes.diskVersion) {
          bgDraft.baseDiskVersion = noteRes.diskVersion;
        }
      } else if (block && !bgDraft.content.includes(block)) {
        if (
          noteRes.diskVersion &&
          (!bgDraft.baseDiskVersion ||
            !noteRes.previousDiskVersion ||
            bgDraft.baseDiskVersion === noteRes.previousDiskVersion)
        ) {
          bgDraft.baseDiskVersion = noteRes.diskVersion;
        }
        bgDraft.content = appendMarkdownBlockCleanly(bgDraft.content, block);
        bgDraft.editRev += 1;
        bgDraft.dirty = true;
        await flushPaperNoteDraft(originPaperId);
      }
    }
    return;
  }

  // User IS currently on `originPaper` in the matching `notesDir`!
  if (el.noteEditor.disabled || !state.notePath) {
    if (block && writtenNotePath) {
      const list = state.pendingReconcileBlocks.get(originPaperId) || [];
      list.push(makeQueuedRecord());
      state.pendingReconcileBlocks.set(originPaperId, list);
    }
    return;
  }

  // Must match the exact physical file currently open in the editor!
  if (
    writtenNotePath &&
    normalizePathForCompare(state.notePath) !== normalizePathForCompare(writtenNotePath)
  ) {
    return;
  }

  const draft = ensureNoteDraft(originPaper, {
    notePath: state.notePath,
    notesDir: currentActiveDir,
    notesDirEpoch: state.notesDirEpoch,
    baseDiskVersion: noteRes.diskVersion || '',
  });
  if (!draft) return;

  const isExactUnchangedSession =
    originNotesDirEpoch === state.notesDirEpoch &&
    state.paperOpenSeq === originOpenSeq &&
    draft.editRev === originEditRev &&
    !draft.dirty &&
    !draft.conflictCopyPath &&
    el.noteEditor.value === draft.content;

  if (isExactUnchangedSession) {
    draft.content = noteRes.content;
    if (noteRes.diskVersion) {
      draft.baseDiskVersion = noteRes.diskVersion;
    }
    el.noteEditor.value = noteRes.content;
    if (state.notePreviewMode) renderNotePreview();
    updateNoteSaveStatusUi(draft);
    return;
  }

  // Either same paper was reopened (`A -> B -> A` before callback finished) OR user typed concurrently!
  if (!block) return;
  if (
    noteRes.diskVersion &&
    (!draft.baseDiskVersion ||
      !noteRes.previousDiskVersion ||
      draft.baseDiskVersion === noteRes.previousDiskVersion)
  ) {
    draft.baseDiskVersion = noteRes.diskVersion;
  }

  const currentEditorText = el.noteEditor.value;
  if (currentEditorText.includes(block)) {
    // Already present in editor (e.g. openPaper read disk after appendToNote finished) -> prevent duplicate!
    if (!draft.dirty) {
      draft.content = currentEditorText;
    }
    updateNoteSaveStatusUi(draft);
    return;
  }

  const selStart = el.noteEditor.selectionStart;
  const selEnd = el.noteEditor.selectionEnd;
  const merged = appendMarkdownBlockCleanly(currentEditorText, block);
  el.noteEditor.value = merged;
  try {
    el.noteEditor.setSelectionRange(selStart, selEnd);
  } catch (_) {}

  draft.content = merged;
  if (merged === noteRes.content && !draft.dirty) {
    // Disk already matches `merged` byte-for-byte (e.g. A -> B -> A reopen with no intermediate edits yet)
    if (noteRes.diskVersion) {
      draft.baseDiskVersion = noteRes.diskVersion;
    }
    updateNoteSaveStatusUi(draft);
  } else {
    draft.editRev += 1;
    draft.dirty = true;
    await flushPaperNoteDraft(originPaperId);
  }
  if (state.notePreviewMode) renderNotePreview();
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
    isNoteOperationReadyForActivePaper() &&
      state.readyPdfPaperId === state.activePaper.id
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
    await flushPaperNoteDraft(prevPaper.id);
    if (openReqId !== state.paperOpenSeq) return;
  }

  try {
    const openRes = await api.openPaper(paper, openReqId);
    if (openReqId !== state.paperOpenSeq) return;

    state.bindings = openRes.allBindings || state.bindings;

    // 2. Load note into editor (preferring any unpersisted in-memory error draft for this paper!)
    const openDirEpoch = state.notesDirEpoch;
    const existingDraft = state.noteDrafts.get(paper.id);
    const hasUnsavedErrorDraft = Boolean(
      existingDraft &&
        existingDraft.dirty &&
        existingDraft.notesDirEpoch === openDirEpoch
    );
    state.notePath = openRes.note.notePath;

    let resolvedContent = hasUnsavedErrorDraft ? existingDraft.content : openRes.note.content;
    const initialBaseVer = hasUnsavedErrorDraft
      ? existingDraft.baseDiskVersion || openRes.note.diskVersion || ''
      : openRes.note.diskVersion || '';
    const drained = drainQueuedBlocksForNotePath(
      paper.id,
      openRes.note.notePath,
      resolvedContent,
      initialBaseVer
    );
    resolvedContent = drained.content;

    const activeDraft = ensureNoteDraft(paper, {
      notePath: openRes.note.notePath,
      notesDir: openRes.note.notesDir || state.config.notesDir || '',
      notesDirEpoch: openDirEpoch,
      content: resolvedContent,
      baseDiskVersion: drained.diskVersion || openRes.note.diskVersion || '',
      resetClean: !hasUnsavedErrorDraft,
    });
    if (
      !hasUnsavedErrorDraft &&
      activeDraft &&
      resolvedContent !== openRes.note.content &&
      (!drained.lastFullDiskContent || resolvedContent !== drained.lastFullDiskContent)
    ) {
      activeDraft.editRev += 1;
      activeDraft.dirty = true;
      flushPaperNoteDraft(paper.id).catch(() => {});
    }

    el.noteFileLabel.textContent = openRes.note.notePath.split(/[/\\]/).pop();
    el.noteFileLabel.title = openRes.note.notePath;
    el.noteEditor.disabled = false;
    el.noteEditor.value = resolvedContent;
    el.btnCaptureAiReply.disabled = false;
    el.btnToggleNotePreview.disabled = false;
    el.btnRevealNote.disabled = false;
    updateNoteSaveStatusUi(activeDraft);
    if (state.notePreviewMode) {
      renderNotePreview();
    }

    if (openRes.aiSwitch && !openRes.aiSwitch.switched && openRes.aiSwitch.mode && openRes.aiSwitch.mode.endsWith('-ready')) {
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
    if (!isNoteOperationReadyForActivePaper()) {
      showToast('笔记目录正在切换或尚未就绪，请稍候重试');
      return;
    }
    const preFlush = await flushPaperNoteDraft(originPaper.id);
    if (!preFlush.ok) return;

    const originNotesDirEpoch = state.notesDirEpoch;
    const originNotesDir = state.config.notesDir || '';
    const draft = ensureNoteDraft(originPaper, {
      notePath: state.notePath,
      notesDir: originNotesDir,
      notesDirEpoch: originNotesDirEpoch,
    });
    const originEditRev = draft ? draft.editRev : 0;
    const originNotePath = draft ? draft.notePath : state.notePath || undefined;

    const quoted = text
      .split(/\r?\n/)
      .map((l) => `> ${l}`)
      .join('\n');
    const block = `#### 📌 原文摘录 ([P.${page}](#page=${page}))\n${quoted}\n`;
    try {
      const res = await trackNoteMutation(
        api.appendNote(originPaper, block, {
          expectedNotePath: originNotePath,
          expectedNotesDir: originNotesDir,
        })
      );
      await reconcileAppendedNoteResponse({
        originPaper,
        originOpenSeq,
        originEditRev,
        originNotePath,
        originNotesDir,
        originNotesDirEpoch,
        noteRes: res,
      });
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
  if (!originPaper || !originPaper.id || state.isSwitchingNotesDir) return;
  if (alsoSaveToNote) {
    const preFlush = await flushPaperNoteDraft(originPaper.id);
    if (!preFlush.ok) return;
  }

  const originNotesDirEpoch = state.notesDirEpoch;
  const originNotesDir = state.config.notesDir || '';
  const draft = ensureNoteDraft(originPaper, {
    notePath:
      state.activePaper && state.activePaper.id === originPaper.id ? state.notePath : '',
    notesDir: originNotesDir,
    notesDirEpoch: originNotesDirEpoch,
  });
  const originEditRev = draft ? draft.editRev : 0;
  const originNotePath = draft && draft.notePath ? draft.notePath : undefined;
  const expectedProvider = state.aiState.provider;

  const opPromise = (async () => {
    const res = await api.sendScreenshotToAi({
      paper: originPaper,
      page: pageNum,
      dataUrl,
      alsoSaveToNote,
      expectedNotePath: originNotePath,
      expectedNotesDir: originNotesDir || undefined,
      expectedProvider,
    });

    if (res && res.noteRes && res.noteRes.content) {
      await reconcileAppendedNoteResponse({
        originPaper,
        originOpenSeq,
        originEditRev,
        originNotePath,
        originNotesDir,
        originNotesDirEpoch,
        noteRes: res.noteRes,
      });
    }
    return res;
  })();

  if (alsoSaveToNote) {
    trackNoteMutation(opPromise);
  }

  try {
    const res = await opPromise;
    if (alsoSaveToNote && res && res.noteError) {
      state.failedScreenshotNoteQueue.push({
        retryId: ++state.screenshotRetrySeq,
        originPaper: { ...originPaper },
        originOpenSeq,
        originEditRev,
        originNotePath,
        originNotesDir,
        originNotesDirEpoch,
        pageNum,
        dataUrl,
        error: res.noteError,
      });
      updateNoteSaveStatusUi(state.noteDrafts.get(originPaper.id));
      const pasteSummary = res.pasteError
        ? `右侧粘贴已取消 (${res.pasteError})`
        : res.captionSkipped
        ? `第 ${pageNum} 页图片已贴入原会话（说明已停止）`
        : res.confirmed
        ? `第 ${pageNum} 页截图已粘贴到右侧 AI`
        : `第 ${pageNum} 页截图已尝试粘贴至右侧 AI`;
      showToast(
        `⚠️ ${pasteSummary}，但写入本地笔记失败：${res.noteError}（修复后可点击笔记栏「↻ 重试截图入笔记」）`,
        5200
      );
      return;
    }
    if (res && res.captionSkipped) {
      showToast(
        res.noteRes
          ? `⚠️ 第 ${pageNum} 页图片已贴入原对话且本地笔记已保存（右侧对话中途切换，已停止粘贴附加说明以防串会话）`
          : `⚠️ 第 ${pageNum} 页图片已贴入原对话（右侧对话中途切换，已停止粘贴附加说明）`,
        4600
      );
      return;
    }
    if (res && res.pasteError) {
      if (res.noteRes) {
        showToast(`📸 截图已存入《${originPaper.title}》笔记（右侧粘贴已取消：${res.pasteError}）`, 3800);
      } else {
        showToast(`截图粘贴失败: ${res.pasteError}`);
      }
      return;
    }
    if (res && res.confirmed) {
      showToast(
        alsoSaveToNote && res.noteRes
          ? `📸 第 ${pageNum} 页高清截图已在右侧 AI 就绪并同步写入本地笔记`
          : `📸 第 ${pageNum} 页高清截图附件已在右侧 AI 输入框就绪，按回车即可发送`
      );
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
  if (
    !paper ||
    !paper.id ||
    el.noteEditor.disabled ||
    state.isSwitchingNotesDir ||
    state.noteReloadError ||
    !state.notePath
  ) {
    return;
  }
  const targetPaperId = paper.id;
  const draft = ensureNoteDraft(paper, {
    notePath: state.notePath,
    notesDir: state.config.notesDir || '',
    notesDirEpoch: state.notesDirEpoch,
  });
  if (!draft) return;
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

if (el.btnRetryScreenshotNote) {
  el.btnRetryScreenshotNote.addEventListener('click', async () => {
    if (state.isRetryingScreenshotNotes || state.isSwitchingNotesDir) return;
    const toRetry = [...getRelevantFailedScreenshotsForActiveDir()];
    if (toRetry.length === 0) {
      syncRetryScreenshotNoteUi();
      return;
    }

    state.isRetryingScreenshotNotes = true;
    syncRetryScreenshotNoteUi();

    let recoveredCount = 0;
    let lastError = '';

    try {
      for (const pending of toRetry) {
        // Confirm item is still in queue
        if (!state.failedScreenshotNoteQueue.some((x) => x.retryId === pending.retryId)) {
          continue;
        }
        if (state.isSwitchingNotesDir) break;

        const preFlush = await flushPaperNoteDraft(pending.originPaper.id);
        if (!preFlush.ok) {
          lastError = preFlush.error || '待保存草稿写入失败';
          break;
        }

        const currentDraft = state.noteDrafts.get(pending.originPaper.id);
        const currentRev = currentDraft ? currentDraft.editRev : pending.originEditRev;
        const currentPath =
          pending.originNotePath ||
          (currentDraft && currentDraft.notePath) ||
          (state.activePaper && state.activePaper.id === pending.originPaper.id
            ? state.notePath
            : undefined);

        try {
          const retryRes = await trackNoteMutation(
            api.saveScreenshotToNoteOnly({
              paper: pending.originPaper,
              page: pending.pageNum,
              dataUrl: pending.dataUrl,
              expectedNotePath: currentPath,
              expectedNotesDir: pending.originNotesDir || state.config.notesDir || undefined,
            })
          );
          if (retryRes && retryRes.noteRes) {
            // Remove ONLY the exact `retryId` that succeeded!
            state.failedScreenshotNoteQueue = state.failedScreenshotNoteQueue.filter(
              (x) => x.retryId !== pending.retryId
            );
            recoveredCount += 1;
            await reconcileAppendedNoteResponse({
              originPaper: pending.originPaper,
              originOpenSeq:
                state.activePaper && state.activePaper.id === pending.originPaper.id
                  ? state.paperOpenSeq
                  : pending.originOpenSeq,
              originEditRev: currentRev,
              originNotePath: currentPath,
              originNotesDir: pending.originNotesDir,
              originNotesDirEpoch: state.notesDirEpoch,
              noteRes: retryRes.noteRes,
            });
          }
        } catch (err) {
          lastError = err.message || String(err);
          pending.error = lastError;
        }
      }
    } finally {
      state.isRetryingScreenshotNotes = false;
      updateNoteSaveStatusUi(
        state.activePaper ? state.noteDrafts.get(state.activePaper.id) : null
      );
    }

    const remaining = getRelevantFailedScreenshotsForActiveDir().length;
    if (recoveredCount > 0 && remaining === 0) {
      showToast(
        `✅ 已成功将 ${recoveredCount} 张截图补写入本地 Markdown 笔记（未向右侧 AI 重复粘贴）`,
        3600
      );
    } else if (recoveredCount > 0 && remaining > 0) {
      showToast(
        `⚠️ 已补写 ${recoveredCount} 张截图，仍有 ${remaining} 张失败：${lastError}`,
        4600
      );
    } else if (lastError) {
      showToast(`⚠️ 重试写入笔记仍失败：${lastError}`, 4500);
    }
  });
}

el.btnToggleNotePreview.addEventListener('click', () => {
  state.notePreviewMode = !state.notePreviewMode;
  el.noteEditor.classList.toggle('hidden', state.notePreviewMode);
  el.notePreview.classList.toggle('hidden', !state.notePreviewMode);
  if (state.notePreviewMode) {
    renderNotePreview();
  }
});

el.btnCaptureAiReply.addEventListener('click', async () => {
  if (!isNoteOperationReadyForActivePaper()) return;
  const originPaper = { ...state.activePaper };
  const originOpenSeq = state.paperOpenSeq;
  const capturePage = state.currentPage;

  // Flush latest typed draft BEFORE appending clipboard reply so user edits are never overwritten!
  const preFlush = await flushPaperNoteDraft(originPaper.id);
  if (!preFlush.ok) return;

  const originNotesDirEpoch = state.notesDirEpoch;
  const originNotesDir = state.config.notesDir || '';
  const draft = ensureNoteDraft(originPaper, {
    notePath: state.notePath,
    notesDir: originNotesDir,
    notesDirEpoch: originNotesDirEpoch,
  });
  const originEditRev = draft ? draft.editRev : 0;
  const originNotePath = draft ? draft.notePath : state.notePath || undefined;

  try {
    const res = await trackNoteMutation(
      api.captureClipboardToNote(originPaper, capturePage, {
        expectedNotePath: originNotePath,
        expectedNotesDir: originNotesDir,
      })
    );
    await reconcileAppendedNoteResponse({
      originPaper,
      originOpenSeq,
      originEditRev,
      originNotePath,
      originNotesDir,
      originNotesDirEpoch,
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

// Flush all dirty notes, in-flight appends, & pending progress before window close!
api.onFlushBeforeClose(async () => {
  try {
    await waitForPendingNoteMutations();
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

function canBindCurrentSessionForActivePaper() {
  const paper = state.activePaper;
  if (!paper || !paper.id) return false;
  return Boolean(
    state.aiState &&
      state.aiState.contextReady &&
      !state.aiState.isLoading &&
      !state.aiState.boundSessionInvalid &&
      state.aiState.paperId === paper.id &&
      state.aiState.confirmedPaperId === paper.id &&
      state.aiState.isSpecificThread
  );
}

function updateSessionBindUi() {
  const provider = state.aiState.provider || 'gemini';
  const paper = state.activePaper;
  el.btnBindSession.disabled = !canBindCurrentSessionForActivePaper();

  if (!paper) {
    el.sessionBindIndicator.textContent = '⚪ 未选择文献';
    el.sessionBindIndicator.title = '';
    el.sessionBindIndicator.className = 'bind-badge unbound';
    el.btnUnbindSession.classList.add('hidden');
    el.btnRetryBoundSession.classList.add('hidden');
    el.btnSwitchNewSession.classList.add('hidden');
    return;
  }

  const binding = state.bindings[paper.id];
  const boundUrl = binding && binding.sessions && binding.sessions[provider];

  if (boundUrl && state.aiState.boundSessionInvalid && !state.aiState.isLoading) {
    const reasonText =
      state.aiState.boundSessionReason === 'auth-required'
        ? '需重新登录'
        : '对话已失效或跳回首页';
    el.sessionBindIndicator.textContent = `⚠️ 绑定会话未命中（${reasonText} · 已暂停投喂）`;
    el.sessionBindIndicator.title = `期望对话：${boundUrl}\n当前页面：${state.aiState.url || ''}`;
    el.sessionBindIndicator.className = 'bind-badge invalid';
    el.btnRetryBoundSession.classList.remove('hidden');
    el.btnSwitchNewSession.classList.remove('hidden');
    el.btnUnbindSession.classList.remove('hidden');
    return;
  }

  el.btnRetryBoundSession.classList.add('hidden');
  el.btnSwitchNewSession.classList.add('hidden');

  if (boundUrl) {
    el.sessionBindIndicator.textContent = state.aiState.isLoading
      ? `⏳ 正在加载已绑定 ${provider.toUpperCase()} 会话...`
      : `🔗 已绑定专属 ${provider.toUpperCase()} 会话`;
    el.sessionBindIndicator.title = boundUrl;
    el.sessionBindIndicator.className = 'bind-badge bound';
    el.btnUnbindSession.classList.remove('hidden');
  } else {
    el.sessionBindIndicator.textContent = state.aiState.isLoading
      ? '⏳ 正在准备空白会话...'
      : '⚪ 未绑定专属会话（发消息后自动绑定）';
    el.sessionBindIndicator.title = '';
    el.sessionBindIndicator.className = 'bind-badge unbound';
    el.btnUnbindSession.classList.add('hidden');
  }
}

for (const tab of el.providerTabs) {
  tab.addEventListener('click', async () => {
    const provider = tab.dataset.provider;
    state.aiState.provider = provider;
    state.aiState.contextReady = false;
    updateProviderTabsUi(provider);
    updateSessionBindUi();
    syncAiSendControlsEnabled();
    const res = await api.switchAiProvider(provider);
    if (res && res.provider === state.aiState.provider) {
      state.aiState.url = res.url;
      if (typeof res.contextReady === 'boolean') {
        state.aiState.contextReady = res.contextReady;
      }
      updateSessionBindUi();
      syncAiSendControlsEnabled();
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
  if (!canBindCurrentSessionForActivePaper()) {
    showToast('右侧页面正在加载或尚未进入具体对话线程，无法绑定');
    return;
  }
  try {
    const res = await api.bindCurrentAiUrl({
      paperId: state.activePaper.id,
      expectedProvider: state.aiState.provider,
      expectedEpoch: state.aiState.paperContextEpoch,
    });
    state.bindings = res.allBindings;
    updateSessionBindUi();
    renderPaperList();
    showToast(`🔗 已将当前 ${res.provider.toUpperCase()} 会话链接绑定到《${state.activePaper.title}》`);
  } catch (err) {
    showToast(err.message || String(err), 3800);
  }
});

el.btnRetryBoundSession.addEventListener('click', async () => {
  if (!state.activePaper) return;
  await api.retryBoundAiUrl({ paperId: state.activePaper.id });
  showToast('↻ 正在重新尝试打开已绑定的历史对话...');
});

el.btnSwitchNewSession.addEventListener('click', async () => {
  if (!state.activePaper) return;
  const res = await api.unbindAiUrl({
    paperId: state.activePaper.id,
    startNewChat: true,
  });
  if (res) {
    state.bindings = res.allBindings;
    updateSessionBindUi();
    renderPaperList();
    showToast('已解除失效的历史绑定，并启用新空白对话');
  }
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
  syncAiSendControlsEnabled();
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
    isAiSendReadyForActivePaper()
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

/**
 * Unified Note Session Recovery invariant across all three settings-save exits
 * (1: successful reload, 2: user cancel, 3: failed migration/save):
 * Before `#note-editor` unlocks for typing, every confirmed on-disk append targeting
 * the active directory & file MUST already be merged into `draft.content` + `el.noteEditor.value`
 * with an up-to-date `baseDiskVersion`.
 */
function restoreActiveDirNoteSessionsSync(snap) {
  const activeDirNorm = normalizePathForCompare(state.config.notesDir || '');
  const activePaperId = state.activePaper && state.activePaper.id;

  // 1. Reconcile any queued blocks for background drafts belonging to the active directory
  for (const queuedPaperId of [...state.pendingReconcileBlocks.keys()]) {
    if (queuedPaperId === activePaperId) continue;
    const bgDraft = state.noteDrafts.get(queuedPaperId);
    if (!bgDraft || !bgDraft.notePath) continue;
    if (
      activeDirNorm &&
      bgDraft.notesDir &&
      normalizePathForCompare(bgDraft.notesDir) !== activeDirNorm
    ) {
      continue;
    }
    const d = drainQueuedBlocksForNotePath(
      queuedPaperId,
      bgDraft.notePath,
      bgDraft.content,
      bgDraft.baseDiskVersion
    );
    if (d.drainedCount > 0) {
      bgDraft.content = d.content;
      if (d.diskVersion) bgDraft.baseDiskVersion = d.diskVersion;
      if (bgDraft.dirty || (d.lastFullDiskContent && d.content !== d.lastFullDiskContent)) {
        bgDraft.editRev += 1;
        bgDraft.dirty = true;
        flushPaperNoteDraft(queuedPaperId).catch(() => {});
      }
    }
  }

  // 2. Reconcile active paper editor & draft
  const restorePath = (snap && snap.prevNotePath) || state.notePath;
  if (restorePath) {
    state.notePath = restorePath;
  }
  if (!state.activePaper || !restorePath) return;

  const activeDraft = ensureNoteDraft(state.activePaper, {
    notePath: restorePath,
    notesDir: state.config.notesDir || '',
    notesDirEpoch: state.notesDirEpoch,
    content: el.noteEditor.value,
  });
  if (!activeDraft) return;

  const baseText = activeDraft.dirty ? activeDraft.content : el.noteEditor.value;
  const drained = drainQueuedBlocksForNotePath(
    state.activePaper.id,
    restorePath,
    baseText,
    activeDraft.baseDiskVersion
  );
  if (drained.drainedCount > 0) {
    activeDraft.content = drained.content;
    if (drained.diskVersion) {
      activeDraft.baseDiskVersion = drained.diskVersion;
    }
    el.noteEditor.value = drained.content;
    if (state.notePreviewMode) {
      renderNotePreview();
    }
    if (
      activeDraft.dirty ||
      (drained.lastFullDiskContent && drained.content !== drained.lastFullDiskContent)
    ) {
      activeDraft.editRev += 1;
      activeDraft.dirty = true;
      flushPaperNoteDraft(state.activePaper.id).catch(() => {});
    }
  }
  updateNoteSaveStatusUi(activeDraft);
}

async function syncActiveCleanNoteFromDiskBeforeUnlock(snap) {
  restoreActiveDirNoteSessionsSync(snap);
  if (!state.activePaper) return;
  const restorePath = (snap && snap.prevNotePath) || state.notePath;
  if (!restorePath) return;
  const draft = state.noteDrafts.get(state.activePaper.id);
  if (draft && draft.dirty) return;

  const targetPaper = state.activePaper;
  const openSeqSnapshot = state.paperOpenSeq;
  const dirEpochSnapshot = state.notesDirEpoch;
  try {
    const fresh = await api.reloadPaperNote(targetPaper);
    if (
      state.activePaper &&
      state.activePaper.id === targetPaper.id &&
      state.paperOpenSeq === openSeqSnapshot &&
      state.notesDirEpoch === dirEpochSnapshot
    ) {
      const drained = drainQueuedBlocksForNotePath(
        targetPaper.id,
        fresh.notePath,
        fresh.content,
        fresh.diskVersion || ''
      );
      state.notePath = fresh.notePath;
      const syncedDraft = ensureNoteDraft(targetPaper, {
        notePath: fresh.notePath,
        notesDir: fresh.notesDir || state.config.notesDir || '',
        notesDirEpoch: dirEpochSnapshot,
        content: drained.content,
        baseDiskVersion: drained.diskVersion || fresh.diskVersion || '',
        resetClean: true,
      });
      el.noteFileLabel.textContent = fresh.notePath.split(/[/\\]/).pop();
      el.noteFileLabel.title = fresh.notePath;
      el.noteEditor.value = drained.content;
      if (state.notePreviewMode) renderNotePreview();
      if (
        syncedDraft &&
        drained.content !== fresh.content &&
        (!drained.lastFullDiskContent || drained.content !== drained.lastFullDiskContent)
      ) {
        syncedDraft.editRev += 1;
        syncedDraft.dirty = true;
        await flushPaperNoteDraft(targetPaper.id);
      } else {
        updateNoteSaveStatusUi(syncedDraft);
      }
    }
  } catch (_) {}
}

function abortPreCommitSettingsSave({ closeModal = false } = {}) {
  const snap = state.preSaveSnapshot;
  state.preSaveSnapshot = null;

  // Synchronously drain & merge all completed appends into active-dir drafts & editor BEFORE unlocking!
  restoreActiveDirNoteSessionsSync(snap);

  state.isSavingSettings = false;
  state.settingsSavePhase = 'idle';
  state.isSwitchingNotesDir = false;

  if (snap) {
    state.notePath = snap.prevNotePath || state.notePath;
    el.noteEditor.disabled = !snap.wasEditorEnabled;
    el.btnCaptureAiReply.disabled = !snap.wasEditorEnabled;
  }

  el.btnSaveSettings.disabled = false;
  el.btnCloseSettings.disabled = false;
  el.btnCancelSettings.disabled = false;

  if (closeModal) {
    closeSettingsModal();
  }
  syncAiSendControlsEnabled();
  syncRetryScreenshotNoteUi();
}

function handleCancelOrCloseSettings() {
  if (state.isSavingSettings) {
    if (state.settingsSavePhase === 'committing') {
      // Already committing directory change to disk; ignore close click until atomic reload finishes
      return;
    }
    // True cancellation during pre-commit wait (`flushAllDirtyNoteDrafts` / `waitForPendingNoteMutations`)!
    state.settingsSaveToken += 1;
    for (const wake of [...state.cancelSettingsWaiters]) {
      try {
        wake();
      } catch (_) {}
    }
    state.cancelSettingsWaiters.clear();
    abortPreCommitSettingsSave({ closeModal: true });
    showToast('已取消目录与设置变更');
    return;
  }
  closeSettingsModal();
}

el.btnOpenSettings.addEventListener('click', openSettingsModal);
el.btnCloseSettings.addEventListener('click', handleCancelOrCloseSettings);
el.btnCancelSettings.addEventListener('click', handleCancelOrCloseSettings);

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
  if (state.isSavingSettings || state.isSwitchingNotesDir) return;
  const nextNotesDir = el.cfgNotesDir.value.trim();
  if (!nextNotesDir) {
    showToast('⚠️ Markdown 笔记存储目录不能为空');
    el.cfgNotesDir.focus();
    return;
  }

  const oldNotesDir = state.config.notesDir || '';
  const dirChanged = normalizePathForCompare(nextNotesDir) !== normalizePathForCompare(oldNotesDir);
  const migrateChecked = Boolean(el.cfgMigrateNotes.checked);
  let migrationSummary = null;

  // SYNCHRONOUSLY lock editor & duplicate-submit BEFORE the very first `await`,
  // while keeping Cancel/Close active during `waiting-precommit` for genuine user cancellation!
  const saveToken = ++state.settingsSaveToken;
  const wasEditorEnabled = !el.noteEditor.disabled;
  const prevNotePath = state.notePath;

  state.isSavingSettings = true;
  state.settingsSavePhase = 'waiting-precommit';
  state.preSaveSnapshot = { wasEditorEnabled, prevNotePath };
  if (dirChanged) {
    state.isSwitchingNotesDir = true;
  }
  el.noteEditor.disabled = true;
  el.btnCaptureAiReply.disabled = true;
  el.btnSaveSettings.disabled = true;
  if (state.cropMode) {
    setCropMode(false);
  }
  syncAiSendControlsEnabled();
  syncRetryScreenshotNoteUi();

  // 1. Pre-commit flush & optional pending-mutation drain (cancellable!)
  const flushRes = await flushAllDirtyNoteDrafts();
  if (saveToken !== state.settingsSaveToken) {
    return;
  }
  if (!flushRes.ok) {
    await syncActiveCleanNoteFromDiskBeforeUnlock(state.preSaveSnapshot);
    if (saveToken !== state.settingsSaveToken) return;
    abortPreCommitSettingsSave({ closeModal: false });
    return;
  }

  if (dirChanged && migrateChecked) {
    await waitForPendingNoteMutationsOrCancel(saveToken);
    if (saveToken !== state.settingsSaveToken) {
      return;
    }
    const postMutationFlush = await flushAllDirtyNoteDrafts();
    if (saveToken !== state.settingsSaveToken) {
      return;
    }
    if (!postMutationFlush.ok) {
      await syncActiveCleanNoteFromDiskBeforeUnlock(state.preSaveSnapshot);
      if (saveToken !== state.settingsSaveToken) return;
      abortPreCommitSettingsSave({ closeModal: false });
      return;
    }
  }

  // 2. Irreversible commit phase: lock Cancel/Close until atomic config + note reload finishes
  state.settingsSavePhase = 'committing';
  el.btnCloseSettings.disabled = true;
  el.btnCancelSettings.disabled = true;

  if (dirChanged) {
    state.noteReloadError = '';
    state.notePath = '';
  }

  try {
    if (dirChanged) {
      clearAllNoteDraftTimers();

      migrationSummary = await api.changeNotesDir({
        newNotesDir: nextNotesDir,
        migrate: migrateChecked,
      });

      state.notesDirEpoch += 1;
      state.noteDrafts.clear();
      state.config = {
        ...state.config,
        notesDir: (migrationSummary && migrationSummary.notesDir) || nextNotesDir,
      };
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
    await syncActiveCleanNoteFromDiskBeforeUnlock(state.preSaveSnapshot);
    abortPreCommitSettingsSave({ closeModal: false });
    showToast(`保存设置失败: ${err.message || err}`, 4000);
    return;
  }

  // 3. If notesDir changed, reload active paper's note from the new directory BEFORE unlocking editor or closing modal!
  try {
    if (dirChanged && state.activePaper) {
      const targetPaper = state.activePaper;
      const openSeqSnapshot = state.paperOpenSeq;
      const newDirEpoch = state.notesDirEpoch;
      try {
        const reloaded = await api.reloadPaperNote(targetPaper);
        if (
          state.activePaper &&
          state.activePaper.id === targetPaper.id &&
          state.paperOpenSeq === openSeqSnapshot &&
          state.notesDirEpoch === newDirEpoch
        ) {
          state.noteReloadError = '';
          state.notePath = reloaded.notePath;
          const drained = drainQueuedBlocksForNotePath(
            targetPaper.id,
            reloaded.notePath,
            reloaded.content,
            reloaded.diskVersion || ''
          );
          const mergedContent = drained.content;
          const needsDiskSync =
            mergedContent !== reloaded.content &&
            (!drained.lastFullDiskContent || mergedContent !== drained.lastFullDiskContent);
          const freshDraft = ensureNoteDraft(targetPaper, {
            notePath: reloaded.notePath,
            notesDir: reloaded.notesDir || nextNotesDir,
            notesDirEpoch: newDirEpoch,
            content: mergedContent,
            baseDiskVersion: drained.diskVersion || reloaded.diskVersion || '',
            resetClean: true,
          });
          el.noteFileLabel.textContent = reloaded.notePath.split(/[/\\]/).pop();
          el.noteFileLabel.title = reloaded.notePath;
          el.noteEditor.value = mergedContent;
          el.noteEditor.disabled = false;
          el.btnCaptureAiReply.disabled = false;
          if (needsDiskSync && freshDraft) {
            freshDraft.editRev += 1;
            freshDraft.dirty = true;
            await flushPaperNoteDraft(targetPaper.id);
          } else {
            updateNoteSaveStatusUi(freshDraft);
          }
          if (state.notePreviewMode) renderNotePreview();
        }
      } catch (err) {
        const errMsg = err.message || String(err);
        state.noteReloadError = errMsg;
        state.notePath = '';
        el.noteEditor.value = '';
        el.noteEditor.disabled = true;
        el.btnCaptureAiReply.disabled = true;
        el.noteFileLabel.textContent = '新目录加载失败（已只读锁定）';
        el.noteFileLabel.title = errMsg;
        updateNoteSaveStatusUi(null);
        if (state.notePreviewMode) renderNotePreview();
        showToast(`⚠️ 重新加载新目录笔记失败（已锁定只读防止误写）: ${errMsg}`, 4800);
      }
    } else if (!dirChanged && state.preSaveSnapshot) {
      restoreActiveDirNoteSessionsSync(state.preSaveSnapshot);
      el.noteEditor.disabled = !state.preSaveSnapshot.wasEditorEnabled;
      el.btnCaptureAiReply.disabled = !state.preSaveSnapshot.wasEditorEnabled;
    }
  } finally {
    state.preSaveSnapshot = null;
    state.isSavingSettings = false;
    state.settingsSavePhase = 'idle';
    state.isSwitchingNotesDir = false;
    el.btnSaveSettings.disabled = false;
    el.btnCloseSettings.disabled = false;
    el.btnCancelSettings.disabled = false;
    closeSettingsModal();
    syncAiSendControlsEnabled();
    syncRetryScreenshotNoteUi();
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
  } else if (!state.noteReloadError) {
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
