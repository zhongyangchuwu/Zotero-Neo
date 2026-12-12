import { readerPresentationView, readerPresentationViews } from './presentation';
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
import type { ReaderRuntime, ReaderViewRuntime as ReaderViewHandle } from './contracts';
import type {
  NativePdfWindow as PdfWindow,
  NativeReaderRuntime,
  NativeReaderViewRuntime as ReaderViewRuntime,
  ReaderFindControllerRuntime,
} from './private-types';
import { readerTabIsActive } from './host';

type NativeMethod = (...args: unknown[]) => unknown;
type Settlement = (fulfilled: boolean, value: unknown, asynchronous: boolean) => void;
type Interceptor = (
  call: () => unknown,
  args: unknown[],
  receiver: object,
  owner: Owner | undefined,
) => unknown;
type Seam = (view: ReaderViewRuntime) => object | undefined;

const historyOf = (view: ReaderViewRuntime) => view._history;
const findOf = (view: ReaderViewRuntime) => view._findController;
const linksOf = (view: ReaderViewRuntime) =>
  (view._iframeWindow as PdfWindow | undefined)?.PDFViewerApplication?.pdfLinkService;
const BYPASS = Symbol('delegating native callback');
const STALE = Object.freeze({ kind: 'stale' } as const);
const UNAVAILABLE = Object.freeze({ kind: 'unavailable' } as const);
const COMPLETION_TIMEOUT_MS = 10_000;
const IGNORE = Object.freeze({ kind: 'ignore' } as const);

interface Save {
  readonly patch: ViewPatch;
  readonly location: unknown;
  readonly fresh: boolean;
  readonly boundary: number;
}

interface Producer {
  readonly patch: ViewPatch;
  readonly order: number;
  save?: Save | null;
}

interface ViewIdentity {
  readonly view: ReaderViewRuntime;
  readonly window: PdfWindow | undefined;
  readonly primary: boolean;
  readonly document: Document | undefined;
  readonly owner: NativeReaderRuntime['_window'];
  readonly execution: ViewExecution;
}

interface Scope {
  readonly target: ViewIdentity | ViewPatch;
  readonly policy: HistoryDecision;
  readonly current: () => boolean;
  readonly interruption?: PromiseWithResolvers<never>;
  state: 'open' | 'finishing' | NavigationOutcome;
  origin?: ReaderJumpPosition | null;
  source: ReaderJumpLocation | null;
  children?: { count: number; readonly drained: PromiseWithResolvers<void> };
  needsView?: true;
  frame?: { readonly promise: Promise<boolean>; cancel(): void };
  search?: Search;
  failure?: { readonly error: unknown };
  hardDestination: ReaderJumpLocation | null;
  producerCount: number;
  hardPointCount: number;
}

type Owner =
  | Scope
  | {
      readonly target: ViewPatch;
      readonly source: ReaderJumpLocation | null;
    };

interface ViewExecution {
  owner?: Owner | typeof BYPASS;
  command?: Scope;
  label?: Owner;
  pending: number;
}

interface MethodPatch {
  readonly key?: string;
  current(): boolean;
  restore?(): void;
}

interface ViewPatch extends ViewIdentity {
  readonly history: object | null;
  readonly methods: MethodPatch[];
  baseline?: unknown;
  match?: Search;
}

interface Search {
  readonly scope: Scope;
  readonly completion: PromiseWithResolvers<NavigationOutcome>;
  done?: true;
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

function ownedScope(owner: Owner | undefined): Scope | undefined {
  return owner && 'policy' in owner ? owner : undefined;
}

function ownedPatch(scope: Scope): ViewPatch | undefined {
  return 'methods' in scope.target ? scope.target : undefined;
}

/** Only a successful, uniquely associated producer can promote a native save to a receipt. */
export class ReaderJumpHistoryBridge {
  readonly #dependencies: ReaderJumpHistoryBridgeDependencies;
  readonly #reader: NativeReaderRuntime;
  readonly #patches = new Map<ReaderViewRuntime, ViewPatch>();
  // A retired callback may still call into a successor patch on the same view object.
  readonly #executions = new WeakMap<ReaderViewRuntime, ViewExecution>();
  readonly #requests = new WeakMap<object, Scope | null>();
  readonly #searches = new WeakMap<object, WeakMap<object, Search>>();
  readonly #producers = new WeakMap<object, number | null>();
  readonly #sharedHistories = new WeakSet<object>();
  readonly #labelPromises = new WeakMap<object, object>();
  readonly #seenSaves = new WeakSet<object>();
  readonly #terminalSaves = new Set<Save>();
  readonly #scopes = new Set<Scope>();
  // Sync blocks re-entry; retirement also denies work on the views being cleaned up.
  #retiring?: (target: ViewIdentity) => boolean;
  #producer?: Producer;
  #producerOrder = 0;
  #disposed = false;

