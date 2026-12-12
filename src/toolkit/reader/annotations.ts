import { cloneInto, isDeadObject } from '../../platform/cross-compartment';
import type { ReaderRuntime } from './contracts';
import type { NativeReaderAnnotationRuntime, NativeReaderRuntime } from './private-types';
import { readerIsClosed, readerWindow } from './host';
import type { ReaderNativeNavigation } from './history-bridge';
import { readerPresentationView } from './presentation';
import { visibleElement } from './visibility';

export interface ReaderAnnotationDraft {
  readonly type: 'highlight' | 'underline';
  readonly color: string;
  readonly text: string;
  readonly position?: unknown;
  readonly sortIndex?: string;
  readonly pageLabel?: string;
}

/** Persist one resolved attachment annotation and return its native key. */
async function saveAnnotation(
  libraryID: number,
  attachmentID: number,
  draft: ReaderAnnotationDraft,
): Promise<string> {
  const item = new Zotero.Item('annotation');
  item.libraryID = libraryID;
  item.parentID = attachmentID;
  item.annotationType = draft.type;
  item.annotationColor = draft.color;
  item.annotationText = draft.text;
  item.annotationComment = '';
  item.annotationIsExternal = false;
  if (draft.sortIndex) item.annotationSortIndex = draft.sortIndex;
  if (draft.pageLabel) item.annotationPageLabel = draft.pageLabel;
  if (draft.position)
    item.annotationPosition =
      typeof draft.position === 'string' ? draft.position : JSON.stringify(draft.position);
  const saved = await item.save();
  if (
    !Number.isSafeInteger(saved) ||
    saved !== item.id ||
    item.id <= 0 ||
    !item.key ||
    item.libraryID !== libraryID ||
    item.parentID !== attachmentID
  )
    throw new Error('Zotero did not return the new attachment annotation');
  return item.key;
}

/** The identity is the original record under this attachment, not a Reader selection or a bare key. */
function annotationStore(parent: Zotero.Item) {
  const { id, libraryID } = parent;
  const live = () =>
    Zotero.Items.get(id) === parent &&
    parent.id === id &&
    parent.libraryID === libraryID &&
    !parent.deleted &&
    parent.isAttachment();
  const get = (key: string) => {
    const item = Zotero.Items.getByLibraryAndKey(libraryID, key);
    return item &&
      item.libraryID === libraryID &&
      item.key === key &&
      item.parentID === id &&
      item.isAnnotation() &&
      !item.deleted
      ? item
      : null;
  };
  const writable = (key: string, item: Zotero.Item, operation: 'edit' | 'erase') =>
    live() &&
    get(key) === item &&
    !item.annotationIsExternal &&
    item.isEditable(operation) === true &&
    !item.hasChanged();

  // Wait for any native writer before staging a field on the shared, cached Zotero.Item.
  const update = async (
    key: string,
    item: Zotero.Item,
    field: 'annotationColor' | 'annotationComment',
    previous: string,
    value: string,
    allowed: () => boolean,
  ) => {
    let staged = false;
    try {
      return await Zotero.DB.executeTransaction(async () => {
        if (!writable(key, item, 'edit') || (item[field] ?? '') !== previous || !allowed())
          return false;
        staged = true;
        item[field] = value;
        if ((await item.save({ skipSelect: true })) !== true)
          throw new Error('Zotero refused the annotation edit');
        return true;
      });
    } catch (error) {
      if (staged && item[field] === value) item[field] = previous;
      throw error;
    }
  };
  return { get, live, writable, update };
}

