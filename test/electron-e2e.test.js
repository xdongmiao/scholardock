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
  assert.equal(res.status, 0, `check-notes-dir.cjs exited with ${res.status}:\n${res.stdout}\n${res.stderr}`);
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

test('Full Hidden-Window Electron 33 Regression Suite (P1-1..5 & P2-1..6 & 1.1.1 Re-Audit)', async () => {
  const electronBin = require('electron');
  const rootDir = path.resolve(__dirname, '..');
  const runnerScript = path.join(__dirname, 'electron-regression.js');
  const resultJsonPath = path.join(
    os.tmpdir(),
    `sd-electron-e2e-${Date.now()}-${Math.random().toString(16).slice(2)}.json`
  );

  await new Promise((resolve, reject) => {
    // Use stdio: 'ignore' so Chromium GPU/utility child processes on Windows do not hold stdio pipes open
    const child = spawn(electronBin, [runnerScript, resultJsonPath], {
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
