import { CleanupScope } from '../core/cleanup';
import type { MainWindow } from '../core/contracts';
import type { JumpTrailDetail, NavigationLocation, ReaderJumpLocation } from '../core/navigation';
import { t, type AppLanguage } from '../i18n';
import { compositionOwnsKey } from '../input/composition';
import { keyString } from '../input/keys';
import type { NavigationTrailSnapshot } from '../navigation/history';
import { asElement } from '../platform/dom';
import { reportDiagnosticError, type Logger } from '../core/logging';
import { isDeadObject } from '../platform/cross-compartment';
import { nativeFocusedWindow } from '../platform/window-focus';
import { zoteroItem } from '../platform/zotero-items';
import { mainTabList, selectedMainTabID, type MainTabSnapshot } from '../toolkit/main';
import type { ThemeManager } from '../ui/theme';
import { JUMP_TRAIL_STYLE } from './jump-trail-style';

const XHTML = 'http://www.w3.org/1999/xhtml';
const TITLE_ID = 'neo-jump-trail-title';

interface TrailOptions {
  readonly snapshot: NavigationTrailSnapshot;
  readonly language: AppLanguage;
  readonly logger: Logger;
  readonly isCurrent: () => boolean;
  readonly jump: (index: number) => void;
  readonly pin?: (location: ReaderJumpLocation, isCurrent: () => boolean) => Promise<boolean>;
}

interface TrailEntry {
  readonly source: JumpTrailDetail['source'];
  readonly title: string;
  readonly details: readonly string[];
  readonly available: boolean;
}

function titleOf(item: Zotero.Item | false | null | undefined): string | undefined {
  try {
    return item
      ? item.getDisplayTitle?.()?.trim() || item.getField?.('title')?.trim() || undefined
      : undefined;
  } catch {
    // Native metadata can still be loading; the tab title remains a useful fallback.
    return undefined;
  }
}

function describeEntry(
  location: NavigationLocation,
  tab: MainTabSnapshot | undefined,
  language: AppLanguage,
): TrailEntry {
  const { trail } = location;
  let source = trail?.source;
  if (!source) {
    if (location.kind === 'reader' || tab?.type?.startsWith('reader')) source = 'PDF';
    else if (tab?.type === 'zoterobases') source = 'Bases';
    else if (tab?.type === 'neo-visuals') source = 'Gallery';
    else source = 'Library';
  }
  const details: string[] = [];
  const label = trail?.label?.trim();
  if (label) details.push(label);
  const page =
    trail?.pageIndex ?? (location.kind === 'reader' ? location.position?.pageIndex : undefined);
  if (page !== undefined)
    details.push(t('jumpTrail.page', language).replace('{page}', String(page + 1)));

  const tabTitle = tab?.title?.trim() || undefined;
  let title =
    tabTitle ?? t(source === 'Gallery' ? 'visuals.menu' : 'jumpTrail.untitledTab', language);
  let available = !!tab;
  if (location.kind === 'reader') {
    const item = zoteroItem(location.itemID, location.libraryID);
    const parent = item?.parentItem;
    // Closing a Reader tab does not remove its attachment or its reopen path.
    available =
      !!item?.isAttachment?.() &&
      !item.deleted &&
      (!item.parentItemID || (!!parent && !parent.deleted));
    title = titleOf(parent) ?? titleOf(item) ?? tabTitle ?? t('jumpTrail.untitledItem', language);
    if (location.position)
      details.push(
        t(location.position.primary ? 'jumpTrail.primary' : 'jumpTrail.secondary', language),
      );
  } else if (location.kind === 'library') {
    const cursor = location.cursor && zoteroItem(location.cursor.itemID, location.cursor.libraryID);
    available &&= !location.cursor || (!!cursor && !cursor.deleted);
    title = titleOf(cursor) ?? tabTitle ?? t('jumpTrail.Library', language);
    details.push(
      t(location.panel === 'collections' ? 'jumpTrail.collections' : 'jumpTrail.items', language),
    );
    if (location.quickSearchText) details.push(location.quickSearchText);
    if (location.tags.length) details.push(location.tags.join(', '));
  }
  if (!available) details.push(t('jumpTrail.unavailable', language));
  return { source, title, details, available };
}

function isFrame(element: Element | null): element is HTMLIFrameElement {
  return element?.localName === 'iframe' || element?.localName === 'browser';
}

