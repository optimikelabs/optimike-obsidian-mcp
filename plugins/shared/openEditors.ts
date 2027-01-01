/** Longest wait for Obsidian to finish saving what someone just typed. */
export const EDITOR_SETTLE_WAIT_MS = 3_000;
const EDITOR_POLL_MS = 20;

/** The parts of an Obsidian file view (or of a note edited inside a Canvas card) that say whether its text reached the disk. */
type OpenEditor = {
  file?: { path?: string } | null;
  dirty?: boolean;
  savePromise?: unknown;
  save?: () => unknown;
  saveImmediately?: () => unknown;
  requestSave?: { run?: () => unknown };
  _pendingSave?: { cancel?: () => unknown };
  isPlaintext?: boolean;
  lastSavedData?: string | null;
  setData?: (content: string, clear: boolean) => void;
};

function openEditors(app: unknown, paths?: readonly string[]): OpenEditor[] {
  const workspace = (app as { workspace?: { iterateAllLeaves?: (visit: (leaf: { view?: unknown }) => void) => void; activeEditor?: unknown } }).workspace;
  const found = new Set<OpenEditor>();
  const keep = (view: unknown) => {
    const path = (view as OpenEditor | null | undefined)?.file?.path;
    if (path && (!paths || paths.includes(path))) found.add(view as OpenEditor);
  };
  workspace?.iterateAllLeaves?.((leaf) => keep(leaf.view));
  // A note edited inside a Canvas card has no leaf of its own.
  keep(workspace?.activeEditor);
  return [...found];
}
const unsaved = (view: OpenEditor) => view.dirty === true || !!view.savePromise;

/**
 * Obsidian saves an open file two seconds after the first unsaved change, over whatever the file holds by then.
 * Call this in the same synchronous step as the write: it returns the file someone is still editing, if any. For the
 * others it drops a leftover save timer, so that a change typed from now on is saved two seconds later, not at once.
 */
export function fileBeingEdited(app: unknown, paths?: readonly string[]): string | null {
  for (const view of openEditors(app, paths)) {
    if (unsaved(view)) return view.file!.path!;
    view._pendingSave?.cancel?.();
  }
  return null;
}

/**
 * Obsidian merges what is typed into a note it reloads, but reloads a Canvas or a Base over it. Show those the new
 * content in the same synchronous step as the write: the next change then starts from it. Returns the way back.
 */
export function showWrittenContent(app: unknown, path: string, before: string, next: string): () => void {
  const show = (from: string, to: string) => {
    for (const view of openEditors(app, [path])) {
      if (view.isPlaintext !== false || view.lastSavedData !== from || unsaved(view) || !view.setData) continue;
      try { view.lastSavedData = to; view.setData(to, false); } catch { view.lastSavedData = from; }
    }
  };
  show(before, next);
  return () => show(next, before);
}

/** Lets Obsidian save what is typed in these files now, for three seconds at most. The caller then compares the file again. */
export async function finishEditorSaves(app: unknown, paths?: readonly string[], waitMs = EDITOR_SETTLE_WAIT_MS): Promise<void> {
  const until = Date.now() + waitMs;
  for (;;) {
    const waiting = openEditors(app, paths).filter(unsaved);
    if (!waiting.length || Date.now() >= until) return;
    for (const view of waiting) {
      // Two panes with their own changes to one file: saving both at once would make the second erase the first.
      if (view.savePromise || waiting.some((other) => other !== view && other.file?.path === view.file?.path)) continue;
      // Not awaited here: a save that never ends must not hold the request beyond the limit.
      void Promise.resolve(view.requestSave?.run ? view.requestSave.run() : view.save?.()).catch(() => undefined);
      // The old timer would save the next key almost at once, over the write this prepares.
      view._pendingSave?.cancel?.();
    }
    await new Promise((resolve) => setTimeout(resolve, EDITOR_POLL_MS));
  }
}
