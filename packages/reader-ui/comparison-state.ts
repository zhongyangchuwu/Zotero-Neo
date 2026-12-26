import {
  MAX_COMPARISON_PAPERS,
  type LibraryPaper,
  type Review,
  type VisualRef,
} from '../../src/core/visual-library.ts';
import type { Kind } from './model.ts';

export interface ComparisonView {
  zoom: number;
  /** Fractions of the available travel from the center, independent of viewport size. */
  x: number;
  y: number;
}

export interface ComparisonCell {
  ref: VisualRef;
  view: ComparisonView;
}

export interface ComparisonRow {
  id: string;
  name: string;
  cells: ComparisonCell[];
}

export interface ComparisonGroup {
  id: string;
  name: string;
  columns: string[];
  rows: ComparisonRow[];
  /** The original API request, independent of the group's editable name and cells. */
  source?: { name: string; papers: { id: string; items: string[] }[] };
}

export interface ComparisonState {
  version: 1;
  selectedGroupId: string | null;
  groups: ComparisonGroup[];
}

export interface CellDrag {
  group: string;
  row: string;
  ref: VisualRef;
}

export const MAX_ZOOM = 4;
export const NAME_LIMIT = 120;
const MAX_MATRIX_SLOTS = 1024;
const KINDS = ['figure', 'table', 'equation'] as const;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function id(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value : '';
}

export function comparisonName(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, NAME_LIMIT) : '';
}

function bounded(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(max, value))
    : fallback;
}

export function defaultView(): ComparisonView {
  return { zoom: 1, x: 0, y: 0 };
}

function restoreView(value: unknown): ComparisonView {
  const { zoom, x, y } = record(value);
  const safeZoom = bounded(zoom, 1, MAX_ZOOM, 1);
  return safeZoom === 1
    ? defaultView()
    : { zoom: safeZoom, x: bounded(x, -1, 1, 0), y: bounded(y, -1, 1, 0) };
}

/** Keep valid pins even if their papers, items, or panels are not in the live catalog. */
export function restoreComparison(value: unknown): ComparisonState {
  const state: ComparisonState = { version: 1, selectedGroupId: null, groups: [] };
  const input = record(value);
  if (input.version !== state.version) return state;
  const groupIds = new Set<string>();
  for (const rawGroup of list(input.groups)) {
    const group = record(rawGroup);
    const groupId = id(group.id);
    const name = comparisonName(group.name);
    if (!groupId || !name || groupIds.has(groupId)) continue;
    groupIds.add(groupId);
    const source = restoreSource(group.source);
    const rows: ComparisonRow[] = [];
    const memberPapers = new Set<string>();
    for (const paper of source?.papers ?? []) memberPapers.add(paper.id);
    const rowIds = new Set<string>();
    for (const rawRow of list(group.rows)) {
      const row = record(rawRow);
      const rowId = id(row.id);
      const rowName = comparisonName(row.name);
      if (!rowId || !rowName || rowIds.has(rowId)) continue;
      rowIds.add(rowId);
      const cells: ComparisonCell[] = [];
      const occupied = new Set<string>();
      for (const rawCell of list(row.cells)) {
        const cell = record(rawCell);
        const ref = record(cell.ref);
        const paper = id(ref.paper);
        const item = id(ref.item);
        const panel = ref.panel === undefined ? undefined : id(ref.panel);
        if (!paper || !item || panel === '' || occupied.has(paper)) continue;
        occupied.add(paper);
        memberPapers.add(paper);
        cells.push({
          ref: panel === undefined ? { paper, item } : { paper, item, panel },
          view: restoreView(cell.view),
        });
      }
      rows.push({ id: rowId, name: rowName, cells });
    }
    const columns: string[] = [];
    for (const paper of list(group.columns)) {
      if (typeof paper === 'string' && memberPapers.delete(paper)) columns.push(paper);
    }
    for (const paper of memberPapers) columns.push(paper);
    state.groups.push({ id: groupId, name, columns, rows, ...(source && { source }) });
  }
  const selected = id(input.selectedGroupId);
  state.selectedGroupId = groupIds.has(selected) ? selected : (state.groups[0]?.id ?? null);
  return state;
}

function restoreSource(value: unknown): ComparisonGroup['source'] {
  const { name, papers } = record(value);
  const label = comparisonName(name);
  if (!label || !Array.isArray(papers) || !papers.length || papers.length > MAX_COMPARISON_PAPERS)
    return;
  const seen = new Set<string>();
  const restored: NonNullable<ComparisonGroup['source']>['papers'] = [];
  let count = 0;
  for (const entry of papers) {
    const paper = record(entry);
    const key = id(paper.id);
    if (
      !key ||
      seen.has(key) ||
      !Array.isArray(paper.items) ||
      (count += paper.items.length) > MAX_MATRIX_SLOTS ||
      !paper.items.every(id)
    )
      return;
    seen.add(key);
    restored.push({ id: key, items: [...paper.items] });
  }
  return { name: label, papers: restored };
}

