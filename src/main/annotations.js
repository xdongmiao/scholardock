'use strict';

const crypto = require('node:crypto');
const { getCanonicalPaperId } = require('./paper-variants');

const MAX_ANNOTATION_TEXT = 200000;
const MAX_ANNOTATION_TAGS = 64;
const MAX_ANNOTATION_TAG_LENGTH = 128;
const MAX_ANNOTATION_RECTS = 512;
const MAX_ANNOTATION_SEGMENTS = 128;

function annotationText(value, field, max = MAX_ANNOTATION_TEXT) {
  const text = String(value ?? '');
  if (text.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    throw new Error(`批注字段无效: ${field}`);
  }
  return text;
}

function normalizeAnnotationRects(value, field) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_ANNOTATION_RECTS) {
    throw new Error(`批注矩形无效: ${field}`);
  }
  return value.map((rect) => {
    if (!Array.isArray(rect) || rect.length !== 4 || rect.some((n) => !Number.isFinite(Number(n)))) {
      throw new Error(`批注矩形无效: ${field}`);
    }
    return rect.map((n) => Number(n));
  });
}

function normalizeAnnotationSegments(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_ANNOTATION_SEGMENTS) {
    throw new Error('批注跨页分段无效');
  }
  const segments = value
    .map((segment) => {
      if (!segment || !Number.isSafeInteger(Number(segment.page)) || Number(segment.page) < 1) {
        throw new Error('批注跨页页码无效');
      }
      return {
        page: Number(segment.page),
        rects: normalizeAnnotationRects(segment.rects, 'pageSegments'),
      };
    })
    .filter((segment) => segment.rects.length);
  segments.sort((a, b) => a.page - b.page);
  for (let i = 1; i < segments.length; i++) {
    if (segments[i - 1].page === segments[i].page) throw new Error('批注跨页分段重复');
  }
  return segments;
}

function normalizeAnnotationTags(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_ANNOTATION_TAGS) throw new Error('批注标签无效');
  return [
    ...new Set(
      value
        .map((tag) =>
          annotationText(tag, 'tag', MAX_ANNOTATION_TAG_LENGTH)
            .trim()
            .replace(/^#+/, '')
            .replace(/\s+/g, '_')
            .replace(/[^\p{L}\p{N}_-]/gu, '_')
            .replace(/^_+|_+$/g, '')
        )
        .filter(Boolean)
    ),
  ];
}

function normalizeAnnotationRecord(record, previous = {}) {
  const safeRecord = {};
  for (const [key, value] of Object.entries(record || {})) {
    if (!['__proto__', 'prototype', 'constructor', 'allowRestore'].includes(key))
      safeRecord[key] = value;
  }
  const id = String(safeRecord.id || `ann:${crypto.randomUUID()}`);
  if (
    !id.trim() ||
    Object.hasOwn(Object.prototype, id) ||
    id.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(id)
  )
    throw new Error('批注 ID 无效');
  const paperId = annotationText(safeRecord.paperId ?? previous.paperId, 'paperId', 512).trim();
  if (!paperId) throw new Error('批注必须绑定文献');
  const canonicalPaperId = annotationText(
    safeRecord.canonicalPaperId || getCanonicalPaperId(paperId),
    'canonicalPaperId',
    512
  ).trim();
  const page = safeRecord.page == null ? Number(previous.page) || 1 : Number(safeRecord.page);
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('批注页码无效');
  const rects = normalizeAnnotationRects(safeRecord.rects ?? previous.rects, 'rects');
  const nextPageRects = normalizeAnnotationRects(
    safeRecord.nextPageRects ?? previous.nextPageRects,
    'nextPageRects'
  );
  const pageSegments = normalizeAnnotationSegments(safeRecord.pageSegments ?? previous.pageSegments);
  const candidate = String(safeRecord.color ?? previous.color ?? '');
  const color = /^#[0-9a-f]{6}$/i.test(candidate)
    ? candidate.toLowerCase()
    : previous.color && /^#[0-9a-f]{6}$/i.test(previous.color)
      ? previous.color
      : '#ffd400';
  const tags =
    safeRecord.tags === undefined
      ? normalizeAnnotationTags(previous.tags)
      : normalizeAnnotationTags(safeRecord.tags);
  return {
    ...previous,
    ...safeRecord,
    id,
    paperId,
    canonicalPaperId,
    page,
    rects,
    nextPageRects,
    pageSegments,
    tags,
    color,
    paperTitle: annotationText(safeRecord.paperTitle ?? previous.paperTitle, 'paperTitle', 2000),
    text: annotationText(safeRecord.text ?? previous.text, 'text'),
    comment: annotationText(safeRecord.comment ?? previous.comment, 'comment'),
    contextSnippet: annotationText(
      safeRecord.contextSnippet ?? previous.contextSnippet,
      'contextSnippet'
    ),
    attachmentKey:
      safeRecord.attachmentKey == null
        ? previous.attachmentKey || null
        : annotationText(safeRecord.attachmentKey, 'attachmentKey', 256),
    attachmentLabel:
      safeRecord.attachmentLabel == null
        ? previous.attachmentLabel || ''
        : annotationText(safeRecord.attachmentLabel, 'attachmentLabel', 256),
    attachmentVariant:
      safeRecord.attachmentVariant == null
        ? previous.attachmentVariant || ''
        : annotationText(safeRecord.attachmentVariant, 'attachmentVariant', 64),
  };
}

