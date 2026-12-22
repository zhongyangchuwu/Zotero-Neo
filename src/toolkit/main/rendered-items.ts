import type { MainWindow } from '../../core/contracts';
import { CleanupFailure, CleanupScope } from '../../core/cleanup';
import type { ItemRef } from '../../core/item-ref';
import { mainItemRefAtRow, mainLibraryElement, mainPane } from './host';

export interface MainItemMarkerStyle {
  readonly colors: { readonly selectionMarker: string; readonly visualMarker: string };
  readonly marker: {
    readonly width: number;
    readonly radius: number;
    readonly selectionLeft: number;
    readonly visualLeft: number;
  };
}

export interface MainRenderedItemDecoration {
  render(
    appearance: MainItemMarkerStyle,
    classes: (index: number | undefined, ref: ItemRef | undefined) => readonly string[] | undefined,
  ): void;
  dispose(): void;
}

function decorationCss({ colors, marker }: MainItemMarkerStyle): string {
  return `
.row.zotero-neo-selection::before,
.row.zotero-neo-visual::after {
  content: '';
  position: absolute;
  width: ${marker.width}px;
  pointer-events: none;
  z-index: 4;
}
.row.zotero-neo-selection::before {
  left: ${marker.selectionLeft}px;
  top: 2px;
  bottom: 2px;
  border-radius: ${marker.radius}px;
  background: ${colors.selectionMarker};
}
.row.zotero-neo-visual::after {
  left: ${marker.visualLeft}px;
  top: 0;
  bottom: 0;
  background: ${colors.visualMarker};
}
.row.zotero-neo-visual-first::after {
  top: 2px;
  border-radius: ${marker.radius}px ${marker.radius}px 0 0;
}
.row.zotero-neo-visual-last::after {
  bottom: 2px;
  border-radius: 0 0 ${marker.radius}px ${marker.radius}px;
}
.row.zotero-neo-visual-first.zotero-neo-visual-last::after {
  border-radius: ${marker.radius}px;
}
`;
}

/** Owns virtual row discovery, replacement/scroll listeners, and native DOM decoration. */
export function installMainRenderedItemDecoration(
  window: MainWindow,
  appearance: MainItemMarkerStyle,
  names: readonly string[],
  onChange: () => void,
): MainRenderedItemDecoration {
  let mounted: { root: HTMLElement | null; cleanup: CleanupScope } | undefined;
  let disposed = false;
  let renderedAppearance = appearance;
  const doc = window.document;
  const style = doc.createElementNS('http://www.w3.org/1999/xhtml', 'style') as HTMLStyleElement;
  const rows = (target: HTMLElement | null | undefined): HTMLElement[] =>
    target ? ([...target.querySelectorAll('.row[id*="-row-"]')] as HTMLElement[]) : [];
  const observer = (listener: MutationCallback): MutationObserver | null => {
    try {
      return new window.MutationObserver(listener);
    } catch {
      return null;
    }
  };
  const releaseRoot = (): void => {
    const previous = mounted;
    mounted = undefined;
    if (!previous) return;
    const failure = new CleanupFailure();
    previous.cleanup.dispose(failure);
    for (const row of rows(previous.root)) failure.run(() => row.classList.remove(...names));
    failure.rethrow();
  };
  const syncRoot = (): void => {
    const view = mainPane(window)?.itemsView;
    const table = view?.tree?._topDiv;
    const root =
      table?.querySelectorAll && table.isConnected !== false
        ? table
        : (view?.id && mainLibraryElement(window, view.id)) || null;
    if (mounted?.root === root) return;
    releaseRoot();
    if (disposed) return;
    const cleanup = new CleanupScope();
    mounted = { root, cleanup };
    const refresh = () => {
      if (!cleanup.disposed) onChange();
    };
    const watch = (node: Node, options: MutationObserverInit) => {
      const changes = observer(refresh);
      if (!changes) return;
      try {
        changes.observe(node, options);
      } finally {
        cleanup.add(() => changes.disconnect());
      }
    };
    try {
      const parent = root?.parentElement ?? mainLibraryElement(window, 'zotero-items-tree');
      if (parent) watch(parent, { childList: true, subtree: !root });
      if (!root || cleanup.disposed) return;
      cleanup.addEventListener(root, 'scroll', refresh, true);
      if (!cleanup.disposed)
        watch(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['id'] });
    } catch (error) {
      if (mounted?.cleanup === cleanup) mounted = undefined;
      cleanup.dispose();
      throw error;
    }
  };
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    const failure = new CleanupFailure();
    failure.run(releaseRoot);
    failure.run(() => style.remove());
    failure.rethrow();
  };
  try {
    style.id = 'zotero-neo-main-item-state-style';
    style.textContent = decorationCss(appearance);
    const parent = doc.head ?? doc.documentElement;
    if (typeof parent.append === 'function') parent.append(style);
    else parent.appendChild(style);
    syncRoot();
  } catch (error) {
    try {
      dispose();
    } catch {
      // All acquired resources were attempted; the installation error remains authoritative.
    }
    throw error;
  }
  return {
    render(nextAppearance, classes): void {
      if (disposed) return;
      if (renderedAppearance !== nextAppearance) {
        renderedAppearance = nextAppearance;
        style.textContent = decorationCss(nextAppearance);
      }
      syncRoot();
      for (const row of rows(mounted?.root)) {
        const match = /-row-(\d+)$/.exec(row.id);
        const index = match ? Number(match[1]) : undefined;
        const ref = index === undefined ? undefined : mainItemRefAtRow(window, index);
        const desired = classes(index, ref);
        if (disposed) return;
        for (const name of names) row.classList.toggle(name, desired?.includes(name) ?? false);
      }
    },
    dispose,
  };
}
