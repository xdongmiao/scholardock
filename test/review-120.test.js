'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { parse } = require('yaml');
const {
  StorageService,
  computeNoteContentVersion: version,
  inspectMarkdownContentFrontMatter: header,
  readMarkdownFrontMatterIdentity: identify,
  classifyFrontMatterOwnership: ownership,
} = require('../src/main/storage-service');
const { readNoteImage, requirePdf, isLocalPdf } = require('../src/main/local-files');
const { mainWindowIpc, webLink } = require('../src/main/window-policy');
const { overlayRecentItemsFromLocalApi } = require('../src/main/zotero-service');
const { fileUriList } = require('../src/main/ai/clipboard');
const { loadErrorPage } = require('../src/main/ai/load-error');
const {
  getProviderSpec,
  extractConversationIdentity,
  isAuthOrSameAppPopup,
} = require('../src/main/ai/providers');
const { windowsIgnore } = require('../scripts/pack-win');
const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const read = (file) => fs.readFileSync(file, 'utf8');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-review120-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const store = new StorageService({
    userDataDir: path.join(root, 'config'),
    defaultDocumentsDir: root,
    defaultZoteroInfo: { dataDir: path.join(root, 'zotero') },
  });
  const dir = store.getConfig().notesDir;
  const paper = { id: 'local:NOTE1', source: 'local', key: 'NOTE1', title: '目标测试' };
  const images = () => fs.readdirSync(dir, { recursive: true }).filter((file) => file.endsWith('.png'));
  return { root, store, dir, paper, images };
}

test('PDF and image policies accept local files, reject directories, network names, wrong types and vault escapes', async (t) => {
  const { root, dir, store, paper } = fixture(t);
  const pdf = path.join(root, '论文.PdF'),
    other = path.join(root, '普通.txt');
  fs.writeFileSync(pdf, '%PDF-1.7\n%%EOF');
  fs.writeFileSync(other, 'metadata');
  const folder = path.join(root, 'folder.pdf');
  fs.mkdirSync(folder);
  assert.equal(requirePdf(pdf), pdf);
  const badPdf = [
    null,
    {},
    '',
    folder,
    other,
    'relative.pdf',
    pdf + ':x.pdf',
    path.join(root, 'absent.pdf'),
    'file:///test.pdf',
    '\\\\example.invalid\\share\\x.pdf',
    '//example.invalid/share/x.pdf',
    '\\\\?\\UNC\\example.invalid\\share\\x.pdf',
  ];
  for (const value of badPdf) assert.throws(() => requirePdf(value), /PDF/);
  assert.equal(store.importLocalPdfs(badPdf, { copyFile: true }).length, 0);
  const { relMarkdownPath } = await store.saveCroppedImageAsset(paper, png, 1);
  assert.equal(await readNoteImage(dir, relMarkdownPath), png);
  const bytes = Buffer.from(png.split(',')[1], 'base64');
  fs.writeFileSync(path.join(root, 'outside.png'), bytes);
  fs.writeFileSync(path.join(dir, '文 献.png'), bytes);
  fs.writeFileSync(path.join(dir, 'fake.png'), 'not a picture');
  assert.equal(await readNoteImage(dir, encodeURIComponent('文 献.png')), png);
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(outsideDir);
  fs.writeFileSync(path.join(outsideDir, 'external.png'), bytes);
  fs.symlinkSync(outsideDir, path.join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const value of [
    '../outside.png',
    '..\\outside.png',
    '%2e%2e%2foutside.png',
    'link/external.png',
    'file://example.invalid/x.png',
    '\\\\example.invalid\\share\\x.png',
    '//example.invalid/share/x.png',
    'https://example.invalid/p.png',
    'file:///pic.png',
    'fake.png',
    'C:\\pic.png',
    'denied.svg',
    other,
  ]) {
    await assert.rejects(readNoteImage(dir, value));
  }
});

const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';

