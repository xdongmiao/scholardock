'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');

const root = path.resolve(__dirname, '..');
const { version } = require('../package.json');
const portableName = 'ScholarDock-win32-x64-portable.zip';
const sourceName = 'ScholarDock-' + version + '-source.zip';
const manifestName = 'SHA256SUMS.txt';

function sourceFiles() {
  const files = [
    '.gitattributes',
    '.gitignore',
    '.prettierrc.json',
    'README.md',
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'eslint.config.mjs',
  ];
  files.push(...fs.readdirSync(root).filter((name) => /^check-[\w-]+\.cjs$/.test(name)));
  for (const dir of ['src', 'types', 'scripts', 'test']) {
    for (const entry of fs.readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      files.push(path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
    }
  }
  return files.sort();
}

function archive(cwd, output, names) {
  execFileSync('tar.exe', ['-a', '-cf', output, ...names], { cwd, windowsHide: true, timeout: 120000 });
}

function manifest(directory) {
  return [sourceName, portableName]
    .map((name) => {
      const hash = crypto.createHash('sha256');
      const fd = fs.openSync(path.join(directory, name), 'r');
      try {
        const buffer = Buffer.alloc(1024 * 1024);
        let length;
        while ((length = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, length));
      } finally {
        fs.closeSync(fd);
      }
      return hash.digest('hex') + '  ' + name + '\n';
    })
    .join('');
}

function createRelease(directory, built) {
  archive(directory, path.join(directory, portableName), [path.basename(built)]);
  archive(root, path.join(directory, sourceName), sourceFiles());
  fs.writeFileSync(path.join(directory, manifestName), manifest(directory), { flag: 'wx' });
}

function checkRelease(directory, temp) {
  const actual = fs.readFileSync(path.join(directory, manifestName), 'utf8');
  assert.equal(actual.replace(/\r\n/g, '\n'), manifest(directory), '发布清单与压缩包不匹配');
  const src = path.join(temp, 'source');
  fs.mkdirSync(src);
  const archive = path.join(directory, sourceName);
  const list = execFileSync('tar.exe', ['-tf', archive], { encoding: 'utf8', windowsHide: true });
  const expected = sourceFiles();
  assert.deepEqual(list.trimEnd().split(/\r?\n/).sort(), expected, '源码包文件列表不匹配');
  execFileSync('tar.exe', ['-xf', archive, '-C', src], { windowsHide: true });
  for (const name of expected) {
    assert.ok(
      fs.readFileSync(path.join(root, name)).equals(fs.readFileSync(path.join(src, name))),
      name
    );
  }
  return expected.length;
}
module.exports = { createRelease, checkRelease, portableName, manifestName, sourceName };
