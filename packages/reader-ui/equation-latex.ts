import { equationKey } from '../../src/core/equation-cache.ts';
import { PAPER_ANALYSIS_VERSION } from '../../src/core/paper-port.ts';
import type { LibraryHost, VisualRef } from '../../src/core/visual-library.ts';
import { action, createByokDialog, element, status, type ByokSection } from './byok-dialog.ts';
import { preparePreviewPng, type ByokPng } from './byok-image.ts';
import {
  ByokError,
  PNG_PREFIX,
  STORED_KEY,
  defaults,
  endpointFor,
  loadByokSettings,
  requestEstimate,
  requestProvider,
  usageText,
  type Request,
  type Result,
  type Settings,
} from './byok-provider.ts';
import { cachedEquation, cleanEquationLatex } from './equation-latex-result.ts';
import type { Box, VisualItem, WorkbenchServices } from './model.ts';

const prompt = [
  'Transcribe only the mathematical equation in this cropped PNG to LaTeX.',
  'Preserve symbols, indices, exponents, fractions, and line alignment. Use braced operands.',
  'For multiple lines of the same equation use an aligned environment. Omit printed equation numbers.',
  'Return one complete math expression, with no explanation, Markdown, or outer math delimiters.',
  'If the equation is unreadable, return no text instead of guessing.',
].join(' ');

interface EquationOptions {
  section: ByokSection;
  item: VisualItem;
  docHash: string;
  services: WorkbenchServices;
  loadSettings(): Promise<Settings>;
  preview(box: Box, signal: AbortSignal): Promise<ByokPng>;
  editSettings?(): void;
}

