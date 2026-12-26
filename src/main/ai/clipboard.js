'use strict';

const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const fileUriList = (file) => pathToFileURL(file).href + '\r\n';
const { clipboard } = require('electron');
const execFile = require('node:util').promisify(require('node:child_process').execFile);

async function writeFileToSystemClipboard(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`文件不存在: ${filePath}`);
  }
  if (process.platform === 'win32') {
    await execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Sta',
        '-Command',
        'Set-Clipboard -LiteralPath $env:SD_CLIP_FILE',
      ],
      {
        windowsHide: true,
        timeout: 8000,
        env: { ...process.env, SD_CLIP_FILE: filePath },
      }
    );
    return { method: 'win32-cf-hdrop', ok: true };
  }
  if (process.platform === 'darwin') {
    await execFile(
      'osascript',
      ['-e', `set the clipboard to (POSIX file ${JSON.stringify(filePath)})`],
      { timeout: 5000 }
    );
    return { method: 'macos-nsfilenames', ok: true };
  }
  const uri = fileUriList(filePath);
  clipboard.writeBuffer('text/uri-list', Buffer.from(uri, 'utf8'));
  return { method: 'linux-uri-list', ok: true };
}

function createSystemClipboardAdapter() {
  return {
    isSystemClipboard: true,
    readText: () => clipboard.readText(),
    writeText: (text) => clipboard.writeText(String(text || '')),
    writeImage: (img) => clipboard.writeImage(img),
    writeFileDrop: (filePath) => writeFileToSystemClipboard(filePath),
    pasteToWebContents: async (wc) => {
      wc.paste();
    },
  };
}

module.exports = { createSystemClipboardAdapter, fileUriList };
