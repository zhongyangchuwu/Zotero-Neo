import type { CleanupScope } from '../core/cleanup';
import type { PaperProgress } from '../core/paper-port';
import { isDeadObject } from './cross-compartment';

const HTML = 'http://www.w3.org/1999/xhtml';

export type BatchState =
  | 'confirm'
  | 'queued'
  | 'running'
  | 'paused'
  | 'cancelling'
  | 'completed'
  | 'cancelled'
  | 'failed';

export type BatchAction = 'start' | 'pause' | 'resume' | 'skip' | 'cancel' | 'close';
type Result = 'indexed' | 'cached' | 'skipped' | 'error';
export type BatchProblem =
  | 'missing'
  | 'unreadable'
  | 'tooLarge'
  | 'changed'
  | 'scanFailed'
  | 'storageFailed';

export interface BatchViewState {
  state: BatchState;
  total: number;
  position: number;
  title: string;
  phase: PaperProgress['phase'] | 'preparing' | 'saving';
  page: number;
  pages: number;
  indexed: number;
  skipped: number;
  failed: number;
  result?: Result;
  canSkip: boolean;
}

export interface PaperBatchView {
  render(state: BatchViewState): void;
  showError(title: string, problem: BatchProblem, failed: number): void;
}

// Zotero 11 remembers the last control for popup dismissal and tab restoration.
// Removing a focused button alone leaves its entire detached footer reachable.
function removeFooter(root: HTMLElement): void {
  type FocusSlot = { lastFocusedElement?: Element | null };
  const host = root.ownerDocument.defaultView as {
    ZoteroPane?: FocusSlot;
    Zotero_Tabs?: { _tabs: FocusSlot[] };
  } | null;
  root.remove();
  const forget = (slot: FocusSlot) => {
    const node = slot.lastFocusedElement;
    if (node && !isDeadObject(node) && root.contains(node)) slot.lastFocusedElement = null;
  };
  if (host?.ZoteroPane) forget(host.ZoteroPane);
  host?.Zotero_Tabs?._tabs?.forEach(forget);
}

export function mountPaperBatch(
  parent: Element,
  scope: CleanupScope,
  translate: (key: string) => string,
  act: (action: BatchAction, force: boolean) => void,
): PaperBatchView {
  const doc = parent.ownerDocument;
  const html = <K extends keyof HTMLElementTagNameMap>(tag: K) =>
    doc.createElementNS(HTML, tag) as HTMLElementTagNameMap[K];
  const text = (suffix: string, data?: object) =>
    translate(`paperBatch.${suffix}`).replace(/\{(\w+)\}/gu, (match, key: string) =>
      data && Object.hasOwn(data, key) ? String(Reflect.get(data, key)) : match,
    );

  const root = html('section');
  root.setAttribute('data-neo-paper-batch', '');
  root.setAttribute('aria-label', text('title'));
  root.style.cssText =
    'box-sizing:border-box;flex:none;min-width:0;padding:5px 10px;border-top:1px solid color-mix(in srgb,currentColor 20%,transparent);background:Canvas;color:CanvasText';
  const row = html('div');
  row.style.cssText = 'display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;min-width:0';
  const heading = html('strong');
  heading.textContent = text('title');
  const status = html('span');
  status.setAttribute('data-neo-paper-batch-status', '');
  status.setAttribute('role', 'status');
  const current = html('span');
  current.setAttribute('data-neo-paper-batch-current', '');
  current.style.cssText =
    'flex:1 1 10em;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
  const result = html('span');
  result.setAttribute('data-neo-paper-batch-result', '');
  const totals = html('span');
  totals.setAttribute('data-neo-paper-batch-totals', '');
  const force = html('input');
  force.type = 'checkbox';
  force.autocomplete = 'off';
  force.setAttribute('data-neo-paper-batch-action', 'force');
  const forceLabel = html('label');
  forceLabel.append(force, text('force'));
  row.append(heading, status, current, result, totals, forceLabel);

  const controls = {} as Record<BatchAction, HTMLButtonElement>;
  const actions: readonly BatchAction[] = ['start', 'pause', 'resume', 'skip', 'cancel', 'close'];
  for (const action of actions) {
    const button = html('button');
    button.type = 'button';
    button.textContent = text(action);
    button.style.cssText = 'font:inherit;padding:2px 7px';
    button.setAttribute('data-neo-paper-batch-action', action);
    scope.addEventListener(button, 'click', () => act(action, force.checked));
    controls[action] = button;
    row.append(button);
  }
  const errors = html('details');
  errors.hidden = true;
  const errorSummary = html('summary');
  errorSummary.setAttribute('data-neo-paper-batch-error', '');
  errorSummary.style.cssText =
    'cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
  const errorList = html('ul');
  errorList.style.cssText =
    'max-height:8em;overflow:auto;margin-block:2px;padding-inline-start:2em';
  errors.append(errorSummary, errorList);
  root.append(row, errors);
  parent.append(root);
  scope.add(() => removeFooter(root));

  return {
    render(view: BatchViewState) {
      const { state } = view;
      root.dataset.state = state;
      root.dataset.position = String(view.position);
      root.dataset.total = String(view.total);
      root.dataset.page = String(view.page);
      root.dataset.pages = String(view.pages);
      root.dataset.phase = view.phase;
      root.dataset.indexed = String(view.indexed);
      root.dataset.skipped = String(view.skipped);
      root.dataset.failed = String(view.failed);
      const confirm = state === 'confirm';
      const active = state === 'queued' || state === 'running' || state === 'paused';
      const start = confirm && view.total > 0;
      let message: string;
      if (confirm) message = view.total ? text('confirm', view) : text('empty');
      else if (view.position && (state === 'running' || state === 'paused')) {
        const phase = text(state === 'paused' ? state : view.phase, view);
        message = text('position', { position: view.position, total: view.total, phase });
      } else message = text(state);
      if (status.textContent !== message) status.textContent = message;
      if (current.textContent !== view.title) {
        current.textContent = view.title;
        current.title = view.title;
      }
      current.hidden = !view.title;
      result.dataset.result = view.result ?? '';
      result.textContent = view.result && view.result !== 'error' ? text(view.result) : '';
      result.hidden = !result.textContent;
      totals.hidden = confirm;
      totals.textContent = text('totals', view);
      forceLabel.hidden = !start;
      controls.start.hidden = !start;
      controls.pause.hidden = !active || state === 'paused';
      controls.pause.disabled = view.phase === 'saving' && !view.result;
      controls.resume.hidden = state !== 'paused';
      controls.skip.hidden = !active;
      controls.skip.disabled = !view.canSkip;
      controls.cancel.hidden = !active;
      controls.close.hidden = active || state === 'cancelling';
    },
    showError(title: string, problem: BatchProblem, failed: number) {
      const line = html('li');
      line.textContent = `${title}: ${text(problem)}`;
      errorList.append(line);
      errorSummary.textContent = text('errors', { failed, last: line.textContent });
      errorSummary.title = errorSummary.textContent;
      errors.hidden = false;
    },
  };
}
