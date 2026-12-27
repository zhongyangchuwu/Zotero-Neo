import { expect, it, vi } from 'vitest';
import { createCapabilityRegistry } from '../../src/core/ecosystem-capabilities';

const slot = {
  id: 'examples.search',
  version: 1,
  providerId: 'examples@local',
  instanceId: 'one',
  api: {},
};

it('keeps versions independent, rejects duplicate owners, and ignores a stale disposer', () => {
  const registry = createCapabilityRegistry(vi.fn());
  const observed: string[] = [];
  const stop = registry.onCapabilityChange(slot.id, ({ kind, capability }) => {
    const current = registry.getCapability(slot.id, capability.version);
    observed.push(`${kind}:${capability.version}:${current?.instanceId ?? '-'}`);
  });
  const first = registry.registerCapability(slot);
  expect(() => registry.registerCapability({ ...slot, instanceId: 'two' })).toThrow('already');
  const second = registry.registerCapability({ ...slot, version: 2 });
  first();
  registry.registerCapability({ ...slot, instanceId: 'two' });
  first();
  expect(registry.getCapability(slot.id, 1)?.instanceId).toBe('two');
  stop();
  second();
  registry.retire();
  expect(observed).toEqual(['ready:1:one', 'ready:2:one', 'retired:1:-', 'ready:1:two']);
  expect(registry.getCapability(slot.id, 1)).toBeUndefined();
});

it('does not announce stale readiness when an observer synchronously retires the host', () => {
  const errors: unknown[] = [];
  const registry = createCapabilityRegistry((error) => errors.push(error));
  const received: string[] = [];
  const failure = new Error('third-party observer failed');
  registry.registerCapability({ ...slot, version: 2 });
  registry.onCapabilityChange(slot.id, ({ kind }) => {
    if (kind === 'ready') registry.retire();
    else throw failure;
  });
  registry.onCapabilityChange(slot.id, ({ kind, capability }) => {
    received.push(`${kind}:${capability.version}`);
  });
  const release = registry.registerCapability(slot);
  release();
  registry.retire();
  expect(received).toEqual(['retired:2', 'retired:1']);
  expect(errors).toEqual([failure, failure]);
  expect(() => registry.registerCapability(slot)).toThrow('inactive');
});
