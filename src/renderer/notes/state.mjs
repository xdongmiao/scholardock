export function createNoteState() {
  return {
    // Per-paper versioned note draft ledger: paperId -> DraftEntry
    noteDrafts: new Map(),
    notesDirEpoch: 0,
    isSwitchingNotesDir: false,
    isSavingSettings: false,
    settingsSavePhase: 'idle', // 'idle' | 'waiting-precommit' | 'committing'
    settingsSaveToken: 0,
    cancelSettingsWaiters: new Set(),
    preSaveSnapshot: null,
    noteReloadError: '',
    screenshotRetrySeq: 0,
    failedScreenshotNoteQueue: [],
    isRetryingScreenshotNotes: false,
    pendingNoteMutations: new Set(),
    pendingReconcileBlocks: new Map(),
    notePath: '',
    notePreviewMode: false,
    nativePdfDragActive: false,
  };
}

export function normalizePathForCompare(filePath) {
  const cleaned = String(filePath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  return cleaned.toLowerCase();
}
