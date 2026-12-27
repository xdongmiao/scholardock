'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  DEFAULT_FRONT_MATTER_MAX_BYTES,
  classifyFrontMatterOwnership,
  readMarkdownFrontMatterIdentity,
} = require('./identity');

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
    const rawKey =
      paper.key ||
      String(paper.id || '')
        .split(':')
        .pop() ||
      'ITEM';
    return sanitizeFilename(`L${libId}_${rawKey}`, 24);
  }
  const fallbackKey = (paper && (paper.key || String(paper.id || '').replace(/:/g, '_'))) || 'LOCAL';
  return sanitizeFilename(fallbackKey, 24);
}

function buildLegacy100NoteFileName(paper) {
  const firstAuthor =
    paper && paper.authors && paper.authors.length ? paper.authors[0].split(/\s+/).pop() : '';
  const rawKey =
    (paper &&
      (paper.key ||
        String(paper.id || '')
          .split(':')
          .pop())) ||
    'ITEM';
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

function compareFileNames(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  return process.platform === 'win32' ? s1.toLowerCase() === s2.toLowerCase() : s1 === s2;
}

class NotePaths {
  constructor(store) {
    this.store = store;
  }

  get config() {
    return this.store.getConfig();
  }
  get bindings() {
    return this.store.bindings;
  }
  getBinding(id) {
    return this.store.getBinding(id);
  }
  updateBinding(id, patch) {
    return this.store.updateBinding(id, patch);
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

  /**
   * Build a single-pass directory index for `targetDir` (`O(files)` once instead of `O(items * files)`):
   * - `filesByLower`: lowerCaseName -> actualName (regular `.md` files only)
   * - `unscopedByLowerKey`: lowerCaseKey -> actualName[] for legacy `*_KEY.md` (excluding `_L<num>_KEY.md`)
   */
  _buildDirectoryMarkdownIndex(targetDir) {
    const filesByLower = new Map();
    const unscopedByLowerKey = new Map();
    if (!targetDir || !fs.existsSync(targetDir)) {
      return { filesByLower, unscopedByLowerKey };
    }
    try {
      const entries = fs.readdirSync(targetDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
        const name = entry.name;
        filesByLower.set(name.toLowerCase(), name);

        const stem = name.slice(0, -3);
        const lastUnderscore = stem.lastIndexOf('_');
        if (lastUnderscore <= 0) continue;
        const keySuffix = stem.slice(lastUnderscore + 1);
        if (!keySuffix) continue;
        const prefixBeforeKey = stem.slice(0, lastUnderscore);
        if (/_L\d+$/i.test(prefixBeforeKey)) continue;

        const lowerKey = keySuffix.toLowerCase();
        if (!unscopedByLowerKey.has(lowerKey)) {
          unscopedByLowerKey.set(lowerKey, []);
        }
        unscopedByLowerKey.get(lowerKey).push(name);
      }
    } catch (_) {}
    return { filesByLower, unscopedByLowerKey };
  }

  _verifyLegacyCandidateFile(
    candPath,
    paper,
    { legacyBinding = null, hasLegacyBinding = false, dirKey, targetPaperId }
  ) {
    if (!candPath || !fs.existsSync(candPath)) return false;
    try {
      if (!fs.statSync(candPath).isFile()) return false;
    } catch (_) {
      return false;
    }

    const candDirKey = normalizeDirKey(path.dirname(candPath));
    if (candDirKey !== dirKey) return false;

    const baseName = path.basename(candPath);
    if (this._isNoteFileClaimedByOtherPaper(dirKey, baseName, targetPaperId)) {
      return false;
    }

    const legacyId = paper && paper.key ? `zotero:${paper.key}` : '';
    const fm = readMarkdownFrontMatterIdentity(candPath);
    const verdict = classifyFrontMatterOwnership(fm, targetPaperId, legacyId);

    // 1. Hard veto on explicit paper_id conflict OR indeterminate (truncated / over-limit / unreadable) header!
    if (verdict === 'conflict' || verdict === 'indeterminate') {
      return false;
    }
    if (verdict === 'owned') {
      return true;
    }

    // 2. `verdict === 'headerless'`: NEVER auto-claim unless an actual prior binding existed!
    if (!hasLegacyBinding) {
      return false;
    }

    // 3. With an actual prior binding, verify filename matches explicit `legacyBinding.noteFile`
    //    or the deterministic 1.0.0 filename (`buildLegacy100NoteFileName`) or title stem + key suffix.
    if (legacyBinding && legacyBinding.noteFile) {
      const legacyBase = path.basename(legacyBinding.noteFile);
      if (compareFileNames(baseName, legacyBase)) {
        return true;
      }
    }

    if (paper) {
      const expectedLegacyName = buildLegacy100NoteFileName(paper);
      if (compareFileNames(baseName, expectedLegacyName)) {
        return true;
      }
      const titleSlug = sanitizeFilename(paper.title || '', 24).toLowerCase();
      if (titleSlug && titleSlug !== 'untitled' && titleSlug !== 'paper') {
        if (baseName.toLowerCase().includes(titleSlug)) {
          return true;
        }
      }
    }

    return false;
  }

  _findVerifiedLegacyNoteInDir(
    paper,
    legacyBinding,
    targetDir,
    targetPaperId,
    { hasLegacyBinding = false, dirIndex = null } = {}
  ) {
    if (!targetDir || !fs.existsSync(targetDir)) return null;
    const dirKey = normalizeDirKey(targetDir);
    const index = dirIndex || this._buildDirectoryMarkdownIndex(targetDir);
    const candidateNames = [];

    if (legacyBinding && legacyBinding.noteFile) {
      const lbBase = path.basename(legacyBinding.noteFile);
      const hit = index.filesByLower.get(lbBase.toLowerCase());
      if (hit) candidateNames.push(hit);
    }

    if (paper) {
      const expected100 = buildLegacy100NoteFileName(paper);
      const hit = index.filesByLower.get(expected100.toLowerCase());
      if (hit && !candidateNames.includes(hit)) candidateNames.push(hit);
    }

    const rawKey = sanitizeFilename((paper && paper.key) || '', 16);
    if (rawKey) {
      const suffixMatches = index.unscopedByLowerKey.get(rawKey.toLowerCase()) || [];
      if (suffixMatches.length === 1 && !candidateNames.includes(suffixMatches[0])) {
        candidateNames.push(suffixMatches[0]);
      }
    }

    for (const fileName of candidateNames) {
      const candPath = path.join(targetDir, fileName);
      if (
        this._verifyLegacyCandidateFile(candPath, paper, {
          legacyBinding,
          hasLegacyBinding,
          dirKey,
          targetPaperId,
        })
      ) {
        return candPath;
      }
    }
    return null;
  }

  /**
   * Auto-migrate legacy 1.0.0 single-key bindings ("zotero:<KEY>") to library-scoped IDs
   * ("zotero:<libraryID>:<KEY>") ONLY when <KEY> uniquely matches a single item across all loaded libraries.
   * Builds at most ONE directory index per invocation (`O(1)` lookup per item) and checks front-matter `paper_id`
   * so unrelated files sharing a suffix (`OtherTopic_UNIQUE01.md`) are NEVER falsely claimed.
   */
  migrateLegacyZoteroBindings(zoteroItems = []) {
    const bindings = { ...this.bindings };
    const byKey = new Map();
    for (const item of zoteroItems) {
      if (!item || item.source !== 'zotero' || !item.key) continue;
      if (!byKey.has(item.key)) byKey.set(item.key, []);
      byKey.get(item.key).push(item);
    }

    let changed = false;
    const activeDir = this.config.notesDir;
    const activeDirKey = normalizeDirKey(activeDir);
    let dirIndex = null;
    const getDirIndex = () => {
      if (!dirIndex) {
        dirIndex = this._buildDirectoryMarkdownIndex(activeDir);
      }
      return dirIndex;
    };

    // Pass 1: Migrate explicit `zotero:<KEY>` legacy binding records
    for (const bindingKey of Object.keys(bindings)) {
      const m = bindingKey.match(/^zotero:([^:]+)$/);
      if (!m) continue;
      const itemKey = m[1];
      const matches = byKey.get(itemKey) || [];
      if (matches.length !== 1) continue;

      const matchedItem = matches[0];
      const targetId = matchedItem.id;
      if (!targetId || targetId === bindingKey) continue;

      const legacyBinding = bindings[bindingKey] || {};
      const existingTarget = bindings[targetId] || {};

      // Carry over non-file metadata (sessions, lastPage, scale), but ONLY carry over `noteFile` / `noteFilesByDir`
      // after verifying the file does not have a conflicting or indeterminate front-matter identity!
      const verifiedLegacyDirMap = {};
      for (const [dKey, mappedName] of Object.entries(legacyBinding.noteFilesByDir || {})) {
        if (dKey === activeDirKey) continue;
        verifiedLegacyDirMap[dKey] = mappedName;
      }

      const merged = {
        ...legacyBinding,
        ...existingTarget,
        noteFile: existingTarget.noteFile || null,
        unambiguousLegacyKey: true,
        sessions: {
          ...(legacyBinding.sessions || {}),
          ...(existingTarget.sessions || {}),
        },
        noteFilesByDir: {
          ...verifiedLegacyDirMap,
          ...(existingTarget.noteFilesByDir || {}),
        },
      };

      const targetMapped = merged.noteFilesByDir[activeDirKey];
      const targetMappedBase = targetMapped ? path.basename(targetMapped) : '';
      let targetMappedValid = false;
      if (targetMappedBase && getDirIndex().filesByLower.has(targetMappedBase.toLowerCase())) {
        const targetMappedPath = path.join(activeDir, targetMappedBase);
        targetMappedValid = this._verifyLegacyCandidateFile(targetMappedPath, matchedItem, {
          legacyBinding: existingTarget,
          hasLegacyBinding: true,
          dirKey: activeDirKey,
          targetPaperId: targetId,
        });
        if (!targetMappedValid) {
          delete merged.noteFilesByDir[activeDirKey];
          if (merged.noteFile && compareFileNames(path.basename(merged.noteFile), targetMappedBase)) {
            merged.noteFile = null;
          }
        }
      }

      if (!targetMappedValid) {
        const verifiedLegacyPath = this._findVerifiedLegacyNoteInDir(
          matchedItem,
          legacyBinding,
          activeDir,
          targetId,
          { hasLegacyBinding: true, dirIndex: getDirIndex() }
        );
        if (verifiedLegacyPath) {
          const baseName = path.basename(verifiedLegacyPath);
          merged.noteFile = baseName;
          merged.noteFilesByDir[activeDirKey] = baseName;
        }
      }

      bindings[targetId] = merged;
      delete bindings[bindingKey];
      changed = true;
    }

    // Pass 2: Single-index lookup for orphaned 1.0.0 Markdown files that explicitly carry
    // `paper_id: "zotero:<KEY>"` or `paper_id: "zotero:<lib>:<KEY>"` in front matter (zero extra readdirSync calls!)
    const idx = getDirIndex();
    if (idx.unscopedByLowerKey.size > 0) {
      for (const [itemKey, matches] of byKey.entries()) {
        if (matches.length !== 1) continue;
        const rawKey = sanitizeFilename(itemKey, 16);
        if (!rawKey || !idx.unscopedByLowerKey.has(rawKey.toLowerCase())) continue;

        const item = matches[0];
        const b = bindings[item.id];
        const mapped = b && b.noteFilesByDir && b.noteFilesByDir[activeDirKey];
        const mappedBase = mapped ? path.basename(mapped) : '';
        if (mappedBase && idx.filesByLower.has(mappedBase.toLowerCase())) continue;

        const hasPriorLegacyFlag = Boolean(b && b.unambiguousLegacyKey);
        const verifiedLegacyPath = this._findVerifiedLegacyNoteInDir(item, b, activeDir, item.id, {
          hasLegacyBinding: hasPriorLegacyFlag,
          dirIndex: idx,
        });
        if (verifiedLegacyPath) {
          const baseName = path.basename(verifiedLegacyPath);
          const prev = bindings[item.id] || this.getBinding(item.id);
          bindings[item.id] = {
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
    }

    if (changed) {
      this.store.persistBindings(bindings);
    }
    return changed;
  }

  validateExplicitNoteTarget(paper, explicitPath, explicitDir) {
    if (explicitPath && explicitDir) {
      const pathParentKey = normalizeDirKey(path.dirname(path.resolve(explicitPath)));
      const expectedDirKey = normalizeDirKey(explicitDir);
      if (pathParentKey !== expectedDirKey) {
        throw new Error('目标笔记文件路径与所属笔记目录不一致，已阻断跨目录写入');
      }
    }

    const effectiveDir =
      explicitDir || (explicitPath ? path.dirname(path.resolve(explicitPath)) : this.config.notesDir);
    const dirKey = normalizeDirKey(effectiveDir);

    if (explicitPath) {
      const resolvedPath = path.resolve(explicitPath);
      const baseName = path.basename(resolvedPath);
      if (this._isNoteFileClaimedByOtherPaper(dirKey, baseName, paper.id)) {
        throw new Error('目标笔记文件已归属其他文献，已拒绝覆盖写入');
      }
      const binding = this.getBinding(paper.id);
      const mappedInDir = binding.noteFilesByDir && binding.noteFilesByDir[dirKey];
      if (mappedInDir && !compareFileNames(path.basename(mappedInDir), baseName)) {
        throw new Error('目标笔记文件与当前文献在该目录下的映射不一致，已拒绝写入');
      }
      if (fs.existsSync(resolvedPath)) {
        let isRegularFile = false;
        try {
          isRegularFile = fs.statSync(resolvedPath).isFile();
        } catch (_) {}
        if (isRegularFile) {
          const fm = readMarkdownFrontMatterIdentity(resolvedPath);
          const legacyId = paper && paper.key ? `zotero:${paper.key}` : '';
          const verdict = classifyFrontMatterOwnership(fm, paper.id, legacyId);
          if (verdict === 'conflict') {
            throw new Error(
              `目标笔记文件归属文献 (${fm.paperId}) 与当前文献 (${paper.id}) 不一致，已拒绝写入`
            );
          }
          if (verdict === 'indeterminate') {
            throw new Error(
              `目标笔记文件头状态异常 (${fm.status}) 无法确认文献归属，已保留原件并拒绝写入`
            );
          }
        }
      }
    }

    return effectiveDir;
  }

  resolveNotePath(paper, targetNotesDir = this.config.notesDir, options = {}) {
    const fmMaxBytes = options.frontMatterMaxBytes || DEFAULT_FRONT_MATTER_MAX_BYTES;
    const dirKey = normalizeDirKey(targetNotesDir);
    const binding = this.getBinding(paper.id);
    const legacyId = paper && paper.key ? `zotero:${paper.key}` : '';
    const dirMapped = binding.noteFilesByDir && binding.noteFilesByDir[dirKey];

    if (dirMapped) {
      const candidate = path.isAbsolute(dirMapped) ? dirMapped : path.join(targetNotesDir, dirMapped);
      if (fs.existsSync(candidate)) {
        const fm = readMarkdownFrontMatterIdentity(candidate, { maxBytes: fmMaxBytes });
        const verdict = classifyFrontMatterOwnership(fm, paper.id, legacyId);
        if (verdict !== 'conflict' && verdict !== 'indeterminate') {
          return candidate;
        }
      }
    }

    // Legacy single noteFile compatibility: allowed for local items, libraryID=1, or uniquely migrated non-1 library record
    if (
      binding.noteFile &&
      (binding.unambiguousLegacyKey || !paper.libraryID || Number(paper.libraryID) === 1)
    ) {
      const legacyCandidate = path.isAbsolute(binding.noteFile)
        ? binding.noteFile
        : path.join(targetNotesDir, binding.noteFile);
      if (
        fs.existsSync(legacyCandidate) &&
        this._verifyLegacyCandidateFile(legacyCandidate, paper, {
          legacyBinding: binding,
          hasLegacyBinding: true,
          dirKey,
          targetPaperId: paper.id,
        })
      ) {
        const fm = readMarkdownFrontMatterIdentity(legacyCandidate, { maxBytes: fmMaxBytes });
        const verdict = classifyFrontMatterOwnership(fm, paper.id, legacyId);
        if (verdict !== 'conflict' && verdict !== 'indeterminate') {
          this.updateBinding(paper.id, {
            noteFilesByDir: { [dirKey]: path.basename(legacyCandidate) },
          });
          return legacyCandidate;
        }
      }
    }

    if (binding.unambiguousLegacyKey) {
      const verifiedInTarget = this._findVerifiedLegacyNoteInDir(
        paper,
        binding,
        targetNotesDir,
        paper.id,
        { hasLegacyBinding: true }
      );
      if (verifiedInTarget) {
        const fm = readMarkdownFrontMatterIdentity(verifiedInTarget, { maxBytes: fmMaxBytes });
        const verdict = classifyFrontMatterOwnership(fm, paper.id, legacyId);
        if (verdict !== 'conflict' && verdict !== 'indeterminate') {
          const baseName = path.basename(verifiedInTarget);
          this.updateBinding(paper.id, {
            noteFile: baseName,
            noteFilesByDir: { [dirKey]: baseName },
          });
          return verifiedInTarget;
        }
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

    const stem = parts.join('_');
    let fileName = `${stem}.md`;
    const isUnsafeExistingFile = (candFile) => {
      const candPath = path.join(targetNotesDir, candFile);
      if (this._isNoteFileClaimedByOtherPaper(dirKey, candFile, paper.id)) {
        return true;
      }
      if (!fs.existsSync(candPath)) {
        return false;
      }
      const fm = readMarkdownFrontMatterIdentity(candPath, { maxBytes: fmMaxBytes });
      const verdict = classifyFrontMatterOwnership(fm, paper.id, legacyId);
      return verdict === 'conflict' || verdict === 'indeterminate';
    };

    if (isUnsafeExistingFile(fileName)) {
      const idHash = crypto.createHash('sha1').update(String(paper.id)).digest('hex').slice(0, 6);
      fileName = `${stem}_${idHash}.md`;
      let seq = 2;
      while (isUnsafeExistingFile(fileName)) {
        fileName = `${stem}_${idHash}_${seq++}.md`;
      }
    }

    this.updateBinding(paper.id, {
      noteFile: fileName,
      noteFilesByDir: { [dirKey]: fileName },
    });
    return path.join(targetNotesDir, fileName);
  }
}

module.exports = { NotePaths, sanitizeFilename, buildPaperStorageSlug, normalizeDirKey };
