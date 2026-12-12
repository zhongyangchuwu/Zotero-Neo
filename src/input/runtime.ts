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
  /** Cancels a host timer; the owner still guards against already queued delivery. */
  clearTimeout(timer: number | undefined): void;
}

/** One live registration; a host handle can be reused before a canceled callback arrives. */
export class InputTimer {
  readonly #host: InputTimerHost;
  #pending?: { readonly id: number };

  constructor(host: InputTimerHost) {
    this.#host = host;
  }

  clear(): void {
    const pending = this.#pending;
    this.#pending = undefined;
    if (pending) this.#host.clearTimeout(pending.id);
  }

  arm(delayMs: number, task: () => void): void {
    this.clear();
    const pending: { readonly id: number } = {
      id: this.#host.setTimeout(() => {
        if (this.#pending !== pending) return;
        this.#pending = undefined;
        task();
      }, delayMs),
    };
    this.#pending = pending;
  }
}

const EMPTY_INPUT = { keyBuffer: [], countBuffer: '' } as const;
type InputBuffers = Pick<InputState, 'keyBuffer' | 'countBuffer'>;

/** Owns pending input bookkeeping; the pure engine still decides what each key means. */
export class InputRuntime {
  readonly #timer: InputTimer;
  #buffers: InputBuffers = EMPTY_INPUT;

  constructor(timers: InputTimerHost) {
    this.#timer = new InputTimer(timers);
  }

  get keyBuffer(): readonly KeyToken[] {
    return this.#buffers.keyBuffer;
  }

  get countBuffer(): string {
    return this.#buffers.countBuffer;
  }

  #state(mode: BindingContext): InputState {
    return { ...this.#buffers, mode };
  }

  #replace(buffers: InputBuffers): void {
    this.#buffers = buffers;
    this.#timer.clear();
  }

  /** Replaces pending input for host-owned key grammars outside the binding engine. */
  replace(keyBuffer: readonly KeyToken[], countBuffer: string): void {
    this.#replace({ keyBuffer, countBuffer });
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
    const decision = advanceInput({ ...this.#buffers, mode, bindings, allowCountPrefix }, key);
    this.#replace(decision.state);
    return decision;
  }

  /** Arms only the current pending decision; later input, reset, or disposal invalidates it. */
  schedule(
    pending: TimedInputDecision,
    delayMs: number,
    onTimeout: (resolved: ResolvedInputDecision) => void,
  ): void {
    if (this.#buffers !== pending.state) return;
    this.#timer.arm(delayMs, () => {
      const resolved = resolveInputTimeout(pending);
      this.#buffers = resolved.state;
      onTimeout(resolved);
    });
  }

  /** Expires pending host-owned input without interpreting it as an Action. */
  scheduleReset(delayMs: number, onTimeout: () => void): void {
    this.#timer.arm(delayMs, () => {
      this.reset();
      onTimeout();
    });
  }

  reset(): void {
    this.#replace(EMPTY_INPUT);
  }

  dispose(): void {
    this.reset();
  }
}