test('local junction ancestors support PDFs, note replacement and screenshots without allowing vault links', async (t) => {
  const { root, store, paper } = fixture(t);
  const physical = path.join(root, '真实目录');
  const mount = path.join(root, '用户文档');
  const next = path.join(root, '第二层联接');
  fs.mkdirSync(physical);
  fs.symlinkSync(physical, mount, directoryLink);
  fs.symlinkSync(mount, next, directoryLink);
  const notesDir = path.join(next, 'Vault');
  store.updateConfig({ notesDir });
  const pdf = path.join(next, '附件.PDF');
  fs.writeFileSync(path.join(physical, '附件.PDF'), '%PDF-1.7\n%%EOF');

  assert.equal(isLocalPdf(pdf), true);
  assert.equal(requirePdf(pdf), fs.realpathSync.native(pdf));
  assert.equal(read(requirePdf(pdf)), '%PDF-1.7\n%%EOF');
  const [item] = store.importLocalPdfs([pdf]);
  assert.ok(item.pdfExists && store.getLocalLibrary().items[0].pdfExists);
  const note = await store.loadOrInitNote(paper);
  const options = { expectedNotesDir: notesDir, expectedNotePath: note.notePath };
  const updated = await store.saveNote(paper, note.content + 'mounted note', {
    ...options,
    baseVersion: note.diskVersion,
  });
  assert.equal(updated.conflict, false);
  assert.equal((await store.loadOrInitNote(paper)).content, note.content + 'mounted note');
  const shot = await store.storeScreenshot({ paper, page: 1, dataUrl: png, ...options });
  assert.ok(read(note.notePath).includes(shot.asset.relMarkdownPath));
  assert.equal(await readNoteImage(notesDir, shot.asset.relMarkdownPath), png);
  const alias = path.join(root, 'vault-alias');
  fs.symlinkSync(notesDir, alias, directoryLink);
  assert.equal(await readNoteImage(alias, shot.asset.relMarkdownPath), png);

  const outside = path.join(root, 'unrelated');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'other.png'), Buffer.from(png.split(',')[1], 'base64'));
  fs.symlinkSync(outside, path.join(notesDir, 'link'), directoryLink);
  await assert.rejects(readNoteImage(notesDir, 'link/other.png'));
  fs.symlinkSync(path.dirname(shot.asset.absPath), path.join(notesDir, 'inside'), directoryLink);
  await assert.rejects(readNoteImage(notesDir, 'inside/' + path.basename(shot.asset.absPath)));

  const before = read(note.notePath);
  const slugDir = path.dirname(shot.asset.absPath);
  fs.renameSync(slugDir, slugDir + '-original');
  fs.symlinkSync(outside, slugDir, directoryLink);
  await assert.rejects(store.storeScreenshot({ paper, page: 2, dataUrl: png, ...options }));
  const secondVault = path.join(mount, 'second-vault');
  fs.mkdirSync(secondVault);
  fs.symlinkSync(outside, path.join(secondVault, 'assets'), directoryLink);
  await assert.rejects(store.saveCroppedImageAsset(paper, png, 3, { expectedNotesDir: secondVault }));
  assert.deepEqual(fs.readdirSync(outside), ['other.png']);
  assert.equal(read(note.notePath), before);
});

test('link targets are checked recursively before following a nested network name or cycle', (t) => {
  const { root } = fixture(t);
  const nested = path.join(root, 'nested');
  const actual = path.join(root, 'target');
  const alias = path.join(nested, 'alias');
  const step = path.join(root, 'step');
  fs.mkdirSync(actual);
  fs.mkdirSync(nested);
  fs.symlinkSync(actual, alias, directoryLink);
  fs.symlinkSync(actual, step, directoryLink);
  const source = path.join(alias, 'article.pdf');
  const expected = path.join(actual, 'article.pdf');
  fs.writeFileSync(expected, '%PDF-1.7\n%%EOF');

  // All real files and junctions are inside this test. Simulate the different
  // readlink forms without ever creating or accessing a network share.
  const readlink = fs.readlinkSync;
  let secondTarget = actual;
  t.mock.method(fs, 'readlinkSync', (file) => {
    if (file === alias) return path.join('..', 'step');
    if (file === step) return secondTarget;
    return readlink(file);
  });
  const touched = [];
  function guard(fn) {
    return function (file, ...args) {
      if (
        typeof file === 'string' &&
        (/^[\\/]{2}|^\\\?\?\\/.test(file) || file.includes('example.invalid'))
      ) {
        touched.push(file);
        throw new Error('network access is forbidden in tests');
      }
      return fn(file, ...args);
    };
  }
  t.mock.method(fs, 'lstatSync', guard(fs.lstatSync));
  t.mock.method(fs.realpathSync, 'native', guard(fs.realpathSync.native));
  assert.equal(requirePdf(source), expected);
  if (process.platform === 'win32') {
    for (const prefix of ['\\\\?\\', '\\??\\']) {
      secondTarget = prefix + actual;
      assert.equal(requirePdf(source), expected);
    }
  }
  for (const invalid of [
    '//example.invalid/share',
    '\\\\example.invalid\\share',
    '\\\\?\\UNC\\example.invalid\\share',
    '\\??\\UNC\\example.invalid\\share',
    alias,
  ]) {
    secondTarget = invalid;
    assert.equal(isLocalPdf(source), false);
  }
  assert.deepEqual(touched, []);
});

