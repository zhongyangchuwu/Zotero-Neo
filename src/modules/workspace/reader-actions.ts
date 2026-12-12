import { READER_WORKSPACE_ACTIONS, type ActionId } from '../../core/actions';

export type ReaderWorkspaceAction = (typeof READER_WORKSPACE_ACTIONS)[number];

export function isReaderWorkspaceAction(action: ActionId): action is ReaderWorkspaceAction {
  return (READER_WORKSPACE_ACTIONS as readonly ActionId[]).includes(action);
}
