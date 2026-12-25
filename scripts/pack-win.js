'use strict';

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { packager } = require('@electron/packager');

async function buildWindowsPortable() {
  const rootDir = path.resolve(__dirname, '..');
  const outDir = path.join(rootDir, 'dist');
  fs.mkdirSync(outDir, { recursive: true });

  console.log('[1/3] Packaging ScholarDock for Windows x64 (win32-x64)...');
  const appPaths = await packager({
    dir: rootDir,
    name: 'ScholarDock',
    platform: 'win32',
    arch: 'x64',
    out: outDir,
    overwrite: true,
    asar: false, // Keep pdf.worker.min.mjs & user customizable renderer files directly accessible
    prune: true,
    ignore: [
      /^\/\.git($|\/)/,
      /^\/dist($|\/)/,
      /^\/test($|\/)/,
      /^\/scripts($|\/)/,
      /^\/check-.*\.cjs$/i,
      /\.map$/i,
      /node_modules\/sql\.js\/dist\/(?!sql-wasm-inline\.js$)/i,
      /node_modules\/pdfjs-dist\/build\/pdf\.(?!min\.mjs$|worker\.min\.mjs$)/i,
      /node_modules\/pdfjs-dist\/legacy($|\/)/i,
      /node_modules\/marked\/lib\/(?!marked\.umd\.js$)/i,
    ],
  });

  const builtDir = appPaths[0];
  console.log('[2/3] Packaged directory ready:', builtDir);

  // Copy Chinese QuickStart README right into the root next to ScholarDock.exe
  const readmeSrc = path.join(rootDir, 'README.md');
  if (fs.existsSync(readmeSrc)) {
    fs.copyFileSync(readmeSrc, path.join(builtDir, '使用说明_README.md'));
  }

  const zipName = 'ScholarDock-win32-x64-portable.zip';
  const zipPath = path.join(outDir, zipName);
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

  console.log('[3/3] Creating Windows portable ZIP archive...');
  if (process.platform === 'win32') {
    execFileSync('tar.exe', ['-a', '-c', '-f', zipPath, path.basename(builtDir)], {
      cwd: outDir,
    });
  } else {
    execFileSync('zip', ['-r', '-q', zipPath, path.basename(builtDir)], {
      cwd: outDir,
    });
  }

  const stat = fs.statSync(zipPath);
  console.log(`Done! ${zipPath} (${(stat.size / (1024 * 1024)).toFixed(1)} MB)`);
}

buildWindowsPortable().catch((err) => {
  console.error('Packaging failed:', err);
  process.exit(1);
});
