import type { ModuleHost } from '../../core/module-host';
import type { Logger } from '../../core/logging';
import type { NavigationExecution, NavigationIntent } from '../../core/navigation';
import type { PdfWindow, ReaderRuntime, ReaderViewRuntime } from '../../reader/types';
import type { ReaderNativeNavigation } from '../../toolkit/reader';
import {
  identifierHintTargets,
  readerCopyTargets,
  type IdentifierTarget,
  type ReaderCopyTarget,
} from './identifier-targets';
import { followReaderLink } from './link-hints';
import { ReaderTargetHints } from './target-hints';

export interface ReaderHintsModuleHost extends Logger {
  readonly reader: ReaderRuntime;
  readonly viewForWindow: (window: PdfWindow) => ReaderViewRuntime | null;
  readonly themeRoot: (root: HTMLElement) => () => void;
  readonly showStatus: (message: string, duration?: number) => void;
  readonly text: (key: string) => string;
  readonly copyText: (text: string) => void;
  readonly executeNavigation: (
    window: PdfWindow,
    intent: NavigationIntent,
    perform: (navigation: ReaderNativeNavigation) => unknown,
  ) => NavigationExecution | null;
}

export interface ReaderHintsModule {
  readonly targets: Pick<
    ReaderTargetHints<ReaderCopyTarget | IdentifierTarget>,
    'ownsView' | 'handleKey' | 'onViewportChange' | 'close' | 'hasHints'
  >;
  copyTarget(window: PdfWindow): boolean;
  followLink(window: PdfWindow): boolean;
}

/** Owns one Reader's hints and native activations; input and navigation policy stay with the Surface. */
export function createReaderHintsModule(
  host: ModuleHost,
  ports: ReaderHintsModuleHost,
): ReaderHintsModule {
  return host.activate('reader-hints', (scope) => {
    const hints = new ReaderTargetHints<ReaderCopyTarget | IdentifierTarget>({
      ...ports,
      isCurrent: () => scope.isCurrent(),
      choose: (target, source, current) => {
        if (target.kind === 'native' || target.kind === 'text')
          followReaderLink(ports, hints, source, target, current);
        else ports.copyText(target.text);
      },
    });
    scope.add(() => hints.close());
    return {
      targets: hints,
      followLink: scope.bind<PdfWindow>('reader-normal', 'followLink', (window) =>
        hints.open('follow', window, (view) => identifierHintTargets(view, window)),
      ),
      copyTarget: scope.bind<PdfWindow>('reader-normal', 'copyTarget', (window) =>
        hints.open('copy', window, (view) =>
          readerCopyTargets(ports.reader, view, window, ports.text),
        ),
      ),
    };
  });
}
