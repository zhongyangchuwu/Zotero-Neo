import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { brokenSiteLinks } from '../../.vitepress/check-links';

it('rejects unpublished resources and stale anchors in deployed pages', () => {
  const out = mkdtempSync(join(tmpdir(), 'neo-site-'));
  try {
    mkdirSync(join(out, 'docs'));
    writeFileSync(join(out, 'index.html'), '<a href="docs/read.html#%E5%9B%BE">图</a>');
    writeFileSync(join(out, 'screen.png'), 'image');
    writeFileSync(
      join(out, 'docs/read.html'),
      `<h2 id="图">图</h2><a href="#图">本节</a><a href="/site/">首页</a>
       <a href="https://example.org/LICENSE">上游许可</a><img src="../screen.png?v=2">
       <a href="../LICENSE">许可</a><a href="../manifest.json">清单</a>
       <a href="../candidate.json">更新</a><a href="../index.html#旧标题">旧标题</a>
       <img src="/screen.png"><track src="captions.vtt">`,
    );
    expect(brokenSiteLinks(out, '/site/')).toEqual(
      [
        '../LICENSE',
        '../manifest.json',
        '../candidate.json',
        '../index.html#旧标题',
        '/screen.png',
        'captions.vtt',
      ].map((target) => `docs/read.html -> ${target}`),
    );
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
