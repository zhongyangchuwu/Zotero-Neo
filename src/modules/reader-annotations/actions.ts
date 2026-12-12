import {
  READER_ANNOTATION_NORMAL_ACTIONS,
  READER_ANNOTATION_SELECT_ACTIONS,
  type ActionId,
} from '../../core/actions';

export type ReaderAnnotationAction =
  | (typeof READER_ANNOTATION_NORMAL_ACTIONS)[number]
  | (typeof READER_ANNOTATION_SELECT_ACTIONS)[number];

export function isReaderAnnotationAction(action: ActionId): action is ReaderAnnotationAction {
  return (
    (READER_ANNOTATION_NORMAL_ACTIONS as readonly ActionId[]).includes(action) ||
    (READER_ANNOTATION_SELECT_ACTIONS as readonly ActionId[]).includes(action)
  );
}
