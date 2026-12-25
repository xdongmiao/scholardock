'use strict';

// Self-contained: evaluated inside the remote view, with data-only arguments.
function inspectComposer({ action, token, selectors }) {
  const attr = 'data-sd-paste-anchor';
  const anchored = () => document.querySelector('[' + attr + '="' + token + '"]');
  if (action === 'release') {
    anchored()?.removeAttribute(attr);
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
      target = [...document.querySelectorAll(selector)].find(usable);
      if (target) break;
    }
    if (!target) return null;
    target.setAttribute(attr, token);
    const alreadyFocused = document.activeElement === target;
    target.focus();
    if (!alreadyFocused && target.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
  } else {
    target = anchored();
  }

  if (!usable(target) || !selectors.some((s) => target.matches(s))) return null;
  if (action === 'caption' && document.activeElement === document.body) target.focus();
  const active = document.activeElement;
  const focused =
    active === target ||
    (target.isContentEditable && active?.isContentEditable && target.contains(active));
  if (action === 'check' || action === 'caption') return focused;
  if (action === 'focus' && !focused) return null;
  const attachmentCount = document.querySelectorAll(
    '[data-attachment],[data-testid*="attachment"],[data-testid*="file"],img[src^="blob:"],.attachment-chip,[aria-label*="Remove file"],[aria-label*="移除"]'
  ).length;
  const text = target.value ?? target.innerText ?? '';
  return { attachmentCount, textLength: text.length };
}

function probe(wc, action, token, selectors) {
  if (wc.isDestroyed()) return Promise.reject(new Error('AI 视图已关闭'));
  const args = JSON.stringify({ action, token, selectors });
  return wc.executeJavaScript('(' + inspectComposer.toString() + ')(' + args + ')', true);
}

module.exports = { probe };
