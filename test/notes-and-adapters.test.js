'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { StorageService } = require('../src/main/storage-service');
const { historyDirectory, HISTORY_LIMIT } = require('../src/main/notes/file-commit');
const { commitSettings } = require('../src/main/settings');
const {
  AI_PROVIDERS,
  extractConversationIdentity,
  isSameConversationTarget,
} = require('../src/main/ai/providers');
const { PasteService } = require('../src/main/ai/paste');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-versioned-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new StorageService({ userDataDir: path.join(root, 'user'), defaultDocumentsDir: root });
  const paper = { id: 'local:ABC', source: 'local', key: 'ABC', title: '读书笔记 α' };
  return { root, store, paper };
}
const read = (f) => fs.readFileSync(f, 'utf8');

test('replacement keeps the last five complete versions, including non-ASCII paths', async (t) => {
  const { store, paper } = fixture(t);
  let note = await store.loadOrInitNote(paper);
  for (let i = 0; i < HISTORY_LIMIT + 3; i++) {
    note = await store.saveNote(paper, '第' + i + '版', {
      expectedNotePath: note.notePath,
      baseVersion: note.diskVersion,
    });
    assert.equal(note.conflict, false);
    assert.equal(note.recoveryPath, undefined);
  }
  const dir = historyDirectory(note.notePath);
  const files = fs.readdirSync(dir);
  assert.equal(files.length, HISTORY_LIMIT);
  assert.ok(files.every((f) => f.endsWith('.bak')));
  const versions = files.map((f) => read(path.join(dir, f)));
  assert.ok(versions.includes('第' + (HISTORY_LIMIT + 1) + '版'));
  assert.equal(read(note.notePath), '第' + (HISTORY_LIMIT + 2) + '版');
});

test('failed staging does not truncate the canonical file or poison subsequent writes', async (t) => {
  const { store, paper } = fixture(t);
  const note = await store.loadOrInitNote(paper);
  const blocker = path.dirname(historyDirectory(note.notePath));
  fs.writeFileSync(blocker, 'unavailable');
  await assert.rejects(store.saveNote(paper, 'not committed', { baseVersion: note.diskVersion }));
  assert.equal(read(note.notePath), note.content);
  fs.unlinkSync(blocker);
  await store.saveNote(paper, 'recovered', { baseVersion: note.diskVersion });
  assert.equal(read(note.notePath), 'recovered');
});

test('last-moment concurrent change is recoverable even after the final version check', async (t) => {
  const { store, paper } = fixture(t);
  const note = await store.loadOrInitNote(paper);
  const original = fs.readFileSync;
  let injected = false;
  fs.readFileSync = function (file, ...args) {
    const data = original.call(this, file, ...args);
    if (!injected && file === note.notePath && args[0] === 'utf8') {
      injected = true;
      fs.appendFileSync(file, 'RACING-WRITE');
    }
    return data;
  };
  let result;
  try {
    result = await store.saveNote(paper, 'LOCAL', { baseVersion: note.diskVersion });
  } finally {
    fs.readFileSync = original;
  }
  assert.equal(injected, true);
  assert.equal(read(result.recoveryPath), note.content + 'RACING-WRITE');
  assert.equal(read(note.notePath), 'LOCAL');
});

test('an excerpt in a conflict session stays with its draft, and external changes create another copy', async (t) => {
  const { store, paper } = fixture(t);
  const note = await store.loadOrInitNote(paper);
  const target = {
    expectedNotePath: note.notePath,
    expectedNotesDir: note.notesDir,
    baseVersion: note.diskVersion,
  };
  fs.appendFileSync(note.notePath, 'OUTSIDE');
  const first = await store.saveNote(paper, 'LOCAL', target);
  target.conflictCopyPath = first.conflictCopyPath;
  const updated = await store.appendToNote(paper, 'excerpt', target);
  assert.equal(updated.conflictCopyPath, first.conflictCopyPath);
  assert.equal(read(note.notePath), note.content + 'OUTSIDE');
  assert.equal(read(first.conflictCopyPath), 'LOCAL\n\nexcerpt\n');
  fs.appendFileSync(first.conflictCopyPath, 'OTHER');
  const second = await store.saveNote(paper, updated.content + 'NEW', {
    ...target,
    conflictCopyVersion: updated.diskVersion,
  });
  assert.notEqual(second.conflictCopyPath, first.conflictCopyPath);
  assert.equal(read(first.conflictCopyPath), updated.content + 'OTHER');
  assert.equal(read(second.conflictCopyPath), updated.content + 'NEW');
  assert.equal(read(note.notePath), note.content + 'OUTSIDE');
});

