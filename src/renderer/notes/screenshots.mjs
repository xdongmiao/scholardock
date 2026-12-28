import { normalizePathForCompare } from './state.mjs';
import { getCanonicalPaperId } from '../paper-variants.mjs';

export function setupScreenshots({ state, el, api, showToast, notes }) {
  const {
    ensureNoteDraft,
    flushPaperNoteDraft,
    trackNoteMutation,
    reconcileAppendedNoteResponse,
    getRelevantFailedScreenshotsForActiveDir,
    syncRetryScreenshotNoteUi,
    updateNoteSaveStatusUi,
  } = notes;

  async function dispatchScreenshotForPaper({
    originPaper,
    originOpenSeq,
    pageNum,
    dataUrl,
    alsoSaveToNote,
  }) {
    if (!originPaper || !originPaper.id || state.isSwitchingNotesDir) return;

    const originNotesDirEpoch = state.notesDirEpoch;
    const originNotesDir = state.config.notesDir || '';
    const draft = ensureNoteDraft(originPaper, {
      notePath: state.activePaper && state.activePaper.id === originPaper.id ? state.notePath : '',
      notesDir: originNotesDir,
      notesDirEpoch: originNotesDirEpoch,
    });
    let originEditRev = draft ? draft.editRev : 0;
    const originNotePath = draft && draft.notePath ? draft.notePath : undefined;
    const { provider: expectedProvider, paperContextEpoch: expectedEpoch } = state.aiState;

    const opPromise = (async () => {
      if (alsoSaveToNote) {
        const preFlush = await flushPaperNoteDraft(getCanonicalPaperId(originPaper));
        if (!preFlush.ok)
          return { pasteError: '草稿尚未保存', noteError: preFlush.error || '请先修复笔记' };
        originEditRev = draft ? draft.editRev : 0;
      }
      const res = await api.sendScreenshotToAi({
        paper: originPaper,
        page: pageNum,
        dataUrl,
        alsoSaveToNote,
        expectedNotePath: originNotePath,
        conflictCopyPath: draft?.conflictCopyPath,
        conflictCopyVersion: draft?.conflictCopyVersion,
        expectedNotesDir: originNotesDir || undefined,
        expectedProvider,
        expectedEpoch,
      });

      if (res && res.noteRes && res.noteRes.content) {
        await reconcileAppendedNoteResponse({
          originPaper,
          originOpenSeq,
          originEditRev,
          originNotePath,
          originNotesDir,
          originNotesDirEpoch,
          noteRes: res.noteRes,
        });
      }
      return res;
    })();

    if (alsoSaveToNote) {
      trackNoteMutation(opPromise);
    }

    try {
      const res = await opPromise;
      if (alsoSaveToNote && res && res.noteError) {
        state.failedScreenshotNoteQueue.push({
          retryId: ++state.screenshotRetrySeq,
          originPaper: { ...originPaper },
          originOpenSeq,
          originEditRev,
          originNotePath,
          conflictCopyPath: draft?.conflictCopyPath,
          conflictCopyVersion: draft?.conflictCopyVersion,
          originNotesDir,
          originNotesDirEpoch,
          pageNum,
          dataUrl,
          error: res.noteError,
        });
        updateNoteSaveStatusUi(state.noteDrafts.get(getCanonicalPaperId(originPaper)));
        const pasteSummary = res.pasteError
          ? `右侧粘贴已取消 (${res.pasteError})`
          : res.captionSkipped
            ? `已尝试粘贴第 ${pageNum} 页图片（说明已停止）`
            : res.confirmed
              ? `第 ${pageNum} 页截图已粘贴到右侧 AI`
              : `第 ${pageNum} 页截图已尝试粘贴至右侧 AI`;
        showToast(
          `⚠️ ${pasteSummary}，但写入本地笔记失败：${res.noteError}（修复后可点击笔记栏「↻ 重试截图入笔记」）`,
          5200
        );
        return;
      }
      if (res && res.captionSkipped) {
        showToast(
          res.noteRes
            ? `⚠️ 第 ${pageNum} 页已尝试粘贴图片至原对话且本地笔记已保存（输入框或对话已变化，已停止粘贴说明）`
            : `⚠️ 第 ${pageNum} 页已尝试粘贴图片至原对话（右侧对话中途切换，已停止粘贴附加说明）`,
          4600
        );
        return;
      }
      if (res && res.pasteError) {
        if (res.noteRes) {
          showToast(
            `📸 截图已存入《${originPaper.title}》笔记（右侧粘贴已取消：${res.pasteError}）`,
            3800
          );
        } else {
          showToast(`截图粘贴失败: ${res.pasteError}`);
        }
        return;
      }
      if (res && res.confirmed) {
        showToast(
          alsoSaveToNote && res.noteRes
            ? `📸 第 ${pageNum} 页高清截图已在右侧 AI 就绪并同步写入本地笔记`
            : `📸 第 ${pageNum} 页高清截图附件已在右侧 AI 输入框就绪，按回车即可发送`
        );
      } else {
        showToast(`📸 已尝试将第 ${pageNum} 页截图粘贴至右侧 AI 输入框（请确认附件就绪后发送）`);
      }
    } catch (err) {
      showToast(`截图粘贴失败: ${err.message || err}`);
    }
  }

  if (el.btnRetryScreenshotNote) {
    el.btnRetryScreenshotNote.addEventListener('click', async () => {
      if (state.isRetryingScreenshotNotes || state.isSwitchingNotesDir) return;
      const toRetry = [...getRelevantFailedScreenshotsForActiveDir()];
      if (toRetry.length === 0) {
        syncRetryScreenshotNoteUi();
        return;
      }

      state.isRetryingScreenshotNotes = true;
      syncRetryScreenshotNoteUi();

      let recoveredCount = 0;
      let lastError = '';

      try {
        for (const pending of toRetry) {
          // Confirm item is still in queue
          if (!state.failedScreenshotNoteQueue.some((x) => x.retryId === pending.retryId)) {
            continue;
          }
          if (state.isSwitchingNotesDir) break;

          const preFlush = await flushPaperNoteDraft(pending.originPaper.id);
          if (!preFlush.ok) {
            lastError = preFlush.error || '待保存草稿写入失败';
            break;
          }

          if (
            state.isSwitchingNotesDir ||
            normalizePathForCompare(state.config.notesDir) !==
              normalizePathForCompare(pending.originNotesDir)
          )
            break;
          const draft = state.noteDrafts.get(getCanonicalPaperId(pending.originPaper));
          const currentDraft =
            draft &&
            draft.notesDirEpoch === state.notesDirEpoch &&
            normalizePathForCompare(draft.notesDir) === normalizePathForCompare(pending.originNotesDir)
              ? draft
              : null;
          const currentRev = currentDraft?.editRev ?? pending.originEditRev;
          const currentPath = currentDraft?.notePath || pending.originNotePath;
          const currentSeq =
            state.activePaper?.id === pending.originPaper.id
              ? state.paperOpenSeq
              : pending.originOpenSeq;
          const currentEpoch = state.notesDirEpoch;

          try {
            const retryRes = await trackNoteMutation(
              api.saveScreenshotToNoteOnly({
                paper: pending.originPaper,
                page: pending.pageNum,
                dataUrl: pending.dataUrl,
                expectedNotePath: currentPath,
                conflictCopyPath: currentDraft?.conflictCopyPath ?? pending.conflictCopyPath,
                conflictCopyVersion: currentDraft?.conflictCopyVersion ?? pending.conflictCopyVersion,
                expectedNotesDir: pending.originNotesDir || state.config.notesDir || undefined,
              })
            );
            if (retryRes && retryRes.noteRes) {
              const returned = retryRes.noteRes;
              if (
                currentDraft &&
                currentDraft === state.noteDrafts.get(getCanonicalPaperId(pending.originPaper)) &&
                currentEpoch === state.notesDirEpoch &&
                currentSeq === state.paperOpenSeq &&
                state.activePaper?.id === pending.originPaper.id &&
                !state.isSwitchingNotesDir &&
                returned.notePath &&
                normalizePathForCompare(currentDraft.notePath) ===
                  normalizePathForCompare(returned.notePath)
              ) {
                currentDraft.notePath = state.notePath = returned.notePath;
              }
              // Remove ONLY the exact `retryId` that succeeded!
              state.failedScreenshotNoteQueue = state.failedScreenshotNoteQueue.filter(
                (x) => x.retryId !== pending.retryId
              );
              recoveredCount += 1;
              await reconcileAppendedNoteResponse({
                originPaper: pending.originPaper,
                originOpenSeq: currentSeq,
                originEditRev: currentRev,
                originNotePath: currentPath,
                originNotesDir: pending.originNotesDir,
                originNotesDirEpoch: currentEpoch,
                noteRes: retryRes.noteRes,
              });
            }
          } catch (err) {
            lastError = err.message || String(err);
            pending.error = lastError;
          }
        }
      } finally {
        state.isRetryingScreenshotNotes = false;
        updateNoteSaveStatusUi(
          state.activePaper ? state.noteDrafts.get(getCanonicalPaperId(state.activePaper)) : null
        );
      }

      const remaining = getRelevantFailedScreenshotsForActiveDir().length;
      if (recoveredCount > 0 && remaining === 0) {
        showToast(
          `✅ 已成功将 ${recoveredCount} 张截图补写入本地 Markdown 笔记（未向右侧 AI 重复粘贴）`,
          3600
        );
      } else if (recoveredCount > 0 && remaining > 0) {
        showToast(`⚠️ 已补写 ${recoveredCount} 张截图，仍有 ${remaining} 张失败：${lastError}`, 4600);
      } else if (lastError) {
        showToast(`⚠️ 重试写入笔记仍失败：${lastError}`, 4500);
      }
    });
  }

  return dispatchScreenshotForPaper;
}
