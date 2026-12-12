import type { ModuleHost } from '../../core/module-host';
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
    'isCurrent' | 'reader' | 'marks' | 'captions' | 'onCaptionTarget' | 'bindAction'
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
  host: ModuleHost,
  ports: ReaderNavigationModulePorts,
): ReaderNavigationModule {
  return host.activate('reader-navigation', (scope) => {
    let sidebar: ReaderNativeSidebar | undefined;
    const marks =
      ports.marks &&
      new ReaderMarks({
        ...ports.marks,
        isCurrent: () => scope.isCurrent(),
        scrollToPageRatio: async (window, pageIndex, ratio, invocationCurrent) => {
          for (let attempt = 0; attempt <= 10; attempt += 1) {
            if (!scope.isCurrent() || !invocationCurrent() || !ports.markViewCurrent(window))
              return false;
            const top = readerPageRatioTop(window, pageIndex, ratio);
            if (top !== null) return ports.scrollTo(window, top);
            if (attempt === 10) return false;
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
            sidebar?.refreshMarks();
          } catch (error) {
            ports.debug(`reader bookmark presentation failed: ${String(error)}`);
          }
        },
      });
    if (marks) scope.add(() => marks.dispose());
    const captions = new ReaderCaptionTargets(
      ports.reader.itemID,
      () => sidebar?.refreshCaptions(),
      ports.debug,
      () => scope.isCurrent(),
      ports.layout,
    );
    scope.add(() => captions.dispose());
    sidebar = new ReaderNativeSidebar({
      ...ports.sidebar,
      bindAction: (context, action, run) => {
        let result = false;
        const invoke = scope.bind<KeyboardEvent | null>(context, action, (event) => {
          result = run(event);
        });
        return (event) => {
          result = false;
          return invoke(event) && result;
        };
      },
      isCurrent: () => scope.isCurrent(),
      reader: ports.reader,
      marks,
      captions,
      onCaptionTarget: (target, window) => {
        if (!scope.isCurrent()) return;
        const invocationCurrent = ports.beginCaptionJump(window);
        if (!invocationCurrent || !scope.isCurrent() || !invocationCurrent()) return;
        void navigation
          .navigateCaption(target, window, invocationCurrent)
          .catch((error: unknown) => {
            if (scope.isCurrent() && invocationCurrent())
              ports.debug(`reader caption jump failed: ${String(error)}`);
          });
      },
    });
    scope.add(() => sidebar?.dispose());
    const smooth = new ReaderSmoothScroller(ports.smooth);
    scope.add(() => smooth.dispose());
    const navigation = new ReaderNavigation({
      reader: ports.reader,
      captions,
      host: ports.navigationHost,
      language: ports.sidebar.language,
      bindings: ports.sidebar.bindings,
      showStatus: ports.showStatus,
      debug: ports.debug,
    });
    const executeAction = bindReaderNavigationActions(
      scope,
      navigation,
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
      const start = (): boolean =>
        isCurrent() && smooth.start(window, key, spec, undefined, isCurrent);
      ports.actions.executeNavigation(
        window,
        { kind: 'action', action: spec.action, surface: 'reader', isCurrent },
        (native) => {
          if (native.policy.kind !== 'record') return start();
          const { promise, resolve } = Promise.withResolvers<boolean>();
          if (!smooth.start(window, key, spec, () => resolve(isCurrent()), isCurrent))
            resolve(false);
          return promise;
        },
        { admission: 'motion', onUnavailable: start },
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
  });
}
