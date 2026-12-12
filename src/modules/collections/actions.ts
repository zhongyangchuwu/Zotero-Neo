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

interface PickerStep {
  readonly source: PickerProvider;
  readonly confirm: StepConfirmation;
  readonly confirmMany?: CollectionPickerOptions['confirmMany'];
}

type StepResult = PickerConfirmationResult | { readonly next: PickerStep; readonly query: string };
type StepConfirmation = (
  ...args: Parameters<CollectionConfirmation>
) => StepResult | Promise<StepResult>;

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
    { libraryID: number; memberships: number[][]; examples: Zotero.Item[] }
  >();
  let failed = 0;
  for (const item of items) {
    try {
      const libraryID = item.libraryID;
      if (!mainLibraryWritable(libraryID) || !writableCollectionItem(item, libraryID)) continue;
      const memberships = item.getCollections();
      let group = groups.get(libraryID);
      if (!group) {
        group = { libraryID, memberships: [], examples: [] };
        groups.set(libraryID, group);
      }
      group.memberships.push(memberships);
      if (group.examples.length < 2) group.examples.push(item);
    } catch (error) {
      failed++;
      reportDiagnosticError(logger, 'Collection item eligibility could not be read', error);
    }
  }
  let group =
    (preferredID === undefined ? undefined : groups.get(preferredID)) ??
    groups.values().next().value;
  if (!present && !group?.memberships.some(assigned)) {
    for (const alternative of groups.values()) {
      if (!alternative.memberships.some(assigned)) continue;
      group = alternative;
      break;
    }
  }
  return { group, failed };
}

