import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, sep } from 'node:path';

/** Check actual Pages output, not Markdown slugs or files that only exist in the checkout. */
export function brokenSiteLinks(outDir: string, base: string): string[] {
  const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
    JSDOM: { fragment(html: string): { querySelectorAll(css: string): Iterable<Element> } };
  };
  const root = new URL(base, 'https://docs.invalid');
  const files = new Set(
    readdirSync(outDir, { withFileTypes: true, recursive: true })
      .filter((file) => file.isFile())
      .map((file) => relative(outDir, join(file.parentPath, file.name)).split(sep).join('/')),
  );
  const anchors = new Map<string, Set<string>>();
  const links: { from: string; text: string; url: URL }[] = [];
  for (const file of files) {
    if (!file.endsWith('.html')) continue;
    const dom = JSDOM.fragment(readFileSync(join(outDir, file), 'utf8'));
    anchors.set(file, new Set(Array.from(dom.querySelectorAll('[id]'), (el) => el.id)));
    // Historical records may refer to earlier versions. Public links *into* them still have to work.
    if (file.startsWith('docs/internal/')) continue;
    const page = new URL(file, root);
    for (const el of dom.querySelectorAll('a[href],img[src],video[src],source[src],track[src]')) {
      const text = el.getAttribute('href') ?? el.getAttribute('src')!;
      const url = new URL(text, page);
      if (url.origin === root.origin) links.push({ from: file, text, url });
    }
  }
  const broken: string[] = [];
  for (const { from, text, url } of links) {
    const path = decodeURIComponent(url.pathname.slice(root.pathname.length));
    const file = path.endsWith('/') || !path ? `${path}index.html` : path;
    const fragment = decodeURIComponent(url.hash.slice(1));
    if (
      !url.pathname.startsWith(root.pathname) ||
      !files.has(file) ||
      (fragment && file.endsWith('.html') && !anchors.get(file)?.has(fragment))
    )
      broken.push(`${from} -> ${text}`);
  }
  return broken;
}