test('a concurrent file replacement never receives an excerpt for another paper', async (t) => {
  const { store, paper } = fixture(t);
  const note = await store.loadOrInitNote(paper);
  const foreign = '---\npaper_id: "local:OTHER"\n---\nNOT MINE';
  const readFile = fsp.readFile;
  let injected = false;
  fsp.readFile = async function (file, ...args) {
    const data = await readFile.call(this, file, ...args);
    if (!injected && file === note.notePath) {
      injected = true;
      fs.writeFileSync(file, foreign);
    }
    return data;
  };
  try {
    await assert.rejects(
      store.appendToNote(paper, 'excerpt', { expectedNotePath: note.notePath }),
      /paper_id/
    );
  } finally {
    fsp.readFile = readFile;
  }
  assert.equal(injected, true);
  assert.equal(read(note.notePath), foreign);
});

test('failed directory migration rolls back a staged proxy and leaves persisted settings unchanged', async (t) => {
  const { root, store } = fixture(t);
  const settings = store.updateConfig({ aiProxyRules: 'direct' });
  const calls = [];
  const ai = { applyProxyConfig: async (rule) => calls.push(rule) };
  const blocker = path.join(root, 'file');
  fs.writeFileSync(blocker, 'not a folder');
  await assert.rejects(
    commitSettings(store, ai, { aiProxyRules: 'new' }, { path: blocker, migrate: true })
  );
  assert.deepEqual(calls, ['new', 'direct']);
  assert.deepEqual(store.getConfig(), settings);
  assert.deepEqual(JSON.parse(read(store.configPath)), settings);
});

test('providers own their routes, selectors and production origins', () => {
  const cases = {
    gemini: 'https://gemini.google.com/u/1/app/abcde',
    chatgpt: 'https://chatgpt.com/g/g-sample/c/1234-5678',
    claude: 'https://claude.ai/chat/1234-5678',
  };
  for (const [id, url] of Object.entries(cases)) {
    assert.ok(AI_PROVIDERS[id].selectors.length);
    assert.ok(isSameConversationTarget(id, url, url + '?hl=zh'));
    assert.equal(extractConversationIdentity(id, AI_PROVIDERS[id].homeUrl).isHome, true);
    assert.equal(isSameConversationTarget(id, new URL(url).pathname, url), false);
    for (const host of ['http://localhost:54321', 'http://127.0.0.1:1234', 'https://other.example']) {
      assert.equal(extractConversationIdentity(id, host + new URL(url).pathname).trustedOrigin, false);
    }
  }
});

test('focus loss while the file clipboard is being prepared aborts before paste', async () => {
  let focused = true,
    pasted = false,
    prepared = false,
    cleaned = false;
  const wc = {
    getURL: () => AI_PROVIDERS.gemini.homeUrl,
    isDestroyed: () => false,
    focus() {},
    executeJavaScript: async (code) => {
      if (code.includes('"action":"focus"')) return { attachmentCount: 0 };
      if (code.includes('"action":"release"')) cleaned = true;
      return focused;
    },
  };
  const manager = {
    activeProvider: 'gemini',
    currentPaperId: 'A',
    paperContextEpoch: 1,
    views: new Map([['gemini', { webContents: wc }]]),
    clipboardAdapter: {
      async writeFileDrop() {
        prepared = true;
        focused = false;
      },
      async pasteToWebContents() {
        pasted = true;
      },
    },
    _assertTargetContextMatches() {},
    _assertLivePageMatchesPaperBinding() {},
    _assertSamePasteTargetAsInitial() {},
    async _waitForViewReady() {},
  };
  await assert.rejects(new PasteService(manager).send('file', { file: 'test.pdf' }), /焦点/);
  assert.equal(prepared, true);
  assert.equal(pasted, false);
  assert.equal(cleaned, true);
});

