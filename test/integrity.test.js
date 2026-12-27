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
  assert.equal(singleZh.id, 'zotero:1:SINGLE');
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
