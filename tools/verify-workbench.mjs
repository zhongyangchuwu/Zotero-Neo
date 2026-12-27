// Exercise the shipped XPI, not an unpacked development add-on. Never reuse an existing library.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import {
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectRDP, sendProbeMouse } from './dev-rdp-client.mjs';
import { exercise } from './workbench-probe.mjs';
import { exerciseVisuals } from './visual-probe.mjs';
import { exerciseJumpTrail, jumpTrailAudit } from './jump-trail-probe.mjs';
import { sampleTree, writeVisualAudit } from './visual-audit.mjs';
import { createMeter } from './workbench-meter.mjs';
import { compareWithCpu } from './workbench-parity.mjs';
import { openZip, zipDirectory } from './zip.mjs';
import { writeAudit } from '../packages/reader-ui/e2e/audit.mjs';
import release from '../src/core/paper-engine-release.json' with { type: 'json' };
import assets from '../src/core/paper-model-assets.json' with { type: 'json' };
import { exerciseBatch } from './batch-probe.mjs';
import { exerciseEquations } from './equation-probe.mjs';
import { prepareTrackH, equationRequest, verifyEquationFiles } from './track-h-fixtures.mjs';
import { writeReleaseAudit } from './release-audit.mjs';
import { exerciseUpgrade } from './upgrade-probe.mjs';
import { verifyTables } from './table-probe.mjs';
import { exerciseModelManager } from './model-probe.mjs';
import { archivePath, verifyEngine, writePaperModelPack } from './paper-engine.mjs';

const executable = process.env.ZOTERO_NEO_ZOTERO_EXE;
if (!executable) throw new Error('Set ZOTERO_NEO_ZOTERO_EXE to the Zotero 11 executable.');
const root = resolve(import.meta.dirname, '..');
const { version } = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
const releaseRun = process.argv.includes('--release');
const jumpTrail = process.argv.includes('--jump-trail');
const upgrade = process.argv.includes('--upgrade');
const threadProbe = process.argv.includes('--thread-probe');
const modelManager = process.argv.includes('--model-manager');
const visual = releaseRun || upgrade || process.argv.includes('--track-e');
const wasmFault = process.argv.includes('--wasm-fault');
const quickOnly = process.argv.includes('--quick');
const modelProbe = modelManager || wasmFault || quickOnly;
const withFigure = process.argv.includes('--with-figure');
const preciseSuite = !modelProbe && !threadProbe && !upgrade && !jumpTrail;
if ((visual || jumpTrail) && process.platform !== 'linux')
  throw new Error('Native visual verification requires Linux.');
if ([modelManager, wasmFault, quickOnly, threadProbe, visual, jumpTrail].filter(Boolean).length > 1)
  throw new Error('Select one native acceptance scenario per run.');
if (withFigure && (modelProbe || threadProbe || visual || jumpTrail))
  throw new Error(
    '--with-figure runs the native Reader regression probe, without a second scenario.',
  );
const audit = join(
  root,
  jumpTrail
    ? 'build/ui-audit-jump-trail'
    : releaseRun || upgrade || modelProbe || threadProbe
      ? `build/ui-audit-v${version}`
      : visual
        ? 'build/ui-audit-e'
        : withFigure
          ? 'build/ui-audit-dual'
          : 'build/ui-audit',
);
const xpi = join(root, 'build/zotero-neo.xpi');
const previousXpi = resolve(
  process.env.WORKBENCH_PREVIOUS_XPI ?? join(root, 'build/track-g/zotero-neo-full.xpi'),
);
const vault = resolve(process.env.WORKBENCH_VAULT ?? join(root, '../figure-lab/Vault/dev'));
const detectorRoot = resolve(process.env.WORKBENCH_ENGINE_ROOT ?? join(root, '../pdf-figures'));
const figureXpi = withFigure
  ? resolve(
      process.env.BASELINE_FIGURE_XPI ??
        join(detectorRoot, 'build/zotero-figure/run/assets/zotero-figure-v1.0.9.xpi'),
    )
  : undefined;
