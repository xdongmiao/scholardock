import { getCanonicalPaperId, getPaperVariants } from './paper-variants.mjs';
export function setupLibrary({ state, api, el, showToast, selectAndOpenPaper }) {
  function getAllPapersCombined() {
    const zItems = (state.zoteroLibrary && state.zoteroLibrary.items) || [];
    const lItems = (state.localLibrary && state.localLibrary.items) || [];
    return [...lItems, ...zItems];
  }

  function updateZoteroStatusBadge() {
    if (state.zoteroLibrary && state.zoteroLibrary.connected) {
      const count = state.zoteroLibrary.items.length;
      const live = state.zoteroPing && state.zoteroPing.running ? ' · 客户端在线' : '';
      el.zoteroBadge.textContent = `Zotero 已连接 (${count})${live}`;
      el.zoteroBadge.className = 'status-pill status-ok';
    } else {
      el.zoteroBadge.textContent = '未连接 Zotero (点 ⚙ 配置或直接导入 PDF)';
      el.zoteroBadge.className = 'status-pill status-warn';
    }

    const walWarn = state.zoteroLibrary && state.zoteroLibrary.walWarning;
    if (el.zoteroWalWarning) {
      if (walWarn) {
        el.zoteroWalWarning.textContent = `⚠️ ${walWarn}`;
        el.zoteroWalWarning.classList.remove('hidden');
      } else {
        el.zoteroWalWarning.textContent = '';
        el.zoteroWalWarning.classList.add('hidden');
      }
    }
  }

  function buildCollectionHierarchy(collections) {
    const byParent = new Map();
    for (const c of collections) {
      const key = c.parentId || '__root__';
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(c);
    }
    const result = [];
    const walk = (parentId, depth) => {
      const list = byParent.get(parentId) || [];
      for (const item of list) {
        result.push({ ...item, depth });
        walk(item.id, depth + 1);
      }
    };
    walk('__root__', 0);
    return result;
  }

  function collectDescendantCollectionIds(rootId, collections) {
    const set = new Set([rootId]);
    let added = true;
    while (added) {
      added = false;
      for (const c of collections) {
        if (c.parentId && set.has(c.parentId) && !set.has(c.id)) {
          set.add(c.id);
          added = true;
        }
      }
    }
    return set;
  }

  function renderCollections() {
    el.collectionTree.innerHTML = '';

    const fixedEntries = [
      { id: 'all', label: '🗂 全部文献', depth: 0 },
      { id: 'bound', label: '🔗 已绑定 AI 会话', depth: 0 },
      { id: 'local', label: '📥 本地独立导入', depth: 0 },
    ];

    const zCols = buildCollectionHierarchy(
      (state.zoteroLibrary && state.zoteroLibrary.collections) || []
    );
    const allEntries = [
      ...fixedEntries,
      ...zCols.map((c) => ({ id: c.id, label: `📁 ${c.name}`, depth: c.depth })),
    ];

    for (const entry of allEntries) {
      const li = document.createElement('li');
      li.className = `collection-item${state.selectedCollectionId === entry.id ? ' active' : ''}`;
      li.style.paddingLeft = `${12 + entry.depth * 14}px`;
      li.textContent = entry.label;
      li.addEventListener('click', () => {
        state.selectedCollectionId = entry.id;
        el.paperListTitle.textContent = entry.label.replace(/^[^\s]+\s/, '');
        renderCollections();
        renderPaperList();
        window.__scholarDockRenderTopTabs?.();
      });
      el.collectionTree.appendChild(li);
    }
  }

  function getFilteredPapers() {
    let list = getAllPapersCombined();

    if (state.selectedCollectionId === 'local') {
      list = list.filter((p) => p.source === 'local');
    } else if (state.selectedCollectionId === 'bound') {
      list = list.filter((p) => {
        const b = state.bindings[p.id];
        return b && b.sessions && Object.keys(b.sessions).length > 0;
      });
    } else if (state.selectedCollectionId.startsWith('col:')) {
      const matchingCols = collectDescendantCollectionIds(
        state.selectedCollectionId,
        (state.zoteroLibrary && state.zoteroLibrary.collections) || []
      );
      list = list.filter((p) => (p.collections || []).some((cid) => matchingCols.has(cid)));
    }

    const q = state.searchQuery.trim().toLowerCase();
    if (q) {
      list = list.filter((p) => {
        const hay = [
          p.title,
          (p.authors || []).join(' '),
          p.year,
          p.venue,
          (p.tags || []).join(' '),
          p.doi,
          ...(p.attachments || []).map((a) => `${a.label || ''} ${a.title || ''}`),
        ]
          .join(' ')
          .toLowerCase();
        return hay.includes(q);
      });
    }
    return list;
  }

  function renderPaperList() {
    const papers = getFilteredPapers();
    el.paperCountBadge.textContent = String(papers.length);
    el.paperList.innerHTML = '';

    if (papers.length === 0) {
      const empty = document.createElement('div');
      empty.style.padding = '20px 12px';
      empty.style.color = '#94a3b8';
      empty.style.textAlign = 'center';
      empty.style.lineHeight = '1.6';
      empty.innerHTML =
        '暂无匹配文献。<br/>可点击上方 <strong>+ 导入 PDF</strong>、将 PDF 文件直接拖入此处，或在 <strong>⚙ 设置</strong> 中指定 Zotero 数据目录。';
      el.paperList.appendChild(empty);
      return;
    }

    for (const paper of papers) {
      const card = document.createElement('div');
      card.className = `paper-card${state.activePaper && getCanonicalPaperId(state.activePaper) === paper.id ? ' active' : ''}`;
      card.dataset.paperId = paper.id;

      const titleDiv = document.createElement('div');
      titleDiv.className = 'paper-card-title';
      titleDiv.textContent = paper.title;

      const metaDiv = document.createElement('div');
      metaDiv.className = 'paper-card-meta';

      const authorShort =
        paper.authors && paper.authors.length
          ? `${paper.authors[0]}${paper.authors.length > 1 ? ' 等' : ''}`
          : paper.source === 'local'
            ? '本地 PDF'
            : '未知作者';
      const leftMeta = document.createElement('span');
      leftMeta.style.overflow = 'hidden';
      leftMeta.style.textOverflow = 'ellipsis';
      leftMeta.style.whiteSpace = 'nowrap';
      leftMeta.textContent = [authorShort, paper.year].filter(Boolean).join(' · ');

      const badges = document.createElement('div');
      badges.className = 'paper-badges';

      const binding = state.bindings[paper.id];
      const hasAiBound = binding && binding.sessions && Object.keys(binding.sessions).length > 0;
      if (hasAiBound) {
        const b = document.createElement('span');
        b.className = 'mini-badge ai-bound';
        b.textContent = '🔗 AI';
        b.title = '已绑定专属网页端 AI 会话';
        badges.appendChild(b);
      }

      const pdfBadge = document.createElement('span');
      pdfBadge.className = `mini-badge ${paper.pdfExists ? 'pdf-ok' : 'pdf-missing'}`;
      pdfBadge.textContent = paper.pdfExists ? 'PDF' : '无附件';
      badges.appendChild(pdfBadge);

      metaDiv.appendChild(leftMeta);
      metaDiv.appendChild(badges);

      card.appendChild(titleDiv);
      card.appendChild(metaDiv);

      const variants = getPaperVariants(paper);
      if (variants.length > 1) {
        const vRow = document.createElement('div');
        vRow.className = 'paper-variants-row';
        for (const v of variants) {
          const vBtn = document.createElement('button');
          vBtn.type = 'button';
          const isCur = Boolean(state.activePaper && state.activePaper.id === v.id);
          vBtn.className = 'paper-variant-btn' + (isCur ? ' active' : '');
          const icon = v.attachmentVariant === 'zh' ? '🀄 ' : '📄 ';
          vBtn.textContent = icon + (v.attachmentLabel || '原版');
          vBtn.title = v.pdfPath || v.attachmentLabel || '';
          vBtn.disabled = !v.pdfExists;
          vBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            selectAndOpenPaper(v);
          });
          vRow.appendChild(vBtn);
        }
        card.appendChild(vRow);
      }

      card.addEventListener('click', () => selectAndOpenPaper(paper));
      card.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        if (paper.source === 'local') {
          if (confirm(`确定从独立导入列表中移除《${paper.title}》吗？（不会删除原 PDF 与已写笔记）`)) {
            api.removeLocalItem(paper.id).then((res) => {
              state.localLibrary = res.localLibrary;
              renderPaperList();
            });
          }
        } else if (paper.pdfPath) {
          api.revealFile(paper.pdfPath);
        }
      });

      el.paperList.appendChild(card);
    }
  }

  async function refreshLibrary() {
    const libs = await api.refreshLibrary();
    state.zoteroLibrary = libs.zoteroLibrary;
    state.localLibrary = libs.localLibrary;
    state.zoteroPing = libs.zoteroPing;
    state.bindings = libs.bindings;
    updateZoteroStatusBadge();
    renderCollections();
    renderPaperList();
  }

  // ==================== IMPORT, SEARCH & DRAG-DROP PDF INTO LIBRARY ====================
  el.searchInput.addEventListener('input', () => {
    state.searchQuery = el.searchInput.value;
    renderPaperList();
  });

  el.btnRefreshLib.addEventListener('click', async () => {
    await refreshLibrary();
    showToast('文献库已刷新');
  });

  el.btnImportPdf.addEventListener('click', async () => {
    const res = await api.importPdfs({ copyFile: false });
    if (res.imported && res.imported.length) {
      state.localLibrary = res.localLibrary;
      renderCollections();
      renderPaperList();
      selectAndOpenPaper(res.imported[0]);
      showToast(`已导入 ${res.imported.length} 篇本地 PDF`);
    }
  });

  for (const dropZone of [el.paperList, el.pdfScrollContainer]) {
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      el.paperList.classList.add('drag-over');
    });
    dropZone.addEventListener('dragleave', () => {
      el.paperList.classList.remove('drag-over');
    });
    dropZone.addEventListener('drop', async (e) => {
      e.preventDefault();
      if (state.nativePdfDragActive) {
        state.nativePdfDragActive = false;
        return;
      }
      el.paperList.classList.remove('drag-over');
      const files = [...(e.dataTransfer ? e.dataTransfer.files : [])];
      const pdfPaths = files
        .map((f) => api.getPathForDroppedFile(f))
        .filter((p) => p && p.toLowerCase().endsWith('.pdf'));
      if (!pdfPaths.length) return;
      const res = await api.importPdfs({ filePaths: pdfPaths, copyFile: false });
      if (res.imported && res.imported.length) {
        state.localLibrary = res.localLibrary;
        renderCollections();
        renderPaperList();
        selectAndOpenPaper(res.imported[0]);
        showToast(`已拖入导入 ${res.imported.length} 篇 PDF 文献`);
      }
    });
  }

  return { renderCollections, renderPaperList, updateZoteroStatusBadge, refreshLibrary };
}
