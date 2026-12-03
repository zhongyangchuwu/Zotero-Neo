import type { PreferenceReader } from './preferences';

export interface PreferenceStore extends PreferenceReader {
  has(key: string): boolean;
  set(key: string, value: boolean | number | string): void;
  clear(key: string): void;
  observe?(key: string, listener: () => void): () => void;
}
