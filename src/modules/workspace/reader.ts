import type { ModuleScope } from '../../core/module-host';
import {
  READER_WORKSPACE_ACTIONS,
  focusDirectionForAction,
  type FocusDirection,
} from '../../core/actions';
import type { PdfWindow } from '../../reader/types';
import type { ReaderWorkspaceAction } from './reader-actions';

export interface ReaderWorkspaceModuleHost {
  readonly isViewCurrent: (window: PdfWindow) => boolean;
  readonly toggleSplit: (type: 'horizontal' | 'vertical') => void;
  readonly focusDirection: (direction: FocusDirection) => boolean;
  readonly canFocusDirection: (direction: FocusDirection) => boolean;
}

export interface ReaderWorkspaceModule {
  executeAction(action: ReaderWorkspaceAction, window: PdfWindow): boolean;
  focusDirection(direction: FocusDirection, window: PdfWindow): boolean;
  canFocusDirection(direction: FocusDirection): boolean;
}

/** Owns the Reader split commands for this exact Reader-session lifetime. */
export function createReaderWorkspaceModule(
  scope: ModuleScope,
  ports: ReaderWorkspaceModuleHost,
): ReaderWorkspaceModule {
  const focusDirection = (direction: FocusDirection, window: PdfWindow): boolean => {
    if (!scope.isCurrent() || !ports.isViewCurrent(window)) return false;
    return ports.focusDirection(direction);
  };
  const invoke = scope.bindGroup(
    [['reader-normal', READER_WORKSPACE_ACTIONS]],
    (action, window: PdfWindow) => {
      if (action === 'toggleReaderSplitHorizontal') ports.toggleSplit('horizontal');
      else if (action === 'toggleReaderSplitVertical') ports.toggleSplit('vertical');
      else {
        const direction = focusDirectionForAction(action);
        if (direction) focusDirection(direction, window);
      }
    },
  );

  return {
    executeAction: (action, window) => {
      if (!scope.isCurrent() || !ports.isViewCurrent(window)) return false;
      return invoke(action, window);
    },
    focusDirection,
    canFocusDirection: (direction) => scope.isCurrent() && ports.canFocusDirection(direction),
  };
}
