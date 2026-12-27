import type { KeyToken } from '../core/binding-types';
import { CleanupFailure, CleanupScope } from '../core/cleanup';
import type {
  EcosystemCommandContext,
  EcosystemCommandDefinition,
  EcosystemCommands,
  EcosystemOwnedBindings,
} from '../core/ecosystem-commands';
import { reportDiagnosticError, type Logger } from '../core/logging';
import type { PreferenceStore } from '../core/preference-store';
import {
  BINDINGS_PREFERENCE_KEY,
  COMMAND_BINDINGS_PREFERENCE_KEY,
  DEFAULT_LEADER,
  LEADER_PREFERENCE_KEY,
} from '../core/preferences';
import { configuredLeader } from '../input/binding-preferences';
import { defaultBindingsForLeader, expandLeader } from '../input/bindings';
import { compositionOwnsKey } from '../input/composition';
import { parseBindingSequence, tokenPrefix } from '../input/key-sequence';
import { keyString } from '../input/keys';
import { isDeadObject, listenToNativeEvent, nativeObjectIdentity } from './cross-compartment';
import { asElement, nativeCommandWidgetOwnsKey } from './dom';

const COMMAND_ID = /^[a-zA-Z][\w-]*(?:\.[\w-]+)+$/;
const RESERVED_KEY = /(?:^|\+)(?:escape|tab|backspace)$/;
const CHORD_TIMEOUT_MS = 1200;
const INACTIVE = () => {};

type BindingSource = () => EcosystemOwnedBindings | null;
interface Shortcut {
  readonly tokens: readonly KeyToken[];
  readonly sequence: string;
}

interface Registration {
  readonly definition: EcosystemCommandDefinition;
  readonly surfaces: ReadonlySet<string>;
  shortcut: Shortcut | null;
  overridden: boolean;
}

interface Candidate {
  readonly registration: Registration;
  readonly shortcut: Shortcut;
}

interface Surface {
  readonly owner: Window;
  readonly document: Document;
  readonly leases: Set<{ readonly bindings?: BindingSource }>;
  readonly release: () => void;
  pending?: {
    readonly tokens: readonly KeyToken[];
    readonly count: number;
    timer: number;
  };
}

function ownerKey(window: Window): Window {
  return typeof Components !== 'undefined' && typeof Components.utils?.waiveXrays === 'function'
    ? nativeObjectIdentity(window)
    : window;
}

function liveOwner(window: Window): boolean {
  return !isDeadObject(window) && !window.closed;
}

function builtinConflict(candidate: Candidate, native: EcosystemOwnedBindings): boolean {
  const { shortcut, registration } = candidate;
  const { tokens } = shortcut;
  if (native.mode !== 'reader-select' && /^[1-9]$/.test(tokens[0]!)) return true;
  const isBases = registration.definition.id === 'bases.open';
  let node = native.bindings.node(native.mode, []);
  for (const key of tokens) {
    if (node?.action) return true;
    node = node?.children?.[key];
    if (!node) {
      // The installed opener inherits an existing user's removal of its default.
      // A separate explicit ecosystem override can opt back in.
      return (
        isBases &&
        !registration.overridden &&
        defaultBindingsForLeader(native.bindings.leader).bindings[
          `${native.mode}:${shortcut.sequence}`
        ] === 'openZoteroBases'
      );
    }
  }
  if (node?.children) return true;
  // Bases may claim the same shortcut as its compatibility action, never a different action.
  return !!node?.action && !(node.action === 'openZoteroBases' && isBases);
}

function readOverrides(raw: string): Readonly<Record<string, unknown>> {
  if (!raw) return {};
  try {
    const values: unknown = JSON.parse(raw);
    if (values && typeof values === 'object' && !Array.isArray(values))
      return values as Record<string, unknown>;
  } catch {
    // An invalid preference must not disable unrelated defaults.
  }
  return {};
}

