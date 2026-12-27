'use strict';

const {
  extractConversationIdentity,
  isSameConversationTarget,
  normalizeComparableUrl,
} = require('./providers');

// View-independent navigation state. Old load completions must never confirm a
// newer paper, or wake a waiter for another provider's navigation.
class NavigationState {
  constructor(providers, getContext, getBoundUrl) {
    this.providers = providers;
    this.getContext = getContext;
    this.getBoundUrl = getBoundUrl;
    this.viewStates = new Map();
    this.suppressedAutoBind = new Map();
  }

  get(provider) {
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

  clearInvalid(st) {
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

  suppress(paperId, provider, rawUrl) {
    if (!paperId || !provider || !rawUrl) return;
    const norm = this._suppressionTokenForUrl(provider, rawUrl);
    if (!norm) return;
    const key = this._suppressKey(paperId, provider);
    if (!this.suppressedAutoBind.has(key)) {
      this.suppressedAutoBind.set(key, new Set());
    }
    this.suppressedAutoBind.get(key).add(norm);
  }

  unsuppress(paperId, provider, rawUrl) {
    if (!paperId || !provider) return;
    const key = this._suppressKey(paperId, provider);
    const set = this.suppressedAutoBind.get(key);
    if (!set) return;
    if (!rawUrl) {
      set.clear();
    } else {
      set.delete(this._suppressionTokenForUrl(provider, rawUrl));
    }
    if (!set.size) this.suppressedAutoBind.delete(key);
  }

  isSuppressed(paperId, provider, rawUrl) {
    if (!paperId || !provider || !rawUrl) return false;
    const set = this.suppressedAutoBind.get(this._suppressKey(paperId, provider));
    if (!set) return false;
    return set.has(this._suppressionTokenForUrl(provider, rawUrl));
  }

  begin(provider, targetUrl, meta = {}) {
    const st = this.get(provider);
    const context = this.getContext();
    this.settle(provider);
    this.clearInvalid(st);
    st.isTransitioning = true;
    st.pendingTargetUrl = targetUrl || '';
    st.activeLoad = {
      token: ++st.transitionToken,
      targetUrl: st.pendingTargetUrl,
      paperId: meta.paperId === undefined ? context.paperId : meta.paperId,
      epoch: meta.epoch ?? context.epoch,
      provider,
      kind: meta.kind || 'manual',
      retryCount: Number(meta.retryCount || 0),
    };
    st.readyPromise = new Promise((resolve) => {
      st.resolveReady = resolve;
    });
    return st.activeLoad;
  }

  settle(provider, token) {
    const st = this.get(provider);
    if (token !== undefined && token !== st.transitionToken) return false;
    st.isTransitioning = false;
    st.pendingTargetUrl = '';
    st.activeLoad = null;
    st.resolveReady?.();
    st.resolveReady = null;
    return true;
  }

  cancel(provider) {
    this.get(provider).transitionToken++;
    this.settle(provider);
  }

  complete(provider, load, url) {
    const st = this.get(provider);
    if (!this.settle(provider, load?.token)) return;
    const { paperId, epoch } = this.getContext();
    if (load && load.epoch !== epoch) return;

    const actual = extractConversationIdentity(provider, url, this.providers);
    const trusted = actual.trustedOrigin && !actual.isAuthPage;
    const blank = load?.kind === 'blank';
    const expected =
      load?.kind === 'bound'
        ? load.targetUrl
        : !blank && paperId
          ? this.getBoundUrl(paperId, provider)
          : null;
    const mismatch = expected && !isSameConversationTarget(provider, url, expected, this.providers);

    if (mismatch || !trusted || (blank && actual.threadId)) {
      st.confirmedContextEpoch = -1;
      st.confirmedPaperId = null;
      if (mismatch) {
        st.boundSessionInvalid = true;
        st.boundSessionExpectedUrl = expected;
        st.boundSessionActualUrl = url || '';
        st.boundSessionReason = !trusted
          ? 'auth-required'
          : actual.threadId
            ? 'wrong-thread'
            : 'redirected-home';
      }
      return;
    }
    this.clearInvalid(st);
    st.confirmedContextEpoch = epoch;
    st.confirmedPaperId = paperId;
  }
}

module.exports = { NavigationState };
