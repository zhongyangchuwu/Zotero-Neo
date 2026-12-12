// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Tutor } from '../../src/main/tutor';
import { startTutorReader } from '../../src/toolkit/reader';

vi.mock('../../src/toolkit/reader', () => ({ startTutorReader: vi.fn() }));

function practice() {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  const win = frame.contentWindow!;
  const doc = win.document;
  doc.body.innerHTML =
    '<span id="scope"></span><div id="stage"></div><div id="notice"></div><button id="reset"></button><button id="exit"></button>';
  const command = (id: string) => doc.getElementById(id)!.dispatchEvent(new Event('command'));
  const close = vi.spyOn(win, 'close').mockImplementation(() => {
    win.dispatchEvent(new Event('unload'));
  });
  vi.spyOn(win, 'focus').mockImplementation(() => {});
  vi.mocked(window.open).mockReturnValueOnce(win);
  return { win, doc, command, close, load: () => win.dispatchEvent(new Event('DOMContentLoaded')) };
}

beforeEach(() => {
  vi.stubGlobal('Components', { utils: { waiveXrays: (object: object) => object } });
  vi.spyOn(window, 'open').mockReturnValue(null);
  vi.spyOn(window, 'focus').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(startTutorReader).mockReset();
  document.body.replaceChildren();
});

function create() {
  return new Tutor(
    () => () => {},
    () => 'zh-CN',
    { debug: vi.fn(), diagnostic: vi.fn() },
  );
}

describe('Tutor document lifetime', () => {
  it.each(['自己探索', '×', '开始练习'])('offers once without stealing focus: %s', (choice) => {
    const tutor = create();
    const search = document.createElement('input');
    document.body.append(search);
    search.focus();
    const { win } = practice();
    tutor.invite(window);
    tutor.invite(win);
    expect(document.activeElement).toBe(search);
    expect(win.document.querySelector('aside')).toBeNull();
    const buttons = Array.from(
      document.querySelectorAll('aside button'),
      (button) => button as HTMLButtonElement,
    );
    expect(buttons.map((item) => item.textContent)).toEqual(['开始练习', '自己探索', '×']);
    buttons.find((item) => item.textContent === choice)!.click();
    expect(window.open).toHaveBeenCalledTimes(choice === '开始练习' ? 1 : 0);
    tutor.invite(window);
    expect(document.querySelector('aside')).toBeNull();
    tutor.close();
  });

  it('suppresses a late offer after opening Help and removes a visible offer on teardown', () => {
    const tutor = create();
    practice();
    tutor.open(window);
    tutor.invite(window);
    expect(document.querySelector('aside')).toBeNull();
    tutor.close();
    const fresh = create();
    fresh.invite(window);
    fresh.close(window);
    expect(document.querySelector('aside')).toBeNull();
  });

  it.each([true, false])(
    'hands off an active owner only at window startup (active = %s)',
    async (active) => {
      const tutor = create();
      const page = practice();
      const pending = Promise.withResolvers<void>();
      vi.spyOn(document, 'hasFocus').mockReturnValue(active);
      vi.mocked(startTutorReader).mockReturnValueOnce({ ready: pending.promise, dispose: vi.fn() });
      tutor.open(window);
      page.load();
      expect(page.win.focus).toHaveBeenCalledTimes(active ? 1 : 0);
      vi.mocked(document.hasFocus).mockReturnValue(true);
      pending.resolve();
      await Promise.resolve();
      expect(page.win.focus).toHaveBeenCalledTimes(active ? 1 : 0);
      tutor.close();
    },
  );

  it('reports an unavailable isolated reader, retries cleanly and restores the initiating focus', async () => {
    const tutor = create();
    const before = document.createElement('input');
    document.body.append(before);
    before.focus();
    const page = practice();
    const failed = vi.fn(),
      retired = vi.fn();
    vi.mocked(startTutorReader)
      .mockReturnValueOnce({
        ready: Promise.reject(new Error('no native reader')),
        dispose: failed,
      })
      .mockReturnValueOnce({ ready: Promise.resolve(), dispose: retired });
    tutor.open(window);
    before.blur();
    page.win.dispatchEvent(new Event('unload')); // The initial about:blank document.
    page.load();
    await Promise.resolve();
    const message = page.doc.getElementById('notice')!;
    expect(message.textContent).toContain('没有向文库添加');
    expect(failed).toHaveBeenCalledOnce();
    page.command('reset');
    await Promise.resolve();
    expect(message.hidden).toBe(true);
    vi.mocked(page.win.focus).mockClear();
    tutor.open(window);
    expect(page.win.focus).toHaveBeenCalledOnce();
    page.command('exit');
    expect(retired).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(before);
  });

  it('does not let a late rejection from a closed owner dispose a reopened practice session', async () => {
    const tutor = create();
    const original = practice();
    const pending = Promise.withResolvers<void>();
    const dispose = vi.fn(),
      next = vi.fn();
    vi.mocked(startTutorReader)
      .mockReturnValueOnce({ ready: pending.promise, dispose })
      .mockReturnValueOnce({ ready: Promise.resolve(), dispose: next });
    tutor.open(window);
    original.load();
    tutor.close(original.win);
    expect(original.close).not.toHaveBeenCalled();
    tutor.close(window);
    expect(dispose).toHaveBeenCalledOnce();
    const replacement = practice();
    tutor.open(window);
    replacement.load();
    pending.reject(new Error('retired'));
    await Promise.resolve();
    expect(replacement.doc.getElementById('notice')!.hidden).toBe(true);
    expect(next).not.toHaveBeenCalled();
    tutor.close();
    expect(next).toHaveBeenCalledOnce();
  });
});
