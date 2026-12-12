import type { ActionId } from '../core/actions';
import type { BindingContext, BindingSnapshot, KeyToken } from '../core/binding-types';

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

function resetState(mode: BindingContext): InputState {
  return { mode, keyBuffer: EMPTY_KEYS, countBuffer: '' };
}

function execute(
  mode: BindingContext,
  action: ActionId,
  countBuffer: string,
): ResolvedInputDecision {
  return {
    kind: 'execute',
    state: resetState(mode),
    action,
    count: countBuffer ? Number.parseInt(countBuffer, 10) : 0,
  };
}

export function advanceInput(context: InputContext, key: KeyToken): InputDecision {
  const { mode, bindings, allowCountPrefix } = context;
  let { keyBuffer, countBuffer } = context;
  if (allowCountPrefix && !keyBuffer.length && /^\d$/.test(key) && (key !== '0' || countBuffer)) {
    return { kind: 'count', state: { mode, keyBuffer, countBuffer: `${countBuffer}${key}` } };
  }

  let node = bindings.node(mode, keyBuffer)?.children?.[key];
  if (!node && keyBuffer.length) {
    // Failed continuations retry at the root without the old prefix or count.
    keyBuffer = EMPTY_KEYS;
    countBuffer = '';
    node = bindings.node(mode, keyBuffer)?.children?.[key];
  }
  if (node?.children) {
    return {
      kind: 'pending',
      state: { mode, keyBuffer: [...keyBuffer, key], countBuffer },
      timeoutMs: node.action ? 800 : 1200,
      timeoutAction: node.action ?? null,
    };
  }
  return node?.action
    ? execute(mode, node.action, countBuffer)
    : { kind: 'pass', state: resetState(mode) };
}

export function resolveInputTimeout(pending: TimedInputDecision): ResolvedInputDecision {
  const { mode, countBuffer } = pending.state;
  return pending.timeoutAction
    ? execute(mode, pending.timeoutAction, countBuffer)
    : { kind: 'pass', state: resetState(mode) };
}

export function cancelPendingInput(state: InputState): InputState | null {
  if (!state.keyBuffer.length && !state.countBuffer) return null;
  return resetState(state.mode);
}

export function backspacePendingInput(state: InputState): InputState | null {
  if (!state.keyBuffer.length) {
    return state.countBuffer ? { ...state, countBuffer: state.countBuffer.slice(0, -1) } : null;
  }
  const buffer = state.keyBuffer;
  return { ...state, keyBuffer: buffer.length === 1 ? EMPTY_KEYS : buffer.slice(0, -1) };
}
