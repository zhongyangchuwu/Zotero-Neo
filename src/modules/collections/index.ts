import type { Cleanup } from '../../core/cleanup';
import type { ModuleScope } from '../../core/module-host';
import {
  CollectionMembershipActions,
  type CollectionActionHost,
  type CollectionTargetRequest,
} from './actions';

interface CollectionsModuleHost extends Omit<CollectionActionHost, 'isCurrent' | 'choose'> {
  readonly choose: (...args: Parameters<CollectionActionHost['choose']>) => Cleanup | null;
}

export type CollectionsModule = ReturnType<typeof createCollectionsModule>;

/** Owns one window's collection workflows without taking ownership of the shared Picker. */
export function createCollectionsModule(scope: ModuleScope, ports: CollectionsModuleHost) {
  const choose = scope.latest();
  const actions = new CollectionMembershipActions({
    ...ports,
    isCurrent: scope.isCurrent,
    choose: (...args) => choose(() => ports.choose(...args)),
  });
  return {
    add: scope.guard((request: CollectionTargetRequest) => actions.open(request, true)),
    remove: scope.guard((request: CollectionTargetRequest) => actions.open(request, false)),
    moveItems: scope.guard((request: CollectionTargetRequest) => actions.moveItems(request)),
    find: scope.guard(() => actions.find()),
    addItems: scope.guard(() => actions.addItems()),
    move: scope.guard(() => actions.move()),
    create: scope.guard(() => actions.create()),
    rename: scope.guard(() => actions.rename()),
    removeCollection: scope.guard(() => actions.removeCollection()),
  };
}
