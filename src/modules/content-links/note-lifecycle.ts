import { CleanupScope } from '../../core/cleanup';
import type { MainWindow } from '../../core/contracts';
import { isDeadObject } from '../../platform/cross-compartment';
import { installNoteLinks, openSafeURI } from '../../toolkit';

/** A native editor has one document lifetime for both focus keys and link gestures. */
export function createNoteEditors(
  owner: MainWindow,
  focus: (event: KeyboardEvent) => void,
  reportError: (error: unknown) => void,
) {
  const mounted = new Map<Window, { document: Document; cleanup: CleanupScope; links: boolean }>();
  let retired = false;
  const owns = (window: Window, document?: Document) => {
    const entry = mounted.get(window);
    return (
      !retired &&
      !!entry &&
      !isDeadObject(window) &&
      entry.document === window.document &&
      (!document || entry.document === document)
    );
  };
  const release = (window: Window): void => {
    const entry = mounted.get(window);
    mounted.delete(window);
    entry?.cleanup.dispose();
  };
  return {
    owns,
    sync(editors: readonly Window[]): void {
      for (const window of mounted.keys())
        if (!editors.includes(window) || !owns(window)) release(window);
      for (const window of editors) {
        if (retired) return;
        if (isDeadObject(window)) continue;
        let entry = mounted.get(window);
        if (!entry) {
          const { document } = window;
          const cleanup = new CleanupScope();
          entry = { document, cleanup, links: false };
          mounted.set(window, entry);
          try {
            cleanup.addEventListener(
              document,
              'keydown',
              (event) => {
                if (!cleanup.disposed && owns(window, document)) focus(event as KeyboardEvent);
              },
              true,
            );
          } catch (error) {
            if (mounted.get(window) === entry) release(window);
            reportError(error);
            continue;
          }
        }
        if (entry.links || entry.cleanup.disposed || !owns(window)) continue;
        // Link support is optional; failure cannot take the editor's focus route down with it.
        entry.links = true;
        try {
          const { cleanup } = entry;
          cleanup.add(
            installNoteLinks(
              window,
              (uri) => !cleanup.disposed && owns(window) && openSafeURI(uri, owner),
            ),
          );
        } catch (error) {
          entry.links = false;
          reportError(error);
        }
      }
    },
    dispose(): void {
      retired = true;
      for (const window of mounted.keys()) release(window);
    },
  };
}
