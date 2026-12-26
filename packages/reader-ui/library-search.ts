import type { LibraryPaper } from '../../src/core/visual-library.ts';
import { visualLabel } from '../../src/core/visual-label.ts';
import type { Kind, VisualItem } from './model.ts';

export interface LibraryFilters {
  collection: string;
  tag: string;
  from: number | null;
  to: number | null;
  kind: Kind | '';
}

const fieldMask = { title: 1, label: 2, caption: 4, footnote: 8, discussion: 16 } as const;
type Field = keyof typeof fieldMask;
const fields = Object.keys(fieldMask) as Field[];

export interface LibraryQuery {
  terms: readonly RegExp[];
  highlights: RegExp;
}

export interface LibraryHit {
  item: VisualItem;
  fields: number;
}

export interface LibraryMatch {
  paper: LibraryPaper;
  hits: LibraryHit[];
}

interface ExcerptPart {
  text: string;
  marked?: true;
}

export interface LibraryExcerpt {
  field: Field;
  parts: ExcerptPart[];
}

export function libraryQuery(value: string): LibraryQuery | null {
  const words = [...new Set(value.trim().split(/\s+/u).filter(Boolean))];
  if (!words.length) return null;
  const literals = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return {
    terms: literals.map((literal) => new RegExp(literal, 'iu')),
    highlights: new RegExp(literals.sort((a, b) => b.length - a.length).join('|'), 'giu'),
  };
}

export function publicationYear(value: string): number | null {
  const year = value.trim();
  return /^\d{4}$/u.test(year) && year !== '0000' ? Number(year) : null;
}

export function paperTitle(paper: LibraryPaper, fallback: string): string {
  return paper.title.trim() || fallback;
}

export function paperDetails(paper: LibraryPaper): string {
  const list = [paper.author.trim(), paper.year.trim(), paper.venue.trim()];
  return list.filter(Boolean).join(' · ');
}

export function libraryFacets(papers: readonly LibraryPaper[]) {
  const collections = new Map<string, string>();
  const tags = new Set<string>();
  const years = new Set<number>();
  for (const paper of papers) {
    for (const collection of paper.collections) collections.set(collection.id, collection.name);
    for (const tag of paper.tags) if (tag) tags.add(tag);
    const year = publicationYear(paper.year);
    if (year !== null) years.add(year);
  }
  return {
    collections: [...collections].sort(
      (a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]),
    ),
    tags: [...tags].sort((a, b) => a.localeCompare(b)),
    years: [...years].sort((a, b) => a - b),
  };
}

function captions(item: VisualItem, term: RegExp): boolean {
  return (
    term.test(item.caption) || item.subpanels.some(({ caption }) => !!caption && term.test(caption))
  );
}

function discussion(mention: VisualItem['mentions'][number]): string {
  return mention.sentence?.trim() || mention.context.trim() || mention.text;
}

export function filterLibrary(
  papers: readonly LibraryPaper[],
  filters: LibraryFilters,
  query: LibraryQuery | null,
): LibraryMatch[] {
  const { collection, tag, from, to, kind } = filters;
  if (from !== null && to !== null && from > to) return [];
  const result: LibraryMatch[] = [];
  for (const paper of papers) {
    if (collection && !paper.collections.some(({ id }) => id === collection)) continue;
    if (tag && !paper.tags.includes(tag)) continue;
    if (from !== null || to !== null) {
      const year = publicationYear(paper.year);
      if (year === null || (from !== null && year < from) || (to !== null && year > to)) continue;
    }
    const titleHits = query?.terms.map((term) => term.test(paper.title));
    const hits: LibraryHit[] = [];
    for (const item of paper.items) {
      if (kind && item.kind !== kind) continue;
      let mask = 0;
      if (query && titleHits) {
        const label = visualLabel(item);
        for (let i = 0; i < query.terms.length; i++) {
          const term = query.terms[i];
          let sources = 0;
          if (titleHits[i]) sources |= fieldMask.title;
          if (term.test(label)) sources |= fieldMask.label;
          if (captions(item, term)) sources |= fieldMask.caption;
          if (item.footnotes.some((footnote) => term.test(footnote))) sources |= fieldMask.footnote;
          if (item.mentions.some((mention) => term.test(discussion(mention))))
            sources |= fieldMask.discussion;
          if (!sources) {
            mask = 0;
            break;
          }
          mask |= sources;
        }
        if (!mask) continue;
      }
      hits.push({ item, fields: mask });
    }
    if (hits.length) result.push({ paper, hits });
  }
  return result;
}

export function excerptCount(mask: number): number {
  let count = 0;
  for (; mask; mask &= mask - 1) count++;
  return count;
}

function snippets(text: string, query: LibraryQuery): ExcerptPart[] {
  const value = text.trim().replace(/\s+/gu, ' ');
  let first = value.length;
  let firstEnd = 0;
  let last = 0;
  for (const term of query.terms) {
    const match = term.exec(value);
    if (!match) continue;
    if (match.index < first) {
      first = match.index;
      firstEnd = match.index + match[0].length;
    } else if (match.index === first) {
      firstEnd = Math.max(firstEnd, match.index + match[0].length);
    }
    last = Math.max(last, match.index + match[0].length);
  }
  if (first === value.length) return [];
  let start = Math.max(0, first - 22);
  let end = Math.min(
    value.length,
    Math.max(start + 94, first + Math.min(last - first, 114), firstEnd),
  );
  // Do not start or end an excerpt between the halves of a Unicode character.
  if (/[\uDC00-\uDFFF]/u.test(value.charAt(start))) start--;
  if (/[\uDC00-\uDFFF]/u.test(value.charAt(end))) end++;
  const excerpt = value.slice(start, end);
  const parts: ExcerptPart[] = [];
  if (start) parts.push({ text: '…' });
  let offset = 0;
  for (const match of excerpt.matchAll(query.highlights)) {
    if (match.index > offset) parts.push({ text: excerpt.slice(offset, match.index) });
    parts.push({ text: match[0], marked: true });
    offset = match.index + match[0].length;
  }
  if (offset < excerpt.length) parts.push({ text: excerpt.slice(offset) });
  if (end < value.length) parts.push({ text: '…' });
  return parts;
}

export function libraryExcerpts(
  paper: LibraryPaper,
  hit: LibraryHit,
  query: LibraryQuery,
): LibraryExcerpt[] {
  const { item } = hit;
  const excerpts: LibraryExcerpt[] = [];
  for (const field of fields) {
    if (!(hit.fields & fieldMask[field])) continue;
    let best = '';
    let bestScore = 0;
    const consider = (text: string) => {
      if (!text || bestScore === query.terms.length) return;
      let score = 0;
      for (const term of query.terms) if (term.test(text)) score++;
      if (score > bestScore) {
        best = text;
        bestScore = score;
      }
    };
    switch (field) {
      case 'title':
        consider(paper.title);
        break;
      case 'label':
        consider(visualLabel(item));
        break;
      case 'caption':
        consider(item.caption);
        for (const panel of item.subpanels) consider(panel.caption ?? '');
        break;
      case 'footnote':
        for (const footnote of item.footnotes) consider(footnote);
        break;
      case 'discussion':
        for (const mention of item.mentions) consider(discussion(mention));
        break;
    }
    excerpts.push({ field, parts: snippets(best, query) });
  }
  return excerpts;
}
