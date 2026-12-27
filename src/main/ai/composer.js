'use strict';

// This function is serialized and evaluated inside an AI WebContents. Keep it
// self-contained and limit traversal to open Shadow DOM roots owned by the page.
function inspectComposer({ action, token, selectors }) {
  const attr = 'data-sd-paste-anchor';
  const queryAllDeep = (root, selector, depth = 6, output = [], seen = new Set()) => {
    if (!root || depth < 0) return output;
    let nodes = [];
    try {
      nodes = [...root.querySelectorAll(selector)];
    } catch (_) {}
    for (const node of nodes) {
      if (!seen.has(node)) {
        seen.add(node);
        output.push(node);
      }
    }
    if (depth === 0) return output;
    let all = [];
    try {
      all = [...root.querySelectorAll('*')];
    } catch (_) {}
    for (const node of all) {
      if (node.shadowRoot) queryAllDeep(node.shadowRoot, selector, depth - 1, output, seen);
    }
    return output;
  };
  const findAnchoredDeep = (root, name, value) => {
    const selector = '[' + name + '="' + String(value).replace(/"/g, '\\"') + '"]';
    return queryAllDeep(root, selector, 6)[0] || null;
  };
  const deepestActiveElement = () => {
    let active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  };

  if (action === 'release') {
    findAnchoredDeep(document, attr, token)?.removeAttribute(attr);
    return;
  }

  function usable(el) {
    if (!el?.isConnected || el.disabled || el.readOnly || el.getAttribute('aria-disabled') === 'true')
      return false;
    if (el.tagName !== 'TEXTAREA' && !el.isContentEditable) return false;
    if (el.closest('dialog,[role="dialog"],[aria-modal="true"],header,nav,[inert]')) return false;
    const fields = ['id', 'name', 'aria-label', 'placeholder', 'data-testid']
      .map((name) => el.getAttribute(name))
      .join(' ');
    if (/\b(feedback|search|filter|rename|comment|title-input|find)\b|反馈|搜索/i.test(fields))
      return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility === 'visible';
  }

  let target;
  if (action === 'focus') {
    for (const selector of selectors) {
      target = queryAllDeep(document, selector, 6).find(usable);
      if (target) break;
    }
    if (!target) return null;
    target.setAttribute(attr, token);
    try {
      target.focus({ preventScroll: true });
    } catch (_) {
      target.focus();
    }
    if (target.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
  } else {
    target = findAnchoredDeep(document, attr, token);
  }

  if (
    !usable(target) ||
    !selectors.some((selector) => {
      try {
        return target.matches(selector);
      } catch (_) {
        return false;
      }
    })
  )
    return null;
  if (action === 'caption' && deepestActiveElement() === document.body) {
    try {
      target.focus({ preventScroll: true });
    } catch (_) {
      target.focus();
    }
  }
  const active = deepestActiveElement();
  const focused = Boolean(active && (active === target || target.contains(active)));
  if (action === 'check' || action === 'caption') return focused;
  if (action === 'focus' && !focused) return null;

  const attachmentSelectors = [
    '[data-attachment]',
    '[data-testid*="attachment"]',
    '[data-testid*="file"]',
    'img[src^="blob:"]',
    '.attachment-chip',
    'form button[aria-label*="Remove" i]',
    'form button[aria-label*="移除"]',
    'form [aria-label*="删除"]',
    '[aria-label*="Remove file" i]',
    '[aria-label*="移除"]',
  ];
  const attachments = new Set();
  for (const selector of attachmentSelectors) {
    for (const node of queryAllDeep(document, selector, 6)) attachments.add(node);
  }
  const rawText = target.value ?? target.innerText ?? target.textContent ?? '';
  const normText = target.tagName === 'TEXTAREA' ? rawText : rawText.replace(/^\n$/, '');
  return { attachmentCount: attachments.size, textLength: normText.length };
}

function probe(wc, action, token, selectors) {
  if (wc.isDestroyed()) return Promise.reject(new Error('AI 视图已关闭'));
  const args = JSON.stringify({ action, token, selectors });
  return wc.executeJavaScript('(' + inspectComposer.toString() + ')(' + args + ')', true);
}

module.exports = { probe, inspectComposer };
