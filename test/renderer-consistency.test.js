'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const tick = () => new Promise((resolve) => setImmediate(resolve));
const original = {
  id: 'ann:1',
  paperId: 'A',
  canonicalPaperId: 'A',
  text: 'from A',
  comment: '',
  page: 1,
};

async function setup(t, overrides = {}) {
  const { createAnnotationsController } = await import('../src/renderer/annotations.mjs');
  const events = {};
  const el = {};
  for (const key of ['btnAnnToNote', 'btnAnnAskAi', 'btnAnnDelete', 'btnAnnStar', 'annCommentInput']) {
    el[key] = {
      addEventListener(type, fn) {
        events[key] = fn;
      },
    };
  }
  const empty = { addEventListener() {}, querySelectorAll: () => [] };
  for (const [key, value] of Object.entries({
    window: empty,
    document: empty,
    MutationObserver: class {
      observe() {}
    },
  })) {
    const old = global[key];
    global[key] = value;
    t.after(() => {
      if (old === undefined) delete global[key];
      else global[key] = old;
    });
  }
  const state = {
    activePaper: { id: 'A' },
    paperOpenSeq: 1,
    annotations: [{ ...original }],
    aiState: { provider: 'gemini', paperContextEpoch: 1 },
    viewMode: 'reader',
    libraryRefreshSeq: 0,
    selectedCollectionId: 'all',
    searchQuery: '',
  };
  const calls = [];
  const api = {
    upsertAnnotation: async (record) => record,
    appendNote: async (paper, block) => calls.push([paper.id, block]),
    sendAnnotationToAi: async (payload) => calls.push(payload),
    ...overrides,
  };
  const notes = {
    appendToCurrent: async (paper, seq, write) => {
      await write({});
      return true;
    },
  };
  const messages = [];
  const ctl = createAnnotationsController({ state, api, el, notes, showToast: (m) => messages.push(m) });
  ctl.renderAll();
  await ctl.openPopover(state.annotations[0]);
  return { ctl, calls, events, el, state, api, messages };
}

for (const button of ['btnAnnToNote', 'btnAnnAskAi']) {
  test(button + ' never targets the paper selected during a delayed save', async (t) => {
    const gate = Promise.withResolvers();
    const { calls, events, state } = await setup(t, {
      upsertAnnotation: async (record) => {
        await gate.promise;
        return record;
      },
    });
    events[button]();
    await tick();
    state.activePaper = { id: 'B' };
    state.paperOpenSeq++;
    state.aiState.provider = 'claude';
    gate.resolve();
    await tick();
    if (button === 'btnAnnToNote') {
      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], 'A');
      assert.match(calls[0][1], /from A/);
    } else assert.deepEqual(calls, []);
  });
}

test('a star clicked during comment persistence keeps the new comment and close waits', async (t) => {
  const gate = Promise.withResolvers();
  const writes = [];
  const { ctl, events, el, state } = await setup(t, {
    upsertAnnotation: async (record) => {
      writes.push(record);
      await gate.promise;
      return record;
    },
  });
  el.annCommentInput.value = 'latest';
  events.annCommentInput();
  const initial = ctl.flushPendingSaves();
  await tick();
  events.btnAnnStar();
  let done = false;
  const close = ctl.flushPendingSaves().then(() => {
    done = true;
  });
  await tick();
  assert.equal(done, false);
  gate.resolve();
  await Promise.all([initial, close]);
  await tick();
  assert.equal(state.annotations[0].comment, 'latest');
  assert.equal(state.annotations[0].promoted, true);
  assert.equal(writes.at(-1).comment, 'latest');
});

test('failed annotation deletion remains visible and retryable', async (t) => {
  let attempts = 0;
  const { events, state, ctl } = await setup(t, {
    deleteAnnotation: async () => {
      if (++attempts === 1) throw Error('disk full');
    },
  });
  await events.btnAnnDelete();
  assert.equal(state.annotations[0]?.id, original.id);
  await ctl.openPopover(original);
  await events.btnAnnDelete();
  assert.equal(state.annotations.length, 0);
  assert.equal(attempts, 2);
});

test('refresh keeps Zotero geometry and text when earlier local edits are already committed', async (t) => {
  const { setupLibrary } = await import('../src/renderer/library.mjs');
  const { ctl, events, el, state, api } = await setup(t);
  el.annCommentInput.value = 'keep my comment';
  events.annCommentInput();
  await ctl.flushPendingSaves();
  const node = {
    addEventListener() {},
    appendChild() {},
    style: {},
    classList: { add() {}, remove() {} },
  };
  global.document.createElement = () => node;
  api.refreshLibrary = async () => ({
    zoteroLibrary: { items: [], collections: [] },
    localLibrary: { items: [] },
    bindings: {},
    annotations: [{ ...state.annotations[0], source: 'zotero', text: 'updated', page: 3 }],
  });
  const library = setupLibrary({ state, api, el: new Proxy({}, { get: () => node }), annotations: ctl });
  await library.refreshLibrary();
  assert.equal(state.annotations[0].page, 3);
  assert.equal(state.annotations[0].text, 'updated');
  assert.equal(state.annotations[0].comment, 'keep my comment');
});

