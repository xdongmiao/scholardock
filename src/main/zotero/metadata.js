'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

/**
 * Parse Zotero prefs.js on Windows/macOS/Linux to discover custom dataDir
 * and Linked Attachment Base Directory (e.g. Nutstore / OneDrive / ZotFile / Attanger).
 */
function detectZoteroPathsFromProfile(
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env
) {
  const candidates = [];
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    candidates.push(path.join(appData, 'Zotero', 'Zotero'));
  } else if (platform === 'darwin') {
    candidates.push(path.join(homeDir, 'Library', 'Application Support', 'Zotero'));
  } else {
    candidates.push(path.join(homeDir, '.zotero', 'zotero'));
  }

  let detectedDataDir = null;
  let detectedAttachmentBaseDir = null;

  for (const base of candidates) {
    const profilesDir = path.join(base, 'Profiles');
    const dirsToScan = [];
    if (fs.existsSync(profilesDir)) {
      try {
        for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            dirsToScan.push(path.join(profilesDir, entry.name));
          }
        }
      } catch (_) {}
    }
    const profilesIni = path.join(base, 'profiles.ini');
    if (fs.existsSync(profilesIni)) {
      try {
        const iniText = fs.readFileSync(profilesIni, 'utf8');
        const matches = iniText.matchAll(/^Path=(.+)$/gm);
        for (const m of matches) {
          const rel = m[1].trim();
          const full = path.isAbsolute(rel) ? rel : path.join(base, rel);
          if (!dirsToScan.includes(full)) dirsToScan.push(full);
        }
      } catch (_) {}
    }

    for (const profDir of dirsToScan) {
      const prefsPath = path.join(profDir, 'prefs.js');
      if (!fs.existsSync(prefsPath)) continue;
      try {
        const prefs = fs.readFileSync(prefsPath, 'utf8');
        const useDataDirMatch = prefs.match(
          /user_pref\("extensions\.zotero\.useDataDir",\s*(true|false)\);/
        );
        const dataDirMatch = prefs.match(/user_pref\("extensions\.zotero\.dataDir",\s*"([^"]+)"\);/);
        if ((!useDataDirMatch || useDataDirMatch[1] === 'true') && dataDirMatch) {
          const unescaped = dataDirMatch[1].replace(/\\\\/g, '\\');
          if (fs.existsSync(path.join(unescaped, 'zotero.sqlite'))) {
            detectedDataDir = unescaped;
          }
        }
        const baseAttMatch = prefs.match(
          /user_pref\("extensions\.zotero\.baseAttachmentPath",\s*"([^"]+)"\);/
        );
        if (baseAttMatch) {
          detectedAttachmentBaseDir = baseAttMatch[1].replace(/\\\\/g, '\\');
        }
      } catch (_) {}
    }
  }

  if (!detectedDataDir) {
    const defaultDir = path.join(homeDir, 'Zotero');
    if (fs.existsSync(path.join(defaultDir, 'zotero.sqlite'))) {
      detectedDataDir = defaultDir;
    }
  }

  return {
    dataDir: detectedDataDir || path.join(homeDir, 'Zotero'),
    attachmentBaseDir: detectedAttachmentBaseDir || '',
    foundDatabase: Boolean(
      detectedDataDir && fs.existsSync(path.join(detectedDataDir, 'zotero.sqlite'))
    ),
  };
}

/**
 * Resolve Zotero attachment path specifications:
 * 1) "storage:paper.pdf" -> <dataDir>/storage/<attachmentKey>/paper.pdf (with fallback scan for *.pdf)
 * 2) "attachments:SubDir/paper.pdf" -> <attachmentBaseDir>/SubDir/paper.pdf
 * 3) Absolute paths or file:// URLs
 */
