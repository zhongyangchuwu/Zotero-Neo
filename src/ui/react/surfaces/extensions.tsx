import { React } from '../runtime';
import { Button } from '../components';
import { createReactView } from '../view';
import type { ReactView } from '../../../platform/native-ui-contracts';
import { THEME_VARS } from '../../theme';
import {
  EXTENSION_BUTTONS,
  EXTENSION_LINKS,
  type ExtensionsReactCommand,
  type ExtensionsReactModel,
} from '../../../modules/extensions/react-model';

export const EXTENSIONS_REACT_CSS = `
.neo-extensions-panel{box-sizing:border-box;width:min(850px,calc(100vw - 32px));height:min(560px,calc(100vh - 56px));min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden;background:${THEME_VARS.surface};border:1px solid ${THEME_VARS.border};border-radius:var(--neo-radius);box-shadow:var(--neo-shadow);font-family:var(--neo-font-ui)}
.neo-extensions-header{display:flex;align-items:center;flex-wrap:wrap;gap:14px;padding:12px 14px;background:${THEME_VARS.elevated};border-bottom:1px solid ${THEME_VARS.border}}
.neo-extensions-header strong{font-size:14px;white-space:nowrap}.neo-extensions-count{color:${THEME_VARS.muted};white-space:nowrap}
.neo-extensions-input{flex:1 1 140px;min-width:0;padding:6px 9px;color:${THEME_VARS.text};background:${THEME_VARS.input};border:1px solid ${THEME_VARS.border};border-radius:var(--neo-radius-small);outline:none;font:inherit}
.neo-extensions-input::placeholder{color:${THEME_VARS.muted} !important;opacity:1}
.neo-extensions-content{display:grid;grid-template-columns:minmax(0,42%) minmax(0,58%);flex:1;min-height:0}
.neo-extensions-list{overflow:auto;min-width:0;min-height:0;padding:7px 0;border-right:1px solid ${THEME_VARS.border};outline:none}
.neo-extensions-details{overflow:auto;min-width:0;min-height:0;padding:20px 22px;background:${THEME_VARS.elevated};white-space:pre-wrap;outline:none}
.neo-extensions-inline,.neo-extensions-status,.neo-extensions-restart{padding:8px 14px;border-bottom:1px solid ${THEME_VARS.border}}
.neo-extensions-inline{display:grid;gap:6px;background:${THEME_VARS.elevated}}
.neo-extensions-inline-line,.neo-extensions-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.neo-extensions-inline-line > .neo-button{max-width:100%;white-space:normal;overflow-wrap:anywhere}
.neo-extensions-inline-file{white-space:normal;overflow-wrap:anywhere;color:${THEME_VARS.muted}}
.neo-extensions-candidates,.neo-extensions-report{overflow:auto;max-height:24vh}
.neo-extensions-candidate{display:block;width:100%;text-align:start;white-space:normal;font:inherit;padding:5px 8px}
.neo-extensions-candidate[aria-pressed="true"]{color:${THEME_VARS.selectedText};background:${THEME_VARS.selected}}
.neo-extensions-report{margin:4px 0 0;padding-inline-start:22px;overflow-wrap:anywhere}
.neo-extensions-restart{font-weight:600;color:${THEME_VARS.accent}}
.neo-extensions-row{display:flex;align-items:center;gap:10px;padding:7px 12px;cursor:pointer;border-left:3px solid transparent}.neo-extensions-row.selected{color:${THEME_VARS.selectedText};background:${THEME_VARS.selected};border-left-color:${THEME_VARS.accent}}
.neo-extensions-version{color:${THEME_VARS.muted};font-size:11px}.neo-extensions-row.selected .neo-extensions-version{color:inherit}
.neo-extensions-footer{flex-shrink:0;padding:7px 12px;color:${THEME_VARS.muted};border-top:1px solid ${THEME_VARS.border};overflow-wrap:anywhere}
.neo-extensions-links{margin-top:18px;display:flex;flex-wrap:wrap;gap:8px 14px;color:${THEME_VARS.muted}}.neo-extensions-links button{padding:0;border:0;background:none;color:${THEME_VARS.accent};font:inherit;text-decoration:underline;cursor:pointer}
.neo-extensions-diagnostics{margin-top:18px;color:${THEME_VARS.muted};overflow-wrap:anywhere}
.neo-extensions-diagnostics summary{cursor:pointer}
.neo-extensions-diagnostics summary:focus-visible{outline:2px solid ${THEME_VARS.focusRing};outline-offset:2px}
@media(max-width:480px){.neo-extensions-content{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(70px,35%) minmax(0,1fr)}.neo-extensions-list{border-right:0;border-bottom:1px solid ${THEME_VARS.border}}.neo-extensions-details{padding:14px}}
`;

