import type { KeyGuideReactModel } from '../../key-guide-react-model';
import { React } from '../runtime';
import type { ReactView } from '../../../platform/native-ui-contracts';
import { createReactView } from '../view';

export const KEY_GUIDE_REACT_CSS = `
.neo-key-guide { position:fixed; left:50%; bottom:16px; transform:translateX(-50%); z-index:99998; box-sizing:border-box; width:max-content; min-width:min(240px,calc(100vw - 24px)); max-width:calc(100vw - 24px); padding:8px 12px 10px; background:var(--zotero-neo-surface); color:var(--zotero-neo-text); border:1px solid var(--zotero-neo-border); border-radius:var(--neo-radius); box-shadow:var(--neo-shadow); font:15px/1.45 var(--neo-font-ui); pointer-events:none; user-select:none; }
.neo-key-guide[data-dense] { width:min(530px,calc(100vw - 24px)); }
.neo-key-guide-title { margin-bottom:6px; color:var(--zotero-neo-muted); font:600 .85em/1.4 var(--neo-font-mono); }
.neo-key-guide-entries { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,13em),1fr)); gap:2px 14px; }
.neo-key-guide-entry { display:flex; align-items:baseline; gap:.75em; min-width:0; overflow-wrap:anywhere; }
.neo-key-guide-key { display:inline-block; flex:none; min-width:2em; color:var(--zotero-neo-accent); font:700 .9em/1.3 var(--neo-font-mono); }
`;

export function mountKeyGuideReactView(
  root: HTMLElement,
  initialModel: KeyGuideReactModel,
): ReactView<KeyGuideReactModel> {
  return createReactView(
    root,
    (model) => (
      <section
        className="neo-key-guide"
        data-dense={model.entries.length > 6 ? '' : undefined}
        style={{ fontSize: `${model.fontSizePx}px` }}
      >
        <div className="neo-key-guide-title">{model.prefix}</div>
        <div className="neo-key-guide-entries">
          {model.entries.map((entry) => (
            <div className="neo-key-guide-entry" key={entry.key}>
              <span className="neo-key-guide-key">{entry.key}</span>
              <span>{entry.label}</span>
            </div>
          ))}
        </div>
      </section>
    ),
    initialModel,
  );
}
