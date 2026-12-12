import { t } from '../../../i18n';
import { React } from '../runtime';
import { createReactView } from '../view';
import type { ReactView } from '../../../platform/native-ui-contracts';
import type {
  SelectionActionsReactCommand,
  SelectionActionsReactModel,
} from '../../../modules/reader-selection/react-model';

export const SELECTION_ACTIONS_REACT_CSS = `
.neo-selection-actions { font:menu; font-family:var(--neo-font-ui); line-height:1.4; }
.neo-selection-actions .title { font-weight:700; color:var(--zotero-neo-text); margin-bottom:6px; }
.neo-selection-actions .result-title { letter-spacing:.04em; margin-bottom:8px; }
.neo-selection-actions .preview { padding:6px 8px; margin-bottom:8px; border-radius:var(--neo-radius-small); background:var(--zotero-neo-elevated); color:var(--zotero-neo-muted); white-space:normal; }
.neo-selection-actions .status { padding:8px; color:var(--zotero-neo-text); }
.neo-selection-actions .row { display:block; width:100%; padding:5px 8px; border:0; border-radius:var(--neo-radius-small); background:transparent; color:var(--zotero-neo-text); font:inherit; text-align:start; cursor:pointer; pointer-events:auto; }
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
      <div className="neo-selection-actions">
        {model.stage === 'result' ? (
          <>
            <div className="title result-title">
              {model.resultTitle || t('reader.selection.actions.result', model.language)}
            </div>
            <div className="result">{model.resultText}</div>
            <div className="help">{t('reader.selection.actions.resultHints', model.language)}</div>
          </>
        ) : (
          <>
            <div className="title">{t('reader.selection.actions.title', model.language)}</div>
            <div className="preview">{model.preview}</div>
            {model.stage === 'busy' ? (
              <div className="status">{model.message}</div>
            ) : (
              <>
                {model.actions.map((label, index) => (
                  <button
                    type="button"
                    key={index}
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
                    {index < 9 ? index + 1 : '·'}
                    {'  '}
                    {label}
                  </button>
                ))}
                <div className="help">{t('reader.selection.actions.hints', model.language)}</div>
              </>
            )}
          </>
        )}
      </div>
    ),
    initialModel,
  );
}