/** The Main focus target can be a browser wrapper around several Reader documents. */
function captureFocus(document: Document): (isCurrent: () => boolean) => void {
  const outer = document.activeElement;
  let focused = document;
  try {
    // The outer focus manager can still report the document body when the
    // actual focused element is two or more frames down.
    const native = nativeFocusedWindow();
    if (native && (native.top?.document === document || isFrame(outer))) focused = native.document;
  } catch {
    // A native Reader may be retiring; fall back to connected frame documents.
  }
  try {
    while (isFrame(focused.activeElement) && focused.activeElement.contentDocument)
      focused = focused.activeElement.contentDocument;
  } catch {
    // Keep the last safely reachable focus target.
  }
  const view = focused.defaultView;
  const element = focused.activeElement as HTMLElement | null;
  return (isCurrent) => {
    try {
      const viewStillOwnsFocusTarget = () =>
        !!view &&
        !isDeadObject(view) &&
        !view.closed &&
        view.document === focused &&
        (!element ||
          (!isDeadObject(element) && element.isConnected && element.ownerDocument === focused));
      if (!outer || isDeadObject(outer) || !outer.isConnected || !viewStillOwnsFocusTarget())
        return;
      if (focused !== document) view?.focus();
      if (isCurrent() && viewStillOwnsFocusTarget()) element?.focus?.();
    } catch {
      // A nested Reader can be replaced independently of its unchanged Main tab ID.
    }
  };
}

interface OpenTrail {
  readonly isCurrent: () => boolean;
  readonly cleanup: CleanupScope;
  onKeyDown?(event: KeyboardEvent): void;
  restoreFocus?(): void;
}

/** Transient Main surface. Only the executor owns ordered navigation or traversal. */
export class JumpTrailOverlay {
  #active: OpenTrail | null = null;

  get open(): boolean {
    return this.#active !== null;
  }

