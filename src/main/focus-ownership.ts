import type { MainWindow } from '../core/contracts';
import { CleanupScope } from '../core/cleanup';
import {
  focusMainItemsImmediately,
  mainEmptyQuickSearchFocused,
  mainItemViewSettled,
  mainQuickSearchFocusEvent,
  moveMainItemCursor,
  observeMainItemView,
  mainLibrarySelected,
  captureMainLibrary,
} from '../toolkit/main';
import type { MainWindowSession } from './session';

/** Claims only an application-startup Library Quick Search autofocus, never a reload's editor. */
export class MainFocusOwnership {
  readonly #window: MainWindow;
  readonly #session: MainWindowSession;
  readonly #mayClaimInitialLibraryFocus: boolean;
  readonly #scope = new CleanupScope();
  #ownsStartup: (() => boolean) | null = null;

  constructor(
    window: MainWindow,
    session: MainWindowSession,
    mayClaimInitialLibraryFocus: boolean,
  ) {
    this.#window = window;
    this.#session = session;
    this.#mayClaimInitialLibraryFocus = mayClaimInitialLibraryFocus;
  }

  start(): void {
    const doc = this.#window.document;
    if (
      !this.#mayClaimInitialLibraryFocus ||
      !mainLibrarySelected(this.#window) ||
      this.#scope.disposed
    )
      return;
    const preFocused = mainEmptyQuickSearchFocused(this.#window);
    const active = doc.activeElement;
    if (
      !preFocused &&
      active &&
      active !== doc.body &&
      active !== doc.documentElement &&
      active.localName !== 'window'
    )
      return;

    this.#ownsStartup = captureMainLibrary(this.#window);
    const cancel = (): void => this.dispose();
    const onFocus = (event: Event): void => {
      if (!this.#ownsStartup) return;
      if (
        !this.#ownsStartup() ||
        !mainLibrarySelected(this.#window) ||
        !mainQuickSearchFocusEvent(this.#window, event)
      ) {
        this.dispose();
        return;
      }
      if (!preFocused) this.#claim();
    };
    this.#scope.addEventListener(doc, 'focusin', onFocus, true);
    for (const type of ['pointerdown', 'keydown', 'beforeinput', 'input', 'compositionstart'])
      this.#scope.addEventListener(doc, type, cancel, true);
    this.#scope.add(
      observeMainItemView(this.#window, {
        onRefresh: () => this.#claim(),
        onRowsSettled: () => this.#claim(),
      }),
    );
    // APP_STARTUP can attach after Zotero's 1ms select; defer only that
    // already-focused claim so direct input has an opportunity to veto it.
    // When native focus has not happened, retain the one-shot gate until an
    // observed focus, direct intent, or session cleanup settles ownership.
    if (preFocused) {
      const timer = this.#window.setTimeout(() => this.#claim(), 0);
      this.#scope.add(() => this.#window.clearTimeout(timer));
    }
  }

  #claim(): void {
    if (!this.#ownsStartup) return;
    if (
      !this.#ownsStartup() ||
      !mainLibrarySelected(this.#window) ||
      !mainEmptyQuickSearchFocused(this.#window)
    ) {
      this.dispose();
      return;
    }
    // Cold startup can focus Quick Search before the Items table mounts.
    // Keep the one-shot claim until native row completion, unless direct intent cancels it.
    const owner = this.#ownsStartup;
    if (!mainItemViewSettled(this.#window) || !focusMainItemsImmediately(this.#window)) return;
    this.dispose();
    if (!owner() || !mainLibrarySelected(this.#window)) return;
    moveMainItemCursor(this.#window, 0);
    this.#session.activePanel = 'items';
  }

  /** A semantic Neo search command is explicit intent even if no user event preceded it. */
  markQuickSearchIntent(): void {
    this.dispose();
  }

  dispose(): void {
    this.#ownsStartup = null;
    this.#scope.dispose();
  }
}