const modelPath = resolve(
  process.env.WORKBENCH_MODEL ?? join(detectorRoot, 'build/v4/vision/model.onnx'),
);
const hash = '5a3e73e2ef7601839a7856679f7708076a26753d619f490355a8d14c7e848fb6';
const secondHash = '30f412be58eb8a8d73eca27f4daa8d755f7a89ebe66bcfac83928b46dc2d7718';
const file = join(vault, `r00000002/pdf/${hash}.pdf`);
const second = join(vault, `r00000001/pdf/${secondHash}.pdf`);
async function sha256(path) {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
}

// Do not silently measure parity against a different engine checkout.
async function cpuReference(zip) {
  const manifest = zip.read('content/engine/manifest.json');
  const { files, engineVersion } = JSON.parse(manifest);
  assert.equal(engineVersion, release.engineVersion);
  for (const name of ['v4/detector.js', 'v4/index.js', 'v4/raster-panels.js'])
    assert.equal(
      await sha256(join(detectorRoot, 'dist', name)),
      files[name].sha256,
      `Set WORKBENCH_ENGINE_ROOT to a built pdf-figures ${engineVersion} checkout.`,
    );
  return { root: detectorRoot, manifest: createHash('sha256').update(manifest).digest('hex') };
}

assert.equal(await sha256(file), hash);
assert.equal(await sha256(second), secondHash);
const shipping = openZip(xpi);
verifyEngine(shipping);
assert.ok(
  !shipping.names.some((name) => /\.(?:onnx|wasm|bin)$/iu.test(name)),
  'The only shipped XPI must contain no model binary or WASM',
);
const { size: archiveBytes } = await stat(xpi);
assert.ok(archiveBytes < 2 * 1024 * 1024, 'Single XPI exceeded 2 MiB');
const archiveHash = await sha256(xpi);
const reference = preciseSuite ? await cpuReference(shipping) : undefined;
const home = await mkdtemp(join(tmpdir(), 'neo-reader-test-'));
const profile = join(home, 'profile');
const data = join(home, 'data');
const fixtures = join(home, 'fixtures');
const cache = join(profile, 'zotero-neo', 'paper-workbench', hash);
const pack = {
  path: join(home, `v${assets.version}.bin`),
  name: `v${assets.version}.bin`,
  ...assets.pack,
  modelBytes: assets.model.bytes,
  modelSha256: assets.model.sha256,
  wasmSha256: assets.wasm.sha256,
};
const modelFile = (profilePath) => join(profilePath, 'zotero-neo', 'models', pack.name);
const results = {
  version,
  archiveHash,
  archiveBytes,
  runs: [],
  requests: 0,
  cancelled: 0,
  parity: {},
};
const equationProfile = join(home, 'equation-profile');
const equationData = join(home, 'equation-data');
let sources;
// Only the ORT capability experiment adds a test worker to a disposable XPI.
const installPath = threadProbe ? join(home, 'thread-experiment.xpi') : xpi;
async function prepareExperiment() {
  const directory = join(home, 'experiment');
  for (const name of shipping.names) {
    const path = resolve(directory, name);
    assert.ok(path.startsWith(join(directory, '/')));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, shipping.read(name));
  }
  await writeFile(
    join(directory, 'content/engine/thread-probe.mjs'),
    await readFile(join(import.meta.dirname, 'thread-probe.mjs')),
  );
  zipDirectory(directory, installPath);
  results.probeArchiveHash = await sha256(installPath);
}

async function installPack(profilePath) {
  const destination = modelFile(profilePath);
  await mkdir(dirname(destination), { recursive: true });
  await copyFile(pack.path, destination);
  return destination;
}

