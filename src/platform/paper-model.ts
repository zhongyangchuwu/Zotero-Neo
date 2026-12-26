import manifest from '../core/paper-model-assets.json';
import { PREFERENCE_PREFIX } from '../core/preferences';
import { resolvePaperModelURL, streamPaperModel } from './paper-model-download';

const NAME = `v${manifest.version}.bin`;
const PART_NAME = `${NAME}.part`;
const WASM_NAME = 'ort-wasm-simd-threaded.wasm';
const URL_PREF = `${PREFERENCE_PREFIX}.paper-workbench.modelURL`;
const PROXY_PREF = `${PREFERENCE_PREFIX}.paper-workbench.modelProxy`;
const MUTATION = 'zotero-neo:paper-model-mutation';
const CHANGED = 'zotero-neo:paper-model-changed';

export class PaperModelError extends Error {
  constructor(
    readonly code: 'missing' | 'invalid',
    readonly path: string,
    options?: ErrorOptions,
  ) {
    super(
      code === 'missing' ? 'Paper Workbench model is missing.' : 'Invalid Paper Workbench model.',
      options,
    );
    this.name = 'PaperModelError';
  }
}

export class PaperModelBusyError extends Error {}

export interface PaperModelStatus {
  readonly state: 'ready' | PaperModelError['code'];
  readonly path: string;
  readonly version: string;
  readonly bytes: number;
  readonly modelSha256: string;
  readonly wasmSha256: string;
  readonly packSha256: string;
}

function status(state: PaperModelStatus['state'], path: string): PaperModelStatus {
  return {
    state,
    path,
    version: manifest.version,
    bytes: manifest.pack.bytes,
    modelSha256: manifest.model.sha256,
    wasmSha256: manifest.wasm.sha256,
    packSha256: manifest.pack.sha256,
  };
}

function child(directory: nsIFile, name: string): nsIFile {
  const file = directory.clone();
  file.append(name);
  return file;
}

interface ProfileFiles {
  readonly folders: readonly nsIFile[];
  readonly destination: nsIFile;
  readonly stage: nsIFile;
}

function profileFiles(): ProfileFiles {
  const profile = Services.dirsvc.get('ProfD', Components.interfaces.nsIFile);
  const root = child(profile, 'zotero-neo');
  const directory = child(root, 'models');
  return {
    folders: [root, directory],
    destination: child(directory, NAME),
    stage: child(directory, PART_NAME),
  };
}

function fileNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('name' in error && error.name === 'NotFoundError') return true;
  return 'result' in error && error.result === Components.results.NS_ERROR_FILE_NOT_FOUND;
}

function existsAs(file: nsIFile, type: 'directory' | 'regular'): boolean {
  try {
    // Check before exists(), which can miss a dangling symlink.
    if (file.isSymlink()) throw new PaperModelError('invalid', file.path);
    if (!file.exists()) return false;
    if (type === 'directory' ? file.isDirectory() : file.isFile() && !file.isSpecial()) return true;
    throw new PaperModelError('invalid', file.path);
  } catch (error) {
    if (fileNotFound(error)) return false;
    if (error instanceof PaperModelError) throw error;
    throw new PaperModelError('invalid', file.path, { cause: error });
  }
}

function prepareFolders(folders: readonly nsIFile[], create: boolean): boolean {
  for (const folder of folders) {
    if (existsAs(folder, 'directory')) continue;
    if (!create) return false;
    folder.create(1, 0o700, true);
  }
  return true;
}

function fileIO(): typeof IOUtils {
  if (typeof IOUtils === 'undefined') Components.utils.importGlobalProperties(['IOUtils']);
  return IOUtils;
}

function installedFile({ folders, destination }: ProfileFiles): nsIFile {
  if (!prepareFolders(folders, false) || !existsAs(destination, 'regular'))
    throw new PaperModelError('missing', destination.path);
  return destination;
}

async function readExact(file: nsIFile, bytes: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  try {
    if (!existsAs(file, 'regular')) throw new PaperModelError('missing', file.path);
    if (file.fileSize !== bytes) throw new PaperModelError('invalid', file.path);
    // Gecko's IOUtils creates an ordinary ArrayBuffer, not shared memory.
    const data = (await fileIO().read(file.path, {
      maxBytes: bytes + 1,
    })) as Uint8Array<ArrayBuffer>;
    signal?.throwIfAborted();
    if (data.length !== bytes) throw new PaperModelError('invalid', file.path);
    return data;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof PaperModelError) throw error;
    throw new PaperModelError(fileNotFound(error) ? 'missing' : 'invalid', file.path, {
      cause: error,
    });
  }
}

async function verify(
  owner: Window,
  data: Uint8Array<ArrayBuffer>,
  expected: string,
  path: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const digest = await owner.crypto.subtle.digest('SHA-256', data);
  signal?.throwIfAborted();
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
  if (hex !== expected) throw new PaperModelError('invalid', path);
}