test('typing while another editor changes a just-appended note preserves both drafts', async (t) => {
  const { store, paper } = fixture(t);
  const { createNoteState } = await import('../src/renderer/notes/state.mjs');
  const { createNoteSessions } = await import('../src/renderer/notes/sessions.mjs');
  const note = await store.loadOrInitNote(paper);
  const state = { ...createNoteState(), config: store.getConfig(), activePaper: paper, paperOpenSeq: 1 };
  let input;
  const el = {
    noteEditor: {
      addEventListener: (_, fn) => {
        input = fn;
      },
    },
    noteFileLabel: {},
    btnCaptureAiReply: {},
    btnToggleNotePreview: {},
    btnRevealNote: {},
  };
  const api = { onFlushBeforeClose() {}, saveNote: store.saveNote.bind(store) };
  const notes = createNoteSessions({ state, el, api, showToast() {} });
  notes.showLoadedNote(paper, note);

  // Interleave a new line from an independent editor after the local append,
  // before the reread that gets returned to the still-active editor.
  const readFile = fsp.readFile;
  let injected = false;
  fsp.readFile = async function (file, ...args) {
    if (!injected && file === note.notePath && read(file).includes('CLIPPING')) {
      injected = true;
      fs.appendFileSync(file, '\nEXTERNAL\n');
      el.noteEditor.value += '\nTYPING\n';
      input();
    }
    return readFile.call(this, file, ...args);
  };
  try {
    await notes.appendToCurrent(paper, 1, (opts) => store.appendToNote(paper, 'CLIPPING', opts));
  } finally {
    fsp.readFile = readFile;
    notes.clearAllNoteDraftTimers();
  }
  assert.ok(injected);
  const draft = state.noteDrafts.get(paper.id);
  assert.match(read(note.notePath), /CLIPPING[\s\S]*EXTERNAL/);
  assert.match(read(draft.conflictCopyPath), /TYPING[\s\S]*CLIPPING/);
  assert.equal(draft.dirty, false);
});

test('1.5.0 multi-PDF classification and canonical paper variants', async () => {
  const { classifyPdfAttachment } = require('../src/main/zotero-service');
  const { getCanonicalPaperId, toCanonicalPaper } = require('../src/main/paper-variants');
  const { getPaperVariants } = await import('../src/renderer/paper-variants.mjs');
  const orig = classifyPdfAttachment({ title: 'Original PDF', pdfPath: 'C:/Zotero/storage/AAA/paper.pdf', index: 0, totalCount: 2 });
  const zh = classifyPdfAttachment({ title: 'Chinese Translation PDF', pdfPath: 'C:/Zotero/storage/BBB/paper_zh_CN.pdf', index: 1, totalCount: 2 });
  assert.equal(orig.variant, 'orig');
  assert.equal(orig.label, '原版');
  assert.equal(zh.variant, 'zh');
  assert.equal(zh.label, '中译版');

  const paper = {
    id: 'zotero:1:ABC123',
    title: 'Deep Residual Learning',
    pdfPath: 'C:/Zotero/storage/AAA/paper.pdf',
    pdfExists: true,
    attachments: [
      { attachmentKey: 'AAA', pdfPath: 'C:/Zotero/storage/AAA/paper.pdf', exists: true, variant: 'orig', label: '原版' },
      { attachmentKey: 'BBB', pdfPath: 'C:/Zotero/storage/BBB/paper_zh_CN.pdf', exists: true, variant: 'zh', label: '中译版' },
    ],
  };
  const variants = getPaperVariants(paper);
  assert.equal(variants.length, 2);
  assert.equal(variants[0].id, 'zotero:1:ABC123::att:AAA');
  assert.equal(variants[1].id, 'zotero:1:ABC123::att:BBB');
  assert.equal(getCanonicalPaperId(variants[1]), 'zotero:1:ABC123');
  assert.equal(toCanonicalPaper(variants[1]).id, 'zotero:1:ABC123');
});

