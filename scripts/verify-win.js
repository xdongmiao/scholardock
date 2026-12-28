'use strict';

// Run under Node from the source tree. The smoke test only uses the supplied
// package's modules and its own ephemeral test library, not the user's vault.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

const root = path.join(__dirname, '..');
const builtName = 'ScholarDock-win32-x64';
const resultFile = 'verification.json';

function verify(built, temp) {
  const exe = path.join(built, 'ScholarDock.exe');
  const pkg = path.join(built, 'resources', 'app');
  const files = [
    'package.json',
    ...fs
      .readdirSync(path.join(root, 'src'), { recursive: true })
      .map((name) => path.join('src', name))
      .filter((name) => fs.statSync(path.join(root, name)).isFile()),
  ];
  for (const name of files) {
    assert.ok(
      fs.readFileSync(path.join(root, name)).equals(fs.readFileSync(path.join(pkg, name))),
      name
    );
  }
  assert.ok(!fs.readdirSync(pkg).some((name) => /^check-.*\.cjs$/.test(name)));
  const modules = path.join(pkg, 'node_modules');
  assert.equal(fs.existsSync(path.join(modules, '@napi-rs')), false, 'Unused Node canvas was packaged');
  for (const extra of [
    'eslint',
    'prettier',
    'typescript',
    'koffi/src',
    'koffi/vendor',
    'koffi/doc',
    '.cache',
    '.bin',
    '@types',
    '.package-lock.json',
  ]) {
    assert.equal(fs.existsSync(path.join(modules, extra)), false, extra);
  }
  for (const dependency of [
    'yaml/dist/index.js',
    'dompurify/dist/purify.min.js',
    '@koromix/koffi-win32-x64/win32_x64/koffi.node',
    'pdfjs-dist/build/pdf.worker.min.mjs',
    'pdfjs-dist/web/pdf_viewer.mjs',
    'pdfjs-dist/web/pdf_viewer.css',
    'pdfjs-dist/cmaps/Adobe-CNS1-0.bcmap',
    'pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf',
  ]) {
    assert.ok(fs.existsSync(path.join(modules, dependency)), dependency);
  }
  const options = { cwd: pkg, timeout: 35000, windowsHide: true, encoding: 'utf8' };
  // Check the binary's own Node runtime and native dependency resolution.
  const version = execFileSync(
    exe,
    ['-e', "require('koffi').load('kernel32.dll');console.log(require('./package.json').version)"],
    { ...options, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SCHOLARDOCK_SKIP_AUTO_BOOT: '1' } }
  ).trim();
  assert.equal(version, require('../package.json').version);
  const env = { ...process.env, SCHOLARDOCK_SKIP_AUTO_BOOT: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  execFileSync(require('electron'), [__filename, temp, pkg], { ...options, env });
  const report = JSON.parse(fs.readFileSync(path.join(temp, resultFile), 'utf8'));
  assert.equal(report.success, true, report.error || 'No smoke test result');
  console.log(
    JSON.stringify({ version, matchingFiles: files.length, trimmedDependencies: true, ...report })
  );
}

