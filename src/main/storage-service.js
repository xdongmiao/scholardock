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

function compareFileNames(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  return process.platform === 'win32' ? s1.toLowerCase() === s2.toLowerCase() : s1 === s2;
}

const DEFAULT_FRONT_MATTER_MAX_BYTES = 65536;

function computeNoteContentVersion(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function parseYamlIdentityBlock(yamlBlock) {
  if (!yamlBlock) {
    return { paperId: '', title: '', doi: '' };
  }
  const parseField = (fieldName) => {
    const re = new RegExp(`^${fieldName}:\\s*(.+)$`, 'm');
    const m = yamlBlock.match(re);
    if (!m) return '';
    let val = m[1].trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1).replace(/\\"/g, '"');
    }
    return val.trim();
  };
  return {
    paperId: parseField('paper_id'),
    title: parseField('title'),
    doi: parseField('doi'),
  };
}

/**
 * Explicit 5-state YAML front-matter reader (`no-front-matter`, `parsed`, `truncated-eof`, `exceeded-limit`, `read-error`).
 * Reads 4 KB initially and expands up to `maxBytes` (64 KB default) when a front-matter fence is open,
 * while still extracting complete newline-terminated `paper_id` fields on truncated or over-limit headers.
 */
function readMarkdownFrontMatterIdentity(filePath, { maxBytes = DEFAULT_FRONT_MATTER_MAX_BYTES } = {}) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return {
        status: 'read-error',
        hasFrontMatter: false,
        paperId: '',
        title: '',
        doi: '',
        error: 'not-a-regular-file',
      };
    }
    const fileSize = stat.size;
    if (fileSize <= 0) {
      return { status: 'no-front-matter', hasFrontMatter: false, paperId: '', title: '', doi: '' };
    }

    const firstLen = Math.min(fileSize, Math.min(4096, maxBytes));
    let buf = Buffer.alloc(firstLen);
    let totalRead = fs.readSync(fd, buf, 0, firstLen, 0);
    if (totalRead <= 0) {
      return { status: 'no-front-matter', hasFrontMatter: false, paperId: '', title: '', doi: '' };
    }

    let head = buf.subarray(0, totalRead).toString('utf8').replace(/^\uFEFF/, '');
    if (/^---[ \t]*$/.test(head) && totalRead >= fileSize) {
      return { status: 'truncated-eof', hasFrontMatter: true, paperId: '', title: '', doi: '' };
    }
    const openMatch = head.match(/^---[ \t]*\r?\n/);
    if (!openMatch) {
      return { status: 'no-front-matter', hasFrontMatter: false, paperId: '', title: '', doi: '' };
    }

    const findCloseFence = (textAfterOpen, reachedEof) =>
      reachedEof
        ? textAfterOpen.match(/(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/)
        : textAfterOpen.match(/(?:^|\r?\n)---[ \t]*\r?\n/);

    let afterOpen = head.slice(openMatch[0].length);
    let reachedEof = totalRead >= fileSize;
    let endMatch = findCloseFence(afterOpen, reachedEof);

    if (!endMatch && !reachedEof && totalRead < maxBytes) {
      const targetLen = Math.min(fileSize, maxBytes);
      const larger = Buffer.alloc(targetLen);
      buf.copy(larger, 0, 0, totalRead);
      const extra = fs.readSync(fd, larger, totalRead, targetLen - totalRead, totalRead);
      totalRead += Math.max(0, extra);
      buf = larger;
      head = buf.subarray(0, totalRead).toString('utf8').replace(/^\uFEFF/, '');
      afterOpen = head.slice(openMatch[0].length);
      reachedEof = totalRead >= fileSize;
      endMatch = findCloseFence(afterOpen, reachedEof);
    }

    if (endMatch) {
      const yamlBlock = afterOpen.slice(0, endMatch.index);
      return {
        status: 'parsed',
        hasFrontMatter: true,
        ...parseYamlIdentityBlock(yamlBlock),
      };
    }

    if (reachedEof) {
      return {
        status: 'truncated-eof',
        hasFrontMatter: true,
        ...parseYamlIdentityBlock(afterOpen),
      };
    }

    // Header exceeded `maxBytes` without closing `---`: only parse complete `\n`-terminated lines
    const lastNl = afterOpen.lastIndexOf('\n');
    const completePrefix = lastNl >= 0 ? afterOpen.slice(0, lastNl) : '';
    return {
      status: 'exceeded-limit',
      hasFrontMatter: true,
      ...parseYamlIdentityBlock(completePrefix),
    };
  } catch (err) {
    return {
      status: 'read-error',
      hasFrontMatter: false,
      paperId: '',
      title: '',
      doi: '',
      error: err.message || String(err),
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (_) {}
    }
  }
}

