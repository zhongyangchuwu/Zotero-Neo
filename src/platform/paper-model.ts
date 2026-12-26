import { PREFERENCE_PREFIX } from '../core/preferences';

const MODEL_HASH = '6c25a56caf796a074e26def15eea9018686836155fd9e15e5e0950e9c08a4cac';
const MODEL_BYTES = 19_505_323;
const MODEL_NAME = 'model.onnx';
const ENGINE_ROOT = 'chrome://zotero-neo-ui/content/engine/';
const MODEL_URL = `${ENGINE_ROOT}${MODEL_NAME}`;
const CONFIG_URL = `${ENGINE_ROOT}config.json`;
const PATH_PREF = `${PREFERENCE_PREFIX}.paper-workbench.modelPath`;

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

export interface PaperModelStatus {
  readonly state: 'ready' | PaperModelError['code'];
  readonly path: string;
}

type ModelSource =
  | { readonly kind: 'file'; readonly file: nsIFile }
  | { readonly kind: 'bundle'; readonly path: string };

function child(directory: nsIFile, name: string): nsIFile {
  const file = directory.clone();
  file.append(name);
  return file;
}

function profileFiles() {
  const profile = Services.dirsvc.get('ProfD', Components.interfaces.nsIFile);
  const root = child(profile, 'zotero-neo');
  const directory = child(root, 'paper-workbench');
  return { folders: [root, directory], destination: child(directory, MODEL_NAME) };
}

function localFile(path: string): nsIFile {
  // Do not accept UNC/device paths or turn a preference into a URL request.
  if (/^[\\/]{2}|^[\w+.-]+:\/\//u.test(path)) throw new PaperModelError('invalid', path);
  try {
    const classes = Components.classes as unknown as typeof Cc;
    const file = classes['@mozilla.org/file/local;1'].createInstance(Components.interfaces.nsIFile);
    file.initWithPath(path);
    return file;
  } catch (cause) {
    throw new PaperModelError('invalid', path, { cause });
  }
}

function fileNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('name' in error && error.name === 'NotFoundError') return true;
  return 'result' in error && error.result === Components.results.NS_ERROR_FILE_NOT_FOUND;
}

function existsAs(file: nsIFile, type: 'directory' | 'regular'): boolean {
  try {
    // On Unix exists() follows links and would miss a dangling link.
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
    if (!existsAs(folder, 'directory')) throw new PaperModelError('invalid', folder.path);
  }
  return true;
}

function selectSource(): ModelSource {
  const path = Services.prefs.getStringPref(PATH_PREF, '');
  // An explicit override stays selected even if its file was moved or damaged.
  if (path) return { kind: 'file', file: localFile(path) };
  const { folders, destination } = profileFiles();
  if (prepareFolders(folders, false) && existsAs(destination, 'regular'))
    return { kind: 'file', file: destination };
  return { kind: 'bundle', path: destination.path };
}

function fileIO(): typeof IOUtils {
  if (typeof IOUtils === 'undefined') Components.utils.importGlobalProperties(['IOUtils']);
  return IOUtils;
}

async function verifyModel(owner: Window, bytes: Uint8Array, path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (bytes.byteLength !== MODEL_BYTES) throw new PaperModelError('invalid', path);
  const digest = await owner.crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  signal?.throwIfAborted();
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
  if (hex !== MODEL_HASH) throw new PaperModelError('invalid', path);
  return bytes;
}

async function readLocal(owner: Window, file: nsIFile, signal?: AbortSignal) {
  const { path } = file;
  try {
    signal?.throwIfAborted();
    if (!existsAs(file, 'regular')) throw new PaperModelError('missing', path);
    if (file.fileSize !== MODEL_BYTES) throw new PaperModelError('invalid', path);
    // IOUtils returns a fresh owned buffer. Cap the read in case the file grows after fileSize.
    const bytes = await fileIO().read(path, { maxBytes: MODEL_BYTES + 1 });
    return await verifyModel(owner, bytes, path, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof PaperModelError) throw error;
    throw new PaperModelError(fileNotFound(error) ? 'missing' : 'invalid', path, { cause: error });
  }
}

async function bundleAvailable(owner: Window, signal?: AbortSignal): Promise<boolean> {
  try {
    const response = await owner.fetch(CONFIG_URL, { signal, redirect: 'error' });
    signal?.throwIfAborted();
    if (!response.ok) throw new Error('Missing engine manifest');
    const config = (await response.json()) as {
      bundled?: unknown;
      sha256?: unknown;
      bytes?: unknown;
    } | null;
    signal?.throwIfAborted();
    if (
      !config ||
      typeof config.bundled !== 'boolean' ||
      config.sha256 !== MODEL_HASH ||
      config.bytes !== MODEL_BYTES
    )
      throw new Error('Engine manifest does not describe the pinned model');
    return config.bundled;
  } catch (cause) {
    signal?.throwIfAborted();
    throw new PaperModelError('invalid', CONFIG_URL, { cause });
  }
}

