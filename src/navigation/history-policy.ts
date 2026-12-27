import type { HistoryDecision, NavigationIntent } from '../core/navigation';

const IGNORE: HistoryDecision = { kind: 'ignore' };
const SETTLED_CHANGE: HistoryDecision = { kind: 'record', evidence: 'settled-change' };
const NATIVE_HARD: HistoryDecision = { kind: 'record', evidence: 'native-hard' };
const MANAGED_FINAL: HistoryDecision = { kind: 'record', evidence: 'managed-final' };

/** Decide which ordinary operations record; traversal and native receipts have their own ports. */
export function resolveHistoryPolicy(intent: NavigationIntent): HistoryDecision {
  if (intent.kind === 'ecosystem-jump') return SETTLED_CHANGE;
  if (intent.kind === 'event')
    return intent.event === 'reader-mark.jump' ? MANAGED_FINAL : SETTLED_CHANGE;

  switch (intent.action) {
    case 'previousTab':
    case 'nextTab':
    case 'switchTab':
    case 'mainActivate':
    case 'findAllItems':
    case 'findCollectionItems':
    case 'findNotes':
    case 'findCollections':
    case 'showInLibrary':
      return SETTLED_CHANGE;
    case 'mainNavFirst':
    case 'mainNavLast':
    case 'mainOpenPDF':
      return intent.mainPanel === 'items' ? SETTLED_CHANGE : IGNORE;
    case 'findNext':
    case 'findPrevious':
      return intent.surface === 'main' ? SETTLED_CHANGE : NATIVE_HARD;
    case 'firstPage':
    case 'lastPage':
      return intent.readerPath === 'explicit-page' ? NATIVE_HARD : IGNORE;
    case 'prevAnnotation':
    case 'nextAnnotation':
      return NATIVE_HARD;
    case 'followLink':
      return intent.readerPath === 'internal-link' ? NATIVE_HARD : IGNORE;
    default:
      return IGNORE;
  }
}
