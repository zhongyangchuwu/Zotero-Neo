import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const sections = [
  [
    '跨插件 API 与完整表注',
    [
      ['26-api-comparison', 'openComparison · 指定两篇论文和对比组'],
      ['22-table-six-directory', 'Table VI · 阅读器目录展开表注'],
      ['23-table-seven-gallery', 'Table VII · 单篇回廊'],
      ['24-note-six', 'Table VI · 原生笔记中的完整表注'],
      ['25-note-seven', 'Table VII · 原生笔记中的完整表注'],
      ['27-matrix-six', 'Table VI · 对比矩阵'],
      ['28-matrix-seven', 'Table VII · 对比矩阵'],
    ],
  ],
  [
    '批量队列',
    [
      ['01-confirm', '文献多选 · 默认保留已完成的索引'],
      ['02-running', '后台索引 · 当前篇目和页码'],
      ['03-paused', '暂停 · 在页边界等待'],
      ['04-resumed', '恢复 · 继续同一份 PDF'],
      ['05-cancelled', '跳过首篇后，取消剩余任务'],
      ['06-collection-force', '集合 · 显式选择强制重建'],
      ['20-live-library', '队列运行中 · 刚完成的论文进入图表库'],
      ['21-completed', '五篇完成 · 损坏的附件单独列出'],
    ],
  ],
  [
    '公式与原生笔记',
    [
      ['07-equation-hover', 'paper-06 · 正文「式 (4)」矢量预览'],
      ['08-equation-directory', '阅读器侧栏 · 仅显示公式'],
      ['09-equation-gallery', '单篇回廊 · 无题注公式卡片'],
      ['10-latex-confirmation', '确认前 · 实际裁图、目标、用量及费用预估'],
      ['11-latex-stream', '本机 OpenAI 协议 · 首个流式片段'],
      ['12-latex-result', '纯 LaTeX · 行内与独立公式复制'],
      ['13-equation-note', 'Zotero 子笔记 · 原图与代码并存'],
      ['14-go-to-page', '原生 Go to Page'],
      ['15-equation-jump', '精确回跳第 5 页 · 公式框高亮'],
    ],
  ],
  [
    '跨论文对比',
    [
      ['16-library-equations', '跨论文图表库 · 筛出 paper-06 的 18 个公式'],
      ['17-library-latex', '本机 Gemini 协议 · 从图表库识别'],
      ['18-equation-matrix', '矩阵 · 按类型筛选，不改动分组'],
      ['19-restart-cache', '重启 · 本地缓存命中，新增用量为零'],
    ],
  ],
];

