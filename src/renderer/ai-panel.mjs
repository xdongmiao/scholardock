import { getCanonicalPaperId } from './paper-variants.mjs';
export function setupAiPanel({ state, api, el, showToast, syncAiSendControlsEnabled, renderPaperList }) {
  function mountProviders(list) {
    el.providerTabs.replaceChildren(
      ...list.map(({ id, label }) => {
        const tab = document.createElement('button');
        tab.type = 'button';
        tab.className = 'provider-tab';
        tab.dataset.provider = id;
        tab.textContent = label;
        return tab;
      })
    );
    updateProviderTabsUi(state.aiState.provider);
  }
  function updateProviderTabsUi(provider) {
    for (const tab of el.providerTabs.children) {
      tab.classList.toggle('active', tab.dataset.provider === provider);
    }
  }

  function canBindCurrentSessionForActivePaper() {
    const paper = state.activePaper;
    if (!paper || !paper.id) return false;
    return Boolean(
      state.aiState &&
      state.aiState.contextReady &&
      !state.aiState.isLoading &&
      !state.aiState.boundSessionInvalid &&
      state.aiState.paperId === getCanonicalPaperId(paper) &&
      state.aiState.confirmedPaperId === getCanonicalPaperId(paper) &&
      state.aiState.isSpecificThread
    );
  }

  function updateSessionBindUi() {
    const provider = state.aiState.provider || 'gemini';
    const paper = state.activePaper;
    el.btnBindSession.disabled = !canBindCurrentSessionForActivePaper();

    if (!paper) {
      el.sessionBindIndicator.textContent = '⚪ 未选择文献';
      el.sessionBindIndicator.title = '';
      el.sessionBindIndicator.className = 'bind-badge unbound';
      el.btnUnbindSession.classList.add('hidden');
      el.btnRetryBoundSession.classList.add('hidden');
      el.btnSwitchNewSession.classList.add('hidden');
      return;
    }

    const binding = state.bindings[getCanonicalPaperId(paper)];
    const boundUrl = binding && binding.sessions && binding.sessions[provider];

    if (boundUrl && state.aiState.boundSessionInvalid && !state.aiState.isLoading) {
      const reasonText =
        state.aiState.boundSessionReason === 'auth-required' ? '需重新登录' : '对话已失效或跳回首页';
      el.sessionBindIndicator.textContent = `⚠️ 绑定会话未命中（${reasonText} · 已暂停投喂）`;
      el.sessionBindIndicator.title = `期望对话：${boundUrl}\n当前页面：${state.aiState.url || ''}`;
      el.sessionBindIndicator.className = 'bind-badge invalid';
      el.btnRetryBoundSession.classList.remove('hidden');
      el.btnSwitchNewSession.classList.remove('hidden');
      el.btnUnbindSession.classList.remove('hidden');
      return;
    }

    el.btnRetryBoundSession.classList.add('hidden');
    el.btnSwitchNewSession.classList.add('hidden');

    if (boundUrl) {
      el.sessionBindIndicator.textContent = state.aiState.isLoading
        ? `⏳ 正在加载已绑定 ${provider.toUpperCase()} 会话...`
        : `🔗 已绑定专属 ${provider.toUpperCase()} 会话`;
      el.sessionBindIndicator.title = boundUrl;
      el.sessionBindIndicator.className = 'bind-badge bound';
      el.btnUnbindSession.classList.remove('hidden');
    } else {
      el.sessionBindIndicator.textContent = state.aiState.isLoading
        ? '⏳ 正在准备空白会话...'
        : '⚪ 未绑定专属会话（发消息后自动绑定）';
      el.sessionBindIndicator.title = '';
      el.sessionBindIndicator.className = 'bind-badge unbound';
      el.btnUnbindSession.classList.add('hidden');
    }
  }

  el.providerTabs.addEventListener('click', async (event) => {
    const provider = event.target.closest('.provider-tab')?.dataset.provider;
    if (!provider) return;
    state.aiState.provider = provider;
    state.aiState.contextReady = false;
    updateProviderTabsUi(provider);
    updateSessionBindUi();
    syncAiSendControlsEnabled();
    const res = await api.switchAiProvider(provider);
    if (res && res.provider === state.aiState.provider) {
      state.aiState.url = res.url;
      if (typeof res.contextReady === 'boolean') {
        state.aiState.contextReady = res.contextReady;
      }
      updateSessionBindUi();
      syncAiSendControlsEnabled();
    }
  });

  el.btnAiBack.addEventListener('click', () => api.navigateAi('back'));
  el.btnAiForward.addEventListener('click', () => api.navigateAi('forward'));
  el.btnAiReload.addEventListener('click', () => api.navigateAi('reload'));
  el.btnAiNewChat.addEventListener('click', () => api.navigateAi('new-chat'));
  el.btnAiExternal.addEventListener('click', () => api.openAiExternal());

  el.btnBindSession.addEventListener('click', async () => {
    if (!state.activePaper) {
      showToast('请先在左侧打开一篇文献，再绑定对话');
      return;
    }
    if (!canBindCurrentSessionForActivePaper()) {
      showToast('右侧页面正在加载或尚未进入具体对话线程，无法绑定');
      return;
    }
    try {
      const res = await api.bindCurrentAiUrl({
        paperId: getCanonicalPaperId(state.activePaper),
        expectedProvider: state.aiState.provider,
        expectedEpoch: state.aiState.paperContextEpoch,
      });
      state.bindings = res.allBindings;
      updateSessionBindUi();
      renderPaperList();
      showToast(
        `🔗 已将当前 ${res.provider.toUpperCase()} 会话链接绑定到《${state.activePaper.title}》`
      );
    } catch (err) {
      showToast(err.message || String(err), 3800);
    }
  });

  el.btnRetryBoundSession.addEventListener('click', async () => {
    if (!state.activePaper) return;
    await api.retryBoundAiUrl({ paperId: getCanonicalPaperId(state.activePaper) });
    showToast('↻ 正在重新尝试打开已绑定的历史对话...');
  });

  el.btnSwitchNewSession.addEventListener('click', async () => {
    if (!state.activePaper) return;
    const res = await api.unbindAiUrl({
      paperId: getCanonicalPaperId(state.activePaper),
      startNewChat: true,
    });
    if (res) {
      state.bindings = res.allBindings;
      updateSessionBindUi();
      renderPaperList();
      showToast('已解除失效的历史绑定，并启用新空白对话');
    }
  });

  el.btnUnbindSession.addEventListener('click', async () => {
    if (!state.activePaper) return;
    const res = await api.unbindAiUrl(getCanonicalPaperId(state.activePaper));
    if (res) {
      state.bindings = res.allBindings;
      updateSessionBindUi();
      renderPaperList();
      showToast('已解除当前文献的会话绑定');
    }
  });

  api.onAiStateChanged((nextState) => {
    // Defense-in-depth: ignore notifications from hidden background provider views
    if (nextState.provider && state.aiState.provider && nextState.provider !== state.aiState.provider) {
      return;
    }
    state.aiState = { ...state.aiState, ...nextState };
    updateProviderTabsUi(state.aiState.provider);
    if (nextState.allBindings) {
      state.bindings = nextState.allBindings;
      renderPaperList();
      if (nextState.autoBound) {
        showToast('🔗 已自动将右侧新建的 AI 会话与当前阅读文献绑定');
      }
    }
    updateSessionBindUi();
    syncAiSendControlsEnabled();
  });

  return { updateSessionBindUi, mountProviders };
}