/**
 * Classify file ownership against `(targetPaperId, legacyId)`:
 * - `'owned'`: verified `paper_id` matches `targetPaperId` or `legacyId` on a valid/complete line.
 * - `'conflict'`: explicit `paper_id` belongs to a DIFFERENT paper (hard veto!).
 * - `'indeterminate'`: read error, truncated unclosed header, or header exceeded limit with no matching `paper_id`
 *   (must preserve original file untouched and create/use a separate note file!).
 * - `'headerless'`: cleanly read file with either no front matter or a closed front matter containing no `paper_id`.
 */
function classifyFrontMatterOwnership(fm, targetPaperId, legacyId = '') {
  if (!fm || fm.status === 'read-error') {
    return 'indeterminate';
  }
  const matchesSelf =
    Boolean(fm.paperId) &&
    (fm.paperId === targetPaperId || (Boolean(legacyId) && fm.paperId === legacyId));

  if (fm.paperId && !matchesSelf) {
    return 'conflict';
  }
  if (matchesSelf) {
    return fm.status === 'truncated-eof' ? 'indeterminate' : 'owned';
  }
  if (fm.status === 'no-front-matter' || fm.status === 'parsed') {
    return 'headerless';
  }
  return 'indeterminate';
}

/**
 * Validate proposed in-memory Markdown note text BEFORE writing to disk so an in-progress
 * unclosed YAML fence (`---` edited to `--`) never corrupts the on-disk file or locks out
 * subsequent valid edits once the user finishes typing `---`.
 */