/** Bind once per command. Catalog entries are live, the parent and native Reader cannot be rebound. */
export function readerAnnotationSource(reader: ReaderRuntime) {
  const internal = (reader as NativeReaderRuntime)._internalReader;
  const parent = reader.itemID && Zotero.Items.get(reader.itemID);
  if (!parent || parent.id !== reader.itemID || !parent.isAttachment() || parent.deleted)
    return null;
  const store = annotationStore(parent);
  let catalog: readonly NativeReaderAnnotationRuntime[] | undefined;
  const positions = new Map<string, number>();
  const allows = (key?: string) => {
    const state = internal?._state;
    if (
      !state ||
      state.readOnly ||
      (reader as NativeReaderRuntime)._internalReader !== internal ||
      reader.itemID !== parent.id
    )
      return false;
    if (!key) return true;
    if (catalog !== state.annotations) {
      positions.clear();
      catalog = state.annotations;
      if (catalog) {
        for (let index = 0; index < catalog.length; index++) {
          const id = catalog[index].id;
          if (id) positions.set(id, index);
        }
      }
    }
    const index = positions.get(key);
    if (index === undefined) return true;
    const entry = catalog?.[index];
    return entry?.id === key && !entry.readOnly;
  };
  return {
    get: store.get,
    /** Admit the whole PDF selection together. Teardown cannot strand half of it. */
    create(drafts: readonly ReaderAnnotationDraft[]) {
      if (!allows()) throw new Error('Reader annotations are read-only');
      return Zotero.DB.executeTransaction(async () => {
        let first: string | undefined;
        for (const draft of drafts) {
          if (!store.live() || parent.isEditable() !== true)
            throw new Error('Attachment is unavailable');
          const key = await saveAnnotation(parent.libraryID, parent.id, draft);
          first ??= key;
        }
        return first;
      });
    },
    recolor(
      key: string,
      item: Zotero.Item,
      previous: string,
      color: string,
      current: () => boolean,
    ) {
      return store.update(
        key,
        item,
        'annotationColor',
        previous,
        color,
        () => allows(key) && current(),
      );
    },
    async erase(key: string, item: Zotero.Item, current: () => boolean) {
      const selected = internal?._state?.selectedAnnotationIDs;
      if (!store.writable(key, item, 'erase') || !allows(key) || !current()) return null;
      if ((await item.eraseTx()) !== undefined)
        throw new Error('Zotero refused annotation deletion');
      // The native notifier removes the record but can leave its ID selected.
      // Retire only the selection which submitted this erase, never its successor.
      return () => {
        const window = readerWindow(reader);
        if (
          !window ||
          !internal ||
          !selected ||
          selected[0] !== key ||
          internal._state?.selectedAnnotationIDs !== selected ||
          (reader as NativeReaderRuntime)._internalReader !== internal ||
          reader.itemID !== parent.id
        )
          return;
        const replacement = store.get(key);
        if (replacement && replacement !== item) return;
        const remaining = Array.from(selected).filter((id) => id !== key);
        internal.setSelectedAnnotations?.(cloneInto(remaining, window));
      };
    },
  };
}

interface NativeSaveQueue {
  readonly _unsavedAnnotations?: ReadonlyMap<string, NativeReaderAnnotationRuntime | null>;
  readonly _savingInProgress?: boolean;
  _lastSaveTime?: number;
  _triggerSaving?(): Promise<void>;
}

/**
 * A busy native writer resumes in the iframe, which no longer exists after pagehide.
 * Capture only the accepted comment, never a DOM draft or a replayable annotation
 * blob. Serialize behind the original save; a competing edit or replacement wins.
 */
async function finishComment(parent: Zotero.Item, key: string, comment: string): Promise<void> {
  const store = annotationStore(parent);
  const item = store.get(key);
  if (!item) return;
  const previous = item.annotationComment ?? '';
  if (previous !== comment)
    await store.update(key, item, 'annotationComment', previous, comment, () => true);
}

/** Expire the native debounce while live. Only a retiring iframe can relinquish a busy tail. */
export async function flushReaderAnnotations(
  reader: ReaderRuntime,
  exit: 'blur' | 'pagehide' | 'dispose',
): Promise<void> {
  const internal = (reader as NativeReaderRuntime)._internalReader;
  if (!internal || isDeadObject(internal)) return;
  const queue = (internal as { readonly _annotationManager?: NativeSaveQueue })._annotationManager;
  if (
    !queue?._unsavedAnnotations?.size ||
    typeof queue._lastSaveTime !== 'number' ||
    !queue._triggerSaving
  )
    return;
  if (
    queue._savingInProgress &&
    (exit === 'pagehide' || (exit === 'dispose' && readerIsClosed(reader)))
  ) {
    const parent = reader.itemID && Zotero.Items.get(reader.itemID);
    if (!parent || !parent.isAttachment() || parent.deleted || internal._state?.readOnly) return;
    const pending: Promise<void>[] = [];
    for (const [key, edit] of queue._unsavedAnnotations) {
      if (edit?.id !== key || edit.readOnly || typeof edit.comment !== 'string') continue;
      pending.push(finishComment(parent, key, edit.comment));
    }
    await Promise.all(pending);
    return;
  }
  queue._lastSaveTime = 0;
  await queue._triggerSaving();
}

export function selectedAnnotationIDs(reader: ReaderRuntime): readonly string[] {
  return (reader as NativeReaderRuntime)._internalReader?._state?.selectedAnnotationIDs ?? [];
}

/** Returns the native catalog, or null before the host has published it. */
export function readerLoadedAnnotationIDs(reader: ReaderRuntime): ReadonlySet<string> | null {
  const annotations = (reader as NativeReaderRuntime)._internalReader?._state?.annotations;
  if (!annotations) return null;
  const ids = new Set<string>();
  for (const annotation of annotations) {
    if (annotation.id) ids.add(annotation.id);
  }
  return ids;
}

export function setAnnotationColorFilter(
  reader: ReaderRuntime,
  colors: readonly string[],
): boolean {
  const window = readerWindow(reader);
  if (!window || isDeadObject(window)) return false;
  const internal = (reader as NativeReaderRuntime)._internalReader;
  if (!internal || isDeadObject(internal) || typeof internal.setFilter !== 'function') return false;
  internal.setFilter(cloneInto({ colors }, window));
  return true;
}

