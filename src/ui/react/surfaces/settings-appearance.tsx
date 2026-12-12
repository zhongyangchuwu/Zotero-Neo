import { React } from '../runtime';
import { APPEARANCE_PRESETS, type AppearancePreset } from '../../../core/appearance-preferences';
import {
  INTERACTION_MARKER_WIDTHS,
  INTERACTION_PALETTE_COLORS,
  INTERACTION_PALETTE_LABELS,
  INTERACTION_PALETTE_MODES,
  INTERACTION_SEMANTIC_SLOTS,
  INTERACTION_STATUS_STYLES,
  INTERACTION_THEME_NAME_LIMIT,
  isInteractionHex,
} from '../../../main/interaction-appearance';
import { settingsText, type SettingsMessage } from '../../../main/settings-i18n';
import type {
  AppearancePageCommand,
  AppearancePageModel,
} from '../../../main/settings-appearance-model';

const MODE_LABELS = { light: 'Light', dark: 'Dark' } as const;
const PREVIEW_ROLES = ['selection', 'visual'] as const;
const THEME_ACTIONS = ['edit', 'copy', 'delete'] as const;
const PRESET_LABELS: Record<AppearancePreset, SettingsMessage> = {
  classic: 'Classic',
  terminal: 'Terminal',
  modern: 'Modern',
};

function choices<T extends string | number>(
  values: readonly T[],
  current: T,
  select: (value: T) => void,
  label: (value: T) => string,
) {
  return values.map((value) => (
    <button
      type="button"
      key={value}
      aria-pressed={current === value}
      onClick={() => select(value)}
    >
      {label(value)}
    </button>
  ));
}

