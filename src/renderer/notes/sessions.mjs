import { normalizePathForCompare } from './state.mjs';
import { getCanonicalPaperId } from '../paper-variants.mjs';
import { createNoteStatus } from './status.mjs';

import {
  appendDestination,
  mergeAppend,
  canAdvanceAfterAppend,
  appendMarkdownBlockCleanly,
} from './reconcile.mjs';

export function createNoteSessions({
  state,
  api,
  el,
  showToast,
  renderNotePreview,
  flushProgress,
  flushAnnotations,
}) {
  const status = createNoteStatus(state, el);
  const { updateNoteSaveStatusUi } = status;

  function trackNoteMutation(promise) {
    const p = Promise.resolve(promise);
    const cleanup = () => {
      state.pendingNoteMutations.delete(settled);
    };
    // Attach both fulfillment & rejection handlers to internal tracker Promise so a rejected `p`
    // caught by caller NEVER produces an unhandledrejection in the renderer!
    const settled = p.then(cleanup, cleanup);
    state.pendingNoteMutations.add(settled);
    return p;
  }

  async function waitForPendingNoteMutations() {
    while (state.pendingNoteMutations.size > 0) {
      await Promise.all([...state.pendingNoteMutations]);
    }
  }

  async function waitForPendingNoteMutationsOrCancel(expectedSaveToken) {
    while (state.pendingNoteMutations.size > 0 && state.settingsSaveToken === expectedSaveToken) {
      let wakeCancel = null;
      const cancelPromise = new Promise((resolve) => {
        wakeCancel = resolve;
        state.cancelSettingsWaiters.add(wakeCancel);
      });
      try {
        await Promise.race([Promise.all([...state.pendingNoteMutations]), cancelPromise]);
      } finally {
        if (wakeCancel) {
          state.cancelSettingsWaiters.delete(wakeCancel);
        }
      }
    }
  }

  function clearAllNoteDraftTimers() {
    for (const draft of state.noteDrafts.values()) {
      if (draft && draft.timer) {
        clearTimeout(draft.timer);
        draft.timer = null;
      }
    }
  }

  function ensureNoteDraft(
    paper,
    {
      notePath = '',
      notesDir = state.config.notesDir || '',
      notesDirEpoch = state.notesDirEpoch,
      content = '',
      baseDiskVersion = '',
      resetClean = false,
    } = {}
  ) {
    if (!paper || !paper.id) return null;
    paper = { ...paper, id: getCanonicalPaperId(paper) };
    if (notesDirEpoch !== state.notesDirEpoch) return null;

    let draft = state.noteDrafts.get(getCanonicalPaperId(paper));
    if (!draft || draft.notesDirEpoch !== state.notesDirEpoch) {
      draft = {
        paperId: getCanonicalPaperId(paper),
        paperSnapshot: { ...paper },
        notePath: notePath || '',
        notesDir: notesDir || (notePath ? notePath.replace(/[/\\][^/\\]+$/, '') : ''),
        notesDirEpoch: state.notesDirEpoch,
        content: content || '',
        baseDiskVersion: baseDiskVersion || '',
        conflictCopyPath: '',
        conflictCopyVersion: '',
        conflictMessage: '',
        editRev: 0,
        persistedRev: 0,
        dirty: false,
        timer: null,
        inFlightFlush: null,
        lastSaveError: null,
      };
      state.noteDrafts.set(getCanonicalPaperId(paper), draft);
      return draft;
    }

    draft.paperSnapshot = { ...paper };

    // NEVER silently mutate `notePath` or `notesDir` in-place on an unsaved dirty draft to a different target!
    if (draft.dirty) {
      const pathDiffers =
        notePath &&
        draft.notePath &&
        normalizePathForCompare(notePath) !== normalizePathForCompare(draft.notePath);
      const dirDiffers =
        notesDir &&
        draft.notesDir &&
        normalizePathForCompare(notesDir) !== normalizePathForCompare(draft.notesDir);
      if (pathDiffers || dirDiffers) {
        return draft;
      }
      if (!draft.notePath && notePath) draft.notePath = notePath;
      if (!draft.notesDir && notesDir) draft.notesDir = notesDir;
      if (!draft.baseDiskVersion && baseDiskVersion) draft.baseDiskVersion = baseDiskVersion;
      return draft;
    }

    if (notePath && (resetClean || !draft.notePath)) {
      draft.notePath = notePath;
    }
    if (notesDir && (resetClean || !draft.notesDir)) {
      draft.notesDir = notesDir;
    }
    if (baseDiskVersion && (resetClean || !draft.baseDiskVersion)) {
      draft.baseDiskVersion = baseDiskVersion;
    }
    if (resetClean) {
      if (draft.timer) {
        clearTimeout(draft.timer);
        draft.timer = null;
      }
      draft.content = content;
      if (baseDiskVersion) {
        draft.baseDiskVersion = baseDiskVersion;
      }
      draft.conflictCopyPath = '';
      draft.conflictCopyVersion = '';
      draft.conflictMessage = '';
      draft.persistedRev = draft.editRev;
      draft.lastSaveError = null;
    }
    return draft;
  }

  async function flushPaperNoteDraft(paperId) {
    paperId = getCanonicalPaperId(paperId);
    if (!paperId) return { ok: true, skipped: true };
    const draft = state.noteDrafts.get(paperId);
    if (!draft) return { ok: true, skipped: true };

    if (draft.timer) {
      clearTimeout(draft.timer);
      draft.timer = null;
    }

    if (!draft.dirty && !draft.inFlightFlush) {
      return { ok: true, skipped: true };
    }

    const runLoop = async () => {
      while (draft.dirty) {
        const targetRev = draft.editRev;
        const contentToWrite = draft.content;
        const expectedNotePath = draft.notePath || undefined;
        const expectedNotesDir = draft.notesDir || undefined;
        const baseVersion = draft.baseDiskVersion || undefined;
        const conflictCopyPath = draft.conflictCopyPath || undefined;
        try {
          const res = await api.saveNote(draft.paperSnapshot, contentToWrite, {
            expectedNotePath,
            expectedNotesDir,
            baseVersion,
            conflictCopyPath,
            conflictCopyVersion: draft.conflictCopyVersion,
          });
          if (res && res.notePath && !draft.notePath && draft.notesDirEpoch === state.notesDirEpoch) {
            draft.notePath = res.notePath;
          }
          draft.lastSaveError = null;
          if (res?.recoveryPath)
            showToast('检测到写入期间的文件变化，已保留恢复文件 ' + res.recoveryPath, 9000);
          if (res && res.conflict) {
            const firstConflictNotice = draft.conflictCopyPath !== res.conflictCopyPath;
            draft.conflictCopyVersion = res.conflictCopyVersion;
            draft.conflictCopyPath = res.conflictCopyPath || draft.conflictCopyPath;
            const copyName = draft.conflictCopyPath
              ? draft.conflictCopyPath.split(/[/\\]/).pop()
              : '冲突副本';
            draft.conflictMessage = `检测到外部修改（如 Obsidian）：原文件已保留外部内容，当前草稿已另存至 ${copyName}`;
            if (draft.persistedRev < targetRev) {
              draft.persistedRev = targetRev;
            }
            // Do NOT mark dirty or auto-retry overwriting the externally modified file!
            draft.dirty = draft.editRev > draft.persistedRev;
            if (draft.notesDirEpoch === state.notesDirEpoch) {
              updateNoteSaveStatusUi(draft);
            }
            if (firstConflictNotice) {
              showToast(`⚠️ ${draft.conflictMessage}`, 5200);
            }
          } else {
            if (res && res.diskVersion) {
              draft.baseDiskVersion = res.diskVersion;
            }
            draft.conflictCopyPath = '';
            draft.conflictCopyVersion = '';
            draft.conflictMessage = '';
            if (draft.persistedRev < targetRev) {
              draft.persistedRev = targetRev;
            }
            draft.dirty = draft.editRev > draft.persistedRev;
            if (draft.notesDirEpoch === state.notesDirEpoch) {
              updateNoteSaveStatusUi(draft);
            }
          }
        } catch (err) {
          draft.dirty = true;
          draft.lastSaveError = err.message || String(err);
          if (draft.notesDirEpoch === state.notesDirEpoch) {
            updateNoteSaveStatusUi(draft);
          }
          showToast(`⚠️ 笔记保存失败，未落盘草稿已保留: ${draft.lastSaveError}`, 4500);
          return { ok: false, error: draft.lastSaveError };
        }
      }
      return { ok: true };
    };

    const prev = draft.inFlightFlush || Promise.resolve({ ok: true });
    const next = prev.catch(() => ({ ok: false })).then(() => runLoop());
    const clearInFlight = (val) => {
      if (draft.inFlightFlush === tracked) {
        draft.inFlightFlush = null;
      }
      return val;
    };
    const tracked = trackNoteMutation(next.then(clearInFlight));
    draft.inFlightFlush = tracked;
    return next;
  }

  async function flushAllDirtyNoteDrafts() {
    const ids = [...state.noteDrafts.keys()];
    let firstError = null;
    for (const paperId of ids) {
      const res = await flushPaperNoteDraft(paperId);
      if (!res.ok && !firstError) {
        firstError = res.error || '写入失败';
      }
    }
    return firstError ? { ok: false, error: firstError } : { ok: true };
  }

  function drainQueuedBlocksForNotePath(
    paperId,
    targetNotePath,
    initialContent,
    initialDiskVersion = ''
  ) {
    paperId = getCanonicalPaperId(paperId);
    const queued = state.pendingReconcileBlocks.get(paperId);
    if (!queued || queued.length === 0) {
      return {
        content: initialContent,
        diskVersion: initialDiskVersion || '',
        drainedCount: 0,
        lastFullDiskContent: '',
      };
    }

    const targetNorm = normalizePathForCompare(targetNotePath);
    const remaining = [];
    let mergedContent = initialContent;
    let curDiskVersion = initialDiskVersion || '';
    let drainedCount = 0;
    let lastFullDiskContent = '';

    for (const item of queued) {
      const itemNorm = normalizePathForCompare(item.notePath || '');
      if (!itemNorm || itemNorm === targetNorm) {
        drainedCount += 1;
        if (item.fullContent) {
          lastFullDiskContent = item.fullContent;
        }
        if (canAdvanceAfterAppend(curDiskVersion, item)) {
          curDiskVersion = item.diskVersion;
        }
        if (item.appendedBlock && !mergedContent.includes(item.appendedBlock)) {
          mergedContent = appendMarkdownBlockCleanly(mergedContent, item.appendedBlock);
        }
      } else {
        remaining.push(item);
      }
    }

    if (remaining.length > 0) {
      state.pendingReconcileBlocks.set(paperId, remaining);
    } else {
      state.pendingReconcileBlocks.delete(paperId);
    }
    return {
      content: mergedContent,
      diskVersion: curDiskVersion,
      drainedCount,
      lastFullDiskContent,
    };
  }

  function queueAppend(id, notePath, notesDir, result) {
    const appendedBlock = String(result.appendedBlock || '').trim();
    if (!notePath || !appendedBlock) return;
    const queued = state.pendingReconcileBlocks.get(id) || [];
    queued.push({
      notePath,
      notesDir,
      appendedBlock,
      fullContent: result.content || '',
      appendOnly: result.appendOnly,
      previousDiskVersion: result.previousDiskVersion,
      diskVersion: result.diskVersion,
    });
    state.pendingReconcileBlocks.set(id, queued);
  }

  function showMergedDraft(draft) {
    const editor = el.noteEditor;
    if (editor.value !== draft.content) {
      const { selectionStart, selectionEnd } = editor;
      editor.value = draft.content;
      editor.setSelectionRange?.(selectionStart, selectionEnd);
    }
    updateNoteSaveStatusUi(draft);
    if (state.notePreviewMode) renderNotePreview();
  }

  async function reconcileAppendedNoteResponse(origin) {
    const { originPaper, originEditRev, originNotesDirEpoch, originOpenSeq, noteRes } = origin;
    if (!originPaper?.id || !noteRes) return;
    const id = getCanonicalPaperId(originPaper);
    const notePath = noteRes.notePath || origin.originNotePath || '';
    const notesDir = noteRes.notesDir || origin.originNotesDir || state.config.notesDir;
    const active = getCanonicalPaperId(state.activePaper) === id;
    const existing = state.noteDrafts.get(id);
    const destination = appendDestination(origin, {
      active,
      draft: existing,
      epoch: state.notesDirEpoch,
      locked: state.isSwitchingNotesDir,
      editorDisabled: el.noteEditor.disabled,
      notePath: state.notePath,
      notesDir: state.config.notesDir,
    });
    if (destination === 'ignore') return;
    if (destination === 'queue') return queueAppend(id, notePath, notesDir, noteRes);

    const copy = destination === 'copy';
    const editor = destination === 'editor';
    const draft = copy
      ? existing
      : ensureNoteDraft(originPaper, {
          notePath: notePath || state.notePath,
          notesDir,
          notesDirEpoch: state.notesDirEpoch,
          baseDiskVersion: noteRes.diskVersion || '',
        });
    if (
      !draft ||
      (notePath &&
        draft.notePath &&
        normalizePathForCompare(draft.notePath) !== normalizePathForCompare(notePath))
    )
      return;
    const unchanged =
      !draft.dirty &&
      draft.editRev === originEditRev &&
      (copy || (!draft.conflictCopyPath && originNotesDirEpoch === state.notesDirEpoch)) &&
      (!editor || (originOpenSeq === state.paperOpenSeq && el.noteEditor.value === draft.content));
    const patch = mergeAppend(draft, noteRes, {
      unchanged,
      text: editor ? el.noteEditor.value : draft.content,
    });
    if (copy) {
      if (
        normalizePathForCompare(draft.conflictCopyPath) !==
        normalizePathForCompare(noteRes.conflictCopyPath)
      ) {
        draft.conflictMessage = '原冲突副本已在外部修改，当前内容另存至 ' + noteRes.conflictCopyPath;
        showToast(draft.conflictMessage, 6000);
      }
      draft.conflictCopyPath = noteRes.conflictCopyPath;
      if (noteRes.recoveryPath) showToast('已保留恢复文件 ' + noteRes.recoveryPath, 9000);
    }
    Object.assign(draft, patch);
    if (active && state.notePath === draft.notePath) showMergedDraft(draft);
    if (draft.dirty) await flushPaperNoteDraft(id);
  }

  // Synchronously capture paper snapshot, content, and revision AT INPUT TIME
  el.noteEditor.addEventListener('input', () => {
    const paper = state.activePaper;
    if (
      !paper ||
      !paper.id ||
      el.noteEditor.disabled ||
      state.isSwitchingNotesDir ||
      state.noteReloadError ||
      !state.notePath
    ) {
      return;
    }
    const targetPaperId = paper.id;
    const draft = ensureNoteDraft(paper, {
      notePath: state.notePath,
      notesDir: state.config.notesDir || '',
      notesDirEpoch: state.notesDirEpoch,
    });
    if (!draft) return;
    draft.content = el.noteEditor.value;
    draft.editRev += 1;
    draft.dirty = true;
    updateNoteSaveStatusUi(draft);

    if (draft.timer) {
      clearTimeout(draft.timer);
    }
    draft.timer = setTimeout(() => {
      draft.timer = null;
      flushPaperNoteDraft(targetPaperId).catch(() => {});
    }, 450);
  });
  // Flush all dirty notes, in-flight appends, & pending progress before window close!
  api.onFlushBeforeClose(async () => {
    try {
      // An annotation may itself enqueue a Markdown append. Drain producers first.
      await flushAnnotations?.();
      await waitForPendingNoteMutations();
      const noteRes = await flushAllDirtyNoteDrafts();
      await flushProgress?.();
      api.notifyCloseFlushDone(noteRes);
    } catch (err) {
      api.notifyCloseFlushDone({ ok: false, error: err.message || String(err) });
    }
  });

  function showLoadedNote(paper, note) {
    const openDirEpoch = state.notesDirEpoch;
    const existingDraft = state.noteDrafts.get(getCanonicalPaperId(paper));
    const hasUnsavedErrorDraft = Boolean(
      existingDraft && existingDraft.dirty && existingDraft.notesDirEpoch === openDirEpoch
    );
    const keepConflictSession = Boolean(
      note.conflictCopyPath &&
      (!existingDraft ||
        (existingDraft.notesDirEpoch === openDirEpoch &&
          (!existingDraft.conflictCopyPath ||
            normalizePathForCompare(existingDraft.conflictCopyPath) ===
              normalizePathForCompare(note.conflictCopyPath))))
    );
    state.notePath = note.notePath;

    let resolvedContent = hasUnsavedErrorDraft ? existingDraft.content : note.content;
    const initialBaseVer = hasUnsavedErrorDraft
      ? existingDraft.baseDiskVersion || note.conflictCopyVersion || note.diskVersion || ''
      : keepConflictSession
        ? note.conflictCopyVersion || existingDraft?.conflictCopyVersion || note.diskVersion || ''
        : note.diskVersion || '';
    const drained = drainQueuedBlocksForNotePath(
      paper.id,
      note.notePath,
      resolvedContent,
      initialBaseVer
    );
    resolvedContent = drained.content;

    const activeDraft = ensureNoteDraft(paper, {
      notePath: note.notePath,
      notesDir: note.notesDir || state.config.notesDir || '',
      notesDirEpoch: openDirEpoch,
      content: resolvedContent,
      baseDiskVersion: drained.diskVersion || note.diskVersion || '',
      resetClean: !hasUnsavedErrorDraft && !keepConflictSession,
    });
    if (keepConflictSession && activeDraft) {
      activeDraft.conflictCopyPath = note.conflictCopyPath;
      activeDraft.conflictCopyVersion =
        note.conflictCopyVersion || existingDraft?.conflictCopyVersion || '';
      activeDraft.conflictMessage = existingDraft?.conflictMessage || '当前编辑的是外部修改后的冲突副本';
      if (!hasUnsavedErrorDraft) {
        activeDraft.content = resolvedContent;
        activeDraft.dirty = false;
        activeDraft.persistedRev = activeDraft.editRev;
      }
    }
    if (
      !hasUnsavedErrorDraft &&
      activeDraft &&
      resolvedContent !== note.content &&
      (!drained.lastFullDiskContent || resolvedContent !== drained.lastFullDiskContent)
    ) {
      activeDraft.editRev += 1;
      activeDraft.dirty = true;
      flushPaperNoteDraft(paper.id).catch(() => {});
    }

    el.noteFileLabel.textContent = note.notePath.split(/[/\\]/).pop();
    el.noteFileLabel.title = note.notePath;
    el.noteEditor.disabled = false;
    el.noteEditor.value = resolvedContent;
    el.btnCaptureAiReply.disabled = false;
    el.btnToggleNotePreview.disabled = false;
    el.btnRevealNote.disabled = false;
    updateNoteSaveStatusUi(activeDraft);
    if (state.notePreviewMode) {
      renderNotePreview();
    }
  }

  function restoreAfterSettings(snap) {
    const activeDirNorm = normalizePathForCompare(state.config.notesDir || '');
    const activePaperId = getCanonicalPaperId(state.activePaper);

    // 1. Reconcile any queued blocks for background drafts belonging to the active directory
    for (const queuedPaperId of [...state.pendingReconcileBlocks.keys()]) {
      if (queuedPaperId === activePaperId) continue;
      const bgDraft = state.noteDrafts.get(queuedPaperId);
      if (!bgDraft || !bgDraft.notePath) continue;
      if (
        activeDirNorm &&
        bgDraft.notesDir &&
        normalizePathForCompare(bgDraft.notesDir) !== activeDirNorm
      ) {
        continue;
      }
      const d = drainQueuedBlocksForNotePath(
        queuedPaperId,
        bgDraft.notePath,
        bgDraft.content,
        bgDraft.baseDiskVersion
      );
      if (d.drainedCount > 0) {
        bgDraft.content = d.content;
        if (d.diskVersion) bgDraft.baseDiskVersion = d.diskVersion;
        if (bgDraft.dirty || (d.lastFullDiskContent && d.content !== d.lastFullDiskContent)) {
          bgDraft.editRev += 1;
          bgDraft.dirty = true;
          flushPaperNoteDraft(queuedPaperId).catch(() => {});
        }
      }
    }

    // 2. Reconcile active paper editor & draft
    const restorePath = (snap && snap.prevNotePath) || state.notePath;
    if (restorePath) {
      state.notePath = restorePath;
    }
    if (!state.activePaper || !restorePath) return;

    const activeDraft = ensureNoteDraft(state.activePaper, {
      notePath: restorePath,
      notesDir: state.config.notesDir || '',
      notesDirEpoch: state.notesDirEpoch,
      content: el.noteEditor.value,
    });
    if (!activeDraft) return;

    const baseText = activeDraft.dirty ? activeDraft.content : el.noteEditor.value;
    const drained = drainQueuedBlocksForNotePath(
      state.activePaper.id,
      restorePath,
      baseText,
      activeDraft.baseDiskVersion
    );
    if (drained.drainedCount > 0) {
      activeDraft.content = drained.content;
      if (drained.diskVersion) {
        activeDraft.baseDiskVersion = drained.diskVersion;
      }
      el.noteEditor.value = drained.content;
      if (state.notePreviewMode) {
        renderNotePreview();
      }
      if (
        activeDraft.dirty ||
        (drained.lastFullDiskContent && drained.content !== drained.lastFullDiskContent)
      ) {
        activeDraft.editRev += 1;
        activeDraft.dirty = true;
        flushPaperNoteDraft(state.activePaper.id).catch(() => {});
      }
    }
    updateNoteSaveStatusUi(activeDraft);
  }

  async function appendToCurrent(paper, openSeq, write) {
    const draft = state.noteDrafts.get(getCanonicalPaperId(paper));
    if (!draft || !draft.notePath || state.isSwitchingNotesDir) return false;
    const origin = {
      originPaper: paper,
      originOpenSeq: openSeq,
      originNotePath: draft.notePath,
      originNotesDir: draft.notesDir,
      originNotesDirEpoch: draft.notesDirEpoch,
    };
    return trackNoteMutation(
      (async () => {
        const saved = await flushPaperNoteDraft(paper.id);
        if (!saved.ok) return false;
        const originEditRev = draft.editRev;
        const noteRes = await write({
          expectedNotePath: draft.notePath,
          expectedNotesDir: draft.notesDir,
          conflictCopyPath: draft.conflictCopyPath,
          conflictCopyVersion: draft.conflictCopyVersion,
        });
        await reconcileAppendedNoteResponse({ ...origin, originEditRev, noteRes });
        return true;
      })()
    );
  }

  return {
    ...status,
    showLoadedNote,
    restoreAfterSettings,
    appendToCurrent,
    ensureNoteDraft,
    trackNoteMutation,
    waitForPendingNoteMutationsOrCancel,
    clearAllNoteDraftTimers,
    flushPaperNoteDraft,
    flushAllDirtyNoteDrafts,
    reconcileAppendedNoteResponse,
  };
}
