import type { ModuleScope } from '../../core/module-host';
import type { ReaderCaptionPickerRequest } from '../../core/contracts';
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
import { ReaderCaptionTargets, type ReaderCaptionTarget } from './caption-targets';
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
  readonly captureCaptionView: (window: PdfWindow) => () => boolean;
  readonly openCaptionPicker: (window: PdfWindow, request: ReaderCaptionPickerRequest) => void;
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
      const current = ports.beginCaptionJump(window);
      if (!current) return;
      void navigation.navigateCaption(target, window, current).catch((error: unknown) => {
        if (current() && captions.sourceCurrent(target))
          ports.debug(`reader caption jump failed: ${String(error)}`);
      });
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
    (window) => {
      const viewCurrent = ports.captureCaptionView(window);
      const isCurrent = () => viewCurrent() && captions.sourceCurrent();
      let targets: readonly ReaderCaptionTarget[] = [];
      ports.openCaptionPicker(window, {
        isCurrent,
        load: async () => {
          if (!isCurrent()) return null;
          const entries = await captions.load();
          if (!isCurrent() || captions.state === 'unavailable') return null;
          targets = entries;
          return entries.map(({ kind, label, title, location }) => ({
            kind,
            label,
            title,
            page: location.position.pageIndex + 1,
          }));
        },
        confirm: async (index) => {
          const target = targets[index];
          const targetCurrent = () => isCurrent() && captions.sourceCurrent(target);
          if (!target || !targetCurrent() || !ports.beginCaptionJump(window)) return;
          // Back must wait for the confirmed jump to settle, not race the native history event.
          const execution = ports.actions.executeNavigation(
            window,
            {
              kind: 'action',
              action: 'findReaderCaptions',
              surface: 'reader',
              isCurrent: targetCurrent,
            },
            (native) =>
              navigation.navigateCaption(
                target,
                window,
                () => native.isCurrent() && targetCurrent(),
              ),
            'replace',
          );
          await execution?.result;
        },
      });
    },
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
