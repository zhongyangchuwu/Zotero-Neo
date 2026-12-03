import { PREFERENCE_PREFIX } from '../core/preferences';
import { MAX_SETTINGS_BYTES, SettingsJSONError } from '../settings-snapshots/json';

async function choose(window: Window, save: boolean) {
  const classes = Components.classes as unknown as typeof Cc;
  const filePicker = Components.interfaces.nsIFilePicker;
  const picker = classes['@mozilla.org/filepicker;1'].createInstance(filePicker);
  picker.init(
    (window as Window & { browsingContext: BrowsingContext }).browsingContext,
    save ? 'Export Neo Settings / 导出 Neo 设置' : 'Import Neo Settings / 导入 Neo 设置',
    save ? filePicker.modeSave : filePicker.modeOpen,
  );
  picker.appendFilter('JSON', '*.json');
  if (save) {
    picker.defaultExtension = 'json';
    picker.defaultString = 'zotero-neo-settings.json';
  } else if (picker.filterAll !== undefined) picker.appendFilters(picker.filterAll);
  const { promise, resolve } = Promise.withResolvers<nsIFilePicker.ResultCode>();
  picker.open(resolve);
  const result = await promise;
  const replace = save && result === filePicker.returnReplace;
  return result === filePicker.returnOK || replace ? { file: picker.file, replace } : null;
}

function fileIO(path: string): typeof IOUtils {
  if (path.toLowerCase().endsWith('.age')) throw new SettingsJSONError('encrypted');
  if (typeof IOUtils === 'undefined') Components.utils.importGlobalProperties(['IOUtils']);
  return IOUtils;
}

export function confirmSettingsImport(window: Window, title: string, message: string): boolean {
  return Services.prompt.confirm(
    window as unknown as Parameters<typeof Services.prompt.confirm>[0],
    title,
    message,
  );
}

export async function readSettingsJSONFile(
  window: Window,
  isCurrent: () => boolean,
): Promise<string | null> {
  if (!isCurrent()) return null;
  const choice = await choose(window, false);
  if (!choice || !isCurrent()) return null;
  const { path } = choice.file;
  const io = fileIO(path);
  const { type, size } = await io.stat(path);
  if (!isCurrent()) return null;
  if (type !== 'regular') throw new Error('Not a regular file');
  if (size !== undefined && size > MAX_SETTINGS_BYTES) throw new SettingsJSONError('oversized');
  const bytes = await io.read(path, { maxBytes: MAX_SETTINGS_BYTES + 1 });
  if (!isCurrent()) return null;
  if (bytes.length > MAX_SETTINGS_BYTES) throw new SettingsJSONError('oversized');
  if (typeof TextDecoder === 'undefined') Components.utils.importGlobalProperties(['TextDecoder']);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new SettingsJSONError('invalid');
  }
}

export async function writeSettingsJSONFile(
  window: Window,
  text: string,
  isCurrent: () => boolean,
): Promise<boolean> {
  if (!isCurrent()) return false;
  const choice = await choose(window, true);
  if (!choice || !isCurrent()) return false;
  const { file: destination, replace } = choice;
  const io = fileIO(destination.path);
  if (text.length > MAX_SETTINGS_BYTES) throw new SettingsJSONError('oversized');
  if (typeof TextEncoder === 'undefined') Components.utils.importGlobalProperties(['TextEncoder']);
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MAX_SETTINGS_BYTES) throw new SettingsJSONError('oversized');
  const parent = destination.parent;
  if (!parent) throw new Error('Choose an existing destination directory');
  // The staging name must not coincide with the user-selected destination.
  const prefix = destination.leafName.startsWith('.')
    ? 'neo-settings-stage'
    : '.neo-settings-stage';
  let stage: string | null = await io.createUniqueFile(parent.path, prefix, 0o600);
  try {
    if (!isCurrent()) return false;
    await io.write(stage, bytes);
    if (destination.exists() && !destination.isFile()) throw new Error('Not a regular file');
    if (!isCurrent()) return false;
    await io.move(stage, destination.path, { noOverwrite: !replace });
    stage = null;
    const saved = await io.read(destination.path, { maxBytes: bytes.length + 1 });
    if (saved.length !== bytes.length || !saved.every((byte, index) => byte === bytes[index]))
      throw new Error('The exported settings could not be verified');
    return true;
  } finally {
    if (stage) await io.remove(stage, { ignoreAbsent: true });
  }
}

function readPreferenceValue(name: string): string | number | boolean | undefined {
  const prefs = Services.prefs;
  const type = prefs.getPrefType(name);
  if (type === 128) return prefs.getBoolPref(name);
  if (type === 64) return prefs.getIntPref(name);
  if (type === 32) return prefs.getStringPref(name);
}

export const neoSettingsJSONPreferences = {
  read(key: string): string | number | boolean | undefined {
    const name = `${PREFERENCE_PREFIX}.${key}`;
    return Services.prefs.prefHasUserValue(name) ? readPreferenceValue(name) : undefined;
  },
  write(key: string, value: string | number | boolean): void {
    const name = `${PREFERENCE_PREFIX}.${key}`;
    const prefs = Services.prefs;
    if (typeof value === 'boolean') prefs.setBoolPref(name, value);
    else if (typeof value === 'number') prefs.setIntPref(name, value);
    else prefs.setStringPref(name, value);
    // Gecko can elide an override whose value equals the built-in default.
    if (readPreferenceValue(name) !== value) throw new Error('The Neo preference did not persist');
  },
  clear(key: string): void {
    const name = `${PREFERENCE_PREFIX}.${key}`;
    const prefs = Services.prefs;
    if (!prefs.prefHasUserValue(name)) return;
    prefs.clearUserPref(name);
    if (prefs.prefHasUserValue(name)) throw new Error('The Neo preference did not reset');
  },
};
