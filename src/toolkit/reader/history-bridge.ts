import { readerPresentationViews } from './presentation';
import type { ReaderJumpLocation, ReaderJumpPosition } from '../../core/navigation';
import type {
  HistoryDecision,
  NavigationAttempt,
  NavigationOutcome,
  NavigationPort,
} from '../../core/navigation';
import { cloneIntoWithFunctions, nativeObjectIdentity } from '../../platform/cross-compartment';
import { ReaderJumpHostAdapter } from './jump-host';
import type { ReaderRuntime, ReaderViewRuntime as ReaderViewHandle } from './contracts';
import type {
  NativePdfWindow as PdfWindow,
  NativeReaderRuntime,
  NativeReaderViewRuntime as ReaderViewRuntime,
  ReaderFindControllerRuntime,
  ReaderPdfHistoryRuntime,
} from './private-types';
import { readerTabIsActive, readerViewIsLive } from './host';

type NativeMethod = (...args: unknown[]) => unknown;

interface MethodPatch {
  readonly target: object;
  readonly key: string;
  readonly original: NativeMethod;
  readonly wrapper: NativeMethod;
  readonly hadOwnProperty: boolean;
}

const ABORTED = Symbol('retired Reader scope');

type ScopePhase = 'open' | 'finishing' | 'closed' | 'disposed';
type SearchCompletion =
  | { readonly kind: 'pending'; waiter?: PromiseWithResolvers<NavigationOutcome> }
  | { readonly kind: 'settled'; readonly outcome: NavigationOutcome };

interface OwnedScope {
  readonly execution: ViewExecution;
  readonly policy: HistoryDecision;
  readonly isCurrent: () => boolean;
  readonly view: ReaderViewRuntime;
  readonly window: Window | undefined;
  readonly source: ReaderJumpLocation | null;
  readonly origin: ReaderJumpPosition | null;
  hardDestination: ReaderJumpLocation | null;
  readonly pending: Set<Promise<void>>;
  readonly abort: PromiseWithResolvers<void> | null;
  phase: ScopePhase;
  search?: SearchCompletion;
  ambiguous: boolean;
  cleanups?: Set<() => void>;
  error: unknown;
  producerCount: number;
  hardPointCount: number;
}

interface NavigationInvocation {
  readonly patch: ReaderViewPatch;
  readonly scope: OwnedScope | null;
  readonly source: ReaderJumpLocation | null;
}

interface ProducerTicket {
  readonly scope: OwnedScope | null;
  readonly source: ReaderJumpLocation | null;
  readonly patch: ReaderViewPatch;
  destination: ReaderJumpLocation | null;
  state: 'waiting' | 'saved' | 'settled';
}

interface ViewExecution {
  owners?: { readonly native: OwnedScope; readonly command: OwnedScope | undefined };
  invocation?: NavigationInvocation;
  labelContinuation?: NavigationInvocation;
  unobserved?: true;
  pendingInvocations: number;
}

interface ReaderViewPatch {
  readonly view: ReaderViewRuntime;
  readonly execution: ViewExecution;
  readonly window: Window | undefined;
  readonly methods: MethodPatch[];
  readonly history: ReaderPdfHistoryRuntime | undefined;
  readonly findController: ReaderFindControllerRuntime | undefined;
  readonly linkService: object | undefined;
  baseline?: unknown;
  producer?: ProducerTicket;
  emission?: { readonly location: unknown };
  link?: ChildFrame;
  match?: ChildFrame;
  search?: { readonly state: object; readonly scope: OwnedScope };
  findReady: boolean;
}

interface ChildFrame {
  readonly scope: OwnedScope | null;
  navigationStarted: boolean;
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

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return false;
  try {
    return typeof Reflect.get(value, 'then') === 'function';
  } catch {
    return false;
  }
}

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

/** A native synchronous callback may reenter or replace a patch before it unwinds. */
function withFrame<O, K extends keyof O, T>(owner: O, key: K, frame: O[K], perform: () => T): T {
  const previous = owner[key];
  owner[key] = frame;
  try {
    return perform();
  } finally {
    owner[key] = previous;
  }
}

/**
 * Carries immutable Reader execution ownership to the native hard-point producer. Raw save
 * observation updates only the adapter baseline; commit eligibility comes from a completed,
 * uniquely-associated producer ticket or an explicitly managed Reader result.
 */
export class ReaderJumpHistoryBridge {
  readonly #dependencies: ReaderJumpHistoryBridgeDependencies;
  readonly #reader: NativeReaderRuntime;
  readonly #patches = new Map<ReaderViewRuntime, ReaderViewPatch>();
  readonly #ownedRequests = new WeakMap<object, OwnedScope>();
  // Unidentified continuations remain ambiguous until their invocation settles, even across
  // a patch replacement. All actual evidence belongs to the patch that installed its wrapper.
  readonly #executions = new WeakMap<ReaderViewRuntime, ViewExecution>();
  readonly #labelPromises = new WeakMap<object, PromiseLike<unknown>>();
  readonly #scopes = new Set<OwnedScope>();
  readonly #findRequests = new WeakMap<object, OwnedScope>();
  #disposed = false;

