import type { AppLanguage } from '../../i18n';

export interface SelectionActionsReactModel {
  language: AppLanguage;
  stage: 'menu' | 'busy' | 'result';
  preview: string;
  actions: string[];
  selected: number;
  message: string;
  resultTitle: string;
  resultText: string;
}

export type SelectionActionsReactCommand = { type: 'activate'; index: number };
