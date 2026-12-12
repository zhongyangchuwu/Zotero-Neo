import type { MainWindow } from '../core/contracts';
import { CleanupFailure, CleanupScope } from '../core/cleanup';
import {
  currentMainItemCursorRef,
  installMainRenderedItemDecoration,
  type MainRenderedItemDecoration,
} from '../toolkit/main';
import type { InteractionAppearanceSource } from './interaction-appearance';
import type { ItemRef } from '../core/item-ref';

export interface MainVisualRange {
  readonly first: number;
  readonly last: number;
  readonly count: number;
}

export interface MainItemDecorationProjection {
  has(ref: ItemRef): boolean;
  visualRange(): MainVisualRange | undefined;
}

export interface MainItemDecorationRegistration {
  refresh(): void;
  dispose(): void;
}

const DECORATION_CLASSES = [
  'zotero-neo-cursor',
  'zotero-neo-selection',
  'zotero-neo-visual',
  'zotero-neo-visual-first',
  'zotero-neo-visual-last',
] as const;

type DecorationClass = (typeof DECORATION_CLASSES)[number];

interface MainItemDecorationState {
  readonly cursor: boolean;
  readonly selection: boolean;
  readonly visual: boolean;
  readonly visualFirst: boolean;
  readonly visualLast: boolean;
}

export function itemDecorationClasses(state: MainItemDecorationState): DecorationClass[] {
  const classes: DecorationClass[] = [];
  if (state.cursor) classes.push('zotero-neo-cursor');
  if (state.selection) classes.push('zotero-neo-selection');
  if (state.visual) {
    classes.push('zotero-neo-visual');
    if (state.visualFirst) classes.push('zotero-neo-visual-first');
    if (state.visualLast) classes.push('zotero-neo-visual-last');
  }
  return classes;
}

/** The Main session owns the renderer. One pending render always projects the latest tree. */
export function installItemDecoration(
  window: MainWindow,
  projection: () => MainItemDecorationProjection | null,
  appearance: InteractionAppearanceSource,
  ownerIsCurrent: () => boolean,
): MainItemDecorationRegistration {
  const scope = new CleanupScope();
  const current = () => !scope.disposed && ownerIsCurrent();
  let decoration: MainRenderedItemDecoration | undefined;
  let pending: { id?: number } | undefined;

  function refresh() {
    if (pending || !decoration || !current()) return;
    const request: { id?: number } = {};
    pending = request;
    request.id = window.setTimeout(() => {
      if (pending !== request || !current()) return;
      pending = undefined;
      const marks = projection();
      const visual = marks?.visualRange();
      const cursor = currentMainItemCursorRef(window);
      decoration?.render(appearance.appearance, (row, ref) => {
        if (!ref) return;
        const active =
          visual !== undefined && row !== undefined && row >= visual.first && row <= visual.last;
        return itemDecorationClasses({
          cursor: cursor?.itemID === ref.itemID && cursor.libraryID === ref.libraryID,
          selection: marks?.has(ref) ?? false,
          visual: active,
          visualFirst: active && row === visual.first,
          visualLast: active && row === visual.last,
        });
      });
    }, 0);
    if (scope.disposed) window.clearTimeout(request.id);
  }
  function dispose() {
    const failure = new CleanupFailure();
    scope.dispose(failure);
    failure.rethrow();
  }
  try {
    scope.add(appearance.observe(refresh));
    const initial = appearance.appearance;
    if (current()) {
      const renderer = installMainRenderedItemDecoration(
        window,
        initial,
        DECORATION_CLASSES,
        refresh,
      );
      scope.add(renderer.dispose);
      decoration = renderer;
      scope.add(() => {
        const request = pending;
        pending = undefined;
        if (request) window.clearTimeout(request.id);
      });
    }
    if (current()) refresh();
    else dispose();
    return { refresh, dispose };
  } catch (error) {
    scope.dispose();
    throw error;
  }
}
