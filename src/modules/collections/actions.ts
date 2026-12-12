import type { MainWindow } from '../../core/contracts';
import type { ItemTargetSet } from '../../core/item-target';
import { reportDiagnosticError, type Logger } from '../../core/logging';
import {
  moveCollectionItems,
  setCollectionMembership,
  writableCollectionItem,
  type CollectionBatchOutcome,
} from '../../operations/item-collections';
import {
  createCollection,
  createCollectionAndAdd,
  deleteCollection,
  moveCollection,
  renameCollection,
} from '../../operations/collections';
import { zoteroUserLibraryID } from '../../platform/zotero-app';
import { zoteroItem } from '../../platform/zotero-items';
import {
  confirmMainCollectionAction,
  mainActiveCollection,
  mainCollectionIdentity,
  mainCollectionLibrary,
  mainCollectionLibraryName,
  mainCollectionRef,
  mainCollectionRefs,
  mainCursorCollection,
  mainLibraryWritable,
  mainTreeFocused,
  prepareMainCollectionItem,
  promptMainCollectionName,
  type MainCollectionRef,
} from '../../toolkit/main';
import type { PickerItem } from '../../main/picker/model';
import { pickerTarget } from '../../main/picker/item-target';
import { createCollectionCandidateProvider, nativeCandidates } from './providers/collections';
import { createCollectionItemsProvider } from './providers/items';
import type {
  PickerConfirmationResult,
  PickerOpenOptions,
  PickerProvider,
} from '../../main/picker/types';
import { t, type AppLanguage } from '../../i18n';
import { batchStatus } from '../../i18n/batch-result';

const compactLayout = { panes: 1, compact: true } as const;

export interface CollectionTargetRequest {
  readonly source: 'main' | 'reader';
  readonly resolveTargets: () => ItemTargetSet;
  readonly label: 'Selection' | 'context item';
}

export type CollectionConfirmation<T = PickerItem> = (
  candidate: T,
  isCurrent: () => boolean,
  query: string,
) => PickerConfirmationResult | Promise<PickerConfirmationResult>;

export type CollectionPickerOptions = Pick<PickerOpenOptions, 'layout' | 'multiSelect'> & {
  readonly confirmMany?: CollectionConfirmation<readonly PickerItem[]>;
};

export interface CollectionActionHost {
  readonly window: MainWindow;
  readonly logger: Logger;
  readonly language: () => AppLanguage;
  readonly isCurrent: () => boolean;
  readonly status: (message: string) => void;
  readonly navigate: (collectionID: number) => Promise<void>;
  readonly choose: (
    source: PickerProvider,
    confirm: CollectionConfirmation,
    options?: CollectionPickerOptions,
  ) => void;
  readonly captureCurrent: () => () => boolean;
}

type MembershipAction = 'collectionAdd' | 'collectionRemove' | 'collectionMove';

class CollectionWorkflowError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

function requireCurrent(current: () => boolean): void {
  if (!current()) throw new CollectionWorkflowError('actionClosed');
}

function membershipMessage(
  action: MembershipAction,
  result: CollectionBatchOutcome,
  missing: number,
  locale: AppLanguage,
): string {
  const summary = batchStatus(
    action,
    missing ? { ...result, unavailable: (result.unavailable ?? 0) + missing } : result,
    locale,
  );
  return withCacheWarning(summary, result.cacheWarning, locale);
}

function withCacheWarning(
  message: string,
  warning: boolean | undefined,
  locale: AppLanguage,
): string {
  return warning
    ? `${message} · ${t('workflow.collections.savedRefreshWarning', locale)}`
    : message;
}

