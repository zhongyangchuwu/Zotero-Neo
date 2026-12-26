import type { WorkbenchServices } from './model.ts';

export class ByokError extends Error {}

export type Provider = 'openai' | 'gemini';
export type Mode = 'read' | 'refine' | 'equation';
export type Settings = {
  provider: Provider;
  baseUrl: string;
  apiKey: string;
  model: string;
  inputRate: number | null;
  outputRate: number | null;
};
export type Usage = { input: number; output: number };
export type Result = { text: string; usage: Usage | null };
export type Request = {
  prompt: string;
  image: string;
  width: number;
  height: number;
  endpoint: URL;
  settings: Settings;
  mode: Mode;
  maxOutput: number;
};

export const STORED_KEY = '••••••••';
export const BYOK_PREFERENCES_KEY = 'byok.v1';
export const PNG_PREFIX = 'data:image/png;base64,';
export const MAX_RESULT_LENGTH = 250_000;
export const defaults: Record<Provider, { baseUrl: string; model: string; label: string }> = {
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini', label: 'OpenAI' },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-flash',
    label: 'Gemini',
  },
};

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function nonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function tokens(value: unknown): value is number {
  return nonnegative(value) && Number.isSafeInteger(value);
}

export async function loadByokSettings(host: WorkbenchServices): Promise<Settings> {
  let saved;
  try {
    saved = record(await host.preferences.read(BYOK_PREFERENCES_KEY));
  } catch {
    throw new ByokError('Could not read local BYOK settings.');
  }
  const provider = saved?.provider === 'gemini' ? 'gemini' : 'openai';
  return {
    provider,
    baseUrl: typeof saved?.baseUrl === 'string' ? saved.baseUrl : defaults[provider].baseUrl,
    model: typeof saved?.model === 'string' ? saved.model : defaults[provider].model,
    apiKey: typeof saved?.apiKey === 'string' ? saved.apiKey : '',
    inputRate: nonnegative(saved?.inputRate) ? saved.inputRate : null,
    outputRate: nonnegative(saved?.outputRate) ? saved.outputRate : null,
  };
}

function cost(input: number, output: number, settings: Settings): string {
  if (settings.inputRate === null || settings.outputRate === null)
    return 'not estimated (set USD rates in settings)';
  const total =
    (input / 1_000_000) * settings.inputRate + (output / 1_000_000) * settings.outputRate;
  return total > 0 && total < 0.000001 ? '< $0.000001' : `$${total.toFixed(6)}`;
}

export function requestEstimate(request: Request) {
  // Deliberately model-independent: no token-count API is called during preview.
  const tiles = Math.ceil(request.width / 512) * Math.ceil(request.height / 512);
  const input = Math.ceil(new TextEncoder().encode(request.prompt).length / 4) + 256 * tiles;
  return `Estimated input: ~${input.toLocaleString()} tokens · Output limit: ${request.maxOutput.toLocaleString()} tokens · Estimated cost at limit: ${cost(input, request.maxOutput, request.settings)}.`;
}

export function usageText(usage: Usage | null, settings: Settings) {
  if (!usage) return 'Provider did not report actual token usage.';
  return `Actual usage: ${usage.input.toLocaleString()} input · ${usage.output.toLocaleString()} output tokens. Estimated cost at your rates: ${cost(usage.input, usage.output, settings)}.`;
}

export function endpointFor({ baseUrl, provider, model }: Settings): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ByokError('Enter an absolute Base URL.');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new ByokError('Use HTTPS, or HTTP on localhost for a local provider.');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ByokError('Base URL cannot contain credentials, a query string, or a fragment.');
  }
  if (!model || !/^[\w./:-]+$/.test(model)) throw new ByokError('Enter a valid Model identifier.');
  const path = url.pathname.replace(/\/+$/, '');
  if (provider === 'openai') {
    url.pathname = path.endsWith('/chat/completions') ? path : `${path}/chat/completions`;
  } else {
    const geminiModel = model.replace(/^models\//, '');
    if (!/^[\w.-]+$/.test(geminiModel))
      throw new ByokError('Use a Gemini model name, such as gemini-2.5-flash.');
    url.pathname = `${path}/models/${geminiModel}:streamGenerateContent`;
    url.searchParams.set('alt', 'sse');
  }
  return url;
}

async function* serverEvents(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let data: string[] = [];
  let size = 0;
  let eof = false;
  function lineEvent(line: string): string | undefined {
    if (!line) {
      const event = data.length ? data.join('\n') : undefined;
      data = [];
      size = 0;
      return event;
    }
    if (line !== 'data' && !line.startsWith('data:')) return;
    const text = line.slice(5).replace(/^ /, '');
    size += text.length + 1;
    if (size > 2_000_000) throw new ByokError('A provider event was too large.');
    data.push(text);
  }
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    while (!eof) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      eof = chunk.done;
      pending += decoder.decode(chunk.value, { stream: !eof });
      // Leave a trailing CR pending until we know whether an LF follows it.
      const lines = pending.split(eof ? /\r\n|\n|\r/ : /\r\n|\n|\r(?!$)/);
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const event = lineEvent(line);
        if (event !== undefined) yield event;
      }
      if (pending.length > 2_000_000) throw new ByokError('A provider event was too large.');
    }
    if (pending) lineEvent(pending);
    const event = lineEvent('');
    if (event !== undefined) yield event;
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!eof) cancel();
    reader.releaseLock();
  }
}