  sync(): void {
    if (this.#active && !this.#active.isCurrent()) this.close();
  }

  onKeyDown(event: KeyboardEvent): void {
    const active = this.#active;
    if (!event.defaultPrevented && active?.isCurrent()) active.onKeyDown?.(event);
  }

  close(restoreFocus = false): void {
    const active = this.#active;
    if (!active) return;
    this.#active = null;
    active.cleanup.dispose();
    if (restoreFocus && !this.#active && active.isCurrent()) active.restoreFocus?.();
  }

  /** Do not publish a pre-commit snapshot. Escape or a change of owner cancels the request. */
  defer(pending: Promise<void>, isCurrent: () => boolean, ready: () => void): void {
    const active: OpenTrail = {
      cleanup: new CleanupScope(),
      isCurrent,
      onKeyDown: (event) => {
        if (!keyString(event)) return;
        this.close();
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      },
    };
    this.#active = active;
    void pending.then(() => {
      if (this.#active !== active) return;
      this.close();
      if (isCurrent()) ready();
    });
  }

  show(window: MainWindow, theme: ThemeManager, options: TrailOptions): void {
    if (this.open || !options.isCurrent()) return;
    const { document } = window;
    const tabID = selectedMainTabID(window);
    const active: OpenTrail = {
      cleanup: new CleanupScope(),
      isCurrent: () =>
        options.isCurrent() && window.document === document && selectedMainTabID(window) === tabID,
    };
    this.#active = active;
    try {
      this.mount(document, window, theme, options, active);
      if (this.#active === active && !active.isCurrent()) this.close();
    } catch (error) {
      if (this.#active === active) this.close(true);
      reportDiagnosticError(options.logger, 'Jump Trail failed to open', error);
    }
  }

  private mount(
    doc: Document,
    window: MainWindow,
    theme: ThemeManager,
    { snapshot, language, logger, jump, pin }: TrailOptions,
    active: OpenTrail,
  ): void {
    const current = () => this.#active === active && active.isCurrent();
    const text = (key: string) => t(`jumpTrail.${key}`, language);
    const { cleanup } = active;
    const origin = captureFocus(doc);
    const element = (tag: string, name?: string, value?: string): HTMLElement => {
      const node = doc.createElementNS(XHTML, tag) as HTMLElement;
      if (name) node.className = name;
      if (value) node.textContent = value;
      return node;
    };
    const root = element('div', 'neo-jump-trail neo-appearance');
    const style = element('style', undefined, JUMP_TRAIL_STYLE);
    const card = element('div', 'trail-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', TITLE_ID);
    const heading = element('h2', 'trail-title', text('title'));
    heading.id = TITLE_ID;
    const list = element('div', 'trail-list');
    list.tabIndex = 0;
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-labelledby', TITLE_ID);
    const preview = element('div');
    preview.setAttribute('data-trail-preview', '');
    preview.setAttribute('role', 'status');
    preview.setAttribute('aria-live', 'polite');
    preview.setAttribute('aria-atomic', 'true');
    const hints = element('div', 'trail-hints');
    const pinHint = pin && element('span', undefined, text('pin'));
    hints.append(
      ...['navigate', 'confirm', 'cancel'].map((key) => element('span', undefined, text(key))),
    );
    if (pinHint) hints.append(pinHint);
    card.append(heading, list, preview, hints);
    root.append(style, card);

    const tabs = new Map(mainTabList(window).map((tab) => [tab.id, tab]));
    const entries = snapshot.locations.map((location) =>
      describeEntry(location, tabs.get(location.tabID), language),
    );
    const state = (index: number) =>
      text(index === snapshot.index ? 'current' : index < snapshot.index ? 'back' : 'forward');
    const rows = entries.map(({ source, title, details, available }, index) => {
      const row = element('div');
      row.id = `neo-jump-trail-option-${index}`;
      row.setAttribute('role', 'option');
      row.setAttribute('data-index', String(index));
      row.setAttribute('data-source', source);
      row.setAttribute('aria-selected', 'false');
      if (index === snapshot.index) row.setAttribute('aria-current', 'true');
      if (!available) row.setAttribute('aria-disabled', 'true');
      row.append(
        element('span', 'trail-badge', text(source)),
        element('span', 'trail-name', title),
        element('span', 'trail-state', state(index)),
      );
      if (details.length) row.append(element('span', 'trail-detail', details.join(' · ')));
      return row;
    });
    list.append(...rows);
    let highlighted = -1;
    let pinPending = false;

    const updatePreview = (notice?: string) => {
      const entry = entries[highlighted];
      if (!entry) return;
      const parts = [state(highlighted), text(entry.source), entry.title, ...entry.details];
      if (notice) parts.push(notice);
      preview.textContent = parts.join(' · ');
    };
    const pinnable = (index: number) => {
      const location = snapshot.locations[index];
      return location?.kind === 'reader' &&
        entries[index]?.available &&
        (location.trail?.pageIndex !== undefined || location.position)
        ? location
        : undefined;
    };
    const highlight = (index: number, scroll = false) => {
      const row = rows[index];
      const entry = entries[index];
      if (!row || !entry || index === highlighted) return;
      rows[highlighted]?.setAttribute('aria-selected', 'false');
      highlighted = index;
      row.setAttribute('aria-selected', 'true');
      list.setAttribute('aria-activedescendant', row.id);
      updatePreview();
      if (pinHint) pinHint.hidden = !pinnable(index);
      if (scroll) row.scrollIntoView?.({ block: 'nearest' });
    };
    const confirm = () => {
      if (!current() || pinPending) return;
      if (!entries.length || highlighted === snapshot.index) return this.close(true);
      const index = highlighted;
      if (!entries[index]?.available) return;
      this.close(true);
      if (active.isCurrent() && !this.open) jump(index);
    };
    const pinSelected = async () => {
      const location = pinnable(highlighted);
      if (!current() || !pin || pinPending || !location) return;
      pinPending = true;
      let pinned = false;
      try {
        pinned = await pin(location, current);
      } catch (error) {
        reportDiagnosticError(logger, 'Jump Trail pin failed', error);
      }
      if (!current()) return;
      pinPending = false;
      if (pinned) this.close(true);
      else updatePreview(text('pinFailed'));
    };
    const pointerIndex = (event: Event) => {
      const row = asElement(event.target)?.closest('[role=option]');
      return row?.parentElement === list ? Number(row.getAttribute('data-index')) : -1;
    };
    cleanup.addEventListener(list, 'mouseover', (event) => {
      if ((event as MouseEvent).buttons) return;
      if (current() && !pinPending) highlight(pointerIndex(event));
    });
    cleanup.addEventListener(list, 'click', (event) => {
      if ((event as MouseEvent).button !== 0) return;
      const index = pointerIndex(event);
      if (!current() || index < 0 || pinPending) return;
      highlight(index);
      confirm();
    });
    cleanup.addEventListener(root, 'mousedown', (event) => {
      if ((event as MouseEvent).button !== 0) return;
      if (event.target === root && current()) this.close(true);
      // Keep listbox focus while a pointer selects its options.
      if (event.target === root || pointerIndex(event) >= 0) event.preventDefault();
    });
    active.onKeyDown = (event) => {
      event.stopImmediatePropagation?.();
      event.stopPropagation();
      if (compositionOwnsKey(event, false)) return;
      event.preventDefault();
      switch (keyString(event)) {
        case 'escape':
          this.close(true);
          break;
        case 'j':
        case 'arrowdown':
          if (!pinPending) highlight(Math.min(highlighted + 1, rows.length - 1), true);
          break;
        case 'k':
        case 'arrowup':
          if (!pinPending) highlight(Math.max(0, highlighted - 1), true);
          break;
        case 'enter':
        case 'return':
          if (!event.repeat) confirm();
          break;
        case 'p':
          if (!event.repeat) void pinSelected();
          break;
      }
    };
    active.restoreFocus = () => {
      // Don't take focus back from a host control that acquired it during teardown.
      const now = doc.activeElement;
      if (!now || now === doc.body || now === doc.documentElement || root.contains(now))
        origin(() => active.isCurrent() && !this.open);
    };
    if (!current()) return;
    cleanup.add(() => root.remove());
    (doc.body ?? doc.documentElement).append(root);
    if (!current()) return;
    cleanup.add(theme.add(root));
    if (!current()) return;
    if (entries.length) highlight(Math.max(0, snapshot.index), true);
    else {
      preview.textContent = text('empty');
      if (pinHint) pinHint.hidden = true;
    }
    if (current()) list.focus();
  }
}