function membershipInventory(
  items: readonly Zotero.Item[],
  preferredID: number | undefined,
  present: boolean,
  logger: Logger,
) {
  const groups = new Map<
    number,
    { libraryID: number; memberships: number[][]; examples: Zotero.Item[]; assigned: boolean }
  >();
  let failed = 0;
  for (const item of items) {
    try {
      const libraryID = item.libraryID;
      if (!mainLibraryWritable(libraryID) || !writableCollectionItem(item, libraryID)) continue;
      const memberships = item.getCollections();
      let group = groups.get(libraryID);
      if (!group) {
        group = { libraryID, memberships: [], examples: [], assigned: false };
        groups.set(libraryID, group);
      }
      group.memberships.push(memberships);
      if (group.examples.length < 2) group.examples.push(item);
      group.assigned ||= memberships.length > 0;
    } catch (error) {
      failed++;
      reportDiagnosticError(logger, 'Collection item eligibility could not be read', error);
    }
  }
  let group =
    (preferredID === undefined ? undefined : groups.get(preferredID)) ??
    groups.values().next().value;
  if (!present && !group?.assigned) {
    for (const alternative of groups.values()) {
      if (!alternative.assigned) continue;
      group = alternative;
      break;
    }
  }
  return { group, failed };
}

function scopeTitle(title: string, library: string, locale: AppLanguage): string {
  return t('workflow.collections.membershipScope', locale)
    .replace('{title}', () => title)
    .replace('{library}', () => library);
}

/** Re-resolution can revoke acceptance, but never supplies a replacement write set. */
function captureTargets({ source, resolveTargets }: CollectionTargetRequest) {
  const resolved = resolveTargets();
  if (resolved.source !== source) throw new CollectionWorkflowError('selectionChanged');
  const initial = { ...resolved, items: [...resolved.items] };
  const original = new Map<number, { item: Zotero.Item; libraryID: number }>();
  for (const item of initial.items) original.set(item.id, { item, libraryID: item.libraryID });
  const origin = initial.presentation?.origin;
  return {
    initial,
    check() {
      const current = resolveTargets();
      if (
        current.source !== source ||
        current.presentation?.origin !== origin ||
        current.total !== initial.total
      )
        throw new CollectionWorkflowError('selectionChanged');
      const currentIDs = new Set<number>();
      for (const item of current.items) {
        const captured = original.get(item.id);
        if (
          captured?.item !== item ||
          captured.libraryID !== item.libraryID ||
          currentIDs.has(item.id)
        )
          throw new CollectionWorkflowError('selectionChanged');
        currentIDs.add(item.id);
      }
      if (currentIDs.size !== original.size) {
        for (const [id, { item }] of original) {
          if (item.id !== id || (!currentIDs.has(id) && zoteroItem(id) === item && !item.deleted))
            throw new CollectionWorkflowError('selectionChanged');
        }
      }
    },
  };
}

function writable(libraryID: number): void {
  if (!mainLibraryWritable(libraryID)) throw new CollectionWorkflowError('libraryUnavailable');
}

function candidateID({ id, collectionCandidate }: PickerItem): number | undefined {
  if (
    (collectionCandidate === undefined || collectionCandidate === 'collection') &&
    typeof id === 'number' &&
    Number.isSafeInteger(id) &&
    id > 0
  )
    return id;
}

function chooseCollection(candidate: PickerItem, libraryID: number): CollectionPin {
  const id = candidateID(candidate);
  if (id === undefined) throw new CollectionWorkflowError('chooseCollection');
  return new CollectionPin(id, libraryID, nativeCandidates.get(candidate));
}

function chooseParent(candidate: PickerItem, libraryID: number): CollectionPin | undefined {
  if (candidate.id === 'root' && candidate.collectionCandidate === 'root') return;
  return chooseCollection(candidate, libraryID);
}

/** Keep the accepted native identity across a picker step, modal, or queued save. */
class CollectionPin {
  constructor(
    readonly id: number,
    readonly libraryID: number,
    readonly original: object | undefined,
  ) {}

  static capture({ id, libraryID }: MainCollectionRef): CollectionPin {
    return new CollectionPin(id, libraryID, mainCollectionIdentity(id));
  }

  isCurrent(): boolean {
    return !!this.original && mainCollectionIdentity(this.id) === this.original;
  }

