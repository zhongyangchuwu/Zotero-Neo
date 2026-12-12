import { CleanupFailure, CleanupScope } from '../core/cleanup';
import type {
  NativeReactLibrary,
  NativeReactView,
  NativeReactViewOptions,
  NativeUIRuntime,
  ReactView,
} from './native-ui-contracts';
import { cloneInto, isDeadObject, nativeObjectIdentity } from './cross-compartment';

const CONTENT_URI = 'chrome://zotero-neo-ui/content/';
const H = 'http://www.w3.org/1999/xhtml';
interface RuntimeWindow extends Window {
  NeoReactRuntime?: NativeReactLibrary;
  NeoNativeUI?: NativeUIRuntime;
}
type Registry = Map<RuntimeWindow, OwnerEntry>;
interface OwnerEntry {
  readonly owner: RuntimeWindow;
  readonly document: Document;
  readonly views: Set<() => void>;
  readonly resources: CleanupScope;
  runtime?: Promise<NativeUIRuntime>;
}
let owners: Registry | undefined;

function ownerCurrent(entry: OwnerEntry): boolean {
  const { owner, document } = entry;
  if (isDeadObject(owner)) return false;
  try {
    return !owner.closed && owner.document === document && owners?.get(owner) === entry;
  } catch {
    return false;
  }
}

function retireOwner(registry: Registry, entry: OwnerEntry): void {
  if (registry.get(entry.owner) !== entry) return;
  registry.delete(entry.owner);
  const failure = new CleanupFailure();
  for (const dispose of entry.views) failure.run(dispose);
  entry.resources.dispose(isDeadObject(entry.owner) ? undefined : failure);
  failure.rethrow();
}

function ownerEntry(window: Window): OwnerEntry {
  const registry = owners;
  if (!registry) throw new Error('Native UI resources are not registered');
  const owner = nativeObjectIdentity(window) as RuntimeWindow;
  const previous = registry.get(owner);
  if (previous && !ownerCurrent(previous)) retireOwner(registry, previous);
  // Disposing the previous document may itself open the replacement or retire the add-on.
  const installed = registry.get(owner);
  if (installed && ownerCurrent(installed)) return installed;
  if (installed || owners !== registry || isDeadObject(owner) || owner.closed)
    throw new Error('Native UI owner is unavailable');
  const document = owner.document;
  const resources = new CleanupScope();
  const entry: OwnerEntry = { owner, document, views: new Set(), resources };
  registry.set(owner, entry);
  try {
    resources.addEventListener(owner, 'unload', (event) => {
      if (event.target && nativeObjectIdentity(event.target) === nativeObjectIdentity(document))
        retireOwner(registry, entry);
    });
    if (!ownerCurrent(entry)) throw new Error('Native UI owner retired during registration');
    return entry;
  } catch (error) {
    retireOwner(registry, entry);
    throw error;
  }
}

/** Register static packaged resources for this add-on lifetime; no UI is loaded here. */
export function registerNativeUIResources(rootURI: string): () => void {
  if (owners) throw new Error('Native UI resources already registered');
  const classes = Components.classes as unknown as {
    readonly '@mozilla.org/addons/addon-manager-startup;1': {
      getService(iid: unknown): {
        registerChrome(uri: unknown, entries: string[][]): { destruct(): void };
      };
    };
  };
  const startup = classes['@mozilla.org/addons/addon-manager-startup;1'].getService(
    Components.interfaces.amIAddonManagerStartup,
  );
  const chrome = startup.registerChrome(Services.io.newURI(`${rootURI}manifest.json`), [
    ['content', 'zotero-neo-ui', 'content/'],
  ]);
  const registry: Registry = new Map();
  owners = registry;
  return () => {
    if (owners !== registry) return;
    owners = undefined;
    const failure = new CleanupFailure();
    for (const entry of registry.values()) failure.run(() => retireOwner(registry, entry));
    failure.run(() => chrome.destruct());
    failure.rethrow();
  };
}

/** The two packaged scripts publish synchronously. Share one attempt per document;
 * a failed or retired load must release even globals installed just before a throw. */
