import { mainCollectionIdentity, mainCollectionRefs } from '../../../toolkit/main';
import { t, type AppLanguage } from '../../../i18n';
import { fuzzyMatchScore } from '../../../ui/fuzzy';
import type { PickerColumn, PickerItem } from '../../../main/picker/model';
import type { PickerProvider } from '../../../main/picker/types';

export interface NativePin {
  readonly id: number;
  readonly libraryID: number;
  readonly native: object;
}

export type CollectionChoice = NativePin | { readonly id: 'root' | 'create' };

/** A choice belongs to the source that presented it, independently of its display row. */
export const nativeCandidates = new WeakMap<
  PickerItem,
  CollectionChoice & { readonly source: PickerProvider }
>();

interface CollectionCandidateOptions {
  readonly title?: string;
  readonly target?: PickerProvider['target'];
  readonly presentation?: 'compact';
  readonly help?: PickerProvider['help'];
  readonly libraryName?: string;
  readonly memberships?: readonly (readonly number[])[];
  readonly targetCount?: number;
  readonly present?: boolean;
  readonly includeCreate?: boolean;
  readonly includeRoot?: boolean;
  readonly excludeIDs?: ReadonlySet<number>;
  readonly excludeSubtree?: number;
  readonly preferredID?: number;
  readonly language?: AppLanguage;
}

/** Same-library identities only; coverage always means direct membership, never recursive visibility. */
export function createCollectionCandidateProvider(
  libraryID: number,
  options: CollectionCandidateOptions = {},
): PickerProvider {
  const language = options.language ?? 'en';
  const text = (key: string): string => t(`picker.${key}`, language);
  const library = options.libraryName ?? text('libraryName').replace('{id}', String(libraryID));
  const compact = options.presentation === 'compact';
  const markedIdentities = options.present === undefined ? undefined : new Map<number, object>();
  const source: PickerProvider = {
    title: options.title ?? `${text('collections')} · ${library}`,
    target: options.target,
    placeholder: text('searchCollections'),
    help: options.help,
    async load() {
      const coverage = new Map<number, number>();
      const memberships = options.memberships;
      const itemCount = options.targetCount ?? memberships?.length;
      const badgeTotal =
        itemCount !== undefined && (itemCount > 1 || options.present === true)
          ? itemCount
          : undefined;
      for (const ids of memberships ?? []) {
        for (const id of new Set(ids)) coverage.set(id, (coverage.get(id) ?? 0) + 1);
      }
      const refs = mainCollectionRefs(libraryID);
      const excluded =
        options.excludeSubtree === undefined ? undefined : new Set([options.excludeSubtree]);
      if (excluded) {
        let size = 0;
        while (size !== excluded.size) {
          size = excluded.size;
          for (const ref of refs)
            if (ref.parentID && excluded.has(ref.parentID)) excluded.add(ref.id);
        }
      }
      const candidates: PickerItem[] = [];
      for (const ref of refs) {
        const { id, name: title, path: search, parentID } = ref;
        if (
          ref.libraryID !== libraryID ||
          excluded?.has(id) ||
          options.excludeIDs?.has(id) ||
          (options.present === false && !coverage.has(id))
        )
          continue;
        const identity = mainCollectionIdentity(id);
        const first = markedIdentities?.get(id);
        // Reloading the source must not transfer an existing mark to a replacement object.
        if (!identity || (first && first !== identity)) continue;
        if (!first) markedIdentities?.set(id, identity);
        const count = coverage.get(id) ?? 0;
        let row: PickerItem;
        if (compact) {
          const parentPath = parentID ? search.slice(0, -(title.length + ' / '.length)) : '';
          const columns: PickerColumn[] = [
            { text: title, role: 'primary', weight: 2 },
            { text: parentPath, role: 'muted', weight: 1 },
          ];
          if (badgeTotal !== undefined) {
            const textValue =
              badgeTotal > 1
                ? `${count}/${badgeTotal}${count === badgeTotal ? ' ✓' : ''}`
                : count === 1
                  ? `✓ ${text('collectionAssigned')}`
                  : '';
            columns.push({ text: textValue, role: 'badge', align: 'end' });
          }
          row = { id, title, search, collectionCandidate: 'collection', icon: 'folder', columns };
        } else {
          const membership =
            itemCount !== undefined
              ? `${text('directMembership').replace('{count}', String(count)).replace('{total}', String(itemCount))}${count === itemCount ? ` · ${text('alreadyAssigned')}` : ''}`
              : '';
          row = {
            id,
            title,
            search,
            kind: 'collection',
            collectionCandidate: 'collection',
            meta:
              [search === title ? '' : search, membership].filter(Boolean).join(' · ') || undefined,
            preview: [search, membership, text('libraryLabel').replace('{library}', () => library)]
              .filter(Boolean)
              .join('\n'),
          };
        }
        nativeCandidates.set(row, { id, libraryID, source, native: identity });
        candidates.push(row);
      }
      if (options.preferredID !== undefined)
        candidates.sort(
          (a, b) => Number(b.id === options.preferredID) - Number(a.id === options.preferredID),
        );
      if (options.includeRoot) {
        const title = compact ? text('libraryRoot') : `${library} / ${text('libraryRoot')}`;
        const row: PickerItem = {
          id: 'root',
          title,
          search: 'root',
          collectionCandidate: 'root',
          ...(compact
            ? {
                icon: 'folder',
                columns: [
                  { text: title, role: 'primary', weight: 2 },
                  { text: library, role: 'muted', weight: 1 },
                ],
              }
            : { preview: text('useLibraryRoot') }),
        };
        nativeCandidates.set(row, { id: 'root', source });
        candidates.unshift(row);
      }
      if (options.includeCreate) {
        const title = text('newCollection');
        const row: PickerItem = {
          id: 'create',
          title,
          search: '',
          collectionCandidate: 'create',
          ...(compact
            ? {
                kind: 'action',
                selectable: false,
                icon: 'plus',
                columns: [{ text: title, role: 'primary' }],
              }
            : { preview: text('newCollectionSteps').replace('{count}', String(itemCount ?? 0)) }),
        };
        nativeCandidates.set(row, { id: 'create', source });
        candidates.push(row);
      }
      return candidates;
    },
    filterItems(items, query) {
      const needle = query.trim();
      const ranked = items
        .filter((item) => item.collectionCandidate !== 'create')
        .map((item) => ({ item, score: needle ? fuzzyMatchScore(item.search, needle) : 0 }))
        .filter((entry): entry is { item: PickerItem; score: number } => entry.score !== null)
        .sort((a, b) => b.score - a.score)
        .map(({ item }) => item);
      return [
        ...ranked.slice(0, options.includeCreate ? 99 : 100),
        ...items.filter((item) => item.collectionCandidate === 'create'),
      ];
    },
    rowText(item) {
      return item.meta ? `${item.title} · ${item.meta}` : item.title;
    },
    preview(item) {
      const body = compact
        ? item.columns
            ?.slice(1)
            .map((column) => column.text)
            .filter(Boolean)
            .join('\n') || item.title
        : [item.preview ?? item.title, text('collectionId').replace('{id}', String(item.id))].join(
            '\n',
          );
      return { title: item.title, body };
    },
    emptyText: (query) =>
      options.present === false
        ? query
          ? text('noMatchingAssignedCollections').replace('{query}', () => query)
          : text('noAssignedCollections')
        : query
          ? text('noMatchingCollections').replace('{query}', () => query)
          : text('noCollections'),
  };
  return source;
}
