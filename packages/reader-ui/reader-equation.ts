import type { VisualItem } from './model.ts';
import { button } from './view.ts';

export function equationAction(
  item: VisualItem,
  recognize: (item: VisualItem) => void,
  enabled: boolean,
) {
  const caption = /^zh\b/i.test(navigator.language) ? '识别为 LaTeX' : 'Recognize as LaTeX';
  const action = button(caption, () => recognize(item), undefined, 'equation-action');
  action.dataset.equationRecognize = item.id;
  action.disabled = !enabled || !item.subjectBox;
  return action;
}

export function reviewFlags(item: VisualItem): readonly string[] {
  return item.kind === 'equation' && item.flags.includes('missing-caption')
    ? item.flags.filter((flag) => flag !== 'missing-caption')
    : item.flags;
}
