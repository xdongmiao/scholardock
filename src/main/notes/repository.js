'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const {
  computeNoteContentVersion: version,
  inspectMarkdownContentFrontMatter,
  classifyFrontMatterOwnership,
} = require('./identity');
const { normalizeDirKey } = require('./paths');
const { commit, createExclusive, readExisting } = require('./file-commit');
const initialNote = require('./template');

function validateText(paper, content) {
  const header = inspectMarkdownContentFrontMatter(content);
  const legacy = paper.source === 'zotero' && paper.key ? 'zotero:' + paper.key : '';
  if (header.status === 'truncated-eof' || header.status === 'exceeded-limit') {
    const error = new Error(
      header.status === 'truncated-eof'
        ? 'YAML 文件头尚未闭合（缺少结束 ---），已保留上次有效版本'
        : 'YAML 文件头超过 64 KB 或未闭合，已保留上次有效版本'
    );
    throw Object.assign(error, { code: 'INCOMPLETE_FRONT_MATTER' });
  }
  if (classifyFrontMatterOwnership(header, paper.id, legacy) === 'conflict') {
    const error = new Error('拟保存内容的 YAML paper_id 与当前文献不一致，已拒绝写入');
    throw Object.assign(error, { code: 'FRONT_MATTER_CONFLICT' });
  }
}

function conflictName(file) {
  const ext = path.extname(file);
  const stem = path.basename(file, ext);
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  return path.join(
    path.dirname(file),
    stem +
      '.conflict-' +
      stamp.slice(0, 8) +
      '-' +
      stamp.slice(8) +
      '-' +
      randomBytes(5).toString('hex') +
      (ext || '.md')
  );
}

class NoteRepository {
  constructor(paths) {
    this.paths = paths;
    this.queues = new Map();
    // A request can only reuse a conflict file issued for the same document.
    this.copies = new Map();
  }

