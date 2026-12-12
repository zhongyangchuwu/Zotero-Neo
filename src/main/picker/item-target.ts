import type { ItemTargetSet } from '../../core/item-target';
import { t, type AppLanguage } from '../../i18n';
import type { PickerTarget } from './types';

export function itemTargetTitle(item: Zotero.Item | undefined, id: number): string {
  try {
    const title = item?.getDisplayTitle?.()?.trim() || item?.getField?.('title')?.trim();
    if (title) return title;
  } catch {
    // Unloaded metadata must not hide the identity of a workset member.
  }
  return `Item ${id}`;
}

/** Describe the captured set, not the row focused after the chooser opens. */
export function pickerTarget(
  targets: ItemTargetSet,
  language: AppLanguage,
  examples = targets.items,
  eligible = examples.length,
): PickerTarget {
  const origin = targets.presentation?.origin;
  const context = origin === 'native-selection' ? 'nativeSelection' : origin;
  const count = targets.items.length + targets.missing;
  const summary = t(
    origin ? 'workflow.itemTarget.main.summary' : 'workflow.itemTarget.context.summary',
    language,
  )
    .replace(
      '{context}',
      t(context ? `workflow.itemTarget.main.${context}` : 'workflow.itemTarget.reader', language),
    )
    .replace('{count}', String(count))
    .replace('{outside}', String(targets.presentation?.outsideCurrentList ?? 0));
  const titles = examples.slice(0, 2).map((item) => itemTargetTitle(item, item.id));
  if (eligible > titles.length) titles.push(`+${eligible - titles.length}`);
  return {
    summary:
      eligible < count
        ? `${summary} · ${t('workflow.itemTarget.eligible', language).replace('{count}', String(eligible))}`
        : summary,
    names: titles.join(' · '),
    workset: origin === 'selection',
  };
}
