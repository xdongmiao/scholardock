'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

test('Full Hidden-Window Electron 33 Regression Suite (P1-1..5 & P2-1..6)', async () => {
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

  assert.equal(parsed.report.passed.length, 10);
});
