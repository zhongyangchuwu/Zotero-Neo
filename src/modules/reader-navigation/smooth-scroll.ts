import { CleanupFailure } from '../../core/cleanup';
import {
  READER_SCROLL_STOP_ON_RELEASE_PREFERENCE_KEY,
  readerScrollNumber,
  scrollModeFromPreferences,
  type PreferencePresenceReader,
  type ScrollMode,
} from '../../core/preferences';
import type { ActionId } from '../../core/actions';
import { isDeadObject } from '../../platform/cross-compartment';
import type { PdfWindow } from '../../reader/types';

type SmoothScrollAction = Extract<
  ActionId,
  'scrollDown' | 'scrollUp' | 'scrollLeft' | 'scrollRight'
>;

export interface SmoothScrollSpec {
  readonly axis: 'x' | 'y';
  readonly direction: -1 | 1;
}

export interface SmoothScrollActionSpec extends SmoothScrollSpec {
  readonly action: SmoothScrollAction;
}

const SMOOTH_SCROLL_SPECS: {
  readonly [Action in SmoothScrollAction]: SmoothScrollSpec & { readonly action: Action };
} = {
  scrollDown: { action: 'scrollDown', axis: 'y', direction: 1 },
  scrollUp: { action: 'scrollUp', axis: 'y', direction: -1 },
  scrollLeft: { action: 'scrollLeft', axis: 'x', direction: -1 },
  scrollRight: { action: 'scrollRight', axis: 'x', direction: 1 },
};

function isSmoothScrollAction(action: ActionId): action is SmoothScrollAction {
  return Object.hasOwn(SMOOTH_SCROLL_SPECS, action);
}

export function smoothScrollSpec(action: ActionId): SmoothScrollActionSpec | null {
  return isSmoothScrollAction(action) ? SMOOTH_SCROLL_SPECS[action] : null;
}

interface HoldState extends SmoothScrollSpec {
  readonly pdfWindow: PdfWindow;
  readonly isCurrent?: () => boolean;
  readonly onFinished?: (...error: [] | [unknown]) => void;
  readonly tick: (timestamp: number) => void;
  /** Only a decelerating hold has no physical key. No hold means idle. */
  key: string | null;
  speed: number;
  rafId: number | null;
  lastTimestamp: number;
}

export interface ReaderSmoothScrollerHost {
  readonly preferences: PreferencePresenceReader;
  readonly scrollBy: (pdfWindow: PdfWindow, x: number, y: number) => void;
}

/** Owns continuous Reader scroll hold state and its requestAnimationFrame lifecycle. */
export class ReaderSmoothScroller {
  readonly #host: ReaderSmoothScrollerHost;
  #hold: HoldState | null = null;

  constructor(host: ReaderSmoothScrollerHost) {
    this.#host = host;
  }

  get mode(): ScrollMode {
    return scrollModeFromPreferences(this.#host.preferences);
  }

  isRepeat(event: KeyboardEvent): boolean {
    return this.#hold?.key === event.key && !event.ctrlKey && !event.metaKey && !event.altKey;
  }

  start(
    pdfWindow: PdfWindow,
    key: string,
    spec: SmoothScrollSpec,
    onFinished?: HoldState['onFinished'],
    isCurrent?: () => boolean,
  ): boolean {
    const mode = this.mode;
    if (mode === 'step' || (isCurrent && !isCurrent())) return false;
    if (this.#hold) {
      this.stop(true);
      // Completion may have synchronously admitted a newer motion.
      if (this.#hold || (isCurrent && !isCurrent())) return false;
    }
    const hold: HoldState = {
      pdfWindow,
      key,
      axis: spec.axis,
      direction: spec.direction,
      onFinished,
      isCurrent,
      speed: readerScrollNumber(
        this.#host.preferences,
        mode === 'follow' ? 'followSpeed' : 'initialSpeed',
      ),
      lastTimestamp: 0,
      rafId: null,
      tick: (timestamp) => this.#tick(hold, timestamp),
    };
    this.#hold = hold;
    this.#advance(hold, 1 / 120);
    return true;
  }

  handleKeyUp(event: KeyboardEvent): boolean {
    if (this.#hold?.key !== event.key) return false;
    this.stop(
      this.mode === 'follow' ||
        this.#host.preferences.get(READER_SCROLL_STOP_ON_RELEASE_PREFERENCE_KEY, false),
    );
    return true;
  }

  stop(immediate: boolean): void {
    const hold = this.#hold;
    if (!hold) return;
    if (!immediate && hold.key !== null) {
      hold.key = null;
      return;
    }
    this.#finish(hold);
  }

  #finish(hold: HoldState, ...error: [] | [unknown]): void {
    this.#hold = null;
    const { pdfWindow, rafId, onFinished } = hold;
    const failure = new CleanupFailure();
    if (error.length) failure.record(error[0]);
    failure.run(() => {
      if (rafId !== null && !isDeadObject(pdfWindow)) pdfWindow.cancelAnimationFrame(rafId);
    });
    failure.run(() => onFinished?.(...error));
    failure.rethrow();
  }

  releaseView(pdfWindow: PdfWindow): void {
    if (this.#hold?.pdfWindow === pdfWindow) this.stop(true);
  }

  dispose(): void {
    this.stop(true);
  }

  #tick(hold: HoldState, timestamp: number): void {
    if (this.#hold !== hold) return;
    hold.rafId = null;
    const current = hold.isCurrent?.() ?? true;
    if (this.#hold !== hold) return;
    if (!current) return this.#finish(hold);
    const seconds = hold.lastTimestamp
      ? Math.min(0.05, Math.max(0.001, (timestamp - hold.lastTimestamp) / 1000))
      : 0.016;
    hold.lastTimestamp = timestamp;
    const preferences = this.#host.preferences;
    if (hold.key === null) {
      hold.speed -= readerScrollNumber(preferences, 'deceleration') * seconds;
      if (hold.speed <= 0) return this.stop(true);
    } else if (this.mode === 'trapezoid') {
      hold.speed = Math.max(
        readerScrollNumber(preferences, 'initialSpeed'),
        Math.min(
          readerScrollNumber(preferences, 'maxSpeed'),
          hold.speed + readerScrollNumber(preferences, 'acceleration') * seconds,
        ),
      );
    }
    this.#advance(hold, seconds);
  }

  #advance(hold: HoldState, seconds: number): void {
    const delta = hold.direction * hold.speed * seconds;
    const { pdfWindow, axis } = hold;
    try {
      this.#host.scrollBy(pdfWindow, axis === 'x' ? delta : 0, axis === 'y' ? delta : 0);
      if (this.#hold !== hold) return;
      const rafId = pdfWindow.requestAnimationFrame(hold.tick);
      if (this.#hold === hold) hold.rafId = rafId;
      else if (!isDeadObject(pdfWindow)) pdfWindow.cancelAnimationFrame(rafId);
    } catch (error) {
      if (this.#hold === hold) this.#finish(hold, error);
      throw error;
    }
  }
}
