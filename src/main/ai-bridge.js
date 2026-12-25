'use strict';

const fs = require('fs');
const { execFileSync } = require('child_process');
const {
  WebContentsView,
  BrowserWindow,
  session,
  clipboard,
  nativeImage,
  shell,
} = require('electron');

const AI_PROVIDERS = {
  gemini: {
    id: 'gemini',
    name: 'Gemini',
    homeUrl: 'https://gemini.google.com/app',
  },
  chatgpt: {
    id: 'chatgpt',
    name: 'ChatGPT',
    homeUrl: 'https://chatgpt.com/',
  },
  claude: {
    id: 'claude',
    name: 'Claude',
    homeUrl: 'https://claude.ai/new',
  },
};

const PARTITION_NAME = 'persist:scholardock-ai-web';

/**
 * Determine whether a URL points to a specific saved conversation thread rather than a blank home page.
 */
function isSpecificConversationUrl(provider, rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl);
    if (provider === 'gemini' && u.hostname.includes('gemini.google.com')) {
      return /^\/app\/[a-zA-Z0-9_-]{5,}/.test(u.pathname) || /^\/gem\/[^/]+\/[a-zA-Z0-9_-]{5,}/.test(u.pathname);
    }
    if (provider === 'chatgpt' && (u.hostname.includes('chatgpt.com') || u.hostname.includes('chat.openai.com'))) {
      return /\/c\/[a-zA-Z0-9-]{8,}/.test(u.pathname);
    }
    if (provider === 'claude' && u.hostname.includes('claude.ai')) {
      return /^\/chat\/[a-zA-Z0-9-]{8,}/.test(u.pathname);
    }
  } catch (_) {}
  return false;
}

/**
 * Check if a popup URL is an authentication / OAuth flow that must open inside the same persistent session.
 */
function isAuthOrSameAppPopup(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const authHosts = [
      'accounts.google.com',
      'accounts.youtube.com',
      'gemini.google.com',
      'auth.openai.com',
      'auth0.openai.com',
      'chatgpt.com',
      'chat.openai.com',
      'login.microsoftonline.com',
      'login.live.com',
      'appleid.apple.com',
      'claude.ai',
      'challenges.cloudflare.com',
    ];
    return authHosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
  } catch (_) {
    return false;
  }
}

/**
 * Build a clean standard desktop Chrome User-Agent matching Electron's underlying Chromium version
 * so Google OAuth and Cloudflare Turnstile treat the embedded browser identically to desktop Chrome.
 */
function buildCleanChromeUserAgent() {
  const chromeVer = process.versions.chrome || '130.0.0.0';
  if (process.platform === 'darwin') {
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;
  }
  if (process.platform === 'linux') {
    return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;
  }
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;
}

/**
 * Put a local file onto the Windows system FileDropList clipboard (CF_HDROP) using built-in PowerShell.
 */
function writeFileToSystemClipboard(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`文件不存在: ${filePath}`);
  }
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Sta', '-Command', 'Set-Clipboard -LiteralPath $env:SD_CLIP_FILE'],
      {
        windowsHide: true,
        timeout: 8000,
        env: { ...process.env, SD_CLIP_FILE: filePath },
      }
    );
    return { method: 'win32-cf-hdrop', ok: true };
  }
  if (process.platform === 'darwin') {
    execFileSync(
      'osascript',
      ['-e', `set the clipboard to (POSIX file ${JSON.stringify(filePath)})`],
      { timeout: 5000 }
    );
    return { method: 'macos-nsfilenames', ok: true };
  }
  // Linux fallback: write URI list & plain path
  const uri = `file://${filePath}\r\n`;
  clipboard.writeBuffer('text/uri-list', Buffer.from(uri, 'utf8'));
  return { method: 'linux-uri-list', ok: true };
}

class AiWebViewManager {
  constructor({ mainWindow, storage, onStateChange }) {
    this.mainWindow = mainWindow;
    this.storage = storage;
    this.onStateChange = onStateChange || (() => {});
    this.views = new Map(); // provider -> WebContentsView
    this.activeProvider = storage.getConfig().activeAiProvider || 'gemini';
    this.bounds = { x: 800, y: 84, width: 480, height: 700 };
    this.visible = true;
    this.currentPaperId = null;
    this.cleanUa = buildCleanChromeUserAgent();

    this._initSessionHygiene();
    this.applyProxyConfig();
  }

