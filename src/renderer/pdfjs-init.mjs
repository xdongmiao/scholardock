import * as pdfjsLib from '../../node_modules/pdfjs-dist/build/pdf.min.mjs';

// pdf_viewer.mjs reads the core library from globalThis while it is evaluated.
// Keep this bootstrap as the single renderer-owned bridge to the bundled PDF.js
// build. It deliberately contains no Zotero integration or protocol handling.
globalThis.pdfjsLib = pdfjsLib;
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  '../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

export const PDF_CMAP_URL = new URL(
  '../../node_modules/pdfjs-dist/cmaps/',
  import.meta.url
).toString();
export const PDF_STANDARD_FONT_URL = new URL(
  '../../node_modules/pdfjs-dist/standard_fonts/',
  import.meta.url
).toString();
export { pdfjsLib };
