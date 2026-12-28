'use strict';

module.exports = {
  id: 'claude',
  label: '◈ Claude',
  name: 'Claude',
  homeUrl: 'https://claude.ai/new',
  selectors: [
    '[data-testid="chat-input"][contenteditable="true"]',
    '[data-testid="chat-input"][contenteditable]',
    'fieldset [contenteditable="true"]',
    'fieldset [role="textbox"][contenteditable]',
    'div.ProseMirror[contenteditable="true"]',
    '#prompt-textarea',
    'form [role="textbox"][contenteditable]',
    'form [contenteditable="true"]',
    'form [contenteditable="plaintext-only"]',
    'form textarea',
    '[role="textbox"][contenteditable="true"]',
  ],
  isHome: (path) => path === '/new' || path === '/',
  thread(path) {
    const m = path.match(/^\/chat\/([\w-]{3,})$/);
    return m ? 'chat:' + m[1] : null;
  },
};
