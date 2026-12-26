'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const { NotePaths, sanitizeFilename, buildPaperStorageSlug, normalizeDirKey } = require('./notes/paths');
const {
  requirePdf,
  isLocalPdf,
  checkedLocalPath,
  checkedVaultPath,
  MAX_IMAGE_BYTES,
  imageFormat,
} = require('./local-files');
const { NoteRepository } = require('./notes/repository');
const { getCanonicalPaperId, toCanonicalPaper } = require('./paper-variants');
const {
  computeNoteContentVersion,
  readMarkdownFrontMatterIdentity,
  inspectMarkdownContentFrontMatter,
  classifyFrontMatterOwnership,
} = require('./notes/identity');

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

const MAX_ANNOTATION_TEXT = 200000;
const MAX_ANNOTATION_TAGS = 64;
const MAX_ANNOTATION_TAG_LENGTH = 128;
const MAX_ANNOTATION_RECTS = 512;
const MAX_ANNOTATION_SEGMENTS = 128;

function annotationText(value, field, max = MAX_ANNOTATION_TEXT) {
  const text = String(value ?? '');
  if (text.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    throw new Error(`批注字段无效: ${field}`);
  }
  return text;
}

function normalizeAnnotationRects(value, field) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_ANNOTATION_RECTS) {
    throw new Error(`批注矩形无效: ${field}`);
  }
  return value.map((rect) => {
    if (!Array.isArray(rect) || rect.length !== 4 || rect.some((n) => !Number.isFinite(Number(n)))) {
      throw new Error(`批注矩形无效: ${field}`);
    }
    return rect.map((n) => Number(n));
  });
}

function normalizeAnnotationSegments(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_ANNOTATION_SEGMENTS) {
    throw new Error('批注跨页分段无效');
  }
  const segments = value.map((segment) => {
    if (!segment || !Number.isSafeInteger(Number(segment.page)) || Number(segment.page) < 1) {
      throw new Error('批注跨页页码无效');
    }
    return { page: Number(segment.page), rects: normalizeAnnotationRects(segment.rects, 'pageSegments') };
  }).filter((segment) => segment.rects.length);
  segments.sort((a, b) => a.page - b.page);
  for (let i = 1; i < segments.length; i++) {
    if (segments[i - 1].page === segments[i].page) throw new Error('批注跨页分段重复');
  }
  return segments;
}

function normalizeAnnotationTags(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_ANNOTATION_TAGS) throw new Error('批注标签无效');
  return [...new Set(value.map((tag) => annotationText(tag, 'tag', MAX_ANNOTATION_TAG_LENGTH)
    .trim().replace(/^#+/, '').replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_-]/gu, '_')
    .replace(/^_+|_+$/g, '')).filter(Boolean))];
}

