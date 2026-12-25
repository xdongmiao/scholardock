'use strict';

const fs = require('node:fs');
const path = require('node:path');

function localAbsolute(value) {
  if (
    typeof value !== 'string' ||
    !value ||
    /[\0-\x1f]/.test(value) ||
    /^[\\/]{2}/.test(value) ||
    !path.isAbsolute(value)
  )
    return false;
  if (process.platform === 'win32') {
    if (!/^[a-z]:[\\/]/i.test(value)) return false;
    if (/[<>:"|?*]/.test(value.slice(2))) return false;
    if (
      value
        .slice(3)
        .split(/[\\/]/)
        .some((part) => /[ .]$/.test(part) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))
    )
      return false;
  }
  return true;
}

// Only a drive-letter target can be stripped of a Windows NT namespace.
// In particular, never turn an extended UNC path into a relative path.
function linkTarget(raw) {
  if (process.platform !== 'win32') {
    if (/^[\\/]{2}|^\\\?\?\\/.test(raw)) throw new Error('不允许网络或设备链接');
    return raw;
  }
  const target = raw.replace(/\//g, '\\');
  if (target.startsWith('\\\\?\\') || target.startsWith('\\??\\')) {
    const plain = target.slice(4);
    if (!/^[a-z]:\\/i.test(plain)) throw new Error('不允许网络或设备链接');
    return plain;
  }
  return target;
}

let getDriveType;
function localRoot(root) {
  if (!localAbsolute(root)) throw new Error('需要本地绝对路径');
  if (process.platform === 'win32') {
    // A mapped network drive also has a drive letter. Check the volume
    // before looking up any file or directory on it.
    getDriveType ??= require('koffi')
      .load('kernel32.dll')
      .func('uint32_t __stdcall GetDriveTypeW(const char16_t *)');
    // Accept removable, fixed, optical and RAM drives. Reject unknown volumes.
    if (![2, 3, 5, 6].includes(getDriveType(root))) throw new Error('需要本地磁盘');
  }
  return root;
}

function verifiedRealPath(file, directory) {
  const real = linkTarget(fs.realpathSync.native(file));
  if (!localAbsolute(real)) throw new Error('路径不在本地');
  if (path.parse(real).root !== path.parse(file).root) localRoot(path.parse(real).root);
  const stat = fs.statSync(real);
  if (!(directory ? stat.isDirectory() : stat.isFile())) throw new Error('文件类型无效');
  return real;
}

// PDFs and the selected notes root may reside under a local mount. Resolve
// links one component at a time, including links in the target itself. The
// parent of a relative link is the physical directory reached so far.
function checkedLocalPath(value, directory = false) {
  if (!localAbsolute(value)) throw new Error('需要本地绝对路径');
  const full = path.resolve(value);
  let current = localRoot(path.parse(full).root);
  const remaining = full.slice(current.length).split(path.sep).reverse();
  let hops = 0;
  while (remaining.length) {
    const part = remaining.pop();
    if (!part || part === '.') continue;
    if (part === '..') {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, part);
    if (hops && !localAbsolute(next)) throw new Error('无效的链接路径');
    if (!fs.lstatSync(next).isSymbolicLink()) {
      current = next;
      continue;
    }
    if (++hops > 40) throw new Error('链接层数过多或存在循环');
    const target = linkTarget(fs.readlinkSync(next));
    const root = path.parse(target).root;
    if (root) current = localRoot(root);
    remaining.push(...target.slice(root.length).split(path.sep).reverse());
  }
  return verifiedRealPath(current, directory);
}

function strictChild(root, file) {
  if (!localAbsolute(file)) throw new Error('图片路径无效');
  const rel = path.relative(root, file);
  if (!rel || rel.split(path.sep)[0] === '..' || path.isAbsolute(rel)) throw new Error('图片越界');
  return rel;
}

// The caller supplies the already resolved vault root. Unlike the root,
// no child link may be followed, even one pointing back inside the vault.
function checkedVaultPath(root, file, directory = false) {
  const relative = strictChild(root, file);
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error('笔记目录内不能使用符号链接或目录联接');
  }
  const real = verifiedRealPath(current, directory);
  strictChild(root, real);
  return real;
}

function requirePdf(value) {
  try {
    if (typeof value === 'string' && /\.pdf$/i.test(value)) {
      const file = checkedLocalPath(value);
      if (path.extname(file).toLowerCase() === '.pdf') return file;
    }
  } catch {}
  throw new Error('请选择存在的本地 PDF 文件');
}

function isLocalPdf(value) {
  try {
    requirePdf(value);
    return true;
  } catch {
    return false;
  }
}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function imageFormat(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return 'jpeg';
  if (/^GIF8[79]a/.test(buffer.toString('ascii', 0, 6))) return 'gif';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP')
    return 'webp';
  return '';
}

function imageRelativePath(src) {
  if (typeof src !== 'string' || !src || src.length > 4096) throw new Error('无效图片路径');
  function validate(value) {
    const rel = value.replace(/\\/g, '/');
    if (/^[/\s]/.test(rel) || /[:?#\x00-\x1f\x7f-\x9f]/.test(rel) || rel.split('/').includes('..')) {
      throw new Error('只允许笔记目录内的相对图片路径');
    }
    return rel;
  }
  const raw = validate(src);
  // Preserve a literal %, decode URL-encoded bytes exactly once and never
  // fall back to unchecked input when an encoded UTF-8 sequence is invalid.
  let decoded;
  try {
    decoded = decodeURIComponent(raw.replace(/%(?![\da-f]{2})/gi, '%25'));
  } catch {
    throw new Error('图片路径编码无效');
  }
  const rel = validate(decoded);
  if (!/\.(png|jpe?g|webp|gif)$/i.test(rel)) throw new Error('图片路径格式无效');
  return rel;
}

async function readNoteImage(notesDir, src) {
  const rel = imageRelativePath(src);
  const root = checkedLocalPath(notesDir, true);
  const file = checkedVaultPath(root, path.resolve(root, rel));
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) throw new Error('不支持的图片文件');
    const buf = await handle.readFile();
    const format = imageFormat(buf);
    if (!format || buf.length > MAX_IMAGE_BYTES) throw new Error('不支持的图片格式');
    return 'data:image/' + format + ';base64,' + buf.toString('base64');
  } finally {
    await handle.close();
  }
}

module.exports = {
  requirePdf,
  isLocalPdf,
  checkedLocalPath,
  checkedVaultPath,
  readNoteImage,
  MAX_IMAGE_BYTES,
  imageFormat,
};
