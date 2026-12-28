'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const RENAME_RETRYABLE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const retryWaitBuffer = new Int32Array(new SharedArrayBuffer(4));

function renameWithWin32Retry(staged, target) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(staged, target);
      return;
    } catch (err) {
      if (process.platform !== 'win32' || attempt >= 3 || !RENAME_RETRYABLE_CODES.has(err && err.code)) {
        throw err;
      }
      Atomics.wait(retryWaitBuffer, 0, 0, 15 * (attempt + 1));
    }
  }
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function statVersion(file) {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs].join('/') : null;
}

function contentDigest(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

// A single Electron instance owns these snapshots. Use stat metadata as a fast
// path and SHA-256 content digest as semantic truth so harmless metadata touches
// (cloud sync, backup, antivirus) self-heal while genuine external edits fail closed.
class JsonFiles {
  versions = new Map();

  read(filePath, fallback, validate = isRecord) {
    // A bad snapshot must never be mistaken for a first launch.
    try {
      const before = statVersion(filePath);
      if (!before) {
        this.versions.set(filePath, { statKey: null, digest: null });
        return fallback;
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      const data = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (!isRecord(data) || !validate(data)) throw new Error('数据结构不正确');
      this.versions.set(filePath, {
        statKey: statVersion(filePath) ?? before,
        digest: contentDigest(raw),
      });
      return data;
    } catch (cause) {
      throw new Error(
        '无法读取 ' + filePath + '。已停止加载，原文件保留。请检查权限或从备份恢复后重试。',
        { cause }
      );
    }
  }

  _matchesExpected(filePath) {
    const expected = this.versions.get(filePath) || { statKey: null, digest: null };
    const currentStat = statVersion(filePath);
    if (currentStat === expected.statKey) return true;
    if (!currentStat || !expected.digest) return false;
    try {
      const diskRaw = fs.readFileSync(filePath, 'utf8');
      if (contentDigest(diskRaw) === expected.digest) {
        this.versions.set(filePath, { statKey: currentStat, digest: expected.digest });
        return true;
      }
    } catch {}
    return false;
  }

  write(filePath, data) {
    ensureDir(path.dirname(filePath));
    const serialized = JSON.stringify(data, null, 2);
    const nextDigest = contentDigest(serialized);
    const expected = this.versions.get(filePath);
    if (expected && expected.digest === nextDigest && this._matchesExpected(filePath)) {
      return;
    }
    const staged = filePath + '.' + crypto.randomUUID() + '.tmp';
    let committed = false;
    try {
      fs.writeFileSync(staged, serialized, { flag: 'wx', flush: true });
      if (!this._matchesExpected(filePath)) {
        throw new Error('文件已被其他程序更改，已停止覆盖。请保留草稿并重启后检查 ' + filePath);
      }
      renameWithWin32Retry(staged, filePath);
      this.versions.set(filePath, {
        statKey: statVersion(filePath),
        digest: nextDigest,
      });
      committed = true;
    } finally {
      if (!committed) {
        try {
          fs.unlinkSync(staged);
        } catch {}
      }
    }
  }
}
module.exports = { JsonFiles, ensureDir, isRecord };
