import type { Cleanup } from './cleanup';

export const NEO_HOST_CHANGED = 'zotero-neo-host-changed';

export interface Capability<Api extends object = object> {
  readonly id: string;
  readonly version: number;
  readonly providerId: string;
  readonly instanceId: string;
  readonly api: Api;
}

export interface CapabilityChange {
  readonly kind: 'ready' | 'retired';
  readonly capability: Capability;
}

type Listener = (event: CapabilityChange) => void;

export interface CapabilityRegistry {
  registerCapability<Api extends object>(capability: Capability<Api>): Cleanup;
  getCapability(id: string, version: number): Capability | undefined;
  onCapabilityChange(id: string, listener: Listener): Cleanup;
}

/** One registry per host generation. Notification only follows a committed state change. */
export function createCapabilityRegistry(report: (error: unknown) => void): CapabilityRegistry & {
  retire(): void;
} {
  const capabilities = new Map<string, Map<number, Capability>>();
  const listeners = new Map<string, Set<Listener>>();
  const pending: CapabilityChange[] = [];
  let active = true;
  let notifying = false;

  function getCapability(id: string, version: number): Capability | undefined {
    return capabilities.get(id)?.get(version);
  }

  function dispatch(event?: CapabilityChange): void {
    if (event) pending.push(event);
    if (notifying) return;
    notifying = true;
    try {
      for (const change of pending) {
        const { kind, capability } = change;
        const subscribed = listeners.get(capability.id);
        if (!subscribed) continue;
        for (const listener of [...subscribed]) {
          // A previous observer can retire a provider or the whole host synchronously.
          if (kind === 'ready' && getCapability(capability.id, capability.version) !== capability)
            break;
          if (!subscribed.has(listener)) continue;
          try {
            listener(change);
          } catch (error) {
            report(error);
          }
        }
      }
    } finally {
      pending.length = 0;
      notifying = false;
      if (!active) listeners.clear();
    }
  }

  return {
    getCapability,
    registerCapability(definition) {
      if (!active) throw new Error('The Zotero Neo host is inactive.');
      const { id, version, providerId, instanceId, api } = definition;
      if (
        typeof id !== 'string' ||
        !/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u.test(id) ||
        !Number.isSafeInteger(version) ||
        version < 1 ||
        typeof providerId !== 'string' ||
        !providerId.trim() ||
        typeof instanceId !== 'string' ||
        !instanceId.trim() ||
        !api ||
        typeof api !== 'object'
      )
        throw new Error('Invalid capability definition.');
      let versions = capabilities.get(id);
      if (!versions) capabilities.set(id, (versions = new Map()));
      if (versions.has(version)) throw new Error(`Capability already registered: ${id}@${version}`);
      const capability: Capability = Object.freeze({ id, version, providerId, instanceId, api });
      versions.set(version, capability);
      dispatch({ kind: 'ready', capability });
      return () => {
        if (getCapability(id, version) !== capability) return;
        versions.delete(version);
        if (!versions.size) capabilities.delete(id);
        dispatch({ kind: 'retired', capability });
      };
    },
    onCapabilityChange(id, listener) {
      if (!active) throw new Error('The Zotero Neo host is inactive.');
      let subscribers = listeners.get(id);
      if (!subscribers) listeners.set(id, (subscribers = new Set()));
      // A subscription owns its own disposer even if a caller subscribes the same listener twice.
      const subscription: Listener = (event) => listener(event);
      subscribers.add(subscription);
      return () => {
        subscribers.delete(subscription);
        if (!subscribers.size && listeners.get(id) === subscribers) listeners.delete(id);
      };
    },
    retire() {
      if (!active) return;
      active = false;
      const retired = [...capabilities.values()];
      capabilities.clear();
      // Queue the whole batch so no callback sees another provider still registered.
      for (const versions of retired)
        for (const capability of versions.values()) pending.push({ kind: 'retired', capability });
      dispatch();
    },
  };
}
