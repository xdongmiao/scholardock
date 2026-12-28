import { attachmentId } from '../shared/attachments.mjs';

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
    return [
      {
        ...paper,
        id: paper.attachmentKey ? attachmentId(canonicalId, paper.attachmentKey) : canonicalId,
        canonicalPaperId: canonicalId,
        baseTitle,
      },
    ];
  return attachments.map((att, index) => ({
    ...paper,
    id: attachmentId(canonicalId, att.attachmentKey || att.id || att.pdfPath),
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
  if (!paper) return null;
  if (paper.attachmentKey) {
    const canonicalPaperId = getCanonicalPaperId(paper);
    return { ...paper, canonicalPaperId, id: attachmentId(canonicalPaperId, paper.attachmentKey) };
  }
  const variants = getPaperVariants(paper);
  if (String(paper.id || '').includes('::att:')) {
    return variants.find((v) => v.id === paper.id) || null;
  }
  return variants.find((v) => v.pdfExists) || variants[0] || paper;
}

// An attachment key is unique within the canonical paper, not across libraries.
// Never redirect an orphaned annotation to a replacement PDF sharing its tab id.
export function indexPaperVariants(papers) {
  const byId = new Map();
  const legacy = new Map();
  for (const paper of papers) {
    const variants = getPaperVariants(paper);
    for (const variant of variants) byId.set(variant.id, variant);
    legacy.set(getCanonicalPaperId(paper), variants);
  }
  function resolveAnnotationPaper(ann) {
    const id = getCanonicalPaperId(ann.canonicalPaperId || ann.paperId);
    if (ann.attachmentKey) return byId.get(attachmentId(id, ann.attachmentKey)) || null;
    if (ann.paperId !== id || byId.has(id)) return byId.get(ann.paperId) || null;
    // Pre-key annotations may still carry an unambiguous variant label.
    const candidates = (legacy.get(id) || []).filter(
      (v) => !ann.attachmentVariant || v.attachmentVariant === ann.attachmentVariant
    );
    return candidates.length === 1 ? candidates[0] : null;
  }
  return { byId, resolveAnnotationPaper };
}
