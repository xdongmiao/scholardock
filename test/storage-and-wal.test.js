'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');

const {
  StorageService,
  computeNoteContentVersion,
  readMarkdownFrontMatterIdentity,
  inspectMarkdownContentFrontMatter,
  classifyFrontMatterOwnership,
} = require('../src/main/storage-service');
const { loadZoteroSqliteLibrary } = require('../src/main/zotero-service');

test('StorageService rejects empty notesDir, serializes per-paper note writes, and protects notesDir switch conflicts', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-rev-notes-'));
  const dir1 = path.join(tmpRoot, 'notes-old');
  const dir2 = path.join(tmpRoot, 'notes-new');
  fs.mkdirSync(dir1, { recursive: true });
  fs.mkdirSync(dir2, { recursive: true });

  const storage = new StorageService({
    userDataDir: path.join(tmpRoot, 'userData'),
    defaultZoteroInfo: { dataDir: path.join(tmpRoot, 'Zotero'), attachmentBaseDir: '' },
    defaultDocumentsDir: tmpRoot,
  });
  storage.updateConfig({ notesDir: dir1 });

  // 1) Empty notesDir must be rejected before persisting
  assert.throws(() => storage.updateConfig({ notesDir: '   ' }), /笔记.*目录/);
  assert.equal(storage.getConfig().notesDir, dir1);
  const persistedCfg = JSON.parse(fs.readFileSync(storage.configPath, 'utf8'));
  assert.equal(persistedCfg.notesDir, dir1);

  const paper = {
    id: 'zotero:1:P001',
    source: 'zotero',
    libraryID: 1,
    key: 'P001',
    title: 'Test Note Ordering',
    authors: ['Alice Smith'],
    year: '2025',
  };

  // 2) Concurrent saveNote + appendToNote on the same paper must serialize in FIFO order
  const initNote = await storage.loadOrInitNote(paper);
  const pSave = storage.saveNote(paper, 'USER_LATEST_TYPED_BODY\n', {
    expectedNotePath: initNote.notePath,
  });
  const pAppend = storage.appendToNote(paper, '### AI_REPLY_APPENDED');
  await Promise.all([pSave, pAppend]);

  const diskAfterQueue = fs.readFileSync(initNote.notePath, 'utf8');
  assert.ok(diskAfterQueue.includes('USER_LATEST_TYPED_BODY'), 'user edit must not be lost');
  assert.ok(diskAfterQueue.includes('### AI_REPLY_APPENDED'), 'append must follow user edit');
  assert.ok(
    diskAfterQueue.indexOf('USER_LATEST_TYPED_BODY') < diskAfterQueue.indexOf('### AI_REPLY_APPENDED'),
    'append must appear after saved edit'
  );

  // 3) Switching notesDir must not let stale expectedNotePath overwrite an existing file in dir2,
  //    and optional migration with conflict must preserve BOTH files
  const noteFileName = path.basename(initNote.notePath);
  const dir2ExistingPath = path.join(dir2, noteFileName);
  fs.writeFileSync(dir2ExistingPath, '# PREEXISTING IN NEW DIR\nDO NOT CLOBBER\n', 'utf8');

  const mig = await storage.changeNotesDirectory(dir2, { migrate: true });
  assert.equal(storage.getConfig().notesDir, dir2);
  // Preexisting file in dir2 must remain untouched
  assert.equal(
    fs.readFileSync(dir2ExistingPath, 'utf8'),
    '# PREEXISTING IN NEW DIR\nDO NOT CLOBBER\n'
  );
  assert.equal(mig.conflicts.length, 1);
  assert.equal(fs.existsSync(mig.conflicts[0].migratedCopyPath), true);
  assert.ok(
    fs.readFileSync(mig.conflicts[0].migratedCopyPath, 'utf8').includes('USER_LATEST_TYPED_BODY')
  );

  // Even if a late save arrives carrying old expectedNotePath (dir1), dir2ExistingPath must never be overwritten
  await storage.saveNote(paper, 'LATE_FLUSH_TO_OLD_DIR\n', {
    expectedNotePath: initNote.notePath,
  });
  assert.equal(fs.readFileSync(initNote.notePath, 'utf8'), 'LATE_FLUSH_TO_OLD_DIR\n');
  assert.equal(
    fs.readFileSync(dir2ExistingPath, 'utf8'),
    '# PREEXISTING IN NEW DIR\nDO NOT CLOBBER\n'
  );

  // Reloading paper note now loads dir2's preexisting file cleanly
  const reloadedInDir2 = await storage.loadOrInitNote(paper);
  assert.equal(reloadedInDir2.notePath, dir2ExistingPath);
  assert.ok(reloadedInDir2.content.includes('DO NOT CLOBBER'));

  // 4) Real filesystem write failure (EISDIR) inside _enqueueNoteOp must reject cleanly to caller
  //    with ZERO secondary unhandledRejection events, and allow subsequent queued writes to continue
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const dirAsFileTarget = path.join(tmpRoot, 'not-a-regular-file-dir');
    fs.mkdirSync(dirAsFileTarget, { recursive: true });
    await assert.rejects(
      storage.saveNote(paper, 'SHOULD_FAIL_WITH_EISDIR', {
        expectedNotePath: dirAsFileTarget,
      }),
      /EISDIR|illegal operation on a directory/i
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(unhandled.length, 0, 'Failed queued write must not emit unhandledRejection');

    // Queue for `paper` must remain healthy after rejection
    await storage.saveNote(paper, '# RECOVERED_AFTER_EISDIR\n', {
      expectedNotePath: dir2ExistingPath,
    });
    assert.equal(fs.readFileSync(dir2ExistingPath, 'utf8'), '# RECOVERED_AFTER_EISDIR\n');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('StorageService isolates cross-library same-key items and only auto-migrates unambiguous legacy bindings', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-rev-crosslib-'));
  const userDataDir = path.join(tmpRoot, 'userData');
  fs.mkdirSync(userDataDir, { recursive: true });

  // Seed legacy 1.0.0 bindings: one unique key, one colliding key across two libraries
  fs.writeFileSync(
    path.join(userDataDir, 'paper-bindings.json'),
    JSON.stringify(
      {
        'zotero:UNIQUE01': {
          sessions: { gemini: 'https://gemini.google.com/app/unique_thread' },
          lastPage: 7,
          scale: '1.5',
        },
        'zotero:EXAMPLE1': {
          sessions: { gemini: 'https://gemini.google.com/app/ambiguous_thread' },
          lastPage: 3,
          scale: '1.25',
        },
      },
      null,
      2
    ),
    'utf8'
  );

  const storage = new StorageService({
    userDataDir,
    defaultZoteroInfo: { dataDir: path.join(tmpRoot, 'Zotero'), attachmentBaseDir: '' },
    defaultDocumentsDir: tmpRoot,
  });

  const itemLib1 = {
    id: 'zotero:1:EXAMPLE1',
    source: 'zotero',
    libraryID: 1,
    key: 'EXAMPLE1',
    title: 'Same Title',
    authors: ['Same Author'],
    year: '2024',
  };
  const itemLib2 = {
    id: 'zotero:2:EXAMPLE1',
    source: 'zotero',
    libraryID: 2,
    key: 'EXAMPLE1',
    title: 'Same Title',
    authors: ['Same Author'],
    year: '2024',
  };
  const itemUnique = {
    id: 'zotero:3:UNIQUE01',
    source: 'zotero',
    libraryID: 3,
    key: 'UNIQUE01',
    title: 'Paper',
    authors: [],
    year: '',
  };

  // Pre-seed a real 1.0.0 note file ("Paper_UNIQUE01.md") for non-1 libraryID=3 before migration
  const legacyLib3NotePath = path.join(storage.getConfig().notesDir, 'Paper_UNIQUE01.md');
  fs.writeFileSync(
    legacyLib3NotePath,
    '# Legacy 1.0.0 Non-Default Library Note\nPRESERVED_LIB3_CONTENT\n',
    'utf8'
  );

  storage.migrateLegacyZoteroBindings([itemLib1, itemLib2, itemUnique]);

  // Unique key in libraryID=3 migrated cleanly AND continues using existing Paper_UNIQUE01.md!
  assert.equal(
    storage.getBinding('zotero:3:UNIQUE01').sessions.gemini,
    'https://gemini.google.com/app/unique_thread'
  );
  assert.equal(storage.getBinding('zotero:3:UNIQUE01').lastPage, 7);
  assert.equal(storage.getAllBindings()['zotero:UNIQUE01'], undefined);

  const openedUniqueLib3 = await storage.loadOrInitNote(itemUnique);
  assert.equal(openedUniqueLib3.notePath, legacyLib3NotePath);
  assert.ok(openedUniqueLib3.content.includes('PRESERVED_LIB3_CONTENT'));
  assert.equal(
    fs.existsSync(path.join(storage.getConfig().notesDir, 'Paper_L3_UNIQUE01.md')),
    false,
    'Must continue legacy Paper_UNIQUE01.md instead of creating duplicate Paper_L3_UNIQUE01.md'
  );

  // Ambiguous key across library 1 and library 2 must NOT be auto-assigned to either
  assert.equal(storage.getBinding('zotero:1:EXAMPLE1').sessions.gemini, undefined);
  assert.equal(storage.getBinding('zotero:2:EXAMPLE1').sessions.gemini, undefined);
  assert.ok(storage.getAllBindings()['zotero:EXAMPLE1']);

  // Separate note files & separate screenshot asset directories
  const n1 = await storage.loadOrInitNote(itemLib1);
  const n2 = await storage.loadOrInitNote(itemLib2);
  assert.notEqual(n1.notePath, n2.notePath);

  await storage.appendToNote(itemLib1, 'LIB1_ONLY_NOTE');
  await storage.appendToNote(itemLib2, 'LIB2_ONLY_NOTE');
  assert.ok(!fs.readFileSync(n1.notePath, 'utf8').includes('LIB2_ONLY_NOTE'));
  assert.ok(!fs.readFileSync(n2.notePath, 'utf8').includes('LIB1_ONLY_NOTE'));

  const png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const a1 = await storage.saveCroppedImageAsset(itemLib1, png, 1);
  const a2 = await storage.saveCroppedImageAsset(itemLib2, png, 1);
  assert.notEqual(path.dirname(a1.absPath), path.dirname(a2.absPath));

  // Cross-directory & wrong-mapping target rejection in saveNote / appendToNote (Audit-3 P1-1 storage guard)
  const wrongDir = path.join(tmpRoot, 'other-notes-dir');
  fs.mkdirSync(wrongDir, { recursive: true });
  await assert.rejects(
    storage.saveNote(itemLib1, 'BLOCKED', {
      expectedNotePath: n1.notePath,
      expectedNotesDir: wrongDir,
    }),
    /目录不一致/
  );
  await assert.rejects(
    storage.saveNote(itemLib1, 'BLOCKED', {
      expectedNotePath: path.join(path.dirname(n1.notePath), 'WrongMappedName.md'),
      expectedNotesDir: path.dirname(n1.notePath),
    }),
    /映射不一致/
  );

  // Audit-3 P2-4: Never claim `OtherTopic_NEWKEY01.md` without legacy binding or with conflicting front-matter `paper_id`!
  const activeNotesDir = storage.getConfig().notesDir;
  const foreignFile = path.join(activeNotesDir, 'OtherTopic_NEWKEY01.md');
  const foreignOriginal = [
    '---',
    'paper_id: "local:FOREIGN_OWNER"',
    'title: "Other Topic Entirely"',
    '---',
    '',
    '# Other Topic Content',
    '',
  ].join('\n');
  fs.writeFileSync(foreignFile, foreignOriginal, 'utf8');

  const newZoteroEntry = {
    id: 'zotero:1:NEWKEY01',
    source: 'zotero',
    libraryID: 1,
    key: 'NEWKEY01',
    title: 'Brand New Paper',
    authors: ['Alice'],
    year: '2026',
  };
  storage.migrateLegacyZoteroBindings([itemLib1, itemLib2, itemUnique, newZoteroEntry]);
  const newEntryNote = await storage.loadOrInitNote(newZoteroEntry);
  assert.notEqual(newEntryNote.notePath, foreignFile);
  await storage.appendToNote(newZoteroEntry, 'NEW_PAPER_EXCERPT');
  assert.equal(
    fs.readFileSync(foreignFile, 'utf8'),
    foreignOriginal,
    'Foreign file sharing _NEWKEY01.md suffix must remain 100% untouched'
  );

  // Conversely, an orphaned 1.0.0 note whose front-matter explicitly carries `paper_id: "zotero:ORPHAN77"` IS adopted
  const orphan100File = path.join(activeNotesDir, 'CustomTitle_ORPHAN77.md');
  fs.writeFileSync(
    orphan100File,
    '---\npaper_id: "zotero:ORPHAN77"\ntitle: "Orphan Paper"\n---\n\nORPHAN_BODY_OK\n',
    'utf8'
  );
  const orphanItem = {
    id: 'zotero:4:ORPHAN77',
    source: 'zotero',
    libraryID: 4,
    key: 'ORPHAN77',
    title: 'Orphan Paper',
    authors: [],
    year: '2025',
  };
  storage.migrateLegacyZoteroBindings([orphanItem]);
  const openedOrphan = await storage.loadOrInitNote(orphanItem);
  assert.equal(openedOrphan.notePath, orphan100File);
  assert.ok(openedOrphan.content.includes('ORPHAN_BODY_OK'));

  // Audit-3 P2-4 Performance: 1,000 unmapped items + 501 .md files across 2 consecutive migrations -> at most 2 readdirSync calls!
  const perfDir = path.join(tmpRoot, 'perf-notes');
  fs.mkdirSync(perfDir, { recursive: true });
  for (let i = 0; i < 501; i++) {
    fs.writeFileSync(
      path.join(perfDir, `UnrelatedNote_${String(i).padStart(4, '0')}.md`),
      `---\npaper_id: "local:PERF_${i}"\n---\nbody\n`,
      'utf8'
    );
  }
  storage.updateConfig({ notesDir: perfDir });
  const items1000 = Array.from({ length: 1000 }, (_, idx) => ({
    id: `zotero:1:ITEM${String(idx).padStart(4, '0')}`,
    source: 'zotero',
    libraryID: 1,
    key: `ITEM${String(idx).padStart(4, '0')}`,
    title: `Bulk Paper ${idx}`,
    authors: [],
    year: '2026',
  }));

  let readdirCalls = 0;
  const origReaddirSync = fs.readdirSync;
  fs.readdirSync = function (...args) {
    readdirCalls += 1;
    return origReaddirSync.apply(this, args);
  };
  try {
    storage.migrateLegacyZoteroBindings(items1000);
    storage.migrateLegacyZoteroBindings(items1000);
  } finally {
    fs.readdirSync = origReaddirSync;
  }
  assert.equal(
    readdirCalls,
    2,
    `Expected single directory index per migration pass (2 calls total), got ${readdirCalls}`
  );

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('loadZoteroSqliteLibrary reads uncheckpointed WAL transactions (new attachment on existing paper, delete, standalone PDF, 60 bulk imports, multi-library same key)', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-rev-wal-'));
  const dataDir = path.join(tmpRoot, 'Zotero');
  fs.mkdirSync(path.join(dataDir, 'storage', 'ATT_WAL1'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'storage', 'STANDALONE1'), { recursive: true });
  const addedPdf = path.join(dataDir, 'storage', 'ATT_WAL1', 'new_supp.pdf');
  const standalonePdf = path.join(dataDir, 'storage', 'STANDALONE1', 'bare.pdf');
  fs.writeFileSync(addedPdf, '%PDF-1.4 wal attachment');
  fs.writeFileSync(standalonePdf, '%PDF-1.4 wal standalone');

  const sqlitePath = path.join(dataDir, 'zotero.sqlite');
  const nativeDb = new DatabaseSync(sqlitePath);

  nativeDb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA wal_autocheckpoint = 0;

    CREATE TABLE itemTypes (itemTypeID INT PRIMARY KEY, typeName TEXT);
    INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment'), (3, 'note');

    CREATE TABLE items (itemID INT PRIMARY KEY, itemTypeID INT, dateAdded TEXT, dateModified TEXT, key TEXT, libraryID INT DEFAULT 1);
    CREATE TABLE deletedItems (itemID INT PRIMARY KEY);
    CREATE TABLE deletedCollections (collectionID INT PRIMARY KEY);
    CREATE TABLE collections (collectionID INT PRIMARY KEY, collectionName TEXT, parentCollectionID INT, key TEXT, libraryID INT DEFAULT 1);
    CREATE TABLE collectionItems (collectionID INT, itemID INT, orderIndex INT);
    CREATE TABLE fields (fieldID INT PRIMARY KEY, fieldName TEXT);
    INSERT INTO fields VALUES (1, 'title'), (2, 'date');
    CREATE TABLE itemDataValues (valueID INT PRIMARY KEY, value TEXT);
    CREATE TABLE itemData (itemID INT, fieldID INT, valueID INT);
    CREATE TABLE creators (creatorID INT PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INT);
    CREATE TABLE itemCreators (itemID INT, creatorID INT, creatorTypeID INT, orderIndex INT);
    CREATE TABLE tags (tagID INT PRIMARY KEY, name TEXT);
    CREATE TABLE itemTags (itemID INT, tagID INT);
    CREATE TABLE itemAttachments (itemID INT PRIMARY KEY, parentItemID INT, linkMode INT, contentType TEXT, path TEXT);

    -- Initial checkpointed state: Item 1 (no attachment yet) and Item 2 (will be deleted in WAL)
    INSERT INTO items VALUES
      (1, 1, '2026-01-01', '2026-01-01', 'EXIST001', 1),
      (2, 1, '2026-01-01', '2026-01-01', 'TODEL002', 1);
    INSERT INTO itemDataValues VALUES (1, 'Existing Paper Getting Attachment In WAL'), (2, 'Paper Deleted In WAL');
    INSERT INTO itemData VALUES (1, 1, 1), (2, 1, 2);

    PRAGMA wal_checkpoint(FULL);
  `);

  // Now perform UNCHECKPOINTED WAL mutations while keeping nativeDb open!
  nativeDb.exec('BEGIN');
  // a) Delete Item 2 in WAL
  nativeDb.exec('INSERT INTO deletedItems VALUES (2)');
  // b) Attach PDF to existing Item 1 in WAL
  nativeDb.exec(`
    INSERT INTO items VALUES (10, 2, '2026-02-01', '2026-02-01', 'ATT_WAL1', 1);
    INSERT INTO itemAttachments VALUES (10, 1, 0, 'application/pdf', 'storage:new_supp.pdf');
  `);
  // c) Add standalone PDF attachment in WAL
  nativeDb.exec(`
    INSERT INTO items VALUES (11, 2, '2026-02-02', '2026-02-02', 'STANDALONE1', 1);
    INSERT INTO itemAttachments VALUES (11, NULL, 0, 'application/pdf', 'storage:bare.pdf');
  `);
  // d) Add colliding key 'EXAMPLE1' in libraryID 1 and libraryID 2
  nativeDb.exec(`
    INSERT INTO items VALUES
      (20, 1, '2026-02-03', '2026-02-03', 'EXAMPLE1', 1),
      (21, 1, '2026-02-03', '2026-02-03', 'EXAMPLE1', 2);
    INSERT INTO itemDataValues VALUES (20, 'Lib1 SameKey'), (21, 'Lib2 SameKey');
    INSERT INTO itemData VALUES (20, 1, 20), (21, 1, 21);
  `);
  // e) Bulk import 60 new items in WAL (well above 25-item local API cap)
  for (let i = 0; i < 60; i++) {
    const id = 1000 + i;
    const key = `BULK${String(i).padStart(4, '0')}`;
    nativeDb.exec(`
      INSERT INTO items VALUES (${id}, 1, '2026-03-01', '2026-03-01', '${key}', 1);
      INSERT INTO itemDataValues VALUES (${id}, 'Bulk WAL Paper #${i}');
      INSERT INTO itemData VALUES (${id}, 1, ${id});
    `);
  }
  nativeDb.exec('COMMIT');

  // Verify WAL file actually exists and holds uncommitted pages before checkpoint
  assert.equal(fs.existsSync(`${sqlitePath}-wal`), true);
  assert.ok(fs.statSync(`${sqlitePath}-wal`).size > 32);

  try {
    const lib = await loadZoteroSqliteLibrary({ dataDir });
    assert.equal(lib.connected, true);
    assert.equal(lib.walWarning, null);

    // Total expected: 1 (EXIST001) + 1 (STANDALONE1) + 2 (EXAMPLE1 in lib1 & lib2) + 60 (BULK) = 64 items (TODEL002 excluded!)
    assert.equal(lib.items.length, 64);
    assert.equal(lib.items.some((x) => x.key === 'TODEL002'), false, 'WAL-deleted item must not appear');

    const exist1 = lib.items.find((x) => x.key === 'EXIST001');
    assert.equal(exist1.id, 'zotero:1:EXIST001');
    assert.equal(exist1.pdfExists, true, 'Attachment added in WAL must be visible');
    assert.equal(exist1.pdfPath, addedPdf);

    const standalone = lib.items.find((x) => x.key === 'STANDALONE1');
    assert.ok(standalone, 'Standalone PDF added in WAL must be visible');
    assert.equal(standalone.pdfPath, standalonePdf);

    const sameKeyItems = lib.items.filter((x) => x.key === 'EXAMPLE1');
    assert.equal(sameKeyItems.length, 2);
    assert.deepEqual(
      sameKeyItems.map((x) => x.id).sort(),
      ['zotero:1:EXAMPLE1', 'zotero:2:EXAMPLE1']
    );

    // Corrupted WAL header should degrade gracefully to main DB + emit walWarning
    const corruptedDir = path.join(tmpRoot, 'CorruptedWalZotero');
    fs.mkdirSync(corruptedDir, { recursive: true });
    fs.copyFileSync(sqlitePath, path.join(corruptedDir, 'zotero.sqlite'));
    fs.writeFileSync(path.join(corruptedDir, 'zotero.sqlite-wal'), Buffer.alloc(128, 0xff));
    const degraded = await loadZoteroSqliteLibrary({ dataDir: corruptedDir });
    assert.equal(degraded.connected, true);
    assert.ok(degraded.walWarning, 'Corrupted WAL must surface explicit walWarning');
  } finally {
    nativeDb.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Audit-4 P1-2: YAML front-matter reader distinguishes no-front-matter, parsed (short & >1KB), truncated-eof, exceeded-limit, read-error, and blocks legacy mapping collisions', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-rev-yaml-'));
  const userDataDir = path.join(tmpRoot, 'userData');
  const notesDir = path.join(tmpRoot, 'notes');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(notesDir, { recursive: true });

  try {
    // 1. no-front-matter
    const headerlessFile = path.join(notesDir, 'headerless.md');
    fs.writeFileSync(headerlessFile, '# Plain Markdown\nNo YAML fence here.\n', 'utf8');
    const fmNoHeader = readMarkdownFrontMatterIdentity(headerlessFile);
    assert.equal(fmNoHeader.status, 'no-front-matter');
    assert.equal(classifyFrontMatterOwnership(fmNoHeader, 'zotero:1:ANY', null), 'headerless');

    // 2. short header (< 1 KB): owned vs conflict
    const shortFile = path.join(notesDir, 'short.md');
    fs.writeFileSync(shortFile, '---\npaper_id: "zotero:1:SHORT_OWNER"\ntitle: "Short"\n---\nbody\n', 'utf8');
    const fmShort = readMarkdownFrontMatterIdentity(shortFile);
    assert.equal(fmShort.status, 'parsed');
    assert.equal(fmShort.paperId, 'zotero:1:SHORT_OWNER');
    assert.equal(classifyFrontMatterOwnership(fmShort, 'zotero:1:SHORT_OWNER', null), 'owned');
    assert.equal(classifyFrontMatterOwnership(fmShort, 'zotero:2:SHORT_OWNER', 'zotero:SHORT_OWNER'), 'conflict');

    // 3. long header (> 1 KB, < 64 KB) with paper_id placed BOTH before and after 4.5 KB of authors
    const bigAuthors = Array.from({ length: 140 }, (_, i) => `Dr. Long Author Name Number ${i}`).join(', ');
    const longHeaderBottomId = path.join(notesDir, 'long-bottom-id.md');
    fs.writeFileSync(
      longHeaderBottomId,
      `---\ntitle: "Long Authors"\nauthors: "${bigAuthors}"\npaper_id: "zotero:1:OTHERKEY"\n---\n# Body\n`,
      'utf8'
    );
    const fmLong = readMarkdownFrontMatterIdentity(longHeaderBottomId);
    assert.equal(fmLong.status, 'parsed');
    assert.equal(fmLong.paperId, 'zotero:1:OTHERKEY');
    assert.equal(classifyFrontMatterOwnership(fmLong, 'zotero:3:LONGKEY1', 'zotero:LONGKEY1'), 'conflict');

    // 4. truncated-eof header (starts with `---\n` and hits EOF with no closing `---`)
    const truncWithConflict = path.join(notesDir, 'trunc-conflict.md');
    fs.writeFileSync(truncWithConflict, `---\npaper_id: "local:FOREIGN"\nauthors: "${bigAuthors}"`, 'utf8');
    const fmTruncConflict = readMarkdownFrontMatterIdentity(truncWithConflict);
    assert.equal(fmTruncConflict.status, 'truncated-eof');
    assert.equal(fmTruncConflict.paperId, 'local:FOREIGN');
    assert.equal(classifyFrontMatterOwnership(fmTruncConflict, 'zotero:1:TARGET', null), 'conflict');

    const truncNoId = path.join(notesDir, 'Paper_L1_TRUNCKEY.md');
    const truncNoIdRaw = `---\ntitle: "Truncated Without Paper ID"\nauthors: "${bigAuthors}"\nunfinished_field: "still open`;
    fs.writeFileSync(truncNoId, truncNoIdRaw, 'utf8');
    const fmTruncNoId = readMarkdownFrontMatterIdentity(truncNoId);
    assert.equal(fmTruncNoId.status, 'truncated-eof');
    assert.equal(fmTruncNoId.paperId, '');
    assert.equal(classifyFrontMatterOwnership(fmTruncNoId, 'zotero:1:TRUNCKEY', 'zotero:TRUNCKEY'), 'indeterminate');

    // 5. exceeded-limit header (> 64 KB open YAML block)
    const hugePadding = 'A'.repeat(70 * 1024);
    const overLimitConflictTop = path.join(notesDir, 'overlimit-conflict.md');
    fs.writeFileSync(
      overLimitConflictTop,
      `---\npaper_id: "zotero:1:TOP_FOREIGN"\nhuge: "${hugePadding}"\n---\n`,
      'utf8'
    );
    const fmOverConflict = readMarkdownFrontMatterIdentity(overLimitConflictTop);
    assert.equal(fmOverConflict.status, 'exceeded-limit');
    assert.equal(fmOverConflict.paperId, 'zotero:1:TOP_FOREIGN');
    assert.equal(classifyFrontMatterOwnership(fmOverConflict, 'zotero:1:MINE', null), 'conflict');

    const overLimitUnknown = path.join(notesDir, 'Paper_L1_HUGEKEY1.md');
    const overLimitUnknownRaw = `---\nhuge: "${hugePadding}"\npaper_id: "zotero:1:BURIED_PAST_64K"\n---\nORIGINAL_HUGE_BODY\n`;
    fs.writeFileSync(overLimitUnknown, overLimitUnknownRaw, 'utf8');
    const fmOverUnknown = readMarkdownFrontMatterIdentity(overLimitUnknown);
    assert.equal(fmOverUnknown.status, 'exceeded-limit');
    assert.equal(fmOverUnknown.paperId, '');
    assert.equal(classifyFrontMatterOwnership(fmOverUnknown, 'zotero:1:HUGEKEY1', 'zotero:HUGEKEY1'), 'indeterminate');

    // 6. read-error (passing directory instead of regular file)
    const dirTarget = path.join(notesDir, 'dir-as-md.md');
    fs.mkdirSync(dirTarget, { recursive: true });
    const fmDirErr = readMarkdownFrontMatterIdentity(dirTarget);
    assert.equal(fmDirErr.status, 'read-error');
    assert.equal(classifyFrontMatterOwnership(fmDirErr, 'zotero:1:ANY', null), 'indeterminate');

    // 7. End-to-end StorageService protection across truncated, exceeded-limit, and legacy mapping conflicts
    const legacyConflictFile = path.join(notesDir, 'Paper_LONGKEY1.md');
    const legacyConflictRaw = `---\npaper_id: "zotero:1:OTHERKEY"\ntitle: "Other"\nauthors: "${bigAuthors}"\n---\n\nFOREIGN_BODY\n`;
    fs.writeFileSync(legacyConflictFile, legacyConflictRaw, 'utf8');

    fs.writeFileSync(
      path.join(userDataDir, 'paper-bindings.json'),
      JSON.stringify(
        {
          'zotero:LONGKEY1': {
            noteFile: 'Paper_LONGKEY1.md',
            noteFilesByDir: { [path.resolve(notesDir).toLowerCase()]: 'Paper_LONGKEY1.md' },
            lastPage: 4,
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const storage = new StorageService({
      userDataDir,
      defaultZoteroInfo: { dataDir: path.join(tmpRoot, 'Zotero'), attachmentBaseDir: '' },
      defaultDocumentsDir: tmpRoot,
    });
    storage.updateConfig({ notesDir });

    const paperLong = {
      id: 'zotero:3:LONGKEY1',
      source: 'zotero',
      libraryID: 3,
      key: 'LONGKEY1',
      title: 'Paper',
      authors: [],
      year: '',
    };
    const paperTrunc = {
      id: 'zotero:1:TRUNCKEY',
      source: 'zotero',
      libraryID: 1,
      key: 'TRUNCKEY',
      title: 'Paper',
      authors: [],
      year: '',
    };
    const paperHuge = {
      id: 'zotero:1:HUGEKEY1',
      source: 'zotero',
      libraryID: 1,
      key: 'HUGEKEY1',
      title: 'Paper',
      authors: [],
      year: '',
    };

    storage.migrateLegacyZoteroBindings([paperLong, paperTrunc, paperHuge]);

    // (a) Legacy mapping conflict with >2KB header -> preserves Paper_LONGKEY1.md & creates Paper_L3_LONGKEY1.md
    const openedLong = await storage.loadOrInitNote(paperLong);
    assert.equal(path.basename(openedLong.notePath), 'Paper_L3_LONGKEY1.md');
    await storage.appendToNote(paperLong, 'TARGET_LONG_EXCERPT');
    assert.equal(fs.readFileSync(legacyConflictFile, 'utf8'), legacyConflictRaw);
    await assert.rejects(
      storage.saveNote(paperLong, 'OVERWRITE_ATTEMPT', {
        expectedNotePath: legacyConflictFile,
        expectedNotesDir: notesDir,
      }),
      /映射不一致|归属冲突/
    );

    // (b) Truncated header without confirmed paper_id -> preserves Paper_L1_TRUNCKEY.md & creates disambiguated file
    const openedTrunc = await storage.loadOrInitNote(paperTrunc);
    assert.notEqual(openedTrunc.notePath, truncNoId);
    assert.match(path.basename(openedTrunc.notePath), /^Paper_L1_TRUNCKEY_[0-9a-f]{6,8}\.md$/);
    await storage.appendToNote(paperTrunc, 'SAFE_TRUNC_EXCERPT');
    assert.equal(fs.readFileSync(truncNoId, 'utf8'), truncNoIdRaw);

    // (c) Exceeded-limit (>64 KB) header without confirmed paper_id -> preserves Paper_L1_HUGEKEY1.md & creates disambiguated file
    const openedHuge = await storage.loadOrInitNote(paperHuge);
    assert.notEqual(openedHuge.notePath, overLimitUnknown);
    assert.match(path.basename(openedHuge.notePath), /^Paper_L1_HUGEKEY1_[0-9a-f]{6,8}\.md$/);
    await storage.appendToNote(paperHuge, 'SAFE_HUGE_EXCERPT');
    assert.equal(fs.readFileSync(overLimitUnknown, 'utf8'), overLimitUnknownRaw);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Audit-5 P1-2 & P2-3: StorageService baseVersion preserves external Obsidian edits + conflict copy without file spam, and blocks unclosed YAML fences (even with body --- rules) before writing', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-rev-114-'));
  const userDataDir = path.join(tmpRoot, 'userData');
  const notesDir = path.join(tmpRoot, 'obsidian-vault');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(notesDir, { recursive: true });

  try {
    const storage = new StorageService({
      userDataDir,
      defaultZoteroInfo: { dataDir: path.join(tmpRoot, 'Zotero'), attachmentBaseDir: '' },
      defaultDocumentsDir: tmpRoot,
    });
    storage.updateConfig({ notesDir });

    const paper = {
      id: 'zotero:1:OBS00001',
      source: 'zotero',
      libraryID: 1,
      key: 'OBS00001',
      title: 'Shared Vault Note',
      authors: ['Ada Lovelace'],
      year: '2026',
    };

    const init = await storage.loadOrInitNote(paper);
    assert.equal(init.diskVersion, computeNoteContentVersion(init.content));

    // 1) Proposed unclosed YAML fence (`---` edited to `--`) must reject BEFORE touching disk,
    //    EVEN when a Markdown `---` horizontal rule exists lower in the note body!
    const withBodyRule = `${init.content}\nSection 1\n\n---\n\nSection 2\n`;
    const savedValid = await storage.saveNote(paper, withBodyRule, {
      expectedNotePath: init.notePath,
      expectedNotesDir: notesDir,
      baseVersion: init.diskVersion,
    });
    assert.equal(savedValid.conflict, false);

    const brokenFenceWithBodyRule = withBodyRule.replace('\n---\n\n#', '\n--\n\n#');
    assert.equal(inspectMarkdownContentFrontMatter(brokenFenceWithBodyRule).status, 'truncated-eof');
    await assert.rejects(
      storage.saveNote(paper, brokenFenceWithBodyRule, {
        expectedNotePath: init.notePath,
        expectedNotesDir: notesDir,
        baseVersion: savedValid.diskVersion,
      }),
      /YAML 文件头尚未闭合/
    );
    assert.equal(
      fs.readFileSync(init.notePath, 'utf8'),
      withBodyRule,
      'Incomplete YAML edit must NEVER overwrite last valid file on disk'
    );

    // Proposed foreign paper_id in YAML must also reject before writing
    const hijackedIdContent = withBodyRule.replace(
      'paper_id: "zotero:1:OBS00001"',
      'paper_id: "zotero:1:OTHER_PAPER"'
    );
    await assert.rejects(
      storage.saveNote(paper, hijackedIdContent, {
        expectedNotePath: init.notePath,
        expectedNotesDir: notesDir,
        baseVersion: savedValid.diskVersion,
      }),
      /paper_id.*不一致/
    );

    // Restoring valid closing `---` saves cleanly onto the same file
    const repairedText = `${withBodyRule}\nREPAIRED_CLEANLY\n`;
    const savedRepaired = await storage.saveNote(paper, repairedText, {
      expectedNotePath: init.notePath,
      expectedNotesDir: notesDir,
      baseVersion: savedValid.diskVersion,
    });
    assert.equal(savedRepaired.conflict, false);
    assert.equal(fs.readFileSync(init.notePath, 'utf8'), repairedText);

    // 2) External edit (Obsidian) changes file on disk while ScholarDock holds `savedRepaired.diskVersion`
    fs.appendFileSync(init.notePath, '\nOBSIDIAN_EXTERNAL_PARAGRAPH\n', 'utf8');
    const externalDiskText = fs.readFileSync(init.notePath, 'utf8');

    const localDraft1 = `${repairedText}\nSCHOLARDOCK_LOCAL_DRAFT_V1\n`;
    const conflictRes1 = await storage.saveNote(paper, localDraft1, {
      expectedNotePath: init.notePath,
      expectedNotesDir: notesDir,
      baseVersion: savedRepaired.diskVersion,
    });
    assert.equal(conflictRes1.conflict, true);
    assert.ok(conflictRes1.conflictCopyPath);
    assert.equal(
      fs.readFileSync(init.notePath, 'utf8'),
      externalDiskText,
      'Main file in Obsidian vault must keep external edits 100% intact'
    );
    assert.equal(fs.readFileSync(conflictRes1.conflictCopyPath, 'utf8'), localDraft1);

    // Subsequent edit in the same conflict session updates the SAME conflictCopyPath without spawning extra files
    const localDraft2 = `${localDraft1}SCHOLARDOCK_LOCAL_DRAFT_V2\n`;
    const conflictRes2 = await storage.saveNote(paper, localDraft2, {
      expectedNotePath: init.notePath,
      expectedNotesDir: notesDir,
      baseVersion: savedRepaired.diskVersion,
      conflictCopyPath: conflictRes1.conflictCopyPath,
    });
    assert.equal(conflictRes2.conflict, true);
    assert.equal(conflictRes2.conflictCopyPath, conflictRes1.conflictCopyPath);
    assert.equal(fs.readFileSync(conflictRes2.conflictCopyPath, 'utf8'), localDraft2);
    const mdFilesInVault = fs.readdirSync(notesDir).filter((f) => f.endsWith('.md'));
    assert.equal(mdFilesInVault.length, 2, 'Exactly 1 canonical note + 1 conflict copy expected');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
