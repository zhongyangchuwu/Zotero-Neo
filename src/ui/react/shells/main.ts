import { CleanupFailure, CleanupScope, type Cleanup } from '../../../core/cleanup';
import { isDeadObject } from '../../../platform/cross-compartment';
import { mountNativeReactView } from '../../../platform/native-ui';
import type { NativeReactViewOptions } from '../../../platform/native-ui-contracts';
import { THEME_VARS } from '../../theme';

const SETTINGS_BACKDROP_STYLE = `position:fixed;inset:0;z-index:99996;background:${THEME_VARS.backdrop}`;
const SETTINGS_PANEL_STYLE = `position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:min(1100px,calc(100vw - 40px));height:min(860px,calc(100vh - 56px));box-sizing:border-box;z-index:99997;overflow:hidden;color:${THEME_VARS.text};background:${THEME_VARS.surface};border:1px solid ${THEME_VARS.border};border-radius:var(--neo-radius);box-shadow:var(--neo-shadow);line-height:1.5;outline:none`;
export const PICKER_OVERLAY_STYLE = `position:fixed;inset:0;background:${THEME_VARS.backdrop};z-index:99999;display:flex;align-items:flex-start;justify-content:center;padding:5vh 3vw`;
const CENTERED_MONOSPACE_OVERLAY_STYLE = `position:fixed;inset:0;z-index:99998;display:flex;align-items:center;justify-content:center;padding:40px;background:${THEME_VARS.backdrop};color:${THEME_VARS.text};font:13px/1.4 monospace`;
const LOCAL_FIND_OVERLAY_STYLE = `position:fixed;left:14px;right:14px;bottom:10px;z-index:100000;display:flex;align-items:center;gap:8px;max-width:760px;margin:0 auto;padding:7px 10px;background:${THEME_VARS.surface};color:${THEME_VARS.text};border:1px solid ${THEME_VARS.border};border-radius:var(--neo-radius);box-shadow:var(--neo-shadow);font:13px/1.4 var(--neo-font-mono)`;

const PANELS = {
  settings: ['zotero-neo-settings-center', 'neo-appearance neo-settings', SETTINGS_PANEL_STYLE],
  extensions: [
    'zv-plugin-manager',
    'neo-appearance neo-extensions',
    CENTERED_MONOSPACE_OVERLAY_STYLE,
  ],
  'selection-panel': ['zv-selection-panel', '', CENTERED_MONOSPACE_OVERLAY_STYLE],
  'local-find': ['zv-main-local-find', 'neo-appearance neo-find', LOCAL_FIND_OVERLAY_STYLE],
} as const;

interface PanelHost {
  window: Window;
  themeRoot(root: HTMLElement): Cleanup;
  isCurrent?(): boolean;
}

export interface PanelOpening {
  readonly overlay: HTMLElement;
  readonly cleanup: CleanupScope;
  readonly current: () => boolean;
}

interface Opening<State> extends PanelOpening {
  readonly previous: Element | null;
  readonly inDocument: () => boolean;
  state?: State;
}

/** Reserve before acquiring host resources. A close relinquishes ownership before
 * calling any disposer; even a successor opened and closed by cleanup wins focus. */
export class MainPanelSlot<State extends object> {
  #opening?: Opening<State>;
  #revision = 0;

  constructor(
    private readonly host: PanelHost,
    private readonly kind: keyof typeof PANELS,
  ) {}

  get active(): State | undefined {
    const opening = this.#opening;
    return opening?.current() ? opening.state : undefined;
  }