const INLINE_SUBMIT = {
  source: ['install-lookup', 'Continue', '继续'],
  choose: null,
  install: ['install-confirm', 'Install', '安装'],
  uninstall: ['uninstall-confirm', 'Uninstall', '卸载'],
} as const;

function InlineExtensionAction({
  inline,
  text,
  dispatch,
}: {
  inline: NonNullable<ExtensionsReactModel['inline']>;
  text: (english: string, localized: string) => string;
  dispatch: (command: ExtensionsReactCommand) => void;
}) {
  const installing = inline.kind === 'install';
  const source = inline.kind === 'source';
  const choice = inline.kind === 'choose';
  const resolving = source && inline.resolving;
  const options = source ? inline.curated : choice ? inline.candidates : null;
  const submit = INLINE_SUBMIT[inline.kind];

  const optionButtons = options && (
    <div
      className={source ? 'neo-extensions-inline-line' : 'neo-extensions-candidates'}
      data-neo-ui-part={choice ? 'install-candidates' : undefined}
    >
      {source && <span>{text('Curated:', '精选扩展：')}</span>}
      {options.map((option, index) => {
        const curated = 'label' in option;
        const selected = choice && index === inline.selected;
        return (
          <Button
            key={curated ? option.label : index}
            className={curated ? undefined : 'neo-extensions-candidate'}
            data-neo-curated-index={curated ? index : undefined}
            data-neo-candidate-index={curated ? undefined : index}
            data-neo-ui-part={selected ? 'install-selected' : undefined}
            aria-pressed={choice ? selected : undefined}
            disabled={resolving}
            onClick={() => dispatch({ type: curated ? 'curated' : 'choose', index })}
          >
            {curated ? option.label : option.name}
            {curated
              ? option.description && (
                  <span className="neo-extensions-inline-file"> · {option.description}</span>
                )
              : option.version && ` · ${option.version}`}
          </Button>
        );
      })}
    </div>
  );

  return (
    <section
      className="neo-extensions-inline"
      data-neo-ui-part="inline"
      aria-label={text('Extension action', '扩展操作')}
    >
      {choice && <strong>{text('Choose an XPI file', '选择一个 XPI 安装文件')}</strong>}
      {choice && optionButtons}
      {!source && !choice && (
        <>
          <strong>
            {installing
              ? text('Confirm install: ', '确认安装：')
              : text('Confirm uninstall: ', '确认卸载：')}
            {inline.name}
            {inline.version ? ` · ${inline.version}` : ''}
          </strong>
          {installing && (
            <>
              <div className="neo-extensions-inline-file" data-neo-ui-part="install-url">
                {inline.url}
              </div>
              <div>
                {text(
                  'Extensions can access your Zotero data and computer. Install only extensions you trust.',
                  '扩展可以访问 Zotero 数据和你的计算机。请只安装你信任的扩展。',
                )}
              </div>
            </>
          )}
        </>
      )}
      <div className={source ? 'neo-extensions-inline-line' : 'neo-extensions-actions'}>
        {source && (
          <input
            className="neo-extensions-input"
            data-neo-ui-part="install-input"
            type="text"
            aria-label={text('Extension install source', '扩展安装来源')}
            placeholder={text(
              'GitHub owner/repo, release page, or HTTPS XPI URL',
              'GitHub owner/repo、发布页或 HTTPS XPI 链接',
            )}
            autoComplete="off"
            spellCheck={false}
            readOnly={resolving}
          />
        )}
        {source && (
          <label>
            <input
              type="checkbox"
              data-neo-ui-part="install-prereleases"
              checked={inline.includePrereleases}
              disabled={resolving}
              onChange={(event) =>
                dispatch({ type: 'prereleases', checked: event.currentTarget.checked })
              }
            />
            {text('Include pre-releases', '包含预发布版')}
          </label>
        )}
        {submit && (
          <Button
            data-neo-ui-part={submit[0]}
            disabled={resolving}
            onClick={() => dispatch({ type: 'inline-submit' })}
          >
            {text(submit[1], submit[2])}
          </Button>
        )}
        <Button data-neo-ui-part="inline-back" onClick={() => dispatch({ type: 'inline-dismiss' })}>
          {text('Back', '返回')}
        </Button>
      </div>
      {source && optionButtons}
    </section>
  );
}

