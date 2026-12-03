import { KEY_GUIDE_CONFIG } from '../core/key-guide';
import type { InputDecision } from './engine';

/** Pure namespaces allow time to read the guide; ambiguous actions keep matcher timing. */
export function keyGuideTimeout(
  pending: Extract<InputDecision, { readonly kind: 'pending' }>,
): number | null {
  return pending.timeoutAction === null && pending.state.keyBuffer
    ? KEY_GUIDE_CONFIG.idleTimeoutMs
    : pending.timeoutMs;
}
