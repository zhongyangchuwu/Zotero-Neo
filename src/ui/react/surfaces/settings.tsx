import { React } from '../runtime';
import { createReactView } from '../view';
import { Button, Field, Kbd, Status } from '../components';
import { compositionOwnsKey } from '../../../input/composition';
import type { ReactView } from '../../../platform/native-ui-contracts';
import type {
  SettingsFormCommand,
  SettingsFormField,
  SettingsFormGroup,
  SettingsFormModel,
} from '../../../main/settings-form-model';
import type { SettingsReactCommand, SettingsReactModel } from '../../../main/settings-react-model';
import { AppearancePage, APPEARANCE_REACT_CSS } from './settings-appearance';
import { KeybindingsPage, KEYBINDINGS_REACT_CSS } from './settings-keybindings';

type Dispatch = (command: SettingsFormCommand) => void;

function EditableField({
  field,
  write,
}: {
  field: Extract<SettingsFormField, { kind: 'text' | 'number' }>;
  write: (value: string) => void;
}) {
  const [draft, setDraft] = React.useState<string | null>(null);
  const value = String(field.value);
  const number = field.kind === 'number' ? field : undefined;
  React.useEffect(() => {
    if (!number) setDraft(null);
  }, [field.kind, value]);
  const commit = (next: string) => {
    if (!number || next !== value) write(next);
    setDraft(null);
  };
  return (
    <input
      type={field.kind}
      aria-label={field.label}
      min={number?.minimum}
      max={number?.maximum}
      step={number?.step}
      value={draft ?? value}
      onFocus={(event) => {
        if (number) setDraft(event.currentTarget.value);
      }}
      onChange={(event) => setDraft(event.currentTarget.value)}
      onBlur={(event) => commit(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || compositionOwnsKey(event.nativeEvent, false)) return;
        if (number) event.currentTarget.blur();
        else {
          event.preventDefault();
          commit(event.currentTarget.value);
        }
      }}
    />
  );
}