async function readVerifiedPack(owner: Window, file: nsIFile, signal?: AbortSignal) {
  const pack = await readExact(file, manifest.pack.bytes, signal);
  await verify(owner, pack, manifest.pack.sha256, file.path, signal);
  return pack;
}

/** Returns exact-length views; the two assets share the backing buffer of the verified pack. */
export async function readPaperAssets(
  owner: Window,
  signal?: AbortSignal,
): Promise<{ model: Uint8Array<ArrayBuffer>; wasm: Uint8Array<ArrayBuffer> }> {
  signal?.throwIfAborted();
  const pack = await readVerifiedPack(owner, installedFile(profileFiles()), signal);
  // The pinned pack digest covers both assets in this fixed order.
  return {
    model: pack.subarray(0, manifest.model.bytes),
    wasm: pack.subarray(manifest.model.bytes),
  };
}

/** Cheap metadata probe. 'ready' here means installed at the expected size, not hash-verified. */
export async function inspectPaperModel(signal?: AbortSignal): Promise<PaperModelStatus> {
  signal?.throwIfAborted();
  const files = profileFiles();
  let state: PaperModelStatus['state'];
  try {
    const file = installedFile(files);
    const { size } = await fileIO().stat(file.path);
    state = size === manifest.pack.bytes ? 'ready' : 'invalid';
  } catch (error) {
    state =
      (error instanceof PaperModelError && error.code === 'missing') || fileNotFound(error)
        ? 'missing'
        : 'invalid';
  }
  signal?.throwIfAborted();
  return status(state, files.destination.path);
}

export async function paperModelInstalled(): Promise<boolean> {
  return (await inspectPaperModel()).state === 'ready';
}

export async function checkPaperModel(
  owner: Window,
  signal?: AbortSignal,
): Promise<PaperModelStatus> {
  signal?.throwIfAborted();
  const files = profileFiles();
  try {
    await readVerifiedPack(owner, installedFile(files), signal);
    return status('ready', files.destination.path);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof PaperModelError) return status(error.code, files.destination.path);
    throw error;
  }
}

export function paperModelMutationActive(): boolean {
  return Services.obs.enumerateObservers(MUTATION).hasMoreElements();
}

export function observePaperModelChanges(observe: () => void): () => void {
  Services.obs.addObserver(observe, CHANGED);
  return () => Services.obs.removeObserver(observe, CHANGED);
}

async function mutate<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (paperModelMutationActive()) throw new PaperModelBusyError();
  // Each preferences window has its own script realm; the observer service is process-wide.
  const lock = { observe() {} };
  Services.obs.addObserver(lock, MUTATION);
  try {
    Services.obs.notifyObservers(Services.obs, CHANGED);
    return await operation();
  } finally {
    Services.obs.removeObserver(lock, MUTATION);
    Services.obs.notifyObservers(Services.obs, CHANGED);
  }
}

async function install(
  owner: Window,
  writeStage: (path: string) => Promise<void>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const { folders, destination, stage } = profileFiles();
  const io = fileIO();
  prepareFolders(folders, true);
  existsAs(destination, 'regular');
  // The lock makes a pre-existing regular .part a remnant of an interrupted session.
  if (existsAs(stage, 'regular')) stage.remove(false);
  stage.create(0, 0o600);
  let moved = false;
  try {
    await writeStage(stage.path);
    await readVerifiedPack(owner, stage, signal);
    if (!prepareFolders(folders, false)) throw new PaperModelError('invalid', destination.path);
    existsAs(destination, 'regular');
    signal?.throwIfAborted();
    await io.move(stage.path, destination.path, { noOverwrite: false });
    moved = true;
    return status('ready', destination.path);
  } finally {
    if (!moved) await io.remove(stage.path, { ignoreAbsent: true });
  }
}

interface PaperModelSourceSettings {
  readonly url: string;
  readonly proxy: string;
}

export function readPaperModelSources(): PaperModelSourceSettings {
  return {
    url: Services.prefs.getStringPref(URL_PREF, ''),
    proxy: Services.prefs.getStringPref(PROXY_PREF, ''),
  };
}

export function savePaperModelSources({ url, proxy }: PaperModelSourceSettings): void {
  // Validate before persisting; in particular, never store URL userinfo.
  resolvePaperModelURL(url.trim() || manifest.model.url, proxy);
  for (const [pref, value] of [
    [URL_PREF, url.trim()],
    [PROXY_PREF, proxy.trim()],
  ] as const) {
    if (value) Services.prefs.setStringPref(pref, value);
    else if (Services.prefs.prefHasUserValue(pref)) Services.prefs.clearUserPref(pref);
  }
}

