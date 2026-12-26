import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const digest = (data) => createHash('sha256').update(data).digest('hex');
// Mock provider responses for two actual paper-06 crops. The probe obtains its
// index, mention positions and note targets solely from the installed engine.
const equations = {
  openai: {
    id: 'eq-4',
    label: '式 (4)',
    subjectBox: [323.743, 489.43392, 510.5953944, 540.970333],
    latex: String.raw`(\beta-\alpha)u_\tau^2=\nu\left(\bar{u}_{y=\beta}-\bar{u}_{y=\alpha}\right)+\int_\alpha^\beta\left(-\overline{u'v'}\right)\mathrm{d}y-\int_\alpha^\beta(\beta-y)\frac{\partial(\tau/\rho)}{\partial y}\mathrm{d}y-(\beta-\alpha)\int_0^\alpha\frac{\partial(\tau/\rho)}{\partial y}\mathrm{d}y`,
    provider: 'openai',
  },
  gemini: {
    id: 'eq-1',
    label: '式 (1)',
    subjectBox: [108.953, 537.66792, 237.0343, 568.572333],
    latex: String.raw`\rho\bar{I}_x+\frac{\partial\bar{p}}{\partial x}-\frac{\partial}{\partial y}\left(\mu\frac{\partial\bar{u}}{\partial y}-\rho\overline{u'v'}\right)=0`,
    provider: 'gemini',
  },
};

export async function prepareTrackH(root, _profile, sha256) {
  const dir = join(root, 'build/v42/modern');
  const manifest = JSON.parse(await readFile(join(dir, 'source/manifest.json')));
  const sources = { equations };
  for (const id of ['m09', 'm01', 'm08']) {
    const record = manifest.find((item) => item.id === id);
    const file = join(dir, 'source', `${id}.pdf`);
    const hash = await sha256(file);
    assert.equal(hash, record.sha256);
    sources[id] = {
      file,
      hash,
      title: record.title,
      journal: record.venue,
      year: String(record.year),
      firstName: { m09: 'Norman', m01: 'Sunnia', m08: 'Yidan' }[id],
      lastName: { m09: 'Wildmann', m01: 'Ikram', m08: 'Zhang' }[id],
      tag: 'Methods',
      collection: `Research · ${id}`,
    };
  }
  return sources;
}

export async function equationRequest(req, res, body, results) {
  const provider = req.url === '/v1/chat/completions' ? 'openai' : 'gemini';
  const openai = provider === 'openai';
  const sample = equations[provider];
  // Refuse and count every unsolicited or malformed request, including after restart.
  ++results.requests;
  try {
    assert.equal(req.method, 'POST');
    if (!openai) assert.equal(req.url, '/v1/models/local-acceptance:streamGenerateContent?alt=sse');
    const key = openai ? req.headers.authorization : req.headers['x-goog-api-key'];
    assert.match(
      key,
      openai ? /^Bearer offline-test-[0-9a-f-]{36}$/u : /^offline-test-[0-9a-f-]{36}$/u,
    );
    assert.ok(!body.includes('offline-test-'));
    const request = JSON.parse(body);
    if (openai) {
      assert.equal(request.model, 'local-acceptance');
      assert.equal(request.stream, true);
      assert.equal(request.messages.length, 1);
    } else {
      assert.equal(request.contents.length, 1);
    }
    const parts = openai ? request.messages[0].content : request.contents[0].parts;
    assert.equal(parts.length, 2);
    assert.match(parts[0].text, /^Transcribe only the mathematical equation .* to LaTeX\./u);
    assert.doesNotMatch(parts[0].text, /Paper context|Meng|10\.6052|基于积分形式/u);
    if (openai) assert.match(parts[1].image_url.url, /^data:image\/png;base64,/u);
    else assert.equal(parts[1].inlineData.mimeType, 'image/png');
    const image = openai ? parts[1].image_url.url.split(',')[1] : parts[1].inlineData.data;
    const bytes = Buffer.from(image, 'base64');
    assert.equal(bytes.readUInt32BE(0), 0x89504e47);
    const width = bytes.readUInt32BE(16),
      height = bytes.readUInt32BE(20);
    const [x, y, right, bottom] = sample.subjectBox;
    assert.ok(width >= 1200 && Math.abs(height / width - (bottom - y) / (right - x)) < 0.005);
    results.protocol.push({
      provider,
      equation: sample.id,
      width,
      height,
      sha256: digest(bytes),
      bytes: bytes.length,
      at: Date.now(),
    });
  } catch {
    res.writeHead(400).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
  const emit = (text, finish = false) => {
    const data = openai
      ? {
          choices: [{ delta: { content: text }, finish_reason: finish ? 'stop' : null }],
          ...(finish && { usage: { prompt_tokens: 472, completion_tokens: 22 } }),
        }
      : {
          candidates: [{ content: { parts: [{ text }] }, ...(finish && { finishReason: 'STOP' }) }],
          ...(finish && { usageMetadata: { promptTokenCount: 501, candidatesTokenCount: 37 } }),
        };
    res.write(`data: ${JSON.stringify(data)}\r\n\r\n`);
  };
  res.on('close', () => {
    if (!res.writableEnded) ++results.cancelled;
  });
  const cut = sample.latex.indexOf('=') + 1;
  emit(sample.latex.slice(0, cut));
  await delay(1000);
  if (res.destroyed) return;
  emit(sample.latex.slice(cut), true);
  res.end(openai ? 'data: [DONE]\n\n' : '');
}

export async function verifyEquationFiles(profile, sources, results) {
  assert.equal(results.cancelled, 0);
  assert.equal(
    results.requests,
    2,
    'Each provider requires one user confirmation; restart and note export are local',
  );
  assert.deepEqual(
    results.protocol.map((r) => r.provider),
    ['openai', 'gemini'],
  );
  const [cold, restart] = results.runs;
  const { hash, secondHash } = cold.formulas;
  const filename = `vlm-cache.${hash}.json`;
  const cacheDir = join(profile, 'zotero-neo/paper-workbench');
  const data = await readFile(join(cacheDir, hash, filename), 'utf8');
  const cache = JSON.parse(data);
  assert.equal(cache.docHash, hash);
  assert.deepEqual(
    Object.values(cache.entries)
      .map((entry) => entry.text)
      .sort(),
    Object.values(sources.equations)
      .map((sample) => sample.latex)
      .sort(),
  );
  assert.ok(!data.includes('offline-test-') && !data.includes('base64,'));
  await assert.rejects(readFile(join(cacheDir, secondHash, `vlm-cache.${secondHash}.json`)), {
    code: 'ENOENT',
  });
  assert.equal(cold.recognitions.length, 2);
  assert.equal(restart.recognitions.length, 0);
  for (const [i, request] of results.protocol.entries()) {
    const confirmation = cold.recognitions[i];
    assert.equal(request.provider, confirmation.provider);
    assert.equal(request.equation, confirmation.equation);
    assert.ok(request.at >= confirmation.confirmedAt, 'A request preceded consent');
    assert.equal(request.sha256, confirmation.sha256, 'Sent PNG differs from the preview');
    assert.deepEqual([request.width, request.height], confirmation.size);
    request.cache = filename;
  }
  assert.notEqual(results.protocol[0].sha256, results.protocol[1].sha256);
  for (const name of ['prefs.js', 'logins.json', 'zotero-neo-startup.log'])
    assert.ok(!(await readFile(join(profile, name))).includes('offline-test-'));
}
