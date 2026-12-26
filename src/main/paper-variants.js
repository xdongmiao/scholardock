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

function orderAttachments(attachments) {
  const rank = { orig: 0, default: 1, extra: 1, zh: 2 };
  return attachments
    .map((att, index) => ({ att, index }))
    .sort((a, b) => (rank[a.att.variant] ?? 1) - (rank[b.att.variant] ?? 1) || a.index - b.index)
    .map(({ att }) => att);
}

function getPaperVariants(paper) {
  if (!paper) return [];
  const canonicalId = getCanonicalPaperId(paper);
  const baseTitle = paper.baseTitle || paper.title;
  const attachments = orderAttachments(Array.isArray(paper.attachments) ? paper.attachments : []);
  if (attachments.length < 2) return [{ ...paper, id: canonicalId, canonicalPaperId: canonicalId, baseTitle }];
  return attachments.map((att, index) => ({
    ...paper,
    id: index === 0 ? canonicalId : `${canonicalId}::att:${att.attachmentKey || index}`,
    canonicalPaperId: canonicalId,
    baseTitle,
    title: baseTitle,
    attachmentKey: att.attachmentKey,
    attachmentLabel: att.label || (index === 0 ? '原版' : 'PDF'),
    attachmentVariant: att.variant || 'default',
    pdfPath: att.pdfPath,
    pdfExists: Boolean(att.exists),
    attachments,
  }));
}

module.exports = { getCanonicalPaperId, toCanonicalPaper, getPaperVariants };
