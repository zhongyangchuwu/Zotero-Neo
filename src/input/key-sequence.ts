import type { KeyToken } from '../core/binding-types';

// Kept outside saved notation for compatibility with the old runtime framing.
const RESERVED_KEY_CHARACTER = '\u001f';

const MODIFIER_NOTATION = { ctrl: 'C', alt: 'M', shift: 'S' } as const;
type Modifier = keyof typeof MODIFIER_NOTATION;
const MODIFIER_ORDER = Object.keys(MODIFIER_NOTATION) as Modifier[];
const NOTATION_MODIFIERS = new Map(
  MODIFIER_ORDER.map((modifier) => [MODIFIER_NOTATION[modifier].toLowerCase(), modifier] as const),
);

// First spelling is canonical; the remaining spellings are accepted aliases.
const LEGACY_KEY_NAMES = {
  enter: ['Enter', 'cr'],
  return: ['Return'],
  escape: ['Esc', 'escape'],
  tab: ['Tab'],
  backspace: ['BS', 'backspace'],
  delete: ['Del', 'delete'],
  arrowup: ['Up'],
  arrowdown: ['Down'],
  arrowleft: ['Left'],
  arrowright: ['Right'],
  home: ['Home'],
  end: ['End'],
  pageup: ['PageUp'],
  pagedown: ['PageDown'],
  insert: ['Insert'],
} as const;
const KEY_NAMES = { ' ': ['Space'], '<': ['lt'], ...LEGACY_KEY_NAMES } as const;
const SAVED_KEY_TOKENS = new Map<string, string>();
for (const [token, names] of Object.entries(KEY_NAMES)) {
  for (const name of names) SAVED_KEY_TOKENS.set(name.toLowerCase(), token);
}

// Recognize even retired named keys before serialization rejects them. Otherwise
// a legacy Ctrl+Media... binding would become Ctrl+m followed by literal keys.
const LEGACY_NAMED_KEYS = [
  ...Object.keys(LEGACY_KEY_NAMES),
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
  'numlock',
  'capslock',
  'pause',
];
const MAX_LEGACY_NAME_LENGTH = Math.max(...LEGACY_NAMED_KEYS.map((name) => name.length));
const FUNCTION_KEY = /^f(?:2[0-4]|1\d|[1-9])/;

function codePointAt(value: string, index: number): KeyToken {
  return String.fromCodePoint(value.codePointAt(index)!) as KeyToken;
}

export function isSingleKeyCharacter(value: string): boolean {
  const point = value.codePointAt(0);
  return point !== undefined && value.length === (point > 0xffff ? 2 : 1);
}

function functionKeyToken(value: string): string | null {
  if (value[0] !== 'f' && value[0] !== 'F') return null;
  const normalized = value.toLowerCase();
  return FUNCTION_KEY.exec(normalized)?.[0] === normalized ? normalized : null;
}

function normalizeModifiers(values: readonly Modifier[]): readonly Modifier[] {
  return values.length > 1
    ? MODIFIER_ORDER.filter((modifier) => values.includes(modifier))
    : values;
}

function printableToken(value: string, modifiers: readonly Modifier[]): KeyToken | null {
  if (!modifiers.includes('shift')) return joinKeyToken(value, modifiers);
  if (/^[0-9]$/.test(value)) return null;
  return joinKeyToken(
    /^[A-Za-z]$/.test(value) ? value.toUpperCase() : value,
    modifiers.filter((modifier) => modifier !== 'shift'),
  );
}

function joinKeyToken(terminal: string, modifiers: readonly Modifier[]): KeyToken {
  return (modifiers.length ? `${modifiers.join('+')}+${terminal}` : terminal) as KeyToken;
}

function notationTokenAt(
  sequence: string,
  index: number,
): { readonly token: KeyToken; readonly end: number } | null {
  const modifiers: Modifier[] = [];
  let start = index + 1;
  while (sequence[start + 1] === '-') {
    const modifier = NOTATION_MODIFIERS.get(sequence[start]!.toLowerCase());
    if (!modifier) break;
    modifiers.push(modifier);
    start += 2;
  }

  let close = start;
  while (close < sequence.length && sequence[close] !== '>') {
    if (sequence[close] === '<' && (close !== start || sequence[close + 1] !== '>')) return null;
    close++;
  }
  if (close === sequence.length) return null;
  // '>' itself can only be a terminal when followed by the closing '>'.
  if (close === start && sequence[++close] !== '>') return null;

  const terminal = sequence.slice(start, close);
  const special = SAVED_KEY_TOKENS.get(terminal.toLowerCase()) ?? functionKeyToken(terminal);
  const ordered = normalizeModifiers(modifiers);
  const token =
    special !== null
      ? joinKeyToken(special, ordered)
      : ordered.length && isSingleKeyCharacter(terminal)
        ? printableToken(terminal, ordered)
        : null;
  return token ? { token, end: close + 1 } : null;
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
  let start = 0;
  let prefix = '';
  for (
    let separator = token.indexOf('+');
    separator > start;
    separator = token.indexOf('+', start)
  ) {
    const modifier = token.slice(start, separator);
    if (!Object.hasOwn(MODIFIER_NOTATION, modifier)) return null;
    prefix += `${MODIFIER_NOTATION[modifier as Modifier]}-`;
    start = separator + 1;
  }
  const terminal = start ? token.slice(start) : token;
  const named = Object.hasOwn(KEY_NAMES, terminal)
    ? KEY_NAMES[terminal as keyof typeof KEY_NAMES][0]
    : functionKeyToken(terminal)?.toUpperCase();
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
  const remaining = value.slice(index, index + MAX_LEGACY_NAME_LENGTH).toLowerCase();
  let winner = FUNCTION_KEY.exec(remaining)?.[0] ?? null;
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
  let modifiers: Modifier[] | undefined;
  let cursor = index;
  for (;;) {
    let recognized: Modifier | undefined;
    for (const modifier of MODIFIER_ORDER) {
      const end = cursor + modifier.length;
      if (value[end] !== '+' || value.slice(cursor, end).toLowerCase() !== modifier) continue;
      recognized = modifier;
      break;
    }
    if (!recognized) break;
    (modifiers ??= []).push(recognized);
    cursor += recognized.length + 1;
  }
  if (!modifiers || cursor === value.length) return null;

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
      const token =
        terminal !== ' ' && isSingleKeyCharacter(terminal)
          ? printableToken(terminal, modifiers)
          : joinKeyToken(terminal, modifiers);
      if (!token) return null;
      tokens.push(token);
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
