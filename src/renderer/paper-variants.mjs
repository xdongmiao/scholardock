export function getCanonicalPaperId(paperOrId) {
  const raw = typeof paperOrId === 'object' ? paperOrId?.canonicalPaperId || paperOrId?.id : paperOrId;
  return String(raw || '').split('::att:')[0];
}

function orderAttachments(attachments) {
  const rank = { orig: 0, default: 1, extra: 1, zh: 2 };
  return attachments
    .map((att, index) => ({ att, index }))
    .sort((a, b) => (rank[a.att.variant] ?? 1) - (rank[b.att.variant] ?? 1) || a.index - b.index)
    .map(({ att }) => att);
}

export function getPaperVariants(paper) {
  if (!paper) return [];
  const canonicalId = getCanonicalPaperId(paper);
  const baseTitle = paper.baseTitle || paper.title;
  const attachments = orderAttachments(Array.isArray(paper.attachments) ? paper.attachments : []);
  if (attachments.length === 0)
    return [{ ...paper, id: canonicalId, canonicalPaperId: canonicalId, baseTitle }];
  return attachments.map((att, index) => ({
    ...paper,
    id: index === 0 ? canonicalId : `${canonicalId}::att:${att.attachmentKey || index}`,
    canonicalPaperId: canonicalId,
    baseTitle,
    title: baseTitle,
    attachmentKey: att.attachmentKey,
    attachmentLabel: att.label || (index === 0 ? '原版' : 'PDF'),
    attachmentVariant: att.variant || 'default',
    pdfPath: att.pdfPath ?? (attachments.length === 1 ? paper.pdfPath : null),
    pdfExists: Boolean(att.exists ?? (attachments.length === 1 && paper.pdfExists)),
    attachments,
  }));
}

export function resolvePaperVariant(paper) {
  if (!paper || paper.attachmentKey) return paper;
  const variants = getPaperVariants(paper);
  if (variants.length <= 1) return variants[0] || paper;
  if (String(paper.id || '').includes('::att:')) {
    return variants.find((v) => v.id === paper.id) || variants[0] || paper;
  }
  return variants.find((v) => v.pdfExists) || variants[0] || paper;
}

// An attachment key is unique within the canonical paper, not across libraries.
// Never redirect an orphaned annotation to a replacement PDF sharing its tab id.
export function indexPaperVariants(papers) {
  const byId = new Map();
  const byAttachment = new Map();
  for (const paper of papers) {
    for (const variant of getPaperVariants(paper)) {
      byId.set(variant.id, variant);
      if (!variant.attachmentKey) continue;
      const id = variant.canonicalPaperId;
      if (!byAttachment.has(id)) byAttachment.set(id, new Map());
      byAttachment.get(id).set(variant.attachmentKey, variant);
    }
  }
  function resolveAnnotationPaper(ann) {
    if (!ann.attachmentKey) return byId.get(ann.paperId) || null;
    const id = getCanonicalPaperId(ann.canonicalPaperId || ann.paperId);
    return byAttachment.get(id)?.get(ann.attachmentKey) || null;
  }
  return { byId, resolveAnnotationPaper };
}
