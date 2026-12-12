import { readerHasPresentation, readerPresentationViews } from './presentation';
import type {
  HistoryDecision,
  NavigationAttempt,
  NavigationOutcome,
  NavigationPort,
  ReaderJumpLocation,
  ReaderJumpPosition,
} from '../../core/navigation';
import { cloneIntoWithFunctions, nativeObjectIdentity } from '../../platform/cross-compartment';
import type { ReaderJumpHostAdapter } from './jump-host';
import type {
  ReaderRuntime,
  ReaderTimer,
  ReaderViewRuntime as ReaderViewHandle,
} from './contracts';
import type {
  NativePdfWindow as PdfWindow,
  NativeReaderRuntime,
  NativeReaderViewRuntime as ReaderViewRuntime,
  ReaderFindControllerRuntime,
  ReaderPdfHistoryRuntime,
} from './private-types';
import { readerTabIsActive } from './host';

type NativeMethod = (...args: unknown[]) => unknown;
type Settlement = (fulfilled: boolean, value: unknown, asynchronous: boolean) => void;

const ABORTED = Symbol('retired Reader scope');
const COMPLETION_TIMEOUT_MS = 10_000;
const IGNORE = Object.freeze({ kind: 'ignore' } as const);

interface Save {
  readonly location: unknown;
  ambiguous: boolean;
}

interface Scope {
  readonly view: ReaderViewRuntime;
  readonly window: Window | undefined;
  readonly document: Document | undefined;
  readonly patch: ViewPatch | undefined;
  readonly execution: ViewExecution;
  readonly policy: HistoryDecision;
  readonly current: () => boolean;
  readonly abort?: PromiseWithResolvers<typeof ABORTED>;
  open: boolean;
  origin?: ReaderJumpPosition | null;
  source: ReaderJumpLocation | null;
  pending?: Set<Promise<void>>;
  frames?: Set<() => void>;
  search?: Search;
  failure?: { readonly error: unknown };
  hardDestination: ReaderJumpLocation | null;
  producerCount: number;
  hardPointCount: number;
}

interface Invocation {
  readonly patch: ViewPatch;
  readonly scope: Scope | null;
  readonly source: ReaderJumpLocation | null;
}

type Owner = Scope | Invocation;

interface ViewExecution {
  owner?: Owner;
  command?: Scope;
  label?: Invocation;
  bypass?: true;
  pending: number;
}

interface MethodPatch {
  readonly target: object;
  readonly key: string;
  readonly wrapper?: NativeMethod;
  readonly restore?: () => void;
}

interface ViewPatch {
  readonly view: ReaderViewRuntime;
  readonly window: Window | undefined;
  readonly document: Document | undefined;
  readonly owner: NativeReaderRuntime['_window'];
  readonly history: ReaderPdfHistoryRuntime | undefined;
  readonly find: ReaderFindControllerRuntime | undefined;
  readonly links: object | undefined;
  readonly execution: ViewExecution;
  readonly methods: MethodPatch[];
  baseline?: unknown;
  saving?: { save?: Save };
  emission?: Save;
  hash?: { readonly scope: Scope; nested: boolean };
  search?: Search;
  match?: Search;
  findReady?: true;
}

interface Search {
  readonly scope: Scope;
  readonly patch: ViewPatch;
  readonly state: object;
  readonly completion: PromiseWithResolvers<NavigationOutcome>;
  readonly deadline: number;
  outcome?: NavigationOutcome;
  navigation?: { settled: boolean };
}

export interface ReaderNativeNavigation {
  readonly policy: HistoryDecision;
  isCurrent(): boolean;
  capture(): ReaderJumpLocation | null;
  bindRequest(location: object): void;
  navigate(location: object, options?: object): unknown;
  runNative<T>(perform: () => T): T;
  waitForSearch(): Promise<NavigationOutcome>;
  waitForView(): Promise<boolean>;
  hasMoved(): boolean | null;
}

export interface ReaderOwnedNavigation extends ReaderNativeNavigation {
  readonly attempt: NavigationAttempt;
}

export interface ReaderOwnedCompletion {
  readonly source: ReaderJumpLocation | null;
  readonly hardDestination: ReaderJumpLocation | null;
  readonly producerCount: number;
  readonly hardPointCount: number;
  readonly current: boolean;
  readonly ambiguous: boolean;
  readonly error: unknown;
}

