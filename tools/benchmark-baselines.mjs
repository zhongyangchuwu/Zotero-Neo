import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { measureBaseline } from './baseline-probe.mjs';
import { connectRDP, sendProbeMouse } from './dev-rdp-client.mjs';
import { sampleTree } from './visual-audit.mjs';
import { createMeter } from './workbench-meter.mjs';
import { openZip, zipDirectory } from './zip.mjs';

const root = resolve(import.meta.dirname, '..');
const { values } = parseArgs({
  options: { 'evidence-only': { type: 'boolean' }, only: { type: 'string' } },
});
assert.ok(!values.only || ['figure', 'neo'].includes(values.only), '--only expects figure or neo');
const env = process.env;
const output = resolve(env.BASELINE_OUTPUT ?? join(root, 'build/ui-audit-v1.0.0/baselines.json'));
const vault = resolve(env.WORKBENCH_VAULT ?? join(root, '../figure-lab/Vault/dev'));
const assets = resolve(env.WORKBENCH_ENGINE_ROOT ?? join(root, '../pdf-figures'), 'build');
const executable = env.ZOTERO_NEO_ZOTERO_EXE;
const modelSha = '6c25a56caf796a074e26def15eea9018686836155fd9e15e5e0950e9c08a4cac';
const modelMember =
  'chrome/content/models/darknoah99/DocLayout-YOLO-DocStructBench-onnx/doclayout-yolo-docstructbench-q8-6c25a56c.onnx';
const figure = {
  kind: 'figure',
  name: 'Figure 1.0.9',
  version: '1.0.9',
  id: 'zoterofigure@polygon.org',
  xpi: resolve(
    env.BASELINE_FIGURE_XPI ?? join(assets, 'zotero-figure/run/assets/zotero-figure-v1.0.9.xpi'),
  ),
  sha256: '14a1f9b2bc6ac9aae6038b3707b3c51fdea08e757ce91f2160fd26cce68f58f9',
};
const neo = {
  kind: 'neo',
  name: 'Neo Track E v4.1 single',
  version: '1.0.0-rc.1',
  id: 'zotero-neo@zotero-neo',
  sha256: '8627ede003e49bef367d24bd331fe9204f03d42507dc596b821f106576d5f720',
};
const oldLight = {
  path: resolve(env.BASELINE_NEO_LIGHT_XPI ?? join(assets, 'v43/baseline/zotero-neo.xpi')),
  sha256: 'c559f2dd73015286ec9e5a7a5e222968858fa11c62921e58108994149bf9c9ed',
};
const oldEngine = {
  path: resolve(env.BASELINE_V41_ENGINE ?? join(assets, 'v41/engine-browser.zip')),
  sha256: '767c8fc4c2924e1ad2d8c8582f9ac51ecb0eb49f09884440d5e51dd652ebe73f',
};
const papers = [
  {
    name: 'paper-06',
    pages: 14,
    source: 'r00000002',
    sha256: '5a3e73e2ef7601839a7856679f7708076a26753d619f490355a8d14c7e848fb6',
  },
  {
    name: 'paper-04',
    pages: 12,
    source: 'r00000001',
    sha256: '30f412be58eb8a8d73eca27f4daa8d755f7a89ebe66bcfac83928b46dc2d7718',
  },
].map(({ source, ...paper }) => ({
  ...paper,
  file: join(vault, source, 'pdf', `${paper.sha256}.pdf`),
}));

const fromRoot = (path) => relative(root, path);
async function json(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}
async function verify(path, expected) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  assert.equal(hash.digest('hex'), expected, `Wrong SHA-256 for ${path}`);
}
function provenance(path, sha256) {
  return { path: fromRoot(path), sha256 };
}

