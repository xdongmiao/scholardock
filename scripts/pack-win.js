'use strict';

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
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
  const outDir = path.join(rootDir, 'dist', require('../package.json').version);
  fs.mkdirSync(outDir, { recursive: true });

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

  const zipName = 'ScholarDock-win32-x64-portable.zip';
  const zipPath = path.join(outDir, zipName);
  const stagedZip = path.join(outDir, 'ScholarDock-' + process.pid + '.partial.zip');

  console.log('[3/3] Creating Windows portable ZIP archive...');
  if (process.platform === 'win32') {
    execFileSync('tar.exe', ['-a', '-c', '-f', stagedZip, path.basename(builtDir)], {
      cwd: outDir,
    });
  } else {
    execFileSync('zip', ['-r', '-q', stagedZip, path.basename(builtDir)], {
      cwd: outDir,
    });
  }

  fs.renameSync(stagedZip, zipPath);
  const stat = fs.statSync(zipPath);
  console.log(`Done! ${zipPath} (${(stat.size / (1024 * 1024)).toFixed(1)} MB)`);
}

module.exports = { windowsIgnore };

if (require.main === module)
  buildWindowsPortable().catch((err) => {
    console.error('Packaging failed:', err);
    process.exit(1);
  });
