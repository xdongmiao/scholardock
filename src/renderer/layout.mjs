const MIN_LEFT_PANE_WIDTH = 180;
const MAX_LEFT_PANE_WIDTH = 480;
const MIN_RIGHT_PANE_WIDTH = 280;
const MIN_READER_NAV_WIDTH = 180;
const MAX_READER_NAV_WIDTH = 360;
const MAX_RIGHT_PANE_WIDTH = 900;
const MIN_CENTER_PANE_WIDTH = 360;
const SPLITTERS_TOTAL_WIDTH = 10;

export function setupLayout({ state, api, el, hideSelectionToolbar, rerenderAllPdfPages }) {
  function syncNotesDrawerUi(open) {
    const isOpen = Boolean(open);
    el.notesDrawer.classList.toggle('hidden', !isOpen);
    el.splitterNotes.classList.toggle('hidden', !isOpen);
    el.notesCollapsedBar?.classList.toggle('hidden', isOpen);
    el.btnToggleNotes?.classList.toggle('active', isOpen);
    el.btnToggleNotes?.setAttribute('aria-pressed', String(isOpen));
  }

  function toggleNotesDrawer(force) {
    const open = typeof force === 'boolean' ? force : el.notesDrawer.classList.contains('hidden');
    state.notesDrawerOpen = open;
    syncNotesDrawerUi(open);
    api.updateConfig({ notesDrawerOpen: open });
  }

  function toggleWorkspaceNav(force) {
    const open = typeof force === 'boolean' ? force : state.workspaceNavOpen === false;
    state.workspaceNavOpen = open;
    document.body.classList.toggle('workspace-nav-collapsed', !open);
    el.btnToggleWorkspaceNav?.classList.toggle('active', open);
    el.btnToggleWorkspaceNav?.setAttribute('aria-pressed', String(open));
    api.updateConfig({ workspaceNavOpen: open });
  }
  function clampSideWidthsForWindow(desiredLeft, desiredRight, winWidth = window.innerWidth) {
    const leftW = Math.min(
      MAX_LEFT_PANE_WIDTH,
      Math.max(MIN_LEFT_PANE_WIDTH, Number(desiredLeft) || 280)
    );
    let rightW = Math.min(
      MAX_RIGHT_PANE_WIDTH,
      Math.max(MIN_RIGHT_PANE_WIDTH, Number(desiredRight) || 480)
    );

    if (state.viewMode === 'reader') {
      const navW = state.readerNavOpen
        ? Math.min(
            MAX_READER_NAV_WIDTH,
            Math.max(MIN_READER_NAV_WIDTH, Number(state.desiredReaderNavWidth) || 240)
          )
        : 0;
      const maxReaderRight = Math.max(
        MIN_RIGHT_PANE_WIDTH,
        winWidth - navW - MIN_CENTER_PANE_WIDTH - SPLITTERS_TOTAL_WIDTH / 2
      );
      rightW = Math.min(rightW, maxReaderRight);
      return { leftW, rightW };
    }

    const maxSidesBudget = Math.max(
      MIN_LEFT_PANE_WIDTH + MIN_RIGHT_PANE_WIDTH,
      winWidth - MIN_CENTER_PANE_WIDTH - SPLITTERS_TOTAL_WIDTH
    );
    if (leftW + rightW > maxSidesBudget) {
      const ratio = leftW / (leftW + rightW);
      let nextLeft = Math.max(MIN_LEFT_PANE_WIDTH, Math.round(maxSidesBudget * ratio));
      let nextRight = Math.max(MIN_RIGHT_PANE_WIDTH, maxSidesBudget - nextLeft);
      if (nextLeft + nextRight > maxSidesBudget) {
        nextRight = Math.max(MIN_RIGHT_PANE_WIDTH, maxSidesBudget - nextLeft);
        if (nextLeft + nextRight > maxSidesBudget) {
          nextLeft = Math.max(MIN_LEFT_PANE_WIDTH, maxSidesBudget - nextRight);
        }
      }
      return { leftW: nextLeft, rightW: nextRight };
    }
    return { leftW, rightW };
  }

  function applyReaderNavLayout() {
    const width =
      state.viewMode === 'reader' && state.readerNavOpen
        ? Math.min(
            MAX_READER_NAV_WIDTH,
            Math.max(MIN_READER_NAV_WIDTH, Number(state.desiredReaderNavWidth) || 240)
          )
        : 0;
    document.documentElement.style.setProperty('--reader-nav-width', width + 'px');
    document.body.classList.toggle(
      'reader-nav-collapsed',
      !state.readerNavOpen || state.viewMode !== 'reader'
    );
  }

  function clampLayoutToWindow() {
    const { leftW, rightW } = clampSideWidthsForWindow(
      state.desiredLeftWidth,
      state.desiredRightWidth,
      window.innerWidth
    );
    el.leftPane.style.width = `${leftW}px`;
    el.rightPane.style.width = `${rightW}px`;
    applyReaderNavLayout();
  }

  function applySavedLayout() {
    state.desiredLeftWidth = Number(state.config.leftPaneWidth) || 280;
    state.desiredRightWidth = Number(state.config.rightPaneWidth) || 480;
    state.desiredReaderNavWidth = Number(state.config.readerNavWidth) || 240;
    state.readerNavOpen = state.config.readerNavOpen !== false;
    state.workspaceNavOpen = state.config.workspaceNavOpen !== false;
    clampLayoutToWindow();

    if (state.config.notesDrawerHeight) {
      el.notesDrawer.style.height = `${state.config.notesDrawerHeight}px`;
    }
    syncNotesDrawerUi(state.config.notesDrawerOpen !== false);
    toggleWorkspaceNav(state.workspaceNavOpen);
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
        const currentLeftW =
          state.viewMode === 'reader'
            ? state.readerNavOpen
              ? el.readerNavPane.getBoundingClientRect().width
              : 0
            : el.leftPane.getBoundingClientRect().width;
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
      el.splitterNav,
      (ev) => {
        if (!el.splitterNav || state.viewMode !== 'reader') return;
        const rect = el.centerPane.getBoundingClientRect();
        state.desiredReaderNavWidth = Math.min(
          MAX_READER_NAV_WIDTH,
          Math.max(MIN_READER_NAV_WIDTH, ev.clientX - rect.left)
        );
        applyReaderNavLayout();
        syncAiBounds();
      },
      () => {
        api.updateConfig({ readerNavWidth: Math.round(state.desiredReaderNavWidth) });
        if (state.pdfDoc && state.scaleMode === 'page-width') rerenderAllPdfPages();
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

    const ro = new ResizeObserver(() => {
      clampLayoutToWindow();
      syncAiBounds();
    });
    ro.observe(el.aiMount);
    let resizePdfTimer = null;
    window.addEventListener('resize', () => {
      clampLayoutToWindow();
      syncAiBounds();
      if (state.pdfDoc && state.scaleMode === 'page-width') {
        clearTimeout(resizePdfTimer);
        resizePdfTimer = setTimeout(() => {
          resizePdfTimer = null;
          if (
            state.pdfDoc &&
            state.readyPdfPaperId === state.activePaper?.id &&
            state.scaleMode === 'page-width'
          ) {
            rerenderAllPdfPages();
          }
        }, 120);
      }
    });
  }

  el.btnToggleNotes.addEventListener('click', () => toggleNotesDrawer());
  el.btnCollapseNotes?.addEventListener('click', () => toggleNotesDrawer(false));
  el.btnExpandNotes?.addEventListener('click', () => toggleNotesDrawer(true));
  el.btnToggleWorkspaceNav?.addEventListener('click', () => toggleWorkspaceNav());
  window.addEventListener('keydown', (event) => {
    if (!event.ctrlKey || event.altKey || (event.shiftKey && event.key.toLowerCase() !== 's')) return;
    if (event.key.toLowerCase() === 'j' && state.viewMode === 'reader') {
      event.preventDefault();
      toggleNotesDrawer();
    } else if (event.shiftKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (state.viewMode === 'workspace') toggleWorkspaceNav();
    }
  });

  return {
    setupSplitters,
    syncAiBounds,
    applySavedLayout,
    clampLayoutToWindow,
    toggleNotesDrawer,
    toggleWorkspaceNav,
  };
}
