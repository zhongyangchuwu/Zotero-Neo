import type { MainWindow } from '../../core/contracts';
import type { ItemTargetSet } from '../../core/item-target';
import { reportDiagnosticError, type Logger } from '../../core/logging';
import {
  applyCollectionMembership,
  writableCollection,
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
  captureMainLibrary,
  confirmMainCollectionAction,
  mainActiveCollection,
  mainCollectionIdentity,
  mainCollectionLibrary,
  mainCollectionLibraryName,
  mainCollectionRef,
  mainCursorCollection,
  mainLibraryWritable,
  mainTreeFocused,
  prepareMainCollectionItem,
  promptMainCollectionName,
  type MainCollectionRef,
} from '../../toolkit/main';
import type { PickerItem } from '../../main/picker/model';
import { pickerTarget } from '../../main/picker/item-target';
import {
  createCollectionCandidateProvider,
  nativeCandidates,
  type CollectionChoice,
  type NativePin,
} from './providers/collections';
import { createCollectionItemsProvider } from './providers/items';
import type {
  PickerConfirmationResult,
  PickerOpenOptions,
  PickerProvider,
  PickerTarget,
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

interface CapturedTargets {
  readonly initial: ItemTargetSet;
  readonly check: () => void;
}

type Current = () => boolean;
type ShowStep = (step: PickerStep, query?: string) => PickerConfirmationResult;

interface CollectionPresentation {
  readonly language: AppLanguage;
  readonly libraryName?: string;
  readonly preferredID?: number;
}

interface Confirmation {
  readonly current: Current;
  readonly show: ShowStep;
  readonly query: string;
}

interface PickerStep {
  readonly source: PickerProvider;
  readonly confirm: (
    choice: CollectionChoice,
    context: Confirmation,
  ) => PickerConfirmationResult | Promise<PickerConfirmationResult>;
  readonly confirmMany?: (
    rows: readonly PickerItem[],
    pick: (row: PickerItem) => CollectionChoice,
    current: Current,
  ) => Promise<PickerConfirmationResult>;
}

class CollectionWorkflowError extends Error {}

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
function captureTargets({ source, resolveTargets }: CollectionTargetRequest): CapturedTargets {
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

function collectionChoice(choice: CollectionChoice): NativePin {
  if (!('native' in choice) || !Number.isSafeInteger(choice.id) || choice.id <= 0)
    throw new CollectionWorkflowError('chooseCollection');
  return choice;
}

function captureCollection(ref: MainCollectionRef): MainCollectionRef & NativePin {
  const native = mainCollectionIdentity(ref.id);
  if (!native) throw new CollectionWorkflowError('collectionUnavailable');
  return { ...ref, native };
}

function sameCollection(pin: NativePin): boolean {
  return mainCollectionIdentity(pin.id) === pin.native;
}

function readCollection(pin: NativePin): MainCollectionRef {
  const collection = mainCollectionRef(pin.id);
  if (collection?.libraryID !== pin.libraryID || !sameCollection(pin))
    throw new CollectionWorkflowError('collectionUnavailable');
  return collection;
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
    this.pick(
      (opening) => {
        const active = mainActiveCollection(window);
        const present = action === 'collectionAdd';
        const moving = action === 'collectionMove';
        if (moving && !active) throw new CollectionWorkflowError('chooseSource');
        const origin = moving && active ? captureCollection(active) : undefined;
        if (origin) writable(origin.libraryID);
        const captured = captureTargets(request);
        const { initial, check } = captured;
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
            opening,
          );
          return;
        }
        const target = pickerTarget(initial, locale, group?.examples, group?.memberships.length);
        const libraryName = mainCollectionLibraryName(libraryID) || String(libraryID);
        const count = items.length + missing;
        const help =
          !origin &&
          (libraryID !== zoteroUserLibraryID() ||
            items.some((item) => item.libraryID !== libraryID))
            ? t('picker.libraryLabel', locale).replace('{library}', () => libraryName)
            : '';
        const presentation = { target, libraryName, language: locale };
        let initialCoverage = group?.memberships;
        const source = createCollectionCandidateProvider(
          libraryID,
          origin
            ? {
                ...presentation,
                title: scopeTitle(
                  t('workflow.collections.moveItemsTitle', locale).replace(
                    '{source}',
                    () => origin.path,
                  ),
                  libraryName,
                  locale,
                ),
                excludeIDs: new Set([origin.id]),
              }
            : {
                ...presentation,
                presentation: 'compact' as const,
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
        const apply = (choice: CollectionChoice, current: Current) =>
          this.saveMembership(collectionChoice(choice), items, origin ?? present, current);
        const membership: PickerStep = {
          source,
          confirmMany: origin
            ? undefined
            : (rows, pick, current) => {
                check();
                return this.applyMembershipMany(
                  rows,
                  initial,
                  locale,
                  (row) => apply(pick(row), current),
                  current,
                );
              },
          confirm: async (choice, { current, show, query }) => {
            check();
            if (present && choice.id === 'create') {
              writable(libraryID);
              return show(
                this.creationStep(libraryID, presentation, {
                  ...captured,
                  target,
                  back: membership,
                  query,
                }),
              );
            }
            const result = await apply(choice, current);
            return this.finishMembership(action, result, missing, locale, current);
          },
        };
        return membership;
      },
      action === 'collectionMove' ? undefined : compactLayout,
    );
  }

  find(): void {
    this.pick(() => {
      const scope = mainCollectionLibrary(this.#host.window);
      if (!scope) throw new CollectionWorkflowError('chooseLibrary');
      const language = this.#host.language();
      return {
        source: createCollectionCandidateProvider(scope.libraryID, {
          title: `${t('picker.findCollections', language)} · ${scope.name}`,
          language,
          libraryName: scope.name,
        }),
        confirm: async (choice, { current }) => {
          const { id } = readCollection(collectionChoice(choice));
          requireCurrent(current);
          await this.#host.navigate(id);
        },
      };
    });
  }

  addItems(): void {
    this.pick(() => {
      const collection = mainActiveCollection(this.#host.window);
      if (!collection) throw new CollectionWorkflowError('chooseCollection');
      const { libraryID } = collection;
      writable(libraryID);
      const target = captureCollection(collection);
      const language = this.#host.language();
      return {
        source: createCollectionItemsProvider(target, language),
        confirm: async (choice, { current }) => {
          const { id, native } = collectionChoice(choice);
          readCollection(target);
          writable(libraryID);
          if (zoteroItem(id, libraryID) !== native) throw new Error('Item target changed');
          requireCurrent(current);
          const item = await prepareMainCollectionItem(id, libraryID);
          if (item !== native) throw new Error('Item target changed');
          const result = await this.saveMembership(target, [item], true, current);
          const summary = membershipMessage('collectionAdd', result, 0, this.#host.language());
          return {
            keepOpen: true,
            message: result.done
              ? `${summary} · ${t('picker.collectionItemSaved', language)}`
              : summary,
          };
        },
      };
    });
  }

  move(): void {
    const { window } = this.#host;
    this.pick(() => {
      const preferred = this.collectionTarget()(window);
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
      return {
        source,
        confirm: (choice, { show }) => {
          writable(libraryID);
          const moving = collectionChoice(choice);
          const target = readCollection(moving);
          return show({
            source: createCollectionCandidateProvider(libraryID, {
              ...presentation,
              title: `${t('picker.moveCollection', language)} · ${target.path}`,
              includeRoot: true,
              excludeSubtree: target.id,
            }),
            confirm: async (choice, { current }) => {
              writable(libraryID);
              const { name } = readCollection(moving);
              const parent = choice.id === 'root' ? undefined : collectionChoice(choice);
              if (parent) readCollection(parent);
              const accepted = this.acceptWrite(current);
              await moveCollection(
                moving.id,
                parent?.id ?? false,
                () => accepted() && sameCollection(moving) && (!parent || sameCollection(parent)),
              );
              this.status(`✓ Moved collection ${name}`, current);
            },
          });
        },
      };
    }, compactLayout);
  }

  create(): void {
    const { window } = this.#host;
    this.pick(() => {
      const cursor = mainTreeFocused(window, 'collections')
        ? mainCursorCollection(window)
        : undefined;
      const scope = mainCollectionLibrary(window);
      const libraryID = cursor?.libraryID ?? scope?.libraryID;
      if (!libraryID) throw new CollectionWorkflowError('chooseLibrary');
      writable(libraryID);
      const language = this.#host.language();
      return this.creationStep(libraryID, {
        language,
        libraryName: scope?.name,
        preferredID: cursor?.id ?? mainActiveCollection(window)?.id,
      });
    });
  }

  rename(): void {
    this.dialogAction(true);
  }

  removeCollection(): void {
    this.dialogAction(false);
  }

  private creationStep(
    libraryID: number,
    presentation: CollectionPresentation,
    add?: CapturedTargets & {
      target: PickerTarget;
      back: PickerStep;
      query: string;
    },
  ): PickerStep {
    const { window } = this.#host;
    const { libraryName, language } = presentation;
    const title = t('picker.chooseCollectionParent', language);
    let draft = '';
    return {
      source: createCollectionCandidateProvider(libraryID, {
        ...presentation,
        target: add?.target,
        title: add && libraryName ? scopeTitle(title, libraryName, language) : title,
        presentation: add ? 'compact' : undefined,
        includeRoot: true,
      }),
      confirm: async (choice, { current, show }) => {
        const parent = choice.id === 'root' ? undefined : collectionChoice(choice);
        const path = parent
          ? readCollection(parent).path
          : `${add ? libraryName : `Library ${libraryID}`} / (root)`;
        const scopeLibrary = mainCollectionLibrary(window)?.libraryID;
        const inScope = (owns: Current) => {
          if (!owns()) return false;
          writable(libraryID);
          if (mainCollectionLibrary(window)?.libraryID !== scopeLibrary)
            throw new CollectionWorkflowError('sourceChanged');
          if (parent && readCollection(parent).path !== path)
            throw new CollectionWorkflowError('collectionUnavailable');
          return owns();
        };
        const check = () => {
          add?.check();
          requireCurrent(() => inScope(current));
        };
        const cancel = () => (add ? show(add.back, add.query) : { keepOpen: true as const });
        check();
        const name = this.nativeDialog(current, () =>
          promptMainCollectionName(window, `New collection · ${path}`, draft),
        );
        if (name === undefined) return cancel();
        check();
        draft = name;
        if (!name) throw new CollectionWorkflowError('nameRequired');
        const message = add
          ? t('workflow.collections.createAndAddConfirmMessage', language)
              .replace('{name}', () => name)
              .replace('{parent}', () => path)
              .replace('{target}', () => `${add.target.summary} — ${add.target.names}`)
          : `Create “${name}” under ${path}?`;
        const confirmed = this.nativeDialog(current, () =>
          confirmMainCollectionAction(
            window,
            add
              ? t('workflow.collections.createAndAddConfirmTitle', language)
              : 'Create collection',
            message,
          ),
        );
        if (!confirmed) return cancel();
        check();
        const accepted = this.acceptWrite(current);
        const parentID = parent?.id ?? false;
        const currentScope = () => inScope(accepted);
        if (add) {
          const { items, missing } = add.initial;
          const result = await createCollectionAndAdd(
            items,
            libraryID,
            name,
            parentID,
            currentScope,
          );
          return this.finishMembership('collectionAdd', result, missing, language, current);
        }
        await createCollection(libraryID, name, parentID, currentScope);
        this.status(`✓ Created “${name}” under ${path}`, current);
      },
    };
  }

  private collectionTarget(): typeof mainActiveCollection {
    return mainTreeFocused(this.#host.window, 'collections')
      ? mainCursorCollection
      : mainActiveCollection;
  }

  private pick(
    build: (opening: Current) => PickerStep | void,
    layout?: CollectionPickerOptions['layout'],
  ): void {
    this.start((opening) => {
      const initial = build(opening);
      if (!initial || !opening()) return;
      let step = initial;
      let submitting = false;
      const submit: CollectionConfirmation<PickerItem | readonly PickerItem[]> = async (
        rows,
        pickerCurrent,
        query,
      ) => {
        const current = () => this.isCurrent() && pickerCurrent();
        if (submitting || this.#inNativeDialog) throw new CollectionWorkflowError('actionClosed');
        submitting = true;
        try {
          requireCurrent(current);
          const active = step;
          const pick = (row: PickerItem): CollectionChoice => {
            const choice = nativeCandidates.get(row);
            if (!choice || choice.source !== active.source)
              throw new CollectionWorkflowError('chooseCollection');
            return choice;
          };
          if ('id' in rows) {
            return await active.confirm(pick(rows), {
              current,
              query,
              show(next, query = '') {
                requireCurrent(current);
                step = next;
                return {
                  keepOpen: true,
                  source: next.source,
                  query,
                  multiSelect: !!next.confirmMany,
                };
              },
            });
          }
          if (!active.confirmMany) throw new CollectionWorkflowError('chooseCollection');
          return await active.confirmMany(rows, pick, current);
        } catch (error) {
          if (current() && error instanceof CollectionWorkflowError)
            return { keepOpen: true, message: this.failureMessage(error) };
          throw error;
        } finally {
          submitting = false;
        }
      };
      const confirmMany = initial.confirmMany ? submit : undefined;
      this.#host.choose(initial.source, submit, {
        layout,
        multiSelect: !!confirmMany,
        confirmMany,
      });
    });
  }

  private saveMembership(
    target: NativePin,
    items: readonly Zotero.Item[],
    mode: boolean | NativePin,
    current: Current,
  ): Promise<CollectionBatchOutcome> {
    readCollection(target);
    writable(target.libraryID);
    const destination = writableCollection(target.id);
    if (destination !== target.native || destination.libraryID !== target.libraryID)
      throw new CollectionWorkflowError('collectionUnavailable');
    const accepted = this.acceptWrite(current);
    if (typeof mode === 'boolean')
      return applyCollectionMembership(items, { target: destination, present: mode }, accepted);
    if (mode.id === target.id) throw new CollectionWorkflowError('chooseCollection');
    const source = writableCollection(mode.id);
    if (source !== mode.native) throw new CollectionWorkflowError('sourceChanged');
    return applyCollectionMembership(items, { target: destination, source, present: true }, () => {
      if (!accepted()) return false;
      const selected = mainActiveCollection(this.#host.window);
      if (selected?.id !== mode.id || selected.libraryID !== mode.libraryID)
        throw new CollectionWorkflowError('sourceChanged');
      return accepted();
    });
  }

  private async applyMembershipMany(
    candidates: readonly PickerItem[],
    { items, missing }: ItemTargetSet,
    locale: AppLanguage,
    apply: (row: PickerItem) => Promise<CollectionBatchOutcome>,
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
        const result = await apply(candidate);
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
      const selected = readTarget(window);
      if (!selected) throw new CollectionWorkflowError('chooseCollection');
      writable(selected.libraryID);
      const target = captureCollection(selected);
      const draft = this.#renameDraft;
      const response = this.nativeDialog(alive, () =>
        rename
          ? promptMainCollectionName(
              window,
              `Rename collection · ${target.path}`,
              draft?.original === target.native ? draft.name : target.name,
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
      const live = readTarget(window);
      if (live?.id !== target.id || live.libraryID !== target.libraryID)
        throw new CollectionWorkflowError('sourceChanged');
      if (!sameCollection(target) || live.path !== target.path)
        throw new CollectionWorkflowError('collectionUnavailable');
      writable(target.libraryID);
      const owns = this.acceptWrite(alive);
      const current = () => owns() && sameCollection(target);
      if (response === true) {
        return deleteCollection(target.id, current).then(() =>
          this.status(`✓ Deleted ${target.path}; all items kept`, alive),
        );
      }
      const next = (this.#renameDraft = { original: target.native, name: response });
      if (!response) throw new CollectionWorkflowError('nameRequired');
      return renameCollection(target.id, response, current).then(() => {
        if (this.#renameDraft === next) this.#renameDraft = undefined;
        this.status(`✓ Renamed ${target.path} to “${response}”`, alive);
      });
    });
  }

  /** After admission, closing the chooser alone cannot revoke a write on the same host view. */
  private acceptWrite(current: Current): Current {
    requireCurrent(current);
    const ownsView = captureMainLibrary(this.#host.window);
    requireCurrent(current);
    return () => this.#host.isCurrent() && ownsView();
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

  private start(action: (current: Current) => void | Promise<void>): void {
    if (!this.isCurrent() || this.#inNativeDialog) return;
    let current = () => this.isCurrent();
    const fail = (error: unknown) => {
      if (current()) this.status(`✗ ${this.failureMessage(error)}`, current);
    };
    try {
      const owns = this.#host.captureCurrent();
      current = () => this.isCurrent() && owns();
      if (current()) void action(current)?.catch(fail);
    } catch (error) {
      fail(error);
    }
  }

  private status(message: string, current: Current): void {
    if (current()) this.#host.status(message);
  }

  private failureMessage(error: unknown): string {
    if (error instanceof CollectionWorkflowError)
      return t(`workflow.collections.${error.message}`, this.#host.language());
    reportDiagnosticError(this.#host.logger, 'Collection workflow failed', error);
    return t('workflow.collections.failed', this.#host.language());
  }
}
