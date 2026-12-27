'use strict';

const electron = require('electron');
const { webLink } = require('./window-policy');

function safeWebUrl(rawUrl) {
  if (!rawUrl) return null;
  try {
    return webLink(rawUrl);
  } catch {
    return null;
  }
}

function hasClipboardPayload(clip) {
  if (!clip) return false;
  try {
    if (typeof clip.readText === 'function' && String(clip.readText() || '').length > 0) {
      return true;
    }
    if (typeof clip.readHTML === 'function' && String(clip.readHTML() || '').length > 0) {
      return true;
    }
    if (typeof clip.readImage === 'function') {
      const img = clip.readImage();
      if (img && typeof img.isEmpty === 'function' && !img.isEmpty()) return true;
    }
  } catch (_) {}
  return false;
}

/**
 * @param {Array<Electron.MenuItemConstructorOptions | null | undefined>} items
 * @returns {Electron.MenuItemConstructorOptions[]}
 */
function compactSeparators(items) {
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const result = [];
  for (const item of items) {
    if (!item) continue;
    if (item.type === 'separator') {
      if (result.length === 0 || result.at(-1)?.type === 'separator') continue;
    }
    result.push(item);
  }
  if (result.at(-1)?.type === 'separator') result.pop();
  return result;
}

function canNavigateBack(wc) {
  if (wc.navigationHistory && typeof wc.navigationHistory.canGoBack === 'function') {
    return Boolean(wc.navigationHistory.canGoBack());
  }
  return typeof wc.canGoBack === 'function' ? Boolean(wc.canGoBack()) : false;
}

function canNavigateForward(wc) {
  if (wc.navigationHistory && typeof wc.navigationHistory.canGoForward === 'function') {
    return Boolean(wc.navigationHistory.canGoForward());
  }
  return typeof wc.canGoForward === 'function' ? Boolean(wc.canGoForward()) : false;
}

function isAlive(wc) {
  return Boolean(wc && (typeof wc.isDestroyed !== 'function' || !wc.isDestroyed()));
}

function buildContextMenuTemplate(
  wc,
  params = {},
  {
    allowNavigation = false,
    onReload = null,
    clipboardAdapter = electron.clipboard,
    shellAdapter = electron.shell,
  } = {}
) {
  if (!isAlive(wc)) return [];
  const flags = params.editFlags || {};
  const selectionText = String(params.selectionText || '');
  const hasSelection = selectionText.trim().length > 0;
  const isEditable = Boolean(params.isEditable);
  const externalLink = safeWebUrl(params.linkURL);
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const items = [];

  if (isEditable && params.misspelledWord) {
    const suggestions = Array.isArray(params.dictionarySuggestions)
      ? params.dictionarySuggestions.slice(0, 5)
      : [];
    for (const word of suggestions) {
      items.push({
        label: word,
        click: () => {
          if (isAlive(wc)) wc.replaceMisspelling(word);
        },
      });
    }
    if (suggestions.length > 0) items.push({ type: 'separator' });
  }

  if (isEditable) {
    const canPaste = Boolean(flags.canPaste || hasClipboardPayload(clipboardAdapter));
    items.push(
      {
        label: '撤销',
        enabled: Boolean(flags.canUndo),
        click: () => {
          if (isAlive(wc)) wc.undo();
        },
      },
      {
        label: '重做',
        enabled: Boolean(flags.canRedo),
        click: () => {
          if (isAlive(wc)) wc.redo();
        },
      },
      { type: 'separator' },
      {
        label: '剪切',
        enabled: Boolean(flags.canCut || hasSelection),
        click: () => {
          if (isAlive(wc)) wc.cut();
        },
      },
      {
        label: '复制',
        enabled: Boolean(flags.canCopy || hasSelection),
        click: () => {
          if (isAlive(wc)) wc.copy();
        },
      },
      {
        label: '粘贴',
        enabled: canPaste,
        click: () => {
          if (isAlive(wc)) wc.paste();
        },
      },
      {
        label: '粘贴为纯文本',
        enabled: Boolean(canPaste && typeof wc.pasteAndMatchStyle === 'function'),
        click: () => {
          if (isAlive(wc) && typeof wc.pasteAndMatchStyle === 'function') {
            wc.pasteAndMatchStyle();
          }
        },
      },
      { type: 'separator' },
      {
        label: '全选',
        enabled: flags.canSelectAll !== false,
        click: () => {
          if (isAlive(wc)) wc.selectAll();
        },
      }
    );
  } else if (hasSelection || flags.canCopy) {
    items.push({
      label: '复制',
      click: () => {
        if (!isAlive(wc)) return;
        if (flags.canCopy !== false && typeof wc.copy === 'function') wc.copy();
        else if (clipboardAdapter && typeof clipboardAdapter.writeText === 'function') {
          clipboardAdapter.writeText(selectionText);
        }
      },
    });
  }

  if (
    params.mediaType === 'image' &&
    params.hasImageContents !== false &&
    typeof wc.copyImageAt === 'function'
  ) {
    items.push(
      { type: 'separator' },
      {
        label: '复制图片',
        click: () => {
          if (isAlive(wc)) wc.copyImageAt(Number(params.x) || 0, Number(params.y) || 0);
        },
      }
    );
  }

  if (externalLink) {
    items.push(
      { type: 'separator' },
      {
        label: '在浏览器中打开链接',
        click: () => {
          if (shellAdapter && typeof shellAdapter.openExternal === 'function') {
            void shellAdapter.openExternal(externalLink);
          }
        },
      },
      {
        label: '复制链接地址',
        click: () => {
          if (clipboardAdapter && typeof clipboardAdapter.writeText === 'function') {
            clipboardAdapter.writeText(externalLink);
          }
        },
      }
    );
  }

  if (allowNavigation && !isEditable) {
    items.push(
      { type: 'separator' },
      {
        label: '后退',
        enabled: canNavigateBack(wc),
        click: () => {
          if (isAlive(wc) && canNavigateBack(wc)) wc.goBack();
        },
      },
      {
        label: '前进',
        enabled: canNavigateForward(wc),
        click: () => {
          if (isAlive(wc) && canNavigateForward(wc)) wc.goForward();
        },
      },
      {
        label: '重新加载页面',
        click: () => {
          if (!isAlive(wc)) return;
          if (typeof onReload === 'function') onReload();
          else wc.reload();
        },
      }
    );
  }

  return compactSeparators(items);
}

function attachContextMenu(wc, options = {}) {
  if (!wc || typeof wc.on !== 'function') return () => {};
  const menuApi = options.menuAdapter || electron.Menu;
  const listener = (_event, params) => {
    const template = buildContextMenuTemplate(wc, params, options);
    if (!template.length || !menuApi || typeof menuApi.buildFromTemplate !== 'function') return;
    const win = typeof options.getWindow === 'function' ? options.getWindow() : undefined;
    const popupOptions =
      win && (typeof win.isDestroyed !== 'function' || !win.isDestroyed()) ? { window: win } : {};
    menuApi.buildFromTemplate(template).popup(popupOptions);
  };
  wc.on('context-menu', listener);
  return () => {
    if (isAlive(wc) && typeof wc.removeListener === 'function') {
      wc.removeListener('context-menu', listener);
    }
  };
}

module.exports = { buildContextMenuTemplate, attachContextMenu };
