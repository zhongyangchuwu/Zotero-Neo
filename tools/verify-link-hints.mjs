// Point a disposable Zotero profile at a dense PDF page and focus the pane before running.
import { connectRDP } from './dev-rdp-client.mjs';
import { checkUI, sampleUI, uiMetrics } from './ui-quality.mjs';

const [port, profile, data, expected, prefix, ...extra] = process.argv.slice(2);
if (
  !/^\d+$/u.test(port) ||
  !profile ||
  !data ||
  profile === data ||
  !/^[1-9]\d*$/u.test(expected) ||
  !/^[a-z]$/iu.test(prefix) ||
  extra.length
) {
  throw new Error(
    'Expected RDP port, exact disposable native profile and data paths, hint count and one prefix letter',
  );
}

async function exercise(sample, profile, data, expected, prefix) {
  const w = Services.wm.getMostRecentWindow('navigator:browser');
  const z = w?.Zotero;
  if (
    !z?.Neo ||
    Services.dirsvc.get('ProfD', Components.interfaces.nsIFile).path !== profile ||
    z.DataDirectory.dir !== data
  ) {
    throw new Error('This is not the specified disposable Zotero instance');
  }
  const reader = z.Reader.getByTabID(w.Zotero_Tabs.selectedID)?._internalReader;
  const panes = [reader?._primaryView, reader?._secondaryView]
    .map((view) => view?._iframeWindow?.document)
    .filter(Boolean);
  const active = panes.find((document) => document.hasFocus());
  const hint = '[data-zotero-neo-link-hint]';
  const prompt = '[data-zotero-neo-hint-prompt]';
  if (!active || panes.some((document) => document.querySelector(`${hint}, ${prompt}`)))
    throw new Error('Focus the desired PDF pane with no hint overlay open');

  const tip = Components.classes['@mozilla.org/text-input-processor;1'].createInstance(
    Components.interfaces.nsITextInputProcessor,
  );
  const send = async (key, code, keyCode) => {
    if (!active.hasFocus() || !tip.beginInputTransactionForTests(w))
      throw new Error('The PDF pane lost keyboard focus');
    const event = new w.KeyboardEvent('', { key, code, keyCode });
    tip.keydown(event);
    tip.keyup(event);
    for (let i = 0; i < 3; i++) await new Promise((next) => w.requestAnimationFrame(next));
  };
  const letter = (key) => send(key, `Key${key.toUpperCase()}`, key.toUpperCase().charCodeAt(0));
  const escape = () => send('Escape', 'Escape', 27);
  try {
    await letter('f');
    const initial = sample(active);
    if (initial.labels.length !== expected)
      throw new Error(`Expected ${expected} visible hints, found ${initial.labels.length}`);
    const matches = initial.labels.filter(({ key }) => key.startsWith(prefix));
    if (!matches.length || matches.length === expected || matches.some(({ key }) => key === prefix))
      throw new Error('Use a prefix that narrows the label set without following a link');
    await letter(prefix.toLowerCase());
    const narrowed = sample(active);
    const otherPanes = panes.filter((document) => document !== active);
    const inactiveLabels = otherPanes.reduce(
      (count, document) => count + document.querySelectorAll(hint).length,
      0,
    );
    await send('Backspace', 'Backspace', 8);
    const restored = sample(active);
    await escape();
    const closed = sample(active);
    const residue = panes.some((document) => document.querySelector(`${hint}, ${prompt}`));
    return {
      initial,
      narrowed,
      restored,
      closed,
      inactiveLabels,
      residue,
      matching: matches.length,
    };
  } finally {
    if (active.hasFocus() && active.querySelector(`${hint}, ${prompt}`)) await escape();
  }
}

const client = await connectRDP(Number(port), 1);
try {
  const descriptor = await client.request({ to: 'root', type: 'getProcess', id: 0 }, 4000);
  const target = await client.request(
    { to: descriptor.processDescriptor.actor, type: 'getTarget' },
    4000,
  );
  const args = JSON.stringify([profile, data, Number(expected), prefix.toUpperCase()]);
  const response = await client.evaluate(
    target.process.consoleActor,
    `(${exercise})(${sampleUI}, ...${args}).then(JSON.stringify, error => JSON.stringify({error: String(error)}))`,
    15000,
  );
  const { initial, narrowed, restored, closed, inactiveLabels, residue, matching, error } =
    JSON.parse(response);
  if (error) throw new Error(error);
  const problems = [
    ...checkUI(initial, { count: Number(expected) }),
    ...checkUI(narrowed, { previous: initial, count: matching }),
    ...checkUI(restored, { previous: initial, count: Number(expected) }),
    ...checkUI(closed, { count: 0 }),
  ];
  if (narrowed.labels.some(({ key }) => !key.startsWith(prefix.toUpperCase())))
    problems.push('A nonmatching label survived prefix filtering');
  if (inactiveLabels) problems.push('A background PDF pane displayed hints');
  if (residue) problems.push('Escape left hint UI in a PDF pane');
  if (problems.length) throw new Error(problems.join('\n'));
  console.log(
    JSON.stringify({
      viewport: [initial.width, initial.height],
      ...uiMetrics(initial),
      narrowed: matching,
    }),
  );
} finally {
  client.disconnect();
}
