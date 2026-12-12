import {
  READER_SELECTION_NORMAL_ACTIONS,
  READER_SELECTION_SELECT_ACTIONS,
  type ActionId,
} from '../../core/actions';

export type ReaderSelectionAction =
  | (typeof READER_SELECTION_NORMAL_ACTIONS)[number]
  | (typeof READER_SELECTION_SELECT_ACTIONS)[number];

export function isReaderSelectionAction(action: ActionId): action is ReaderSelectionAction {
  return (
    (READER_SELECTION_NORMAL_ACTIONS as readonly ActionId[]).includes(action) ||
    (READER_SELECTION_SELECT_ACTIONS as readonly ActionId[]).includes(action)
  );
}
