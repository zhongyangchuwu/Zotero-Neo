import { THEME_VARS } from '../../theme';

export const SELECTION_ACTIONS_OVERLAY_STYLE = `position:fixed;right:12px;bottom:12px;z-index:100002;box-sizing:border-box;width:min(300px,calc(100vw - 24px));max-height:min(70vh,560px);overflow:auto;padding:8px;border:1px solid ${THEME_VARS.border};border-radius:var(--neo-radius);background:${THEME_VARS.surface};color:${THEME_VARS.text};box-shadow:var(--neo-shadow);pointer-events:none;`;
const PDF_BADGE_STYLE = `position:fixed;background:${THEME_VARS.surface};color:${THEME_VARS.text};padding:1px 3px;border:1px solid var(--neo-accent);border-radius:var(--neo-radius-small);font:bold 10px/1.2 var(--neo-font-mono);pointer-events:none;`;
export const PDF_HINT_BADGE_STYLE = `${PDF_BADGE_STYLE}z-index:99999;background:color-mix(in srgb,${THEME_VARS.surface} 82%,${THEME_VARS.accent});`;
export const PDF_HINT_PROMPT_STYLE = `${PDF_BADGE_STYLE}z-index:99999;top:4px;right:4px;padding:3px 6px;`;
export const PDF_ANCHOR_KEY_STYLE =
  'position:fixed;z-index:99999;box-sizing:border-box;white-space:nowrap;pointer-events:none;user-select:none;background:var(--neo-accent,Highlight);color:var(--neo-on-accent,HighlightText);border-radius:var(--neo-radius-small,3px);padding:1px 3px;font:700 11px/13px var(--neo-font-mono,monospace);';
export const PDF_ANCHOR_LINE_STYLE =
  'position:absolute;height:1px;background:var(--neo-accent);transform-origin:0 50%;pointer-events:none;';
export const PDF_ANCHOR_MARK_STYLE =
  'position:fixed;border-radius:2px;background:color-mix(in srgb,var(--neo-accent,Highlight) 20%,transparent);pointer-events:none;';
export const PDF_FLASH_DOCK_WIDTH = 280;
export const PDF_FLASH_ROOT_STYLE = `position:fixed;left:12px;bottom:12px;z-index:100001;display:grid;grid-template-columns:minmax(0,1fr) 3ch;align-items:center;gap:4px;box-sizing:border-box;width:min(${PDF_FLASH_DOCK_WIDTH}px,calc(100vw - 24px));padding:6px 8px;border:1px solid ${THEME_VARS.border};border-radius:var(--neo-radius-small);background:${THEME_VARS.surface};box-shadow:var(--neo-shadow);pointer-events:none;`;
export const PDF_FLASH_INPUT_STYLE = `min-width:0;box-sizing:border-box;padding:3px 5px;border:0;border-radius:var(--neo-radius-small);background:${THEME_VARS.input};color:${THEME_VARS.text};outline:1px solid ${THEME_VARS.focusRing};outline-offset:-1px;font:13px/1.2 var(--neo-font-ui);pointer-events:auto;`;
export const PDF_FLASH_PROMPT_STYLE = `color:${THEME_VARS.muted};font:12px/1.4 var(--neo-font-ui);`;
export const PDF_SELECTION_CURSOR_STYLE =
  'position:fixed;z-index:9998;pointer-events:none;outline:1px solid var(--neo-accent,Highlight);outline-offset:1px;background:color-mix(in srgb,var(--neo-accent,Highlight) 16%,transparent);border-radius:var(--neo-radius-small,2px);';
export const PDF_LINK_CUE_STYLE = `position:fixed;z-index:99998;background:color-mix(in srgb,${THEME_VARS.error} 26%,transparent);outline:1px solid ${THEME_VARS.error};outline-offset:-1px;pointer-events:none;`;
