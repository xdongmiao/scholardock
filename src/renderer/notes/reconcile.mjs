import { normalizePathForCompare as normalize } from './state.mjs';

// Rebase an edited draft only when the entire change is the local excerpt.
// Any other edit must remain visible to the next version check.
export function canAdvanceAfterAppend(baseVersion, result) {
  return (
    result.appendOnly === true &&
    result.diskVersion &&
    baseVersion &&
    baseVersion === result.previousDiskVersion
  );
}

export function appendMarkdownBlockCleanly(baseText, markdownBlock) {
  const current = String(baseText ?? '');
  const trimmed = String(markdownBlock ?? '').trim();
  if (!trimmed) return current;
  const sep = current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n';
  return `${current}${sep}${trimmed}\n`;
}

// Decide where a completed append belongs before involving the DOM or writing again.
export function appendDestination(origin, current) {
  const result = origin.noteRes;
  const file = result.notePath || origin.originNotePath || '';
  const directory = result.notesDir || origin.originNotesDir || file.replace(/[/\\][^/\\]+$/, '');
  if (origin.originNotePath && normalize(origin.originNotePath) !== normalize(file)) return 'ignore';
  const { draft, active, epoch, locked, editorDisabled, notePath, notesDir } = current;
  if (result.conflictCopyPath) {
    if (
      !draft ||
      draft.notesDirEpoch !== origin.originNotesDirEpoch ||
      normalize(draft.notePath) !== normalize(file)
    )
      return 'ignore';
    const copy = normalize(draft.conflictCopyPath);
    return copy &&
      [result.previousConflictCopyPath, result.conflictCopyPath].some((p) => normalize(p) === copy)
      ? 'copy'
      : 'ignore';
  }
  if (locked) return 'queue';
  if (directory && notesDir && normalize(directory) !== normalize(notesDir)) return 'ignore';
  if (!active) return !draft && origin.originNotesDirEpoch !== epoch ? 'ignore' : 'background';
  if (editorDisabled || !notePath) return 'queue';
  if (file && normalize(notePath) !== normalize(file)) return 'ignore';
  return 'editor';
}

// Pure patch. Never advance an edited draft past an unobserved external write.
export function mergeAppend(draft, result, { unchanged, text = draft.content }) {
  const copy = Boolean(result.conflictCopyPath);
  const field = copy ? 'conflictCopyVersion' : 'baseDiskVersion';
  const version = copy ? result.conflictCopyVersion || result.diskVersion : result.diskVersion;
  const patch = {};
  if (version && (unchanged || canAdvanceAfterAppend(draft[field], result))) patch[field] = version;
  if (unchanged) return { ...patch, content: result.content };
  const block = String(result.appendedBlock || '').trim();
  if (!block || text.includes(block)) return patch;
  const content = appendMarkdownBlockCleanly(text, block);
  if (!draft.dirty && content === result.content)
    return { ...patch, content, [field]: version || draft[field] };
  return { ...patch, content, editRev: draft.editRev + 1, dirty: true };
}
