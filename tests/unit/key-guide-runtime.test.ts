// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTION_LABELS } from '../../src/input/action-labels';
import { compileBindings } from '../../src/input/bindings';
import { keyString } from '../../src/input/keys';
import { InputRuntime, type InputTimerHost } from '../../src/input/runtime';
import { PrefixGuideRuntime, type PrefixGuideView } from '../../src/ui/key-guide-runtime';
import { mountKeyGuideReactView } from '../../src/ui/react/surfaces/key-guide';
import type { KeyGuideReactModel } from '../../src/ui/key-guide-react-model';
import type { NativeReactViewOptions } from '../../src/platform/native-ui-contracts';

vi.mock('../../src/platform/native-ui', () => ({
  mountNativeReactView(options: NativeReactViewOptions<KeyGuideReactModel, never>) {
    return { ...mountKeyGuideReactView(options.root, options.model), ready: Promise.resolve() };
  },
}));

beforeEach(() => {
  document.body.replaceChildren();
});

function token(key: string) {
  const result = keyString({ key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false });
  if (!result) throw new Error(`Expected a token for ${key}`);
  return result;
}

const x = token('x');
const fixture = { 'main-normal:xx': 'nextTab' } as const;

function guideHarness(deliverCanceled = false) {
  const pending = new Map<number, () => void>();
  const delays: number[] = [];
  const run = (timer: number) => {
    const callback = pending.get(timer);
    if (!callback) return;
    pending.delete(timer);
    callback();
  };
  const timers: InputTimerHost = {
    setTimeout(callback, delayMs) {
      const timer = delays.push(delayMs);
      pending.set(timer, callback);
      return timer;
    },
    clearTimeout(timer) {
      if (!deliverCanceled && timer !== undefined) pending.delete(timer);
    },
  };
  const mounted = document.body.children;
  const theme = { add: vi.fn(() => vi.fn()) };
  const input = new InputRuntime(timers);
  const guide = new PrefixGuideRuntime(timers);
  const bindings = compileBindings(fixture);
  let view: PrefixGuideView = {
    input,
    mode: 'main-normal',
    bindings,
    enabled: true,
    language: 'en',
    delayMs: 200,
    fontSizePx: 15,
    document,
    theme,
  };
  const current = () => view;
  const update = (patch: Partial<PrefixGuideView>) => {
    view = { ...view, ...patch };
  };
  return { run, timers, delays, mounted, input, guide, bindings, current, update, theme };
}

function firstLabel(mounted: HTMLCollection): string | undefined {
  return (
    mounted.item(0)?.querySelector('.neo-key-guide-entries > div > span:last-child')?.textContent ??
    undefined
  );
}

