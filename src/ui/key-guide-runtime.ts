import type { BindingContext, BindingSnapshot } from '../core/binding-types';
import { guideEntries, isGuidePrefix } from '../input/key-guide';
import type { KeyGuideLanguage } from '../core/key-guide';
import { InputTimer, type InputRuntime, type InputTimerHost } from '../input/runtime';
import { KeyGuide, type KeyGuideThemeHost } from './key-guide';

export interface PrefixGuideView {
  readonly input: InputRuntime;
  readonly mode: BindingContext;
  readonly bindings: BindingSnapshot;
  readonly enabled: boolean;
  readonly language: KeyGuideLanguage;
  readonly delayMs: number;
  readonly fontSizePx: number;
  readonly document: Document | null;
  readonly theme: KeyGuideThemeHost;
}

/** Owns one pending-prefix panel and its show timer; input state stays in InputRuntime. */
export class PrefixGuideRuntime {
  readonly #timer: InputTimer;
  readonly #guide = new KeyGuide();
  #disposed = false;

  constructor(timers: InputTimerHost) {
    this.#timer = new InputTimer(timers);
  }

  /** Projects the current exact mode; delayed work cannot outlive a newer request. */
  refresh(currentView: () => PrefixGuideView): void {
    if (this.#disposed) return;
    this.#timer.clear();
    const view = currentView();
    const input = view.input;
    const mode = view.mode;
    const prefix = input.keyBuffer;
    if (!view.enabled || !isGuidePrefix(view.bindings, mode, prefix)) {
      this.#guide.hide();
      return;
    }
    if (!view.document) return;
    if (this.#guide.visible) {
      const entries = guideEntries(view.bindings, mode, prefix, view.language);
      this.#guide.show(view.document, view.theme, prefix, entries, view.fontSizePx);
      return;
    }
    this.#timer.arm(view.delayMs, () => {
      const latest = currentView();
      if (
        latest.input !== input ||
        latest.mode !== mode ||
        latest.input.keyBuffer !== prefix ||
        !latest.enabled ||
        !latest.document
      )
        return;
      const currentEntries = guideEntries(latest.bindings, mode, prefix, latest.language);
      if (!currentEntries.length) return;
      this.#guide.show(latest.document, latest.theme, prefix, currentEntries, latest.fontSizePx);
    });
  }

  clear(): void {
    this.#timer.clear();
    this.#guide.hide();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.clear();
  }
}