function resolveZoteroAttachmentPath({ rawPath, attachmentKey, dataDir, attachmentBaseDir }) {
  if (!rawPath && !attachmentKey) return null;

  if (rawPath && rawPath.startsWith('storage:')) {
    const fileName = rawPath.slice('storage:'.length).replace(/^[/\\]+/, '');
    const keyDir = path.join(dataDir, 'storage', attachmentKey);
    const exact = path.join(keyDir, fileName);
    if (fileName && fs.existsSync(exact)) return exact;
    if (fs.existsSync(keyDir)) {
      try {
        const pdf = fs.readdirSync(keyDir).find((f) => f.toLowerCase().endsWith('.pdf'));
        if (pdf) return path.join(keyDir, pdf);
      } catch (_) {}
    }
    return exact;
  }

  if (rawPath && rawPath.startsWith('attachments:')) {
    const rel = rawPath.slice('attachments:'.length).replace(/^[/\\]+/, '');
    if (attachmentBaseDir) {
      const resolved = path.join(attachmentBaseDir, rel);
      if (fs.existsSync(resolved)) return resolved;
      const normRel = rel.split(/[/\\]+/).join(path.sep);
      return path.join(attachmentBaseDir, normRel);
    }
    return null;
  }

  if (rawPath && rawPath.startsWith('file://')) {
    try {
      const u = new URL(rawPath);
      if (u.host) return null;
      let p = decodeURIComponent(u.pathname);
      if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) {
        p = p.slice(1);
      }
      return p;
    } catch (_) {}
  }

  if (rawPath && path.isAbsolute(rawPath)) {
    return rawPath;
  }

  if (attachmentKey && dataDir) {
    const keyDir = path.join(dataDir, 'storage', attachmentKey);
    if (fs.existsSync(keyDir)) {
      try {
        const pdf = fs.readdirSync(keyDir).find((f) => f.toLowerCase().endsWith('.pdf'));
        if (pdf) return path.join(keyDir, pdf);
      } catch (_) {}
    }
  }

  return rawPath || null;
}

function extractYear(dateStr) {
  if (!dateStr) return '';
  const m = String(dateStr).match(/\b(19|20)\d{2}\b/);
  return m ? m[0] : String(dateStr).slice(0, 4);
}

function classifyPdfAttachment({ title = '', rawPath = '', pdfPath = '' }) {
  const base = path.basename(pdfPath || rawPath || '', path.extname(pdfPath || rawPath || ''));
  const source = `${title} ${path.basename(pdfPath || rawPath || '')}`.trim();
  if (
    /chinese\s*translation|中译|中文|译版|译文|翻译|精译|(?:^|[\s_.-])zh(?:[-_]?cn|[-_]?hans)?(?:[\s_.-]|$)/i.test(
      source
    )
  ) {
    return { variant: 'zh', label: '中译版' };
  }
  if (
    /^original(?:\s+pdf)?$|原版|英文原版|^full\s*text(?:\s+pdf)?$|^submitted\s+version$|^accepted\s+version$/i.test(
      String(title).trim()
    ) ||
    /^original(?:\s+pdf)?$|原版|英文原版|^full\s*text(?:\s+pdf)?$|^submitted\s+version$|^accepted\s+version$/i.test(
      base
    )
  ) {
    return { variant: 'orig', label: '原版' };
  }
  const cleanTitle = String(title || '')
    .replace(/\.pdf$|\s*PDF$/i, '')
    .trim();
  return { variant: 'default', label: cleanTitle ? cleanTitle.slice(0, 16) : 'PDF' };
}

function classifyAndSortPdfAttachments(attachments) {
  const classified = attachments.map((att, index) => {
    const classifiedAtt = classifyPdfAttachment({
      title: att.title || '',
      rawPath: att.rawPath || '',
      pdfPath: att.pdfPath || '',
    });
    return {
      ...att,
      id: att.id || `att:${att.attachmentKey || index}`,
      title: att.title || path.basename(att.pdfPath || att.rawPath || '') || '',
      ...classifiedAtt,
      _order: index,
    };
  });
  if (classified.length >= 2 && classified.some((att) => att.variant === 'zh')) {
    if (!classified.some((att) => att.variant === 'orig')) {
      const original = classified.find((att) => att.variant === 'default');
      if (original) {
        original.variant = 'orig';
        original.label = '原版';
      }
    }
    for (const att of classified) {
      if (att.variant === 'default') {
        att.variant = 'extra';
        const cleanTitle = String(att.title || '')
          .replace(/\.pdf$|\s*PDF$/i, '')
          .trim();
        att.label = cleanTitle ? cleanTitle.slice(0, 16) : `附件 ${att._order + 1}`;
      }
    }
  }
  const rank = { orig: 0, default: 1, extra: 1, zh: 2 };
  return classified
    .sort((a, b) => (rank[a.variant] ?? 1) - (rank[b.variant] ?? 1) || a._order - b._order)
    .map(({ _order, ...att }) => att);
}

function cleanZoteroAnnotationHtml(value) {
  return String(value || '')
    .replace(/<\/?(?:strong|b)>/gi, '**')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .trim();
}

module.exports = {
  detectZoteroPathsFromProfile,
  resolveZoteroAttachmentPath,
  extractYear,
  classifyPdfAttachment,
  classifyAndSortPdfAttachments,
  cleanZoteroAnnotationHtml,
};