/** Owns leases and routes opt-in events; never installs a keyboard listener. */
export function createEcosystemCommands(
  preferences?: PreferenceStore,
  logger?: Logger,
  dispatchTabHistory?: (owner: Window, surface: string, event: KeyboardEvent) => boolean,
): EcosystemCommands {
  const registrations: Registration[] = [];
  const byId = new Map<string, Registration[]>();
  const surfaces = new Map<Window, Map<string, Surface>>();
  const listeners = new Set<() => void>();
  let disposed = false;
  let revision = 0;
  let overrides = readOverrides(preferences?.get(COMMAND_BINDINGS_PREFERENCE_KEY, '') ?? '');
  let leader = preferences ? configuredLeader(preferences) : DEFAULT_LEADER;

  function report(message: string, error: unknown): void {
    if (logger) reportDiagnosticError(logger, message, error);
  }

  function clearPending(surface: Surface): void {
    const pending = surface.pending;
    if (!pending) return;
    surface.pending = undefined;
    if (!isDeadObject(surface.owner)) surface.owner.clearTimeout(pending.timer);
  }

  function notify(): void {
    revision++;
    for (const ownerSurfaces of surfaces.values())
      for (const surface of ownerSurfaces.values()) clearPending(surface);
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try {
        listener();
      } catch (error) {
        report('Command handover listener failed', error);
      }
    }
  }

  function setShortcut(registration: Registration): void {
    const { id, defaultBinding } = registration.definition;
    const override = Object.hasOwn(overrides, id) ? overrides[id] : undefined;
    registration.overridden = typeof override === 'string' || override === null;
    const sequence = typeof override === 'string' || override === null ? override : defaultBinding;
    const shortcut = sequence ? parseBindingSequence(expandLeader(sequence, leader)) : null;
    registration.shortcut = shortcut?.tokens.some((key) => RESERVED_KEY.test(key))
      ? null
      : shortcut;
  }

  const unobserve = preferences
    ? [BINDINGS_PREFERENCE_KEY, COMMAND_BINDINGS_PREFERENCE_KEY, LEADER_PREFERENCE_KEY].map((key) =>
        preferences.observe(key, () => {
          if (key !== BINDINGS_PREFERENCE_KEY) {
            overrides = readOverrides(preferences.get(COMMAND_BINDINGS_PREFERENCE_KEY, ''));
            leader = configuredLeader(preferences);
            for (const registration of registrations) setShortcut(registration);
          }
          notify();
        }),
      )
    : [];

  function active(id: string): Registration | undefined {
    return byId.get(id)?.at(-1);
  }

  function available(registration: Registration, context: EcosystemCommandContext): boolean {
    if (
      disposed ||
      !registration.surfaces.has(context.surface) ||
      active(registration.definition.id) !== registration ||
      !liveOwner(context.window)
    )
      return false;
    const { definition } = registration;
    try {
      if (definition.isAvailable && !definition.isAvailable(context)) return false;
    } catch (error) {
      report(`Command ${definition.id} availability failed`, error);
      return false;
    }
    return !disposed && liveOwner(context.window) && active(definition.id) === registration;
  }

  function invoke(registration: Registration, context: EcosystemCommandContext): void {
    const { definition } = registration;
    try {
      const result = definition.run(context);
      if (result)
        void Promise.resolve(result).catch((error: unknown) =>
          report(`Command ${definition.id} failed`, error),
        );
    } catch (error) {
      report(`Command ${definition.id} failed`, error);
    }
  }

  function source(surface: Surface): BindingSource | undefined {
    for (const lease of surface.leases) if (lease.bindings) return lease.bindings;
  }

  function candidates(
    context: EcosystemCommandContext,
    native?: EcosystemOwnedBindings,
    root?: KeyToken,
  ): Candidate[] {
    if (!registrations.length) return [];
    const current = revision;
    const result: Candidate[] = [];
    for (const overridden of [true, false]) {
      for (let index = registrations.length - 1; index >= 0; index--) {
        const registration = registrations[index];
        if (!registration || registration.overridden !== overridden) continue;
        const { shortcut, definition } = registration;
        if (
          !shortcut ||
          (root && root !== shortcut.tokens[0]) ||
          active(definition.id) !== registration ||
          !registration.surfaces.has(context.surface)
        )
          continue;
        if (
          result.some(
            ({ shortcut: winner }) =>
              tokenPrefix(winner.tokens, shortcut.tokens) ||
              tokenPrefix(shortcut.tokens, winner.tokens),
          )
        )
          continue;
        const candidate = { registration, shortcut };
        if (native && builtinConflict(candidate, native)) continue;
        const eligible = available(registration, context);
        if (revision !== current) return [];
        if (eligible) result.push(candidate);
      }
    }
    return result;
  }

  function attach(surfaceName: string, owner: Window, bindings?: BindingSource): () => void {
    if (disposed || !liveOwner(owner)) return INACTIVE;
    const key = ownerKey(owner);
    const document = owner.document;
    let owned = surfaces.get(key);
    let surface = owned?.get(surfaceName);
    if (surface && surface.document !== document) {
      surface.release();
      if (disposed || !liveOwner(owner)) return INACTIVE;
      owned = surfaces.get(key);
      surface = owned?.get(surfaceName);
    }
    if (!owned) {
      owned = new Map<string, Surface>();
      surfaces.set(key, owned);
    }
    const remaining = owned;
    const lease = { bindings };
    if (!surface) {
      const cleanup = new CleanupScope();
      const reset = () => clearPending(created);
      const release = () => {
        if (remaining.get(surfaceName) !== created) return;
        remaining.delete(surfaceName);
        if (!remaining.size) surfaces.delete(key);
        try {
          reset();
        } finally {
          cleanup.dispose();
          if (!disposed) notify();
        }
      };
      const created: Surface = { owner, document, leases: new Set([lease]), release };
      surface = created;
      remaining.set(surfaceName, surface);
      try {
        listenToNativeEvent(cleanup, owner, 'unload', release, { once: true });
        listenToNativeEvent(cleanup, owner, 'focusin', reset);
        listenToNativeEvent(cleanup, owner, 'blur', reset);
      } catch (error) {
        release();
        throw error;
      }
    } else {
      surface.leases.add(lease);
    }
    notify();
    const attached = surface;
    return () => {
      if (remaining.get(surfaceName) !== attached || !attached.leases.delete(lease)) return;
      if (!attached.leases.size) attached.release();
      else notify();
    };
  }

  function claimed(surfaceName: string, attached: Surface, commandId: string): boolean {
    if (!liveOwner(attached.owner) || attached.owner.document !== attached.document) return false;
    const bindingSource = source(attached);
    const native = bindingSource?.();
    if (native === null) return false;
    const context = { window: attached.owner, surface: surfaceName, count: 0 };
    return candidates(context, native).some(
      ({ registration }) => registration.definition.id === commandId,
    );
  }

  return {
    registerCommand(definition) {
      if (disposed) return INACTIVE;
      const { id, title, run, defaultBinding } = definition;
      const surfaces = new Set(definition.surfaces);
      if (
        !COMMAND_ID.test(id) ||
        !title.trim() ||
        !surfaces.size ||
        definition.surfaces.some((surface) => !surface.trim() || surface.trim() !== surface) ||
        typeof run !== 'function'
      )
        throw new Error('Command requires a namespaced id, title, surfaces and run');
      if (
        defaultBinding !== undefined &&
        !parseBindingSequence(expandLeader(defaultBinding, DEFAULT_LEADER))?.sequence
      )
        throw new Error(`Invalid default shortcut: ${defaultBinding}`);
      const registration: Registration = {
        definition: { ...definition },
        surfaces,
        shortcut: null,
        overridden: false,
      };
      setShortcut(registration);
      const stack = byId.get(id) ?? [];
      byId.set(id, stack);
      stack.push(registration);
      registrations.push(registration);
      notify();
      return () => {
        const index = stack.indexOf(registration);
        if (disposed || index === -1) return;
        stack.splice(index, 1);
        registrations.splice(registrations.indexOf(registration), 1);
        if (!stack.length) byId.delete(id);
        notify();
      };
    },
    isBindingClaimed(commandId, owner) {
      if (!active(commandId)?.shortcut) return false;
      if (owner) {
        if (!liveOwner(owner)) return false;
        for (const [name, attached] of surfaces.get(ownerKey(owner)) ?? [])
          if (claimed(name, attached, commandId)) return true;
        return false;
      }
      for (const owned of surfaces.values())
        for (const [name, attached] of owned) if (claimed(name, attached, commandId)) return true;
      return false;
    },
    onHandoverChange(listener) {
      if (disposed) return INACTIVE;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    attachCommandSurface(surface, owner) {
      return attach(surface, owner);
    },
    attachOwnedSurface: attach,
    resetSurface({ window, surface }) {
      if (!liveOwner(window)) return;
      const attached = surfaces.get(ownerKey(window))?.get(surface);
      if (attached) clearPending(attached);
    },
    dispatchKey(event, { window, surface }, count = 0) {
      if (!registrations.length || !liveOwner(window)) return false;
      const owned = surfaces.get(ownerKey(window));
      const attached = owned?.get(surface);
      if (!attached || attached.document !== window.document) return false;
      if (
        event.defaultPrevented ||
        compositionOwnsKey(event, false) ||
        event.getModifierState?.('AltGraph') ||
        nativeCommandWidgetOwnsKey(asElement(event.target)) ||
        nativeCommandWidgetOwnsKey(window.document.activeElement)
      ) {
        clearPending(attached);
        return false;
      }
      const key = keyString(event);
      if (!key) return false;
      const pending = attached.pending;
      clearPending(attached);
      if (RESERVED_KEY.test(key)) return false;
      const native = source(attached)?.();
      if (native === null) return false;
      const nativePrefix = native?.prefix;
      const prefix = nativePrefix?.length ? nativePrefix : pending?.tokens;
      let context = { window, surface, count: pending?.count ?? count };
      let tokens = prefix ? [...prefix, key] : [key];
      let match = candidates(context, native, tokens[0]).find(({ shortcut }) =>
        tokenPrefix(tokens, shortcut.tokens),
      );
      if (!match && prefix) {
        // The current builtin chord gets first refusal before a retry at the root.
        if (nativePrefix?.length && native?.bindings.node(native.mode, tokens)) return false;
        tokens = [key];
        context = { window, surface, count: 0 };
        match = candidates(context, native, key).find(({ shortcut }) =>
          tokenPrefix(tokens, shortcut.tokens),
        );
      }
      if (!liveOwner(window) || owned?.get(surface) !== attached) return false;
      if (!match) return !native && !!dispatchTabHistory?.(window, surface, event);
      if (tokens.length === match.shortcut.tokens.length) {
        event.preventDefault();
        event.stopPropagation();
        invoke(match.registration, context);
        return true;
      }
      // A shared prefix remains with the builtin matcher; its buffer is the authority.
      if (native?.bindings.node(native.mode, tokens)?.children) return false;
      const next = { tokens, count: context.count, timer: 0 };
      next.timer = window.setTimeout(() => {
        if (attached.pending === next) attached.pending = undefined;
      }, CHORD_TIMEOUT_MS);
      attached.pending = next;
      event.preventDefault();
      event.stopPropagation();
      return true;
    },
    paletteCommands(context) {
      if (!liveOwner(context.window)) return [];
      const owner = ownerKey(context.window);
      const attached = surfaces.get(owner)?.get(context.surface);
      const current = revision;
      const native =
        attached && attached.document === context.window.document ? source(attached)?.() : null;
      const bound = attached && native !== null ? candidates(context, native) : [];
      if (revision !== current) return [];
      const rows = [];
      for (const stack of byId.values()) {
        const registration = stack.at(-1)!;
        const eligible = available(registration, context);
        if (revision !== current) return [];
        if (!eligible) continue;
        const { id, title } = registration.definition;
        rows.push({
          id,
          title,
          binding:
            bound.find((candidate) => candidate.registration === registration)?.shortcut.sequence ??
            null,
          run: () => {
            if (attached && surfaces.get(owner)?.get(context.surface) !== attached) return false;
            if (!available(registration, context)) return false;
            invoke(registration, context);
            return true;
          },
        });
      }
      return rows;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      registrations.length = 0;
      byId.clear();
      const failure = new CleanupFailure();
      for (const owned of surfaces.values())
        for (const surface of owned.values()) failure.run(surface.release);
      for (const release of unobserve) failure.run(release);
      notify();
      listeners.clear();
      failure.rethrow();
    },
  };
}
