import type { Cleanup } from '../../core/cleanup';
import type { ModuleScope } from '../../core/module-host';
import {
  CollectionMembershipActions,
  type CollectionActionHost,
  type CollectionConfirmation,
  type CollectionPickerOptions,
  type CollectionTargetRequest,
} from './actions';
import type { PickerProvider } from '../../main/picker/types';

interface CollectionsModuleHost extends Omit<CollectionActionHost, 'isCurrent' | 'choose'> {
  readonly choose: (
    source: PickerProvider,
    confirm: CollectionConfirmation,
    options?: CollectionPickerOptions,
  ) => Cleanup | null;
}

export interface CollectionsModule {
  add(request: CollectionTargetRequest): boolean;
  remove(request: CollectionTargetRequest): boolean;
  moveItems(request: CollectionTargetRequest): boolean;
  find(): boolean;
  addItems(): boolean;
  move(): boolean;
  create(): boolean;
  rename(): boolean;
  removeCollection(): boolean;
}

/** Owns one window's collection workflows without taking ownership of the shared Picker. */
export function createCollectionsModule(
  scope: ModuleScope,
  ports: CollectionsModuleHost,
): CollectionsModule {
  const choose = scope.latest();
  const actions = new CollectionMembershipActions({
    ...ports,
    isCurrent: () => scope.isCurrent(),
    choose: (source, confirm, options) => choose(() => ports.choose(source, confirm, options)),
  });
  const membership = ['addToCollection', 'removeFromCollection'] as const;
  const apply = scope.bindGroup(
    [
      ['main-normal', membership],
      ['reader-normal', membership],
    ],
    (action, request: CollectionTargetRequest) =>
      actions.open(request, action === 'addToCollection'),
  );
  return {
    add: (request) => apply('addToCollection', request),
    remove: (request) => apply('removeFromCollection', request),
    moveItems: scope.bind<CollectionTargetRequest>('main-normal', 'moveToCollection', (request) =>
      actions.moveItems(request),
    ),
    find: scope.bind<void>('main-normal', 'findCollections', () => actions.find()),
    addItems: scope.bind<void>('main-normal', 'addItemsToCurrentCollection', () =>
      actions.addItems(),
    ),
    move: scope.bind<void>('main-normal', 'moveCollection', () => actions.move()),
    create: scope.bind<void>('main-normal', 'createCollection', () => actions.create()),
    rename: scope.bind<void>('main-normal', 'renameCollection', () => actions.rename()),
    removeCollection: scope.bind<void>('main-normal', 'deleteCollection', () =>
      actions.removeCollection(),
    ),
  };
}
