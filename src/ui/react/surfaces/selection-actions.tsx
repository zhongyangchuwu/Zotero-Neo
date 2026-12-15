import { t } from '../../../i18n';
import { React } from '../runtime';
import { createReactView } from '../view';
import { Kbd } from '../components';
import type { ReactView } from '../../../platform/native-ui-contracts';
import type {
  SelectionActionsReactCommand,
  SelectionActionsReactModel,
} from '../../../modules/reader-selection/react-model';

export const SELECTION_ACTIONS_REACT_CSS = `
.neo-selection-actions { font:menu; font-family:var(--neo-font-ui); line-height:1.4; }
.neo-selection-actions .title { font-weight:600; color:var(--zotero-neo-text); margin-bottom:5px; }
.neo-selection-actions .preview { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; overflow-wrap:anywhere; color:var(--zotero-neo-muted); margin-bottom:7px; }
.neo-selection-actions .status { padding:5px 0; color:var(--zotero-neo-text); }
.neo-selection-actions .row { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:8px; width:100%; padding:4px 7px; border:0; border-radius:var(--neo-radius-small); background:transparent; color:var(--zotero-neo-text); font:inherit; text-align:start; cursor:pointer; pointer-events:auto; overflow-wrap:anywhere; }
.neo-selection-actions .row:hover { background:var(--zotero-neo-elevated); }
.neo-selection-actions .row.selected { background:var(--zotero-neo-selected); color:var(--zotero-neo-selected-text); font-weight:600; }
.neo-selection-actions .result { white-space:pre-wrap; user-select:text; -moz-user-select:text; padding:8px; border-radius:var(--neo-radius-small); background:var(--zotero-neo-elevated); color:var(--zotero-neo-text); }
.neo-selection-actions .help { margin-top:8px; color:var(--zotero-neo-muted); }
`;

export function mountSelectionActionsReactView(
  root: HTMLElement,
  initialModel: SelectionActionsReactModel,
  dispatch: (command: SelectionActionsReactCommand) => void,
): ReactView<SelectionActionsReactModel> {
  return createReactView(
    root,
    (model) => (
      <div
        className="neo-ui neo-selection-actions"
        role="group"
        aria-label={t('reader.selection.actions.title', model.language)}
        aria-description={
          model.stage === 'menu' ? t('reader.selection.actions.hints', model.language) : undefined
        }
      >
        {model.stage === 'result' ? (
          <>
            <div className="title">
              {model.resultTitle || t('reader.selection.actions.result', model.language)}
            </div>
            <div className="result">{model.resultText}</div>
            <div className="help">{t('reader.selection.actions.resultHints', model.language)}</div>
          </>
        ) : (
          <>
            <div className="preview">{model.preview}</div>
            {model.stage === 'busy' ? (
              <div className="status" role="status">
                {model.message}
              </div>
            ) : (
              <>
                {model.actions.map((label, index) => (
                  <button
                    type="button"
                    key={index}
                    aria-keyshortcuts={index < 9 ? String(index + 1) : undefined}
                    className={`row${index === model.selected ? ' selected' : ''}`}
                    onPointerDown={(event) => {
                      // Zotero clears the PDF selection at window mousedown, before React sees it.
                      // Cancel the compatibility mouse event, not the subsequent button click.
                      event.preventDefault();
                      event.stopPropagation();
                    }}
                    onClick={(event) => {
                      event.stopPropagation();
                      dispatch({ type: 'activate', index });
                    }}
                  >
                    <span>{label}</span>
                    {index < 9 && (
                      <span aria-hidden="true">
                        <Kbd>{index + 1}</Kbd>
                      </span>
                    )}
                  </button>
                ))}
              </>
            )}
          </>
        )}
      </div>
    ),
    initialModel,
  );
}
