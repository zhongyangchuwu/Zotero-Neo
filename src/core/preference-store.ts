import type { PreferenceReader, PreferenceWriter } from './preferences';

export interface ObservablePreferenceReader extends PreferenceReader {
  observe(key: string, listener: () => void): () => void;
}

export type PreferenceStore = PreferenceWriter & ObservablePreferenceReader;