async function prepareArchive(host, home) {
  if (host === figure || env.BASELINE_NEO_XPI) {
    const xpi = host === figure ? figure.xpi : resolve(env.BASELINE_NEO_XPI);
    await verify(xpi, host.sha256);
    return { xpi, archive: { method: 'verified archived XPI', ...provenance(xpi, host.sha256) } };
  }
  await Promise.all([
    verify(oldLight.path, oldLight.sha256),
    verify(oldEngine.path, oldEngine.sha256),
  ]);
  const light = openZip(oldLight.path);
  const engine = openZip(oldEngine.path);
  const engineRoot = 'content/engine/';
  const prefix = 'engine-browser/';
  for (const member of engine.names) {
    if (member.endsWith('/')) continue;
    assert.ok(member.startsWith(prefix), `Unexpected v4.1 ZIP member ${member}`);
    assert.ok(
      light.read(engineRoot + member.slice(prefix.length)).equals(engine.read(member)),
      `Archived Track E host engine differs from pinned v4.1: ${member}`,
    );
  }
  const modelPath = env.WORKBENCH_MODEL && resolve(env.WORKBENCH_MODEL);
  if (!modelPath) await verify(figure.xpi, figure.sha256);
  const model = modelPath ? await readFile(modelPath) : openZip(figure.xpi).read(modelMember);
  assert.equal(createHash('sha256').update(model).digest('hex'), modelSha, 'Wrong model SHA-256');
  const config = engineRoot + 'config.json';
  const overrides = JSON.parse(light.read(config));
  assert.deepEqual(overrides, { bundled: false, sha256: modelSha, bytes: model.length });
  const staged = join(home, 'addon');
  for (const name of light.names) {
    if (name.endsWith('/')) continue;
    const path = join(staged, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      name === config ? JSON.stringify({ ...overrides, bundled: true }) : light.read(name),
    );
  }
  await writeFile(join(staged, engineRoot, 'model.onnx'), model);
  const xpi = join(home, 'neo-track-e-full.xpi');
  zipDirectory(staged, xpi);
  await verify(xpi, neo.sha256); // Exact historical full XPI or fail; no unverified substitution.
  return {
    xpi,
    archive: {
      method:
        'byte-identical deterministic reconstruction verified against archived Track E acceptance SHA-256',
      sha256: neo.sha256,
      light: provenance(oldLight.path, oldLight.sha256),
      engine: provenance(oldEngine.path, oldEngine.sha256),
      model: modelPath
        ? provenance(modelPath, modelSha)
        : {
            ...provenance(figure.xpi, figure.sha256),
            member: modelMember,
            memberSha256: modelSha,
          },
      acceptanceReceipt: 'build/ui-audit-e/zotero-acceptance.json',
    },
  };
}

async function priorEvidence() {
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    inputs: papers.map(({ file, ...paper }) => ({ ...paper, path: fromRoot(file) })),
    measurement: {
      order: papers.map(({ name }) => name),
      isolation:
        'One new Zotero 11 process, profile and library per add-on. No saved results. Both PDFs cold; paper-04 follows paper-06 in the same process (application/model may be warm).',
      firstVisibleResultMs:
        'Pointer press to the first labeled, actionable detection card hit-testable in the Reader viewport. Progress, raw detections, and placeholders alone are not results; a thumbnail is not required.',
      totalColdMs:
        'Pointer press to native completion: saved-results status and no active action (Figure), or completed WASM index and Reader reference indexing ready (Neo).',
      peakMainRssMiB:
        'Gecko memory reporter resident RSS, sampled at 16 ms from press to native completion.',
      peakProcessTreeRssMiB:
        'Peak sum of Zotero and its descendants from ps every 100 ms over the same interval; shared pages counted per process, short peaks may be missed.',
      network:
        'Fresh no-sync profile; Gecko HTTP/HTTPS proxy points at a closed local port. No user account, network models or API key. This is not OS-level network isolation.',
    },
    baselines: [figure, neo].map(({ kind, name, version, sha256 }) => ({
      kind,
      name,
      version,
      archiveSha256: sha256,
      status: 'not-run',
      scans: [],
    })),
    historicalEvidence: [],
  };
  for (const { name } of papers) {
    const path = join(root, `build/figure-trial/${name}-metrics.json`);
    const evidence = await json(path).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!evidence) continue;
    assert.ok(
      evidence.first?.count > 0 && /^Analyzing document\s+100%\s+Saved /.test(evidence.first.stage),
      `Unexpected Figure receipt ${path}`,
    );
    report.historicalEvidence.push({
      baseline: figure.name,
      name,
      path: fromRoot(path),
      archiveSha256: figure.sha256,
      session: '01a2b0d8-f0fb-729f-ba2b-54853c6883e3',
      firstResultCardObservedMs: evidence.first.ms,
      totalColdMs: evidence.elapsed,
      peakMainRssMiB: evidence.peak,
      peakProcessTreeRssMiB: null,
      limitations:
        'Original Zotero 11 trial verified the stock XPI. Gecko resident RSS was sampled during DOM polling; card count and native completion changed together. Card count was not independently hit-tested. The trial captured screenshots during the scan and did not sample tree RSS.',
    });
  }
  const path = join(root, 'build/ui-audit-e/zotero-acceptance.json');
  const trackE = await json(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (trackE) {
    assert.equal(
      trackE.archiveHash,
      neo.sha256,
      'Track E receipt does not identify the expected full XPI',
    );
    const native = trackE.runs.find((run) => !run.restart && run.scans?.length);
    for (const scan of native?.scans ?? []) {
      if (!papers.some(({ name }) => name === scan.name)) continue;
      report.historicalEvidence.push({
        baseline: neo.name,
        name: scan.name,
        path: fromRoot(path),
        archiveSha256: trackE.archiveHash,
        zotero: { version: native.version, build: native.build, gecko: native.gecko },
        firstVisibleResultMs: null,
        totalColdMs: scan.elapsedMs,
        peakMainRssMiB: scan.peakMiB,
        peakProcessTreeRssMiB: scan.tree.peakMiB,
        limitations:
          'Original Track E acceptance scan timing begins just before the indexing click; its process-tree window also includes Reader setup and post-scan cleanup. Page progress does not prove a visible result.',
      });
    }
  }
  return report;
}

