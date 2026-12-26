import { createReadStream, existsSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const root = dirname(fileURLToPath(import.meta.url));
const repo = resolve(root, '../..');
const sibling = resolve(repo, '..');
const detector = resolve(process.env.WORKBENCH_DETECTOR ?? join(sibling, 'pdf-figures'));
const vault = resolve(process.env.WORKBENCH_VAULT ?? join(sibling, 'figure-lab/Vault/dev'));
const detections = resolve(
  process.env.WORKBENCH_DETECTIONS ?? join(detector, 'build/v31/dev-run-dev-final31'),
);
const runtime = resolve(process.env.WORKBENCH_DATA ?? join(repo, 'build/reader-ui-data'));
const pdfjs = join(root, 'node_modules/pdfjs-dist');
const limit = 8 * 1024 * 1024;

const presets = [
  {
    id: 'paper-06',
    title: 'An integral method for estimating wall friction velocity',
    detail: 'Bilingual captions · multi-panel figures',
    language: 'zh',
    startPage: 5,
    benchmarkId: 'zhj-lxxb-2025-1-67578dfeca140b6c847082af',
    path: 'r00000002/pdf/5a3e73e2ef7601839a7856679f7708076a26753d619f490355a8d14c7e848fb6.pdf',
  },
  {
    id: 'paper-04',
    title: 'Assessment of hematologic indices in children with type 1 diabetes',
    detail: 'Long tables · statistical footnotes',
    language: 'en',
    startPage: 2,
    benchmarkId: 'sci3000-e85340cc76504e5cba361a058223eed1',
    path: 'r00000001/pdf/30f412be58eb8a8d73eca27f4daa8d755f7a89ebe66bcfac83928b46dc2d7718.pdf',
  },
  {
    id: 'paper-11',
    title: 'Transient hepatic reconstitution of trophic factors enhances aged immunity',
    detail: 'Dense multi-panel figures · long discussion',
    language: 'en',
    startPage: 0,
    benchmarkId: 'pmc-PMC12893904',
    path: 'r00000001/pdf/7509e643dfa91c061ada74dadac9c707fe08247d43fe3104261b46c2d573c3cf.pdf',
  },
];

function reply(res, code, json) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(json));
}

function file(req, res, path, type) {
  let size;
  try {
    const info = statSync(path);
    if (!info.isFile()) return reply(res, 404, { error: 'File not found' });
    size = info.size;
  } catch (error) {
    if (error.code === 'ENOENT')
      return reply(res, 404, { error: `Missing local file: ${basename(path)}` });
    throw error;
  }
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': size,
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') return res.end();
  const stream = createReadStream(path);
  res.once('close', () => stream.destroy());
  stream.once('error', (error) => res.destroy(error));
  stream.pipe(res);
}

async function localApi(req, res, next) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const path = url.pathname;
  if (path.startsWith('/pdfjs/')) {
    const asset = /^\/pdfjs\/(cmaps|standard_fonts|wasm|iccs)\/([\w.-]+)$/.exec(path);
    if (!asset || !['GET', 'HEAD'].includes(req.method) || ['.', '..'].includes(asset[2])) {
      return reply(res, 404, { error: 'Unknown PDF asset' });
    }
    return file(
      req,
      res,
      join(pdfjs, asset[1], asset[2]),
      asset[2].endsWith('.wasm')
        ? 'application/wasm'
        : asset[2].endsWith('.mjs')
          ? 'application/javascript'
          : 'application/octet-stream',
    );
  }
  if (!path.startsWith('/workbench-api/')) return next();
  if (path === '/workbench-api/papers' && req.method === 'GET') {
    return reply(
      res,
      200,
      presets.map(({ path, ...paper }) => ({
        ...paper,
        available:
          existsSync(join(vault, path)) && existsSync(join(detections, `${paper.id}.figures.json`)),
      })),
    );
  }
  const asset = /^\/workbench-api\/papers\/(paper-\d\d)\/(pdf|detection)$/.exec(path);
  if (asset && ['GET', 'HEAD'].includes(req.method)) {
    const paper = presets.find((p) => p.id === asset[1]);
    if (!paper) return reply(res, 404, { error: 'Unknown preset' });
    return asset[2] === 'pdf'
      ? file(req, res, join(vault, paper.path), 'application/pdf')
      : file(req, res, join(detections, `${paper.id}.figures.json`), 'application/json');
  }
  const entry =
    /^\/workbench-api\/json\/(overrides\.[a-f0-9]{64}\.json|analysis\.[a-zA-Z0-9.-]{1,180}\.json)$/.exec(
      path,
    );
  if (!entry) return reply(res, 404, { error: 'Unknown workbench resource' });
  const target = join(runtime, entry[1]);
  if (req.method === 'GET') {
    try {
      return reply(res, 200, JSON.parse(await readFile(target, 'utf8')));
    } catch (error) {
      if (error.code === 'ENOENT') return reply(res, 404, null);
      throw error;
    }
  }
  const origin = req.headers.origin;
  if (
    req.method !== 'PUT' ||
    origin !== `http://${req.headers.host}` ||
    req.headers['sec-fetch-site'] === 'cross-site' ||
    req.headers['content-type'] !== 'application/json'
  ) {
    return reply(res, 403, { error: 'Local same-origin JSON writes only' });
  }
  if (Number(req.headers['content-length']) > limit)
    return reply(res, 413, { error: 'JSON too large' });
  const parts = [];
  let length = 0;
  for await (const part of req) {
    length += part.length;
    if (length > limit) return reply(res, 413, { error: 'JSON too large' });
    parts.push(part);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    return reply(res, 400, { error: 'Invalid JSON' });
  }
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, target);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  reply(res, 200, { saved: true });
}

function workbenchMiddleware(server) {
  server.middlewares.use((req, res, next) => {
    localApi(req, res, next).catch((error) => {
      server.config.logger.error(String(error));
      if (res.headersSent) res.destroy(error);
      else reply(res, 500, { error: 'Local workbench storage could not be accessed' });
    });
  });
}

export default defineConfig({
  root,
  base: './',
  server: {
    host: '127.0.0.1',
    port: 4178,
    fs: { strict: true, allow: [root, resolve(repo, 'src/core/paper-port.ts')] },
  },
  preview: { host: '127.0.0.1', port: 4178 },
  build: { outDir: join(repo, 'build/reader-ui'), emptyOutDir: true },
  plugins: [
    {
      name: 'local-paper-workbench',
      configureServer: workbenchMiddleware,
      configurePreviewServer: workbenchMiddleware,
    },
  ],
});
