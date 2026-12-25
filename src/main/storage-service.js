'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function sanitizeFilename(input, maxLen = 64) {
  const cleaned = String(input || 'Untitled')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (cleaned || 'Paper').slice(0, maxLen);
}

function buildPaperStorageSlug(paper) {
  if (paper && paper.source === 'zotero') {
    const libId = paper.libraryID != null ? Number(paper.libraryID) : 1;
    const rawKey = paper.key || String(paper.id || '').split(':').pop() || 'ITEM';
    return sanitizeFilename(`L${libId}_${rawKey}`, 24);
  }
  const fallbackKey = (paper && (paper.key || String(paper.id || '').replace(/:/g, '_'))) || 'LOCAL';
  return sanitizeFilename(fallbackKey, 24);
}

function normalizeDirKey(dirPath) {
  const resolved = path.resolve(String(dirPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

class StorageService {
  constructor({ userDataDir, defaultZoteroInfo, defaultDocumentsDir }) {
    this.userDataDir = userDataDir;
    ensureDir(this.userDataDir);

    this.configPath = path.join(this.userDataDir, 'config.json');
    this.bindingsPath = path.join(this.userDataDir, 'paper-bindings.json');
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
      autoWatchClipboard: false,
      leftPaneWidth: 280,
      rightPaneWidth: 480,
      notesDrawerHeight: 230,
      notesDrawerOpen: true,
    };

    const loadedCfg = this._readJson(this.configPath, {});
    if ('notesDir' in loadedCfg && !String(loadedCfg.notesDir || '').trim()) {
      delete loadedCfg.notesDir;
    }
    this.config = { ...this.defaultConfig, ...loadedCfg };
    ensureDir(this.config.notesDir);

    this.bindings = this._readJson(this.bindingsPath, {});
    this.localLibrary = this._readJson(this.localLibraryPath, { collections: [], items: [] });

    // Per-paper serialized async FIFO queue so concurrent saves & appends never race
    this._noteQueues = new Map();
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
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  }

  _enqueueNoteOp(paperId, taskFn) {
    const key = String(paperId || '__global__');
    const prev = this._noteQueues.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => taskFn());
    const tracked = next.finally(() => {
      if (this._noteQueues.get(key) === tracked) {
        this._noteQueues.delete(key);
      }
    });
    this._noteQueues.set(key, tracked);
    return next;
  }

  async flushAllNoteQueues() {
    while (this._noteQueues.size > 0) {
      const pending = [...this._noteQueues.values()];
      await Promise.allSettled(pending);
    }
  }

  getConfig() {
    return { ...this.config };
  }

  updateConfig(patch) {
    if (!patch || typeof patch !== 'object') return this.getConfig();
    const cleaned = { ...patch };

    if ('notesDir' in cleaned) {
      const trimmedNotesDir = String(cleaned.notesDir || '').trim();
      if (!trimmedNotesDir) {
        throw new Error('笔记存储目录不能为空');
      }
      cleaned.notesDir = path.resolve(trimmedNotesDir);
      ensureDir(cleaned.notesDir);
    }

    this.config = { ...this.config, ...cleaned };
    this._writeJson(this.configPath, this.config);
    return this.getConfig();
  }

  /**
   * Safely switch notesDir after draining pending writes.
   * When migrate=true, copies notes & assets from the previous notesDir into newNotesDir,
   * preserving BOTH files (`*_migrated_<ts>.md`) if a same-named file with different content already exists.
   */
  async changeNotesDirectory(newNotesDir, { migrate = false } = {}) {
    const trimmed = String(newNotesDir || '').trim();
    if (!trimmed) {
      throw new Error('笔记存储目录不能为空');
    }
    const resolvedNew = path.resolve(trimmed);
    const resolvedOld = path.resolve(this.config.notesDir);

    await this.flushAllNoteQueues();
    ensureDir(resolvedNew);

    const conflicts = [];
    const migratedFiles = [];

    if (migrate && normalizeDirKey(resolvedNew) !== normalizeDirKey(resolvedOld) && fs.existsSync(resolvedOld)) {
      const entries = await fsp.readdir(resolvedOld, { withFileTypes: true });
      for (const entry of entries) {
        const srcFull = path.join(resolvedOld, entry.name);
        const dstFull = path.join(resolvedNew, entry.name);
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          if (!fs.existsSync(dstFull)) {
            await fsp.copyFile(srcFull, dstFull);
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
              await fsp.copyFile(srcFull, conflictDst);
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

    this.updateConfig({ notesDir: resolvedNew });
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
        await fsp.copyFile(s, d);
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

  /**
   * Auto-migrate legacy 1.0.0 single-key bindings ("zotero:<KEY>") to library-scoped IDs
   * ("zotero:<libraryID>:<KEY>") ONLY when <KEY> uniquely matches a single item across all loaded libraries.
   */
  migrateLegacyZoteroBindings(zoteroItems = []) {
    const byKey = new Map();
    for (const item of zoteroItems) {
      if (!item || item.source !== 'zotero' || !item.key) continue;
      if (!byKey.has(item.key)) byKey.set(item.key, []);
      byKey.get(item.key).push(item);
    }

    let changed = false;
    for (const bindingKey of Object.keys(this.bindings)) {
      const m = bindingKey.match(/^zotero:([^:]+)$/);
      if (!m) continue;
      const itemKey = m[1];
      const matches = byKey.get(itemKey) || [];
      if (matches.length === 1) {
        const targetId = matches[0].id;
        if (targetId && targetId !== bindingKey) {
          if (!this.bindings[targetId]) {
            this.bindings[targetId] = this.bindings[bindingKey];
          } else {
            this.bindings[targetId] = {
              ...this.bindings[bindingKey],
              ...this.bindings[targetId],
              sessions: {
                ...(this.bindings[bindingKey].sessions || {}),
                ...(this.bindings[targetId].sessions || {}),
              },
            };
          }
          delete this.bindings[bindingKey];
          changed = true;
        }
      }
    }

    if (changed) {
      this._writeJson(this.bindingsPath, this.bindings);
    }
    return changed;
  }

  // --- Standalone Local PDF Import & Management ---

  getLocalLibrary() {
    const items = (this.localLibrary.items || []).map((item) => ({
      ...item,
      pdfExists: Boolean(item.pdfPath && fs.existsSync(item.pdfPath)),
    }));
    return {
      collections: this.localLibrary.collections || [],
      items,
    };
  }

  importLocalPdfs(filePaths, { copyFile = false, collectionId = null } = {}) {
    const imported = [];
    for (const srcPath of filePaths) {
      if (!srcPath || !fs.existsSync(srcPath)) continue;
      const key = crypto.randomBytes(5).toString('hex').toUpperCase();
      let finalPdfPath = srcPath;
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

  // --- Markdown Linked Notes per Paper ---

  resolveNotePath(paper, targetNotesDir = this.config.notesDir) {
    const dirKey = normalizeDirKey(targetNotesDir);
    const binding = this.getBinding(paper.id);
    const dirMapped = binding.noteFilesByDir && binding.noteFilesByDir[dirKey];

    if (dirMapped) {
      const candidate = path.isAbsolute(dirMapped) ? dirMapped : path.join(targetNotesDir, dirMapped);
      if (fs.existsSync(candidate)) return candidate;
    }

    // Legacy single noteFile compatibility if file already exists in targetNotesDir and doesn't belong to another library
    if (binding.noteFile && (!paper.libraryID || Number(paper.libraryID) === 1)) {
      const legacyCandidate = path.isAbsolute(binding.noteFile)
        ? binding.noteFile
        : path.join(targetNotesDir, binding.noteFile);
      if (
        fs.existsSync(legacyCandidate) &&
        normalizeDirKey(path.dirname(legacyCandidate)) === dirKey
      ) {
        this.updateBinding(paper.id, {
          noteFilesByDir: { [dirKey]: path.basename(legacyCandidate) },
        });
        return legacyCandidate;
      }
    }

    const firstAuthor = paper.authors && paper.authors.length ? paper.authors[0].split(/\s+/).pop() : '';
    const slug = buildPaperStorageSlug(paper);
    const parts = [
      firstAuthor ? sanitizeFilename(firstAuthor, 20) : '',
      paper.year ? sanitizeFilename(paper.year, 8) : '',
      sanitizeFilename(paper.title, 48),
      slug,
    ].filter(Boolean);

    const fileName = `${parts.join('_')}.md`;
    this.updateBinding(paper.id, {
      noteFile: fileName,
      noteFilesByDir: { [dirKey]: fileName },
    });
    return path.join(targetNotesDir, fileName);
  }

  _buildInitialNoteContent(paper) {
    const authorsStr = (paper.authors || []).join(', ') || '未知作者';
    return [
      '---',
      `paper_id: "${paper.id}"`,
      `title: "${String(paper.title || '').replace(/"/g, '\\"')}"`,
      `authors: "${authorsStr.replace(/"/g, '\\"')}"`,
      `year: "${paper.year || ''}"`,
      `doi: "${paper.doi || ''}"`,
      '---',
      '',
      `# ${paper.title}`,
      '',
      `- **作者**: ${authorsStr}${paper.year ? ` (${paper.year})` : ''}`,
      paper.venue ? `- **来源**: ${paper.venue}` : null,
      paper.doi ? `- **DOI**: https://doi.org/${paper.doi}` : null,
      '',
      '## 阅读笔记与 AI 解析',
      '',
    ]
      .filter((line) => line !== null)
      .join('\n');
  }

  loadOrInitNote(paper) {
    if (!paper || !paper.id) return Promise.reject(new Error('无效的文献对象'));
    return this._enqueueNoteOp(paper.id, async () => {
      const activeDir = this.config.notesDir;
      ensureDir(activeDir);
      const notePath = this.resolveNotePath(paper, activeDir);
      if (!fs.existsSync(notePath)) {
        const initial = this._buildInitialNoteContent(paper);
        await fsp.writeFile(notePath, initial, 'utf8');
      }
      const content = await fsp.readFile(notePath, 'utf8');
      return {
        notePath,
        notesDir: activeDir,
        content,
      };
    });
  }

  saveNote(paper, content, options = {}) {
    if (!paper || !paper.id) return Promise.reject(new Error('无效的文献对象'));
    const explicitPath = options && options.expectedNotePath ? String(options.expectedNotePath) : '';
    return this._enqueueNoteOp(paper.id, async () => {
      const notePath = explicitPath || this.resolveNotePath(paper, this.config.notesDir);
      ensureDir(path.dirname(notePath));
      await fsp.writeFile(notePath, String(content ?? ''), 'utf8');
      return {
        notePath,
        savedAt: new Date().toISOString(),
      };
    });
  }

  appendToNote(paper, markdownBlock, options = {}) {
    if (!paper || !paper.id) return Promise.reject(new Error('无效的文献对象'));
    const explicitPath = options && options.expectedNotePath ? String(options.expectedNotePath) : '';
    return this._enqueueNoteOp(paper.id, async () => {
      const activeDir = this.config.notesDir;
      ensureDir(activeDir);
      const notePath = explicitPath || this.resolveNotePath(paper, activeDir);
      ensureDir(path.dirname(notePath));

      let current = '';
      if (fs.existsSync(notePath)) {
        current = await fsp.readFile(notePath, 'utf8');
      } else {
        current = this._buildInitialNoteContent(paper);
      }

      const trimmedBlock = String(markdownBlock || '').trim();
      const sep = current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n';
      const appendedSuffix = `${sep}${trimmedBlock}\n`;
      const updated = `${current}${appendedSuffix}`;
      await fsp.writeFile(notePath, updated, 'utf8');
      return {
        notePath,
        content: updated,
        appendedBlock: trimmedBlock,
      };
    });
  }

  saveCroppedImageAsset(paper, dataUrl, pageNumber = 1) {
    const base64Match = String(dataUrl || '').match(/^data:image\/(png|jpeg|webp);base64,(.+)$/);
    if (!base64Match) {
      throw new Error('无效的截图数据格式');
    }
    const ext = base64Match[1] === 'jpeg' ? 'jpg' : base64Match[1];
    const buf = Buffer.from(base64Match[2], 'base64');
    const safeSlug = buildPaperStorageSlug(paper);
    const relDir = path.posix.join('assets', safeSlug);
    const absDir = path.join(this.config.notesDir, 'assets', safeSlug);
    ensureDir(absDir);

    const fileName = `p${pageNumber}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}.${ext}`;
    const absPath = path.join(absDir, fileName);
    fs.writeFileSync(absPath, buf);

    return {
      absPath,
      relMarkdownPath: `${relDir}/${fileName}`,
    };
  }
}

module.exports = {
  StorageService,
  sanitizeFilename,
  buildPaperStorageSlug,
};
