import type { ModuleScope } from '../../core/module-host';
import {
  readerAnnotationPageRatio,
  readerPageRatioTop,
  readerScrollContainer,
  type ReaderNavigationHost,
} from '../../toolkit';
import type { ReaderRuntime } from '../../reader/types';
import { ReaderNavigation } from './navigation';
import { ReaderSmoothScroller, type ReaderSmoothScrollerHost } from './smooth-scroll';
import { ReaderMarks, type MarksHost } from './marks';
import { ReaderNativeSidebar, type ReaderNativeSidebarHost } from './native-sidebar';
import { ReaderCaptionTargets } from './caption-targets';
import type { ReaderLocalLayout } from '../../reader/local-layout';
import {
  bindReaderNavigationActions,
  type ReaderNavigationAction,
  type ReaderNavigationActionPorts,
} from './actions';
import type { PdfWindow } from '../../reader/types';
import type { SmoothScrollActionSpec } from './smooth-scroll';

export interface ReaderNavigationModulePorts {
  readonly layout: Pick<ReaderLocalLayout, 'figures' | 'isCurrent'>;
  readonly reader: ReaderRuntime;
  readonly navigationHost: ReaderNavigationHost;
  readonly smooth: ReaderSmoothScrollerHost;
  readonly marks: Omit<
    MarksHost,
    'isCurrent' | 'onChange' | 'scrollToPageRatio' | 'scrollDocumentToRatio' | 'annotationPageRatio'
  > | null;
  readonly scrollTo: (window: PdfWindow, top: number) => boolean;
  readonly markViewCurrent: (window: PdfWindow) => boolean;
  readonly sidebar: Omit<
    ReaderNativeSidebarHost,
    'scope' | 'reader' | 'marks' | 'captions' | 'onCaptionTarget'
  >;
  readonly beginCaptionJump: (window: PdfWindow) => (() => boolean) | null;
  readonly actions: ReaderNavigationActionPorts;
  readonly showStatus: (message: string, duration?: number) => void;
  readonly debug: (message: string) => void;
}

export interface ReaderNavigationModule {
  readonly smooth: ReaderSmoothScroller;
  readonly marks: ReaderMarks | null;
  readonly sidebar: ReaderNativeSidebar;
  readonly captionJumpPending: boolean;
  executeAction(action: ReaderNavigationAction, window: PdfWindow, count: number): boolean;
  setMark(window: PdfWindow, key: string): Promise<void>;
  jumpMark(window: PdfWindow, key: string): Promise<boolean>;
  clearMarks(): Promise<void>;
  deleteMark(key: string): Promise<void>;
  startSmooth(
    window: PdfWindow,
    key: string,
    spec: SmoothScrollActionSpec,
    isCurrent: () => boolean,
  ): void;
}