async function writeReport(report) {
  await mkdir(dirname(output), { recursive: true });
  const temp = `${output}.${process.pid}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(report, null, 2) + '\n');
    await rename(temp, output);
  } finally {
    await rm(temp, { force: true });
  }
}

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}
const stopping = new AbortController();

async function runNative(home, host, xpi) {
  const profile = join(home, 'profile');
  const data = join(home, 'data');
  await Promise.all([mkdir(profile), mkdir(data)]);
  const prefs = {
    'extensions.zotero.dataDir': data,
    'extensions.zotero.useDataDir': true,
    'extensions.zoteroWinWordIntegration.skipInstallation': true,
    'extensions.zoteroOpenOfficeIntegration.skipInstallation': true,
    'extensions.zoteroMacWordIntegration.skipInstallation': true,
    'extensions.zotero.firstRun': false,
    'extensions.zotero.firstRun2': false,
    'extensions.zotero.sync.autoSync': false,
    'extensions.zotero.streaming.enabled': false,
    'extensions.zotero.sync.reminder.setUp.enabled': false,
    'extensions.zotero.sync.reminder.autoSync.enabled': false,
    'extensions.zotero.showPostUpgradeBanner': false,
    'extensions.update.enabled': false,
    'extensions.autoDisableScopes': 0,
    'app.update.auto': false,
    'xpinstall.signatures.required': false,
    'devtools.debugger.remote-enabled': true,
    'devtools.debugger.remote-websocket': false,
    'devtools.debugger.force-local': true,
    'devtools.debugger.prompt-connection': false,
    'network.proxy.type': 1,
    'network.proxy.http': '127.0.0.1',
    'network.proxy.http_port': 9,
    'network.proxy.ssl': '127.0.0.1',
    'network.proxy.ssl_port': 9,
    'network.proxy.no_proxies_on': 'localhost, 127.0.0.1',
    'intl.locale.requested': 'en-US',
    'ui.systemUsesDarkTheme': 0,
    'extensions.zotero-neo.appearance.theme': 'light',
  };
  await writeFile(
    join(profile, 'user.js'),
    Object.entries(prefs)
      .map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});`)
      .join('\n') + '\n',
  );
  const port = await freePort();
  stopping.signal.throwIfAborted();
  const child = spawn(
    resolve(executable),
    ['-no-remote', '-profile', profile, '-purgecaches', '-start-debugger-server', String(port)],
    {
      detached: true,
      env: {
        ...env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, 'config'),
        XDG_CACHE_HOME: join(home, 'cache'),
        XDG_DATA_HOME: join(home, 'share'),
        MOZ_CRASHREPORTER_DISABLE: '1',
      },
      stdio: 'ignore',
    },
  );
  const exit = once(child, 'exit');
  // Both spawn and exit waiters hear launch errors. The spawn waiter reports them.
  void exit.catch(() => {});
  let client;
  let tree;
  function stop(signal) {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  const interrupt = () => stop('SIGTERM');
  stopping.signal.addEventListener('abort', interrupt, { once: true });
  try {
    await once(child, 'spawn');
    tree = sampleTree(child.pid);
    client = await Promise.race([
      connectRDP(port, 60, 300).then((connection) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          connection.disconnect();
          throw new Error('Zotero exited during RDP connection');
        }
        return connection;
      }),
      exit.then(([code, signal]) => {
        throw new Error(`Zotero exited before RDP (${signal ?? code})`);
      }),
    ]);
    const descriptor = await client.request({ to: 'root', type: 'getProcess', id: 0 }, 5000);
    const target = await client.request(
      { to: descriptor.processDescriptor.actor, type: 'getTarget' },
      5000,
    );
    const actor = target.process.consoleActor;
    const { kind, id, version } = host;
    const options = JSON.stringify({ kind, id, version, papers, profile, data, xpi });
    const result = JSON.parse(
      await client.evaluate(
        actor,
        `(${measureBaseline})(${sendProbeMouse},${createMeter},${options}).then(JSON.stringify, e => JSON.stringify({failure:{message:String(e),stack:e.stack},scans:[]}))`,
        450_000,
      ),
    );
    for (const scan of result.scans) {
      const { peakMiB, samples, processes } = tree.range(scan.start, scan.end);
      scan.peakProcessTreeRssMiB = peakMiB;
      scan.processTreeSamples = samples;
      scan.processesAtPeak = processes;
    }
    await client.evaluate(
      actor,
      `Services.wm.getMostRecentWindow('navigator:browser').setTimeout(() => Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit), 100); true`,
      5000,
    );
    result.normalShutdown = await Promise.race([
      exit.then(([code]) => code === 0),
      delay(18_000, false, { ref: false }),
    ]);
    return result;
  } finally {
    stopping.signal.removeEventListener('abort', interrupt);
    tree?.close();
    client?.disconnect();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      stop('SIGTERM');
      const closed = await Promise.race([
        exit.then(() => true),
        delay(3000, false, { ref: false }),
      ]);
      if (!closed) {
        stop('SIGKILL');
        await exit;
      }
    }
  }
}

