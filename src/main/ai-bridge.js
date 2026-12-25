'use strict';

const fs = require('fs');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const {
  WebContentsView,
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

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Buffer(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeAscii, dataBuf) {
  const typeBuf = Buffer.from(typeAscii, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcInput = Buffer.concat([typeBuf, dataBuf]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32Buffer(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

let cachedDragPngBuffer = null;

function buildValidPdfDragIconBuffer() {
  if (cachedDragPngBuffer) return cachedDragPngBuffer;
  const width = 24;
  const height = 24;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(height * stride, 0);

  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowOffset + 1 + x * 4;
      const insideCard = x >= 3 && x <= 20 && y >= 2 && y <= 21;
      if (!insideCard) continue;
      const isBorder = x === 3 || x === 20 || y === 2 || y === 21;
      const isFold = x >= 15 && y <= 7;
      const isTextLine =
        (y === 11 || y === 14 || y === 17) && x >= 6 && x <= (y === 17 ? 14 : 17);
      if (isBorder) {
        raw[px] = 37;
        raw[px + 1] = 99;
        raw[px + 2] = 235;
        raw[px + 3] = 255;
      } else if (isFold || isTextLine) {
        raw[px] = 255;
        raw[px + 1] = 255;
        raw[px + 2] = 255;
        raw[px + 3] = 255;
      } else {
        raw[px] = 59;
        raw[px + 1] = 130;
        raw[px + 2] = 246;
        raw[px + 3] = 242;
      }
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const compressed = zlib.deflateSync(raw);
  cachedDragPngBuffer = Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
  return cachedDragPngBuffer;
}

function getPdfDragIcon() {
  return nativeImage.createFromBuffer(buildValidPdfDragIconBuffer());
}

const KNOWN_AUTH_HOSTS = [
  'accounts.google.com',
  'accounts.youtube.com',
  'auth.openai.com',
  'auth0.openai.com',
  'login.microsoftonline.com',
  'login.live.com',
  'appleid.apple.com',
  'challenges.cloudflare.com',
];

const MAX_NAV_ENFORCE_RETRIES = 1;

/**
 * Parse a URL into `(provider, origin, trustedOrigin, isAuthPage, isHome, threadId)`
 * so conversation matching ignores benign query parameters (`?hl=zh-CN`, `?model=...`)
 * while strictly distinguishing blank home pages, login redirects, and distinct thread IDs.
 */
function extractConversationIdentity(provider, rawUrl, providersMap = AI_PROVIDERS) {
  const empty = {
    valid: false,
    provider,
    origin: '',
    trustedOrigin: false,
    isAuthPage: false,
    isHome: false,
    threadId: null,
  };
  if (!rawUrl || typeof rawUrl !== 'string') return empty;

  let u;
  try {
    u = new URL(rawUrl);
  } catch (_) {
    return empty;
  }

  if (u.protocol === 'data:' || u.protocol === 'about:') {
    return empty;
  }

  const host = (u.hostname || '').toLowerCase();
  const cleanPath = (u.pathname || '/').replace(/\/+$/, '') || '/';

  const isExternalAuthHost = KNOWN_AUTH_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  const isAuthPath =
    /^\/(?:u\/\d+\/)?(?:login|login-no-input|signin|sign-in|auth|oauth|checkpoint)(?:\/|$)/i.test(
      cleanPath
    );
  const isAuthPage = isExternalAuthHost || isAuthPath;

  const meta = (providersMap && providersMap[provider]) || AI_PROVIDERS[provider] || AI_PROVIDERS.gemini;
  let configuredOrigin = '';
  let configuredHomePath = '/';
  try {
    const hu = new URL(meta.homeUrl);
    configuredOrigin = hu.origin.toLowerCase();
    configuredHomePath = (hu.pathname || '/').replace(/\/+$/, '') || '/';
  } catch (_) {}

  const isLoopbackOrTest =
    host === '127.0.0.1' || host === 'localhost' || u.protocol === 'scholardock-test:';

  let isCanonicalProviderHost = false;
  if (provider === 'gemini') {
    isCanonicalProviderHost = host === 'gemini.google.com' || host.endsWith('.gemini.google.com');
  } else if (provider === 'chatgpt') {
    isCanonicalProviderHost =
      host === 'chatgpt.com' ||
      host.endsWith('.chatgpt.com') ||
      host === 'chat.openai.com' ||
      host.endsWith('.chat.openai.com');
  } else if (provider === 'claude') {
    isCanonicalProviderHost = host === 'claude.ai' || host.endsWith('.claude.ai');
  }

  const trustedOrigin =
    !isExternalAuthHost &&
    (u.origin.toLowerCase() === configuredOrigin || isCanonicalProviderHost || isLoopbackOrTest);

  if (!trustedOrigin || isAuthPage) {
    return {
      valid: true,
      provider,
      origin: u.origin,
      trustedOrigin: false,
      isAuthPage,
      isHome: false,
      threadId: null,
    };
  }

  let threadId = null;
  const reservedSegments = new Set(['settings', 'updates', 'history', 'download', 'pricing', 'faq']);

  if (provider === 'gemini' || isLoopbackOrTest) {
    const appMatch = cleanPath.match(/^(?:\/u\/\d+)?\/app\/([A-Za-z0-9_-]{3,})$/);
    const gemMatch = cleanPath.match(/^(?:\/u\/\d+)?\/gem\/([^/]+)\/([A-Za-z0-9_-]{3,})$/);
    if (appMatch && !reservedSegments.has(appMatch[1].toLowerCase())) {
      threadId = `app:${appMatch[1]}`;
    } else if (gemMatch) {
      threadId = `gem:${gemMatch[1]}:${gemMatch[2]}`;
    }
  }
  if (!threadId && (provider === 'chatgpt' || isLoopbackOrTest)) {
    const chatMatch = cleanPath.match(/^(?:\/g\/[^/]+)?\/c\/([A-Za-z0-9_-]{3,})$/);
    if (chatMatch) {
      threadId = `c:${chatMatch[1]}`;
    }
  }
  if (!threadId && (provider === 'claude' || isLoopbackOrTest)) {
    const claudeMatch = cleanPath.match(/^\/chat\/([A-Za-z0-9_-]{3,})$/);
    if (claudeMatch) {
      threadId = `chat:${claudeMatch[1]}`;
    }
  }

  const isHome =
    !threadId &&
    (cleanPath === configuredHomePath ||
      cleanPath === '/' ||
      /^\/(?:u\/\d+\/)?app$/i.test(cleanPath) ||
      cleanPath === '/new' ||
      cleanPath === '/chats');

  return {
    valid: true,
    provider,
    origin: u.origin,
    trustedOrigin: true,
    isAuthPage: false,
    isHome,
    threadId,
  };
}

/**
 * Determine whether a URL points to a specific saved conversation thread rather than a blank home page.
 */
function isSpecificConversationUrl(provider, rawUrl, providersMap = AI_PROVIDERS) {
  const id = extractConversationIdentity(provider, rawUrl, providersMap);
  return Boolean(id.trustedOrigin && !id.isAuthPage && id.threadId);
}

/**
 * Determine whether two URLs refer to the exact same specific conversation thread
 * on a trusted origin for `provider` (tolerant to benign query-string additions such as `?hl=zh-CN`).
 */
function isSameConversationTarget(provider, actualUrl, expectedUrl, providersMap = AI_PROVIDERS) {
  const a = extractConversationIdentity(provider, actualUrl, providersMap);
  const b = extractConversationIdentity(provider, expectedUrl, providersMap);
  return Boolean(
    a.trustedOrigin &&
      b.trustedOrigin &&
      !a.isAuthPage &&
      !b.isAuthPage &&
      a.threadId &&
      a.threadId === b.threadId
  );
}

function normalizeComparableUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const u = new URL(rawUrl);
    const cleanPath = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.origin}${cleanPath}${u.search}`;
  } catch (_) {
    return String(rawUrl).trim();
  }
}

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
  const uri = `file://${filePath}\r\n`;
  clipboard.writeBuffer('text/uri-list', Buffer.from(uri, 'utf8'));
  return { method: 'linux-uri-list', ok: true };
}

function createSystemClipboardAdapter() {
  return {
    readText: () => clipboard.readText(),
    writeText: (text) => clipboard.writeText(String(text || '')),
    writeImage: (img) => clipboard.writeImage(img),
    writeFileDrop: (filePath) => writeFileToSystemClipboard(filePath),
    pasteToWebContents: async (wc) => {
      wc.paste();
    },
  };
}

class AiWebViewManager {
  constructor({
    mainWindow,
    storage,
    onStateChange,
    providers = AI_PROVIDERS,
    partitionName = PARTITION_NAME,
    clipboardAdapter = null,
    captionDelayMs = 120,
  }) {
    this.mainWindow = mainWindow;
    this.storage = storage;
    this.onStateChange = onStateChange || (() => {});
    this.providers = providers;
    this.partitionName = partitionName;
    this.clipboardAdapter = clipboardAdapter || createSystemClipboardAdapter();
    this.captionDelayMs = captionDelayMs;

    this.views = new Map(); // provider -> WebContentsView
    this.viewStates = new Map(); // provider -> internal tracking object
    this.suppressedAutoBind = new Map(); // `${paperId}::${provider}` -> Set<comparableUrl>

    const configuredProvider = storage.getConfig().activeAiProvider || 'gemini';
    this.activeProvider = this.providers[configuredProvider] ? configuredProvider : 'gemini';
    this.bounds = { x: 800, y: 84, width: 480, height: 700 };
    this.visible = true;
    this.currentPaperId = null;
    this.paperContextEpoch = 0;
    this.cleanUa = buildCleanChromeUserAgent();

    this._initSessionHygiene();
    this.applyProxyConfig();
  }

  _getMeta(provider) {
    return this.providers[provider] || this.providers.gemini || AI_PROVIDERS.gemini;
  }

  _ensureViewState(provider) {
    if (!this.viewStates.has(provider)) {
      this.viewStates.set(provider, {
        provider,
        url: '',
        title: '',
        isLoading: false,
        isTransitioning: false,
        pendingTargetUrl: '',
        transitionToken: 0,
        activeLoad: null, // { token, targetUrl, paperId, epoch, provider, kind, retryCount }
        confirmedContextEpoch: 0,
        confirmedPaperId: null,
        boundSessionInvalid: false,
        boundSessionExpectedUrl: '',
        boundSessionActualUrl: '',
        boundSessionReason: '',
        readyPromise: Promise.resolve(),
        resolveReady: null,
      });
    }
    return this.viewStates.get(provider);
  }

  _clearBoundSessionInvalid(st) {
    if (!st) return;
    st.boundSessionInvalid = false;
    st.boundSessionExpectedUrl = '';
    st.boundSessionActualUrl = '';
    st.boundSessionReason = '';
  }

  _suppressionTokenForUrl(provider, rawUrl) {
    const id = extractConversationIdentity(provider, rawUrl, this.providers);
    if (id.trustedOrigin && id.threadId) {
      return `${id.origin.toLowerCase()}#${id.threadId}`;
    }
    return normalizeComparableUrl(rawUrl);
  }

  _suppressKey(paperId, provider) {
    return `${paperId}::${provider}`;
  }

  _suppressUrlForPaper(paperId, provider, rawUrl) {
    if (!paperId || !provider || !rawUrl) return;
    const norm = this._suppressionTokenForUrl(provider, rawUrl);
    if (!norm) return;
    const key = this._suppressKey(paperId, provider);
    if (!this.suppressedAutoBind.has(key)) {
      this.suppressedAutoBind.set(key, new Set());
    }
    this.suppressedAutoBind.get(key).add(norm);
  }

  _clearSuppressedUrlForPaper(paperId, provider, rawUrl) {
    if (!paperId || !provider) return;
    const key = this._suppressKey(paperId, provider);
    const set = this.suppressedAutoBind.get(key);
    if (!set) return;
    if (!rawUrl) {
      set.clear();
    } else {
      set.delete(this._suppressionTokenForUrl(provider, rawUrl));
    }
  }

  _isUrlSuppressedForPaper(paperId, provider, rawUrl) {
    if (!paperId || !provider || !rawUrl) return false;
    const set = this.suppressedAutoBind.get(this._suppressKey(paperId, provider));
    if (!set) return false;
    return set.has(this._suppressionTokenForUrl(provider, rawUrl));
  }

  async applyProxyConfig() {
    const ses = session.fromPartition(this.partitionName);
    const rawRule = String((this.storage.getConfig() && this.storage.getConfig().aiProxyRules) || '').trim();
    if (!rawRule) {
      await ses.setProxy({ mode: 'system', proxyBypassRules: '<local>' });
    } else if (rawRule.toLowerCase() === 'direct') {
      await ses.setProxy({ mode: 'direct' });
    } else {
      await ses.setProxy({
        mode: 'fixed_servers',
        proxyRules: rawRule,
        proxyBypassRules: '<local>',
      });
    }
  }

  _initSessionHygiene() {
    const ses = session.fromPartition(this.partitionName);
    ses.setUserAgent(this.cleanUa);

    const major = (process.versions.chrome || '130').split('.')[0];
    if (!ses.__scholarDockHeadersHooked) {
      ses.__scholarDockHeadersHooked = true;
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
  }

  _cancelInFlightNavigation(provider, view) {
    const st = this._ensureViewState(provider);
    if (view && !view.webContents.isDestroyed() && (st.isTransitioning || view.webContents.isLoading())) {
      try {
        view.webContents.stop();
      } catch (_) {}
    }
    if (st.resolveReady) {
      const fn = st.resolveReady;
      st.resolveReady = null;
      fn();
    }
    st.isTransitioning = false;
    st.pendingTargetUrl = '';
    st.activeLoad = null;
  }

  _markTransitionStart(provider, targetUrl, metaContext = {}) {
    const st = this._ensureViewState(provider);
    if (st.resolveReady) {
      const prevResolve = st.resolveReady;
      st.resolveReady = null;
      prevResolve();
    }
    this._clearBoundSessionInvalid(st);
    st.transitionToken += 1;
    const token = st.transitionToken;
    st.isTransitioning = true;
    st.pendingTargetUrl = targetUrl || '';
    st.activeLoad = {
      token,
      targetUrl: targetUrl || '',
      paperId: metaContext.paperId !== undefined ? metaContext.paperId : this.currentPaperId,
      epoch: metaContext.epoch !== undefined ? metaContext.epoch : this.paperContextEpoch,
      provider,
      kind: metaContext.kind || 'manual',
      retryCount: Number(metaContext.retryCount || 0),
    };

    let resolver = null;
    st.readyPromise = new Promise((resolve) => {
      resolver = resolve;
    });
    st.resolveReady = () => {
      if (st.transitionToken === token) {
        st.isTransitioning = false;
        st.pendingTargetUrl = '';
      }
      if (resolver) {
        const r = resolver;
        resolver = null;
        r();
      }
    };
    return st.activeLoad;
  }

  _markTransitionSettled(provider, expectedToken = null) {
    const st = this._ensureViewState(provider);
    if (expectedToken !== null && st.transitionToken !== expectedToken) {
      return;
    }
    if (st.resolveReady) {
      const fn = st.resolveReady;
      st.resolveReady = null;
      fn();
    } else {
      st.isTransitioning = false;
      st.pendingTargetUrl = '';
    }
  }

  /**
   * Unified settlement & target verification for completed page loads (`did-stop-loading` & `loadURL().then()`):
   * - `blank`: requires landing on a trusted non-auth blank home page (`!threadId`).
   * - `bound`: requires hitting the exact `(trustedOrigin, threadId)` target (`isSameConversationTarget`,
   *   allowing benign query-string redirects like `?hl=zh-CN` while flagging redirects back to `/app` or `/login`
   *   as `boundSessionInvalid = true` with `contextReady = false`!).
   */
  _evaluateAndSettleLoad(provider, view, loadInfo, currentUrl) {
    const st = this._ensureViewState(provider);
    const token = loadInfo ? loadInfo.token : st.transitionToken;
    if (loadInfo && st.transitionToken !== loadInfo.token) {
      return;
    }

    const actualId = extractConversationIdentity(provider, currentUrl, this.providers);
    const isCurrentEpoch = !loadInfo || loadInfo.epoch === this.paperContextEpoch;

    if (loadInfo && loadInfo.kind === 'bound') {
      const hitBoundTarget = isSameConversationTarget(
        provider,
        currentUrl,
        loadInfo.targetUrl,
        this.providers
      );
      this._markTransitionSettled(provider, token);
      if (st.activeLoad && st.activeLoad.token === token) {
        st.activeLoad = null;
      }
      if (isCurrentEpoch) {
        if (hitBoundTarget) {
          this._clearBoundSessionInvalid(st);
          st.confirmedContextEpoch = this.paperContextEpoch;
          st.confirmedPaperId = this.currentPaperId;
        } else {
          st.confirmedContextEpoch = -1;
          st.confirmedPaperId = null;
          st.boundSessionInvalid = true;
          st.boundSessionExpectedUrl = loadInfo.targetUrl || '';
          st.boundSessionActualUrl = currentUrl || '';
          st.boundSessionReason =
            actualId.isAuthPage || !actualId.trustedOrigin
              ? 'auth-required'
              : actualId.threadId
              ? 'wrong-thread'
              : 'redirected-home';
        }
      }
      return;
    }

    if (loadInfo && loadInfo.kind === 'blank') {
      const hitCleanBlank = Boolean(
        actualId.trustedOrigin && !actualId.isAuthPage && !actualId.threadId
      );
      this._markTransitionSettled(provider, token);
      if (st.activeLoad && st.activeLoad.token === token) {
        st.activeLoad = null;
      }
      if (isCurrentEpoch && hitCleanBlank) {
        this._clearBoundSessionInvalid(st);
        st.confirmedContextEpoch = this.paperContextEpoch;
        st.confirmedPaperId = this.currentPaperId;
      } else if (isCurrentEpoch) {
        st.confirmedContextEpoch = -1;
        st.confirmedPaperId = null;
      }
      return;
    }

    // Manual or passive load
    this._markTransitionSettled(provider, token);
    if (loadInfo && st.activeLoad && st.activeLoad.token === token) {
      st.activeLoad = null;
    }
    if (isCurrentEpoch) {
      const cfg = this.storage.getConfig();
      const boundUrl =
        this.currentPaperId &&
        this.storage.getBinding(this.currentPaperId).sessions &&
        this.storage.getBinding(this.currentPaperId).sessions[provider];

      if (
        boundUrl &&
        cfg.autoSwitchPaperSession !== false &&
        !isSameConversationTarget(provider, currentUrl, boundUrl, this.providers)
      ) {
        st.confirmedContextEpoch = -1;
        st.confirmedPaperId = null;
        st.boundSessionInvalid = true;
        st.boundSessionExpectedUrl = boundUrl;
        st.boundSessionActualUrl = currentUrl || '';
        st.boundSessionReason =
          actualId.isAuthPage || !actualId.trustedOrigin ? 'auth-required' : 'redirected-home';
      } else if (actualId.trustedOrigin && !actualId.isAuthPage) {
        this._clearBoundSessionInvalid(st);
        st.confirmedContextEpoch = this.paperContextEpoch;
        st.confirmedPaperId = this.currentPaperId;
      }
    }
  }

  _loadUrlTracked(provider, view, targetUrl, metaContext = {}) {
    if (!view || view.webContents.isDestroyed()) return;
    if (view.webContents.isLoading()) {
      try {
        view.webContents.stop();
      } catch (_) {}
    }
    const loadInfo = this._markTransitionStart(provider, targetUrl, metaContext);
    view.webContents
      .loadURL(targetUrl)
      .then(() => {
        const st = this._ensureViewState(provider);
        if (st.transitionToken !== loadInfo.token || view.webContents.isDestroyed()) return;
        const currentUrl = view.webContents.getURL() || targetUrl;
        this._evaluateAndSettleLoad(provider, view, loadInfo, currentUrl);
        if (provider === this.activeProvider) {
          this.onStateChange(this._buildPublicState(provider, view));
        }
      })
      .catch(() => {
        this._markTransitionSettled(provider, loadInfo.token);
      });
  }

  async _waitForViewReady(provider, timeoutMs = 8000) {
    const view = this._getOrCreateView(provider);
    const st = this._ensureViewState(provider);
    const wc = view.webContents;
    if (!st.isTransitioning && !wc.isLoading()) {
      return;
    }

    await new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (!wc.isDestroyed()) {
          wc.removeListener('did-stop-loading', check);
          wc.removeListener('did-fail-load', check);
        }
        resolve();
      };
      const check = () => {
        if (wc.isDestroyed() || (!st.isTransitioning && !wc.isLoading())) {
          finish();
        }
      };

      wc.on('did-stop-loading', check);
      wc.on('did-fail-load', check);
      Promise.resolve(st.readyPromise).then(check, check);
      timer = setTimeout(finish, timeoutMs);
      check();
    });
  }

  _getOrCreateView(provider, { initialUrl, paperId, epoch, kind } = {}) {
    if (this.views.has(provider)) {
      return this.views.get(provider);
    }
    const meta = this._getMeta(provider);
    const st = this._ensureViewState(provider);

    const view = new WebContentsView({
      webPreferences: {
        partition: this.partitionName,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true,
      },
    });

    view.webContents.setUserAgent(this.cleanUa);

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
              partition: this.partitionName,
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

    const handleViewEvent = (eventType, navigatedUrl = '') => {
      if (view.webContents.isDestroyed()) return;
      const currentUrl = navigatedUrl || view.webContents.getURL();
      st.url = currentUrl;
      st.title = view.webContents.getTitle();
      st.isLoading = view.webContents.isLoading();

      const activeLoad = st.activeLoad;
      const isCommittedNavigation =
        eventType === 'did-navigate' || eventType === 'did-navigate-in-page';

      // Guard 1: If a stale DIFFERENT thread navigation committed while transitioning, suppress & re-enforce with strict retry cap.
      // Same-thread query-parameter redirects (`isSameConversationTarget`) are accepted without re-requesting;
      // server redirects from a bound thread back to home/login (`!isSpecificConversationUrl`) settle once into `boundSessionInvalid`.
      if (
        isCommittedNavigation &&
        st.isTransitioning &&
        activeLoad &&
        activeLoad.epoch === this.paperContextEpoch
      ) {
        if (
          activeLoad.kind === 'blank' &&
          isSpecificConversationUrl(provider, currentUrl, this.providers)
        ) {
          this._suppressUrlForPaper(this.currentPaperId, provider, currentUrl);
          if ((activeLoad.retryCount || 0) < MAX_NAV_ENFORCE_RETRIES) {
            this._loadUrlTracked(provider, view, activeLoad.targetUrl, {
              ...activeLoad,
              retryCount: (activeLoad.retryCount || 0) + 1,
            });
            return;
          }
        }
        if (
          activeLoad.kind === 'bound' &&
          !isSameConversationTarget(provider, currentUrl, activeLoad.targetUrl, this.providers) &&
          isSpecificConversationUrl(provider, currentUrl, this.providers)
        ) {
          this._suppressUrlForPaper(this.currentPaperId, provider, currentUrl);
          if ((activeLoad.retryCount || 0) < MAX_NAV_ENFORCE_RETRIES) {
            this._loadUrlTracked(provider, view, activeLoad.targetUrl, {
              ...activeLoad,
              retryCount: (activeLoad.retryCount || 0) + 1,
            });
            return;
          }
        }
      }

      // Guard 2: Unified settlement when loading stops
      if (eventType === 'did-stop-loading' && !view.webContents.isLoading()) {
        if (!activeLoad || activeLoad.epoch === this.paperContextEpoch) {
          this._evaluateAndSettleLoad(provider, view, activeLoad, currentUrl);
        }
      }

      // Guard 3: If an already-settled bound paper navigates away (e.g. SPA redirect to home or login), invalidate readiness immediately
      if (isCommittedNavigation && !st.isTransitioning && this.currentPaperId) {
        const cfgCheck = this.storage.getConfig();
        const bCheck = this.storage.getBinding(this.currentPaperId);
        const boundCheckUrl = bCheck && bCheck.sessions && bCheck.sessions[provider];
        if (
          boundCheckUrl &&
          cfgCheck.autoSwitchPaperSession !== false &&
          !isSameConversationTarget(provider, currentUrl, boundCheckUrl, this.providers)
        ) {
          const liveId = extractConversationIdentity(provider, currentUrl, this.providers);
          st.confirmedContextEpoch = -1;
          st.confirmedPaperId = null;
          st.boundSessionInvalid = true;
          st.boundSessionExpectedUrl = boundCheckUrl;
          st.boundSessionActualUrl = currentUrl;
          st.boundSessionReason =
            liveId.isAuthPage || !liveId.trustedOrigin ? 'auth-required' : 'redirected-home';
        }
      }

      // Background views ONLY update their own internal state and NEVER emit or auto-bind foreground state
      if (provider !== this.activeProvider) {
        return;
      }

      let autoBound = false;
      const cfg = this.storage.getConfig();

      if (
        isCommittedNavigation &&
        !st.isTransitioning &&
        this.currentPaperId &&
        st.confirmedContextEpoch === this.paperContextEpoch &&
        st.confirmedPaperId === this.currentPaperId &&
        cfg.autoBindNewSession &&
        isSpecificConversationUrl(provider, currentUrl, this.providers) &&
        !this._isUrlSuppressedForPaper(this.currentPaperId, provider, currentUrl)
      ) {
        const binding = this.storage.getBinding(this.currentPaperId);
        if (!binding.sessions || !binding.sessions[provider]) {
          this.storage.bindSessionUrl(this.currentPaperId, provider, currentUrl);
          autoBound = true;
        }
      }

      this.onStateChange(this._buildPublicState(provider, view, { autoBound }));
    };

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
        this._markTransitionSettled(provider);
        st.activeLoad = null;
        if (String(validatedURL || '').startsWith('data:')) return;
        const targetUrl = validatedURL || meta.homeUrl;
        let resolvedProxy = 'SYSTEM';
        try {
          resolvedProxy = await session.fromPartition(this.partitionName).resolveProxy(targetUrl);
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
        if (!view.webContents.isDestroyed()) {
          view.webContents
            .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(errHtml)}`)
            .catch(() => {});
        }
      }
    );

    this.views.set(provider, view);
    const startUrl = initialUrl || meta.homeUrl;
    this._loadUrlTracked(provider, view, startUrl, {
      paperId: paperId !== undefined ? paperId : this.currentPaperId,
      epoch: epoch !== undefined ? epoch : this.paperContextEpoch,
      kind: kind || 'blank',
    });
    return view;
  }

  _buildPublicState(provider, view, { autoBound = false } = {}) {
    const wc = view.webContents;
    const st = this._ensureViewState(provider);
    const currentUrl = wc.getURL() || this._getMeta(provider).homeUrl;
    const isErrorPage = String(currentUrl || '').startsWith('data:text/html');
    const liveId = extractConversationIdentity(provider, currentUrl, this.providers);

    let boundMismatch = false;
    let boundUrl = '';
    if (this.currentPaperId) {
      const binding = this.storage.getBinding(this.currentPaperId);
      boundUrl = (binding && binding.sessions && binding.sessions[provider]) || '';
      if (
        boundUrl &&
        this.storage.getConfig().autoSwitchPaperSession !== false &&
        !isSameConversationTarget(provider, currentUrl, boundUrl, this.providers)
      ) {
        boundMismatch = true;
      }
    }

    const epochMatches =
      !this.currentPaperId ||
      (st.confirmedContextEpoch === this.paperContextEpoch &&
        st.confirmedPaperId === this.currentPaperId);
    const isLoading = wc.isLoading() || st.isTransitioning;
    const boundSessionInvalid = Boolean(
      this.currentPaperId && !isLoading && (st.boundSessionInvalid || boundMismatch)
    );
    const contextReady = Boolean(
      !isLoading &&
        !isErrorPage &&
        liveId.trustedOrigin &&
        !liveId.isAuthPage &&
        !boundSessionInvalid &&
        epochMatches
    );

    return {
      provider,
      url: currentUrl,
      title: wc.getTitle(),
      isLoading,
      contextReady,
      boundSessionInvalid,
      boundSessionExpectedUrl: st.boundSessionExpectedUrl || boundUrl || '',
      boundSessionReason: st.boundSessionReason || (boundMismatch ? 'redirected-home' : ''),
      paperContextEpoch: this.paperContextEpoch,
      confirmedPaperId: st.confirmedPaperId,
      canGoBack: wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack(),
      canGoForward: wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward(),
      isSpecificThread: isSpecificConversationUrl(provider, currentUrl, this.providers),
      autoBound,
      paperId: this.currentPaperId,
    };
  }

  init() {
    this.switchProvider(this.activeProvider);
  }

  switchProvider(provider) {
    const targetProvider = this.providers[provider] ? provider : 'gemini';
    this.activeProvider = targetProvider;
    this.storage.updateConfig({ activeAiProvider: targetProvider });

    for (const [, v] of this.views.entries()) {
      try {
        this.mainWindow.contentView.removeChildView(v);
      } catch (_) {}
    }

    const activeView = this._getOrCreateView(targetProvider);
    if (this.visible) {
      try {
        this.mainWindow.contentView.addChildView(activeView);
      } catch (_) {}
      activeView.setBounds(this.bounds);
    }

    if (this.currentPaperId) {
      this.setActivePaper(this.currentPaperId, { reason: 'provider-switch' });
    }

    const publicState = this._buildPublicState(targetProvider, activeView);
    this.onStateChange(publicState);
    return {
      provider: targetProvider,
      url: publicState.url,
      contextReady: publicState.contextReady,
    };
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

  /**
   * Switch active paper context with strict epoch & pending-navigation isolation:
   * - Immediately stops any mismatched in-flight navigation from an earlier paper.
   * - Suppresses both current URL and any pending in-flight thread URL from auto-binding to the new paper.
   * - Always reloads a clean `homeUrl` when switching between different papers into an unbound paper
   *   so unsent input drafts, pasted attachments, and uncommitted navigations never leak across papers.
   */
  setActivePaper(paperId, { reason = 'paper-switch' } = {}) {
    const prevPaperId = this.currentPaperId;
    this.paperContextEpoch += 1;
    const epoch = this.paperContextEpoch;
    this.currentPaperId = paperId || null;
    if (!paperId) {
      return { switched: false, paperContextEpoch: epoch };
    }

    // Cancel any mismatched in-flight navigation on background provider views as well
    for (const [bgProv, bgView] of this.views.entries()) {
      if (bgProv === this.activeProvider) continue;
      const bgSt = this._ensureViewState(bgProv);
      if (bgSt.activeLoad && bgSt.activeLoad.paperId && bgSt.activeLoad.paperId !== paperId) {
        this._cancelInFlightNavigation(bgProv, bgView);
      }
    }

    const provider = this.activeProvider;
    const meta = this._getMeta(provider);
    const st = this._ensureViewState(provider);
    const cfg = this.storage.getConfig();
    const binding = this.storage.getBinding(paperId);
    const boundUrl = binding.sessions && binding.sessions[provider];

    const existingView = this.views.get(provider);
    const existingUrl = existingView ? existingView.webContents.getURL() : '';
    const pendingUrl =
      st.pendingTargetUrl || (st.activeLoad && st.activeLoad.targetUrl) || '';

    for (const candidatePriorUrl of [existingUrl, pendingUrl]) {
      if (
        candidatePriorUrl &&
        isSpecificConversationUrl(provider, candidatePriorUrl, this.providers) &&
        (!boundUrl ||
          !isSameConversationTarget(provider, candidatePriorUrl, boundUrl, this.providers))
      ) {
        this._suppressUrlForPaper(paperId, provider, candidatePriorUrl);
      }
    }

    if (!cfg.autoSwitchPaperSession) {
      if (
        existingView &&
        st.activeLoad &&
        st.activeLoad.paperId &&
        st.activeLoad.paperId !== paperId
      ) {
        this._cancelInFlightNavigation(provider, existingView);
      }
      if (existingView && !existingView.webContents.isLoading() && !st.isTransitioning) {
        this._clearBoundSessionInvalid(st);
        st.confirmedContextEpoch = epoch;
        st.confirmedPaperId = paperId;
      }
      if (existingView) {
        this.onStateChange(this._buildPublicState(provider, existingView));
      }
      return { switched: false, boundUrl: boundUrl || null, paperContextEpoch: epoch };
    }

    if (boundUrl) {
      const hadView = this.views.has(provider);
      const view = this._getOrCreateView(provider, {
        initialUrl: boundUrl,
        paperId,
        epoch,
        kind: 'bound',
      });

      if (!hadView) {
        this.onStateChange(this._buildPublicState(provider, view));
        return { switched: true, mode: 'bound', url: boundUrl, paperContextEpoch: epoch };
      }

      const settledOnBoundUrl =
        !st.isTransitioning &&
        !view.webContents.isLoading() &&
        !st.boundSessionInvalid &&
        isSameConversationTarget(provider, view.webContents.getURL(), boundUrl, this.providers);

      if (settledOnBoundUrl) {
        this._clearBoundSessionInvalid(st);
        st.confirmedContextEpoch = epoch;
        st.confirmedPaperId = paperId;
        this.onStateChange(this._buildPublicState(provider, view));
        return { switched: false, mode: 'bound-ready', url: boundUrl, paperContextEpoch: epoch };
      }

      this._cancelInFlightNavigation(provider, view);
      this._loadUrlTracked(provider, view, boundUrl, {
        paperId,
        epoch,
        kind: 'bound',
      });
      this.onStateChange(this._buildPublicState(provider, view));
      return { switched: true, mode: 'bound', url: boundUrl, paperContextEpoch: epoch };
    }

    // Unbound paper with autoSwitchPaperSession=true
    const homeUrl = meta.homeUrl;
    const hadView = this.views.has(provider);
    const view = this._getOrCreateView(provider, {
      initialUrl: homeUrl,
      paperId,
      epoch,
      kind: 'blank',
    });

    if (!hadView) {
      this.onStateChange(this._buildPublicState(provider, view));
      return { switched: true, mode: 'blank', url: homeUrl, paperContextEpoch: epoch };
    }

    // Re-selecting the SAME already-confirmed unbound paper preserves any unsent draft text/attachments on its blank home page,
    // while switching between DIFFERENT papers (`prevPaperId !== paperId`) always reloads a clean blank home page.
    const curIdentity = extractConversationIdentity(
      provider,
      view.webContents.getURL(),
      this.providers
    );
    const isSamePaperReconfirm =
      prevPaperId === paperId &&
      st.confirmedPaperId === paperId &&
      !st.isTransitioning &&
      !view.webContents.isLoading() &&
      curIdentity.trustedOrigin &&
      !curIdentity.isAuthPage &&
      !curIdentity.threadId;

    if (isSamePaperReconfirm) {
      this._clearBoundSessionInvalid(st);
      st.confirmedContextEpoch = epoch;
      st.confirmedPaperId = paperId;
      this.onStateChange(this._buildPublicState(provider, view));
      return { switched: false, mode: 'blank-ready', boundUrl: null, url: homeUrl, paperContextEpoch: epoch };
    }

    // Force-cancel any pending navigation (e.g. slowA) AND reload a fresh blank home page
    // so zero uncommitted navigations, unsent prompt drafts, or pasted attachments leak to this unbound paper!
    this._cancelInFlightNavigation(provider, view);
    this._loadUrlTracked(provider, view, homeUrl, {
      paperId,
      epoch,
      kind: 'blank',
    });
    this.onStateChange(this._buildPublicState(provider, view));
    return { switched: true, mode: 'blank', url: homeUrl, paperContextEpoch: epoch };
  }

  bindCurrentUrlToPaper(paperId, options = {}) {
    if (!paperId) {
      throw new Error('请先在左侧选择一篇文献');
    }
    if (paperId !== this.currentPaperId) {
      throw new Error('当前文献上下文正在切换中，请等待加载稳定后再绑定');
    }
    const provider = this.activeProvider;
    if (options.expectedProvider && options.expectedProvider !== provider) {
      throw new Error('AI 服务标签已切换，请重新确认当前对话后再绑定');
    }
    if (
      options.expectedEpoch !== undefined &&
      Number(options.expectedEpoch) !== this.paperContextEpoch
    ) {
      throw new Error('文献会话上下文已更新，请等待页面就绪后再绑定');
    }

    const view = this.views.get(provider);
    const st = this._ensureViewState(provider);
    if (!view || view.webContents.isDestroyed() || st.isTransitioning || view.webContents.isLoading()) {
      throw new Error('右侧页面正在加载或切换中，无法将未就绪页面绑定给当前文献');
    }
    if (st.confirmedContextEpoch !== this.paperContextEpoch || st.confirmedPaperId !== paperId) {
      throw new Error('右侧页面尚未与当前文献确认同步，无法绑定上一篇残留对话');
    }

    const url = view.webContents.getURL();
    if (!isSpecificConversationUrl(provider, url, this.providers)) {
      throw new Error('当前页面是空白对话首页或登录页，请先发送一条消息生成具体对话链接后再绑定');
    }

    this._clearSuppressedUrlForPaper(paperId, provider, url);
    this._clearBoundSessionInvalid(st);
    const binding = this.storage.bindSessionUrl(paperId, provider, url);
    this.onStateChange(this._buildPublicState(provider, view));
    return {
      binding,
      allBindings: this.storage.getAllBindings(),
      url,
      provider,
    };
  }

  unbindPaperSession(paperId, { startNewChat = false } = {}) {
    const provider = this.activeProvider;
    const prevBinding = this.storage.getBinding(paperId);
    const prevBoundUrl = prevBinding && prevBinding.sessions && prevBinding.sessions[provider];
    const currentUrl = this.getCurrentUrl();
    const view = this.views.get(provider);
    const st = this._ensureViewState(provider);

    if (prevBoundUrl) {
      this._suppressUrlForPaper(paperId, provider, prevBoundUrl);
    }
    if (currentUrl && isSpecificConversationUrl(provider, currentUrl, this.providers)) {
      this._suppressUrlForPaper(paperId, provider, currentUrl);
    }

    const binding = this.storage.bindSessionUrl(paperId, provider, null);
    this._clearBoundSessionInvalid(st);

    if (view && !view.webContents.isDestroyed() && paperId === this.currentPaperId) {
      if (startNewChat) {
        this.navigate('new-chat');
      } else {
        const curId = extractConversationIdentity(provider, currentUrl, this.providers);
        if (
          !st.isTransitioning &&
          !view.webContents.isLoading() &&
          curId.trustedOrigin &&
          !curId.isAuthPage
        ) {
          st.confirmedContextEpoch = this.paperContextEpoch;
          st.confirmedPaperId = paperId;
        }
        this.onStateChange(this._buildPublicState(provider, view));
      }
    }

    return {
      binding,
      allBindings: this.storage.getAllBindings(),
      provider,
    };
  }

  retryBoundSession(paperId = this.currentPaperId) {
    const targetPaperId = paperId || this.currentPaperId;
    if (!targetPaperId) return null;
    const provider = this.activeProvider;
    const binding = this.storage.getBinding(targetPaperId);
    const boundUrl = binding && binding.sessions && binding.sessions[provider];
    if (!boundUrl) return null;
    const view = this._getOrCreateView(provider);
    this._cancelInFlightNavigation(provider, view);
    this._loadUrlTracked(provider, view, boundUrl, {
      paperId: this.currentPaperId,
      epoch: this.paperContextEpoch,
      kind: 'bound',
    });
    this.onStateChange(this._buildPublicState(provider, view));
    return { url: boundUrl, provider };
  }

  navigate(actionOrUrl) {
    const provider = this.activeProvider;
    const meta = this._getMeta(provider);
    const view = this._getOrCreateView(provider);
    const wc = view.webContents;

    if (actionOrUrl === 'back') {
      if (wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack()) wc.goBack();
    } else if (actionOrUrl === 'forward') {
      if (wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward()) wc.goForward();
    } else if (actionOrUrl === 'reload') {
      wc.reload();
    } else if (actionOrUrl === 'home' || actionOrUrl === 'new-chat') {
      const curUrl = wc.getURL();
      if (this.currentPaperId && isSpecificConversationUrl(provider, curUrl)) {
        const b = this.storage.getBinding(this.currentPaperId);
        if (!b.sessions || !b.sessions[provider]) {
          this._suppressUrlForPaper(this.currentPaperId, provider, curUrl);
        }
      }
      this._cancelInFlightNavigation(provider, view);
      this._loadUrlTracked(provider, view, meta.homeUrl, {
        paperId: this.currentPaperId,
        epoch: this.paperContextEpoch,
        kind: 'blank',
      });
    } else if (typeof actionOrUrl === 'string' && /^(https?:|file:|data:|scholardock-test:)/i.test(actionOrUrl)) {
      this._cancelInFlightNavigation(provider, view);
      this._loadUrlTracked(provider, view, actionOrUrl, {
        paperId: this.currentPaperId,
        epoch: this.paperContextEpoch,
        kind: 'manual',
      });
    }
    return { url: wc.getURL() };
  }

  getCurrentUrl() {
    const view = this.views.get(this.activeProvider);
    return view ? view.webContents.getURL() : this._getMeta(this.activeProvider).homeUrl;
  }

  _assertTargetContextMatches({ expectedPaperId, expectedProvider, expectedEpoch } = {}) {
    if (expectedEpoch !== undefined && expectedEpoch !== this.paperContextEpoch) {
      throw new Error('当前阅读文献或会话上下文已切换，已取消向旧页面粘贴');
    }
    if (expectedProvider && expectedProvider !== this.activeProvider) {
      throw new Error('右侧 AI 服务标签已切换，已取消向旧页面粘贴');
    }
    if (expectedPaperId && this.currentPaperId && expectedPaperId !== this.currentPaperId) {
      throw new Error('当前阅读文献已切换，已取消向旧文献会话粘贴');
    }
  }

  _assertLivePageMatchesPaperBinding(provider, view) {
    const st = this._ensureViewState(provider);
    const wc = view.webContents;
    const currentUrl = wc.getURL();
    if (!currentUrl || currentUrl === 'about:blank' || currentUrl.startsWith('data:text/html')) {
      throw new Error('右侧 AI 页面尚未就绪或连接异常，请等待页面加载完成后重试');
    }

    const liveId = extractConversationIdentity(provider, currentUrl, this.providers);
    if (!liveId.trustedOrigin || liveId.isAuthPage) {
      throw new Error('右侧 AI 页面处于登录或非对话页面，请先完成登录并进入对话界面后再发送');
    }

    if (st.boundSessionInvalid) {
      throw new Error(
        '已绑定的历史对话未能打开（已跳转回首页或登录页），请点击右侧「重试原对话」或「解绑 / 改用新会话」'
      );
    }

    if (this.currentPaperId && this.storage.getConfig().autoSwitchPaperSession !== false) {
      const binding = this.storage.getBinding(this.currentPaperId);
      const boundUrl = binding && binding.sessions && binding.sessions[provider];
      if (boundUrl && !isSameConversationTarget(provider, currentUrl, boundUrl, this.providers)) {
        throw new Error(
          '当前页面与本文献绑定的目标对话不一致（可能已退回首页或登录页），请重新打开原对话或解绑后改用新会话'
        );
      }
    }
  }

  async _focusAndProbePromptInput(wc, options = {}) {
    if (!wc || wc.isDestroyed()) {
      throw new Error('右侧 AI 视图已销毁');
    }
    const provider = String(options.provider || this.activeProvider || 'gemini').toLowerCase();
    const createAnchorToken = String(options.createAnchorToken || '');
    const requireAnchorToken = String(options.requireAnchorToken || '');
    const expectedAnchorId = String(options.anchorId || '');

    wc.focus();
    let probe = null;
    try {
      probe = await wc.executeJavaScript(
        `(() => {
          const opts = ${JSON.stringify({
            provider,
            createAnchorToken,
            requireAnchorToken,
            expectedAnchorId,
          })};

          function isUsableInput(el) {
            if (!el || !el.isConnected || el.disabled || el.readOnly) return false;
            if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return false;
            const style = window.getComputedStyle(el);
            if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          }

          function isLikelyUnrelatedField(el) {
            if (!el) return true;
            if (el.closest && el.closest('dialog, [role="dialog"], [aria-modal="true"], header, nav')) {
              return true;
            }
            const meta = [
              el.id || '',
              el.name || '',
              (el.getAttribute && el.getAttribute('aria-label')) || '',
              (el.getAttribute && el.getAttribute('placeholder')) || '',
              (el.getAttribute && el.getAttribute('data-testid')) || '',
            ]
              .join(' ')
              .toLowerCase();
            return /\\b(feedback|search|filter|rename|comment|title-input|find)\\b/.test(meta);
          }

          function countAttachments() {
            const q = document.querySelectorAll(
              '[data-attachment], [data-testid*="attachment"], [data-testid*="file"], img[src^="blob:"], .attachment-chip, [aria-label*="Remove file"], [aria-label*="移除"]'
            );
            return q ? q.length : 0;
          }

          function readTextLen(el) {
            if (!el) return 0;
            const raw = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : el.innerText;
            return String(raw || '').trim().length;
          }

          const providerSelectors =
            opts.provider === 'chatgpt'
              ? [
                  '#prompt-textarea',
                  'div#prompt-textarea[contenteditable="true"]',
                  'form [data-testid*="composer"] [contenteditable="true"]',
                  'div.ProseMirror[contenteditable="true"]',
                  'div[contenteditable="true"][role="textbox"]',
                ]
              : opts.provider === 'claude'
              ? [
                  '#prompt-textarea',
                  'div.ProseMirror[contenteditable="true"]',
                  'fieldset [contenteditable="true"]',
                  'div[contenteditable="true"][role="textbox"]',
                ]
              : [
                  '#prompt-textarea',
                  'rich-textarea .ql-editor[contenteditable="true"]',
                  'rich-textarea [contenteditable="true"]',
                  '.ql-editor[contenteditable="true"]',
                  'div.ProseMirror[contenteditable="true"]',
                  'div[contenteditable="true"][role="textbox"]',
                ];

          let target = null;
          let matchedSelector = '';

          if (opts.requireAnchorToken) {
            // Phase 2 (caption): strictly lock to the exact message editor (or its composer container) from Phase 1!
            const anchored = document.querySelector(
              '[data-sd-paste-anchor="' + opts.requireAnchorToken + '"]'
            );
            if (isUsableInput(anchored) && !isLikelyUnrelatedField(anchored)) {
              target = anchored;
              matchedSelector = 'paste-anchor';
            } else {
              const container = document.querySelector(
                '[data-sd-paste-container="' + opts.requireAnchorToken + '"]'
              );
              if (container) {
                for (const sel of [...providerSelectors, '[contenteditable="true"]', 'textarea']) {
                  const cand = container.querySelector(sel);
                  if (isUsableInput(cand) && !isLikelyUnrelatedField(cand)) {
                    target = cand;
                    matchedSelector = 'paste-container:' + sel;
                    break;
                  }
                }
              }
              if (!target && opts.expectedAnchorId) {
                const byId = document.getElementById(opts.expectedAnchorId);
                if (isUsableInput(byId) && !isLikelyUnrelatedField(byId)) {
                  target = byId;
                  matchedSelector = '#' + opts.expectedAnchorId;
                }
              }
            }
          } else {
            // Phase 1: prioritize provider-specific message composer selectors OVER arbitrary document.activeElement
            for (const sel of providerSelectors) {
              const candidates = document.querySelectorAll(sel);
              for (const candidate of candidates) {
                if (isUsableInput(candidate) && !isLikelyUnrelatedField(candidate)) {
                  target = candidate;
                  matchedSelector = sel;
                  break;
                }
              }
              if (target) break;
            }

            if (!target) {
              const active = document.activeElement;
              if (
                active &&
                (active.tagName === 'TEXTAREA' || active.isContentEditable) &&
                isUsableInput(active) &&
                !isLikelyUnrelatedField(active)
              ) {
                target = active;
                matchedSelector = 'activeElement';
              }
            }

            if (!target) {
              for (const sel of ['main [contenteditable="true"]', 'form textarea', '[contenteditable="true"]', 'textarea']) {
                const candidates = document.querySelectorAll(sel);
                for (const candidate of candidates) {
                  if (isUsableInput(candidate) && !isLikelyUnrelatedField(candidate)) {
                    target = candidate;
                    matchedSelector = sel;
                    break;
                  }
                }
                if (target) break;
              }
            }
          }

          if (!target) {
            return { found: false, reason: opts.requireAnchorToken ? 'anchor-not-found' : 'no-input' };
          }

          target.focus();
          const activeAfterFocus = document.activeElement;
          const focusConfirmed =
            activeAfterFocus === target ||
            Boolean(target.isContentEditable && activeAfterFocus && target.contains(activeAfterFocus));
          if (!focusConfirmed) {
            return { found: false, reason: 'focus-not-confirmed' };
          }

          if (opts.createAnchorToken) {
            target.setAttribute('data-sd-paste-anchor', opts.createAnchorToken);
            const container =
              target.closest && target.closest('rich-textarea, form, fieldset, [data-testid*="composer"]');
            if (container) {
              container.setAttribute('data-sd-paste-container', opts.createAnchorToken);
            }
          }

          if (target.isContentEditable) {
            const selObj = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(target);
            range.collapse(false);
            selObj.removeAllRanges();
            selObj.addRange(range);
          }

          return {
            found: true,
            selector: matchedSelector,
            tagName: target.tagName,
            elementId: target.id || '',
            textLen: readTextLen(target),
            attachmentCount: countAttachments(),
          };
        })();`,
        true
      );
    } catch (err) {
      throw new Error(`无法访问右侧 AI 页面输入框: ${err.message || err}`);
    }

    if (!probe || !probe.found) {
      if (requireAnchorToken) {
        throw new Error('右侧消息主编辑区无法重新确认焦点（焦点已切换至其他区域），已停止粘贴说明文字');
      }
      throw new Error('未在右侧 AI 页面找到可用的对话输入框（请确认已登录并进入对话界面）');
    }
    return probe;
  }

  _assertSamePasteTargetAsInitial(provider, view, initialUrl, callContext) {
    this._assertTargetContextMatches(callContext);
    const st = this._ensureViewState(provider);
    const wc = view.webContents;
    if (wc.isDestroyed()) {
      throw new Error('右侧 AI 视图已销毁');
    }
    if (st.isTransitioning || wc.isLoading()) {
      throw new Error('右侧页面在粘贴中途正在加载或跳转，已停止粘贴附加说明');
    }

    const liveUrl = wc.getURL();
    const initId = extractConversationIdentity(provider, initialUrl, this.providers);
    const liveId = extractConversationIdentity(provider, liveUrl, this.providers);
    if (!liveId.trustedOrigin || liveId.isAuthPage) {
      throw new Error('右侧页面已离开有效对话界面，已停止粘贴附加说明');
    }

    // Enforce identical conversation target across Phase 1 (image) and Phase 2 (caption)
    // for BOTH bound papers (`initId.threadId` set) AND unbound papers (`initId.threadId === null`)!
    if (initId.threadId) {
      if (liveId.threadId !== initId.threadId) {
        throw new Error('右侧对话线程在图片粘贴后发生切换，已停止向新对话粘贴说明文字');
      }
    } else if (
      liveId.threadId !== null ||
      String(liveId.origin || '').toLowerCase() !== String(initId.origin || '').toLowerCase()
    ) {
      throw new Error('右侧空白对话页面在图片粘贴后跳转至其他会话，已停止粘贴说明文字');
    }

    this._assertLivePageMatchesPaperBinding(provider, view);
    if (
      this.currentPaperId &&
      (st.confirmedContextEpoch !== this.paperContextEpoch ||
        st.confirmedPaperId !== this.currentPaperId)
    ) {
      throw new Error('右侧目标文献对话上下文已失效，已停止粘贴附加说明');
    }
  }

  async _prepareAndFocusPromptInput(provider, expectedContext = {}) {
    const callContext = {
      ...expectedContext,
      expectedEpoch:
        expectedContext.expectedEpoch !== undefined
          ? expectedContext.expectedEpoch
          : this.paperContextEpoch,
    };

    await this._waitForViewReady(provider, 8000);
    this._assertTargetContextMatches(callContext);

    const view = this._getOrCreateView(provider);
    const st = this._ensureViewState(provider);
    const wc = view.webContents;
    if (wc.isDestroyed()) {
      throw new Error('右侧 AI 视图已销毁');
    }
    if (st.isTransitioning || wc.isLoading()) {
      throw new Error('右侧目标对话仍在加载中，请等待页面就绪后重试');
    }
    this._assertLivePageMatchesPaperBinding(provider, view);
    if (
      this.currentPaperId &&
      (st.confirmedContextEpoch !== this.paperContextEpoch ||
        st.confirmedPaperId !== this.currentPaperId)
    ) {
      throw new Error('右侧目标文献对话上下文尚未确认就绪，请稍候重试');
    }

    const initialUrl = wc.getURL();
    const probe = await this._focusAndProbePromptInput(wc, {
      provider,
      createAnchorToken: expectedContext.createAnchorToken || '',
    });

    await new Promise((r) => setTimeout(r, 35));
    this._assertSamePasteTargetAsInitial(provider, view, initialUrl, callContext);
    return { view, probe, callContext, initialUrl };
  }

  async _inspectPostPasteStatus(view, { expectAttachment = false, expectTextSnippet = '', beforeProbe }) {
    await new Promise((r) => setTimeout(r, 95));
    if (view.webContents.isDestroyed()) {
      return { confirmed: false, status: 'paste_attempted' };
    }
    try {
      const check = await view.webContents.executeJavaScript(
        `(() => {
          const active = document.activeElement;
          let textVal = '';
          if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
            textVal = active.value || '';
          } else if (active && active.isContentEditable) {
            textVal = active.innerText || '';
          } else {
            const fallback = document.querySelector('#prompt-textarea, [contenteditable="true"], textarea');
            if (fallback) textVal = fallback.value || fallback.innerText || '';
          }
          const attNodes = document.querySelectorAll(
            '[data-attachment], [data-testid*="attachment"], [data-testid*="file"], img[src^="blob:"], .attachment-chip, [aria-label*="Remove file"], [aria-label*="移除"]'
          );
          return {
            textVal: String(textVal || ''),
            textLen: String(textVal || '').trim().length,
            attachmentCount: attNodes ? attNodes.length : 0,
          };
        })();`,
        true
      );
      if (expectAttachment) {
        const confirmed = check.attachmentCount > (beforeProbe ? beforeProbe.attachmentCount : 0);
        return {
          confirmed,
          status: confirmed ? 'confirmed' : 'paste_attempted',
        };
      }
      const snippet = String(expectTextSnippet || '').trim().slice(0, 18);
      const confirmed =
        check.textLen > (beforeProbe ? beforeProbe.textLen : 0) ||
        Boolean(snippet && check.textVal.includes(snippet));
      return {
        confirmed,
        status: confirmed ? 'confirmed' : 'paste_attempted',
      };
    } catch (_) {
      return { confirmed: false, status: 'paste_attempted' };
    }
  }

  async pasteTextToAi(text, options = {}) {
    const provider = options.expectedProvider || this.activeProvider;
    const expectedContext = {
      expectedPaperId: options.expectedPaperId || this.currentPaperId,
      expectedProvider: provider,
      expectedEpoch: this.paperContextEpoch,
    };
    const { view, probe } = await this._prepareAndFocusPromptInput(provider, expectedContext);

    const textStr = String(text || '');
    this.clipboardAdapter.writeText(textStr);
    await this.clipboardAdapter.pasteToWebContents(view.webContents);

    const verify = await this._inspectPostPasteStatus(view, {
      expectAttachment: false,
      expectTextSnippet: textStr,
      beforeProbe: probe,
    });

    return {
      ok: true,
      provider,
      status: verify.status,
      confirmed: verify.confirmed,
    };
  }

  async pasteImageToAi(dataUrl, captionText = '', options = {}) {
    const img = nativeImage.createFromDataURL(dataUrl);
    if (img.isEmpty()) {
      throw new Error('截图为空，无法粘贴到 AI 输入框');
    }

    const provider = options.expectedProvider || this.activeProvider;
    const pasteAnchorToken = `sd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const expectedContext = {
      expectedPaperId: options.expectedPaperId || this.currentPaperId,
      expectedProvider: provider,
      expectedEpoch: this.paperContextEpoch,
      createAnchorToken: pasteAnchorToken,
    };
    const { view, probe, callContext, initialUrl } = await this._prepareAndFocusPromptInput(
      provider,
      expectedContext
    );

    try {
      this.clipboardAdapter.writeImage(img, dataUrl);
      await this.clipboardAdapter.pasteToWebContents(view.webContents);

      const imgVerify = await this._inspectPostPasteStatus(view, {
        expectAttachment: true,
        beforeProbe: probe,
      });

      if (captionText) {
        await new Promise((r) => setTimeout(r, this.captionDelayMs));
        try {
          // Re-verify live URL, original thread/blank target, loading state, AND exact same message composer BEFORE touching clipboard for caption!
          this._assertSamePasteTargetAsInitial(provider, view, initialUrl, callContext);
          await this._focusAndProbePromptInput(view.webContents, {
            provider,
            requireAnchorToken: pasteAnchorToken,
            anchorId: probe.elementId || '',
          });
          this._assertSamePasteTargetAsInitial(provider, view, initialUrl, callContext);
        } catch (captionErr) {
          return {
            ok: true,
            partial: true,
            captionSkipped: true,
            captionError: captionErr.message || String(captionErr),
            provider,
            status: 'partial_image_only',
            confirmed: imgVerify.confirmed,
          };
        }
        this.clipboardAdapter.writeText(captionText);
        await this.clipboardAdapter.pasteToWebContents(view.webContents);
      }

      return {
        ok: true,
        partial: false,
        captionSkipped: false,
        captionError: null,
        provider,
        status: imgVerify.status,
        confirmed: imgVerify.confirmed,
      };
    } finally {
      if (view && view.webContents && !view.webContents.isDestroyed()) {
        view.webContents
          .executeJavaScript(
            `(() => {
              const token = ${JSON.stringify(pasteAnchorToken)};
              for (const n of document.querySelectorAll('[data-sd-paste-anchor="' + token + '"]')) {
                n.removeAttribute('data-sd-paste-anchor');
              }
              for (const n of document.querySelectorAll('[data-sd-paste-container="' + token + '"]')) {
                n.removeAttribute('data-sd-paste-container');
              }
            })();`,
            true
          )
          .catch(() => {});
      }
    }
  }

  async pastePdfFileToAi(pdfPath, options = {}) {
    if (!pdfPath || !fs.existsSync(pdfPath)) {
      throw new Error(`文件不存在: ${pdfPath}`);
    }
    const provider = options.expectedProvider || this.activeProvider;
    const expectedContext = {
      expectedPaperId: options.expectedPaperId || this.currentPaperId,
      expectedProvider: provider,
      expectedEpoch: this.paperContextEpoch,
    };
    const { view, probe } = await this._prepareAndFocusPromptInput(provider, expectedContext);

    const clipRes = this.clipboardAdapter.writeFileDrop(pdfPath);
    await this.clipboardAdapter.pasteToWebContents(view.webContents);

    const verify = await this._inspectPostPasteStatus(view, {
      expectAttachment: true,
      beforeProbe: probe,
    });

    return {
      ok: true,
      provider,
      method: clipRes && clipRes.method,
      status: verify.status,
      confirmed: verify.confirmed,
    };
  }

  destroy() {
    for (const [provider, v] of this.views.entries()) {
      this._cancelInFlightNavigation(provider, v);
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
  extractConversationIdentity,
  isSpecificConversationUrl,
  isSameConversationTarget,
  normalizeComparableUrl,
  isAuthOrSameAppPopup,
  buildCleanChromeUserAgent,
  buildValidPdfDragIconBuffer,
  getPdfDragIcon,
  createSystemClipboardAdapter,
};