export async function writeReleaseAudit(audit, results) {
  const [equations, restarted, controls, reader, queue] = results.runs;
  assert.ok(restarted.restart && !equations.restart && !controls.restart);
  assert.ok(reader.restart && queue.restart && queue.stage === 'batch');
  assert.deepEqual(reader.attachment, queue.attachment);
  assert.equal(results.requests, 2);
  const { single } = reader;
  const { batch, scans } = queue;
  assert.deepEqual(
    equations.scans.map((s) => s.pages.length),
    [14, 12],
  );
  assert.equal(equations.formulas.equations, 18);
  assert.equal(equations.formulas.mentions, 36);
  assert.equal(equations.note.annotations, 0);
  assert.equal(restarted.memory.inferenceWorkers, 0);
  for (const surface of ['directory', 'gallery', 'matrix', 'note'])
    assert.equal(equations.tables[surface], 7);
  assert.equal(equations.tables.annotations, 0);
  assert.equal(equations.api.cells, 38);
  assert.equal(queue.apiQueue.admitted.queued, 1);
  assert.equal(queue.apiQueue.busy.queued, 0);
  assert.equal(queue.apiQueue.cached.queued, 0);
  const threads = equations.scans[0].pipeline.threads;
  for (const { pipeline } of [...equations.scans, single, ...scans]) {
    assert.equal(pipeline.engineVersion, results.release.engineVersion);
    assert.equal(pipeline.threads, threads);
    assert.equal(pipeline.threads, pipeline.isolated && pipeline.sharedArrayBuffer ? 2 : 1);
  }
  assert.ok(scans.every((row) => row.heap === 2141 * 65536));
  assert.ok(batch.feed.every((entry) => entry.visible));
  assert.equal(scans.length, 5);
  assert.equal(batch.sessions, 1);
  assert.equal(new Set(scans.map((row) => row.pipeline.sessionId)).size, 1);
  assert.equal(batch.releasedHeap, 0);
  assert.ok(
    batch.peakMiB <= single.peakMiB,
    `Batch RSS ${batch.peakMiB} exceeds single Reader high water ${single.peakMiB}`,
  );
  assert.ok(
    batch.tree.peakMiB <= single.tree.peakMiB,
    `Batch tree RSS ${batch.tree.peakMiB} exceeds single Reader high water ${single.tree.peakMiB}`,
  );
  const tracked = [
    equations.collection,
    ...equations.libraries,
    restarted.collection,
    ...restarted.libraries,
    controls.queueObjects,
    reader.collection,
    ...queue.libraries,
    queue.queueObjects,
    queue.apiObjects,
  ];
  for (const entry of tracked) assert.ok(entry.observed > 0 && entry.retained === 0);
  for (const run of results.runs) {
    assert.equal(run.errors.length, 0);
    assert.equal(run.memory.remainingWorkers, 0);
  }
  const checks = results.runs.reduce((total, r) => total + r.checks.length, 0);
  const observed = tracked.reduce((n, entry) => n + entry.observed, 0);
  results.tracked = { observed, retained: tracked.reduce((n, entry) => n + entry.retained, 0) };
  const captures = new Set(results.runs.flatMap((r) => r.captures));
  const gallery = [];
  for (const [section, images] of sections) {
    const cards = [];
    for (const [name, label] of images) {
      assert.ok(captures.has(name), `Screenshot not captured by this XPI: ${name}`);
      const png = await readFile(join(audit, `${name}.png`));
      const width = png.readUInt32BE(16),
        height = png.readUInt32BE(20);
      assert.ok(width >= 1600 && height >= 1000, `Small screenshot: ${name}`);
      cards.push(
        `<a class="card" href="${name}.png"><img loading="lazy" width="${width}" height="${height}" src="${name}.png" alt="${label}"><span>${label}</span></a>`,
      );
    }
    gallery.push(`<h2>${section}</h2><section>${cards.join('\n')}</section>`);
  }
  const rows = [...equations.scans, ...scans].map(
    (r, i) =>
      `<tr><td>${i < 2 ? 'Reader' : `批量 ${i - 1}`}</td><td><a href="${r.name}.gecko.json">${r.name}</a></td><td>${r.pages.length}</td><td>${r.firstMs ?? '—'}</td><td>${r.elapsedMs}</td><td>${r.peakMiB}</td><td>${r.tree.peakMiB}</td><td>${r.tree.lastMiB}</td><td>${r.heap ? (r.heap / 1048576).toFixed(1) : '—'}</td></tr>`,
  );
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Zotero Neo ${results.version} · 真机验收</title>
<style>*{box-sizing:border-box}body{max-width:1380px;margin:auto;padding:clamp(14px,3vw,44px);font:15px/1.6 system-ui;color:#172b3e;background:#f6f8fa}h1{margin:.1em 0;font-size:clamp(24px,3vw,34px)}h2{margin:1.6em 0 .6em;font-size:21px}small{color:#14655c;font-weight:700;letter-spacing:.08em}p{max-width:94ch;color:#364b60}a{color:#096657}code{overflow-wrap:anywhere}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,510px),1fr));gap:20px}.card,.metrics{border:1px solid #dce4e9;border-radius:10px;background:white;overflow:hidden}.card{text-decoration:none;color:inherit}.card:hover,.card:focus-visible{outline:2px solid #327a71}.card span{display:block;padding:.8em 1em;font-weight:550}img{display:block;width:100%;height:auto;border-bottom:1px solid #e1e6ed}.metrics{overflow:auto}table{border-collapse:collapse;width:100%;white-space:nowrap;font-variant-numeric:tabular-nums}th,td{text-align:right;border-bottom:1px solid #e7edf0;padding:.55em 1em}th{background:#eff5f5}td:nth-child(-n+2),th:nth-child(-n+2){text-align:left}</style></head><body>
<small>ZOTERO NEO ${results.version} / LINUX · XVFB</small><h1>图表、公式与跨论文对比</h1>
<p>Zotero ${queue.version} · Gecko ${queue.gecko} · 引擎 ${queue.engine.version} · ${threads} 线程 · ${checks} 项真机检查 · ${captures.size} 张原生截图，点击查看原图。<a href="zotero-acceptance.json">完整记录</a> · <a href="gecko-threads.json">线程探测</a> · <a href="zotero-model-manager.json">模型管理</a> · <a href="zotero-wasm-fault.json">外部资产损坏</a></p>
<p>空文库导入 PDF，无预置检测结果。paper-06 本地检出 18 个公式、36 条引用。paper-04 的 7 条表注逐字对照目录、回廊、对比矩阵和原生笔记。外部插件接口打开两篇文献共 ${equations.api.cells} 个条目。</p>
<p>队列使用全新文库，先处理损坏件，再连续索引五篇不同的论文。五篇共用一个 ONNX Session；每篇单独销毁 PDF 和画布。m01 第 16 页五张作者头像均未入库；m09 图 11 确认 8 个子板，m08 图 9 确认 4 个。</p>
<div class="metrics"><table><thead><tr><th>模式</th><th>原始索引</th><th>页数</th><th>首条 ms</th><th>总计 ms</th><th>主进程峰值</th><th>进程树峰值</th><th>进程树篇末</th><th>WASM 线性内存</th></tr></thead><tbody>${rows.join('\n')}</tbody></table></div>
<p>Reader 从点击到首个可见条目、索引完成。批量按篇计时，首条为首个非空检测结果；整队列从开始到首篇提交 ${batch.firstCommitMs} ms，全部完成 ${batch.elapsedMs} ms。</p>
<p>内存单位 MiB。主进程每 16 ms 采样，进程树每 100 ms 累计 RSS，跨进程共享页重复计数。独立冷启的五篇队列峰值 ${batch.peakMiB} / ${batch.tree.peakMiB} MiB；五次线性内存采样均为 2141 页，结束后 ${batch.releasedHeap} 字节。追踪 ${observed} 个对象，残留 0；控制台错误 0。</p>
<p>只有经确认的两次 LaTeX 转写使用 127.0.0.1 上的模拟 SSE 响应，分别验证 OpenAI、Gemini 协议。重启后命中本地缓存，无付费调用。</p>
<p>单一 XPI（${(results.archiveBytes / 1048576).toFixed(2)} MiB）SHA-256：<code>${results.archiveHash}</code><br>引擎 ZIP SHA-256：<code>${results.release.sha256}</code><br>独立模型包 SHA-256：<code>${results.release.packSha256}</code></p>
${gallery.join('\n')}</body></html>`;
  await writeFile(join(audit, 'index.html'), html);
}
