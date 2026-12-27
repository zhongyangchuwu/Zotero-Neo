import { isContextAction, type ActionId } from '../core/actions';
import { BindingSnapshot, type BindingContext, type KeyToken } from '../core/binding-types';
import { nativeTokenReservation } from './shortcut-catalog';
import { InputRuntime } from './runtime';

interface LocalBindingHost {
  bindings(): BindingSnapshot;
  execute(action: ActionId, event: KeyboardEvent): boolean;
  schedule(callback: () => void, delayMs: number): number;
  clearTimer(timer: number | undefined): void;
}

function sameBindings(left: BindingSnapshot, right: BindingSnapshot): boolean {
  if (left === right) return true;
  if (left.entries.length !== right.entries.length) return false;
  const lookup = right.bindings;
  return left.entries.every(({ key, action }) => lookup[key] === action);
}

/** Surface owners qualify text/native keys before handing an event to this matcher. */
export class LocalBindingRuntime {
  readonly #host: LocalBindingHost;
  readonly #runtime: InputRuntime;
  #active: {
    readonly context: BindingContext;
    target: EventTarget | null;
    source: BindingSnapshot;
    readonly owned: BindingSnapshot;
  } | null = null;

  constructor(host: LocalBindingHost) {
    this.#host = host;
    this.#runtime = new InputRuntime({
      setTimeout: (callback, delay) => host.schedule(callback, delay),
      clearTimeout: (timer) => host.clearTimer(timer),
    });
  }

  get context(): BindingContext | null {
    return this.#active?.context ?? null;
  }

  handle(event: KeyboardEvent, context: BindingContext, key: KeyToken | ''): boolean {
    if (event.key === 'Dead') {
      this.deactivate();
      return false;
    }
    const bindings = this.#host.bindings();
    let active = this.#active;
    if (!active || active.context !== context || !sameBindings(active.source, bindings)) {
      this.#runtime.reset();
      active = {
        context,
        target: event.target,
        source: bindings,
        owned: new BindingSnapshot(
          bindings.entries.filter(
            (entry) =>
              entry.mode === context &&
              isContextAction(context, entry.action) &&
              entry.tokens.every((token) => !nativeTokenReservation(context, token)),
          ),
          bindings.leader,
        ),
      };
      this.#active = active;
    } else {
      if (active.target !== event.target) this.#runtime.reset();
      active.target = event.target;
      active.source = bindings;
    }
    if (!key) return false;
    const decision = this.#runtime.advance(context, active.owned, key, false);
    if (decision.kind === 'pass') return false;
    if (decision.kind === 'execute') return this.#host.execute(decision.action, event);
    if (decision.kind === 'pending') {
      // A picker or sidebar can lose focus without receiving focusout.
      const { view } = event;
      const document = view?.document;
      const focus = document?.activeElement;
      this.#runtime.schedule(decision, decision.timeoutMs, (resolved) => {
        if (
          resolved.kind === 'execute' &&
          sameBindings(bindings, this.#host.bindings()) &&
          (!view ||
            (!view.closed && view.document === document && document?.activeElement === focus)) &&
          this.#active === active
        ) {
          this.#host.execute(resolved.action, event);
        }
      });
    }
    return true;
  }

  deactivate(): void {
    this.#runtime.reset();
    this.#active = null;
  }
}
