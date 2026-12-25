'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { parseDocument, isScalar } = require('yaml');

const DEFAULT_FRONT_MATTER_MAX_BYTES = 65536;

function computeNoteContentVersion(text) {
  return crypto
    .createHash('sha256')
    .update(String(text ?? ''), 'utf8')
    .digest('hex');
}

function parseYamlIdentityBlock(yamlBlock) {
  if (!yamlBlock) {
    return { paperId: '', title: '', doi: '' };
  }
  const parseField = (fieldName) => {
    // Parse only complete scalar lines. A partial or over-limit header must
    // still report an earlier paper_id without parsing unrelated YAML.
    const m = yamlBlock.match(new RegExp('^' + fieldName + ':[ \\t]*([^\\r\\n]*)', 'm'));
    if (!m) return '';
    const raw = m[1].trim();
    if (!/^["']/.test(raw)) return raw.replace(/(?:^|[ \t]+)#.*$/, '').trim();
    const doc = parseDocument(raw, { schema: 'failsafe', logLevel: 'silent' });
    // Keep an invalid quoted identity nonempty so it cannot be misclassified
    // as an unowned note. Never construct aliases, objects or custom tags.
    if (doc.errors.length || !isScalar(doc.contents)) return raw;
    return doc.contents.value;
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

    let head = buf
      .subarray(0, totalRead)
      .toString('utf8')
      .replace(/^\uFEFF/, '');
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
      head = buf
        .subarray(0, totalRead)
        .toString('utf8')
        .replace(/^\uFEFF/, '');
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
function inspectMarkdownContentFrontMatter(content, { maxBytes = DEFAULT_FRONT_MATTER_MAX_BYTES } = {}) {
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

module.exports = {
  DEFAULT_FRONT_MATTER_MAX_BYTES,
  computeNoteContentVersion,
  readMarkdownFrontMatterIdentity,
  inspectMarkdownContentFrontMatter,
  classifyFrontMatterOwnership,
};
