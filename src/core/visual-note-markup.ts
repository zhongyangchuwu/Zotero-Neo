import type { Mention } from '../../packages/reader-ui/model';
import { escapeHTML } from './html';
import { visualLabel } from './visual-label';
import type { NotePlan, NoteVisual } from './visual-library';

interface NoteCitation {
  uris: [string];
  itemData: Record<string, unknown>;
  title: string;
}

export interface EmbeddedVisual {
  key: string;
  attachmentURI: string;
  citation: NoteCitation;
  latex?: string;
}

export function visualPosition({ item, box }: NoteVisual) {
  return { pageIndex: item.pageIndex, rects: [box] };
}

function encodedAttribute(value: unknown): string {
  return escapeHTML(encodeURIComponent(JSON.stringify(value)));
}

function multiline(text: string): string {
  return escapeHTML(text.trim()).replace(/\r\n?|\n/gu, '<br />');
}

function discussionMarkup(mentions: Mention[]): string {
  const quotes = new Map<string, Set<number>>();
  for (const mention of mentions) {
    const quote = (mention.sentence?.trim() || mention.context.trim()).replace(/\s+/gu, ' ');
    if (!quote || quote === mention.text.trim()) continue;
    let pages = quotes.get(quote);
    if (!pages) quotes.set(quote, (pages = new Set()));
    pages.add(mention.pageIndex + 1);
  }
  if (!quotes.size) return '';
  const list = Array.from(quotes, ([quote, pages]) => {
    const numbered = [...pages].sort((a, b) => a - b).join(', ');
    return `<li>“${escapeHTML(quote)}” (${pages.size === 1 ? 'p.' : 'pp.'} ${numbered})</li>`;
  });
  return `<p><strong>Discussion</strong></p><ul>${list.join('')}</ul>`;
}

/** The persisted Zotero note schema, including navigation metadata without an annotation item. */
export function visualNoteMarkup(
  plan: NotePlan,
  images: ReadonlyMap<NoteVisual, EmbeddedVisual>,
): string {
  const html: string[] = [];
  const sources = new Map<string, Omit<NoteCitation, 'title'>>();
  const title = plan.reviewTitle;
  const review = title !== undefined;
  const single = !review && plan.rows.reduce((count, row) => count + row.entries.length, 0) === 1;
  if (review) html.push(`<h1>${escapeHTML(title)}</h1>`);
  else if (!single) {
    const title = plan.rows.find((row) => row.entries.length)?.entries[0]?.paper.title;
    html.push(`<h1>${title ? `Visuals — ${escapeHTML(title)}` : 'Visuals'}</h1>`);
  }
  const heading = review ? 'h3' : single ? 'h1' : 'h2';
  for (const row of plan.rows) {
    if (review) html.push(`<h2>${escapeHTML(row.name)}</h2>`);
    for (const entry of row.entries) {
      const image = images.get(entry);
      if (!image) throw new Error('An embedded visual is missing.');
      const label = escapeHTML(visualLabel(entry.item, entry.panel));
      const pageLabel = String(entry.item.pageIndex + 1);
      const target = encodedAttribute({
        attachmentURI: image.attachmentURI,
        color: '#d2d8e2',
        pageLabel,
        position: visualPosition(entry),
      });
      html.push(
        `<${heading}>${label}</${heading}>`,
        `<img data-attachment-key="${escapeHTML(image.key)}" data-annotation="${target}" alt="${label}" />`,
      );
      if (entry.item.kind === 'equation' && image.latex)
        html.push(`<pre><code>${escapeHTML(image.latex)}</code></pre>`);
      const caption = multiline(entry.item.caption);
      if (caption) html.push(`<p>${caption}</p>`);
      if (plan.footnotes) {
        const notes = entry.item.footnotes.map(multiline).filter(Boolean);
        if (notes.length) {
          html.push(
            `<p><strong>${entry.item.kind === 'table' ? 'Table notes' : 'Notes'}</strong></p>`,
          );
          for (const note of notes) html.push(`<p>${note}</p>`);
        }
      }
      if (plan.discussion) html.push(discussionMarkup(entry.item.mentions));
      const { uris, itemData, title } = image.citation;
      if (!sources.has(uris[0])) sources.set(uris[0], { uris, itemData });
      const citation = encodedAttribute({
        citationItems: [{ uris, locator: pageLabel }],
        properties: {},
      });
      const preview = escapeHTML(
        [entry.paper.author, entry.paper.year, `p. ${pageLabel}`].filter(Boolean).join(', '),
      );
      html.push(
        `<p>Source: ${escapeHTML(title)} <span class="citation" data-citation="${citation}">(<span class="citation-item">${preview}</span>)</span></p>`,
      );
    }
  }
  const storedCitations = encodedAttribute([...sources.values()]);
  return `<div data-schema-version="9" data-citation-items="${storedCitations}">${html.join('\n')}</div>`;
}