function respondWithPack(req, res) {
  const scenario = req.url?.slice('/model/'.length);
  if (req.method !== 'GET' || !['corrupt', 'valid', 'slow'].includes(scenario)) {
    results.modelHTTP.unexpected++;
    res.writeHead(404).end();
    return;
  }
  const trace = { scenario, completed: false };
  results.modelHTTP.requests.push(trace);
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': pack.bytes,
    'Cache-Control': 'no-store',
  });
  res.on('finish', () => {
    trace.completed = true;
  });
  res.on('close', () => {
    trace.closed = true;
  });
  // The slow response delivers a real prefix, then stays open until the UI cancels it.
  // Corruption has the exact published length so truncation cannot satisfy the hash test.
  const start = scenario === 'corrupt' ? 1 : 0;
  if (start) res.write(Buffer.of(corruptedFirstByte));
  const source = createReadStream(pack.path, {
    start,
    end: scenario === 'slow' ? 512 * 1024 - 1 : pack.bytes - 1,
  });
  res.on('close', () => source.destroy());
  source.on('error', (error) => res.destroy(error));
  source.pipe(res, { end: scenario !== 'slow' });
}

let corruptedFirstByte;
const local = createServer(async (req, res) => {
  if (modelManager) return respondWithPack(req, res);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString();
  if (releaseRun) return equationRequest(req, res, body, results);
  if (
    req.method !== 'POST' ||
    req.url !== '/v1/chat/completions' ||
    !/^Bearer offline-test-[0-9a-f-]{36}$/u.test(req.headers.authorization ?? '') ||
    !body.includes('data:image/png;base64,') ||
    !body.includes('Paper context') ||
    body.includes('offline-test-')
  ) {
    res.writeHead(400).end();
    return;
  }
  results.requests++;
  // Intentionally omit all Access-Control-Allow-* headers. No browser provider or real API key.
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
  function emit(text, finish = false) {
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: finish ? 'stop' : null }], ...(finish ? { usage: { prompt_tokens: 113, completion_tokens: 28 } } : {}) })}\n\n`,
    );
  }
  res.on('close', () => {
    if (!res.writableEnded) results.cancelled++;
  });
  emit('## Key findings\nLocal streaming proof. Measurement reference is visible.');
  if (results.requests === 1) return;
  await delay(300);
  if (!res.destroyed) {
    emit(
      '\n## Variables and baselines\nThe baseline is shown.\n## Evidence and caveats\nLocal protocol only.',
    );
    emit('', true);
    res.end('data: [DONE]\n\n');
  }
});

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const closed = once(server, 'close');
  server.close();
  await closed;
  return port;
}

async function run(restart, attachment, stage) {
  const separate = stage === 'equations' || stage === 'trail-gc';
  const currentProfile = separate ? equationProfile : profile;
  const currentData = separate ? equationData : data;
  const trackProbe = modelProbe
    ? exerciseModelManager
    : upgrade
      ? exerciseUpgrade
      : stage === 'equations'
        ? `(h) => { h.verifyTables = () => (${verifyTables})(h); return (${exerciseEquations})(h); }`
        : releaseRun
          ? exerciseBatch
          : 'null';
  const legacy = stage === 'legacy';
  const port = await freePort();
  const args = [
    '-no-remote',
    '-profile',
    currentProfile,
    '-purgecaches',
    '-start-debugger-server',
    String(port),
  ];
  const child = spawn(executable, args, {
    detached: process.platform !== 'win32',
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, 'config'),
      XDG_CACHE_HOME: join(home, 'cache'),
      XDG_DATA_HOME: join(home, 'share'),
      MOZ_CRASHREPORTER_DISABLE: '1',
    },
    stdio: 'ignore',
  });
  const tree = visual ? sampleTree(child.pid) : null;
  let exited = false;
  const exit = once(child, 'exit').then(() => {
    exited = true;
  });
  let client;
  try {
    client = await Promise.race([
      connectRDP(port, 60, 300),
      exit.then(() => {
        throw new Error('Zotero closed before startup');
      }),
    ]);
    const descriptor = await client.request({ to: 'root', type: 'getProcess', id: 0 }, 5000);
    const target = await client.request(
      { to: descriptor.processDescriptor.actor, type: 'getTarget' },
      5000,
    );
    const actor = target.process.consoleActor;
    const options = {
      profile: currentProfile,
      data: currentData,
      stage,
      sources,
      engineVersion: legacy ? '4.2.0' : release.engineVersion,
      manifestHash: reference?.manifest,
      modelFile: modelFile(currentProfile),
      pack,
      quickOnly,
      fixtures,
      cache,
      hash,
      audit,
      modelProbe,
      version: legacy ? '1.0.0-rc.1' : version,
      modelEndpoint: `http://127.0.0.1:${local.address().port}/model`,
      xpi: legacy ? previousXpi : installPath,
      threadProbe,
      wasmFault,
      figureXpi,
      file,
      second,
      secondHash,
      restart,
      attachment,
      endpoint: `http://127.0.0.1:${local.address().port}/v1`,
    };
    const response = await client.evaluate(
      actor,
      `(${exercise})(${sendProbeMouse},${JSON.stringify(options)},${createMeter},${jumpTrail ? exerciseJumpTrail : visual || modelProbe ? exerciseVisuals : 'null'},${trackProbe}).then(JSON.stringify, e=>JSON.stringify({failure:String(e), location:e.stack?.split('\\n').slice(0,8)}))`,
      stage === 'batch' ? 720000 : 360000,
    );
    const result = JSON.parse(response);
    if (result.failure) throw new Error(`${result.failure}\n${result.location?.join('\n')}`);
    if (tree) {
      result.tree = tree.range();
      for (const scan of result.scans) scan.tree = tree.range(scan.start, scan.end);
      if (result.single) result.single.tree = tree.range(result.single.start, result.single.end);
      if (result.batch) result.batch.tree = tree.range(result.batch.start, result.batch.end);
      if (result.stress) result.stress.tree = tree.range(result.stress.start, result.stress.end);
      for (const name of result.captures) {
        assert.match(name, /^[0-9]{2}-[a-z-]+$/);
        const png = await readFile(join(fixtures, `${name}.png`));
        await writeFile(join(audit, `${name}.png`), png);
      }
    }
    for (const [key, value] of Object.entries(result.images)) {
      assert.match(key, /^2[0-9]-zotero-[a-z]+$/);
      await writeFile(join(audit, `${key}.png`), Buffer.from(value, 'base64'));
    }
    delete result.images;
    results.runs.push(result);
    console.log(JSON.stringify(result));
    await client.evaluate(
      actor,
      `Services.wm.getMostRecentWindow('navigator:browser').setTimeout(()=>Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit),100); true`,
      5000,
    );
    const closed = await Promise.race([exit.then(() => true), delay(18000, false, { ref: false })]);
    assert.equal(closed, true, 'Zotero did not finish a normal shutdown');
    return result;
  } finally {
    tree?.close();
    client?.disconnect();
    if (!exited && child.pid) {
      if (process.platform === 'win32') child.kill();
      else process.kill(-child.pid, 'SIGTERM');
      await exit;
    }
  }
}

