import { SHA256 } from './paper-storage-shapes';

const MAX_JSON_BYTES = 32 * 1024 * 1024;
const DIRECTORY_TYPE = 1;

export class InvalidPaperJSON extends Error {}

function child(directory: nsIFile, name: string): nsIFile {
  const file = directory.clone();
  file.append(name);
  return file;
}

function isDirectory(file: nsIFile): boolean {
  if (!file.exists()) return false;
  if (file.isSymlink() || !file.isDirectory()) throw new Error('Unsafe paper workbench directory.');
  return true;
}

function isRegular(file: nsIFile): boolean {
  if (!file.exists()) return false;
  if (file.isSymlink() || !file.isFile() || file.isSpecial())
    throw new Error('Unsafe paper workbench file.');
  return true;
}

async function pickExport(owner: Window, filename: string) {
  const classes = Components.classes as unknown as typeof Cc;
  const type = Components.interfaces.nsIFilePicker;
  const picker = classes['@mozilla.org/filepicker;1'].createInstance(type);
  picker.init(
    (owner as Window & { browsingContext: BrowsingContext }).browsingContext,
    'Export Paper Workbench Fixture',
    type.modeSave,
  );
  picker.appendFilter('JSON', '*.json');
  picker.defaultExtension = 'json';
  picker.defaultString = filename;
  const { promise, resolve } = Promise.withResolvers<nsIFilePicker.ResultCode>();
  picker.open(resolve);
  const result = await promise;
  return result === type.returnOK || result === type.returnReplace
    ? { file: picker.file, replace: result === type.returnReplace }
    : null;
}

/** Never follow user-created links or treat a directory name as an attachment path. */
export async function indexedPaperHashes(): Promise<string[]> {
  const root = child(Services.dirsvc.get('ProfD', Components.interfaces.nsIFile), 'zotero-neo');
  const base = child(root, 'paper-workbench');
  if (!isDirectory(root) || !isDirectory(base)) return [];
  const hashes: string[] = [];
  if (typeof IOUtils === 'undefined') Components.utils.importGlobalProperties(['IOUtils']);
  for (const path of await IOUtils.getChildren(base.path)) {
    const hash = path.slice(base.path.length + 1);
    if (hash.length !== 64 || !SHA256.test(hash)) continue;
    const directory = child(base, hash);
    if (directory.isSymlink() || !directory.isDirectory()) continue;
    const index = child(directory, `index.${hash}.json`);
    if (index.exists() && !index.isSymlink() && index.isFile()) hashes.push(hash);
  }
  return hashes.sort();
}

export function paperProfileFiles(owner: Window, docHash: string, exportPreference: string) {
  if (typeof IOUtils === 'undefined') Components.utils.importGlobalProperties(['IOUtils']);
  // ProfD is a host-owned root; only these children and validated basenames are appended to it.
  const profile = Services.dirsvc.get('ProfD', Components.interfaces.nsIFile);
  const root = child(profile, 'zotero-neo');
  const workbench = child(root, 'paper-workbench');
  const directory = child(workbench, docHash);
  const window = owner as Window & Pick<typeof globalThis, 'TextEncoder' | 'TextDecoder'>;

  function prepareDirectory(create: boolean): boolean {
    for (const folder of [root, workbench, directory]) {
      if (isDirectory(folder)) continue;
      if (!create) return false;
      folder.create(DIRECTORY_TYPE, 0o700, true);
      if (!isDirectory(folder)) throw new Error('Could not create the paper workbench directory.');
    }
    return true;
  }

  async function replaceJSON(
    file: nsIFile,
    value: unknown,
    replace = true,
    indent?: number,
    signal?: AbortSignal,
  ) {
    const parent = file.parent;
    if (!parent || !isDirectory(parent)) throw new Error('Choose an existing export directory.');
    isRegular(file);
    const json = JSON.stringify(value, null, indent) + '\n';
    const bytes = new window.TextEncoder().encode(json);
    if (bytes.length > MAX_JSON_BYTES) throw new Error('The paper workbench file is too large.');
    const prefix = file.leafName.startsWith('.') ? 'neo-paper-stage' : '.neo-paper-stage';
    const stage = await IOUtils.createUniqueFile(parent.path, prefix, 0o600);
    let moved = false;
    try {
      await IOUtils.write(stage, bytes, { flush: true });
      signal?.throwIfAborted();
      isRegular(file);
      await IOUtils.move(stage, file.path, { noOverwrite: !replace });
      moved = true;
    } finally {
      if (!moved) await IOUtils.remove(stage, { ignoreAbsent: true });
    }
  }

  return {
    path: directory.path,
    async read(filename: string): Promise<unknown> {
      if (!prepareDirectory(false)) return undefined;
      const file = child(directory, filename);
      if (!isRegular(file)) return undefined;
      if (file.fileSize > MAX_JSON_BYTES) throw new Error('The paper workbench file is too large.');
      const bytes = await IOUtils.read(file.path, { maxBytes: MAX_JSON_BYTES + 1 });
      if (bytes.length > MAX_JSON_BYTES) throw new Error('The paper workbench file is too large.');
      try {
        return JSON.parse(
          new window.TextDecoder('utf-8', { fatal: true }).decode(bytes),
        ) as unknown;
      } catch {
        throw new InvalidPaperJSON('The paper workbench file is not valid UTF-8 JSON.');
      }
    },
    async write(filename: string, value: unknown, signal?: AbortSignal): Promise<void> {
      signal?.throwIfAborted();
      prepareDirectory(true);
      await replaceJSON(child(directory, filename), value, true, undefined, signal);
    },
    async exportFixture(filename: string, value: unknown): Promise<boolean> {
      const configured = Services.prefs.getStringPref(exportPreference, '');
      if (configured) {
        const classes = Components.classes as unknown as typeof Cc;
        const destination = classes['@mozilla.org/file/local;1'].createInstance(
          Components.interfaces.nsIFile,
        );
        destination.initWithPath(configured);
        if (!isDirectory(destination))
          throw new Error('The configured export directory does not exist.');
        await replaceJSON(child(destination, filename), value, true, 2);
        return true;
      }
      const choice = await pickExport(owner, filename);
      if (!choice) return false;
      if (!choice.file.leafName.toLowerCase().endsWith('.json'))
        throw new Error('Choose a JSON file for the workbench fixture.');
      await replaceJSON(choice.file, value, choice.replace, 2);
      return true;
    },
  };
}
