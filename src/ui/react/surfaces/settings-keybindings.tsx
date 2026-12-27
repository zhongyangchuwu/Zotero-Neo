import { React } from '../runtime';
import type { ChangeEvent, KeyboardEvent } from 'react';
import { KEY_GUIDE_NUMBER_SPECS } from '../../../core/preferences';
import { compositionOwnsKey } from '../../../input/composition';
import { serializeBindingToken } from '../../../input/key-sequence';
import { recordableKey } from '../../../input/keys';
import type { ShortcutCatalogEntry } from '../../../input/shortcut-catalog';
import {
  SETTINGS_RECORD_NEXT as RECORD_NEXT,
  SETTINGS_RECORDER_SCOPE,
  type KeybindingsPageCommand,
  type KeybindingsPageModel,
} from '../../../main/settings-keybindings-model';

interface KeybindingsPageProps {
  readonly model: KeybindingsPageModel;
  readonly dispatch: (command: KeybindingsPageCommand) => void;
}

type ShortcutEdit = NonNullable<KeybindingsPageModel['edit']>;

function ShortcutRecorder({
  edit,
  text,
  dispatch,
}: {
  readonly edit: ShortcutEdit;
  readonly text: (key: string) => string;
  readonly dispatch: KeybindingsPageProps['dispatch'];
}) {
  const target = React.useRef<HTMLDivElement>(null);
  const recordButton = React.useRef<HTMLButtonElement>(null);
  const composing = React.useRef(false);
  const [armed, setArmed] = React.useState(false);
  const hintId = React.useId();

  React.useLayoutEffect(() => {
    const node = target.current!;
    node.focus();
    return () => node.removeAttribute(RECORD_NEXT);
  }, []);

  const disarm = (node: HTMLDivElement) => {
    node.removeAttribute(RECORD_NEXT);
    setArmed(false);
  };
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const raw = event.nativeEvent;
    if (compositionOwnsKey(raw, composing.current) || raw.getModifierState('AltGraph')) return;
    const { key, ctrlKey, altKey, metaKey, shiftKey, repeat } = event;
    const plain = !ctrlKey && !altKey && !metaKey && !shiftKey;
    const node = target.current!;

    const recording = event.target === node && node.hasAttribute(RECORD_NEXT);

    // Leave native activation alone except repeats: a captured Enter or Space
    // can still be held when focus returns to the record button.
    if (event.target === recordButton.current && repeat && (key === 'Enter' || key === ' ')) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    let command: KeybindingsPageCommand | undefined;
    if (!recording) {
      if (key === 'Escape' && plain) command = { type: 'cancel-edit' };
      else if (event.target !== node || (key === 'Tab' && !ctrlKey && !altKey && !metaKey)) return;
      else if (key === 'Enter' && plain) command = { type: 'save-edit' };
      else if (key === 'Backspace' && plain) command = { type: 'pop-key' };
    }
    if (!command) {
      const token = recordableKey(raw);
      if (!token) return;
      command = { type: 'record-key', token };
    }
    event.preventDefault();
    event.stopPropagation();
    if (repeat && command.type !== 'pop-key') return;
    if (recording) disarm(node);
    dispatch(command);
    if (recording) recordButton.current?.focus();
  };

  const overwrite = edit.exact;
  return (
    <div
      className="kb-recorder"
      data-neo-ui-key-scope={SETTINGS_RECORDER_SCOPE}
      onKeyDown={keyDown}
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
      }}
    >
      <p id={hintId} aria-live="polite">
        {text(
          armed
            ? 'Press one key to record it.'
            : 'Type the shortcut. Backspace removes a key; Enter saves; Esc cancels.',
        )}
      </p>
      <div
        ref={target}
        className="kb-recorder-target"
        tabIndex={0}
        role="group"
        aria-label={text('Record keys')}
        aria-describedby={hintId}
        onBlur={(event) => {
          composing.current = false;
          if (event.currentTarget.hasAttribute(RECORD_NEXT)) disarm(event.currentTarget);
        }}
      >
        {edit.tokens.length
          ? edit.tokens.map((token, index) => <kbd key={index}>{serializeBindingToken(token)}</kbd>)
          : '—'}
      </div>
      <div role="status">
        {edit.error && <p className="kb-error">{edit.error}</p>}
        {edit.warning && <p className="kb-warning">{edit.warning}</p>}
      </div>
      <div className="kb-row">
        <button
          ref={recordButton}
          type="button"
          onClick={() => {
            const node = target.current!;
            // The modal's native capture listener reads this before React handles keydown.
            node.setAttribute(RECORD_NEXT, '');
            setArmed(true);
            node.focus();
          }}
        >
          {text('Record next key')}
        </button>
        <button type="button" onClick={() => dispatch({ type: 'pop-key' })}>
          {text('Remove last key')}
        </button>
        <button type="button" onClick={() => dispatch({ type: 'clear-keys' })}>
          {text('Clear shortcut draft')}
        </button>
        <button
          type="button"
          disabled={!overwrite && !edit.canSave}
          onClick={() =>
            dispatch(overwrite ? { type: 'save-edit', overwrite } : { type: 'save-edit' })
          }
        >
          {text(overwrite ? 'Overwrite existing shortcut' : 'Save shortcut')}
        </button>
        <button type="button" onClick={() => dispatch({ type: 'cancel-edit' })}>
          {text('Cancel')}
        </button>
      </div>
    </div>
  );
}

