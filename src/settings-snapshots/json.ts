import {
  APPEARANCE_CUSTOM_CSS_KEY,
  APPEARANCE_PRESET_KEY,
  isAppearancePreset,
} from '../core/appearance-preferences';
import {
  BINDINGS_PREFERENCE_KEY as BINDINGS,
  BINDING_SCHEMA_VERSION,
  KEY_GUIDE_NUMBER_SPECS,
  MAIN_STARTUP_FOCUS_PREFERENCE_KEY,
  READER_SCROLL_NUMBER_SPECS,
  isMainStartupFocus,
} from '../core/preferences';
import { migrateBindingPreferences } from '../input/binding-preferences';
import { isActionId } from '../core/actions';
import { migrateRetiredShortcutActions, parseBindingOverrides } from '../input/bindings';
import { BINDING_CONTEXTS } from '../core/binding-types';
import { OPTIONAL_MODULE_IDS } from '../core/module-catalog';

type Primitive = boolean | number | string;
export interface SettingsJSONPreferences {
  read(key: string): Primitive | undefined;
  /** Mutations must verify persistence and throw on failure. */
  write(key: string, value: Primitive): void;
  clear(key: string): void;
}

const messages = {
  encrypted: 'Encrypted settings files are no longer supported.',
  invalid: 'This is not a valid Neo settings file.',
  oversized: 'The settings file exceeds the size limit.',
  'no-neo': 'This settings file has no Neo settings section.',
};
export class SettingsJSONError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = 'SettingsJSONError';
  }
}

export const MAX_SETTINGS_BYTES = 32 * 1024 * 1024;
const FORMAT = 'zotero-neo-settings';
const NEO = 'zotero-neo';
const BINDING_VERSION_KEY = 'bindings.schemaVersion';
const UNSAFE_KEYS = { ['__proto__']: true, constructor: true, prototype: true };
const CREDENTIAL_TEXT =
  /(?:https?:\/\/[^/:\s]*:[^/\s]*@|[?&#](?:access_token|api_key|apikey|password|token|secret|client_secret|authorization)=)/iu;
const range = (value: unknown, minimum: number, maximum: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum;
const limitedText = (value: unknown, maximum: number): value is string =>
  typeof value === 'string' && value.length <= maximum && !value.includes('\0');
const portableText = (value: unknown): value is string =>
  limitedText(value, 2 * 1024 * 1024) && !CREDENTIAL_TEXT.test(value);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const BOOLEAN_KEYS = [
  'picker.mouse.enabled',
  'mode.visual.enabled',
  'marks.persist',
  'smoothScroll.stopOnRelease',
  'keyGuide.enabled',
  ...OPTIONAL_MODULE_IDS.map((id) => `modules.${id}.enabled`),
];
const TEXT_KEYS = [
  'language',
  'tags.separator',
  'defaultHighlightColor',
  'scroll.mode',
  'appearance.theme',
  'appearance.interaction.colorPreset',
  'appearance.interaction.markerWeight',
  'appearance.interaction.statusStyle',
  'appearance.interaction.customThemes',
  APPEARANCE_CUSTOM_CSS_KEY,
];
const fields = new Map<string, (value: unknown) => boolean>([
  ...BOOLEAN_KEYS.map((key) => [key, (value: unknown) => typeof value === 'boolean'] as const),
  ...TEXT_KEYS.map((key) => [key, portableText] as const),
  [MAIN_STARTUP_FOCUS_PREFERENCE_KEY, isMainStartupFocus],
  [APPEARANCE_PRESET_KEY, isAppearancePreset],
  ['appearance.interaction.markerWidth', (value) => range(value, -(2 ** 31), 2 ** 31 - 1)],
  ...[...Object.values(READER_SCROLL_NUMBER_SPECS), ...Object.values(KEY_GUIDE_NUMBER_SPECS)].map(
    ({ key, minimum, maximum }) =>
      [key, (value: unknown) => range(value, minimum, maximum)] as const,
  ),
]);

function invalid(): never {
  throw new SettingsJSONError('invalid');
}

function checkSize(value: string): void {
  // Bootstrap may not expose TextEncoder; count UTF-8 without allocating another file buffer.
  let bytes = value.length;
  for (let i = 0; bytes <= MAX_SETTINGS_BYTES && i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) continue;
    const next = value.charCodeAt(i + 1);
    if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      bytes += 2;
      i++;
    } else bytes += code < 0x800 ? 1 : 2;
  }
  if (bytes > MAX_SETTINGS_BYTES) throw new SettingsJSONError('oversized');
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return invalid();
  }
}