  constructor(dependencies: ReaderJumpHistoryBridgeDependencies) {
    this.#dependencies = dependencies;
    // The capability handle retains the native Reader's identity.
    this.#reader = dependencies.reader as NativeReaderRuntime;
  }

  sync(): void {
    if (this.#disposed) return;
    const views = readerPresentationViews(this.#reader);
    for (const view of this.#patches.keys()) {
      if (!views.includes(view)) this.#restore(view);
    }
    for (const view of views) this.#patch(view);
  }

  /** Runs an owned adapter and waits only for the native/managed children it actually starts. */
  runOwned<T>(
    view: ReaderViewHandle,
    attempt: NavigationAttempt,
    perform: (navigation: ReaderOwnedNavigation) => T,
    finish: (
      value: Awaited<T>,
      completion: ReaderOwnedCompletion,
    ) => NavigationOutcome | Promise<NavigationOutcome>,
  ): Promise<NavigationOutcome> {
    const scope = this.#createScope(view, attempt.policy, attempt.isCurrent);
    return this.#runScoped(scope, this.#createNavigation(scope, attempt), perform, finish);
  }

  /** Runs a native host callback without a Main owner or any history capture/recording. */
  runDetached<T>(
    view: ReaderViewHandle,
    isCurrent: () => boolean,
    perform: (navigation: ReaderNativeNavigation) => T,
    finish: (
      value: Awaited<T>,
      completion: ReaderOwnedCompletion,
    ) => NavigationOutcome | Promise<NavigationOutcome>,
  ): Promise<NavigationOutcome> {
    const scope = this.#createScope(view, { kind: 'ignore' }, isCurrent);
    return this.#runScoped(scope, this.#createNavigation(scope), perform, finish);
  }

  /** Cheap no-history scope for ignored motion or a host with no exact Main navigation port. */
  runIgnoredMotion<T>(
    view: ReaderViewHandle,
    ownership: NavigationAttempt | (() => boolean),
    perform: (navigation: ReaderNativeNavigation) => T,
  ): NavigationOutcome {
    const attempt = typeof ownership === 'function' ? null : ownership;
    const scope = this.#createScope(
      view,
      attempt?.policy ?? { kind: 'ignore' },
      typeof ownership === 'function' ? ownership : ownership.isCurrent,
      false,
    );
    const navigation = attempt
      ? this.#createNavigation(scope, attempt)
      : this.#createNavigation(scope);
    try {
      if (!this.#scopeIsCurrent(scope)) return { kind: 'stale' };
      this.#withOwner(scope, () => perform(navigation), true);
      return this.#scopeIsCurrent(scope) ? { kind: 'unchanged' } : { kind: 'stale' };
    } catch (error) {
      return { kind: 'failed', error };
    } finally {
      this.#endWork(scope, 'closed');
    }
  }

  /** Releases captured window ownership without dereferencing a possibly destroyed native view. */
  releaseWindow(window: Window): void {
    for (const scope of this.#scopes) {
      if (scope.window === window) this.#endWork(scope, 'disposed');
    }
    for (const [view, patch] of this.#patches) {
      if (patch.window === window) this.#restore(view);
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const scope of this.#scopes) this.#endWork(scope, 'disposed');
    for (const view of this.#patches.keys()) this.#restore(view);
  }

  #execution(view: ReaderViewRuntime): ViewExecution {
    let execution = this.#executions.get(view);
    if (!execution) {
      execution = { pendingInvocations: 0 };
      this.#executions.set(view, execution);
    }
    return execution;
  }

  #createScope(
    viewHandle: ReaderViewHandle,
    policy: HistoryDecision,
    isCurrent: () => boolean,
    waitForChildren = true,
  ): OwnedScope {
    // Resolve the opaque handle only at this native ownership boundary.
    const view = viewHandle as ReaderViewRuntime;
    let window: Window | undefined;
    let phase: 'open' | 'disposed' = 'open';
    try {
      window = view._iframeWindow;
    } catch {
      phase = 'disposed';
    }
    const origin =
      phase === 'open' && waitForChildren
        ? this.#dependencies.host.captureViewPosition(this.#reader, view)
        : null;
    const scope: OwnedScope = {
      execution: this.#execution(view),
      policy,
      isCurrent,
      view,
      window,
      source:
        phase === 'open' && waitForChildren && policy.kind === 'record'
          ? this.#capture(view, origin ?? undefined)
          : null,
      origin,
      hardDestination: null,
      pending: new Set(),
      abort: waitForChildren ? Promise.withResolvers<void>() : null,
      phase,
      producerCount: 0,
      hardPointCount: 0,
      ambiguous: false,
      error: undefined,
    };
    if (phase === 'open') this.#scopes.add(scope);
    return scope;
  }

  #createNavigation(scope: OwnedScope): ReaderNativeNavigation;
  #createNavigation(scope: OwnedScope, attempt: NavigationAttempt): ReaderOwnedNavigation;
  #createNavigation(
    scope: OwnedScope,
    attempt?: NavigationAttempt,
  ): ReaderNativeNavigation | ReaderOwnedNavigation {
    const navigation = Object.freeze<ReaderNativeNavigation>({
      policy: scope.policy,
      isCurrent: () => this.#scopeCanWait(scope) && this.#scopeIsCurrent(scope),
      capture: () => this.#capture(scope.view),
      bindRequest: (location) => this.#bindRequest(scope, location),
      navigate: (location, options) => {
        if (scope.phase !== 'open') {
          this.#bindRequest(scope, location);
          return undefined;
        }
        return this.#navigate(scope, location, options);
      },
      runNative: (perform) => {
        if (scope.phase !== 'open') throw new Error('Reader navigation scope is closed');
        return this.#withOwner(scope, perform);
      },
      waitForSearch: () => this.#waitForSearch(scope),
      waitForView: () => this.#waitForNativeScroll(scope),
      hasMoved: () => {
        const origin = scope.origin;
        if (!origin || !this.#scopeIsCurrent(scope)) return null;
        return this.#dependencies.host.hasViewMoved(this.#reader, scope.view, origin);
      },
    });
    return attempt
      ? (Object.freeze({ ...navigation, attempt }) as ReaderOwnedNavigation)
      : navigation;
  }

  async #runScoped<T, N extends ReaderNativeNavigation>(
    scope: OwnedScope,
    navigation: N,
    perform: (navigation: N) => T,
    finish: (
      value: Awaited<T>,
      completion: ReaderOwnedCompletion,
    ) => NavigationOutcome | Promise<NavigationOutcome>,
  ): Promise<NavigationOutcome> {
    try {
      if (!this.#scopeIsCurrent(scope)) return { kind: 'stale' };
      const returned = this.#withOwner(scope, () => perform(navigation), true);
      const value = isPromiseLike(returned)
        ? await this.#abortable(scope, Promise.resolve(returned) as Promise<Awaited<T>>)
        : (returned as Awaited<T>);
      if (value === ABORTED || !(await this.#drain(scope))) return { kind: 'stale' };

      this.#endWork(scope, 'finishing');
      if (!this.#scopeIsCurrent(scope) || scope.ambiguous) return { kind: 'stale' };
      if (scope.error !== undefined) return { kind: 'failed', error: scope.error };
      const outcome = await this.#abortable(
        scope,
        Promise.resolve(
          finish(value as Awaited<T>, {
            source: scope.source,
            hardDestination: scope.hardDestination,
            producerCount: scope.producerCount,
            hardPointCount: scope.hardPointCount,
            current: true,
            ambiguous: false,
            error: scope.error,
          }),
        ),
      );
      return outcome !== ABORTED && this.#scopeIsCurrent(scope) ? outcome : { kind: 'stale' };
    } catch (error) {
      if (scope.phase === 'open') this.#resolveSearch(scope, { kind: 'failed', error });
      return { kind: 'failed', error };
    } finally {
      this.#endWork(scope, 'closed');
    }
  }

  #abortable<T>(scope: OwnedScope, promise: Promise<T>): Promise<T | typeof ABORTED> {
    return scope.abort
      ? Promise.race([promise, scope.abort.promise.then((): typeof ABORTED => ABORTED)])
      : promise;
  }

  #scopeIsCurrent(scope: OwnedScope): boolean {
    return !this.#disposed && scope.phase !== 'disposed' && safelyCurrent(scope.isCurrent);
  }

  #scopeCanWait(scope: OwnedScope): boolean {
    return scope.phase === 'open' || scope.phase === 'finishing';
  }

  #endWork(scope: OwnedScope, phase: Exclude<ScopePhase, 'open'>): void {
    if (scope.phase === 'disposed') return;
    scope.phase = phase;
    if (scope.search?.kind === 'pending') this.#resolveSearch(scope, { kind: 'stale' });
    this.#cleanupScope(scope);
    const patch = this.#patches.get(scope.view);
    if (patch?.search?.scope === scope) patch.search = undefined;
    if (phase === 'finishing') return;
    this.#scopes.delete(scope);
    if (phase === 'disposed') scope.abort?.resolve(undefined);
  }

