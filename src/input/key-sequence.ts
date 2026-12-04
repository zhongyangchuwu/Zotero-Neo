import type { KeyToken } from '../core/binding-types';

// Kept outside saved notation for compatibility with the old runtime framing.
const RESERVED_KEY_CHARACTER = '\u001f';

const MODIFIER_ORDER = ['ctrl', 'alt', 'shift'] as const;
type Modifier = (typeof MODIFIER_ORDER)[number];

const SPECIAL_KEY_ALIASES: Readonly<Record<string, string>> = {
  space: ' ',
  lt: '<',
  enter: 'enter',
  cr: 'enter',
  return: 'return',
  esc: 'escape',
  escape: 'escape',
  tab: 'tab',
  bs: 'backspace',
  backspace: 'backspace',
  del: 'delete',
  delete: 'delete',
  up: 'arrowup',
  down: 'arrowdown',
  left: 'arrowleft',
  right: 'arrowright',
  home: 'home',
  end: 'end',
  pageup: 'pageup',
  pagedown: 'pagedown',
  insert: 'insert',
};

const INTERNAL_KEY_NAMES: Readonly<Record<string, string>> = {
  ' ': 'Space',
  '<': 'lt',
  enter: 'Enter',
  return: 'Return',
  escape: 'Esc',
  tab: 'Tab',
  backspace: 'BS',
  delete: 'Del',
  arrowup: 'Up',
  arrowdown: 'Down',
  arrowleft: 'Left',
  arrowright: 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  insert: 'Insert',
};

const LEGACY_NAMED_KEYS = [
  'audiovolumedown',
  'audiovolumemute',
  'audiovolumeup',
  'launchapplication1',
  'launchapplication2',
  'launchmediaplayer',
  'mediatrackprevious',
  'mediaplaypause',
  'mediatracknext',
  'browserfavorites',
  'browserrefresh',
  'browserforward',
  'browsersearch',
  'browserback',
  'browserhome',
  'browserstop',
  'contextmenu',
  'printscreen',
  'scrolllock',
  'arrowright',
  'arrowdown',
  'arrowleft',
  'arrowup',
  'backspace',
  'pagedown',
  'pageup',
  'numlock',
  'capslock',
  'insert',
  'delete',
  'escape',
  'return',
  'enter',
  'pause',
  'home',
  'end',
  'tab',
] as const;

function codePointAt(value: string, index: number): KeyToken {
  return String.fromCodePoint(value.codePointAt(index)!) as KeyToken;
}

export function isSingleKeyCharacter(value: string): boolean {
  const point = value.codePointAt(0);
  return point !== undefined && value.length === (point > 0xffff ? 2 : 1);
}

function functionKeyToken(value: string): string | null {
  const normalized = value.toLowerCase();
  return /^f(?:[1-9]|1\d|2[0-4])$/.test(normalized) ? normalized : null;
}

function normalizeSpecialKey(value: string): string | null {
  return ownName(SPECIAL_KEY_ALIASES, value.toLowerCase()) ?? functionKeyToken(value);
}

function ownName(
  names: Readonly<Partial<Record<string, string>>>,
  name: string,
): string | undefined {
  return Object.hasOwn(names, name) ? names[name] : undefined;
}

function normalizeModifiers(values: readonly Modifier[]): readonly Modifier[] {
  const unique = new Set(values);
  return MODIFIER_ORDER.filter((modifier) => unique.has(modifier));
}

function normalizeShiftedPrintable(
  value: string,
  modifiers: readonly Modifier[],
): { readonly terminal: string; readonly modifiers: readonly Modifier[] } | null {
  if (!modifiers.includes('shift')) return { terminal: value, modifiers };
  const withoutShift = modifiers.filter((modifier) => modifier !== 'shift');
  if (/^[A-Za-z]$/.test(value)) {
    return { terminal: value.toUpperCase(), modifiers: withoutShift };
  }
  if (/^[0-9]$/.test(value)) return null;
  return { terminal: value, modifiers: withoutShift };
}

function parseNotationToken(source: string): KeyToken | null {
  const modifiers: Modifier[] = [];
  let terminalSource = source;
  while (terminalSource.length >= 2 && terminalSource[1] === '-') {
    const modifier = terminalSource[0]!.toLowerCase();
    if (modifier === 'c') modifiers.push('ctrl');
    else if (modifier === 'm') modifiers.push('alt');
    else if (modifier === 's') modifiers.push('shift');
    else break;
    terminalSource = terminalSource.slice(2);
  }
  if (!terminalSource) return null;

  const special = normalizeSpecialKey(terminalSource);
  if (special !== null) {
    const prefix = normalizeModifiers(modifiers);
    return joinKeyToken(special, prefix);
  }

  if (!isSingleKeyCharacter(terminalSource) || modifiers.length === 0) return null;
  const shifted = normalizeShiftedPrintable(terminalSource, normalizeModifiers(modifiers));
  if (!shifted) return null;
  return joinKeyToken(shifted.terminal, shifted.modifiers);
}

function joinKeyToken(terminal: string, modifiers: readonly Modifier[]): KeyToken {
  return (modifiers.length ? `${modifiers.join('+')}+${terminal}` : terminal) as KeyToken;
}

function notationTokenAt(
  sequence: string,
  index: number,
): { readonly token: KeyToken; readonly end: number } | null {
  let close = sequence.indexOf('>', index + 1);
  while (close >= 0) {
    const token = parseNotationToken(sequence.slice(index + 1, close));
    if (token) return { token, end: close + 1 };
    close = sequence.indexOf('>', close + 1);
  }
  return null;
}

