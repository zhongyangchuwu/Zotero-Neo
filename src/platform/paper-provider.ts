import { onlyKeys, record } from './paper-storage-shapes';

type Provider = 'openai' | 'gemini';
type Settings = {
  provider: Provider;
  baseUrl: string;
  model: string;
  inputRate: number | null;
  outputRate: number | null;
};
type ProviderWindow = Window & Pick<typeof globalThis, 'URL' | 'TextDecoder' | 'DOMException'>;

const MASK = '••••••••';
const LOGIN_ORIGIN = 'chrome://zotero';
const LOGIN_REALM = 'Zotero Neo Paper Workbench BYOK';
const SETTING_KEYS = ['provider', 'baseUrl', 'model', 'inputRate', 'outputRate'];
const PNG_PREFIX = 'data:image/png;base64,';
const MAX_IMAGE = 2 * 1024 * 1024 - PNG_PREFIX.length;
const MAX_BODY = 3 * 1024 * 1024;
const MAX_EVENT = 2_000_000;
const MAX_STREAM = 16 * 1024 * 1024;

type AsyncLoginManager = {
  searchLoginsAsync(match: { origin: string; httpRealm: string }): Promise<nsILoginInfo[]>;
  addLoginAsync(login: nsILoginInfo): Promise<unknown>;
  modifyLoginAsync(oldLogin: nsILoginInfo, next: nsILoginInfo): Promise<void>;
  removeLoginAsync(login: nsILoginInfo): Promise<void>;
};

