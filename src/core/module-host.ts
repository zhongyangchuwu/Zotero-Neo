import { CleanupFailure, CleanupScope, type Cleanup } from './cleanup';
import { reportDiagnosticError, type Logger } from './logging';
import { ACTIONS_BY_CONTEXT, type ActionId } from './actions';
import type { BindingContext } from './binding-types';
import type { BuiltinModuleId } from './module-catalog';

/** A module owns this child lifetime, never the containing window or another module. */
export interface ModuleScope {
  isCurrent(): boolean;
  add(cleanup: Cleanup): Cleanup;
  /** A local matcher owns this entire context and checks the scope at dispatch. */
  claimContext(context: BindingContext): void;
  /** Contributes an existing command/context pair and returns its payload-typed invocation. */
  bind<Request>(
    context: BindingContext,
    action: ActionId,
    run: (request: Request) => void,
  ): (request: Request) => boolean;
  /** One checked invoker for a whole family sharing a payload and lifetime. */
  bindGroup<Action extends ActionId, Args extends unknown[]>(
    groups: readonly [BindingContext, readonly Action[]][],
    run: (action: Action, ...args: Args) => void,
  ): (action: Action, ...args: Args) => boolean;
}

type ActionOwners = Map<BindingContext, Map<ActionId, BuiltinModuleId>>;

class ModuleLifetime implements ModuleScope {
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
    context: BindingContext,
    action: ActionId,
    run: (request: Request) => void,
  ): (request: Request) => boolean {
    this.#claim(context, action);
    return (request) => {
      if (!this.isCurrent()) return false;
      run(request);
      return true;
    };
  }

  bindGroup<Action extends ActionId, Args extends unknown[]>(
    groups: readonly [BindingContext, readonly Action[]][],
    run: (action: Action, ...args: Args) => void,
  ): (action: Action, ...args: Args) => boolean {
    for (const [context, actions] of groups)
      for (const action of actions) this.#claim(context, action);
    return (action, ...args) => {
      if (!this.isCurrent()) return false;
      run(action, ...args);
      return true;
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
  readonly #modules = new Map<BuiltinModuleId, ModuleLifetime>();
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

  activate<Api>(id: BuiltinModuleId, activate: (scope: ModuleScope) => Api): Api {
    if (this.#disposed || this.#modules.has(id))
      throw new Error(`Cannot attach module ${id} to a retired or occupied host`);
    const scope = new ModuleLifetime(id, this.#logger, () => this.isCurrent(), this.#actions);
    this.#modules.set(id, scope);
    try {
      return activate(scope);
    } catch (error) {
      try {
        this.release(id);
      } catch {
        // Each failed release is already diagnosed; retain the original activation error.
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
    if (!scope) return;
    this.#modules.delete(id);
    // Normal shutdown has already cleared the registry. Only partial rollback
    // needs to revoke individual entries, before cleanup can re-enter the host.
    for (const actions of this.#actions.values())
      for (const [action, owner] of actions) if (owner === id) actions.delete(action);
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
