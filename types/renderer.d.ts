// The main window is sandboxed. Only the preload bridge and bundled preview
// libraries are available on the production window.
interface Window {
  scholarDock: import('../src/main/preload.js').ScholarDockBridge;
  marked: { parse(markdown: string): string };
  DOMPurify: { isSupported: boolean; sanitize(html: string, policy: object): DocumentFragment };
  __scholarDockReady?: boolean;
  __scholarDockDebug?: object;
  __scholarDockAnnotations?: ReturnType<typeof import('../src/renderer/annotations.mjs').createAnnotationsController>;
  __scholarDockRenderPaperList?: () => void;
  __scholarDockOpenPaperVariant?: (paper: object) => Promise<void> | undefined;
  __scholarDockTheme?: ReturnType<typeof import('../src/renderer/theme.mjs').setupTheme>;
}
