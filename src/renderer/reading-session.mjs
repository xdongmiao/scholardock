import { getCanonicalPaperId, indexPaperVariants } from './paper-variants.mjs';

// Only this module changes the selected attachment, open tabs or request generation.
// A generation belongs to an activation, not to the persistent attachment ID.
export function createReadingSession(state) {
  function activate(paper) {
    const previous = state.activePaper;
    const existing = state.openPaperTabs.find((tab) => tab.paper.id === paper.id);
    if (existing) existing.paper = paper;
    else state.openPaperTabs.push({ paper });
    state.activePaper = paper;
    state.readyPdfPaperId = null;
    return { previous, sequence: ++state.paperOpenSeq };
  }

  function remove(id) {
    const index = state.openPaperTabs.findIndex((tab) => tab.paper.id === id);
    if (index < 0) return null;
    state.openPaperTabs.splice(index, 1);
    const active = state.activePaper?.id === id;
    if (active) {
      state.paperOpenSeq++;
      state.readyPdfPaperId = null;
      state.activePaper = null;
    }
    const next = state.openPaperTabs[index] ?? state.openPaperTabs[index - 1];
    return { active, next: next?.paper };
  }

  function refresh(papers, previousIds) {
    if (!state.openPaperTabs.length) return false;
    const openIds = new Set(state.openPaperTabs.map((tab) => getCanonicalPaperId(tab.paper)));
    const { byId } = indexPaperVariants(papers.filter((p) => openIds.has(p.id)));
    let invalidated = false;
    for (const tab of state.openPaperTabs) {
      const old = tab.paper;
      const next = byId.get(old.id);
      if (!next && !previousIds.has(getCanonicalPaperId(old))) continue;
      // Retain the note and tab when a source vanishes. Do not retarget to a sibling PDF.
      tab.paper = next || { ...old, pdfExists: false, pdfPath: null, attachments: [] };
      if (state.activePaper?.id !== old.id) continue;
      state.activePaper = tab.paper;
      if (old.pdfPath !== tab.paper.pdfPath || old.pdfExists !== tab.paper.pdfExists) {
        state.paperOpenSeq++;
        state.readyPdfPaperId = null;
        invalidated = true;
      }
    }
    return invalidated;
  }

  return { activate, remove, refresh };
}

// The selected record alone is never sufficient evidence of what is on screen.
export function displayedPaper(state) {
  const tab = state.pdfViewerEngine?.activeTab;
  const paper = state.activePaper;
  if (
    !paper?.pdfExists ||
    !paper.pdfPath ||
    state.readyPdfPaperId !== paper.id ||
    !tab?.ready ||
    tab.destroyed ||
    state.currentRenderState !== tab ||
    tab.pdfDoc !== state.pdfDoc ||
    tab.paper.id !== paper.id ||
    tab.paper.attachmentKey !== paper.attachmentKey ||
    tab.pdfPath !== paper.pdfPath
  )
    return null;
  return tab.paper;
}
