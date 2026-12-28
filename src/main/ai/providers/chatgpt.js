'use strict';

module.exports = {
  id: 'chatgpt',
  label: '◎ ChatGPT 网页端',
  name: 'ChatGPT',
  homeUrl: 'https://chatgpt.com/',
  aliases: ['https://chat.openai.com'],
  selectors: [
    '#prompt-textarea',
    'form [data-testid*="composer"] [contenteditable="true"]',
    'form div.ProseMirror[contenteditable="true"]',
    'form [role="textbox"][contenteditable]',
    'form [contenteditable="true"]',
    'form [contenteditable="plaintext-only"]',
    'form textarea',
    '[role="textbox"][contenteditable="true"]',
  ],
  isHome: (path) => path === '/' || /^\/g\/[^/]+$/.test(path),
  thread(path) {
    const m = path.match(/^(?:\/g\/[^/]+)?\/c\/([\w-]{3,})$/);
    return m ? 'c:' + m[1] : null;
  },
};
