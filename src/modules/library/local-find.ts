import type { Cleanup } from '../../core/cleanup';
import type { MainWindow } from '../../core/contracts';
import {
  bindCompositionState,
  compositionOwnsKey,
  type CompositionState,
} from '../../input/composition';
import { keyString } from '../../input/keys';
import { citationKey } from '../../platform/better-bibtex';
import { zoteroItem } from '../../platform/zotero-items';
import type { LocalFindReactCommand, LocalFindReactModel } from './local-find-react-model';
import { MainPanelSlot, mountPanel, type PanelOpening } from '../../ui/react/shells/main';
import {
  mainItemCursorRow,
  mainItemRefAtRow,
  mainItemRowCount,
  moveMainItemCursor,
} from '../../toolkit/main';

type LocalFindDirection = 1 | -1;

export type LocalFindCause =
  | { readonly kind: 'action'; readonly action: 'findNext' | 'findPrevious' }
  | { readonly kind: 'event'; readonly event: 'main-local-find.confirm' };

function itemSearchText(item: Zotero.Item): string {
  let title = '';
  let author = '';
  let year = '';
  let citekey = '';

  try {
    title =
      item.getDisplayTitle?.().trim() ||
      item.getField?.('title')?.trim() ||
      item.getNoteTitle?.().trim() ||
      item.attachmentFilename?.trim() ||
      '';
  } catch {}

  try {
    const creator = item.getCreators?.()[0] as { lastName?: string; name?: string } | undefined;
    author = creator?.lastName ?? creator?.name ?? '';
  } catch {}

  try {
    year = String(item.getField?.('year') ?? '').trim();
  } catch {}

  try {
    if (item.isRegularItem?.()) citekey = citationKey(item);
  } catch {}

  return [title, author, year, citekey, citekey ? `@${citekey}` : '']
    .filter(Boolean)
    .join(' ')
    .toLocaleLowerCase();
}

function queryTokens(query: string): string[] {
  return query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
}

export function findVisibleMainItemRow(
  window: MainWindow,
  query: string,
  direction: LocalFindDirection,
): number | undefined {
  const tokens = queryTokens(query);
  const rowCount = mainItemRowCount(window);
  if (!tokens.length || rowCount <= 0) return undefined;

  const current = mainItemCursorRow(window);
  const start =
    current !== undefined && current >= 0 && current < rowCount ? current : direction > 0 ? -1 : 0;

  for (let step = 1; step <= rowCount; step += 1) {
    const row = (((start + direction * step) % rowCount) + rowCount) % rowCount;
    const ref = mainItemRefAtRow(window, row);
    if (!ref) continue;
    const item = zoteroItem(ref.itemID, ref.libraryID);
    if (!item) continue;
    const searchable = itemSearchText(item);
    if (tokens.every((token) => searchable.includes(token))) return row;
  }

  return undefined;
}

interface LocalFindOpening extends PanelOpening {
  input?: HTMLInputElement;
  composition: CompositionState;
}

interface LocalFindPorts {
  window: MainWindow;
  status(text: string): void;
  navigate(cause: LocalFindCause, move: () => boolean): void;
  themeRoot(root: HTMLElement): Cleanup;
  isCurrent(): boolean;
}

/** Local find searches current visible rows without changing Zotero View state. */
export class MainLocalFind {
  readonly #ports: LocalFindPorts;
  readonly #panel: MainPanelSlot<LocalFindOpening>;
  #query = '';

  constructor(ports: LocalFindPorts) {
    this.#ports = ports;
    this.#panel = new MainPanelSlot(ports, 'local-find');
  }

  get isOpen(): boolean {
    return !!this.#panel.active;
  }

  open(): void {
    const active = this.#panel.active;
    if (active) return active.input?.focus();
    this.#panel.open(
      (frame) => ({ ...frame, composition: { active: false } }),
      (opening, root) => {
        const failed = () => {
          if (!opening.current()) return;
          this.#ports.status('✗ Unable to open local find');
          if (opening.current()) this.close();
        };
        const view = mountPanel<LocalFindReactModel, LocalFindReactCommand>(opening, {
          surface: 'local-find',
          root,
          model: { placeholder: 'Find in visible items…' },
          dispatch: () => undefined,
          loadingText: 'Loading…',
          errorText: 'Unable to open local find.',
          onError: failed,
        });
        void view.ready
          .then(() => {
            if (!opening.current()) return;
            const input = view.getElement('query') as HTMLInputElement | null;
            if (!input) return failed();
            opening.input = input;
            opening.cleanup.add(bindCompositionState(input, opening.composition));
            if (opening.current()) input.focus();
          })
          .catch(failed);
      },
    );
  }

  close(restoreFocus = true): void {
    this.#panel.close(restoreFocus);
  }

  handleKey(event: KeyboardEvent): void {
    const opening = this.#panel.active;
    if (!opening) return;

    const consume = (): void => {
      event.preventDefault();
      event.stopImmediatePropagation?.();
      event.stopPropagation();
    };

    if (compositionOwnsKey(event, opening.composition.active)) {
      event.stopPropagation();
      return;
    }

    const key = keyString(event);
    if (key === 'escape') {
      consume();
      if (opening.current()) this.close();
      return;
    }
    if (key === 'enter' || key === 'return') {
      consume();
      if (!opening.current()) return;
      const query = opening.input?.value.trim() ?? '';
      if (!query) {
        this.#ports.status('✗ Local find query is empty');
        return;
      }
      if (this.#panel.close()) {
        this.#query = query;
        this.repeat(1, { kind: 'event', event: 'main-local-find.confirm' });
      }
      return;
    }

    // Keep browser text/IME editing native while preventing Zotero/Main
    // shortcuts from also handling prompt input.
    event.stopPropagation();
  }

  repeat(
    direction: LocalFindDirection,
    cause: LocalFindCause = {
      kind: 'action',
      action: direction > 0 ? 'findNext' : 'findPrevious',
    },
  ): boolean {
    const query = this.#query.trim();
    if (!this.#ports.isCurrent()) return false;
    if (!query) {
      this.#ports.status('✗ No local find query');
      return false;
    }

    const row = findVisibleMainItemRow(this.#ports.window, query, direction);
    if (row === undefined) {
      this.#ports.status(`✗ No visible match for “${query}”`);
      return false;
    }

    let moved = false;
    this.#ports.navigate(cause, () => {
      moved = moveMainItemCursor(this.#ports.window, row);
      return moved;
    });
    if (!moved) {
      this.#ports.status('✗ Local find Cursor move is unavailable');
      return false;
    }

    this.#ports.status(`${direction > 0 ? '→' : '←'} /${query}`);
    return true;
  }
}
