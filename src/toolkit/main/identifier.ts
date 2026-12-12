import type { MainWindow } from '../../core/contracts';
import {
  activateLibraryTab,
  activateMainWindow,
  captureMainLibrary,
  focusMainItemsImmediately,
  mainLibraryElement,
  mainPane,
} from './host';

type IdentifierPanel = HTMLElement & { readonly state?: string };
type IdentifierButton = HTMLElement & { readonly disabled?: boolean };
type IdentifierWindow = MainWindow & {
  readonly Zotero_Lookup?: {
    showPanel?(): void;
    getActivePanel?(): Element | null;
  };
};

function identifierPanel(window: MainWindow): IdentifierPanel | null {
  return mainLibraryElement(window, 'zotero-lookup-panel') as IdentifierPanel | null;
}

/** Native lookup and its context menus own keys until the popup finishes closing. */
export function mainIdentifierLookupOwnsInput(window: MainWindow): boolean {
  const state = identifierPanel(window)?.state;
  return state === 'open' || state === 'showing' || state === 'hiding';
}

/**
 * Opens native identifier entry in the owner's Library tab without changing ScopeSet.
 *
 * Native lookup uses the first selected library and every selected collection. Refuse
 * ambiguous or read-only scopes rather than silently choosing a destination. Zotero
 * retains ownership of drafts, lookup, saving, progress, and popup cancellation.
 */
export function openMainIdentifierLookup(window: MainWindow): boolean {
  const current = captureMainLibrary(window);
  const panel = identifierPanel(window);
  const button = mainLibraryElement(window, 'zotero-tb-lookup') as IdentifierButton | null;
  const lookup = (window as IdentifierWindow).Zotero_Lookup;
  if (!panel || !button) return false;
  const input = lookup?.getActivePanel?.()?.querySelector<HTMLTextAreaElement>('textarea');
  if (!lookup?.showPanel || !input || panel.state === 'hiding') return false;

  const libraryIDs = mainPane(window)?.getSelectedLibraryIDs?.();
  const libraryID = libraryIDs?.[0];
  if (libraryIDs?.length !== 1 || !Number.isSafeInteger(libraryID) || !libraryID || libraryID < 1)
    return false;
  const library = Zotero.Libraries.get(libraryID);
  if (
    !library ||
    library.editable !== true ||
    button.disabled ||
    button.hasAttribute?.('disabled') ||
    !current() ||
    !activateLibraryTab(window)
  )
    return false;

  const ownsLookup = () => {
    const ids = mainPane(window)?.getSelectedLibraryIDs?.();
    return (
      current() &&
      identifierPanel(window) === panel &&
      ids?.length === 1 &&
      ids[0] === libraryID &&
      library.editable === true &&
      !button.disabled
    );
  };
  activateMainWindow(window);
  if (!ownsLookup()) return false;
  if (panel.state === 'open' || panel.state === 'showing') {
    // Focus, not select(), preserves an existing draft and its caret/range.
    input.focus();
    return true;
  }

  // Give native cancellation a Library focus target, without moving its Cursor.
  focusMainItemsImmediately(window);
  if (!ownsLookup()) return false;
  lookup.showPanel();
  return mainIdentifierLookupOwnsInput(window);
}
