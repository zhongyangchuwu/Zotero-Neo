import type { PreferenceStore } from '../core/preference-store';
import {
  BINDINGS_PREFERENCE_KEY,
  DEFAULT_LEADER,
  KEY_GUIDE_DELAY_PREFERENCE_KEY,
  KEY_GUIDE_ENABLED_PREFERENCE_KEY,
  KEY_GUIDE_FONT_SIZE_PREFERENCE_KEY,
  KEY_GUIDE_NUMBER_SPECS,
  LEADER_PREFERENCE_KEY,
  keyGuideConfig,
  normalizeKeyGuideNumber,
} from '../core/preferences';
import { bindingsFromPreferences, saveBindings } from '../input/binding-preferences';
import { ACTION_LABELS } from '../input/action-labels';
import { isContextAction, type ActionId } from '../core/actions';
import { inspectShortcut, type BindingEditTarget } from '../input/binding-editor';
import { bindingEntry, defaultBindingsForLeader, parseLeader } from '../input/bindings';
import {
  BINDING_CONTEXTS,
  BindingSnapshot,
  type BindingEntry,
  type BindingKey,
  type KeyToken,
} from '../core/binding-types';
import {
  ACTION_GROUPS,
  contextLabel,
  groupLabel,
  nativeShortcutCatalog,
  shortcutCatalog,
} from '../input/shortcut-catalog';
import { serializeBindingTokens } from '../input/key-sequence';
import { settingsText, type SettingsLanguage, type SettingsMessage } from './settings-i18n';
import type { KeybindingsPageCommand, KeybindingsPageModel } from './settings-keybindings-model';

type ShortcutEdit = BindingEditTarget & {
  readonly tokens: readonly KeyToken[];
  error: string;
};

const EMPTY_TOKENS: readonly KeyToken[] = Object.freeze([]);

function currentTarget(snapshot: BindingSnapshot, target: BindingEditTarget): boolean {
  return (
    target.previous === null ||
    snapshot.bindings[`${target.context}:${target.previous}`] === target.action
  );
}

const MESSAGES = [
  'Keybindings',
  'Shortcut browser',
  'Search shortcuts',
  'Search actions, IDs, keys, and contexts',
  'All contexts',
  'All groups',
  'Show bound and unbound',
  'Bound actions',
  'Unbound actions',
  'Search results',
  'No matching actions.',
  'Could not save bindings.',
  'Unavailable shortcuts',
  'Could not restore shortcuts used by: {actions}.',
  'Current shortcuts',
  'Default shortcuts',
  'No shortcut is assigned in this context.',
  'Unbound',
  'Origin',
  'Default',
  'Custom',
  'Record keys',
  'Add shortcut',
  'Unbind this action',
  'Reset this action',
  'Delete binding',
  'Type the shortcut. Backspace removes a key; Enter saves; Esc cancels.',
  'Record next key',
  'Press one key to record it.',
  'Remove last key',
  'Clear shortcut draft',
  'Save shortcut',
  'Overwrite existing shortcut',
  'Cancel',
  'Native shortcuts',
  'Read-only; Zotero or the operating system owns these keys.',
  'Enter a key sequence.',
  'Conflicts with “{action}”.',
  'Shares a shortcut prefix with: {shortcuts}.',
  'Native key is reserved by Zotero or text editing.',
  'Leader key',
  'Sets the prefix for default command shortcuts, such as <Space> or ;.',
  'Enter one key, such as <Space>, ;, or <C-Space>.',
  'Could not update the leader key.',
  'Prefix Guide',
  'Show valid continuations while a multi-key command prefix is pending.',
  'Show Prefix Guide',
  'Display delay (ms)',
  'Font size (px)',
  'Could not update Prefix Guide settings.',
] as const satisfies readonly SettingsMessage[];

/** Keeps just the open row's input; all other values come from saved preferences. */
export class SettingsKeybindings {
  readonly #preferences: PreferenceStore;
  readonly #language: SettingsLanguage;
  readonly #changed: () => void;
  readonly #cleanups: Array<() => void> = [];
  readonly #labels: Readonly<Record<(typeof MESSAGES)[number], string>>;
  #edit: ShortcutEdit | null = null;
  #writingBindings = false;
  #notice: KeybindingsPageModel['notice'] = null;
  #guideError = '';
  #leaderError = '';
  #disposed = false;