  read(): MainCollectionRef {
    const collection = this.isCurrent() ? mainCollectionRef(this.id) : undefined;
    if (collection?.libraryID !== this.libraryID)
      throw new CollectionWorkflowError('collectionUnavailable');
    return collection;
  }
}

export class CollectionMembershipActions {
  readonly #host: CollectionActionHost;
  #inNativeDialog = false;
  #renameDraft: { readonly original: object; readonly name: string } | undefined;

  constructor(host: CollectionActionHost) {
    this.#host = host;
  }

  open(request: CollectionTargetRequest, present: boolean): void {
    const { window, logger } = this.#host;
    this.start(() => {
      const { initial, check } = captureTargets(request);
      const { items, missing } = initial;
      const locale = this.#host.language();
      const action = present ? 'collectionAdd' : 'collectionRemove';
      const active = mainActiveCollection(window);
      const { group, failed } = membershipInventory(
        items,
        active?.libraryID ?? mainCollectionLibrary(window)?.libraryID,
        present,
        logger,
      );
      if (!group || (!present && !group.assigned)) {
        const unchanged = group?.memberships.length ?? 0;
        this.status(
          membershipMessage(
            action,
            {
              done: 0,
              unchanged,
              unavailable: items.length - unchanged - failed,
              failed,
            },
            missing,
            locale,
          ),
        );
        return;
      }
      const { libraryID, examples } = group;
      const libraryName = mainCollectionLibraryName(libraryID) || String(libraryID);
      const count = items.length + missing;
      const titleTarget = t(
        count === 1 ? 'workflow.collections.oneTarget' : 'workflow.collections.manyTargets',
        locale,
      ).replace('{count}', String(count));
      const target = pickerTarget(initial, locale, examples, group.memberships.length);
      const help =
        libraryID !== zoteroUserLibraryID() || items.some((item) => item.libraryID !== libraryID)
          ? t('picker.libraryLabel', locale).replace('{library}', () => libraryName)
          : '';
      let initialCoverage: number[][] | undefined = group.memberships;
      const apply = (candidate: PickerItem, current: () => boolean) =>
        this.saveMembership(chooseCollection(candidate, libraryID), items, present, current);
      const compact = { target, presentation: 'compact', libraryName, language: locale } as const;
      const source = createCollectionCandidateProvider(libraryID, {
        title: t(
          present ? 'workflow.collections.addTitle' : 'workflow.collections.removeTitle',
          locale,
        ).replace('{target}', () => titleTarget),
        ...compact,
        help: help ? { query: help, list: help } : undefined,
        get memberships() {
          if (initialCoverage) {
            const coverage = initialCoverage;
            initialCoverage = undefined;
            return coverage;
          }
          const live = membershipInventory(items, libraryID, true, logger).group;
          return live?.libraryID === libraryID ? live.memberships : [];
        },
        targetCount: count,
        present,
        includeCreate: present,
        preferredID: active?.id,
      });
      let originalQuery: string | undefined;
      const create = present
        ? this.creationConfirmation(libraryID, `${libraryName} / (root)`, {
            checkTargets: check,
            confirmation: (name, path) => [
              t('workflow.collections.createAndAddConfirmTitle', locale),
              t('workflow.collections.createAndAddConfirmMessage', locale)
                .replace('{name}', () => name)
                .replace('{parent}', () => path)
                .replace('{target}', () => `${target.summary} — ${target.names}`),
            ],
            cancel: () => {
              const query = originalQuery;
              originalQuery = undefined;
              return { keepOpen: true, source, query, multiSelect: true };
            },
            commit: async ({ name, parentID }, current) =>
              this.finishMembership(
                action,
                await createCollectionAndAdd(items, libraryID, name, parentID, current),
                missing,
                locale,
                current,
              ),
          })
        : undefined;
      this.openPicker(
        source,
        async (candidate, current, query) => {
          if (create && originalQuery !== undefined) return create(candidate, current, query);
          check();
          if (create && candidate.id === 'create' && candidate.collectionCandidate === 'create') {
            writable(libraryID);
            originalQuery = query;
            return {
              keepOpen: true,
              query: '',
              multiSelect: false,
              source: createCollectionCandidateProvider(libraryID, {
                ...compact,
                title: scopeTitle(t('picker.chooseCollectionParent', locale), libraryName, locale),
                includeRoot: true,
              }),
            };
          }
          const result = await apply(candidate, current);
          return this.finishMembership(action, result, missing, locale, current);
        },
        {
          layout: compactLayout,
          multiSelect: true,
          confirmMany: (candidates, current) => {
            if (originalQuery !== undefined) throw new CollectionWorkflowError('chooseCollection');
            check();
            return this.applyMembershipMany(candidates, initial, locale, apply, current);
          },
        },
      );
    });
  }

