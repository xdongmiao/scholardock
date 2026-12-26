'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { execFileSync } = require('child_process');
const { isLocalPdf } = require('./local-files');
const initSqlJs = require('sql.js/dist/sql-wasm-inline.js');

let sqlPromise = null;
function getSqlEngine() {
  if (!sqlPromise) {
    sqlPromise = initSqlJs();
  }
  return sqlPromise;
}

/**
 * Parse Zotero prefs.js on Windows/macOS/Linux to discover custom dataDir
 * and Linked Attachment Base Directory (e.g. Nutstore / OneDrive / ZotFile / Attanger).
 */
function detectZoteroPathsFromProfile(
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env
) {
  const candidates = [];
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    candidates.push(path.join(appData, 'Zotero', 'Zotero'));
  } else if (platform === 'darwin') {
    candidates.push(path.join(homeDir, 'Library', 'Application Support', 'Zotero'));
  } else {
    candidates.push(path.join(homeDir, '.zotero', 'zotero'));
  }

  let detectedDataDir = null;
  let detectedAttachmentBaseDir = null;

  for (const base of candidates) {
    const profilesDir = path.join(base, 'Profiles');
    const dirsToScan = [];
    if (fs.existsSync(profilesDir)) {
      try {
        for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            dirsToScan.push(path.join(profilesDir, entry.name));
          }
        }
      } catch (_) {}
    }
    const profilesIni = path.join(base, 'profiles.ini');
    if (fs.existsSync(profilesIni)) {
      try {
        const iniText = fs.readFileSync(profilesIni, 'utf8');
        const matches = iniText.matchAll(/^Path=(.+)$/gm);
        for (const m of matches) {
          const rel = m[1].trim();
          const full = path.isAbsolute(rel) ? rel : path.join(base, rel);
          if (!dirsToScan.includes(full)) dirsToScan.push(full);
        }
      } catch (_) {}
    }

    for (const profDir of dirsToScan) {
      const prefsPath = path.join(profDir, 'prefs.js');
      if (!fs.existsSync(prefsPath)) continue;
      try {
        const prefs = fs.readFileSync(prefsPath, 'utf8');
        const useDataDirMatch = prefs.match(
          /user_pref\("extensions\.zotero\.useDataDir",\s*(true|false)\);/
        );
        const dataDirMatch = prefs.match(/user_pref\("extensions\.zotero\.dataDir",\s*"([^"]+)"\);/);
        if ((!useDataDirMatch || useDataDirMatch[1] === 'true') && dataDirMatch) {
          const unescaped = dataDirMatch[1].replace(/\\\\/g, '\\');
          if (fs.existsSync(path.join(unescaped, 'zotero.sqlite'))) {
            detectedDataDir = unescaped;
          }
        }
        const baseAttMatch = prefs.match(
          /user_pref\("extensions\.zotero\.baseAttachmentPath",\s*"([^"]+)"\);/
        );
        if (baseAttMatch) {
          detectedAttachmentBaseDir = baseAttMatch[1].replace(/\\\\/g, '\\');
        }
      } catch (_) {}
    }
  }

  if (!detectedDataDir) {
    const defaultDir = path.join(homeDir, 'Zotero');
    if (fs.existsSync(path.join(defaultDir, 'zotero.sqlite'))) {
      detectedDataDir = defaultDir;
    }
  }

  return {
    dataDir: detectedDataDir || path.join(homeDir, 'Zotero'),
    attachmentBaseDir: detectedAttachmentBaseDir || '',
    foundDatabase: Boolean(
      detectedDataDir && fs.existsSync(path.join(detectedDataDir, 'zotero.sqlite'))
    ),
  };
}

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

/**
 * Resolve Zotero attachment path specifications:
 * 1) "storage:paper.pdf" -> <dataDir>/storage/<attachmentKey>/paper.pdf (with fallback scan for *.pdf)
 * 2) "attachments:SubDir/paper.pdf" -> <attachmentBaseDir>/SubDir/paper.pdf
 * 3) Absolute paths or file:// URLs
 */
