import { CleanupFailure } from '../../core/cleanup';
import {
  smoothScrollConfig,
  type PreferencePresenceReader,
  type ScrollMode,
  type SmoothScrollConfig,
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

interface HoldState {
  active: boolean;
  releasing: boolean;
  key: string | null;
  axis: 'x' | 'y' | null;
  direction: -1 | 0 | 1;
  speed: number;
  rafId: number | null;
  lastTimestamp: number;
  onFinished: (() => void) | null;
}

export interface ReaderSmoothScrollerHost {
  readonly preferences: PreferencePresenceReader;
  readonly scrollBy: (pdfWindow: PdfWindow, x: number, y: number) => void;
}

/** Owns continuous Reader scroll hold state and its requestAnimationFrame lifecycle. */
export class ReaderSmoothScroller {
  readonly #host: ReaderSmoothScrollerHost;
  readonly #hold: HoldState = {
    active: false,
    releasing: false,
    key: null,
    axis: null,
    direction: 0,
    speed: 0,
    rafId: null,
    lastTimestamp: 0,
    onFinished: null,
  };
  #pdfWindow: PdfWindow | null = null;
  #isCurrent: (() => boolean) | null = null;
  #generation = 0;

  constructor(host: ReaderSmoothScrollerHost) {
    this.#host = host;
  }

  get mode(): ScrollMode {
    return this.#config().mode;
  }

  isRepeat(event: KeyboardEvent): boolean {
    return (
      this.#hold.active &&
      this.#hold.key === event.key &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    );
  }

  start(
    pdfWindow: PdfWindow,
    key: string,
    spec: SmoothScrollSpec,
    onFinished?: () => void,
    isCurrent?: () => boolean,
  ): boolean {
    const config = this.#config();
    if (config.mode === 'step') return false;

    if (this.#pdfWindow) this.stop(true);
    this.#pdfWindow = pdfWindow;
    this.#hold.active = true;
    this.#hold.releasing = false;
    this.#hold.key = key;
    this.#hold.axis = spec.axis;
    this.#hold.direction = spec.direction;
    this.#hold.speed = config.mode === 'follow' ? config.followSpeed : config.initialSpeed;
    this.#hold.lastTimestamp = 0;
    this.#hold.onFinished = onFinished ?? null;
    this.#isCurrent = isCurrent ?? null;

    this.#scrollBySpeed(pdfWindow, 1 / 120);
    const generation = this.#generation;
    this.#hold.rafId = pdfWindow.requestAnimationFrame((timestamp) =>
      this.#tick(timestamp, generation),
    );
    return true;
  }

  handleKeyUp(event: KeyboardEvent): boolean {
    if (this.#hold.key !== event.key) return false;
    const config = this.#config();
    this.stop(config.mode === 'follow' || config.stopOnRelease);
    return true;
  }

  stop(immediate: boolean): void {
    if (!immediate && this.#hold.active) {
      this.#hold.active = false;
      this.#hold.releasing = true;
      this.#hold.key = null;
      return;
    }
    this.#generation += 1;
    const pdfWindow = this.#pdfWindow;
    const rafId = this.#hold.rafId;
    const onFinished = this.#hold.onFinished;
    this.#pdfWindow = null;
    this.#isCurrent = null;
    this.#hold.rafId = null;
    this.#hold.onFinished = null;
    this.#hold.active = false;
    this.#hold.releasing = false;
    this.#hold.key = null;
    this.#hold.axis = null;
    this.#hold.direction = 0;
    this.#hold.speed = 0;
    this.#hold.lastTimestamp = 0;
    const failure = new CleanupFailure();
    failure.run(() => {
      if (pdfWindow && rafId !== null && !isDeadObject(pdfWindow))
        pdfWindow.cancelAnimationFrame(rafId);
    });
    failure.run(() => onFinished?.());
    failure.rethrow();
  }

  releaseView(pdfWindow: PdfWindow): void {
    if (this.#pdfWindow === pdfWindow) this.stop(true);
  }

  dispose(): void {
    this.stop(true);
  }

  #tick(timestamp: number, generation: number): void {
    if (generation !== this.#generation) return;
    const pdfWindow = this.#pdfWindow;
    if (
      !pdfWindow ||
      (this.#isCurrent !== null && !this.#isCurrent()) ||
      (!this.#hold.active && !this.#hold.releasing) ||
      !this.#hold.axis ||
      !this.#hold.direction
    ) {
      this.stop(true);
      return;
    }

    const seconds = this.#hold.lastTimestamp
      ? Math.min(0.05, Math.max(0.001, (timestamp - this.#hold.lastTimestamp) / 1000))
      : 0.016;
    this.#hold.lastTimestamp = timestamp;
    const config = this.#config();
    if (this.#hold.active && config.mode === 'trapezoid') {
      this.#hold.speed = Math.min(
        config.maxSpeed,
        Math.max(config.initialSpeed, this.#hold.speed + config.acceleration * seconds),
      );
    }
    if (this.#hold.releasing) {
      this.#hold.speed = Math.max(0, this.#hold.speed - config.deceleration * seconds);
      if (!this.#hold.speed) {
        this.stop(true);
        return;
      }
    }

    this.#scrollBySpeed(pdfWindow, seconds);
    this.#hold.rafId = pdfWindow.requestAnimationFrame((next) => this.#tick(next, generation));
  }

  #scrollBySpeed(pdfWindow: PdfWindow, seconds: number): void {
    const delta = this.#hold.direction * this.#hold.speed * seconds;
    this.#host.scrollBy(
      pdfWindow,
      this.#hold.axis === 'x' ? delta : 0,
      this.#hold.axis === 'y' ? delta : 0,
    );
  }

  #config(): SmoothScrollConfig {
    return smoothScrollConfig(this.#host.preferences);
  }
}
