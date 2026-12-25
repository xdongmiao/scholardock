'use strict';

const { webLink } = require('../window-policy');

function escapeHtml(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value ?? '').replace(/[&<>"']/g, (c) => entities[c]);
}

function loadErrorPage({
  name,
  targetUrl,
  errorDescription,
  errorCode,
  resolvedProxy,
  allowRetry = true,
}) {
  let retry = '';
  if (allowRetry) {
    try {
      const link = webLink(targetUrl);
      retry = '<a href="' + escapeHtml(link) + '">重新连接</a>';
    } catch {}
  }
  const rows = [
    ['目标地址', targetUrl],
    ['错误详情', String(errorDescription) + ' (' + errorCode + ')'],
    ['当前代理', resolvedProxy],
  ]
    .map(([label, value]) => '<dt>' + label + '</dt><dd>' + escapeHtml(value) + '</dd>')
    .join('');
  const html =
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'\">" +
    '<style>body{background:#0b1120;color:#e2e8f0;font:14px/1.6 system-ui;padding:24px;overflow-wrap:anywhere}' +
    'dt,a{color:#93c5fd}dd{margin:0 0 12px}a{display:inline-block;padding:8px 16px;background:#1e293b;border-radius:6px}</style>' +
    '</head><body><h3>暂时无法连接到 ' +
    escapeHtml(name) +
    '</h3><dl>' +
    rows +
    '</dl>' +
    '<p>请检查网络连接和左上角设置中的 AI 代理。</p>' +
    retry +
    '</body></html>';
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

module.exports = { loadErrorPage };