function inspectMarkdownContentFrontMatter(
  content,
  { maxBytes = DEFAULT_FRONT_MATTER_MAX_BYTES } = {}
) {
  const normalized = String(content ?? '').replace(/^\uFEFF/, '');
  if (!normalized) {
    return { status: 'no-front-matter', hasFrontMatter: false, paperId: '', title: '', doi: '' };
  }
  if (/^---[ \t]*$/.test(normalized)) {
    return { status: 'truncated-eof', hasFrontMatter: true, paperId: '', title: '', doi: '' };
  }
  const openMatch = normalized.match(/^---[ \t]*\r?\n/);
  if (!openMatch) {
    return { status: 'no-front-matter', hasFrontMatter: false, paperId: '', title: '', doi: '' };
  }

  const rawBuf = Buffer.from(normalized, 'utf8');
  const reachedEof = rawBuf.length <= maxBytes;
  const head = reachedEof ? normalized : rawBuf.subarray(0, maxBytes).toString('utf8');
  const afterOpen = head.slice(openMatch[0].length);
  const endMatch = reachedEof
    ? afterOpen.match(/(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/)
    : afterOpen.match(/(?:^|\r?\n)---[ \t]*\r?\n/);

  if (endMatch) {
    const yamlBlock = afterOpen.slice(0, endMatch.index);
    // Catch broken 2-dash fence line (`--` alone on a line) even if a Markdown `---` rule exists lower in body
    if (/^--[ \t]*$/m.test(yamlBlock)) {
      return {
        status: 'truncated-eof',
        hasFrontMatter: true,
        ...parseYamlIdentityBlock(yamlBlock),
      };
    }
    return {
      status: 'parsed',
      hasFrontMatter: true,
      ...parseYamlIdentityBlock(yamlBlock),
    };
  }

  if (reachedEof) {
    return {
      status: 'truncated-eof',
      hasFrontMatter: true,
      ...parseYamlIdentityBlock(afterOpen),
    };
  }

  const lastNl = afterOpen.lastIndexOf('\n');
  const completePrefix = lastNl >= 0 ? afterOpen.slice(0, lastNl) : '';
  return {
    status: 'exceeded-limit',
    hasFrontMatter: true,
    ...parseYamlIdentityBlock(completePrefix),
  };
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

      this.bindings[targetId] = merged;
      delete this.bindings[bindingKey];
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
        const b = this.bindings[item.id];
        const mapped = b && b.noteFilesByDir && b.noteFilesByDir[activeDirKey];
        const mappedBase = mapped ? path.basename(mapped) : '';
        if (mappedBase && idx.filesByLower.has(mappedBase.toLowerCase())) continue;

        const hasPriorLegacyFlag = Boolean(b && b.unambiguousLegacyKey);
        const verifiedLegacyPath = this._findVerifiedLegacyNoteInDir(
          item,
          b,
          activeDir,
          item.id,
          { hasLegacyBinding: hasPriorLegacyFlag, dirIndex: idx }
        );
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

  _validateExplicitNoteTarget(paper, explicitPath, explicitDir) {
    if (explicitPath && explicitDir) {
      const pathParentKey = normalizeDirKey(path.dirname(path.resolve(explicitPath)));
      const expectedDirKey = normalizeDirKey(explicitDir);
      if (pathParentKey !== expectedDirKey) {
        throw new Error('目标笔记文件路径与所属笔记目录不一致，已阻断跨目录写入');
      }
    }

    const effectiveDir =
      explicitDir ||
      (explicitPath ? path.dirname(path.resolve(explicitPath)) : this.config.notesDir);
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
        diskVersion: computeNoteContentVersion(content),
      };
    });
  }

  _allocateConflictCopyPath(notePath, contentVersion, requestedConflictPath = '') {
    const dir = path.dirname(notePath);
    if (requestedConflictPath) {
      const resolvedReq = path.resolve(String(requestedConflictPath));
      if (
        normalizeDirKey(path.dirname(resolvedReq)) === normalizeDirKey(dir) &&
        /\.conflict-\d{8}-\d{6}-[0-9a-f]{6}/i.test(path.basename(resolvedReq))
      ) {
        return resolvedReq;
      }
    }
    const ext = path.extname(notePath) || '.md';
    const stem = path.basename(notePath, ext);
    const now = new Date();
    const pad2 = (n) => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(
      now.getHours()
    )}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
    const shortHash = String(contentVersion || '000000').slice(0, 6);
    let candidate = path.join(dir, `${stem}.conflict-${ts}-${shortHash}${ext}`);
    let seq = 2;
    while (fs.existsSync(candidate)) {
      candidate = path.join(dir, `${stem}.conflict-${ts}-${shortHash}-${seq++}${ext}`);
    }
    return candidate;
  }

  saveNote(paper, content, options = {}) {
    if (!paper || !paper.id) return Promise.reject(new Error('无效的文献对象'));
    const explicitPath = options && options.expectedNotePath ? String(options.expectedNotePath) : '';
    const explicitDir =
      options && options.expectedNotesDir && String(options.expectedNotesDir).trim()
        ? path.resolve(String(options.expectedNotesDir).trim())
        : '';
    const baseVersion = options && options.baseVersion ? String(options.baseVersion) : '';
    const requestedConflictPath =
      options && options.conflictCopyPath ? String(options.conflictCopyPath) : '';

    return this._enqueueNoteOp(paper.id, async () => {
      const contentStr = String(content ?? '');
      const proposedFm = inspectMarkdownContentFrontMatter(contentStr);
      const legacyId = paper && paper.key ? `zotero:${paper.key}` : '';
      if (proposedFm.status === 'truncated-eof') {
        const err = new Error('YAML 文件头尚未闭合（缺少结束 ---），已暂存草稿并保留磁盘上次有效版本');
        err.code = 'INCOMPLETE_FRONT_MATTER';
        throw err;
      }
      if (proposedFm.status === 'exceeded-limit') {
        const err = new Error('YAML 文件头超过安全上限（64 KB）或未闭合，已暂存草稿并保留磁盘上次有效版本');
        err.code = 'INCOMPLETE_FRONT_MATTER';
        throw err;
      }
      if (classifyFrontMatterOwnership(proposedFm, paper.id, legacyId) === 'conflict') {
        const err = new Error(
          `拟保存内容的 YAML paper_id (${proposedFm.paperId}) 与当前文献 (${paper.id}) 不一致，已拒绝写入`
        );
        err.code = 'FRONT_MATTER_CONFLICT';
        throw err;
      }

      const targetDir = this._validateExplicitNoteTarget(paper, explicitPath, explicitDir);
      const notePath = explicitPath || this.resolveNotePath(paper, targetDir);
      ensureDir(path.dirname(notePath));

      const newVersion = computeNoteContentVersion(contentStr);

      if (baseVersion && fs.existsSync(notePath)) {
        const liveDiskContent = await fsp.readFile(notePath, 'utf8');
        const liveDiskVersion = computeNoteContentVersion(liveDiskContent);
        if (liveDiskVersion === newVersion) {
          return {
            notePath,
            notesDir: path.dirname(notePath),
            savedAt: new Date().toISOString(),
            diskVersion: liveDiskVersion,
            conflict: false,
          };
        }
        if (liveDiskVersion !== baseVersion) {
          const conflictCopyPath = this._allocateConflictCopyPath(
            notePath,
            newVersion,
            requestedConflictPath
          );
          await fsp.writeFile(conflictCopyPath, contentStr, 'utf8');
          return {
            notePath,
            notesDir: path.dirname(notePath),
            savedAt: new Date().toISOString(),
            diskVersion: liveDiskVersion,
            conflict: true,
            conflictCopyPath,
            conflictCopyVersion: newVersion,
          };
        }
      }

      await fsp.writeFile(notePath, contentStr, 'utf8');
      return {
        notePath,
        notesDir: path.dirname(notePath),
        savedAt: new Date().toISOString(),
        diskVersion: newVersion,
        conflict: false,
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
      const activeDir = this._validateExplicitNoteTarget(paper, explicitPath, explicitDir);
      ensureDir(activeDir);
      const notePath = explicitPath || this.resolveNotePath(paper, activeDir);
      ensureDir(path.dirname(notePath));

      let current = '';
      let previousDiskVersion = '';
      if (fs.existsSync(notePath)) {
        current = await fsp.readFile(notePath, 'utf8');
        previousDiskVersion = computeNoteContentVersion(current);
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
        previousDiskVersion,
        diskVersion: computeNoteContentVersion(updated),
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
  computeNoteContentVersion,
  readMarkdownFrontMatterIdentity,
  inspectMarkdownContentFrontMatter,
  classifyFrontMatterOwnership,
};
