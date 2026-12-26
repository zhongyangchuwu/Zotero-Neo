import { PREFERENCE_PREFIX } from '../core/preferences';
import { InvalidPaperJSON, paperProfileFiles } from './paper-profile-files';
import { paperProvider } from './paper-provider';
import {
  record,
  SHA256,
  validAnalysis,
  validFixture,
  validIndex,
  validOverrides,
} from './paper-storage-shapes';

const PREF = `${PREFERENCE_PREFIX}.paper-workbench`;
const BYOK = 'byok.v1';
const documentWrites = new Map<string, Promise<void>>();

function isSha256(value: string): boolean {
  return value.length === 64 && SHA256.test(value);
}

function allowedPreference(key: string, value: unknown): value is string {
  if (key === 'theme') return value === 'light' || value === 'dark';
  return value === 'pin' || value === 'jump';
}

function preferenceName(key: string): string {
  if (key !== 'theme' && key !== 'citation-mode')
    throw new Error('Unknown Paper Workbench preference.');
  return `${PREF}.${key}`;
}

/** Privileged, document-scoped IO. The content window never sees profile paths or API keys. */
export function createPaperStorage(owner: Window, docHash: string) {
  if (typeof docHash !== 'string' || !isSha256(docHash))
    throw new Error('Invalid paper document hash.');
  const files = paperProfileFiles(owner, docHash, `${PREF}.exportDirectory`);
  const provider = paperProvider(owner, `${PREF}.${BYOK}`);
  const indexName = `index.${docHash}.json`;
  const overrideName = `overrides.${docHash}.json`;
  const cacheName = `vlm-cache.${docHash}.json`;
  const analysisPrefix = `analysis.${docHash}.`;
  const fixturePrefix = `regression.${docHash.slice(0, 12)}.p`;

  function target(key: string) {
    if (key === indexName || key === overrideName) return { filename: key, hash: null };
    if (typeof key === 'string' && key.startsWith(analysisPrefix) && key.endsWith('.json')) {
      const hash = key.slice(analysisPrefix.length, -5);
      if (isSha256(hash)) return { filename: cacheName, hash };
    }
    throw new Error('Unknown Paper Workbench storage key.');
  }

  async function readCache() {
    const data = await files.read(cacheName);
    if (data === undefined) return {} as Record<string, unknown>;
    const row = record(data);
    const entries = record(row?.entries);
    if (
      row?.version !== 1 ||
      row.docHash !== docHash ||
      !entries ||
      Object.keys(row).some((key) => key !== 'version' && key !== 'docHash' && key !== 'entries') ||
      Object.entries(entries).some(([hash, value]) => !isSha256(hash) || !validAnalysis(value))
    ) {
      throw new Error('Invalid Paper Workbench analysis cache.');
    }
    return entries;
  }

  function serialize(write: () => Promise<void>) {
    const task = (documentWrites.get(files.path) ?? Promise.resolve()).then(write);
    const tail = task.catch(() => {});
    documentWrites.set(files.path, tail);
    void tail.then(() => {
      if (documentWrites.get(files.path) === tail) documentWrites.delete(files.path);
    });
    return task;
  }

  return {
    async hasCurrentIndex(mode: 'quick' | 'precise' = 'precise'): Promise<boolean> {
      await documentWrites.get(files.path);
      try {
        const value = await files.read(indexName);
        const raw = record(value);
        // Do not discard an existing precise index just because its assets were removed.
        return (
          raw?.schemaVersion === '1.0' &&
          (mode === 'quick' || raw.mode !== 'quick') &&
          validIndex(value, docHash)
        );
      } catch (error) {
        if (error instanceof InvalidPaperJSON) return false;
        throw error;
      }
    },
    async read(key: string): Promise<unknown> {
      const { filename, hash } = target(key);
      await documentWrites.get(files.path);
      if (hash) {
        const analysis = (await readCache())[hash];
        if (!validAnalysis(analysis)) return null;
        await provider.assertCacheText(analysis.text);
        return analysis;
      }
      const value = await files.read(filename);
      if (value === undefined) return null;
      if (
        filename === indexName ? !validIndex(value, docHash, true) : !validOverrides(value, docHash)
      )
        throw new Error('Invalid Paper Workbench document file.');
      return value;
    },
    async write(key: string, value: unknown, signal?: AbortSignal): Promise<void> {
      const { filename, hash } = target(key);
      if (hash) {
        if (!validAnalysis(value)) throw new Error('Invalid Paper Workbench analysis.');
        await serialize(async () => {
          await provider.assertCacheText(value.text);
          const entries = await readCache();
          entries[hash] = value;
          await files.write(cacheName, { version: 1, docHash, entries });
        });
        return;
      }
      if (filename === indexName ? !validIndex(value, docHash) : !validOverrides(value, docHash))
        throw new Error('Invalid Paper Workbench document file.');
      await serialize(() => files.write(filename, value, signal));
    },
    async readPreference(key: string): Promise<unknown> {
      if (key === BYOK) return provider.readPreference();
      const value = Services.prefs.getStringPref(preferenceName(key), '');
      return allowedPreference(key, value) ? value : null;
    },
    async writePreference(key: string, value: unknown): Promise<void> {
      if (key === BYOK) return provider.writePreference(value);
      const name = preferenceName(key);
      if (!allowedPreference(key, value)) throw new Error('Invalid Paper Workbench preference.');
      Services.prefs.setStringPref(name, value);
      if (Services.prefs.getStringPref(name, '') !== value)
        throw new Error('Could not save the Paper Workbench preference.');
    },
    async exportFixture(filename: string, value: unknown): Promise<boolean> {
      if (
        typeof filename !== 'string' ||
        !filename.startsWith(fixturePrefix) ||
        !filename.endsWith('.json')
      )
        throw new Error('Invalid Paper Workbench export filename.');
      const number = filename.slice(fixturePrefix.length, -5);
      const page = Number(number);
      if (
        !Number.isSafeInteger(page) ||
        page < 1 ||
        String(page) !== number ||
        !validFixture(value, docHash, page - 1)
      )
        throw new Error('Invalid Paper Workbench fixture.');
      return files.exportFixture(filename, value);
    },
    request: provider.request,
  };
}
