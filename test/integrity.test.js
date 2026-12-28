'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { StorageService } = require('../src/main/storage-service');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-integrity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return () => new StorageService({ userDataDir: root, defaultDocumentsDir: root });
}

test('an unreadable store cannot silently become a writable empty library', (t) => {
  const reopen = fixture(t);
  const store = reopen();
  for (const file of [
    store.annotationsPath,
    store.configPath,
    store.bindingsPath,
    store.localLibraryPath,
  ]) {
    for (const contents of ['{"broken":', 'null', '[]']) {
      fs.writeFileSync(file, contents);
      assert.throws(reopen, (error) => error.message.includes(path.basename(file)));
      assert.equal(fs.readFileSync(file, 'utf8'), contents);
    }
    fs.unlinkSync(file);
  }
  fs.writeFileSync(store.annotationsPath, '{"items":[],"tombstones":{}}');
  assert.throws(reopen, /annotations\.json/);
});

test('failed writes do not publish provisional state or leak into the next commit', (t) => {
  const reopen = fixture(t);
  const store = reopen();
  const record = store.upsertAnnotation({ paperId: 'local:A', comment: 'keep' });
  const write = store._writeJson;
  store._writeJson = () => {
    throw new Error('disk full');
  };
  assert.throws(() => store.deleteAnnotation(record.id), /disk full/);
  assert.throws(() => store.upsertAnnotation({ ...record, comment: 'lost' }), /disk full/);
  assert.throws(() => store.updateBinding('local:A', { lastPage: 9 }), /disk full/);
  assert.deepEqual(store.getAnnotationsStore(), reopen().getAnnotationsStore());
  assert.deepEqual(store.getAllBindings(), {});
  store._writeJson = write;
  store.upsertAnnotation({ paperId: 'local:B' });
  assert.equal(reopen().getAnnotationsStore().items[record.id].comment, 'keep');
});

test('a partial update preserves annotation color and attachment identity', (t) => {
  const store = fixture(t)();
  const { id } = store.upsertAnnotation({
    paperId: 'local:A::att:2',
    color: '#ff6666',
    attachmentKey: '2',
  });
  const next = store.upsertAnnotation({ id, comment: 'edited' });
  assert.equal(next.color, '#ff6666');
  assert.equal(next.attachmentKey, '2');
  assert.equal(next.canonicalPaperId, 'local:A');
});

test('Zotero aliases merge once and deleting the new id also hides the legacy entry', (t) => {
  const store = fixture(t)();
  const old = { id: 'zotero-ann:1:123', paperId: 'zotero:1:P', page: 1, comment: 'mine' };
  store.upsertAnnotation(old);
  const remote = {
    ...old,
    source: 'zotero',
    id: 'zotero-ann:1:KEY',
    legacyId: old.id,
    page: 2,
    comment: '',
  };
  const merged = store.mergeAnnotations([remote]);
  assert.deepEqual(
    merged.map((a) => [a.id, a.page, a.comment]),
    [[remote.id, 2, 'mine']]
  );
  store.upsertAnnotation({ ...merged[0], comment: 'latest' });
  assert.equal(store.mergeAnnotations([remote])[0].comment, 'latest');
  store.deleteAnnotation(remote.id);
  assert.deepEqual(store.mergeAnnotations([remote]), []);
});

test('single PDF attachments resolve by key without crossing library boundaries', async () => {
  const { indexPaperVariants } = await import('../src/renderer/paper-variants.mjs');
  const { resolveAnnotationPaper } = indexPaperVariants(
    [1, 2].map((n) => ({
      id: 'zotero:' + n + ':K',
      attachments: [{ attachmentKey: 'A', exists: true, pdfPath: n + '.pdf' }],
    }))
  );
  const source = { paperId: 'zotero:2:K', attachmentKey: 'A' };
  assert.equal(resolveAnnotationPaper(source).pdfPath, '2.pdf');
  assert.equal(resolveAnnotationPaper({ ...source, attachmentKey: 'deleted' }), null);
});

