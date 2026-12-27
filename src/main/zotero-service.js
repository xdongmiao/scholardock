'use strict';

const fs = require('fs');
const path = require('path');
const { readConsistentSqliteSnapshot, mergeSqliteWalSnapshot } = require('./zotero/sqlite-snapshot');
const {
  detectZoteroPathsFromProfile,
  resolveZoteroAttachmentPath,
  extractYear,
  classifyPdfAttachment,
  classifyAndSortPdfAttachments,
  cleanZoteroAnnotationHtml,
} = require('./zotero/metadata');
const { overlayRecentItemsFromLocalApi, probeZoteroLocalApi } = require('./zotero/local-api');
const { isLocalPdf } = require('./local-files');
const initSqlJs = require('sql.js/dist/sql-wasm-inline.js');

let sqlPromise = null;
function getSqlEngine() {
  if (!sqlPromise) {
    sqlPromise = initSqlJs();
  }
  return sqlPromise;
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
        pdfPath:
          primaryPdf && primaryPdf.exists
            ? primaryPdf.pdfPath
            : atts.find((att) => att.exists)?.pdfPath || primaryPdf?.pdfPath || null,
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
      const deletedParent = hasDeletedItems
        ? 'AND ia.parentItemID NOT IN (SELECT itemID FROM deletedItems)'
        : '';
      const rows = queryRows(
        db,
        `
        SELECT ia.itemID, ia.parentItemID, ia.type, ia.text, ia.comment, ia.color,
               ia.pageLabel, ia.sortIndex, ia.position, i.key, i.libraryID,
               i.dateAdded, i.dateModified
        FROM itemAnnotations ia JOIN items i ON i.itemID = ia.itemID
        WHERE 1=1 ${deletedAnn} ${deletedParent}
        ORDER BY ia.sortIndex ASC, ia.itemID ASC
      `
      );
      const tagRows =
        tableExists(db, 'itemTags') && tableExists(db, 'tags')
          ? queryRows(db, 'SELECT it.itemID, t.name FROM itemTags it JOIN tags t ON it.tagID = t.tagID')
          : [];
      const tagsByAnnotation = new Map();
      for (const row of tagRows) {
        const id = Number(row.itemID);
        if (!tagsByAnnotation.has(id)) tagsByAnnotation.set(id, []);
        tagsByAnnotation.get(id).push(String(row.name || ''));
      }
      const attachmentMap = new Map();
      for (const paper of items)
        for (const att of paper.attachments || [])
          attachmentMap.set(Number(att.attachmentID), { paper, att });
      for (const row of rows) {
        const found = attachmentMap.get(Number(row.parentItemID));
        if (!found) continue;
        let position = {};
        try {
          position = row.position ? JSON.parse(row.position) : {};
        } catch (_) {}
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
          paperId:
            (paper.attachments || []).indexOf(att) <= 0
              ? paper.id
              : `${paper.id}::att:${att.attachmentKey || (paper.attachments || []).indexOf(att)}`,
          paperTitle: paper.title,
          attachmentKey: att.attachmentKey,
          attachmentLabel: att.label,
          attachmentVariant: att.variant,
          page: Number.isInteger(position.pageIndex)
            ? position.pageIndex + 1
            : parseInt(row.pageLabel, 10) || 1,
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
