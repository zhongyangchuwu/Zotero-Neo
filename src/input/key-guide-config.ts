import { KEY_GUIDE_CONFIG } from '../core/key-guide';
import type { TimedInputDecision } from './engine';

/** Pure namespaces allow time to read the guide; ambiguous actions keep matcher timing. */
export function keyGuideTimeout(pending: TimedInputDecision): number {
  return pending.timeoutAction === null ? KEY_GUIDE_CONFIG.idleTimeoutMs : pending.timeoutMs;
}