export async function downloadPaperModel(
  owner: Window,
  { url, proxy }: PaperModelSourceSettings,
  report: (received: number, total: number) => void,
  signal: AbortSignal,
): Promise<PaperModelStatus> {
  return mutate(async () => {
    const sources = url.trim()
      ? [{ url, bytes: manifest.pack.bytes }]
      : [manifest.model, manifest.wasm];
    const requests = sources.map((source) => ({
      ...source,
      url: resolvePaperModelURL(source.url, proxy),
    }));
    return install(
      owner,
      async (path) => {
        let received = 0;
        report(received, manifest.pack.bytes);
        const io = fileIO();
        for (const request of requests) {
          await streamPaperModel(
            request.url,
            request.bytes,
            async (chunk) => {
              signal.throwIfAborted();
              const flush = received + chunk.length === manifest.pack.bytes;
              await io.write(path, chunk, { mode: 'append', flush });
              signal.throwIfAborted();
              received += chunk.length;
              report(received, manifest.pack.bytes);
            },
            () => new PaperModelError('invalid', path),
            signal,
          );
        }
      },
      signal,
    );
  }, signal);
}

interface ImportLabels {
  readonly packTitle: string;
  readonly packFilter: string;
  readonly wasmTitle: string;
  readonly wasmFilter: string;
}

async function pick(
  owner: Window,
  title: string,
  label: string,
  filter: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const classes = Components.classes as unknown as typeof Cc;
  const type = Components.interfaces.nsIFilePicker;
  const picker = classes['@mozilla.org/filepicker;1'].createInstance(type);
  picker.init(
    (owner as Window & { browsingContext: BrowsingContext }).browsingContext,
    title,
    type.modeOpen,
  );
  picker.appendFilter(label, filter);
  const { promise, resolve, reject } = Promise.withResolvers<nsIFilePicker.ResultCode>();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    picker.open(resolve);
    const result = await promise;
    signal.throwIfAborted();
    if (result !== type.returnOK) return null;
    const file = picker.file;
    if (/^[\\/]{2}|^[\w+.-]+:\/\//u.test(file.path))
      throw new PaperModelError('invalid', file.path);
    return file;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function reuseInstalledWasm(owner: Window, signal: AbortSignal) {
  try {
    const file = installedFile(profileFiles());
    if (file.fileSize !== manifest.pack.bytes) return null;
    const wasm = (await fileIO().read(file.path, {
      offset: manifest.model.bytes,
      maxBytes: manifest.wasm.bytes + 1,
    })) as Uint8Array<ArrayBuffer>;
    if (wasm.length !== manifest.wasm.bytes) return null;
    await verify(owner, wasm, manifest.wasm.sha256, file.path, signal);
    return wasm;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof PaperModelError || fileNotFound(error)) return null;
    throw error;
  }
}

export async function importPaperModel(
  owner: Window,
  labels: ImportLabels,
  signal: AbortSignal,
): Promise<PaperModelStatus | null> {
  return mutate(async () => {
    const input = await pick(owner, labels.packTitle, labels.packFilter, '*.bin; *.onnx', signal);
    if (!input) return null;
    const name = input.leafName.toLowerCase();
    if (name.endsWith('.bin')) {
      const bytes = await readExact(input, manifest.pack.bytes, signal);
      return install(
        owner,
        async (path) => {
          await fileIO().write(path, bytes, { flush: true });
        },
        signal,
      );
    }
    if (!name.endsWith('.onnx')) throw new PaperModelError('invalid', input.path);
    const model = await readExact(input, manifest.model.bytes, signal);
    const sibling = input.parent && child(input.parent, WASM_NAME);
    let wasm =
      sibling && existsAs(sibling, 'regular')
        ? await readExact(sibling, manifest.wasm.bytes, signal)
        : await reuseInstalledWasm(owner, signal);
    if (!wasm) {
      const companion = await pick(owner, labels.wasmTitle, labels.wasmFilter, '*.wasm', signal);
      if (!companion) return null;
      if (!companion.leafName.toLowerCase().endsWith('.wasm'))
        throw new PaperModelError('invalid', companion.path);
      wasm = await readExact(companion, manifest.wasm.bytes, signal);
    }
    const companion = wasm;
    return install(
      owner,
      async (path) => {
        const io = fileIO();
        await io.write(path, model, { mode: 'append' });
        signal.throwIfAborted();
        await io.write(path, companion, { mode: 'append', flush: true });
      },
      signal,
    );
  }, signal);
}

/** Keep inference admission locked from the runtime drain through the profile unlink. */
export async function deletePaperModel(
  withPaperIndexingStopped: (run: () => Promise<void>) => Promise<void>,
  signal: AbortSignal,
): Promise<PaperModelStatus> {
  return mutate(async () => {
    const { folders, destination, stage } = profileFiles();
    await withPaperIndexingStopped(async () => {
      signal.throwIfAborted();
      if (!prepareFolders(folders, false)) return;
      if (existsAs(stage, 'regular')) stage.remove(false);
      if (existsAs(destination, 'regular'))
        await fileIO().remove(destination.path, { ignoreAbsent: true });
    });
    return status('missing', destination.path);
  }, signal);
}
