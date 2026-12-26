import {
  PNG_PREFIX,
  STORED_KEY,
  defaults,
  endpointFor,
  requestProvider,
} from '../packages/reader-ui/byok-provider.ts';

const [flag = '--status', ...extra] = process.argv.slice(2);
const env = process.env;
const provider = env.WORKBENCH_BYOK_PROVIDER ?? 'openai';
const apiKey = env.WORKBENCH_BYOK_API_KEY?.trim() ?? '';
const configured = Boolean(apiKey && apiKey !== STORED_KEY);
const blankPng =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAAD0lEQVR4nGP4jwYYRrYAAID5/wEokJxdAAAAAElFTkSuQmCC';

if (extra.length || !['--status', '--live', '--help'].includes(flag)) {
  console.error('Usage: smoke-workbench-byok.mjs [--status | --live | --help]');
  process.exitCode = 1;
} else if (flag === '--help') {
  console.log(
    'Default / --status: offline only. --live: send one fixed blank PNG and a short prompt (may cost money).',
  );
  console.log(
    'Set WORKBENCH_BYOK_API_KEY for --live. Optional: WORKBENCH_BYOK_PROVIDER (openai or gemini), WORKBENCH_BYOK_BASE_URL, WORKBENCH_BYOK_MODEL.',
  );
} else if (provider !== 'openai' && provider !== 'gemini') {
  console.error('WORKBENCH_BYOK_PROVIDER must be openai or gemini. No request sent.');
  process.exitCode = 1;
} else {
  const settings = {
    provider,
    apiKey,
    baseUrl: env.WORKBENCH_BYOK_BASE_URL ?? defaults[provider].baseUrl,
    model: env.WORKBENCH_BYOK_MODEL ?? defaults[provider].model,
    inputRate: null,
    outputRate: null,
  };
  let endpoint;
  try {
    endpoint = endpointFor(settings);
  } catch {
    console.error('Invalid BYOK endpoint or model configuration. No request sent.');
    process.exitCode = 1;
  }
  if (endpoint) {
    if (flag === '--status') {
      console.log(
        `BYOK ${provider}: valid endpoint configuration; API key ${configured ? 'set' : 'not set'}. Offline status: no request sent.`,
      );
    } else if (!configured) {
      console.error('Set WORKBENCH_BYOK_API_KEY to opt in to a live request. No request sent.');
      process.exitCode = 1;
    } else {
      try {
        await requestProvider(
          {
            settings,
            endpoint,
            width: 16,
            height: 16,
            image: PNG_PREFIX + blankPng,
            prompt: 'Is this image blank? Reply in one word.',
            mode: 'read',
            maxOutput: 256,
          },
          AbortSignal.timeout(20_000),
          () => {},
        );
        console.log(`BYOK ${provider}: complete event stream received.`);
      } catch {
        console.error(`BYOK ${provider}: live probe did not receive a complete event stream.`);
        process.exitCode = 1;
      }
    }
  }
}