function resolveZoteroAttachmentPath({ rawPath, attachmentKey, dataDir, attachmentBaseDir }) {
  if (!rawPath && !attachmentKey) return null;

  if (rawPath && rawPath.startsWith('storage:')) {
    const fileName = rawPath.slice('storage:'.length).replace(/^[/\\]+/, '');
    const keyDir = path.join(dataDir, 'storage', attachmentKey);
    const exact = path.join(keyDir, fileName);
    if (fileName && fs.existsSync(exact)) return exact;
    if (fs.existsSync(keyDir)) {
      try {
        const pdf = fs.readdirSync(keyDir).find((f) => f.toLowerCase().endsWith('.pdf'));
        if (pdf) return path.join(keyDir, pdf);
      } catch (_) {}
    }
    return exact;
  }

  if (rawPath && rawPath.startsWith('attachments:')) {
    const rel = rawPath.slice('attachments:'.length).replace(/^[/\\]+/, '');
    if (attachmentBaseDir) {
      const resolved = path.join(attachmentBaseDir, rel);
      if (fs.existsSync(resolved)) return resolved;
      const normRel = rel.split(/[/\\]+/).join(path.sep);
      return path.join(attachmentBaseDir, normRel);
    }
    return null;
  }

  if (rawPath && rawPath.startsWith('file://')) {
    try {
      const u = new URL(rawPath);
      if (u.host) return null;
      let p = decodeURIComponent(u.pathname);
      if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) {
        p = p.slice(1);
      }
      return p;
    } catch (_) {}
  }

  if (rawPath && path.isAbsolute(rawPath)) {
    return rawPath;
  }

  if (attachmentKey && dataDir) {
    const keyDir = path.join(dataDir, 'storage', attachmentKey);
    if (fs.existsSync(keyDir)) {
      try {
        const pdf = fs.readdirSync(keyDir).find((f) => f.toLowerCase().endsWith('.pdf'));
        if (pdf) return path.join(keyDir, pdf);
      } catch (_) {}
    }
  }

  return rawPath || null;
}

function queryRows(db, sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    return rows;
  } finally {
    stmt.free();
  }
}

function tableExists(db, name) {
  const rows = queryRows(db, "SELECT name FROM sqlite_master WHERE type='table' AND name = ?", [name]);
  return rows.length > 0;
}

function extractYear(dateStr) {
  if (!dateStr) return '';
  const m = String(dateStr).match(/\b(19|20)\d{2}\b/);
  return m ? m[0] : String(dateStr).slice(0, 4);
}

function classifyPdfAttachment({ title = '', rawPath = '', pdfPath = '' }) {
  const base = path.basename(pdfPath || rawPath || '', path.extname(pdfPath || rawPath || ''));
  const source = `${title} ${path.basename(pdfPath || rawPath || '')}`.trim();
  if (/chinese\s*translation|中译|中文|译版|译文|翻译|精译|(?:^|[\s_.-])zh(?:[-_]?cn|[-_]?hans)?(?:[\s_.-]|$)/i.test(source)) {
    return { variant: 'zh', label: '中译版' };
  }
  if (
    /^original(?:\s+pdf)?$|原版|英文原版|^full\s*text(?:\s+pdf)?$|^submitted\s+version$|^accepted\s+version$/i.test(String(title).trim()) ||
    /^original(?:\s+pdf)?$|原版|英文原版|^full\s*text(?:\s+pdf)?$|^submitted\s+version$|^accepted\s+version$/i.test(base)
  ) {
    return { variant: 'orig', label: '原版' };
  }
  const cleanTitle = String(title || '').replace(/\.pdf$|\s*PDF$/i, '').trim();
  return { variant: 'default', label: cleanTitle ? cleanTitle.slice(0, 16) : 'PDF' };
}

function classifyAndSortPdfAttachments(attachments) {
  const classified = attachments.map((att, index) => {
    const classifiedAtt = classifyPdfAttachment({
      title: att.title || '',
      rawPath: att.rawPath || '',
      pdfPath: att.pdfPath || '',
    });
    return {
      ...att,
      id: att.id || `att:${att.attachmentKey || index}`,
      title: att.title || path.basename(att.pdfPath || att.rawPath || '') || '',
      ...classifiedAtt,
      _order: index,
    };
  });
  if (classified.length >= 2 && classified.some((att) => att.variant === 'zh')) {
    if (!classified.some((att) => att.variant === 'orig')) {
      const original = classified.find((att) => att.variant === 'default');
      if (original) {
        original.variant = 'orig';
        original.label = '原版';
      }
    }
    for (const att of classified) {
      if (att.variant === 'default') {
        att.variant = 'extra';
        const cleanTitle = String(att.title || '').replace(/\.pdf$|\s*PDF$/i, '').trim();
        att.label = cleanTitle ? cleanTitle.slice(0, 16) : `附件 ${att._order + 1}`;
      }
    }
  }
  const rank = { orig: 0, default: 1, extra: 1, zh: 2 };
  return classified
    .sort((a, b) => (rank[a.variant] ?? 1) - (rank[b.variant] ?? 1) || a._order - b._order)
    .map(({ _order, ...att }) => att);
}