  constructor(preferences: PreferenceStore, language: SettingsLanguage, changed: () => void) {
    this.#preferences = preferences;
    this.#labels = Object.fromEntries(
      MESSAGES.map((message) => [message, settingsText(language, message)]),
    ) as Record<(typeof MESSAGES)[number], string>;
    this.#language = language;
    this.#changed = changed;
    for (const key of [
      KEY_GUIDE_ENABLED_PREFERENCE_KEY,
      KEY_GUIDE_DELAY_PREFERENCE_KEY,
      KEY_GUIDE_FONT_SIZE_PREFERENCE_KEY,
    ]) {
      this.#cleanups.push(
        preferences.observe(key, () => {
          this.#guideError = '';
          this.#publish();
        }),
      );
    }
    this.#cleanups.push(
      preferences.observe(BINDINGS_PREFERENCE_KEY, () => {
        this.#notice = null;
        if (this.#writingBindings) return;
        if (this.#edit) this.#currentEdit(bindingsFromPreferences(preferences));
        this.#publish();
      }),
    );
    this.#cleanups.push(
      preferences.observe(LEADER_PREFERENCE_KEY, () => {
        this.#leaderError = '';
        this.#edit = null;
        this.#notice = null;
        this.#publish();
      }),
    );
  }

  #publish(): void {
    if (!this.#disposed) this.#changed();
  }
  model(): KeybindingsPageModel {
    const language = this.#language;
    const bindings = bindingsFromPreferences(this.#preferences);
    const guide = keyGuideConfig(this.#preferences);
    return {
      labels: this.#labels,
      leader: { value: bindings.leader, error: this.#leaderError },
      contexts: BINDING_CONTEXTS.map((value) => ({ value, label: contextLabel(value, language) })),
      groups: ACTION_GROUPS.map((value) => ({ value, label: groupLabel(value, language) })),
      catalog: shortcutCatalog(bindings, language),
      native: nativeShortcutCatalog(language),
      unavailable: bindings.entries.flatMap(({ mode, sequence, action }) =>
        isContextAction(mode, action) ? [] : [{ context: mode, previous: sequence, action }],
      ),
      edit: this.#editModel(bindings),
      notice: this.#notice,
      guide: { ...guide, error: this.#guideError },
    };
  }

  #currentEdit(bindings: BindingSnapshot): ShortcutEdit | null {
    const edit = this.#edit;
    if (!edit || currentTarget(bindings, edit)) return edit;
    if (!this.#writingBindings) this.#edit = null;
    return null;
  }

  #candidate(bindings: BindingSnapshot) {
    const edit = this.#currentEdit(bindings);
    return edit && { edit, check: inspectShortcut(bindings, edit, edit.tokens) };
  }

  #editModel(bindings: BindingSnapshot): KeybindingsPageModel['edit'] {
    const candidate = this.#candidate(bindings);
    if (!candidate) return null;
    const { edit, check } = candidate;
    const valid = !('problem' in check);
    const exact = valid ? check.exact : undefined;
    let error = edit.error;
    if (!valid && check.problem === 'native')
      error = this.#labels['Native key is reserved by Zotero or text editing.'];
    if (exact) {
      const conflict = this.#labels['Conflicts with “{action}”.'].replace(
        '{action}',
        () => ACTION_LABELS[exact][this.#language],
      );
      error = error ? `${conflict} ${error}` : conflict;
    }
    const warning =
      valid && check.prefixes.length
        ? this.#labels['Shares a shortcut prefix with: {shortcuts}.'].replace('{shortcuts}', () =>
            check.prefixes
              .map(
                ({ action, sequence }) => `${ACTION_LABELS[action][this.#language]} (${sequence})`,
              )
              .join(', '),
          )
        : '';
    return {
      ...edit,
      error,
      warning,
      exact,
      canSave: valid && !exact,
    };
  }
  dispatch(command: KeybindingsPageCommand): void {
    if (this.#disposed || !command || typeof command !== 'object') return;
    if (command.type === 'leader') {
      const value = command.value === '' ? DEFAULT_LEADER : parseLeader(command.value);
      if (value === null) {
        this.#leaderError = this.#labels['Enter one key, such as <Space>, ;, or <C-Space>.'];
      } else {
        try {
          this.#preferences.set(LEADER_PREFERENCE_KEY, value);
          this.#leaderError = '';
        } catch {
          this.#leaderError = this.#labels['Could not update the leader key.'];
        }
      }
      this.#publish();
      return;
    }
    if (command.type === 'guide-enabled' || command.type === 'guide-number') {
      let key: string;
      let value: boolean | number;
      if (command.type === 'guide-enabled') {
        if (typeof command.value !== 'boolean') return;
        key = KEY_GUIDE_ENABLED_PREFERENCE_KEY;
        value = command.value;
      } else {
        if (
          (command.setting !== 'delayMs' && command.setting !== 'fontSizePx') ||
          typeof command.value !== 'number' ||
          !Number.isFinite(command.value)
        )
          return;
        key = KEY_GUIDE_NUMBER_SPECS[command.setting].key;
        value = normalizeKeyGuideNumber(command.setting, command.value);
      }
      try {
        this.#preferences.set(key, value);
        this.#guideError = '';
      } catch {
        this.#guideError = this.#labels['Could not update Prefix Guide settings.'];
      }
      this.#publish();
      return;
    }
    const edit = this.#edit;
    switch (command.type) {
      case 'record': {
        const bindings = bindingsFromPreferences(this.#preferences);
        if (!isContextAction(command.context, command.action) || !currentTarget(bindings, command))
          return;
        const { context, action, previous } = command;
        this.#edit = { context, action, previous, tokens: EMPTY_TOKENS, error: '' };
        this.#notice = null;
        break;
      }
      case 'record-key':
        if (!edit) return;
        this.#edit = { ...edit, tokens: Object.freeze([...edit.tokens, command.token]), error: '' };
        break;
      case 'pop-key':
      case 'clear-keys':
        if (!edit?.tokens.length) return;
        this.#edit = {
          ...edit,
          tokens:
            command.type === 'clear-keys' ? EMPTY_TOKENS : Object.freeze(edit.tokens.slice(0, -1)),
          error: '',
        };
        break;
      case 'cancel-edit':
        if (!edit) return;
        this.#edit = null;
        break;
      case 'save-edit':
        if (!edit) return;
        this.#saveEdit(command.overwrite);
        break;
      case 'delete-row': {
        const bindings = bindingsFromPreferences(this.#preferences);
        if (!currentTarget(bindings, command)) return;
        const key = `${command.context}:${command.previous}`;
        const next = new BindingSnapshot(
          bindings.entries.filter((entry) => entry.key !== key),
          bindings.leader,
        );
        this.#saveAction(next, command);
        return;
      }
      case 'unbind':
      case 'reset-action':
        if (!isContextAction(command.context, command.action)) return;
        this.#updateAction(bindingsFromPreferences(this.#preferences), command);
        return;
    }
    this.#publish();
  }

  #saveEdit(overwrite: ActionId | undefined): void {
    const bindings = bindingsFromPreferences(this.#preferences);
    const candidate = this.#candidate(bindings);
    if (!candidate) return;
    const { edit, check } = candidate;
    if ('problem' in check) {
      if (check.problem === 'empty') edit.error = this.#labels['Enter a key sequence.'];
      return;
    }
    if (check.exact !== overwrite) return;
    const { context: mode, action, previous, tokens } = edit;
    const sequence = serializeBindingTokens(tokens);
    if (sequence === previous) {
      this.#edit = null;
      return;
    }
    const key: BindingKey = `${mode}:${sequence}`;
    const previousKey = previous === null ? null : `${mode}:${previous}`;
    const next = bindings.entries.filter((entry) => entry.key !== key && entry.key !== previousKey);
    next.push(bindingEntry({ key, mode, sequence, tokens }, action));
    const error = this.#writeBindings(new BindingSnapshot(next, bindings.leader));
    if (this.#edit !== edit) return;
    if (error) edit.error = error;
    else this.#edit = null;
  }

  #updateAction(
    bindings: BindingSnapshot,
    command: Extract<KeybindingsPageCommand, { type: 'reset-action' | 'unbind' }>,
  ): void {
    const { context, action } = command;
    const forAction = (entry: BindingEntry) => entry.mode === context && entry.action === action;
    const defaults =
      command.type === 'reset-action'
        ? defaultBindingsForLeader(bindings.leader)
            .entries.filter(forAction)
            .sort((left, right) => left.sequence.localeCompare(right.sequence))
        : [];
    const occupied = new Set<string>();
    const available = defaults.filter(({ key }) => {
      const owner = bindings.bindings[key];
      if (!owner || owner === action) return true;
      occupied.add(ACTION_LABELS[owner][this.#language]);
      return false;
    });
    let next = bindings;
    if (!defaults.length || available.length) {
      const entries = bindings.entries.filter((entry) => !forAction(entry));
      entries.push(...available);
      next = new BindingSnapshot(entries, bindings.leader);
    }
    this.#saveAction(
      next,
      command,
      occupied.size
        ? this.#labels['Could not restore shortcuts used by: {actions}.'].replace('{actions}', () =>
            [...occupied].join(', '),
          )
        : '',
    );
  }

  #saveAction(
    next: BindingSnapshot,
    { context, action }: Pick<BindingEditTarget, 'context' | 'action'>,
    text = '',
  ): void {
    text = this.#writeBindings(next) || text;
    this.#notice = text ? { context, action, text } : null;
    this.#publish();
  }

  #writeBindings(next: BindingSnapshot): string {
    // Preference observers run during the write. Only the final snapshot owns the open row.
    this.#writingBindings = true;
    try {
      saveBindings(this.#preferences, next);
      return '';
    } catch {
      return this.#labels['Could not save bindings.'];
    } finally {
      this.#writingBindings = false;
      if (this.#edit) this.#currentEdit(bindingsFromPreferences(this.#preferences));
    }
  }
  dispose(): void {
    this.#disposed = true;
    this.#edit = null;
    for (const cleanup of this.#cleanups.splice(0)) cleanup();
  }
}
