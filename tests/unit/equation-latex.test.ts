// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { showEquationLatex } from '../../packages/reader-ui/equation-latex';
import { cleanEquationLatex } from '../../packages/reader-ui/equation-latex-result';
import { STORED_KEY, type Settings } from '../../packages/reader-ui/byok-provider';
import type { VisualItem, WorkbenchServices } from '../../packages/reader-ui/model';
import { PAPER_ANALYSIS_VERSION } from '../../src/core/paper-port';

const hash = 'a'.repeat(64);
const item: VisualItem = {
  id: 'equation-1',
  kind: 'equation',
  label: 'Equation 1',
  pageIndex: 2,
  subjectBox: [10, 20, 350, 60],
  captionBox: null,
  caption: 'Private caption',
  footnoteBoxes: [],
  footnotes: ['Private footnote'],
  subpanels: [],
  mentions: [{ pageIndex: 2, boxes: [], text: 'Eq. 1', context: 'Private discussion' }],
  flags: [],
};
const image =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+xBKkAAAAASUVORK5CYII=';
const settings: Settings = {
  provider: 'openai',
  baseUrl: 'https://example.invalid/v1',
  model: 'example-vision',
  apiKey: STORED_KEY,
  inputRate: 1,
  outputRate: 5,
};

afterEach(() => vi.unstubAllGlobals());

function harness() {
  vi.stubGlobal('crypto', webcrypto);
  const cache = new Map<string, unknown>();
  const read = vi.fn(async (key: string) => cache.get(key));
  const write = vi.fn(async (key: string, value: unknown) => {
    cache.set(key, value);
  });
  const request = vi.fn<NonNullable<WorkbenchServices['providerRequest']>>();
  const copyText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  const loadSettings = vi.fn(async () => ({ ...settings }));
  const preview = vi.fn(async () => ({
    image,
    width: 1,
    height: 1,
    pngBytes: 68,
    encodedBytes: image.length,
  }));
  const services = {
    json: { read, write },
    preferences: { read: loadSettings, write: async () => {} },
    providerRequest: request,
    copyText,
  };

  function open(current = item) {
    const controller = new AbortController();
    const body = document.createElement('div');
    const footer = document.createElement('footer');
    const status = document.createElement('p');
    showEquationLatex({
      section: { body, footer, status, signal: controller.signal },
      docHash: hash,
      item: current,
      services,
      loadSettings,
      preview,
    });
    return {
      body,
      status,
      close: () => controller.abort(),
      button: (label: string) =>
        Array.from(footer.getElementsByTagName('button')).find(
          (node): node is HTMLButtonElement =>
            node instanceof HTMLButtonElement && node.textContent === label,
        ),
    };
  }
  return { open, write, request, copyText, loadSettings, preview };
}

it.each([
  ['```latex\n\\[ \\frac{x_i}{2} = y \\]\n```', String.raw`\frac{x_i}{2} = y`],
  ['$$ x = 2 $$', 'x = 2'],
  ['E=mc^2', 'E=mc^2'],
  [String.raw`\int_0^1 xy\,dx`, String.raw`\int_0^1 xy\,dx`],
  [String.raw`\(\alpha^2 = x\)`, String.raw`\alpha^2 = x`],
  [String.raw`\begin{equation*}x=\sqrt[3]{2}\end{equation*}`, String.raw`x=\sqrt[3]{2}`],
  [
    String.raw`\begin{align*}x&=1\\y&=2\end{align*}`,
    String.raw`\begin{aligned}x&=1\\y&=2\end{aligned}`,
  ],
])('normalizes a complete math expression %s', (raw, clean) => {
  expect(cleanEquationLatex(raw)).toBe(clean);
});

it.each([
  '',
  'Here is the equation: $x=1$',
  '$x=1$ and $y=2$',
  '$$x=1',
  '```latex\nx=1',
  String.raw`\text{Cannot see the image}`,
  String.raw`x = \frac{a}`,
  String.raw`x = \sqrt{a`,
  String.raw`\begin{aligned}x&=2\end{gathered}`,
  String.raw`x = 2\href{https://example.invalid}{2}`,
  '<a>x=1</a>',
])('rejects non-math, unsafe or incomplete output %s', (raw) => {
  expect(() => cleanEquationLatex(raw)).toThrow('complete LaTeX equation');
});

