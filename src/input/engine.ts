import type { ActionId } from '../core/actions';
import type { BindingContext, BindingSnapshot, KeyToken } from '../core/binding-types';
import { tokenPrefix } from './key-sequence';

export interface InputState {
  readonly mode: BindingContext;
  readonly keyBuffer: readonly KeyToken[];
  readonly countBuffer: string;
}

export interface InputContext extends InputState {
  readonly bindings: BindingSnapshot;
  readonly allowCountPrefix: boolean;
}

export type TimedInputDecision = {
  readonly kind: 'pending';
  readonly state: InputState;
  readonly timeoutMs: number;
  readonly timeoutAction: ActionId | null;
};

export type ResolvedInputDecision =
  | { readonly kind: 'pass'; readonly state: InputState }
  | {
      readonly kind: 'execute';
      readonly state: InputState;
      readonly action: ActionId;
      readonly count: number;
    };

export type InputDecision =
  | ResolvedInputDecision
  | TimedInputDecision
  | { readonly kind: 'count'; readonly state: InputState };

const EMPTY_KEYS: readonly KeyToken[] = [];

function resetState(state: InputState): InputState {
  return { mode: state.mode, keyBuffer: EMPTY_KEYS, countBuffer: '' };
}

function countValue(buffer: string): number {
  return buffer ? Number.parseInt(buffer, 10) : 0;
}

function matchInput(
  state: InputState,
  bindings: BindingSnapshot,
  buffer: readonly KeyToken[],
): TimedInputDecision | ResolvedInputDecision | null {
  let exact: ActionId | null = null;
  let longer = false;
  for (const { mode, tokens, action } of bindings.entries) {
    if (mode !== state.mode || !tokenPrefix(buffer, tokens)) continue;
    if (tokens.length === buffer.length) exact = action;
    else longer = true;
    if (exact && longer) break;
  }

  if (longer) {
    return {
      kind: 'pending',
      state: { ...state, keyBuffer: buffer },
      timeoutMs: exact ? 800 : 1200,
      timeoutAction: exact,
    };
  }
  return exact ? execute(state, exact) : null;
}

function execute(state: InputState, action: ActionId): ResolvedInputDecision {
  return {
    kind: 'execute',
    state: resetState(state),
    action,
    count: countValue(state.countBuffer),
  };
}

export function advanceInput(context: InputContext, key: KeyToken): InputDecision {
  const { mode, keyBuffer, countBuffer, bindings, allowCountPrefix } = context;
  const state: InputState = { mode, keyBuffer, countBuffer };
  if (allowCountPrefix && !keyBuffer.length && /^\d$/.test(key) && (key !== '0' || countBuffer)) {
    return { kind: 'count', state: { ...state, countBuffer: `${countBuffer}${key}` } };
  }

  if (keyBuffer.length) {
    const continuation = matchInput(state, bindings, [...keyBuffer, key]);
    if (continuation) return continuation;
    // A failed continuation drops the old prefix and its count before retrying at the root.
    const root = resetState(state);
    return matchInput(root, bindings, [key]) ?? { kind: 'pass', state: root };
  }

  return matchInput(state, bindings, [key]) ?? { kind: 'pass', state: resetState(state) };
}

export function resolveInputTimeout(pending: TimedInputDecision): ResolvedInputDecision {
  return pending.timeoutAction
    ? execute(pending.state, pending.timeoutAction)
    : { kind: 'pass', state: resetState(pending.state) };
}

export function cancelPendingInput(state: InputState): InputState | null {
  if (!state.keyBuffer.length && !state.countBuffer) return null;
  return resetState(state);
}

export function backspacePendingInput(state: InputState): InputState | null {
  if (!state.keyBuffer.length) {
    return state.countBuffer ? { ...state, countBuffer: state.countBuffer.slice(0, -1) } : null;
  }
  const buffer = state.keyBuffer;
  return { ...state, keyBuffer: buffer.length === 1 ? EMPTY_KEYS : buffer.slice(0, -1) };
}