interface ReaderJumpHistoryBridgeDependencies {
  readonly reader: ReaderRuntime;
  readonly host: ReaderJumpHostAdapter;
  readonly navigation: () => NavigationPort | null;
  readonly debug: (message: string) => void;
}

type Finish<T> = (
  value: Awaited<T>,
  completion: ReaderOwnedCompletion,
) => NavigationOutcome | Promise<NavigationOutcome>;

function isObject(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function safelyCurrent(isCurrent: () => boolean): boolean {
  try {
    return isCurrent();
  } catch {
    return false;
  }
}

function nativeIdentity(value: unknown): object | null {
  if (!isObject(value)) return null;
  try {
    return nativeObjectIdentity(value);
  } catch {
    return value;
  }
}

function withFrame<O, K extends keyof O, T>(owner: O, key: K, frame: O[K], perform: () => T): T {
  const previous = owner[key];
  owner[key] = frame;
  try {
    return perform();
  } finally {
    owner[key] = previous;
  }
}

/** Only a successful, uniquely associated producer can promote a native save to a receipt. */
export class ReaderJumpHistoryBridge {
  readonly #dependencies: ReaderJumpHistoryBridgeDependencies;
  readonly #reader: NativeReaderRuntime;
  readonly #patches = new Map<ReaderViewRuntime, ViewPatch>();
  // A retired callback may still call into a successor patch on the same view object.
  readonly #executions = new WeakMap<ReaderViewRuntime, ViewExecution>();
  readonly #requests = new WeakMap<object, Scope>();
  readonly #searches = new WeakMap<object, Search>();
  readonly #labelPromises = new WeakMap<object, object>();
  readonly #scopes = new Set<Scope>();
  #disposed = false;
  #syncing = false;

  constructor(dependencies: ReaderJumpHistoryBridgeDependencies) {
    this.#dependencies = dependencies;
    this.#reader = dependencies.reader as NativeReaderRuntime;
  }

  sync(): void {
    if (this.#disposed || this.#syncing) return;
    this.#syncing = true;
    try {
      const views = readerPresentationViews(this.#reader);
      for (const patch of this.#patches.values()) {
        if (!views.includes(patch.view) || !this.#ownsPatch(patch)) this.#restore(patch);
      }
      for (const view of views) {
        if (!this.#disposed && !this.#patches.has(view)) this.#patch(view);
      }
    } catch {
      this.#debug('reader history sync failed');
    } finally {
      this.#syncing = false;
    }
  }

  runOwned<T>(
    view: ReaderViewHandle,
    attempt: NavigationAttempt,
    perform: (navigation: ReaderOwnedNavigation) => T,
    finish: Finish<T>,
  ): Promise<NavigationOutcome> {
    const scope = this.#scope(view, attempt.policy, attempt.isCurrent);
    return this.#run(scope, this.#navigation(scope, attempt), perform, finish);
  }

  runDetached<T>(
    view: ReaderViewHandle,
    isCurrent: () => boolean,
    perform: (navigation: ReaderNativeNavigation) => T,
    finish: Finish<T>,
  ): Promise<NavigationOutcome> {
    const scope = this.#scope(view, IGNORE, isCurrent);
    return this.#run(scope, this.#navigation(scope), perform, finish);
  }

  /** No geometry snapshots or completion promises on the ordinary ignored motion path. */
  runIgnoredMotion<T>(
    view: ReaderViewHandle,
    ownership: NavigationAttempt | (() => boolean),
    perform: (navigation: ReaderNativeNavigation) => T,
  ): NavigationOutcome {
    const attempt = typeof ownership === 'function' ? undefined : ownership;
    const scope = this.#scope(
      view,
      attempt?.policy ?? IGNORE,
      typeof ownership === 'function' ? ownership : ownership.isCurrent,
      false,
    );
    try {
      if (!this.#current(scope)) return { kind: 'stale' };
      const navigation = this.#navigation(scope, attempt);
      const result = this.#owned(scope, () => perform(navigation), true);
      this.#observe(result, scope);
      if (!this.#current(scope)) return { kind: 'stale' };
      return scope.failure ? { kind: 'failed', error: scope.failure.error } : { kind: 'unchanged' };
    } catch (error) {
      return { kind: 'failed', error };
    } finally {
      this.#close(scope);
    }
  }

  releaseWindow(window: Window): void {
    const syncing = this.#syncing;
    this.#syncing = true;
    try {
      for (const patch of this.#patches.values()) {
        if (patch.window === window) this.#restore(patch);
      }
      for (const scope of this.#scopes) {
        if (scope.window === window) this.#close(scope);
      }
    } finally {
      this.#syncing = syncing;
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const scope of this.#scopes) this.#close(scope);
    for (const patch of this.#patches.values()) this.#restore(patch);
  }

  #execution(view: ReaderViewRuntime): ViewExecution {
    let execution = this.#executions.get(view);
    if (!execution) {
      execution = { pending: 0 };
      this.#executions.set(view, execution);
    }
    return execution;
  }

  #scope(
    viewHandle: ReaderViewHandle,
    policy: HistoryDecision,
    current: () => boolean,
    wait = true,
  ): Scope {
    const view = viewHandle as ReaderViewRuntime;
    const patch = this.#patches.get(view);
    let window: Window | undefined;
    let document: Document | undefined;
    let readable = true;
    try {
      window = view._iframeWindow;
      document = window?.document;
    } catch {
      readable = false;
    }
    const scope: Scope = {
      view,
      window,
      document,
      patch,
      execution: this.#execution(view),
      policy,
      current,
      abort: wait ? Promise.withResolvers() : undefined,
      open: readable,
      source: null,
      hardDestination: null,
      producerCount: 0,
      hardPointCount: 0,
    };
    if (readable && !this.#disposed) this.#scopes.add(scope);
    return scope;
  }

  #current(scope: Scope): boolean {
    return (
      this.#scopes.has(scope) &&
      safelyCurrent(
        () =>
          scope.current() &&
          this.#reader._isTabClosed !== true &&
          scope.view._iframeWindow === scope.window &&
          scope.window?.document === scope.document &&
          readerHasPresentation(this.#reader, scope.view) &&
          (!scope.patch || scope.patch.owner === this.#reader._window) &&
          this.#patches.get(scope.view) === scope.patch &&
          this.#scopes.has(scope),
      )
    );
  }

  #owned<T>(scope: Scope, perform: () => T, command = false): T {
    const execution = scope.execution;
    return withFrame(execution, 'owner', scope, () =>
      command ? withFrame(execution, 'command', scope, perform) : perform(),
    );
  }

  #navigation(scope: Scope, attempt: NavigationAttempt): ReaderOwnedNavigation;
  #navigation(scope: Scope, attempt?: NavigationAttempt): ReaderNativeNavigation;
  #navigation(scope: Scope, attempt?: NavigationAttempt): ReaderNativeNavigation {
    const navigation: ReaderNativeNavigation = {
      policy: scope.policy,
      isCurrent: () => this.#current(scope),
      capture: () => {
        const location = this.#current(scope) ? this.#capture(scope.view) : null;
        return location && this.#current(scope) ? location : null;
      },
      bindRequest: (location) => this.#requests.set(nativeIdentity(location) ?? location, scope),
      navigate: (location, options) => {
        this.#requests.set(nativeIdentity(location) ?? location, scope);
        if (!scope.open || !this.#current(scope)) return undefined;
        const internal = this.#reader._internalReader;
        const navigate = internal?.navigate;
        if (!navigate || !this.#current(scope)) return undefined;
        const result = Reflect.apply(
          navigate,
          internal,
          options ? [location, options] : [location],
        );
        this.#observe(result, scope);
        return result;
      },
      runNative: (perform) => {
        if (!scope.open || !this.#current(scope))
          throw new Error('Reader navigation scope is closed');
        return this.#owned(scope, perform);
      },
      waitForSearch: () =>
        scope.search?.completion.promise ??
        Promise.resolve({ kind: scope.open ? 'unavailable' : 'stale' }),
      waitForView: () => this.#waitForView(scope),
      hasMoved: () => {
        if (!scope.origin || !this.#current(scope)) return null;
        const moved = this.#dependencies.host.hasViewMoved(this.#reader, scope.view, scope.origin);
        return this.#current(scope) ? moved : null;
      },
    };
    return Object.freeze(attempt ? { ...navigation, attempt } : navigation);
  }

  async #run<T, N extends ReaderNativeNavigation>(
    scope: Scope,
    navigation: N,
    perform: (navigation: N) => T,
    finish: Finish<T>,
  ): Promise<NavigationOutcome> {
    try {
      if (!this.#current(scope)) return { kind: 'stale' };
      scope.origin = this.#dependencies.host.captureViewPosition(this.#reader, scope.view);
      if (scope.policy.kind === 'record' && this.#current(scope))
        scope.source = this.#capture(scope.view, scope.origin ?? undefined);
      if (!this.#current(scope)) return { kind: 'stale' };
      const abort = scope.abort!.promise;
      const result = this.#owned(scope, () => perform(navigation), true);
      const value = await (isObject(result)
        ? Promise.race([Promise.resolve(result), abort])
        : result);
      while (this.#current(scope) && scope.pending?.size) {
        if ((await Promise.race([Promise.all(scope.pending), abort])) === ABORTED) break;
      }
      if (value === ABORTED || !this.#current(scope)) return { kind: 'stale' };
      this.#stop(scope);
      if (!this.#current(scope)) return { kind: 'stale' };
      if (scope.failure) return { kind: 'failed', error: scope.failure.error };
      const outcome = await Promise.race([
        finish(value as Awaited<T>, {
          source: scope.source,
          hardDestination: scope.hardDestination,
          producerCount: scope.producerCount,
          hardPointCount: scope.hardPointCount,
          current: true,
          ambiguous: false,
          error: undefined,
        }),
        abort,
      ]);
      return outcome !== ABORTED && this.#current(scope) ? outcome : { kind: 'stale' };
    } catch (error) {
      return this.#current(scope) ? { kind: 'failed', error } : { kind: 'stale' };
    } finally {
      this.#close(scope);
    }
  }

  #stop(scope: Scope): void {
    scope.open = false;
    const search = scope.search;
    if (search) {
      if (search.patch.search === search) search.patch.search = undefined;
      this.#finishSearch(search, { kind: 'stale' });
    }
    if (scope.frames) for (const cancel of scope.frames) cancel();
  }

  #close(scope: Scope): void {
    if (!this.#scopes.delete(scope)) return;
    scope.abort?.resolve(ABORTED);
    this.#stop(scope);
  }

  /** Direct native reactions are required: Promise adoption can miss the save's microtask. */
  #observe(result: unknown, scope: Scope | null, complete?: Settlement): void {
    if (!complete && !isObject(result)) return;
    let then: unknown;
    let failure: Scope['failure'];
    try {
      then = isObject(result) ? Reflect.get(result, 'then') : undefined;
    } catch (error) {
      failure = { error };
    }
    const notify = (fulfilled: boolean, value: unknown, asynchronous: boolean) => {
      try {
        if (!fulfilled && scope) scope.failure ??= { error: value };
        complete?.(fulfilled, value, asynchronous);
      } catch (error) {
        if (scope) scope.failure ??= { error };
        this.#debug('reader completion observation failed');
      }
    };
    if (typeof then !== 'function') {
      notify(!failure, failure ? failure.error : result, false);
      return;
    }
    const pending = scope?.open && scope.abort ? (scope.pending ??= new Set()) : undefined;
    const completion = pending && Promise.withResolvers<void>();
    if (completion) pending?.add(completion.promise);
    let settled = false;
    let registering = true;
    const settle = (fulfilled: boolean, value: unknown) => {
      if (settled) return;
      settled = true;
      notify(fulfilled, value, !registering);
      if (completion) {
        pending?.delete(completion.promise);
        completion.resolve();
      }
    };
    try {
      Reflect.apply(then, result, [
        (value: unknown) => settle(true, value),
        (error: unknown) => settle(false, error),
      ]);
    } catch (error) {
      settle(false, error);
    } finally {
      registering = false;
    }
  }

  #observeInvocation(execution: ViewExecution, scope: Scope | null, result: unknown): void {
    execution.pending += 1;
    this.#observe(result, scope, () => {
      execution.pending -= 1;
    });
  }

  #capture(view: ReaderViewRuntime, origin?: ReaderJumpPosition): ReaderJumpLocation | null {
    const location = this.#dependencies.host.captureReader(this.#reader, undefined, view, origin);
    return location && !location.position
      ? this.#baseline(view, this.#patches.get(view))
      : location;
  }

  #baseline(view: ReaderViewRuntime, patch?: ViewPatch): ReaderJumpLocation | null {
    try {
      const baseline = patch?.baseline ?? view._history?._currentLocation;
      return baseline == null
        ? null
        : this.#dependencies.host.captureHardLocation(this.#reader, view, baseline);
    } catch {
      return null;
    }
  }

  #saved(
    patch: ViewPatch,
    receiver: object,
    location: unknown,
    transient: boolean,
    updateBaseline: boolean,
  ): void {
    if (
      (receiver !== patch.history && nativeIdentity(receiver) !== nativeIdentity(patch.history)) ||
      patch.view._history !== patch.history ||
      patch.window !== patch.view._iframeWindow ||
      patch.window?.document !== patch.document ||
      patch.owner !== this.#reader._window ||
      this.#patches.get(patch.view) !== patch
    )
      return;
    if (updateBaseline) patch.baseline = location;
    if (transient) return;
    const save = { location, ambiguous: false };
    if (patch.saving) {
      save.ambiguous = patch.saving.save !== undefined;
      patch.saving.save = save;
      return;
    }
    // Native _pushHistoryPoint finishes immediately after its terminal save. Distinct
    // continuations interleave save publication and promise reactions, not FIFO tickets.
    const window = patch.window;
    window?.queueMicrotask?.(() => {
      if (this.#patches.get(patch.view) !== patch) return;
      save.ambiguous = patch.emission !== undefined;
      patch.emission = save;
      try {
        window.queueMicrotask(() => {
          if (patch.emission === save) patch.emission = undefined;
        });
      } catch {
        patch.emission = undefined;
        this.#debug('reader history emission failed');
      }
    });
  }

  #produce(patch: ViewPatch, original: NativeMethod, receiver: object, args: unknown[]): unknown {
    const { execution, view } = patch;
    const owner = execution.owner ?? execution.label;
    const scope = owner ? ('scope' in owner ? owner.scope : owner) : null;
    let source: ReaderJumpLocation | null = null;
    if (!scope && safelyCurrent(() => readerTabIsActive(this.#reader))) {
      if (owner) source = owner.source;
      else if (!execution.pending) source = this.#baseline(view, patch);
    }
    if (scope?.view === view) scope.producerCount += 1;
    const frame: { save?: Save } = {};
    const result = withFrame(execution, 'owner', owner ?? { patch, scope, source }, () =>
      withFrame(patch, 'saving', frame, () => Reflect.apply(original, receiver, args)),
    );
    this.#observe(result, scope, (fulfilled, _value, asynchronous) => {
      const terminal = asynchronous && !frame.save;
      const evidence = terminal ? patch.emission : frame.save;
      if (terminal) patch.emission = undefined;
      if (!fulfilled || !evidence || evidence.ambiguous || !this.#ownsPatch(patch)) return;
      if (scope) {
        if (scope.view !== view) return;
        scope.hardPointCount += 1;
        if (scope.policy.kind !== 'record' || scope.policy.evidence !== 'native-hard') return;
        if (!scope.open || !this.#current(scope)) return;
      } else if (!source) return;
      const destination = this.#dependencies.host.captureHardLocation(
        this.#reader,
        view,
        evidence.location,
      );
      if (scope) {
        if (scope.open && this.#current(scope) && this.#ownsPatch(patch))
          scope.hardDestination = destination;
      } else if (
        source &&
        destination &&
        source.libraryID === destination.libraryID &&
        source.itemID === destination.itemID &&
        source.tabID === destination.tabID &&
        source.position?.primary === destination.position?.primary
      ) {
        const isCurrent = () =>
          safelyCurrent(
            () =>
              this.#reader.tabID === destination.tabID &&
              this.#reader.itemID === destination.itemID &&
              readerTabIsActive(this.#reader) &&
              this.#ownsPatch(patch),
          );
        if (!isCurrent()) return;
        const navigation = this.#dependencies.navigation();
        if (navigation && isCurrent())
          navigation.observeNativeHard({ source, destination, isCurrent });
      }
    });
    return result;
  }

  /** The SDK awaits one writable page-label field before issuing its producer. */
  #tagLabels(patch: ViewPatch, invocation: Invocation, request: unknown): (() => void) | undefined {
    const { view, window, execution } = patch;
    try {
      if (
        !isObject(request) ||
        (typeof Reflect.get(request, 'pageLabel') !== 'string' &&
          typeof Reflect.get(request, 'pageNumber') !== 'string') ||
        !Object.getOwnPropertyDescriptor(view, '_pageLabelsPromise')?.writable ||
        !window
      )
        return;
      const target = this.#reader._iframeWindow;
      const saved = view._pageLabelsPromise;
      if (!target || !isObject(saved)) return;
      const promise = this.#labelPromises.get(nativeIdentity(saved) ?? saved) ?? saved;
      const then = Reflect.get(promise, 'then');
      if (typeof then !== 'function') return;
      const tagged = cloneIntoWithFunctions(
        {
          then: (fulfilled: (value: unknown) => unknown, rejected: (error: unknown) => unknown) =>
            Reflect.apply(then, promise, [
              (value: unknown) => {
                try {
                  window.queueMicrotask(() => {
                    // Keep even retired invocations identifiable in a replacement patch.
                    execution.label = invocation;
                    try {
                      window.queueMicrotask(() => {
                        if (execution.label === invocation) execution.label = undefined;
                      });
                    } catch {
                      execution.label = undefined;
                    }
                  });
                } catch {
                  this.#debug('reader label continuation observation failed');
                }
                return fulfilled(value);
              },
              rejected,
            ]),
        },
        target,
      );
      this.#labelPromises.set(nativeIdentity(tagged) ?? tagged, promise);
      view._pageLabelsPromise = tagged;
      return () => {
        try {
          if (nativeIdentity(view._pageLabelsPromise) === nativeIdentity(tagged))
            view._pageLabelsPromise = saved;
        } catch {
          this.#debug('reader label continuation cleanup failed');
        }
      };
    } catch {
      this.#debug('reader label continuation patch failed');
    }
  }

  #patch(view: ReaderViewRuntime): void {
    try {
      const window = view._iframeWindow as PdfWindow | undefined;
      const patch: ViewPatch = {
        view,
        window,
        document: window?.document,
        owner: this.#reader._window,
        history: view._history,
        find: view._findController,
        links: window?.PDFViewerApplication?.pdfLinkService,
        execution: this.#execution(view),
        methods: [],
      };
      if (this.#disposed) return;
      this.#patches.set(view, patch);
      const { execution, history } = patch;
      if (history) {
        try {
          patch.baseline = history._currentLocation;
        } catch {
          // An unreadable snapshot is not history evidence.
        }
        this.#method(patch, history, 'save', (original, receiver, args) => {
          const baseline = patch.baseline;
          const result = Reflect.apply(original, receiver, args);
          try {
            this.#saved(patch, receiver, args[0], Boolean(args[1]), patch.baseline === baseline);
          } catch {
            this.#debug('reader history observation failed');
          }
          return result;
        });
      }
      this.#method(patch, view, '_pushHistoryPoint', (original, receiver, args) =>
        this.#produce(patch, original, receiver, args),
      );
      this.#method(patch, view, 'navigate', (original, receiver, args) => {
        const request = nativeIdentity(args[0]);
        const caller = execution.owner;
        const scope =
          (request && this.#requests.get(request)) ??
          (caller && ('scope' in caller ? caller.scope : caller)) ??
          null;
        const invocation: Invocation = {
          patch: scope?.patch ?? patch,
          scope,
          source: scope
            ? scope.source
            : safelyCurrent(() => readerTabIsActive(this.#reader))
              ? this.#capture(view)
              : null,
        };
        const result = withFrame(execution, 'owner', invocation, () => {
          const restore = this.#tagLabels(patch, invocation, args[0]);
          try {
            return Reflect.apply(original, receiver, args);
          } finally {
            restore?.();
          }
        });
        this.#observeInvocation(execution, scope, result);
        return result;
      });
      this.#patchLinks(patch);
      this.#patchSearch(patch);
    } catch {
      this.#debug('reader view patch failed');
    }
  }

  #patchLinks(patch: ViewPatch): void {
    const { links, execution } = patch;
    if (!links) return;
    const methods = ['goToDestination', 'navigateTo', 'setHash'] as const;
    for (const method of methods) {
      this.#method(patch, links, method, (original, receiver, args) => {
        const owner = execution.owner ?? execution.label;
        const scope = owner && ('scope' in owner ? owner.scope : owner);
        if (!scope) return Reflect.apply(original, receiver, args);
        const hash = method === 'setHash' ? { scope, nested: false } : undefined;
        if (!hash && patch.hash?.scope === scope) patch.hash.nested = true;
        const result = hash
          ? withFrame(patch, 'hash', hash, () => Reflect.apply(original, receiver, args))
          : Reflect.apply(original, receiver, args);
        this.#observe(result, scope, (fulfilled) => {
          if (fulfilled && !hash?.nested && scope.open)
            this.#observe(this.#waitForView(scope), scope);
        });
        return result;
      });
    }
  }

  #patchSearch(patch: ViewPatch): void {
    const { find, execution } = patch;
    if (!find) return;
    const registrations = [
      this.#method(patch, find, 'find', (original, receiver, args) => {
        const scope = execution.command;
        const state = nativeIdentity(args[0]);
        if (patch.search && (patch.search.state !== state || patch.search.scope !== scope))
          this.#close(patch.search.scope);
        if (patch.findReady && scope?.open && state && !scope.search) {
          const search: Search = {
            scope,
            patch,
            state,
            completion: Promise.withResolvers(),
            deadline: Date.now() + COMPLETION_TIMEOUT_MS,
          };
          this.#searches.set(state, search);
          scope.search = patch.search = search;
          this.#observe(search.completion.promise, scope);
          void this.#watchSearch(search);
        }
        return Reflect.apply(original, receiver, args);
      }),
      this.#method(patch, find, '_updateMatch', (original, receiver, args) => {
        let state: object | null = null;
        try {
          state = nativeIdentity((receiver as ReaderFindControllerRuntime)._state);
        } catch {
          if (patch.search) this.#finishSearch(patch.search, { kind: 'unavailable' });
        }
        const search = state ? this.#searches.get(state) : undefined;
        const enclosing = patch.match;
        try {
          const result = withFrame(patch, 'match', search, () =>
            Reflect.apply(original, receiver, args),
          );
          if (search && search !== enclosing && !search.navigation)
            this.#finishSearch(search, { kind: 'unchanged' });
          return result;
        } catch (error) {
          if (search) this.#finishSearch(search, { kind: 'failed', error });
          throw error;
        }
      }),
      this.#method(patch, find, '_onNavigate', (original, receiver, args) => {
        const search = patch.match;
        if (!search) return Reflect.apply(original, receiver, args);
        const { scope } = search;
        const navigation = { settled: false };
        search.navigation = navigation;
        try {
          const result = this.#owned(scope, () => Reflect.apply(original, receiver, args));
          this.#observe(result, null, (fulfilled, error) => {
            if (search.navigation !== navigation || search.outcome) return;
            if (fulfilled) navigation.settled = true;
            else this.#finishSearch(search, { kind: 'failed', error }, navigation);
          });
          return result;
        } catch (error) {
          this.#finishSearch(search, { kind: 'failed', error }, navigation);
          throw error;
        }
      }),
    ];
    if (registrations.every(Boolean)) patch.findReady = true;
  }

  #finishSearch(search: Search, proposed: NavigationOutcome, navigation = search.navigation): void {
    if (search.outcome || search.navigation !== navigation) return;
    const current = this.#current(search.scope) && this.#ownsPatch(search.patch);
    // Authorization can retire the scope or deliver a newer callback.
    if (search.outcome || search.navigation !== navigation) return;
    search.outcome = current ? proposed : { kind: 'stale' };
    search.completion.resolve(search.outcome);
  }

  async #watchSearch(search: Search): Promise<void> {
    const { scope } = search;
    try {
      while (!search.outcome) {
        const navigation = search.navigation;
        const settled = navigation?.settled === true;
        const ready = await this.#frame(scope, search.deadline);
        if (search.outcome) return;
        if (!this.#ownsPatch(search.patch)) {
          this.#close(scope);
          return;
        }
        if (!ready) break;
        if (!settled || search.navigation !== navigation || scope.view._scrolling === true)
          continue;
        const destination = scope.policy.kind === 'record' ? this.#capture(scope.view) : null;
        const from = scope.source?.position;
        const to = destination?.position;
        this.#finishSearch(
          search,
          from &&
            to &&
            from.pageIndex === to.pageIndex &&
            from.top === to.top &&
            from.left === to.left
            ? { kind: 'unchanged' }
            : scope.policy.kind === 'record' && !to
              ? { kind: 'unavailable' }
              : {
                  kind: 'completed',
                  evidence: 'settled-change',
                  ...(destination ? { destination } : {}),
                },
          navigation,
        );
      }
    } catch {
      // A destroyed or unreadable view cannot provide search geometry.
    }
    this.#finishSearch(search, { kind: 'unavailable' });
  }

  #frame(scope: Scope, deadline: number): Promise<boolean> {
    const window = scope.window;
    const remaining = deadline - Date.now();
    if (!window || remaining <= 0 || !this.#current(scope)) return Promise.resolve(false);
    const frame = Promise.withResolvers<boolean>();
    const frames = (scope.frames ??= new Set());
    let id: number | undefined;
    let timer: ReaderTimer | undefined;
    const cancel = () => {
      if (!frames.delete(cancel)) return;
      clearTimeout(timer);
      frame.resolve(false);
      if (id !== undefined) {
        try {
          window.cancelAnimationFrame?.(id);
        } catch {
          this.#debug('reader frame cleanup failed');
        }
      }
    };
    frames.add(cancel);
    try {
      timer = setTimeout(cancel, remaining);
      id = window.requestAnimationFrame(() => {
        if (!frames.delete(cancel)) return;
        clearTimeout(timer);
        frame.resolve(this.#current(scope));
      });
    } catch {
      cancel();
    }
    return frame.promise;
  }

  async #waitForView(
    scope: Scope,
    deadline = Date.now() + COMPLETION_TIMEOUT_MS,
  ): Promise<boolean> {
    try {
      while (await this.#frame(scope, deadline)) {
        if (scope.view._scrolling !== true) return this.#current(scope);
      }
    } catch {
      // A destroyed native view cannot provide scroll completion.
    }
    return false;
  }

  #method(
    patch: ViewPatch,
    target: object,
    key: string,
    observe: (original: NativeMethod, receiver: object, args: unknown[]) => unknown,
  ): boolean {
    if (this.#patches.get(patch.view) !== patch) return false;
    try {
      const current = Reflect.get(target, key);
      if (typeof current === 'function') {
        const original = current as NativeMethod;
        const hadOwn = Object.hasOwn(target, key);
        const bridge = this;
        const { execution } = patch;
        const wrapper = function (this: object, ...args: unknown[]): unknown {
          if (bridge.#disposed) return Reflect.apply(original, this, args);
          const owner = execution.owner ?? execution.label;
          if (
            !execution.bypass &&
            (!owner?.patch || owner.patch === patch) &&
            safelyCurrent(
              () =>
                (this === target || nativeIdentity(this) === nativeIdentity(target)) &&
                Reflect.get(target, key) === wrapper &&
                bridge.#patches.get(patch.view) === patch,
            )
          )
            return observe(original, this, args);
          const result = withFrame(execution, 'bypass', true, () =>
            Reflect.apply(original, this, args),
          );
          bridge.#observeInvocation(execution, null, result);
          return result;
        };
        const restore = () => {
          if (Reflect.get(target, key) !== wrapper) return;
          if (!hadOwn && Object.hasOwn(target, key)) Reflect.deleteProperty(target, key);
          else Reflect.set(target, key, original);
        };
        if (Reflect.set(target, key, wrapper) && Reflect.get(target, key) === wrapper) {
          if (this.#patches.get(patch.view) === patch) {
            patch.methods.push({ target, key, wrapper, restore });
            return true;
          }
          restore();
          return false;
        }
      }
    } catch {
      this.#debug(`reader ${key} patch failed`);
    }
    patch.methods.push({ target, key });
    return false;
  }

  #ownsPatch(patch: ViewPatch): boolean {
    const { view, window, document, owner, history, find, links, methods } = patch;
    return (
      this.#patches.get(view) === patch &&
      safelyCurrent(
        () =>
          readerHasPresentation(this.#reader, view) &&
          view._iframeWindow === window &&
          window?.document === document &&
          this.#reader._window === owner &&
          view._history === history &&
          view._findController === find &&
          (window as PdfWindow | undefined)?.PDFViewerApplication?.pdfLinkService === links &&
          methods.every(({ target, key, wrapper }) => {
            const method = Reflect.get(target, key);
            return wrapper ? method === wrapper : typeof method !== 'function';
          }) &&
          this.#patches.get(view) === patch,
      )
    );
  }

  #restore(patch: ViewPatch): void {
    this.#patches.delete(patch.view);
    for (const scope of this.#scopes) {
      if (scope.patch === patch) this.#close(scope);
    }
    for (const { key, restore } of patch.methods) {
      try {
        restore?.();
      } catch {
        this.#debug(`reader ${key} cleanup failed`);
      }
    }
  }

  #debug(message: string): void {
    try {
      this.#dependencies.debug(message);
    } catch {
      // Diagnostics must never interfere with native navigation.
    }
  }
}
