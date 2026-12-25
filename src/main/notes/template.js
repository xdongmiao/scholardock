'use strict';

// JSON double-quoted scalars share YAML's escaping rules. Escape the
// extra YAML line separators and C1 controls so each field stays on one line.
function scalar(value) {
  return JSON.stringify(String(value ?? '')).replace(
    /[\x7f-\x9f\u2028\u2029]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
  );
}

function line(value) {
  return String(value ?? '')
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ')
    .trim();
}

function bodyText(value) {
  return line(value).replace(/([\\`*_[\]<>])/g, '\\$1');
}

module.exports = function initialNote(paper) {
  const authors = (paper.authors || []).join(', ') || '未知作者';
  const fields = { paper_id: paper.id, title: paper.title, authors, year: paper.year, doi: paper.doi };
  const doi = line(paper.doi);
  return [
    '---',
    ...Object.entries(fields).map(([name, value]) => name + ': ' + scalar(value)),
    '---',
    '',
    '# ' + bodyText(paper.title),
    '',
    '- **作者**: ' + bodyText(authors) + (paper.year ? ' (' + bodyText(paper.year) + ')' : ''),
    paper.venue ? '- **来源**: ' + bodyText(paper.venue) : null,
    doi ? '- **DOI**: <https://doi.org/' + doi.split('/').map(encodeURIComponent).join('/') + '>' : null,
    '',
    '## 阅读笔记与 AI 解析',
    '',
  ]
    .filter((line) => line !== null)
    .join('\n');
};
