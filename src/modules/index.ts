import type { ActionId } from '../core/actions';
import type { BindingContext } from '../core/binding-types';
import {
  OPTIONAL_MODULE_IDS,
  type BuiltinModuleDescriptor,
  type BuiltinModuleId,
  type ModuleActionContribution,
  type OptionalModuleId,
} from '../core/module-catalog';
import {
  READER_OUTLINE_ACTIONS,
  READER_MARKS_ACTIONS,
  READER_ANNOTATIONS_ACTIONS,
  READER_THUMBNAILS_ACTIONS,
} from '../reader/action-capabilities';
import { COLLECTION_MAIN_ACTIONS, COLLECTION_MEMBERSHIP_ACTIONS } from './collections/capabilities';
import { EXTENSIONS_SURFACE_ACTIONS } from './extensions/capabilities';
import { READER_HINT_ACTIONS } from './reader-hints/capabilities';
import { READER_NAVIGATION_ACTIONS } from './reader-navigation/capabilities';
import {
  READER_SELECTION_NORMAL_ACTIONS,
  READER_SELECTION_SELECT_ACTIONS,
} from './reader-selection/actions';
import {
  READER_ANNOTATION_NORMAL_ACTIONS,
  READER_ANNOTATION_SELECT_ACTIONS,
} from './reader-annotations/actions';
import { TAG_ITEM_ACTIONS, TAG_MAIN_ACTIONS } from './tags/capabilities';
import { WORKSETS_SELECT_ACTIONS } from './worksets/capabilities';
import { READER_WORKSPACE_ACTIONS } from './workspace/reader-actions';

const itemFind = ['findAllItems', 'findCollectionItems'] as const;
const tabs = ['switchTab', 'closeCurrentTab', 'previousTab', 'nextTab'] as const;

