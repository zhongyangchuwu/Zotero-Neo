import type { ActionId } from './actions';

export const BINDING_CONTEXTS = [
  'reader-normal',
  'reader-select',
  'main-normal',
  'main-select',
  'reader-outline',
  'reader-marks',
  'reader-annotations',
  'reader-thumbnails',
  'picker-input',
  'picker-list',
  'plugins-input',
  'plugins-list',
] as const;

export type BindingContext = (typeof BINDING_CONTEXTS)[number];
export type BindingMap = Readonly<Record<string, ActionId>>;