/** JSON.parse discards duplicate object members. Check their decoded names, skipping opaque data. */
function checkMembers(text: string, neoIndex?: number): void {
  const objects: (Set<string> | undefined)[] = [];
  let depth = 0;
  let opaque = 0;
  let inSections = false;
  let section = 0;
  let key = '';
  for (let i = 0; i < text.length; i++) {
    const token = text[i];
    if (token === '"') {
      const start = i;
      while (text[++i] !== '"') {
        if (text[i] === '\\') i++;
      }
      const keys = objects[depth];
      if (opaque || !keys) continue;
      let end = i + 1;
      while (' \r\n\t'.includes(text[end]!)) end++;
      if (text[end] !== ':') continue;
      key = JSON.parse(text.slice(start, i + 1)) as string;
      if (Object.hasOwn(UNSAFE_KEYS, key) || keys.has(key)) invalid();
      keys.add(key);
    } else if (token === '{' || token === '[') {
      depth++;
      if (opaque) continue;
      if (neoIndex !== undefined && depth === 2) {
        inSections = key === 'sections';
        if (!inSections && key !== 'producer') opaque = depth;
      } else if (inSections && depth === 3 && section++ !== neoIndex) opaque = depth;
      if (!opaque && depth > 32) invalid();
      if (!opaque && token === '{') objects[depth] = new Set();
    } else if (token === '}' || token === ']') {
      if (opaque === depth) opaque = 0;
      if (depth === 2) inSections = false;
      if (!opaque) objects[depth] = undefined;
      depth--;
    }
  }
}

function plainValue(value: unknown): boolean {
  if (typeof value === 'string') return limitedText(value, 2 * 1024 * 1024);
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(plainValue);
  if (record(value)) return Object.values(value).every(plainValue);
  return value === null || typeof value === 'boolean';
}

function canonicalOverrides(raw: string): string {
  if (raw === '') return raw;
  const input = parse(raw);
  if (!record(input)) invalid();
  const canonical = parseBindingOverrides(raw);
  if (Object.keys(canonical).length !== Object.keys(input).length) invalid();
  for (const [key, action] of Object.entries(canonical)) {
    if (!BINDING_CONTEXTS.some((mode) => key.startsWith(`${mode}:`))) invalid();
    if (action !== null && !isActionId(action)) invalid();
  }
  return JSON.stringify(canonical);
}

function prepareBindings(version: unknown, raw: unknown): string {
  if (!range(version, 0, BINDING_SCHEMA_VERSION) || !portableText(raw)) invalid();
  if (raw === '') return raw;
  const input = parse(raw);
  if (!record(input)) invalid();
  checkMembers(raw);
  // Validate before migration can discard arbitrary actions. Recognize inactive historical rows.
  const translated = migrateRetiredShortcutActions(raw);
  const candidates = translated === raw ? input : (parse(translated) as Record<string, unknown>);
  for (const [key, action] of Object.entries(input)) {
    const inactive = version < 17 && /^(?:reader-)?insert:/u.test(key);
    const dropped =
      !Object.hasOwn(candidates, key) ||
      (version < 7 &&
        typeof action === 'string' &&
        /^(?:mainFocusSearch|mainAdvancedSearch|yankParagraph)$/u.test(action));
    if (!inactive && !dropped) continue;
    const validKey = inactive ? key.replace(/^(?:reader-)?insert:/u, 'reader-normal:') : key;
    canonicalOverrides(JSON.stringify({ [validKey]: dropped ? null : candidates[key] }));
    delete candidates[key];
  }
  const canonical = canonicalOverrides(JSON.stringify(candidates));
  if (version === BINDING_SCHEMA_VERSION) return canonical;
  let overrides = raw;
  const savedVersion = version;
  function get(key: string, fallback: boolean): boolean;
  function get(key: string, fallback: number): number;
  function get(key: string, fallback: string): string;
  function get(key: string, fallback: Primitive): Primitive {
    return key === BINDINGS ? overrides : key === BINDING_VERSION_KEY ? savedVersion : fallback;
  }
  migrateBindingPreferences({
    get,
    set(key, value) {
      if (key === BINDINGS && typeof value === 'string') overrides = value;
    },
    clear() {
      overrides = '';
    },
  });
  return canonicalOverrides(migrateRetiredShortcutActions(overrides));
}

export function exportSettingsJSON(
  versions: { neo: string; zotero: string },
  preferences: SettingsJSONPreferences,
): string {
  if (!limitedText(versions.neo, 128) || !limitedText(versions.zotero, 128)) invalid();
  const entries: { key: string; state: { kind: 'set'; value: unknown } }[] = [];
  for (const [key, valid] of fields) {
    const value = preferences.read(key);
    if (valid(value)) entries.push({ key, state: { kind: 'set', value } });
  }
  const raw = preferences.read(BINDINGS);
  if (raw !== undefined) {
    const version = preferences.read(BINDING_VERSION_KEY) ?? 0;
    try {
      const overrides = prepareBindings(version, raw);
      entries.push({
        key: BINDINGS,
        state: { kind: 'set', value: { schemaVersion: BINDING_SCHEMA_VERSION, overrides } },
      });
    } catch (error) {
      if (!(error instanceof SettingsJSONError)) throw error;
    }
  }
  const text = JSON.stringify({
    format: FORMAT,
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    producer: { name: 'Zotero Neo', version: versions.neo },
    zoteroVersion: versions.zotero,
    sections: [{ adapterID: NEO, schemaVersion: 1, sourceVersion: versions.neo, entries }],
  });
  checkSize(text);
  return text;
}

