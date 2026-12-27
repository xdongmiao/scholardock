'use strict';

const path = require('node:path');
const http = require('node:http');
const { isLocalPdf } = require('../local-files');
const {
  detectZoteroPathsFromProfile,
  resolveZoteroAttachmentPath,
  extractYear,
  classifyAndSortPdfAttachments,
  cleanZoteroAnnotationHtml,
} = require('./metadata');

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

    // The local /users/0 endpoint only describes the personal library.
    const attachmentsByKey = new Map();
    function indexAttachments() {
      for (const paper of itemsById.values()) {
        if (Number(paper.libraryID || 1) !== 1) continue;
        for (const att of paper.attachments || []) {
          if (att.attachmentKey) attachmentsByKey.set(String(att.attachmentKey), { paper, att });
        }
      }
    }

    function parseApiAnnotation(entry) {
      const d = (entry && entry.data) || {};
      if (d.itemType !== 'annotation' || !d.key || !d.parentItem) return null;
      const found = attachmentsByKey.get(String(d.parentItem));
      if (!found) return null;
      let position = {};
      try {
        position =
          d.annotationPosition && typeof d.annotationPosition === 'string'
            ? JSON.parse(d.annotationPosition)
            : d.annotationPosition || {};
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
          : parseInt(d.annotationPageLabel, 10) || 1,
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
            attachments: classifyAndSortPdfAttachments([
              {
                attachmentID: Number(d.itemID || 0),
                attachmentKey: String(d.key),
                rawPath: d.path || (d.filename ? `storage:${d.filename}` : ''),
                pdfPath,
                exists,
                title: d.title || '',
              },
            ]),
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
        pdfPath:
          primaryPdf && primaryPdf.exists
            ? primaryPdf.pdfPath
            : attachments.find((att) => att.exists)?.pdfPath || primaryPdf?.pdfPath || null,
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
        indexAttachments();
        const previousIds = new Map();
        for (const [id, item] of annotationsById) {
          if (!id.startsWith('zotero-ann:1:')) continue;
          if (item.legacyId) previousIds.set(item.legacyId, id);
          if (item.zoteroKey) previousIds.set('zotero-ann:1:' + item.zoteroKey, id);
        }
        for (const entry of recentAnnotations) {
          const annotation = parseApiAnnotation(entry);
          if (!annotation) continue;
          const previousId = annotationsById.has(annotation.id)
            ? annotation.id
            : previousIds.get(annotation.id) ||
              (annotation.legacyId && (previousIds.get(annotation.legacyId) || annotation.legacyId));
          const previous = annotationsById.get(previousId);
          if (!annotation.legacyId && previous?.legacyId) annotation.legacyId = previous.legacyId;
          annotationsById.set(annotation.id, { ...previous, ...annotation });
          if (previousId && previousId !== annotation.id) annotationsById.delete(previousId);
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

module.exports = { overlayRecentItemsFromLocalApi, probeZoteroLocalApi };
