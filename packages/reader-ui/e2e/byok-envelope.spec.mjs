import { expect, test } from '@playwright/test';
import { parseProposal } from '../byok-proposal.ts';
import { defaults, endpointFor, requestProvider } from '../byok-provider.ts';

const crop = { pageIndex: 4, box: [-50, 20, 150, 120], rotation: 0 };
const page = { pageIndex: 4, box: [0, 0, 600, 800], rotation: 0 };
const empty = new Map();
const draft = (subjectBox, extra = {}) => ({
  id: 'new:figure1',
  kind: 'figure',
  label: '1',
  subjectBox,
  captionBox: null,
  footnoteBoxes: [],
  subpanels: [],
  ...extra,
});
const envelope = (item, metadata = {}) => JSON.stringify({ ...metadata, items: [item] });

for (const [rotation, expected] of [
  [0, [0, 60, 100, 110]],
  [90, [-30, 45, 70, 95]],
  [180, [0, 30, 100, 80]],
  [270, [30, 45, 130, 95]],
]) {
  test(`safe fenced pixel-yxyx conversions at ${rotation} degrees with an offset CropBox`, () => {
    const item = draft([20, 100, 120, 300], { label: 'quoted "}label{' });
    const text = `The returned bounding boxes use pixels, not [0, 1].\r\n\r\n\`\`\`JSON\r\n${envelope(item, { units: 'pixel', order: 'ymin,xmin,ymax,xmax' })}\r\n\`\`\`\r\nPlease review.`;
    const { proposals, inferred } = parseProposal(text, { ...crop, rotation }, empty, 400, 200);
    expect(inferred).toBe(false);
    expect(proposals[0].items[0]).toMatchObject({
      pageIndex: 4,
      label: item.label,
      subjectBox: expected,
    });
  });
}

test('explicit normalized xywh clamps overlap without allowing a collapsed box', () => {
  const metadata = { units: '[0, 1000]', order: 'xywh' };
  const { proposals } = parseProposal(
    envelope(draft([-100, 100, 800, 600]), metadata),
    crop,
    empty,
    400,
    200,
  );
  expect(proposals[0].clamped).toBe(1);
  expect(proposals[0].items[0].subjectBox).toEqual([-50, 50, 90, 110]);
  expect(() =>
    parseProposal(envelope(draft([-100, 100, 100, 600]), metadata), crop, empty, 400, 200),
  ).toThrow(/Invalid corrections/);
});

test('infers small normalized, 1000-space and pixel proposals without swallowing ambiguity', () => {
  for (const [coords, unit] of [
    [[0.1, 0.2, 0.3, 0.4], 'normalized-1'],
    [[100, 100, 950, 950], 'normalized-1000'],
    [[1200, 100, 1500, 200], 'pixels'],
  ]) {
    const { inferred, proposals } = parseProposal(
      `Here is the edit (bounds are [0, 1000]):\n${envelope(draft(coords))}\nReview it locally.`,
      page,
      empty,
      1600,
      1400,
    );
    expect(inferred).toBe(true);
    expect(proposals[0].units).toBe(unit);
    expect(proposals.length).toBeGreaterThan(1);
  }
});

test('unchanged detector frames favor exact absolute PDF points', () => {
  const {
    items: [prior],
  } = parseProposal(
    envelope(draft([100, 150, 400, 500], { captionBox: [100, 80, 430, 140] }), { units: 'pdf' }),
    page,
    empty,
    1200,
    1600,
  ).proposals[0];
  const edit = {
    id: prior.id,
    subjectBox: prior.subjectBox,
    captionBox: [100.125, 80, 430, 140],
    footnoteBoxes: [],
    subpanels: [],
  };
  const { proposals } = parseProposal(
    envelope(edit),
    page,
    new Map([[prior.id, prior]]),
    1200,
    1600,
  );
  expect(proposals[0]).toMatchObject({
    units: 'pdf',
    order: 'xyxy',
    items: [{ subjectBox: [100, 150, 400, 500], captionBox: [100.125, 80, 430, 140] }],
  });
});

