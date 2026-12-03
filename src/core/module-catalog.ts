import type { ActionId } from './actions';
import type { BindingContext } from './binding-types';

export type BuiltinModuleId =
  | 'library'
  | 'worksets'
  | 'tags'
  | 'collections'
  | 'reader-navigation'
  | 'reader-selection'
  | 'reader-annotations'
  | 'reader-hints'
  | 'notes'
  | 'workspace'
  | 'extensions';

export const OPTIONAL_MODULE_IDS = ['reader-hints', 'extensions'] as const;
export type OptionalModuleId = (typeof OPTIONAL_MODULE_IDS)[number];
export const OPTIONAL_MODULE_DEFAULTS: Readonly<Record<OptionalModuleId, boolean>> = {
  'reader-hints': true,
  extensions: true,
};
const OPTIONAL_MODULE_ID_SET = new Set<BuiltinModuleId>(OPTIONAL_MODULE_IDS);

export type ModuleFlags = Readonly<Record<OptionalModuleId, boolean>>;

export function modulePreferenceKey(id: OptionalModuleId): string {
  return `modules.${id}.enabled`;
}

/** Internal ownership is not a user switch; only independent enhancements are optional. */
export function isOptionalModule(id: BuiltinModuleId): id is OptionalModuleId {
  return OPTIONAL_MODULE_ID_SET.has(id);
}

export type ModuleHostKind = 'main' | 'reader';
export interface ModuleActionContribution {
  readonly module: BuiltinModuleId;
  readonly host: ModuleHostKind;
}
export interface BuiltinModuleDescriptor {
  readonly id: BuiltinModuleId;
  readonly names: { readonly en: string; readonly 'zh-CN': string };
  readonly hosts: readonly ModuleHostKind[];
  readonly scopes: readonly string[];
  readonly requires: readonly BuiltinModuleId[];
  readonly optional: readonly BuiltinModuleId[];
  readonly contributions: readonly {
    readonly host: ModuleHostKind;
    readonly context: BindingContext;
    readonly actions: readonly ActionId[];
  }[];
  readonly selectionActions: readonly string[];
  readonly ui: readonly string[];
}

/** Reject ambiguous ownership and invalid dependency graphs before any factory runs. */
export function validateBuiltinModules(descriptions: readonly BuiltinModuleDescriptor[]): void {
  const modules = new Map<BuiltinModuleId, BuiltinModuleDescriptor>();
  const actions = new Map<BindingContext, Set<ActionId>>();
  for (const description of descriptions) {
    if (modules.has(description.id)) throw new Error(`Duplicate module: ${description.id}`);
    modules.set(description.id, description);
    for (const contribution of description.contributions) {
      let context = actions.get(contribution.context);
      if (!context) actions.set(contribution.context, (context = new Set()));
      for (const action of contribution.actions) {
        if (context.has(action))
          throw new Error(`Duplicate contribution: ${contribution.context}:${action}`);
        context.add(action);
      }
    }
  }
  const visiting = new Set<BuiltinModuleId>();
  const visited = new Set<BuiltinModuleId>();
  const visit = (id: BuiltinModuleId): void => {
    if (visiting.has(id)) throw new Error(`Module dependency cycle: ${id}`);
    if (visited.has(id)) return;
    const description = modules.get(id);
    if (!description) throw new Error(`Missing module dependency: ${id}`);
    visiting.add(id);
    for (const dependency of description.requires) visit(dependency);
    for (const dependency of description.optional) {
      if (!modules.has(dependency)) throw new Error(`Missing module dependency: ${dependency}`);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of modules.keys()) visit(id);
}