export function AppearancePage({
  model,
  dispatch,
}: {
  model: AppearancePageModel;
  dispatch: (command: AppearancePageCommand) => void;
}) {
  const t = (message: SettingsMessage) => settingsText(model.language, message);
  const zh = model.language === 'zh-CN';
  const copyLabel = zh ? '复制' : 'Copy';
  const editor = model.editor;
  const { selection, visual } = INTERACTION_SEMANTIC_SLOTS;
  return (
    <div className="neo-settings-appearance">
      {model.view === 'library' ? (
        <>
          <section
            className="appearance-interface"
            aria-labelledby="neo-settings-interface-appearance"
          >
            <h3 id="neo-settings-interface-appearance">{t('Interface appearance')}</h3>
            <label>
              {t('Appearance preset')}
              <select
                value={model.appearancePreset}
                onChange={(event) =>
                  dispatch({ type: 'appearance-preset', value: event.currentTarget.value })
                }
              >
                {APPEARANCE_PRESETS.map((preset) => (
                  <option key={preset} value={preset}>
                    {t(PRESET_LABELS[preset])}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('Custom CSS')}
              <textarea
                rows={6}
                spellCheck={false}
                value={model.appearanceCustomCss}
                onChange={(event) =>
                  dispatch({ type: 'appearance-custom-css', value: event.currentTarget.value })
                }
              />
            </label>
          </section>
          <p className="neo-muted">
            {t('The following presets only change Neo interaction markers and status colors.')}
          </p>
          <section className="appearance-controls">
            <div>
              <span>{t('Marker width (px)')} </span>
              {choices(
                INTERACTION_MARKER_WIDTHS,
                model.markerWidth,
                (value) => dispatch({ type: 'marker-width', value }),
                (width) => `${width}px`,
              )}
            </div>
            <div>
              <span>{t('Status style')} </span>
              {choices(
                INTERACTION_STATUS_STYLES,
                model.statusStyle,
                (value) => dispatch({ type: 'status-style', value }),
                (style) => t(style === 'neutral' ? 'Neutral' : 'Tinted'),
              )}
            </div>
          </section>
          <h3>{t('Interaction colors')}</h3>
          <div className="appearance-grid">
            {model.themes.map((theme) => (
              <div
                key={theme.id}
                className="appearance-card"
                data-theme-id={theme.id}
                aria-current={theme.selected ? 'true' : undefined}
                onClick={(event) => {
                  if (!(event.target as Element).closest('button'))
                    dispatch({ type: 'select', id: theme.id });
                }}
              >
                <button
                  type="button"
                  className="appearance-choice"
                  aria-label={zh ? `选择 ${theme.name}` : `Select ${theme.name}`}
                  onClick={() => dispatch({ type: 'select', id: theme.id })}
                >
                  {theme.name}
                </button>
                <div className="appearance-note">
                  {theme.flavor}
                  {theme.selected ? ` · ${t('Active')}` : ''}
                </div>
                <div className="appearance-swatches">
                  {INTERACTION_PALETTE_COLORS.map((key) => (
                    <span
                      key={key}
                      aria-label={`${t(INTERACTION_PALETTE_LABELS[key])} ${theme.palette[key]}`}
                      style={{ background: theme.palette[key] }}
                    />
                  ))}
                </div>
                <div className="appearance-actions">
                  {THEME_ACTIONS.map((type) =>
                    type === 'copy' || theme.custom ? (
                      <button
                        type="button"
                        key={type}
                        onClick={() => dispatch({ type, id: theme.id })}
                      >
                        {type === 'copy'
                          ? copyLabel
                          : type === 'edit'
                            ? t('Edit')
                            : t(model.confirmedDelete === theme.id ? 'Confirm delete' : 'Delete')}
                      </button>
                    ) : null,
                  )}
                </div>
              </div>
            ))}
            <button
              type="button"
              className="appearance-add"
              onClick={() => dispatch({ type: 'create' })}
            >
              {t('+ Custom')}
            </button>
          </div>
        </>
      ) : (
        editor && (
          <>
            <div className="appearance-toolbar">
              <button type="button" onClick={() => dispatch({ type: 'back' })}>
                {t('Back to themes')}
              </button>
              {editor.isNew && (
                <button
                  type="button"
                  disabled={!editor.canAdd}
                  onClick={() => dispatch({ type: 'add' })}
                >
                  {t('Add')}
                </button>
              )}
              <button type="button" onClick={() => dispatch({ type: 'reset' })}>
                {zh ? '重置调色板' : 'Reset palettes'}
              </button>
            </div>
            <h3>{t('Custom theme')}</h3>
            <label className="appearance-name">
              {t('Theme name')}
              <input
                type="text"
                maxLength={INTERACTION_THEME_NAME_LIMIT}
                value={editor.name}
                aria-label={t('Theme name')}
                aria-invalid={!editor.nameValid}
                onChange={(event) => dispatch({ type: 'name', value: event.currentTarget.value })}
              />
            </label>
            <div className="appearance-modes">
              {choices(
                INTERACTION_PALETTE_MODES,
                editor.mode,
                (value) => dispatch({ type: 'mode', value }),
                (mode) => t(MODE_LABELS[mode]),
              )}
            </div>
            <div className="appearance-fields">
              {INTERACTION_PALETTE_COLORS.map((key) => {
                const label = INTERACTION_PALETTE_LABELS[key];
                const value = editor.hex[editor.mode][key];
                const valid = isInteractionHex(value);
                return (
                  <div className="appearance-row" key={key}>
                    <span>{t(label)}</span>
                    <input
                      type="color"
                      aria-label={zh ? `${t(label)} 颜色选择器` : `${label} color picker`}
                      value={editor.colors[key]}
                      onChange={(event) =>
                        dispatch({ type: 'picker', key, value: event.currentTarget.value })
                      }
                    />
                    <input
                      type="text"
                      aria-label={zh ? `${t(label)} 十六进制` : `${label} hex`}
                      aria-invalid={!valid}
                      value={value}
                      onChange={(event) =>
                        dispatch({ type: 'hex', key, value: event.currentTarget.value })
                      }
                    />
                    {!valid && <span className="appearance-error">{t('Use #RRGGBB')}</span>}
                  </div>
                );
              })}
            </div>
            <div
              className="appearance-preview"
              aria-label={t('Theme preview')}
              style={{
                background: editor.preview.background,
                color: editor.preview.foreground,
                borderColor: editor.preview.border,
              }}
            >
              {t(MODE_LABELS[editor.mode])} {zh ? '调色板' : 'palette'} · {t('Selection')} ={' '}
              {t(INTERACTION_PALETTE_LABELS[selection])} {editor.colors[selection]} · {t('Visual')}{' '}
              = {t(INTERACTION_PALETTE_LABELS[visual])} {editor.colors[visual]}
              <div className="appearance-samples">
                {PREVIEW_ROLES.map((kind) => {
                  const colors = editor.preview[kind];
                  return (
                    <span
                      key={kind}
                      style={{
                        background: colors.background,
                        color: colors.foreground,
                        borderColor: colors.border,
                        borderLeft: `${editor.preview.markerWidth}px solid ${editor.colors[INTERACTION_SEMANTIC_SLOTS[kind]]}`,
                      }}
                    >
                      {zh
                        ? kind === 'selection'
                          ? '选区'
                          : '可视'
                        : kind === 'selection'
                          ? 'SEL'
                          : 'VISUAL'}
                    </span>
                  );
                })}
              </div>
            </div>
          </>
        )
      )}
      <p role="status">{model.status}</p>
    </div>
  );
}

export const APPEARANCE_REACT_CSS = `
.neo-settings-appearance { display:block; overflow:auto; padding:16px 20px; color:var(--zotero-neo-text); }
.neo-settings-appearance h2 { margin:0 0 .55em; font-size:1.55em; }
.neo-settings-appearance h3 { margin:0 0 .6em; font-size:1.2em; }
.neo-settings-appearance button, .neo-settings-appearance input { font:inherit; color:var(--zotero-neo-text); }
.neo-settings-appearance button { background:var(--zotero-neo-elevated); border:1px solid var(--zotero-neo-border); border-radius:var(--neo-radius-small); padding:.35em .65em; cursor:pointer; }
.neo-settings-appearance button[aria-pressed="true"] { background:var(--zotero-neo-selected); color:var(--zotero-neo-selected-text); border-color:var(--zotero-neo-accent); }
.neo-settings-appearance button:disabled { opacity:.5; cursor:default; }
.neo-settings-appearance button:focus-visible, .neo-settings-appearance input:focus-visible { outline:2px solid var(--zotero-neo-focus-ring); outline-offset:1px; }
.neo-settings-appearance .appearance-controls { display:flex; flex-wrap:wrap; gap:18px; align-items:center; margin:0 0 18px; }
.neo-settings-appearance .appearance-interface { display:grid; gap:10px; margin-bottom:20px; }
.neo-settings-appearance .appearance-interface h3 { margin:0; }
.neo-settings-appearance .appearance-interface label { display:grid; gap:4px; }
.neo-settings-appearance .appearance-interface select { font:inherit; justify-self:start; }
.neo-settings-appearance .appearance-interface :is(select, textarea) { color:var(--zotero-neo-text); background:var(--zotero-neo-input); border:1px solid var(--zotero-neo-border); border-radius:var(--neo-radius-small); padding:.4em; }
.neo-settings-appearance .appearance-interface textarea { font:inherit; font-family:var(--neo-font-mono); resize:vertical; }
.neo-settings-appearance .appearance-interface :is(select, textarea):focus-visible { outline:2px solid var(--zotero-neo-focus-ring); outline-offset:1px; }
.neo-settings-appearance .appearance-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr)); gap:12px; }
.neo-settings-appearance .appearance-card { padding:12px; border:2px solid var(--zotero-neo-border); border-radius:var(--neo-radius); background:var(--zotero-neo-elevated); }
.neo-settings-appearance .appearance-card[aria-current="true"] { border-color:var(--zotero-neo-accent); background:var(--zotero-neo-selected); }
.neo-settings-appearance .appearance-choice { width:100%; text-align:left; font-weight:600; font-size:1.15em; border:0; background:transparent; }
.neo-settings-appearance .appearance-note { font-size:.95em; color:var(--zotero-neo-muted); }
.neo-settings-appearance .appearance-swatches { display:grid; grid-template-columns:repeat(8,minmax(0,1fr)); gap:3px; margin:10px 0; }
.neo-settings-appearance .appearance-swatches span { height:24px; border:1px solid var(--zotero-neo-border); border-radius:var(--neo-radius-small); }
.neo-settings-appearance .appearance-actions, .neo-settings-appearance .appearance-toolbar, .neo-settings-appearance .appearance-samples { display:flex; gap:6px; }
.neo-settings-appearance .appearance-add { min-height:5.5em; font-size:1.15em; text-align:left; }
.neo-settings-appearance .appearance-toolbar { margin-bottom:12px; }
.neo-settings-appearance .appearance-name { display:grid; gap:4px; margin-bottom:14px; max-width:360px; }
.neo-settings-appearance input[type="text"] { padding:.4em; background:var(--zotero-neo-input); border:1px solid var(--zotero-neo-border); }
.neo-settings-appearance .appearance-modes { margin-bottom:14px; }
.neo-settings-appearance .appearance-fields { display:grid; gap:5px; max-width:560px; }
.neo-settings-appearance .appearance-row { display:flex; align-items:center; gap:12px; min-height:35px; }
.neo-settings-appearance .appearance-row > span:first-child { width:90px; }
.neo-settings-appearance .appearance-row input[type="text"] { width:7em; }
.neo-settings-appearance .appearance-error { color:var(--zotero-neo-error); }
.neo-settings-appearance .appearance-preview { padding:10px; margin:16px 0; border:1px solid; border-radius:var(--neo-radius); }
.neo-settings-appearance .appearance-samples { margin-top:8px; }
.neo-settings-appearance .appearance-samples span { padding:4px 8px; border:1px solid; border-radius:var(--neo-radius-small); }
`;
