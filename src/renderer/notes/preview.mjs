const policy = {
  ALLOWED_TAGS: [
    '#text',
    'p',
    'br',
    'hr',
    'strong',
    'em',
    'b',
    'i',
    's',
    'del',
    'mark',
    'sup',
    'sub',
    'ul',
    'ol',
    'li',
    'blockquote',
    'pre',
    'code',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'a',
    'img',
    'table',
    'thead',
    'tbody',
    'tfoot',
    'tr',
    'th',
    'td',
  ],
  ALLOWED_ATTR: ['href', 'title', 'alt', 'src', 'start', 'colspan', 'rowspan'],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  KEEP_CONTENT: false,
  RETURN_DOM_FRAGMENT: true,
};

const inlineImage = /^data:image\/(?:png|jpeg|gif|webp);base64,[0-9a-z+/]+=*$/i;
const pageLink = /^#page=(\d+)$/i;

function webLink(value) {
  if (!/^https?:\/\/[^/\\\s]/i.test(value) || /[\\\x00-\x1f\x7f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function createNotePreview({ el, api, showToast, scrollToPage }) {
  const preview = el.notePreview;
  function openLink(event) {
    const link = event.target.closest('a');
    if (!link) return;
    event.preventDefault();
    const href = link.getAttribute('href') || '';
    const page = href.match(pageLink);
    if (page) {
      const target = Number(page[1]);
      scrollToPage(target, true, { persist: true });
      showToast('📖 已跳转到 PDF 第 ' + target + ' 页');
    } else if (webLink(href)) {
      api.openNoteLink(href).catch(() => showToast('无法打开外部链接'));
    }
  }
  preview.addEventListener('click', openLink);
  preview.addEventListener('auxclick', (e) => e.preventDefault());

  return function renderNotePreview() {
    const raw = el.noteEditor.value || '';
    if (!window.marked || !window.DOMPurify?.isSupported) {
      preview.textContent = raw;
      return;
    }
    const fragment = window.DOMPurify.sanitize(window.marked.parse(raw), policy);
    /** @type {Array<[Element, string]>} */
    const images = [];
    // No file or network URL is mounted into the live page. Only the main
    // process converts local images to bytes, relative to its active vault.
    for (const node of fragment.querySelectorAll('[href], [src]')) {
      const href = node.getAttribute('href') || '';
      if (node.tagName !== 'A' || (!pageLink.test(href) && !webLink(href))) node.removeAttribute('href');
      const src = node.getAttribute('src') || '';
      node.removeAttribute('src');
      if (node.tagName !== 'IMG' || !src) continue;
      if (inlineImage.test(src)) node.setAttribute('src', src);
      else if (!/^(?:[a-z][\w+.-]*:|[/\\])/i.test(src)) images.push([node, src]);
    }
    preview.replaceChildren(fragment);
    for (const [image, src] of images) {
      api
        .readNoteImage(src)
        .then((data) => {
          if (preview.contains(image) && inlineImage.test(data)) image.setAttribute('src', data);
        })
        .catch(() => {
          image.setAttribute('title', '本地图片不可用或不在笔记目录内');
        });
    }
  };
}
