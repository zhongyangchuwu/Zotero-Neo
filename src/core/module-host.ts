import { CleanupFailure, CleanupScope, type Cleanup } from './cleanup';
import { reportDiagnosticError, type Logger } from './logging';
import type { BuiltinModuleId } from './module-catalog';

/** Features get their own lifetime, never the registry or another module. */
export type ModuleScope = Pick<ModuleLifetime, 'isCurrent' | 'add' | 'guard' | 'latest'>;

class ModuleLifetime {
  ready = false;
  readonly #cleanup = new CleanupScope();
  readonly #failure = new CleanupFailure();
  readonly #logger: Logger;
  readonly #ownerIsCurrent: () => boolean;

  constructor(
    readonly id: BuiltinModuleId,
    logger: Logger,
    ownerIsCurrent: () => boolean,
  ) {
    this.#logger = logger;
    this.#ownerIsCurrent = ownerIsCurrent;
  }

  // Reading the owner can itself run native cleanup, including a same-ID replacement.
  readonly isCurrent = (): boolean =>
    !this.#cleanup.disposed && this.#ownerIsCurrent() && !this.#cleanup.disposed;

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

  /** Only the catalog names actions. A factory publishes all its guarded effects at once. */
  guard<Args extends unknown[]>(run: (...args: Args) => void) {
    if (!this.isCurrent()) throw new Error(`Module is not attached: ${this.id}`);
    return (...args: Args) => {
      if (!this.ready || !this.isCurrent()) return false;
      run(...args);
      return true;
    };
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

/** One reservation per module; no per-instance command registry. */
export class ModuleHost {
  // A failed factory has no live resources. Startup skips it; an explicit new attach can retry.
  readonly #modules = new Map<BuiltinModuleId, ModuleLifetime | null>();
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
    return !this.#disposed && this.#ownerIsCurrent() && !this.#disposed;
  }

  status(id: BuiltinModuleId) {
    const entry = this.#modules.get(id);
    if (entry === undefined) return;
    return entry === null ? 'failed' : entry.ready ? 'enabled' : 'pending';
  }

  activate<Api>(id: BuiltinModuleId, activate: (scope: ModuleScope) => Api): Api {
    if (this.#disposed || this.#modules.get(id))
      throw new Error(`Cannot attach module ${id} to a retired or occupied host`);
    const scope = new ModuleLifetime(id, this.#logger, () => this.isCurrent());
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
          scope.dispose();
        } catch {
          // Release failures are diagnosed individually. Preserve the activation error.
        }
      }
      throw error;
    }
  }

  /** Base lifecycle retirement when an owning host dependency disappears. */
  release(id: BuiltinModuleId): void {
    const scope = this.#modules.get(id);
    this.#modules.delete(id);
    scope?.dispose();
  }

  /** Retires every callback before any module cleanup can re-enter another contribution. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    const failure = new CleanupFailure();
    for (const id of this.#modules.keys()) failure.run(() => this.release(id));
    failure.rethrow();
  }
}