  #waitForSearch(scope: OwnedScope): Promise<NavigationOutcome> {
    const search = scope.search;
    if (!search) return Promise.resolve({ kind: scope.phase === 'open' ? 'unavailable' : 'stale' });
    if (search.kind === 'settled') return Promise.resolve(search.outcome);
    const patch = this.#patches.get(scope.view);
    if (
      !patch?.findReady ||
      !safelyCurrent(
        () =>
          scope.view._findController === patch.findController &&
          typeof scope.window?.requestAnimationFrame === 'function',
      )
    )
      return Promise.resolve({ kind: 'unavailable' });
    if (!search.waiter) {
      search.waiter = Promise.withResolvers<NavigationOutcome>();
      this.#watchSearchCurrent(scope);
    }
    return search.waiter.promise;
  }

  #watchSearchCurrent(scope: OwnedScope): void {
    void this.#nextFrame(scope).then((current) => {
      if (scope.search?.kind === 'settled') return;
      if (!current) {
        this.#resolveSearch(
          scope,
          this.#scopeIsCurrent(scope) ? { kind: 'unavailable' } : { kind: 'stale' },
        );
        return;
      }
      this.#watchSearchCurrent(scope);
    });
  }

  #capture(view: ReaderViewRuntime, origin?: ReaderJumpPosition | null): ReaderJumpLocation | null {
    try {
      const location = this.#dependencies.host.captureReader(this.#reader, undefined, view, origin);
      if (!location || location.position) return location;
      return this.#captureBaseline(view, this.#patches.get(view));
    } catch {
      return null;
    }
  }

  #captureBaseline(view: ReaderViewRuntime, patch?: ReaderViewPatch): ReaderJumpLocation | null {
    try {
      const baseline = patch?.baseline ?? view._history?._currentLocation;
      return baseline == null
        ? null
        : this.#dependencies.host.captureHardLocation(this.#reader, view, baseline);
    } catch {
      return null;
    }
  }

  #bindRequest(scope: OwnedScope, location: object): void {
    if (!this.#disposed && scope.phase !== 'disposed')
      this.#ownedRequests.set(nativeIdentity(location) ?? location, scope);
  }

  #navigate(scope: OwnedScope, location: object, options?: object): unknown {
    const reader = this.#reader;
    const internal = reader._internalReader;
    if (!internal?.navigate) return undefined;
    this.#bindRequest(scope, location);
    const result = Reflect.apply(
      internal.navigate,
      internal,
      options ? [location, options] : [location],
    );
    if (isPromiseLike(result)) this.#track(scope, result);
    return result;
  }

  #withOwner<T>(scope: OwnedScope, perform: () => T, command = false): T {
    const execution = scope.execution;
    return withFrame(
      execution,
      'owners',
      { native: scope, command: command ? scope : execution.owners?.command },
      perform,
    );
  }

  #resolveSearch(scope: OwnedScope, outcome: NavigationOutcome): void {
    const search = scope.search;
    if (search?.kind === 'settled') return;
    scope.search = { kind: 'settled', outcome };
    search?.waiter?.resolve(outcome);
  }

  #cleanupScope(scope: OwnedScope): void {
    const cleanups = scope.cleanups;
    scope.cleanups = undefined;
    if (!cleanups) return;
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        this.#debugSafely('reader callback cleanup failed');
      }
    }
  }

  #track(
    scope: OwnedScope | null,
    promise: PromiseLike<unknown>,
    onFulfilled?: (value: unknown) => void,
    onRejected?: (error: unknown) => void,
  ): void {
    const observed = Promise.resolve(promise).then(
      (value) => {
        try {
          onFulfilled?.(value);
        } catch (error) {
          if (scope) scope.error ??= error;
        }
      },
      (error: unknown) => {
        if (scope) scope.error ??= error;
        try {
          onRejected?.(error);
        } catch (callbackError) {
          if (scope) scope.error ??= callbackError;
        }
      },
    );
    if (scope) {
      const pending = observed.then(() => {
        scope.pending.delete(pending);
      });
      scope.pending.add(pending);
    }
  }

  #trackInvocation(execution: ViewExecution, scope: OwnedScope | null, result: unknown): void {
    if (!isPromiseLike(result)) return;
    execution.pendingInvocations += 1;
    const settle = () => {
      execution.pendingInvocations -= 1;
    };
    this.#track(scope, result, settle, settle);
  }

  async #drain(scope: OwnedScope): Promise<boolean> {
    while (scope.pending.size) {
      if ((await this.#abortable(scope, Promise.all(scope.pending))) === ABORTED) return false;
      if (!this.#scopeIsCurrent(scope)) return false;
    }
    return this.#scopeIsCurrent(scope);
  }

  /**
   * Temporarily tags the SDK's single label await with its immutable invocation.
   * Restores the native promise immediately; preserves receiver, arguments, and returned promise.
   */
  #withLabelContinuation(
    patch: ReaderViewPatch,
    invocation: NavigationInvocation,
    originalMethod: NativeMethod,
    receiver: object,
    args: unknown[],
  ): unknown {
    const { view, window, execution } = patch;
    const request = args[0];
    if (
      !isObject(request) ||
      (typeof Reflect.get(request, 'pageLabel') !== 'string' &&
        typeof Reflect.get(request, 'pageNumber') !== 'string')
    )
      return Reflect.apply(originalMethod, receiver, args);
    const descriptor = Object.getOwnPropertyDescriptor(view, '_pageLabelsPromise');
    const original = view._pageLabelsPromise;
    const target = this.#reader._iframeWindow;
    if (!descriptor?.writable || !isPromiseLike(original) || !target || !window)
      return Reflect.apply(originalMethod, receiver, args);
    const origin = nativeIdentity(original);
    const promise = (origin && this.#labelPromises.get(origin)) ?? original;
    let tagged: object;
    try {
      tagged = cloneIntoWithFunctions(
        {
          then: (fulfilled: (value: unknown) => unknown, rejected: (error: unknown) => unknown) =>
            promise.then((value) => {
              try {
                window.queueMicrotask(() => {
                  // Retired label continuations must still identify themselves as retired, so
                  // their native callbacks cannot enter a replacement patch as fresh work.
                  execution.labelContinuation = invocation;
                  window.queueMicrotask(() => {
                    if (execution.labelContinuation === invocation)
                      execution.labelContinuation = undefined;
                  });
                });
              } catch (error) {
                this.#debugSafely(`reader label continuation observation failed: ${String(error)}`);
              }
              return fulfilled(value);
            }, rejected),
        },
        target,
      );
      const identity = nativeIdentity(tagged);
      if (identity) this.#labelPromises.set(identity, promise);
      view._pageLabelsPromise = tagged;
    } catch (error) {
      this.#debugSafely(`reader label continuation patch failed: ${String(error)}`);
      return Reflect.apply(originalMethod, receiver, args);
    }
    try {
      return Reflect.apply(originalMethod, receiver, args);
    } finally {
      if (nativeIdentity(view._pageLabelsPromise) === nativeIdentity(tagged))
        view._pageLabelsPromise = original;
    }
  }

  #startProducer(patch: ReaderViewPatch): ProducerTicket {
    const { execution } = patch;
    const owner = execution.invocation ?? execution.owners?.native ?? execution.labelContinuation;
    const scope = !owner ? null : 'scope' in owner ? owner.scope : owner;
    const source = owner
      ? owner.source
      : execution.pendingInvocations
        ? null
        : this.#captureBaseline(patch.view, patch);
    if (scope) scope.producerCount += 1;
    return { scope, patch, source, destination: null, state: 'waiting' };
  }

  #nativeOwner(execution: ViewExecution): OwnedScope | null {
    if (execution.owners) return execution.owners.native;
    return execution.invocation
      ? execution.invocation.scope
      : (execution.labelContinuation?.scope ?? null);
  }

  #producerIsCurrent(patch: ReaderViewPatch): boolean {
    return (
      !this.#disposed && this.#patches.get(patch.view) === patch && this.#isPatchCurrent(patch)
    );
  }

  #observeProducer(ticket: ProducerTicket, result: unknown): void {
    if (!isPromiseLike(result)) {
      this.#finishProducer(ticket);
      return;
    }
    // Zotero's producer ends with save(). Its native Promise reaction must run between the
    // emission's publish/clear microtasks; Promise.resolve adoption loses that boundary.
    const observer = result.then(
      () => {
        const { patch } = ticket;
        if (ticket.state === 'waiting' && patch.emission) {
          const { location } = patch.emission;
          patch.emission = undefined;
          this.#recordHardPoint(ticket, location);
        }
        this.#finishProducer(ticket);
      },
      (error: unknown) => {
        if (ticket.scope) ticket.scope.error ??= error;
        this.#finishProducer(ticket);
      },
    );
    this.#track(ticket.scope, observer);
  }

  #finishProducer(ticket: ProducerTicket): void {
    if (ticket.state === 'settled') return;
    ticket.state = 'settled';

    // Owned roots, including closed ones, never degrade into native receipts.
    if (ticket.scope) return;
    try {
      const { patch, source, destination } = ticket;
      if (
        !source ||
        !destination ||
        !this.#producerIsCurrent(patch) ||
        !this.#nativeEligible(patch.view)
      )
        return;
      this.#dependencies.navigation()?.observeNativeHard({
        source,
        destination,
        isCurrent: () => this.#producerIsCurrent(patch) && this.#nativeEligible(patch.view),
      });
    } catch (error) {
      this.#debugSafely(`reader native observation failed: ${String(error)}`);
    }
  }

  #save(
    patch: ReaderViewPatch,
    history: ReaderPdfHistoryRuntime,
    location: unknown,
    transient: boolean,
  ): void {
    if (
      this.#patches.get(patch.view) !== patch ||
      nativeIdentity(history) !== nativeIdentity(patch.view._history)
    )
      return;
    patch.baseline = location;
    if (transient) return;
    const active = patch.producer;
    if (active) {
      this.#recordHardPoint(active, location);
      return;
    }
    const { window } = patch;
    if (!window || typeof window.queueMicrotask !== 'function') return;
    const emission = { location };
    window.queueMicrotask(() => {
      try {
        if (
          this.#patches.get(patch.view) !== patch ||
          patch.view._iframeWindow !== window ||
          patch.view._history !== patch.history
        )
          return;
        patch.emission = emission;
        window.queueMicrotask(() => {
          if (patch.emission === emission) patch.emission = undefined;
        });
      } catch (error) {
        patch.emission = undefined;
        this.#debugSafely(`reader history emission failed: ${String(error)}`);
      }
    });
  }

  #recordHardPoint(ticket: ProducerTicket, location: unknown): void {
    const { patch, scope } = ticket;
    if (ticket.state !== 'waiting' || !this.#producerIsCurrent(patch)) return;
    ticket.state = 'saved';
    if (scope) {
      scope.hardPointCount += 1;
      if (scope.policy.kind !== 'record' || scope.policy.evidence !== 'native-hard') return;
      scope.hardDestination = null;
      scope.ambiguous = false;
      if (scope.phase !== 'open' || !this.#scopeIsCurrent(scope)) return;
    }
    if (!scope && !ticket.source) return;
    try {
      const destination = this.#dependencies.host.captureHardLocation(
        this.#reader,
        patch.view,
        location,
      );
      if (scope) scope.hardDestination = destination;
      else ticket.destination = destination;
    } catch (error) {
      if (scope) scope.error ??= error;
      this.#debugSafely(`reader hard-point capture failed: ${String(error)}`);
    }
  }

  #nativeEligible(view: ReaderViewRuntime): boolean {
    try {
      return readerTabIsActive(this.#reader) && readerViewIsLive(this.#reader, view);
    } catch {
      return false;
    }
  }

  #patch(view: ReaderViewRuntime): void {
    const existing = this.#patches.get(view);
    if (existing && this.#isPatchCurrent(existing)) return;
    if (existing) this.#restore(view);

    const window = view._iframeWindow;
    const patch: ReaderViewPatch = {
      view,
      execution: this.#execution(view),
      window,
      history: view._history,
      findController: view._findController,
      linkService: (window as PdfWindow | undefined)?.PDFViewerApplication?.pdfLinkService,
      methods: [],
      findReady: false,
    };
    const { history, findController, execution } = patch;
    if (history) {
      try {
        patch.baseline = history._currentLocation;
      } catch {
        // An unreadable snapshot is not history evidence.
      }
      this.#patchMethod(history, 'save', patch, (original, receiver, args) => {
        const result = Reflect.apply(original, receiver, args);
        try {
          this.#save(patch, receiver as ReaderPdfHistoryRuntime, args[0], args[1] === true);
        } catch (error) {
          this.#debugSafely(`reader history observation failed: ${String(error)}`);
        }
        return result;
      });
    }
    this.#patchMethod(view, '_pushHistoryPoint', patch, (original, receiver, args) => {
      const ticket = this.#startProducer(patch);
      let result: unknown;
      try {
        result = withFrame(patch, 'producer', ticket, () =>
          Reflect.apply(original, receiver, args),
        );
      } catch (error) {
        this.#finishProducer(ticket);
        throw error;
      }
      this.#observeProducer(ticket, result);
      return result;
    });
    this.#patchMethod(view, 'navigate', patch, (original, receiver, args) => {
      const request = nativeIdentity(args[0]);
      const scope =
        (request && this.#ownedRequests.get(request)) ?? execution.owners?.native ?? null;
      const invocation: NavigationInvocation = {
        patch,
        scope,
        source: scope ? scope.source : this.#capture(view),
      };
      const result = withFrame(execution, 'invocation', invocation, () => {
        const navigate = () =>
          this.#withLabelContinuation(patch, invocation, original, receiver, args);
        return scope ? this.#withOwner(scope, navigate) : navigate();
      });
      this.#trackInvocation(execution, scope, result);
      return result;
    });
    this.#patchLinkService(patch);
    if (findController) this.#patchFindController(findController, patch);
    this.#patches.set(view, patch);
  }

  #patchLinkService(patch: ReaderViewPatch): void {
    const { linkService: service, execution } = patch;
    if (!service) return;
    for (const method of ['goToDestination', 'navigateTo'] as const) {
      this.#patchMethod(service, method, patch, (original, receiver, args) => {
        const scope = this.#nativeOwner(execution);
        if (patch.link && patch.link.scope === scope) patch.link.navigationStarted = true;
        const result = Reflect.apply(original, receiver, args);
        if (scope) this.#trackLinkScroll(scope, result);
        return result;
      });
    }
    // Completion comes from the nested destination promise or exact view frame.
    this.#patchMethod(service, 'setHash', patch, (original, receiver, args) => {
      const scope = this.#nativeOwner(execution);
      if (!scope) return Reflect.apply(original, receiver, args);
      const frame: ChildFrame = { scope, navigationStarted: false };
      const result = withFrame(patch, 'link', frame, () => Reflect.apply(original, receiver, args));
      this.#trackLinkScroll(scope, result, frame);
      return result;
    });
  }

  #trackLinkScroll(scope: OwnedScope, result: unknown, frame?: ChildFrame): void {
    const settle = (): void => {
      if (!frame?.navigationStarted) this.#track(scope, this.#waitForNativeScroll(scope));
    };
    if (isPromiseLike(result)) this.#track(scope, result, settle);
    else settle();
  }

  #retireSearch(patch: ReaderViewPatch, nextState: object | null): void {
    const previous = patch.search;
    if (!previous || previous.state === nextState) return;
    patch.search = undefined;
    previous.scope.ambiguous = true;
    this.#resolveSearch(previous.scope, { kind: 'stale' });
  }

  async #settleSearch(scope: OwnedScope): Promise<void> {
    if (scope.search?.kind === 'settled') return;
    if (!this.#scopeIsCurrent(scope)) {
      this.#resolveSearch(scope, { kind: 'stale' });
      return;
    }
    if (!(await this.#waitForNativeScroll(scope))) {
      this.#resolveSearch(
        scope,
        this.#scopeIsCurrent(scope) ? { kind: 'unavailable' } : { kind: 'stale' },
      );
      return;
    }
    const destination = scope.policy.kind === 'record' ? this.#capture(scope.view) : null;
    const sourcePosition = scope.source?.position;
    const destinationPosition = destination?.position;
    if (
      sourcePosition &&
      destinationPosition &&
      sourcePosition.pageIndex === destinationPosition.pageIndex &&
      sourcePosition.top === destinationPosition.top &&
      sourcePosition.left === destinationPosition.left
    ) {
      this.#resolveSearch(scope, { kind: 'unchanged' });
      return;
    }
    if (scope.policy.kind === 'record' && !destinationPosition) {
      this.#resolveSearch(scope, { kind: 'unavailable' });
      return;
    }
    this.#resolveSearch(scope, {
      kind: 'completed',
      evidence: 'settled-change',
      ...(destination ? { destination } : {}),
    });
  }

  #nextFrame(scope: OwnedScope): Promise<boolean> {
    const { view, window } = scope;
    if (!window || !this.#scopeCanWait(scope)) return Promise.resolve(false);
    const frame = Promise.withResolvers<boolean>();
    const cleanups = (scope.cleanups ??= new Set());
    const finish = (ready: boolean): void => {
      if (!cleanups.delete(cancel)) return;
      try {
        frame.resolve(
          ready &&
            this.#scopeCanWait(scope) &&
            view._iframeWindow === window &&
            this.#scopeIsCurrent(scope),
        );
      } catch {
        frame.resolve(false);
      }
    };
    const cancel = (): void => finish(false);
    cleanups.add(cancel);
    try {
      if (view._iframeWindow !== window) finish(false);
      else window.requestAnimationFrame(() => finish(true));
    } catch {
      finish(false);
    }
    return frame.promise;
  }

  async #waitForNativeScroll(scope: OwnedScope): Promise<boolean> {
    if (!this.#scopeCanWait(scope) || !scope.window) return false;
    try {
      if (!(await this.#nextFrame(scope))) return false;
      while (scope.view._scrolling === true) {
        if (!this.#scopeIsCurrent(scope) || !(await this.#nextFrame(scope))) return false;
      }
      return this.#scopeIsCurrent(scope);
    } catch {
      return false;
    }
  }

  #patchFindController(controller: ReaderFindControllerRuntime, patch: ReaderViewPatch): void {
    const { execution } = patch;
    const find = this.#patchMethod(controller, 'find', patch, (original, receiver, args) => {
      const scope = execution.owners?.command;
      const state = nativeIdentity(args[0]);
      this.#retireSearch(patch, state);
      if (scope && state) {
        scope.search ??= { kind: 'pending' };
        this.#findRequests.set(state, scope);
        patch.search = { state, scope };
      } else if (scope) {
        this.#resolveSearch(scope, { kind: 'unavailable' });
      }
      return Reflect.apply(original, receiver, args);
    });
    const match = this.#patchMethod(
      controller,
      '_updateMatch',
      patch,
      (original, receiver, args) => {
        const state = nativeIdentity((receiver as ReaderFindControllerRuntime)._state);
        const scope = (state && this.#findRequests.get(state)) ?? null;
        const previous = patch.match;
        const frame: ChildFrame = {
          scope,
          navigationStarted: previous?.scope === scope && previous.navigationStarted,
        };
        try {
          const result = withFrame(patch, 'match', frame, () =>
            Reflect.apply(original, receiver, args),
          );
          if (scope && !frame.navigationStarted) this.#resolveSearch(scope, { kind: 'unchanged' });
          return result;
        } catch (error) {
          if (scope) this.#resolveSearch(scope, { kind: 'failed', error });
          throw error;
        } finally {
          if (previous?.scope === scope && frame.navigationStarted)
            previous.navigationStarted = true;
        }
      },
    );
    const navigate = this.#patchMethod(
      controller,
      '_onNavigate',
      patch,
      (original, receiver, args) => {
        const frame = patch.match;
        if (!frame?.scope) return Reflect.apply(original, receiver, args);
        const scope = frame.scope;
        frame.navigationStarted = true;
        let result: unknown;
        try {
          result = this.#withOwner(scope, () => Reflect.apply(original, receiver, args));
        } catch (error) {
          this.#resolveSearch(scope, { kind: 'failed', error });
          throw error;
        }
        if (isPromiseLike(result)) {
          this.#track(
            scope,
            result,
            () => void this.#settleSearch(scope),
            (error) => this.#resolveSearch(scope, { kind: 'failed', error }),
          );
        } else {
          void this.#settleSearch(scope);
        }
        return result;
      },
    );
    patch.findReady = find && match && navigate;
  }

  #patchMethod(
    target: object,
    key: string,
    patch: ReaderViewPatch,
    observe: (original: NativeMethod, receiver: object, args: unknown[]) => unknown,
  ): boolean {
    const current = Reflect.get(target, key);
    if (typeof current !== 'function') return false;
    const original = current as NativeMethod;
    const hadOwnProperty = Object.prototype.hasOwnProperty.call(target, key);
    const bridge = this;
    const { view, execution } = patch;
    const wrapper = function (this: object, ...args: unknown[]): unknown {
      if (bridge.#disposed) return Reflect.apply(original, this, args);
      const invocation =
        execution.invocation ?? (!execution.owners ? execution.labelContinuation : undefined);
      if (
        bridge.#patches.get(view) === patch &&
        !execution.unobserved &&
        (!invocation || invocation.patch === patch)
      )
        return observe(original, this, args);

      // A retained native callback still delegates, but neither it nor the replacement
      // wrappers it calls can produce evidence in the replacement patch.
      const result = withFrame(execution, 'unobserved', true, () =>
        Reflect.apply(original, this, args),
      );
      bridge.#trackInvocation(execution, null, result);
      return result;
    };
    try {
      if (Reflect.set(target, key, wrapper) && Reflect.get(target, key) === wrapper) {
        patch.methods.push({ target, key, original, wrapper, hadOwnProperty });
        return true;
      }
    } catch (error) {
      this.#debugSafely(`reader ${key} patch failed: ${String(error)}`);
    }
    return false;
  }

  #isPatchCurrent(patch: ReaderViewPatch): boolean {
    const { view, window, history, findController, linkService, methods } = patch;
    try {
      if (
        window !== view._iframeWindow ||
        history !== view._history ||
        findController !== view._findController ||
        linkService !== (window as PdfWindow | undefined)?.PDFViewerApplication?.pdfLinkService ||
        !methods.length ||
        (findController && !patch.findReady) ||
        !methods.every(({ target, key, wrapper }) => Reflect.get(target, key) === wrapper)
      )
        return false;

      const missing = (target: object, key: string): boolean =>
        typeof Reflect.get(target, key) === 'function' &&
        !methods.some((method) => method.target === target && method.key === key);
      return (
        (!history || !missing(history, 'save')) &&
        !missing(view, '_pushHistoryPoint') &&
        !missing(view, 'navigate') &&
        (!linkService ||
          (!missing(linkService, 'goToDestination') &&
            !missing(linkService, 'navigateTo') &&
            !missing(linkService, 'setHash')))
      );
    } catch {
      return false;
    }
  }

  #restore(view: ReaderViewRuntime): void {
    const patch = this.#patches.get(view);
    if (!patch) return;
    this.#patches.delete(view);
    this.#retireSearch(patch, null);
    for (const scope of this.#scopes) {
      if (scope.view === view) this.#endWork(scope, 'disposed');
    }
    for (const { target, key, original, wrapper, hadOwnProperty } of patch.methods) {
      try {
        if (Reflect.get(target, key) !== wrapper) continue;
        if (hadOwnProperty) Reflect.set(target, key, original);
        else Reflect.deleteProperty(target, key);
      } catch {
        this.#debugSafely(`reader ${key} cleanup failed`);
      }
    }
  }

  #debugSafely(message: string): void {
    try {
      this.#dependencies.debug(message);
    } catch {
      // Diagnostics cannot interfere with Zotero's native navigation or history producer.
    }
  }
}
