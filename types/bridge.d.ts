// Values crossing the isolated preload. No Electron objects are exposed.
export interface Attachment {
  attachmentKey: string;
  pdfPath?: string | null;
  exists?: boolean;
  title?: string;
  label?: string;
  variant?: string;
}
export interface Paper {
  id: string;
  title: string;
  canonicalPaperId?: string;
  baseTitle?: string;
  attachmentKey?: string;
  attachmentVariant?: string;
  attachmentLabel?: string;
  attachments?: Attachment[];
  pdfPath?: string | null;
  pdfExists?: boolean;
}
interface Binding {
  sessions?: Record<string, string>;
  lastPage?: number;
  scale?: string;
}
interface Library {
  items: Paper[];
  collections: object[];
  connected?: boolean;
  walWarning?: string | null;
}
type Bindings = Record<string, Binding>;
interface Annotation {
  id: string;
  paperId: string;
  page: number;
  attachmentKey?: string;
  text?: string;
  comment?: string;
  tags?: string[];
  color?: string;
  promoted?: boolean;
}
interface Snapshot {
  zoteroLibrary: Library & { connected: boolean; walWarning: string | null; annotations?: Annotation[] };
  localLibrary: Library;
  annotations: Annotation[];
  bindings: Bindings;
  zoteroPing: { running: boolean };
}
interface AiState {
  provider: string;
  url: string;
  contextReady: boolean;
  paperId?: string;
  paperContextEpoch?: number;
  allBindings?: Bindings;
  autoBound?: boolean;
}
interface Target {
  expectedProvider?: string;
  expectedEpoch?: number;
}
interface Provider {
  id: string;
  name: string;
  label: string;
}
type Config = Record<string, unknown>;
interface NoteOptions {
  expectedNotePath?: string;
  expectedNotesDir?: string;
  baseVersion?: string;
  conflictCopyPath?: string;
  conflictCopyVersion?: string;
}
interface Note {
  notePath: string;
  notesDir: string;
  content: string;
  diskVersion: string;
  conflictCopyPath?: string;
  conflictCopyVersion?: string;
}
interface Screen extends NoteOptions {
  paper: Paper;
  page: number;
  dataUrl: string;
}
interface PasteResult {
  confirmed: boolean;
  status?: string;
  provider?: string;
}
interface Result {
  ok: boolean;
  error?: string;
}
interface AppendedNote extends Note {
  appendedBlock: string;
  previousDiskVersion?: string;
  appendOnly?: boolean;
}
interface BindingResult {
  provider: string;
  binding: Binding;
  allBindings: Bindings;
}
interface OpenResult {
  note: Note;
  binding: Binding;
  legacyPosition?: { page: number; scale: string } | null;
  aiSwitch: { switched: boolean; mode?: string; paperContextEpoch?: number };
}

export interface ScholarDockBridge {
  bootstrap(): Promise<
    Snapshot & { config: Config; diagnostics: boolean; aiState: AiState; providers: Provider[] }
  >;
  notifyCloseFlushDone(result: Result): void;
  refreshLibrary(): Promise<Snapshot>;
  importPdfs(opts: {
    filePaths?: string[];
    copyFile?: boolean;
    collectionId?: string;
    keepAiHidden?: boolean;
  }): Promise<{ imported: Paper[]; localLibrary: Library }>;
  removeLocalItem(paperId: string): Promise<{ localLibrary: Library }>;
  updateLocalMeta(
    paperId: string,
    patch: Partial<Paper>
  ): Promise<{ updated: Paper | null; localLibrary: Library }>;
  upsertAnnotation(payload: Partial<Annotation>): Promise<Annotation>;
  deleteAnnotation(id: string): Promise<Result>;
  sendAnnotationToAi(payload: Annotation & Target & { mode: string }): Promise<PasteResult>;
  getPathForDroppedFile(file: File & { path?: string }): string;
  readNoteImage(src: string): Promise<string>;
  openNoteLink(url: string): Promise<Result>;
  readPdfBytes(pdfPath: string): Promise<Uint8Array>;
  openPaper(paper: Paper, openSeq: number, options?: NoteOptions): Promise<OpenResult>;
  reloadPaperNote(paper: Paper): Promise<Note>;
  updatePaperProgress(paperId: string, lastPage: number, scale: string): Promise<Binding>;
  revealFile(path: string): Promise<Result>;
  copyFilePath(path: string): Promise<Result>;
  saveNote(
    paper: Paper,
    content: string,
    options: NoteOptions
  ): Promise<Omit<Note, 'content'> & { conflict: boolean; recoveryPath?: string }>;
  appendNote(paper: Paper, block: string, options: NoteOptions): Promise<AppendedNote>;
  captureClipboardToNote(paper: Paper, page: number, options: NoteOptions): Promise<AppendedNote>;
  saveScreenshotToNoteOnly(payload: Screen): Promise<{ noteRes: AppendedNote }>;
  setAiBounds(rect: { x: number; y: number; width: number; height: number }): Promise<Result>;
  setAiVisible(visible: boolean): Promise<Result>;
  switchAiProvider(provider: string): Promise<AiState | null>;
  navigateAi(actionOrUrl: string): Promise<{ url: string } | null>;
  openAiExternal(): Promise<Result>;
  bindCurrentAiUrl(target: string | ({ paperId: string } & Target)): Promise<BindingResult>;
  unbindAiUrl(
    target: string | { paperId: string; startNewChat?: boolean }
  ): Promise<BindingResult | null>;
  retryBoundAiUrl(
    target: string | { paperId: string }
  ): Promise<{ url: string; provider: string } | null>;
  sendQuoteToAi(
    payload: Target & { paper: Paper; page: number; selectedText: string; mode: string }
  ): Promise<PasteResult>;
  sendScreenshotToAi(payload: Screen & Target & { alsoSaveToNote: boolean; caption?: string }): Promise<
    PasteResult & {
      noteRes: AppendedNote | null;
      noteError?: string;
      pasteError?: string;
      captionSkipped: boolean;
    }
  >;
  sendFullPdfToAi(
    payload: string | (Target & { pdfPath: string; paperId: string })
  ): Promise<PasteResult>;
  startPdfNativeDrag(pdfPath: string): void;
  changeNotesDir(options: {
    newNotesDir: string;
    migrate: boolean;
    patch: Config;
  }): Promise<{ config: Config; conflicts: object[]; migratedCount: number }>;
  updateConfig(patch: Config): Promise<Config>;
  pickDirectory(opts: {
    title: string;
    defaultPath?: string;
  }): Promise<{ canceled: boolean; dirPath?: string }>;
  onAiStateChanged(callback: (state: AiState) => void): () => void;
  onFlushBeforeClose(callback: () => void): () => void;
}
