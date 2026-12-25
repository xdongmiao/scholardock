'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { computeNoteContentVersion: version } = require('./identity');

const HISTORY_LIMIT = 5;
let replaceWin32;

function historyDirectory(file) {
  const name = path.basename(file);
  return path.join(
    path.dirname(file),
    '.scholardock-history',
    name.slice(0, 36) + '-' + version(name).slice(0, 12)
  );
}

// Keep verified, unmodified snapshots only in the rotation. A displaced file
// that we could not verify (or that raced our commit) must never be pruned.
async function pruneHistory(dir) {
  const names = (await fsp.readdir(dir))
    .filter((name) => /^\d{13}-[a-f0-9-]{36}-[a-f0-9]{64}\.bak$/.test(name))
    .sort()
    .reverse()
    .slice(HISTORY_LIMIT);
  for (const name of names) {
    const snapshot = path.join(dir, name);
    if (version(await fsp.readFile(snapshot, 'utf8')) === name.slice(-68, -4)) {
      await fsp.unlink(snapshot);
    }
  }
}

function replaceWithBackup(file, staged, displaced) {
  if (process.platform === 'win32') {
    // ReplaceFileW keeps the actual pre-image, including a last-moment
    // external replacement. All paths are on the same volume.
    if (!replaceWin32) {
      const lib = require('koffi').load('kernel32.dll');
      replaceWin32 = lib.func(
        'int __stdcall ReplaceFileW(const char16_t *, const char16_t *, const char16_t *, uint32_t, void *, void *)'
      );
    }
    if (
      !replaceWin32(
        path.toNamespacedPath(file),
        path.toNamespacedPath(staged),
        path.toNamespacedPath(displaced),
        0,
        null,
        null
      )
    ) {
      // Windows may have moved the old file to the backup before failing.
      if (!fs.existsSync(file) && fs.existsSync(displaced)) {
        fs.copyFileSync(displaced, file, fs.constants.COPYFILE_EXCL);
      }
      throw new Error(
        '无法替换笔记，请检查目录权限、文件占用及磁盘空间。恢复目录 ' + path.dirname(displaced)
      );
    }
  } else {
    fs.copyFileSync(file, displaced, fs.constants.COPYFILE_EXCL);
    fs.renameSync(staged, file);
  }
}

async function readExisting(file) {
  try {
    const content = await fsp.readFile(file, 'utf8');
    return { content, version: version(content) };
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function createExclusive(file, text) {
  try {
    await fsp.writeFile(file, text, { encoding: 'utf8', flag: 'wx', flush: true });
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
}

// Both primary notes and previously issued conflict copies follow the same
// commit protocol. A false result leaves the live file alone.
async function commit(file, text, expectedVersion) {
  const snapshot = await readExisting(file);
  if (!snapshot) {
    if (expectedVersion) return { committed: false };
    return { committed: await createExclusive(file, text) };
  }
  if (snapshot.content === text) return { committed: true };
  const base = expectedVersion || snapshot.version;
  if (snapshot.version !== base) return { committed: false, liveVersion: snapshot.version };

  const dir = historyDirectory(file);
  const id = Date.now() + '-' + randomUUID();
  const staged = path.join(dir, id + '.tmp');
  const displaced = path.join(dir, id + '.pending');
  await fsp.mkdir(dir, { recursive: true });
  try {
    await fsp.writeFile(staged, text, { encoding: 'utf8', flag: 'wx', flush: true });
    // Do not yield between the last check and the filesystem replacement.
    let liveVersion;
    try {
      liveVersion = version(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (liveVersion !== base) return { committed: false, liveVersion };
    replaceWithBackup(file, staged, displaced);
  } finally {
    await fsp.unlink(staged).catch(() => {});
  }

  // Never report an already committed save as "failed" merely because
  // snapshot maintenance failed. Leave the original available for recovery.
  try {
    const prior = await fsp.readFile(displaced, 'utf8');
    if (version(prior) !== base) {
      const recoveryPath = file.slice(0, -path.extname(file).length) + '.recovered-' + id + '.md';
      await fsp.copyFile(displaced, recoveryPath, fs.constants.COPYFILE_EXCL);
      return { committed: true, recoveryPath };
    }
    await fsp.rename(displaced, path.join(dir, id + '-' + base + '.bak'));
  } catch {
    return { committed: true, recoveryPath: displaced };
  }
  await pruneHistory(dir).catch(() => {});
  return { committed: true };
}

module.exports = { commit, readExisting, createExclusive, historyDirectory, HISTORY_LIMIT };