function rate(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

function settings(value: Record<string, unknown>): Settings {
  const { provider, baseUrl, model, inputRate, outputRate } = value;
  if (
    (provider !== 'openai' && provider !== 'gemini') ||
    typeof baseUrl !== 'string' ||
    baseUrl.length > 2048 ||
    baseUrl !== baseUrl.trim() ||
    !/^https?:\/\//i.test(baseUrl) ||
    /[\u0000-\u0020\u007f\\?#]/.test(baseUrl) ||
    typeof model !== 'string' ||
    !model.length ||
    model.length > 256 ||
    /[^\w./:-]/.test(model) ||
    !rate(inputRate) ||
    !rate(outputRate)
  ) {
    throw new Error('Invalid Paper Workbench provider settings.');
  }
  return { provider, baseUrl, model, inputRate, outputRate };
}

/** Keep this URL derivation in lockstep with the destinations disclosed in reader-ui/byok.ts. */
function endpoint(win: ProviderWindow, { baseUrl, provider, model }: Settings): string {
  let url: URL;
  try {
    url = new win.URL(baseUrl);
  } catch {
    throw new Error('Enter an absolute provider Base URL.');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Use HTTPS or loopback HTTP without URL credentials, a query, or a fragment.');
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (provider === 'openai') {
    url.pathname = path.endsWith('/chat/completions') ? path : `${path}/chat/completions`;
  } else {
    const name = model.replace(/^models\//, '');
    if (!name || /[^\w.-]/.test(name)) throw new Error('Invalid Gemini model identifier.');
    url.pathname = `${path}/models/${name}:streamGenerateContent`;
    url.searchParams.set('alt', 'sse');
  }
  return url.href;
}

function outputLimit(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 4096;
}

function isPng(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length <= MAX_IMAGE &&
    value.startsWith('iVBORw0KGgo') &&
    !/[^a-zA-Z0-9+/=]/.test(value)
  );
}

function validBody(body: string, { provider, model }: Settings): boolean {
  if (typeof body !== 'string' || body.length > MAX_BODY) return false;
  let row: Record<string, unknown> | undefined;
  try {
    row = record(JSON.parse(body));
  } catch {
    return false;
  }
  if (!row) return false;
  if (provider === 'openai') {
    const stream = record(row.stream_options);
    const format = record(row.response_format);
    if (
      !onlyKeys(row, [
        'model',
        'stream',
        'stream_options',
        'max_completion_tokens',
        'messages',
        'response_format',
      ]) ||
      row.model !== model ||
      row.stream !== true ||
      !stream ||
      !onlyKeys(stream, ['include_usage']) ||
      stream.include_usage !== true ||
      !outputLimit(row.max_completion_tokens) ||
      (row.response_format !== undefined &&
        (!format || !onlyKeys(format, ['type']) || format.type !== 'json_object')) ||
      !Array.isArray(row.messages) ||
      row.messages.length !== 1
    )
      return false;
    const message = record(row.messages[0]);
    if (
      !message ||
      !onlyKeys(message, ['role', 'content']) ||
      message.role !== 'user' ||
      !Array.isArray(message.content) ||
      message.content.length !== 2
    )
      return false;
    const text = record(message.content[0]);
    const image = record(message.content[1]);
    const source = record(image?.image_url);
    return (
      !!text &&
      onlyKeys(text, ['type', 'text']) &&
      text.type === 'text' &&
      typeof text.text === 'string' &&
      !!image &&
      onlyKeys(image, ['type', 'image_url']) &&
      image.type === 'image_url' &&
      !!source &&
      onlyKeys(source, ['url', 'detail']) &&
      source.detail === 'high' &&
      typeof source.url === 'string' &&
      source.url.startsWith(PNG_PREFIX) &&
      isPng(source.url.slice(PNG_PREFIX.length))
    );
  }
  const config = record(row.generationConfig);
  if (
    !onlyKeys(row, ['contents', 'generationConfig']) ||
    !config ||
    !onlyKeys(config, ['maxOutputTokens', 'responseMimeType']) ||
    !outputLimit(config.maxOutputTokens) ||
    (config.responseMimeType !== undefined && config.responseMimeType !== 'application/json') ||
    !Array.isArray(row.contents) ||
    row.contents.length !== 1
  )
    return false;
  const message = record(row.contents[0]);
  if (
    !message ||
    !onlyKeys(message, ['role', 'parts']) ||
    message.role !== 'user' ||
    !Array.isArray(message.parts) ||
    message.parts.length !== 2
  )
    return false;
  const text = record(message.parts[0]);
  const image = record(message.parts[1]);
  const source = record(image?.inlineData);
  return (
    !!text &&
    onlyKeys(text, ['text']) &&
    typeof text.text === 'string' &&
    !!image &&
    onlyKeys(image, ['inlineData']) &&
    !!source &&
    onlyKeys(source, ['mimeType', 'data']) &&
    source.mimeType === 'image/png' &&
    isPng(source.data)
  );
}

function containsSecret(value: unknown, key: string): boolean {
  const pending = [value];
  while (pending.length) {
    const current = pending.pop();
    if (typeof current === 'string' && current.includes(key)) return true;
    if (Array.isArray(current)) {
      for (const child of current) pending.push(child);
    } else {
      const row = record(current);
      if (row) {
        for (const field in row) {
          if (field.includes(key)) return true;
          pending.push(row[field]);
        }
      }
    }
  }
  return false;
}

function messageDelta(row: Record<string, unknown>, provider: Provider): string {
  if (provider === 'openai') {
    const choice = Array.isArray(row.choices) ? record(row.choices[0]) : undefined;
    const text = record(choice?.delta)?.content;
    return typeof text === 'string' ? text : '';
  }
  const candidate = Array.isArray(row.candidates) ? record(row.candidates[0]) : undefined;
  const parts = record(candidate?.content)?.parts;
  let text = '';
  if (Array.isArray(parts)) {
    for (const value of parts) {
      const part = record(value);
      if (!part?.thought && typeof part?.text === 'string') text += part.text;
    }
  }
  return text;
}

async function readEvents(
  window: ProviderWindow,
  stream: ReadableStream<Uint8Array>,
  provider: Provider,
  key: string,
  signal: AbortSignal,
  onChunk: (chunk: string) => void,
) {
  const reader = stream.getReader();
  const decoder = new window.TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let bytes = 0;
  let event = '';
  let textTail = '';
  let eof = false;

  function dispatch() {
    if (!event) return false;
    const payload = event.trim();
    event = '';
    if (!payload) return false;
    const done = payload === '[DONE]';
    if (!done) {
      const parsed = record(JSON.parse(payload));
      if (!parsed || parsed.error || payload.includes(key) || containsSecret(parsed, key))
        throw new Error('Invalid or unsafe provider event.');
      // Providers can split a single credential across separate JSON text deltas too.
      const delta = messageDelta(parsed, provider);
      if (delta) {
        const joined = textTail + delta;
        if (joined.includes(key)) throw new Error('Unsafe provider content.');
        if (key.length > 1) textTail = joined.slice(1 - key.length);
      }
    }
    if (signal.aborted) throw new Error('Aborted');
    // Reframe validated data only: comments, IDs and retry fields are never sent to content.
    onChunk(payload.replace(/^/gm, 'data: ') + '\n\n');
    return done;
  }

  function line(line: string) {
    if (!line) return dispatch();
    if (line === 'data' || line.startsWith('data:')) {
      event += line.slice(5).replace(/^ /, '') + '\n';
      if (event.length > MAX_EVENT) throw new Error('Provider event is too large.');
    }
    return false;
  }

  try {
    while (!eof) {
      const chunk = await reader.read();
      eof = chunk.done;
      bytes += chunk.value?.byteLength ?? 0;
      if (bytes > MAX_STREAM || signal.aborted) throw new Error('Provider stream interrupted.');
      pending += decoder.decode(chunk.value, { stream: !eof });
      // Keep a final CR pending so a split CRLF is seen as one line ending.
      const lines = pending.split(eof ? /\r\n|\n|\r/ : /\r\n|\n|\r(?=[\s\S])/);
      pending = lines.pop() ?? '';
      for (const piece of lines) if (line(piece)) return;
      if (pending.length > MAX_EVENT) throw new Error('Provider event is too large.');
    }
    if (pending) line(pending);
    dispatch();
  } finally {
    if (!eof) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Shared across all open documents, since preference and login-manager state is profile-wide.
let preferenceAccess = Promise.resolve();

function serializePreference<T>(operation: () => Promise<T>): Promise<T> {
  const next = preferenceAccess.then(operation);
  preferenceAccess = next.then(
    () => {},
    () => {},
  );
  return next;
}

export function paperProvider(owner: Window, preference: string) {
  const window = owner as ProviderWindow;

  async function existingLogin() {
    try {
      const logins = Services.logins as unknown as AsyncLoginManager;
      const matches = await logins.searchLoginsAsync({
        origin: LOGIN_ORIGIN,
        httpRealm: LOGIN_REALM,
      });
      if (matches.length > 1) throw new Error('Duplicate credential records.');
      return matches[0];
    } catch {
      throw new Error('Could not read the Paper Workbench credential.');
    }
  }

  function loginScope(provider: Provider, url: string): string {
    return `${provider} ${url}`;
  }

  async function current() {
    const raw = Services.prefs.getStringPref(preference, '');
    if (!raw) return null;
    let saved: Record<string, unknown> | undefined;
    try {
      saved = record(JSON.parse(raw));
    } catch {
      throw new Error('Invalid saved Paper Workbench provider settings.');
    }
    if (!saved || !onlyKeys(saved, SETTING_KEYS))
      throw new Error('Invalid saved Paper Workbench provider settings.');
    const config = settings(saved);
    const url = endpoint(window, config);
    const login = await existingLogin();
    const key = login?.username === loginScope(config.provider, url) ? login.password : '';
    return { config, url, key };
  }

  async function save(value: unknown) {
    const row = record(value);
    if (
      !row ||
      !onlyKeys(row, [...SETTING_KEYS, 'apiKey']) ||
      (row.apiKey !== null && typeof row.apiKey !== 'string')
    )
      throw new Error('Invalid Paper Workbench provider settings.');
    const config = settings(row);
    const url = endpoint(window, config);
    const scope = loginScope(config.provider, url);
    const prior = await existingLogin();
    const preserve = row.apiKey === MASK;
    if (preserve && (!prior?.password || prior.username !== scope))
      throw new Error('Enter the API key again for the new provider or endpoint.');
    let key = preserve ? prior!.password : row.apiKey;
    if (key === null) {
      const input = { value: '' };
      if (
        !Services.prompt.promptPassword(
          owner as unknown as Parameters<typeof Services.prompt.promptPassword>[0],
          'Zotero Neo · BYOK',
          `API key for ${url}`,
          input,
        )
      )
        throw new Error('API key entry cancelled.');
      key = input.value.trim();
      if (!key) throw new Error('Enter an API key.');
    }
    if (key.length > 4096 || /[^!-~]/.test(key)) throw new Error('Invalid API key.');
    for (const secret of [key, prior?.password]) {
      if (
        secret &&
        (config.baseUrl.includes(secret) || url.includes(secret) || config.model.includes(secret))
      )
        throw new Error('The Base URL and Model must not contain an API key.');
    }
    const prefs = Services.prefs;
    const previous = prefs.getStringPref(preference, '');
    const next = JSON.stringify(config);
    try {
      prefs.setStringPref(preference, next);
      if (prefs.getStringPref(preference, '') !== next)
        throw new Error('Provider preference did not persist.');
      const logins = Services.logins as unknown as AsyncLoginManager;
      if (!preserve) {
        if (key) {
          const classes = Components.classes as unknown as typeof Cc;
          const login = classes['@mozilla.org/login-manager/loginInfo;1'].createInstance(
            Components.interfaces.nsILoginInfo,
          );
          // nsILoginInfo uses a null form action for a realm login.
          login.init(LOGIN_ORIGIN, null as unknown as string, LOGIN_REALM, scope, key, '', '');
          if (prior) await logins.modifyLoginAsync(prior, login);
          else await logins.addLoginAsync(login);
        } else if (prior) {
          await logins.removeLoginAsync(prior);
        }
      }
    } catch {
      try {
        if (previous) prefs.setStringPref(preference, previous);
        else prefs.clearUserPref(preference);
      } catch {
        // Even if rollback is unavailable, a login only authorizes its recorded scope.
      }
      throw new Error('Could not save Paper Workbench provider settings.');
    }
  }

  function ensureActive(signal: AbortSignal) {
    if (signal.aborted) throw new window.DOMException('Provider request aborted.', 'AbortError');
  }

  return {
    async readPreference(): Promise<unknown> {
      const state = await serializePreference(current);
      return state && { ...state.config, apiKey: state.key ? MASK : '' };
    },
    writePreference(value: unknown): Promise<void> {
      return serializePreference(() => save(value));
    },
    async assertCacheText(text: string): Promise<void> {
      const key = (await serializePreference(current))?.key;
      if (key && text.includes(key)) throw new Error('The analysis cannot contain an API key.');
    },
    async request(
      url: string,
      body: string,
      signal: AbortSignal,
      onChunk: (chunk: string) => void,
    ) {
      ensureActive(signal);
      const state = await serializePreference(current);
      ensureActive(signal);
      if (!state?.key) throw new Error('Save an API key before sending a provider request.');
      if (url !== state.url)
        throw new Error('The requested endpoint does not match saved provider settings.');
      if (!validBody(body, state.config) || body.includes(state.key))
        throw new Error('Invalid Paper Workbench provider request.');
      const { provider } = state.config;
      let response: Response;
      try {
        response = await owner.fetch(state.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            ...(provider === 'openai'
              ? { Authorization: `Bearer ${state.key}` }
              : { 'x-goog-api-key': state.key }),
          },
          body,
          signal,
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
        });
      } catch {
        ensureActive(signal);
        throw new Error('Could not reach the provider. Check the Base URL and redirects.');
      }
      if (
        signal.aborted ||
        !response.ok ||
        !response.body ||
        response.redirected ||
        response.url !== state.url ||
        response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !==
          'text/event-stream'
      ) {
        void response.body?.cancel().catch(() => {});
        ensureActive(signal);
        if (!response.ok) throw new Error(`Provider request failed (HTTP ${response.status}).`);
        throw new Error('The provider did not return a direct event stream.');
      }
      try {
        await readEvents(window, response.body, provider, state.key, signal, onChunk);
      } catch {
        ensureActive(signal);
        throw new Error('The provider stream was invalid, interrupted, or unsafe.');
      }
      ensureActive(signal);
    },
  };
}
