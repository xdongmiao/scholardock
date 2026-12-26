import { getCanonicalPaperId, getPaperVariants } from './paper-variants.mjs';

export const ANNOTATION_COLORS = [
  { color: '#ffd400', key: 'yellow', label: '\u8def\u6807', desc: '\u5e38\u89c4\u91cd\u70b9 / \u4f34\u8bfb\u8def\u6807' },
  { color: '#5fb236', key: 'green', label: '\u77e5\u8bc6', desc: '\u6838\u5fc3\u65b9\u6cd5 / \u72ec\u7acb\u77e5\u8bc6' },
  { color: '#2ea8e5', key: 'blue', label: '\u6570\u636e', desc: '\u5173\u952e\u6570\u636e / \u5b9e\u9a8c\u6307\u6807' },
  { color: '#ff6666', key: 'red', label: '\u5b58\u7591', desc: '\u5b58\u7591\u5c40\u9650 / \u6539\u8fdb\u7075\u611f' },
];

function rgba(hex, alpha = 0.36) {
  const value = String(hex || '#ffd400').replace('#', '');
  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  const rr = Number.isFinite(r) ? r : 255;
  const gg = Number.isFinite(g) ? g : 212;
  const bb = Number.isFinite(b) ? b : 0;
  return `rgba(${rr}, ${gg}, ${bb}, ${alpha})`;
}

export function normalizePageSegments(annotation) {
  const raw = Array.isArray(annotation?.pageSegments) && annotation.pageSegments.length
    ? annotation.pageSegments
    : [
        { page: Number(annotation?.page) || 1, rects: annotation?.rects || [] },
        ...(Array.isArray(annotation?.nextPageRects) && annotation.nextPageRects.length
          ? [{ page: (Number(annotation?.page) || 1) + 1, rects: annotation.nextPageRects }]
          : []),
      ];
  const byPage = new Map();
  for (const segment of raw) {
    const page = Number(segment?.page);
    const rects = Array.isArray(segment?.rects) ? segment.rects : [];
    if (!Number.isSafeInteger(page) || page < 1 || !rects.length) continue;
    byPage.set(page, { page, rects });
  }
  return [...byPage.values()].sort((a, b) => a.page - b.page);
}

