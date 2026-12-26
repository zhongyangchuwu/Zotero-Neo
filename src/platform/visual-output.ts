import type { NotePlan } from '../core/visual-library';
import { readOutput, resolveVisual } from '../core/visual-target';
import { currentPaper } from './visual-catalog';
import { createImageAnnotation, createVisualNote } from './visual-notes';
import { VisualRenderer } from './visual-renderer';

export function exportPlan(
  owner: Window,
  plan: NotePlan,
  renderer: VisualRenderer,
  signal: AbortSignal,
) {
  return createVisualNote(
    owner,
    plan,
    ({ attachmentID, item, box, paper }) =>
      renderer.render(attachmentID, paper.hash, item.pageIndex, box, 2400, signal),
    signal,
  );
}

export async function outputFromReader(
  owner: Window,
  attachmentID: number,
  hash: string,
  data: string,
  signal: AbortSignal,
) {
  const { entries, mode, discussion, footnotes } = readOutput(data);
  const renderer = new VisualRenderer(owner);
  try {
    const source = await currentPaper(owner, hash, attachmentID, renderer, signal);
    signal.throwIfAborted();
    const targets = entries.map((ref) => resolveVisual(source, ref, mode === 'annotation'));
    if (mode === 'annotation') return await createImageAnnotation(owner, targets[0], signal);
    return await exportPlan(
      owner,
      { rows: [{ name: '', entries: targets }], discussion, footnotes },
      renderer,
      signal,
    );
  } finally {
    renderer.destroy();
  }
}
