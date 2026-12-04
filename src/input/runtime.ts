import type { BindingContext, BindingSnapshot, KeyToken } from '../core/binding-types';
import {
  advanceInput,
  backspacePendingInput,
  cancelPendingInput,
  resolveInputTimeout,
  type InputDecision,
  type InputState,
  type ResolvedInputDecision,
  type TimedInputDecision,
} from './engine';

export interface InputTimerHost {
  /** Schedules a one-shot callback that cannot run before this call returns. */
  setTimeout(callback: () => void, delayMs: number): number;
  /** Prevents delivery of a callback that has not started. Undefined is a no-op. */
  clearTimeout(timer: number | undefined): void;
}

const EMPTY_KEYS: readonly KeyToken[] = [];

/** Owns pending input bookkeeping; the pure engine still decides what each key means. */
export class InputRuntime {
  readonly #timers: InputTimerHost;
  #keyBuffer = EMPTY_KEYS;
  #countBuffer = '';
  #timer: number | undefined;

  constructor(timers: InputTimerHost) {
    this.#timers = timers;
  }

  get keyBuffer(): readonly KeyToken[] {
    return this.#keyBuffer;
  }

  get countBuffer(): string {
    return this.#countBuffer;
  }

  #state(mode: BindingContext): InputState {
    return { mode, keyBuffer: this.#keyBuffer, countBuffer: this.#countBuffer };
  }

  #clearTimer(): void {
    this.#timers.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** Replaces pending input for host-owned key grammars outside the binding engine. */
  replace(keyBuffer: readonly KeyToken[], countBuffer: string): void {
    this.#keyBuffer = keyBuffer;
    this.#countBuffer = countBuffer;
    this.#clearTimer();
  }

  #arm(delayMs: number, task: () => void): void {
    this.#clearTimer();
    this.#timer = this.#timers.setTimeout(() => {
      this.#timer = undefined;
      task();
    }, delayMs);
  }

  cancel(mode: BindingContext): boolean {
    const next = cancelPendingInput(this.#state(mode));
    if (!next) return false;
    this.replace(next.keyBuffer, next.countBuffer);
    return true;
  }

  backspace(mode: BindingContext): boolean {
    const next = backspacePendingInput(this.#state(mode));
    if (!next) return false;
    this.replace(next.keyBuffer, next.countBuffer);
    return true;
  }

  advance(
    mode: BindingContext,
    bindings: BindingSnapshot,
    key: KeyToken,
    allowCountPrefix: boolean,
  ): InputDecision {
    const decision = advanceInput({ ...this.#state(mode), bindings, allowCountPrefix }, key);
    this.replace(decision.state.keyBuffer, decision.state.countBuffer);
    return decision;
  }

  /** Arms only the current pending decision; later input, reset, or disposal invalidates it. */
  schedule(
    pending: TimedInputDecision,
    delayMs: number,
    onTimeout: (resolved: ResolvedInputDecision) => void,
  ): void {
    this.#arm(delayMs, () => {
      const resolved = resolveInputTimeout(pending);
      this.#keyBuffer = resolved.state.keyBuffer;
      this.#countBuffer = resolved.state.countBuffer;
      onTimeout(resolved);
    });
  }

  /** Expires pending host-owned input without interpreting it as an Action. */
  scheduleReset(delayMs: number, onTimeout: () => void): void {
    this.#arm(delayMs, () => {
      this.reset();
      onTimeout();
    });
  }

  reset(): void {
    this.replace(EMPTY_KEYS, '');
  }

  dispose(): void {
    this.reset();
  }
}
