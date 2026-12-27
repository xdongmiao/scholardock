import { getCanonicalPaperId, resolvePaperVariant } from './paper-variants.mjs';
import { createNotePreview } from './notes/preview.mjs';
import { createNoteState } from './notes/state.mjs';
import { createNoteSessions } from './notes/sessions.mjs';
import { setupScreenshots } from './notes/screenshots.mjs';
import { setupSettings } from './settings.mjs';
import { setupLibrary } from './library.mjs';
import { setupLayout } from './layout.mjs';
import { setupAiPanel } from './ai-panel.mjs';
import { setupReader } from './reader.mjs';
import { createAnnotationsController } from './annotations.mjs';
import { setupTheme } from './theme.mjs';

const api = window.scholarDock;

const state = {
  config: {},
  zoteroLibrary: { connected: false, collections: [], items: [], walWarning: null },
  localLibrary: { collections: [], items: [] },
  bindings: {},
  zoteroPing: { running: false },

  selectedCollectionId: 'all', // 'all' | 'local' | 'bound' | 'col:<id>'
  searchQuery: '',
  activePaper: null,
  viewMode: 'workspace',
  openPaperTabs: [],
  readerNavView: 'outline',
  readerNavOpen: true,
  workspaceNavOpen: true,
  readingTheme: 'day',
  pdfNightPaper: true,

  // Monotonic request / generation tokens to isolate overlapping async opens & renders
  paperOpenSeq: 0,
  activeLoadingTask: null,
  pdfViewerEngine: null,
  desiredReaderNavWidth: 240,
  readyPdfPaperId: null,
  currentRenderState: null,

  pdfDoc: null,
  totalPages: 0,
  currentPage: 1,
  scaleMode: 'page-width', // 'page-width' or number string
  numericScale: 1.25,
  // User's preferred side-pane widths (preserved across temporary small-window clamping)
  desiredLeftWidth: 280,
  desiredRightWidth: 480,

  cropMode: false,
  pendingSelection: null, // { text, page, paperId, openSeq }

  ...createNoteState(),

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
  annotations: [],
  annotationMutationSeq: 0,
  annotationMutationLog: [],
  libraryRefreshSeq: 0,
};

