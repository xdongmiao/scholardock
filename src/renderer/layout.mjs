const MIN_LEFT_PANE_WIDTH = 180;
const MAX_LEFT_PANE_WIDTH = 480;
const MIN_RIGHT_PANE_WIDTH = 280;
const MAX_RIGHT_PANE_WIDTH = 900;
const MIN_CENTER_PANE_WIDTH = 360;
const SPLITTERS_TOTAL_WIDTH = 10;

export function setupLayout({ state, api, el, hideSelectionToolbar, rerenderAllPdfPages }) {
  function clampSideWidthsForWindow(desiredLeft, desiredRight, winWidth = window.innerWidth) {
    let leftW = Math.min(MAX_LEFT_PANE_WIDTH, Math.max(MIN_LEFT_PANE_WIDTH, Number(desiredLeft) || 280));
    let rightW = Math.min(
      MAX_RIGHT_PANE_WIDTH,
      Math.max(MIN_RIGHT_PANE_WIDTH, Number(desiredRight) || 480)
    );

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

  el.btnToggleNotes.addEventListener('click', () => {
    const willOpen = el.notesDrawer.classList.contains('hidden');
    el.notesDrawer.classList.toggle('hidden', !willOpen);
    el.splitterNotes.classList.toggle('hidden', !willOpen);
    api.updateConfig({ notesDrawerOpen: willOpen });
  });

  return { setupSplitters, syncAiBounds, applySavedLayout };
}
