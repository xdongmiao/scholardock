'use strict';
const { WebContentsView, session, shell } = require('electron');
const { attachContextMenu } = require('../context-menu');
const { isAuthOrSameAppPopup } = require('./providers');
const { loadErrorPage } = require('./load-error');

function createProviderView({ partitionName, mainWindow, providers, onReload }) {
  const view = new WebContentsView({
    webPreferences: {
      partition: partitionName,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });

  view.webContents.setWindowOpenHandler(({ url }) => {
    if (isAuthOrSameAppPopup(url, providers)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 540,
          height: 700,
          parent: mainWindow,
          autoHideMenuBar: true,
          webPreferences: {
            partition: partitionName,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  attachContextMenu(view.webContents, {
    getWindow: () => mainWindow,
    allowNavigation: true,
    onReload: () => onReload(view),
  });

  view.webContents.on('did-create-window', (childWindow) => {
    attachContextMenu(childWindow.webContents, { getWindow: () => childWindow });
  });

  return view;
}

function wireProviderEvents(view, { provider, navigation, partitionName, meta, handleViewEvent }) {
  const st = navigation.get(provider);
  view.webContents.on('did-navigate', (_ev, url) => handleViewEvent('did-navigate', url));
  view.webContents.on('did-navigate-in-page', (_ev, url, isMainFrame) => {
    if (isMainFrame === false) return;
    handleViewEvent('did-navigate-in-page', url);
  });
  view.webContents.on('did-start-loading', () => handleViewEvent('did-start-loading'));
  view.webContents.on('did-stop-loading', () => handleViewEvent('did-stop-loading'));
  view.webContents.on('page-title-updated', () => handleViewEvent('page-title-updated'));

  view.webContents.on(
    'did-fail-load',
    async (_ev, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      if (st.activeLoad && !st.activeLoad.started) return;
      const token = st.transitionToken;
      if (!navigation.settle(provider, token)) return;
      if (String(validatedURL || '').startsWith('data:')) return;
      const targetUrl = validatedURL || meta.homeUrl;
      let resolvedProxy = 'SYSTEM';
      try {
        resolvedProxy = await session.fromPartition(partitionName).resolveProxy(targetUrl);
      } catch (_) {}

      if (st.transitionToken === token && !view.webContents.isDestroyed()) {
        st.failedUrl = targetUrl;
        const page = loadErrorPage({
          name: meta.name,
          targetUrl,
          errorDescription,
          errorCode,
          resolvedProxy,
        });
        await view.webContents.loadURL(page).catch(() => {});
      }
    }
  );
}
module.exports = { createProviderView, wireProviderEvents };