test('literal and encoded percent image names work and decoding cannot escape the vault', async (t) => {
  const { dir, root } = fixture(t);
  const folder = path.join(dir, 'assets', 'slug');
  fs.mkdirSync(folder, { recursive: true });
  const bytes = Buffer.from(png.split(',')[1], 'base64');
  fs.writeFileSync(path.join(folder, '100%.png'), bytes);
  fs.writeFileSync(path.join(folder, '文 献95%.png'), bytes);
  fs.writeFileSync(path.join(root, '100%.png'), bytes);
  for (const name of ['100%.png', '100%25.png', '文%20献95%.png', encodeURIComponent('文 献95%.png')]) {
    assert.equal(await readNoteImage(dir, 'assets/slug/' + name), png);
  }
  for (const rel of [
    '../100%.png',
    '%2e%2e%2F100%25.png',
    '.%2e%5c100%.png',
    'assets/slug/100%25%3f.png',
    'assets/slug/100%23.png',
    'assets/slug/100%3a.png',
    'assets/slug/%00100%.png',
    'assets/slug/100%0a.png',
    'assets/slug/100%7f.png',
    '%5C%5Cexample.invalid%5Cshare%5Cx.png',
    'assets/slug/%FF%2f..%2f100%.png',
  ]) {
    await assert.rejects(readNoteImage(dir, rel), /图片路径|图片越界/);
  }
});

test('only HTTP(S) links are delegated and privileged IPC is scoped to the registered main frame', () => {
  for (const value of ['http://example.org/', 'https://doi.org/10.1/x'])
    assert.equal(webLink(value), value);
  for (const invalid of [
    'file:///a',
    '../local',
    '//host',
    'javascript:void(0)',
    'data:text/html,x',
    'https://user@example.org/',
    null,
  ]) {
    assert.throws(() => webLink(invalid));
  }
  const channels = {};
  const capture = (channel, handler) => {
    channels[channel] = handler;
  };
  const mainFrame = {
    url: require('node:url').pathToFileURL(path.resolve(__dirname, '../src/renderer/index.html')).href,
  };
  const wc = { mainFrame, isDestroyed: () => false };
  const ipc = mainWindowIpc({ on: capture, handle: capture }, () => ({ webContents: wc }));
  let seen = 0;
  ipc.handle('read', () => ++seen);
  ipc.on('drag', () => ++seen);
  const event = { sender: wc, senderFrame: mainFrame };
  assert.equal(channels.read(event), 1);
  assert.throws(() => channels.read({ ...event, sender: {} }));
  channels.drag({ ...event, senderFrame: { ...mainFrame } });
  mainFrame.url = 'about:blank';
  assert.throws(() => channels.read(event));
  assert.equal(seen, 1);
});

