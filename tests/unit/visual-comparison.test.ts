import { describe, expect, it } from 'vitest';
import {
  cellAt,
  comparisonReview,
  insertCell,
  moveCell,
  moveConflict,
  removeCell,
  reorderRow,
  restoreComparison,
  selectIndexedComparison,
  type ComparisonGroup,
} from '../../packages/reader-ui/comparison-state';
import type { Kind, VisualItem } from '../../packages/reader-ui/model';
import type { LibraryPaper } from '../../src/core/visual-library';

const figure = { paper: 'paper-a', item: 'figure-4', panel: '(c)' };
const table = { paper: 'paper-b', item: 'table-VII' };

function group(): ComparisonGroup {
  return {
    id: 'baselines',
    name: 'Baseline review',
    columns: [],
    rows: [
      { id: 'quality', name: 'Quality', cells: [] },
      { id: 'latency', name: 'Latency', cells: [] },
      { id: 'cost', name: 'Cost', cells: [] },
    ],
  };
}

function indexed(id: string, ...types: [Kind, number][]): LibraryPaper {
  return {
    id,
    hash: id,
    title: id,
    author: '',
    year: '',
    venue: '',
    collections: [],
    tags: [],
    items: types.flatMap(([kind, count]) =>
      Array.from(
        { length: count },
        (_, i): VisualItem => ({
          id: `${kind}-${i + 1}`,
          kind,
          label: String(i + 1),
          pageIndex: i,
          subjectBox: [0, 0, 10, 10],
          captionBox: null,
          caption: '',
          footnotes: [],
          footnoteBoxes: [],
          subpanels: [],
          mentions: [],
          flags: [],
        }),
      ),
    ),
  };
}

const rowLabel = (kind: Kind, ordinal: number) => `${kind} ${ordinal}`;