test('unrelated Local API annotations without numeric ids remain distinct', async () => {
  const { overlayRecentItemsFromLocalApi } = require('../src/main/zotero-service');
  const library = {
    walWarning: 'stale',
    items: [{ id: 'zotero:1:P', libraryID: 1, attachments: [{ attachmentKey: 'A' }] }],
    annotations: [{ id: 'zotero-ann:2:X', zoteroKey: 'X', legacyId: '' }],
  };
  const result = await overlayRecentItemsFromLocalApi(library, {
    dataDir: __dirname,
    profileDataDir: __dirname,
    fetchJson: async (url) =>
      url.includes('itemType=annotation')
        ? ['X', 'Y'].map((key) => ({
            data: { key, parentItem: 'A', itemType: 'annotation' },
          }))
        : [],
  });
  assert.deepEqual(result.annotations.map((x) => x.id).sort(), [
    'zotero-ann:1:X',
    'zotero-ann:1:Y',
    'zotero-ann:2:X',
  ]);
});

test('local PDF updates and removals are not published after failed commits', (t) => {
  const reopen = fixture(t);
  const store = reopen();
  const pdf = path.join(store.userDataDir, 'sample.pdf');
  fs.writeFileSync(pdf, '%PDF-1.4');
  const [item] = store.importLocalPdfs([pdf]);
  const write = store._writeJson;
  store._writeJson = () => {
    throw Error('disk full');
  };
  assert.throws(() => store.updateLocalItemMeta(item.id, { title: 'uncommitted' }), /disk full/);
  assert.throws(() => store.removeLocalItem(item.id), /disk full/);
  assert.deepEqual(store.getLocalLibrary(), reopen().getLocalLibrary());
  store._writeJson = write;
  store.updateLocalItemMeta(item.id, { year: '2026' });
  assert.equal(reopen().getLocalLibrary().items[0].title, item.title);
});

test('resolvePaperVariant hydrates single-PDF attachment identity and config tolerates non-string paths', async (t) => {
  const { resolvePaperVariant } = await import('../src/renderer/paper-variants.mjs');
  const singleZh = resolvePaperVariant({
    id: 'zotero:1:SINGLE',
    title: 'Single Translated PDF',
    pdfPath: 'zh.pdf',
    pdfExists: true,
    attachments: [
      { attachmentKey: 'ATT_ZH', label: '中译版', variant: 'zh', pdfPath: 'zh.pdf', exists: true },
    ],
  });
  assert.equal(singleZh.id, 'zotero:1:SINGLE::att:ATT_ZH');
  assert.equal(singleZh.attachmentKey, 'ATT_ZH');
  assert.equal(singleZh.attachmentVariant, 'zh');
  assert.equal(singleZh.attachmentLabel, '中译版');

  const reopen = fixture(t);
  const initial = reopen();
  fs.writeFileSync(
    initial.configPath,
    JSON.stringify({ notesDir: 12345, zoteroDataDir: ['invalid'], readingTheme: 'sage' })
  );
  const recovered = reopen();
  assert.equal(typeof recovered.getConfig().notesDir, 'string');
  assert.ok(recovered.getConfig().notesDir.length > 0);
  assert.equal(recovered.getConfig().zoteroDataDir, '');
  assert.equal(recovered.getConfig().readingTheme, 'sage');
});

