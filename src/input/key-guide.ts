import { ACTION_LABELS } from './action-labels';
import type { KeyGuideLanguage } from '../core/key-guide';
import type { BindingContext, BindingNode, BindingSnapshot, KeyToken } from '../core/binding-types';
import { DEFAULT_PREFIX_BINDINGS } from './bindings';
import { DEFAULT_LEADER } from '../core/preferences';
import { serializeBindingToken, serializeBindingTokens } from './key-sequence';

export interface KeyGuideEntry {
  readonly key: KeyToken;
  readonly label: string;
  readonly isGroup: boolean;
}

const localizedGuides = new WeakMap<
  BindingNode,
  Partial<Record<KeyGuideLanguage, readonly KeyGuideEntry[]>>
>();

export function isGuidePrefix(
  bindings: BindingSnapshot,
  mode: BindingContext,
  prefix: readonly KeyToken[],
): boolean {
  return prefix.length > 0 && Boolean(bindings.node(mode, prefix)?.children);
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
  const node = prefix.length ? bindings.node(mode, prefix) : undefined;
  if (!node?.children) return [];
  const children = node.children;
  let guides = localizedGuides.get(node);
  if (!guides) localizedGuides.set(node, (guides = {}));
  const cached = guides[language];
  if (cached) return cached;
  const keys = Object.keys(children) as KeyToken[];
  let savedPrefix: string | undefined;
  return (guides[language] = Object.freeze(
    keys
      .sort((left, right) => left.localeCompare(right))
      .map((key) => {
        const child = children[key]!;
        if (!child.children) {
          return Object.freeze({
            key,
            label: ACTION_LABELS[child.action!][language],
            isGroup: false,
          });
        }
        savedPrefix ??= serializeBindingTokens(prefix);
        const sequence = `${savedPrefix}${serializeBindingToken(key)}`;
        const bindingKey = `${mode}:${sequence}` as keyof typeof DEFAULT_PREFIX_BINDINGS;
        const leaderKey = (
          sequence.startsWith(bindings.leader)
            ? `${mode}:${DEFAULT_LEADER}${sequence.slice(bindings.leader.length)}`
            : bindingKey
        ) as keyof typeof DEFAULT_PREFIX_BINDINGS;
        const label =
          DEFAULT_PREFIX_BINDINGS[bindingKey]?.label[language] ??
          DEFAULT_PREFIX_BINDINGS[leaderKey]?.label[language] ??
          (language === 'en' ? `Prefix ${sequence}` : `前缀 ${sequence}`);
        return Object.freeze({ key, label, isGroup: true });
      }),
  ));
}