// ==================== DOM ELEMENTS ====================
const el = {
  topTabBar: document.getElementById('top-tab-bar'),
  tabWorkspace: document.getElementById('tab-workspace'),
  readerTabsList: document.getElementById('reader-tabs-list'),
  readerTabsPrev: document.getElementById('reader-tabs-prev'),
  readerTabsNext: document.getElementById('reader-tabs-next'),
  themeSwitcherBar: document.getElementById('theme-switcher-bar'),
  btnPdfNightPaper: document.getElementById('btn-pdf-night-paper'),
  topBtnSettings: document.getElementById('top-btn-settings'),
  leftPane: document.getElementById('left-pane'),
  centerPane: document.getElementById('center-pane'),
  rightPane: document.getElementById('right-pane'),
  splitterLeft: document.getElementById('splitter-left'),
  splitterRight: document.getElementById('splitter-right'),
  splitterNotes: document.getElementById('splitter-notes'),
  readerNavPane: document.getElementById('reader-nav-pane'),
  splitterNav: document.getElementById('splitter-nav'),
  btnToggleNav: document.getElementById('btn-toggle-nav'),
  btnCollapseNav: document.getElementById('btn-collapse-nav'),
  btnToggleWorkspaceNav: document.getElementById('btn-toggle-workspace-nav'),
  btnNavOutline: document.getElementById('btn-nav-outline'),
  btnNavThumbnails: document.getElementById('btn-nav-thumbnails'),
  outlineSearchInput: document.getElementById('outline-search-input'),
  readerOutlinePanel: document.getElementById('reader-outline-panel'),
  readerThumbnailsPanel: document.getElementById('reader-thumbnails-panel'),
  btnNavAnnotations: document.getElementById('btn-nav-annotations'),
  readerAnnotationsPanel: document.getElementById('reader-annotations-panel'),
  navAnnCount: document.getElementById('nav-ann-count'),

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
  btnCollapseNotes: document.getElementById('btn-collapse-notes'),
  btnExpandNotes: document.getElementById('btn-expand-notes'),
  notesCollapsedBar: document.getElementById('notes-collapsed-bar'),
  paperVariantsBar: document.getElementById('paper-variants-bar'),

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
  annotationPopover: document.getElementById('annotation-popover'),
  annPopoverPage: document.getElementById('ann-popover-page'),
  annCommentInput: document.getElementById('ann-comment-input'),
  annTagsList: document.getElementById('ann-tags-list'),
  annTagsInput: document.getElementById('ann-tags-input'),
  btnAnnStar: document.getElementById('btn-ann-star'),
  btnAnnDelete: document.getElementById('btn-ann-delete'),
  btnAnnAskAi: document.getElementById('btn-ann-ask-ai'),
  btnAnnToNote: document.getElementById('btn-ann-to-note'),
  btnAnnAiCard: document.getElementById('btn-ann-ai-card'),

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
  settingsThemeGrid: document.getElementById('settings-theme-grid'),
  cfgPdfNightPaper: document.getElementById('cfg-pdf-night-paper'),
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

const ui = { state, api, el, showToast };
const renderNotePreview = createNotePreview({
  ...ui,
  scrollToPage: (...args) => reader.scrollToPage(...args),
});
const notes = createNoteSessions({
  ...ui,
  renderNotePreview,
  flushProgress: () => reader.flushPendingProgress(),
  flushAnnotations: () => annotations.flushPendingSaves(),
});
const { flushAllDirtyNoteDrafts } = notes;
const dispatchScreenshotForPaper = setupScreenshots({ ...ui, notes });
function renderTopTabs() {
  if (!el.readerTabsList) return;
  el.tabWorkspace.textContent = `📁 ${el.paperListTitle?.textContent || '工作空间'}`;
  el.tabWorkspace.classList.toggle('active', state.viewMode === 'workspace');
  el.readerTabsList.replaceChildren();
  for (const tab of state.openPaperTabs) {
    const button = document.createElement('button');
    button.className = `top-tab reader-tab${state.activePaper?.id === tab.paper.id ? ' active' : ''}`;
    button.dataset.paperId = tab.paper.id;
    const hasMultiVariant = Boolean(
      tab.paper.attachmentLabel && (tab.paper.attachments?.length || 0) > 1
    );
    const vSuffix = hasMultiVariant ? ` \u00b7 ${tab.paper.attachmentLabel}` : '';
    button.title = `${tab.paper.title}${vSuffix}`;
    const title = document.createElement('span');
    title.className = 'reader-tab-title';
    const nameSpan = document.createElement('span');
    nameSpan.className = 'reader-tab-name';
    nameSpan.textContent = `📄 ${tab.paper.title}`;
    title.appendChild(nameSpan);
    if (hasMultiVariant) {
      const badgeSpan = document.createElement('span');
      badgeSpan.className = 'reader-tab-variant-pill';
      badgeSpan.textContent = tab.paper.attachmentLabel;
      title.appendChild(badgeSpan);
    }
    const close = document.createElement('button');
    close.className = 'reader-tab-close';
    close.type = 'button';
    close.textContent = '×';
    close.title = '关闭文献标签';
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      closePaperTab(tab.paper.id);
    });
    button.append(title, close);
    button.addEventListener('click', () => {
      const alreadyReadyHere =
        state.activePaper?.id === tab.paper.id &&
        state.readyPdfPaperId === tab.paper.id &&
        state.pdfViewerEngine?.activeTab?.paper?.id === tab.paper.id;
      setViewMode('reader');
      if (alreadyReadyHere) return;
      reader.selectAndOpenPaper(tab.paper);
    });
    button.addEventListener('auxclick', (event) => {
      if (event.button === 1) {
        event.preventDefault();
        closePaperTab(tab.paper.id);
      }
    });
    el.readerTabsList.appendChild(button);
  }
}

