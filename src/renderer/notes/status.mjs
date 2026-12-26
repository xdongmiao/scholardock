import { normalizePathForCompare } from './state.mjs';
import { getCanonicalPaperId } from '../paper-variants.mjs';

export function createNoteStatus(state, el) {
  function getRelevantFailedScreenshotsForActiveDir() {
    const curDir = normalizePathForCompare(state.config.notesDir || '');
    return state.failedScreenshotNoteQueue.filter((item) => {
      if (!item.originNotesDir || !curDir) return true;
      return normalizePathForCompare(item.originNotesDir) === curDir;
    });
  }

  function syncRetryScreenshotNoteUi() {
    if (!el.btnRetryScreenshotNote) return;
    const relevant = getRelevantFailedScreenshotsForActiveDir();
    const show = Boolean(relevant.length > 0 && !state.isSwitchingNotesDir);
    el.btnRetryScreenshotNote.classList.toggle('hidden', !show);
    el.btnRetryScreenshotNote.disabled = Boolean(state.isRetryingScreenshotNotes);
    if (show) {
      const countSuffix = relevant.length > 1 ? ` (${relevant.length})` : '';
      el.btnRetryScreenshotNote.textContent = `↻ 重试截图入笔记${countSuffix}`;
      const lastErr = relevant[relevant.length - 1].error;
      el.btnRetryScreenshotNote.title = `有 ${relevant.length} 张截图写入笔记失败 (${lastErr})，点击仅重试本地保存（不向 AI 重复粘贴）`;
    }
  }

  function updateNoteSaveStatusUi(draft) {
    syncRetryScreenshotNoteUi();
    if (!el.noteSaveStatus) return;
    if (draft && state.activePaper && draft.paperId !== getCanonicalPaperId(state.activePaper)) return;
    if (draft && draft.paperId === getCanonicalPaperId(state.activePaper) && state.notePath) {
      const displayPath = draft.conflictCopyPath || state.notePath;
      el.noteFileLabel.textContent = displayPath.split(/[/\\]/).pop();
      el.noteFileLabel.title = displayPath;
    }
    if (state.noteReloadError) {
      el.noteSaveStatus.textContent = '⚠️ 新目录加载失败（已锁定只读）';
      el.noteSaveStatus.title = state.noteReloadError;
      el.noteSaveStatus.className = 'note-save-status error';
      return;
    }
    const relevantFailed = state.activePaper
      ? getRelevantFailedScreenshotsForActiveDir().filter(
          (x) => getCanonicalPaperId(x.originPaper) === getCanonicalPaperId(state.activePaper)
        )
      : [];
    if (relevantFailed.length > 0) {
      el.noteSaveStatus.textContent =
        relevantFailed.length > 1 ? `⚠️ ${relevantFailed.length} 张截图入笔记失败` : '⚠️ 截图入笔记失败';
      el.noteSaveStatus.title = relevantFailed[relevantFailed.length - 1].error;
      el.noteSaveStatus.className = 'note-save-status error';
      return;
    }
    if (!draft || !state.activePaper || draft.paperId !== getCanonicalPaperId(state.activePaper)) {
      el.noteSaveStatus.textContent = '';
      el.noteSaveStatus.className = 'note-save-status';
      return;
    }
    if (draft.lastSaveError) {
      el.noteSaveStatus.textContent = '⚠️ 保存失败（草稿已保留）';
      el.noteSaveStatus.title = draft.lastSaveError;
      el.noteSaveStatus.className = 'note-save-status error';
    } else if (draft.conflictMessage) {
      el.noteSaveStatus.textContent = '⚠️ 检测到外部修改（已另存冲突副本）';
      el.noteSaveStatus.title = draft.conflictMessage;
      el.noteSaveStatus.className = 'note-save-status error';
    } else if (draft.dirty) {
      el.noteSaveStatus.textContent = '● 待保存...';
      el.noteSaveStatus.title = '';
      el.noteSaveStatus.className = 'note-save-status dirty';
    } else {
      el.noteSaveStatus.textContent = '';
      el.noteSaveStatus.title = '';
      el.noteSaveStatus.className = 'note-save-status';
    }
  }

  return { syncRetryScreenshotNoteUi, updateNoteSaveStatusUi, getRelevantFailedScreenshotsForActiveDir };
}