try {
  if (threadProbe) await prepareExperiment();
  if (!quickOnly && !jumpTrail) {
    writePaperModelPack(modelPath, pack.path);
    assert.equal(await sha256(pack.path), pack.sha256);
  }
  if (modelManager) {
    const stream = createReadStream(pack.path, { start: 0, end: 0 });
    for await (const piece of stream) corruptedFirstByte = piece[0] ^ 1;
    results.modelHTTP = { requests: [], unexpected: 0 };
    sources = await prepareTrackH(detectorRoot, profile, sha256);
  } else if (wasmFault) {
    const file = await open(await installPack(profile), 'r+');
    try {
      // Break the WASM header inside an otherwise exact-length external pack.
      await file.write(Buffer.of(0xff), 0, 1, pack.modelBytes);
    } finally {
      await file.close();
    }
  } else if (!quickOnly && !upgrade && !jumpTrail) {
    await installPack(profile);
  }
  if (figureXpi) {
    results.figureXpiHash = await sha256(figureXpi);
    assert.equal(
      results.figureXpiHash,
      '14a1f9b2bc6ac9aae6038b3707b3c51fdea08e757ce91f2160fd26cce68f58f9',
    );
  }
  if (upgrade) {
    results.previousHash = await sha256(previousXpi);
    assert.equal(
      results.previousHash,
      '6cff325c9e347fb3328369b96c6c74070a90a014df1df5b80e248f81e7b5737b',
      'Expected Track G full XPI',
    );
  }
  await Promise.all(
    [audit, profile, data, fixtures].map((path) => mkdir(path, { recursive: true })),
  );
  const prefs = {
    'extensions.zotero.dataDir': data,
    'extensions.zotero.useDataDir': true,
    'extensions.zoteroWinWordIntegration.skipInstallation': true,
    'extensions.zoteroOpenOfficeIntegration.skipInstallation': true,
    'extensions.zoteroMacWordIntegration.skipInstallation': true,
    'extensions.zotero.firstRun2': false,
    'extensions.zotero.firstRun': false,
    'devtools.debugger.remote-enabled': true,
    'devtools.debugger.remote-websocket': false,
    'devtools.debugger.force-local': true,
    'devtools.debugger.prompt-connection': false,
    'extensions.experiments.enabled': true,
    'extensions.autoDisableScopes': 0,
    'xpinstall.signatures.required': false,
    'extensions.update.enabled': false,
    'app.update.auto': false,
    'extensions.zotero.sync.autoSync': false,
    'extensions.zotero.streaming.enabled': false,
    // Prevent startup notifications resizing the Reader in the middle of a pointer gesture.
    'extensions.zotero.sync.reminder.setUp.enabled': false,
    'extensions.zotero.sync.reminder.autoSync.enabled': false,
    'extensions.zotero.showPostUpgradeBanner': false,
    'network.proxy.type': 1,
    'network.proxy.http': '127.0.0.1',
    'network.proxy.http_port': 9,
    'network.proxy.ssl': '127.0.0.1',
    'network.proxy.ssl_port': 9,
    'network.proxy.no_proxies_on': 'localhost, 127.0.0.1',
    'extensions.zotero-neo.paper-workbench.exportDirectory': fixtures,
    'ui.systemUsesDarkTheme': 0,
    'extensions.zotero-neo.appearance.theme': 'light',
  };
  await writeFile(
    join(profile, 'user.js'),
    Object.entries(prefs)
      .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
      .join('\n') + '\n',
  );
  if (releaseRun || jumpTrail) {
    await Promise.all([mkdir(equationProfile), mkdir(equationData)]);
    await writeFile(
      join(equationProfile, 'user.js'),
      (await readFile(join(profile, 'user.js'), 'utf8')).replace(
        JSON.stringify(data),
        JSON.stringify(equationData),
      ),
    );
  }
  if (jumpTrail) {
    // Reuse real Gecko indexes, not a mock of the engine. GC comparisons require
    // identical cards, crops and page counts in two fresh, offline profiles.
    const indexes = resolve(process.env.WORKBENCH_TRAIL_INDEXES ?? join(root, 'build/ui-audit'));
    results.indexes = {};
    for (const [name, docHash] of [
      ['paper-06', hash],
      ['paper-04', secondHash],
    ]) {
      const source = join(indexes, `${name}.gecko.json`);
      const index = JSON.parse(await readFile(source, 'utf8'));
      assert.equal(index.docHash, docHash);
      assert.equal(index.engineVersion, release.engineVersion);
      assert.equal(index.mode, 'precise');
      results.indexes[name] = await sha256(source);
      for (const target of [profile, equationProfile]) {
        const dir = join(target, 'zotero-neo', 'paper-workbench', docHash);
        await mkdir(dir, { recursive: true });
        await copyFile(source, join(dir, `index.${docHash}.json`));
      }
    }
  }
  if (releaseRun) {
    sources = await prepareTrackH(detectorRoot, equationProfile, sha256);
    results.protocol = [];
    results.release = { ...release, manifest: reference.manifest, packSha256: pack.sha256 };
    await installPack(equationProfile);
    assert.equal(await sha256(archivePath), release.sha256);
  }
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  if (jumpTrail) {
    const dark = await run(false, undefined, 'trail-gc');
    for (const group of [dark.collection, dark.unload]) {
      assert.ok(group.observed > 0);
      assert.equal(group.retained, 0);
    }
    assert.deepEqual(dark.errors, []);
  }
  if (releaseRun) {
    const first = await run(false, undefined, 'equations');
    assert.equal(results.requests, 2);
    await run(true, first.attachment, 'equations');
    await verifyEquationFiles(equationProfile, sources, results);
  }
  // Isolate both RSS measurements from import, control tests and the other
  // arm's Reader/preview caches. Same profile, collection, XPI and PDF bytes.
  const initial = await run(
    false,
    undefined,
    jumpTrail
      ? 'trail'
      : upgrade
        ? 'legacy'
        : releaseRun
          ? 'controls'
          : modelProbe
            ? 'model'
            : undefined,
  );
  if (upgrade) {
    await installPack(profile);
    const updated = await run(true, initial.attachment, 'upgrade');
    assert.equal(updated.override.before, initial.override.before);
    assert.equal(updated.override.after, initial.override.before);
  }
  if (releaseRun) {
    const reader = await run(true, initial.attachment, 'reader');
    const batch = await run(true, initial.attachment, 'batch');
    assert.equal(batch.override.before, reader.override.before);
  }
  if (modelManager) {
    const { requests, unexpected } = results.modelHTTP;
    assert.equal(unexpected, 0);
    assert.deepEqual(
      requests.map(({ scenario, completed, closed }) => [scenario, completed, closed]),
      [
        ['corrupt', true, true],
        ['valid', true, true],
        ['slow', false, true],
        ['slow', false, true],
      ],
    );
    assert.equal(initial.model.download.sha256, pack.sha256);
    assert.equal(initial.model.import.sha256, pack.sha256);
    assert.ok(initial.collection.observed > 0 && initial.collection.retained === 0);
    assert.equal(initial.memory.remainingWorkers, 0);
    assert.deepEqual(initial.errors, []);
    assert.deepEqual(await readdir(dirname(modelFile(profile))), []);
  }
  if (preciseSuite) {
    const edits = join(cache, `overrides.${hash}.json`);
    const indexFile = join(cache, `index.${hash}.json`);
    const index = JSON.parse(await readFile(indexFile, 'utf8'));
    assert.equal(index.schemaVersion, '1.0');
    assert.equal(index.mode, 'precise');
    assert.equal(index.engineVersion, release.engineVersion);
    assert.equal(index.docHash, hash);
    assert.ok(index.items.some((item) => item.mentions.length));
    if (!visual) {
      const saved = JSON.parse(await readFile(edits, 'utf8'));
      assert.equal(saved.entries[0].history.length, 1);
      assert.ok(initial.correctedPoints > 0, 'Edit did not change the PDF-space subject box');
      assert.equal(results.cancelled, 1, 'The first stream must have been aborted');
      assert.equal(results.requests, 2);
      assert.ok(
        (await readdir(fixtures)).some((name) =>
          name.startsWith(`regression.${hash.slice(0, 12)}.`),
        ),
      );
    }
    if (releaseRun) {
      assert.equal(results.requests, 2, 'Indexing must be offline');
      for (const id of ['m01', 'm08', 'm09']) {
        const h = sources[id].hash;
        const path = join(profile, 'zotero-neo/paper-workbench', h, `index.${h}.json`);
        const raw = JSON.parse(await readFile(path));
        assert.equal(raw.mode, 'precise');
        assert.equal(raw.engineVersion, release.engineVersion);
        assert.equal(raw.docHash, h);
        await writeFile(join(audit, `${id}.gecko.json`), JSON.stringify(raw, null, 2) + '\n', {
          mode: 0o600,
        });
      }
    } else {
      const before = await sha256(indexFile);
      await run(true, initial.attachment);
      assert.equal(await sha256(indexFile), before, 'Cache hit rewrote the detection index');
      assert.equal(
        results.requests,
        visual ? 0 : 2,
        'Cache hit unexpectedly contacted the provider',
      );
    }
    if (!visual) {
      assert.deepEqual(JSON.parse(await readFile(edits, 'utf8')).entries, []);
      for (const path of [
        ...(await readdir(cache)).map((f) => join(cache, f)),
        join(profile, 'prefs.js'),
        join(profile, 'zotero-neo-startup.log'),
        join(profile, 'logins.json'),
      ])
        assert.ok(
          !(await readFile(path, 'utf8')).includes('offline-test-'),
          'A test credential escaped secure storage',
        );
    }
    const other = join(
      profile,
      'zotero-neo',
      'paper-workbench',
      secondHash,
      `index.${secondHash}.json`,
    );
    for (const [name, pdf, native] of [
      ['paper-06', file, index],
      ['paper-04', second, JSON.parse(await readFile(other, 'utf8'))],
    ]) {
      assert.equal(native.engineVersion, release.engineVersion);
      assert.equal(native.docHash, await sha256(pdf));
      await writeFile(join(audit, `${name}.gecko.json`), JSON.stringify(native, null, 2) + '\n', {
        mode: 0o600,
      });
      results.parity[name] = await compareWithCpu({
        pdf,
        index: native,
        engineRoot: reference.root,
        modelPath,
        outputDirectory: audit,
        name,
      });
      console.log(name, results.parity[name]);
    }
  } else assert.equal(results.requests, 0);
  if (jumpTrail) {
    assert.deepEqual(initial.errors, []);
    await writeFile(join(audit, 'index.html'), jumpTrailAudit(results));
  } else if (releaseRun) await writeReleaseAudit(audit, results);
  else if (visual && !upgrade) await writeVisualAudit(audit, results);
  else if (preciseSuite) await writeAudit();
  const report = jumpTrail
    ? 'zotero-jump-trail.json'
    : threadProbe
      ? 'gecko-threads.json'
      : upgrade
        ? 'zotero-upgrade.json'
        : wasmFault
          ? 'zotero-wasm-fault.json'
          : modelManager
            ? 'zotero-model-manager.json'
            : quickOnly
              ? 'zotero-quick.json'
              : withFigure
                ? 'zotero-dual-plugin.json'
                : 'zotero-acceptance.json';
  await writeFile(join(audit, report), JSON.stringify(results, null, 2) + '\n');
  for (const [name, comparison] of Object.entries(results.parity))
    assert.ok(comparison.pass, `${name} drifted from Node CPU: ${comparison.detailsPath}`);
  const modelRequests = results.modelHTTP?.requests.length ?? 0;
  console.log(
    `Zotero ${initial.version}: ${results.runs.flatMap((r) => r.checks).length} host checks; ${modelRequests} local model requests, ${results.requests} local BYOK requests, ${results.cancelled} cancelled BYOK streams, 0 paid.`,
  );
} finally {
  local.closeAllConnections();
  local.close();
  await rm(home, { force: true, recursive: true });
}