export function KeybindingsPage({ model, dispatch }: KeybindingsPageProps) {
  const [query, setQuery] = React.useState('');
  const [context, setContext] = React.useState('all');
  const [group, setGroup] = React.useState('all');
  const [availability, setAvailability] = React.useState('all');
  const searchInput = React.useRef<HTMLInputElement>(null);
  const returnFocus = React.useRef<{ trigger: HTMLElement; summary: HTMLElement | null } | null>(
    null,
  );
  React.useLayoutEffect(() => {
    if (model.edit || !returnFocus.current) return;
    const { trigger, summary } = returnFocus.current;
    returnFocus.current = null;
    const doc = searchInput.current?.ownerDocument;
    const active = doc?.activeElement;
    if (active && active !== doc?.body && active !== doc?.documentElement) return;
    if (trigger.isConnected) trigger.focus();
    else if (summary?.isConnected) summary.focus();
    else searchInput.current?.focus();
  }, [model.edit]);
  const text = (key: string) => model.labels[key] ?? key;
  const contextName = (value: string) =>
    model.contexts.find((item) => item.value === value)?.label ?? value;
  const groupName = (value: string) =>
    model.groups.find((item) => item.value === value)?.label ?? value;
  const onFilterChange =
    (update: (value: string) => void) =>
    ({ currentTarget }: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
      if (model.edit) dispatch({ type: 'cancel-edit' });
      update(currentTarget.value);
    };
  const needle = query.trim().toLowerCase();
  const contains = (value: string) => value.toLowerCase().includes(needle);
  const grouped = new Map<ShortcutCatalogEntry['group'], ShortcutCatalogEntry[]>();
  let resultCount = 0;
  for (const entry of model.catalog) {
    if (context !== 'all' && entry.context !== context) continue;
    if (group !== 'all' && entry.group !== group) continue;
    if (availability !== 'all' && (availability === 'bound') !== !!entry.keys.length) continue;
    if (
      needle &&
      ![
        entry.label,
        entry.action,
        entry.group,
        groupName(entry.group),
        entry.context,
        contextName(entry.context),
        ...entry.keys,
        ...entry.defaultKeys,
      ].some(contains) &&
      !entry.searchAliases?.some(contains)
    )
      continue;
    const entries = grouped.get(entry.group);
    if (entries) entries.push(entry);
    else grouped.set(entry.group, [entry]);
    resultCount++;
  }
  const native =
    group === 'all'
      ? model.native.filter(
          (entry) =>
            (context === 'all' || entry.context === context) &&
            (!needle ||
              [entry.key, entry.label, entry.context, contextName(entry.context)].some(contains)),
        )
      : [];
  resultCount += native.length;
  const renderEntry = (entry: ShortcutCatalogEntry) => {
    const { context, action } = entry;
    const caption = contextName(context);
    const edit =
      model.edit?.context === context && model.edit.action === action ? model.edit : null;
    const notice =
      model.notice?.context === context && model.notice.action === action ? model.notice : null;
    const recorder = edit && <ShortcutRecorder edit={edit} text={text} dispatch={dispatch} />;
    const startEdit = (trigger: HTMLElement, previous: string | null) => {
      returnFocus.current = {
        trigger,
        summary: trigger.closest('.kb-action')?.querySelector('summary') ?? null,
      };
      dispatch({ type: 'record', context, action, previous });
    };
    return (
      <details
        key={`${entry.context}:${entry.action}`}
        open={needle ? true : undefined}
        className="kb-action"
      >
        <summary>
          <strong>{entry.label}</strong> <code>{entry.action}</code> <span>{caption}</span>
        </summary>
        <section className="kb-detail">
          <h5>{caption}</h5>
          {!entry.keys.length && <p>{text('No shortcut is assigned in this context.')}</p>}
          <p>
            <strong>{text('Default shortcuts')}: </strong>
            {entry.defaultKeys.length
              ? entry.defaultKeys.map((key, index) => (
                  <React.Fragment key={key}>
                    {index ? ', ' : ''}
                    <kbd>{key}</kbd>
                  </React.Fragment>
                ))
              : text('Unbound')}
          </p>
          <p>
            {text('Origin')}:{' '}
            {text(
              entry.source === 'default'
                ? 'Default'
                : entry.source === 'custom'
                  ? 'Custom'
                  : 'Unbound',
            )}
          </p>
          {!!entry.keys.length && (
            <p>
              <strong>{text('Current shortcuts')}</strong>
            </p>
          )}
          {entry.keys.map((key) => (
            <div key={key}>
              <div className="kb-row">
                <button
                  type="button"
                  aria-label={`${text('Record keys')}: ${entry.label} (${caption}) ${key}`}
                  onClick={(event) => startEdit(event.currentTarget, key)}
                >
                  <kbd>{key}</kbd>
                </button>
                <button
                  type="button"
                  onClick={() => dispatch({ type: 'delete-row', context, action, previous: key })}
                >
                  {text('Delete binding')}
                </button>
              </div>
              {edit?.previous === key && recorder}
            </div>
          ))}
          <div className="kb-row">
            <button type="button" onClick={(event) => startEdit(event.currentTarget, null)}>
              {text('Add shortcut')}
            </button>
            <button type="button" onClick={() => dispatch({ type: 'unbind', context, action })}>
              {text('Unbind this action')}
            </button>
            <button
              type="button"
              onClick={() => dispatch({ type: 'reset-action', context, action })}
            >
              {text('Reset this action')}
            </button>
          </div>
          {edit?.previous === null && recorder}
          {notice && (
            <p role="status" className="kb-error">
              {notice.text}
            </p>
          )}
        </section>
      </details>
    );
  };
  return (
    <div className="neo-settings-keybindings">
      <h3>{text('Shortcut browser')}</h3>
      <label className="kb-guide-number">
        {text('Leader key')}{' '}
        <input
          key={model.leader.value}
          type="text"
          defaultValue={model.leader.value}
          title={text('Sets the prefix for default command shortcuts, such as <Space> or ;.')}
          onBlur={(event) => {
            const input = event.currentTarget;
            const value = input.value;
            input.value = model.leader.value;
            if (value !== model.leader.value) dispatch({ type: 'leader', value });
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !compositionOwnsKey(event.nativeEvent, false)) {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      </label>
      {model.leader.error && (
        <p role="status" className="kb-error">
          {model.leader.error}
        </p>
      )}
      <div className="kb-toolbar">
        <input
          ref={searchInput}
          type="search"
          aria-label={text('Search shortcuts')}
          placeholder={text('Search actions, IDs, keys, and contexts')}
          value={query}
          onChange={onFilterChange(setQuery)}
        />
        <select
          aria-label={text('All contexts')}
          value={context}
          onChange={onFilterChange(setContext)}
        >
          <option value="all">{text('All contexts')}</option>
          {model.contexts.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
        <select aria-label={text('All groups')} value={group} onChange={onFilterChange(setGroup)}>
          <option value="all">{text('All groups')}</option>
          {model.groups.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
        <select
          aria-label={text('Show bound and unbound')}
          value={availability}
          onChange={onFilterChange(setAvailability)}
        >
          <option value="all">{text('Show bound and unbound')}</option>
          <option value="bound">{text('Bound actions')}</option>
          <option value="unbound">{text('Unbound actions')}</option>
        </select>
      </div>
      <p role="status">
        {text('Search results')}: {resultCount}
      </p>
      <div className="kb-scroll" tabIndex={0} role="region" aria-label={text('Search results')}>
        {model.groups.map((item) => {
          const entries = grouped.get(item.value);
          if (!entries) return null;
          entries.sort(
            (a, b) =>
              a.label.localeCompare(b.label) ||
              a.action.localeCompare(b.action) ||
              contextName(a.context).localeCompare(contextName(b.context)),
          );
          return (
            <section key={item.value}>
              <h4>{item.label}</h4>
              {entries.map(renderEntry)}
            </section>
          );
        })}
        {!resultCount && <p>{text('No matching actions.')}</p>}
        {!!model.unavailable.length && (
          <section className="kb-invalid">
            <h4>{text('Unavailable shortcuts')}</h4>
            {model.unavailable.map((row) => (
              <div className="kb-row" key={`${row.context}:${row.previous}`}>
                <code>{row.previous}</code> — {contextName(row.context)}: {row.action}
                <button type="button" onClick={() => dispatch({ type: 'delete-row', ...row })}>
                  {text('Delete binding')}
                </button>
                {model.notice?.context === row.context && model.notice.action === row.action && (
                  <p role="status" className="kb-error">
                    {model.notice.text}
                  </p>
                )}
              </div>
            ))}
          </section>
        )}
        {!!native.length && (
          <details open={needle || context !== 'all' ? true : undefined}>
            <summary>
              {text('Native shortcuts')} —{' '}
              {text('Read-only; Zotero or the operating system owns these keys.')}
            </summary>
            <ul>
              {native.map((entry, index) => (
                <li key={`${entry.context}:${entry.key}:${index}`}>
                  <kbd>{entry.key}</kbd> — {contextName(entry.context)}: {entry.label}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
      <details className="kb-guide">
        <summary>{text('Prefix Guide')}</summary>
        <p>{text('Show valid continuations while a multi-key command prefix is pending.')}</p>
        <label>
          <input
            type="checkbox"
            checked={model.guide.enabled}
            onChange={(event) =>
              dispatch({ type: 'guide-enabled', value: event.currentTarget.checked })
            }
          />{' '}
          {text('Show Prefix Guide')}
        </label>
        {(['delayMs', 'fontSizePx'] as const).map((setting) => (
          <label className="kb-guide-number" key={setting}>
            {text(setting === 'delayMs' ? 'Display delay (ms)' : 'Font size (px)')}{' '}
            <input
              key={`${setting}:${model.guide[setting]}`}
              type="number"
              min={KEY_GUIDE_NUMBER_SPECS[setting].minimum}
              max={KEY_GUIDE_NUMBER_SPECS[setting].maximum}
              defaultValue={model.guide[setting]}
              step={setting === 'delayMs' ? 25 : 1}
              onBlur={(event) => {
                const input = event.currentTarget;
                const value = input.valueAsNumber;
                input.value = String(model.guide[setting]);
                if (Number.isFinite(value)) dispatch({ type: 'guide-number', setting, value });
              }}
            />
          </label>
        ))}
        <p role="status" className="kb-error">
          {model.guide.error}
        </p>
      </details>
    </div>
  );
}

export const KEYBINDINGS_REACT_CSS = `
.neo-settings-keybindings { overflow:auto; padding:16px 20px; }
.neo-settings-keybindings h2 { margin:0 0 .55em; font-size:1.55em; }
.neo-settings-keybindings .kb-toolbar, .neo-settings-keybindings .kb-row { display:flex; align-items:center; flex-wrap:wrap; gap:.55em; }
.neo-settings-keybindings .kb-toolbar input { width:min(32em, 100%); }
.neo-settings-keybindings .kb-scroll { max-height:55vh; overflow:auto; scrollbar-gutter:stable; }
.neo-settings-keybindings .kb-action, .neo-settings-keybindings .kb-invalid, .neo-settings-keybindings .kb-recorder { margin:.25em 0; padding:.45em .6em; border:1px solid var(--zotero-neo-border); border-radius:var(--neo-radius-small); }
.neo-settings-keybindings summary { cursor:pointer; }
.neo-settings-keybindings .kb-action summary > * { margin-inline-end:.55em; }
.neo-settings-keybindings .kb-detail { padding:.55em 0; border-top:1px solid var(--zotero-neo-border); }
.neo-settings-keybindings .kb-detail h5, .neo-settings-keybindings .kb-detail p { margin:.2em 0; }
.neo-settings-keybindings .kb-row { margin:.35em 0; }
.neo-settings-keybindings .kb-recorder-target { box-sizing:border-box; display:flex; align-items:center; flex-wrap:wrap; gap:.35em; min-height:2.3em; width:100%; padding:.35em .55em; border:1px solid var(--zotero-neo-border); }
.neo-settings-keybindings .kb-error { color:var(--zotero-neo-error); }
.neo-settings-keybindings .kb-warning { color:var(--zotero-neo-warning); }
.neo-settings-keybindings .kb-guide { margin:1em 0 1.5em; }
.neo-settings-keybindings .kb-guide-number { display:block; margin:.5em 0; }
`;
