'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');

test('Standalone Directory-Switch Race Audit Script (check-notes-dir.cjs) returns PASS', () => {
  const rootDir = path.resolve(__dirname, '..');
  const scriptPath = path.join(rootDir, 'check-notes-dir.cjs');
  const res = spawnSync(process.execPath, [scriptPath, rootDir], {
    cwd: rootDir,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
  assert.equal(
    res.status,
    0,
    `check-notes-dir.cjs exited with ${res.status}:\n${res.stdout}\n${res.stderr}`
  );
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.status, 'PASS');
  assert.equal(parsed.newDisk, 'NEW');
  assert.equal(parsed.editor, 'NEW');
  assert.equal(parsed.oldDisk, 'OLD');
});

test('Standalone 1.1.2 Fourth-Audit Regression Script (check-scholar-112.cjs) passes all 5 checks', () => {
  const rootDir = path.resolve(__dirname, '..');
  const scriptPath = path.join(rootDir, 'check-scholar-112.cjs');
  const res = spawnSync(process.execPath, [scriptPath, rootDir], {
    cwd: rootDir,
    encoding: 'utf8',
    timeout: 45000,
    windowsHide: true,
  });
  assert.equal(
    res.status,
    0,
    `check-scholar-112.cjs exited with ${res.status}:\n${res.stdout}\n${res.stderr}`
  );
  const rows = JSON.parse(res.stdout.trim());
  assert.equal(Array.isArray(rows), true);
  assert.equal(rows.length, 5);
  for (const row of rows) {
    assert.equal(row.pass, true, `Expected ${row.test} to pass, got: ${JSON.stringify(row)}`);
  }
});

test('Standalone 1.1.3 Fifth-Audit Regression Script (check-scholar-113.cjs) passes all 5 checks', () => {
  const rootDir = path.resolve(__dirname, '..');
  const scriptPath = path.join(rootDir, 'check-scholar-113.cjs');
  const res = spawnSync(process.execPath, [scriptPath, rootDir], {
    cwd: rootDir,
    encoding: 'utf8',
    timeout: 45000,
    windowsHide: true,
  });
  assert.equal(
    res.status,
    0,
    `check-scholar-113.cjs exited with ${res.status}:\n${res.stdout}\n${res.stderr}`
  );
  const rows = JSON.parse(res.stdout.trim());
  assert.equal(Array.isArray(rows), true);
  assert.equal(rows.length, 5);
  for (const row of rows) {
    assert.equal(row.pass, true, `Expected ${row.test} to pass, got: ${JSON.stringify(row)}`);
  }
});

test('Full Hidden-Window Electron 33 Regression Suite (P1-1..5 & P2-1..6 & 1.1.1 Re-Audit)', async (t) => {
  const electronBin = require('electron');
  const rootDir = path.resolve(__dirname, '..');
  const runnerScript = path.join(__dirname, 'electron-regression.js');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-electron-profile-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 180 }));
  const resultJsonPath = path.join(
    os.tmpdir(),
    `sd-electron-e2e-${Date.now()}-${Math.random().toString(16).slice(2)}.json`
  );

  await new Promise((resolve, reject) => {
    // Use stdio: 'ignore' so Chromium GPU/utility child processes on Windows do not hold stdio pipes open
    const child = spawn(electronBin, [runnerScript, resultJsonPath, profile], {
      cwd: rootDir,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, SCHOLARDOCK_SKIP_AUTO_BOOT: '1' },
    });

    const killTimer = setTimeout(() => {
      try {
        child.kill();
      } catch (_) {}
      reject(new Error('Electron regression runner timed out after 45s'));
    }, 45000);

    child.on('error', (err) => {
      clearTimeout(killTimer);
      reject(err);
    });

    child.on('exit', () => {
      clearTimeout(killTimer);
      resolve();
    });
  });

  assert.equal(fs.existsSync(resultJsonPath), true, 'Electron runner must produce JSON report');
  const parsed = JSON.parse(fs.readFileSync(resultJsonPath, 'utf8'));
  fs.rmSync(resultJsonPath, { force: true });

  if (!parsed.ok) {
    const failDetails = (parsed.report && parsed.report.failed && parsed.report.failed[0]) || {};
    assert.fail(
      `Electron regression suite failed after [${(parsed.report.passed || []).join(' | ')}]:\n${
        failDetails.stack || failDetails.message || JSON.stringify(parsed)
      }`
    );
  }

  assert.equal(parsed.report.passed.length, 12);
});