function setViewMode(mode) {
  state.viewMode = mode === 'reader' ? 'reader' : 'workspace';
  document.body.classList.toggle('reader-mode', state.viewMode === 'reader');
  document.body.classList.toggle('workspace-mode', state.viewMode === 'workspace');
  const navWidth =
    state.viewMode === 'reader' && state.readerNavOpen
      ? Number(state.desiredReaderNavWidth) || Number(state.config.readerNavWidth) || 240
      : 0;
  document.documentElement.style.setProperty('--reader-nav-width', navWidth + 'px');
  document.body.classList.toggle(
    'reader-nav-collapsed',
    state.viewMode !== 'reader' || !state.readerNavOpen
  );
  el.btnToggleNav?.classList.toggle('active', state.viewMode === 'reader' && state.readerNavOpen);
  el.btnToggleNav?.setAttribute(
    'aria-pressed',
    String(state.viewMode === 'reader' && state.readerNavOpen)
  );
  el.btnToggleWorkspaceNav?.classList.toggle('active', state.workspaceNavOpen !== false);
  clampLayoutToWindow?.();
  api.setAiVisible(state.viewMode === 'reader');
  renderTopTabs();
  if (state.viewMode === 'reader') requestAnimationFrame(() => syncAiBounds());
}

function openPaperFromUi(rawPaper) {
  const paper = resolvePaperVariant(rawPaper);
  if (!paper || !paper.id) return;
  const existing = state.openPaperTabs.find((tab) => tab.paper.id === paper.id);
  if (existing) existing.paper = { ...existing.paper, ...paper };
  else state.openPaperTabs.push({ paper: { ...paper } });
  setViewMode('reader');
  renderTopTabs();
  return reader.selectAndOpenPaper(paper);
}

async function closePaperTab(paperId) {
  if (!state.openPaperTabs.some((tab) => tab.paper.id === paperId)) return;
  try {
    await annotations.flushPendingSaves();
    await flushPendingProgress();
    const result = await notes.flushPaperNoteDraft(paperId);
    if (!result.ok) return;
  } catch (error) {
    showToast('保存失败，已保留标签页。' + error.message);
    return;
  }
  const wasActive = state.activePaper?.id === paperId;
  await reader.closePaperTab(paperId);
  const index = state.openPaperTabs.findIndex((tab) => tab.paper.id === paperId);
  if (index < 0) return;
  state.openPaperTabs.splice(index, 1);
  if (!wasActive) {
    renderTopTabs();
    return;
  }
  const next = state.openPaperTabs[index] || state.openPaperTabs[index - 1];
  if (next) {
    setViewMode('reader');
    renderTopTabs();
    await reader.selectAndOpenPaper(next.paper);
  } else {
    reader.clearPdfViewer({ destroyAll: true });
    state.activePaper = null;
    state.notePath = '';
    setViewMode('workspace');
    renderCollections();
    renderPaperList();
  }
}

function activateWorkspace() {
  setViewMode('workspace');
}

el.tabWorkspace.addEventListener('click', activateWorkspace);
el.topBtnSettings.addEventListener('click', () => el.btnOpenSettings.click());
el.readerTabsPrev.addEventListener('click', () =>
  el.readerTabsList.scrollBy({ left: -240, behavior: 'smooth' })
);
el.readerTabsNext.addEventListener('click', () =>
  el.readerTabsList.scrollBy({ left: 240, behavior: 'smooth' })
);
el.readerTabsList.addEventListener(
  'wheel',
  (event) => {
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      event.preventDefault();
      el.readerTabsList.scrollBy({ left: event.deltaY, behavior: 'auto' });
    }
  },
  { passive: false }
);

