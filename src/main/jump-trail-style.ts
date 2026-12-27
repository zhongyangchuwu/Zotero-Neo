import { THEME_VARS as theme } from '../ui/theme';

export const JUMP_TRAIL_STYLE = `
.neo-jump-trail {
  position: fixed; inset: 0; z-index: 100001; display: grid; place-items: start center;
  grid-template-rows: minmax(0, 1fr);
  padding: min(13vh, 100px) 16px 16px; box-sizing: border-box;
  color: ${theme.text}; background: ${theme.backdrop}; font: 13px/1.45 var(--neo-font-ui);
}
.neo-jump-trail .trail-card {
  width: min(610px, 100%); max-height: 100%; min-height: 0; box-sizing: border-box;
  display: flex; flex-direction: column; overflow: hidden; border: 1px solid ${theme.border};
  border-radius: var(--neo-radius, 10px); background: ${theme.surface};
  box-shadow: 0 14px 44px ${theme.shadow};
}
.neo-jump-trail .trail-title { font-size: 15px; font-weight: 650; margin: 0; padding: 13px 16px 10px; }
.neo-jump-trail .trail-list { min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 4px 6px; outline: none; }
.neo-jump-trail .trail-list:focus-visible { box-shadow: inset 0 0 0 1px ${theme.focusRing}; }
.neo-jump-trail [role=option] {
  display: grid; grid-template-columns: minmax(62px, max-content) minmax(0, 1fr) max-content;
  align-items: center; gap: 3px 10px; padding: 7px 9px; border-radius: 5px;
  border-inline-start: 2px solid transparent; cursor: pointer;
}
.neo-jump-trail [role=option][aria-current=true] { border-inline-start-color: ${theme.accent}; }
.neo-jump-trail .trail-list [role=option][aria-selected=true] {
  background: ${theme.elevated}; color: ${theme.text}; box-shadow: inset 0 0 0 1px ${theme.focusRing};
}
.neo-jump-trail .trail-list [role=option][aria-disabled=true] { color: ${theme.muted}; cursor: default; }
.neo-jump-trail .trail-list [role=option][aria-disabled=true][aria-selected=true] { box-shadow: inset 0 0 0 1px ${theme.muted}; }
.neo-jump-trail .trail-badge {
  justify-self: start; color: ${theme.muted}; background: ${theme.elevated}; border-radius: 4px;
  padding: 1px 6px; font-size: 11px; font-weight: 600;
}
.neo-jump-trail .trail-name, .neo-jump-trail .trail-detail { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.neo-jump-trail .trail-name { font-weight: 550; }
.neo-jump-trail .trail-detail { grid-column: 2 / -1; }
.neo-jump-trail .trail-state, .neo-jump-trail .trail-detail, .neo-jump-trail .trail-hints {
  color: ${theme.muted}; font-size: 11px;
}
.neo-jump-trail [aria-current=true] .trail-state { color: ${theme.accent}; }
.neo-jump-trail [data-trail-preview] {
  border-top: 1px solid ${theme.border}; background: ${theme.elevated}; padding: 9px 16px;
  overflow-wrap: anywhere; overflow: auto; max-height: 7em; flex-shrink: 0;
}
.neo-jump-trail .trail-hints { display: flex; flex-wrap: wrap; gap: 4px 14px; padding: 8px 16px; }
`;
