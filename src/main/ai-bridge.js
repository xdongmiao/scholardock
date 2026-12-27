'use strict';

const { WebContentsView, session, shell } = require('electron');
const { createSystemClipboardAdapter } = require('./ai/clipboard');
const { buildValidPdfDragIconBuffer, getPdfDragIcon } = require('./ai/drag-icon');
const { loadErrorPage } = require('./ai/load-error');
const { PasteService } = require('./ai/paste');
const { NavigationState } = require('./ai/navigation-state');
const { attachContextMenu } = require('./context-menu');
const {
  AI_PROVIDERS,
  getProviderSpec,
  extractConversationIdentity,
  isSpecificConversationUrl,
  isSameConversationTarget,
  normalizeComparableUrl,
  isAuthOrSameAppPopup,
} = require('./ai/providers');

const PARTITION_NAME = 'persist:scholardock-ai-web';

const MAX_NAV_ENFORCE_RETRIES = 1;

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
    this.paste = new PasteService(this);

    this.views = new Map(); // provider -> WebContentsView
    this.navigation = new NavigationState(
      providers,
      () => ({ paperId: this.currentPaperId, epoch: this.paperContextEpoch }),
      (id, provider) =>
        storage.getConfig().autoSwitchPaperSession === false
          ? null
          : storage.getBinding(id).sessions?.[provider]
    );

    const configuredProvider = storage.getConfig().activeAiProvider || 'gemini';
    this.defaultProvider = getProviderSpec('gemini', providers) ? 'gemini' : Object.keys(providers)[0];
    if (!this.defaultProvider) throw new Error('未配置 AI 服务商');
    this.activeProvider = getProviderSpec(configuredProvider, providers)
      ? configuredProvider
      : this.defaultProvider;
    this.bounds = { x: 800, y: 84, width: 480, height: 700 };
    this.visible = true;
    this.currentPaperId = null;
    this.paperContextEpoch = 0;
    this.authSessionResetSettled = false;
    this.authSessionResetError = null;
    this.authSessionResetReady = this._migrateRejectedGoogleSession()
      .catch((err) => {
        this.authSessionResetError = err instanceof Error ? err : new Error(String(err));
      })
      .finally(() => {
        this.authSessionResetSettled = true;
      });
    this.proxySettled = false;
    this.proxyError = null;
    this.proxyReady = this.applyProxyConfig()
      .catch((err) => {
        this.proxyError = err instanceof Error ? err : new Error(String(err));
      })
      .finally(() => {
        this.proxySettled = true;
      });
  }

  _getMeta(provider) {
    return (
      getProviderSpec(provider, this.providers) || getProviderSpec(this.defaultProvider, this.providers)
    );
  }

  async applyProxyConfig(rule = this.storage.getConfig().aiProxyRules) {
    const ses = session.fromPartition(this.partitionName);
    const rawRule = String(rule || '').trim();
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
    this.proxyError = null;
  }

  async _migrateRejectedGoogleSession() {
    const config = this.storage.getConfig();
    if (config.authSessionResetV121 === true) return;
    const ses = session.fromPartition(this.partitionName);
    const cookies = await ses.cookies.get({ domain: 'google.com' });
    const authCookieNames = new Set([
      'SID',
      '__Secure-1PSID',
      '__Secure-3PSID',
      'HSID',
      'SSID',
      'LSID',
      'SAPISID',
      '__Secure-1PAPISID',
      '__Secure-3PAPISID',
    ]);
    const hasGoogleAuth = cookies.some(
      (cookie) => authCookieNames.has(cookie.name) && String(cookie.value || '').length > 0
    );
    if (!hasGoogleAuth) {
      await ses.clearStorageData({
        origin: 'https://accounts.google.com',
        storages: ['cookies', 'localstorage', 'serviceworkers'],
      });
    }
    this.storage.updateConfig({ authSessionResetV121: true });
  }

  _cancelInFlightNavigation(provider, view) {
    const st = this.navigation.get(provider);
    const shouldStop = Boolean(
      view && !view.webContents.isDestroyed() && (st.isTransitioning || view.webContents.isLoading())
    );
    this.navigation.cancel(provider);
    if (shouldStop) {
      try {
        view.webContents.stop();
      } catch (_) {}
    }
  }

  _loadUrlTracked(provider, view, targetUrl, metaContext = {}) {
    if (!view || view.webContents.isDestroyed()) return;
    const wasLoading = view.webContents.isLoading();
    const loadInfo = this.navigation.begin(provider, targetUrl, metaContext);
    if (wasLoading) {
      try {
        view.webContents.stop();
      } catch (_) {}
    }
    const wc = view.webContents;
    const start = async () => {
      const st = this.navigation.get(provider);
      if (wc.isDestroyed() || st.activeLoad !== loadInfo) return;
      this.navigation.markLoadStarted(provider, loadInfo);
      try {
        if (this.proxyError) {
          st.failedUrl = targetUrl;
          await wc.loadURL(
            loadErrorPage({
              name: this._getMeta(provider).name,
              targetUrl,
              errorDescription: this.proxyError.message,
              errorCode: 'PROXY',
              resolvedProxy: '未就绪',
              allowRetry: false,
            })
          );
        } else {
          st.failedUrl = '';
          await wc.loadURL(targetUrl);
        }
        if (st.transitionToken !== loadInfo.token || wc.isDestroyed()) return;
        const currentUrl = wc.getURL() || targetUrl;
        this.navigation.complete(provider, loadInfo, currentUrl);
        if (provider === this.activeProvider) this.onStateChange(this._buildPublicState(provider, view));
      } catch {
        this.navigation.settle(provider, loadInfo.token);
      }
    };
    if (this.proxySettled && this.authSessionResetSettled) void start();
    else void Promise.all([this.proxyReady, this.authSessionResetReady]).then(start);
  }

  async _waitForViewReady(provider, timeoutMs = 8000) {
    const view = this._getOrCreateView(provider);
    const st = this.navigation.get(provider);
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

  /** @param {string} provider
   * @param {{initialUrl?: string, paperId?: string, epoch?: number, kind?: string}} [options]
   */
  _getOrCreateView(provider, { initialUrl, paperId, epoch, kind } = {}) {
    if (this.views.has(provider)) {
      return this.views.get(provider);
    }
    const meta = this._getMeta(provider);
    const st = this.navigation.get(provider);

    const view = new WebContentsView({
      webPreferences: {
        partition: this.partitionName,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true,
      },
    });

    view.webContents.setWindowOpenHandler(({ url }) => {
      if (isAuthOrSameAppPopup(url, this.providers)) {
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

    attachContextMenu(view.webContents, {
      getWindow: () => this.mainWindow,
      allowNavigation: true,
      onReload: () => {
        if (this.activeProvider === provider) this.navigate('reload');
        else view.webContents.reload();
      },
    });

    view.webContents.on('did-create-window', (childWindow) => {
      attachContextMenu(childWindow.webContents, { getWindow: () => childWindow });
    });

    const handleViewEvent = (eventType, navigatedUrl = '') => {
      if (view.webContents.isDestroyed()) return;
      if (eventType === 'did-start-loading') {
        this.navigation.noteExternalLoadStart(provider);
      }
      const currentUrl = navigatedUrl || view.webContents.getURL();
      st.url = currentUrl;
      st.title = view.webContents.getTitle();
      st.isLoading = view.webContents.isLoading();

      const activeLoad = st.activeLoad;
      const isCommittedNavigation = eventType === 'did-navigate' || eventType === 'did-navigate-in-page';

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
          this.navigation.suppress(this.currentPaperId, provider, currentUrl);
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
          this.navigation.suppress(this.currentPaperId, provider, currentUrl);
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
          this.navigation.complete(provider, activeLoad, currentUrl);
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
        !this.navigation.isSuppressed(this.currentPaperId, provider, currentUrl)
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
        if (st.activeLoad && !st.activeLoad.started) return;
        const token = st.transitionToken;
        if (!this.navigation.settle(provider, token)) return;
        if (String(validatedURL || '').startsWith('data:')) return;
        const targetUrl = validatedURL || meta.homeUrl;
        let resolvedProxy = 'SYSTEM';
        try {
          resolvedProxy = await session.fromPartition(this.partitionName).resolveProxy(targetUrl);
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
    const st = this.navigation.get(provider);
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
    const targetProvider = getProviderSpec(provider, this.providers) ? provider : this.defaultProvider;
    this.activeProvider = targetProvider;
    this.storage.updateConfig({ activeAiProvider: targetProvider });

    for (const [, v] of this.views.entries()) {
      try {
        this.mainWindow.contentView.removeChildView(v);
      } catch (_) {}
    }

    // Let the paper context select the very first URL, including bound threads.
    if (this.currentPaperId) {
      this.setActivePaper(this.currentPaperId);
    }

    const activeView = this._getOrCreateView(targetProvider);
    if (this.visible) {
      try {
        this.mainWindow.contentView.addChildView(activeView);
      } catch (_) {}
      activeView.setBounds(this.bounds);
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
  setActivePaper(paperId) {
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
      const bgSt = this.navigation.get(bgProv);
      if (bgSt.activeLoad && bgSt.activeLoad.paperId && bgSt.activeLoad.paperId !== paperId) {
        this._cancelInFlightNavigation(bgProv, bgView);
      }
    }

    const provider = this.activeProvider;
    const meta = this._getMeta(provider);
    const st = this.navigation.get(provider);
    const cfg = this.storage.getConfig();
    const binding = this.storage.getBinding(paperId);
    const boundUrl = binding.sessions && binding.sessions[provider];

    const existingView = this.views.get(provider);
    const existingUrl = existingView ? existingView.webContents.getURL() : '';
    const pendingUrl = st.pendingTargetUrl || (st.activeLoad && st.activeLoad.targetUrl) || '';

    for (const candidatePriorUrl of [existingUrl, pendingUrl]) {
      if (
        candidatePriorUrl &&
        isSpecificConversationUrl(provider, candidatePriorUrl, this.providers) &&
        (!boundUrl || !isSameConversationTarget(provider, candidatePriorUrl, boundUrl, this.providers))
      ) {
        this.navigation.suppress(paperId, provider, candidatePriorUrl);
      }
    }

    if (!cfg.autoSwitchPaperSession) {
      if (existingView && st.activeLoad && st.activeLoad.paperId && st.activeLoad.paperId !== paperId) {
        this._cancelInFlightNavigation(provider, existingView);
      }
      if (existingView && !existingView.webContents.isLoading() && !st.isTransitioning) {
        this.navigation.clearInvalid(st);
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
        this.navigation.clearInvalid(st);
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
    const curIdentity = extractConversationIdentity(provider, view.webContents.getURL(), this.providers);
    const isSamePaperReconfirm =
      prevPaperId === paperId &&
      st.confirmedPaperId === paperId &&
      !st.isTransitioning &&
      !view.webContents.isLoading() &&
      curIdentity.trustedOrigin &&
      !curIdentity.isAuthPage &&
      !curIdentity.threadId;

    if (isSamePaperReconfirm) {
      this.navigation.clearInvalid(st);
      st.confirmedContextEpoch = epoch;
      st.confirmedPaperId = paperId;
      this.onStateChange(this._buildPublicState(provider, view));
      return {
        switched: false,
        mode: 'blank-ready',
        boundUrl: null,
        url: homeUrl,
        paperContextEpoch: epoch,
      };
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
    const st = this.navigation.get(provider);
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

    this.navigation.unsuppress(paperId, provider, url);
    this.navigation.clearInvalid(st);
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
    const st = this.navigation.get(provider);

    if (prevBoundUrl) {
      this.navigation.suppress(paperId, provider, prevBoundUrl);
    }
    if (currentUrl && isSpecificConversationUrl(provider, currentUrl, this.providers)) {
      this.navigation.suppress(paperId, provider, currentUrl);
    }

    const binding = this.storage.bindSessionUrl(paperId, provider, null);
    this.navigation.clearInvalid(st);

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
    const view = this.views.get(provider);
    if (!view) {
      this._getOrCreateView(provider, { initialUrl: boundUrl, paperId: targetPaperId, kind: 'bound' });
      return { url: boundUrl, provider };
    }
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
    if (!this.views.has(provider) && ['home', 'new-chat', 'reload'].includes(actionOrUrl)) {
      this._getOrCreateView(provider);
      return { url: meta.homeUrl };
    }
    const view = this._getOrCreateView(provider);
    const wc = view.webContents;

    if (actionOrUrl === 'back') {
      if (wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack()) wc.goBack();
    } else if (actionOrUrl === 'forward') {
      if (wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward()) wc.goForward();
    } else if (actionOrUrl === 'reload') {
      const failedUrl = this.navigation.get(provider).failedUrl;
      if (failedUrl && wc.getURL().startsWith('data:')) {
        this._loadUrlTracked(provider, view, failedUrl, { kind: 'manual' });
      } else wc.reload();
    } else if (actionOrUrl === 'home' || actionOrUrl === 'new-chat') {
      const curUrl = wc.getURL();
      if (this.currentPaperId && isSpecificConversationUrl(provider, curUrl, this.providers)) {
        const b = this.storage.getBinding(this.currentPaperId);
        if (!b.sessions || !b.sessions[provider]) {
          this.navigation.suppress(this.currentPaperId, provider, curUrl);
        }
      }
      this._cancelInFlightNavigation(provider, view);
      this._loadUrlTracked(provider, view, meta.homeUrl, {
        paperId: this.currentPaperId,
        epoch: this.paperContextEpoch,
        kind: 'blank',
      });
    } else if (typeof actionOrUrl === 'string' && /^https?:\/\//i.test(actionOrUrl)) {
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

  /** @param {{expectedPaperId?: string, expectedProvider?: string, expectedEpoch?: number}} [target] */
  _assertTargetContextMatches({ expectedPaperId, expectedProvider, expectedEpoch } = {}) {
    if (expectedEpoch !== undefined && expectedEpoch !== this.paperContextEpoch) {
      throw new Error('当前阅读文献或会话上下文已切换，已取消向旧页面粘贴');
    }
    if (expectedProvider && expectedProvider !== this.activeProvider) {
      throw new Error('右侧 AI 服务标签已切换，已取消向旧页面粘贴');
    }
    if (expectedPaperId && expectedPaperId !== this.currentPaperId) {
      throw new Error('当前阅读文献已切换，已取消向旧文献会话粘贴');
    }
  }

  _assertLivePageMatchesPaperBinding(provider, view) {
    const st = this.navigation.get(provider);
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

  _assertSamePasteTargetAsInitial(provider, view, initialUrl, callContext) {
    this._assertTargetContextMatches(callContext);
    const st = this.navigation.get(provider);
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
      if (liveId.origin !== initId.origin || liveId.threadId !== initId.threadId) {
        throw new Error('右侧对话线程在图片粘贴后发生切换，已停止向新对话粘贴说明文字');
      }
    } else if (
      !(
        initId.isHome &&
        liveId.isHome &&
        initId.threadId === null &&
        liveId.threadId === null &&
        String(liveId.origin || '').toLowerCase() === String(initId.origin || '').toLowerCase()
      ) &&
      (liveId.threadId !== null ||
        new URL(initialUrl).pathname !== new URL(liveUrl).pathname ||
        String(liveId.origin || '').toLowerCase() !== String(initId.origin || '').toLowerCase())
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

  pasteTextToAi(text, options) {
    return this.paste.send('text', { text }, options);
  }

  pasteImageToAi(dataUrl, caption = '', options) {
    return this.paste.send('image', { dataUrl, caption }, options);
  }

  pastePdfFileToAi(file, options) {
    return this.paste.send('file', { file }, options);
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
  buildValidPdfDragIconBuffer,
  getPdfDragIcon,
  createSystemClipboardAdapter,
};
