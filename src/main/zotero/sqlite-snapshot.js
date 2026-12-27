'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

/**
 * Safely read an arbitrary SQLite/WAL file even if Zotero desktop currently holds a lock on Windows.
 */
function readFileBytesWithShareFallback(targetPath) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return fs.readFileSync(targetPath);
    } catch (err) {
      lastErr = err;
    }
  }
  if (process.platform === 'win32') {
    const tmpFile = path.join(
      os.tmpdir(),
      `scholardock-zotero-${Date.now()}-${Math.random().toString(16).slice(2)}.bin`
    );
    try {
      const psScript = `
        $src = [System.IO.File]::Open($args[0], [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete)
        try {
          $dst = [System.IO.File]::Create($args[1])
          try { $src.CopyTo($dst) } finally { $dst.Dispose() }
        } finally { $src.Dispose() }
      `;
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript, targetPath, tmpFile],
        {
          windowsHide: true,
          timeout: 15000,
        }
      );
      const buf = fs.readFileSync(tmpFile);
      fs.unlinkSync(tmpFile);
      return buf;
    } catch (psErr) {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch (_) {}
      throw lastErr || psErr;
    }
  }
  throw lastErr;
}

/**
 * Compute SQLite WAL cumulative rolling checksum across an 8-byte-aligned slice.
 * Magic 0x377f0682 uses little-endian 32-bit words; 0x377f0683 uses big-endian 32-bit words.
 */
function walChecksumSlice(buf, start, end, s0, s1, littleEndian) {
  for (let offset = start; offset < end; offset += 8) {
    const x0 = littleEndian ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
    const x1 = littleEndian ? buf.readUInt32LE(offset + 4) : buf.readUInt32BE(offset + 4);
    s0 = (s0 + x0 + s1) >>> 0;
    s1 = (s1 + x1 + s0) >>> 0;
  }
  return [s0, s1];
}

function downgradeWalHeaderBytes(buf) {
  if (!buf) return buf;
  const copy = Buffer.from(buf);
  if (copy.length >= 100 && copy.subarray(0, 15).toString('ascii') === 'SQLite format 3') {
    copy[18] = 1;
    copy[19] = 1;
  }
  return copy;
}

/**
 * Replay committed SQLite WAL frames (`zotero.sqlite-wal`) onto an in-memory snapshot of `zotero.sqlite`
 * so `sql.js` sees 100% of uncheckpointed inserts, updates, attachments, and deletions cleanly.
 */