  find(): void {
    this.start(() => {
      const scope = mainCollectionLibrary(this.#host.window);
      if (!scope) throw new CollectionWorkflowError('chooseLibrary');
      const language = this.#host.language();
      this.openPicker(
        createCollectionCandidateProvider(scope.libraryID, {
          title: `${t('picker.findCollections', language)} · ${scope.name}`,
          language,
          libraryName: scope.name,
        }),
        async (candidate, current) => {
          const { id } = chooseCollection(candidate, scope.libraryID).read();
          requireCurrent(current);
          await this.#host.navigate(id);
        },
      );
    });
  }

  addItems(): void {
    this.start(() => {
      const collection = mainActiveCollection(this.#host.window);
      if (!collection) throw new CollectionWorkflowError('chooseCollection');
      const { libraryID } = collection;
      writable(libraryID);
      const accepted = CollectionPin.capture(collection);
      const language = this.#host.language();
      this.openPicker(
        createCollectionItemsProvider(collection, language),
        async (candidate, current) => {
          const itemID = candidateID(candidate);
          if (itemID === undefined) throw new CollectionWorkflowError('collectionUnavailable');
          accepted.read();
          writable(libraryID);
          const original = nativeCandidates.get(candidate);
          if (!original || zoteroItem(itemID, libraryID) !== original)
            throw new Error('Item target changed');
          const item = await prepareMainCollectionItem(itemID, libraryID);
          if (item !== original) throw new Error('Item target changed');
          const result = await this.saveMembership(accepted, [item], true, current);
          const summary = membershipMessage('collectionAdd', result, 0, this.#host.language());
          return {
            keepOpen: true,
            message: result.done
              ? `${summary} · ${t('picker.collectionItemSaved', language)}`
              : summary,
          };
        },
      );
    });
  }

  moveItems(request: CollectionTargetRequest): void {
    const { window } = this.#host;
    this.start(() => {
      const source = mainActiveCollection(window);
      if (!source) throw new CollectionWorkflowError('chooseSource');
      const { id, libraryID } = source;
      writable(libraryID);
      const accepted = CollectionPin.capture(source);
      const sameSource = () => {
        const active = mainActiveCollection(window);
        return active?.id === id && active.libraryID === libraryID && accepted.isCurrent();
      };
      const { initial, check } = captureTargets(request);
      const { items, missing } = initial;
      const locale = this.#host.language();
      if (!items.length) {
        this.status(membershipMessage('collectionMove', { done: 0 }, missing, locale));
        return;
      }
      const libraryName = mainCollectionLibraryName(libraryID) || String(libraryID);
      this.openPicker(
        createCollectionCandidateProvider(libraryID, {
          target: pickerTarget(initial, locale),
          title: scopeTitle(
            t('workflow.collections.moveItemsTitle', locale).replace('{source}', () => source.path),
            libraryName,
            locale,
          ),
          libraryName,
          language: locale,
          excludeIDs: new Set([id]),
        }),
        async (candidate, current) => {
          check();
          if (!sameSource()) throw new CollectionWorkflowError('sourceChanged');
          const result = await this.saveMembership(
            chooseCollection(candidate, libraryID),
            items,
            id,
            () => current() && sameSource(),
          );
          return this.finishMembership('collectionMove', result, missing, locale, current);
        },
      );
    });
  }

  move(): void {
    const { window } = this.#host;
    this.start(() => {
      const preferred = this.collectionTarget()();
      const libraryID = preferred?.libraryID ?? mainCollectionLibrary(window)?.libraryID;
      if (libraryID === undefined) throw new CollectionWorkflowError('chooseLibrary');
      writable(libraryID);
      const language = this.#host.language();
      const presentation = {
        presentation: 'compact',
        libraryName: mainCollectionLibraryName(libraryID),
        language,
      } as const;
      let moving: CollectionPin | undefined;
      this.openPicker(
        createCollectionCandidateProvider(libraryID, {
          title: t('picker.moveCollectionSource', language),
          ...presentation,
          preferredID: preferred?.id,
        }),
        async (candidate, current) => {
          writable(libraryID);
          if (!moving) {
            const accepted = chooseCollection(candidate, libraryID);
            const target = accepted.read();
            const excluded = new Set([target.id]);
            const refs = mainCollectionRefs(libraryID);
            let size: number;
            do {
              size = excluded.size;
              for (const ref of refs) {
                if (ref.parentID && excluded.has(ref.parentID)) excluded.add(ref.id);
              }
            } while (excluded.size !== size);
            moving = accepted;
            return {
              keepOpen: true,
              query: '',
              source: createCollectionCandidateProvider(libraryID, {
                ...presentation,
                title: `${t('picker.moveCollection', language)} · ${target.path}`,
                includeRoot: true,
                excludeIDs: excluded,
              }),
            };
          }
          const parent = chooseParent(candidate, libraryID)?.read();
          const { name } = moving.read();
          await moveCollection(moving.id, parent?.id ?? false, current);
          this.status(`✓ Moved collection ${name}`, current);
        },
        { layout: compactLayout },
      );
    });
  }

  create(): void {
    const { window } = this.#host;
    this.start(() => {
      const cursor = mainTreeFocused(window, 'collections')
        ? mainCursorCollection(window)
        : undefined;
      const scope = mainCollectionLibrary(window);
      const libraryID = cursor?.libraryID ?? scope?.libraryID;
      if (!libraryID) throw new CollectionWorkflowError('chooseLibrary');
      writable(libraryID);
      const language = this.#host.language();
      const create = this.creationConfirmation(libraryID, `Library ${libraryID} / (root)`, {
        confirmation: (name, path) => ['Create collection', `Create “${name}” under ${path}?`],
        commit: async ({ name, parentID, path }, current) => {
          await createCollection(libraryID, name, parentID, current);
          this.status(`✓ Created “${name}” under ${path}`, current);
        },
      });
      this.openPicker(
        createCollectionCandidateProvider(libraryID, {
          title: t('picker.chooseCollectionParent', language),
          language,
          libraryName: scope?.name,
          includeRoot: true,
          preferredID: cursor?.id ?? mainActiveCollection(window)?.id,
        }),
        create,
      );
    });
  }

  rename(): void {
    this.dialogAction(true);
  }

  removeCollection(): void {
    this.dialogAction(false);
  }

  /** Both creation paths validate the same parent, library, and intent between native modal calls. */
  private creationConfirmation(
    libraryID: number,
    rootPath: string,
    plan: {
      confirmation: (name: string, path: string) => [string, string];
      checkTargets?: () => void;
      cancel?: () => PickerConfirmationResult;
      commit: (
        created: { name: string; parentID: number | false; path: string },
        current: () => boolean,
      ) => Promise<PickerConfirmationResult>;
    },
  ): CollectionConfirmation {
    const { window } = this.#host;
    let draft = '';
    return (candidate: PickerItem, current: () => boolean) => {
      const accepted = chooseParent(candidate, libraryID);
      const path = accepted?.read().path ?? rootPath;
      const scopeLibrary = mainCollectionLibrary(window)?.libraryID;
      const check = () => {
        plan.checkTargets?.();
        writable(libraryID);
        if (mainCollectionLibrary(window)?.libraryID !== scopeLibrary)
          throw new CollectionWorkflowError('sourceChanged');
        if (accepted && accepted.read().path !== path)
          throw new CollectionWorkflowError('collectionUnavailable');
        requireCurrent(current);
      };
      check();
      const name = this.nativeDialog(() =>
        promptMainCollectionName(window, `New collection · ${path}`, draft),
      );
      requireCurrent(current);
      if (name === undefined) return plan.cancel?.() ?? { keepOpen: true };
      check();
      draft = name;
      if (!name) throw new CollectionWorkflowError('nameRequired');
      const confirmed = this.nativeDialog(() =>
        confirmMainCollectionAction(window, ...plan.confirmation(name, path)),
      );
      requireCurrent(current);
      if (!confirmed) return plan.cancel?.() ?? { keepOpen: true };
      check();
      return plan.commit({ name, parentID: accepted?.id ?? false, path }, current);
    };
  }

  private collectionTarget(): () => MainCollectionRef | undefined {
    const { window } = this.#host;
    const read = mainTreeFocused(window, 'collections')
      ? mainCursorCollection
      : mainActiveCollection;
    return () => read(window);
  }

  private openPicker(
    source: PickerProvider,
    confirm: CollectionConfirmation,
    options?: CollectionPickerOptions,
  ): void {
    const guard =
      <T>(callback: CollectionConfirmation<T>): CollectionConfirmation<T> =>
      async (candidate, pickerCurrent, query) => {
        const current = () => this.isCurrent() && pickerCurrent();
        requireCurrent(current);
        if (this.#inNativeDialog) throw new CollectionWorkflowError('actionClosed');
        try {
          const result = await callback(candidate, current, query);
          requireCurrent(current);
          return result;
        } catch (error) {
          if (current() && error instanceof CollectionWorkflowError)
            return { keepOpen: true, message: this.failureMessage(error) };
          throw error;
        }
      };
    if (!this.isCurrent()) return;
    this.#host.choose(
      source,
      guard(confirm),
      options?.confirmMany ? { ...options, confirmMany: guard(options.confirmMany) } : options,
    );
  }

  private saveMembership(
    target: CollectionPin,
    items: readonly Zotero.Item[],
    presentOrSource: boolean | number,
    current: () => boolean,
  ): Promise<CollectionBatchOutcome> {
    requireCurrent(current);
    target.read();
    writable(target.libraryID);
    if (typeof presentOrSource === 'boolean')
      return setCollectionMembership(items, target.id, presentOrSource, current);
    if (presentOrSource === target.id) throw new CollectionWorkflowError('chooseCollection');
    return moveCollectionItems(items, presentOrSource, target.id, current);
  }

  private async applyMembershipMany(
    candidates: readonly PickerItem[],
    { items, missing }: ItemTargetSet,
    locale: AppLanguage,
    apply: (candidate: PickerItem, current: () => boolean) => Promise<CollectionBatchOutcome>,
    current: () => boolean,
  ): Promise<PickerConfirmationResult> {
    let updated = 0;
    let skipped = missing * candidates.length;
    let failed = 0;
    let incomplete = missing > 0;
    let cacheWarning = false;
    for (const candidate of candidates) {
      if (!current()) return;
      try {
        const result = await apply(candidate, current);
        const unavailable = (result.unavailable ?? 0) + (result.missingData ?? 0);
        updated += result.done;
        skipped += unavailable + (result.unchanged ?? 0);
        failed += result.failed ?? 0;
        incomplete ||= !!unavailable || !!result.failed;
        cacheWarning ||= !!result.cacheWarning;
      } catch (error) {
        if (!current()) return;
        if (error instanceof CollectionWorkflowError) skipped += items.length;
        else {
          reportDiagnosticError(
            this.#host.logger,
            'Collection membership could not be saved',
            error,
          );
          failed += items.length;
        }
        incomplete = true;
      }
    }
    if (!current()) return;
    const summary = t('workflow.collections.multiMembershipSummary', locale)
      .replace('{collections}', String(candidates.length))
      .replace('{updated}', String(updated))
      .replace('{skipped}', String(skipped))
      .replace('{failed}', String(failed));
    const message = withCacheWarning(summary, cacheWarning, locale);
    if (incomplete) return { keepOpen: true, message };
    this.status(`${updated ? '✓' : '→'} ${message}`, current);
  }

  private finishMembership(
    action: MembershipAction,
    result: CollectionBatchOutcome,
    missing: number,
    locale: AppLanguage,
    current: () => boolean,
  ): PickerConfirmationResult {
    const message = membershipMessage(action, result, missing, locale);
    if (!result.done && result.failed) return { keepOpen: true, message };
    this.status(message, current);
  }

  private dialogAction(rename: boolean): void {
    this.start((alive) => {
      const { window } = this.#host;
      const readTarget = this.collectionTarget();
      const target = readTarget();
      if (!target) throw new CollectionWorkflowError('chooseCollection');
      writable(target.libraryID);
      const accepted = CollectionPin.capture(target);
      const { original } = accepted;
      if (!original) throw new CollectionWorkflowError('collectionUnavailable');
      const current = () => alive() && accepted.isCurrent();
      const draft = this.#renameDraft;
      const response = this.nativeDialog(() =>
        rename
          ? promptMainCollectionName(
              window,
              `Rename collection · ${target.path}`,
              draft?.original === original ? draft.name : target.name,
            )
          : confirmMainCollectionAction(
              window,
              'Delete collection — keep items',
              `Delete ${target.path} and its subcollections? All items are kept in the library. Neo item undo does not restore collection structure.`,
            ),
      );
      if (!alive() || response === false) return;
      if (response === undefined) {
        this.#renameDraft = undefined;
        return;
      }
      const selected = readTarget();
      if (selected?.id !== target.id || selected.libraryID !== target.libraryID)
        throw new CollectionWorkflowError('sourceChanged');
      if (!current() || selected.path !== target.path)
        throw new CollectionWorkflowError('collectionUnavailable');
      writable(target.libraryID);
      if (!alive()) return;
      const next =
        response === true ? undefined : (this.#renameDraft = { original, name: response });
      if (next && !next.name) throw new CollectionWorkflowError('nameRequired');
      const saving = next
        ? renameCollection(target.id, next.name, current)
        : deleteCollection(target.id, current);
      return saving.then(() => {
        if (next && this.#renameDraft === next) this.#renameDraft = undefined;
        this.status(
          next
            ? `✓ Renamed ${target.path} to “${next.name}”`
            : `✓ Deleted ${target.path}; all items kept`,
          alive,
        );
      });
    }, true);
  }

  private nativeDialog<T>(invoke: () => T): T {
    this.#inNativeDialog = true;
    try {
      return invoke();
    } finally {
      this.#inNativeDialog = false;
    }
  }

  private isCurrent(): boolean {
    return !this.#host.window.closed && this.#host.isCurrent();
  }

  private start(action: (current: () => boolean) => void | Promise<void>, capture = false): void {
    if (!this.isCurrent() || this.#inNativeDialog) return;
    let current = () => this.isCurrent();
    const fail = (error: unknown) => {
      if (current()) this.status(`✗ ${this.failureMessage(error)}`, current);
    };
    try {
      if (capture) {
        const captured = this.#host.captureCurrent();
        current = () => this.isCurrent() && captured();
      }
      void action(current)?.catch(fail);
    } catch (error) {
      fail(error);
    }
  }

  private status(message: string, current?: () => boolean): void {
    if (current ? current() : this.isCurrent()) this.#host.status(message);
  }

  private failureMessage(error: unknown): string {
    if (error instanceof CollectionWorkflowError)
      return t(`workflow.collections.${error.reason}`, this.#host.language());
    reportDiagnosticError(this.#host.logger, 'Collection workflow failed', error);
    return t('workflow.collections.failed', this.#host.language());
  }
}
