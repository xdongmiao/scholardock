'use strict';

const reserved = new Set(['settings', 'updates', 'history', 'download', 'pricing', 'faq']);

module.exports = {
  id: 'gemini',
  name: 'Gemini',
  homeUrl: 'https://gemini.google.com/app',
  selectors: [
    'rich-textarea .ql-editor[contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
    '.ql-editor[contenteditable="true"]',
    '#prompt-textarea',
  ],
  isHome: (path) => /^\/(?:u\/\d+\/)?app$/.test(path) || path === '/',
  thread(path) {
    const app = path.match(/^(?:\/u\/\d+)?\/app\/([\w-]{3,})$/);
    if (app && !reserved.has(app[1].toLowerCase())) return 'app:' + app[1];
    const gem = path.match(/^(?:\/u\/\d+)?\/gem\/([^/]+)\/([\w-]{3,})$/);
    return gem ? 'gem:' + gem[1] + ':' + gem[2] : null;
  },
};
