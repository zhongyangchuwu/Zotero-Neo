import type { KeyToken } from '../core/binding-types';
import { bindingSequenceTokens, isSingleKeyCharacter, serializeBindingToken } from './key-sequence';

export interface KeyEventLike {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

const MODIFIER_KEY: Readonly<Record<string, true>> = {
  Control: true,
  Alt: true,
  Meta: true,
  Shift: true,
  CapsLock: true,
};

export function keyString(event: KeyEventLike): KeyToken | '' {
  const key = event.key;
  if (!key || key === 'Dead' || key === 'Unidentified') return '';
  if (Object.hasOwn(MODIFIER_KEY, key)) return '';

  const printable = isSingleKeyCharacter(key);
  const parts: string[] = [];
  if (event.ctrlKey || event.metaKey) parts.push('ctrl');
  if (event.altKey) parts.push('alt');
  // Printable keys normally encode Shift in event.key (D, ?, etc.). Space is
  // the exception: Shift+Space still reports " ", so retain Shift explicitly.
  // Named keys such as Tab/ArrowDown also need an explicit Shift token.
  if (event.shiftKey && (!printable || key === ' ')) parts.push('shift');
  parts.push(printable ? key : key.toLowerCase());
  return parts.join('+') as KeyToken;
}

/** Admit a DOM key only if its runtime token survives the saved shortcut codec unchanged. */
export function recordableKey(event: KeyEventLike): KeyToken | '' {
  const token = keyString(event);
  if (!token) return '';
  const notation = serializeBindingToken(token);
  if (notation === null) return '';
  const decoded = bindingSequenceTokens(notation);
  return decoded?.length === 1 && decoded[0] === token ? token : '';
}
