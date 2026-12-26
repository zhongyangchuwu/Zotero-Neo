import type { LibraryHost, LibraryPaper, VisualRef } from '../../src/core/visual-library.ts';
import { visualLabel } from '../../src/core/visual-label.ts';
import { cropOf, el as node, errorText } from './view.ts';
import { button, dialogs, field, text } from './comparison-controls.ts';
import type { Kind, VisualItem } from './model.ts';
import { comparisonPreview, queuePreviews, type ComparisonPreview } from './comparison-preview.ts';
import {
  cellAt,
  comparisonName,
  comparisonReview,
  defaultView,
  insertCell,
  MAX_ZOOM,
  moveCell,
  moveConflict,
  NAME_LIMIT,
  removeCell,
  reorderRow,
  restoreComparison,
  selectIndexedComparison,
  type CellDrag,
  type ComparisonCell,
  type ComparisonGroup,
  type ComparisonRow,
  type ComparisonView,
} from './comparison-state.ts';
import styles from './comparison.css?inline';

const DRAG_TYPE = 'application/x-neo-comparison-cell';

interface FocusTarget {
  action: string;
  row?: string;
  paper?: string;
}

function nameInput(name: string, value = '') {
  const input = node('input');
  input.name = name;
  input.required = true;
  input.maxLength = NAME_LIMIT;
  input.value = value;
  return input;
}

function addOption(select: HTMLSelectElement, value: string, name: string, disabled = false) {
  const option = node('option', '', name);
  option.value = value;
  option.disabled = disabled;
  select.append(option);
  return option;
}