test('screenshots validate before asset creation, serialize, and roll back unreferenced PNGs on I/O failure', async (t) => {
  const { store, paper, dir, images } = fixture(t);
  const note = await store.loadOrInitNote(paper);
  const args = { paper, page: 4, dataUrl: png, expectedNotePath: note.notePath, expectedNotesDir: dir };
  fs.writeFileSync(note.notePath, '---\npaper_id: "local:NOTE1"\n--\n');
  await assert.rejects(store.storeScreenshot(args));
  assert.equal(fs.existsSync(path.join(dir, 'assets')), false);
  fs.writeFileSync(note.notePath, note.content);
  await assert.rejects(store.storeScreenshot({ ...args, expectedNotePath: path.join(dir, 'other.md') }));
  assert.equal(fs.existsSync(path.join(dir, 'assets')), false);
  await assert.rejects(
    store.storeScreenshot({
      ...args,
      paper: { id: 'local:FRESH' },
      expectedNotePath: path.join(dir, 'wrong.txt'),
    })
  );
  assert.equal(fs.existsSync(path.join(dir, 'wrong.txt')), false);
  const append = store.notes.appendPrepared.bind(store.notes);
  store.notes.appendPrepared = async () => {
    assert.equal(images().length, 1);
    throw new Error('simulated write failure');
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(store.storeScreenshot(args), /simulated write failure/);
    assert.deepEqual(images(), []);
  }
  store.notes.appendPrepared = append;
  const order = [];
  const save = store.saveCroppedImageAsset.bind(store);
  store.saveCroppedImageAsset = async (...args) => {
    const asset = await save(...args);
    order.push('asset');
    return asset;
  };
  await Promise.all([
    store.storeScreenshot(args),
    store.appendToNote(paper, 'after', args).then(() => order.push('append')),
  ]);
  assert.deepEqual(order, ['asset', 'append']);
  assert.equal(images().length, 1);
  assert.match(read(note.notePath), /截图摘录[\s\S]+after/);
});

test('editing a conflict copy while the asset is being prepared forks it, including Windows path aliases', async (t) => {
  const { store, paper, images } = fixture(t);
  const note = await store.loadOrInitNote(paper);
  const options = {
    expectedNotesDir: note.notesDir,
    expectedNotePath: note.notePath,
    baseVersion: note.diskVersion,
  };
  fs.appendFileSync(note.notePath, 'SHARED');
  const original = await store.saveNote(paper, 'DRAFT', options);
  const old = original.conflictCopyPath;
  const copy = process.platform === 'win32' ? old.toUpperCase().replace(/\\/g, '/') : old;
  const save = store.saveCroppedImageAsset.bind(store);
  store.saveCroppedImageAsset = async (...args) => {
    const result = await save(...args);
    fs.appendFileSync(old, 'OTHER');
    return result;
  };
  const { noteRes } = await store.storeScreenshot({
    paper,
    page: 2,
    dataUrl: png,
    ...options,
    conflictCopyPath: copy,
  });
  assert.notEqual(noteRes.conflictCopyPath, old);
  assert.equal(read(old), 'DRAFTOTHER');
  assert.equal(read(note.notePath), note.content + 'SHARED');
  assert.equal(images().length, 1);
  assert.match(noteRes.content, /DRAFT[\s\S]+截图/);
  assert.equal(noteRes.conflictCopyVersion, version(read(noteRes.conflictCopyPath)));
  const next = await store.appendToNote(paper, 'NEXT', { ...options, conflictCopyPath: copy });
  assert.equal(next.conflictCopyPath, noteRes.conflictCopyPath);
  assert.equal(read(old), 'DRAFTOTHER');
  assert.match(next.content, /截图[\s\S]+NEXT/);
});

