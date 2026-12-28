'use strict';

function getCanonicalPaperId(paperOrId) {
  const raw = typeof paperOrId === 'object' ? paperOrId?.canonicalPaperId || paperOrId?.id : paperOrId;
  return String(raw || '').split('::att:')[0];
}

function toCanonicalPaper(paper) {
  const canonicalId = getCanonicalPaperId(paper);
  return {
    ...paper,
    id: canonicalId,
    title: paper?.baseTitle || paper?.title,
  };
}

// Until 1.7.2 the first attachment used the paper's key. Its position has
// no provenance unless the paper is itself a standalone Zotero attachment.
function readingBinding(paper, canonical, own) {
  if (paper.id === getCanonicalPaperId(paper)) return { binding: canonical };
  const saved = own && (own.lastPage != null || own.scale != null);
  const standalone = paper.itemType === 'standalonePdf' && paper.key === paper.attachmentKey;
  const position = saved ? own : standalone ? canonical : null;
  const legacy =
    !position && (canonical.lastPage > 1 || (canonical.scale && canonical.scale !== 'page-width'));
  return {
    binding: { ...canonical, lastPage: position?.lastPage || 1, scale: position?.scale || 'page-width' },
    legacyPosition: legacy
      ? { page: canonical.lastPage || 1, scale: canonical.scale || 'page-width' }
      : null,
  };
}
module.exports = { getCanonicalPaperId, toCanonicalPaper, readingBinding };
