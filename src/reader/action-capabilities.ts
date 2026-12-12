import {
  COLLECTION_MEMBERSHIP_ACTIONS,
  ITEM_FIND_ACTIONS,
  READER_ANNOTATION_NORMAL_ACTIONS,
  READER_ANNOTATION_SELECT_ACTIONS,
  READER_HINT_ACTIONS,
  READER_NAVIGATION_ACTIONS,
  READER_SELECTION_NORMAL_ACTIONS,
  READER_SELECTION_SELECT_ACTIONS,
  READER_WORKSPACE_ACTIONS,
  SHARED_COMMANDS,
  TAB_ACTIONS,
  TAG_ITEM_ACTIONS,
  type ActionId,
} from '../core/actions';
import { EXTENSIONS_SURFACE_ACTIONS } from '../modules/extensions/capabilities';

type ReaderCapabilityMode = 'normal' | 'visual';

const READER_PANEL_ACTIONS = [
  'focusReaderOutline',
  'focusReaderMarks',
  'focusReaderAnnotations',
  'focusReaderThumbnails',
  'prevHeading',
  'nextHeading',
  'uiNext',
  'uiPrevious',
] as const satisfies readonly ActionId[];

/** Configurable Neo controls; native arrows, Tab and editors remain host-owned. */
export const READER_OUTLINE_ACTIONS = Object.freeze([
  ...READER_PANEL_ACTIONS,
  'uiParent',
  'uiChild',
  'uiConfirm',
  'uiCancel',
] as const satisfies readonly ActionId[]);
export const READER_MARKS_ACTIONS = Object.freeze([
  ...READER_PANEL_ACTIONS,
  'uiFirst',
  'uiLast',
  'uiConfirm',
  'uiCancel',
  'uiDelete',
  'uiClear',
] as const satisfies readonly ActionId[]);
export const READER_ANNOTATIONS_ACTIONS = Object.freeze([
  ...READER_PANEL_ACTIONS,
  'uiCancel',
] as const satisfies readonly ActionId[]);
export const READER_THUMBNAILS_ACTIONS = READER_ANNOTATIONS_ACTIONS;

/** Actions implemented while a PDF text selection is active. */
export const READER_LOCAL_VISUAL_ACTIONS = Object.freeze([
  ...READER_SELECTION_SELECT_ACTIONS,
  ...READER_ANNOTATION_SELECT_ACTIONS,
] as const satisfies readonly ActionId[]);

/** Actions available in Reader Normal, including explicit Main-surface operations. */
export const READER_NORMAL_ACTIONS = Object.freeze([
  ...READER_NAVIGATION_ACTIONS,
  ...READER_HINT_ACTIONS,
  ...READER_ANNOTATION_NORMAL_ACTIONS,
  ...READER_SELECTION_NORMAL_ACTIONS,
  ...READER_WORKSPACE_ACTIONS,
  ...SHARED_COMMANDS,
  ...ITEM_FIND_ACTIONS,
  ...TAG_ITEM_ACTIONS,
  ...COLLECTION_MEMBERSHIP_ACTIONS,
  ...TAB_ACTIONS,
  ...EXTENSIONS_SURFACE_ACTIONS,
  'enterInsert',
  // zb scrolls to the bottom unless there is an annotation to recolor.
  'recolorBlue',
  'showInLibrary',
  'mainYankCitekey',
  'mainAddByIdentifier',
] as const satisfies readonly ActionId[]);

export type ReaderAction =
  | (typeof READER_NORMAL_ACTIONS)[number]
  | (typeof READER_LOCAL_VISUAL_ACTIONS)[number];
const normal: ReadonlySet<unknown> = new Set(READER_NORMAL_ACTIONS);
const visual: ReadonlySet<unknown> = new Set(READER_LOCAL_VISUAL_ACTIONS);

export function isReaderActionForMode(
  mode: ReaderCapabilityMode,
  value: unknown,
): value is ReaderAction {
  return (mode === 'normal' ? normal : visual).has(value);
}