test('failed screenshot retries follow the current note, rotated copy and freshly forked version', async (t) => {
  const { store, paper, dir, images } = fixture(t);
  const { createNoteState } = await import('../src/renderer/notes/state.mjs');
  const { createNoteSessions } = await import('../src/renderer/notes/sessions.mjs');
  const { setupScreenshots } = await import('../src/renderer/notes/screenshots.mjs');
  const note = await store.loadOrInitNote(paper);
  const state = {
    ...createNoteState(),
    config: store.getConfig(),
    activePaper: paper,
    paperOpenSeq: 1,
    aiState: { provider: 'gemini' },
  };
  let input,
    retry,
    sendCount = 0;
  const el = {
    noteEditor: {
      addEventListener: (_, fn) => {
        input = fn;
      },
    },
    btnRetryScreenshotNote: {
      classList: { toggle() {} },
      addEventListener: (_, fn) => {
        retry = fn;
      },
    },
    noteSaveStatus: {},
    noteFileLabel: {},
    btnCaptureAiReply: {},
    btnToggleNotePreview: {},
    btnRevealNote: {},
  };
  const api = {
    onFlushBeforeClose() {},
    saveNote: store.saveNote.bind(store),
    async sendScreenshotToAi() {
      sendCount++;
      return { noteError: 'simulated I/O failure' };
    },
    saveScreenshotToNoteOnly: (args) => store.storeScreenshot(args),
  };
  const ui = { state, api, el, showToast() {} };
  const notes = createNoteSessions(ui);
  const send = setupScreenshots({ ...ui, notes });
  notes.showLoadedNote(paper, note);
  const draft = state.noteDrafts.get(paper.id);
  const capture = (pageNum) =>
    send({ originPaper: paper, originOpenSeq: 1, pageNum, dataUrl: png, alsoSaveToNote: true });
  const type = async (value) => {
    el.noteEditor.value += value;
    input();
    assert.ok((await notes.flushPaperNoteDraft(paper.id)).ok);
  };
  await capture(1);
  assert.equal(state.failedScreenshotNoteQueue.length, 1);
  fs.appendFileSync(note.notePath, 'EXTERNAL-1');
  await type('FIRST');
  const copy1 = draft.conflictCopyPath;
  // Simulate a stale label in the queued request.
  state.failedScreenshotNoteQueue[0].originNotePath = path.join(dir, 'outdated.md');
  await retry();
  assert.equal(state.failedScreenshotNoteQueue.length, 0);
  assert.match(read(copy1), /P\.1/);
  assert.equal(read(note.notePath), note.content + 'EXTERNAL-1');
  await capture(2);
  fs.appendFileSync(copy1, 'EXTERNAL-2');
  const first = read(copy1);
  await type('SECOND');
  const copy2 = draft.conflictCopyPath;
  assert.notEqual(copy2, copy1);
  fs.appendFileSync(copy2, 'EXTERNAL-3');
  const second = read(copy2);
  await retry();
  const copy3 = draft.conflictCopyPath;
  assert.notEqual(copy3, copy2);
  assert.equal(state.failedScreenshotNoteQueue.length, 0);
  assert.equal(read(copy1), first);
  assert.equal(read(copy2), second);
  assert.equal(read(note.notePath), note.content + 'EXTERNAL-1');
  assert.match(read(copy3), /SECOND[\s\S]*P\.2/);
  assert.equal(read(copy3), el.noteEditor.value);
  assert.equal(draft.conflictCopyVersion, version(read(copy3)));
  assert.equal(el.noteFileLabel.title, copy3);
  assert.equal(draft.notePath, note.notePath);
  await type('THIRD');
  assert.equal(draft.conflictCopyPath, copy3);
  assert.equal(images().length, 2);
  assert.equal(sendCount, 2);
});

test('YAML round-trips quoted controls, trailing slashes, multiline metadata and commented identities', async (t) => {
  const { store, paper } = fixture(t);
  const unusual = '\\quoted " # literal\r\n--\n---\n\t\u0000\u0001\u007f\u0085\u2028\u2029\\';
  Object.assign(paper, {
    title: unusual,
    authors: [unusual],
    year: '20\\26',
    doi: '10.5/' + unusual,
    venue: unusual,
  });
  const note = await store.loadOrInitNote(paper);
  const [front, body] = note.content.slice(4).split('\n---\n');
  assert.deepEqual(parse(front), {
    paper_id: paper.id,
    title: paper.title,
    year: paper.year,
    doi: paper.doi,
    authors: unusual,
  });
  assert.equal(/^--?-$/.test(body.trim()), false);
  assert.doesNotMatch(body, /^--?-$|[\x00\x01\r\x7f\x85\u2028\u2029]/m);
  assert.equal(note.content.match(/^---$/gm).length, 2);
  for (const data of [header(note.content), identify(note.notePath)]) {
    assert.equal(data.status, 'parsed');
    assert.equal(data.title, unusual);
    assert.equal(data.doi, paper.doi);
    assert.equal(ownership(data, paper.id), 'owned');
  }
  for (const id of [
    '"local:NOTE1" # todo',
    'local:NOTE1\t# todo',
    "'local:NOTE1' # 待办",
    '"local:\\x4eOTE1" # todo',
  ]) {
    const next = note.content.replace('"local:NOTE1"', id);
    fs.writeFileSync(note.notePath, next);
    assert.equal(identify(note.notePath).paperId, paper.id);
    assert.equal((await store.loadOrInitNote(paper)).notePath, note.notePath);
    await store.saveNote(paper, next + '\nOK', {
      expectedNotePath: note.notePath,
      baseVersion: version(next),
    });
    assert.ok(read(note.notePath).endsWith('OK'));
  }
  assert.equal(header('---\npaper_id: abc#42 # comment\n---\n').paperId, 'abc#42');
  assert.equal(ownership(header('---\npaper_id: "local:OTHER" # note\n---\n'), paper.id), 'conflict');
});