function mergeSqliteWalSnapshot(dbBuf, walBuf) {
  if (!walBuf || walBuf.length === 0) {
    return { snapshot: downgradeWalHeaderBytes(dbBuf), committedTransactions: 0, walWarning: null };
  }

  if (walBuf.length < 32) {
    return {
      snapshot: downgradeWalHeaderBytes(dbBuf),
      committedTransactions: 0,
      walWarning:
        '检测到 Zotero WAL 日志头不完整，当前显示最近一次检查点快照，部分最新变更可能暂未同步。',
    };
  }

  const magic = walBuf.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) {
    return {
      snapshot: downgradeWalHeaderBytes(dbBuf),
      committedTransactions: 0,
      walWarning: `检测到未知的 Zotero WAL 日志格式 (0x${magic.toString(16)})，当前回退至检查点快照。`,
    };
  }

  const littleEndian = magic === 0x377f0682;
  const pageSize = walBuf.readUInt32BE(8);
  if (!pageSize || pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
    return {
      snapshot: downgradeWalHeaderBytes(dbBuf),
      committedTransactions: 0,
      walWarning: `检测到异常的 Zotero WAL 页大小 (${pageSize})，当前回退至检查点快照。`,
    };
  }

  const salt1 = walBuf.readUInt32BE(16);
  const salt2 = walBuf.readUInt32BE(20);
  const hSum1 = walBuf.readUInt32BE(24);
  const hSum2 = walBuf.readUInt32BE(28);
  const [calcH1, calcH2] = walChecksumSlice(walBuf, 0, 24, 0, 0, littleEndian);

  if (calcH1 !== hSum1 || calcH2 !== hSum2) {
    return {
      snapshot: downgradeWalHeaderBytes(dbBuf),
      committedTransactions: 0,
      walWarning:
        '检测到 Zotero WAL 日志头校验和不匹配，当前回退至检查点快照，最新修改将在 Zotero 检查点后可见。',
    };
  }

  const frameSize = 24 + pageSize;
  let s0 = hSum1;
  let s1 = hSum2;
  const committedPages = new Map();
  let pendingTxFrames = [];
  let committedDbSizePages = 0;
  let committedTransactions = 0;

  for (let offset = 32; offset + frameSize <= walBuf.length; offset += frameSize) {
    const pgno = walBuf.readUInt32BE(offset);
    const dbSizeAfterCommit = walBuf.readUInt32BE(offset + 4);
    const fSalt1 = walBuf.readUInt32BE(offset + 8);
    const fSalt2 = walBuf.readUInt32BE(offset + 12);
    const fSum1 = walBuf.readUInt32BE(offset + 16);
    const fSum2 = walBuf.readUInt32BE(offset + 20);

    // Frame from an older checkpoint generation or torn tail marks end of active WAL stream
    if (fSalt1 !== salt1 || fSalt2 !== salt2 || pgno === 0) {
      break;
    }

    let [n0, n1] = walChecksumSlice(walBuf, offset, offset + 8, s0, s1, littleEndian);
    [n0, n1] = walChecksumSlice(walBuf, offset + 24, offset + frameSize, n0, n1, littleEndian);
    if (n0 !== fSum1 || n1 !== fSum2) {
      break;
    }

    s0 = n0;
    s1 = n1;
    pendingTxFrames.push({
      pgno,
      pageBytes: walBuf.subarray(offset + 24, offset + frameSize),
    });

    if (dbSizeAfterCommit > 0) {
      for (const frame of pendingTxFrames) {
        committedPages.set(frame.pgno, frame.pageBytes);
      }
      committedDbSizePages = dbSizeAfterCommit;
      committedTransactions += 1;
      pendingTxFrames = [];
    }
  }

  if (committedTransactions === 0 || committedDbSizePages === 0) {
    // Valid WAL header with zero committed transactions (e.g. immediately after checkpoint reset)
    const cleanCopy = Buffer.from(dbBuf);
    if (cleanCopy.length >= 100 && cleanCopy.subarray(0, 15).toString('ascii') === 'SQLite format 3') {
      cleanCopy[18] = 1;
      cleanCopy[19] = 1;
    }
    return { snapshot: cleanCopy, committedTransactions: 0, walWarning: null };
  }

  const targetByteLength = committedDbSizePages * pageSize;
  const merged = Buffer.alloc(targetByteLength);
  if (dbBuf.length > 0) {
    dbBuf.copy(merged, 0, 0, Math.min(dbBuf.length, targetByteLength));
  }

  for (const [pgno, pageBytes] of committedPages.entries()) {
    if (pgno >= 1 && pgno <= committedDbSizePages) {
      pageBytes.copy(merged, (pgno - 1) * pageSize);
    }
  }

  if (merged.length >= 100 && merged.subarray(0, 15).toString('ascii') === 'SQLite format 3') {
    // Downgrade format read/write byte on in-memory snapshot so sql.js opens without SHM VFS
    merged[18] = 1;
    merged[19] = 1;
    merged.writeUInt32BE(committedDbSizePages, 28);
  }

  return {
    snapshot: merged,
    committedTransactions,
    walWarning: null,
  };
}

/**
 * Read a consistent read-only snapshot of `zotero.sqlite` + `zotero.sqlite-wal`.
 * Retries once if a concurrent Zotero checkpoint alters the main database file mid-read.
 */
function readConsistentSqliteSnapshot(sqlitePath) {
  const walPath = `${sqlitePath}-wal`;
  let walWarning = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    let statBefore = null;
    try {
      statBefore = fs.statSync(sqlitePath);
    } catch (_) {}

    const dbBuf = readFileBytesWithShareFallback(sqlitePath);
    if (!fs.existsSync(walPath)) {
      const copy = Buffer.from(dbBuf);
      if (copy.length >= 100 && copy.subarray(0, 15).toString('ascii') === 'SQLite format 3') {
        copy[18] = 1;
        copy[19] = 1;
      }
      return { bytes: copy, walWarning: null, walReplayedTransactions: 0 };
    }

    let walBuf = null;
    try {
      walBuf = readFileBytesWithShareFallback(walPath);
    } catch (err) {
      walWarning = `无法读取 Zotero WAL 实时日志 (${err.message || err})，当前仅显示最近一次检查点数据。`;
      return { bytes: downgradeWalHeaderBytes(dbBuf), walWarning, walReplayedTransactions: 0 };
    }

    let statAfter = null;
    try {
      statAfter = fs.statSync(sqlitePath);
    } catch (_) {}

    if (
      attempt === 0 &&
      statBefore &&
      statAfter &&
      (statBefore.size !== statAfter.size || statBefore.mtimeMs !== statAfter.mtimeMs)
    ) {
      // Main DB was checkpointed mid-read; retry once for a consistent pair
      continue;
    }

    const merged = mergeSqliteWalSnapshot(dbBuf, walBuf);
    return {
      bytes: merged.snapshot,
      walWarning: merged.walWarning,
      walReplayedTransactions: merged.committedTransactions,
    };
  }

  const fallbackBuf = readFileBytesWithShareFallback(sqlitePath);
  return {
    bytes: downgradeWalHeaderBytes(fallbackBuf),
    walWarning: 'Zotero 正在高频写入检查点，当前使用主库快照。',
    walReplayedTransactions: 0,
  };
}

module.exports = { readConsistentSqliteSnapshot, mergeSqliteWalSnapshot };