function loadUI(entry: OwnerEntry): Promise<NativeUIRuntime> {
  return (entry.runtime ??= Promise.resolve().then(() => {
    if (!ownerCurrent(entry)) throw new Error('Native UI owner retired');
    const { owner } = entry;
    const oldLibrary = owner.NeoReactRuntime;
    const oldUI = owner.NeoNativeUI;
    let loaded = false;
    try {
      Services.scriptloader.loadSubScript(`${CONTENT_URI}react-runtime.js`, owner);
      if (!ownerCurrent(entry) || !owner.NeoReactRuntime || owner.NeoReactRuntime === oldLibrary)
        throw new Error('Native React runtime unavailable');
      Services.scriptloader.loadSubScript(`${CONTENT_URI}native-ui.js`, owner);
      if (!ownerCurrent(entry) || !owner.NeoNativeUI || owner.NeoNativeUI === oldUI)
        throw new Error('Native UI renderer unavailable');
      loaded = true;
      return owner.NeoNativeUI;
    } finally {
      if (!loaded) entry.runtime = undefined;
      if (!isDeadObject(owner)) {
        const resources = loaded ? entry.resources : new CleanupScope();
        const library = owner.NeoReactRuntime;
        const runtime = owner.NeoNativeUI;
        if (library && library !== oldLibrary)
          resources.add(() => {
            if (owner.NeoReactRuntime === library) delete owner.NeoReactRuntime;
          });
        if (runtime && runtime !== oldUI) {
          resources.add(() => {
            if (owner.NeoNativeUI === runtime) delete owner.NeoNativeUI;
          });
          resources.add(() => runtime.dispose());
        }
        if (!loaded) resources.dispose();
      }
    }
  }));
}

/**
 * Mounts into an already owned HTML container without changing feature policy.
 * Models and commands cross the compartment only as data. Retirement fences both
 * deferred loading and later dispatch; host disposal unmounts before DOM removal.
 */
export function mountNativeReactView<Model extends object, Command>(
  options: NativeReactViewOptions<Model, Command>,
): NativeReactView<Model> {
  const owner = options.root.ownerDocument.defaultView;
  if (!owner) throw new Error('Native UI root has no owner window');
  const entry = ownerEntry(owner);
  let model = options.model;
  let view: ReactView<unknown> | null = null;
  const current = (): boolean => {
    if (!entry.views.has(dispose) || isDeadObject(options.root)) return false;
    return (
      options.root.isConnected &&
      nativeObjectIdentity(options.root.ownerDocument) === nativeObjectIdentity(entry.document) &&
      options.isCurrent() &&
      ownerCurrent(entry) &&
      entry.views.has(dispose)
    );
  };
  const status = entry.document.createElementNS(H, 'p');
  status.setAttribute('role', 'status');
  status.textContent = options.loadingText;
  const dispose = (): void => {
    if (!entry.views.delete(dispose)) return;
    const mounted = view;
    view = null;
    try {
      if (mounted && !isDeadObject(entry.owner) && !isDeadObject(options.root)) mounted.dispose();
    } finally {
      if (!isDeadObject(status)) status.remove();
    }
  };
  entry.views.add(dispose);
  try {
    options.root.append(status);
  } catch (error) {
    dispose();
    throw error;
  }
  const fail = (error: unknown): void => {
    if (!current()) return;
    const mounted = view;
    view = null;
    const failure = new CleanupFailure();
    if (mounted) failure.run(() => mounted.dispose());
    if (!current()) return failure.rethrow();
    status.setAttribute('role', 'alert');
    status.textContent = options.errorText;
    options.root.replaceChildren(status);
    options.onError(error);
    failure.rethrow();
  };
  const utils = Components.utils as unknown as {
    exportFunction(fn: (command: unknown) => void, target: Window): (command: unknown) => void;
  };
  const ready = loadUI(entry)
    .then((runtime) => {
      if (!current()) throw new Error('Native UI view retired before mount');
      const accepts = () => current() && view !== null;
      const dispatch = utils.exportFunction((command) => {
        if (!accepts()) return;
        const copy = JSON.parse(JSON.stringify(nativeObjectIdentity(command as object))) as Command;
        if (accepts()) options.dispatch(copy);
      }, entry.owner);
      const initial = cloneInto(model, entry.owner);
      if (!current()) throw new Error('Native UI view retired before mount');
      const mounted = runtime.mount(options.surface, options.root, initial, dispatch);
      if (!current()) {
        mounted.dispose();
        throw new Error('Native UI view retired while mounting');
      }
      view = mounted;
    })
    .catch((error: unknown) => {
      fail(error);
      throw error;
    });
  // Closing before load is an expected cancellation, even for synchronous openers.
  void ready.catch(() => undefined);
  return {
    ready,
    update(nextModel) {
      const previous = model;
      model = nextModel;
      if (!current() || !view) return;
      try {
        const payload =
          options.surface === 'picker' &&
          'rows' in nextModel &&
          'rows' in previous &&
          nextModel.rows === previous.rows
            ? { ...nextModel, rows: undefined }
            : nextModel;
        const copy = cloneInto(payload, entry.owner);
        if (current()) view?.update(copy);
      } catch (error) {
        fail(error);
      }
    },
    getElement(part) {
      return current() ? (view?.getElement(part) ?? null) : null;
    },
    dispose,
  };
}