test('custom provider rules, selectors, trusted origins, error page escaping and Linux file URI list', (t) => {
  const { root } = fixture(t);
  const spec = {
    id: 'lab',
    homeUrl: 'https://example.org/research',
    selectors: ['#custom'],
    isHome: (p) => p === '/home',
    thread: (p) => (p.startsWith('/thread/') ? p.slice(8) : null),
  };
  const providers = { lab: spec, chatgpt: { homeUrl: 'https://sandbox.example/' } };
  assert.equal(getProviderSpec('lab', providers).selectors[0], '#custom');
  assert.equal(
    extractConversationIdentity('lab', 'https://example.org/thread/42', providers).threadId,
    '42'
  );
  assert.equal(extractConversationIdentity('lab', 'https://example.org/home', providers).isHome, true);
  assert.equal(
    extractConversationIdentity('chatgpt', 'https://chat.openai.com/c/test', providers).trustedOrigin,
    false
  );
  assert.equal(isAuthOrSameAppPopup(spec.homeUrl, providers), true);
  assert.equal(isAuthOrSameAppPopup('https://claude.ai/new', providers), false);
  const badText = '<b data-x="test"> & \'demo\'</b>';
  const html = decodeURIComponent(
    loadErrorPage({
      name: badText,
      targetUrl: 'https://example.org/' + badText,
      errorDescription: badText,
      errorCode: badText,
      resolvedProxy: badText,
    })
      .split(',')
      .slice(1)
      .join(',')
  );
  assert.ok(!html.includes('<b ') && !html.includes('onclick'));
  assert.equal(html.match(/&lt;b data-x=&quot;test&quot;&gt;/g)?.length, 5);
  assert.ok(!decodeURIComponent(loadErrorPage({ targetUrl: 'file:///test' })).includes('<a href'));
  const file = path.join(root, '文 献 #100%.pdf');
  const uri = fileUriList(file);
  assert.ok(uri.endsWith('\r\n') && uri.includes('%20') && uri.includes('%23') && uri.includes('%25'));
  assert.equal(fileURLToPath(uri.trim()), file);
});