  async applyProxyConfig() {
    const ses = session.fromPartition(PARTITION_NAME);
    const rawRule = String((this.storage.getConfig() && this.storage.getConfig().aiProxyRules) || '').trim();
    if (!rawRule) {
      await ses.setProxy({ mode: 'system' });
    } else if (rawRule.toLowerCase() === 'direct') {
      await ses.setProxy({ mode: 'direct' });
    } else {
      await ses.setProxy({ mode: 'fixed_servers', proxyRules: rawRule });
    }
  }

  _initSessionHygiene() {
    const ses = session.fromPartition(PARTITION_NAME);
    ses.setUserAgent(this.cleanUa);

    // Replace "Electron" brand token in Sec-CH-UA client hints so Google OAuth doesn't flag embedded browser
    const major = (process.versions.chrome || '130').split('.')[0];
    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      const headers = { ...details.requestHeaders };
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'sec-ch-ua' && typeof headers[key] === 'string') {
          headers[key] = `"Chromium";v="${major}", "Google Chrome";v="${major}", "Not?A_Brand";v="99"`;
        }
      }
      headers['User-Agent'] = this.cleanUa;
      callback({ requestHeaders: headers });
    });
  }

  _getOrCreateView(provider) {
    if (this.views.has(provider)) {
      return this.views.get(provider);
    }
    const meta = AI_PROVIDERS[provider] || AI_PROVIDERS.gemini;
    const view = new WebContentsView({
      webPreferences: {
        partition: PARTITION_NAME,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true,
      },
    });

    view.webContents.setUserAgent(this.cleanUa);

    // Allow OAuth login popups inside the exact same persistent partition; open external links in OS browser
    view.webContents.setWindowOpenHandler(({ url }) => {
      if (isAuthOrSameAppPopup(url)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 540,
            height: 700,
            parent: this.mainWindow,
            autoHideMenuBar: true,
            webPreferences: {
              partition: PARTITION_NAME,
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

    view.webContents.on('did-create-window', (childWin) => {
      childWin.webContents.setUserAgent(this.cleanUa);
    });

    const emitNav = () => {
      const currentUrl = view.webContents.getURL();
      let autoBound = false;
      const cfg = this.storage.getConfig();
      if (
        provider === this.activeProvider &&
        this.currentPaperId &&
        cfg.autoBindNewSession &&
        isSpecificConversationUrl(provider, currentUrl)
      ) {
        const binding = this.storage.getBinding(this.currentPaperId);
        if (!binding.sessions || !binding.sessions[provider]) {
          this.storage.bindSessionUrl(this.currentPaperId, provider, currentUrl);
          autoBound = true;
        }
      }
      this.onStateChange({
        provider,
        url: currentUrl,
        title: view.webContents.getTitle(),
        isLoading: view.webContents.isLoading(),
        canGoBack: view.webContents.navigationHistory
          ? view.webContents.navigationHistory.canGoBack()
          : view.webContents.canGoBack(),
        canGoForward: view.webContents.navigationHistory
          ? view.webContents.navigationHistory.canGoForward()
          : view.webContents.canGoForward(),
        isSpecificThread: isSpecificConversationUrl(provider, currentUrl),
        autoBound,
        paperId: this.currentPaperId,
      });
    };

    view.webContents.on('did-navigate', emitNav);
    view.webContents.on('did-navigate-in-page', emitNav);
    view.webContents.on('did-start-loading', emitNav);
    view.webContents.on('did-stop-loading', emitNav);
    view.webContents.on('page-title-updated', emitNav);

    view.webContents.on('did-fail-load', async (_ev, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return; // Ignore ERR_ABORTED or subframe cancellations
      if (String(validatedURL || '').startsWith('data:')) return;
      const targetUrl = validatedURL || meta.homeUrl;
      let resolvedProxy = 'SYSTEM';
      try {
        resolvedProxy = await session.fromPartition(PARTITION_NAME).resolveProxy(targetUrl);
      } catch (_) {}

      const errHtml = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><style>
  body { margin:0; height:100vh; display:flex; align-items:center; justify-content:center; background:#0b1120; color:#e2e8f0; font-family:"Segoe UI","Microsoft YaHei UI",sans-serif; padding:24px; box-sizing:border-box; }
  .card { max-width:390px; background:#111827; border:1px solid #293548; border-radius:12px; padding:22px; box-shadow:0 12px 30px rgba(0,0,0,0.45); }
  h3 { margin:0 0 10px; font-size:15px; color:#f8fafc; }
  p { margin:0 0 10px; font-size:12.5px; color:#94a3b8; line-height:1.6; word-break:break-all; }
  code { background:#1e293b; color:#93c5fd; padding:2px 6px; border-radius:4px; font-size:11.5px; }
  button { margin-top:8px; width:100%; background:#3b82f6; color:#fff; border:none; border-radius:7px; padding:9px 14px; font-size:13px; font-weight:600; cursor:pointer; }
  button:hover { background:#2563eb; }
</style></head><body>
  <div class="card">
    <h3>⚠️ 暂时无法连接到 ${meta.name} 网页端</h3>
    <p>目标地址：<code>${targetUrl}</code></p>
    <p>错误详情：<code>${errorDescription} (${errorCode})</code><br/>当前生效代理：<code>${resolvedProxy}</code></p>
    <p>提示：请检查你的代理软件（如 Clash Verge / v2ray 节点）是否已连通海外网络，或在左上角 <strong>⚙ 设置</strong> 中配置右侧 AI 独立代理端口后重试。</p>
    <button onclick="location.href=${JSON.stringify(targetUrl).replace(/"/g, '&quot;')}">↻ 重新连接 ${meta.name}</button>
  </div>
</body></html>`;
      view.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(errHtml)}`);
    });

    view.webContents.loadURL(meta.homeUrl);
    this.views.set(provider, view);
    return view;
  }

  init() {
    this.switchProvider(this.activeProvider);
  }

  switchProvider(provider) {
    const targetProvider = AI_PROVIDERS[provider] ? provider : 'gemini';
    this.activeProvider = targetProvider;
    this.storage.updateConfig({ activeAiProvider: targetProvider });

    for (const [, v] of this.views.entries()) {
      try {
        this.mainWindow.contentView.removeChildView(v);
      } catch (_) {}
    }

    const activeView = this._getOrCreateView(targetProvider);
    if (this.visible) {
      this.mainWindow.contentView.addChildView(activeView);
      activeView.setBounds(this.bounds);
    }

    const currentUrl = activeView.webContents.getURL() || AI_PROVIDERS[targetProvider].homeUrl;
    this.onStateChange({
      provider: targetProvider,
      url: currentUrl,
      title: activeView.webContents.getTitle(),
      isLoading: activeView.webContents.isLoading(),
      isSpecificThread: isSpecificConversationUrl(targetProvider, currentUrl),
      paperId: this.currentPaperId,
    });
    return { provider: targetProvider, url: currentUrl };
  }

  setBounds(rect) {
    if (!rect) return;
    this.bounds = {
      x: Math.max(0, Math.round(rect.x)),
      y: Math.max(0, Math.round(rect.y)),
      width: Math.max(100, Math.round(rect.width)),
      height: Math.max(100, Math.round(rect.height)),
    };
    const view = this.views.get(this.activeProvider);
    if (view && this.visible) {
      view.setBounds(this.bounds);
    }
  }

  setVisible(visible) {
    this.visible = Boolean(visible);
    const view = this.views.get(this.activeProvider);
    if (!view) return;
    if (this.visible) {
      try {
        this.mainWindow.contentView.addChildView(view);
      } catch (_) {}
      view.setBounds(this.bounds);
    } else {
      try {
        this.mainWindow.contentView.removeChildView(view);
      } catch (_) {}
    }
  }

  setActivePaper(paperId) {
    this.currentPaperId = paperId;
    if (!paperId) return { switched: false };
    const cfg = this.storage.getConfig();
    const binding = this.storage.getBinding(paperId);
    const boundUrl = binding.sessions && binding.sessions[this.activeProvider];

    if (cfg.autoSwitchPaperSession && boundUrl) {
      const view = this._getOrCreateView(this.activeProvider);
      if (view.webContents.getURL() !== boundUrl) {
        view.webContents.loadURL(boundUrl);
      }
      return { switched: true, url: boundUrl };
    }
    return { switched: false, boundUrl: boundUrl || null };
  }

  navigate(actionOrUrl) {
    const view = this._getOrCreateView(this.activeProvider);
    const wc = view.webContents;
    if (actionOrUrl === 'back') {
      if (wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack()) wc.goBack();
    } else if (actionOrUrl === 'forward') {
      if (wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward()) wc.goForward();
    } else if (actionOrUrl === 'reload') {
      wc.reload();
    } else if (actionOrUrl === 'home' || actionOrUrl === 'new-chat') {
      wc.loadURL(AI_PROVIDERS[this.activeProvider].homeUrl);
    } else if (typeof actionOrUrl === 'string' && /^https?:\/\//i.test(actionOrUrl)) {
      wc.loadURL(actionOrUrl);
    }
    return { url: wc.getURL() };
  }

  getCurrentUrl() {
    const view = this.views.get(this.activeProvider);
    return view ? view.webContents.getURL() : AI_PROVIDERS[this.activeProvider].homeUrl;
  }

  /**
   * Focus the prompt input element inside Gemini / ChatGPT / Claude without mutating its DOM state,
   * so a subsequent native Chromium paste() lands directly at the user's cursor.
   */
  async _focusPromptInput(view) {
    view.webContents.focus();
    try {
      await view.webContents.executeJavaScript(
        `(() => {
          const active = document.activeElement;
          if (active && (active.tagName === 'TEXTAREA' || active.isContentEditable)) {
            return true;
          }
          const selectors = [
            '#prompt-textarea',
            'rich-textarea [contenteditable="true"]',
            '.ql-editor[contenteditable="true"]',
            'div.ProseMirror[contenteditable="true"]',
            'div[contenteditable="true"][role="textbox"]',
            'textarea'
          ];
          for (const sel of selectors) {
            const el = document.querySelector(sel);
            if (el && el.offsetParent !== null) {
              el.focus();
              if (el.isContentEditable) {
                const selObj = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(el);
                range.collapse(false);
                selObj.removeAllRanges();
                selObj.addRange(range);
              }
              return true;
            }
          }
          return false;
        })();`,
        true
      );
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 45));
  }

  /**
   * Paste formatted quote / prompt text natively into the active AI webpage input box.
   */
  async pasteTextToAi(text) {
    const view = this._getOrCreateView(this.activeProvider);
    clipboard.writeText(String(text || ''));
    await this._focusPromptInput(view);
    view.webContents.paste();
    return { ok: true, provider: this.activeProvider };
  }

  /**
   * Paste a cropped high-DPI screenshot PNG natively into the active AI webpage attachment bar,
   * optionally followed by a context caption on the clipboard or second paste.
   */
  async pasteImageToAi(dataUrl, captionText = '') {
    const view = this._getOrCreateView(this.activeProvider);
    const img = nativeImage.createFromDataURL(dataUrl);
    if (img.isEmpty()) {
      throw new Error('截图为空，无法粘贴到 AI 输入框');
    }
    clipboard.writeImage(img);
    await this._focusPromptInput(view);
    view.webContents.paste();

    if (captionText) {
      await new Promise((r) => setTimeout(r, 180));
      clipboard.writeText(captionText);
      view.webContents.paste();
    }
    return { ok: true, provider: this.activeProvider };
  }

  /**
   * Put the full PDF file onto the OS FileDropList clipboard (CF_HDROP on Windows) and natively paste it
   * into the active Gemini / ChatGPT prompt box.
   */
  async pastePdfFileToAi(pdfPath) {
    const view = this._getOrCreateView(this.activeProvider);
    const clipRes = writeFileToSystemClipboard(pdfPath);
    await this._focusPromptInput(view);
    view.webContents.paste();
    return { ok: true, provider: this.activeProvider, method: clipRes.method };
  }

  destroy() {
    for (const [, v] of this.views.entries()) {
      try {
        if (this.mainWindow && !this.mainWindow.isDestroyed()) {
          this.mainWindow.contentView.removeChildView(v);
        }
      } catch (_) {}
      try {
        if (v.webContents && !v.webContents.isDestroyed()) {
          v.webContents.close();
        }
      } catch (_) {}
    }
    this.views.clear();
  }
}

module.exports = {
  AiWebViewManager,
  AI_PROVIDERS,
  isSpecificConversationUrl,
  isAuthOrSameAppPopup,
  buildCleanChromeUserAgent,
};