/** Reports native selection settlement, or routes its navigation through the admitted owner. */
export function selectReaderAnnotation(
  reader: ReaderRuntime,
  key: string,
  navigation?: ReaderNativeNavigation,
): unknown {
  const window = readerWindow(reader);
  const internal = (reader as NativeReaderRuntime)._internalReader;
  if (!window || !internal) return { kind: 'unavailable' };
  if (internal.setSelectedAnnotations) {
    const before = internal._state?.selectedAnnotationIDs ?? [];
    internal.setSelectedAnnotations(cloneInto([key], window));
    const selected = internal._state?.selectedAnnotationIDs;
    if (!selected || (before.length === 1 && before[0] === key)) return { kind: 'unchanged' };
    return selected.length === 1 && selected[0] === key
      ? { kind: 'completed', evidence: 'settled-change' }
      : { kind: 'unchanged' };
  }
  if (!internal.navigate) return { kind: 'unavailable' };
  const request = cloneInto({ annotationID: key }, window);
  if (navigation) {
    navigation.bindRequest(request);
    return navigation.navigate(request);
  }
  return internal.navigate(request);
}

type CommentFocusAttempt = HTMLElement | 'pending' | 'readOnly' | 'unavailable' | 'cancelled';

/** The pinned Reader renders both sidebar and split popups in its outer UI document. */
export function readerAnnotationCommentFocus(
  reader: ReaderRuntime,
  pdfWindow: Window,
  key: string,
): (() => CommentFocusAttempt) | null {
  const window = readerWindow(reader);
  const internal = (reader as NativeReaderRuntime)._internalReader;
  if (!window || !internal || isDeadObject(window) || !/^[a-z0-9_-]+$/i.test(key)) return null;
  const document = window.document;
  const primary = readerPresentationView(reader, true)?._iframeWindow === pdfWindow;
  const view = readerPresentationView(reader, primary);
  if (!view || view._iframeWindow !== pdfWindow) return null;
  let selected = internal._state?.selectedAnnotationIDs;
  let catalog: readonly NativeReaderAnnotationRuntime[] | undefined;
  let annotation: NativeReaderAnnotationRuntime | undefined;
  return (): CommentFocusAttempt => {
    if (
      readerIsClosed(reader) ||
      readerWindow(reader) !== window ||
      isDeadObject(window) ||
      isDeadObject(document) ||
      window.document !== document ||
      (reader as NativeReaderRuntime)._internalReader !== internal ||
      isDeadObject(internal) ||
      isDeadObject(view) ||
      readerPresentationView(reader, primary) !== view ||
      view._iframeWindow !== pdfWindow
    )
      return 'cancelled';
    const state = internal._state;
    if (state?.selectedAnnotationIDs !== selected) return 'cancelled';
    if (state?.readOnly) return 'readOnly';
    // AnnotationManager publishes fresh arrays; don't rescan while waiting on React.
    if (state?.annotations !== catalog) {
      catalog = state?.annotations;
      annotation = undefined;
      for (const candidate of catalog ?? []) {
        if (candidate.id !== key) continue;
        annotation = candidate;
        break;
      }
    }
    // Newly saved annotations reach the Reader through Zotero's item notification.
    if (!annotation) return 'pending';
    if (annotation.readOnly) return 'readOnly';
    if (annotation._hidden || annotation.type === 'ink') return 'unavailable';

    const sidebarOpen = state?.sidebarOpen === true && state.sidebarView === 'annotations';
    if (annotation.type === 'text' && !sidebarOpen) {
      // Native text annotations expose their separate comment only in the sidebar.
      if (!internal.setSidebarView || !internal.toggleSidebar) return 'unavailable';
      internal.setSidebarView('annotations');
      internal.toggleSidebar(true);
      return 'pending';
    }
    if (selected?.length !== 1 || selected[0] !== key) {
      if (!internal.setSelectedAnnotations) return 'unavailable';
      // Omit triggeredFromView so Zotero doesn't schedule an unscoped autofocus.
      // Selection updates the native annotation card and closes any prior popup.
      internal.setSelectedAnnotations(cloneInto([key], window));
      selected = internal._state?.selectedAnnotationIDs;
      if (selected?.length !== 1 || selected[0] !== key) return 'unavailable';
      return 'pending';
    }
    const popup = primary ? state?.primaryViewAnnotationPopup : state?.secondaryViewAnnotationPopup;
    if (!sidebarOpen && popup?.annotation.id !== key) {
      // This is the same native popup opener used by Zotero's PDF/DOM Enter handling.
      if (!view._openAnnotationPopup) return 'unavailable';
      view._openAnnotationPopup();
      return 'pending';
    }
    const container = sidebarOpen
      ? `#annotations [data-sidebar-annotation-id="${key}"]`
      : `.${primary ? 'primary' : 'secondary'}-view .annotation-popup`;
    const input = document.querySelector<HTMLElement>(
      `${container} .comment .content[id="${key}"][role="textbox"][contenteditable="true"]:not([aria-readonly="true" i])`,
    );
    // Connected but hidden React trees are not ready; only settle once focus can land.
    return input && visibleElement(window, input) ? input : 'pending';
  };
}