test('1.5.0 Gemini provider matches modern Lexical textbox selectors and /u/0/app home redirect', () => {
  const gemini = require('../src/main/ai/providers/gemini');
  const { extractConversationIdentity } = require('../src/main/ai/providers');
  assert.ok(gemini.selectors.some((sel) => sel.includes('role="textbox"') && sel.includes('Gemini')));
  assert.ok(gemini.selectors.includes('form div[role="textbox"][contenteditable="true"]'));
  const a = extractConversationIdentity('gemini', 'https://gemini.google.com/app');
  const b = extractConversationIdentity('gemini', 'https://gemini.google.com/u/0/app');
  const c = extractConversationIdentity('gemini', 'https://gemini.google.com/u/0/app/abc123def');
  assert.equal(a.isHome, true);
  assert.equal(a.threadId, null);
  assert.equal(b.isHome, true);
  assert.equal(b.threadId, null);
  assert.equal(c.isHome, false);
  assert.equal(c.threadId, 'app:abc123def');
});

test('1.6.0 annotation CRUD, tag normalization, and Zotero tombstones', (t) => {
  const { root } = fixture(t);
  const store = new StorageService({ userDataDir: path.join(root, 'ann-user'), defaultDocumentsDir: root });
  const saved = store.upsertAnnotation({ paperId: 'local:A', page: 2, tags: ['##method', ' method '], comment: 'check' });
  assert.deepEqual(saved.tags, ['method']);
  assert.equal(store.getAnnotationsStore().items[saved.id].comment, 'check');
  store.upsertAnnotation({ id: 'zotero-ann:1:4', paperId: 'local:A', text: 'old' });
  assert.equal(store.mergeAnnotations([{ id: 'zotero-ann:1:4', text: 'zotero' }]).length, 2);
  store.deleteAnnotation('zotero-ann:1:4');
  assert.equal(store.mergeAnnotations([{ id: 'zotero-ann:1:4', text: 'zotero' }].filter(Boolean)).some((x) => x.id === 'zotero-ann:1:4'), false);
});

test('1.6.1 annotation schema, tombstone race guard, and stable attachment identities', (t) => {
  const { root } = fixture(t);
  const store = new StorageService({ userDataDir: path.join(root, 'ann-schema-user'), defaultDocumentsDir: root });
  const saved = store.upsertAnnotation({
    id: 'ann:segments',
    paperId: 'local:A::att:ZH',
    page: 2,
    rects: [[0, 0, 10, 10]],
    pageSegments: [
      { page: 4, rects: [[0, 0, 4, 4]] },
      { page: 2, rects: [[0, 0, 10, 10]] },
    ],
    color: 'invalid',
    tags: ['##method', 'safe tag'],
  });
  assert.deepEqual(saved.pageSegments.map((x) => x.page), [2, 4]);
  assert.equal(saved.color, '#ffd400');
  assert.deepEqual(saved.tags, ['method', 'safe_tag']);
  assert.throws(() => store.upsertAnnotation({ id: 'ann:bad', paperId: 'local:A', page: 0 }), /页码/);
  store.upsertAnnotation({ id: 'zotero-ann:1:ZKEY', paperId: 'local:A', comment: 'before delete' });
  store.deleteAnnotation('zotero-ann:1:ZKEY');
  assert.throws(
    () => store.upsertAnnotation({ id: 'zotero-ann:1:ZKEY', paperId: 'local:A', comment: 'late write' }),
    /迟到更新/
  );
  const localEdited = store.upsertAnnotation({
    id: 'zotero-ann:1:EDITED',
    paperId: 'local:A',
    comment: 'local edit',
  });
  const mergedEdited = store.mergeAnnotations([{
    id: 'zotero-ann:1:EDITED',
    legacyId: 'zotero-ann:1:EDITED',
    source: 'zotero',
    paperId: 'local:A',
    updatedAt: '2020-01-01T00:00:00.000Z',
  }]).find((item) => item.id === 'zotero-ann:1:EDITED');
  assert.equal(mergedEdited.updatedAt, localEdited.updatedAt);
  const { classifyAndSortPdfAttachments } = require('../src/main/zotero-service');
  const attachments = [
    { attachmentKey: 'O', title: 'Original PDF', pdfPath: path.join(root, 'orig.pdf'), exists: false },
    { attachmentKey: 'Z', title: 'Chinese Translation PDF', pdfPath: path.join(root, 'zh.pdf'), exists: true },
  ];
  const offline = classifyAndSortPdfAttachments(attachments);
  const online = classifyAndSortPdfAttachments(offline.map((x) => ({ ...x, exists: true })));
  assert.deepEqual(offline.map((x) => x.attachmentKey), ['O', 'Z']);
  assert.deepEqual(online.map((x) => x.attachmentKey), ['O', 'Z']);
});