test('context menu supports PDF selection copy, AI editable paste/spellcheck, safe links and navigation', () => {
  const { EventEmitter } = require('node:events');
  const { buildContextMenuTemplate, attachContextMenu } = require('../src/main/context-menu');

  const actions = [];
  const wc = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    copy: () => actions.push('copy'),
    cut: () => actions.push('cut'),
    paste: () => actions.push('paste'),
    pasteAndMatchStyle: () => actions.push('paste-plain'),
    undo: () => actions.push('undo'),
    redo: () => actions.push('redo'),
    selectAll: () => actions.push('select-all'),
    replaceMisspelling: (w) => actions.push('spell:' + w),
    copyImageAt: (x, y) => actions.push(`img:${x},${y}`),
    goBack: () => actions.push('back'),
    goForward: () => actions.push('forward'),
    reload: () => actions.push('reload'),
    navigationHistory: { canGoBack: () => true, canGoForward: () => false },
  });

  // 1. Empty click on main window produces no menu
  assert.deepEqual(buildContextMenuTemplate(wc, {}), []);

  // 2. PDF / AI reply text selection offers Copy (and blocks unsafe file:// or javascript: links)
  const pdfMenu = buildContextMenuTemplate(wc, {
    selectionText: 'Selected PDF theorem',
    linkURL: 'javascript:alert(1)',
    editFlags: { canCopy: true },
  });
  assert.deepEqual(
    pdfMenu.map((item) => item.label),
    ['复制']
  );
  pdfMenu[0].click();
  assert.deepEqual(actions.splice(0), ['copy']);

  // 3. Editable AI composer with image on clipboard enables Paste & Spellcheck
  const clipWritten = [];
  const openedLinks = [];
  const clip = {
    readText: () => '',
    readImage: () => ({ isEmpty: () => false }),
    writeText: (t) => clipWritten.push(t),
  };
  const sh = { openExternal: (u) => openedLinks.push(u) };
  const editMenu = buildContextMenuTemplate(
    wc,
    {
      isEditable: true,
      misspelledWord: 'teh',
      dictionarySuggestions: ['the'],
      selectionText: 'teh',
      editFlags: { canUndo: true, canRedo: false, canCut: true, canCopy: true, canPaste: false },
    },
    { allowNavigation: true, clipboardAdapter: clip, shellAdapter: sh }
  );
  const byLabel = new Map(editMenu.filter((i) => i.label).map((i) => [i.label, i]));
  assert.equal(byLabel.get('粘贴').enabled, true);
  assert.equal(byLabel.get('粘贴为纯文本').enabled, true);
  byLabel.get('the').click();
  byLabel.get('粘贴').click();
  assert.deepEqual(actions.splice(0), ['spell:the', 'paste']);

  // 4. AI view link + image + navigation menu and popup wiring
  const popped = [];
  const win = { isDestroyed: () => false };
  const detach = attachContextMenu(wc, {
    getWindow: () => win,
    allowNavigation: true,
    clipboardAdapter: clip,
    shellAdapter: sh,
    onReload: () => actions.push('custom-reload'),
    menuAdapter: {
      buildFromTemplate: (tpl) => ({
        popup: (opts) => popped.push({ tpl, opts }),
      }),
    },
  });
  wc.emit(
    'context-menu',
    {},
    {
      mediaType: 'image',
      hasImageContents: true,
      x: 42,
      y: 88,
      linkURL: 'https://scholar.google.com/scholar?q=transformer',
    }
  );
  assert.equal(popped.length, 1);
  assert.equal(popped[0].opts.window, win);
  const aiLabels = new Map(popped[0].tpl.filter((i) => i.label).map((i) => [i.label, i]));
  aiLabels.get('复制图片').click();
  aiLabels.get('在浏览器中打开链接').click();
  aiLabels.get('复制链接地址').click();
  aiLabels.get('后退').click();
  aiLabels.get('重新加载页面').click();
  assert.equal(aiLabels.get('前进').enabled, false);
  assert.deepEqual(actions.splice(0), ['img:42,88', 'back', 'custom-reload']);
  assert.deepEqual(openedLinks, ['https://scholar.google.com/scholar?q=transformer']);
  assert.deepEqual(clipWritten, ['https://scholar.google.com/scholar?q=transformer']);

  detach();
  wc.emit('context-menu', {}, { selectionText: 'after detach' });
  assert.equal(popped.length, 1);
});