test('an inferred pixel edit does not move copied detector-point frames', () => {
  const {
    items: [prior],
  } = parseProposal(
    envelope(draft([100, 150, 400, 500], { captionBox: [100, 80, 430, 140] }), { units: 'pdf' }),
    page,
    empty,
    1200,
    1600,
  ).proposals[0];
  const edit = {
    id: prior.id,
    subjectBox: prior.subjectBox,
    captionBox: [330, 1320, 800, 1410],
    footnoteBoxes: [],
    subpanels: [],
  };
  const { proposals } = parseProposal(
    envelope(edit),
    page,
    new Map([[prior.id, prior]]),
    1200,
    1600,
  );
  expect(proposals[0].units).toBe('pixels');
  expect(proposals[0].items[0].subjectBox).toEqual(prior.subjectBox);
  expect(proposals[0].items[0].captionBox).not.toEqual(prior.captionBox);
});

test('malformed, ambiguous, or unsafe proposals cannot produce a diff', () => {
  const valid = draft([20, 30, 100, 150]);
  const unsafe = [
    '{"items": []',
    `first ${envelope(valid)} second {"items":[]}`,
    `\`\`\`json\n${envelope(valid)}\n\`\`\`\n\`\`\`json\n{"items":[]}\n\`\`\``,
    `[{"ignored": ${envelope(valid)}}]`,
    '{"items":[],"\\u0069tems":[]}',
    '{"items":[],"__proto__":{}}',
    '{"items":[],"units":"parsecs"}',
    JSON.stringify({ items: [valid, valid] }),
    envelope(draft([20, '30', 100, 150])),
    envelope(draft([0, 0, 0, 1])),
    envelope(draft(null)),
    envelope(draft([601, 30, 603, 150]), { units: 'pdf', order: 'xyxy' }),
    envelope(draft([20, 30, 100, 150], { subpanels: [{ label: 'a', box: [18, 30, 30, 50] }] }), {
      units: 'pdf',
    }),
    envelope(
      draft([20, 30, 100, 150], {
        subpanels: [
          { label: 'a', box: [20, 30, 30, 50] },
          { label: '(A)', box: [30, 30, 40, 50] },
        ],
      }),
      { units: 'pdf' },
    ),
  ];
  for (const text of unsafe) {
    expect(() => parseProposal(text, page, empty, 1600, 1400), text).toThrow(/Invalid corrections/);
  }
  expect(parseProposal('{"items":[]}', page, empty, 1600, 1400).proposals[0].items).toEqual([]);
});

const fakeKey = 'test-private-key-with-unique-parts';
const providerSettings = { ...defaults.openai, provider: 'openai', apiKey: fakeKey };
const request = {
  settings: providerSettings,
  endpoint: endpointFor(providerSettings),
  prompt: 'Synthetic test',
  image: 'data:image/png;base64,AA==',
  width: 1,
  height: 1,
  mode: 'read',
  maxOutput: 32,
};
const response = (body) => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
const event = (payload) => `data: ${JSON.stringify(payload)}\r\n\r\n`;
const content = (text) => event({ choices: [{ delta: { content: text } }] });

// Chunking tests exercise SSE framing, not the browser's fetch implementation.
test('split UTF-8 and line endings are decoded incrementally, including a usage-only event', async () => {
  const stream =
    content('First: é') +
    content(' and second') +
    event({ usage: { prompt_tokens: 3, completion_tokens: 4 } }) +
    'data: [DONE]\r\n\r\n';
  const bytes = new TextEncoder().encode(stream);
  let index = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (index === bytes.length) controller.close();
      else controller.enqueue(bytes.subarray(index, ++index));
    },
  });
  const progress = [];
  const result = await requestProvider(
    request,
    new AbortController().signal,
    (update) => progress.push(update),
    async () => response(body),
  );
  expect(progress[0].text).toBe('First: é');
  expect(result).toEqual({ text: 'First: é and second', usage: { input: 3, output: 4 } });
});

