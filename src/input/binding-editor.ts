import type { ActionId } from '../core/actions';
import type {
  BindingContext,
  BindingEntry,
  BindingSnapshot,
  KeyToken,
} from '../core/binding-types';
import { tokenPrefix } from './key-sequence';
import { nativeTokenReservation } from './shortcut-catalog';

export interface BindingEditTarget {
  readonly context: BindingContext;
  readonly action: ActionId;
  readonly previous: string | null;
}

/** Validate only the proposed binding. Existing unrelated overrides cannot block this edit. */
export function inspectShortcut(
  bindings: BindingSnapshot,
  target: BindingEditTarget,
  tokens: readonly KeyToken[],
):
  | { readonly problem: 'empty' | 'native' }
  | {
      readonly exact: ActionId | undefined;
      readonly prefixes: readonly BindingEntry[];
    } {
  if (!tokens.length) return { problem: 'empty' };
  const { context, previous } = target;
  // Native continuations cancel the surface matcher just like native first keys.
  if (tokens.some((token) => nativeTokenReservation(context, token))) return { problem: 'native' };

  let exact: ActionId | undefined;
  const prefixes: BindingEntry[] = [];
  for (const entry of bindings.entries) {
    if (entry.mode !== context || entry.sequence === previous) continue;
    const other = entry.tokens;
    const samePrefix =
      other.length < tokens.length ? tokenPrefix(other, tokens) : tokenPrefix(tokens, other);
    if (!samePrefix) continue;
    if (other.length === tokens.length) exact = entry.action;
    else prefixes.push(entry);
  }
  return { exact, prefixes };
}
