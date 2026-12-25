'use strict';

// Stage proxy validation before publishing a new directory. The config file
// is the commit point. No failed network action can undo a committed note path.
async function commitSettings(store, ai, patch, directory = null) {
  const previous = store.getConfig();
  const proxyChanged =
    ai && patch.aiProxyRules !== undefined && previous.aiProxyRules !== patch.aiProxyRules;
  let migration;
  try {
    if (proxyChanged) {
      await ai.proxyReady;
      await ai.applyProxyConfig(patch.aiProxyRules);
    }
    if (directory) {
      migration = await store.changeNotesDirectory(directory.path, {
        migrate: Boolean(directory.migrate),
        patch,
      });
    } else {
      store.updateConfig(patch);
    }
  } catch (err) {
    if (proxyChanged) {
      try {
        await ai.applyProxyConfig(previous.aiProxyRules);
      } catch {
        throw new Error('设置未保存，代理恢复失败，请检查代理后重启。' + err.message);
      }
    }
    throw err;
  }
  // Navigation is a post-commit effect; a closed view cannot invalidate disk state.
  if (proxyChanged) {
    try {
      const url = ai.currentPaperId && store.getBinding(ai.currentPaperId).sessions?.[ai.activeProvider];
      if (url && store.getConfig().autoSwitchPaperSession) ai.retryBoundSession();
      else ai.navigate('reload');
    } catch (err) {
      console.warn('设置已保存，刷新 AI 页面失败', err.message);
    }
  }
  return { ...migration, config: store.getConfig() };
}

module.exports = { commitSettings };
