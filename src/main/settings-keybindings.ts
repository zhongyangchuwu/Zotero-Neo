import type { PreferenceStore } from '../core/preference-store';
import {
  BINDINGS_PREFERENCE_KEY,
  KEY_GUIDE_DELAY_PREFERENCE_KEY,
  KEY_GUIDE_ENABLED_PREFERENCE_KEY,
  KEY_GUIDE_FONT_SIZE_PREFERENCE_KEY,
  KEY_GUIDE_NUMBER_SPECS,
  keyGuideConfig,
  normalizeKeyGuideNumber,
} from '../core/preferences';
import { bindingsFromPreferences } from '../input/binding-preferences';
import { ACTION_LABELS } from '../input/action-labels';
import type { ActionId } from '../core/actions';
import { actionsForBindingMode } from '../input/binding-capabilities';
import { inspectShortcut, type BindingEditTarget } from '../input/binding-editor';
import { DEFAULT_BINDING_SNAPSHOT, bindingEntry, encodeBindingOverrides } from '../input/bindings';
import {
  BINDING_CONTEXTS,
  BindingSnapshot,
  type BindingEntry,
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

type ShortcutEdit = BindingEditTarget & { readonly tokens: readonly KeyToken[] };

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
  #editError = '';
  #notice: KeybindingsPageModel['notice'] = null;
  #guideError = '';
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
        if (this.#edit && !currentTarget(bindingsFromPreferences(preferences), this.#edit))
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
      contexts: BINDING_CONTEXTS.map((value) => ({ value, label: contextLabel(value, language) })),
      groups: ACTION_GROUPS.map((value) => ({ value, label: groupLabel(value, language) })),
      catalog: shortcutCatalog(bindings, language),
      native: nativeShortcutCatalog(language),
      unavailable: bindings.entries.flatMap(({ mode, sequence, action }) =>
        actionsForBindingMode(mode).includes(action)
          ? []
          : [{ context: mode, previous: sequence, action }],
      ),
      edit: this.#editModel(bindings),
      notice: this.#notice,
      guide: { ...guide, error: this.#guideError },
    };
  }

  #editModel(bindings: BindingSnapshot): KeybindingsPageModel['edit'] {
    const edit = this.#edit;
    if (!edit) return null;
    const check = inspectShortcut(bindings, edit, edit.tokens);
    let error = this.#editError;
    let warning = '';
    let exact: ActionId | undefined;
    if ('problem' in check) {
      if (check.problem === 'native')
        error = this.#labels['Native key is reserved by Zotero or text editing.'];
    } else {
      const owner = check.exact;
      exact = owner;
      if (owner) {
        const conflict = this.#labels['Conflicts with “{action}”.'].replace(
          '{action}',
          () => ACTION_LABELS[owner][this.#language],
        );
        error = error ? `${conflict} ${error}` : conflict;
      }
      if (check.prefixes.length)
        warning = this.#labels['Shares a shortcut prefix with: {shortcuts}.'].replace(
          '{shortcuts}',
          () =>
            check.prefixes
              .map(
                ({ action, sequence }) => `${ACTION_LABELS[action][this.#language]} (${sequence})`,
              )
              .join(', '),
        );
    }
    return {
      ...edit,
      error,
      warning,
      exact,
      canSave: !('problem' in check) && !exact,
    };
  }
  dispatch(command: KeybindingsPageCommand): void {
    if (this.#disposed || !command || typeof command !== 'object') return;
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
        this.#guideError = settingsText(this.#language, 'Could not update Prefix Guide settings.');
      }
      this.#publish();
      return;
    }
    const edit = this.#edit;
    switch (command.type) {
      case 'record': {
        const bindings = bindingsFromPreferences(this.#preferences);
        if (
          !actionsForBindingMode(command.context).includes(command.action) ||
          !currentTarget(bindings, command)
        )
          return;
        const { context, action, previous } = command;
        this.#edit = { context, action, previous, tokens: EMPTY_TOKENS };
        this.#notice = null;
        break;
      }
      case 'record-key':
        if (!edit) return;
        this.#edit = { ...edit, tokens: Object.freeze([...edit.tokens, command.token]) };
        break;
      case 'pop-key':
        if (!edit?.tokens.length) return;
        this.#edit = { ...edit, tokens: Object.freeze(edit.tokens.slice(0, -1)) };
        break;
      case 'clear-keys':
        if (!edit?.tokens.length) return;
        this.#edit = { ...edit, tokens: EMPTY_TOKENS };
        break;
      case 'cancel-edit':
        if (!edit) return;
        this.#edit = null;
        break;
      case 'save-edit': {
        if (!edit) return;
        const bindings = bindingsFromPreferences(this.#preferences);
        if (!currentTarget(bindings, edit)) return;
        this.#saveEdit(bindings, edit, command.overwrite);
        this.#publish();
        return;
      }
      case 'delete-row': {
        const bindings = bindingsFromPreferences(this.#preferences);
        if (!currentTarget(bindings, command)) return;
        const key = `${command.context}:${command.previous}`;
        const next = new BindingSnapshot(bindings.entries.filter((entry) => entry.key !== key));
        this.#saveAction(next, command);
        return;
      }
      case 'unbind':
      case 'reset-action':
        if (!actionsForBindingMode(command.context).includes(command.action)) return;
        this.#updateAction(bindingsFromPreferences(this.#preferences), command);
        return;
    }
    this.#editError = '';
    this.#publish();
  }

  #saveEdit(bindings: BindingSnapshot, edit: ShortcutEdit, overwrite: ActionId | undefined): void {
    const check = inspectShortcut(bindings, edit, edit.tokens);
    if ('problem' in check) {
      if (check.problem === 'empty') this.#editError = this.#labels['Enter a key sequence.'];
      return;
    }
    if (check.exact !== overwrite) return;
    this.#edit = null;
    this.#editError = '';
    const sequence = serializeBindingTokens(edit.tokens);
    if (sequence === edit.previous) return;
    const { context: mode, action } = edit;
    const key = `${mode}:${sequence}` as const;
    const previous = edit.previous === null ? null : `${mode}:${edit.previous}`;
    const next = bindings.entries.filter((entry) => entry.key !== key && entry.key !== previous);
    next.push(bindingEntry({ key, mode, sequence, tokens: edit.tokens }, action));
    try {
      this.#preferences.set(
        BINDINGS_PREFERENCE_KEY,
        encodeBindingOverrides(new BindingSnapshot(next)),
      );
    } catch {
      this.#edit = edit;
      this.#editError = this.#labels['Could not save bindings.'];
    }
  }

  #updateAction(
    bindings: BindingSnapshot,
    command: Extract<KeybindingsPageCommand, { type: 'reset-action' | 'unbind' }>,
  ): void {
    const { context, action } = command;
    const forAction = (entry: BindingEntry) => entry.mode === context && entry.action === action;
    const defaults =
      command.type === 'reset-action'
        ? DEFAULT_BINDING_SNAPSHOT.entries
            .filter(forAction)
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
      next = new BindingSnapshot(entries);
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
    try {
      this.#preferences.set(BINDINGS_PREFERENCE_KEY, encodeBindingOverrides(next));
    } catch {
      text = this.#labels['Could not save bindings.'];
    }
    this.#notice = text ? { context, action, text } : null;
    this.#publish();
  }
  dispose(): void {
    this.#disposed = true;
    this.#edit = null;
    for (const cleanup of this.#cleanups.splice(0)) cleanup();
  }
}