test('cancel aborts even a transport stream whose read is pending', async () => {
  const signal = new AbortController();
  const { promise: started, resolve: start } = Promise.withResolvers();
  const { promise: cancelled, resolve: cancel } = Promise.withResolvers();
  const body = new ReadableStream({ pull: () => start(), cancel });
  const read = requestProvider(
    request,
    signal.signal,
    () => {},
    async () => response(body),
  );
  await started;
  const rejection = expect(read).rejects.toMatchObject({ name: 'AbortError' });
  signal.abort();
  await rejection;
  await cancelled;
});

test('denials, transport errors and credential echoes never escape stream updates', async () => {
  for (const stream of [
    event({ error: { message: fakeKey } }),
    event({ choices: [{ delta: { refusal: fakeKey } }] }),
    content(`prefix ${fakeKey.slice(0, 12)}`) + content(fakeKey.slice(12)),
  ]) {
    const displayed = [];
    await expect(
      requestProvider(
        request,
        new AbortController().signal,
        (update) => displayed.push(update.text),
        async () => response(stream),
      ),
    ).rejects.toThrow(/provider (reported an error|declined|returned sensitive data)/i);
    expect(displayed.join('')).not.toContain(fakeKey.slice(0, 12));
  }
  await expect(
    requestProvider(
      request,
      new AbortController().signal,
      () => {},
      async () => {
        throw new Error(fakeKey);
      },
    ),
  ).rejects.toThrow('The host could not send this provider request.');
});

test('bounded PNG generation starts below the edge cap and rerenders byte-heavy images', async ({
  page,
}) => {
  await page.route('**/byok-test-blank', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>PNG test</title>' }),
  );
  await page.goto('/byok-test-blank');
  const result = await page.evaluate(async () => {
    const { preparePng, MAX_PNG_EDGE, MAX_ENCODED_PNG_BYTES } = await import('/byok-image.ts');
    const width = 100_000;
    const box = [0, 0, width, width];
    const dimensions = [];
    const canvases = [];
    const pdf = {
      info: async () => ({ box }),
      project: async () => box,
      render: async (_page, _crop, scale) => {
        const edge = Math.ceil(width * scale);
        if (edge > MAX_PNG_EDGE) throw new Error('Oversize canvas requested');
        dimensions.push(edge);
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = edge;
        canvases.push(canvas);
        const context = canvas.getContext('2d', { alpha: false });
        const pixels = context.createImageData(edge, edge);
        let state = 100;
        for (let i = 0; i < pixels.data.length; i += 4) {
          state ^= state << 13;
          state ^= state >>> 17;
          state ^= state << 5;
          pixels.data[i] = state & 255;
          pixels.data[i + 1] = (state >>> 8) & 255;
          pixels.data[i + 2] = (state >>> 16) & 255;
          pixels.data[i + 3] = 255;
        }
        context.putImageData(pixels, 0, 0);
        return canvas;
      },
    };
    const image = await preparePng(pdf, 0, null, new AbortController().signal);
    return {
      dimensions,
      width: image.width,
      height: image.height,
      pngBytes: image.pngBytes,
      encodedBytes: image.encodedBytes,
      dataLength: image.image.length,
      prefix: image.image.split(',')[0],
      cap: MAX_ENCODED_PNG_BYTES,
      disposed: canvases.every((canvas) => !canvas.width && !canvas.height),
    };
  });
  expect(result.dimensions.length).toBeGreaterThan(1);
  expect(result.width).toBeLessThan(result.dimensions[0]);
  expect(result.height).toBe(result.width);
  expect(result.prefix).toBe('data:image/png;base64');
  expect(result.encodedBytes).toBe(result.dataLength);
  expect(result.encodedBytes).toBeGreaterThan(result.pngBytes);
  expect(result.encodedBytes).toBeLessThanOrEqual(result.cap);
  expect(result.disposed).toBe(true);
});
