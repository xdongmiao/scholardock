'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const initSqlJs = require('sql.js/dist/sql-wasm-inline.js');

const {
  detectZoteroPathsFromProfile,
  resolveZoteroAttachmentPath,
  loadZoteroSqliteLibrary,
} = require('../src/main/zotero-service');
const { StorageService } = require('../src/main/storage-service');
const {
  extractConversationIdentity,
  isSpecificConversationUrl,
  isSameConversationTarget,
  isAuthOrSameAppPopup,
} = require('../src/main/ai-bridge');

test('detectZoteroPathsFromProfile parses Windows prefs.js custom dataDir and Nutstore baseAttachmentPath', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-win-prof-'));
  const appData = path.join(tmpRoot, 'AppData', 'Roaming');
  const profDir = path.join(appData, 'Zotero', 'Zotero', 'Profiles', 'abcd1234.default');
  const customZoteroDir = path.join(tmpRoot, 'D_Drive_Zotero');
  const nutstoreDir = path.join(tmpRoot, 'Nutstore_Papers');

  fs.mkdirSync(profDir, { recursive: true });
  fs.mkdirSync(customZoteroDir, { recursive: true });
  fs.mkdirSync(nutstoreDir, { recursive: true });
  fs.writeFileSync(path.join(customZoteroDir, 'zotero.sqlite'), '');

  const escapedDataDir = customZoteroDir.replace(/\\/g, '\\\\');
  const escapedAttDir = nutstoreDir.replace(/\\/g, '\\\\');
  fs.writeFileSync(
    path.join(profDir, 'prefs.js'),
    [
      'user_pref("extensions.zotero.useDataDir", true);',
      `user_pref("extensions.zotero.dataDir", "${escapedDataDir}");`,
      `user_pref("extensions.zotero.baseAttachmentPath", "${escapedAttDir}");`,
    ].join('\n'),
    'utf8'
  );

  const detected = detectZoteroPathsFromProfile('win32', tmpRoot, { APPDATA: appData });
  assert.equal(detected.dataDir, customZoteroDir);
  assert.equal(detected.attachmentBaseDir, nutstoreDir);
  assert.equal(detected.foundDatabase, true);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('loadZoteroSqliteLibrary parses Zotero 7 schema, collections, storage PDFs, linked PDFs, and ignores deleted items', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-zotero-db-'));
  const dataDir = path.join(tmpRoot, 'Zotero');
  const attBaseDir = path.join(tmpRoot, 'Nutstore');
  fs.mkdirSync(path.join(dataDir, 'storage', 'ATTKEY01'), { recursive: true });
  fs.mkdirSync(path.join(attBaseDir, 'LLM'), { recursive: true });

  const storedPdf = path.join(dataDir, 'storage', 'ATTKEY01', 'attention.pdf');
  const linkedPdf = path.join(attBaseDir, 'LLM', 'deepseek_r1.pdf');
  fs.writeFileSync(storedPdf, '%PDF-1.4 dummy attention');
  fs.writeFileSync(linkedPdf, '%PDF-1.4 dummy deepseek');

  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run(`
    CREATE TABLE itemTypes (itemTypeID INT PRIMARY KEY, typeName TEXT);
    INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment'), (3, 'note');

    CREATE TABLE items (itemID INT PRIMARY KEY, itemTypeID INT, dateAdded TEXT, dateModified TEXT, key TEXT);
    INSERT INTO items VALUES
      (100, 1, '2026-01-01', '2026-02-01', 'PAPER001'),
      (101, 2, '2026-01-01', '2026-02-01', 'ATTKEY01'),
      (200, 1, '2026-03-01', '2026-03-02', 'PAPER002'),
      (201, 2, '2026-03-01', '2026-03-02', 'ATTKEY02'),
      (300, 1, '2026-01-01', '2026-01-02', 'DELETED1');

    CREATE TABLE deletedItems (itemID INT PRIMARY KEY);
    INSERT INTO deletedItems VALUES (300);

    CREATE TABLE deletedCollections (collectionID INT PRIMARY KEY);

    CREATE TABLE collections (collectionID INT PRIMARY KEY, collectionName TEXT, parentCollectionID INT, key TEXT);
    INSERT INTO collections VALUES (10, 'Deep Learning', NULL, 'COL10'), (11, 'Transformers', 10, 'COL11');

    CREATE TABLE collectionItems (collectionID INT, itemID INT, orderIndex INT);
    INSERT INTO collectionItems VALUES (11, 100, 0), (10, 200, 1);

    CREATE TABLE fields (fieldID INT PRIMARY KEY, fieldName TEXT);
    INSERT INTO fields VALUES (1, 'title'), (2, 'date'), (3, 'publicationTitle'), (4, 'DOI');

    CREATE TABLE itemDataValues (valueID INT PRIMARY KEY, value TEXT);
    INSERT INTO itemDataValues VALUES
      (1, 'Attention Is All You Need'),
      (2, '2017-12-05'),
      (3, 'NeurIPS'),
      (4, '10.5555/3295222.3295349'),
      (5, 'DeepSeek-R1: Incentivizing Reasoning Capability in LLMs'),
      (6, '2025');

    CREATE TABLE itemData (itemID INT, fieldID INT, valueID INT);
    INSERT INTO itemData VALUES
      (100, 1, 1), (100, 2, 2), (100, 3, 3), (100, 4, 4),
      (200, 1, 5), (200, 2, 6);

    CREATE TABLE creators (creatorID INT PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INT);
    INSERT INTO creators VALUES (1, 'Ashish', 'Vaswani', 0), (2, 'Noam', 'Shazeer', 0);

    CREATE TABLE itemCreators (itemID INT, creatorID INT, creatorTypeID INT, orderIndex INT);
    INSERT INTO itemCreators VALUES (100, 1, 1, 0), (100, 2, 1, 1);

    CREATE TABLE tags (tagID INT PRIMARY KEY, name TEXT);
    INSERT INTO tags VALUES (1, 'Transformer'), (2, 'RL');

    CREATE TABLE itemTags (itemID INT, tagID INT);
    INSERT INTO itemTags VALUES (100, 1), (200, 2);

    CREATE TABLE itemAttachments (itemID INT PRIMARY KEY, parentItemID INT, linkMode INT, contentType TEXT, path TEXT);
    INSERT INTO itemAttachments VALUES
      (101, 100, 0, 'application/pdf', 'storage:attention.pdf'),
      (201, 200, 2, 'application/pdf', 'attachments:LLM/deepseek_r1.pdf');
  `);

  const exported = db.export();
  db.close();
  fs.writeFileSync(path.join(dataDir, 'zotero.sqlite'), Buffer.from(exported));

  const lib = await loadZoteroSqliteLibrary({ dataDir, attachmentBaseDir: attBaseDir });
  assert.equal(lib.connected, true);
  assert.equal(lib.collections.length, 2);
  assert.equal(lib.items.length, 2); // DELETED1 must be excluded

  const p2 = lib.items.find((x) => x.key === 'PAPER002');
  assert.equal(p2.title, 'DeepSeek-R1: Incentivizing Reasoning Capability in LLMs');
  assert.equal(p2.pdfPath, linkedPdf);
  assert.equal(p2.pdfExists, true);

  const p1 = lib.items.find((x) => x.key === 'PAPER001');
  assert.equal(p1.id, 'zotero:1:PAPER001');
  assert.equal(p1.title, 'Attention Is All You Need');
  assert.deepEqual(p1.authors, ['Ashish Vaswani', 'Noam Shazeer']);
  assert.equal(p1.year, '2017');
  assert.equal(p1.pdfPath, storedPdf);
  assert.equal(p1.pdfExists, true);
  assert.deepEqual(p1.collections, ['col:11']);

  // Also test resolveZoteroAttachmentPath fallback when filename differs slightly
  const fallbackResolved = resolveZoteroAttachmentPath({
    rawPath: 'storage:renamed.pdf',
    attachmentKey: 'ATTKEY01',
    dataDir,
    attachmentBaseDir: attBaseDir,
  });
  assert.equal(fallbackResolved, storedPdf);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('StorageService manages per-paper AI session bindings, standalone PDF imports, notes, and screenshot assets', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-storage-'));
  const samplePdf = path.join(tmpRoot, 'My_Test_Paper.pdf');
  fs.writeFileSync(samplePdf, '%PDF-1.4 sample');

  const storage = new StorageService({
    userDataDir: path.join(tmpRoot, 'userData'),
    defaultZoteroInfo: { dataDir: path.join(tmpRoot, 'Zotero'), attachmentBaseDir: '' },
    defaultDocumentsDir: path.join(tmpRoot, 'Docs'),
  });

  const imported = storage.importLocalPdfs([samplePdf], { copyFile: true });
  assert.equal(imported.length, 1);
  assert.equal(imported[0].title, 'My Test Paper');
  assert.equal(fs.existsSync(imported[0].pdfPath), true);

  const paper = {
    ...imported[0],
    authors: ['Kaiming He'],
    year: '2016',
    doi: '10.1109/CVPR.2016.90',
  };

  // Session binding per provider
  storage.bindSessionUrl(paper.id, 'gemini', 'https://gemini.google.com/app/987654321abcd');
  storage.bindSessionUrl(
    paper.id,
    'chatgpt',
    'https://chatgpt.com/c/12345678-abcd-ef01-2345-6789abcdef01'
  );
  const b = storage.getBinding(paper.id);
  assert.equal(b.sessions.gemini, 'https://gemini.google.com/app/987654321abcd');
  assert.equal(b.sessions.chatgpt, 'https://chatgpt.com/c/12345678-abcd-ef01-2345-6789abcdef01');

  // Unbind one provider leaves the other intact
  storage.bindSessionUrl(paper.id, 'gemini', null);
  assert.equal(storage.getBinding(paper.id).sessions.gemini, undefined);
  assert.ok(storage.getBinding(paper.id).sessions.chatgpt);

  // Markdown linked note creation & appending
  const note = await storage.loadOrInitNote(paper);
  assert.ok(note.content.includes('# My Test Paper'));
  assert.ok(note.content.includes('Kaiming He (2016)'));

  const appended = await storage.appendToNote(
    paper,
    '#### 📌 原文摘录 ([P.3](#page=3))\n> Residual learning framework'
  );
  assert.ok(appended.content.includes('[P.3](#page=3)'));

  // Cropped PNG asset saving
  const onePxPng =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const imgAsset = await storage.saveCroppedImageAsset(paper, onePxPng, 5);
  assert.equal(fs.existsSync(imgAsset.absPath), true);
  assert.ok(imgAsset.relMarkdownPath.startsWith('assets/'));

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('ai-bridge URL & User-Agent helpers enforce OAuth hygiene and accurate thread detection', () => {
  assert.equal(isSpecificConversationUrl('gemini', 'https://gemini.google.com/app'), false);
  assert.equal(isSpecificConversationUrl('gemini', 'https://gemini.google.com/app/4b8f9a1c2d3e'), true);

  assert.equal(isSpecificConversationUrl('chatgpt', 'https://chatgpt.com/'), false);
  assert.equal(
    isSpecificConversationUrl('chatgpt', 'https://chatgpt.com/c/674a1b2c-3d4e-8001-9abc-def012345678'),
    true
  );

  assert.equal(isSpecificConversationUrl('claude', 'https://claude.ai/new'), false);
  assert.equal(
    isSpecificConversationUrl('claude', 'https://claude.ai/chat/674a1b2c-3d4e-8001-9abc-def012345678'),
    true
  );

  assert.equal(isAuthOrSameAppPopup('https://accounts.google.com/o/oauth2/v2/auth'), true);
  assert.equal(isAuthOrSameAppPopup('https://auth.openai.com/authorize'), true);
  assert.equal(isAuthOrSameAppPopup('https://arxiv.org/abs/1706.03762'), false);

  // Thread ID matching tolerates query-parameter redirects while rejecting home/login/untrusted redirects
  assert.equal(
    isSameConversationTarget(
      'gemini',
      'https://gemini.google.com/app/4b8f9a1c2d3e?hl=zh-CN&pli=1',
      'https://gemini.google.com/app/4b8f9a1c2d3e'
    ),
    true
  );
  assert.equal(
    isSameConversationTarget(
      'gemini',
      'https://gemini.google.com/app',
      'https://gemini.google.com/app/4b8f9a1c2d3e'
    ),
    false
  );
  assert.equal(
    isSameConversationTarget(
      'gemini',
      'https://accounts.google.com/ServiceLogin',
      'https://gemini.google.com/app/4b8f9a1c2d3e'
    ),
    false
  );
  assert.equal(
    extractConversationIdentity('gemini', 'https://gemini.google.com/login').isAuthPage,
    true
  );
  assert.equal(
    extractConversationIdentity('gemini', 'https://evil.example.com/app/4b8f9a1c2d3e').trustedOrigin,
    false
  );

  const aiBridgeSource = fs.readFileSync(path.join(__dirname, '..', 'src/main/ai-bridge.js'), 'utf8');
  assert.equal(aiBridgeSource.includes('setUserAgent'), false);
  assert.equal(aiBridgeSource.includes('onBeforeSendHeaders'), false);
});

test('UI DOM IDs, Preload API methods, IPC channels, and PDF.js/Marked relative asset paths match 1-to-1', () => {
  const root = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const renderer = path.join(root, 'src/renderer');
  const appJs = fs
    .readdirSync(renderer, { recursive: true })
    .filter((name) => /\.m?js$/.test(name))
    .map((name) => fs.readFileSync(path.join(renderer, name), 'utf8'))
    .join('\n');
  const preloadJs = fs.readFileSync(path.join(root, 'src/main/preload.js'), 'utf8');
  const mainDir = path.join(root, 'src/main');
  const mainJs = ['main.js',...fs.readdirSync(path.join(mainDir,'ipc')).map(name=>path.join('ipc',name))].map(name=>fs.readFileSync(path.join(mainDir,name),'utf8')).join('\n');

  // 1. Every getElementById('...') in app.js must exist in index.html
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const queriedIds = [...appJs.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(queriedIds.length > 25);
  for (const id of queriedIds) {
    assert.ok(htmlIds.has(id), `Missing DOM id="#${id}" in index.html`);
  }

  // 2. Every api.<method>(...) in app.js must be exposed in preload.js
  const preloadMethods = new Set([...preloadJs.matchAll(/^\s*([a-zA-Z0-9_]+)\s*:/gm)].map((m) => m[1]));
  const calledApiMethods = [...appJs.matchAll(/\bapi\.([a-zA-Z0-9_]+)\s*\(/g)].map((m) => m[1]);
  assert.ok(calledApiMethods.length > 15);
  for (const method of calledApiMethods) {
    assert.ok(preloadMethods.has(method), `Missing preload method scholarDock.${method}`);
  }

  // 3. Every ipcRenderer.invoke/send channel in preload.js must be handled in the registered modules
  const mainChannels = new Set(
    [...mainJs.matchAll(/ipcMain\.(?:handle|on)\(\s*'([^']+)'/g)].map((m) => m[1])
  );
  const preloadChannels = [...preloadJs.matchAll(/ipcRenderer\.(?:invoke|send)\(\s*'([^']+)'/g)].map(
    (m) => m[1]
  );
  assert.deepEqual(new Set(preloadChannels), mainChannels);
  for (const ch of preloadChannels) {
    assert.ok(mainChannels.has(ch), `Missing ipcMain handler for channel "${ch}"`);
  }

  // 4. Relative asset paths from src/renderer/ must exist on disk
  const rendererDir = path.join(root, 'src/renderer');
  const assetRefs = [
    '../../node_modules/pdfjs-dist/web/pdf_viewer.css',
    '../../node_modules/marked/lib/marked.umd.js',
    '../../node_modules/pdfjs-dist/build/pdf.min.mjs',
    '../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
    './styles.css',
    './app.js',
  ];
  for (const rel of assetRefs) {
    assert.equal(fs.existsSync(path.resolve(rendererDir, rel)), true, `Missing asset: ${rel}`);
  }
});
