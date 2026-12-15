import type { AppLanguage } from '../../i18n';

export interface SelectionPanelReactModel {
  readonly language: AppLanguage;
  readonly entries: ReadonlyArray<{
    readonly title: string;
    readonly state: 'visible' | 'hidden' | 'unavailable';
    readonly libraryID: number;
    readonly itemID: number;
  }>;
  readonly selected: number;
  readonly footer: string;
}

export type SelectionPanelReactCommand =
  | 'clear'
  | 'close'
  | 'remove'
  | 'refresh'
  | 'reveal'
  | { select: number };
