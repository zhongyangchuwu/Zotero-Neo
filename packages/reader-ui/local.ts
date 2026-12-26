import workerSrc from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { mountWorkbench } from './workbench.ts';
import type { PaperInput, WorkbenchHost } from './model.ts';

interface Preset extends Omit<PaperInput, 'detection'> {
  available: boolean;
}
const localFiles = new Map<string, File>();
const api = '/workbench-api';

async function requireOk(response: Response) {
  if (!response.ok) {
    const error = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(error?.error ?? `Local server returned HTTP ${response.status}.`);
  }
  return response;
}

const host: WorkbenchHost = {
  async readPdf(id, signal) {
    const local = localFiles.get(id);
    const data = await (
      local ??
      (await requireOk(await fetch(`${api}/papers/${encodeURIComponent(id)}/pdf`, { signal })))
    ).arrayBuffer();
    signal.throwIfAborted();
    return new Uint8Array(data);
  },
  json: {
    async read(key) {
      const response = await fetch(`${api}/json/${encodeURIComponent(key)}`);
      if (response.status === 404) return null;
      return (await requireOk(response)).json();
    },
    async write(key, value) {
      await requireOk(
        await fetch(`${api}/json/${encodeURIComponent(key)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(value),
        }),
      );
    },
  },
  preferences: {
    async read(key) {
      const value = localStorage.getItem(`pvi:${key}`);
      return value === null ? null : JSON.parse(value);
    },
    async write(key, value) {
      localStorage.setItem(`pvi:${key}`, JSON.stringify(value));
    },
  },
};

const root = document.querySelector<HTMLElement>('#app')!;
const frame = document.createElement('section');
const bar = document.createElement('header');
bar.className = 'workbench-hostbar';
const brand = document.createElement('div');
brand.className = 'host-brand';
const mark = document.createElement('span');
mark.className = 'host-mark';
mark.textContent = '▤';
brand.append(mark, 'Paper Workbench');
const preset = document.createElement('select');
preset.setAttribute('aria-label', 'Development paper');
const open = document.createElement('button');
open.type = 'button';
open.textContent = 'Open local PDF';
const inputs = document.createElement('dialog');
inputs.innerHTML = `<form method="dialog"><h2>Open local PDF</h2><p>Files stay on this machine. A detection index is optional.</p>
<label>PDF<input name="pdf" type="file" accept="application/pdf,.pdf" required></label>
<label>Detection JSON<input name="index" type="file" accept="application/json,.json"></label>
<footer><button value="cancel" formnovalidate>Cancel</button><button value="open">Open paper</button></footer></form>`;
const notice = document.createElement('p');
notice.className = 'host-notice';
notice.hidden = true;
notice.setAttribute('role', 'alert');
bar.append(brand, preset, open);
root.append(bar, notice, frame, inputs);
const ui = mountWorkbench(frame, host, {
  workerSrc,
  assetRoot: new URL('/pdfjs/', location.href).href,
});
let pending = new AbortController();
let selectedLocal: string | null = null;

function showError(error: unknown) {
  notice.textContent = error instanceof Error ? error.message : String(error);
  notice.hidden = false;
}

async function loadPreset(paper: Preset) {
  pending.abort();
  pending = new AbortController();
  const { signal } = pending;
  notice.hidden = true;
  try {
    const response = await requireOk(
      await fetch(`${api}/papers/${paper.id}/detection`, { signal }),
    );
    const detection: unknown = await response.json();
    signal.throwIfAborted();
    const url = new URL(location.href);
    url.searchParams.set('paper', paper.id);
    history.replaceState(null, '', url);
    if (selectedLocal) localFiles.delete(selectedLocal);
    selectedLocal = null;
    await ui.open({ ...paper, detection });
  } catch (error) {
    if (!signal.aborted) showError(error);
  }
}

open.addEventListener('click', () => {
  inputs.querySelector('form')!.reset();
  inputs.returnValue = '';
  inputs.showModal();
});
inputs.addEventListener('close', async () => {
  if (inputs.returnValue !== 'open') return;
  pending.abort();
  pending = new AbortController();
  const { signal } = pending;
  notice.hidden = true;
  const data = new FormData(inputs.querySelector('form')!);
  const pdf = data.get('pdf');
  const index = data.get('index');
  if (!(pdf instanceof File) || !pdf.size) return;
  try {
    const detection: unknown =
      index instanceof File && index.size ? JSON.parse(await index.text()) : [];
    signal.throwIfAborted();
    if (selectedLocal) localFiles.delete(selectedLocal);
    const id = `local:${crypto.randomUUID()}`;
    selectedLocal = id;
    localFiles.set(id, pdf);
    preset.selectedIndex = -1;
    const url = new URL(location.href);
    url.searchParams.delete('paper');
    history.replaceState(null, '', url);
    await ui.open({ id, title: pdf.name.replace(/\.pdf$/i, ''), detail: 'Local PDF', detection });
  } catch (error) {
    if (!signal.aborted) showError(error);
  }
});

try {
  const papers = (await (await requireOk(await fetch(`${api}/papers`))).json()) as Preset[];
  for (const paper of papers) {
    const option = new Option(
      `${paper.title}${paper.available ? '' : ' (files unavailable)'}`,
      paper.id,
    );
    option.disabled = !paper.available;
    preset.add(option);
  }
  const requested = new URLSearchParams(location.search).get('paper');
  const first =
    papers.find((paper) => paper.id === requested && paper.available) ??
    papers.find((paper) => paper.available);
  preset.addEventListener('change', () => {
    const paper = papers.find((entry) => entry.id === preset.value);
    if (paper) void loadPreset(paper);
  });
  if (first) {
    preset.value = first.id;
    void loadPreset(first);
  } else
    showError(
      'Development files are unavailable. Open a local PDF, or configure WORKBENCH_VAULT and WORKBENCH_DETECTIONS.',
    );
} catch (error) {
  showError(error);
}
