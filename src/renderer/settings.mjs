import { normalizePathForCompare } from './notes/state.mjs';

export function setupSettings({
  state,
  el,
  api,
  notes,
  showToast,
  syncAiBounds,
  syncAiSendControlsEnabled,
  setCropMode,
  refreshLibrary,
  theme,
}) {
  function openSettingsModal() {
    el.cfgZoteroDir.value = state.config.zoteroDataDir || '';
    el.cfgZoteroAttDir.value = state.config.zoteroAttachmentBaseDir || '';
    el.cfgNotesDir.value = state.config.notesDir || '';
    el.cfgMigrateNotes.checked = false;
    el.cfgAiProxy.value = state.config.aiProxyRules || '';
    el.cfgAutoSwitchSession.checked = state.config.autoSwitchPaperSession !== false;
    el.cfgAutoBindSession.checked = state.config.autoBindNewSession !== false;
    theme?.applyFromConfig?.();

    api.setAiVisible(false);
    el.settingsModal.classList.remove('hidden');
  }

  function closeSettingsModal() {
    el.settingsModal.classList.add('hidden');
    api.setAiVisible(state.viewMode === 'reader');
    syncAiBounds();
  }
  function handleCancelOrCloseSettings() {
    if (state.isSavingSettings) {
      if (state.settingsSavePhase === 'committing') {
        // Already committing directory change to disk; ignore close click until atomic reload finishes
        return;
      }
      // True cancellation during pre-commit wait (`flushAllDirtyNoteDrafts` / `waitForPendingNoteMutations`)!
      state.settingsSaveToken += 1;
      for (const wake of [...state.cancelSettingsWaiters]) {
        try {
          wake();
        } catch (_) {}
      }
      state.cancelSettingsWaiters.clear();
      finish(false, true);
      showToast('已取消目录与设置变更');
      return;
    }
    closeSettingsModal();
  }

  el.btnOpenSettings.addEventListener('click', openSettingsModal);
  el.btnCloseSettings.addEventListener('click', handleCancelOrCloseSettings);
  el.btnCancelSettings.addEventListener('click', handleCancelOrCloseSettings);
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !el.settingsModal.classList.contains('hidden')) {
      event.preventDefault();
      handleCancelOrCloseSettings();
    }
  });

  el.btnPickZoteroDir.addEventListener('click', async () => {
    const res = await api.pickDirectory({
      title: '选择 Zotero 数据目录（含 zotero.sqlite）',
      defaultPath: el.cfgZoteroDir.value,
    });
    api.setAiVisible(false);
    if (!res.canceled && res.dirPath) el.cfgZoteroDir.value = res.dirPath;
  });

  el.btnPickAttDir.addEventListener('click', async () => {
    const res = await api.pickDirectory({
      title: '选择链接附件根目录（如坚果云/OneDrive 文献目录）',
      defaultPath: el.cfgZoteroAttDir.value,
    });
    api.setAiVisible(false);
    if (!res.canceled && res.dirPath) el.cfgZoteroAttDir.value = res.dirPath;
  });

  el.btnPickNotesDir.addEventListener('click', async () => {
    const res = await api.pickDirectory({
      title: '选择 Markdown 笔记保存目录（可指向 Obsidian 库）',
      defaultPath: el.cfgNotesDir.value,
    });
    api.setAiVisible(false);
    if (!res.canceled && res.dirPath) el.cfgNotesDir.value = res.dirPath;
  });

  function finish(committed, closeModal) {
    const snap = state.preSaveSnapshot;
    if (!committed && snap && snap.paperOpenSeq === state.paperOpenSeq) {
      notes.restoreAfterSettings(snap);
      el.noteEditor.disabled = !snap.wasEditorEnabled;
      el.btnCaptureAiReply.disabled = !snap.wasEditorEnabled;
    }
    state.settingsSavePhase = 'idle';
    state.isSavingSettings = false;
    state.isSwitchingNotesDir = false;
    state.preSaveSnapshot = null;
    el.btnSaveSettings.disabled = false;
    el.btnCloseSettings.disabled = false;
    el.btnCancelSettings.disabled = false;
    if (closeModal) closeSettingsModal();
    syncAiSendControlsEnabled();
    notes.syncRetryScreenshotNoteUi();
  }

  async function reloadAfterCommit() {
    notes.clearAllNoteDraftTimers();
    state.notesDirEpoch++;
    state.noteDrafts.clear();
    state.notePath = '';
    state.noteReloadError = '';
    const paper = state.activePaper;
    if (!paper) return;
    try {
      const result = await api.reloadPaperNote(paper);
      notes.showLoadedNote(paper, result);
    } catch (err) {
      state.noteReloadError = err.message || String(err);
      state.notePath = '';
      el.noteEditor.value = '';
      el.notePreview.textContent = '';
      el.noteEditor.disabled = el.btnCaptureAiReply.disabled = true;
      el.btnRevealNote.disabled = true;
      el.noteFileLabel.textContent = '新目录加载失败（已只读锁定）';
      el.noteFileLabel.title = state.noteReloadError;
      notes.updateNoteSaveStatusUi(null);
      showToast('新目录加载失败，已锁定笔记。' + state.noteReloadError, 4800);
    }
  }

  el.btnSaveSettings.addEventListener('click', async () => {
    if (state.isSavingSettings || state.isSwitchingNotesDir) return;
    const nextNotesDir = el.cfgNotesDir.value.trim();
    if (!nextNotesDir) {
      showToast('⚠️ Markdown 笔记存储目录不能为空');
      el.cfgNotesDir.focus();
      return;
    }

    const oldNotesDir = state.config.notesDir || '';
    const dirChanged = normalizePathForCompare(nextNotesDir) !== normalizePathForCompare(oldNotesDir);
    const migrateChecked = Boolean(el.cfgMigrateNotes.checked);
    let migrationSummary = null;

    // SYNCHRONOUSLY lock editor & duplicate-submit BEFORE the very first `await`,
    // while keeping Cancel/Close active during `waiting-precommit` for genuine user cancellation!
    const saveToken = ++state.settingsSaveToken;
    const wasEditorEnabled = !el.noteEditor.disabled;
    const prevNotePath = state.notePath;

    state.isSavingSettings = true;
    state.settingsSavePhase = 'waiting-precommit';
    state.preSaveSnapshot = { wasEditorEnabled, prevNotePath, paperOpenSeq: state.paperOpenSeq };
    if (dirChanged) {
      state.isSwitchingNotesDir = true;
    }
    el.noteEditor.disabled = true;
    el.btnCaptureAiReply.disabled = true;
    el.btnSaveSettings.disabled = true;
    if (state.cropMode) {
      setCropMode(false);
    }
    syncAiSendControlsEnabled();
    notes.syncRetryScreenshotNoteUi();

    const patch = {
      zoteroDataDir: el.cfgZoteroDir.value.trim(),
      zoteroAttachmentBaseDir: el.cfgZoteroAttDir.value.trim(),
      aiProxyRules: el.cfgAiProxy.value.trim(),
      autoSwitchPaperSession: el.cfgAutoSwitchSession.checked,
      autoBindNewSession: el.cfgAutoBindSession.checked,
    };
    try {
      const flush = await notes.flushAllDirtyNoteDrafts();
      if (state.settingsSaveToken !== saveToken) return;
      if (!flush.ok) return finish(false, false);
      if (dirChanged && migrateChecked) {
        await notes.waitForPendingNoteMutationsOrCancel(saveToken);
        if (state.settingsSaveToken !== saveToken) return;
        const finalFlush = await notes.flushAllDirtyNoteDrafts();
        if (state.settingsSaveToken !== saveToken) return;
        if (!finalFlush.ok) return finish(false, false);
      }
      state.settingsSavePhase = 'committing';
      el.btnCloseSettings.disabled = el.btnCancelSettings.disabled = true;
      if (dirChanged) {
        migrationSummary = await api.changeNotesDir({
          newNotesDir: nextNotesDir,
          migrate: migrateChecked,
          patch,
        });
        state.config = migrationSummary.config;
      } else {
        state.config = await api.updateConfig(patch);
      }
    } catch (err) {
      if (state.settingsSaveToken !== saveToken) return;
      finish(false, false);
      showToast('保存设置失败。' + (err.message || err), 4500);
      return;
    }

    // The old snapshot is never applied after a successful directory commit.
    try {
      if (dirChanged) await reloadAfterCommit();
    } finally {
      finish(dirChanged, true);
    }
    try {
      await refreshLibrary();
    } catch (err) {
      showToast('设置已保存，文献库刷新失败。' + (err.message || err), 4200);
      return;
    }
    if (migrationSummary && migrationSummary.conflicts && migrationSummary.conflicts.length > 0) {
      showToast(
        `设置已保存：新目录存在 ${migrationSummary.conflicts.length} 个同名异文笔记，已保留新目录原件并另存迁移副本`,
        5000
      );
    } else if (!state.noteReloadError) {
      showToast('设置已保存并重新同步文献库');
    }
  });
}
