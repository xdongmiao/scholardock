'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');

const rendererUrl = pathToFileURL(path.join(__dirname, '..', 'renderer', 'index.html')).href;

function protectMainWindow(win) {
  const wc = win.webContents;
  wc.on('will-navigate', (event) => event.preventDefault());
  wc.on('will-redirect', (event) => event.preventDefault());
  wc.on('will-attach-webview', (event) => event.preventDefault());
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
}

function mainWindowIpc(ipc, getWindow) {
  function trusted(event) {
    const wc = getWindow()?.webContents;
    const frame = event.senderFrame;
    return (
      !!wc &&
      !wc.isDestroyed() &&
      event.sender === wc &&
      frame &&
      frame === wc.mainFrame &&
      frame.url.split('#')[0] === rendererUrl
    );
  }
  return {
    handle(channel, handler) {
      ipc.handle(channel, (event, ...args) => {
        if (!trusted(event)) throw new Error('仅允许应用主页面访问');
        return handler(event, ...args);
      });
    },
    on(channel, handler) {
      ipc.on(channel, (event, ...args) => {
        if (trusted(event)) handler(event, ...args);
      });
    },
  };
}

function webLink(raw) {
  if (typeof raw !== 'string' || !/^https?:\/\/[^/\\\s]/i.test(raw) || /[\\\x00-\x1f\x7f]/.test(raw))
    throw new Error('仅支持 HTTP 或 HTTPS 网页');
  const url = new URL(raw);
  if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password)
    throw new Error('外部链接无效');
  return url.href;
}

module.exports = { protectMainWindow, mainWindowIpc, webLink };