if (!values['evidence-only']) {
  assert.ok(
    process.platform === 'linux' && executable,
    'Set ZOTERO_NEO_ZOTERO_EXE to the Linux Zotero 11 executable and use a visible desktop or Xvfb.',
  );
  await Promise.all(papers.map(({ file, sha256 }) => verify(file, sha256)));
}
const report = await priorEvidence();
await writeReport(report);
for (const [index, host] of [figure, neo].entries()) {
  if (values.only && values.only !== host.kind) continue;
  const baseline = report.baselines[index];
  const home = await mkdtemp(join(tmpdir(), `neo-baseline-${host.kind}-`));
  const interrupt = () => stopping.abort(new Error('Baseline run interrupted'));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const { xpi, archive } = await prepareArchive(host, home);
    baseline.archive = archive;
    if (values['evidence-only']) {
      baseline.status = 'archive-verified';
    } else {
      console.log(`Measuring ${host.name}: paper-06 then paper-04`);
      Object.assign(baseline, await runNative(home, host, xpi));
      baseline.status = baseline.failure || !baseline.normalShutdown ? 'incomplete' : 'measured';
      if (baseline.status === 'incomplete') {
        process.exitCode = 1;
        console.error(
          `${host.name}: ${baseline.failure?.message ?? 'Zotero did not shut down normally'}`,
        );
      }
    }
  } catch (error) {
    baseline.status = 'failed';
    baseline.failure = { message: String(error) };
    process.exitCode = 1;
    console.error(`${host.name}: ${error.message}`);
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    await rm(home, { force: true, recursive: true });
    await writeReport(report);
  }
  if (stopping.signal.aborted) {
    process.exitCode = 1;
    break;
  }
}
console.log(output);