describe('comparison layout', () => {
  it('restores the selected group, row and column order, exact panel, and independent viewing state', () => {
    const review = group();
    insertCell(review, 'quality', table);
    insertCell(review, 'quality', figure);
    const panel = cellAt(review.rows[0]!, figure.paper)!;
    panel.view = { zoom: 2.5, x: -0.6, y: 0.75 };
    reorderRow(review, review.rows[1]!, -1);
    const initial = {
      version: 1,
      selectedGroupId: review.id,
      groups: [{ id: 'empty', name: 'Another comparison', columns: [], rows: [] }, review],
    };
    const restored = restoreComparison(JSON.parse(JSON.stringify(initial)));
    expect(restored.selectedGroupId).toBe(review.id);
    const persisted = restored.groups[1]!;
    expect(persisted.columns).toEqual([table.paper, figure.paper]);
    expect(persisted.rows.map((row) => row.id)).toEqual(['latency', 'quality', 'cost']);
    expect(cellAt(persisted.rows[1]!, figure.paper)).toEqual({ ref: figure, view: panel.view });
    expect(cellAt(persisted.rows[1]!, table.paper)?.view).toEqual({ zoom: 1, x: 0, y: 0 });
  });

  it('repairs corrupt layout without keeping phantom membership or losing a valid unavailable pin', () => {
    const rawGroup = {
      id: 'baselines',
      name: ' Baseline review ',
      columns: ['ghost', table.paper, table.paper],
      rows: [
        {
          id: 'quality',
          name: 'Quality',
          cells: [
            { ref: figure, view: { zoom: 18, x: -10, y: Number.POSITIVE_INFINITY } },
            { ref: { ...figure, item: 'duplicate-in-same-paper' } },
            { ref: table, view: { zoom: 0, x: 1, y: 1 } },
            { ref: { paper: 'invalid-panel', item: 'figure-8', panel: false } },
          ],
        },
        { id: 'quality', name: 'Duplicate dimension', cells: [] },
        null,
      ],
    };
    const restored = restoreComparison({
      version: 1,
      selectedGroupId: 'deleted-group',
      groups: [null, rawGroup, { id: 'baselines', name: 'Duplicate group' }],
    });
    expect(restored.selectedGroupId).toBe('baselines');
    expect(restored.groups.map(({ name }) => name)).toEqual(['Baseline review']);
    const recovered = restored.groups[0]!;
    expect(recovered.columns).toEqual([table.paper, figure.paper]);
    expect(recovered.rows.map(({ name }) => name)).toEqual(['Quality']);
    expect(recovered.rows[0]!.cells).toEqual([
      { ref: figure, view: { zoom: 4, x: -1, y: 0 } },
      { ref: table, view: { zoom: 1, x: 0, y: 0 } },
    ]);
    expect(restoreComparison({ ...restored, version: 999 }).groups).toEqual([]);
  });

  it('rejects an occupied or absent destination without replacing the pin or adding a phantom column', () => {
    const review = group();
    expect(insertCell(review, 'quality', figure)).toBe(true);
    expect(insertCell(review, 'quality', { ...figure, panel: '(d)' })).toBe(false);
    expect(insertCell(review, 'unknown-dimension', table)).toBe(false);
    expect(review.columns).toEqual([figure.paper]);
    expect(review.rows[0]!.cells.map(({ ref }) => ref)).toEqual([figure]);
  });

  it('moves a cell to an empty dimension within its paper, carrying the exact panel and view', () => {
    const review = group();
    insertCell(review, 'quality', figure);
    insertCell(review, 'latency', table);
    const source = { group: review.id, row: 'quality', ref: figure };
    const view = cellAt(review.rows[0]!, figure.paper)!.view;
    view.zoom = 2;
    view.x = 0.4;
    expect(moveConflict(review, source, 'latency', table.paper)).toBe('other-paper');
    expect(moveCell(review, source, 'latency', table.paper)).toBe(false);
    expect(moveCell(review, source, 'latency', figure.paper)).toBe(true);
    expect(cellAt(review.rows[0]!, figure.paper)).toBeUndefined();
    expect(cellAt(review.rows[1]!, table.paper)?.ref).toEqual(table);
    expect(cellAt(review.rows[1]!, figure.paper)).toEqual({ ref: figure, view });
    expect(review.columns).toEqual([figure.paper, table.paper]);
  });

  it('rejects stale, occupied and cross-group drags and removes a column only after its last cell', () => {
    const review = group();
    const otherPanel = { ...figure, panel: '(d)' };
    insertCell(review, 'quality', figure);
    insertCell(review, 'latency', otherPanel);
    const source = { group: review.id, row: 'quality', ref: figure };
    expect(moveConflict(review, source, 'quality', figure.paper)).toBe('same-row');
    expect(moveConflict(review, { ...source, group: 'other' }, 'cost', figure.paper)).toBe(
      'other-group',
    );
    expect(moveConflict(review, { ...source, ref: otherPanel }, 'cost', figure.paper)).toBe(
      'missing',
    );
    expect(moveConflict(review, source, 'latency', figure.paper)).toBe('occupied');
    expect(moveCell(review, source, 'latency', figure.paper)).toBe(false);
    expect(cellAt(review.rows[0]!, figure.paper)?.ref).toEqual(figure);
    expect(cellAt(review.rows[1]!, figure.paper)?.ref).toEqual(otherPanel);
    removeCell(review, review.rows[0]!, cellAt(review.rows[0]!, figure.paper)!);
    expect(review.columns).toEqual([figure.paper]);
    expect(moveConflict(review, source, 'cost', figure.paper)).toBe('missing');
    removeCell(review, review.rows[1]!, cellAt(review.rows[1]!, figure.paper)!);
    expect(review.columns).toEqual([]);
  });

  it('exports dimensions in matrix order with no empty rows and exact panel references', () => {
    const review = group();
    insertCell(review, 'quality', table);
    insertCell(review, 'latency', figure);
    insertCell(review, 'latency', table);
    reorderRow(review, review.rows[1]!, -1);
    expect(comparisonReview(review, { discussion: false, footnotes: true })).toEqual({
      title: 'Baseline review',
      rows: [
        { name: 'Latency', entries: [table, figure] },
        { name: 'Quality', entries: [table] },
      ],
      discussion: false,
      footnotes: true,
    });
  });

  it('aligns every indexed visual by kind and ordinal, including late equations and tables', () => {
    const main = indexed('paper-06', ['figure', 11], ['table', 2], ['equation', 18]);
    const clinical = indexed('paper-04', ['table', 7]);
    const state = restoreComparison(null);

    selectIndexedComparison(state, [main, clinical], 'Clinical tables · 2026', rowLabel);

    const seeded = state.groups[0]!;
    expect(seeded.name).toBe('Clinical tables · 2026');
    expect(seeded.columns).toEqual([main.id, clinical.id]);
    for (const paper of [main, clinical]) {
      expect(seeded.rows.flatMap((row) => cellAt(row, paper.id)?.ref.item ?? [])).toEqual(
        paper.items.map((item) => item.id),
      );
    }
    expect(seeded.rows.find((row) => row.name === 'table 2')?.cells.map(({ ref }) => ref)).toEqual([
      { paper: main.id, item: 'table-2' },
      { paper: clinical.id, item: 'table-2' },
    ]);
  });

  it('reopens the same named selection after persistence without losing edits or manual groups', () => {
    const first = indexed(figure.paper, ['figure', 1], ['equation', 1]);
    const second = indexed(table.paper, ['table', 1]);
    const manual = group();
    insertCell(manual, 'quality', table);
    const state = restoreComparison({ version: 1, groups: [manual] });

    selectIndexedComparison(state, [first, second], manual.name, rowLabel);
    const seeded = state.groups[1]!;
    seeded.name = 'My edited review';
    seeded.rows[0]!.name = 'Key finding';
    const cell = cellAt(seeded.rows[0]!, first.id)!;
    cell.view = { zoom: 2.5, x: 0.25, y: -0.5 };
    reorderRow(seeded, seeded.rows[0]!, 1);
    removeCell(seeded, seeded.rows[0]!, cellAt(seeded.rows[0]!, second.id)!);

    const reopened = restoreComparison(JSON.parse(JSON.stringify(state)));
    reopened.selectedGroupId = manual.id;
    selectIndexedComparison(reopened, [second, first], manual.name, rowLabel);

    expect(reopened.selectedGroupId).toBe(seeded.id);
    expect(reopened.groups).toEqual([manual, seeded]);
    expect(reopened.groups[1]?.columns).toEqual([first.id, second.id]);
  });

  it('leaves an edited group containing extra papers intact and opens only the requested PDFs', () => {
    const selected = indexed('selected', ['table', 1]);
    const empty = indexed('empty');
    const state = restoreComparison(null);
    selectIndexedComparison(state, [selected, empty], 'Indexed papers', rowLabel);
    const edited = state.groups[0]!;
    insertCell(edited, edited.rows[0]!.id, { paper: 'foreign-paper', item: 'table-1' });

    const restored = restoreComparison(JSON.parse(JSON.stringify(state)));
    selectIndexedComparison(restored, [selected, empty], 'Indexed papers', rowLabel);
    selectIndexedComparison(restored, [selected, empty], 'Indexed papers', rowLabel);

    expect(restored.groups[0]).toEqual(edited);
    expect(restored.groups).toHaveLength(2);
    const active = restored.groups.find((entry) => entry.id === restored.selectedGroupId)!;
    expect(active.columns).toEqual([selected.id, empty.id]);
    expect(active.rows[0]!.cells.map(({ ref }) => ref.paper)).toEqual([selected.id]);
  });

  it('opens new indexed visuals after a refresh without rewriting an edited comparison', () => {
    const state = restoreComparison(null);
    selectIndexedComparison(state, [indexed('paper', ['table', 1])], 'Indexed papers', rowLabel);
    const previous = state.groups[0]!;
    previous.rows[0]!.name = 'Edited dimension';

    selectIndexedComparison(state, [indexed('paper', ['table', 2])], 'Indexed papers', rowLabel);

    const active = state.groups.find((entry) => entry.id === state.selectedGroupId)!;
    expect(active.rows.map((row) => cellAt(row, 'paper')?.ref.item)).toEqual([
      'table-1',
      'table-2',
    ]);
    expect(state.groups[0]?.rows.map((row) => row.name)).toEqual(['Edited dimension']);
  });

  it('rejects an oversized grid instead of persisting a partial comparison', () => {
    const manual = group();
    const state = restoreComparison({ version: 1, groups: [manual] });
    const long = indexed('long', ['equation', 600]);
    expect(() =>
      selectIndexedComparison(state, [long, indexed('empty')], 'Large selection', rowLabel),
    ).toThrow(/matrix cells/);
    expect(state.selectedGroupId).toBe(manual.id);
    expect(state.groups).toEqual([manual]);
  });
});