export function showEquationLatex({
  section,
  item,
  docHash,
  services,
  loadSettings,
  preview,
  editSettings,
}: EquationOptions) {
  const { body, footer, signal } = section;
  const { subjectBox } = item;
  if (item.kind !== 'equation' || !subjectBox) {
    status(section, 'A local equation crop is required to extract LaTeX.', true);
    return;
  }
  const edit = editSettings && action('Edit BYOK settings', editSettings);
  if (edit) footer.append(edit);
  status(section, 'Checking the local cache. No request has been sent.');

  const output = element('pre', undefined, 'pvi-byok-equation-output');
  output.dataset.equationOutput = '';
  output.setAttribute('aria-label', 'Equation LaTeX');
  output.hidden = true;
  const metered = element('p', undefined, 'pvi-byok-metered');

  function resultControls(result: Result, config?: Settings) {
    output.hidden = false;
    output.textContent = result.text;
    metered.textContent = config
      ? usageText(result.usage, config)
      : result.usage
        ? `0 new tokens · no new charge. Previous usage: ${result.usage.input.toLocaleString()} input · ${result.usage.output.toLocaleString()} output tokens.`
        : '0 new tokens · no new charge.';
    const copy = (label: string, text: string) =>
      action(label, () => {
        if (signal.aborted) return;
        void (async () => {
          try {
            if (services.copyText) await services.copyText(text);
            else if (!services.providerRequest) await navigator.clipboard.writeText(text);
            else throw new ByokError('Clipboard access is unavailable.');
            status(section, 'LaTeX copied.');
          } catch {
            status(section, 'Could not copy LaTeX. You can select the text to copy it.', true);
          }
        })();
      });
    footer.append(
      copy('Copy inline LaTeX', `$${result.text.replace(/\s*\r?\n\s*/g, ' ')}$`),
      copy('Copy block LaTeX', `$$\n${result.text}\n$$`),
    );
  }

  void (async () => {
    const key = await equationKey(docHash, item, crypto.subtle);
    signal.throwIfAborted();
    let unavailable = false;
    let cached: Result | null = null;
    try {
      cached = cachedEquation(await services.json.read(key));
    } catch {
      unavailable = true;
    }
    signal.throwIfAborted();
    if (cached) {
      body.append(output, metered);
      resultControls(cached);
      status(section, 'Loaded from local cache. No request sent.');
      return;
    }

    const config = await loadSettings();
    if (signal.aborted) {
      config.apiKey = '';
      return;
    }
    signal.addEventListener(
      'abort',
      () => {
        config.apiKey = '';
      },
      { once: true },
    );
    const configured = Boolean(
      config.apiKey && (services.providerRequest || config.apiKey !== STORED_KEY),
    );
    if (!configured) {
      status(
        section,
        edit
          ? 'Add an API key in BYOK settings to send this crop. No request has been sent.'
          : 'Open Paper Workbench in the Reader and set an API key in BYOK settings, then reopen this dialog. No request has been sent.',
      );
      return;
    }

    const endpoint = endpointFor(config);
    status(section, 'Preparing the local equation preview. No request has been sent.');
    const crop = await preview(subjectBox, signal);
    signal.throwIfAborted();
    const { image, width, height, pngBytes, encodedBytes } = crop;
    const request: Request = {
      prompt,
      image,
      width,
      height,
      endpoint,
      settings: config,
      mode: 'equation',
      maxOutput: 2_048,
    };
    const details = element('details', undefined, 'pvi-byok-payload');
    details.open = true;
    const cropImage = element('img');
    cropImage.alt = 'The exact equation crop to share';
    cropImage.width = width;
    cropImage.height = height;
    cropImage.src = image;
    details.append(
      element('summary', 'Inspect the exact image and text to share'),
      cropImage,
      element('pre', prompt),
    );
    const destination = element(
      'p',
      `${defaults[config.provider].label} · ${config.model}`,
      'pvi-byok-destination',
    );
    destination.append(element('code', endpoint.href));
    const wireBytes =
      config.provider === 'gemini' ? encodedBytes - PNG_PREFIX.length : encodedBytes;
    const size = element(
      'p',
      `PNG size: ${pngBytes.toLocaleString()} bytes · Encoded image: ${wireBytes.toLocaleString()} bytes.`,
      'pvi-byok-muted',
    );
    const estimate = element('p', requestEstimate(request));
    estimate.title =
      'Offline approximation: UTF-8 text bytes ÷ 4 plus 256 tokens per 512-pixel image tile. Actual tokenization varies by model.';
    body.append(
      element(
        'p',
        `Only this ${width} × ${height} equation PNG and the transcription instruction will be sent. No full page, caption, or surrounding discussion is attached.`,
      ),
      destination,
      size,
      estimate,
      details,
      output,
      metered,
    );

    async function sendConfirmed() {
      if (signal.aborted || send.disabled) return;
      send.disabled = true;
      if (edit) edit.disabled = true;
      status(section, 'Request sent. Waiting for the provider…');
      let streamed: Result | undefined;
      let frame = 0;
      function cancelFrame() {
        cancelAnimationFrame(frame);
      }
      signal.addEventListener('abort', cancelFrame, { once: true });
      try {
        const final = await requestProvider(
          request,
          signal,
          (update) => {
            if (!streamed) status(section, 'Streaming LaTeX…');
            streamed = update;
            if (frame) return;
            frame = requestAnimationFrame(() => {
              frame = 0;
              if (signal.aborted || !streamed) return;
              output.hidden = !streamed.text;
              output.textContent = streamed.text;
              if (streamed.usage) metered.textContent = usageText(streamed.usage, config);
            });
          },
          services.providerRequest?.bind(services),
        );
        signal.throwIfAborted();
        cancelFrame();
        const result = { ...final, text: cleanEquationLatex(final.text) };
        config.apiKey = '';
        output.hidden = false;
        output.textContent = result.text;
        status(section, 'Response complete. Saving local cache…');
        let saved = true;
        try {
          await services.json.write(key, { version: PAPER_ANALYSIS_VERSION, ...result });
        } catch {
          saved = false;
        }
        if (signal.aborted) return;
        send.remove();
        resultControls(result, config);
        status(
          section,
          saved ? 'LaTeX saved locally.' : 'LaTeX is ready. Could not save it to local cache.',
          !saved,
        );
      } catch (error) {
        if (signal.aborted) return;
        output.hidden = true;
        output.textContent = '';
        metered.textContent = '';
        send.disabled = false;
        status(
          section,
          error instanceof ByokError ? error.message : 'Could not extract LaTeX.',
          true,
        );
      } finally {
        cancelFrame();
        signal.removeEventListener('abort', cancelFrame);
        if (edit) edit.disabled = false;
      }
    }

    const send = action('Send to provider', () => void sendConfirmed(), true);
    footer.append(send);
    status(
      section,
      unavailable
        ? 'Local cache was unavailable. Review the payload before sending.'
        : 'Review the payload before sending. No request has been sent.',
    );
  })().catch((error) => {
    status(
      section,
      error instanceof ByokError
        ? error.message
        : 'Could not prepare the local equation preview. No request has been sent.',
      true,
    );
  });
}

export function openLibraryLatex(
  root: HTMLElement,
  host: LibraryHost,
  ref: VisualRef,
  item: VisualItem,
  signal: AbortSignal,
): () => void {
  const dialog = createByokDialog(root, signal, true);
  const section = dialog.open(`LaTeX for ${item.label}`, true);
  if (!section) return dialog.destroy;
  const equationRef = { paper: ref.paper, item: ref.item };
  const docHash = ref.paper.slice(ref.paper.lastIndexOf(':') + 1);
  if (item.id !== ref.item || !/^[a-f0-9]{64}$/i.test(docHash)) {
    status(section, 'This equation could not be matched to its indexed paper.', true);
    return dialog.destroy;
  }
  try {
    const services = host.equationServices(equationRef);
    showEquationLatex({
      section,
      item,
      docHash,
      services,
      loadSettings: () => loadByokSettings(services),
      preview: (_box, requestSignal) =>
        preparePreviewPng((edge) => host.preview(equationRef, edge, requestSignal), requestSignal),
    });
  } catch {
    status(
      section,
      'Could not prepare the local equation preview. No request has been sent.',
      true,
    );
  }
  return dialog.destroy;
}