test('Zotero /users/0 merges against SQLite personal library with fallbacks and independent group items', async (t) => {
  const { root } = fixture(t);
  const pdf = path.join(root, 'saved.pdf'),
    updated = path.join(root, 'new.pdf');
  for (const file of [pdf, updated]) fs.writeFileSync(file, '%PDF-1.4 sample');
  const original = {
    id: 'zotero:1:ABC',
    key: 'ABC',
    libraryID: 1,
    pdfPath: pdf,
    pdfExists: true,
    tags: ['kept'],
    collections: [9],
    attachments: ['old'],
  };
  const group = { ...original, id: 'zotero:7:ABC', libraryID: 7, title: 'unchanged' };
  const sqlite = {
    walWarning: 'stale',
    collections: [{ key: 'C', libraryID: 1, id: 18 }],
    items: [original, group],
  };
  for (const mode of ['error', 'empty', 'missing', 'standalone', 'success']) {
    const fetchJson = async (url) => {
      assert.ok(url.startsWith('/api/users/0/'));
      if (url.includes('/top?'))
        return [
          {
            library: { type: 'group', id: 900001 },
            data: {
              itemType: mode === 'standalone' ? 'attachment' : 'journalArticle',
              key: 'ABC',
              title: 'recent',
              filename: 'missing.pdf',
              tags: mode === 'success' ? [{ tag: 'fresh' }] : [],
              collections: mode === 'success' ? ['C'] : ['unknown'],
            },
          },
        ];
      if (mode === 'error') throw new Error('timeout');
      if (mode === 'empty') return [];
      return [
        {
          data: {
            itemType: 'attachment',
            key: 'ATT',
            path: mode === 'success' ? updated : path.join(root, 'missing.pdf'),
          },
        },
      ];
    };
    const result = await overlayRecentItemsFromLocalApi(sqlite, {
      dataDir: root,
      profileDataDir: root,
      fetchJson,
    });
    assert.equal(result.items.length, 2);
    const [personal, other] = result.items;
    assert.deepEqual(other, group);
    assert.equal(personal.id, original.id);
    assert.equal(personal.title, 'recent');
    assert.equal(personal.libraryID, 1);
    assert.equal(personal.pdfPath, mode === 'success' ? updated : pdf);
    assert.equal(personal.pdfExists, true);
    assert.deepEqual(personal.tags, mode === 'success' ? ['fresh'] : original.tags);
    assert.deepEqual(personal.collections, mode === 'success' ? [18] : original.collections);
    if (mode === 'success') {
      assert.equal(personal.attachments.length, 1);
      assert.equal(personal.attachments[0].attachmentKey, 'ATT');
      assert.equal(personal.attachments[0].pdfPath, updated);
      assert.equal(personal.attachments[0].exists, true);
    } else {
      assert.deepEqual(personal.attachments, original.attachments);
    }
  }
});

test('Windows packaging removes development artifacts and retains renderer and native runtime dependencies', (t) => {
  const { store } = fixture(t);
  assert.equal(Object.hasOwn(store.getConfig(), 'autoWatchClipboard'), false);
  assert.equal(
    Object.hasOwn(store.updateConfig({ autoWatchClipboard: true }), 'autoWatchClipboard'),
    false
  );
  const skipped = (relative) =>
    windowsIgnore.some((pattern) => pattern.test('/node_modules/' + relative));
  for (const dir of [
    '@napi-rs',
    '@napi-rs/canvas',
    'koffi/src',
    'koffi/lib',
    'koffi/vendor',
    'koffi/doc',
    '.cache',
    '@types',
    '.bin',
    'yaml/browser',
  ]) {
    assert.equal(skipped(dir), true, dir);
  }
  for (const runtime of [
    'koffi/index.cjs',
    '@koromix/koffi-win32-x64/win32_x64/koffi.node',
    'dompurify/dist/purify.min.js',
    'pdfjs-dist/build/pdf.worker.min.mjs',
    'sql.js/dist/sql-wasm-inline.js',
    'yaml/dist/index.js',
  ]) {
    assert.equal(skipped(runtime), false, runtime);
  }
});

test('queued excerpts fork once from a confirmed copy while the other editor has an unfinished header', async (t) => {
  const { store, paper } = fixture(t);
  const note = await store.loadOrInitNote(paper);
  fs.appendFileSync(note.notePath, 'SHARED');
  const local = await store.saveNote(paper, note.content + 'MY TEXT', { baseVersion: note.diskVersion });
  const external = '---\npaper_id: "' + paper.id + '"\ntitle: "editing';
  fs.writeFileSync(local.conflictCopyPath, external);
  const options = {
    expectedNotePath: note.notePath,
    expectedNotesDir: note.notesDir,
    conflictCopyPath: local.conflictCopyPath,
    conflictCopyVersion: local.conflictCopyVersion,
  };
  const [first, second] = await Promise.all([
    store.appendToNote(paper, 'EXCERPT ONE', options),
    store.appendToNote(paper, 'EXCERPT TWO', options),
  ]);
  assert.notEqual(first.conflictCopyPath, local.conflictCopyPath);
  assert.equal(second.conflictCopyPath, first.conflictCopyPath);
  assert.equal(read(local.conflictCopyPath), external);
  assert.equal(read(note.notePath), note.content + 'SHARED');
  assert.equal(read(second.conflictCopyPath), note.content + 'MY TEXT\n\nEXCERPT ONE\n\nEXCERPT TWO\n');
  assert.equal(version(read(second.conflictCopyPath)), second.conflictCopyVersion);
});

