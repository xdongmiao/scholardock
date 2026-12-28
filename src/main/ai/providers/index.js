'use strict';

const AI_PROVIDERS = Object.freeze({
  gemini: require('./gemini'),
  chatgpt: require('./chatgpt'),
  claude: require('./claude'),
});

const authHosts = [
  'accounts.google.com',
  'accounts.youtube.com',
  'auth.openai.com',
  'auth0.openai.com',
  'login.microsoftonline.com',
  'login.live.com',
  'appleid.apple.com',
  'challenges.cloudflare.com',
];
const isAuthHost = (host) => authHosts.some((h) => host === h || host.endsWith('.' + h));

function getProviderSpec(id, providers = AI_PROVIDERS) {
  if (!providers || !Object.hasOwn(providers, id) || !providers[id]) return null;
  const override = providers[id];
  const builtin = Object.hasOwn(AI_PROVIDERS, id) ? AI_PROVIDERS[id] : null;
  if (!builtin || builtin === override) return override;
  // Reuse the built-in route parser and selectors for partial overrides.
  // Do not trust the production aliases for a different configured origin.
  const remote = override.homeUrl && override.homeUrl !== builtin.homeUrl;
  return { ...builtin, ...(remote ? { aliases: [] } : {}), ...override };
}

// Only expose display metadata across the preload boundary.
function providerList(providers = AI_PROVIDERS) {
  return Object.keys(providers).map((id) => {
    const spec = getProviderSpec(id, providers);
    return { id, name: spec.name || id, label: spec.label || spec.name || id };
  });
}

function extractConversationIdentity(provider, rawUrl, providers = AI_PROVIDERS) {
  const identity = {
    valid: false,
    provider,
    origin: '',
    trustedOrigin: false,
    isAuthPage: false,
    isHome: false,
    threadId: null,
  };
  const spec = getProviderSpec(provider, providers);
  if (!spec?.homeUrl) return identity;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return identity;
    const home = new URL(spec.homeUrl);
    const path = u.pathname.replace(/\/+$/, '') || '/';
    identity.valid = true;
    identity.origin = u.origin;
    identity.isAuthPage =
      isAuthHost(u.hostname) ||
      /^\/(?:u\/\d+\/)?(?:login|login-no-input|signin|sign-in|auth|oauth|checkpoint)(?:\/|$)/i.test(
        path
      );
    // Local test origins must be explicitly configured, including their port.
    if (identity.isAuthPage || (u.origin !== home.origin && !spec.aliases?.includes(u.origin))) {
      return identity;
    }
    identity.trustedOrigin = true;
    identity.threadId = spec.thread?.(path) || null;
    identity.isHome =
      !identity.threadId &&
      Boolean(path === (home.pathname.replace(/\/+$/, '') || '/') || spec.isHome?.(path));
  } catch {}
  return identity;
}

function isSpecificConversationUrl(provider, url, providers) {
  return Boolean(extractConversationIdentity(provider, url, providers).threadId);
}

function isSameConversationTarget(provider, actual, expected, providers) {
  const a = extractConversationIdentity(provider, actual, providers);
  const b = extractConversationIdentity(provider, expected, providers);
  return Boolean(a.threadId && a.threadId === b.threadId);
}

function isAuthOrSameAppPopup(rawUrl, providers = AI_PROVIDERS) {
  try {
    const u = new URL(rawUrl);
    return (
      u.protocol === 'https:' &&
      (isAuthHost(u.hostname) ||
        Object.keys(providers)
          .map((id) => getProviderSpec(id, providers))
          .some((s) => new URL(s.homeUrl).origin === u.origin || s.aliases?.includes(u.origin)))
    );
  } catch {
    return false;
  }
}

function normalizeComparableUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.origin + (u.pathname.replace(/\/+$/, '') || '/') + u.search;
  } catch {
    return String(rawUrl || '').trim();
  }
}

module.exports = {
  AI_PROVIDERS,
  providerList,
  getProviderSpec,
  extractConversationIdentity,
  isSpecificConversationUrl,
  isSameConversationTarget,
  isAuthOrSameAppPopup,
  normalizeComparableUrl,
};
