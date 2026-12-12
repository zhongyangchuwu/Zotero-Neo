import { React } from '../runtime';
import { createReactView } from '../view';
import { t } from '../../../i18n';
import type { ReactView } from '../../../platform/native-ui-contracts';
import type {
  SelectionPanelReactCommand,
  SelectionPanelReactModel,
} from '../../../modules/worksets/react-model';

export const SELECTION_PANEL_REACT_CSS = `
.neo-selection-panel { width:min(900px,calc(100vw - 40px)); height:min(600px,calc(100vh - 60px)); display:flex; flex-direction:column; overflow:hidden; background:var(--zotero-neo-surface); border:1px solid var(--zotero-neo-border); border-radius:8px; box-shadow:0 24px 70px var(--zotero-neo-shadow); }
.neo-selection-panel header { display:flex; align-items:center; flex-wrap:wrap; gap:10px; padding:12px 14px; background:var(--zotero-neo-elevated); border-bottom:1px solid var(--zotero-neo-border); }
.neo-selection-panel header button { border:1px solid var(--zotero-neo-border); border-radius:5px; padding:4px 8px; font:inherit; background:var(--zotero-neo-surface); color:inherit; cursor:pointer; }
.neo-selection-panel header button:hover { background:var(--zotero-neo-selected); color:var(--zotero-neo-selected-text); }
.neo-selection-panel header strong { font-size:14px; white-space:nowrap; }
.neo-selection-panel header span { flex:1; color:var(--zotero-neo-muted); }
.neo-selection-panel .selection-content { display:grid; grid-template-columns:minmax(0,52%) minmax(0,48%); flex:1; min-height:0; }
.neo-selection-panel .selection-list { overflow:auto; min-height:0; padding:7px 0; border-right:1px solid var(--zotero-neo-border); outline:none; }
.neo-selection-panel .selection-row { display:block; width:100%; border:0; padding:7px 12px; text-align:start; font:inherit; color:inherit; background:transparent; cursor:pointer; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.neo-selection-panel .selection-row:hover { background:var(--zotero-neo-elevated); }
.neo-selection-panel .selection-row.selected { background:var(--zotero-neo-selected); color:var(--zotero-neo-selected-text); }
.neo-selection-panel .selection-empty { padding:12px 14px; color:var(--zotero-neo-muted); }
.neo-selection-panel .selection-details { overflow:auto; min-height:0; padding:20px 22px; background:var(--zotero-neo-elevated); white-space:pre-wrap; overflow-wrap:anywhere; outline:none; }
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
            {entry && (
              <button
                type="button"
                tabIndex={-1}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => dispatch('clear')}
              >
                {t('picker.clearWorkset', model.language)}
              </button>
            )}
            <button
              type="button"
              tabIndex={-1}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => dispatch('close')}
            >
              {t('picker.shortcutClose', model.language)}
            </button>
          </header>
          <div className="selection-content">
            <div className="selection-list" data-neo-ui-part="list" tabIndex={-1}>
              {model.entries.length === 0 ? (
                <div className="selection-empty">{text('empty')}</div>
              ) : (
                model.entries.map((row, index) => (
                  <button
                    type="button"
                    tabIndex={-1}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => dispatch({ select: index })}
                    aria-pressed={index === model.selected}
                    key={`${row.libraryID}:${row.itemID}`}
                    data-index={index}
                    data-neo-ui-part={index === model.selected ? 'selected' : undefined}
                    className={`selection-row${index === model.selected ? ' selected' : ''}`}
                  >
                    [{text(row.state)}] {row.title}
                  </button>
                ))
              )}
            </div>
            <div className="selection-details" tabIndex={-1}>
              {entry ? (
                <>
                  <strong>{entry.title}</strong>
                  <p>
                    {text(entry.state)} ·{' '}
                    {text('identity')
                      .replace('{library}', String(entry.libraryID))
                      .replace('{item}', String(entry.itemID))}
                  </p>
                  {entry.state === 'hidden' && <p>{text('revealHidden')}</p>}
                  <p>{text('explain')}</p>
                </>
              ) : (
                text('afterClear')
              )}
            </div>
          </div>
          <footer>{model.footer}</footer>
        </section>
      );
    },
    initialModel,
  );
}
