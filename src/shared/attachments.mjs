// A paper owns notes and conversations. An attachment owns pages, even at index zero.
/** @param {string} paperId @param {string} key */
export function attachmentId(paperId, key) {
  if (!key) throw new Error('PDF 附件缺少标识');
  return paperId + '::att:' + key;
}

/** @param {import('../../types/bridge.js').Paper} paper @param {import('../../types/bridge.js').Attachment} attachment */
export function annotationTarget(paper, attachment) {
  return {
    canonicalPaperId: paper.id,
    paperId: attachmentId(paper.id, attachment.attachmentKey),
    paperTitle: paper.title,
    attachmentKey: attachment.attachmentKey,
    attachmentLabel: attachment.label,
    attachmentVariant: attachment.variant,
  };
}

/** @param {number} page @param {string|null} [key] */
export function pageLink(page, key) {
  const suffix = key ? '&att=' + encodeURIComponent(key) : '';
  return '[P.' + page + '](#page=' + page + suffix + ')';
}

/** @param {string} href */
export function parsePageLink(href) {
  const match = /^#page=(\d+)(?:&att=([^&#\s]+))?$/i.exec(href);
  if (!match || !Number.isSafeInteger(+match[1]) || +match[1] < 1) return null;
  try {
    return { page: +match[1], key: match[2] ? decodeURIComponent(match[2]) : null };
  } catch {
    return null;
  }
}
