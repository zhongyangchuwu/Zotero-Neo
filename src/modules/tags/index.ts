import type { Cleanup } from '../../core/cleanup';
import type { ItemTargetSet } from '../../core/item-target';
import type { Logger } from '../../core/logging';
import type { ModuleScope } from '../../core/module-host';
import {
  neoCommandLanguage,
  tagSeparatorFromPreferences,
  type PreferenceReader,
} from '../../core/preferences';
import { isWritableTagItem, setItemTag } from '../../operations/item-tags';
import { zoteroLocale } from '../../platform/zotero-app';
import { zoteroLibraryTags } from '../../platform/zotero-tags';
import type { PickerOpenOptions, PickerProvider } from '../../main/picker/types';
import { pickerTarget } from '../../main/picker/item-target';
import { createTagCandidateProvider, type TagRecord } from '../../main/picker/providers/tags';
import { t, type AppLanguage } from '../../i18n';
import { batchStatus, type BatchOutcome } from '../../i18n/batch-result';

interface TagModuleHost {
  readonly logger: Logger;
  readonly preferences: PreferenceReader;
  readonly choose: (options: PickerOpenOptions) => Cleanup | null;
  readonly status: (message: string) => void;
  readonly readFilter: () => readonly string[];
  readonly captureScopeTags: () => () => Promise<readonly TagRecord[]>;
  readonly applyFilter: (tags: readonly string[]) => Promise<number>;
}

export interface TagModule {
  add(targets: ItemTargetSet): boolean;
  remove(targets: ItemTargetSet): boolean;
  toggleFilter(): boolean;
  clearFilters(): boolean;
}

function mergeTags(...sources: readonly (readonly TagRecord[])[]): TagRecord[] {
  const byName = new Map<string, TagRecord>();
  for (const source of sources) {
    for (const record of source) {
      if (!byName.has(record.tag)) byName.set(record.tag, record);
    }
  }
  return [...byName.values()];
}

function presenceLabel(count: number | undefined, total: number, language: AppLanguage) {
  if (!count) return undefined;
  return t(count === total ? 'picker.tagAssignedAll' : 'picker.tagAssignedSome', language)
    .replace('{count}', String(count))
    .replace('{total}', String(total));
}

/** The picker owns admission for every item, not the lifetime of the whole window. */
export function createTagModule(scope: ModuleScope, host: TagModuleHost): TagModule {
  const { logger, preferences } = host;
  const run = scope.latest();
  const language = () => neoCommandLanguage(preferences, zoteroLocale());
  const choose = (
    source: PickerProvider,
    apply: (name: string, current: () => boolean) => Promise<void>,
  ) =>
    run((current, onClose) =>
      host.choose({
        source,
        onClose,
        confirm: (item) => {
          const name = item.tagCandidate === 'namespace' ? '' : item.tagName?.trim();
          if (name && current()) return apply(name, current);
        },
      }),
    );

  function toggleFilter() {
    const locale = language();
    const active = host.readFilter();
    const activeSet = new Set(active);
    const getTags = host.captureScopeTags();
    choose(
      createTagCandidateProvider({
        title: t('action.toggleTagFilter', locale),
        placeholder: t('picker.searchTagFilters', locale),
        language: locale,
        separator: tagSeparatorFromPreferences(preferences),
        loadTags: async () =>
          mergeTags(
            await getTags(),
            active.map((tag) => ({ tag })),
          ),
        describe: (tag) => (activeSet.has(tag) ? t('picker.activeTagFilter', locale) : undefined),
      }),
      async (name, current) => {
        const key = name.toLocaleLowerCase();
        const rest = active.filter((tag) => tag.toLocaleLowerCase() !== key);
        const removed = rest.length !== active.length;
        if (!removed) rest.push(name);
        const matches = await host.applyFilter(rest);
        if (current())
          host.status(
            `✓ ${removed ? 'Removed' : 'Added'} tag filter “${name}” · ${matches} item${matches === 1 ? '' : 's'}`,
          );
      },
    );
  }

  function clearFilters() {
    run((current) => {
      if (!host.readFilter().length) {
        host.status('→ No tag filters active');
        return;
      }
      void host
        .applyFilter([])
        .then((matches) => {
          if (current())
            host.status(`✓ Cleared tag filters · ${matches} item${matches === 1 ? '' : 's'}`);
        })
        .catch((error) => {
          logger.debug(`clear tag filters failed: ${String(error)}`);
          if (current()) host.status('✗ Unable to clear tag filters');
        });
    });
  }

  function edit(targets: ItemTargetSet, present: boolean) {
    const locale = language();
    // Picker focus can change the surface selection. Never resolve it again.
    const items: Zotero.Item[] = [];
    const assigned = new Map<string, number>();
    let unavailable = targets.missing;
    let failed = 0;
    for (const item of targets.items) {
      try {
        if (!isWritableTagItem(item)) {
          unavailable++;
          continue;
        }
        for (const { tag } of item.getTags()) assigned.set(tag, (assigned.get(tag) ?? 0) + 1);
        items.push(item);
      } catch (error) {
        failed++;
        logger.debug(`tag lookup failed for item ${item.id}: ${String(error)}`);
      }
    }
    const report = (result: BatchOutcome) => {
      if (unavailable) result.unavailable = (result.unavailable ?? 0) + unavailable;
      if (failed) result.failed = (result.failed ?? 0) + failed;
      if (scope.isCurrent())
        host.status(batchStatus(present ? 'tagAdd' : 'tagRemove', result, locale));
    };
    if (!items.length || (!present && !assigned.size))
      return report({ done: 0, unchanged: items.length });
    const tags = [...assigned.keys()].map((tag) => ({ tag }));
    const loadTags = async () => {
      if (!present) return tags;
      const ids = new Set(items.map((item) => item.libraryID));
      const libraries = await Promise.all(
        [...ids].map(async (id) => {
          try {
            return await zoteroLibraryTags(id);
          } catch (error) {
            logger.debug(`tag candidates unavailable for library ${id}: ${String(error)}`);
            return [];
          }
        }),
      );
      return mergeTags(...libraries, tags);
    };
    choose(
      createTagCandidateProvider({
        title: t(present ? 'workflow.tags.addTitle' : 'workflow.tags.removeTitle', locale),
        target: pickerTarget(targets, locale, items),
        placeholder: t(present ? 'picker.searchOrCreateTag' : 'picker.searchAssignedTags', locale),
        language: locale,
        separator: tagSeparatorFromPreferences(preferences),
        allowCreate: present,
        loadTags,
        describe: present
          ? (tag) => presenceLabel(assigned.get(tag), items.length, locale)
          : undefined,
      }),
      async (name, isCurrent) => {
        const result = await setItemTag(items, name, present, { isCurrent, logger });
        if (isCurrent()) report(result);
      },
    );
  }

  const contexts = ['main-normal', 'reader-normal'] as const;
  return {
    add: scope.bind<ItemTargetSet>(contexts, 'addTag', (targets) => edit(targets, true)),
    remove: scope.bind<ItemTargetSet>(contexts, 'removeTag', (targets) => edit(targets, false)),
    toggleFilter: scope.bind<void>('main-normal', 'toggleTagFilter', toggleFilter),
    clearFilters: scope.bind<void>('main-normal', 'clearTagFilters', clearFilters),
  };
}