function ExtensionsView({
  model,
  dispatch,
}: {
  model: ExtensionsReactModel;
  dispatch: (command: ExtensionsReactCommand) => void;
}) {
  const plugin = model.plugins[model.selected];
  const { chinese } = model;
  const text = (english: string, localized: string) => (chinese ? localized : english);
  const filterLabel = text('Filter installed plugins', '筛选已安装的扩展');
  const actionButton = (action: keyof typeof EXTENSION_BUTTONS) => {
    const [allowed, english, localized] = EXTENSION_BUTTONS[action];
    return (
      <Button
        data-neo-ui-part={action}
        disabled={!model[allowed]}
        onClick={() => dispatch({ type: 'action', action })}
      >
        {text(english, localized)}
      </Button>
    );
  };
  const links =
    plugin &&
    EXTENSION_LINKS.filter(
      ([kind, , field]) =>
        plugin[field] && (kind !== 'repository' || plugin[field] !== plugin.homepageURL),
    );
  return (
    <section className="neo-ui neo-extensions-panel">
      <header className="neo-extensions-header">
        <strong>{text('Plugin Manager', '扩展管理器')}</strong>
        <span className="neo-extensions-count" data-neo-ui-part="count">
          {model.count}
        </span>
        <input
          className="neo-extensions-input"
          data-neo-ui-part="input"
          type="text"
          placeholder={filterLabel}
          aria-label={filterLabel}
          readOnly={model.inline !== null}
          autoComplete="off"
          spellCheck={false}
          defaultValue={model.query}
        />
        {actionButton('pluginsInstall')}
        {actionButton('pluginsUpdateAll')}
      </header>
      {model.needsRestart && (
        <div className="neo-extensions-restart" role="status" data-neo-ui-part="restart">
          {text(
            'Restart required to finish extension changes.',
            '需要重启 Zotero 才能完成扩展更改。',
          )}
        </div>
      )}
      {model.inline && (
        <InlineExtensionAction inline={model.inline} text={text} dispatch={dispatch} />
      )}
      {(model.notice || model.canStop || model.report.length > 0) && (
        <div className="neo-extensions-status" data-neo-ui-part="operation">
          <div className="neo-extensions-actions">
            <span role="status">{model.notice}</span>
            {model.canStop && (
              <Button data-neo-ui-part="operation-stop" onClick={() => dispatch({ type: 'stop' })}>
                {text('Stop', '停止')}
              </Button>
            )}
          </div>
          {model.report.length > 0 && (
            <details data-neo-ui-part="operation-details">
              <summary>{text('Update details', '更新详情')}</summary>
              <ul
                className="neo-extensions-report"
                data-neo-ui-part="operation-report"
                tabIndex={0}
              >
                {model.report.map((line, index) => (
                  <li key={index}>{line}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      <div className="neo-extensions-content">
        <div
          className="neo-extensions-list"
          data-neo-ui-part="list"
          tabIndex={-1}
          style={{
            color:
              model.listStatus === 'error'
                ? THEME_VARS.error
                : model.listStatus === 'muted'
                  ? THEME_VARS.muted
                  : THEME_VARS.text,
          }}
        >
          {model.listMessage ||
            model.plugins.map((item, index) => (
              <div
                key={item.id}
                data-zv-plugin-index={index}
                className={`neo-extensions-row${index === model.selected ? ' selected' : ''}`}
                onClick={() => dispatch({ type: 'select', index })}
              >
                <span style={{ color: item.enabled ? THEME_VARS.success : THEME_VARS.muted }}>
                  {item.enabled ? '●' : '○'}
                </span>
                <span
                  style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}
                >
                  {item.name}
                </span>
                <span className="neo-extensions-version">{item.version || '—'}</span>
              </div>
            ))}
        </div>
        <div className="neo-extensions-details" data-neo-ui-part="details" tabIndex={-1}>
          {!plugin ? (
            model.loading ? (
              text('Loading plugin details…', '正在加载扩展详情…')
            ) : (
              text('No plugin selected.', '未选择扩展。')
            )
          ) : (
            <>
              <div style={{ fontSize: '18px', fontWeight: 700, marginBottom: '18px' }}>
                {plugin.name}
              </div>
              <div
                style={{
                  display: 'inline-block',
                  marginBottom: '18px',
                  padding: '3px 8px',
                  borderRadius: '999px',
                  color: plugin.enabled ? THEME_VARS.success : THEME_VARS.muted,
                  border: `1px solid ${plugin.enabled ? THEME_VARS.success : THEME_VARS.border}`,
                }}
              >
                {plugin.enabled ? text('Enabled', '已启用') : text('Disabled', '已停用')}
              </div>
              <div style={{ color: THEME_VARS.muted }}>
                {text('Version', '版本')}: {plugin.version || text('Unknown', '未知')}
              </div>
              <div
                style={{
                  marginTop: '18px',
                  paddingTop: '16px',
                  borderTop: `1px solid ${THEME_VARS.border}`,
                  color: plugin.description ? THEME_VARS.text : THEME_VARS.muted,
                  whiteSpace: 'pre-wrap',
                  overflowWrap: 'anywhere',
                }}
              >
                {plugin.description ||
                  text('No description provided by the plugin.', '此扩展未提供说明。')}
              </div>
              {links && links.length > 0 && (
                <div className="neo-extensions-links">
                  {links.map(([kind, label, field]) => (
                    <button
                      key={kind}
                      type="button"
                      title={plugin[field]}
                      onClick={() => dispatch({ type: 'link', kind })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
              <div className="neo-extensions-actions">
                {plugin.preferencePaneID && (
                  <Button
                    data-neo-ui-part="plugin-settings"
                    disabled={model.inline !== null}
                    onClick={() => dispatch({ type: 'link', kind: 'settings' })}
                  >
                    {text('Settings', '设置')}
                  </Button>
                )}
                {actionButton('pluginsUpdate')}
                {actionButton('pluginsUninstall')}
              </div>
              <details className="neo-extensions-diagnostics">
                <summary>{text('Plugin ID', '扩展 ID')}</summary>
                <div>{plugin.id}</div>
              </details>
              <div
                style={{
                  marginTop: '24px',
                  paddingTop: '16px',
                  borderTop: `1px solid ${THEME_VARS.border}`,
                  color: THEME_VARS.muted,
                }}
              >
                {model.shortcuts}
              </div>
            </>
          )}
        </div>
      </div>
      <footer className="neo-extensions-footer" data-neo-ui-part="footer">
        {model.footer}
      </footer>
    </section>
  );
}

export function mountExtensionsReactView(
  root: HTMLElement,
  initialModel: ExtensionsReactModel,
  dispatch: (command: ExtensionsReactCommand) => void,
): ReactView<ExtensionsReactModel> {
  return createReactView(
    root,
    (model) => <ExtensionsView model={model} dispatch={dispatch} />,
    initialModel,
  );
}
