import { getCanonicalPaperId, indexPaperVariants } from './paper-variants.mjs';
import { createAnnotationStore } from './annotation-store.mjs';

export const ANNOTATION_COLORS = [
  { color: '#ffd400', key: 'yellow', label: '路标', desc: '常规重点 / 伴读路标' },
  { color: '#5fb236', key: 'green', label: '知识', desc: '核心方法 / 独立知识' },
  { color: '#2ea8e5', key: 'blue', label: '数据', desc: '关键数据 / 实验指标' },
  { color: '#ff6666', key: 'red', label: '存疑', desc: '存疑局限 / 改进灵感' },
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
  const raw =
    Array.isArray(annotation?.pageSegments) && annotation.pageSegments.length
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

export function createAnnotationsController({
  state,
  el,
  api,
  notes,
  showToast,
  scrollToPage,
  selectAndOpenPaper,
  renderPaperList,
}) {
  let activeAnnotation = null;
  let activeFilterKey = 'all';
  let activeSearchQuery = '';
  let lastTrackedPaperId = null;
  let pendingCommentDraft = null;
  let commentSaveTimer = null;
  const store = createAnnotationStore(state, api);
  const failedComments = new Map();

  function run(action) {
    return store.track(action).catch((error) => {
      showToast('批注操作失败，请重试。' + (error.message || error), 5000);
      return null;
    });
  }

  function refreshViews() {
    renderAll();
    if (state.readerNavView === 'annotations') renderPanel();
    if (state.viewMode === 'workspace') renderPaperList?.();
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
        return (
          getCanonicalPaperId(ann.canonicalPaperId || ann.paperId) === canonicalPaperId &&
          ann.attachmentKey === paper.attachmentKey
        );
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
        run(closePopover());
      }
    }
    const tab = state.currentRenderState;
    if (!tab?.pdfViewer) {
      updateCount();
      return;
    }
    const byPage = new Map();
    for (const ann of forActiveVariant()) {
      const segments = normalizePageSegments(ann);
      for (const segment of segments) {
        if (!byPage.has(segment.page)) byPage.set(segment.page, []);
        byPage.get(segment.page).push({
          ann,
          rects: segment.rects,
          isLastSegment: segment === segments.at(-1),
        });
      }
    }
    for (const pageView of tab.pdfViewer._pages || []) {
      if (!pageView?.div || !pageView?.viewport) continue;
      const page = pageView.id;
      let layer = pageView.div.querySelector('.sd-annotation-layer');
      const pageAnnotations = byPage.get(page);
      if (!pageAnnotations) {
        layer?.remove();
        continue;
      }
      if (!layer) {
        layer = document.createElement('div');
        layer.className = 'sd-annotation-layer';
        pageView.div.appendChild(layer);
      }
      layer.replaceChildren();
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
          rect.style.borderBottomColor =
            ann.comment || ann.promoted ? ann.color || '#ffd400' : 'transparent';
          rect.title = ann.comment ? `💬 ${ann.comment}` : '点击添加评论、标签或提炼知识卡';
          if (isLastSegment && index === usableRects.length - 1 && (ann.comment || ann.promoted)) {
            const badge = document.createElement('span');
            badge.className = 'sd-highlight-badge';
            badge.textContent = ann.promoted ? '⭐' : '💬';
            rect.appendChild(badge);
          }
          rect.addEventListener('click', (event) => {
            event.stopPropagation();
            run(openPopover(ann, rect));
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
          dot.title = `${item.label}：${item.desc}`;
          dot.style.backgroundColor = item.color;
          dot.addEventListener('click', () => {
            if (!activeAnnotation) return;
            const target = { ...activeAnnotation };
            run(editAnnotation(target, { color: item.color }));
          });
          swatches.appendChild(dot);
        }
      }
      for (const dot of swatches.querySelectorAll('.ann-color-dot')) {
        dot.classList.toggle(
          'active',
          String(dot.dataset.color || '').toLowerCase() ===
            String(annotation.color || '#ffd400').toLowerCase()
        );
      }
    }
    if (el.btnAnnStar) {
      el.btnAnnStar.classList.toggle('active', Boolean(annotation.promoted));
      el.btnAnnStar.textContent = annotation.promoted ? '⭐ 已标知识' : '☆ 核心知识';
    }
  }

  async function openPopover(annotation, anchor) {
    if (activeAnnotation && activeAnnotation.id !== annotation?.id) await flushPendingCommentSave();
    annotation = state.annotations.find((item) => item.id === annotation?.id) || annotation;
    activeAnnotation = annotation;
    if (!el.annotationPopover || !annotation) return;
    el.annotationPopover.classList.remove('hidden');
    const variantSuffix = annotation.attachmentLabel ? ` \u00b7 ${annotation.attachmentLabel}` : '';
    el.annPopoverPage.textContent = `页 ${annotation.page}${variantSuffix}`;
    syncPopoverSwatchesAndStar(annotation);
    el.annCommentInput.value = failedComments.get(annotation.id)?.comment ?? annotation.comment ?? '';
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
    const saving = flushPendingCommentSave();
    activeAnnotation = null;
    el.annotationPopover?.classList.add('hidden');
    await saving;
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
      rm.title = '移除标签';
      rm.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (!activeAnnotation) return;
        const nextTags = (activeAnnotation.tags || []).filter((t) => t !== tag);
        run(editAnnotation(activeAnnotation, { tags: nextTags }));
      });
      chip.append(txt, rm);
      el.annTagsList.appendChild(chip);
    }
  }

  async function saveAnnotation(patch, target = activeAnnotation) {
    if (!target?.id) return null;
    const saved = await store.update(target.id, patch);
    if (!saved) return null;
    if (activeAnnotation?.id === saved.id) {
      activeAnnotation = saved;
      syncPopoverSwatchesAndStar(saved);
      if (patch.tags) renderTags(saved.tags || []);
    }
    refreshViews();
    return saved;
  }

  async function editAnnotation(target, patch) {
    await flushPendingCommentSave();
    return saveAnnotation(patch, target);
  }

  async function persistComment(draft) {
    try {
      const saved = await saveAnnotation({ comment: draft.comment }, draft.snapshot);
      failedComments.delete(draft.annotationId);
      return saved;
    } catch (error) {
      failedComments.set(draft.annotationId, draft);
      throw error;
    }
  }

  async function flushPendingCommentSave() {
    clearTimeout(commentSaveTimer);
    commentSaveTimer = null;
    const draft = pendingCommentDraft;
    pendingCommentDraft = null;
    if (draft) return persistComment(draft);
  }

  async function flushPendingSaves() {
    await flushPendingCommentSave();
    await store.drain();
    for (const draft of [...failedComments.values()]) await persistComment(draft);
  }

  async function removeAnnotation(id) {
    try {
      await store.remove(id);
    } catch (error) {
      showToast('删除批注失败，请重试。' + (error.message || error));
      return false;
    }
    if (pendingCommentDraft?.annotationId === id) {
      clearTimeout(commentSaveTimer);
      pendingCommentDraft = null;
    }
    failedComments.delete(id);
    if (activeAnnotation?.id === id) await closePopover();
    refreshViews();
    return true;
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
    const anchorEl =
      selection.anchorNode instanceof Element
        ? selection.anchorNode
        : selection.anchorNode?.parentElement;
    const focusEl =
      selection.focusNode instanceof Element ? selection.focusNode : selection.focusNode?.parentElement;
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
      const intersects =
        candidateRect.bottom >= rangeRect.top &&
        candidateRect.top <= rangeRect.bottom &&
        candidateRect.right >= rangeRect.left &&
        candidateRect.left <= rangeRect.right;
      if (!intersects) continue;
      const candidatePage = Number(candidate.dataset.page);
      const candidateView = state.currentRenderState?.pdfViewer?.getPageView(candidatePage - 1);
      if (!candidateView?.viewport) continue;
      const candidateRects = buildRects(range, candidate, candidateView);
      if (!candidateRects.length) continue;
      pageSegments.push({ page: candidatePage, rects: candidateRects });
      const candidateText = (candidate.querySelector('.textLayer')?.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();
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
        ? pageText.slice(
            Math.max(0, hitIdx - 140),
            Math.min(pageText.length, hitIdx + text.length + 180)
          )
        : pageText.slice(0, 420);

    const openSeq = state.paperOpenSeq;
    const record = await store.create({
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
    refreshViews();
    if (openSeq !== state.paperOpenSeq) return record;
    const targetNode =
      slot.querySelector(`.sd-highlight-rect[data-ann-id="${CSS.escape(record.id)}"]`) || slot;
    if (openEditor) {
      await openPopover(record, targetNode);
      el.annCommentInput?.focus();
    } else {
      const colorInfo = ANNOTATION_COLORS.find(
        (c) => c.color.toLowerCase() === String(color).toLowerCase()
      );
      showToast(`🖍 已高亮（${colorInfo?.label || '重点'}）\u00b7 点击高亮可随时添加评论`, 2100);
    }
    return record;
  }

  async function promoteToNote() {
    if (!activeAnnotation || !state.activePaper) return;
    const target = { ...activeAnnotation };
    const origin = { ...state.activePaper };
    const openSeq = state.paperOpenSeq;
    const directoryEpoch = state.notesDirEpoch;
    if (getCanonicalPaperId(target.paperId) !== getCanonicalPaperId(origin)) return;
    const ann = await editAnnotation(target, { promoted: true });
    if (directoryEpoch !== state.notesDirEpoch || state.isSwitchingNotesDir) {
      showToast('笔记目录已切换，请重新收录批注');
      return;
    }
    if (!ann) return;
    const color = ANNOTATION_COLORS.find(
      (item) => item.color.toLowerCase() === String(ann.color || '').toLowerCase()
    );
    const variantBadge = ann.attachmentLabel
      ? ` \u00b7 ${escapeMarkdownPlainText(ann.attachmentLabel)}`
      : '';
    const quoted = escapeMarkdownPlainText(ann.text || '')
      .trim()
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join('\n');
    const lines = [
      `#### ⭐ ${color?.label || '批注'}知识点 ([P.${ann.page}](#page=${ann.page})${variantBadge})`,
    ];
    if (quoted) lines.push(quoted);
    if (ann.comment && ann.comment.trim()) lines.push('', escapeMarkdownPlainText(ann.comment.trim()));
    if (Array.isArray(ann.tags) && ann.tags.length) {
      const safeTags = ann.tags.map(normalizeMarkdownTag).filter(Boolean);
      if (safeTags.length) lines.push('', safeTags.map((t) => `#${t}`).join(' '));
    }
    const block = lines.join('\n') + '\n';
    try {
      const ok = await notes.appendToCurrent(origin, openSeq, (options) =>
        api.appendNote(origin, block, options)
      );
      if (!ok) showToast('笔记尚未就绪或未保存，请重新收录批注');
      if (ok) {
        renderPanel();
        showToast('📌 已将此条批注沉淀到底部 Markdown 笔记并标为核心知识');
      }
    } catch (err) {
      showToast(`写入笔记失败: ${err.message || err}`);
    }
  }

  async function sendToAi(mode) {
    if (!activeAnnotation || !state.activePaper) return;
    try {
      const target = { ...activeAnnotation };
      const paperId = state.activePaper.id;
      const openSeq = state.paperOpenSeq;
      const { provider, paperContextEpoch } = state.aiState;
      if (getCanonicalPaperId(target.paperId) !== getCanonicalPaperId(state.activePaper)) return;
      const saved = await editAnnotation(target, {
        promoted: mode === 'knowledge-card' ? true : Boolean(target.promoted),
      });
      if (
        !saved ||
        state.paperOpenSeq !== openSeq ||
        state.activePaper?.id !== paperId ||
        state.aiState.provider !== provider ||
        state.aiState.paperContextEpoch !== paperContextEpoch
      ) {
        showToast('文献或 AI 会话已切换，已取消发送');
        return;
      }
      const res = await api.sendAnnotationToAi({
        ...saved,
        mode,
        paperId,
        expectedProvider: provider,
        expectedEpoch: paperContextEpoch,
      });
      if (res && res.confirmed) {
        showToast(
          mode === 'knowledge-card'
            ? '✨ 已将高亮、上下文与批注发往右侧 AI 提炼独立知识卡，按回车即可生成'
            : '💬 已将高亮与批注填入右侧 AI 输入框，按回车即可提问'
        );
      } else {
        showToast('💬 已尝试向右侧 AI 输入框粘贴批注内容');
      }
    } catch (err) {
      showToast(`发送批注到 AI 失败: ${err.message || err}`);
    }
  }

  function matchesActiveFilters(ann) {
    if (!ann) return false;
    if (activeFilterKey === 'star' && !ann.promoted) return false;
    if (
      activeFilterKey.startsWith('#') &&
      String(ann.color || '').toLowerCase() !== activeFilterKey.toLowerCase()
    ) {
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
    activeSearchQuery = String(query || '')
      .trim()
      .toLowerCase();
    applyCardVisibility();
  }

  function renderPanel() {
    if (!el.readerAnnotationsPanel) return;
    activeSearchQuery = String(el.outlineSearchInput?.value || '')
      .trim()
      .toLowerCase();
    el.readerAnnotationsPanel.replaceChildren();

    const filterBar = document.createElement('div');
    filterBar.className = 'annotation-filter-bar';
    const filters = [
      { key: 'all', label: '全部' },
      { key: 'star', label: '⭐知识' },
      ...ANNOTATION_COLORS.map((item) => ({ key: item.color, label: item.label, color: item.color })),
    ];
    for (const filter of filters) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'annotation-filter-btn' + (activeFilterKey === filter.key ? ' active' : '');
      if ('color' in filter && filter.color) {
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
    const { resolveAnnotationPaper } = indexPaperVariants([
      ...(state.localLibrary?.items || []),
      ...(state.zoteroLibrary?.items || []),
    ]);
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
      pageBold.textContent = `${ann.promoted ? '⭐' : '🖍'} P.${ann.page}`;
      const variantSpan = document.createElement('span');
      variantSpan.textContent = (ann.attachmentLabel || '') + (missing ? ' · 源附件缺失' : '');
      head.append(pageBold, variantSpan);

      const mainText = document.createElement('strong');
      mainText.textContent = ann.comment || ann.text || '批注';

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
        const paperToOpen =
          state.openPaperTabs?.find((tab) => tab.paper.id === targetPaper?.id)?.paper || targetPaper;
        if (paperToOpen && paperToOpen.id !== state.activePaper?.id) {
          await selectAndOpenPaper(paperToOpen);
        }
        if (state.activePaper?.id !== targetPaper.id) return;
        scrollToPage(ann.page, false, { persist: false });
        const node = document.querySelector(`.sd-highlight-rect[data-ann-id="${CSS.escape(ann.id)}"]`);
        if (node) await openPopover(ann, node);
      };
      card.addEventListener('click', (event) => {
        if (event.target instanceof Element && event.target.closest('button')) return;
        run(activateCard());
      });
      card.addEventListener('keydown', (event) => {
        if (
          (event.key === 'Enter' || event.key === ' ') &&
          !(event.target instanceof Element && event.target.closest('button'))
        ) {
          event.preventDefault();
          run(activateCard());
        }
      });
      if (missing) {
        const cleanup = document.createElement('button');
        cleanup.type = 'button';
        cleanup.className = 'link-btn';
        cleanup.textContent = '清理该批注';
        cleanup.addEventListener('click', async (event) => {
          event.stopPropagation();
          await removeAnnotation(ann.id);
        });
        card.appendChild(cleanup);
      }
      el.readerAnnotationsPanel.appendChild(card);
    }

    const empty = document.createElement('div');
    empty.className = 'outline-empty annotation-panel-empty' + (list.length > 0 ? ' hidden' : '');
    empty.textContent =
      list.length === 0
        ? '本篇暂无高亮或批注。在 PDF 上划选文字即可高亮或添加评论。'
        : '暂无符合筛选条件的批注';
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
    commentSaveTimer = setTimeout(() => run(flushPendingCommentSave()), 120);
  });

  el.annTagsInput?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || !activeAnnotation) return;
    event.preventDefault();
    const rawParts = el.annTagsInput.value
      .split(/[,;，；\s]+/)
      .map((t) => t.trim().replace(/^#+/, ''))
      .filter(Boolean);
    if (!rawParts.length) return;
    el.annTagsInput.value = '';
    const target = { ...activeAnnotation };
    const mergedTags = [...new Set([...(target.tags || []), ...rawParts])];
    run(editAnnotation(target, { tags: mergedTags }));
  });

  el.btnAnnDelete?.addEventListener('click', async () => {
    if (!activeAnnotation) return;
    if (!(await removeAnnotation(activeAnnotation.id))) return;
    showToast('🗑 已删除该条高亮批注', 2000);
  });

  el.btnAnnStar?.addEventListener('click', () => {
    if (!activeAnnotation) return;
    const target = { ...activeAnnotation };
    const nextPromoted = !target.promoted;
    run(
      editAnnotation(target, { promoted: nextPromoted }).then((saved) => {
        if (!saved) return;
        showToast(
          nextPromoted
            ? '⭐ 已标记为核心知识（可在左侧「⭐ 核心知识卡片」跨论文查看）'
            : '已取消核心知识标记（仍保留在本页原文批注中）',
          2300
        );
      })
    );
  });

  el.btnAnnToNote?.addEventListener('click', () => run(promoteToNote()));
  el.btnAnnAskAi?.addEventListener('click', () => run(sendToAi('discuss')));
  el.btnAnnAiCard?.addEventListener('click', () => run(sendToAi('knowledge-card')));

  document.addEventListener('mousedown', (event) => {
    if (!activeAnnotation || !el.annotationPopover || el.annotationPopover.classList.contains('hidden'))
      return;
    if (el.annotationPopover.contains(event.target)) return;
    if (event.target instanceof Element && event.target.closest('.sd-highlight-rect')) return;
    if (el.selectionToolbar?.contains(event.target)) return;
    run(closePopover());
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && activeAnnotation) {
      run(closePopover());
    }
  });

  el.pdfScrollContainer?.addEventListener('scroll', () => {
    if (activeAnnotation) run(closePopover());
  });

  let rendering = false;
  let renderTimer = null;
  const observer = new MutationObserver((mutations) => {
    if (rendering || renderTimer) return;
    const hasRelevantMutation = mutations.some(
      (m) => !(m.target instanceof Element && m.target.closest('.sd-annotation-layer'))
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
    createFromSelection: (...args) => run(createFromSelection(...args)),
    openPopover,
    closePopover,
    flushPendingSaves,
    removeAnnotation,
    forPaper,
  };
}
