import { CleanupScope } from '../core/cleanup';
import type { PreferenceStore } from '../core/preference-store';
import { normalizeNumberPreference } from '../core/preferences';
import type {
  SettingsFormCommand,
  SettingsFormField,
  SettingsFormGroup,
  SettingsFormModel,
} from './settings-form-model';

type ValueField = Exclude<SettingsFormField, { kind: 'action' }>;
type Setting<C> =
  | (Extract<SettingsFormField, { kind: 'action' }> & { readonly run: () => string | undefined })
  | ({
      readonly key: string;
      readonly observe?: false;
      readonly visible?: (context: C) => boolean;
      readonly note?: (context: C) => string | undefined;
    } & {
      [K in ValueField['kind']]: Omit<Extract<ValueField, { kind: K }>, 'value' | 'note'> & {
        readonly read: (context: C) => Extract<ValueField, { kind: K }>['value'];
      } & (K extends 'number'
          ? { readonly defaultValue: number }
          : { readonly defaultValue?: never });
    }[ValueField['kind']]);

type FormDefinition<C> = Omit<SettingsFormModel, 'groups' | 'status' | 'notice'> & {
  readonly groups: readonly (Omit<SettingsFormGroup, 'fields'> & {
    readonly fields: readonly Setting<C>[];
  })[];
  readonly notice?: (context: C) => string | undefined;
};

function project<C>(field: Setting<C>, context: C): SettingsFormField | undefined {
  if (field.kind === 'action') {
    const { run: _run, ...control } = field;
    return control;
  }
  if (field.visible && !field.visible(context)) return;
  const {
    key: _key,
    observe: _observe,
    visible: _visible,
    note,
    read,
    defaultValue: _defaultValue,
    ...control
  } = field;
  return { ...control, value: read(context), note: note?.(context) } as ValueField;
}

function apply<C>(
  field: Setting<C>,
  store: PreferenceStore,
  command: SettingsFormCommand,
): boolean | string {
  if (field.kind === 'action') return command.type === 'action' && (field.run() ?? true);
  if (command.type !== 'value') return false;
  let value = command.value;
  switch (field.kind) {
    case 'boolean':
      if (typeof value !== 'boolean') return false;
      break;
    case 'choice':
      if (!field.options.some((option) => option.value === value)) return false;
      break;
    case 'text':
    case 'number':
      if (typeof value !== 'string') return false;
      if (field.kind === 'number')
        value = normalizeNumberPreference(field, Number.parseInt(value, 10));
      break;
  }
  store.set(field.key, value);
  return true;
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
          if (field.kind !== 'action' && field.observe !== false)
            this.#scope.add(store.observe(field.key, preferenceChanged));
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
          const model = project(field, context);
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
        // A preference observer may remove the control before its last blur arrives.
        if (field.kind !== 'action' && field.visible && !field.visible(this.read())) return;
        if (this.#scope.disposed) return;
        result = apply(field, this.store, command);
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
