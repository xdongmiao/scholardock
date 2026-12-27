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
const annotations = require('./annotations');
const { toCanonicalPaper } = require('./paper-variants');
const {
  computeNoteContentVersion,
  readMarkdownFrontMatterIdentity,
  inspectMarkdownContentFrontMatter,
  classifyFrontMatterOwnership,
} = require('./notes/identity');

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

function validAnnotations(value) {
  return (
    isRecord(value.items) &&
    Object.values(value.items).every(isRecord) &&
    (value.tombstones === undefined || isRecord(value.tombstones))
  );
}

function validLibrary(value) {
  return (
    Array.isArray(value.items) &&
    value.items.every(isRecord) &&
    (value.collections === undefined || Array.isArray(value.collections))
  );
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
    if (
      'notesDir' in loadedCfg &&
      (typeof loadedCfg.notesDir !== 'string' || !loadedCfg.notesDir.trim())
    ) {
      delete loadedCfg.notesDir;
    }
    for (const dirField of ['zoteroDataDir', 'zoteroAttachmentBaseDir']) {
      if (dirField in loadedCfg && typeof loadedCfg[dirField] !== 'string') {
        delete loadedCfg[dirField];
      }
    }
    this.config = { ...this.defaultConfig, ...loadedCfg };
    ensureDir(this.config.notesDir);

    this.bindings = this._readJson(this.bindingsPath, {}, (data) => Object.values(data).every(isRecord));
    this.annotations = this._readJson(
      this.annotationsPath,
      { items: {}, tombstones: {} },
      validAnnotations
    );
    this.annotations.tombstones ??= {};
    this.localLibrary = this._readJson(
      this.localLibraryPath,
      { collections: [], items: [] },
      validLibrary
    );

    this.notePaths = new NotePaths(this);
    this.notes = new NoteRepository(this.notePaths);
  }

  _readJson(filePath, fallback, validate = isRecord) {
    // A bad snapshot must never be mistaken for a first launch.
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
      if (!isRecord(data) || !validate(data)) throw new Error('数据结构不正确');
      return data;
    } catch (cause) {
      if (cause.code === 'ENOENT') return fallback;
      throw new Error(
        '无法读取 ' + filePath + '。已停止加载，原文件保留。请检查权限或从备份恢复后重试。',
        { cause }
      );
    }
  }

  _writeJson(filePath, data) {
    ensureDir(path.dirname(filePath));
    const staged = filePath + '.' + crypto.randomUUID() + '.tmp';
    let committed = false;
    try {
      fs.writeFileSync(staged, JSON.stringify(data, null, 2), { flag: 'wx', flush: true });
      renameWithWin32Retry(staged, filePath);
      committed = true;
    } finally {
      if (!committed) {
        try {
          fs.unlinkSync(staged);
        } catch {}
      }
    }
  }

  flushAllNoteQueues() {
    return this.notes.flush();
  }

  persistBindings(next) {
    this._writeJson(this.bindingsPath, next);
    this.bindings = next;
  }

  _commitLocalItems(items) {
    const next = { ...this.localLibrary, items };
    this._writeJson(this.localLibraryPath, next);
    this.localLibrary = next;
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
    const { next, saved } = annotations.upsert(this.annotations, record);
    this._writeJson(this.annotationsPath, next);
    this.annotations = next;
    return saved;
  }

  deleteAnnotation(id) {
    const next = annotations.remove(this.annotations, id);
    this._writeJson(this.annotationsPath, next);
    this.annotations = next;
    return { ok: true, id: String(id).trim() };
  }

  mergeAnnotations(sources) {
    return annotations.merge(this.annotations, sources);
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
    this.persistBindings({ ...this.bindings, [paperId]: next });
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
    const items = [...this.localLibrary.items];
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
        const existing = items.find(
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
      items.unshift(item);
      imported.push(item);
    }
    if (items.length !== this.localLibrary.items.length) this._commitLocalItems(items);
    return imported;
  }

  updateLocalItemMeta(paperId, patch) {
    const idx = (this.localLibrary.items || []).findIndex((x) => x.id === paperId);
    if (idx === -1) return null;
    const items = [...this.localLibrary.items];
    items[idx] = { ...items[idx], ...patch, dateModified: new Date().toISOString() };
    this._commitLocalItems(items);
    return items[idx];
  }

  removeLocalItem(paperId) {
    this._commitLocalItems(this.localLibrary.items.filter((item) => item.id !== paperId));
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
        let referenced;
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
