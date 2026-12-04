import type { PreferenceStore } from '../core/preference-store';
import { PREFERENCE_PREFIX } from '../core/preferences';

export class ZoteroPreferenceStore implements PreferenceStore {
  readonly #prefix: string;

  constructor(prefix = PREFERENCE_PREFIX) {
    this.#prefix = prefix;
  }

  #fullKey(key: string): string {
    return `${this.#prefix}.${key}`;
  }

  has(key: string): boolean {
    try {
      return Services.prefs.getPrefType(this.#fullKey(key)) !== 0;
    } catch {
      return false;
    }
  }

  get(key: string, fallback: boolean): boolean;
  get(key: string, fallback: number): number;
  get(key: string, fallback: string): string;
  get(key: string, fallback: boolean | number | string): boolean | number | string {
    if (typeof fallback === 'string') return this.getString(key) ?? fallback;
    try {
      const fullKey = this.#fullKey(key);
      return typeof fallback === 'boolean'
        ? Services.prefs.getBoolPref(fullKey)
        : Services.prefs.getIntPref(fullKey);
    } catch {
      return fallback;
    }
  }

  getString(key: string): string | undefined {
    try {
      return Services.prefs.getStringPref(this.#fullKey(key));
    } catch {
      return undefined;
    }
  }

  set(key: string, value: boolean | number | string): void {
    const fullKey = this.#fullKey(key);
    if (typeof value === 'boolean') {
      Services.prefs.setBoolPref(fullKey, value);
    } else if (typeof value === 'number') {
      Services.prefs.setIntPref(fullKey, value);
    } else {
      Services.prefs.setStringPref(fullKey, value);
    }
  }

  clear(key: string): void {
    Services.prefs.clearUserPref(this.#fullKey(key));
  }

  observe(key: string, listener: () => void): () => void {
    const fullKey = this.#fullKey(key);
    const observer = {
      observe(): void {
        listener();
      },
    };
    Services.prefs.addObserver(fullKey, observer);
    return () => {
      try {
        Services.prefs.removeObserver(fullKey, observer);
      } catch {
        // The preference service may already be shutting down.
      }
    };
  }
}