test('Conflict copies, concurrent writes, late focus loss and proxy rollback (1.1.4)', () => {
  const rootDir = path.resolve(__dirname, '..');
  const run = spawnSync(process.execPath, ['check-scholar-114.cjs', rootDir], {
    cwd: rootDir,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 45000,
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const cases = JSON.parse(run.stdout);
  assert.equal(cases.length, 6);
  for (const item of cases) assert.equal(item.pass, true, item.test);
});

test('Sandboxed Markdown preview, navigation guards, PDF IPC, custom AI view and delayed/failed proxy', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-review-electron-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 180 }));
  const res = spawnSync(require('electron'), [path.join(__dirname, 'electron-review.js'), root], {
    env: { ...process.env, SCHOLARDOCK_SKIP_AUTO_BOOT: '1' },
    windowsHide: true,
    encoding: 'utf8',
    timeout: 40000,
  });
  const report = path.join(root, 'results.json');
  assert.ok(fs.existsSync(report), String(res.error || res.stderr || res.stdout));
  const result = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(res.status, 0, result.error || res.stderr);
  assert.deepEqual(result.passed, ['preview', 'navigation', 'pdf', 'provider', 'proxy']);
});


test('ScholarDock 1.4.0 official PDFViewer, trimming, thumbnails, and workspace tabs', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-130-electron-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 180 }));
  const report = path.join(root, 'electron-130-result.json');
  const res = spawnSync(require('electron'), [path.join(__dirname, 'electron-130.js'), root, report], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, SCHOLARDOCK_SKIP_AUTO_BOOT: '1' },
    windowsHide: true,
    encoding: 'utf8',
    timeout: 90000,
  });
  assert.ok(fs.existsSync(report), String(res.error || res.stderr || res.stdout));
  const result = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(res.status, 0, result.error || res.stderr || res.stdout);
  assert.equal(result.error, null, result.error || '1.3.0 Electron runner failed');
  assert.deepEqual(result.passed, ['scheduler', 'workspace-tabs']);
});

test('ScholarDock 1.5.0 Gemini Lexical composer, multi-PDF variants, unified notes, and panel toggles', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-150-electron-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 180 }));
  const report = path.join(root, 'electron-150-result.json');
  const res = spawnSync(require('electron'), [path.join(__dirname, 'electron-150.js'), root, report], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, SCHOLARDOCK_SKIP_AUTO_BOOT: '1' },
    windowsHide: true,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.ok(fs.existsSync(report), String(res.error || res.stderr || res.stdout));
  const result = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(res.status, 0, result.error || res.stderr || res.stdout);
  assert.equal(result.ok, true, result.error || '1.5.0 Electron runner failed');
  assert.deepEqual(result.passed, [
    'workspace-variants-and-sidebar',
    'multi-pdf-tabs-and-unified-note',
    'reader-and-notes-toggles',
    'gemini-lexical-pdf-and-quote',
  ]);
});

test('ScholarDock 1.6.0 PDF highlights, annotations, and knowledge funnel', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-160-electron-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 180 }));
  const report = path.join(root, 'electron-160-result.json');
  const res = spawnSync(require('electron'), [path.join(__dirname, 'electron-160.js'), root, report], {
    cwd: path.resolve(__dirname, '..'), env: { ...process.env, SCHOLARDOCK_SKIP_AUTO_BOOT: '1' }, windowsHide: true, encoding: 'utf8', timeout: 60000,
  });
  assert.ok(fs.existsSync(report), String(res.error || res.stderr || res.stdout));
  const result = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(res.status, 0, result.error || res.stderr || res.stdout);
  assert.equal(result.ok, true, result.error || '1.6.0 annotation runner failed');
  assert.deepEqual(result.passed, ['highlights', 'popover-note', 'annotation-sidebar', 'annotation-race-and-safety', 'segments-orphans-refresh-cap', 'eye-care-themes', 'saved-page-zoom-and-outline-isolation']);
});