test('1.6.1 WAL Local API overlay imports key-based Zotero annotations', async (t) => {
  const { root } = fixture(t);
  const { overlayRecentItemsFromLocalApi } = require('../src/main/zotero-service');
  const pdfPath = path.join(root, 'paper.pdf');
  fs.writeFileSync(pdfPath, '%PDF-1.4 sample');
  const sqlite = {
    walWarning: 'stale',
    collections: [],
    items: [{
      id: 'zotero:1:PAPER', libraryID: 1, key: 'PAPER', title: 'Paper',
      attachments: [{ attachmentKey: 'ATT', label: '原版', variant: 'orig', pdfPath, exists: true }],
    }],
    annotations: [],
  };
  const fetchJson = async (url) => {
    if (url.includes('/top?')) return [];
    if (url.includes('itemType=annotation')) {
      return [{ data: {
        itemType: 'annotation', key: 'ANNKEY01', itemID: 42, parentItem: 'ATT',
        annotationPosition: JSON.stringify({ pageIndex: 2, rects: [[1, 2, 3, 4]] }),
        annotationText: 'quote', annotationComment: '<b>comment</b>', annotationColor: '#5fb236',
        annotationPageLabel: '3', tags: [{ tag: 'method' }],
      } }];
    }
    return [];
  };
  const result = await overlayRecentItemsFromLocalApi(sqlite, { dataDir: root, profileDataDir: root, fetchJson });
  assert.equal(result.annotations.length, 1);
  assert.equal(result.annotations[0].id, 'zotero-ann:1:ANNKEY01');
  assert.equal(result.annotations[0].legacyId, 'zotero-ann:1:42');
  assert.equal(result.annotations[0].page, 3);
  assert.equal(result.annotations[0].comment, '**comment**');
});

test('1.6.1 page segment normalization preserves non-adjacent pages and legacy compatibility', async () => {
  const { normalizePageSegments } = await import('../src/renderer/annotations.mjs');
  assert.deepEqual(
    normalizePageSegments({
      page: 2,
      rects: [[1, 1, 2, 2]],
      nextPageRects: [[3, 3, 4, 4]],
    }).map((segment) => segment.page),
    [2, 3]
  );
  assert.deepEqual(
    normalizePageSegments({
      pageSegments: [
        { page: 7, rects: [[7, 7, 8, 8]] },
        { page: 2, rects: [[2, 2, 3, 3]] },
        { page: 5, rects: [[5, 5, 6, 6]] },
      ],
    }).map((segment) => segment.page),
    [2, 5, 7]
  );
});

test('1.7.0 reading themes normalize and persist eye-care paper palettes', (t) => {
  const { root } = fixture(t);
  const store = new StorageService({ userDataDir: path.join(root, 'theme-user'), defaultDocumentsDir: root });
  assert.equal(store.getConfig().readingTheme, 'day');
  assert.equal(store.getConfig().pdfNightPaper, true);
  store.updateConfig({ readingTheme: 'sepia' });
  assert.equal(store.getConfig().readingTheme, 'sepia');
  store.updateConfig({ readingTheme: 'sage', pdfNightPaper: false });
  assert.equal(store.getConfig().readingTheme, 'sage');
  assert.equal(store.getConfig().pdfNightPaper, false);
  store.updateConfig({ readingTheme: 'unknown-theme' });
  assert.equal(store.getConfig().readingTheme, 'day');
});
