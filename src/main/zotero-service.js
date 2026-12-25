'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { execFileSync } = require('child_process');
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
function detectZoteroPathsFromProfile(platform = process.platform, homeDir = os.homedir(), env = process.env) {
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
    // Also check profiles.ini relative paths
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
        const useDataDirMatch = prefs.match(/user_pref\("extensions\.zotero\.useDataDir",\s*(true|false)\);/);
        const dataDirMatch = prefs.match(/user_pref\("extensions\.zotero\.dataDir",\s*"([^"]+)"\);/);
        if ((!useDataDirMatch || useDataDirMatch[1] === 'true') && dataDirMatch) {
          const unescaped = dataDirMatch[1].replace(/\\\\/g, '\\');
          if (fs.existsSync(path.join(unescaped, 'zotero.sqlite'))) {
            detectedDataDir = unescaped;
          }
        }
        const baseAttMatch = prefs.match(/user_pref\("extensions\.zotero\.baseAttachmentPath",\s*"([^"]+)"\);/);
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
    foundDatabase: Boolean(detectedDataDir && fs.existsSync(path.join(detectedDataDir, 'zotero.sqlite'))),
  };
}

/**
 * Safely read zotero.sqlite bytes even if Zotero desktop currently holds a lock on Windows.
 */
function readSqliteBytesSafely(sqlitePath) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return fs.readFileSync(sqlitePath);
    } catch (err) {
      lastErr = err;
    }
  }
  // Windows fallback using FileShare.ReadWrite via PowerShell if direct read hit a transient lock
  if (process.platform === 'win32') {
    const tmpFile = path.join(os.tmpdir(), `scholardock-zotero-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`);
    try {
      const psScript = `
        $src = [System.IO.File]::Open($args[0], [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete)
        try {
          $dst = [System.IO.File]::Create($args[1])
          try { $src.CopyTo($dst) } finally { $dst.Dispose() }
        } finally { $src.Dispose() }
      `;
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript, sqlitePath, tmpFile], {
        windowsHide: true,
        timeout: 15000,
      });
      const buf = fs.readFileSync(tmpFile);
      fs.unlinkSync(tmpFile);
      return buf;
    } catch (psErr) {
      try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (_) {}
      throw lastErr || psErr;
    }
  }
  throw lastErr;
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
      // Normalize slashes across OS separators
      const normRel = rel.split(/[/\\]+/).join(path.sep);
      return path.join(attachmentBaseDir, normRel);
    }
    return null;
  }

  if (rawPath && rawPath.startsWith('file://')) {
    try {
      const u = new URL(rawPath);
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

  // Fallback: check storage/<attachmentKey>/*.pdf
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

/**
 * Load collections & papers with resolved PDF attachments from local zotero.sqlite via sql.js WASM.
 */
async function loadZoteroSqliteLibrary({ dataDir, attachmentBaseDir = '' }) {
  const sqlitePath = path.join(dataDir, 'zotero.sqlite');
  if (!fs.existsSync(sqlitePath)) {
    return {
      connected: false,
      source: 'none',
      dataDir,
      sqlitePath,
      error: `未找到 Zotero 数据库: ${sqlitePath}`,
      collections: [],
      items: [],
    };
  }

  const SQL = await getSqlEngine();
  const bytes = readSqliteBytesSafely(sqlitePath);
  const db = new SQL.Database(new Uint8Array(bytes));

  try {
    const hasDeletedCollections = tableExists(db, 'deletedCollections');
    const hasDeletedItems = tableExists(db, 'deletedItems');

    // 1. Collections
    const colSql = `
      SELECT c.collectionID, c.collectionName, c.parentCollectionID, c.key
      FROM collections c
      ${hasDeletedCollections ? 'WHERE c.collectionID NOT IN (SELECT collectionID FROM deletedCollections)' : ''}
      ORDER BY c.collectionName COLLATE NOCASE ASC
    `;
    const collections = queryRows(db, colSql).map((c) => ({
      id: `col:${c.collectionID}`,
      collectionID: Number(c.collectionID),
      key: String(c.key || c.collectionID),
      name: String(c.collectionName || '未命名分类'),
      parentCollectionID: c.parentCollectionID != null ? Number(c.parentCollectionID) : null,
      parentId: c.parentCollectionID != null ? `col:${c.parentCollectionID}` : null,
    }));

    // 2. Collection -> Item mapping
    const collectionItemMap = new Map();
    if (tableExists(db, 'collectionItems')) {
      for (const row of queryRows(db, 'SELECT collectionID, itemID FROM collectionItems')) {
        const itemID = Number(row.itemID);
        if (!collectionItemMap.has(itemID)) collectionItemMap.set(itemID, []);
        collectionItemMap.get(itemID).push(`col:${row.collectionID}`);
      }
    }

    // 3. Parent bibliographic items
    const delClause = hasDeletedItems ? 'AND i.itemID NOT IN (SELECT itemID FROM deletedItems)' : '';
    const parentItemsRaw = queryRows(
      db,
      `
      SELECT i.itemID, i.key, i.dateAdded, i.dateModified, it.typeName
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
        WHERE f.fieldName IN ('title', 'date', 'publicationTitle', 'proceedingsTitle', 'bookTitle', 'DOI', 'url', 'abstractNote')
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
        const full = [r.firstName, r.lastName].filter(Boolean).join(' ').trim() || String(r.lastName || r.firstName || '');
        if (full) creatorsByItem.get(itemID).push(full);
      }
    }

    // 6. Tags
    const tagsByItem = new Map();
    if (tableExists(db, 'itemTags') && tableExists(db, 'tags')) {
      for (const r of queryRows(db, 'SELECT it.itemID, t.name FROM itemTags it JOIN tags t ON it.tagID = t.tagID')) {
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
               i.key AS attachmentKey, i.dateAdded, i.dateModified
        FROM itemAttachments ia
        JOIN items i ON ia.itemID = i.itemID
        WHERE (ia.contentType = 'application/pdf' OR LOWER(COALESCE(ia.path, '')) LIKE '%.pdf')
        ${delClause}
        `
      );
      for (const att of attRows) {
        const pdfPath = resolveZoteroAttachmentPath({
          rawPath: att.path ? String(att.path) : '',
          attachmentKey: String(att.attachmentKey),
          dataDir,
          attachmentBaseDir,
        });
        const exists = Boolean(pdfPath && fs.existsSync(pdfPath));
        const attObj = {
          attachmentID: Number(att.itemID),
          attachmentKey: String(att.attachmentKey),
          rawPath: att.path ? String(att.path) : '',
          pdfPath,
          exists,
          dateAdded: att.dateAdded,
          dateModified: att.dateModified,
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
      const f = fieldsByItem.get(itemID) || {};
      const authors = creatorsByItem.get(itemID) || [];
      const atts = attachmentsByParent.get(itemID) || [];
      // Prefer existing PDF first
      atts.sort((a, b) => Number(b.exists) - Number(a.exists));
      const primaryPdf = atts[0] || null;
      const venue = f.publicationTitle || f.proceedingsTitle || f.bookTitle || '';

      items.push({
        id: `zotero:${row.key}`,
        source: 'zotero',
        itemID,
        key: String(row.key),
        itemType: String(row.typeName),
        title: f.title || (primaryPdf && primaryPdf.pdfPath ? path.basename(primaryPdf.pdfPath, '.pdf') : `未命名文献 (${row.key})`),
        authors,
        year: extractYear(f.date),
        venue,
        doi: f.DOI || '',
        url: f.url || '',
        abstractNote: f.abstractNote || '',
        tags: tagsByItem.get(itemID) || [],
        collections: collectionItemMap.get(itemID) || [],
        pdfPath: primaryPdf ? primaryPdf.pdfPath : null,
        pdfExists: primaryPdf ? primaryPdf.exists : false,
        attachments: atts,
        dateAdded: row.dateAdded || '',
        dateModified: row.dateModified || '',
      });
    }

    // Include standalone PDF attachments (dragged straight into Zotero without parent metadata)
    for (const att of standaloneAttachments) {
      const f = fieldsByItem.get(att.attachmentID) || {};
      const baseTitle = f.title || (att.pdfPath ? path.basename(att.pdfPath, '.pdf') : `独立 PDF (${att.attachmentKey})`);
      items.push({
        id: `zotero:${att.attachmentKey}`,
        source: 'zotero',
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
        attachments: [att],
        dateAdded: att.dateAdded || '',
        dateModified: att.dateModified || '',
      });
    }

    return {
      connected: true,
      source: 'sqlite',
      dataDir,
      sqlitePath,
      collections,
      items,
    };
  } finally {
    db.close();
  }
}

/**
 * Optional probe of Zotero 7+ local HTTP server and live WAL overlay for newly added items
 * not yet checkpointed from zotero.sqlite-wal into zotero.sqlite.
 */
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

function probeZoteroLocalApi(timeoutMs = 800) {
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
 * Overlay recent items from Zotero 7+ Local HTTP API so papers added seconds ago
 * (still in zotero.sqlite-wal before SQLite checkpoint) show up immediately.
 */
async function overlayRecentItemsFromLocalApi(sqliteLib, { dataDir, attachmentBaseDir = '' }) {
  try {
    const recentTop = await fetchLocalZoteroJson(
      '/api/users/0/items/top?limit=25&sort=dateAdded&direction=desc',
      1200
    );
    if (!Array.isArray(recentTop) || recentTop.length === 0) return sqliteLib;

    const colKeyToId = new Map();
    for (const c of sqliteLib.collections || []) {
      if (c.key) colKeyToId.set(c.key, c.id);
    }

    const existingKeys = new Set((sqliteLib.items || []).map((x) => x.key));
    const addedItems = [];

    for (const entry of recentTop) {
      const d = (entry && entry.data) || {};
      if (!d.key || existingKeys.has(d.key)) continue;
      if (['attachment', 'note', 'annotation'].includes(d.itemType)) continue;

      let primaryPdfPath = null;
      let pdfExists = false;
      try {
        const children = await fetchLocalZoteroJson(`/api/users/0/items/${d.key}/children`, 1000);
        if (Array.isArray(children)) {
          for (const ch of children) {
            const cd = (ch && ch.data) || {};
            if (cd.itemType === 'attachment' && (cd.contentType === 'application/pdf' || /\.pdf$/i.test(cd.path || cd.filename || ''))) {
              const resolved = resolveZoteroAttachmentPath({
                rawPath: cd.path || (cd.filename ? `storage:${cd.filename}` : ''),
                attachmentKey: cd.key,
                dataDir,
                attachmentBaseDir,
              });
              if (resolved && fs.existsSync(resolved)) {
                primaryPdfPath = resolved;
                pdfExists = true;
                break;
              } else if (!primaryPdfPath && resolved) {
                primaryPdfPath = resolved;
              }
            }
          }
        }
      } catch (_) {}

      const authors = (d.creators || [])
        .map((cr) => [cr.firstName, cr.lastName].filter(Boolean).join(' ').trim() || cr.name || '')
        .filter(Boolean);

      addedItems.push({
        id: `zotero:${d.key}`,
        source: 'zotero',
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
        collections: (d.collections || []).map((ck) => colKeyToId.get(ck)).filter(Boolean),
        pdfPath: primaryPdfPath,
        pdfExists,
        attachments: [],
        dateAdded: d.dateAdded || '',
        dateModified: d.dateModified || '',
      });
    }

    if (addedItems.length > 0) {
      return {
        ...sqliteLib,
        items: [...addedItems, ...sqliteLib.items],
      };
    }
  } catch (_) {}
  return sqliteLib;
}

module.exports = {
  detectZoteroPathsFromProfile,
  resolveZoteroAttachmentPath,
  loadZoteroSqliteLibrary,
  overlayRecentItemsFromLocalApi,
  probeZoteroLocalApi,
};