test('same-run A-B-A reopens the confirmed conflict copy session', async (t) => {
  const { store, paper } = fixture(t);
  const original = await store.loadOrInitNote(paper);
  fs.appendFileSync(original.notePath, '\nEXTERNAL\n');
  const conflict = await store.saveNote(paper, original.content + 'LOCAL\n', {
    expectedNotePath: original.notePath,
    expectedNotesDir: original.notesDir,
    baseVersion: original.diskVersion,
  });
  const conflictNote = await store.loadOrInitNote(paper, {
    conflictCopyPath: conflict.conflictCopyPath,
    conflictCopyVersion: conflict.conflictCopyVersion,
  });
  assert.equal(conflictNote.conflictCopyPath, conflict.conflictCopyPath);
  assert.match(conflictNote.content, /LOCAL/);

  const { createNoteState } = await import('../src/renderer/notes/state.mjs');
  const { createNoteSessions } = await import('../src/renderer/notes/sessions.mjs');
  const state = {
    ...createNoteState(),
    config: store.getConfig(),
    activePaper: paper,
    paperOpenSeq: 1,
  };
  const el = {
    noteEditor: { value: '', disabled: true, addEventListener() {} },
    noteFileLabel: {},
    noteSaveStatus: {},
    btnRetryScreenshotNote: { classList: { toggle() {} } },
    btnCaptureAiReply: {},
    btnToggleNotePreview: {},
    btnRevealNote: {},
  };
  const api = { onFlushBeforeClose() {} };
  const notes = createNoteSessions({ state, api, el, showToast() {}, renderNotePreview() {} });
  notes.showLoadedNote(paper, conflictNote);
  const draftA = state.noteDrafts.get(paper.id);
  assert.equal(draftA.conflictCopyPath, conflict.conflictCopyPath);
  state.activePaper = { id: 'local:OTHER', source: 'local', key: 'OTHER', title: '另一本' };
  notes.showLoadedNote(state.activePaper, await store.loadOrInitNote(state.activePaper));
  state.activePaper = paper;
  notes.showLoadedNote(paper, conflictNote);
  const draftAgain = state.noteDrafts.get(paper.id);
  assert.equal(draftAgain.conflictCopyPath, conflict.conflictCopyPath);
  assert.match(el.noteEditor.value, /LOCAL/);
  assert.match(el.noteSaveStatus.textContent, /外部修改/);
});

test('local PDF import reuses an existing path when copyFile is false', (t) => {
  const { root, store } = fixture(t);
  const pdf = path.join(root, 'same-local.pdf');
  fs.writeFileSync(pdf, '%PDF-1.7\n%%EOF');
  const first = store.importLocalPdfs([pdf], { copyFile: false });
  const second = store.importLocalPdfs([pdf], { copyFile: false });
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.equal(first[0].id, second[0].id);
  assert.equal(store.getLocalLibrary().items.length, 1);
});

test('renderer guards cover internal PDF drops, page-width resize and Zotero metadata fallback', () => {
  const root = path.resolve(__dirname, '..');
  const librarySource = read(path.join(root, 'src/renderer/library.mjs'));
  const readerSource = read(path.join(root, 'src/renderer/reader.mjs'));
  const layoutSource = read(path.join(root, 'src/renderer/layout.mjs'));
  const zoteroSource = read(path.join(root, 'src/main/zotero-service.js'));
  assert.match(librarySource, /nativePdfDragActive/);
  assert.match(readerSource, /nativePdfDragActive/);
  assert.match(
    readerSource,
    /detectSlotFromNode\(sel\.anchorNode\) \|\| detectSlotFromNode\(sel\.focusNode\)/
  );
  assert.match(layoutSource, /state\.scaleMode === 'page-width'/);
  assert.match(layoutSource, /rerenderAllPdfPages\(\)/);
  for (const field of ['repository', 'archiveID', 'university', 'institution']) {
    assert.match(zoteroSource, new RegExp(field));
  }
});