type Change = { key: string; value: Primitive | undefined };
type ApplyResult = { readonly applied: number; readonly failedKey?: string };
function save(
  preferences: SettingsJSONPreferences,
  key: string,
  value: Primitive | undefined,
): void {
  if (value === undefined) preferences.clear(key);
  else preferences.write(key, value);
}

export function prepareSettingsImport(text: string): {
  readonly count: number;
  readonly ignored: number;
  apply(preferences: SettingsJSONPreferences): ApplyResult;
} {
  checkSize(text);
  if (/^\s*(?:-----BEGIN AGE ENCRYPTED FILE-----|age-encryption\.org\/v1(?:\r?\n|$))/u.test(text))
    throw new SettingsJSONError('encrypted');
  const data = parse(text);
  if (!record(data) || data.format !== FORMAT || data.schemaVersion !== 1 || !validMetadata(data))
    invalid();
  const { sections } = data;
  if (!Array.isArray(sections) || sections.length > 64) invalid();
  const adapters = new Set<string>();
  let neoIndex = -1;
  let entries: unknown[] = [];
  for (const [index, section] of sections.entries()) {
    if (!record(section)) invalid();
    const { adapterID, schemaVersion, sourceVersion, entries: payload } = section;
    if (!validAdapter(adapterID) || adapters.has(adapterID)) invalid();
    adapters.add(adapterID);
    if (adapterID !== NEO) continue;
    if (schemaVersion !== 1 || !limitedText(sourceVersion, 128)) invalid();
    if (!Array.isArray(payload) || payload.length > 20_000) invalid();
    neoIndex = index;
    entries = payload;
  }
  if (neoIndex === -1) throw new SettingsJSONError('no-neo');
  checkMembers(text, neoIndex);
  const changes: Change[] = [];
  const seen = new Set<string>();
  let ignored = sections.length - 1;
  for (const entry of entries) {
    if (!record(entry)) invalid();
    if (!validKey(entry.key) || seen.has(entry.key) || !record(entry.state)) invalid();
    const { key, state } = entry;
    seen.add(key);
    if (state.kind === 'set') {
      if (Object.keys(state).length !== 2 || !plainValue(state.value)) invalid();
    } else if (state.kind !== 'reset' || Object.keys(state).length !== 1) invalid();
    const valid = fields.get(key);
    if (!valid && key !== BINDINGS) {
      ignored++;
    } else if (state.kind === 'reset') {
      changes.push({ key, value: undefined });
    } else if (key === BINDINGS) {
      const value = state.value;
      if (!record(value) || Object.keys(value).length !== 2) invalid();
      changes.push({ key, value: prepareBindings(value.schemaVersion, value.overrides) });
    } else {
      if (!valid?.(state.value)) invalid();
      changes.push({ key, value: state.value as Primitive });
    }
  }
  return {
    count: changes.length,
    ignored,
    apply(preferences) {
      let applied = 0;
      for (const { key, value } of changes) {
        try {
          save(preferences, key, value);
          if (key === BINDINGS)
            save(
              preferences,
              BINDING_VERSION_KEY,
              value === undefined ? undefined : BINDING_SCHEMA_VERSION,
            );
        } catch {
          return { applied, failedKey: key };
        }
        applied++;
      }
      return { applied };
    },
  };
}

const validAdapter = (value: unknown): value is string =>
  limitedText(value, 128) && /^[a-z][a-z0-9.-]*$/u.test(value);
const validKey = (value: unknown): value is string =>
  limitedText(value, 512) &&
  /^[\w-]+(?:\.[\w-]+)*$/u.test(value) &&
  !/^extensions\.zotero(?:-neo)?\./u.test(value) &&
  !value.split('.').some((key) => Object.hasOwn(UNSAFE_KEYS, key));
function validMetadata(data: Record<string, unknown>): boolean {
  return (
    limitedText(data.createdAt, 64) &&
    Number.isFinite(Date.parse(data.createdAt)) &&
    record(data.producer) &&
    data.producer.name === 'Zotero Neo' &&
    limitedText(data.producer.version, 128) &&
    limitedText(data.zoteroVersion, 128)
  );
}
