import { CleanupScope } from '../core/cleanup';
import type { PreferenceStore } from '../core/preference-store';
import type {
  SettingsFormCommand,
  SettingsFormField,
  SettingsFormGroup,
  SettingsFormModel,
} from './settings-form-model';

type ValueField = Exclude<SettingsFormField, { kind: 'action' }>;
type ValueSetting<C> = {
  [K in ValueField['kind']]: Omit<Extract<ValueField, { kind: K }>, 'value' | 'note'> & {
    readonly read: (context: C) => Extract<ValueField, { kind: K }>['value'];
  } & (K extends 'number'
      ? { readonly normalize: (value: number) => number }
      : { readonly normalize?: never });
}[ValueField['kind']];

type Setting<C> = {
  readonly id: string;
  readonly observe?: string;
  readonly project: (context: C) => SettingsFormField | undefined;
  readonly apply: (store: PreferenceStore, command: SettingsFormCommand) => boolean | string;
};

type FormDefinition<C> = Omit<SettingsFormModel, 'groups' | 'status' | 'notice'> & {
  readonly groups: readonly (Omit<SettingsFormGroup, 'fields'> & {
    readonly fields: readonly Setting<C>[];
  })[];
  readonly notice?: (context: C) => string | undefined;
};

/** One definition owns the control, its preference subscription and accepted input. */
export function setting<C>(
  definition: ValueSetting<C> & {
    readonly key: string;
    readonly observe?: false;
    readonly visible?: (context: C) => boolean;
    readonly note?: (context: C) => string | undefined;
  },
): Setting<C> {
  const { key, read, observe, visible, note, normalize: _normalize, ...control } = definition;
  return {
    id: control.id,
    observe: observe === false ? undefined : key,
    project: (context) => {
      if (visible && !visible(context)) return;
      return { ...control, value: read(context), note: note?.(context) } as ValueField;
    },
    apply: (store, command) => {
      if (command.type !== 'value') return false;
      let value = command.value;
      switch (definition.kind) {
        case 'boolean':
          if (typeof value !== 'boolean') return false;
          break;
        case 'choice':
          if (!definition.options.some((option) => option.value === value)) return false;
          break;
        case 'text':
        case 'number':
          if (typeof value !== 'string') return false;
          if (definition.kind === 'number')
            value = definition.normalize(Number.parseInt(value, 10));
          break;
      }
      store.set(key, value);
      return true;
    },
  };
}

export function settingsAction({
  run,
  ...control
}: Extract<SettingsFormField, { kind: 'action' }> & {
  run: () => string | undefined;
}): Setting<unknown> {
  return {
    id: control.id,
    project: () => control,
    apply: (_store, command) => command.type === 'action' && (run() ?? true),
  };
}

/** Owns the subscriptions, write admission and status for one mounted preference form. */
export class SettingsFormPage<C> {
  readonly #scope = new CleanupScope();
  #status: string | undefined;
  #applying = false;

  constructor(
    private readonly store: PreferenceStore,
    private readonly definition: FormDefinition<C>,
    private readonly read: () => C,
    private readonly writeError: string,
    private readonly changed: () => void,
    observeAvailability?: (listener: () => void) => () => void,
  ) {
    const preferenceChanged = () => {
      // The command publishes the saved value and its final status together.
      if (this.#scope.disposed || this.#applying) return;
      // Module save failures remain visible through unrelated availability changes.
      if (!observeAvailability) this.#status = undefined;
      changed();
    };
    try {
      for (const group of definition.groups) {
        for (const field of group.fields) {
          if (field.observe !== undefined)
            this.#scope.add(store.observe(field.observe, preferenceChanged));
        }
      }
      if (observeAvailability) this.#scope.add(observeAvailability(preferenceChanged));
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  model(): SettingsFormModel {
    const context = this.read();
    const { groups, notice, ...heading } = this.definition;
    return {
      ...heading,
      notice: notice?.(context),
      status: this.#status ? { text: this.#status, error: true } : undefined,
      groups: groups.map(({ fields, ...group }) => {
        const projected: SettingsFormField[] = [];
        for (const field of fields) {
          const model = field.project(context);
          if (model) projected.push(model);
        }
        return { ...group, fields: projected };
      }),
    };
  }

  dispatch(command: SettingsFormCommand): void {
    if (this.#scope.disposed || this.#applying || !command || typeof command !== 'object') return;
    for (const { fields } of this.definition.groups) {
      const field = fields.find(({ id }) => id === command.id);
      if (!field) continue;
      let result: boolean | string;
      this.#applying = true;
      try {
        result = field.apply(this.store, command);
      } catch {
        result = this.writeError;
      } finally {
        this.#applying = false;
      }
      if (result === false || this.#scope.disposed) return;
      this.#status = typeof result === 'string' ? result : undefined;
      this.changed();
      return;
    }
  }

  dispose(): void {
    this.#scope.dispose();
  }
}
