export const READING_THEMES = [
  {
    id: 'day',
    shortLabel: '晨白',
    label: '晨光素白',
    desc: '现代素白纸感 · 清晰锐利',
    swatch: '#fcfbf9',
    pageBg: '#ffffff',
    inkColor: '#162031',
  },
  {
    id: 'sepia',
    shortLabel: '淡黄',
    label: '羊皮淡黄',
    desc: '读书暖卷柔色 · 长读护眼',
    swatch: '#f3e5c8',
    pageBg: '#f8f0df',
    inkColor: '#2b2218',
  },
  {
    id: 'sage',
    shortLabel: '淡绿',
    label: '豆沙淡绿',
    desc: '经典竹青豆沙 · 舒缓视觉',
    swatch: '#cfe8d2',
    pageBg: '#e4f0e6',
    inkColor: '#1b2b1f',
  },
  {
    id: 'mist',
    shortLabel: '雾蓝',
    label: '远山雾蓝',
    desc: '低对比度冷柔 · 沉静专注',
    swatch: '#d6e3f2',
    pageBg: '#eaf0f7',
    inkColor: '#1a2636',
  },
  {
    id: 'night',
    shortLabel: '夜读',
    label: '静谧夜读',
    desc: '温润石墨暗色 · 夜间伴读',
    swatch: '#1d222d',
    pageBg: '#1b1f28',
    inkColor: '#eceff5',
  },
];

const THEME_IDS = new Set(READING_THEMES.map((item) => item.id));

export function normalizeReadingTheme(value) {
  const id = String(value || '').trim();
  return THEME_IDS.has(id) ? id : 'day';
}

export function setupTheme({ state, el, api, showToast }) {
  state.readingTheme = normalizeReadingTheme(state.config?.readingTheme);
  state.pdfNightPaper = state.config?.pdfNightPaper !== false;

  function buildSettingsCards() {
    if (!el.settingsThemeGrid) return;
    el.settingsThemeGrid.replaceChildren();
    for (const item of READING_THEMES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'settings-theme-card';
      btn.dataset.themeOption = item.id;
      btn.setAttribute('aria-pressed', 'false');

      const preview = document.createElement('span');
      preview.className = `settings-theme-preview preview-${item.id}`;
      const lineA = document.createElement('i');
      const lineB = document.createElement('i');
      preview.append(lineA, lineB);

      const title = document.createElement('strong');
      title.textContent = item.label;
      const desc = document.createElement('small');
      desc.textContent = item.desc;

      btn.append(preview, title, desc);
      btn.addEventListener('click', () => {
        setTheme(item.id, { persist: true, toast: true });
      });
      el.settingsThemeGrid.appendChild(btn);
    }
  }

  function syncUi() {
    const activeId = normalizeReadingTheme(state.readingTheme);
    const nightPaper = state.pdfNightPaper !== false;
    document.documentElement.dataset.theme = activeId;
    document.body.dataset.theme = activeId;
    document.body.classList.toggle('pdf-night-paper', activeId === 'night' && nightPaper);

    for (const btn of document.querySelectorAll('[data-theme-option]')) {
      const matched = btn.getAttribute('data-theme-option') === activeId;
      btn.classList.toggle('active', matched);
      btn.setAttribute('aria-pressed', String(matched));
    }

    if (el.btnPdfNightPaper) {
      el.btnPdfNightPaper.classList.toggle('hidden', activeId !== 'night');
      el.btnPdfNightPaper.classList.toggle('active', nightPaper);
      el.btnPdfNightPaper.setAttribute('aria-pressed', String(nightPaper));
      el.btnPdfNightPaper.textContent = nightPaper ? '◐ 深色纸张' : '○ 柔光原纸';
    }
    if (el.cfgPdfNightPaper) {
      el.cfgPdfNightPaper.checked = nightPaper;
    }
  }

  function setTheme(themeId, { persist = true, toast = false } = {}) {
    const next = normalizeReadingTheme(themeId);
    state.readingTheme = next;
    state.config = { ...(state.config || {}), readingTheme: next };
    syncUi();
    if (persist) {
      api.updateConfig({ readingTheme: next });
    }
    if (toast) {
      const meta = READING_THEMES.find((item) => item.id === next);
      if (meta) showToast(`🎨 已切换至「${meta.label}」护眼主题`);
    }
    return next;
  }

  function setPdfNightPaper(enabled, { persist = true, toast = false } = {}) {
    const next = Boolean(enabled);
    state.pdfNightPaper = next;
    state.config = { ...(state.config || {}), pdfNightPaper: next };
    syncUi();
    if (persist) {
      api.updateConfig({ pdfNightPaper: next });
    }
    if (toast) {
      showToast(next ? '🌙 已开启夜读 PDF 深色护眼纸张' : '📄 已切换为夜读柔光原色纸张');
    }
    return next;
  }

  function cycleTheme() {
    const idx = READING_THEMES.findIndex((item) => item.id === state.readingTheme);
    const next = READING_THEMES[(idx + 1) % READING_THEMES.length];
    return setTheme(next.id, { persist: true, toast: true });
  }

  function applyFromConfig() {
    state.readingTheme = normalizeReadingTheme(state.config?.readingTheme);
    state.pdfNightPaper = state.config?.pdfNightPaper !== false;
    syncUi();
  }

  buildSettingsCards();
  if (el.themeSwitcherBar) {
    for (const btn of el.themeSwitcherBar.querySelectorAll('[data-theme-option]')) {
      btn.addEventListener('click', () => {
        setTheme(btn.dataset.themeOption, { persist: true, toast: true });
      });
    }
  }
  el.btnPdfNightPaper?.addEventListener('click', () => {
    setPdfNightPaper(!state.pdfNightPaper, { persist: true, toast: true });
  });
  el.cfgPdfNightPaper?.addEventListener('change', () => {
    setPdfNightPaper(el.cfgPdfNightPaper.checked, { persist: true, toast: true });
  });

  window.addEventListener('keydown', (event) => {
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.code === 'KeyT') {
      const tag = String(document.activeElement?.tagName || '').toUpperCase();
      if (
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) ||
        (document.activeElement instanceof HTMLElement && document.activeElement.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      cycleTheme();
    }
  });

  syncUi();

  return {
    setTheme,
    setPdfNightPaper,
    cycleTheme,
    applyFromConfig,
  };
}