function cleanZoteroAnnotationHtml(value) {
  return String(value || '')
    .replace(/<\/?(?:strong|b)>/gi, '**')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;/gi, "'").replace(/&nbsp;/gi, ' ')
    .trim();
}

/**
 * Load collections & papers with resolved PDF attachments from local zotero.sqlite (+ zotero.sqlite-wal) via sql.js WASM.
 */
async function loadZoteroSqliteLibrary({ dataDir, attachmentBaseDir = '' }) {
  const sqlitePath = path.join(dataDir, 'zotero.sqlite');
  if (!fs.existsSync(sqlitePath)) {
    return {
      connected: false,
      source: 'none',
      dataDir,
      sqlitePath,
      walWarning: null,
      error: `未找到 Zotero 数据库: ${sqlitePath}`,
      collections: [],
      items: [],
      annotations: [],
    };
  }

  const SQL = await getSqlEngine();
  const snap = readConsistentSqliteSnapshot(sqlitePath);
  const db = new SQL.Database(new Uint8Array(snap.bytes));

  try {
    const hasDeletedCollections = tableExists(db, 'deletedCollections');
    const hasDeletedItems = tableExists(db, 'deletedItems');

    const colTableCols = tableExists(db, 'collections')
      ? queryRows(db, 'PRAGMA table_info(collections)').map((c) => c.name)
      : [];
    const hasColLibraryId = colTableCols.includes('libraryID');

    const itemTableCols = tableExists(db, 'items')
      ? queryRows(db, 'PRAGMA table_info(items)').map((c) => c.name)
      : [];
    const hasItemLibraryId = itemTableCols.includes('libraryID');

    // 1. Collections
    const collections = tableExists(db, 'collections')
      ? queryRows(
          db,
          `
          SELECT c.collectionID, c.collectionName, c.parentCollectionID, c.key,
                 ${hasColLibraryId ? 'COALESCE(c.libraryID, 1)' : '1'} AS libraryID
          FROM collections c
          ${hasDeletedCollections ? 'WHERE c.collectionID NOT IN (SELECT collectionID FROM deletedCollections)' : ''}
          ORDER BY c.collectionName COLLATE NOCASE ASC
          `
        ).map((c) => ({
          id: `col:${c.collectionID}`,
          collectionID: Number(c.collectionID),
          libraryID: Number(c.libraryID || 1),
          key: String(c.key || c.collectionID),
          name: String(c.collectionName || '未命名分类'),
          parentCollectionID: c.parentCollectionID != null ? Number(c.parentCollectionID) : null,
          parentId: c.parentCollectionID != null ? `col:${c.parentCollectionID}` : null,
        }))
      : [];

    // 2. Collection -> Item mapping
    const collectionItemMap = new Map();
    if (tableExists(db, 'collectionItems')) {
      for (const row of queryRows(db, 'SELECT collectionID, itemID FROM collectionItems')) {
        const itemID = Number(row.itemID);
        if (!collectionItemMap.has(itemID)) collectionItemMap.set(itemID, []);
        collectionItemMap.get(itemID).push(`col:${row.collectionID}`);
      }
    }

    // 3. Parent bibliographic items (scoped by libraryID + key)
    const delClause = hasDeletedItems ? 'AND i.itemID NOT IN (SELECT itemID FROM deletedItems)' : '';
    const parentItemsRaw = queryRows(
      db,
      `
      SELECT i.itemID, i.key, i.dateAdded, i.dateModified, it.typeName,
             ${hasItemLibraryId ? 'COALESCE(i.libraryID, 1)' : '1'} AS libraryID
      FROM items i
      JOIN itemTypes it ON i.itemTypeID = it.itemTypeID
      WHERE it.typeName NOT IN ('attachment', 'note', 'annotation')
      ${delClause}
      ORDER BY i.dateModified DESC
      `
    );

    // 4. Field values for items
    const fieldsByItem = new Map();
    if (tableExists(db, 'itemData') && tableExists(db, 'fields') && tableExists(db, 'itemDataValues')) {
      const fieldRows = queryRows(
        db,
        `
        SELECT id.itemID, f.fieldName, idv.value
        FROM itemData id
        JOIN fields f ON id.fieldID = f.fieldID
        JOIN itemDataValues idv ON id.valueID = idv.valueID
        WHERE f.fieldName IN ('title', 'date', 'publicationTitle', 'proceedingsTitle', 'bookTitle', 'repository', 'archiveID', 'university', 'institution', 'DOI', 'url', 'abstractNote')
        `
      );
      for (const r of fieldRows) {
        const itemID = Number(r.itemID);
        if (!fieldsByItem.has(itemID)) fieldsByItem.set(itemID, {});
        fieldsByItem.get(itemID)[r.fieldName] = String(r.value || '');
      }
    }

    // 5. Creators (Authors)
    const creatorsByItem = new Map();
    if (tableExists(db, 'itemCreators') && tableExists(db, 'creators')) {
      const creatorCols = queryRows(db, 'PRAGMA table_info(creators)').map((c) => c.name);
      let creatorRows = [];
      if (creatorCols.includes('lastName')) {
        creatorRows = queryRows(
          db,
          `
          SELECT ic.itemID, c.firstName, c.lastName
          FROM itemCreators ic
          JOIN creators c ON ic.creatorID = c.creatorID
          ORDER BY ic.itemID ASC, ic.orderIndex ASC
          `
        );
      } else if (tableExists(db, 'creatorData')) {
        creatorRows = queryRows(
          db,
          `
          SELECT ic.itemID, cd.firstName, cd.lastName
          FROM itemCreators ic
          JOIN creators c ON ic.creatorID = c.creatorID
          JOIN creatorData cd ON c.creatorDataID = cd.creatorDataID
          ORDER BY ic.itemID ASC, ic.orderIndex ASC
          `
        );
      }
      for (const r of creatorRows) {
        const itemID = Number(r.itemID);
        if (!creatorsByItem.has(itemID)) creatorsByItem.set(itemID, []);
        const full =
          [r.firstName, r.lastName].filter(Boolean).join(' ').trim() ||
          String(r.lastName || r.firstName || '');
        if (full) creatorsByItem.get(itemID).push(full);
      }
    }

    // 6. Tags
    const tagsByItem = new Map();
    if (tableExists(db, 'itemTags') && tableExists(db, 'tags')) {
      for (const r of queryRows(
        db,
        'SELECT it.itemID, t.name FROM itemTags it JOIN tags t ON it.tagID = t.tagID'
      )) {
        const itemID = Number(r.itemID);
        if (!tagsByItem.has(itemID)) tagsByItem.set(itemID, []);
        tagsByItem.get(itemID).push(String(r.name));
      }
    }

    // 7. PDF Attachments (both child attachments and standalone PDF attachments)
    const attachmentsByParent = new Map();
    const standaloneAttachments = [];
    if (tableExists(db, 'itemAttachments')) {
      const attRows = queryRows(
        db,
        `
        SELECT ia.itemID, ia.parentItemID, ia.linkMode, ia.contentType, ia.path,
               i.key AS attachmentKey, i.dateAdded, i.dateModified,
               ${hasItemLibraryId ? 'COALESCE(i.libraryID, 1)' : '1'} AS libraryID
        FROM itemAttachments ia
        JOIN items i ON ia.itemID = i.itemID
         WHERE (ia.contentType = 'application/pdf' OR LOWER(COALESCE(ia.path, '')) LIKE '%.pdf')
        ${delClause}
         ORDER BY ia.itemID ASC
        `
      );
      for (const att of attRows) {
        const pdfPath = resolveZoteroAttachmentPath({
          rawPath: att.path ? String(att.path) : '',
          attachmentKey: String(att.attachmentKey),
          dataDir,
          attachmentBaseDir,
        });
        const exists = isLocalPdf(pdfPath);
        const attObj = {
          attachmentID: Number(att.itemID),
          libraryID: Number(att.libraryID || 1),
          attachmentKey: String(att.attachmentKey),
          rawPath: att.path ? String(att.path) : '',
          pdfPath,
          exists,
          dateAdded: att.dateAdded,
          dateModified: att.dateModified,
          title: '',
        };
        if (att.parentItemID != null) {
          const pid = Number(att.parentItemID);
          if (!attachmentsByParent.has(pid)) attachmentsByParent.set(pid, []);
          attachmentsByParent.get(pid).push(attObj);
        } else {
          standaloneAttachments.push(attObj);
        }
      }
    }

    const items = [];
    for (const row of parentItemsRaw) {
      const itemID = Number(row.itemID);
      const libraryID = Number(row.libraryID || 1);
      const f = fieldsByItem.get(itemID) || {};
      const authors = creatorsByItem.get(itemID) || [];
      const atts = classifyAndSortPdfAttachments(
        (attachmentsByParent.get(itemID) || []).map((att) => ({
          ...att,
          title: (fieldsByItem.get(att.attachmentID) || {}).title || '',
        }))
      );
      const primaryPdf = atts[0] || null;
      const venue =
        f.publicationTitle ||
        f.proceedingsTitle ||
        f.bookTitle ||
        f.repository ||
        f.archiveID ||
        f.university ||
        f.institution ||
        '';

      items.push({
        id: `zotero:${libraryID}:${row.key}`,
        source: 'zotero',
        libraryID,
        itemID,
        key: String(row.key),
        itemType: String(row.typeName),
        title:
          f.title ||
          (primaryPdf && primaryPdf.pdfPath
            ? path.basename(primaryPdf.pdfPath, '.pdf')
            : `未命名文献 (${row.key})`),
        authors,
        year: extractYear(f.date),
        venue,
        doi: f.DOI || '',
        url: f.url || '',
        abstractNote: f.abstractNote || '',
        tags: tagsByItem.get(itemID) || [],
        collections: collectionItemMap.get(itemID) || [],
         pdfPath: primaryPdf && primaryPdf.exists
           ? primaryPdf.pdfPath
           : (atts.find((att) => att.exists)?.pdfPath || primaryPdf?.pdfPath || null),
         pdfExists: atts.some((att) => att.exists),
        attachments: atts,
        dateAdded: row.dateAdded || '',
        dateModified: row.dateModified || '',
      });
    }

    for (const att of standaloneAttachments) {
      const libraryID = Number(att.libraryID || 1);
      const f = fieldsByItem.get(att.attachmentID) || {};
      const baseTitle =
        f.title ||
        (att.pdfPath ? path.basename(att.pdfPath, '.pdf') : `独立 PDF (${att.attachmentKey})`);
      items.push({
        id: `zotero:${libraryID}:${att.attachmentKey}`,
        source: 'zotero',
        libraryID,
        itemID: att.attachmentID,
        key: att.attachmentKey,
        itemType: 'standalonePdf',
        title: baseTitle,
        authors: [],
        year: '',
        venue: 'Zotero 独立附件',
        doi: '',
        url: '',
        abstractNote: '',
        tags: tagsByItem.get(att.attachmentID) || [],
        collections: collectionItemMap.get(att.attachmentID) || [],
        pdfPath: att.pdfPath,
        pdfExists: att.exists,
        attachments: classifyAndSortPdfAttachments([{ ...att, title: f.title || '' }]),
        dateAdded: att.dateAdded || '',
        dateModified: att.dateModified || '',
      });
    }

    const annotations = [];
    if (tableExists(db, 'itemAnnotations')) {
      const deletedAnn = hasDeletedItems ? 'AND ia.itemID NOT IN (SELECT itemID FROM deletedItems)' : '';
      const deletedParent = hasDeletedItems ? 'AND ia.parentItemID NOT IN (SELECT itemID FROM deletedItems)' : '';
      const rows = queryRows(db, `
        SELECT ia.itemID, ia.parentItemID, ia.type, ia.text, ia.comment, ia.color,
               ia.pageLabel, ia.sortIndex, ia.position, i.key, i.libraryID,
               i.dateAdded, i.dateModified
        FROM itemAnnotations ia JOIN items i ON i.itemID = ia.itemID
        WHERE 1=1 ${deletedAnn} ${deletedParent}
        ORDER BY ia.sortIndex ASC, ia.itemID ASC
      `);
      const tagRows = tableExists(db, 'itemTags') && tableExists(db, 'tags')
        ? queryRows(db, 'SELECT it.itemID, t.name FROM itemTags it JOIN tags t ON it.tagID = t.tagID')
        : [];
      const tagsByAnnotation = new Map();
      for (const row of tagRows) {
        const id = Number(row.itemID);
        if (!tagsByAnnotation.has(id)) tagsByAnnotation.set(id, []);
        tagsByAnnotation.get(id).push(String(row.name || ''));
      }
      const attachmentMap = new Map();
      for (const paper of items) for (const att of paper.attachments || []) attachmentMap.set(Number(att.attachmentID), { paper, att });
      for (const row of rows) {
        const found = attachmentMap.get(Number(row.parentItemID));
        if (!found) continue;
        let position = {};
        try { position = row.position ? JSON.parse(row.position) : {}; } catch (_) {}
        const paper = found.paper;
        const att = found.att;
        annotations.push({
          id: row.key
            ? `zotero-ann:${Number(row.libraryID || 1)}:${String(row.key)}`
            : `zotero-ann:${Number(row.libraryID || 1)}:${Number(row.itemID)}`,
          zoteroKey: String(row.key || ''),
          legacyId: `zotero-ann:${Number(row.libraryID || 1)}:${Number(row.itemID)}`,
          source: 'zotero',
          canonicalPaperId: paper.id,
          paperId: (paper.attachments || []).indexOf(att) <= 0
            ? paper.id
            : `${paper.id}::att:${att.attachmentKey || (paper.attachments || []).indexOf(att)}`,
          paperTitle: paper.title,
          attachmentKey: att.attachmentKey,
          attachmentLabel: att.label,
          attachmentVariant: att.variant,
          page: Number.isInteger(position.pageIndex) ? position.pageIndex + 1 : (parseInt(row.pageLabel, 10) || 1),
          rects: Array.isArray(position.rects) ? position.rects : [],
          nextPageRects: Array.isArray(position.nextPageRects) ? position.nextPageRects : [],
          pageSegments: Array.isArray(position.pageSegments) ? position.pageSegments : [],
          type: row.type,
          text: String(row.text || ''),
          comment: cleanZoteroAnnotationHtml(row.comment),
          color: row.color || '#ffd400',
          tags: tagsByAnnotation.get(Number(row.itemID)) || [],
          promoted: false,
          createdAt: row.dateAdded || null,
          updatedAt: row.dateModified || null,
        });
      }
    }

    return {
      connected: true,
      source: 'sqlite',
      dataDir,
      sqlitePath,
      walWarning: snap.walWarning,
      walReplayedTransactions: snap.walReplayedTransactions,
      collections,
      items,
      annotations,
    };
  } finally {
    db.close();
  }
}

