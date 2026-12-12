import type { ActionId } from './actions';
import { BindingSnapshot, type BindingContext } from './binding-types';
import type { Cleanup } from './cleanup';
import { reportDiagnosticError, type Logger } from './logging';
import {
  OPTIONAL_MODULE_DEFAULTS,
  OPTIONAL_MODULE_IDS,
  isOptionalModule,
  modulePreferenceKey,
  type BuiltinModuleDescriptor,
  type BuiltinModuleId,
  type ModuleActionContribution,
  type ModuleFlags,
  type ModuleHostKind,
} from './module-catalog';
import { ModuleHost } from './module-host';
import type { PreferenceReader } from './preferences';

interface ModuleRuntimePolicy {
  readonly descriptions: Readonly<Record<BuiltinModuleId, BuiltinModuleDescriptor>>;
  actionContribution(context: BindingContext, action: ActionId): ModuleActionContribution | null;
  actionsForBindingMode(context: BindingContext): readonly ActionId[];
}

type ActivationStatus = 'enabled' | 'failed' | 'pending';
type ModuleStatus = ActivationStatus | 'disabled';
interface ModuleInstanceState {
  readonly host: ModuleHostKind;
  readonly status: ModuleStatus;
}
interface ModuleSettingsState {
  readonly id: BuiltinModuleId;
  readonly applied: boolean;
  readonly requested: boolean;
  readonly pendingRestart: boolean;
  readonly status: ModuleStatus;
  readonly instances: readonly ModuleInstanceState[];
}
type ModuleScopeOptions = {
  readonly identity: object;
  readonly isCurrent: () => boolean;
} & (
  | { readonly kind: 'main' }
  | {
      readonly kind: 'reader';
      /** Owns Settings inspection and ordinary Main routing. */
      readonly mainOwner: () => object | null;
      /** Only a contribution explicitly admitted through its standalone Reader's opener. */
      readonly mainOpener: () => object | null;
    }
);

/** One immutable applied snapshot per Neo startup; preference edits only change requested flags. */
export class BuiltinModuleRuntime {
  readonly applied: ModuleFlags;
  readonly #preferences: PreferenceReader;
  readonly #policy: ModuleRuntimePolicy;
  readonly logger: Logger;
  readonly #scopes = new Set<BuiltinModuleScope<ModuleHostKind>>();
  readonly #listeners = new Set<() => void>();
  #notifying = false;
  #changed = false;
  #revision = 0;

  get revision(): number {
    return this.#revision;
  }

  constructor(
    preferences: PreferenceReader,
    logger: Logger,
    policy: ModuleRuntimePolicy,
    applied: ModuleFlags,
  ) {
    this.#preferences = preferences;
    this.#policy = policy;
    this.logger = logger;
    this.applied = applied;
  }

  requested(): ModuleFlags {
    return Object.fromEntries(
      OPTIONAL_MODULE_IDS.map((id) => [
        id,
        this.#preferences.get(modulePreferenceKey(id), OPTIONAL_MODULE_DEFAULTS[id]),
      ]),
    ) as ModuleFlags;
  }