function visibleText(text: string, key: string, complete = false) {
  if (!key) return text;
  if (text.includes(key))
    throw new ByokError('The provider returned sensitive data. Nothing was saved.');
  // Keep any currently incomplete key prefix out of the live preview between chunks.
  const start = Math.max(0, text.length - key.length + 1);
  for (let i = text.indexOf(key[0], start); i !== -1; i = text.indexOf(key[0], i + 1)) {
    if (key.startsWith(text.slice(i)) && (!complete || i <= text.length - 4))
      return text.slice(0, i);
  }
  return text;
}

export async function requestProvider(
  request: Request,
  signal: AbortSignal,
  update: (result: Result) => void,
  transport?: WorkbenchServices['providerRequest'],
): Promise<Result> {
  const { settings, endpoint, prompt, image, maxOutput, mode } = request;
  const openai = settings.provider === 'openai';
  const body = JSON.stringify(
    openai
      ? {
          model: settings.model,
          stream: true,
          stream_options: { include_usage: true },
          max_completion_tokens: maxOutput,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: image, detail: 'high' } },
              ],
            },
          ],
          ...(mode === 'refine' ? { response_format: { type: 'json_object' } } : {}),
        }
      : {
          contents: [
            {
              role: 'user',
              parts: [
                { text: prompt },
                { inlineData: { mimeType: 'image/png', data: image.slice(PNG_PREFIX.length) } },
              ],
            },
          ],
          generationConfig: {
            maxOutputTokens: maxOutput,
            ...(mode === 'refine' ? { responseMimeType: 'application/json' } : {}),
          },
        },
  );
  let response: Response;
  const key = settings.apiKey === STORED_KEY ? '' : settings.apiKey;
  try {
    signal.throwIfAborted();
    response = transport
      ? await transport(endpoint.href, body, signal)
      : await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            ...(openai ? { Authorization: `Bearer ${key}` } : { 'x-goog-api-key': key }),
          },
          body,
          signal,
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
        });
  } catch {
    signal.throwIfAborted();
    throw new ByokError(
      transport
        ? 'The host could not send this provider request. Check your BYOK settings.'
        : 'Could not reach the provider. Check the Base URL, browser cross-origin access, and redirects.',
    );
  }
  if (signal.aborted || !response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    throw new ByokError(`Provider request failed (HTTP ${response.status}).`);
  }
  const mimeType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (mimeType !== 'text/event-stream') {
    void response.body.cancel().catch(() => {});
    throw new ByokError('The provider did not return an event stream.');
  }
  let complete = false;
  let stopped = false;
  let text = '';
  let usage: Usage | null = null;
  try {
    for await (const event of serverEvents(response.body, signal)) {
      signal.throwIfAborted();
      const payload = event.trim();
      if (!payload) continue;
      if (payload === '[DONE]') {
        complete = true;
        break;
      }
      let data: Record<string, unknown> | undefined;
      try {
        data = record(JSON.parse(payload));
      } catch {
        throw new ByokError('The provider returned an invalid stream event.');
      }
      if (!data || data.error) throw new ByokError('The provider reported an error in the stream.');
      let delta = '';
      let reported: Usage | null = null;
      if (openai) {
        const choice = Array.isArray(data.choices) ? record(data.choices[0]) : undefined;
        const content = record(choice?.delta);
        if (content?.refusal) throw new ByokError('The provider declined this request.');
        if (typeof content?.content === 'string') delta = content.content;
        if (choice?.finish_reason === 'stop') complete = true;
        else if (typeof choice?.finish_reason === 'string') stopped = true;
        const count = record(data.usage);
        if (tokens(count?.prompt_tokens) && tokens(count?.completion_tokens))
          reported = { input: count.prompt_tokens, output: count.completion_tokens };
      } else {
        const candidate = Array.isArray(data.candidates) ? record(data.candidates[0]) : undefined;
        const parts = record(candidate?.content)?.parts;
        if (Array.isArray(parts)) {
          for (const value of parts) {
            const part = record(value);
            if (!part?.thought && typeof part?.text === 'string') delta += part.text;
          }
        }
        if (record(data.promptFeedback)?.blockReason)
          throw new ByokError('The provider declined this request.');
        if (candidate?.finishReason === 'STOP') complete = true;
        else if (typeof candidate?.finishReason === 'string') stopped = true;
        const count = record(data.usageMetadata);
        if (tokens(count?.promptTokenCount)) {
          const input = count.promptTokenCount;
          if (tokens(count.candidatesTokenCount))
            reported = {
              input,
              output:
                count.candidatesTokenCount +
                (tokens(count.thoughtsTokenCount) ? count.thoughtsTokenCount : 0),
            };
          else if (tokens(count.totalTokenCount) && count.totalTokenCount >= input)
            reported = { input, output: count.totalTokenCount - input };
        }
      }
      if (stopped) break;
      if (delta || reported) {
        text += delta;
        if (text.length > MAX_RESULT_LENGTH)
          throw new ByokError('The provider response was too large.');
        usage = reported ?? usage;
        update({ text: visibleText(text, key), usage });
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ByokError) throw error;
    throw new ByokError('The provider stream could not be read.');
  }
  signal.throwIfAborted();
  if (stopped)
    throw new ByokError(
      'The provider stopped before completing the response (output limit or provider policy).',
    );
  if (!complete || !text.trim())
    throw new ByokError('The provider stream ended before a complete response arrived.');
  return { text: visibleText(text, key, true), usage };
}
