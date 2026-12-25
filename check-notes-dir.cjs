// Run from the ScholarDock project root with node, or pass the root as the first argument.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');

if (!process.versions.electron) {
  const root = path.resolve(process.argv[2] || '.');
  const exe = require(path.join(root, 'node_modules', 'electron'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scholardock-dir-test-'));
  const result = path.join(dir, 'out.json');
  try {
    const child = spawnSync(exe, [__filename, dir], {
      cwd: root, windowsHide: true, timeout: 25000, encoding: 'utf8',
      env: { ...process.env, SCHOLARDOCK_SKIP_AUTO_BOOT: '1' }
    });
    if (child.error) throw child.error;
    if (!fs.existsSync(result)) throw new Error(child.stderr || 'No test result returned');
    const report = JSON.parse(fs.readFileSync(result, 'utf8'));
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.status === 'PASS' ? 0 : report.status === 'FAIL' ? 1 : 2;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
} else {
  const { app, BrowserWindow } = require('electron');
  const dir = process.argv[2];
  const root = process.cwd();
  app.setPath('userData', dir);
  app.setPath('sessionData', dir);
  const local = rel => path.join(root, 'src', rel);
  const { StorageService } = require(local('main/storage-service.js'));
  const { registerIpcHandlers } = require(local('main/main.js'));
  const finish = report => {
    fs.writeFileSync(path.join(dir, 'out.json'), JSON.stringify(report));
    app.exit(0);
  };
  async function until(fn, message) {
    for (let i = 0; i < 200; ++i) {
      if (await fn()) return;
      await wait(20);
    }
    throw new Error(message);
  }
  app.whenReady().then(async () => {
    const store = new StorageService({
      userDataDir: path.join(dir, 'state'), defaultDocumentsDir: dir,
      defaultZoteroInfo: { dataDir: path.join(dir, 'empty-library') }
    });
    const paper = { source: 'local', title: 'Audit', key: 'NOTE', id: 'local:NOTE' };
    const oldFile = (await store.saveNote(paper, 'OLD')).notePath;
    const target = path.join(dir, 'new-notes');
    fs.mkdirSync(target);
    const newFile = path.join(target, path.basename(oldFile));
    fs.writeFileSync(newFile, 'NEW');
    const win = new BrowserWindow({ show: false, webPreferences: {
      preload: local('main/preload.js'), nodeIntegration: false, contextIsolation: true,
      sandbox: false, backgroundThrottling: false
    } });
    registerIpcHandlers({ getStorage: () => store, getMainWindow: () => win, getAiManager: () => null });
    const run = source => win.webContents.executeJavaScript(source);
    await win.loadFile(local('renderer/index.html'));
    await until(() => run('Boolean(window.__scholarDockReady)'), 'Renderer did not initialize');
    await run('window.__scholarDockDebug.selectAndOpenPaper(' + JSON.stringify(paper) + ')');
    const load = store.loadOrInitNote.bind(store);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let waiting = false;
    // Delay only delivery of the new note. Both file reads and writes use the real storage service.
    store.loadOrInitNote = async (...args) => {
      const res = await load(...args);
      if (res.notePath === newFile) {
        waiting = true;
        await gate;
      }
      return res;
    };
    await run("document.getElementById('btn-open-settings').click();" +
      "document.getElementById('cfg-notes-dir').value=" + JSON.stringify(target) + ";" +
      "document.getElementById('cfg-migrate-notes').checked=false;" +
      "document.getElementById('btn-save-settings').click()");
    await until(() => waiting, 'Did not reach target file reload');
    const typed = await run(`(() => {
      const ed = document.getElementById('note-editor');
      const modal = document.getElementById('settings-modal');
      if (ed.disabled || ed.readOnly || ed.closest('[inert]') || !modal.classList.contains('hidden') || ed.value !== 'OLD') return false;
      ed.focus();
      if (document.activeElement !== ed) return false;
      ed.value += '-EDIT';
      ed.dispatchEvent(new Event('input', {bubbles:true}));
      return true;
    })()`);
    release();
    await until(() => run("document.getElementById('note-editor').value === 'NEW'"), 'New note not displayed');
    await wait(650);
    await run('window.__scholarDockDebug.flushAllDirtyNoteDrafts()');
    await store.flushAllNoteQueues();
    const editor = await run("document.getElementById('note-editor').value");
    const oldDisk = fs.readFileSync(oldFile, 'utf8');
    const newDisk = fs.readFileSync(newFile, 'utf8');
    const ok = newDisk === 'NEW' && editor === newDisk && oldDisk === (typed ? 'OLD-EDIT' : 'OLD');
    finish({ status: ok ? 'PASS' : 'FAIL', typedDuringReload: typed, oldDisk, newDisk, editor });
  }).catch(err => finish({ status: 'ERROR', error: err.stack || String(err) }));
}