  createScope<Kind extends ModuleHostKind>(
    options: ModuleScopeOptions & { readonly kind: Kind },
  ): BuiltinModuleScope<Kind> {
    const scope = new BuiltinModuleScope<Kind>(this, this.#policy, options);
    this.#scopes.add(scope);
    this.changed();
    return scope;
  }

  mainScope(identity: object | null): BuiltinModuleScope<ModuleHostKind> | null {
    if (!identity) return null;
    for (const scope of this.#scopes)
      if (scope.kind === 'main' && scope.identity === identity && scope.isCurrent()) return scope;
    return null;
  }

  remove(scope: BuiltinModuleScope<ModuleHostKind>): void {
    this.#scopes.delete(scope);
    this.changed();
  }

  subscribe(listener: () => void): Cleanup {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Notifies observers after current host availability changes. */
  changed(): void {
    this.#revision += 1;
    this.#changed = true;
    if (this.#notifying) return;
    this.#notifying = true;
    try {
      while (this.#changed) {
        this.#changed = false;
        for (const listener of [...this.#listeners]) {
          if (!this.#listeners.has(listener)) continue;
          try {
            listener();
          } catch (error) {
            reportDiagnosticError(this.logger, 'Module availability observer failed', error);
          }
        }
      }
    } finally {
      this.#notifying = false;
    }
  }

  inspect(owner: object): ModuleSettingsState[] {
    const requested = this.requested();
    const scopes = [...this.#scopes].filter(
      (scope) => scope.isCurrent() && scope.mainOwner() === owner,
    );
    return Object.values(this.#policy.descriptions).map(({ id, hosts }) => {
      const applied = isOptionalModule(id) ? this.applied[id] : true;
      const requestedFlag = isOptionalModule(id) ? requested[id] : true;
      const instances = scopes
        .filter((scope) => hosts.includes(scope.kind))
        .map((scope) => scope.state(id));
      const status: ModuleStatus = !applied
        ? 'disabled'
        : instances.some((entry) => entry.status === 'failed')
          ? 'failed'
          : instances.some((entry) => entry.status === 'enabled')
            ? 'enabled'
            : 'pending';
      return {
        id,
        applied,
        requested: requestedFlag,
        pendingRestart: applied !== requestedFlag,
        status,
        instances,
      };
    });
  }
}

const NO_BINDINGS = new BindingSnapshot([]);
type Receivers = {
  owner: BuiltinModuleScope<ModuleHostKind> | null;
  opener: BuiltinModuleScope<ModuleHostKind> | null;
};

/** Base-owned attachment state; modules still receive only their existing named ports. */
export class BuiltinModuleScope<Kind extends ModuleHostKind> {
  readonly host: ModuleHost;
  readonly #runtime: BuiltinModuleRuntime;
  readonly #policy: ModuleRuntimePolicy;
  readonly #options: ModuleScopeOptions;
  readonly #activations = new Map<BuiltinModuleId, ActivationStatus>();
  #bindingCache:
    | (Receivers & {
        source: BindingSnapshot;
        revision: number;
        filtered: BindingSnapshot;
      })
    | null = null;

  constructor(
    runtime: BuiltinModuleRuntime,
    policy: ModuleRuntimePolicy,
    options: ModuleScopeOptions & { readonly kind: Kind },
  ) {
    this.#runtime = runtime;
    this.#policy = policy;
    this.#options = options;
    this.host = new ModuleHost(runtime.logger, options.isCurrent);
  }

  get kind(): ModuleHostKind {
    return this.#options.kind;
  }

  get identity(): object {
    return this.#options.identity;
  }

  isCurrent(): boolean {
    return this.host.isCurrent();
  }
  mainOwner(): object | null {
    const options = this.#options;
    return options.kind === 'main' ? options.identity : options.mainOwner();
  }

  state(id: BuiltinModuleId): ModuleInstanceState {
    const status =
      isOptionalModule(id) && !this.#runtime.applied[id]
        ? 'disabled'
        : (this.#activations.get(id) ?? 'pending');
    return { host: this.kind, status };
  }

  enabled(id: BuiltinModuleId): boolean {
    return this.isCurrent() && this.#activations.get(id) === 'enabled';
  }

  /** A failed factory is isolated and never retried in this scope; ModuleHost rolls back acquisitions. */
  activate<Api>(id: BuiltinModuleId<Kind>, create: () => Api): Api | null {
    if (
      !this.isCurrent() ||
      this.#activations.has(id) ||
      (isOptionalModule(id) && !this.#runtime.applied[id])
    )
      return null;
    this.#activations.set(id, 'pending');
    let result: Api | null = null;
    try {
      result = create();
      if (this.isCurrent()) this.#activations.set(id, 'enabled');
      else {
        this.host.release(id);
        result = null;
      }
    } catch (error) {
      this.#activations.set(id, 'failed');
      result = null;
      try {
        this.host.release(id);
      } catch (cleanupError) {
        reportDiagnosticError(
          this.#runtime.logger,
          `Module ${id} activation cleanup failed`,
          cleanupError,
        );
      }
      reportDiagnosticError(
        this.#runtime.logger,
        `Module ${id} activation failed (${this.kind})`,
        error,
      );
    }
    this.#runtime.changed();
    return result;
  }

  available(context: BindingContext, action: ActionId): boolean {
    return this.isCurrent() && this.#available(context, action);
  }

  #available(context: BindingContext, action: ActionId, receivers?: Receivers): boolean {
    if (context === 'reader-select' && !this.enabled('reader-selection')) return false;
    if (context === 'main-select' && !this.enabled('worksets')) return false;
    const contribution = this.#policy.actionContribution(context, action);
    if (!contribution) return this.#policy.actionsForBindingMode(context).includes(action);
    const options = this.#options;
    let scope: BuiltinModuleScope<ModuleHostKind> | null = this;
    if (contribution.host !== options.kind) {
      if (options.kind !== 'reader') return false;
      if (receivers) scope = contribution.viaOpener ? receivers.opener : receivers.owner;
      else
        scope = this.#runtime.mainScope(
          contribution.viaOpener ? options.mainOpener() : options.mainOwner(),
        );
    }
    return (
      !!scope?.enabled(contribution.module) &&
      scope.host.actionOwner(context, action) === contribution.module
    );
  }

  /** Rebuilds only when bindings or actual host availability change, before input prefix matching. */
  filterBindings(bindings: BindingSnapshot): BindingSnapshot {
    if (!this.isCurrent()) return NO_BINDINGS;
    const options = this.#options;
    const revision = this.#runtime.revision;
    const cache = this.#bindingCache;
    // Resolve the only two possible receivers once, not once per saved shortcut.
    const owner = options.kind === 'reader' ? this.#runtime.mainScope(options.mainOwner()) : null;
    const opener = options.kind === 'reader' ? this.#runtime.mainScope(options.mainOpener()) : null;
    if (
      cache?.source === bindings &&
      cache.revision === revision &&
      cache.owner === owner &&
      cache.opener === opener
    )
      return cache.filtered;
    const receivers = { owner, opener };
    const entries = bindings.entries.filter(({ mode, action }) =>
      this.#available(mode, action, receivers),
    );
    const filtered =
      entries.length === bindings.entries.length ? bindings : new BindingSnapshot(entries);
    this.#bindingCache = { source: bindings, revision, filtered, owner, opener };
    return filtered;
  }

  dispose(): void {
    if (this.host.disposed) return;
    try {
      this.#bindingCache = null;
      this.host.dispose();
    } finally {
      this.#runtime.remove(this);
    }
  }
}
