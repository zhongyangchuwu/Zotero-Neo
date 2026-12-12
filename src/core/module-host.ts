import { CleanupFailure, CleanupScope, type Cleanup } from './cleanup';
import { reportDiagnosticError, type Logger } from './logging';
import { ACTIONS_BY_CONTEXT, type ActionId } from './actions';
import type { BindingContext } from './binding-types';
import type { BuiltinModuleId } from './module-catalog';

/** Features get their own lifetime, never the registry or another module. */
export type ModuleScope = Pick<
  ModuleLifetime,
  'isCurrent' | 'add' | 'claimContext' | 'bind' | 'bindGroup' | 'latest'
>;

type ActionOwners = Map<BindingContext, Map<ActionId, BuiltinModuleId>>;

class ModuleLifetime {
  ready = false;
  readonly #cleanup = new CleanupScope();
  readonly #failure = new CleanupFailure();
  readonly #logger: Logger;
  readonly #ownerIsCurrent: () => boolean;
  readonly #actions: ActionOwners;

  constructor(
    readonly id: BuiltinModuleId,
    logger: Logger,
    ownerIsCurrent: () => boolean,
    actions: ActionOwners,
  ) {
    this.#logger = logger;
    this.#ownerIsCurrent = ownerIsCurrent;
    this.#actions = actions;
  }

  isCurrent(): boolean {
    return !this.#cleanup.disposed && this.#ownerIsCurrent();
  }

  /** Releases late acquisitions immediately and makes every returned disposer one-shot. */
  add(cleanup: Cleanup): Cleanup {
    let pending = true;
    const release = (): void => {
      if (!pending) return;
      pending = false;
      try {
        cleanup();
      } catch (error) {
        this.#failure.record(error);
        reportDiagnosticError(this.#logger, `Module ${this.id} cleanup failed`, error);
        throw error;
      }
    };
    this.#cleanup.add(release);
    return release;
  }

  #claim(context: BindingContext, action: ActionId): void {
    if (!this.isCurrent()) throw new Error(`Module is not attached: ${this.id}`);
    let actions = this.#actions.get(context);
    if (!actions) {
      actions = new Map();
      this.#actions.set(context, actions);
    }
    if (actions.has(action)) throw new Error(`Action already contributed: ${context}:${action}`);
    actions.set(action, this.id);
  }

  claimContext(context: BindingContext): void {
    for (const action of ACTIONS_BY_CONTEXT[context]) this.#claim(context, action);
  }

  bind<Request>(
    context: BindingContext | readonly BindingContext[],
    action: ActionId,
    run: (request: Request) => void,
  ): (request: Request) => boolean {
    if (typeof context === 'string') this.#claim(context, action);
    else for (const mode of context) this.#claim(mode, action);
    return this.#checked(run);
  }

  #checked<Args extends unknown[]>(run: (...args: Args) => void) {
    return (...args: Args) => {
      if (!this.ready || !this.isCurrent()) return false;
      run(...args);
      return true;
    };
  }

  bindGroup<Action extends ActionId, Args extends unknown[]>(
    groups: readonly [BindingContext, readonly Action[]][],
    run: (action: Action, ...args: Args) => void,
  ): (action: Action, ...args: Args) => boolean {
    for (const [context, actions] of groups)
      for (const action of actions) this.#claim(context, action);
    return this.#checked(run);
  }

  /** Reserve before acquisition. Only a refusal (null) leaves the previous owner in place. */
  latest() {
    type Entry = { release?: Cleanup; closed?: true };
    let active: Entry | undefined;
    this.add(() => active?.release?.());
    return (start: (current: () => boolean, close: Cleanup) => Cleanup | null | void) => {
      if (!this.isCurrent()) return;
      const previous = active;
      const entry: Entry = {};
      active = entry;
      const current = () => this.isCurrent() && active === entry && !entry.closed;
      const close = () => {
        entry.closed = true;
        entry.release = undefined;
      };
      let release: Cleanup | null | void = null;
      try {
        release = start(current, close);
      } finally {
        if (release === null && active === entry && this.isCurrent()) active = previous;
        else {
          try {
            if (release && current()) entry.release = release;
            else if (release) release();
          } finally {
            previous?.release?.();
          }
        }
      }
    };
  }

  dispose(): void {
    this.#cleanup.dispose();
    this.#failure.rethrow();
  }
}

/**
 * One host lifetime for statically composed modules. Typed invokers retain payload ownership;
 * the host only enforces contribution identity and retirement, not business dispatch policy.
 */
export class ModuleHost {
  // A failed factory has no live resources. Startup skips it; an explicit new attach can retry.
  readonly #modules = new Map<BuiltinModuleId, ModuleLifetime | null>();
  readonly #actions: ActionOwners = new Map();
  readonly #logger: Logger;
  readonly #ownerIsCurrent: () => boolean;
  #disposed = false;

  constructor(logger: Logger, ownerIsCurrent: () => boolean) {
    this.#logger = logger;
    this.#ownerIsCurrent = ownerIsCurrent;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  isCurrent(): boolean {
    return !this.#disposed && this.#ownerIsCurrent();
  }

  status(id: BuiltinModuleId) {
    const entry = this.#modules.get(id);
    if (entry === undefined) return;
    return entry === null ? 'failed' : entry.ready ? 'enabled' : 'pending';
  }

  activate<Api>(id: BuiltinModuleId, activate: (scope: ModuleScope) => Api): Api {
    if (this.#disposed || this.#modules.get(id))
      throw new Error(`Cannot attach module ${id} to a retired or occupied host`);
    const scope = new ModuleLifetime(id, this.#logger, () => this.isCurrent(), this.#actions);
    this.#modules.set(id, scope);
    try {
      const api = activate(scope);
      if (!scope.isCurrent() || this.#modules.get(id) !== scope)
        throw new Error(`Module retired during activation: ${id}`);
      scope.ready = true;
      return api;
    } catch (error) {
      if (this.#modules.get(id) === scope) {
        this.#modules.set(id, null);
        try {
          this.#retire(scope);
        } catch {
          // Release failures are diagnosed individually. Preserve the activation error.
        }
      }
      throw error;
    }
  }

  actionOwner(context: BindingContext, action: ActionId): BuiltinModuleId | undefined {
    return this.#actions.get(context)?.get(action);
  }

  /** Base lifecycle retirement when an owning host dependency disappears. */
  release(id: BuiltinModuleId): void {
    const scope = this.#modules.get(id);
    this.#modules.delete(id);
    if (scope) this.#retire(scope);
  }

  #retire(scope: ModuleLifetime): void {
    // Normal shutdown has already cleared the registry. Only partial rollback
    // needs to revoke individual entries, before cleanup can re-enter the host.
    for (const actions of this.#actions.values())
      for (const [action, owner] of actions) if (owner === scope.id) actions.delete(action);
    scope.dispose();
  }

  /** Retires every callback before any module cleanup can re-enter another contribution. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#actions.clear();
    const failure = new CleanupFailure();
    for (const id of this.#modules.keys()) failure.run(() => this.release(id));
    failure.rethrow();
  }
}