function upsert(store, record) {
  const now = new Date().toISOString();
  const id = String(record.id || `ann:${crypto.randomUUID()}`);
  const previous = Object.hasOwn(store.items, id) ? store.items[id] : {};
  const saved = {
    ...normalizeAnnotationRecord({ ...record, id }, previous),
    createdAt: previous.createdAt || record.createdAt || now,
    updatedAt: now,
  };
  const items = { ...store.items, [id]: saved };
  const tombstones = { ...store.tombstones };
  for (const key of aliases(saved)) {
    if (tombstones[key] && record.allowRestore !== true) {
      throw new Error('已删除的 Zotero 批注拒绝迟到更新');
    }
    delete tombstones[key];
    if (key !== id) delete items[key];
  }
  return { next: { ...store, items, tombstones }, saved };
}

function aliases(record) {
  const { id, legacyId } = record;
  return id.startsWith('zotero-ann:') &&
    typeof legacyId === 'string' &&
    legacyId.startsWith('zotero-ann:') &&
    legacyId !== id
    ? [id, legacyId]
    : [id];
}

function remove(store, rawId) {
  const id = String(rawId || '').trim();
  if (!id || id.length > 256 || /[\u0000-\u001f\u007f]/.test(id)) throw new Error('批注 ID 无效');
  const items = { ...store.items };
  const tombstones = { ...store.tombstones };
  for (const key of aliases({ id, legacyId: items[id]?.legacyId })) {
    delete items[key];
    if (key.startsWith('zotero-ann:')) tombstones[key] = true;
  }
  return { ...store, items, tombstones };
}

// Zotero owns document identity and geometry. Local edits own the user's commentary.
const SOURCE_FIELDS = [
  'id',
  'legacyId',
  'canonicalPaperId',
  'paperId',
  'paperTitle',
  'attachmentKey',
  'attachmentLabel',
  'attachmentVariant',
  'page',
  'rects',
  'nextPageRects',
  'pageSegments',
  'type',
  'text',
  'createdAt',
];

function mergeRecord(source, local) {
  if (!local) return { ...source };
  const result = { ...source, ...local };
  if (source.source !== 'zotero') return result;
  for (const key of SOURCE_FIELDS) {
    if (source[key] !== undefined) result[key] = source[key];
  }
  const left = Date.parse(local.updatedAt);
  const right = Date.parse(source.updatedAt);
  if (Number.isFinite(left) && Number.isFinite(right)) {
    result.updatedAt = left >= right ? local.updatedAt : source.updatedAt;
  } else if (String(source.updatedAt || '') > String(local.updatedAt || '')) {
    result.updatedAt = source.updatedAt;
  }
  return result;
}

function merge(store, sources = []) {
  const { items, tombstones } = store;
  const byAlias = new Map();
  const local = Object.entries(items);
  for (const [key, entry] of local) {
    byAlias.set(key, entry);
    if (entry.id) byAlias.set(entry.id, entry);
    if (entry.legacyId && !byAlias.has(entry.legacyId)) byAlias.set(entry.legacyId, entry);
  }
  const consumed = new Set();
  const result = new Map();
  for (const source of sources || []) {
    const ids = aliases(source);
    const entry = byAlias.get(source.id) || byAlias.get(source.legacyId);
    for (const id of ids) consumed.add(id);
    if (entry) consumed.add(entry.id);
    if (ids.some((id) => tombstones[id]) || (entry && tombstones[entry.id])) continue;
    result.set(source.id, mergeRecord(source, entry));
  }
  for (const [id, entry] of local) {
    if (
      tombstones[id] ||
      consumed.has(id) ||
      consumed.has(entry.id) ||
      (entry.legacyId && (consumed.has(entry.legacyId) || tombstones[entry.legacyId]))
    )
      continue;
    result.set(id, { rects: [], nextPageRects: [], page: 1, ...entry });
  }
  return [...result.values()];
}

module.exports = { upsert, remove, merge };
