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

test('an unreadable store cannot silently become a writable empty library', t => {
  const reopen = fixture(t);
  const store = reopen();
  for (const file of [store.annotationsPath, store.configPath, store.bindingsPath, store.localLibraryPath]) {
    for (const contents of ['{"broken":', 'null', '[]']) {
      fs.writeFileSync(file, contents);
      assert.throws(reopen, error => error.message.includes(path.basename(file)));
      assert.equal(fs.readFileSync(file, 'utf8'), contents);
    }
    fs.unlinkSync(file);
  }
  fs.writeFileSync(store.annotationsPath, '{"items":[],"tombstones":{}}');
  assert.throws(reopen, /annotations\.json/);
});

test('failed writes do not publish provisional state or leak into the next commit', t => {
  const reopen = fixture(t);
  const store = reopen();
  const record = store.upsertAnnotation({ paperId: 'local:A', comment: 'keep' });
  const write = store._writeJson;
  store._writeJson = () => { throw new Error('disk full'); };
  assert.throws(() => store.deleteAnnotation(record.id), /disk full/);
  assert.throws(() => store.upsertAnnotation({ ...record, comment: 'lost' }), /disk full/);
  assert.throws(() => store.updateBinding('local:A', { lastPage: 9 }), /disk full/);
  assert.deepEqual(store.getAnnotationsStore(), reopen().getAnnotationsStore());
  assert.deepEqual(store.getAllBindings(), {});
  store._writeJson = write;
  store.upsertAnnotation({ paperId: 'local:B' });
  assert.equal(reopen().getAnnotationsStore().items[record.id].comment, 'keep');
});

test('a partial update preserves annotation color and attachment identity', t => {
  const store = fixture(t)();
  const { id } = store.upsertAnnotation({ paperId: 'local:A::att:2', color: '#ff6666', attachmentKey: '2' });
  const next = store.upsertAnnotation({ id, comment: 'edited' });
  assert.equal(next.color, '#ff6666');
  assert.equal(next.attachmentKey, '2');
  assert.equal(next.canonicalPaperId, 'local:A');
});

test('Zotero aliases merge once and deleting the new id also hides the legacy entry', t => {
  const store = fixture(t)();
  const old = { id: 'zotero-ann:1:123', paperId: 'zotero:1:P', page: 1, comment: 'mine' };
  store.upsertAnnotation(old);
  const remote = { ...old, source: 'zotero', id: 'zotero-ann:1:KEY', legacyId: old.id, page: 2, comment: '' };
  const merged = store.mergeAnnotations([remote]);
  assert.deepEqual(merged.map(a => [a.id, a.page, a.comment]), [[remote.id, 2, 'mine']]);
  store.upsertAnnotation({ ...merged[0], comment: 'latest' });
  assert.equal(store.mergeAnnotations([remote])[0].comment, 'latest');
  store.deleteAnnotation(remote.id);
  assert.deepEqual(store.mergeAnnotations([remote]), []);
});
