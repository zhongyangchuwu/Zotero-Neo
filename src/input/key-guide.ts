import { ACTION_LABELS } from './action-labels';
import type { KeyGuideLanguage } from '../core/key-guide';
import type { BindingContext, BindingSnapshot, KeyToken } from '../core/binding-types';
import { DEFAULT_PREFIX_BINDINGS } from './bindings';
import { serializeBindingToken, serializeBindingTokens, tokenPrefix } from './key-sequence';

export interface KeyGuideEntry {
  readonly key: KeyToken;
  readonly label: string;
  readonly isGroup: boolean;
}

export function isGuidePrefix(
  bindings: BindingSnapshot,
  mode: BindingContext,
  prefix: readonly KeyToken[],
): boolean {
  return (
    prefix.length > 0 &&
    bindings.entries.some(
      (entry) =>
        entry.mode === mode &&
        entry.tokens.length > prefix.length &&
        tokenPrefix(prefix, entry.tokens),
    )
  );
}

export function formatGuideKey(key: KeyToken): string {
  return key === ' ' ? 'SPC' : serializeBindingToken(key)!;
}

export function formatGuidePrefix(prefix: readonly KeyToken[]): string {
  return prefix.map(formatGuideKey).join(' › ');
}

/**
 * Projects the immediate children of the pending prefix from the resolved
 * mode-owned keymap. Legacy exact/prefix collisions still use the matcher's
 * timeout; the guide displays their namespace rather than an action leaf.
 */
export function guideEntries(
  bindings: BindingSnapshot,
  mode: BindingContext,
  prefix: readonly KeyToken[],
  language: KeyGuideLanguage,
): readonly KeyGuideEntry[] {
  if (!prefix.length) return [];

  const candidates = new Map<KeyToken, KeyGuideEntry>();
  let savedPrefix: string | undefined;
  for (const entry of bindings.entries) {
    if (
      entry.mode !== mode ||
      entry.tokens.length <= prefix.length ||
      !tokenPrefix(prefix, entry.tokens)
    )
      continue;

    const key = entry.tokens[prefix.length];
    if (candidates.get(key)?.isGroup) continue;
    if (entry.tokens.length === prefix.length + 1) {
      candidates.set(key, { key, label: ACTION_LABELS[entry.action][language], isGroup: false });
    } else {
      savedPrefix ??= serializeBindingTokens(prefix);
      const sequence = `${savedPrefix}${serializeBindingToken(key)}`;
      const bindingKey = `${mode}:${sequence}` as keyof typeof DEFAULT_PREFIX_BINDINGS;
      const label =
        DEFAULT_PREFIX_BINDINGS[bindingKey]?.label[language] ??
        (language === 'en' ? `Prefix ${sequence}` : `前缀 ${sequence}`);
      candidates.set(key, { key, label, isGroup: true });
    }
  }

  return [...candidates.values()].sort((left, right) => left.key.localeCompare(right.key));
}
