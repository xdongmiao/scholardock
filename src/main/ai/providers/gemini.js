'use strict';

const reserved = new Set(['settings', 'updates', 'history', 'download', 'pricing', 'faq']);

module.exports = {
  id: 'gemini',
  label: '✦ Gemini 网页端',
  name: 'Gemini',
  homeUrl: 'https://gemini.google.com/app',
  selectors: [
    'form div[role="textbox"][contenteditable="true"]',
    'form [role="textbox"][contenteditable]',
    'rich-textarea .ql-editor[contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
    '.ql-editor[contenteditable="true"]',
    'div[role="textbox"][aria-label*="Gemini" i]',
    '#prompt-textarea',
    'form [contenteditable="true"]',
    'form [contenteditable="plaintext-only"]',
    'form textarea',
    '[role="textbox"][contenteditable="true"]',
  ],
  isHome: (path) => /^\/(?:u\/\d+\/)?app$/.test(path) || path === '/',
  thread(path) {
    const app = path.match(/^(?:\/u\/\d+)?\/app\/([\w-]{3,})$/);
    if (app && !reserved.has(app[1].toLowerCase())) return 'app:' + app[1];
    const gem = path.match(/^(?:\/u\/\d+)?\/gem\/([^/]+)\/([\w-]{3,})$/);
    return gem ? 'gem:' + gem[1] + ':' + gem[2] : null;
  },
};