  enqueue(paper, task) {
    if (!paper || !paper.id) return Promise.reject(new Error('无效的文献对象'));
    const key = paper.id;
    const run = (this.queues.get(key) || Promise.resolve()).then(task);
    const finish = () => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    };
    const settled = run.then(finish, finish);
    this.queues.set(key, settled);
    return run;
  }

  async flush() {
    while (this.queues.size) await Promise.all(this.queues.values());
  }

  target(paper, options) {
    const file = options.expectedNotePath ? path.resolve(options.expectedNotePath) : '';
    const dir = options.expectedNotesDir ? path.resolve(options.expectedNotesDir) : '';
    const root = this.paths.validateExplicitNoteTarget(paper, file, dir);
    return file || this.paths.resolveNotePath(paper, root);
  }

  open(paper, options = {}) {
    return this.enqueue(paper, async () => {
      const notesDir = this.paths.config.notesDir;
      await fsp.mkdir(notesDir, { recursive: true });
      const notePath = this.paths.resolveNotePath(paper, notesDir);
      if (!fs.existsSync(notePath)) await createExclusive(notePath, initialNote(paper));

      const requestedCopy = options.conflictCopyPath;
      const known = requestedCopy && this.conflictFor(paper, notePath, requestedCopy);
      if (known && fs.existsSync(known.file)) {
        const content = await fsp.readFile(known.file, 'utf8');
        validateText(paper, content);
        return {
          notePath,
          notesDir,
          content,
          diskVersion: version(content),
          conflictCopyPath: known.file,
          // Preserve the last version ScholarDock itself confirmed. If the
          // copy changed in another editor, the next save will fork again.
          conflictCopyVersion: known.version,
          conflict: true,
        };
      }

      const content = await fsp.readFile(notePath, 'utf8');
      return { notePath, notesDir, content, diskVersion: version(content) };
    });
  }

  conflictFor(paper, notePath, file) {
    if (!file) return null;
    const known = this.copies.get(normalizeDirKey(file));
    if (known?.owner === JSON.stringify([paper.id, normalizeDirKey(notePath)])) return known;
    return null;
  }

  async writeConflict(paper, notePath, text, options) {
    const requested = options.conflictCopyPath;
    const known = this.conflictFor(paper, notePath, requested);
    const newVersion = version(text);
    const owner = JSON.stringify([paper.id, normalizeDirKey(notePath)]);
    if (
      known &&
      !known.next &&
      (!options.conflictCopyVersion || options.conflictCopyVersion === known.version)
    ) {
      const result = await commit(known.file, text, known.version);
      if (result.committed) {
        known.version = newVersion;
        known.content = text;
        return {
          conflictCopyPath: known.file,
          conflictCopyVersion: newVersion,
          recoveryPath: result.recoveryPath,
        };
      }
    }
    // A second editor changed the copy. Keep it and start a fresh one.
    for (let n = 0; n < 5; n++) {
      const copy = conflictName(notePath);
      if (await createExclusive(copy, text)) {
        const entry = { owner, version: newVersion, content: text, file: copy };
        this.copies.set(normalizeDirKey(copy), entry);
        if (known && !known.next) {
          known.next = entry;
          delete known.content;
        }
        return { conflictCopyPath: copy, conflictCopyVersion: newVersion };
      }
    }
    throw new Error('无法分配笔记冲突副本，请检查目录');
  }

  save(paper, content, options = {}) {
    return this.enqueue(paper, async () => {
      const text = String(content ?? '');
      validateText(paper, text);
      const notePath = this.target(paper, options);
      const notesDir = path.dirname(notePath);
      await fsp.mkdir(notesDir, { recursive: true });
      // Once a session has forked it keeps editing that copy, even if the
      // original returns to its former contents during an external sync.
      const result = options.conflictCopyPath
        ? { committed: false, liveVersion: options.baseVersion }
        : await commit(notePath, text, options.baseVersion);
      const common = { notePath, notesDir, savedAt: new Date().toISOString() };
      if (result.committed) {
        return {
          ...common,
          conflict: false,
          diskVersion: version(text),
          recoveryPath: result.recoveryPath,
        };
      }
      const copy = await this.writeConflict(paper, notePath, text, options);
      return { ...common, conflict: true, diskVersion: result.liveVersion, ...copy };
    });
  }

  append(paper, markdownBlock, options = {}) {
    return this.enqueue(paper, async () => {
      const target = await this.prepareAppend(paper, options);
      return this.appendPrepared(paper, markdownBlock, target);
    });
  }

  async prepareAppend(paper, options) {
    const expected = options.expectedNotePath;
    if (expected && path.extname(expected).toLowerCase() !== '.md') {
      throw new Error('只允许追加至 Markdown 笔记');
    }
    const dir =
      options.expectedNotesDir || (expected && path.dirname(expected)) || this.paths.config.notesDir;
    const key = normalizeDirKey(dir);
    const mapped = this.paths.getBinding(paper.id).noteFilesByDir?.[key];
    if (key !== normalizeDirKey(this.paths.config.notesDir) && !mapped) {
      throw new Error('目标目录未绑定当前文献，已拒绝追加');
    }
    const notePath = this.target(paper, options);
    const notesDir = path.dirname(notePath);
    await fsp.mkdir(notesDir, { recursive: true });
    const copy = options.conflictCopyPath;
    let known = copy && this.conflictFor(paper, notePath, copy);
    if (copy && !known) throw new Error('冲突副本已变更，请重新打开文献');
    // An earlier queued operation may already have forked this session.
    while (known?.next) known = known.next;
    const file = known?.file || notePath;
    const stat = await fsp.lstat(file).catch((err) => {
      if (err.code !== 'ENOENT') throw err;
      return null;
    });
    if (stat && !stat.isFile()) throw new Error('笔记目标必须是常规文件');
    const before = await readExisting(file);
    if (!before && copy) throw new Error('冲突副本已被移动，请先确认笔记位置');
    // When an issued copy has changed, the append will fork from our
    // verified draft, even if the other editor is midway through its YAML.
    validateText(paper, known?.content ?? before?.content ?? initialNote(paper));
    return { notePath, notesDir, file, before, known, copy };
  }

  async appendPrepared(paper, markdownBlock, target) {
    const { notePath, notesDir, file, before, known, copy } = target;
    const appendedBlock = String(markdownBlock || '').trim();
    const suffix = (text) =>
      (text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n') + appendedBlock + '\n';
    if (known) {
      // Extend our last confirmed draft. A changed copy is never opened for
      // append. Recheck at commit time too, after any screenshot I/O.
      const previousDiskVersion = known.version;
      const content = known.content + suffix(known.content);
      const result = await this.writeConflict(
        paper,
        notePath,
        content,
        before.version !== known.version
          ? {}
          : { conflictCopyPath: file, conflictCopyVersion: known.version }
      );
      if (result.conflictCopyPath !== file) {
        known.next = this.conflictFor(paper, notePath, result.conflictCopyPath);
        delete known.content;
      }
      return {
        notePath,
        notesDir,
        content,
        appendedBlock,
        previousDiskVersion,
        appendOnly: true,
        diskVersion: result.conflictCopyVersion,
        conflict: true,
        previousConflictCopyPath: copy,
        ...result,
      };
    }
    if (!before) await createExclusive(file, initialNote(paper));
    // Only append bytes at EOF on the primary note. Validate the opened
    // handle again in case another editor replaced the file after preparation.
    const handle = await fsp.open(file, fs.constants.O_RDWR | fs.constants.O_APPEND);
    let previousDiskVersion, expectedVersion;
    try {
      const latest = await handle.readFile('utf8');
      validateText(paper, latest);
      previousDiskVersion = version(latest);
      const payload = suffix(latest);
      expectedVersion = version(latest + payload);
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    const content = await fsp.readFile(file, 'utf8');
    if (!content.includes(appendedBlock)) throw new Error('追加期间笔记已被替换，请检查文件并重新追加');
    validateText(paper, content);
    const diskVersion = version(content);
    return {
      notePath,
      notesDir,
      content,
      appendedBlock,
      previousDiskVersion,
      diskVersion,
      appendOnly: diskVersion === expectedVersion,
    };
  }
}

module.exports = { NoteRepository };
