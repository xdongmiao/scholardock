'use strict';

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { createRelease, portableName } = require('./release-files');
const { packager } = require('@electron/packager');

const windowsIgnore = [
  /^\/(?:eslint\.config\.mjs|tsconfig\.json|\.prettierrc\.json|package-lock\.json)$/,
  /^\/\.git(?:ignore|attributes)?($|\/)/,
  /^\/(?:test|scripts|types|dist|dist-debug)($|\/)/,
  /^\/check-.*\.cjs$/i,
  /\.(?:map|d\.ts|d\.mts|d\.cts|lib)$/i,
  /\/node_modules\/(?:@napi-rs|@types|@electron|@malept|@sindresorhus|@szmarczak|@xmldom|\.cache|\.bin|\.package-lock\.json)($|\/)/i,
  /\/node_modules\/koffi\/(?:src|vendor|doc|lib|cnoke\.cjs)($|\/)/i,
  /\/node_modules\/dompurify\/dist\/(?!purify\.min\.js$)/i,
  /\/node_modules\/yaml\/(?:browser|bin\.mjs)($|\/)/i,
  /\/node_modules\/sql\.js\/dist\/(?!sql-wasm-inline\.js$)/i,
  /\/node_modules\/pdfjs-dist\/build\/(?!pdf\.(?:min|worker\.min)\.mjs$)/i,
  /\/node_modules\/pdfjs-dist\/(?:legacy|types|image_decoders)($|\/)/i,
  /\/node_modules\/pdfjs-dist\/web\/(?!pdf_viewer\.(?:css|mjs)$|images(?:\/|$))/i,
  /\/node_modules\/marked\/lib\/(?!marked\.umd\.js$)/i,
];

async function buildWindowsPortable() {
  const rootDir = path.resolve(__dirname, '..');
  const dist = path.join(rootDir, 'dist');
  const target = path.join(dist, require('../package.json').version);
  fs.mkdirSync(dist, { recursive: true });
  if (fs.existsSync(target)) throw new Error('该版本已经打包，请更新版本号或先移走原构建。' + target);
  const staged = fs.mkdtempSync(path.join(dist, '.building-'));
  try {
    const built = await buildApplication(rootDir, staged);
    console.log('[3/3] Creating and verifying both archives and SHA256SUMS.txt...');
    createRelease(staged, built);
    execFileSync(
      process.execPath,
      [path.join(__dirname, 'verify-win.js'), path.join(staged, portableName), '--release'],
      { cwd: rootDir, windowsHide: true, stdio: 'inherit' }
    );
    fs.renameSync(staged, target);
    console.log('Verified release:', target);
  } finally {
    if (fs.existsSync(staged))
      fs.rmSync(staged, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
  }
}

async function buildApplication(rootDir, outDir) {
  console.log('[1/3] Packaging ScholarDock for Windows x64 (win32-x64)...');
  const appPaths = await packager({
    dir: rootDir,
    name: 'ScholarDock',
    platform: 'win32',
    arch: 'x64',
    // Verify cached binaries against the matching npm package, even when offline.
    download: { checksums: require('electron/checksums.json') },
    out: outDir,
    overwrite: true,
    asar: false, // Keep pdf.worker.min.mjs & user customizable renderer files directly accessible
    prune: true,
    ignore: windowsIgnore,
  });

  const builtDir = appPaths[0];
  console.log('[2/3] Packaged directory ready:', builtDir);

  // Koffi 3.5 places its actual JS loaders under src alongside the C++
  // sources. Ship only its standalone indirect loaders, retaining the depth
  // they use to locate @koromix, and direct both public entries to them.
  const koffi = path.join(builtDir, 'resources', 'app', 'node_modules', 'koffi');
  const runtime = path.join(koffi, 'runtime', 'koffi');
  fs.mkdirSync(runtime, { recursive: true });
  for (const ext of ['cjs', 'js']) {
    const loader = 'indirect.' + ext;
    fs.copyFileSync(
      path.join(rootDir, 'node_modules', 'koffi', 'src', 'koffi', loader),
      path.join(runtime, loader)
    );
    const target = './runtime/koffi/' + loader;
    const entry =
      ext === 'cjs'
        ? "module.exports = require('" + target + "');"
        : "export {default} from '" + target + "'; export * from '" + target + "';";
    for (const base of ['index', 'indirect']) {
      fs.writeFileSync(path.join(koffi, base + '.' + ext), entry + '\n');
    }
  }

  // Copy Chinese QuickStart README right into the root next to ScholarDock.exe
  const readmeSrc = path.join(rootDir, 'README.md');
  if (fs.existsSync(readmeSrc)) {
    fs.copyFileSync(readmeSrc, path.join(builtDir, '使用说明_README.md'));
  }

  return builtDir;
}

module.exports = { windowsIgnore };

if (require.main === module)
  buildWindowsPortable().catch((err) => {
    console.error('Packaging failed:', err);
    process.exit(1);
  });
