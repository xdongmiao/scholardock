import { normalizePathForCompare } from './state.mjs';
import { getCanonicalPaperId } from '../paper-variants.mjs';
import { createNoteStatus } from './status.mjs';

// Rebase an edited draft only when the entire change is the local excerpt.
// Any other edit must remain visible to the next version check.
function canAdvanceAfterAppend(baseVersion, result) {
  return (
    result.appendOnly === true &&
    result.diskVersion &&
    baseVersion &&
    baseVersion === result.previousDiskVersion
  );
}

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

  function appendMarkdownBlockCleanly(baseText, markdownBlock) {
    const current = String(baseText ?? '');
    const trimmed = String(markdownBlock ?? '').trim();
    if (!trimmed) return current;
    const sep = current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n';
    return `${current}${sep}${trimmed}\n`;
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

  /**
   * Reconcile an async note-append response safely across:
   * 1) Active different directory (`X -> Y` staying in `Y` -> never touch `Y`'s drafts or editor)
   * 2) Directory round-trip (`X -> Y -> X` back to the exact same physical `notePath` -> deduplicated version merge into `X`)
   * 3) Different active paper (`A -> B` -> update `A`'s background draft in matching directory only)
   * 4) Fast reopen (`A -> B -> A`) or concurrent typing -> merge `appendedBlock` without duplicate appends!
   */
  async function reconcileAppendedNoteResponse({
    originPaper,
    originOpenSeq,
    originEditRev,
    originNotePath,
    originNotesDir,
    originNotesDirEpoch,
    noteRes,
  }) {
    if (!originPaper || !originPaper.id || !noteRes) return;

    if (
      originNotePath &&
      noteRes.notePath &&
      normalizePathForCompare(originNotePath) !== normalizePathForCompare(noteRes.notePath)
    ) {
      return;
    }

    const originPaperId = getCanonicalPaperId(originPaper);
    const block = String(noteRes.appendedBlock || '').trim();
    const writtenNotePath = noteRes.notePath || originNotePath || '';
    const writtenNotesDir =
      noteRes.notesDir ||
      originNotesDir ||
      (writtenNotePath ? writtenNotePath.replace(/[/\\][^/\\]+$/, '') : '');

    // A conflict copy belongs to a particular draft, not to a later reopen of the original.
    if (noteRes.conflictCopyPath) {
      const draft = state.noteDrafts.get(getCanonicalPaperId(originPaperId));
      if (
        !draft ||
        draft.notesDirEpoch !== originNotesDirEpoch ||
        normalizePathForCompare(draft.notePath) !== normalizePathForCompare(writtenNotePath)
      )
        return;
      const current = normalizePathForCompare(draft.conflictCopyPath);
      const returned = normalizePathForCompare(noteRes.conflictCopyPath);
      const previous = normalizePathForCompare(noteRes.previousConflictCopyPath);
      if (!current || (current !== returned && current !== previous)) return;
      const unchanged = !draft.dirty && draft.editRev === originEditRev;
      draft.notePath = writtenNotePath;
      draft.conflictCopyPath = noteRes.conflictCopyPath;
      if (unchanged || canAdvanceAfterAppend(draft.conflictCopyVersion, noteRes)) {
        draft.conflictCopyVersion = noteRes.conflictCopyVersion || noteRes.diskVersion;
      }
      if (current !== returned) {
        draft.conflictMessage = '原冲突副本已在外部修改，当前内容另存至 ' + noteRes.conflictCopyPath;
        showToast(draft.conflictMessage, 6000);
      }
      if (noteRes.recoveryPath) showToast('已保留恢复文件 ' + noteRes.recoveryPath, 9000);
      if (unchanged) draft.content = noteRes.content;
      else if (block && !draft.content.includes(block)) {
        draft.content = appendMarkdownBlockCleanly(draft.content, block);
        draft.editRev += 1;
        draft.dirty = true;
      }
      if (
        getCanonicalPaperId(state.activePaper) === originPaperId &&
        state.notePath === draft.notePath
      ) {
        el.noteEditor.value = draft.content;
        if (state.notePreviewMode) renderNotePreview();
        updateNoteSaveStatusUi(draft);
      }
      if (draft.dirty) await flushPaperNoteDraft(originPaperId);
      return;
    }

    const makeQueuedRecord = () => ({
      notePath: writtenNotePath,
      notesDir: writtenNotesDir,
      appendedBlock: block,
      fullContent: noteRes.content || '',
      appendOnly: noteRes.appendOnly,
      previousDiskVersion: noteRes.previousDiskVersion || '',
      diskVersion: noteRes.diskVersion || '',
    });

    // If a directory switch is currently mid-flight, queue by physical `writtenNotePath` so whichever exit wins (reload, cancel, or failed migration) merges cleanly!
    if (state.isSwitchingNotesDir) {
      if (block && writtenNotePath) {
        const list = state.pendingReconcileBlocks.get(getCanonicalPaperId(originPaperId)) || [];
        list.push(makeQueuedRecord());
        state.pendingReconcileBlocks.set(getCanonicalPaperId(originPaperId), list);
      }
      return;
    }

    // Guard 1: If the active configured notes directory is DIFFERENT from where this append wrote, do not touch active directory drafts/editor!
    const currentActiveDir = state.config.notesDir || '';
    if (
      writtenNotesDir &&
      currentActiveDir &&
      normalizePathForCompare(writtenNotesDir) !== normalizePathForCompare(currentActiveDir)
    ) {
      return;
    }

    const isSamePaperSelected = getCanonicalPaperId(state.activePaper) === originPaperId;

    // Guard 2: User is viewing a DIFFERENT paper in the same directory
    if (!isSamePaperSelected) {
      const existingBgDraft = state.noteDrafts.get(originPaperId);
      if (!existingBgDraft && originNotesDirEpoch !== state.notesDirEpoch) {
        // Directory round-tripped while another paper is open; disk already holds the latest content for next open.
        return;
      }
      const bgDraft = ensureNoteDraft(originPaper, {
        notePath: writtenNotePath,
        notesDir: writtenNotesDir || currentActiveDir,
        notesDirEpoch: state.notesDirEpoch,
        baseDiskVersion: noteRes.diskVersion || '',
      });
      if (
        bgDraft &&
        (!bgDraft.notePath ||
          !writtenNotePath ||
          normalizePathForCompare(bgDraft.notePath) === normalizePathForCompare(writtenNotePath))
      ) {
        if (
          originNotesDirEpoch === state.notesDirEpoch &&
          bgDraft.editRev === originEditRev &&
          !bgDraft.dirty &&
          !bgDraft.conflictCopyPath
        ) {
          bgDraft.content = noteRes.content;
          if (noteRes.diskVersion) {
            bgDraft.baseDiskVersion = noteRes.diskVersion;
          }
        } else if (block && !bgDraft.content.includes(block)) {
          if (canAdvanceAfterAppend(bgDraft.baseDiskVersion, noteRes)) {
            bgDraft.baseDiskVersion = noteRes.diskVersion;
          }
          bgDraft.content = appendMarkdownBlockCleanly(bgDraft.content, block);
          bgDraft.editRev += 1;
          bgDraft.dirty = true;
          await flushPaperNoteDraft(originPaperId);
        }
      }
      return;
    }

    // User IS currently on `originPaper` in the matching `notesDir`!
    if (el.noteEditor.disabled || !state.notePath) {
      if (block && writtenNotePath) {
        const list = state.pendingReconcileBlocks.get(getCanonicalPaperId(originPaperId)) || [];
        list.push(makeQueuedRecord());
        state.pendingReconcileBlocks.set(getCanonicalPaperId(originPaperId), list);
      }
      return;
    }

    // Must match the exact physical file currently open in the editor!
    if (
      writtenNotePath &&
      normalizePathForCompare(state.notePath) !== normalizePathForCompare(writtenNotePath)
    ) {
      return;
    }

    const draft = ensureNoteDraft(originPaper, {
      notePath: state.notePath,
      notesDir: currentActiveDir,
      notesDirEpoch: state.notesDirEpoch,
      baseDiskVersion: noteRes.diskVersion || '',
    });
    if (!draft) return;

    const isExactUnchangedSession =
      originNotesDirEpoch === state.notesDirEpoch &&
      state.paperOpenSeq === originOpenSeq &&
      draft.editRev === originEditRev &&
      !draft.dirty &&
      !draft.conflictCopyPath &&
      el.noteEditor.value === draft.content;

    if (isExactUnchangedSession) {
      draft.content = noteRes.content;
      if (noteRes.diskVersion) {
        draft.baseDiskVersion = noteRes.diskVersion;
      }
      el.noteEditor.value = noteRes.content;
      if (state.notePreviewMode) renderNotePreview();
      updateNoteSaveStatusUi(draft);
      return;
    }

    // Either same paper was reopened (`A -> B -> A` before callback finished) OR user typed concurrently!
    if (!block) return;
    if (canAdvanceAfterAppend(draft.baseDiskVersion, noteRes)) {
      draft.baseDiskVersion = noteRes.diskVersion;
    }

    const currentEditorText = el.noteEditor.value;
    if (currentEditorText.includes(block)) {
      // Already present in editor (e.g. openPaper read disk after appendToNote finished) -> prevent duplicate!
      if (!draft.dirty) {
        draft.content = currentEditorText;
      }
      updateNoteSaveStatusUi(draft);
      return;
    }

    const selStart = el.noteEditor.selectionStart;
    const selEnd = el.noteEditor.selectionEnd;
    const merged = appendMarkdownBlockCleanly(currentEditorText, block);
    el.noteEditor.value = merged;
    try {
      el.noteEditor.setSelectionRange(selStart, selEnd);
    } catch (_) {}

    draft.content = merged;
    if (merged === noteRes.content && !draft.dirty) {
      // Disk already matches `merged` byte-for-byte (e.g. A -> B -> A reopen with no intermediate edits yet)
      if (noteRes.diskVersion) {
        draft.baseDiskVersion = noteRes.diskVersion;
      }
      updateNoteSaveStatusUi(draft);
    } else {
      draft.editRev += 1;
      draft.dirty = true;
      await flushPaperNoteDraft(originPaperId);
    }
    if (state.notePreviewMode) renderNotePreview();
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