function escapeMarkdownPlainText(value) {
  return String(value || '')
    .replace(/[\\`*_[\]<>!~]/g, '\\$&')
    .replace(/^(\s*)(#{1,6}\s|>\s?|[-+*]\s|\d+\.\s)/gm, '$1\\$2');
}

function normalizeMarkdownTag(value) {
  return String(value || '')
    .trim()
    .replace(/^#+/, '')
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

export function createAnnotationsController({ state, el, api, notes, showToast, scrollToPage, selectAndOpenPaper }) {
  let activeAnnotation = null;
  let activeFilterKey = 'all';
  let activeSearchQuery = '';
  let lastTrackedPaperId = null;
  let pendingCommentDraft = null;
  let commentSaveTimer = null;
  const editSeqById = new Map();
  const deletedAnnotationIds = new Set();

  function recordMutation(operation, annotationId, record = null) {
    state.annotationMutationSeq = (state.annotationMutationSeq || 0) + 1;
    state.annotationMutationLog = state.annotationMutationLog || [];
    state.annotationMutationLog.push({
      seq: state.annotationMutationSeq,
      operation,
      annotationId,
      record: record ? { ...record } : null,
    });
    if (state.annotationMutationLog.length > 256) state.annotationMutationLog.splice(0, 64);
    return state.annotationMutationSeq;
  }

  function forPaper(paper = state.activePaper) {
    if (!paper) return [];
    const canonical = getCanonicalPaperId(paper);
    return (state.annotations || [])
      .filter((ann) => ann.canonicalPaperId === canonical || ann.paperId === paper.id)
      .sort((a, b) => (Number(a.page) || 1) - (Number(b.page) || 1));
  }

  function forActiveVariant(paper = state.activePaper) {
    if (!paper) return [];
    const canonicalPaperId = getCanonicalPaperId(paper);
    return (state.annotations || []).filter((ann) => {
      if (ann.attachmentKey && paper.attachmentKey) {
        return getCanonicalPaperId(ann.canonicalPaperId || ann.paperId) === canonicalPaperId &&
          ann.attachmentKey === paper.attachmentKey;
      }
      return ann.paperId === paper.id;
    });
  }

  function updateCount() {
    const count = forPaper().length;
    if (el.navAnnCount) el.navAnnCount.textContent = String(count);
  }

  function renderAll() {
    if (state.activePaper?.id !== lastTrackedPaperId) {
      lastTrackedPaperId = state.activePaper?.id || null;
      if (activeAnnotation && activeAnnotation.paperId !== lastTrackedPaperId) {
        closePopover();
      }
    }
    const tab = state.currentRenderState;
    if (!tab?.pdfViewer) {
      updateCount();
      return;
    }
    const annotations = forActiveVariant();
    for (const pageView of tab.pdfViewer._pages || []) {
      if (!pageView?.div || !pageView?.viewport) continue;
      const page = pageView.id;
      let layer = pageView.div.querySelector('.sd-annotation-layer');
      if (!layer) {
        layer = document.createElement('div');
        layer.className = 'sd-annotation-layer';
        pageView.div.appendChild(layer);
      }
      layer.replaceChildren();
      const pageAnnotations = annotations.flatMap((ann) =>
        normalizePageSegments(ann)
          .filter((segment) => segment.page === page)
          .map((segment) => ({ ann, rects: segment.rects, isLastSegment: segment.page === normalizePageSegments(ann).at(-1)?.page }))
      );
      for (const { ann, rects, isLastSegment } of pageAnnotations) {
        const usableRects = Array.isArray(rects) ? rects : [];
        usableRects.forEach((pdfRect, index) => {
          if (!Array.isArray(pdfRect) || pdfRect.length < 4) return;
          const viewportRect = pageView.viewport.convertToViewportRectangle(pdfRect);
          const left = Math.min(viewportRect[0], viewportRect[2]);
          const top = Math.min(viewportRect[1], viewportRect[3]);
          const width = Math.abs(viewportRect[2] - viewportRect[0]);
          const height = Math.abs(viewportRect[3] - viewportRect[1]);
          if (width < 1 || height < 1) return;
          const rect = document.createElement('div');
          rect.className = 'sd-highlight-rect';
          rect.dataset.annId = ann.id;
          rect.style.left = `${left}px`;
          rect.style.top = `${top}px`;
          rect.style.width = `${width}px`;
          rect.style.height = `${height}px`;
          rect.style.backgroundColor = rgba(ann.color);
          rect.style.borderBottomColor = ann.comment || ann.promoted ? (ann.color || '#ffd400') : 'transparent';
          rect.title = ann.comment
            ? `\ud83d\udcac ${ann.comment}`
            : '\u70b9\u51fb\u6dfb\u52a0\u8bc4\u8bba\u3001\u6807\u7b7e\u6216\u63d0\u70bc\u77e5\u8bc6\u5361';
          if (isLastSegment && index === usableRects.length - 1 && (ann.comment || ann.promoted)) {
            const badge = document.createElement('span');
            badge.className = 'sd-highlight-badge';
            badge.textContent = ann.promoted ? '\u2b50' : '\ud83d\udcac';
            rect.appendChild(badge);
          }
          rect.addEventListener('click', (event) => {
            event.stopPropagation();
            openPopover(ann, rect);
          });
          layer.appendChild(rect);
        });
      }
    }
    updateCount();
  }

  function syncPopoverSwatchesAndStar(annotation) {
    if (!el.annotationPopover || !annotation) return;
    const swatches = el.annotationPopover.querySelector('.ann-color-swatches');
    if (swatches) {
      if (!swatches.childElementCount) {
        for (const item of ANNOTATION_COLORS) {
          const dot = document.createElement('button');
          dot.type = 'button';
          dot.className = 'ann-color-dot';
          dot.dataset.color = item.color;
          dot.title = `${item.label}\uff1a${item.desc}`;
          dot.style.backgroundColor = item.color;
          dot.addEventListener('click', () => {
            if (!activeAnnotation) return;
            const target = { ...activeAnnotation };
            void flushPendingCommentSave().then(() => saveAnnotation({ color: item.color }, target)).then((saved) => {
              if (saved) syncPopoverSwatchesAndStar(saved);
              renderPanel();
            });
          });
          swatches.appendChild(dot);
        }
      }
      for (const dot of swatches.querySelectorAll('.ann-color-dot')) {
        dot.classList.toggle(
          'active',
          String(dot.dataset.color || '').toLowerCase() === String(annotation.color || '#ffd400').toLowerCase()
        );
      }
    }
    if (el.btnAnnStar) {
      el.btnAnnStar.classList.toggle('active', Boolean(annotation.promoted));
      el.btnAnnStar.textContent = annotation.promoted ? '\u2b50 \u5df2\u6807\u77e5\u8bc6' : '\u2606 \u6838\u5fc3\u77e5\u8bc6';
    }
  }

  async function openPopover(annotation, anchor) {
    if (activeAnnotation && activeAnnotation.id !== annotation?.id) await flushPendingCommentSave();
    activeAnnotation = annotation;
    if (!el.annotationPopover || !annotation) return;
    el.annotationPopover.classList.remove('hidden');
    const variantSuffix = annotation.attachmentLabel ? ` \u00b7 ${annotation.attachmentLabel}` : '';
    el.annPopoverPage.textContent = `\u9875 ${annotation.page}${variantSuffix}`;
    syncPopoverSwatchesAndStar(annotation);
    el.annCommentInput.value = annotation.comment || '';
    renderTags(annotation.tags || []);

    const rect =
      anchor && typeof anchor.getBoundingClientRect === 'function'
        ? anchor.getBoundingClientRect()
        : { left: 160, top: 120, bottom: 140, width: 80 };
    const popRect = el.annotationPopover.getBoundingClientRect();
    const popW = popRect.width || 348;
    const popH = popRect.height || 210;
    const left = Math.max(10, Math.min(window.innerWidth - popW - 12, rect.left));
    let top = rect.bottom + 8;
    if (top + popH > window.innerHeight - 12) {
      top = Math.max(50, rect.top - popH - 8);
    } else {
      top = Math.max(50, top);
    }
    el.annotationPopover.style.left = `${Math.round(left)}px`;
    el.annotationPopover.style.top = `${Math.round(top)}px`;
  }

  async function closePopover() {
    await flushPendingCommentSave();
    activeAnnotation = null;
    el.annotationPopover?.classList.add('hidden');
  }

  function renderTags(tags) {
    if (!el.annTagsList) return;
    el.annTagsList.replaceChildren();
    for (const tag of tags) {
      const chip = document.createElement('span');
      chip.className = 'ann-tag-chip';
      const txt = document.createElement('span');
      txt.textContent = `#${tag}`;
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'ann-tag-remove';
      rm.textContent = '\u00d7';
      rm.title = '\u79fb\u9664\u6807\u7b7e';
      rm.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (!activeAnnotation) return;
        const nextTags = (activeAnnotation.tags || []).filter((t) => t !== tag);
          const target = { ...activeAnnotation };
          void flushPendingCommentSave().then(() => saveAnnotation({ tags: nextTags }, target)).then((saved) => {
          if (saved) renderTags(saved.tags || []);
          renderPanel();
        });
      });
      chip.append(txt, rm);
      el.annTagsList.appendChild(chip);
    }
  }

  async function saveAnnotation(patch, targetOverride = activeAnnotation) {
    const targetId = targetOverride?.id;
    if (!targetId || deletedAnnotationIds.has(targetId)) return null;
    const current = (state.annotations || []).find((ann) => ann.id === targetId) || targetOverride;
    const snapshot = { ...current, ...patch, id: targetId };
    const seq = (editSeqById.get(targetId) || 0) + 1;
    editSeqById.set(targetId, seq);
    const mutationSeq = recordMutation('upsert', targetId, snapshot);
    let saved;
    try {
      saved = await api.upsertAnnotation(snapshot);
    } catch (error) {
      if (state.annotationMutationLog) state.annotationMutationLog = state.annotationMutationLog.filter((item) => item.seq !== mutationSeq);
      throw error;
    }
    if (!saved || deletedAnnotationIds.has(saved.id)) return null;
    if (editSeqById.get(saved.id) !== seq) return saved;
    state.annotations = (state.annotations || []).map((ann) => (ann.id === saved.id ? saved : ann));
    if (!state.annotations.some((ann) => ann.id === saved.id)) state.annotations.push(saved);
    if (activeAnnotation?.id === saved.id) {
      activeAnnotation = saved;
      syncPopoverSwatchesAndStar(saved);
    }
    renderAll();
    if (state.viewMode === 'workspace') window.__scholarDockRenderPaperList?.();
    return saved;
  }

  async function flushPendingCommentSave() {
    if (commentSaveTimer) {
      clearTimeout(commentSaveTimer);
      commentSaveTimer = null;
    }
    const draft = pendingCommentDraft;
    pendingCommentDraft = null;
    if (!draft) return null;
    return saveAnnotation({ comment: draft.comment }, draft.snapshot);
  }

  function buildRects(range, slot, pageView) {
    const slotRect = slot.getBoundingClientRect();
    const result = [];
    for (const client of range.getClientRects()) {
      if (client.width < 2 || client.height < 2) continue;
      const left = Math.max(slotRect.left, client.left);
      const right = Math.min(slotRect.right, client.right);
      const top = Math.max(slotRect.top, client.top);
      const bottom = Math.min(slotRect.bottom, client.bottom);
      if (right - left < 2 || bottom - top < 2) continue;
      const p1 = pageView.viewport.convertToPdfPoint(left - slotRect.left, bottom - slotRect.top);
      const p2 = pageView.viewport.convertToPdfPoint(right - slotRect.left, top - slotRect.top);
      result.push([
        Math.round(Math.min(p1[0], p2[0]) * 1000) / 1000,
        Math.round(Math.min(p1[1], p2[1]) * 1000) / 1000,
        Math.round(Math.max(p1[0], p2[0]) * 1000) / 1000,
        Math.round(Math.max(p1[1], p2[1]) * 1000) / 1000,
      ]);
    }
    return result;
  }

  async function createFromSelection(color = '#ffd400', { openEditor = false } = {}) {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !state.activePaper) return null;
    const range = selection.getRangeAt(0);
    const anchorEl = selection.anchorNode?.nodeType === 1 ? selection.anchorNode : selection.anchorNode?.parentElement;
    const focusEl = selection.focusNode?.nodeType === 1 ? selection.focusNode : selection.focusNode?.parentElement;
    const slot = anchorEl?.closest?.('.pdf-page-slot') || focusEl?.closest?.('.pdf-page-slot');
    if (!slot) return null;
    const text = selection.toString().replace(/\s+\n/g, '\n').trim();
    if (!text) return null;
    const viewerEl = state.currentRenderState?.viewerEl;
    if (!viewerEl) return null;
    const rangeRect = range.getBoundingClientRect();
    const pageSegments = [];
    let contextParts = [];
    for (const candidate of viewerEl.querySelectorAll('.pdf-page-slot')) {
      const candidateRect = candidate.getBoundingClientRect();
      const intersects = candidateRect.bottom >= rangeRect.top && candidateRect.top <= rangeRect.bottom &&
        candidateRect.right >= rangeRect.left && candidateRect.left <= rangeRect.right;
      if (!intersects) continue;
      const candidatePage = Number(candidate.dataset.page);
      const candidateView = state.currentRenderState?.pdfViewer?.getPageView(candidatePage - 1);
      if (!candidateView?.viewport) continue;
      const candidateRects = buildRects(range, candidate, candidateView);
      if (!candidateRects.length) continue;
      pageSegments.push({ page: candidatePage, rects: candidateRects });
      const candidateText = (candidate.querySelector('.textLayer')?.textContent || '').replace(/\s+/g, ' ').trim();
      if (candidateText) contextParts.push(candidateText);
    }
    pageSegments.sort((a, b) => a.page - b.page);
    if (!pageSegments.length) return null;
    const page = pageSegments[0].page;
    const rects = pageSegments[0].rects;
    const nextPageRects = pageSegments.find((segment) => segment.page === page + 1)?.rects || [];
    const pageText = contextParts.join(' ');
    const hitIdx = pageText.indexOf(text.slice(0, 32));
    const contextSnippet =
      hitIdx >= 0
        ? pageText.slice(Math.max(0, hitIdx - 140), Math.min(pageText.length, hitIdx + text.length + 180))
        : pageText.slice(0, 420);

    const record = await api.upsertAnnotation({
      paperId: state.activePaper.id,
      canonicalPaperId: getCanonicalPaperId(state.activePaper),
      paperTitle: state.activePaper.title,
      page,
      rects,
      nextPageRects,
      pageSegments,
      text,
      contextSnippet,
      comment: '',
      tags: [],
      color,
      promoted: false,
      attachmentKey: state.activePaper.attachmentKey || null,
      attachmentLabel: state.activePaper.attachmentLabel,
      attachmentVariant: state.activePaper.attachmentVariant,
    });
    state.annotations = [...(state.annotations || []).filter((ann) => ann.id !== record.id), record];
    renderAll();
    if (state.readerNavView === 'annotations') renderPanel();
    const targetNode =
      slot.querySelector(`.sd-highlight-rect[data-ann-id="${CSS.escape(record.id)}"]`) || slot;
    if (openEditor) {
      openPopover(record, targetNode);
      el.annCommentInput?.focus();
    } else {
      const colorInfo = ANNOTATION_COLORS.find((c) => c.color.toLowerCase() === String(color).toLowerCase());
      showToast(`\ud83d\udd8d \u5df2\u9ad8\u4eae\uff08${colorInfo?.label || '\u91cd\u70b9'}\uff09\u00b7 \u70b9\u51fb\u9ad8\u4eae\u53ef\u968f\u65f6\u6dfb\u52a0\u8bc4\u8bba`, 2100);
    }
    return record;
  }

  async function promoteToNote() {
    if (!activeAnnotation || !state.activePaper) return;
    const target = { ...activeAnnotation };
    await flushPendingCommentSave();
    const ann = await saveAnnotation({ promoted: true }, target);
    if (!ann) return;
    const color = ANNOTATION_COLORS.find(
      (item) => item.color.toLowerCase() === String(ann.color || '').toLowerCase()
    );
    const variantBadge = ann.attachmentLabel ? ` \u00b7 ${escapeMarkdownPlainText(ann.attachmentLabel)}` : '';
    const quoted = escapeMarkdownPlainText(ann.text || '')
      .trim()
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join('\n');
    const lines = [
      `#### \u2b50 ${color?.label || '\u6279\u6ce8'}\u77e5\u8bc6\u70b9 ([P.${ann.page}](#page=${ann.page})${variantBadge})`,
    ];
    if (quoted) lines.push(quoted);
    if (ann.comment && ann.comment.trim()) lines.push('', escapeMarkdownPlainText(ann.comment.trim()));
    if (Array.isArray(ann.tags) && ann.tags.length) {
      const safeTags = ann.tags.map(normalizeMarkdownTag).filter(Boolean);
      if (safeTags.length) lines.push('', safeTags.map((t) => `#${t}`).join(' '));
    }
    const block = lines.join('\n') + '\n';
    try {
      const ok = await notes.appendToCurrent(state.activePaper, state.paperOpenSeq, (options) =>
        api.appendNote(state.activePaper, block, options)
      );
      if (ok) {
        renderPanel();
        showToast('\ud83d\udccc \u5df2\u5c06\u6b64\u6761\u6279\u6ce8\u6c89\u6dc0\u5230\u5e95\u90e8 Markdown \u7b14\u8bb0\u5e76\u6807\u4e3a\u6838\u5fc3\u77e5\u8bc6');
      }
    } catch (err) {
      showToast(`\u5199\u5165\u7b14\u8bb0\u5931\u8d25: ${err.message || err}`);
    }
  }

  async function sendToAi(mode) {
    if (!activeAnnotation) return;
    try {
      const target = { ...activeAnnotation };
      await flushPendingCommentSave();
      const saved = await saveAnnotation({
        promoted: mode === 'knowledge-card' ? true : Boolean(target.promoted),
      }, target);
      if (mode === 'knowledge-card') renderPanel();
      const res = await api.sendAnnotationToAi({
        ...(saved || activeAnnotation),
        mode,
        expectedProvider: state.aiState.provider,
        paperId: state.activePaper?.id || activeAnnotation.paperId,
      });
      if (res && res.confirmed) {
        showToast(
          mode === 'knowledge-card'
            ? '\u2728 \u5df2\u5c06\u9ad8\u4eae\u3001\u4e0a\u4e0b\u6587\u4e0e\u6279\u6ce8\u53d1\u5f80\u53f3\u4fa7 AI \u63d0\u70bc\u72ec\u7acb\u77e5\u8bc6\u5361\uff0c\u6309\u56de\u8f66\u5373\u53ef\u751f\u6210'
            : '\ud83d\udcac \u5df2\u5c06\u9ad8\u4eae\u4e0e\u6279\u6ce8\u586b\u5165\u53f3\u4fa7 AI \u8f93\u5165\u6846\uff0c\u6309\u56de\u8f66\u5373\u53ef\u63d0\u95ee'
        );
      } else {
        showToast('\ud83d\udcac \u5df2\u5c1d\u8bd5\u5411\u53f3\u4fa7 AI \u8f93\u5165\u6846\u7c98\u8d34\u6279\u6ce8\u5185\u5bb9');
      }
    } catch (err) {
      showToast(`\u53d1\u9001\u6279\u6ce8\u5230 AI \u5931\u8d25: ${err.message || err}`);
    }
  }

  function matchesActiveFilters(ann) {
    if (!ann) return false;
    if (activeFilterKey === 'star' && !ann.promoted) return false;
    if (activeFilterKey.startsWith('#') && String(ann.color || '').toLowerCase() !== activeFilterKey.toLowerCase()) {
      return false;
    }
    if (activeSearchQuery) {
      const hay = [ann.comment, ann.text, ann.attachmentLabel, ...(ann.tags || []).map((t) => '#' + t)]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(activeSearchQuery)) return false;
    }
    return true;
  }

  function applyCardVisibility() {
    if (!el.readerAnnotationsPanel) return;
    const byId = new Map((state.annotations || []).map((a) => [a.id, a]));
    let visibleCount = 0;
    for (const card of el.readerAnnotationsPanel.querySelectorAll('.annotation-card')) {
      const vis = matchesActiveFilters(byId.get(card.dataset.annId));
      card.classList.toggle('hidden', !vis);
      if (vis) visibleCount++;
    }
    const emptyEl = el.readerAnnotationsPanel.querySelector('.annotation-panel-empty');
    if (emptyEl) {
      emptyEl.classList.toggle('hidden', visibleCount > 0);
    }
  }

  function filterPanel(query = '') {
    activeSearchQuery = String(query || '').trim().toLowerCase();
    applyCardVisibility();
  }

  function renderPanel() {
    if (!el.readerAnnotationsPanel) return;
    activeSearchQuery = String(el.outlineSearchInput?.value || '').trim().toLowerCase();
    el.readerAnnotationsPanel.replaceChildren();

    const filterBar = document.createElement('div');
    filterBar.className = 'annotation-filter-bar';
    const filters = [
      { key: 'all', label: '\u5168\u90e8' },
      { key: 'star', label: '\u2b50\u77e5\u8bc6' },
      ...ANNOTATION_COLORS.map((item) => ({ key: item.color, label: item.label, color: item.color })),
    ];
    for (const filter of filters) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'annotation-filter-btn' + (activeFilterKey === filter.key ? ' active' : '');
      if (filter.color) {
        button.style.borderLeft = `3px solid ${filter.color}`;
      }
      button.textContent = filter.label;
      button.addEventListener('click', () => {
        activeFilterKey = filter.key;
        for (const b of filterBar.querySelectorAll('.annotation-filter-btn')) {
          b.classList.toggle('active', b === button);
        }
        applyCardVisibility();
      });
      filterBar.appendChild(button);
    }
    el.readerAnnotationsPanel.appendChild(filterBar);

    const list = forPaper();
    const allVariants = [
      ...((state.localLibrary && state.localLibrary.items) || []),
      ...((state.zoteroLibrary && state.zoteroLibrary.items) || []),
    ].flatMap((item) => getPaperVariants(item));
    const resolveAnnotationPaper = (ann) => {
      if (ann.attachmentKey) {
        return allVariants.find((v) => getCanonicalPaperId(v) === ann.canonicalPaperId && v.attachmentKey === ann.attachmentKey) || null;
      }
      if (String(ann.paperId || '').includes('::att:')) return allVariants.find((v) => v.id === ann.paperId) || null;
      return allVariants.find((v) => v.id === ann.paperId && !String(v.id).includes('::att:')) || null;
    };
    for (const ann of list) {
      const card = document.createElement('div');
      card.className = 'annotation-card';
      card.dataset.annId = ann.id;
      card.style.borderLeft = `3px solid ${ann.color || '#ffd400'}`;
      card.tabIndex = 0;
      card.setAttribute('role', 'button');
      const targetPaper = resolveAnnotationPaper(ann);
      const missing = !targetPaper || !targetPaper.pdfExists;

      const head = document.createElement('span');
      head.className = 'annotation-card-head';
      const pageBold = document.createElement('b');
      pageBold.textContent = `${ann.promoted ? '\u2b50' : '\ud83d\udd8d'} P.${ann.page}`;
      const variantSpan = document.createElement('span');
      variantSpan.textContent = (ann.attachmentLabel || '') + (missing ? ' · 源附件缺失' : '');
      head.append(pageBold, variantSpan);

      const mainText = document.createElement('strong');
      mainText.textContent = ann.comment || ann.text || '\u6279\u6ce8';

      card.append(head, mainText);
      if (ann.comment && ann.text) {
        const subQuote = document.createElement('small');
        subQuote.textContent = ann.text;
        card.appendChild(subQuote);
      }
      if (Array.isArray(ann.tags) && ann.tags.length) {
        const tagLine = document.createElement('small');
        tagLine.style.color = '#93c5fd';
        tagLine.textContent = ann.tags.map((t) => '#' + t).join(' ');
        card.appendChild(tagLine);
      }

      const activateCard = async () => {
        if (missing) {
          showToast('源附件缺失，已阻止跳转到错误的 PDF');
          return;
        }
        const paperToOpen = state.openPaperTabs?.find((tab) => tab.paper.id === targetPaper?.id)?.paper || targetPaper;
        if (paperToOpen && paperToOpen.id !== state.activePaper?.id) {
          await selectAndOpenPaper(paperToOpen);
        }
        setTimeout(() => {
          scrollToPage(ann.page, false, { persist: false });
          setTimeout(() => {
            const node = document.querySelector(`.sd-highlight-rect[data-ann-id="${CSS.escape(ann.id)}"]`);
            if (node) openPopover(ann, node);
          }, 60);
        }, 60);
      };
      card.addEventListener('click', (event) => {
        if (event.target?.closest?.('button')) return;
        void activateCard();
      });
      card.addEventListener('keydown', (event) => {
        if ((event.key === 'Enter' || event.key === ' ') && !event.target?.closest?.('button')) {
          event.preventDefault();
          void activateCard();
        }
      });
      if (missing) {
        const cleanup = document.createElement('button');
        cleanup.type = 'button';
        cleanup.className = 'link-btn';
        cleanup.textContent = '清理该批注';
        cleanup.addEventListener('click', async (event) => {
          event.stopPropagation();
          deletedAnnotationIds.add(ann.id);
          editSeqById.set(ann.id, (editSeqById.get(ann.id) || 0) + 1);
          recordMutation('delete', ann.id);
          if (activeAnnotation?.id === ann.id) void closePopover();
          await api.deleteAnnotation(ann.id);
          state.annotationMutationSeq = (state.annotationMutationSeq || 0) + 1;
          state.annotationMutationLog = state.annotationMutationLog || [];
          state.annotationMutationLog.push({ seq: state.annotationMutationSeq, operation: 'delete', annotationId: ann.id, record: null });
          state.annotations = (state.annotations || []).filter((item) => item.id !== ann.id);
          renderPanel();
        });
        card.appendChild(cleanup);
      }
      el.readerAnnotationsPanel.appendChild(card);
    }

    const empty = document.createElement('div');
    empty.className = 'outline-empty annotation-panel-empty' + (list.length > 0 ? ' hidden' : '');
    empty.textContent =
      list.length === 0
        ? '\u672c\u7bc7\u6682\u65e0\u9ad8\u4eae\u6216\u6279\u6ce8\u3002\u5728 PDF \u4e0a\u5212\u9009\u6587\u5b57\u5373\u53ef\u9ad8\u4eae\u6216\u6dfb\u52a0\u8bc4\u8bba\u3002'
        : '\u6682\u65e0\u7b26\u5408\u7b5b\u9009\u6761\u4ef6\u7684\u6279\u6ce8';
    el.readerAnnotationsPanel.appendChild(empty);

    applyCardVisibility();
    updateCount();
  }

  el.annCommentInput?.addEventListener('input', () => {
    if (!activeAnnotation) return;
    const val = el.annCommentInput.value;
    pendingCommentDraft = {
      annotationId: activeAnnotation.id,
      snapshot: { ...activeAnnotation },
      comment: val,
    };
    clearTimeout(commentSaveTimer);
    commentSaveTimer = setTimeout(() => {
      commentSaveTimer = null;
      const draft = pendingCommentDraft;
      pendingCommentDraft = null;
      if (!draft) return;
      void saveAnnotation({ comment: draft.comment }, draft.snapshot).then(() => {
        if (state.readerNavView === 'annotations') renderPanel();
      });
    }, 120);
  });

  el.annTagsInput?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || !activeAnnotation) return;
    event.preventDefault();
    const rawParts = el.annTagsInput.value
      .split(/[,;\uff0c\uff1b\s]+/)
      .map((t) => t.trim().replace(/^#+/, ''))
      .filter(Boolean);
    if (!rawParts.length) return;
    el.annTagsInput.value = '';
    const target = { ...activeAnnotation };
    const mergedTags = [...new Set([...(target.tags || []), ...rawParts])];
    void flushPendingCommentSave().then(() => saveAnnotation({ tags: mergedTags }, target)).then((ann) => {
      if (ann) renderTags(ann.tags || []);
      if (state.readerNavView === 'annotations') renderPanel();
    });
  });

  el.btnAnnDelete?.addEventListener('click', async () => {
    if (!activeAnnotation) return;
    const id = activeAnnotation.id;
    if (pendingCommentDraft?.annotationId === id) {
      clearTimeout(commentSaveTimer);
      commentSaveTimer = null;
      pendingCommentDraft = null;
    }
    deletedAnnotationIds.add(id);
    editSeqById.set(id, (editSeqById.get(id) || 0) + 1);
    recordMutation('delete', id);
    state.annotations = (state.annotations || []).filter((ann) => ann.id !== id);
    closePopover();
    renderAll();
    renderPanel();
    try {
      await api.deleteAnnotation(id);
    } catch (error) {
      showToast(`删除批注失败: ${error.message || error}`);
      return;
    }
    if (state.viewMode === 'workspace') {
      window.__scholarDockRenderPaperList?.();
    }
    showToast('\ud83d\uddd1 \u5df2\u5220\u9664\u8be5\u6761\u9ad8\u4eae\u6279\u6ce8', 2000);
  });

  el.btnAnnStar?.addEventListener('click', () => {
    if (!activeAnnotation) return;
    const target = { ...activeAnnotation };
    const nextPromoted = !target.promoted;
    void flushPendingCommentSave().then(() => saveAnnotation({ promoted: nextPromoted }, target)).then(() => {
      renderPanel();
      showToast(
        nextPromoted
          ? '\u2b50 \u5df2\u6807\u8bb0\u4e3a\u6838\u5fc3\u77e5\u8bc6\uff08\u53ef\u5728\u5de6\u4fa7\u300c\u2b50 \u6838\u5fc3\u77e5\u8bc6\u5361\u7247\u300d\u8de8\u8bba\u6587\u67e5\u770b\uff09'
          : '\u5df2\u53d6\u6d88\u6838\u5fc3\u77e5\u8bc6\u6807\u8bb0\uff08\u4ecd\u4fdd\u7559\u5728\u672c\u9875\u539f\u6587\u6279\u6ce8\u4e2d\uff09',
        2300
      );
    });
  });

  el.btnAnnToNote?.addEventListener('click', () => void promoteToNote());
  el.btnAnnAskAi?.addEventListener('click', () => void sendToAi('discuss'));
  el.btnAnnAiCard?.addEventListener('click', () => void sendToAi('knowledge-card'));

  document.addEventListener('mousedown', (event) => {
    if (!activeAnnotation || !el.annotationPopover || el.annotationPopover.classList.contains('hidden')) return;
    if (el.annotationPopover.contains(event.target)) return;
    if (event.target?.closest?.('.sd-highlight-rect')) return;
    if (el.selectionToolbar?.contains(event.target)) return;
    closePopover();
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && activeAnnotation) {
      closePopover();
    }
  });

  el.pdfScrollContainer?.addEventListener('scroll', () => {
    if (activeAnnotation) closePopover();
  });

  let rendering = false;
  let renderTimer = null;
  const observer = new MutationObserver((mutations) => {
    if (rendering || renderTimer) return;
    const hasRelevantMutation = mutations.some(
      (m) => !(m.target && m.target.closest && m.target.closest('.sd-annotation-layer'))
    );
    if (!hasRelevantMutation) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      rendering = true;
      try {
        renderAll();
      } finally {
        setTimeout(() => {
          rendering = false;
        }, 0);
      }
    }, 0);
  });
  if (el.pdfPagesList) {
    observer.observe(el.pdfPagesList, { childList: true, subtree: true });
  }

  return {
    renderAll,
    renderPanel,
    filterPanel,
    createFromSelection,
    openPopover,
    closePopover,
    flushPendingSaves: flushPendingCommentSave,
    forPaper,
  };
}