/** Static ownership only: importing this catalog never constructs feature modules. */
export const BUILTIN_MODULES: {
  readonly [Id in BuiltinModuleId]: BuiltinModuleDescriptor & { readonly id: Id };
} = {
  library: {
    id: 'library',
    names: { en: 'Library', 'zh-CN': '文库' },
    hosts: ['main', 'reader'],
    contributions: [
      {
        host: 'main',
        context: 'main-normal',
        actions: [
          ...itemFind,
          'mainAddByIdentifier',
          'mainYankCitekey',
          'mainOpenPDF',
          'mainActivate',
          'mainTrashItems',
          'mainRestoreTrashedItems',
          'openSearch',
          'findNext',
          'findPrevious',
          'mainQuickSearch',
          'mainAdvancedSearch',
          'mainNavDown',
          'mainNavUp',
          'mainNavFirst',
          'mainNavLast',
          'mainTreeToggle',
          'mainTreeOpenOnly',
          'mainTreeCloseOnly',
          'mainTreeExpand',
          'mainTreeCollapse',
          'mainTreeParent',
          'mainTreeExpandAll',
          'mainTreeCollapseAll',
        ],
      },
      { host: 'main', context: 'main-select', actions: ['mainTrashItems'] },
      { host: 'main', context: 'reader-normal', actions: [...itemFind, 'mainAddByIdentifier'] },
      { host: 'reader', context: 'reader-normal', actions: ['mainYankCitekey'] },
    ],
  },
  worksets: {
    id: 'worksets',
    names: { en: 'Worksets', 'zh-CN': '工作集' },
    hosts: ['main'],
    contributions: [
      {
        host: 'main',
        context: 'main-normal',
        actions: [
          'manageSelection',
          'mainToggleSelection',
          'mainClearSelection',
          'mainEnterSelect',
        ],
      },
      { host: 'main', context: 'main-select', actions: WORKSETS_SELECT_ACTIONS },
    ],
  },
  tags: {
    id: 'tags',
    names: { en: 'Tags', 'zh-CN': '标签' },
    hosts: ['main'],
    contributions: [
      { host: 'main', context: 'main-normal', actions: TAG_MAIN_ACTIONS },
      { host: 'main', context: 'reader-normal', actions: TAG_ITEM_ACTIONS },
    ],
  },
  collections: {
    id: 'collections',
    names: { en: 'Collections', 'zh-CN': '分类' },
    hosts: ['main'],
    contributions: [
      { host: 'main', context: 'main-normal', actions: COLLECTION_MAIN_ACTIONS },
      { host: 'main', context: 'reader-normal', actions: COLLECTION_MEMBERSHIP_ACTIONS },
    ],
  },
  'reader-navigation': {
    id: 'reader-navigation',
    names: { en: 'Reader Navigation', 'zh-CN': '阅读导航' },
    hosts: ['reader'],
    contributions: [
      { host: 'reader', context: 'reader-normal', actions: READER_NAVIGATION_ACTIONS },
      { host: 'reader', context: 'reader-outline', actions: READER_OUTLINE_ACTIONS },
      { host: 'reader', context: 'reader-marks', actions: READER_MARKS_ACTIONS },
      { host: 'reader', context: 'reader-annotations', actions: READER_ANNOTATIONS_ACTIONS },
      { host: 'reader', context: 'reader-thumbnails', actions: READER_THUMBNAILS_ACTIONS },
    ],
  },
  'reader-selection': {
    id: 'reader-selection',
    names: { en: 'Reader Selection', 'zh-CN': '阅读选区' },
    hosts: ['reader'],
    contributions: [
      { host: 'reader', context: 'reader-normal', actions: READER_SELECTION_NORMAL_ACTIONS },
      { host: 'reader', context: 'reader-select', actions: READER_SELECTION_SELECT_ACTIONS },
    ],
  },
  'reader-annotations': {
    id: 'reader-annotations',
    names: { en: 'Reader Annotations', 'zh-CN': '阅读批注' },
    hosts: ['reader'],
    contributions: [
      { host: 'reader', context: 'reader-normal', actions: READER_ANNOTATION_NORMAL_ACTIONS },
      { host: 'reader', context: 'reader-select', actions: READER_ANNOTATION_SELECT_ACTIONS },
    ],
  },
  'reader-hints': {
    id: 'reader-hints',
    names: { en: 'Link and Copy Hints', 'zh-CN': '链接与复制提示' },
    hosts: ['reader'],
    contributions: [{ host: 'reader', context: 'reader-normal', actions: READER_HINT_ACTIONS }],
  },
  notes: {
    id: 'notes',
    names: { en: 'Notes', 'zh-CN': '笔记' },
    hosts: ['main'],
    contributions: [
      { host: 'main', context: 'main-normal', actions: ['findNotes'] },
      { host: 'main', context: 'reader-normal', actions: ['findNotes'] },
    ],
  },
  workspace: {
    id: 'workspace',
    names: { en: 'Workspace', 'zh-CN': '工作区' },
    hosts: ['main', 'reader'],
    contributions: [
      { host: 'main', context: 'main-normal', actions: tabs },
      { host: 'main', context: 'reader-normal', actions: [...tabs, 'showInLibrary'] },
      { host: 'reader', context: 'reader-normal', actions: READER_WORKSPACE_ACTIONS },
    ],
  },
  extensions: {
    id: 'extensions',
    names: { en: 'Plugin Manager', 'zh-CN': '扩展管理面板' },
    hosts: ['main'],
    contributions: [
      { host: 'main', context: 'main-normal', actions: EXTENSIONS_SURFACE_ACTIONS },
      { host: 'main', context: 'reader-normal', actions: EXTENSIONS_SURFACE_ACTIONS },
    ],
  },
};

type OptionalModuleDescriptor = BuiltinModuleDescriptor & {
  readonly id: OptionalModuleId;
};

/** Settings and persisted startup requests contain enhancements, never core controls. */
export const OPTIONAL_MODULES: readonly OptionalModuleDescriptor[] = OPTIONAL_MODULE_IDS.map(
  (id) => BUILTIN_MODULES[id],
);

const contributionIndex = new Map<BindingContext, Map<ActionId, ModuleActionContribution>>();
for (const description of Object.values(BUILTIN_MODULES)) {
  for (const contribution of description.contributions) {
    let context = contributionIndex.get(contribution.context);
    if (!context) contributionIndex.set(contribution.context, (context = new Map()));
    for (const action of contribution.actions) {
      if (context.has(action))
        throw new Error(`Duplicate contribution: ${contribution.context}:${action}`);
      context.set(action, { module: description.id, host: contribution.host });
    }
  }
}

export function actionContribution(
  context: BindingContext,
  action: ActionId,
): ModuleActionContribution | null {
  return contributionIndex.get(context)?.get(action) ?? null;
}
