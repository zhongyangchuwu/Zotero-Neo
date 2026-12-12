import { COMMAND_GROUPS, type ActionId, type CommandOwner } from './actions';
import type { BindingContext } from './binding-types';

export type ModuleHostKind = CommandOwner['host'];
type ModulesByHost = {
  [Kind in ModuleHostKind]: Extract<CommandOwner, { host: Kind }>['module'];
};
export type BuiltinModuleId<Kind extends ModuleHostKind = ModuleHostKind> = ModulesByHost[Kind];

const names = {
  library: { en: 'Library', 'zh-CN': '文库' },
  worksets: { en: 'Worksets', 'zh-CN': '工作集' },
  tags: { en: 'Tags', 'zh-CN': '标签' },
  collections: { en: 'Collections', 'zh-CN': '分类' },
  'reader-navigation': { en: 'Reader Navigation', 'zh-CN': '阅读导航' },
  'reader-selection': { en: 'Reader Selection', 'zh-CN': '阅读选区' },
  'reader-annotations': { en: 'Reader Annotations', 'zh-CN': '阅读批注' },
  'reader-hints': { en: 'Link and Copy Hints', 'zh-CN': '链接与复制提示' },
  notes: { en: 'Notes', 'zh-CN': '笔记' },
  workspace: { en: 'Workspace', 'zh-CN': '工作区' },
  extensions: { en: 'Plugin Manager', 'zh-CN': '扩展管理面板' },
} satisfies Record<BuiltinModuleId, { en: string; 'zh-CN': string }>;

interface Descriptor {
  readonly id: BuiltinModuleId;
  readonly hosts: ModuleHostKind[];
  readonly contributions: {
    host: ModuleHostKind;
    context: BindingContext;
    actions: readonly ActionId[];
    viaOpener?: true;
  }[];
}

export const BUILTIN_MODULES = {} as Record<BuiltinModuleId, Descriptor>;
for (const id of Object.keys(names) as BuiltinModuleId[])
  BUILTIN_MODULES[id] = { id, hosts: [], contributions: [] };
for (const context of Object.keys(COMMAND_GROUPS) as BindingContext[]) {
  for (const { owner, actions } of COMMAND_GROUPS[context]) {
    if (!owner) continue;
    const { hosts, contributions } = BUILTIN_MODULES[owner.module];
    if (!hosts.includes(owner.host)) hosts.push(owner.host);
    contributions.push({ context, ...owner, actions });
  }
}

export const OPTIONAL_MODULE_IDS = ['reader-hints', 'extensions'] as const;
export type OptionalModuleId = (typeof OPTIONAL_MODULE_IDS)[number];
export const OPTIONAL_MODULES = OPTIONAL_MODULE_IDS.map((id) => ({ id, names: names[id] }));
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
