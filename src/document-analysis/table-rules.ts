import {
  documentCaptionIdentity,
  type LocalFigurePage,
  type LocalFigureText,
  type LocalRuleRect,
} from '@zotero-neo/pdf-figures/source/local-rules/index.js';

// A section divider has data immediately on both sides in the same columns.
// A header, a blank gap or a nearby footer is not a continuation of the grid.
function continuesRows(rule: LocalRuleRect, cells: readonly LocalFigureText[]): boolean {
  // PDF.js expands painted bounds; glyph boxes may touch the stroke's ink.
  const y = (rule[1] + rule[3]) / 2;
  let first: number | undefined;
  for (const {
    rect: [left, bottom, right],
    fontSize,
  } of cells) {
    const slack = fontSize / 2;
    if (left < rule[0] || right > rule[2] || bottom < y || bottom - y > slack) continue;
    if (
      !cells.some(
        ({ rect, fontSize: size }) =>
          rect[0] >= rule[0] &&
          rect[2] <= rule[2] &&
          Math.abs(rect[0] - left) <= slack &&
          rect[3] <= y &&
          y - rect[3] <= slack &&
          Math.abs(size - fontSize) <= fontSize * 0.1,
      )
    )
      continue;
    if (first === undefined) first = left;
    else if (Math.abs(left - first) >= 2 * fontSize) return true;
  }
  return false;
}

/** pdf-figures 4.3 stops at the first proved grid. Keep outer rules but omit
 * interior separators where repeated numeric columns continue across the line. */
export function tableLayoutPage(page: LocalFigurePage): LocalFigurePage {
  if (page.graphics.length < 3) return page;
  const captions = page.text.filter(({ text }) => documentCaptionIdentity(text)?.kind === 'table');
  if (!captions.length) return page;
  const spans = new Map<string, LocalRuleRect[]>();
  for (const rule of page.graphics) {
    if (
      !captions.some(
        ({ rect, fontSize }) =>
          rule[0] <= rect[0] &&
          rule[2] >= rect[2] &&
          rule[3] - rule[1] <= fontSize * 0.3 &&
          rule[2] - rule[0] >= fontSize * 5,
      )
    )
      continue;
    const key = `${rule[0]}:${rule[2]}`;
    const span = spans.get(key);
    if (span) span.push(rule);
    else spans.set(key, [rule]);
  }
  let cells: LocalFigureText[] | undefined;
  const dividers = new Set<LocalRuleRect>();
  for (const rules of spans.values()) {
    if (rules.length < 3) continue;
    rules.sort((a, b) => b[3] - a[3]);
    cells ??= page.text.filter(({ text }) => /^\s*[+−-]?\d/u.test(text));
    for (let i = 1; i < rules.length - 1; i++) {
      const rule = rules[i]!;
      if (continuesRows(rule, cells)) dividers.add(rule);
    }
  }
  return dividers.size
    ? { ...page, graphics: page.graphics.filter((r) => !dividers.has(r)) }
    : page;
}