async function readBundled(owner: Window, importPath: string, signal?: AbortSignal) {
  if (!(await bundleAvailable(owner, signal))) throw new PaperModelError('missing', importPath);
  let response: Response;
  try {
    response = await owner.fetch(MODEL_URL, { signal, redirect: 'error' });
  } catch (cause) {
    signal?.throwIfAborted();
    throw new PaperModelError('missing', MODEL_URL, { cause });
  }
  signal?.throwIfAborted();
  if (!response.ok)
    throw new PaperModelError(response.status === 404 ? 'missing' : 'invalid', MODEL_URL);
  try {
    const length = response.headers.get('content-length');
    if (length !== null && Number(length) !== MODEL_BYTES)
      throw new PaperModelError('invalid', MODEL_URL);
    return await verifyModel(
      owner,
      new Uint8Array(await response.arrayBuffer()),
      MODEL_URL,
      signal,
    );
  } catch (cause) {
    signal?.throwIfAborted();
    if (cause instanceof PaperModelError) throw cause;
    throw new PaperModelError('invalid', MODEL_URL, { cause });
  }
}

interface BundledWarmup {
  bytes: Promise<Uint8Array | undefined>;
  cancel(): void;
}

/** Only the immutable shipped copy can be read ahead; never cache a user's local file. */
export async function warmBundledPaperModel(owner: Window, signal: AbortSignal) {
  signal.throwIfAborted();
  const source = selectSource();
  if (source.kind === 'bundle') return readBundled(owner, source.path, signal);
}

async function load(owner: Window, signal?: AbortSignal, warm?: BundledWarmup) {
  signal?.throwIfAborted();
  let source: ModelSource;
  try {
    source = selectSource();
  } catch (cause) {
    if (cause instanceof PaperModelError) throw cause;
    throw new PaperModelError('invalid', '', { cause });
  }
  if (source.kind === 'file') {
    warm?.cancel();
    return { path: source.file.path, bytes: await readLocal(owner, source.file, signal) };
  }
  const cached = warm && (await warm.bytes);
  signal?.throwIfAborted();
  return { path: MODEL_URL, bytes: cached ?? (await readBundled(owner, source.path, signal)) };
}

/** Always select the current source; only a verified bundled read may be handed off. */
export async function readPaperModel(
  owner: Window,
  signal?: AbortSignal,
  warm?: BundledWarmup,
): Promise<Uint8Array> {
  return (await load(owner, signal, warm)).bytes;
}

export async function checkPaperModel(
  owner: Window,
  signal?: AbortSignal,
): Promise<PaperModelStatus> {
  try {
    const { path } = await load(owner, signal);
    return { state: 'ready', path };
  } catch (error) {
    signal?.throwIfAborted();
    if (!(error instanceof PaperModelError)) throw error;
    return { state: error.code, path: error.path };
  }
}

async function chooseModel(owner: Window, title: string, filterLabel: string) {
  const classes = Components.classes as unknown as typeof Cc;
  const type = Components.interfaces.nsIFilePicker;
  const picker = classes['@mozilla.org/filepicker;1'].createInstance(type);
  picker.init(
    (owner as Window & { browsingContext: BrowsingContext }).browsingContext,
    title,
    type.modeOpen,
  );
  picker.appendFilter(filterLabel, '*.onnx');
  const { promise, resolve } = Promise.withResolvers<nsIFilePicker.ResultCode>();
  picker.open(resolve);
  return (await promise) === type.returnOK ? localFile(picker.file.path) : null;
}

function clearPaperModelPath(): void {
  if (Services.prefs.prefHasUserValue(PATH_PREF)) Services.prefs.clearUserPref(PATH_PREF);
}

/** Choose either a verified profile copy or an explicit path to a verified local file. */
export async function choosePaperModel(
  owner: Window,
  mode: 'import' | 'path',
  title: string,
  filterLabel: string,
  signal?: AbortSignal,
): Promise<PaperModelStatus | null> {
  signal?.throwIfAborted();
  const file = await chooseModel(owner, title, filterLabel);
  signal?.throwIfAborted();
  if (!file) return null;
  const bytes = await readLocal(owner, file, signal);
  signal?.throwIfAborted();
  if (mode === 'path') {
    Services.prefs.setStringPref(PATH_PREF, file.path);
    return { state: 'ready', path: file.path };
  }

  const { folders, destination } = profileFiles();
  prepareFolders(folders, true);
  existsAs(destination, 'regular');
  const io = fileIO();
  const stage = await io.createUniqueFile(destination.parent.path, '.neo-model-stage', 0o600);
  let moved = false;
  try {
    signal?.throwIfAborted();
    await io.write(stage, bytes, { flush: true });
    // Verify the staged file, not just the input, before replacing a working installation.
    await readLocal(owner, localFile(stage), signal);
    signal?.throwIfAborted();
    if (!prepareFolders(folders, false)) throw new PaperModelError('invalid', destination.path);
    existsAs(destination, 'regular');
    await io.move(stage, destination.path, { noOverwrite: false });
    moved = true;
    clearPaperModelPath();
    return { state: 'ready', path: destination.path };
  } finally {
    if (!moved) await io.remove(stage, { ignoreAbsent: true });
  }
}

/** Reset only the managed profile copy and its override; never delete the selected external file. */
export function resetPaperModel(): void {
  const { folders, destination } = profileFiles();
  if (prepareFolders(folders, false) && existsAs(destination, 'regular')) destination.remove(false);
  clearPaperModelPath();
}
