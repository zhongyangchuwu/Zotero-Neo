import { mountSettingsReactView, SETTINGS_REACT_CSS } from './surfaces/settings';
import { mountPickerReactView, PICKER_REACT_CSS } from './surfaces/picker';
import {
  mountSelectionPanelReactView,
  SELECTION_PANEL_REACT_CSS,
} from './surfaces/selection-panel';
import { mountLocalFindReactView, LOCAL_FIND_REACT_CSS } from './surfaces/local-find';
import { mountExtensionsReactView, EXTENSIONS_REACT_CSS } from './surfaces/extensions';
import {
  mountSelectionActionsReactView,
  SELECTION_ACTIONS_REACT_CSS,
} from './surfaces/selection-actions';
import { mountReaderSidebarReactView, READER_SIDEBAR_REACT_CSS } from './surfaces/reader-sidebar';
import { mountMainNoticeReactView, MAIN_NOTICE_REACT_CSS } from './surfaces/main-notice';
import { mountKeyGuideReactView, KEY_GUIDE_REACT_CSS } from './surfaces/key-guide';
import { mountMainStatusReactView, MAIN_STATUS_REACT_CSS } from './surfaces/main-status';
import { mountReaderStatusReactView, READER_STATUS_REACT_CSS } from './surfaces/reader-status';
import { NATIVE_UI_CSS } from './styles';
import type {
  NativeReactSurface,
  NativeUIRuntime,
  ReactView,
} from '../../platform/native-ui-contracts';
import { NEO_CUSTOM_STYLE_ID } from '../appearance-styles';

interface Surface {
  css: string;
  mount(
    root: HTMLElement,
    model: unknown,
    dispatch: (command: unknown) => void,
  ): ReactView<unknown>;
}

const surfaces: Record<NativeReactSurface, Surface> = {
  settings: { css: SETTINGS_REACT_CSS, mount: mountSettingsReactView },
  picker: { css: PICKER_REACT_CSS, mount: mountPickerReactView },
  'selection-panel': { css: SELECTION_PANEL_REACT_CSS, mount: mountSelectionPanelReactView },
  'local-find': { css: LOCAL_FIND_REACT_CSS, mount: mountLocalFindReactView },
  extensions: { css: EXTENSIONS_REACT_CSS, mount: mountExtensionsReactView },
  'selection-actions': { css: SELECTION_ACTIONS_REACT_CSS, mount: mountSelectionActionsReactView },
  'reader-sidebar': { css: READER_SIDEBAR_REACT_CSS, mount: mountReaderSidebarReactView },
  'main-notice': { css: MAIN_NOTICE_REACT_CSS, mount: mountMainNoticeReactView },
  'key-guide': { css: KEY_GUIDE_REACT_CSS, mount: mountKeyGuideReactView },
  'main-status': { css: MAIN_STATUS_REACT_CSS, mount: mountMainStatusReactView },
  'reader-status': { css: READER_STATUS_REACT_CSS, mount: mountReaderStatusReactView },
};

let stylesheet: HTMLElement | null = null;
const runtime: NativeUIRuntime = {
  mount(surface, root, model, dispatch) {
    if (!Object.hasOwn(surfaces, surface))
      throw new Error(`Unsupported native UI surface: ${String(surface)}`);
    if (!stylesheet || stylesheet.ownerDocument !== root.ownerDocument || !stylesheet.isConnected) {
      stylesheet?.remove();
      stylesheet = root.ownerDocument.createElementNS('http://www.w3.org/1999/xhtml', 'style');
      stylesheet.id = 'zotero-neo-native-react-style';
      let css = NATIVE_UI_CSS;
      for (const surface of Object.values(surfaces)) css += surface.css;
      stylesheet.textContent = css;
      const customStyle = root.ownerDocument.getElementById(NEO_CUSTOM_STYLE_ID);
      if (customStyle) customStyle.before(stylesheet);
      else root.ownerDocument.documentElement.append(stylesheet);
    }
    return surfaces[surface].mount(root, model, dispatch);
  },
  dispose() {
    try {
      stylesheet?.remove();
    } catch {
      /* Its exact owner document may already have been destroyed. */
    }
    stylesheet = null;
  },
};
globalThis.NeoNativeUI = runtime;
