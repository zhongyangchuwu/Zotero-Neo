import { React } from '../runtime';
import { createReactView } from '../view';
import type { ReactView } from '../../../platform/native-ui-contracts';
import type {
  ReaderSidebarCommand,
  ReaderSidebarViewModel,
} from '../../../modules/reader-navigation/react-model';

export const READER_SIDEBAR_REACT_CSS = `
#zv-reader-captions, #zv-reader-marks {
  flex: 0 1 auto; max-height: 35%; overflow: auto;
  border-top: 1px solid var(--zotero-neo-border); padding: 8px;
  background: var(--zotero-neo-surface); color: var(--zotero-neo-text);
  font-family: var(--neo-font-ui);
}
#zv-reader-captions { padding: 4px 8px; }
#zv-reader-captions summary, #zv-reader-marks summary { cursor: pointer; padding-block: 3px; }
#zv-reader-captions details details { margin-inline-start: 8px; }
#zv-reader-captions button, #zv-reader-marks button {
  border: 0; background: transparent; color: inherit; font: inherit;
  border-radius: var(--neo-radius-small); padding: 5px; text-align: start; cursor: pointer;
}
#zv-reader-captions [data-zv-caption] {
  display: grid; width: 100%; grid-template-columns: minmax(0, 1fr) auto; gap: 8px;
  align-items: start; padding: 3px 4px;
}
#zv-reader-captions .zv-caption-title {
  overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
}
#zv-reader-captions :focus-visible > .zv-caption-title {
  white-space: normal; overflow-wrap: anywhere;
}
#zv-reader-captions .zv-caption-page { white-space: nowrap; color: var(--zotero-neo-muted); }
#zv-reader-captions button:hover > .zv-caption-page { color: inherit; }
#zv-reader-captions button:hover {
  background: var(--zotero-neo-selected); color: var(--zotero-neo-selected-text);
}
#zv-reader-captions .zv-caption-retry { margin-inline-start: 4px; text-decoration: underline; }
#zv-reader-captions :focus-visible { outline: 2px solid var(--zotero-neo-focus-ring); outline-offset: -2px; }
#zv-reader-captions .zv-caption-status { color: var(--zotero-neo-muted); padding: 4px; }
#zv-reader-marks .zv-mark-row { display: flex; align-items: center; gap: 4px; }
#zv-reader-marks button[data-zv-mark] { flex: 1; min-width: 0; }
#zv-reader-marks button:focus-visible { outline: 2px solid var(--zotero-neo-focus-ring); }
#zv-reader-marks .zv-empty-marks { color: var(--zotero-neo-muted); padding-block: 5px; }
`;

export function mountReaderSidebarReactView(
  root: HTMLElement,
  initialModel: ReaderSidebarViewModel,
  dispatch: (command: ReaderSidebarCommand) => void,
): ReactView<ReaderSidebarViewModel> {
  return createReactView(
    root,
    (model) => (
      <details open={model.open}>
        <summary
          data-tabstop={model.kind === 'captions' ? '1' : undefined}
          tabIndex={model.kind === 'captions' ? 0 : -1}
        >
          {model.kind === 'marks' ? `${model.label} (${model.entries.length})` : model.label}
        </summary>
        {model.kind === 'marks' ? (
          <>
            {!model.entries.length && <div className="zv-empty-marks">{model.empty}</div>}
            {model.entries.map((entry) => (
              <div className="zv-mark-row" key={entry.char}>
                <button
                  type="button"
                  tabIndex={-1}
                  data-zv-mark={entry.char}
                  onClick={() => dispatch({ type: 'jump-mark', char: entry.char })}
                >
                  {entry.label}
                </button>
                <button
                  type="button"
                  tabIndex={-1}
                  data-zv-delete-mark={entry.char}
                  aria-label={entry.deleteLabel}
                  onClick={() => dispatch({ type: 'delete-mark', char: entry.char })}
                >
                  ×
                </button>
              </div>
            ))}
          </>
        ) : (
          <>
            {model.retryLabel && (
              <button
                type="button"
                className="zv-caption-retry"
                data-tabstop="1"
                onClick={() => dispatch({ type: 'scan-captions' })}
              >
                {model.retryLabel}
              </button>
            )}
            {model.status ? (
              <div className="zv-caption-status" role="status">
                {model.status}
              </div>
            ) : (
              model.groups.map((group) => (
                <details key={group.kind} data-zv-caption-kind={group.kind} open={group.open}>
                  <summary data-tabstop="1" tabIndex={0}>
                    {group.label}
                  </summary>
                  {group.entries.map((entry) => (
                    <button
                      key={entry.index}
                      type="button"
                      data-zv-caption={entry.index}
                      data-tabstop="1"
                      title={`${entry.title} · ${entry.page}`}
                      onClick={() => dispatch({ type: 'caption', index: entry.index })}
                    >
                      <span className="zv-caption-title">{entry.title}</span>
                      <span className="zv-caption-page">{entry.page}</span>
                    </button>
                  ))}
                </details>
              ))
            )}
          </>
        )}
      </details>
    ),
    initialModel,
  );
}
