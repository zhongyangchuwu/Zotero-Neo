import type { ActionFor } from './actions';
import type { BindingContext } from './binding-types';

export type ModuleHostKind = 'main' | 'reader';

const MODULE_IDS_BY_HOST = {
  main: ['library', 'worksets', 'tags', 'collections', 'notes', 'workspace', 'extensions'],
  reader: [
    'library',
    'reader-navigation',
    'reader-selection',
    'reader-annotations',
    'reader-hints',
    'workspace',
  ],
} as const;

export type BuiltinModuleId<Kind extends ModuleHostKind = ModuleHostKind> =
  (typeof MODULE_IDS_BY_HOST)[Kind][number];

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

export interface ModuleActionContribution {
  readonly module: BuiltinModuleId;
  readonly host: ModuleHostKind;
  readonly viaOpener?: true;
}

type Contribution = {
  [C in BindingContext]: {
    readonly context: C;
    readonly actions: readonly ActionFor<C>[];
  };
}[BindingContext];

export interface BuiltinModuleDescriptor {
  readonly id: BuiltinModuleId;
  readonly names: { readonly en: string; readonly 'zh-CN': string };
  readonly hosts: readonly ModuleHostKind[];
  readonly contributions: readonly (Contribution &
    (
      | { readonly host: ModuleHostKind; readonly viaOpener?: never }
      | { readonly host: 'main'; readonly context: 'reader-normal'; readonly viaOpener: true }
    ))[];
}
