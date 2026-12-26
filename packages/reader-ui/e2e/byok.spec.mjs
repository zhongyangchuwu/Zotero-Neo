import { createServer } from 'node:http';
import { test, expect } from '@playwright/test';
import { capture } from './audit.mjs';

async function provider() {
  const requests = [];
  let release;
  const server = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization, x-goog-api-key');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    const gemini = Boolean(body.contents);
    const parts = gemini ? body.contents[0].parts : body.messages[0].content;
    const prompt = parts[0].text;
    const refining = prompt.includes('Existing items on page ');
    const received = { url: req.url, headers: req.headers, body, refining, closed: false };
    requests.push(received);
    res.once('close', () => {
      received.closed = true;
    });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const emit = (text, done = false) => {
      const value = gemini
        ? {
            candidates: [
              {
                content: { parts: text ? [{ text }] : [] },
                ...(done ? { finishReason: 'STOP' } : {}),
              },
            ],
            ...(done ? { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40 } } : {}),
          }
        : {
            choices: [
              { delta: text ? { content: text } : {}, ...(done ? { finish_reason: 'stop' } : {}) },
            ],
            ...(done ? { usage: { prompt_tokens: 100, completion_tokens: 40 } } : {}),
          };
      res.write(`data: ${JSON.stringify(value)}\n\n`);
    };
    if (refining) {
      const line = prompt.split('\n').find((line) => line.startsWith('Existing items on page '));
      const items = JSON.parse(line.slice(line.indexOf(': ') + 2));
      const item = items.find((entry) => entry.captionBox);
      if (!item) {
        emit(
          'A missing figure is visible. Here is the proposal:\n```json\n' +
            JSON.stringify({
              items: [
                {
                  id: 'new:figure1',
                  kind: 'figure',
                  label: '1',
                  subjectBox: [64, 380, 460, 590],
                  captionBox: null,
                  footnoteBoxes: [],
                  subpanels: [{ label: 'a', box: [70, 400, 190, 570] }],
                },
              ],
            }) +
            '\n```',
        );
        emit('', true);
        res.end('data: [DONE]\n\n');
        return;
      }
      const captionBox = [...item.captionBox];
      captionBox[0] += Math.min(0.25, (captionBox[2] - captionBox[0]) / 4);
      emit(
        JSON.stringify({
          items: [
            {
              id: item.id,
              subjectBox: item.subjectBox,
              captionBox,
              footnoteBoxes: item.footnoteBoxes,
              subpanels: item.subpanels,
            },
          ],
        }),
      );
      emit('', true);
      res.end('data: [DONE]\n\n');
    } else {
      emit('## Key findings\nA partial streamed observation.');
      release = () => {
        if (res.destroyed) {
          release = undefined;
          return;
        }
        emit(
          '\n## Variables and baselines\nThe baseline is shown.\n## Evidence and caveats\nThe image supports this reading.',
        );
        emit('', true);
        res.end('data: [DONE]\n\n');
        release = undefined;
      };
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    release: () => release?.(),
    close: () => {
      release?.();
      return new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

async function settings(page, mock, name) {
  await page.getByRole('button', { name: 'BYOK settings' }).click();
  const dialog = page.getByRole('dialog', { name: 'BYOK settings' });
  await dialog.getByLabel('Provider').selectOption(name);
  await dialog.getByLabel('Base URL').fill(mock.url);
  await dialog.getByLabel('API key').fill('local-test-key');
  await dialog.getByLabel('Model', { exact: true }).fill(`audit-${name}`);
  await dialog.getByLabel('Input USD / 1M tokens').fill('2');
  await dialog.getByLabel('Output USD / 1M tokens').fill('4');
  await capture(page, '07-byok-settings');
  await dialog.getByRole('button', { name: 'Save settings' }).click();
}

async function openReading(page) {
  await expect(page.locator("[data-indexed='true']")).toBeVisible({ timeout: 45_000 });
  await page.getByRole('button', { name: 'Gallery', exact: true }).click();
  await page.locator('[data-card]').first().click();
  await page.getByRole('button', { name: 'Read figure with context' }).click();
  const dialog = page.getByRole('dialog', { name: /^Read .+ with context$/ });
  await expect(dialog).toBeVisible();
  return dialog;
}

for (const name of ['openai', 'gemini']) {
  test(`${name}: explicit send, incremental response and persistent cache`, async ({ page }) => {
    const mock = await provider();
    try {
      await page.goto('/?paper=paper-06');
      await settings(page, mock, name);
      const dialog = await openReading(page);
      await expect(
        dialog.getByText('Review the payload before sending. No request has been sent.'),
      ).toBeVisible();
      await expect(dialog.getByText(/PNG size: .+ bytes · Encoded image: .+ bytes/)).toBeVisible();
      await expect(
        dialog.getByText(/Estimated input: .+ · Output limit: .+ · Estimated cost/),
      ).toBeVisible();
      expect(mock.requests).toHaveLength(0);
      await dialog.getByRole('button', { name: 'Send to provider' }).click();
      await expect(dialog.getByText('A partial streamed observation.')).toBeVisible();
      expect(mock.requests).toHaveLength(1);
      const request = mock.requests[0];
      expect(request.refining).toBe(false);
      const prompt =
        name === 'openai'
          ? request.body.messages[0].content[0].text
          : request.body.contents[0].parts[0].text;
      const context = JSON.parse(prompt.split('Paper context (JSON):\n')[1]);
      expect(context.caption).toContain('Comparison of the models for total shear stress');
      expect(context.mentions.some((mention) => mention.context.includes('图'))).toBe(true);
      if (name === 'openai') {
        expect(request.headers.authorization).toBe('Bearer local-test-key');
        expect(request.body.model).toBe('audit-openai');
        expect(request.body.messages[0].content[1].image_url.url).toMatch(
          /^data:image\/png;base64,/,
        );
      } else {
        expect(request.headers['x-goog-api-key']).toBe('local-test-key');
        expect(request.url).toContain('audit-gemini:streamGenerateContent');
        expect(request.body.contents[0].parts[1].inlineData.mimeType).toBe('image/png');
        expect(request.body.contents[0].parts[1].inlineData.data.length).toBeGreaterThan(100);
      }
      const saved = page.waitForResponse(
        (response) =>
          response.url().includes('/workbench-api/json/analysis.') &&
          response.request().method() === 'PUT' &&
          response.ok(),
      );
      mock.release();
      await expect(dialog.getByText('The image supports this reading.')).toBeVisible();
      await saved;
      await expect(dialog.getByText(/Actual usage: 100 input · 40 output tokens/)).toContainText(
        '$0.000360',
      );
      if (name === 'openai') await capture(page, '10-byok-reading');
      await page.reload();
      const cached = await openReading(page);
      await expect(cached.getByText('Loaded from local cache. No request sent.')).toBeVisible();
      await expect(cached.getByText('The image supports this reading.')).toBeVisible();
      expect(mock.requests).toHaveLength(1);
    } finally {
      await mock.close();
    }
  });
}

test('VLM proposals require explicit send and apply, and can be undone', async ({ page }) => {
  const mock = await provider();
  try {
    await page.goto('/?paper=paper-06');
    await settings(page, mock, 'openai');
    await page.getByRole('button', { name: 'VLM refine page' }).click();
    const dialog = page.getByRole('dialog', { name: /^VLM refine page \d+$/ });
    await expect(dialog.getByText(/Nothing changes without confirmation/)).toBeVisible();
    expect(mock.requests).toHaveLength(0);
    await capture(page, '08-vlm-consent');
    await dialog.getByRole('button', { name: 'Send to provider' }).click();
    await expect(dialog.getByText('Existing frames')).toBeVisible();
    await expect(dialog.getByText('Proposed frames')).toBeVisible();
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0].refining).toBe(true);
    expect(mock.requests[0].body.response_format).toEqual({ type: 'json_object' });
    await capture(page, '09-vlm-proposal');
    await dialog.getByRole('button', { name: 'Apply corrections' }).click();
    await expect(dialog.getByText(/Applied corrections to 1 item/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Undo corrections' }).click();
    await expect(dialog.getByText('Corrections undone.')).toBeVisible();
  } finally {
    await mock.close();
  }
});

test('VLM can propose a missing parent on an empty page without writing before approval', async ({
  page,
}) => {
  const mock = await provider();
  try {
    await page.goto('/?paper=paper-06');
    await expect(page.locator('[data-indexed=true]')).toBeVisible();
    const number = page.getByRole('spinbutton', { name: 'Page' });
    await number.fill('1');
    await number.press('Enter');
    await settings(page, mock, 'gemini');
    await page.getByRole('button', { name: 'VLM refine page' }).click();
    const dialog = page.getByRole('dialog', { name: 'VLM refine page 1' });
    await expect(dialog.getByText(/0 existing items/)).toBeVisible();
    const writes = [];
    page.on('request', (request) => {
      if (request.method() === 'PUT' && /\/json\/(?:overrides|analysis)\./.test(request.url()))
        writes.push(request.postDataJSON());
    });
    await dialog.getByRole('button', { name: 'Send to provider' }).click();
    await expect(dialog.getByText('Proposed frames')).toBeVisible();
    await expect(dialog.locator('[data-byok-diff=proposed] rect')).toHaveCount(2);
    await expect(dialog.getByText(/did not specify all coordinate settings/)).toBeVisible();
    const interpretation = dialog.getByLabel('Proposed coordinate interpretation');
    const rect = dialog.locator('[data-byok-diff=proposed] rect').first();
    const initialX = await rect.getAttribute('x');
    await interpretation.selectOption({ label: 'Normalized [0, 1000] (display top-left) · xyxy' });
    await expect(rect).not.toHaveAttribute('x', initialX);
    await interpretation.selectOption({ label: 'PDF points (bottom-left) · xyxy' });
    await expect(rect).toHaveAttribute('x', initialX);
    await expect(
      dialog.getByText('Response complete. No corrections have been applied.'),
    ).toBeVisible();
    expect(writes).toHaveLength(0);
    await dialog.getByRole('button', { name: 'Apply corrections' }).click();
    await expect(dialog.getByText('Applied corrections to 1 item.')).toBeVisible();
    expect(writes[0].entries[0].history[0]).toMatchObject({
      pageIndex: 0,
      subjectBox: [64, 380, 460, 590],
      subpanels: [{ label: 'a', box: [70, 400, 190, 570] }],
    });
    await dialog.getByRole('button', { name: 'Undo corrections' }).click();
    await expect(dialog.getByText('Corrections undone.')).toBeVisible();
    expect(writes[1].entries).toEqual([]);
  } finally {
    await mock.close();
  }
});

test('closing a streamed reading cancels the request and never caches the partial response', async ({
  page,
}) => {
  const mock = await provider();
  try {
    await page.goto('/?paper=paper-06');
    await settings(page, mock, 'openai');
    const writes = [];
    page.on('request', (request) => {
      if (request.method() === 'PUT' && request.url().includes('/json/analysis.'))
        writes.push(request.url());
    });
    const dialog = await openReading(page);
    await dialog.getByRole('button', { name: 'Send to provider' }).click();
    await expect(dialog.getByText('A partial streamed observation.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect.poll(() => mock.requests[0].closed).toBe(true);
    expect(writes).toEqual([]);
    await page.getByRole('button', { name: 'Read figure with context' }).click();
    const reopened = page.getByRole('dialog', { name: /^Read .+ with context$/ });
    await expect(reopened.getByRole('button', { name: 'Send to provider' })).toBeEnabled();
    expect(mock.requests).toHaveLength(1);
  } finally {
    await mock.close();
  }
});

test('secure host transport never falls back to fetch, and a stored key is bound to its endpoint', async ({
  page,
}) => {
  await page.route('**/byok-test-native', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><main class="pvi-workbench"></main>',
    }),
  );
  let directFetches = 0;
  await page.route('https://provider.invalid/**', (route) => {
    directFetches++;
    return route.abort();
  });
  await page.goto('/byok-test-native');
  const audit = await page.evaluateHandle(async () => {
    const { createByok } = await import('/byok.ts');
    let preferences = {
      provider: 'openai',
      baseUrl: 'https://provider.invalid/v1',
      model: 'test-model',
      apiKey: '••••••••',
    };
    const pdfPage = { pageIndex: 0, box: [0, 0, 150, 200], rotation: 0 };
    const calls = [];
    const saves = [];
    const root = document.querySelector('main');
    const pdf = {
      info: async () => pdfPage,
      project: async (_page, [l, b, r, t]) => [l, 200 - t, r, 200 - b],
      render: async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 150;
        canvas.height = 200;
        return canvas;
      },
    };
    const host = {
      preferences: {
        read: async () => preferences,
        write: async (_key, value) => {
          saves.push(value);
          preferences = value;
        },
      },
      json: {
        write: async () => {
          throw new Error('Unexpected analysis write');
        },
        read: async () => null,
      },
      providerRequest: async (...arguments_) => {
        const [endpoint, body] = arguments_;
        calls.push({ endpoint, body: JSON.parse(body), args: arguments_.length });
        return new Response('reflected-credential-in-error-body', { status: 403 });
      },
    };
    const panel = createByok({
      root,
      host,
      pdf,
      docHash: 'fake',
      signal: new AbortController().signal,
      onError: () => {},
    });
    return { panel, calls, saves, pdfPage };
  });
  await audit.evaluate(({ panel }) => panel.settings());
  const settingsDialog = page.getByRole('dialog', { name: 'BYOK settings' });
  const apiKey = settingsDialog.getByLabel('API key');
  await expect(apiKey).toHaveValue('••••••••');
  const input = await apiKey.elementHandle();
  const url = settingsDialog.getByLabel('Base URL');
  const save = settingsDialog.getByRole('button', { name: 'Save settings' });
  await url.fill('https://provider.invalid/another');
  await save.click();
  await expect(
    settingsDialog.getByText('Re-enter the API key to use a different provider endpoint.'),
  ).toBeVisible();
  expect(await audit.evaluate(({ saves }) => saves.length)).toBe(0);
  await url.fill('https://provider.invalid/v1/');
  await save.click();
  await expect(settingsDialog).not.toBeVisible();
  expect(await audit.evaluate(({ saves }) => saves[0].apiKey)).toBe('••••••••');
  expect(await input.evaluate((node) => node.value)).toBe('');
  await audit.evaluate(({ panel, pdfPage }) => panel.refine(pdfPage, []));
  const refine = page.getByRole('dialog', { name: 'VLM refine page 1' });
  await refine.getByRole('button', { name: 'Send to provider' }).click();
  await expect(refine.getByText('Provider request failed (HTTP 403).')).toBeVisible();
  await expect(refine).not.toContainText('reflected-credential-in-error-body');
  await expect(refine.getByRole('button', { name: 'Apply corrections' })).toHaveCount(0);
  expect(directFetches).toBe(0);
  const calls = await audit.evaluate(({ calls }) => calls);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    endpoint: 'https://provider.invalid/v1/chat/completions',
    args: 3,
    body: { model: 'test-model', stream: true, response_format: { type: 'json_object' } },
  });
  expect(JSON.stringify(calls[0])).not.toContain('••••••••');
  await audit.dispose();
});
