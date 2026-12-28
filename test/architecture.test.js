'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readingBinding } = require('../src/main/paper-variants');
const { providerList } = require('../src/main/ai/providers');
const paper = { id: 'zotero:1:P', title: 'P' };
const a = { attachmentKey: 'A', pdfPath: 'a.pdf', exists: true, variant: 'orig' };
const b = { attachmentKey: 'B', pdfPath: 'b.pdf', exists: true, variant: 'zh' };

test('the annotation source and reader use the same stable key for every PDF', async () => {
  const { annotationTarget } = await import('../src/shared/attachments.mjs');
  const { getPaperVariants, indexPaperVariants, resolvePaperVariant } =
    await import('../src/renderer/paper-variants.mjs');
  const single = { ...paper, attachments: [b] };
  const combined = { ...paper, attachments: [b, a] };
  const [first, second] = getPaperVariants(combined);
  assert.equal(first.id, annotationTarget(paper, a).paperId);
  assert.equal(second.id, annotationTarget(paper, b).paperId);
  assert.equal(resolvePaperVariant(single).id, second.id);
  assert.equal(resolvePaperVariant({ ...single, id: first.id }), null);
  const { resolveAnnotationPaper } = indexPaperVariants([combined]);
  assert.equal(resolveAnnotationPaper({ paperId: paper.id }), null);
  assert.equal(resolveAnnotationPaper({ paperId: paper.id, attachmentVariant: 'zh' }).id, second.id);
  assert.equal(resolveAnnotationPaper({ paperId: paper.id, attachmentKey: 'deleted' }), null);
});

test('refresh never silently retargets a tab after moving or removing its source', async () => {
  const { createReadingSession, displayedPaper } = await import('../src/renderer/reading-session.mjs');
  const { resolvePaperVariant } = await import('../src/renderer/paper-variants.mjs');
  const before = resolvePaperVariant({ ...paper, attachments: [b] });
  const state = { paperOpenSeq: 0, openPaperTabs: [] };
  const session = createReadingSession(state);
  const { sequence } = session.activate(before);
  const tab = { paper: before, ready: true, pdfPath: b.pdfPath, pdfDoc: {} };
  Object.assign(state, {
    currentRenderState: tab,
    pdfViewerEngine: { activeTab: tab },
    pdfDoc: tab.pdfDoc,
    readyPdfPaperId: before.id,
  });
  const previous = new Set([paper.id]);
  assert.equal(session.refresh([{ ...paper, attachments: [a, b] }], previous), false);
  assert.equal(displayedPaper(state).attachmentKey, 'B');
  assert.equal(
    session.refresh([{ ...paper, attachments: [a, { ...b, pdfPath: 'moved.pdf' }] }], previous),
    true
  );
  assert.ok(state.paperOpenSeq > sequence);
  assert.equal(displayedPaper(state), null);
  assert.equal(session.refresh([{ ...paper, attachments: [a] }], previous), true);
  assert.equal(state.activePaper.pdfExists, false);
  assert.equal(state.openPaperTabs[0].paper.id, before.id);
  session.remove(before.id);
  assert.equal(state.activePaper, null);
});

test('legacy progress is offered, never guessed, and explicit positions take precedence', () => {
  const canonical = { lastPage: 25, scale: '1.25', sessions: { gemini: 'bound' } };
  const pdf = { id: paper.id + '::att:B', attachmentKey: 'B' };
  const result = readingBinding(pdf, canonical);
  assert.equal(result.binding.lastPage, 1);
  assert.deepEqual(result.legacyPosition, { page: 25, scale: '1.25' });
  assert.deepEqual(readingBinding(pdf, canonical, { lastPage: 3, scale: '1' }).binding, {
    ...canonical,
    lastPage: 3,
    scale: '1',
  });
  assert.equal(
    readingBinding({ ...pdf, itemType: 'standalonePdf', key: 'B' }, canonical).binding.lastPage,
    25
  );
  assert.equal(readingBinding(paper, canonical).binding, canonical);
});