if (!process.versions.electron) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-portable-smoke-'));
  try {
    const { checkRelease, portableName, manifestName } = require('./release-files');
    let built = path.resolve(
      process.argv[2] || path.join(root, 'dist', require('../package.json').version, portableName)
    );
    const directory = path.dirname(built);
    if (
      !process.argv[2] ||
      process.argv.includes('--release') ||
      (path.basename(built) === portableName && fs.existsSync(path.join(directory, manifestName)))
    ) {
      const count = checkRelease(directory, temp);
      console.log('Verified both checksums and ' + count + ' source files.');
    }
    if (built.toLowerCase().endsWith('.zip')) {
      execFileSync('tar.exe', ['-x', '-f', built, '-C', temp], { windowsHide: true, timeout: 90000 });
      built = path.join(temp, builtName);
    }
    verify(built, temp);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
  }
} else {
  const { app, BrowserWindow } = require('electron');
  const temp = process.argv[2],
    pkg = process.argv[3];
  app.setPath('userData', temp);
  app.setPath('sessionData', temp);
  async function smoke() {
    const moduleAt = (name) => require(path.join(pkg, 'src/main', name));
    const { StorageService } = moduleAt('storage-service');
    const { registerIpcHandlers } = moduleAt('main');
    const { historyDirectory } = moduleAt('notes/file-commit');
    const local = path.join(temp, 'physical-documents');
    const mount = path.join(temp, 'mounted-documents');
    fs.mkdirSync(local);
    fs.symlinkSync(local, mount, 'junction');
    const storage = new StorageService({
      userDataDir: path.join(temp, 'db'),
      defaultDocumentsDir: mount,
      backgroundAnnotations: true,
      defaultZoteroInfo: { dataDir: path.join(temp, 'no-zotero') },
    });
    const record = await storage.upsertAnnotation({ paperId: 'local:smoke', text: '离线批注' });
    assert.equal((await storage.mergeAnnotations([]))[0].id, record.id);
    await storage.deleteAnnotation(record.id);
    await storage.flushAllNoteQueues();
    const initSql = require(path.join(pkg, 'node_modules/sql.js/dist/sql-wasm-inline.js'));
    const sql = await initSql();
    const db = new sql.Database();
    try {
      db.run('CREATE TABLE items (title TEXT)');
      db.run('INSERT INTO items VALUES (?)', ['离线文献']);
      assert.equal(db.exec('SELECT title FROM items')[0].values[0][0], '离线文献');
    } finally {
      db.close();
    }
    const source = new BrowserWindow({ show: false });
    const win = new BrowserWindow({
      show: false,
      width: 1520,
      height: 940,
      webPreferences: {
        preload: path.join(pkg, 'src/main/preload.js'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    await source.loadURL('data:text/html,<p>ScholarDock offline PDF fixture</p>');
    const pdf = path.join(mount, '验收.pdf');
    fs.writeFileSync(pdf, await source.webContents.printToPDF({ pageSize: 'A4' }));
    source.destroy();
    const [paper] = storage.importLocalPdfs([pdf]);
    assert.ok(paper?.pdfExists, 'PDF via local junction unavailable');
    registerIpcHandlers({
      getMainWindow: () => win,
      getStorage: () => storage,
      getAiManager: () => null,
    });
    moduleAt('window-policy').protectMainWindow(win);
    await win.loadFile(path.join(pkg, 'src/renderer/index.html'));
    const run = (js) => win.webContents.executeJavaScript(js);
    for (let i = 0; i < 100 && !(await run('!!window.__scholarDockReady')); i++) await sleep(30);
    assert.ok(await run('!!window.__scholarDockReady'));
    await run('window.__scholarDockDebug.selectAndOpenPaper(' + JSON.stringify(paper) + ')');
    const pdfLoaded = await run(
      "document.querySelector('#page-total-label').textContent==='1' && document.querySelector('.textLayer')?.textContent.normalize('NFKC').includes('offline PDF fixture')"
    );
    assert.ok(pdfLoaded, 'PDF body missing');
    const original = await storage.loadOrInitNote(paper);
    const saved = await run(
      "(()=>{const ed=document.querySelector('#note-editor');ed.value+='\\nOFFLINE-SAVE';ed.dispatchEvent(new Event('input'));return window.__scholarDockDebug.flushAllDirtyNoteDrafts()})()"
    );
    assert.ok(saved.ok, saved.error);
    const note = await storage.loadOrInitNote(paper);
    assert.ok(note.content.includes('OFFLINE-SAVE'));
    const history = fs.readdirSync(historyDirectory(note.notePath));
    const backup = history.find((name) => name.endsWith('.bak'));
    assert.ok(backup, 'Missing pre-save version');
    assert.equal(
      fs.readFileSync(path.join(historyDirectory(note.notePath), backup), 'utf8'),
      original.content
    );
    const screenshot = await storage.storeScreenshot({
      paper,
      page: 1,
      expectedNotePath: note.notePath,
      expectedNotesDir: note.notesDir,
      dataUrl:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    });
    const screenshotNote = screenshot.noteRes;
    assert.ok(screenshotNote.content.includes(screenshot.asset.relMarkdownPath));
    const percentFile = path.join(note.notesDir, '100%.png');
    fs.copyFileSync(screenshot.asset.absPath, percentFile);
    const sample =
      screenshotNote.content + '\n\n<img alt="literal" src="100%.png">\n\n![encoded](100%25.png)\n';
    await run('document.querySelector("#note-editor").value=' + JSON.stringify(sample));
    const preview = await run(
      "(()=>{document.querySelector('#btn-toggle-note-preview').click(); const box=document.querySelector('#note-preview'); return !!box.querySelector('h1') && box.textContent.includes('OFFLINE-SAVE')})()"
    );
    assert.ok(preview, 'Rendered Markdown missing');
    const hasImage =
      "(()=>{const images=[...document.querySelectorAll('#note-preview img')];return images.length===3 && images.every(img=>img.naturalWidth===1)})()";
    for (let i = 0; i < 100 && !(await run(hasImage)); i++) await sleep(30);
    assert.ok(
      await run(hasImage),
      'Screenshot or percent image unavailable through the mounted notes directory'
    );
    return {
      success: true,
      pdfLoaded,
      sqlite: true,
      preview,
      screenshot: true,
      localJunction: true,
      percentImages: true,
      noteSaved: true,
      historyVerified: true,
      annotationWorker: true,
    };
  }
  app
    .whenReady()
    .then(smoke)
    .catch((e) => ({ success: false, error: String(e.stack) }))
    .then((report) => {
      fs.writeFileSync(path.join(temp, resultFile), JSON.stringify(report));
      app.exit(0);
    });
}
