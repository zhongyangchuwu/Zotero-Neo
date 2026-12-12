import { reportDiagnosticError, type Logger } from '../core/logging';
import type { KeyGuideLanguage } from '../core/key-guide';
import { t } from '../i18n';
import { nativeObjectIdentity } from '../platform/cross-compartment';
import { startTutorReader, type AttachTutor, type TutorMount } from '../toolkit/reader';

interface PracticeWindow {
  readonly owner: Window;
  readonly window: Window;
  readonly finish: () => void;
}

/** One disposable document. Never borrow a library tab, even when loading fails. */
export class Tutor {
  #practice: PracticeWindow | null = null;
  // undefined: not offered. null: dismissed or already opened manually.
  #invitation: HTMLElement | null | undefined;
  readonly #attach: AttachTutor;
  readonly #language: () => KeyGuideLanguage;
  readonly #logger: Logger;

  constructor(attach: AttachTutor, language: () => KeyGuideLanguage, logger: Logger) {
    this.#attach = attach;
    this.#language = language;
    this.#logger = logger;
  }

  /** Take a row below the chrome content, without covering the library or moving focus. */
  invite(owner: Window): void {
    if (this.#invitation !== undefined || owner.closed) return;
    const doc = owner.document;
    const language = this.#language();
    const html = 'http://www.w3.org/1999/xhtml';
    const row = doc.createElementNS(html, 'aside');
    row.id = 'zotero-neo-invitation';
    row.setAttribute('aria-label', t('tutor.menu', language));
    row.style.cssText =
      'display:flex;flex:none;align-items:center;flex-wrap:wrap;gap:8px;padding:10px 16px;border-top:1px solid color-mix(in srgb,currentColor 18%,transparent);background:Canvas;color:CanvasText;line-height:1.55';
    const text = doc.createElementNS(html, 'div');
    text.style.flex = '1 1 24em';
    const title = doc.createElementNS(html, 'strong');
    title.textContent = t('tutor.invite', language);
    text.append(title, doc.createElementNS(html, 'br'), t('tutor.later', language));
    row.append(text);
    const button = (label: string, action: () => void) => {
      const element = doc.createElementNS(html, 'button');
      element.textContent = label;
      element.style.cssText =
        'margin:0;padding:6px 12px;font:inherit;cursor:pointer;border-radius:5px';
      // A pointer click should not replace the search field or PDF we'll return to.
      element.addEventListener('mousedown', (event) => event.preventDefault());
      element.addEventListener('click', action);
      row.append(element);
      return element;
    };
    const start = button(t('tutor.start', language), () => this.open(owner));
    start.style.background = 'AccentColor';
    start.style.color = 'AccentColorText';
    start.style.border = '1px solid AccentColor';
    const dismiss = () => this.#dismiss();
    button(t('tutor.explore', language), dismiss);
    const close = button('×', dismiss);
    close.title = t('tutor.dismiss', language);
    close.setAttribute('aria-label', close.title);
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      }
    });
    doc.documentElement.append(row);
    this.#invitation = row;
  }

  #dismiss(): void {
    this.#invitation?.remove();
    this.#invitation = null;
  }

  open(owner: Window): void {
    this.#dismiss();
    const active = this.#practice;
    if (active && !active.window.closed) {
      active.window.focus();
      return;
    }
    const language = this.#language();
    const previous = owner.document.activeElement;
    let win: Window | null;
    try {
      win = owner.open(
        'chrome://zotero-neo-ui/content/tutor.xhtml',
        '',
        'chrome,resizable,centerscreen',
      );
    } catch (error) {
      reportDiagnosticError(this.#logger, 'Could not open Neo Tutor window', error);
      win = null;
    }
    if (!win) {
      owner.alert(t('tutor.unavailable', language));
      return;
    }
    let mounted: TutorMount | undefined;
    const finish = () => {
      if (this.#practice?.window !== win) return;
      this.#practice = null;
      mounted?.dispose();
      mounted = undefined;
    };
    this.#practice = { window: win, owner: nativeObjectIdentity(owner), finish };
    win.addEventListener(
      'DOMContentLoaded',
      () => {
        if (this.#practice?.window !== win) return;
        const document = win.document;
        // Gecko unloads the initial about:blank before this chrome document loads.
        win.addEventListener(
          'unload',
          () => {
            if (this.#practice?.window !== win) return;
            finish();
            if (owner.closed) return;
            owner.focus();
            if (
              previous?.isConnected &&
              'focus' in previous &&
              typeof previous.focus === 'function'
            )
              previous.focus();
          },
          { once: true },
        );
        // Focusing the nested PDF alone can leave Help's owner as Gecko's active window.
        // Hand off now, not after loading the paper when the user may have switched away.
        if (!owner.closed && owner.document.hasFocus()) win.focus();
        const exit = document.getElementById('exit')!;
        const reset = document.getElementById('reset')!;
        const notice = document.getElementById('notice')!;
        const stage = document.getElementById('stage')!;
        const scope = document.getElementById('scope')!;
        let restoreScope: number | undefined;
        const defaultScope = t('tutor.scope', language);
        exit.setAttribute('label', t('tutor.exit', language));
        exit.addEventListener('command', () => win.close());
        const load = async () => {
          if (this.#practice?.window !== win) return;
          win.clearTimeout(restoreScope);
          scope.textContent = defaultScope;
          reset.setAttribute('disabled', 'true');
          reset.setAttribute('label', t('tutor.reset', language));
          notice.hidden = false;
          notice.textContent = t('tutor.loading', language);
          try {
            mounted?.dispose();
            mounted = startTutorReader(stage, this.#attach, (reason) => {
              win.clearTimeout(restoreScope);
              scope.textContent = t(
                reason === 'blocked-link' ? 'tutor.blockedLink' : 'tutor.unavailableAction',
                language,
              );
              restoreScope = win.setTimeout(() => {
                scope.textContent = defaultScope;
              }, 4500);
            });
            await mounted.ready;
            if (this.#practice?.window !== win) return;
            notice.hidden = true;
          } catch (error) {
            if (this.#practice?.window !== win) return;
            reportDiagnosticError(this.#logger, 'Could not open Neo Tutor', error);
            mounted?.dispose();
            mounted = undefined;
            notice.textContent = t('tutor.unavailable', language);
            reset.setAttribute('label', t('tutor.retry', language));
          }
          reset.removeAttribute('disabled');
        };
        reset.addEventListener('command', () => void load());
        void load();
      },
      { once: true },
    );
  }

  close(owner?: Window): void {
    if (!owner || this.#invitation?.ownerDocument === owner.document) this.#dismiss();
    const practice = this.#practice;
    if (!practice || (owner && nativeObjectIdentity(owner) !== practice.owner)) return;
    try {
      practice.finish();
    } finally {
      if (!practice.window.closed) practice.window.close();
    }
  }
}