function fetchLocalZoteroJson(apiPath, timeoutMs = 1200) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port: 23119,
        path: apiPath,
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(raw));
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
  });
}

function probeZoteroLocalApi(timeoutMs = 450) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port: 23119,
        path: '/api/users/0/items/top?limit=1',
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve({
          running: res.statusCode >= 200 && res.statusCode < 500,
          localApiEnabled: res.statusCode === 200,
          statusCode: res.statusCode,
        });
      }
    );
    req.on('error', () => resolve({ running: false, localApiEnabled: false }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ running: false, localApiEnabled: false });
    });
  });
}

/**
 * Fallback Local API overlay used ONLY when WAL replay emitted a `walWarning`
 * (for example if OS permissions prevented reading `zotero.sqlite-wal`).
 */
async function overlayRecentItemsFromLocalApi(
  sqliteLib,
  { dataDir, attachmentBaseDir = '', profileDataDir = null, fetchJson = fetchLocalZoteroJson }
) {
  if (!sqliteLib || !sqliteLib.walWarning || !dataDir) {
    return sqliteLib;
  }
  const activeProfileDir = profileDataDir || detectZoteroPathsFromProfile().dataDir || '';
  if (
    !activeProfileDir ||
    path.resolve(dataDir).toLowerCase() !== path.resolve(activeProfileDir).toLowerCase()
  ) {
    // Never overlay items from the running Zotero Local API onto a different custom Zotero directory
    return sqliteLib;
  }
  try {
    const recentTop = await fetchJson(
      '/api/users/0/items/top?limit=25&sort=dateModified&direction=desc',
      1000
    );
    if (!Array.isArray(recentTop)) return sqliteLib;

    const colKeyToId = new Map();
    for (const c of sqliteLib.collections || []) {
      if (c.key) {
        colKeyToId.set(`${c.libraryID || 1}:${c.key}`, c.id);
        if ((c.libraryID || 1) === 1) colKeyToId.set(c.key, c.id);
      }
    }

    const itemsById = new Map((sqliteLib.items || []).map((x) => [x.id, x]));
    const annotationsById = new Map((sqliteLib.annotations || []).map((x) => [x.id, x]));
    function mergeItem(itemId, item) {
      const previous = itemsById.get(itemId);
      if (previous) {
        if (!item.pdfExists && previous.pdfPath && previous.pdfExists) {
          item.pdfPath = previous.pdfPath;
          item.pdfExists = previous.pdfExists;
          if (previous.attachments?.length) item.attachments = previous.attachments;
        }
        if (!item.tags.length) item.tags = previous.tags || [];
        if (!item.collections.length) item.collections = previous.collections || [];
        if (!item.attachments?.length && previous.attachments) item.attachments = previous.attachments;
      }
      itemsById.set(itemId, { ...previous, ...item });
    }
    let mutated = false;

    function findAttachmentByKey(parentKey) {
      const key = String(parentKey || '');
      let fallback = null;
      for (const paper of itemsById.values()) {
        for (const att of paper.attachments || []) {
          if (String(att.attachmentKey || '') !== key) continue;
          if (Number(paper.libraryID || 1) === 1) return { paper, att };
          fallback ||= { paper, att };
        }
      }
      return fallback;
    }

    function parseApiAnnotation(entry) {
      const d = (entry && entry.data) || {};
      if (d.itemType !== 'annotation' || !d.key || !d.parentItem) return null;
      const found = findAttachmentByKey(d.parentItem);
      if (!found) return null;
      let position = {};
      try {
        position = d.annotationPosition && typeof d.annotationPosition === 'string'
          ? JSON.parse(d.annotationPosition)
          : (d.annotationPosition || {});
      } catch (_) {}
      const paper = found.paper;
      const att = found.att;
      const index = (paper.attachments || []).indexOf(att);
      const libraryID = Number(paper.libraryID || 1);
      const legacyId = d.itemID ? `zotero-ann:${libraryID}:${Number(d.itemID)}` : '';
      return {
        id: `zotero-ann:${libraryID}:${String(d.key)}`,
        zoteroKey: String(d.key),
        legacyId,
        source: 'zotero',
        canonicalPaperId: paper.id,
        paperId: index <= 0 ? paper.id : `${paper.id}::att:${att.attachmentKey || index}`,
        paperTitle: paper.title,
        attachmentKey: att.attachmentKey,
        attachmentLabel: att.label,
        attachmentVariant: att.variant,
        page: Number.isInteger(position.pageIndex)
          ? position.pageIndex + 1
          : (parseInt(d.annotationPageLabel, 10) || 1),
        rects: Array.isArray(position.rects) ? position.rects : [],
        nextPageRects: Array.isArray(position.nextPageRects) ? position.nextPageRects : [],
        pageSegments: Array.isArray(position.pageSegments) ? position.pageSegments : [],
        type: d.annotationType || d.type || 'highlight',
        text: String(d.annotationText || d.text || ''),
        comment: cleanZoteroAnnotationHtml(d.annotationComment || d.comment),
        color: d.annotationColor || d.color || '#ffd400',
        tags: Array.isArray(d.tags) ? d.tags.map((tag) => String(tag.tag || tag)).filter(Boolean) : [],
        promoted: false,
        createdAt: d.dateAdded || null,
        updatedAt: d.dateModified || null,
      };
    }

    for (const entry of recentTop) {
      const d = (entry && entry.data) || {};
      if (!d.key || ['note', 'annotation'].includes(d.itemType)) continue;
      // This endpoint is /users/0, whose personal library is SQLite library 1.
      const libraryID = 1;
      const itemId = `zotero:${libraryID}:${d.key}`;

      if (d.itemType === 'attachment') {
        if (d.contentType === 'application/pdf' || /\.pdf$/i.test(d.path || d.filename || '')) {
          const pdfPath = resolveZoteroAttachmentPath({
            rawPath: d.path || (d.filename ? `storage:${d.filename}` : ''),
            attachmentKey: d.key,
            dataDir,
            attachmentBaseDir,
          });
          const exists = isLocalPdf(pdfPath);
          mergeItem(itemId, {
            id: itemId,
            source: 'zotero',
            libraryID,
            key: String(d.key),
            itemType: 'standalonePdf',
            title: d.title || (pdfPath ? path.basename(pdfPath, '.pdf') : `独立 PDF (${d.key})`),
            authors: [],
            year: '',
            venue: 'Zotero 独立附件',
            doi: '',
            url: '',
            abstractNote: '',
            tags: (d.tags || []).map((t) => t.tag).filter(Boolean),
            collections: (d.collections || [])
              .map((ck) => colKeyToId.get(`${libraryID}:${ck}`) || colKeyToId.get(ck))
              .filter(Boolean),
            pdfPath,
            pdfExists: exists,
            attachments: classifyAndSortPdfAttachments([{
              attachmentID: Number(d.itemID || 0),
              attachmentKey: String(d.key),
              rawPath: d.path || (d.filename ? `storage:${d.filename}` : ''),
              pdfPath,
              exists,
              title: d.title || '',
            }]),
            dateAdded: d.dateAdded || '',
            dateModified: d.dateModified || '',
          });
          mutated = true;
        }
        continue;
      }

      let attachments = [];
      try {
        const children = await fetchJson(`/api/users/0/items/${d.key}/children`, 1000);
        if (Array.isArray(children)) {
          for (const ch of children) {
            const cd = (ch && ch.data) || {};
            if (
              cd.itemType === 'attachment' &&
              (cd.contentType === 'application/pdf' || /\.pdf$/i.test(cd.path || cd.filename || ''))
            ) {
              const resolved = resolveZoteroAttachmentPath({
                rawPath: cd.path || (cd.filename ? `storage:${cd.filename}` : ''),
                attachmentKey: cd.key,
                dataDir,
                attachmentBaseDir,
              });
              attachments.push({
                attachmentID: Number(cd.itemID || 0),
                attachmentKey: String(cd.key),
                rawPath: cd.path || (cd.filename ? `storage:${cd.filename}` : ''),
                pdfPath: resolved,
                exists: isLocalPdf(resolved),
                title: cd.title || '',
              });
            }
          }
        }
      } catch (_) {}

      const authors = (d.creators || [])
        .map((cr) => [cr.firstName, cr.lastName].filter(Boolean).join(' ').trim() || cr.name || '')
        .filter(Boolean);

      attachments = classifyAndSortPdfAttachments(attachments);
      const primaryPdf = attachments[0] || null;
      mergeItem(itemId, {
        id: itemId,
        source: 'zotero',
        libraryID,
        key: String(d.key),
        itemType: String(d.itemType || 'journalArticle'),
        title: d.title || `未命名文献 (${d.key})`,
        authors,
        year: extractYear(d.date),
        venue: d.publicationTitle || d.proceedingsTitle || d.bookTitle || '',
        doi: d.DOI || '',
        url: d.url || '',
        abstractNote: d.abstractNote || '',
        tags: (d.tags || []).map((t) => t.tag).filter(Boolean),
        collections: (d.collections || [])
          .map((ck) => colKeyToId.get(`${libraryID}:${ck}`) || colKeyToId.get(ck))
          .filter(Boolean),
         pdfPath: primaryPdf && primaryPdf.exists
           ? primaryPdf.pdfPath
           : (attachments.find((att) => att.exists)?.pdfPath || primaryPdf?.pdfPath || null),
         pdfExists: attachments.some((att) => att.exists),
        attachments,
        dateAdded: d.dateAdded || '',
        dateModified: d.dateModified || '',
      });
      mutated = true;
    }

    try {
      const recentAnnotations = await fetchJson(
        '/api/users/0/items?itemType=annotation&limit=50&sort=dateModified&direction=desc',
        1000
      );
      if (Array.isArray(recentAnnotations)) {
        for (const entry of recentAnnotations) {
          const annotation = parseApiAnnotation(entry);
          if (!annotation) continue;
          const previousEntry = [...annotationsById.entries()].find(([id, item]) =>
            id === annotation.id || id === annotation.legacyId || item.legacyId === annotation.legacyId ||
            item.zoteroKey === annotation.zoteroKey
          );
          const previous = previousEntry ? previousEntry[1] : null;
          annotationsById.set(annotation.id, { ...previous, ...annotation });
          if (previousEntry && previousEntry[0] !== annotation.id) annotationsById.delete(previousEntry[0]);
          mutated = true;
        }
      }
    } catch (_) {}

    if (mutated) {
      return {
        ...sqliteLib,
        items: [...itemsById.values()],
        annotations: [...annotationsById.values()],
      };
    }
  } catch (_) {}
  return sqliteLib;
}

module.exports = {
  detectZoteroPathsFromProfile,
  resolveZoteroAttachmentPath,
  classifyPdfAttachment,
  classifyAndSortPdfAttachments,
  mergeSqliteWalSnapshot,
  readConsistentSqliteSnapshot,
  loadZoteroSqliteLibrary,
  overlayRecentItemsFromLocalApi,
  probeZoteroLocalApi,
};