test('a stale writer cannot silently replace a newer annotation or configuration snapshot', (t) => {
  const open = fixture(t);
  const a = open(),
    b = open();
  a.upsertAnnotation({ id: 'a', paperId: 'local:A' });
  assert.throws(() => b.upsertAnnotation({ id: 'b', paperId: 'local:B' }), /annotations\.json/);
  assert.deepEqual(Object.keys(open().getAnnotationsStore().items), ['a']);
  a.updateConfig({ leftPaneWidth: 300 });
  const c = open();
  a.updateConfig({ leftPaneWidth: 400 });
  assert.throws(() => c.updateConfig({ leftPaneWidth: 500 }), /config\.json/);
  assert.equal(open().getConfig().leftPaneWidth, 400);
});

test('bulk import resolves each new PDF once and shares duplicates within and across batches', (t) => {
  const store = fixture(t)();
  const files = Array.from({ length: 30 }, (_, i) => path.join(store.userDataDir, i + '.pdf'));
  files.forEach((file) => fs.writeFileSync(file, '%PDF-1.4'));
  const realpath = fs.realpathSync.native;
  const spy = t.mock.method(fs.realpathSync, 'native', realpath);
  const items = store.importLocalPdfs([...files, files[0]]);
  assert.equal(items[0].id, items.at(-1).id);
  assert.ok(spy.mock.callCount() <= files.length * 2);
  assert.equal(store.importLocalPdfs([files[1]])[0].id, items[1].id);
  assert.equal(store.localLibrary.items.length, files.length);
});

test('background annotation storage orders edits, rejects invalid input and drains before exit', async (t) => {
  const open = fixture(t);
  const store = new StorageService({ userDataDir: open().userDataDir, backgroundAnnotations: true });
  t.after(() => store.annotationWorker.close());
  const record = { id: 'first', paperId: 'local:demo' };
  const a = store.upsertAnnotation({ ...record, comment: 'one' });
  const b = store.upsertAnnotation({ ...record, comment: 'two' });
  await Promise.all([a, b, store.flushAllNoteQueues()]);
  assert.equal(open().getAnnotationsStore().items.first.comment, 'two');
  await assert.rejects(store.upsertAnnotation({ ...record, page: 0 }), /页码/);
  assert.equal((await store.mergeAnnotations([]))[0].comment, 'two');
  await store.deleteAnnotation('first');
  assert.deepEqual(open().getAnnotationsStore().items, {});
  await store.close();
  await store.flushAllNoteQueues();
});

test('JsonFiles self-heals metadata-only touches while still rejecting real external content edits', (t) => {
  const open = fixture(t);
  const store = open();
  store.updateConfig({ leftPaneWidth: 320 });
  store.updateBinding('zotero:1:DEMO', { lastPage: 4 });

  // Simulate cloud sync / backup / antivirus touching mtime or rewriting identical bytes
  const future = new Date(Date.now() + 60000);
  fs.utimesSync(store.configPath, future, future);
  const identicalBytes = fs.readFileSync(store.bindingsPath);
  const swapped = store.bindingsPath + '.sync-swap';
  fs.writeFileSync(swapped, identicalBytes);
  fs.renameSync(swapped, store.bindingsPath);

  assert.equal(store.updateConfig({ leftPaneWidth: 360 }).leftPaneWidth, 360);
  assert.equal(store.updateBinding('zotero:1:DEMO', { lastPage: 7 }).lastPage, 7);

  // Genuine external content edit must still fail closed, even on a same-value write attempt
  fs.writeFileSync(
    store.configPath,
    JSON.stringify({ ...store.getConfig(), leftPaneWidth: 500 }, null, 2)
  );
  assert.throws(() => store.updateConfig({ leftPaneWidth: 360 }), /config\.json/);
  assert.equal(open().getConfig().leftPaneWidth, 500);
});
