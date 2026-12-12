import {
  LIBRARY_MAIN_ACTIONS,
  COLLECTION_MAIN_ACTIONS,
  SHARED_COMMANDS,
  SPLIT_FOCUS_ACTIONS,
  TAB_ACTIONS,
  TAG_MAIN_ACTIONS,
  WORKSETS_MAIN_ACTIONS,
  WORKSETS_SELECT_ACTIONS,
  type ActionId,
} from '../core/actions';
import { EXTENSIONS_SURFACE_ACTIONS } from '../modules/extensions/capabilities';

/** Actions exposed by the ordinary Main-window interaction mode. */
export const MAIN_NORMAL_ACTIONS = Object.freeze([
  ...SHARED_COMMANDS,
  ...LIBRARY_MAIN_ACTIONS,
  ...SPLIT_FOCUS_ACTIONS,
  ...TAB_ACTIONS,
  ...WORKSETS_MAIN_ACTIONS,
  ...EXTENSIONS_SURFACE_ACTIONS,
  'openSettingsSnapshots',
  'mainFocusTree',
  'mainFocusLeft',
  'mainFocusRight',
  'mainFocusItems',
  ...TAG_MAIN_ACTIONS,
  ...COLLECTION_MAIN_ACTIONS,
  'mainCancelTarget',
] as const satisfies readonly ActionId[]);

/** Actions available while editing a transient Main Visual range. */
export const MAIN_SELECT_ACTIONS = WORKSETS_SELECT_ACTIONS;

export const MAIN_EXECUTABLE_ACTIONS = Object.freeze([
  ...MAIN_NORMAL_ACTIONS,
  ...MAIN_SELECT_ACTIONS,
] as const satisfies readonly ActionId[]);

export type MainExecutableAction = (typeof MAIN_EXECUTABLE_ACTIONS)[number];

function includes(actions: readonly string[], value: unknown): boolean {
  return typeof value === 'string' && actions.includes(value);
}
export function isMainExecutableAction(value: unknown): value is MainExecutableAction {
  return includes(MAIN_EXECUTABLE_ACTIONS, value);
}