function assigned(ids: readonly number[]): boolean {
  return ids.length > 0;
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
  return new CollectionPin(id, libraryID, nativeCandidates.get(candidate)?.native);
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
    const collection = mainCollectionRef(this.id);
    if (collection?.libraryID !== this.libraryID || !this.isCurrent())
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
    this.organize(request, present ? 'collectionAdd' : 'collectionRemove');
  }

  moveItems(request: CollectionTargetRequest): void {
    this.organize(request, 'collectionMove');
  }

  private organize(request: CollectionTargetRequest, action: MembershipAction): void {
    const { window, logger } = this.#host;
    this.start(() => {
      const active = mainActiveCollection(window);
      const present = action === 'collectionAdd';
      const from = action === 'collectionMove' ? active : undefined;
      if (action === 'collectionMove' && !from) throw new CollectionWorkflowError('chooseSource');
      const origin = from && CollectionPin.capture(from);
      if (origin) writable(origin.libraryID);
      const { initial, check } = captureTargets(request);
      const { items, missing } = initial;
      const locale = this.#host.language();
      const { group, failed } = origin
        ? { group: undefined, failed: 0 }
        : membershipInventory(
            items,
            active?.libraryID ?? mainCollectionLibrary(window)?.libraryID,
            present,
            logger,
          );
      const libraryID = origin?.libraryID ?? group?.libraryID;
      if (
        libraryID === undefined ||
        (origin ? !items.length : !present && !group?.memberships.some(assigned))
      ) {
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
      const target = pickerTarget(initial, locale, group?.examples, group?.memberships.length);
      const libraryName = mainCollectionLibraryName(libraryID) || String(libraryID);
      const count = items.length + missing;
      const help =
        !origin &&
        (libraryID !== zoteroUserLibraryID() || items.some((item) => item.libraryID !== libraryID))
          ? t('picker.libraryLabel', locale).replace('{library}', () => libraryName)
          : '';
      const sameSource = () => {
        const selected = mainActiveCollection(window);
        return (
          selected?.id === origin?.id && selected?.libraryID === libraryID && !!origin?.isCurrent()
        );
      };
      const options = { target, libraryName, language: locale };
      const compact = { ...options, presentation: 'compact' } as const;
      let initialCoverage = group?.memberships;
      const source = createCollectionCandidateProvider(
        libraryID,
        from
          ? {
              ...options,
              title: scopeTitle(
                t('workflow.collections.moveItemsTitle', locale).replace(
                  '{source}',
                  () => from.path,
                ),
                libraryName,
                locale,
              ),
              excludeIDs: new Set([from.id]),
            }
          : {
              ...compact,
              title: t(
                present ? 'workflow.collections.addTitle' : 'workflow.collections.removeTitle',
                locale,
              ).replace('{target}', () =>
                t(
                  count === 1
                    ? 'workflow.collections.oneTarget'
                    : 'workflow.collections.manyTargets',
                  locale,
                ).replace('{count}', String(count)),
              ),
              help: help ? { query: help, list: help } : undefined,
              get memberships() {
                const coverage = initialCoverage;
                initialCoverage = undefined;
                if (coverage) return coverage;
                const live = membershipInventory(items, libraryID, true, logger).group;
                return live?.libraryID === libraryID ? live.memberships : [];
              },
              targetCount: count,
              present,
              includeCreate: present,
              preferredID: active?.id,
            },
      );
      const apply = (candidate: PickerItem, current: () => boolean) => {
        if (nativeCandidates.get(candidate)?.source !== source)
          throw new CollectionWorkflowError('chooseCollection');
        if (origin && !sameSource()) throw new CollectionWorkflowError('sourceChanged');
        return this.saveMembership(
          chooseCollection(candidate, libraryID),
          items,
          origin?.id ?? present,
          origin ? () => current() && sameSource() : current,
        );
      };
      const membership: PickerStep = {
        source,
        confirmMany: origin
          ? undefined
          : (candidates, current) => {
              check();
              return this.applyMembershipMany(candidates, initial, locale, apply, current);
            },
        confirm: async (candidate, current, query) => {
          check();
          if (present && candidate.collectionCandidate === 'create') {
            writable(libraryID);
            const parent: PickerStep = {
              source: createCollectionCandidateProvider(libraryID, {
                ...compact,
                title: scopeTitle(t('picker.chooseCollectionParent', locale), libraryName, locale),
                includeRoot: true,
              }),
              confirm: this.creationConfirmation(libraryID, `${libraryName} / (root)`, {
                checkTargets: check,
                confirmation: (name, path) => [
                  t('workflow.collections.createAndAddConfirmTitle', locale),
                  t('workflow.collections.createAndAddConfirmMessage', locale)
                    .replace('{name}', () => name)
                    .replace('{parent}', () => path)
                    .replace('{target}', () => `${target.summary} — ${target.names}`),
                ],
                cancel: { next: membership, query },
                commit: async ({ name, parentID }, current) =>
                  this.finishMembership(
                    action,
                    await createCollectionAndAdd(items, libraryID, name, parentID, current),
                    missing,
                    locale,
                    current,
                  ),
              }),
            };
            return { next: parent, query: '' };
          }
          const result = await apply(candidate, current);
          return this.finishMembership(action, result, missing, locale, current);
        },
      };
      this.openPicker(membership, origin ? undefined : compactLayout);
    });
  }

  find(): void {
    this.start(() => {
      const scope = mainCollectionLibrary(this.#host.window);
      if (!scope) throw new CollectionWorkflowError('chooseLibrary');
      const language = this.#host.language();
      this.openPicker({
        source: createCollectionCandidateProvider(scope.libraryID, {
          title: `${t('picker.findCollections', language)} · ${scope.name}`,
          language,
          libraryName: scope.name,
        }),
        confirm: async (candidate, current) => {
          const { id } = chooseCollection(candidate, scope.libraryID).read();
          requireCurrent(current);
          await this.#host.navigate(id);
        },
      });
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
      this.openPicker({
        source: createCollectionItemsProvider(collection, language),
        confirm: async (candidate, current) => {
          const itemID = candidateID(candidate);
          if (itemID === undefined) throw new CollectionWorkflowError('collectionUnavailable');
          accepted.read();
          writable(libraryID);
          const original = nativeCandidates.get(candidate)?.native;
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
      });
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
      const source = createCollectionCandidateProvider(libraryID, {
        title: t('picker.moveCollectionSource', language),
        ...presentation,
        preferredID: preferred?.id,
      });
      this.openPicker(
        {
          source,
          confirm: (candidate) => {
            writable(libraryID);
            const moving = chooseCollection(candidate, libraryID);
            const target = moving.read();
            const excluded = new Set([target.id]);
            const refs = mainCollectionRefs(libraryID);
            let size: number;
            do {
              size = excluded.size;
              for (const ref of refs) {
                if (ref.parentID && excluded.has(ref.parentID)) excluded.add(ref.id);
              }
            } while (excluded.size !== size);
            return {
              next: {
                source: createCollectionCandidateProvider(libraryID, {
                  ...presentation,
                  title: `${t('picker.moveCollection', language)} · ${target.path}`,
                  includeRoot: true,
                  excludeIDs: excluded,
                }),
                confirm: async (parentRow, current) => {
                  writable(libraryID);
                  const parent = chooseParent(parentRow, libraryID)?.read();
                  const { name } = moving.read();
                  await moveCollection(moving.id, parent?.id ?? false, current);
                  this.status(`✓ Moved collection ${name}`, current);
                },
              },
              query: '',
            };
          },
        },
        compactLayout,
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
      this.openPicker({
        source: createCollectionCandidateProvider(libraryID, {
          title: t('picker.chooseCollectionParent', language),
          language,
          libraryName: scope?.name,
          includeRoot: true,
          preferredID: cursor?.id ?? mainActiveCollection(window)?.id,
        }),
        confirm: create,
      });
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
      cancel?: StepResult;
      commit: (
        created: { name: string; parentID: number | false; path: string },
        current: () => boolean,
      ) => Promise<PickerConfirmationResult>;
    },
  ): StepConfirmation {
    const { window } = this.#host;
    let draft = '';
    return (candidate: PickerItem, current: () => boolean) => {
      const accepted = chooseParent(candidate, libraryID);
      const path = accepted?.read().path ?? rootPath;
      const scopeLibrary = mainCollectionLibrary(window)?.libraryID;
      const currentScope = () => {
        if (!current()) return false;
        writable(libraryID);
        if (mainCollectionLibrary(window)?.libraryID !== scopeLibrary)
          throw new CollectionWorkflowError('sourceChanged');
        if (accepted && accepted.read().path !== path)
          throw new CollectionWorkflowError('collectionUnavailable');
        return true;
      };
      const check = () => {
        plan.checkTargets?.();
        requireCurrent(currentScope);
      };
      check();
      const name = this.nativeDialog(current, () =>
        promptMainCollectionName(window, `New collection · ${path}`, draft),
      );
      if (name === undefined) return plan.cancel ?? { keepOpen: true };
      check();
      draft = name;
      if (!name) throw new CollectionWorkflowError('nameRequired');
      const confirmed = this.nativeDialog(current, () =>
        confirmMainCollectionAction(window, ...plan.confirmation(name, path)),
      );
      if (!confirmed) return plan.cancel ?? { keepOpen: true };
      check();
      return plan.commit({ name, parentID: accepted?.id ?? false, path }, currentScope);
    };
  }

  private collectionTarget(): () => MainCollectionRef | undefined {
    const { window } = this.#host;
    const read = mainTreeFocused(window, 'collections')
      ? mainCursorCollection
      : mainActiveCollection;
    return () => read(window);
  }

  private openPicker(initial: PickerStep, layout?: CollectionPickerOptions['layout']): void {
    let step = initial;
    const guard =
      <T>(
        run: (
          step: PickerStep,
          candidate: T,
          current: () => boolean,
          query: string,
        ) => StepResult | Promise<StepResult>,
      ): CollectionConfirmation<T> =>
      async (candidate, pickerCurrent, query) => {
        const active = step;
        const current = () => this.isCurrent() && pickerCurrent() && step === active;
        requireCurrent(current);
        if (this.#inNativeDialog) throw new CollectionWorkflowError('actionClosed');
        try {
          const result = await run(active, candidate, current, query);
          requireCurrent(current);
          if (!result || !('next' in result)) return result;
          step = { ...result.next };
          return {
            keepOpen: true,
            source: step.source,
            query: result.query,
            multiSelect: !!step.confirmMany,
          };
        } catch (error) {
          if (current() && error instanceof CollectionWorkflowError)
            return { keepOpen: true, message: this.failureMessage(error) };
          throw error;
        }
      };
    const confirm = guard<PickerItem>((step, row, current, query) => {
      if (nativeCandidates.get(row)?.source !== step.source)
        throw new CollectionWorkflowError('chooseCollection');
      return step.confirm(row, current, query);
    });
    const confirmMany =
      initial.confirmMany &&
      guard<readonly PickerItem[]>((step, rows, current, query) => {
        if (!step.confirmMany) throw new CollectionWorkflowError('chooseCollection');
        return step.confirmMany(rows, current, query);
      });
    if (this.isCurrent())
      this.#host.choose(step.source, confirm, { layout, multiSelect: !!confirmMany, confirmMany });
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
    let unavailable = missing * candidates.length;
    let unchanged = 0;
    let failed = 0;
    let cacheWarning = false;
    for (const candidate of candidates) {
      if (!current()) return;
      try {
        const result = await apply(candidate, current);
        updated += result.done;
        unavailable += (result.unavailable ?? 0) + (result.missingData ?? 0);
        unchanged += result.unchanged ?? 0;
        failed += result.failed ?? 0;
        cacheWarning ||= !!result.cacheWarning;
      } catch (error) {
        if (!current()) return;
        if (error instanceof CollectionWorkflowError) unavailable += items.length;
        else {
          reportDiagnosticError(
            this.#host.logger,
            'Collection membership could not be saved',
            error,
          );
          failed += items.length;
        }
      }
    }
    if (!current()) return;
    const summary = t('workflow.collections.multiMembershipSummary', locale)
      .replace('{collections}', String(candidates.length))
      .replace('{updated}', String(updated))
      .replace('{skipped}', String(unavailable + unchanged))
      .replace('{failed}', String(failed));
    const message = withCacheWarning(summary, cacheWarning, locale);
    if (missing || unavailable || failed) return { keepOpen: true, message };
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
      const response = this.nativeDialog(alive, () =>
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
      if (response === false) return;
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
      if (response === true) {
        return deleteCollection(target.id, current).then(() =>
          this.status(`✓ Deleted ${target.path}; all items kept`, alive),
        );
      }
      const next = (this.#renameDraft = { original, name: response });
      if (!response) throw new CollectionWorkflowError('nameRequired');
      return renameCollection(target.id, response, current).then(() => {
        if (this.#renameDraft === next) this.#renameDraft = undefined;
        this.status(`✓ Renamed ${target.path} to “${response}”`, alive);
      });
    }, true);
  }

  private nativeDialog<T>(current: () => boolean, invoke: () => T): T {
    this.#inNativeDialog = true;
    try {
      const result = invoke();
      requireCurrent(current);
      return result;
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
