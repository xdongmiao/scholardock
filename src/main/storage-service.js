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

function buildLegacy100NoteFileName(paper) {
  const firstAuthor =
    paper && paper.authors && paper.authors.length ? paper.authors[0].split(/\s+/).pop() : '';
  const rawKey = (paper && (paper.key || String(paper.id || '').split(':').pop())) || 'ITEM';
  const parts = [
    firstAuthor ? sanitizeFilename(firstAuthor, 20) : '',
    paper && paper.year ? sanitizeFilename(paper.year, 8) : '',
    sanitizeFilename(paper && paper.title, 48),
    sanitizeFilename(rawKey, 16),
  ].filter(Boolean);
  return `${parts.join('_')}.md`;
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
    const cleanup = () => {
      if (this._noteQueues.get(key) === settled) {
        this._noteQueues.delete(key);
      }
    };
    // Attach both fulfillment & rejection handlers to internal queue tracker so a rejected `next`
    // caught by the caller NEVER creates a second unhandledRejection on the internal tracker Promise.
    const settled = next.then(cleanup, cleanup);
    this._noteQueues.set(key, settled);
    return next;
  }

  async flushAllNoteQueues() {
    while (this._noteQueues.size > 0) {
      const pending = [...this._noteQueues.values()];
      await Promise.all(pending);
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

  _isNoteFileClaimedByOtherPaper(dirKey, fileBaseName, selfPaperId) {
    if (!fileBaseName) return false;
    const lowerTarget = process.platform === 'win32' ? fileBaseName.toLowerCase() : fileBaseName;
    for (const [otherId, b] of Object.entries(this.bindings)) {
      if (!b || otherId === selfPaperId) continue;
      // Ignore unmigrated legacy stub for the exact same key if we're checking its target
      const mapped = b.noteFilesByDir && b.noteFilesByDir[dirKey];
      if (mapped) {
        const mappedBase = path.basename(mapped);
        const cmp = process.platform === 'win32' ? mappedBase.toLowerCase() : mappedBase;
        if (cmp === lowerTarget) return true;
      }
      if (b.noteFile && /^zotero:\d+:/.test(otherId)) {
        const nfBase = path.basename(b.noteFile);
        const cmp = process.platform === 'win32' ? nfBase.toLowerCase() : nfBase;
        if (cmp === lowerTarget) return true;
      }
    }
    return false;
  }

  _findVerifiedLegacyNoteInDir(paper, legacyBinding, targetDir, targetPaperId) {
    if (!targetDir || !fs.existsSync(targetDir)) return null;
    const dirKey = normalizeDirKey(targetDir);
    const candidates = [];

    if (legacyBinding && legacyBinding.noteFile) {
      candidates.push(
        path.isAbsolute(legacyBinding.noteFile)
          ? legacyBinding.noteFile
          : path.join(targetDir, legacyBinding.noteFile)
      );
    }

    if (paper) {
      candidates.push(path.join(targetDir, buildLegacy100NoteFileName(paper)));
    }

    const rawKey = sanitizeFilename((paper && paper.key) || '', 16);
    if (rawKey) {
      try {
        const suffix = `_${rawKey}.md`;
        const scopedPattern = new RegExp(`_L\\d+_${rawKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.md$`, 'i');
        const matchesOnDisk = fs
          .readdirSync(targetDir)
          .filter(
            (name) =>
              (process.platform === 'win32'
                ? name.toLowerCase().endsWith(suffix.toLowerCase())
                : name.endsWith(suffix)) && !scopedPattern.test(name)
          );
        if (matchesOnDisk.length === 1) {
          candidates.push(path.join(targetDir, matchesOnDisk[0]));
        }
      } catch (_) {}
    }

    for (const cand of candidates) {
      if (!cand || !fs.existsSync(cand)) continue;
      try {
        if (!fs.statSync(cand).isFile()) continue;
      } catch (_) {
        continue;
      }
      const candDirKey = normalizeDirKey(path.dirname(cand));
      const baseName = path.basename(cand);
      if (candDirKey === dirKey && !this._isNoteFileClaimedByOtherPaper(dirKey, baseName, targetPaperId)) {
        return cand;
      }
    }
    return null;
  }

  /**
   * Auto-migrate legacy 1.0.0 single-key bindings ("zotero:<KEY>") to library-scoped IDs
   * ("zotero:<libraryID>:<KEY>") ONLY when <KEY> uniquely matches a single item across all loaded libraries.
   * Also migrates verified existing 1.0.0 note file mappings (including non-1 libraryIDs such as libraryID=3)
   * while preserving existing target mappings if both files already exist.
   */
  migrateLegacyZoteroBindings(zoteroItems = []) {
    const byKey = new Map();
    for (const item of zoteroItems) {
      if (!item || item.source !== 'zotero' || !item.key) continue;
      if (!byKey.has(item.key)) byKey.set(item.key, []);
      byKey.get(item.key).push(item);
    }

    let changed = false;
    const activeDir = this.config.notesDir;
    const activeDirKey = normalizeDirKey(activeDir);

    for (const bindingKey of Object.keys(this.bindings)) {
      const m = bindingKey.match(/^zotero:([^:]+)$/);
      if (!m) continue;
      const itemKey = m[1];
      const matches = byKey.get(itemKey) || [];
      if (matches.length !== 1) continue;

      const matchedItem = matches[0];
      const targetId = matchedItem.id;
      if (!targetId || targetId === bindingKey) continue;

      const legacyBinding = this.bindings[bindingKey] || {};
      const existingTarget = this.bindings[targetId] || {};

      const merged = {
        ...legacyBinding,
        ...existingTarget,
        unambiguousLegacyKey: true,
        sessions: {
          ...(legacyBinding.sessions || {}),
          ...(existingTarget.sessions || {}),
        },
        noteFilesByDir: {
          ...(legacyBinding.noteFilesByDir || {}),
          ...(existingTarget.noteFilesByDir || {}),
        },
      };

      // Verify whether targetId already has an existing mapped file in activeDir; if not, carry over verified legacy file
      const targetMapped = merged.noteFilesByDir[activeDirKey];
      const targetMappedExists = Boolean(
        targetMapped &&
          fs.existsSync(path.isAbsolute(targetMapped) ? targetMapped : path.join(activeDir, targetMapped))
      );

      if (!targetMappedExists) {
        const verifiedLegacyPath = this._findVerifiedLegacyNoteInDir(
          matchedItem,
          legacyBinding,
          activeDir,
          targetId
        );
        if (verifiedLegacyPath) {
          const baseName = path.basename(verifiedLegacyPath);
          merged.noteFile = baseName;
          merged.noteFilesByDir[activeDirKey] = baseName;
        }
      }

      this.bindings[targetId] = merged;
      delete this.bindings[bindingKey];
      changed = true;
    }

    // Second pass: if a unique-key item (even in libraryID != 1) has no note mapping yet,
    // check if an unclaimed 1.0.0 note file already exists in activeDir so it seamlessly continues.
    for (const [itemKey, matches] of byKey.entries()) {
      if (matches.length !== 1) continue;
      const item = matches[0];
      const b = this.bindings[item.id];
      const mapped = b && b.noteFilesByDir && b.noteFilesByDir[activeDirKey];
      const mappedExists = Boolean(
        mapped && fs.existsSync(path.isAbsolute(mapped) ? mapped : path.join(activeDir, mapped))
      );
      if (mappedExists) continue;

      const verifiedLegacyPath = this._findVerifiedLegacyNoteInDir(item, b, activeDir, item.id);
      if (verifiedLegacyPath) {
        const baseName = path.basename(verifiedLegacyPath);
        const prev = this.getBinding(item.id);
        this.bindings[item.id] = {
          ...prev,
          unambiguousLegacyKey: true,
          noteFile: baseName,
          noteFilesByDir: {
            ...(prev.noteFilesByDir || {}),
            [activeDirKey]: baseName,
          },
        };
        changed = true;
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

    // Legacy single noteFile compatibility: allowed for libraryID=1 OR any uniquely migrated non-1 library record
    if (
      binding.noteFile &&
      (binding.unambiguousLegacyKey || !paper.libraryID || Number(paper.libraryID) === 1)
    ) {
      const legacyCandidate = path.isAbsolute(binding.noteFile)
        ? binding.noteFile
        : path.join(targetNotesDir, binding.noteFile);
      if (
        fs.existsSync(legacyCandidate) &&
        normalizeDirKey(path.dirname(legacyCandidate)) === dirKey &&
        !this._isNoteFileClaimedByOtherPaper(dirKey, path.basename(legacyCandidate), paper.id)
      ) {
        this.updateBinding(paper.id, {
          noteFilesByDir: { [dirKey]: path.basename(legacyCandidate) },
        });
        return legacyCandidate;
      }
    }

    if (binding.unambiguousLegacyKey) {
      const verifiedInTarget = this._findVerifiedLegacyNoteInDir(
        paper,
        binding,
        targetNotesDir,
        paper.id
      );
      if (verifiedInTarget) {
        const baseName = path.basename(verifiedInTarget);
        this.updateBinding(paper.id, {
          noteFile: baseName,
          noteFilesByDir: { [dirKey]: baseName },
        });
        return verifiedInTarget;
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
    const explicitDir =
      options && options.expectedNotesDir && String(options.expectedNotesDir).trim()
        ? path.resolve(String(options.expectedNotesDir).trim())
        : '';
    return this._enqueueNoteOp(paper.id, async () => {
      const targetDir = explicitDir || (explicitPath ? path.dirname(explicitPath) : this.config.notesDir);
      const notePath = explicitPath || this.resolveNotePath(paper, targetDir);
      ensureDir(path.dirname(notePath));
      await fsp.writeFile(notePath, String(content ?? ''), 'utf8');
      return {
        notePath,
        notesDir: path.dirname(notePath),
        savedAt: new Date().toISOString(),
      };
    });
  }

  appendToNote(paper, markdownBlock, options = {}) {
    if (!paper || !paper.id) return Promise.reject(new Error('无效的文献对象'));
    const explicitPath = options && options.expectedNotePath ? String(options.expectedNotePath) : '';
    const explicitDir =
      options && options.expectedNotesDir && String(options.expectedNotesDir).trim()
        ? path.resolve(String(options.expectedNotesDir).trim())
        : '';
    return this._enqueueNoteOp(paper.id, async () => {
      const activeDir = explicitDir || (explicitPath ? path.dirname(explicitPath) : this.config.notesDir);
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
        notesDir: path.dirname(notePath),
        content: updated,
        appendedBlock: trimmedBlock,
      };
    });
  }

  saveCroppedImageAsset(paper, dataUrl, pageNumber = 1, options = {}) {
    const base64Match = String(dataUrl || '').match(/^data:image\/(png|jpeg|webp);base64,(.+)$/);
    if (!base64Match) {
      throw new Error('无效的截图数据格式');
    }
    const ext = base64Match[1] === 'jpeg' ? 'jpg' : base64Match[1];
    const buf = Buffer.from(base64Match[2], 'base64');
    const safeSlug = buildPaperStorageSlug(paper);

    const anchoredBaseDir =
      (options && options.expectedNotesDir && String(options.expectedNotesDir).trim()
        ? path.resolve(String(options.expectedNotesDir).trim())
        : '') ||
      (options && options.expectedNotePath ? path.dirname(String(options.expectedNotePath)) : '') ||
      this.config.notesDir;

    const relDir = path.posix.join('assets', safeSlug);
    const absDir = path.join(anchoredBaseDir, 'assets', safeSlug);
    ensureDir(absDir);

    const fileName = `p${pageNumber}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}.${ext}`;
    const absPath = path.join(absDir, fileName);
    fs.writeFileSync(absPath, buf);

    return {
      absPath,
      notesDir: anchoredBaseDir,
      relMarkdownPath: `${relDir}/${fileName}`,
    };
  }
}

module.exports = {
  StorageService,
  sanitizeFilename,
  buildPaperStorageSlug,
};
