'use strict';

const fs = require('fs');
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
      aiProxyRules: '', // '' = follow system proxy, 'direct' = no proxy, or 'http://127.0.0.1:7897'
      activeAiProvider: 'gemini', // 'gemini' | 'chatgpt' | 'claude'
      autoSwitchPaperSession: true,
      autoBindNewSession: true,
      autoWatchClipboard: false,
      leftPaneWidth: 280,
      rightPaneWidth: 480,
      notesDrawerHeight: 230,
      notesDrawerOpen: true,
    };

    this.config = { ...this.defaultConfig, ...this._readJson(this.configPath, {}) };
    ensureDir(this.config.notesDir);

    this.bindings = this._readJson(this.bindingsPath, {});
    this.localLibrary = this._readJson(this.localLibraryPath, { collections: [], items: [] });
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

  getConfig() {
    return { ...this.config };
  }

  updateConfig(patch) {
    this.config = { ...this.config, ...patch };
    if (this.config.notesDir) {
      ensureDir(this.config.notesDir);
    }
    this._writeJson(this.configPath, this.config);
    return this.getConfig();
  }

  getBinding(paperId) {
    return (
      this.bindings[paperId] || {
        sessions: {},
        lastPage: 1,
        scale: 'page-width',
        noteFile: null,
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
    };
    // Remove nullified session keys cleanly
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

  resolveNotePath(paper) {
    const binding = this.getBinding(paper.id);
    if (binding.noteFile) {
      const candidate = path.isAbsolute(binding.noteFile)
        ? binding.noteFile
        : path.join(this.config.notesDir, binding.noteFile);
      if (fs.existsSync(candidate)) return candidate;
    }

    const firstAuthor = paper.authors && paper.authors.length ? paper.authors[0].split(/\s+/).pop() : '';
    const parts = [
      firstAuthor ? sanitizeFilename(firstAuthor, 20) : '',
      paper.year ? sanitizeFilename(paper.year, 8) : '',
      sanitizeFilename(paper.title, 48),
      sanitizeFilename(paper.key || paper.id.replace(':', '_'), 12),
    ].filter(Boolean);

    const fileName = `${parts.join('_')}.md`;
    this.updateBinding(paper.id, { noteFile: fileName });
    return path.join(this.config.notesDir, fileName);
  }

  loadOrInitNote(paper) {
    ensureDir(this.config.notesDir);
    const notePath = this.resolveNotePath(paper);
    if (!fs.existsSync(notePath)) {
      const authorsStr = (paper.authors || []).join(', ') || '未知作者';
      const initial = [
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
      fs.writeFileSync(notePath, initial, 'utf8');
    }
    return {
      notePath,
      content: fs.readFileSync(notePath, 'utf8'),
    };
  }

  saveNote(paper, content) {
    const notePath = this.resolveNotePath(paper);
    ensureDir(path.dirname(notePath));
    fs.writeFileSync(notePath, content, 'utf8');
    return { notePath, savedAt: new Date().toISOString() };
  }

  appendToNote(paper, markdownBlock) {
    const { notePath, content } = this.loadOrInitNote(paper);
    const sep = content.endsWith('\n\n') ? '' : content.endsWith('\n') ? '\n' : '\n\n';
    const updated = `${content}${sep}${markdownBlock.trim()}\n`;
    fs.writeFileSync(notePath, updated, 'utf8');
    return { notePath, content: updated };
  }

  saveCroppedImageAsset(paper, dataUrl, pageNumber = 1) {
    const base64Match = String(dataUrl || '').match(/^data:image\/(png|jpeg|webp);base64,(.+)$/);
    if (!base64Match) {
      throw new Error('无效的截图数据格式');
    }
    const ext = base64Match[1] === 'jpeg' ? 'jpg' : base64Match[1];
    const buf = Buffer.from(base64Match[2], 'base64');
    const safeKey = sanitizeFilename(paper.key || paper.id.replace(':', '_'), 20);
    const relDir = path.posix.join('assets', safeKey);
    const absDir = path.join(this.config.notesDir, 'assets', safeKey);
    ensureDir(absDir);

    const fileName = `p${pageNumber}_${Date.now()}.${ext}`;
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
};