const navigation = {
  selectAndOpenPaper: openPaperFromUi,
  scrollToPage: (...args) => reader.scrollToPage(...args),
};
const annotations = createAnnotationsController({
  ...ui,
  ...navigation,
  notes,
  renderPaperList: () => library.renderPaperList(),
});
const library = setupLibrary({ ...ui, ...navigation, annotations, renderTopTabs });
const { renderCollections, renderPaperList, updateZoteroStatusBadge, refreshLibrary } = library;
const { updateSessionBindUi, updateProviderTabsUi } = setupAiPanel({
  ...ui,
  renderPaperList,
  syncAiSendControlsEnabled: () => reader.syncAiSendControlsEnabled(),
});
const reader = setupReader({
  ...ui,
  notes,
  annotations,
  dispatchScreenshotForPaper,
  renderPaperList,
  updateSessionBindUi,
  openPaperFromUi,
  setViewMode,
  renderTopTabs,
  clampLayout: () => clampLayoutToWindow(),
  syncAiBounds: () => syncAiBounds(),
});
const {
  selectAndOpenPaper,
  scrollToPage,
  flushPendingProgress,
  setCropMode,
  syncAiSendControlsEnabled,
  isNoteOperationReadyForActivePaper,
} = reader;
const { setupSplitters, syncAiBounds, applySavedLayout, clampLayoutToWindow } = setupLayout({
  ...ui,
  hideSelectionToolbar: reader.hideSelectionToolbar,
  rerenderAllPdfPages: reader.rerenderAllPdfPages,
});
const theme = setupTheme(ui);
setupSettings({
  ...ui,
  notes,
  syncAiBounds,
  syncAiSendControlsEnabled,
  setCropMode,
  refreshLibrary,
  theme,
});

// ==================== NOTES DRAWER & BIDIRECTIONAL PAGE LINKS ====================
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

  try {
    const ok = await notes.appendToCurrent(originPaper, originOpenSeq, (options) =>
      api.captureClipboardToNote(originPaper, capturePage, options)
    );
    if (!ok) return;
    showToast(`📋 已将剪贴板中的 AI 回复归档至笔记（已关联 [P.${capturePage}]）`);
  } catch (err) {
    showToast(err.message || String(err), 3600);
  }
});

el.btnRevealNote.addEventListener('click', () => {
  const draft = state.noteDrafts.get(getCanonicalPaperId(state.activePaper));
  if (state.notePath) api.revealFile(draft?.conflictCopyPath || state.notePath);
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
  state.annotations = boot.annotations || boot.zoteroLibrary?.annotations || [];
  state.readerNavOpen = state.config.readerNavOpen !== false;
  state.workspaceNavOpen = state.config.workspaceNavOpen !== false;

  theme.applyFromConfig();
  applySavedLayout();
  updateProviderTabsUi(state.aiState.provider);
  updateZoteroStatusBadge();
  renderCollections();
  renderPaperList();
  setViewMode('workspace');
  renderTopTabs();
  syncAiBounds();

  if (boot.diagnostics) installTestHooks();
  window.__scholarDockReady = true;
}

// Only harnesses using an injected storage instance need access to the live state.
function installTestHooks() {
  window.__scholarDockAnnotations = annotations;
  window.__scholarDockRenderPaperList = renderPaperList;
  window.__scholarDockOpenPaperVariant = openPaperFromUi;
  window.__scholarDockTheme = theme;
  window.__scholarDockDebug = {
    getState: () => state,
    selectAndOpenPaper,
    dispatchScreenshotForPaper,
    flushAllDirtyNoteDrafts,
    scrollToPage,
    closePaperTab,
    refreshLibrary,
    setViewMode,
    setReadingTheme: theme.setTheme,
    setPdfNightPaper: theme.setPdfNightPaper,
    getOpenPaperTabs: () => state.openPaperTabs,
    getPdfRenderStats: () => {
      return reader.getPdfRenderStats();
    },
  };
}

initApp().catch((error) => {
  console.error(error);
  showToast('启动失败。' + error.message, 15000);
});