export function bindingSequenceTokens(sequence: string): readonly KeyToken[] | null {
  if (!sequence || sequence.includes(RESERVED_KEY_CHARACTER)) return null;
  const tokens: KeyToken[] = [];
  let index = 0;
  while (index < sequence.length) {
    if (sequence[index] === '<') {
      const notation = notationTokenAt(sequence, index);
      if (!notation) return null;
      tokens.push(notation.token);
      index = notation.end;
      continue;
    }
    const token = codePointAt(sequence, index);
    tokens.push(token);
    index += token.length;
  }
  return tokens;
}

export function tokenPrefix(prefix: readonly string[], candidate: readonly string[]): boolean {
  return (
    prefix.length <= candidate.length && prefix.every((token, index) => candidate[index] === token)
  );
}

/** Render a runtime token only if it can be represented in saved notation. */
export function serializeBindingToken(token: string): string | null {
  let terminal = token;
  let prefix = '';
  for (let separator = terminal.indexOf('+'); separator > 0; separator = terminal.indexOf('+')) {
    const modifier = terminal.slice(0, separator);
    if (modifier === 'ctrl') prefix += 'C-';
    else if (modifier === 'alt') prefix += 'M-';
    else if (modifier === 'shift') prefix += 'S-';
    else return null;
    terminal = terminal.slice(separator + 1);
  }
  const named = ownName(INTERNAL_KEY_NAMES, terminal) ?? functionKeyToken(terminal)?.toUpperCase();
  if (named) return `<${prefix}${named}>`;
  if (terminal === RESERVED_KEY_CHARACTER || !isSingleKeyCharacter(terminal)) return null;
  return prefix ? `<${prefix}${terminal}>` : terminal;
}

export function serializeBindingTokens(tokens: readonly string[]): string {
  let sequence = '';
  for (const token of tokens) {
    const rendered = serializeBindingToken(token);
    if (rendered === null) return '';
    sequence += rendered;
  }
  return sequence;
}

interface ParsedSequence {
  readonly sequence: string;
  readonly tokens: readonly KeyToken[];
}

export function parseBindingSequence(sequence: string): ParsedSequence | null {
  const tokens = bindingSequenceTokens(sequence);
  return tokens && { sequence: serializeBindingTokens(tokens), tokens: Object.freeze(tokens) };
}

export function canonicalBindingSequence(sequence: string): string | null {
  return parseBindingSequence(sequence)?.sequence ?? null;
}

export function bindingSequenceIsStrictPrefix(left: string, right: string): boolean {
  const leftTokens = bindingSequenceTokens(left);
  const rightTokens = bindingSequenceTokens(right);
  if (!leftTokens || !rightTokens || leftTokens.length >= rightTokens.length) return false;
  return tokenPrefix(leftTokens, rightTokens);
}

function legacyNamedKeyAt(value: string, index: number): string | null {
  const remaining = value.slice(index).toLowerCase();
  const functionKey = /^f(?:2[0-4]|1\d|[1-9])/.exec(remaining)?.[0] ?? null;
  let winner = functionKey;
  for (const name of LEGACY_NAMED_KEYS) {
    if (remaining.startsWith(name) && (!winner || name.length > winner.length)) winner = name;
  }
  return winner;
}

function legacyModifiedTokenAt(
  value: string,
  index: number,
): {
  readonly terminal: string;
  readonly modifiers: readonly Modifier[];
  readonly end: number;
} | null {
  const modifiers: Modifier[] = [];
  let cursor = index;
  while (true) {
    const tail = value.slice(cursor).toLowerCase();
    if (tail.startsWith('ctrl+')) {
      modifiers.push('ctrl');
      cursor += 5;
    } else if (tail.startsWith('alt+')) {
      modifiers.push('alt');
      cursor += 4;
    } else if (tail.startsWith('shift+')) {
      modifiers.push('shift');
      cursor += 6;
    } else {
      break;
    }
  }
  if (!modifiers.length || cursor === value.length) return null;

  const terminal = legacyNamedKeyAt(value, cursor) ?? codePointAt(value, cursor);
  return { terminal, modifiers: normalizeModifiers(modifiers), end: cursor + terminal.length };
}

export function parseLegacyBindingSequence(sequence: string): ParsedSequence | null {
  if (!sequence || sequence.includes(RESERVED_KEY_CHARACTER)) return null;
  const tokens: KeyToken[] = [];
  let index = 0;

  while (index < sequence.length) {
    if (sequence[index] === '<') {
      const notation = notationTokenAt(sequence, index);
      if (notation) {
        tokens.push(notation.token);
        index = notation.end;
        continue;
      }
    }

    const modified = legacyModifiedTokenAt(sequence, index);
    if (modified) {
      const { terminal, modifiers } = modified;
      const shifted =
        terminal !== ' ' && isSingleKeyCharacter(terminal)
          ? normalizeShiftedPrintable(terminal, modifiers)
          : modified;
      if (!shifted) return null;
      tokens.push(joinKeyToken(shifted.terminal, shifted.modifiers));
      index = modified.end;
      continue;
    }

    // In the old flat grammar a whole value such as "enter" or "f1" was
    // indistinguishable from the named key emitted by KeyboardEvent.key.
    // Prefer named-key behavior only for the whole legacy sequence. Do not
    // greedily reinterpret words such as "custom-tab" as containing Tab.
    if (index === 0) {
      const named = legacyNamedKeyAt(sequence, 0);
      if (named && named.length === sequence.length) {
        tokens.push(named as KeyToken);
        index = sequence.length;
        continue;
      }
    }

    const token = codePointAt(sequence, index);
    tokens.push(token);
    index += token.length;
  }

  const canonical = serializeBindingTokens(tokens);
  return canonical ? { sequence: canonical, tokens: Object.freeze(tokens) } : null;
}
