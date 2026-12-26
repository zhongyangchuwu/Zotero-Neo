import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Linux RSS sum includes shared pages in every process. Do not compare it to parent-only RSS. */
export function sampleTree(root) {
  const readings = [];
  let pending = false;
  let error;
  function sample() {
    if (pending || error) return;
    pending = true;
    execFile('ps', ['-e', '-o', 'pid=,ppid=,rss='], (failure, output) => {
      pending = false;
      if (failure) {
        error = failure;
        return;
      }
      const children = new Map();
      const memory = new Map();
      for (const line of output.trim().split('\n')) {
        const [pid, parent, rss] = line.trim().split(/\s+/).map(Number);
        memory.set(pid, rss);
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(pid);
      }
      if (!memory.has(root)) return;
      const group = [root];
      let kib = 0;
      for (const pid of group) {
        kib += memory.get(pid);
        for (const child of children.get(pid) ?? []) group.push(child);
      }
      readings.push({ at: Date.now(), kib, count: group.length });
    });
  }
  sample();
  const timer = setInterval(sample, 100);
  return {
    close: () => clearInterval(timer),
    range(start = 0, end = Infinity) {
      if (error) throw error;
      const items = readings.filter(({ at }) => at >= start && at <= end);
      assert.ok(items.length, 'Missing Zotero process-tree memory sample');
      const peak = items.reduce((max, current) => (current.kib > max.kib ? current : max));
      const mib = ({ kib }) => Math.round(kib / 102.4) / 10;
      return {
        samples: items.length,
        beforeMiB: mib(items[0]),
        peakMiB: mib(peak),
        processes: peak.count,
        lastMiB: mib(items.at(-1)),
      };
    },
  };
}

const titles = {
  '01-panel': '图 2(c) · 只导出选中子图',
  '02-native-note': 'Zotero 原生子笔记 · 双语题注与正文讨论',
  '03-departure': '回跳前 · PDF 第 2 页',
  '04-go-to-page': '笔记图片 · Go to Page',
  '05-highlight': '回跳后 · 第 8 页子图 (c) 高亮',
  '06-table': 'Table VII · 高清图片与原始编号',
  '07-footnote': 'Table VII · 完整表注与第 6 页讨论',
  '08-batch': '回廊多选 · 不附正文讨论',
  '09-annotation': '仅手动触发 · 创建 Zotero 图片批注',
  '10-library': '跨论文图表库 · 瀑布流',
  '11-columns': '按论文分栏 · 作者、年份与期刊',
  '12-search': '正文讨论检索 · 命中高亮',
  '13-choice': '把子图加入对比组',
  '14-matrix': '按研究维度对齐两篇论文的表 1',
  '15-magnifier': '高分辨率单元格放大镜',
  '16-review': '独立综述笔记 · 维度、图像与引用',
  '17-review-jump': '综述笔记 · 原文回跳高亮',
  '18-restart': '重启 Zotero · 恢复矩阵、单元格与视图',
  '19-scale': '大库滚动 · 按可视区加载',
};

export async function writeVisualAudit(audit, results) {
  const [cold, restored] = results.runs;
  assert.deepEqual(restored.layout, cold.layout, 'Comparison layout changed across restart');
  assert.equal(cold.memory.maxSessions, 1, 'Expected precisely one simultaneous ONNX worker');
  assert.equal(restored.memory.inferenceWorkers, 0, 'Restoring layout must not start inference');
  assert.equal(results.requests, 0);
  const entries = [];
  for (const [name, title] of Object.entries(titles)) {
    const png = await readFile(join(audit, `${name}.png`));
    assert.ok(
      png.readUInt32BE(16) >= 1600 && png.readUInt32BE(20) >= 1000,
      `Small screenshot ${name}`,
    );
    assert.ok(
      results.runs.some((r) => r.captures.includes(name)),
      `Stale screenshot ${name}`,
    );
    entries.push(
      `<a href="${name}.png"><img loading="lazy" src="${name}.png" alt="${title}">${title}</a>`,
    );
  }
  const scans = cold.scans
    .map(
      (s) =>
        `<tr><td>${s.name}</td><td>${s.pages.length}</td><td>${s.elapsedMs}</td><td>${Math.round(s.pipeline.overlapMs)}</td><td>${s.peakMiB}</td><td>${s.tree.peakMiB}</td><td>${s.maxTimerGapMs}</td></tr>`,
    )
    .join('');
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Neo · Zotero 11 图表工作台验收</title>
<style>body{font:15px/1.55 system-ui;margin:auto;max-width:1500px;padding:2rem;color:#203040;background:#f8f9fa}h1{font-size:23px}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,540px),1fr));gap:1.25rem}main a{background:white;border:1px solid #d6dce3;border-radius:7px;text-decoration:none;overflow:hidden;padding:0 0 .75rem;color:inherit;text-align:center}img{display:block;width:100%;margin-bottom:.6rem}th,td{font-variant-numeric:tabular-nums;text-align:right;padding:.4rem 1rem;border-bottom:1px solid #ddd}table{border-collapse:collapse}section{overflow:auto}</style>
<h1>Neo 图表工作台 · Zotero ${cold.version}</h1><p>Linux / Xvfb · 独立 Profile · ${entries.length} 张原生窗口截图，点击查看原图 · <a href="zotero-acceptance.json">测试记录与坐标</a></p>
<section><table><thead><tr><th>PDF</th><th>页数</th><th>索引 ms</th><th>预取与推理重叠 ms</th><th>主进程峰值 MiB</th><th>进程树峰值 MiB</th><th>主线程计时器最大间隔 ms</th></tr></thead>${scans}</table></section>
<p>每篇复用两个模型输入缓冲区和一个画布。另测 paper-04 重建索引时的 WASM 线性内存：首轮 ${(cold.heap.first / 1048576).toFixed(1)} MiB，后续 ${(cold.heap.later / 1048576).toFixed(1)} MiB，取消后 ${cold.heap.released} 字节。取消耗时 ${cold.heap.delayMs} ms，原索引未变。</p>
<p>单 ONNX 会话。进程树为每 100 ms 采样的 RSS 总和，包含进程间重复计算的共享页。大库使用两篇原始 PDF 的 ${restored.stress.attachments} 份真实 Zotero 附件，共 ${restored.stress.total} 张图表，同一 PDF 共享索引。</p><main>${entries.join('\n')}</main></html>`;
  await writeFile(join(audit, 'index.html'), html);
}
