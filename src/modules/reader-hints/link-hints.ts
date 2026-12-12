import { CleanupFailure } from '../../core/cleanup';
import { reportDiagnosticError } from '../../core/logging';
import type { NavigationResult } from '../../core/navigation';
import {
  navigateReaderLink,
  openReaderExternalLink,
  prepareReaderLinkLocation,
} from '../../toolkit/reader';
import { identifierOpenURL, type IdentifierTarget } from './identifier-targets';
import type { ReaderHintsModuleHost } from './index';
import type { HintSource, ReaderTargetHints } from './target-hints';

/** Delegate the captured destination to Zotero, never to a replacement PDF view. */
export function followReaderLink<Value>(
  host: ReaderHintsModuleHost,
  hints: ReaderTargetHints<Value>,
  source: HintSource,
  target: IdentifierTarget,
  current: () => boolean,
): void {
  const fail = (error: unknown): void => {
    if (!current()) return;
    const cleanup = new CleanupFailure();
    cleanup.run(() => hints.clearCue());
    reportDiagnosticError(host, 'reader follow link activation failed', error);
    cleanup.run(() => {
      const message = host.text('reader.hints.followFailed');
      if (current()) host.showStatus(message, 1500);
    });
    try {
      cleanup.rethrow();
    } catch (cleanupError) {
      reportDiagnosticError(host, 'reader follow link recovery failed', cleanupError);
    }
  };
  try {
    hints.clearCue();
    if (!current()) return;
    const { window, view } = source;
    const destination =
      target.kind === 'text'
        ? identifierOpenURL(target.match)
        : target.overlay.type === 'external-link'
          ? target.overlay.url
          : target.overlay.type === 'internal-link'
            ? target.overlay.destinationPosition
            : target.overlay.references[0]!.position;
    const location =
      typeof destination === 'string'
        ? destination
        : prepareReaderLinkLocation(host.reader, destination);
    if (!current()) return;
    const execution = host.executeNavigation(
      window,
      {
        kind: 'action',
        action: 'followLink',
        surface: 'reader',
        readerPath: typeof location === 'string' ? 'external-link' : 'internal-link',
        isCurrent: current,
      },
      (navigation) => {
        if (!current()) return;
        if (typeof location !== 'string') navigation.bindRequest(location);
        if (!current()) return;
        return navigation.runNative(() => {
          if (!current()) return;
          return typeof location === 'string'
            ? openReaderExternalLink(view, location)
            : navigateReaderLink(view, location);
        });
      },
    );
    if (!execution) throw new Error('reader navigation unavailable');
    const complete = (result: NavigationResult): void => {
      if (result.kind === 'failed') fail(result.error);
    };
    // Observe even a stale execution: its rejection belongs to this invocation, not its successor.
    if ('then' in execution.result) void execution.result.then(complete, fail);
    if (typeof location !== 'string' && current())
      hints.showCue(source, location.position, current);
    if ('kind' in execution.result) complete(execution.result);
  } catch (error) {
    fail(error);
  }
}