function FormControl({
  field,
  dispatch,
  buttons,
}: {
  field: SettingsFormField;
  dispatch: Dispatch;
  buttons: boolean;
}) {
  const write = (value: boolean | string) => dispatch({ type: 'value', id: field.id, value });
  switch (field.kind) {
    case 'boolean':
      return (
        <input
          type="checkbox"
          aria-label={buttons ? undefined : field.label}
          checked={field.value}
          onChange={(event) => write(event.currentTarget.checked)}
        />
      );
    case 'choice':
      return buttons ? (
        <div className="neo-reader-actions">
          {field.options.map(({ value, label }) => (
            <button
              type="button"
              key={value}
              aria-pressed={field.value === value}
              onClick={() => write(value)}
            >
              {label}
            </button>
          ))}
        </div>
      ) : (
        <select
          aria-label={field.label}
          value={field.value}
          onChange={(event) => write(event.currentTarget.value)}
        >
          {field.options.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      );
    case 'action':
      return (
        <Button onClick={() => dispatch({ type: 'action', id: field.id })}>{field.label}</Button>
      );
    default:
      return <EditableField field={field} write={write} />;
  }
}

function FormGroup({
  group,
  dispatch,
  reader,
}: {
  group: SettingsFormGroup;
  dispatch: Dispatch;
  reader: SettingsFormModel['reader'];
}) {
  const fields = group.fields.map((field) => {
    const control = <FormControl field={field} dispatch={dispatch} buttons={!!reader} />;
    if (reader) {
      const Row = field.kind === 'choice' ? 'div' : 'label';
      return (
        <Row key={field.id} className="neo-reader-row">
          <span>
            {field.label}
            {field.description && <small>{field.description}</small>}
          </span>
          {field.kind === 'boolean' ? (
            <span>
              {control} {field.value ? reader.on : reader.off}
            </span>
          ) : (
            control
          )}
        </Row>
      );
    }
    return field.kind === 'action' ? (
      <div key={field.id} className="neo-settings-action">
        {control}
        {field.description && <p className="neo-muted">{field.description}</p>}
      </div>
    ) : (
      <Field key={field.id} label={field.label} description={field.description}>
        <div className="neo-settings-field-body">
          {control}
          {field.note && <span className="neo-muted">{field.note}</span>}
        </div>
      </Field>
    );
  });
  return (
    <section className={reader ? 'neo-reader-group' : 'neo-settings-group'}>
      <h3>{group.title}</h3>
      {group.description && <p className={reader ? undefined : 'neo-muted'}>{group.description}</p>}
      {reader ? fields : <div className="neo-settings-fields">{fields}</div>}
    </section>
  );
}

function SettingsForm({ model, dispatch }: { model: SettingsFormModel; dispatch: Dispatch }) {
  return (
    <div className={model.reader ? 'neo-settings-reader' : 'neo-settings-form'}>
      {model.notice && <Status>{model.notice}</Status>}
      {model.description && <p className="neo-muted">{model.description}</p>}
      {model.groups.map((group) => (
        <FormGroup key={group.id} group={group} dispatch={dispatch} reader={model.reader} />
      ))}
      {model.reader ? (
        <p role="status" aria-live="polite" className="neo-reader-error">
          {model.status?.text}
        </p>
      ) : (
        model.status?.text && <Status error={model.status.error}>{model.status.text}</Status>
      )}
    </div>
  );
}

export const SETTINGS_REACT_CSS = `
.neo-ui.neo-settings { display:grid; grid-template-columns:190px minmax(0,1fr); height:100%; min-height:0; background:var(--zotero-neo-surface); }
.neo-settings-navigation { display:flex; flex-direction:column; gap:4px; padding:20px 12px; border-right:1px solid var(--zotero-neo-border); background:var(--zotero-neo-elevated); min-width:0; overflow:auto; }
.neo-settings-brand { padding:0 10px 17px; font-weight:700; font-size:1.1em; }
.neo-settings-navigation button { display:block; width:100%; text-align:start; border:1px solid transparent; background:transparent; padding:8px 10px; min-height:34px; }
.neo-settings-navigation button[aria-current=page] { color:var(--zotero-neo-selected-text); background:var(--zotero-neo-selected); border-color:var(--zotero-neo-border); font-weight:600; }
.neo-settings-main { display:flex; flex-direction:column; min-height:0; min-width:0; }
.neo-settings-header { display:flex; align-items:center; justify-content:space-between; gap:16px; padding:16px 20px; border-bottom:1px solid var(--zotero-neo-border); }
.neo-settings-header h1 { margin:0; outline:none; }
.neo-settings-header-title { min-width:0; }
.neo-settings-header-title small { display:block; color:var(--zotero-neo-muted); }
.neo-settings-header-actions { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:8px; }
.neo-settings-header button { display:flex; gap:9px; align-items:center; }
.neo-settings-header button[aria-disabled=true] { opacity:.55; cursor:default; }
.neo-settings-page { flex:1; min-height:0; min-width:0; overflow:auto; overscroll-behavior:contain; padding:20px; }
.neo-settings-group { margin-bottom:20px; }
.neo-settings-group > h3 { margin-bottom:5px; }
.neo-settings-fields { border:1px solid var(--zotero-neo-border); border-radius:var(--neo-radius-small); overflow:hidden; }
.neo-settings-field-body { display:flex; flex-direction:column; gap:5px; min-width:0; max-width:420px; }
.neo-settings-field-body input:not([type=checkbox]), .neo-settings-field-body select { width:100%; }
.neo-settings-action { padding:11px 14px; border-bottom:1px solid var(--zotero-neo-border); }
.neo-settings-action:last-child { border-bottom:0; }
.neo-settings-action p { margin:5px 0 0; }
@media(max-width:760px) { .neo-ui.neo-settings { grid-template-columns:145px minmax(0,1fr); } .neo-settings-page { padding:14px; } .neo-settings .neo-field { align-items:flex-start; flex-direction:column; gap:8px; } .neo-settings-field-body { width:100%; } }
${APPEARANCE_REACT_CSS}
${KEYBINDINGS_REACT_CSS}
.neo-settings-reader { padding: 16px 20px; overflow: auto; }
.neo-settings-reader .neo-reader-group { margin: 0 0 1.2em; }
.neo-settings-reader h3 { margin: 0 0 .4em; }
.neo-settings-reader p { margin: .3em 0 .6em; }
.neo-settings-reader .neo-reader-row { display: flex; align-items: center; justify-content: space-between; gap: 1em; margin: .5em 0; }
.neo-settings-reader .neo-reader-row small { display: block; color: var(--zotero-neo-muted); }
.neo-settings-reader .neo-reader-actions { display: flex; flex-wrap: wrap; gap: .4em; }
.neo-settings-reader .neo-reader-error { color: var(--zotero-neo-error); }
`;

export function mountSettingsReactView(
  root: HTMLElement,
  initialModel: SettingsReactModel,
  dispatch: (command: SettingsReactCommand) => void,
): ReactView<SettingsReactModel> {
  return createReactView(
    root,
    (model) => {
      const generation = model.generation;
      const page = model.page;
      const heading =
        page.kind === 'form'
          ? page.model.title
          : model.sections.find((section) => section.id === model.section)?.label;
      return (
        <div className="neo-ui neo-settings">
          <nav className="neo-settings-navigation" aria-label={model.navigationLabel}>
            <div className="neo-settings-brand">Neo</div>
            {model.sections.map((section) => (
              <button
                key={section.id}
                type="button"
                aria-current={section.id === model.section ? 'page' : undefined}
                onClick={() => dispatch({ type: 'section', section: section.id, generation })}
              >
                {section.label}
              </button>
            ))}
          </nav>
          <div className="neo-settings-main">
            <header className="neo-settings-header">
              <div className="neo-settings-header-title">
                <small>{model.title}</small>
                <h1 data-neo-ui-part="heading" tabIndex={-1}>
                  {heading}
                </h1>
                <div className="neo-muted" role="status">
                  {model.transfer.status}
                </div>
              </div>
              <div className="neo-settings-header-actions">
                <Button onClick={() => dispatch({ type: 'help', generation })}>
                  {model.helpLabel}
                </Button>
                <Button
                  data-neo-ui-part="export-json"
                  aria-disabled={model.transfer.busy}
                  onClick={() => dispatch({ type: 'export-json', generation })}
                >
                  {model.transfer.exportLabel}
                </Button>
                <Button
                  aria-disabled={model.transfer.busy}
                  onClick={() => dispatch({ type: 'import-json', generation })}
                >
                  {model.transfer.importLabel}
                </Button>
                <Button
                  data-neo-ui-part="close"
                  aria-label={model.closeLabel}
                  onClick={() => dispatch({ type: 'close', generation })}
                >
                  {model.closeLabel}
                  <Kbd>Esc</Kbd>
                </Button>
              </div>
            </header>
            <main className="neo-settings-page" data-neo-ui-part="page">
              {page.kind === 'appearance' && (
                <AppearancePage
                  model={page.model}
                  dispatch={(command) => dispatch({ type: 'appearance', command, generation })}
                />
              )}
              {page.kind === 'keybindings' && (
                <KeybindingsPage
                  model={page.model}
                  dispatch={(command) => dispatch({ type: 'keybindings', command, generation })}
                />
              )}
              {page.kind === 'form' && (
                <SettingsForm
                  key={model.section}
                  model={page.model}
                  dispatch={(command) => dispatch({ type: 'form', command, generation })}
                />
              )}
            </main>
          </div>
        </div>
      );
    },
    initialModel,
  );
}