describe('PrefixGuideRuntime', () => {
  it('delays the initial guide and updates a visible guide immediately', () => {
    const h = guideHarness();
    h.input.advance('main-normal', h.bindings, x, true);
    h.guide.refresh(h.current);
    expect(h.delays).toEqual([200]);
    expect(h.mounted).toHaveLength(0);
    h.run(1);
    expect(h.mounted).toHaveLength(1);
    expect(firstLabel(h.mounted)).toBe(ACTION_LABELS.nextTab.en);

    const extended = compileBindings({ ...fixture, 'main-normal:xy': 'previousTab' });
    h.update({ bindings: extended, fontSizePx: 18 });
    h.guide.refresh(h.current);
    expect(h.mounted).toHaveLength(1);
    expect(h.delays).toEqual([200]);
    expect(h.mounted[0].querySelector<HTMLElement>('.neo-key-guide')?.style.fontSize).toBe('18px');
    expect(h.mounted[0].querySelector('.neo-key-guide-entries')?.children).toHaveLength(2);
    h.guide.clear();
    expect(h.mounted).toHaveLength(0);
    expect(h.theme.add.mock.results[0]?.value).toHaveBeenCalledOnce();
  });

  it('shows Reader-owned leader groups without borrowing Main candidates', () => {
    const h = guideHarness();
    const bindings = compileBindings({
      'reader-normal:<Space>ff': 'findAllItems',
      'main-normal:<Space>xx': 'nextTab',
    });
    h.input.advance('reader-normal', bindings, token(' '), true);
    h.update({ mode: 'reader-normal', bindings });
    h.guide.refresh(h.current);
    h.run(1);
    expect(h.mounted).toHaveLength(1);
    expect(h.mounted[0].querySelector('.neo-key-guide-title')?.textContent).toBe('SPC');
    expect(h.mounted[0].querySelector('.neo-key-guide-entries')?.children).toHaveLength(1);
    expect(firstLabel(h.mounted)).toBe('+ Find');
    h.guide.dispose();
  });

  it('rejects stale prefix, input owner and mode even when the same prefix remains', () => {
    const h = guideHarness();
    h.input.advance('main-normal', h.bindings, x, true);
    h.guide.refresh(h.current);
    h.input.reset();
    h.run(1);
    expect(h.mounted).toHaveLength(0);

    h.input.advance('main-normal', h.bindings, x, true);
    h.guide.refresh(h.current);
    h.update({
      mode: 'reader-normal',
      bindings: compileBindings({ 'reader-normal:xx': 'switchTab' }),
    });
    h.run(2);
    expect(h.mounted).toHaveLength(0);

    h.update({ mode: 'main-normal', bindings: h.bindings });
    h.guide.refresh(h.current);
    const other = new InputRuntime(h.timers);
    other.advance('main-normal', h.bindings, x, true);
    h.update({ input: other });
    h.run(3);
    expect(h.mounted).toHaveLength(0);
    h.guide.dispose();
  });

  it('does not move a queued hint into a replacement document', () => {
    const h = guideHarness(true);
    h.input.advance('main-normal', h.bindings, x, true);
    h.guide.refresh(h.current);
    const replacement = document.implementation.createHTMLDocument();
    h.update({ document: replacement });
    h.run(1);
    expect(replacement.body.childElementCount).toBe(0);
    expect(h.theme.add).not.toHaveBeenCalled();
    h.update({ document });
    h.guide.refresh(h.current);
    h.run(2);
    expect(firstLabel(h.mounted)).toBe(ACTION_LABELS.nextTab.en);
    h.guide.dispose();
  });

  it('uses the live binding and enabled state at show time, then hides on disable and disposal', () => {
    const h = guideHarness();
    h.input.advance('main-normal', h.bindings, x, true);
    h.guide.refresh(h.current);
    h.update({ bindings: compileBindings({ 'main-normal:xy': 'previousTab' }) });
    h.run(1);
    expect(firstLabel(h.mounted)).toBe(ACTION_LABELS.previousTab.en);
    h.guide.clear();

    h.guide.refresh(h.current);
    h.update({ enabled: false });
    h.run(2);
    expect(h.mounted).toHaveLength(0);
    h.guide.refresh(h.current);
    expect(h.mounted).toHaveLength(0);
    h.update({ enabled: true, bindings: h.bindings });
    h.guide.refresh(h.current);
    h.guide.dispose();
    h.run(3);
    expect(h.mounted).toHaveLength(0);
  });

  it('cancels an earlier show when the same prefix is refreshed or cleared', () => {
    const h = guideHarness(true);
    h.input.advance('main-normal', h.bindings, x, true);
    h.guide.refresh(h.current);
    h.guide.refresh(h.current);
    h.run(1);
    expect(h.mounted).toHaveLength(0);
    h.run(2);
    expect(h.mounted).toHaveLength(1);
    h.guide.clear();

    h.guide.refresh(h.current);
    h.guide.clear();
    h.run(3);
    expect(h.mounted).toHaveLength(0);

    h.guide.refresh(h.current);
    h.guide.dispose();
    h.run(4);
    expect(h.mounted).toHaveLength(0);
  });

  it('does not show an obsolete guide after same-prefix bindings are removed', () => {
    const h = guideHarness();
    h.input.advance('main-normal', h.bindings, x, true);
    h.guide.refresh(h.current);
    h.update({ bindings: compileBindings({ 'main-normal:y': 'nextTab' }) });
    h.run(1);
    expect(h.mounted).toHaveLength(0);
    h.guide.dispose();
  });
});
