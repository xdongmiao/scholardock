'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('Reader keeps the displayed PDF, AI target and persisted progress consistent across refresh and close', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-session-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 180 }));
  const child = spawnSync(require('electron'), [path.join(__dirname, 'electron-session.js'), root], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, SCHOLARDOCK_SKIP_AUTO_BOOT: '1' },
    windowsHide: true,
    timeout: 45000,
    encoding: 'utf8',
  });
  const report = path.join(root, 'report.json');
  assert.ok(fs.existsSync(report), String(child.error || child.stderr));
  const { error, checks } = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(child.status, 0, error);
  assert.ok(checks.length >= 4);
  assert.deepEqual(
    checks.filter((c) => !c.ok),
    []
  );
});
