import { React } from '../runtime';
import { createReactView } from '../view';
import { t } from '../../../i18n';
import type { ReactView } from '../../../platform/native-ui-contracts';
import type {
  SelectionPanelReactCommand,
  SelectionPanelReactModel,
} from '../../../modules/worksets/react-model';

export const SELECTION_PANEL_REACT_CSS = `
.neo-selection-panel { box-sizing:border-box; width:min(720px,calc(100vw - 32px)); height:min(440px,calc(100vh - 48px)); display:flex; flex-direction:column; overflow:hidden; background:var(--zotero-neo-surface); border:1px solid var(--zotero-neo-border); border-radius:var(--neo-radius); box-shadow:var(--neo-shadow); }
.neo-selection-panel header { display:flex; align-items:center; flex-wrap:wrap; gap:10px; padding:12px 14px; background:var(--zotero-neo-elevated); border-bottom:1px solid var(--zotero-neo-border); }
.neo-selection-panel header button { border:1px solid var(--zotero-neo-border); border-radius:5px; padding:4px 8px; font:inherit; background:var(--zotero-neo-surface); color:inherit; cursor:pointer; }
.neo-selection-panel header button:hover { background:var(--zotero-neo-selected); color:var(--zotero-neo-selected-text); }
.neo-selection-panel header button:disabled { opacity:.5; cursor:default; }
.neo-selection-panel header strong { font-size:14px; white-space:nowrap; }
.neo-selection-panel header span { flex:1; color:var(--zotero-neo-muted); }
.neo-selection-panel .selection-list { overflow:auto; flex:1; min-height:0; padding:7px 0; outline:none; }
.neo-selection-panel .selection-row { display:block; width:100%; border:0; padding:7px 12px; text-align:start; font:inherit; color:inherit; background:transparent; cursor:pointer; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.neo-selection-panel .selection-row:hover { background:var(--zotero-neo-elevated); }
.neo-selection-panel .selection-row.selected { background:var(--zotero-neo-selected); color:var(--zotero-neo-selected-text); }
.neo-selection-panel .selection-empty, .neo-selection-panel .selection-hint { padding:8px 14px; color:var(--zotero-neo-muted); }
.neo-selection-panel .selection-state { margin-inline-start:8px; opacity:.8; }
.neo-selection-panel button:focus-visible { outline:2px solid var(--zotero-neo-focus-ring); outline-offset:-2px; }
.neo-selection-panel footer { padding:7px 12px; color:var(--zotero-neo-muted); border-top:1px solid var(--zotero-neo-border); }
`;

export function mountSelectionPanelReactView(
  root: HTMLElement,
  initialModel: SelectionPanelReactModel,
  dispatch: (command: SelectionPanelReactCommand) => void,
): ReactView<SelectionPanelReactModel> {
  return createReactView(
    root,
    (model) => {
      const text = (key: string) => t(`workset.${key}`, model.language);
      let hidden = 0,
        unavailable = 0;
      for (const row of model.entries) {
        if (row.state === 'hidden') hidden++;
        if (row.state === 'unavailable') unavailable++;
      }
      const count = [
        String(model.entries.length),
        hidden && text('outside').replace('{count}', String(hidden)),
        unavailable && text('unavailableCount').replace('{count}', String(unavailable)),
      ]
        .filter(Boolean)
        .join(' · ');
      const entry = model.entries[model.selected];
      return (
        <section className="neo-ui neo-selection-panel">
          <header>
            <strong>{t('workflow.itemTarget.main.selection', model.language)}</strong>
            <span aria-live="polite">{count}</span>
            <button
              type="button"
              data-neo-selection-action
              aria-keyshortcuts="Enter"
              onClick={() => dispatch('reveal')}
              disabled={!entry || entry.state === 'unavailable'}
            >
              {text('reveal')}
            </button>
            <button
              type="button"
              data-neo-selection-action
              aria-keyshortcuts="x"
              onClick={() => dispatch('remove')}
              disabled={!entry}
              title={text('removeHint')}
            >
              {text('remove')}
            </button>
            <button
              type="button"
              data-neo-selection-action
              data-neo-ui-part="refresh"
              aria-keyshortcuts="r"
              onClick={() => dispatch('refresh')}
            >
              {text('refresh')}
            </button>
            <button
              type="button"
              data-neo-selection-action
              aria-keyshortcuts="c"
              onClick={() => dispatch('clear')}
              disabled={!entry}
              title={text('removeHint')}
            >
              {t('picker.clearWorkset', model.language)}
            </button>
            <button
              type="button"
              data-neo-selection-action
              aria-keyshortcuts="Escape"
              onClick={() => dispatch('close')}
            >
              {t('picker.shortcutClose', model.language)}
            </button>
          </header>
          <div className="selection-list" data-neo-ui-part="list" tabIndex={-1}>
            {model.entries.length === 0 ? (
              <div className="selection-empty">
                <strong>{text('empty')}</strong>
                <p>{text('afterClear')}</p>
              </div>
            ) : (
              model.entries.map((row, index) => (
                <div key={`${row.libraryID}:${row.itemID}`}>
                  <button
                    type="button"
                    tabIndex={index === model.selected ? 0 : -1}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => dispatch({ select: index })}
                    aria-pressed={index === model.selected}
                    data-index={index}
                    data-neo-ui-part={index === model.selected ? 'selected' : undefined}
                    className={`selection-row${index === model.selected ? ' selected' : ''}`}
                  >
                    {row.title}
                    {row.state !== 'visible' && (
                      <span className="selection-state"> · {text(row.state)}</span>
                    )}
                  </button>
                  {index === model.selected && row.state !== 'visible' && (
                    <div className="selection-hint">
                      {text(row.state === 'hidden' ? 'revealHidden' : 'missing')}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
          <footer aria-live="polite">{model.footer}</footer>
        </section>
      );
    },
    initialModel,
  );
}