it('sends only after confirmation, caches clean math, and copies it offline without provider settings', async () => {
  const h = harness();
  const clean = String.raw`x = \frac{a}{b}`;
  const events = [
    { choices: [{ delta: { content: `\`\`\`latex\n$$${clean}$$\n\`\`\`` } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 90, completion_tokens: 18 } },
  ];
  h.request.mockResolvedValue(
    new Response(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } },
    ),
  );

  const initial = h.open();
  await vi.waitFor(() => expect(initial.button('Send to provider')).toBeDefined());
  expect(initial.body.textContent).toContain('Estimated cost at limit: $');
  expect(initial.body.querySelector('img')?.src).toBe(image);
  expect(h.request).not.toHaveBeenCalled();
  initial.button('Send to provider')?.click();
  await vi.waitFor(() => expect(initial.button('Copy inline LaTeX')).toBeDefined());
  expect(initial.body.querySelector('[data-equation-output]')?.textContent).toBe(clean);
  expect(h.request).toHaveBeenCalledOnce();
  const [endpoint, body] = h.request.mock.calls[0];
  expect(endpoint).toBe('https://example.invalid/v1/chat/completions');
  expect(body).not.toMatch(/Private|Equation 1|••••••••/);
  expect(JSON.parse(body).messages).toEqual([
    {
      role: 'user',
      content: [
        { type: 'text', text: initial.body.querySelector('details pre')?.textContent },
        { type: 'image_url', image_url: { url: image, detail: 'high' } },
      ],
    },
  ]);
  expect(h.write).toHaveBeenCalledWith(
    expect.stringMatching(new RegExp(`^analysis\\.${hash}\\.[a-f0-9]{64}\\.json$`)),
    {
      version: PAPER_ANALYSIS_VERSION,
      text: clean,
      usage: { input: 90, output: 18 },
    },
  );

  initial.close();
  h.loadSettings.mockRejectedValueOnce(new Error('Offline settings unavailable'));
  const cached = h.open();
  await vi.waitFor(() => expect(cached.status.textContent).toContain('Loaded from local cache'));
  expect(cached.body.textContent).toContain('0 new tokens · no new charge');
  expect(cached.body.querySelector('img')).toBeNull();
  expect(cached.button('Send to provider')).toBeUndefined();
  expect(h.loadSettings).toHaveBeenCalledOnce();
  expect(h.preview).toHaveBeenCalledOnce();
  cached.button('Copy inline LaTeX')?.click();
  cached.button('Copy block LaTeX')?.click();
  expect(h.copyText.mock.calls).toEqual([[`$${clean}$`], [`$$\n${clean}\n$$`]]);
  expect(h.request).toHaveBeenCalledOnce();
  cached.close();
});

it.each([
  ['a cut-off stream', 'x = 2', false, /ended before a complete response/],
  ['a finished prose response', 'The equation is x = 2', true, /one complete LaTeX equation/],
] as const)('never caches %s', async (_name, text, stopped, error) => {
  const h = harness();
  const choice = { delta: { content: text }, ...(stopped ? { finish_reason: 'stop' } : {}) };
  h.request.mockResolvedValue(
    new Response(`data: ${JSON.stringify({ choices: [choice] })}\n\n`, {
      headers: { 'Content-Type': 'text/event-stream' },
    }),
  );
  const current = h.open();
  await vi.waitFor(() => expect(current.button('Send to provider')).toBeDefined());
  current.button('Send to provider')?.click();
  await vi.waitFor(() => expect(current.status.textContent).toMatch(error));
  expect(current.body.querySelector('[data-equation-output]')?.textContent).toBe('');
  expect(current.button('Copy inline LaTeX')).toBeUndefined();
  expect(h.write).not.toHaveBeenCalled();
  current.close();
});