export function createComparison(
  host: LibraryHost,
  initial: unknown,
  notify: (message: string, error?: boolean) => void,
  showMatrix: () => void,
  recognize: (ref: VisualRef, item: VisualItem) => void,
) {
  const state = restoreComparison(initial);
  const element = node('section', 'neo-comparison');
  element.setAttribute('aria-label', text('Visual comparison', '图表对比'));
  element.hidden = true;
  const style = node('style', '', styles);
  const toolbar = node('div', 'comparison-toolbar');
  const scroll = node('div', 'comparison-scroll');
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', text('Comparison matrix', '对比矩阵'));
  scroll.tabIndex = 0;
  element.append(style, toolbar, scroll);
  const modal = dialogs(() => {
    if (element.hidden) document.getElementById('neo-library-search')?.focus();
    else toolbar.querySelector<HTMLElement>('select, button')?.focus();
  });
  const load = queuePreviews(host);
  const previews = new Map<Element, ComparisonPreview>();
  const expandedNotes = new WeakSet<ComparisonCell>();
  let catalog = new Map<string, LibraryPaper>();
  let observer: IntersectionObserver | undefined;
  let previewable = false;
  let dragging: CellDrag | undefined;
  let dropTarget: HTMLElement | undefined;
  let dead = false;
  let exporting = false;
  let kind: Kind | '' = '';
  let revision = 0;
  let submitted = 0;
  let saveTimer: number | undefined;

  function flushSave() {
    window.clearTimeout(saveTimer);
    saveTimer = undefined;
    if (revision === submitted) return;
    const next = revision;
    submitted = next;
    // The host snapshots synchronously before scheduling its profile write.
    void host.save(state).catch(() => {
      if (submitted !== next) return;
      submitted = -1;
      if (!dead) notify(text('Could not save the comparison layout.', '无法保存对比布局。'), true);
    });
  }

  function changed() {
    revision++;
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(flushSave, 200);
  }

  function locate(ref: VisualRef) {
    const paper = catalog.get(ref.paper);
    const item = paper?.items.find((candidate) => candidate.id === ref.item);
    const box =
      item &&
      (ref.panel === undefined
        ? cropOf(item)
        : item.subpanels.find((panel) => panel.label === ref.panel)?.box);
    return { paper, item, box };
  }

  function activeGroup() {
    return state.groups.find((group) => group.id === state.selectedGroupId);
  }

  function clearDrop() {
    dropTarget?.removeAttribute('data-drop');
    dropTarget = undefined;
  }

  function suspendPreviews() {
    observer?.disconnect();
    observer = undefined;
    for (const preview of previews.values()) preview.setVisible(false);
  }

  function releaseMatrix() {
    suspendPreviews();
    previews.clear();
    clearDrop();
    dragging = undefined;
  }

  function focus(target: FocusTarget, preventScroll = true) {
    const row = target.row ? `[data-comparison-row="${CSS.escape(target.row)}"] ` : '';
    const paper = target.paper ? `[data-comparison-paper="${CSS.escape(target.paper)}"] ` : '';
    const control = element.querySelector<HTMLElement>(
      `${row}${paper}[data-action="${target.action}"]`,
    );
    control?.focus({ preventScroll });
  }

  function editName(
    kind: string,
    title: string,
    label: string,
    anchor: HTMLElement,
    value: string,
    apply: (name: string) => FocusTarget,
  ) {
    const dialog = modal.create(kind, title, anchor);
    const input = nameInput('name', value);
    dialog.body.append(field(label, input));
    const submit = button(text('Save', '保存'), 'save-name');
    submit.className = 'primary';
    dialog.footer.append(submit);
    dialog.form.addEventListener('submit', (event) => {
      event.preventDefault();
      const name = comparisonName(input.value);
      if (!name) {
        dialog.error.textContent = text('Enter a name.', '请输入名称。');
        input.focus();
        return;
      }
      const target = apply(name);
      dialog.close(false);
      changed();
      render(target);
    });
    dialog.open(input);
    input.select();
  }

  function newGroup(name: string): ComparisonGroup {
    const group: ComparisonGroup = { id: crypto.randomUUID(), name, columns: [], rows: [] };
    state.groups.push(group);
    return group;
  }

  function newRow(group: ComparisonGroup, name: string): ComparisonRow {
    const row: ComparisonRow = { id: crypto.randomUUID(), name, cells: [] };
    group.rows.push(row);
    return row;
  }

  function confirmDelete(group: ComparisonGroup, anchor: HTMLElement) {
    const dialog = modal.create(
      'delete-group',
      text('Delete comparison group', '删除对比组'),
      anchor,
    );
    dialog.body.append(
      node(
        'p',
        '',
        text(
          `Delete “${group.name}” and all of its dimensions and cells? Library items are not deleted.`,
          `删除“${group.name}”及其所有维度和单元格？文库中的条目不会被删除。`,
        ),
      ),
    );
    dialog.footer.append(button(text('Delete group', '删除组'), 'confirm-delete'));
    dialog.form.addEventListener('submit', (event) => {
      event.preventDefault();
      const index = state.groups.indexOf(group);
      state.groups.splice(index, 1);
      state.selectedGroupId = (state.groups[index] ?? state.groups[index - 1])?.id ?? null;
      dialog.close(false);
      changed();
      render({ action: state.selectedGroupId ? 'select-group' : 'new-group' }, true);
    });
    dialog.open(dialog.cancel);
  }

  function exportReview(group: ComparisonGroup, anchor: HTMLButtonElement) {
    const dialog = modal.create('export', text('Export comparison review', '导出对比综述'), anchor);
    const summary = node(
      'p',
      '',
      text(
        `Create a Zotero note for “${group.name}”, organized by dimension.`,
        `为“${group.name}”创建按维度组织的 Zotero 笔记。`,
      ),
    );
    const discussion = node('input');
    discussion.type = 'checkbox';
    discussion.name = 'discussion';
    discussion.checked = true;
    const footnotes = node('input');
    footnotes.type = 'checkbox';
    footnotes.name = 'footnotes';
    footnotes.checked = true;
    dialog.body.append(
      summary,
      field(text('Attach discussion', '附上正文讨论'), discussion),
      field(text('Include footnotes', '包含脚注'), footnotes),
    );
    const submit = button(text('Create note', '创建笔记'), 'confirm-export');
    submit.className = 'primary';
    dialog.footer.append(submit);
    dialog.form.addEventListener('submit', (event) => {
      event.preventDefault();
      const review = comparisonReview(group, {
        discussion: discussion.checked,
        footnotes: footnotes.checked,
      });
      for (const row of review.rows) {
        const missing = row.entries.find((ref) => !locate(ref).box);
        if (missing) {
          dialog.error.textContent = text(
            `“${row.name}” has an unavailable visual. Restore it or remove the cell before exporting.`,
            `“${row.name}”有图表不可用。请恢复该图表或移除相应单元格后再导出。`,
          );
          return;
        }
      }
      exporting = true;
      dialog.close();
      const exportButton = toolbar.querySelector<HTMLButtonElement>(
        '[data-action="export-review"]',
      );
      if (exportButton) exportButton.disabled = true;
      void host
        .exportNote(review)
        .then(
          () => {
            if (!dead)
              notify(
                text('Comparison review saved as a Zotero note.', '对比综述已保存为 Zotero 笔记。'),
              );
          },
          (error: unknown) => {
            if (!dead)
              notify(
                text(
                  `Could not export the comparison: ${errorText(error)}`,
                  `无法导出对比综述：${errorText(error)}`,
                ),
                true,
              );
          },
        )
        .finally(() => {
          exporting = false;
          const selected = activeGroup();
          const current = toolbar.querySelector<HTMLButtonElement>('[data-action="export-review"]');
          if (current && selected) current.disabled = !selected.rows.some((row) => row.cells.length);
        });
    });
    dialog.open(submit);
  }

  function add(ref: VisualRef, anchor: HTMLElement) {
    if (dead) return;
    const { item } = locate(ref);
    if (!item || (!cropOf(item) && !item.subpanels.length)) {
      notify(text('This visual is unavailable for comparison.', '此图表不可用于对比。'), true);
      return;
    }
    const dialog = modal.create('add', text('Add to comparison', '添加到对比'), anchor);
    dialog.body.append(node('p', 'comparison-dialog-visual', visualLabel(item)));
    const panel = node('select');
    panel.name = 'panel';
    if (cropOf(item)) addOption(panel, '', text('Full visual', '完整图表'));
    for (const label of new Set(item.subpanels.map((entry) => entry.label))) {
      addOption(panel, label, text(`Panel ${label}`, `子图 ${label}`));
    }
    if (ref.panel && Array.from(panel.options).some((option) => option.value === ref.panel)) {
      panel.value = ref.panel;
    }
    const groups = node('select');
    groups.name = 'group';
    for (const group of state.groups) addOption(groups, group.id, group.name);
    addOption(groups, '', text('New comparison group…', '新建对比组…'));
    groups.value = state.selectedGroupId ?? '';
    const groupName = nameInput('groupName');
    const groupField = field(text('Group name', '组名称'), groupName);
    const rows = node('select');
    rows.name = 'row';
    const rowField = field(text('Dimension', '维度'), rows);
    const rowName = nameInput('rowName');
    const rowNameField = field(text('Dimension name', '维度名称'), rowName);

    function showNewRow() {
      rowNameField.hidden = Boolean(rows.value);
      rowName.disabled = rowNameField.hidden;
      dialog.error.textContent = '';
    }

    function showGroup() {
      const group = state.groups.find((candidate) => candidate.id === groups.value);
      groupField.hidden = Boolean(group);
      groupName.disabled = groupField.hidden;
      rows.replaceChildren();
      let firstFree: string | undefined;
      for (const row of group?.rows ?? []) {
        const occupied = Boolean(cellAt(row, ref.paper));
        addOption(
          rows,
          row.id,
          occupied ? text(`${row.name} (occupied)`, `${row.name}（已占用）`) : row.name,
          occupied,
        );
        if (!occupied) firstFree ??= row.id;
      }
      addOption(rows, '', text('New dimension…', '新建维度…'));
      rows.value = firstFree ?? '';
      rowField.hidden = !group?.rows.length;
      showNewRow();
    }

    groups.addEventListener('change', showGroup);
    rows.addEventListener('change', showNewRow);
    showGroup();
    dialog.body.append(
      field(text('Visual selection', '图表范围'), panel),
      field(text('Comparison group', '对比组'), groups),
      groupField,
      rowField,
      rowNameField,
    );
    const submit = button(text('Add to comparison', '添加到对比'), 'add-visual');
    submit.className = 'primary';
    const open = button(text('Add and open comparison', '添加并打开对比'), 'add-and-open');
    dialog.footer.append(submit, open);
    dialog.form.addEventListener('submit', (event) => {
      event.preventDefault();
      const picked: VisualRef = { paper: ref.paper, item: ref.item };
      if (panel.value) picked.panel = panel.value;
      if (!locate(picked).box) {
        dialog.error.textContent = text(
          'This visual or panel is no longer available.',
          '此图表或子图已不可用。',
        );
        return;
      }
      let group = state.groups.find((candidate) => candidate.id === groups.value);
      const groupTitle = comparisonName(groupName.value);
      const rowTitle = comparisonName(rowName.value);
      let row = group?.rows.find((candidate) => candidate.id === rows.value);
      if ((!group && !groupTitle) || (!row && !rowTitle)) {
        dialog.error.textContent = text(
          'Enter a name for the new group or dimension.',
          '请输入新对比组或维度的名称。',
        );
        return;
      }
      if (row && cellAt(row, ref.paper)) {
        dialog.error.textContent = text(
          'This paper already has a cell in that dimension.',
          '这篇论文在该维度已有图表。',
        );
        return;
      }
      group ??= newGroup(groupTitle);
      row ??= newRow(group, rowTitle);
      insertCell(group, row.id, picked);
      state.selectedGroupId = group.id;
      const openMatrix = event.submitter === open;
      dialog.close(!openMatrix);
      changed();
      notify(
        text(`Added to “${group.name}” · ${row.name}.`, `已添加到“${group.name}” · ${row.name}。`),
      );
      if (!element.hidden) render();
      if (openMatrix) {
        showMatrix();
        focus({ action: 'cell-drag', row: row.id, paper: ref.paper }, false);
      }
    });
    dialog.open(groupField.hidden ? panel : groupName);
  }

  function move(group: ComparisonGroup, source: CellDrag, anchor: HTMLElement) {
    const dialog = modal.create(
      'move',
      text('Move to another dimension', '移动到其他维度'),
      anchor,
    );
    const rows = node('select');
    rows.name = 'row';
    for (const row of group.rows) {
      if (!moveConflict(group, source, row.id, source.ref.paper)) addOption(rows, row.id, row.name);
    }
    const submit = button(text('Move cell', '移动单元格'), 'move-cell');
    submit.disabled = !rows.options.length;
    if (submit.disabled) {
      dialog.body.append(
        node(
          'p',
          '',
          text(
            'There is no empty dimension for this paper. Add a dimension or clear a destination cell first.',
            '这篇论文没有空的维度。请先新建维度或移除目标单元格中的图表。',
          ),
        ),
      );
    } else dialog.body.append(field(text('Destination dimension', '目标维度'), rows));
    dialog.footer.append(submit);
    dialog.form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!moveCell(group, source, rows.value, source.ref.paper)) {
        dialog.error.textContent = text('That cell is no longer available.', '该单元格已不可用。');
        return;
      }
      dialog.close(false);
      changed();
      render({ action: 'cell-drag', row: rows.value, paper: source.ref.paper });
    });
    dialog.open(submit.disabled ? dialog.cancel : rows);
  }

  function dropOn(
    target: HTMLElement,
    group: ComparisonGroup,
    row: ComparisonRow,
    column?: string,
  ) {
    target.addEventListener('dragover', (event) => {
      if (!dragging || !event.dataTransfer?.types.includes(DRAG_TYPE)) return;
      event.preventDefault();
      const conflict = moveConflict(group, dragging, row.id, column ?? dragging.ref.paper);
      event.dataTransfer.dropEffect = conflict ? 'none' : 'move';
      if (dropTarget !== target) clearDrop();
      dropTarget = target;
      target.dataset.drop = conflict ? 'blocked' : 'ready';
    });
    target.addEventListener('dragleave', (event) => {
      if (
        dropTarget !== target ||
        (event.relatedTarget instanceof Node && target.contains(event.relatedTarget))
      )
        return;
      clearDrop();
    });
    target.addEventListener('drop', (event) => {
      const source = dragging;
      if (!source || event.dataTransfer?.getData(DRAG_TYPE) !== source.row) return;
      event.preventDefault();
      dragging = undefined;
      clearDrop();
      const paper = column ?? source.ref.paper;
      if (moveCell(group, source, row.id, paper)) {
        changed();
        render({ action: 'cell-drag', row: row.id, paper });
        notify(text(`Moved to ${row.name}.`, `已移动到“${row.name}”。`));
      } else
        notify(
          text(
            'Drop onto an empty cell in the same paper column.',
            '请放到同一论文列中的空单元格。',
          ),
          true,
        );
    });
  }

  function raster(
    ref: VisualRef,
    title: string,
    ratio: number,
    view: ComparisonView,
    magnified: boolean,
    update: () => void,
  ) {
    return comparisonPreview({
      view,
      ratio,
      maxEdge: magnified ? 3072 : 2048,
      title,
      help: text(
        'Drag or use arrow keys to pan. + and − zoom; 0 fits.',
        '拖动或使用方向键平移。+ 和 − 缩放，0 适应窗口。',
      ),
      pending: text('Loading preview…', '正在加载预览…'),
      unavailable: text('Preview could not be loaded.', '无法加载预览。'),
      render: (edge, signal) => load(ref, edge, signal),
      changed: update,
    });
  }

  function zoomControls(view: ComparisonView, zoom: (value: number) => void) {
    const out = button('−', 'zoom-out', () => zoom(view.zoom - 0.5), text('Zoom out', '缩小'));
    const reset = button('', 'reset-view', () => zoom(1), text('Fit image', '适应窗口'));
    const inside = button('+', 'zoom-in', () => zoom(view.zoom + 0.5), text('Zoom in', '放大'));
    const controls = node('span', 'comparison-zoom');
    controls.append(out, reset, inside);
    function update() {
      reset.textContent = `${Math.round(view.zoom * 100)}%`;
      out.setAttribute('aria-disabled', String(view.zoom <= 1));
      inside.setAttribute('aria-disabled', String(view.zoom >= MAX_ZOOM));
    }
    update();
    return { controls, update };
  }

  function magnify(ref: VisualRef, title: string, ratio: number, anchor: HTMLElement) {
    const view = defaultView();
    const preview = raster(ref, title, ratio, view, true, () => zoom.update());
    const zoom = zoomControls(view, preview.zoom);
    const dialog = modal.create(
      'magnifier',
      text(`Magnify ${title}`, `放大 ${title}`),
      anchor,
      () => preview.setVisible(false),
    );
    dialog.body.append(preview.stage);
    dialog.footer.prepend(zoom.controls);
    dialog.cancel.textContent = text('Close', '关闭');
    dialog.open(preview.stage);
    preview.setVisible(true);
  }

  function showCell(
    td: HTMLTableCellElement,
    group: ComparisonGroup,
    row: ComparisonRow,
    cell: ComparisonCell,
  ) {
    const { ref } = cell;
    const { paper, item, box } = locate(ref);
    if (item) td.dataset.kind = item.kind;
    const title = item
      ? visualLabel(item, ref.panel)
      : ref.panel
        ? `${ref.item} ${ref.panel}`
        : ref.item;
    const heading = node('div', 'comparison-cell-heading');
    const strong = node('strong', '', title);
    strong.title = title;
    const source = { group: group.id, row: row.id, ref };
    const handle = button(text('Move', '移动'), 'cell-drag', () => move(group, source, handle));
    handle.title = text(
      'Drag to another dimension, or click to choose one',
      '拖到其他维度，或点击选择维度',
    );
    handle.draggable = true;
    handle.addEventListener('dragstart', (event) => {
      if (!event.dataTransfer) return;
      event.dataTransfer.setData(DRAG_TYPE, row.id);
      event.dataTransfer.effectAllowed = 'move';
      dragging = source;
    });
    handle.addEventListener('dragend', () => {
      dragging = undefined;
      clearDrop();
    });
    heading.append(strong, handle);
    td.append(heading);
    const controls = node('div', 'comparison-cell-actions');
    if (box) {
      const ratio = (box[2] - box[0]) / (box[3] - box[1]);
      const preview = raster(ref, title, ratio, cell.view, false, () => {
        changed();
        zoom.update();
      });
      const zoom = zoomControls(cell.view, preview.zoom);
      preview.stage.dataset.action = 'preview-stage';
      td.append(preview.stage);
      previews.set(preview.stage, preview);
      const open = button(text('Magnify', '放大查看'), 'magnify', () =>
        magnify(ref, title, ratio, open),
      );
      controls.append(zoom.controls, open);
    } else {
      const missing = !paper
        ? text('Paper unavailable', '论文不可用')
        : !item
          ? text('Visual unavailable', '图表不可用')
          : ref.panel
            ? text('Panel unavailable', '子图不可用')
            : text('Crop unavailable', '截图区域不可用');
      td.append(node('p', 'comparison-cell-missing', missing));
    }
    if (item?.kind === 'equation') {
      controls.append(
        button(text('Recognize as LaTeX', '识别为 LaTeX'), 'recognize-latex', () =>
          recognize({ paper: ref.paper, item: ref.item }, item),
        ),
      );
    }
    const remove = button(
      text('Remove', '移除'),
      'remove-cell',
      () => {
        removeCell(group, row, cell);
        changed();
        render({ action: 'rename-row', row: row.id });
      },
      text(`Remove ${title} from comparison`, `从对比中移除 ${title}`),
    );
    controls.append(remove);
    td.append(controls);
    if (item?.kind === 'table') {
      const lines = item.footnotes.filter((line) => line.trim());
      if (lines.length) {
        const notes = node('details', 'comparison-table-notes');
        notes.dataset.comparisonTableNotes = '';
        const summary = node('summary', '', text('Table notes', '表注'));
        summary.dataset.action = 'table-notes';
        notes.append(summary);
        for (const line of lines) {
          const paragraph = node('p', '', line);
          paragraph.dataset.comparisonNote = '';
          notes.append(paragraph);
        }
        notes.open = expandedNotes.has(cell);
        notes.addEventListener('toggle', () => {
          if (notes.open) expandedNotes.add(cell);
          else expandedNotes.delete(cell);
        });
        td.append(notes);
      }
    }
  }

  function matrix(group: ComparisonGroup) {
    const table = node('table', 'comparison-grid');
    table.setAttribute('aria-label', group.name);
    const header = table.createTHead().insertRow();
    const dimension = node('th', 'comparison-dimension', text('Dimension', '维度'));
    dimension.scope = 'col';
    header.append(dimension);
    for (const id of group.columns) {
      const paper = catalog.get(id);
      const th = node('th', 'comparison-paper');
      th.dataset.comparisonPaper = id;
      th.scope = 'col';
      const title = paper?.title || text('Unavailable paper', '论文不可用');
      const name = node('strong', '', title);
      name.title = paper ? title : `${title}: ${id}`;
      th.append(name);
      const byline = [paper?.author, paper?.year].filter(Boolean).join(' · ');
      if (byline) th.append(node('span', '', byline));
      header.append(th);
    }
    const body = table.createTBody();
    group.rows.forEach((row, index) => {
      const tr = body.insertRow();
      tr.dataset.comparisonRow = row.id;
      const label = node('th', 'comparison-dimension');
      label.scope = 'row';
      label.append(node('strong', '', row.name));
      const actions = node('div', 'comparison-row-actions');
      const rename = button(text('Edit', '编辑'), 'rename-row', () =>
        editName(
          'rename-row',
          text('Edit dimension', '编辑维度'),
          text('Dimension name', '维度名称'),
          rename,
          row.name,
          (name) => {
            row.name = name;
            return { action: 'rename-row', row: row.id };
          },
        ),
      );
      const up = button('↑', 'row-up', () => shift(-1), text('Move dimension up', '上移维度'));
      const down = button('↓', 'row-down', () => shift(1), text('Move dimension down', '下移维度'));
      up.disabled = index === 0;
      down.disabled = index === group.rows.length - 1;
      function shift(direction: -1 | 1) {
        if (!reorderRow(group, row, direction)) return;
        changed();
        const next = index + direction;
        const action =
          direction === -1
            ? next
              ? 'row-up'
              : 'row-down'
            : next < group.rows.length - 1
              ? 'row-down'
              : 'row-up';
        render({ action, row: row.id });
      }
      actions.append(rename, up, down);
      label.append(actions);
      tr.append(label);
      dropOn(label, group, row);
      const byPaper = new Map(row.cells.map((cell) => [cell.ref.paper, cell]));
      for (const paper of group.columns) {
        const td = tr.insertCell();
        td.dataset.comparisonPaper = paper;
        const cell = byPaper.get(paper);
        td.dataset.occupied = String(Boolean(cell));
        if (cell) td.dataset.comparisonItem = cell.ref.item;
        if (cell && (!kind || locate(cell.ref).item?.kind === kind)) showCell(td, group, row, cell);
        else if (cell) {
          td.dataset.filtered = 'true';
          td.append(node('span', 'comparison-empty-cell', text('Filtered', '已筛选')));
        } else td.append(node('span', 'comparison-empty-cell', text('Empty', '空')));
        dropOn(td, group, row, paper);
      }
    });
    return table;
  }

  function render(nextFocus?: FocusTarget, resetScroll = false) {
    if (dead || element.hidden) return;
    const previous = document.activeElement;
    if (
      !nextFocus &&
      previous instanceof HTMLElement &&
      element.contains(previous) &&
      previous.dataset.action
    ) {
      nextFocus = {
        action: previous.dataset.action,
        row: previous.closest<HTMLElement>('[data-comparison-row]')?.dataset.comparisonRow,
        paper: previous.closest<HTMLElement>('[data-comparison-paper]')?.dataset.comparisonPaper,
      };
    }
    const left = resetScroll ? 0 : scroll.scrollLeft;
    const top = resetScroll ? 0 : scroll.scrollTop;
    releaseMatrix();
    toolbar.replaceChildren();
    scroll.replaceChildren();
    const group = activeGroup();
    if (group) {
      const select = node('select');
      select.dataset.action = 'select-group';
      select.setAttribute('aria-label', text('Comparison group', '对比组'));
      for (const candidate of state.groups) addOption(select, candidate.id, candidate.name);
      select.value = group.id;
      select.addEventListener('change', () => {
        state.selectedGroupId = select.value;
        changed();
        render({ action: 'select-group' }, true);
      });
      toolbar.append(select);
    }
    const create = button(text('New group', '新建组'), 'new-group', () =>
      editName(
        'new-group',
        text('New comparison group', '新建对比组'),
        text('Group name', '组名称'),
        create,
        '',
        (name) => {
          state.selectedGroupId = newGroup(name).id;
          scroll.scrollTo(0, 0);
          return { action: 'select-group' };
        },
      ),
    );
    toolbar.append(create);
    if (group) {
      const rename = button(text('Rename group', '重命名组'), 'rename-group', () =>
        editName(
          'rename-group',
          text('Rename comparison group', '重命名对比组'),
          text('Group name', '组名称'),
          rename,
          group.name,
          (name) => {
            group.name = name;
            return { action: 'rename-group' };
          },
        ),
      );
      const remove = button(text('Delete group', '删除组'), 'delete-group', () =>
        confirmDelete(group, remove),
      );
      const append = button(text('Add dimension', '添加维度'), 'add-row', () =>
        editName(
          'add-row',
          text('Add dimension', '添加维度'),
          text('Dimension name', '维度名称'),
          append,
          '',
          (name) => ({ action: 'rename-row', row: newRow(group, name).id }),
        ),
      );
      const write = button(text('Export review', '导出综述'), 'export-review', () =>
        exportReview(group, write),
      );
      write.disabled = exporting || !group.rows.some((row) => row.cells.length);
      toolbar.append(rename, remove, append, write);
      const filter = node('select');
      filter.dataset.action = 'filter-kind';
      filter.setAttribute('aria-label', text('Visual type', '图表类型'));
      addOption(filter, '', text('All types', '所有类型'));
      addOption(filter, 'figure', text('Figure', '图'));
      addOption(filter, 'table', text('Table', '表'));
      addOption(filter, 'equation', text('Equation', '公式'));
      filter.value = kind;
      filter.addEventListener('change', () => {
        kind = filter.value as Kind | '';
        render({ action: 'filter-kind' });
      });
      toolbar.append(filter);
      if (group.rows.length || group.columns.length) scroll.append(matrix(group));
    }
    if (!group?.columns.length || !group.rows.length) {
      scroll.append(
        node(
          'p',
          'comparison-empty',
          group?.columns.length
            ? text('No visuals are indexed for these PDFs.', '这些 PDF 没有已索引的图表。')
            : group
              ? text(
                  'Choose Compare on a Library visual to add a paper column and fill a dimension.',
                  '在文库图表上选择“对比”，可添加论文列并填充维度。',
                )
              : text(
                  'Create a group, or choose Compare on a Library visual to start a comparison.',
                  '新建对比组，或在文库图表上选择“对比”以开始。',
                ),
        ),
      );
    }
    observePreviews();
    scroll.scrollTo(left, top);
    if (nextFocus) focus(nextFocus, false);
  }

  function observePreviews() {
    if (!previewable || observer || !previews.size) return;
    const current = new IntersectionObserver(
      (entries) => {
        if (observer !== current) return;
        for (const entry of entries) previews.get(entry.target)?.setVisible(entry.isIntersecting);
      },
      { root: scroll },
    );
    observer = current;
    for (const stage of previews.keys()) current.observe(stage);
  }

  return {
    element,
    add,
    openComparison(paperIDs: readonly string[], groupName?: string) {
      if (!paperIDs.length)
        throw new Error(
          text(
            'None of the selected PDFs has an available visual index.',
            '选中的 PDF 没有可用的图表索引。',
          ),
        );
      const name = comparisonName(groupName) || text('Indexed comparison', '已索引论文对比');
      if (
        selectIndexedComparison(
          state,
          paperIDs.map((id) => catalog.get(id)!),
          name,
          (type, ordinal) => {
            switch (type) {
              case 'figure':
                return text(`Figure ${ordinal}`, `图 ${ordinal}`);
              case 'table':
                return text(`Table ${ordinal}`, `表 ${ordinal}`);
              case 'equation':
                return text(`Equation ${ordinal}`, `公式 ${ordinal}`);
            }
          },
        )
      ) {
        modal.close();
        scroll.scrollTo(0, 0);
        kind = '';
        changed();
        render(undefined, true);
      }
      flushSave();
    },
    update(papers: LibraryPaper[]) {
      if (dead) return;
      catalog = new Map(papers.map((paper) => [paper.id, paper]));
      render();
    },
    setVisible(visible: boolean, documentVisible: boolean) {
      if (dead) return;
      const nextPreviewable = visible && documentVisible;
      const wasPreviewable = previewable;
      previewable = nextPreviewable;
      if (element.hidden === visible) {
        element.hidden = !visible;
        if (visible) render();
        else {
          modal.close();
          releaseMatrix();
        }
      } else if (wasPreviewable !== previewable) {
        if (previewable) observePreviews();
        else suspendPreviews();
      }
    },
    destroy() {
      if (dead) return;
      dead = true;
      flushSave();
      modal.close();
      releaseMatrix();
      catalog.clear();
      scroll.replaceChildren();
      toolbar.replaceChildren();
      element.remove();
    },
  };
}
