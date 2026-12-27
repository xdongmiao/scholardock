'use strict';

// Isolated desktop regression. Use an in-memory AI partition, a loopback
// message form, inert HTML samples, and a shell/clipboard test double.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { registerIpcHandlers } = require('../src/main/main');
const { protectMainWindow } = require('../src/main/window-policy');
const { StorageService } = require('../src/main/storage-service');
const { AiWebViewManager } = require('../src/main/ai-bridge');

const root = process.argv[2];
app.setPath('userData', root);
app.setPath('sessionData', root);
const passed = [];
process.on('uncaughtException', finish);
process.on('unhandledRejection', finish);
setTimeout(() => finish(new Error('Timed out after tests: ' + passed.join(', '))), 30000).unref();
async function until(fn, label) {
  for (let i = 0; i < 150; i++) {
    if (await fn()) return;
    await sleep(30);
  }
  throw new Error('Timed out waiting for ' + label);
}

async function runTests() {
  const storage = new StorageService({
    userDataDir: path.join(root, 'user'),
    defaultDocumentsDir: root,
    defaultZoteroInfo: { dataDir: path.join(root, 'nonexistent') },
  });
  const win = new BrowserWindow({
    show: false,
    width: 1400,
    height: 900,
    webPreferences: {
      backgroundThrottling: false,
      preload: path.resolve(__dirname, '../src/main/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const wc = win.webContents;
  const run = (js) => wc.executeJavaScript(js);
  const opened = [],
    sent = [],
    dragged = [];
  let ai = null;
  registerIpcHandlers({
    getStorage: () => storage,
    getMainWindow: () => win,
    getAiManager: () => ai,
    shellAdapter: { openExternal: (url) => opened.push(url) },
    clipboardAdapter: { readText: () => '' },
  });
  wc.startDrag = ({ file }) => dragged.push(file);
  protectMainWindow(win);
  await win.loadFile(path.resolve(__dirname, '../src/renderer/index.html'));
  await until(() => run('!!window.__scholarDockReady'), 'sandboxed preload');
  const initial = wc.getURL();
  const png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const paper = {
    id: 'local:FIXTURE',
    source: 'local',
    key: 'FIXTURE',
    title: '离线',
    doi: '10.1000/xyz',
  };
  const asset = await storage.saveCroppedImageAsset(paper, png);
  fs.writeFileSync(path.join(root, 'outside.png'), Buffer.from(png.split(',')[1], 'base64'));
  const note = await storage.loadOrInitNote(paper);
  const sample = [
    note.content,
    '',
    '**visible** [页码](#page=1) [HTTP](http://example.invalid/) [相对路径](other.md)',
    '',
    '<style>body{color:inherit}</style><meta name="demo"><base href="./"><link rel="alternate">',
    '',
    '<iframe></iframe><object></object><embed><form>drop</form><svg></svg><script type="text/plain">inert</script>',
    '',
    '<p style="display:none" onclick="">allowed</p>',
    '<a href="javascript:void(0)">blocked A</a><a href="vbscript:">blocked B</a>',
    '<a href="data:text/html,hello">blocked C</a><a href="file:///missing">blocked D</a>',
    '',
    '![local](' + asset.relMarkdownPath + ') ![inline](' + png + ')',
    '![outside](../outside.png) ![remote](https://example.invalid/x.png)',
    '<img alt="invalid" src="data:text/html,untrusted" onerror="">',
  ].join('\n');
  await run('document.querySelector("#note-editor").value=' + JSON.stringify(sample));
  await run(
    'document.querySelector("#btn-toggle-note-preview").disabled=false;document.querySelector("#btn-toggle-note-preview").click()'
  );
  await until(
    () => run("document.querySelector('#note-preview img[alt=local]')?.naturalWidth===1"),
    'local image'
  );
  const summary = await run(
    '(' +
      function () {
        const box = document.querySelector('#note-preview');
        const links = [...box.querySelectorAll('a')];
        return {
          html: box.innerHTML,
          visible: box.querySelector('p strong')?.textContent,
          forbidden: box.querySelectorAll(
            'style,script,link,meta,object,iframe,embed,form,svg,base,[style],[onclick],[onerror]'
          ).length,
          images: [...box.querySelectorAll('img[src]')].map((x) => [
            x.alt,
            x.src.startsWith('data:image/png;'),
          ]),
          allowed: links.filter((x) => x.hasAttribute('href')).map((x) => x.getAttribute('href')),
          blocked: links.map(
            (link) => !link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
          ),
        };
      }.toString() +
      ')()'
  );
  assert.equal(summary.visible, 'visible', summary.html);
  assert.equal(summary.forbidden, 0);
  assert.deepEqual(summary.images, [
    ['local', true],
    ['inline', true],
  ]);
  assert.deepEqual(summary.allowed, [
    'https://doi.org/10.1000/xyz',
    '#page=1',
    'http://example.invalid/',
  ]);
  assert.ok(summary.blocked.every(Boolean));
  await until(() => opened.length === 2, 'external browser adapter');
  assert.deepEqual(opened, ['https://doi.org/10.1000/xyz', 'http://example.invalid/']);
  await assert.rejects(run("window.scholarDock.openNoteLink('file:///missing')"));
  assert.equal(opened.length, 2);
  assert.equal(wc.getURL(), initial);
  passed.push('preview');

  let navigationBlocked = false;
  wc.on('will-navigate', (event) => {
    navigationBlocked = event.defaultPrevented;
  });
  await run("(()=>{const a=document.createElement('a');a.href='other.md';a.click();return true})()");
  await until(() => navigationBlocked, 'navigation canceled');
  assert.equal(await run("window.open('about:blank')===null"), true);
  assert.equal(wc.getURL(), initial);
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  passed.push('navigation');

  const pdf = path.join(root, 'paper.PDF'),
    nonPdf = path.join(root, 'other.txt'),
    dir = path.join(root, 'dir.pdf');
  fs.mkdirSync(dir);
  fs.writeFileSync(pdf, '%PDF-1.4\n%%EOF');
  fs.writeFileSync(nonPdf, 'local fixture');
  ai = { pastePdfFileToAi: (file) => sent.push(file) };
  for (const file of [
    dir,
    nonPdf,
    null,
    '',
    path.join(root, 'absent.pdf'),
    '//example.invalid/share/example.pdf',
  ]) {
    const arg = JSON.stringify(file);
    await assert.rejects(run('window.scholarDock.readPdfBytes(' + arg + ')'));
    await assert.rejects(run('window.scholarDock.sendFullPdfToAi({pdfPath:' + arg + '})'));
    await run('window.scholarDock.startPdfNativeDrag(' + arg + ')');
  }
  const arg = JSON.stringify(pdf);
  assert.equal(
    await run('window.scholarDock.readPdfBytes(' + arg + ').then(x=>x.byteLength)'),
    fs.statSync(pdf).size
  );
  await run('window.scholarDock.sendFullPdfToAi({pdfPath:' + arg + '})');
  await run('window.scholarDock.startPdfNativeDrag(' + arg + ')');
  await until(() => dragged.length === 1, 'drag adapter');
  assert.deepEqual(sent, [pdf]);
  assert.deepEqual(dragged, [pdf]);
  ai = null;
  passed.push('pdf');

  const requests = [],
    loads = [],
    pastes = [];
  const server = http.createServer((req, res) => {
    if (req.url !== '/favicon.ico') requests.push(req.url);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><body><textarea id="custom-field"></textarea></body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const providers = {
    gemini: { id: 'gemini', name: 'Offline', homeUrl: origin + '/app' },
    lab: {
      id: 'lab',
      name: 'Lab',
      homeUrl: origin + '/custom-home',
      selectors: ['#custom-field'],
      thread: (p) => (p.startsWith('/thread/') ? p.slice(8) : null),
      isHome: (p) => p === '/custom-home',
    },
    claude: { id: 'claude', name: 'Offline', homeUrl: origin + '/new' },
  };
  let ready;
  const gate = new Promise((resolve) => {
    ready = resolve;
  });
  class Delayed extends AiWebViewManager {
    async applyProxyConfig() {
      await gate;
      return super.applyProxyConfig('direct');
    }
    _loadUrlTracked(provider, view, url, context) {
      loads.push([provider, url]);
      return super._loadUrlTracked(provider, view, url, context);
    }
  }
  const config = {
    mainWindow: win,
    storage,
    providers,
    partitionName: 'isolated-review',
    clipboardAdapter: {
      writeText() {},
      async pasteToWebContents(view) {
        pastes.push(await view.executeJavaScript('document.activeElement.id'));
      },
    },
  };
  const manager = new Delayed(config);
  manager.init();
  await sleep(100);
  assert.deepEqual(requests, []);
  assert.equal(manager.views.get('gemini').webContents.getURL(), '');
  ready();
  await manager.proxyReady;
  await manager.authSessionResetReady;
  assert.equal(storage.getConfig().authSessionResetV121, true);
  await manager._waitForViewReady('gemini');
  assert.deepEqual(requests, ['/app']);
  storage.bindSessionUrl(paper.id, 'lab', origin + '/thread/bound');
  manager.setActivePaper(paper.id);
  await manager._waitForViewReady('gemini');
  manager.switchProvider('lab');
  await manager._waitForViewReady('lab');
  assert.deepEqual(
    loads.filter(([id]) => id === 'lab'),
    [['lab', origin + '/thread/bound']]
  );
  assert.ok(!requests.includes('/custom-home'));
  assert.equal(requests.filter((s) => s === '/thread/bound').length, 1);
  await manager.pasteTextToAi('local fixture', { expectedPaperId: paper.id, expectedProvider: 'lab' });
  assert.deepEqual(pastes, ['custom-field']);
  storage.bindSessionUrl(paper.id, 'lab', null);
  manager.navigate('new-chat');
  await manager._waitForViewReady('lab');
  assert.equal(manager.getCurrentUrl(), origin + '/custom-home');
  assert.ok(manager.navigation.isSuppressed(paper.id, 'lab', origin + '/thread/bound'));
  manager.switchProvider('claude');
  await manager._waitForViewReady('claude');
  assert.deepEqual(
    loads.filter(([id]) => id === 'claude'),
    [['claude', origin + '/new']]
  );
  const { Menu } = require('electron');
  const { buildContextMenuTemplate } = require('../src/main/context-menu');
  const claudeWc = manager.views.get('claude').webContents;
  assert.ok(claudeWc.listenerCount('context-menu') >= 1);
  const nativeSelMenu = Menu.buildFromTemplate(
    buildContextMenuTemplate(wc, { selectionText: 'PDF text', editFlags: { canCopy: true } })
  );
  const nativeEditMenu = Menu.buildFromTemplate(
    buildContextMenuTemplate(
      claudeWc,
      {
        isEditable: true,
        misspelledWord: 'teh',
        dictionarySuggestions: ['the'],
        editFlags: { canPaste: true },
      },
      { allowNavigation: true }
    )
  );
  assert.equal(nativeSelMenu.items[0].label, '复制');
  assert.ok(nativeEditMenu.items.some((item) => item.label === '粘贴' && item.enabled));
  manager.destroy();
  passed.push('provider');

  class Unavailable extends AiWebViewManager {
    async applyProxyConfig() {
      throw new Error('offline test proxy');
    }
  }
  const failed = new Unavailable({ ...config, partitionName: 'isolated-failure' });
  const count = requests.length;
  failed.init();
  await failed.proxyReady;
  await failed._waitForViewReady(failed.activeProvider);
  assert.match(failed.getCurrentUrl(), /^data:text\/html/);
  assert.equal(requests.length, count);
  failed.destroy();
  server.close();
  passed.push('proxy');
}

app
  .whenReady()
  .then(runTests)
  .then(
    () => finish(),
    (err) => finish(err)
  );
function finish(err) {
  fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify({ passed, error: err?.stack }));
  app.exit(err ? 1 : 0);
}