test('old page anchors still work and new ones round-trip attachment keys', async () => {
  const { parsePageLink, pageLink } = await import('../src/shared/attachments.mjs');
  assert.deepEqual(parsePageLink('#page=12'), { page: 12, key: null });
  const key = 'A & 试%';
  assert.deepEqual(parsePageLink(pageLink(7, key).slice(6, -1)), { page: 7, key });
  for (const href of ['#page=0', '#page=-2', '#page=1&att=%', '#page=3&att=x&att=y'])
    assert.equal(parsePageLink(href), null);
});

test('provider metadata is extensible without exporting renderer-incompatible callbacks', () => {
  const list = providerList({ custom: { name: 'Demo', thread() {}, selectors: ['private'] } });
  assert.deepEqual(list, [{ id: 'custom', name: 'Demo', label: 'Demo' }]);
  assert.deepEqual(structuredClone(list), list);
});

test('append destination follows paper, path, directory generation and conflict ownership', async () => {
  const { appendDestination } = await import('../src/renderer/notes/reconcile.mjs');
  const notePath = 'C:/vault/p.md';
  const origin = { originNotePath: notePath, originNotesDirEpoch: 1, noteRes: { notePath } };
  const current = { epoch: 1, notesDir: 'C:/vault', notePath, active: true };
  for (const [patch, expected] of [
    [{}, 'editor'],
    [{ active: false }, 'background'],
    [{ active: false, epoch: 3 }, 'ignore'],
    [{ locked: true }, 'queue'],
    [{ editorDisabled: true }, 'queue'],
    [{ notesDir: 'C:/other' }, 'ignore'],
  ])
    assert.equal(appendDestination(origin, { ...current, ...patch }), expected);
  const rotated = {
    ...origin,
    noteRes: { notePath, previousConflictCopyPath: 'old.md', conflictCopyPath: 'new.md' },
  };
  const draft = { notePath, notesDirEpoch: 1, conflictCopyPath: 'old.md' };
  assert.equal(appendDestination(rotated, { ...current, draft }), 'copy');
  assert.equal(
    appendDestination(rotated, { ...current, draft: { ...draft, conflictCopyPath: 'unrelated.md' } }),
    'ignore'
  );
});

test('concurrent edits advance a known append only, without reappending a duplicate', async () => {
  const { mergeAppend } = await import('../src/renderer/notes/reconcile.mjs');
  const draft = Object.freeze({ content: 'draft', editRev: 3, dirty: true, baseDiskVersion: 'before' });
  const result = {
    appendedBlock: 'excerpt',
    previousDiskVersion: 'before',
    diskVersion: 'after',
    appendOnly: true,
  };
  const patch = mergeAppend(draft, result, { unchanged: false });
  assert.deepEqual(patch, {
    content: 'draft\n\nexcerpt\n',
    baseDiskVersion: 'after',
    dirty: true,
    editRev: 4,
  });
  assert.deepEqual(mergeAppend({ ...draft, ...patch }, result, { unchanged: false }), {});
  const external = mergeAppend(
    draft,
    { ...result, previousDiskVersion: 'external' },
    { unchanged: false }
  );
  assert.equal(external.baseDiskVersion, undefined);
});

test('knowledge-card annotation prompts preserve attachment keys in source page links', async () => {
  const { buildAnnotationPrompt } = require('../src/main/ipc/ai');
  const { parsePageLink } = await import('../src/shared/attachments.mjs');
  const cardPrompt = await buildAnnotationPrompt({
    mode: 'knowledge-card',
    paperTitle: 'Attention Is All You Need',
    page: 12,
    attachmentKey: 'ZH 1',
    attachmentVariant: 'zh',
    text: 'Scaled Dot-Product Attention',
    comment: '关键缩放因子',
    tags: ['attention'],
  });
  const linkMatch = cardPrompt.match(/\[P\.12\]\((#page=[^)]+)\)/);
  assert.ok(linkMatch, 'Missing markdown page anchor in knowledge-card prompt');
  assert.deepEqual(parsePageLink(linkMatch[1]), { page: 12, key: 'ZH 1' });

  const plainCardPrompt = await buildAnnotationPrompt({
    mode: 'knowledge-card',
    page: 5,
    text: 'Local PDF quote',
  });
  assert.ok(plainCardPrompt.includes('【来源锚点 [P.5](#page=5)】'));
});
