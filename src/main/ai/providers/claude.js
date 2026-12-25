'use strict';

module.exports = {
  id: 'claude',
  name: 'Claude',
  homeUrl: 'https://claude.ai/new',
  selectors: [
    '[data-testid="chat-input"][contenteditable="true"]',
    'fieldset [contenteditable="true"]',
    'div.ProseMirror[contenteditable="true"]',
    '#prompt-textarea',
  ],
  isHome: (path) => path === '/new' || path === '/',
  thread(path) {
    const m = path.match(/^\/chat\/([\w-]{3,})$/);
    return m ? 'chat:' + m[1] : null;
  },
};