/** Seed a group once; never replace a manual group or expose extra papers on an API reopen. */
export function selectIndexedComparison(
  state: ComparisonState,
  papers: readonly LibraryPaper[],
  name: string,
  rowName: (kind: Kind, ordinal: number) => string,
): boolean {
  if (!papers.length || papers.length > MAX_COMPARISON_PAPERS)
    throw new Error(`A comparison requires 1–${MAX_COMPARISON_PAPERS} indexed PDFs.`);
  const columns = papers.map(({ id }) => id);
  const requested = new Map(papers.map((paper) => [paper.id, paper.items]));
  // Prefer the active group when it is already a safe match.
  let existing: ComparisonGroup | undefined;
  for (const group of state.groups) {
    if (
      group.source?.name === name &&
      group.source.papers.length === requested.size &&
      group.source.papers.every(({ id, items }) => {
        const indexed = requested.get(id);
        return (
          indexed !== undefined &&
          indexed.length === items.length &&
          indexed.every((item, i) => item.id === items[i])
        );
      }) &&
      group.columns.length === requested.size &&
      group.columns.every((id) => requested.has(id))
    ) {
      existing ??= group;
      if (group.id === state.selectedGroupId) return false;
    }
  }
  if (existing) {
    state.selectedGroupId = existing.id;
    return true;
  }

  const byKind: Record<Kind, ComparisonRow[]> = { figure: [], table: [], equation: [] };
  const maxRows = Math.floor(MAX_MATRIX_SLOTS / columns.length);
  let rowCount = 0;
  for (const paper of papers) {
    const ordinals = { figure: 0, table: 0, equation: 0 };
    for (const item of paper.items) {
      const kind = item.kind;
      const ordinal = ++ordinals[kind];
      let row = byKind[kind][ordinal - 1];
      if (!row) {
        if (++rowCount > maxRows)
          throw new Error(
            `Comparison exceeds ${MAX_MATRIX_SLOTS} matrix cells. Select fewer PDFs.`,
          );
        row = { id: `${kind}-${ordinal}`, name: rowName(kind, ordinal), cells: [] };
        byKind[kind].push(row);
      }
      row.cells.push({ ref: { paper: paper.id, item: item.id }, view: defaultView() });
    }
  }
  const group = {
    id: crypto.randomUUID(),
    name,
    columns,
    rows: KINDS.flatMap((kind) => byKind[kind]),
    source: {
      name,
      papers: papers.map((paper) => ({ id: paper.id, items: paper.items.map((item) => item.id) })),
    },
  };
  state.groups.push(group);
  state.selectedGroupId = group.id;
  return true;
}

export function cellAt(row: ComparisonRow, paper: string): ComparisonCell | undefined {
  return row.cells.find((cell) => cell.ref.paper === paper);
}

/** Manual columns follow pins; an API-selected PDF can have no indexed visuals. */
export function insertCell(group: ComparisonGroup, rowId: string, ref: VisualRef): boolean {
  const row = group.rows.find((candidate) => candidate.id === rowId);
  if (!row || cellAt(row, ref.paper)) return false;
  if (!group.columns.includes(ref.paper)) group.columns.push(ref.paper);
  row.cells.push({ ref, view: defaultView() });
  return true;
}

export function removeCell(group: ComparisonGroup, row: ComparisonRow, cell: ComparisonCell): void {
  const index = row.cells.indexOf(cell);
  if (index === -1) return;
  row.cells.splice(index, 1);
  if (
    !group.source?.papers.some((paper) => paper.id === cell.ref.paper) &&
    !group.rows.some((candidate) => cellAt(candidate, cell.ref.paper))
  ) {
    group.columns.splice(group.columns.indexOf(cell.ref.paper), 1);
  }
}

function sourceCell(row: ComparisonRow | undefined, ref: VisualRef): ComparisonCell | undefined {
  const cell = row && cellAt(row, ref.paper);
  return cell?.ref.item === ref.item && cell.ref.panel === ref.panel ? cell : undefined;
}

export function moveConflict(
  group: ComparisonGroup,
  source: CellDrag,
  rowId: string,
  paper: string,
) {
  if (source.group !== group.id) return 'other-group';
  if (source.ref.paper !== paper) return 'other-paper';
  const row = group.rows.find((candidate) => candidate.id === rowId);
  const from = group.rows.find((candidate) => candidate.id === source.row);
  if (!row || !sourceCell(from, source.ref)) return 'missing';
  if (row === from) return 'same-row';
  if (cellAt(row, paper)) return 'occupied';
  return null;
}

export function moveCell(
  group: ComparisonGroup,
  source: CellDrag,
  rowId: string,
  paper: string,
): boolean {
  if (moveConflict(group, source, rowId, paper)) return false;
  const from = group.rows.find((row) => row.id === source.row)!;
  const to = group.rows.find((row) => row.id === rowId)!;
  const cell = sourceCell(from, source.ref)!;
  from.cells.splice(from.cells.indexOf(cell), 1);
  to.cells.push(cell);
  return true;
}

export function reorderRow(group: ComparisonGroup, row: ComparisonRow, direction: -1 | 1): boolean {
  const index = group.rows.indexOf(row);
  const next = index + direction;
  if (index === -1 || next < 0 || next >= group.rows.length) return false;
  group.rows[index] = group.rows[next];
  group.rows[next] = row;
  return true;
}

export function comparisonReview(
  group: ComparisonGroup,
  options: Pick<Review, 'discussion' | 'footnotes'>,
): Review {
  const rows: Review['rows'] = [];
  for (const row of group.rows) {
    if (!row.cells.length) continue;
    const byPaper = new Map(row.cells.map((cell) => [cell.ref.paper, cell.ref]));
    const entries: VisualRef[] = [];
    for (const paper of group.columns) {
      const ref = byPaper.get(paper);
      if (ref) entries.push({ ...ref });
    }
    rows.push({ name: row.name, entries });
  }
  return { title: group.name, rows, ...options };
}
