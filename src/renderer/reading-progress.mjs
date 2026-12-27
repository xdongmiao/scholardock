// Only a successful IPC acknowledgement removes a pending position. Each PDF
// variant has its own key, even though the note is shared by the entire paper.
export function createReadingProgress({ state, api, showToast }) {
  const pending = new Map();
  const positions = new Map();
  let timer;
  let running;

  async function writePending() {
    while (pending.size) {
      const [id, position] = pending.entries().next().value;
      await api.updatePaperProgress(id, position.page, position.scale);
      if (pending.get(id) === position) pending.delete(id);
    }
  }

  async function flush() {
    clearTimeout(timer);
    do {
      if (!running)
        running = writePending().finally(() => {
          running = null;
        });
      await running;
    } while (pending.size);
    clearTimeout(timer);
  }

  function remember(id, page, scale) {
    positions.set(id, { page, scale });
  }

  /** @param {{ paperId?: string, page?: number, scale?: string }} [position] */
  function schedule({ paperId = state.activePaper?.id, page, scale = state.scaleMode } = {}) {
    if (!paperId || state.readyPdfPaperId !== paperId) return;
    const previous = positions.get(paperId);
    const next = {
      page: Math.max(1, Number(page ?? previous?.page ?? state.currentPage) || 1),
      scale: String(scale || 'page-width'),
    };
    if (previous?.page === next.page && previous.scale === next.scale) return;
    positions.set(paperId, next);
    pending.set(paperId, next);
    state.bindings[paperId] = { ...state.bindings[paperId], lastPage: next.page, scale: next.scale };
    clearTimeout(timer);
    timer = setTimeout(() => {
      flush().catch((error) => showToast('阅读进度尚未保存。' + error.message));
    }, 350);
  }

  return {
    schedule,
    flush,
    remember,
    get: (id) => positions.get(id),
    forget: (id) => positions.delete(id),
  };
}
