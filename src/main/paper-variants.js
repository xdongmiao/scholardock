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

module.exports = { getCanonicalPaperId, toCanonicalPaper };