function normalizeAnnotationRecord(record, previous = {}) {
  const safeRecord = {};
  for (const [key, value] of Object.entries(record || {})) {
    if (!['__proto__', 'prototype', 'constructor', 'allowRestore'].includes(key)) safeRecord[key] = value;
  }
  const id = String(safeRecord.id || `ann:${crypto.randomUUID()}`);
  if (!id || id.length > 256 || /[\u0000-\u001f\u007f]/.test(id)) throw new Error('批注 ID 无效');
  const paperId = annotationText(safeRecord.paperId ?? previous.paperId, 'paperId', 512).trim();
  if (!paperId) throw new Error('批注必须绑定文献');
  const canonicalPaperId = annotationText(
    safeRecord.canonicalPaperId || getCanonicalPaperId(paperId),
    'canonicalPaperId',
    512
  ).trim();
  const page = safeRecord.page == null ? Number(previous.page) || 1 : Number(safeRecord.page);
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('批注页码无效');
  const rects = normalizeAnnotationRects(safeRecord.rects ?? previous.rects, 'rects');
  const nextPageRects = normalizeAnnotationRects(
    safeRecord.nextPageRects ?? previous.nextPageRects,
    'nextPageRects'
  );
  const pageSegments = normalizeAnnotationSegments(safeRecord.pageSegments ?? previous.pageSegments);
  const color = /^#[0-9a-f]{6}$/i.test(String(safeRecord.color ?? previous.color ?? ''))
    ? String(safeRecord.color).toLowerCase()
    : (previous.color && /^#[0-9a-f]{6}$/i.test(previous.color) ? previous.color : '#ffd400');
  const tags = safeRecord.tags === undefined ? normalizeAnnotationTags(previous.tags) : normalizeAnnotationTags(safeRecord.tags);
  return {
    ...previous,
    ...safeRecord,
    id,
    paperId,
    canonicalPaperId,
    page,
    rects,
    nextPageRects,
    pageSegments,
    tags,
    color,
    paperTitle: annotationText(safeRecord.paperTitle ?? previous.paperTitle, 'paperTitle', 2000),
    text: annotationText(safeRecord.text ?? previous.text, 'text'),
    comment: annotationText(safeRecord.comment ?? previous.comment, 'comment'),
    contextSnippet: annotationText(safeRecord.contextSnippet ?? previous.contextSnippet, 'contextSnippet'),
    attachmentKey: safeRecord.attachmentKey == null
      ? (previous.attachmentKey || null)
      : annotationText(safeRecord.attachmentKey, 'attachmentKey', 256),
    attachmentLabel: safeRecord.attachmentLabel == null
      ? (previous.attachmentLabel || '')
      : annotationText(safeRecord.attachmentLabel, 'attachmentLabel', 256),
    attachmentVariant: safeRecord.attachmentVariant == null
      ? (previous.attachmentVariant || '')
      : annotationText(safeRecord.attachmentVariant, 'attachmentVariant', 64),
  };
}

class StorageService {
  constructor({ userDataDir, defaultZoteroInfo, defaultDocumentsDir }) {
    this.userDataDir = userDataDir;
    ensureDir(this.userDataDir);

    this.configPath = path.join(this.userDataDir, 'config.json');
    this.bindingsPath = path.join(this.userDataDir, 'paper-bindings.json');
    this.annotationsPath = path.join(this.userDataDir, 'annotations.json');
    this.localLibraryPath = path.join(this.userDataDir, 'standalone-library.json');
    this.importedPdfsDir = path.join(this.userDataDir, 'imported-pdfs');
    ensureDir(this.importedPdfsDir);

    const defaultNotesDir = path.join(defaultDocumentsDir || this.userDataDir, 'ScholarDock-Notes');

    this.defaultConfig = {
      zoteroDataDir: (defaultZoteroInfo && defaultZoteroInfo.dataDir) || '',
      zoteroAttachmentBaseDir: (defaultZoteroInfo && defaultZoteroInfo.attachmentBaseDir) || '',
      notesDir: defaultNotesDir,
      aiProxyRules: '',
      activeAiProvider: 'gemini',
      autoSwitchPaperSession: true,
      autoBindNewSession: true,
      leftPaneWidth: 280,
      rightPaneWidth: 480,
      notesDrawerHeight: 230,
      notesDrawerOpen: true,
      workspaceNavOpen: true,
      readerNavOpen: true,
      readerNavWidth: 240,
      readingTheme: 'day',
      pdfNightPaper: true,
      authSessionResetV121: false,
    };

    const loadedCfg = this._readJson(this.configPath, {});
    delete loadedCfg.autoWatchClipboard;
    if ('notesDir' in loadedCfg && !String(loadedCfg.notesDir || '').trim()) {
      delete loadedCfg.notesDir;
    }
    this.config = { ...this.defaultConfig, ...loadedCfg };
    ensureDir(this.config.notesDir);

    this.bindings = this._readJson(this.bindingsPath, {});
    this.annotations = this._readJson(this.annotationsPath, { items: {}, tombstones: {} });
    if (!this.annotations || typeof this.annotations !== 'object') this.annotations = { items: {}, tombstones: {} };
    this.annotations.items ||= {};
    this.annotations.tombstones ||= {};
    this.localLibrary = this._readJson(this.localLibraryPath, { collections: [], items: [] });

    this.notePaths = new NotePaths(this);
    this.notes = new NoteRepository(this.notePaths);
  }

  _readJson(filePath, fallback) {
    try {
      if (fs.existsSync(filePath)) {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
      }
    } catch (_) {}
    return fallback;
  }

  _writeJson(filePath, data) {
    ensureDir(path.dirname(filePath));
    const staged = filePath + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(staged, JSON.stringify(data, null, 2), { flag: 'wx', flush: true });
      fs.renameSync(staged, filePath);
    } finally {
      try {
        fs.unlinkSync(staged);
      } catch {}
    }
  }

  flushAllNoteQueues() {
    return this.notes.flush();
  }

  persistBindings() {
    this._writeJson(this.bindingsPath, this.bindings);
  }

  migrateLegacyZoteroBindings(items) {
    return this.notePaths.migrateLegacyZoteroBindings(items);
  }

  resolveNotePath(paper, directory, options) {
    return this.notePaths.resolveNotePath(paper, directory, options);
  }

  loadOrInitNote(paper, options = {}) {
    return this.notes.open(toCanonicalPaper(paper), options);
  }
  saveNote(paper, content, options) {
    return this.notes.save(toCanonicalPaper(paper), content, options);
  }
  appendToNote(paper, block, options) {
    return this.notes.append(toCanonicalPaper(paper), block, options);
  }

  getConfig() {
    return { ...this.config };
  }

  updateConfig(patch) {
    if (!patch || typeof patch !== 'object') return this.getConfig();
    const cleaned = { ...patch };
    delete cleaned.autoWatchClipboard;

    if ('notesDir' in cleaned) {
      const trimmedNotesDir = String(cleaned.notesDir || '').trim();
      if (!trimmedNotesDir) {
        throw new Error('笔记存储目录不能为空');
      }
      cleaned.notesDir = path.resolve(trimmedNotesDir);
      ensureDir(cleaned.notesDir);
    }

    if ('readingTheme' in cleaned) {
      const allowedThemes = new Set(['day', 'sepia', 'sage', 'mist', 'night']);
      cleaned.readingTheme = allowedThemes.has(String(cleaned.readingTheme))
        ? String(cleaned.readingTheme)
        : 'day';
    }
    if ('pdfNightPaper' in cleaned) {
      cleaned.pdfNightPaper = Boolean(cleaned.pdfNightPaper);
    }

    const next = { ...this.config, ...cleaned };
    this._writeJson(this.configPath, next);
    this.config = next;
    return this.getConfig();
  }

  /**
   * Safely switch notesDir after draining pending writes.
   * When migrate=true, copies notes & assets from the previous notesDir into newNotesDir,
   * preserving BOTH files (`*_migrated_<ts>.md`) if a same-named file with different content already exists.
   */
  async changeNotesDirectory(newNotesDir, { migrate = false, patch = {} } = {}) {
    const trimmed = String(newNotesDir || '').trim();
    if (!trimmed) {
      throw new Error('笔记存储目录不能为空');
    }
    const resolvedNew = path.resolve(trimmed);
    const resolvedOld = path.resolve(this.config.notesDir);

    await this.flushAllNoteQueues();
    ensureDir(resolvedNew);
    if (!fs.statSync(resolvedNew).isDirectory()) throw new Error('笔记目录必须是文件夹');
    const rel = path.relative(
      normalizeDirKey(path.join(resolvedOld, 'assets')),
      normalizeDirKey(resolvedNew)
    );
    if (migrate && !path.isAbsolute(rel) && !rel.startsWith('..')) {
      throw new Error('不能把笔记迁入原目录的 assets 子目录');
    }

    const conflicts = [];
    const migratedFiles = [];

    if (
      migrate &&
      normalizeDirKey(resolvedNew) !== normalizeDirKey(resolvedOld) &&
      fs.existsSync(resolvedOld)
    ) {
      const entries = await fsp.readdir(resolvedOld, { withFileTypes: true });
      for (const entry of entries) {
        const srcFull = path.join(resolvedOld, entry.name);
        const dstFull = path.join(resolvedNew, entry.name);
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          if (!fs.existsSync(dstFull)) {
            await fsp.copyFile(srcFull, dstFull, fs.constants.COPYFILE_EXCL);
            migratedFiles.push(dstFull);
          } else {
            const [srcContent, dstContent] = await Promise.all([
              fsp.readFile(srcFull, 'utf8'),
              fsp.readFile(dstFull, 'utf8'),
            ]);
            if (srcContent !== dstContent) {
              const stem = path.basename(entry.name, '.md');
              let suffixIdx = 1;
              let conflictDst = path.join(resolvedNew, `${stem}_migrated_${Date.now()}.md`);
              while (fs.existsSync(conflictDst)) {
                conflictDst = path.join(resolvedNew, `${stem}_migrated_${Date.now()}_${suffixIdx++}.md`);
              }
              await fsp.copyFile(srcFull, conflictDst, fs.constants.COPYFILE_EXCL);
              conflicts.push({
                fileName: entry.name,
                existingPath: dstFull,
                migratedCopyPath: conflictDst,
              });
            }
          }
        } else if (entry.isDirectory() && entry.name === 'assets') {
          await this._copyAssetsDirectoryNoClobber(srcFull, dstFull);
        }
      }
    }

    this.updateConfig({ ...patch, notesDir: resolvedNew });
    return {
      notesDir: resolvedNew,
      previousNotesDir: resolvedOld,
      migratedCount: migratedFiles.length,
      conflicts,
    };
  }

  async _copyAssetsDirectoryNoClobber(srcDir, dstDir) {
    ensureDir(dstDir);
    const entries = await fsp.readdir(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      const s = path.join(srcDir, entry.name);
      const d = path.join(dstDir, entry.name);
      if (entry.isDirectory()) {
        await this._copyAssetsDirectoryNoClobber(s, d);
      } else if (entry.isFile() && !fs.existsSync(d)) {
        await fsp.copyFile(s, d, fs.constants.COPYFILE_EXCL);
      }
    }
  }

  getBinding(paperId) {
    return (
      this.bindings[paperId] || {
        sessions: {},
        lastPage: 1,
        scale: 'page-width',
        noteFile: null,
        noteFilesByDir: {},
        lastOpenedAt: null,
      }
    );
  }

  getAnnotationsStore() {
    return { items: { ...this.annotations.items }, tombstones: { ...this.annotations.tombstones } };
  }

  upsertAnnotation(record = {}) {
    const now = new Date().toISOString();
    const id = String(record.id || `ann:${crypto.randomUUID()}`);
    const previous = this.annotations.items[id] || {};
    if (record.id && this.annotations.tombstones[id] && record.allowRestore !== true) {
      throw new Error('已删除的 Zotero 批注拒绝迟到更新');
    }
    const saved = {
      ...normalizeAnnotationRecord({ ...record, id }, previous),
      createdAt: previous.createdAt || record.createdAt || now,
      updatedAt: now,
    };
    delete this.annotations.tombstones[id];
    this.annotations.items[id] = saved;
    this._writeJson(this.annotationsPath, this.annotations);
    return saved;
  }

  deleteAnnotation(id) {
    const key = String(id || '').trim();
    if (!key || key.length > 256 || /[\u0000-\u001f\u007f]/.test(key)) throw new Error('批注 ID 无效');
    delete this.annotations.items[key];
    if (key.startsWith('zotero-ann:')) this.annotations.tombstones[key] = true;
    this._writeJson(this.annotationsPath, this.annotations);
    return { ok: true, id: key };
  }

  mergeAnnotations(zoteroAnnotations = []) {
    const merged = new Map();
    for (const annotation of Array.isArray(zoteroAnnotations) ? zoteroAnnotations : []) {
      const ids = [annotation.id, annotation.legacyId].filter(Boolean).map(String);
      const localEntry = Object.entries(this.annotations.items).find(([localId, local]) =>
        ids.includes(String(localId)) || ids.includes(String(local.id || '')) || ids.includes(String(local.legacyId || ''))
      );
      const local = localEntry ? localEntry[1] : null;
      const tombstoned = ids.some((id) => this.annotations.tombstones[id]) ||
        (local && this.annotations.tombstones[local.id]);
      if (tombstoned) continue;
      const record = local ? { ...annotation, ...local } : { ...annotation };
      if (annotation.source === 'zotero') {
        for (const key of ['id', 'legacyId', 'canonicalPaperId', 'paperId', 'paperTitle', 'attachmentKey',
          'attachmentLabel', 'attachmentVariant', 'page', 'rects', 'nextPageRects', 'pageSegments', 'type',
          'text', 'createdAt']) {
          if (annotation[key] !== undefined) record[key] = annotation[key];
        }
        if (local?.updatedAt || annotation.updatedAt) {
          const localTime = Date.parse(local?.updatedAt || '');
          const remoteTime = Date.parse(annotation.updatedAt || '');
          if (Number.isFinite(localTime) && Number.isFinite(remoteTime)) {
            record.updatedAt = localTime >= remoteTime ? local.updatedAt : annotation.updatedAt;
          } else if (local?.updatedAt && annotation.updatedAt) {
            record.updatedAt = String(local.updatedAt) >= String(annotation.updatedAt)
              ? local.updatedAt
              : annotation.updatedAt;
          } else {
            record.updatedAt = local?.updatedAt || annotation.updatedAt;
          }
        }
      }
      merged.set(String(annotation.id), record);
    }
    for (const [id, annotation] of Object.entries(this.annotations.items)) {
      if (this.annotations.tombstones[id]) continue;
      const alreadyMerged = [...merged.values()].some((item) =>
        item.id === id || item.legacyId === id || item.id === annotation.legacyId || item.legacyId === annotation.id
      );
      if (alreadyMerged) continue;
      const previous = merged.get(id) || {};
      merged.set(id, {
        ...previous,
        ...annotation,
        rects: annotation.rects || previous.rects || [],
        nextPageRects: annotation.nextPageRects || previous.nextPageRects || [],
        page: annotation.page || previous.page || 1,
        paperId: annotation.paperId || previous.paperId,
      });
    }
    return [...merged.values()];
  }

  getAllBindings() {
    return { ...this.bindings };
  }

  updateBinding(paperId, patch) {
    const prev = this.getBinding(paperId);
    const next = {
      ...prev,
      ...patch,
      sessions: {
        ...(prev.sessions || {}),
        ...(patch.sessions || {}),
      },
      noteFilesByDir: {
        ...(prev.noteFilesByDir || {}),
        ...(patch.noteFilesByDir || {}),
      },
    };
    for (const [k, v] of Object.entries(next.sessions)) {
      if (!v) delete next.sessions[k];
    }
    this.bindings[paperId] = next;
    this._writeJson(this.bindingsPath, this.bindings);
    return next;
  }

  bindSessionUrl(paperId, provider, url) {
    return this.updateBinding(paperId, {
      sessions: { [provider]: url || null },
    });
  }

  getLocalLibrary() {
    const items = (this.localLibrary.items || []).map((item) => ({
      ...item,
      pdfExists: isLocalPdf(item.pdfPath),
    }));
    return {
      collections: this.localLibrary.collections || [],
      items,
    };
  }

  importLocalPdfs(filePaths, { copyFile = false, collectionId = null } = {}) {
    const imported = [];
    const normalizePdfPath = (value) => {
      try {
        const resolved = fs.realpathSync.native(value);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      } catch {
        const resolved = path.resolve(String(value || ''));
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      }
    };
    for (const srcPath of filePaths) {
      let validPdf;
      try {
        validPdf = requirePdf(srcPath);
      } catch {
        continue;
      }
      if (!copyFile) {
        const existing = (this.localLibrary.items || []).find(
          (item) => item.pdfPath && normalizePdfPath(item.pdfPath) === normalizePdfPath(validPdf)
        );
        if (existing) {
          imported.push(existing);
          continue;
        }
      }
      const key = crypto.randomBytes(5).toString('hex').toUpperCase();
      let finalPdfPath = validPdf;
      if (copyFile) {
        const destName = `${key}_${path.basename(srcPath)}`;
        finalPdfPath = path.join(this.importedPdfsDir, destName);
        fs.copyFileSync(srcPath, finalPdfPath);
      }
      const rawTitle = path.basename(srcPath, path.extname(srcPath)).replace(/[_-]+/g, ' ').trim();
      const now = new Date().toISOString();
      const item = {
        id: `local:${key}`,
        source: 'local',
        key,
        itemType: 'localPdf',
        title: rawTitle || '导入文献',
        authors: [],
        year: '',
        venue: '本地导入',
        doi: '',
        url: '',
        abstractNote: '',
        tags: [],
        collections: collectionId ? [collectionId] : [],
        pdfPath: finalPdfPath,
        pdfExists: true,
        dateAdded: now,
        dateModified: now,
      };
      this.localLibrary.items.unshift(item);
      imported.push(item);
    }
    this._writeJson(this.localLibraryPath, this.localLibrary);
    return imported;
  }

  updateLocalItemMeta(paperId, patch) {
    const idx = (this.localLibrary.items || []).findIndex((x) => x.id === paperId);
    if (idx === -1) return null;
    this.localLibrary.items[idx] = {
      ...this.localLibrary.items[idx],
      ...patch,
      dateModified: new Date().toISOString(),
    };
    this._writeJson(this.localLibraryPath, this.localLibrary);
    return this.localLibrary.items[idx];
  }

  removeLocalItem(paperId) {
    this.localLibrary.items = (this.localLibrary.items || []).filter((x) => x.id !== paperId);
    this._writeJson(this.localLibraryPath, this.localLibrary);
    return true;
  }

  storeScreenshot({
    paper,
    dataUrl,
    page = 1,
    expectedNotePath,
    expectedNotesDir,
    conflictCopyPath,
    conflictCopyVersion,
  }) {
    paper = toCanonicalPaper(paper);
    const options = { expectedNotePath, expectedNotesDir, conflictCopyPath, conflictCopyVersion };
    return this.notes.enqueue(paper, async () => {
      const target = await this.notes.prepareAppend(paper, options);
      const asset = await this.saveCroppedImageAsset(paper, dataUrl, page, {
        expectedNotesDir: target.notesDir,
      });
      const block =
        '#### 📸 截图摘录 ([P.' +
        page +
        '](#page=' +
        page +
        '))\n![P.' +
        page +
        ' 截图](' +
        asset.relMarkdownPath +
        ')\n';
      try {
        const noteRes = await this.notes.appendPrepared(paper, block, target);
        return { ok: true, noteSaved: true, asset, noteRes };
      } catch (err) {
        // A sync/readback failure can occur *after* writing the link. Never
        // delete an image that is referenced, or whose state is unknown.
        let referenced = false;
        try {
          const current = await fsp.readFile(target.file, 'utf8');
          referenced = current.includes(asset.relMarkdownPath);
        } catch (readError) {
          referenced = readError.code !== 'ENOENT';
        }
        if (!referenced)
          await fsp.unlink(asset.absPath).catch((e) => {
            if (e.code !== 'ENOENT') throw new Error(err.message + '。未能清理截图 ' + asset.absPath);
          });
        throw err;
      }
    });
  }

  async saveCroppedImageAsset(paper, dataUrl, pageNumber = 1, options = {}) {
    const match =
      typeof dataUrl === 'string' &&
      dataUrl.match(/^data:image\/(png|jpeg|webp);base64,([a-zA-Z0-9+/]+=*)$/);
    if (!match || !Number.isSafeInteger(pageNumber) || pageNumber < 1)
      throw new Error('无效的截图或页码');
    const buf = Buffer.from(match[2], 'base64');
    if (buf.length > MAX_IMAGE_BYTES || imageFormat(buf) !== match[1])
      throw new Error('截图格式或大小无效');
    const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
    const slug = buildPaperStorageSlug(paper);
    if (!slug || /^[.]+$/.test(slug)) throw new Error('无效的文献目录');
    const notesDir =
      options.expectedNotesDir ||
      (options.expectedNotePath && path.dirname(options.expectedNotePath)) ||
      this.config.notesDir;
    const root = checkedLocalPath(notesDir, true);
    let dir = root;
    for (const part of ['assets', slug]) {
      dir = path.join(dir, part);
      await fsp.mkdir(dir).catch((err) => {
        if (err.code !== 'EEXIST') throw err;
      });
      dir = checkedVaultPath(root, dir, true);
    }
    const name =
      'p' + pageNumber + '_' + Date.now() + '_' + crypto.randomBytes(6).toString('hex') + '.' + ext;
    const absPath = path.join(dir, name);
    const handle = await fsp.open(absPath, 'wx');
    try {
      try {
        await handle.writeFile(buf);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      await fsp.unlink(absPath);
      throw error;
    }
    return { absPath, notesDir, relMarkdownPath: path.posix.join('assets', slug, name) };
  }
}

module.exports = {
  StorageService,
  sanitizeFilename,
  buildPaperStorageSlug,
  computeNoteContentVersion,
  readMarkdownFrontMatterIdentity,
  inspectMarkdownContentFrontMatter,
  classifyFrontMatterOwnership,
};