test('close drains a debounced reading position and allows retry after a write failure', async () => {
  const { createReadingProgress } = await import('../src/renderer/reading-progress.mjs');
  const { createNoteSessions } = await import('../src/renderer/notes/sessions.mjs');
  const { createNoteState } = await import('../src/renderer/notes/state.mjs');
  const state = {
    ...createNoteState(),
    config: {},
    bindings: {},
    activePaper: { id: 'A' },
    readyPdfPaperId: 'A',
    scaleMode: '1.5',
    pendingProgressPromise: Promise.resolve(),
  };
  let close,
    fail = true;
  const calls = [];
  const api = {
    updatePaperProgress: async (...args) => {
      calls.push(args);
      if (fail) throw Error('disk full');
    },
    onFlushBeforeClose: (fn) => {
      close = fn;
    },
    notifyCloseFlushDone: (result) => calls.push(result.ok),
  };
  const progress = createReadingProgress({ state, api });
  createNoteSessions({
    state,
    api,
    el: { noteEditor: { addEventListener() {} } },
    flushProgress: progress.flush,
  });
  progress.schedule({ page: 3 });
  progress.schedule({ page: 5 });
  await close();
  fail = false;
  await close();
  assert.deepEqual(calls, [['A', 5, '1.5'], false, ['A', 5, '1.5'], true]);
});

test('progress flush drains a newer position queued before acknowledgement', async () => {
  const { createReadingProgress } = await import('../src/renderer/reading-progress.mjs');
  const state = { readyPdfPaperId: 'P', activePaper: { id: 'P' }, bindings: {} };
  const gate = Promise.withResolvers();
  const writes = [];
  const api = {
    updatePaperProgress: async (id, page) => {
      writes.push(page);
      await gate.promise;
    },
  };
  const progress = createReadingProgress({ state, api });
  progress.schedule({ page: 4 });
  const flush = progress.flush();
  progress.schedule({ page: 8 });
  gate.resolve();
  await flush;
  assert.deepEqual(writes, [4, 8]);
});

test('a delayed refresh replays successful edits, creations and deletes once', async () => {
  const { createAnnotationStore, refreshSnapshot } =
    await import('../src/renderer/annotation-store.mjs');
  const gate = Promise.withResolvers();
  const removed = { ...original, id: 'ann:removed' };
  const state = { annotations: [original, removed], libraryRefreshSeq: 0 };
  const api = {
    refreshLibrary: () => gate.promise,
    upsertAnnotation: async (record) => ({ ...record, id: record.id || 'ann:new' }),
    deleteAnnotation: async () => {},
  };
  const store = createAnnotationStore(state, api);
  const refresh = refreshSnapshot(state, api);
  await store.update(original.id, { comment: 'pending edit' });
  await store.create({ paperId: 'A', text: 'created' });
  await store.remove(removed.id);
  gate.resolve({ annotations: [{ ...original, text: 'new source text' }, removed] });
  await refresh;
  assert.deepEqual(
    state.annotations.map((a) => a.id),
    [original.id, 'ann:new']
  );
  assert.equal(state.annotations[0].text, 'new source text');
  assert.equal(state.annotations[0].comment, 'pending edit');
  assert.deepEqual(state.annotationMutationLog, []);
});

test('a failed comment persists on retry without another keystroke', async (t) => {
  let fail = true;
  const { ctl, events, el, state } = await setup(t, {
    upsertAnnotation: async (record) => {
      if (fail) throw Error('disk full');
      return record;
    },
  });
  el.annCommentInput.value = 'unsaved text';
  events.annCommentInput();
  await assert.rejects(ctl.flushPendingSaves(), /disk full/);
  assert.equal(state.annotations[0].comment, '');
  fail = false;
  await ctl.flushPendingSaves();
  assert.equal(state.annotations[0].comment, 'unsaved text');
});

test('failed non-comment star and highlight writes remain retryable on flushPendingSaves', async (t) => {
  let fail = true;
  const { ctl, events, state } = await setup(t, {
    upsertAnnotation: async (record) => {
      if (fail) throw Error('disk full');
      return record;
    },
  });
  events.btnAnnStar();
  await tick();
  await assert.rejects(ctl.flushPendingSaves(), /disk full/);
  assert.equal(Boolean(state.annotations[0].promoted), false);

  fail = false;
  await ctl.flushPendingSaves();
  assert.equal(state.annotations[0].promoted, true);
});

test('single-PDF replacement attachment hides orphaned highlight rects on canvas', async (t) => {
  const { ctl, state } = await setup(t);
  const children = [];
  const div = {
    querySelector: () => null,
    appendChild: (layer) => children.push(layer),
  };
  state.activePaper = {
    id: 'zotero:1:REPLACED::att:NEW_ATT',
    canonicalPaperId: 'zotero:1:REPLACED',
    attachmentKey: 'NEW_ATT',
    attachments: [{ attachmentKey: 'NEW_ATT', pdfPath: 'new.pdf', exists: true }],
  };
  state.annotations = [
    {
      id: 'ann:old',
      paperId: 'zotero:1:REPLACED',
      canonicalPaperId: 'zotero:1:REPLACED',
      attachmentKey: 'OLD_ATT',
      page: 1,
      rects: [[10, 10, 40, 20]],
      text: 'stale highlight',
    },
  ];
  state.currentRenderState = {
    pdfViewer: {
      pagesCount: 1,
      getPageView(index) {
        return this.pages[index];
      },
      pages: [
        {
          id: 1,
          div,
          viewport: { convertToViewportRectangle: (r) => r },
        },
      ],
    },
  };
  global.document.createElement = () => ({
    style: {},
    dataset: {},
    classList: { add() {}, toggle() {} },
    replaceChildren() {},
    appendChild() {},
    addEventListener() {},
  });
  ctl.renderAll();
  assert.equal(children.length, 0);
});
