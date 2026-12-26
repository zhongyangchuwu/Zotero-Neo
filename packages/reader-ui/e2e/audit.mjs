import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const directory = fileURLToPath(new URL('../../../build/ui-audit/', import.meta.url));
const titles = {
  '25-zotero-progress': 'Zotero 11 · 实时检测与回廊',
  '26-zotero-panels': 'Zotero 11 · 双语图注与子图聚焦',
  '27-zotero-table': 'Zotero 11 · 长表与表注',
  '28-zotero-model': 'Zotero 11 · 离线权重与校验',
  '29-zotero-fallback': 'Zotero 11 · 轻量版缺权重与本地降级',
  '01-main-light': '阅读器 · 浅色',
  '02-main-dark': '阅读器 · 深色',
  '03-mention-preview': '正文引用预览',
  '04-pinned-dock': '多图对照',
  '05-lightbox': '多面板检视',
  '06-editor': '原页改框',
  '07-byok-settings': 'BYOK 设置',
  '08-vlm-consent': '整页发送确认',
  '09-vlm-proposal': '坐标差异',
  '10-byok-reading': '结合正文精读',
  '11-gallery': '图表回廊',
  '12-table-400': '统计长表与表注 · 400%',
  '13-preview-top': '正文预览 · 上边缘',
  '14-preview-bottom': '正文预览 · 下边缘',
  '15-preview-left': '正文预览 · 左边缘',
  '16-preview-right': '正文预览 · 右边缘',
  '17-narrow-pins': '窄面板 · 图表对照',
  '18-narrow-gallery': '窄面板 · 图表回廊',
  '19-host-theme': '宿主主题颜色',
  '20-zotero-reader': 'Zotero 阅读器',
  '21-zotero-pins': 'Zotero 图表对照',
  '22-zotero-gallery': 'Zotero 图表回廊',
  '23-zotero-editor': 'Zotero 原页改框',
  '24-zotero-dark': 'Zotero 深色主题',
};

export async function capture(page, name) {
  await mkdir(directory, { recursive: true });
  await page.screenshot({
    path: join(directory, `${name}.png`),
    animations: 'disabled',
    scale: 'device',
  });
  await writeAudit(directory);
}

export async function writeAudit(auditDirectory = directory) {
  await mkdir(auditDirectory, { recursive: true });
  const files = new Set(await readdir(auditDirectory));
  const links = Object.entries(titles)
    .filter(([id]) => files.has(`${id}.png`))
    .map(
      ([id, title]) =>
        `<a href="${id}.png"><img src="${id}.png" alt="${title}" loading="lazy"><span>${title}</span></a>`,
    )
    .join('\n');
  await writeFile(
    join(auditDirectory, 'index.html'),
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>图表工作台 · 视觉审计</title>
  <style>body{font:14px system-ui;max-width:1450px;margin:auto;padding:2rem;background:#f7f8fa;color:#27333e}h1{font-size:21px}p{color:#536376}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,410px),1fr));gap:18px}a{border:1px solid #dce1e6;border-radius:7px;overflow:hidden;background:white;color:inherit;text-decoration:none}img{display:block;width:100%;height:auto;border-bottom:1px solid #dce1e6}span{display:block;padding:10px 14px;font-weight:600}</style>
  <h1>图表工作台 · 视觉审计</h1><p>Web 与 Zotero 原生宿主截图尺寸各异；选择截图查看原图。Web 模型面板使用本机测试服务。</p><main>${links}</main></html>`,
  );
}