  constructor(dependencies: ReaderJumpHistoryBridgeDependencies) {
    this.#dependencies = dependencies;
    this.#reader = dependencies.reader as NativeReaderRuntime;
  }

  sync(): void {
    if (this.#disposed || this.#retiring) return;
    this.#retiring = () => false;
    try {
      const views = readerPresentationViews(this.#reader);
      for (const patch of this.#patches.values()) {
        if (!views.includes(patch.view) || !this.#ownsPatch(patch))
          this.#retire((target) => target.view === patch.view);
      }
      for (const view of views) {
        if (!this.#disposed && !this.#patches.has(view)) this.#patch(view);
      }
    } catch {
      this.#debug('reader history sync failed');
    } finally {
      this.#retiring = undefined;
    }
  }

  runOwned<T>(
    view: ReaderViewHandle,
    attempt: NavigationAttempt,
    perform: (navigation: ReaderOwnedNavigation) => T,
    finish: Finish<T>,
  ): Promise<NavigationOutcome> {
    return this.#run(
      view,
      attempt.policy,
      attempt.isCurrent,
      (scope) => perform(this.#navigation(scope, attempt)),
      finish,
    );
  }

  runDetached<T>(
    view: ReaderViewHandle,
    isCurrent: () => boolean,
    perform: (navigation: ReaderNativeNavigation) => T,
    finish: Finish<T>,
  ): Promise<NavigationOutcome> {
    return this.#run(view, IGNORE, isCurrent, (scope) => perform(this.#navigation(scope)), finish);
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
    if (!scope) return STALE;
    try {
      if (!this.#current(scope)) return STALE;
      const result = this.#owned(scope, () => perform(this.#navigation(scope, attempt)), true);
      this.#observe(result, scope);
      if (!this.#current(scope)) return STALE;
      return scope.failure ? { kind: 'failed', error: scope.failure.error } : { kind: 'unchanged' };
    } catch (error) {
      return { kind: 'failed', error };
    } finally {
      this.#close(scope);
    }
  }

  releaseWindow(window: Window): void {
    this.#retire((target) => target.window === window);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#retire(() => true);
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
  ): Scope | null {
    if (this.#disposed) return null;
    const view = viewHandle as ReaderViewRuntime;
    const target = this.#patches.get(view) ?? this.#viewIdentity(view);
    if (!target || this.#disposed || this.#retiring?.(target)) return null;
    const scope: Scope = {
      target,
      policy,
      current,
      interruption: wait ? Promise.withResolvers() : undefined,
      state: 'open',
      source: null,
      hardDestination: null,
      producerCount: 0,
      hardPointCount: 0,
    };
    this.#scopes.add(scope);
    return scope;
  }

  #viewIdentity(view: ReaderViewRuntime): ViewIdentity | null {
    try {
      const window = view._iframeWindow as PdfWindow | undefined;
      const primary = readerPresentationView(this.#reader, true) === view;
      return {
        view,
        primary,
        window,
        document: window?.document,
        owner: this.#reader._window,
        execution: this.#execution(view),
      };
    } catch {
      return null;
    }
  }

  #ownsView(target: ViewIdentity): boolean {
    const { view, primary, window, document, owner } = target;
    return (
      this.#reader._isTabClosed !== true &&
      readerPresentationView(this.#reader, primary) === view &&
      view._iframeWindow === window &&
      window?.document === document &&
      this.#reader._window === owner &&
      owner?.closed !== true &&
      window?.closed !== true &&
      !this.#disposed &&
      !this.#retiring?.(target)
    );
  }

  #current(scope: Scope): boolean {
    return (
      typeof scope.state === 'string' &&
      safelyCurrent(
        () =>
          scope.current() &&
          this.#ownsView(scope.target) &&
          this.#patches.get(scope.target.view) === ownedPatch(scope) &&
          typeof scope.state === 'string',
      )
    );
  }

  #owned<T>(scope: Scope, perform: () => T, command = false): T {
    const { execution } = scope.target;
    return withFrame(execution, 'owner', scope, () =>
      command ? withFrame(execution, 'command', scope, perform) : perform(),
    );
  }

  #bind(scope: Scope, location: object): void {
    const key = nativeIdentity(location) ?? location;
    const previous = this.#requests.get(key);
    this.#requests.set(key, previous === undefined || previous === scope ? scope : null);
  }

  #navigation(scope: Scope, attempt: NavigationAttempt): ReaderOwnedNavigation;
  #navigation(scope: Scope, attempt?: NavigationAttempt): ReaderNativeNavigation;
  #navigation(scope: Scope, attempt?: NavigationAttempt): ReaderNativeNavigation {
    const { view } = scope.target;
    return Object.freeze({
      ...(attempt ? { attempt } : {}),
      policy: scope.policy,
      isCurrent: () => this.#current(scope),
      capture: () => {
        const location = this.#current(scope) ? this.#capture(view) : null;
        return location && this.#current(scope) ? location : null;
      },
      bindRequest: (location: object) => this.#bind(scope, location),
      navigate: (location: object, options?: object) => {
        this.#bind(scope, location);
        if (scope.state !== 'open' || !this.#current(scope)) return undefined;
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
      runNative: <T>(perform: () => T): T => {
        if (scope.state !== 'open' || !this.#current(scope))
          throw new Error('Reader navigation scope is closed');
        return this.#owned(scope, perform);
      },
      waitForSearch: () =>
        scope.search?.completion.promise ??
        Promise.resolve(scope.state === 'open' ? UNAVAILABLE : STALE),
      waitForView: () => this.#waitForView(scope),
      hasMoved: () => {
        if (!scope.origin || !this.#current(scope)) return null;
        const moved = this.#dependencies.host.hasViewMoved(this.#reader, view, scope.origin);
        return this.#current(scope) ? moved : null;
      },
    });
  }

  async #run<T>(
    viewHandle: ReaderViewHandle,
    policy: HistoryDecision,
    current: () => boolean,
    perform: (scope: Scope) => T,
    finish: Finish<T>,
  ): Promise<NavigationOutcome> {
    const scope = this.#scope(viewHandle, policy, current);
    if (!scope) return STALE;
    const interruption = scope.interruption!.promise;
    // Retirement can happen during synchronous dispatch, before its first await.
    void interruption.catch(() => undefined);
    const timer = setTimeout(
      () => this.#close(scope, this.#current(scope) ? UNAVAILABLE : STALE),
      COMPLETION_TIMEOUT_MS,
    );
    try {
      if (!this.#current(scope)) return this.#close(scope);
      const { view } = scope.target;
      scope.origin = this.#dependencies.host.captureViewPosition(this.#reader, view);
      if (scope.policy.kind === 'record' && this.#current(scope))
        scope.source = this.#capture(view, scope.origin);
      if (!this.#current(scope)) return this.#close(scope);
      const started = this.#owned(scope, () => perform(scope), true);
      const value = await (isObject(started) ? Promise.race([started, interruption]) : started);
      while (this.#current(scope)) {
        let pending: Promise<unknown> | undefined =
          scope.children?.drained.promise ??
          (scope.search && !scope.search.done ? scope.search.completion.promise : undefined);
        if (!pending && scope.needsView && !scope.failure) {
          scope.needsView = undefined;
          pending = this.#waitForView(scope);
        }
        if (!pending) break;
        await Promise.race([pending, interruption]);
      }
      if (!this.#current(scope)) return this.#close(scope);
      if (scope.failure) return this.#close(scope, { kind: 'failed', error: scope.failure.error });
      scope.state = 'finishing';
      scope.frame?.cancel();
      if (!this.#current(scope)) return this.#close(scope);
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
        interruption,
      ]);
      return this.#close(scope, this.#current(scope) ? outcome : STALE);
    } catch (error) {
      return this.#close(scope, this.#current(scope) ? { kind: 'failed', error } : STALE);
    } finally {
      clearTimeout(timer);
    }
  }

  #close(scope: Scope, outcome: NavigationOutcome = STALE): NavigationOutcome {
    if (typeof scope.state !== 'string') return scope.state;
    scope.state = outcome;
    this.#scopes.delete(scope);
    scope.interruption?.reject(outcome);
    scope.children = undefined;
    if (scope.search) this.#finishSearch(scope.search, STALE);
    scope.frame?.cancel();
    return outcome;
  }

  /** Direct native reactions are required: Promise adoption can miss the save's microtask. */
  #observe(
    result: unknown,
    scope: Scope | undefined,
    complete?: Settlement,
    execution?: ViewExecution,
  ): void {
    if (!complete && !isObject(result)) return;
    if (execution) execution.pending += 1;
    let children: Scope['children'];
    let registering = true;
    let settled = false;
    const settle = (fulfilled: boolean, value: unknown) => {
      if (settled) return;
      settled = true;
      try {
        if (!fulfilled && scope) scope.failure ??= { error: value };
        complete?.(fulfilled, value, !registering);
      } catch (error) {
        if (scope) scope.failure ??= { error };
        this.#debug('reader completion observation failed');
      } finally {
        if (execution) execution.pending -= 1;
        if (children && --children.count === 0) {
          if (scope && scope.children === children) scope.children = undefined;
          children.drained.resolve();
        }
      }
    };
    try {
      const then = isObject(result) ? Reflect.get(result, 'then') : undefined;
      if (typeof then !== 'function') return settle(true, result);
      if (scope?.state === 'open' && scope.interruption) {
        children = scope.children ??= { count: 0, drained: Promise.withResolvers() };
        children.count += 1;
      }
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

  #capture(view: ReaderViewRuntime, origin?: ReaderJumpPosition | null): ReaderJumpLocation | null {
    const location = this.#dependencies.host.captureReader(this.#reader, undefined, view, origin);
    return location && !location.position
      ? this.#baseline(view, this.#patches.get(view))
      : location;
  }

  #baseline(view: ReaderViewRuntime, patch?: ViewPatch): ReaderJumpLocation | null {
    try {
      const baseline = patch ? patch.baseline : view._history?._currentLocation;
      return baseline == null
        ? null
        : this.#dependencies.host.captureHardLocation(this.#reader, view, baseline);
    } catch {
      return null;
    }
  }

  #save(patch: ViewPatch, history: object, call: () => unknown, args: unknown[]): unknown {
    const { baseline } = patch;
    const producer = this.#producer;
    // A native command can flush an older save synchronously before dispatching its own producer.
    const outsideDispatch = !patch.execution.owner;
    const boundary = this.#producerOrder;
    const result = call();
    try {
      if (
        !this.#ownsView(patch) ||
        !this.#exclusive(patch, historyOf, history) ||
        this.#patches.get(patch.view) !== patch
      )
        return result;
      const [location, transient] = args;
      if (patch.baseline === baseline) patch.baseline = location;
      if (transient) return result;
      const identity = nativeIdentity(location);
      const fresh = !identity || !this.#seenSaves.has(identity);
      if (identity) this.#seenSaves.add(identity);
      const save = { patch, location, boundary, fresh };
      if (producer?.patch === patch) producer.save = producer.save === undefined ? save : null;
      else if (!producer && outsideDispatch && boundary !== 0)
        this.#publish(patch.window, () => {
          this.#terminalSaves.add(save);
          return () => this.#terminalSaves.delete(save);
        });
    } catch {
      this.#debug('reader history observation failed');
    }
    return result;
  }

  // Save publication and page-label ownership both live for one native continuation.
  #publish(window: PdfWindow | undefined, enter: () => () => void): void {
    try {
      window?.queueMicrotask?.(() => {
        const leave = enter();
        try {
          window.queueMicrotask(leave);
        } catch {
          leave();
          this.#debug('reader continuation cleanup failed');
        }
      });
    } catch {
      this.#debug('reader continuation observation failed');
    }
  }

  #produce(
    patch: ViewPatch,
    call: () => unknown,
    owner: Owner | typeof BYPASS | undefined,
  ): unknown {
    const { execution, view } = patch;
    const scope = owner === BYPASS ? undefined : ownedScope(owner);
    const source =
      owner !== BYPASS && !scope && safelyCurrent(() => readerTabIsActive(this.#reader))
        ? owner
          ? owner.source
          : execution.pending
            ? null
            : this.#baseline(view, patch)
        : null;
    if (scope) scope.producerCount += 1;
    const previous = this.#producer;
    const producer: Producer = { patch, order: ++this.#producerOrder };
    let result: unknown;
    this.#producer = producer;
    try {
      result = withFrame(execution, 'owner', owner ?? { target: patch, source }, call);
    } finally {
      this.#producer = previous;
    }
    const promise = nativeIdentity(result);
    if (promise) this.#producers.set(promise, this.#producers.has(promise) ? null : producer.order);
    this.#observe(
      result,
      scope,
      (fulfilled, _value, asynchronous) => {
        const terminal = asynchronous && producer.save === undefined;
        const save = terminal ? this.#takeSave(producer) : producer.save;
        if (
          !fulfilled ||
          owner === BYPASS ||
          (terminal && promise && this.#producers.get(promise) !== producer.order) ||
          save?.patch !== patch ||
          !save.fresh ||
          !this.#ownsPatch(patch)
        )
          return;
        this.#receipt(patch, save.location, scope, source);
      },
      owner === BYPASS ? execution : undefined,
    );
    return result;
  }

  #takeSave(producer: Producer): Save | undefined {
    const { patch, order } = producer;
    const { view, history } = patch;
    let candidate: Save | null | undefined;
    for (const save of this.#terminalSaves) {
      // A retired producer can save through a successor wrapper on the same view or history.
      if (
        save.boundary < order ||
        (save.patch.view !== view && (!history || save.patch.history !== history))
      )
        continue;
      this.#terminalSaves.delete(save);
      if (save.patch !== patch && save.patch.baseline === save.location)
        save.patch.baseline = undefined;
      candidate = candidate === undefined ? save : null;
    }
    return candidate ?? undefined;
  }

  #receipt(
    patch: ViewPatch,
    location: unknown,
    scope: Scope | undefined,
    source: ReaderJumpLocation | null,
  ): void {
    if (scope) {
      scope.hardPointCount += 1;
      if (
        scope.policy.kind !== 'record' ||
        scope.policy.evidence !== 'native-hard' ||
        scope.state !== 'open' ||
        !this.#current(scope)
      )
        return;
    } else if (!source) return;
    const destination = this.#dependencies.host.captureHardLocation(
      this.#reader,
      patch.view,
      location,
    );
    if (scope) {
      if (scope.state === 'open' && this.#current(scope) && this.#ownsPatch(patch))
        scope.hardDestination = destination;
      return;
    }
    if (
      !source ||
      !destination ||
      source.libraryID !== destination.libraryID ||
      source.itemID !== destination.itemID ||
      source.tabID !== destination.tabID ||
      source.position?.primary !== destination.position?.primary
    )
      return;
    const isCurrent = () =>
      safelyCurrent(
        () =>
          this.#reader.tabID === destination.tabID &&
          this.#reader.itemID === destination.itemID &&
          readerTabIsActive(this.#reader) &&
          this.#ownsPatch(patch),
      );
    const navigation = isCurrent() ? this.#dependencies.navigation() : null;
    if (navigation && isCurrent()) navigation.observeNativeHard({ source, destination, isCurrent });
  }

  /** The SDK awaits one writable page-label field before issuing its producer. */
  #tagLabels(patch: ViewPatch, invocation: Owner, request: unknown): (() => void) | undefined {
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
                this.#publish(window, () => {
                  execution.label = invocation;
                  return () => {
                    if (execution.label === invocation) execution.label = undefined;
                  };
                });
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
      const identity = this.#viewIdentity(view);
      if (!identity || this.#disposed) return;
      const history = historyOf(view);
      const patch: ViewPatch = { ...identity, history: nativeIdentity(history), methods: [] };
      if (this.#disposed) return;
      this.#patches.set(view, patch);
      const links = linksOf(view);
      const find = findOf(view);
      if (history) {
        try {
          if (patch.history && !this.#sharedHistories.has(patch.history))
            patch.baseline = history._currentLocation;
        } catch {
          // An unreadable snapshot is not history evidence.
        }
      }
      this.#install(
        patch,
        history,
        {
          save: (call, args) => this.#save(patch, history!, call, args),
        },
        historyOf,
      );
      this.#install(patch, view, {
        _pushHistoryPoint: (call, _args, _receiver, owner) => this.#produce(patch, call, owner),
        navigate: (call, args, _receiver, owner) => this.#navigate(patch, call, args[0], owner),
      });
      const link: Interceptor = (call, _args, _receiver, owner) => {
        const scope = ownedScope(owner);
        const result = call();
        if (scope?.state === 'open')
          this.#observe(result, scope, (fulfilled) => {
            if (fulfilled && scope.state === 'open') scope.needsView = true;
          });
        return result;
      };
      this.#install(
        patch,
        links,
        {
          goToDestination: link,
          navigateTo: link,
          setHash: link,
        },
        linksOf,
      );
      this.#patchSearch(patch, find);
    } catch {
      this.#debug('reader view patch failed');
    }
  }

  #navigate(
    patch: ViewPatch,
    call: () => unknown,
    location: unknown,
    caller: Owner | undefined,
  ): unknown {
    const { execution, view } = patch;
    const request = nativeIdentity(location);
    const bound = request ? this.#requests.get(request) : undefined;
    const invocation: Owner = bound ??
      (bound === undefined ? caller : undefined) ?? {
        target: patch,
        source:
          bound !== null && safelyCurrent(() => readerTabIsActive(this.#reader))
            ? this.#capture(view)
            : null,
      };
    const commit = this.#pageCommit(patch, location);
    const result = withFrame(execution, 'owner', invocation, () => {
      const restore = this.#tagLabels(patch, invocation, location);
      try {
        return call();
      } finally {
        restore?.();
      }
    });
    this.#observe(result, ownedScope(invocation), commit, execution);
    return result;
  }

  // PDF.js changes the page synchronously but publishes its scroll position on a frame.
  // A resize in between (e.g. opening the sidebar) would restore the previous position.
  #pageCommit(patch: ViewPatch, location: unknown): Settlement | undefined {
    try {
      const index =
        isObject(location) && Reflect.getOwnPropertyDescriptor(location, 'pageIndex')?.value;
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) return;
      const viewer = patch.window?.PDFViewerApplication?.pdfViewer;
      if (!viewer) return;
      const page = index + 1;
      return (fulfilled, result) => {
        if (
          fulfilled &&
          result !== false &&
          this.#ownsPatch(patch) &&
          patch.window?.PDFViewerApplication?.pdfViewer === viewer &&
          viewer.currentPageNumber === page &&
          viewer._location?.pageNumber !== page &&
          viewer._getVisiblePages?.()?.views?.[0]?.id === page &&
          this.#patches.get(patch.view) === patch
        )
          viewer.update?.();
      };
    } catch {
      // An opaque native payload must still reach the original method.
      return;
    }
  }

  #patchSearch(patch: ViewPatch, find: ReaderFindControllerRuntime | undefined): void {
    const { execution } = patch;
    const identity = nativeIdentity(find);
    const requests = (identity && this.#searches.get(identity)) || new WeakMap<object, Search>();
    if (identity) this.#searches.set(identity, requests);
    let ready = false;
    ready = this.#install(
      patch,
      find,
      {
        find: (call, args) => {
          const scope = execution.command;
          const state = nativeIdentity(args[0]);
          const active = this.#activeSearch(patch);
          if (active && (active.scope !== scope || !state || requests.get(state) !== active))
            this.#close(active.scope);
          if (
            ready &&
            scope?.state === 'open' &&
            scope.target === patch &&
            state &&
            !scope.search
          ) {
            const search: Search = { scope, completion: Promise.withResolvers() };
            requests.set(state, search);
            scope.search = search;
            void this.#watchSearch(search);
          }
          return call();
        },
        _updateMatch: (call, _args, receiver) => {
          let state: object | null = null;
          try {
            state = nativeIdentity((receiver as ReaderFindControllerRuntime)._state);
          } catch {
            const search = this.#activeSearch(patch);
            if (search) this.#finishSearch(search, UNAVAILABLE);
          }
          const search = state ? requests.get(state) : undefined;
          const enclosing = patch.match;
          try {
            const result = withFrame(patch, 'match', search, call);
            if (search && search !== enclosing && !search.navigation)
              this.#finishSearch(search, { kind: 'unchanged' });
            return result;
          } catch (error) {
            if (search) this.#finishSearch(search, { kind: 'failed', error });
            throw error;
          }
        },
        _onNavigate: (call) => {
          const search = patch.match;
          if (!search) return call();
          const invoke = () => withFrame(execution, 'owner', search.scope, call);
          if (search.done) return invoke();
          const navigation = { settled: false };
          search.navigation = navigation;
          try {
            const result = invoke();
            this.#observe(result, undefined, (fulfilled, error) => {
              if (search.navigation !== navigation || search.done) return;
              if (fulfilled) navigation.settled = true;
              else this.#finishSearch(search, { kind: 'failed', error }, navigation);
            });
            return result;
          } catch (error) {
            this.#finishSearch(search, { kind: 'failed', error }, navigation);
            throw error;
          }
        },
      },
      findOf,
    );
  }

  #activeSearch(patch: ViewPatch): Search | undefined {
    for (const scope of this.#scopes) {
      if (scope.target === patch && scope.state === 'open' && scope.search) return scope.search;
    }
    return undefined;
  }

  #finishSearch(search: Search, proposed: NavigationOutcome, navigation = search.navigation): void {
    if (search.done || search.navigation !== navigation) return;
    const patch = ownedPatch(search.scope);
    const current = this.#current(search.scope) && patch && this.#ownsPatch(patch);
    // Authorization can retire the scope or deliver a newer callback.
    if (search.done || search.navigation !== navigation) return;
    search.done = true;
    search.completion.resolve(current ? proposed : { kind: 'stale' });
  }

  async #watchSearch(search: Search): Promise<void> {
    const { scope } = search;
    const { view } = scope.target;
    const patch = ownedPatch(scope);
    try {
      while (!search.done) {
        const navigation = search.navigation;
        const settled = navigation?.settled === true;
        const ready = await this.#frame(scope);
        if (search.done) return;
        if (!patch || !this.#ownsPatch(patch)) {
          this.#close(scope);
          return;
        }
        if (!ready) break;
        if (!settled || search.navigation !== navigation || view._scrolling === true) continue;
        const destination = scope.policy.kind === 'record' ? this.#capture(view) : null;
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

  #frame(scope: Scope): Promise<boolean> {
    const { window } = scope.target;
    if (!window || !this.#current(scope)) return Promise.resolve(false);
    if (scope.frame) return scope.frame.promise;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    let id: number | undefined;
    const frame = {
      promise,
      cancel: () => {
        if (scope.frame !== frame) return;
        scope.frame = undefined;
        resolve(false);
        if (id === undefined) return;
        try {
          window.cancelAnimationFrame?.(id);
        } catch {
          this.#debug('reader frame cleanup failed');
        }
      },
    };
    scope.frame = frame;
    try {
      id = window.requestAnimationFrame(() => {
        if (scope.frame !== frame) return;
        scope.frame = undefined;
        resolve(this.#current(scope));
      });
    } catch {
      frame.cancel();
    }
    return promise;
  }

  async #waitForView(scope: Scope): Promise<boolean> {
    try {
      while (await this.#frame(scope)) {
        if (scope.target.view._scrolling !== true) return this.#current(scope);
      }
    } catch {
      // A destroyed native view cannot provide scroll completion.
    }
    return false;
  }

  #exclusive(patch: ViewPatch, seam: Seam, target: object): boolean {
    if (seam(patch.view) !== target) return false;
    const other = readerPresentationView(this.#reader, !patch.primary);
    if (!other || other === patch.view) return true;
    const alternate = seam(other);
    const identity = nativeIdentity(target) ?? target;
    if (alternate !== target && nativeIdentity(alternate) !== identity) return true;
    if (seam === historyOf) {
      // The shared native history's last position may belong to the other pane.
      this.#sharedHistories.add(identity);
      patch.baseline = undefined;
      const sibling = this.#patches.get(other);
      if (sibling) sibling.baseline = undefined;
    }
    return false;
  }

  #install(
    patch: ViewPatch,
    target: object | undefined,
    interceptors: Readonly<Record<string, Interceptor>>,
    seam?: Seam,
  ): boolean {
    const exclusive = () => !!target && (!seam || this.#exclusive(patch, seam, target));
    if (this.#patches.get(patch.view) !== patch) return false;
    if (seam) {
      const admitted = exclusive();
      patch.methods.push({
        current: () => seam(patch.view) === target && exclusive() === admitted,
      });
      if (!admitted) return false;
    }
    let ready = !!target;
    if (target)
      for (const [key, intercept] of Object.entries(interceptors)) {
        if (!this.#intercept(patch, target, key, intercept, exclusive)) ready = false;
      }
    return ready;
  }

  #intercept(
    patch: ViewPatch,
    target: object,
    key: string,
    intercept: Interceptor,
    exclusive: () => boolean,
  ): boolean {
    if (this.#patches.get(patch.view) !== patch) return false;
    const method: MethodPatch = { key, current: () => false };
    patch.methods.push(method);
    try {
      const original = Reflect.get(target, key) as NativeMethod | undefined;
      if (typeof original !== 'function') {
        method.current = () => typeof Reflect.get(target, key) !== 'function';
        return false;
      }
      const originalSlot = Reflect.getOwnPropertyDescriptor(target, key);
      const bridge = this;
      const { execution } = patch;
      const ownsSlot = () => Reflect.get(target, key) === wrapper;
      const wrapper = function (this: object, ...args: unknown[]): unknown {
        const call = () => Reflect.apply(original, this, args);
        if (bridge.#disposed) return call();
        const owner = execution.owner ?? execution.label;
        if (
          owner !== BYPASS &&
          (!owner || owner.target === patch) &&
          safelyCurrent(
            () =>
              (this === target || nativeIdentity(this) === nativeIdentity(target)) &&
              method.current() &&
              exclusive() &&
              bridge.#ownsView(patch) &&
              bridge.#patches.get(patch.view) === patch,
          )
        )
          return intercept(call, args, this, owner);
        if (key === '_pushHistoryPoint') return bridge.#produce(patch, call, BYPASS);
        const result = withFrame(execution, 'owner', BYPASS, call);
        bridge.#observe(result, undefined, undefined, execution);
        return result;
      };
      const restore = () => {
        if (!ownsSlot()) return;
        const slot = Reflect.getOwnPropertyDescriptor(target, key);
        if (slot?.set && slot.set === originalSlot?.set) Reflect.set(target, key, original);
        else if (originalSlot) Reflect.defineProperty(target, key, originalSlot);
        else if (slot) Reflect.deleteProperty(target, key);
        else Reflect.set(target, key, original);
      };
      method.restore = restore;
      try {
        if (
          this.#patches.get(patch.view) === patch &&
          Reflect.set(target, key, wrapper) &&
          ownsSlot() &&
          this.#patches.get(patch.view) === patch
        ) {
          method.current = ownsSlot;
          return true;
        }
        return false;
      } finally {
        if (method.current !== ownsSlot) restore();
      }
    } catch {
      this.#debug(`reader ${key} patch failed`);
      return false;
    }
  }

  #ownsPatch(patch: ViewPatch): boolean {
    return (
      this.#patches.get(patch.view) === patch &&
      safelyCurrent(
        () =>
          this.#ownsView(patch) &&
          patch.methods.every((method) => method.current()) &&
          this.#patches.get(patch.view) === patch,
      )
    );
  }

  #retire(matches: (target: ViewIdentity) => boolean): void {
    const previous = this.#retiring;
    this.#retiring = previous ? (target) => previous(target) || matches(target) : matches;
    try {
      for (const scope of this.#scopes) if (matches(scope.target)) this.#close(scope);
      for (const [view, patch] of this.#patches) {
        if (!matches(patch)) continue;
        this.#patches.delete(view);
        for (const { key, restore } of patch.methods) {
          try {
            restore?.();
          } catch {
            this.#debug(`reader ${key} cleanup failed`);
          }
        }
      }
    } finally {
      this.#retiring = previous;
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
