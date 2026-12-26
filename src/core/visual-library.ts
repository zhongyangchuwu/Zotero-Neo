import type { Box, VisualItem, WorkbenchServices } from '../../packages/reader-ui/model';

/** Only document-local identifiers travel from a Reader into privileged code. */
export interface VisualSelection {
  item: string;
  panel?: string;
}
export interface VisualOutput {
  mode: 'note' | 'annotation';
  entries: VisualSelection[];
  discussion: boolean;
  footnotes: boolean;
}

export interface LibraryPaper {
  /** Stable across restarts; scoped to an attachment and the indexed PDF revision. */
  id: string;
  hash: string;
  title: string;
  author: string;
  year: string;
  venue: string;
  collections: { id: string; name: string }[];
  tags: string[];
  items: VisualItem[];
}
export interface VisualRef extends VisualSelection {
  paper: string;
}
export interface Review {
  title: string;
  rows: { name: string; entries: VisualRef[] }[];
  discussion: boolean;
  footnotes: boolean;
}
export interface LibraryHost {
  equationServices(ref: VisualRef): WorkbenchServices;
  preview(ref: VisualRef, longEdge: number, signal: AbortSignal): Promise<Blob>;
  jump(ref: VisualRef): Promise<void>;
  save(state: unknown): Promise<void>;
  exportNote(review: Review): Promise<void>;
}

export const MAX_COMPARISON_PAPERS = 12;

export interface LibraryView {
  update(papers: LibraryPaper[], unavailable: number): void;
  openComparison(paperIDs: readonly string[], groupName?: string): void;
  destroy(): void;
}
export interface LibraryWindow extends Window {
  NeoVisualLibrary?: (
    host: LibraryHost,
    initial: unknown,
    comparisonPending: boolean,
  ) => LibraryView;
}

/** Trusted, resolved output. Coordinates are absolute PDF user-space, not screen pixels. */
export interface NoteVisual {
  attachmentID: number;
  paper: LibraryPaper;
  item: VisualItem;
  panel?: string;
  box: Box;
}
export interface NotePlan {
  /** A review is a standalone note. Otherwise all entries come from one attachment. */
  reviewTitle?: string;
  rows: { name: string; entries: NoteVisual[] }[];
  discussion: boolean;
  footnotes: boolean;
}