/** Owns the Reader navigation helpers and retires them together with their module scope. */
export function createReaderNavigationModule(
  scope: ModuleScope,
  ports: ReaderNavigationModulePorts,
): ReaderNavigationModule {
  const marks =
    ports.marks &&
    new ReaderMarks({
      ...ports.marks,
      isCurrent: scope.isCurrent,
      scrollToPageRatio: async (window, pageIndex, ratio, invocationCurrent) => {
        const current = () =>
          scope.isCurrent() && invocationCurrent() && ports.markViewCurrent(window);
        for (let retry = 0; current(); retry++) {
          const top = readerPageRatioTop(window, pageIndex, ratio);
          if (top !== null) return current() && ports.scrollTo(window, top);
          if (retry === 10) break;
          const { promise, resolve } = Promise.withResolvers<void>();
          setTimeout(resolve, 80);
          await promise;
        }
        return false;
      },
      scrollDocumentToRatio: (window, ratio, invocationCurrent) => {
        if (!scope.isCurrent() || !invocationCurrent()) return false;
        const container = readerScrollContainer(window);
        return ports.scrollTo(
          window,
          ratio * Math.max(0, container.scrollHeight - container.clientHeight),
        );
      },
      annotationPageRatio: (window, annotation) =>
        readerAnnotationPageRatio(window, annotation.annotationPosition),
      onChange: () => {
        try {
          sidebar.refreshMarks();
        } catch (error) {
          ports.debug(`reader bookmark presentation failed: ${String(error)}`);
        }
      },
    });
  if (marks) scope.add(() => marks.dispose());
  const captions = new ReaderCaptionTargets(
    ports.reader.itemID,
    () => sidebar.refreshCaptions(),
    ports.debug,
    scope.isCurrent,
    ports.layout,
  );
  scope.add(() => captions.dispose());
  const sidebar = new ReaderNativeSidebar({
    ...ports.sidebar,
    scope,
    reader: ports.reader,
    marks,
    captions,
    onCaptionTarget: (target, window) => {
      if (!scope.isCurrent()) return;
      const viewCurrent = ports.beginCaptionJump(window);
      if (!viewCurrent) return;
      const { pageIndex, rects } = target.location.position;
      const first = rects[0];
      const rect =
        rects.length === 1 && first?.length === 4
          ? ([first[0]!, first[1]!, first[2]!, first[3]!] as const)
          : undefined;
      const current = () => viewCurrent() && captions.sourceCurrent();
      // The shared history queues Back until this confirmed jump has settled.
      ports.actions.executeNavigation(
        window,
        {
          kind: 'event',
          event: 'reader-caption.jump',
          surface: 'reader',
          isCurrent: current,
          destinationTrail: { source: 'PDF', label: target.title, pageIndex, rect },
        },
        (native) =>
          navigation.navigateCaption(target, window, () => current() && native.isCurrent()),
        'replace',
      );
    },
  });
  scope.add(() => sidebar.dispose());
  const smooth = new ReaderSmoothScroller(ports.smooth);
  scope.add(() => smooth.dispose());
  const navigationHost = ports.navigationHost;
  const navigation = new ReaderNavigation({
    reader: ports.reader,
    captions,
    host: navigationHost,
    language: ports.sidebar.language,
    bindings: ports.sidebar.bindings,
    showStatus: ports.showStatus,
  });
  const executeAction = bindReaderNavigationActions(
    scope,
    navigation,
    navigationHost,
    marks,
    sidebar,
    ports.actions,
    ports.sidebar.language,
  );
  const startSmooth: ReaderNavigationModule['startSmooth'] = (
    window,
    key,
    spec,
    invocationCurrent,
  ) => {
    const isCurrent = (): boolean => scope.isCurrent() && invocationCurrent();
    if (!isCurrent()) return;
    const start = (onFinished?: (...error: [] | [unknown]) => void): boolean =>
      isCurrent() && smooth.start(window, key, spec, onFinished, isCurrent);
    ports.actions.executeNavigation(
      window,
      { kind: 'action', action: spec.action, surface: 'reader', isCurrent },
      (native) => {
        if (native.policy.kind !== 'record') return start();
        const { promise, resolve, reject } = Promise.withResolvers<boolean>();
        try {
          const started = start((...error) => {
            if (error.length) reject(error[0]);
            else resolve(isCurrent());
          });
          if (!started) resolve(false);
        } catch (error) {
          reject(error);
        }
        return promise;
      },
      'motion',
    );
  };
  return {
    smooth,
    marks,
    sidebar,
    get captionJumpPending() {
      return navigation.captionJumpPending;
    },
    executeAction,
    startSmooth,
    setMark: (window, key) =>
      marks && scope.isCurrent()
        ? marks.set(ports.reader, window, key, ports.actions.selectedAnnotationKey())
        : Promise.resolve(),
    jumpMark: (window, key) =>
      marks?.jump(ports.reader, window, key, ports.actions.rememberAnnotation) ??
      Promise.resolve(false),
    clearMarks: () => marks?.clear(ports.reader) ?? Promise.resolve(),
    deleteMark: (key) => marks?.delete(ports.reader, key) ?? Promise.resolve(),
  };
}
