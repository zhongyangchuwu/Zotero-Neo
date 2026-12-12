import type { ActionId } from '../core/actions';
import type { BindingContext, BindingSnapshot, KeyToken } from '../core/binding-types';
import type { InputDecision } from '../input/engine';
import { keyGuideTimeout } from '../input/key-guide-config';
import { guideEntries, isGuidePrefix, formatGuideKey, formatGuidePrefix } from '../input/key-guide';
import { KEY_GUIDE_CONFIG, type KeyGuideLanguage } from '../core/key-guide';
import { InputTimer, InputRuntime, type InputTimerHost } from '../input/runtime';
import { CleanupScope } from '../core/cleanup';
import { mountNativeReactView } from '../platform/native-ui';
import type { NativeReactView } from '../platform/native-ui-contracts';
import { ZoteroLogger } from '../platform/zotero-logger';
import type { KeyGuideReactModel } from './key-guide-react-model';
import type { ThemeManager } from './theme';

export interface PrefixGuideView {
  readonly input: InputRuntime;
  readonly mode: BindingContext;
  readonly bindings: BindingSnapshot;
  readonly enabled: boolean;
  readonly language: KeyGuideLanguage;
  readonly delayMs: number;
  readonly fontSizePx: number;
  readonly document: Document | null;
  readonly theme: Pick<ThemeManager, 'add'>;
}

/** Owns one pending-prefix panel and its show timer; input state stays in InputRuntime. */
export class PrefixGuideRuntime {
  readonly #timer: InputTimer;
  #mounted?: {
    document: Document;
    scope: CleanupScope;
    view?: NativeReactView<KeyGuideReactModel>;
  };
  #disposed = false;

  constructor(timers: InputTimerHost) {
    this.#timer = new InputTimer(timers);
  }

  /** Projects the current exact mode; delayed work cannot outlive a newer request. */
  refresh(currentView: () => PrefixGuideView | null): void {
    if (this.#disposed) return;
    this.#timer.clear();
    const view = currentView();
    if (!view) return this.clear();
    const input = view.input;
    const mode = view.mode;
    const prefix = input.keyBuffer;
    if (!view.enabled || !view.document || !isGuidePrefix(view.bindings, mode, prefix))
      return this.clear();
    if (this.#mounted) return this.#show(view);
    this.#timer.arm(view.delayMs, () => {
      const latest = currentView();
      if (
        !latest ||
        latest.document !== view.document ||
        latest.input !== input ||
        latest.mode !== mode ||
        latest.input.keyBuffer !== prefix ||
        !latest.enabled ||
        !latest.document
      )
        return;
      this.#show(latest);
    });
  }

  #show({ bindings, document, input, mode, language, fontSizePx, theme }: PrefixGuideView): void {
    const prefix = input.keyBuffer;
    const entries = guideEntries(bindings, mode, prefix, language);
    if (!document || !entries.length) return this.clear();
    const model = {
      prefix: formatGuidePrefix(prefix),
      fontSizePx,
      entries: entries.map((entry) => ({
        key: formatGuideKey(entry.key),
        label: entry.isGroup ? `+ ${entry.label}` : entry.label,
      })),
    };
    if (this.#mounted?.document === document && this.#mounted.view)
      return this.#mounted.view.update(model);
    this.clear();
    const root = document.createElement('div');
    root.id = 'zotero-neo-key-guide';
    root.className = 'neo-appearance neo-hints';
    root.setAttribute('aria-live', 'polite');
    const scope = new CleanupScope();
    this.#mounted = { document, scope };
    scope.add(() => root.remove());
    try {
      (document.body ?? document.documentElement).appendChild(root);
      if (scope.disposed) return;
      scope.add(theme.add(root));
      if (scope.disposed) return;
      const view = mountNativeReactView<KeyGuideReactModel, never>({
        surface: 'key-guide',
        root,
        model,
        dispatch: () => {},
        isCurrent: () => !scope.disposed && root.isConnected,
        loadingText: '',
        errorText: '',
        onError: (error) => new ZoteroLogger().debug(`Key guide view failed: ${String(error)}`),
      });
      scope.add(() => view.dispose());
      if (!scope.disposed) this.#mounted.view = view;
    } catch (error) {
      if (!scope.disposed) this.clear();
      throw error;
    }
  }

  clear(): void {
    this.#timer.clear();
    const mounted = this.#mounted;
    this.#mounted = undefined;
    mounted?.scope.dispose();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.clear();
  }
}

interface PendingChord {
  current(): boolean;
  view(): PrefixGuideView;
  execute(action: ActionId, count: number): void;
  tutor?: boolean;
}

/** The guide and the ambiguous action expire with the same initiating surface. */
export class GuidedInput extends InputRuntime {
  readonly #guide: PrefixGuideRuntime;
  #owner?: () => boolean;

  constructor(timers: InputTimerHost) {
    super(timers);
    this.#guide = new PrefixGuideRuntime(timers);
  }

  override reset(): void {
    this.#owner = undefined;
    super.reset();
    this.#guide.clear();
  }

  override dispose(): void {
    try {
      super.dispose();
    } finally {
      this.#guide.dispose();
    }
  }

  /** Also called before predicting native forwarding, in case blur was lost. */
  sync(): void {
    if (this.#owner && !this.#owner()) this.reset();
  }

  mark(key: KeyToken, current: () => boolean, expired: () => void): void {
    this.#guide.clear();
    this.#owner = current;
    this.replace([...this.keyBuffer, key], '');
    this.scheduleReset(1200, expired);
  }

  press(
    event: KeyboardEvent,
    key: KeyToken,
    mode: BindingContext,
    bindings: BindingSnapshot,
    capture: (ambiguous: boolean) => PendingChord,
    expired?: () => void,
  ): Extract<InputDecision, { kind: 'execute' }> | 'pass' | 'consumed' {
    const raw = event.key.toLowerCase();
    if (raw === 'escape' && this.cancel(mode)) {
      this.#owner = undefined;
      this.#guide.clear();
      return 'consumed';
    }
    const decision =
      raw === 'backspace' && this.backspace(mode)
        ? null
        : this.advance(mode, bindings, key, mode !== 'reader-select');
    if (!this.keyBuffer.length && !this.countBuffer) {
      this.#owner = undefined;
      this.#guide.clear();
      return !decision ? 'consumed' : decision.kind === 'execute' ? decision : 'pass';
    }
    const chord = capture(decision?.kind === 'pending' && decision.timeoutAction !== null);
    this.#owner = chord.current;
    if (!this.keyBuffer.length) {
      this.#guide.clear();
      return 'consumed';
    }
    const prefix = this.keyBuffer;
    const wait = chord.tutor && isGuidePrefix(chord.view().bindings, mode, prefix);
    if (decision?.kind === 'pending' && (decision.timeoutAction || !wait)) {
      this.schedule(decision, keyGuideTimeout(decision), (result) => {
        this.#owner = undefined;
        this.#guide.clear();
        expired?.();
        if (result.kind !== 'execute' || !chord.current()) return;
        const view = chord.view();
        if (view.mode === mode && view.bindings.node(mode, prefix)?.action === result.action)
          chord.execute(result.action, result.count);
      });
    } else if (!decision && !wait) {
      this.scheduleReset(KEY_GUIDE_CONFIG.idleTimeoutMs, () => expired?.());
    }
    this.#guide.refresh(() => (chord.current() ? chord.view() : null));
    return 'consumed';
  }
}