  open(
    create: (frame: PanelOpening) => State,
    mount: (state: State, root: HTMLElement) => void,
  ): void {
    const { window } = this.host;
    if (this.#opening && (this.#opening.current() || !this.close(false))) return;
    const revision = ++this.#revision;
    if (isDeadObject(window) || window.closed || this.host.isCurrent?.() === false) return;
    const doc = window.document;
    const make = (tag: string) => doc.createElementNS('http://www.w3.org/1999/xhtml', tag);
    const overlay = make(this.kind === 'settings' ? 'aside' : 'div');
    const cleanup = new CleanupScope();
    const inDocument = () =>
      !isDeadObject(window) &&
      !window.closed &&
      window.document === doc &&
      !isDeadObject(overlay) &&
      overlay.ownerDocument === doc &&
      this.host.isCurrent?.() !== false &&
      this.#revision === revision;
    const current = (): boolean =>
      !cleanup.disposed && inDocument() && overlay.isConnected && this.#opening === opening;
    const opening: Opening<State> = {
      overlay,
      cleanup,
      current,
      previous: doc.activeElement,
      inDocument,
    };
    if (this.#revision !== revision) return;
    this.#opening = opening;
    try {
      [overlay.id, overlay.className, overlay.style.cssText] = PANELS[this.kind];
      overlay.tabIndex = -1;
      const modal = this.kind === 'settings';
      const centered = this.kind === 'extensions' || this.kind === 'selection-panel';
      const root = centered ? make('div') : overlay;
      if (centered) overlay.append(root);
      const backdrop = modal ? make('div') : undefined;
      if (backdrop) {
        backdrop.id = 'zotero-neo-settings-backdrop';
        backdrop.style.cssText = SETTINGS_BACKDROP_STYLE;
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
      }
      const nodes = backdrop ? [backdrop, overlay] : [overlay];
      try {
        (doc.body ?? doc.documentElement).append(...nodes);
      } finally {
        for (const node of nodes) cleanup.add(() => node.remove());
      }
      for (const node of nodes) {
        if (!current()) return;
        cleanup.add(this.host.themeRoot(node));
      }
      if (!current()) return;
      const outside = backdrop ?? (centered ? overlay : null);
      if (outside)
        cleanup.addEventListener(outside, backdrop ? 'click' : 'mousedown', (event) => {
          if (event.target === outside && current()) this.close();
        });
      if (!current()) return;
      const state = (opening.state = create({ overlay, cleanup, current }));
      if (current()) mount(state, root);
    } catch (error) {
      const failure = new CleanupFailure();
      failure.record(error);
      if (this.#opening === opening) failure.run(() => this.close(false));
      failure.rethrow();
    } finally {
      if (this.#opening === opening && !current()) this.close(false);
    }
  }

  close(restore = true): boolean {
    const opening = this.#opening;
    if (!opening) {
      ++this.#revision;
      return false;
    }
    this.#opening = undefined;
    const revision = this.#revision;
    const { previous, overlay, cleanup, inDocument } = opening;
    const failure = new CleanupFailure();
    let returnFocus = false;
    if (restore && previous)
      failure.run(() => {
        if (isDeadObject(previous) || !inDocument() || !overlay.isConnected) return;
        const doc = overlay.ownerDocument;
        const active = doc.activeElement;
        returnFocus =
          active === overlay ||
          !active ||
          active === doc.body ||
          active === doc.documentElement ||
          overlay.contains(active);
      });
    cleanup.dispose(failure);
    if (returnFocus && previous)
      failure.run(() => {
        if (!inDocument() || isDeadObject(previous) || !previous.isConnected) return;
        const doc = overlay.ownerDocument;
        const active = doc.activeElement;
        if (
          previous.ownerDocument === doc &&
          (!active || active === doc.body || active === doc.documentElement || !active.isConnected)
        )
          (previous as HTMLElement).focus();
      });
    failure.rethrow();
    return restore ? inDocument() : this.#revision === revision;
  }
}

export function mountPanel<Model extends object, Command>(
  frame: PanelOpening,
  options: Omit<NativeReactViewOptions<Model, Command>, 'isCurrent'>,
) {
  const view = mountNativeReactView({ ...options, isCurrent: frame.current });
  frame.cleanup.add(() => view.dispose());
  return view;
}
