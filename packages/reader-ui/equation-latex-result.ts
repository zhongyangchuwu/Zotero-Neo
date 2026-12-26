import { PAPER_ANALYSIS_VERSION } from '../../src/core/paper-port.ts';
import { ByokError, record, tokens, type Result } from './byok-provider.ts';

// Copy and note export accept math, not arbitrary TeX programs or provider commentary.
const symbols = new Set(
  (
    'alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa varkappa ' +
    'lambda mu nu xi omicron pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega ' +
    'Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega ' +
    'aleph hbar imath jmath ell wp Re Im infty partial nabla emptyset varnothing ' +
    'forall exists nexists neg lnot top bot angle triangle square Box checkmark ' +
    'dots ldots cdots vdots ddots dotsb dotsc dotsm dotsi dotso prime backprime ' +
    'sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth ' +
    'exp ln log lg lim limsup liminf sup inf max min det dim gcd hom ker arg deg Pr ' +
    'sum prod coprod int iint iiint iiiint oint oiint oiiint bigcup bigcap bigvee bigwedge ' +
    'bigoplus bigotimes bigodot biguplus bigsqcup ' +
    'pm mp times div ast star circ bullet cdot oplus ominus otimes oslash odot ' +
    'cup cap uplus sqcup sqcap setminus smallsetminus wedge land vee lor wr amalg ' +
    'le leq ge geq neq ne equiv approx sim simeq cong asymp propto doteq coloneqq ' +
    'll gg leqslant geqslant prec preceq succ succeq parallel nparallel perp mid nmid not ' +
    'in notin ni owns subset subseteq subsetneq supset supseteq supsetneq models vdash dashv ' +
    'to gets mapsto rightarrow leftarrow leftrightarrow Leftarrow Rightarrow Leftrightarrow ' +
    'longrightarrow longleftarrow longleftrightarrow Longrightarrow Longleftarrow Longleftrightarrow ' +
    'uparrow downarrow updownarrow Uparrow Downarrow Updownarrow nearrow searrow swarrow nwarrow ' +
    'iff implies impliedby hookrightarrow hookleftarrow rightleftharpoons leftrightharpoons ' +
    'langle rangle lfloor rfloor lceil rceil lvert rvert vert lVert rVert Vert lbrace rbrace backslash '
  )
    .trim()
    .split(' '),
);
const decorators = new Set(
  (
    'hat widehat tilde widetilde bar overline underline vec overrightarrow overleftarrow dot ddot dddot ' +
    'check breve acute grave mathring mathbb mathcal mathbf mathit mathrm mathsf mathtt mathfrak ' +
    'mathscr boldsymbol bm mathop mathord mathbin mathrel mathopen mathclose mathpunct mathinner ' +
    'underbrace overbrace phantom vphantom hphantom boxed'
  ).split(' '),
);
const binary = ['frac', 'dfrac', 'tfrac', 'binom', 'dbinom', 'tbinom', 'overset', 'underset'];
const words = [
  'text',
  'textrm',
  'textnormal',
  'textsf',
  'texttt',
  'textbf',
  'textit',
  'mbox',
  'operatorname',
  'mathrm',
  'mathbf',
  'mathsf',
  'mathtt',
];
const layout = (
  'displaystyle textstyle scriptstyle scriptscriptstyle limits nolimits quad qquad enspace ' +
  'thinspace medspace thickspace negthinspace colon big Big bigg Bigg bigl Bigl biggl Biggl ' +
  'bigr Bigr biggr Biggr bigm Bigm biggm Biggm'
).split(' ');
const environments = [
  'aligned',
  'alignedat',
  'gathered',
  'split',
  'cases',
  'matrix',
  'pmatrix',
  'bmatrix',
  'Bmatrix',
  'vmatrix',
  'Vmatrix',
  'smallmatrix',
  'array',
];
const unterminated =
  /(?:^|[^\\])(?:[=+\-*/^_<>]|\\(?:frac|cdot|times|div|pm|mp|to|leq?|geq?|neq?|approx|equiv|propto))\s*$/;
const invalid = () => new ByokError('The provider did not return one complete LaTeX equation.');

export function cleanEquationLatex(value: string): string {
  let text = value.trim();
  // Model responses often wrap math in a Markdown fence, math delimiters, or both.
  const fence = /^(?:```|~~~)(?:latex|tex|math)?[ \t]*\r?\n([\s\S]*?)\r?\n(?:```|~~~)$/i.exec(text);
  if (fence && text.slice(0, 3) === text.slice(-3)) text = fence[1].trim();
  for (const [open, close] of [
    ['$$', '$$'],
    ['$', '$'],
    ['\\[', '\\]'],
    ['\\(', '\\)'],
  ]) {
    if (!text.startsWith(open)) continue;
    if (text.length <= open.length + close.length || !text.endsWith(close)) throw invalid();
    text = text.slice(open.length, -close.length).trim();
    break;
  }
  const wrapper =
    /^\\begin\{(equation\*?|displaymath|math|align\*?|gather\*?)\}([\s\S]+)\\end\{\1\}$/.exec(text);
  if (wrapper) {
    const inner = wrapper[2].trim();
    const env = wrapper[1].startsWith('align')
      ? 'aligned'
      : wrapper[1].startsWith('gather')
        ? 'gathered'
        : null;
    text = env ? `\\begin{${env}}${inner}\\end{${env}}` : inner;
  }

  if (!text || text.length > 24_000 || unterminated.test(text) || /^<|<\//.test(text))
    throw invalid();
  const token = /\\([A-Za-z]+|[^\r\n])|[A-Za-z]+|\s+|./gsu;
  const rest = () => text.slice(token.lastIndex).trimStart();
  const groups: boolean[] = [];
  const envs: string[] = [];
  let left = 0;
  let textDepth = 0;
  let wordGroup = false;
  let content = false;
  // Most LaTeX tokens are structurally indistinguishable from text. Check a math-only
  // vocabulary and require a real atom outside any purely explanatory \text group.
  for (let match = token.exec(text); match !== null; match = token.exec(text)) {
    const [part, command] = match;
    if (!part.trim()) continue;
    if (command) {
      if (wordGroup) throw invalid();
      if (command === 'begin' || command === 'end') {
        const environment = /^\{([A-Za-z]+)\}/.exec(rest());
        if (textDepth || !environment || !environments.includes(environment[1])) throw invalid();
        if (command === 'begin') envs.push(environment[1]);
        else if (envs.pop() !== environment[1]) throw invalid();
        const end = text.indexOf('}', token.lastIndex);
        token.lastIndex = end + 1;
        if (command === 'begin' && environment[1] === 'array') {
          const columns = /^\s*\{[clr|]+\}/.exec(text.slice(token.lastIndex));
          if (!columns) throw invalid();
          token.lastIndex += columns[0].length;
        }
      } else if (command === 'left' || command === 'right' || command === 'middle') {
        if (command === 'left') left++;
        else if (!left) throw invalid();
        else if (command === 'right') left--;
        if (!/^(?:[()[\].|/<>]|\\(?:[{}|]|[A-Za-z]+))/.test(rest())) throw invalid();
      } else if (
        binary.includes(command) ||
        decorators.has(command) ||
        words.includes(command) ||
        command === 'sqrt'
      ) {
        const args = rest();
        const start = command === 'sqrt' ? args.replace(/^\[[^\]\r\n]+\]\s*/, '') : args;
        // These commands need nonempty braced operands; a fraction with just its numerator isn't complete.
        if (!/^\{\s*[^}\s]/.test(start)) throw invalid();
        if (binary.includes(command)) {
          let depth = 1;
          let end = 1;
          for (; end < args.length && depth; end++) {
            if (args[end] === '\\') end++;
            else if (args[end] === '{') depth++;
            else if (args[end] === '}') depth--;
          }
          if (depth || !/^\{\s*[^}\s]/.test(args.slice(end).trimStart())) throw invalid();
        }
        if (words.includes(command)) {
          wordGroup = true;
          if (/^(?:operatorname|math)/.test(command)) content = true;
        }
      } else if (symbols.has(command)) {
        if (!textDepth) content = true;
      } else if (command === '\\') {
        if (!envs.length) throw invalid();
      } else if (!layout.includes(command) && !/^[{}|%$#&_ ,;:!>/]$/.test(command)) {
        throw invalid();
      }
    } else if (part === '{') {
      if (groups.length >= 64) throw invalid();
      groups.push(wordGroup);
      if (wordGroup) textDepth++;
      wordGroup = false;
    } else if (part === '}') {
      const group = groups.pop();
      if (group === undefined) throw invalid();
      if (group) textDepth--;
    } else if (wordGroup || !/^[\p{L}\p{N}\p{Sm}(),.!?:;\[\]|/^_&~'\-]+$/u.test(part)) {
      throw invalid();
    } else if (!textDepth) {
      // Adjacent variables are common in products and differentials (mc, xyz, dx).
      if (/^[a-z]{4,}$/i.test(part) || (part === '&' && !envs.length)) throw invalid();
      if (/^[\p{L}\p{N}]|^[∞∅]/u.test(part)) content = true;
    }
  }
  if (!content || groups.length || envs.length || left || wordGroup) throw invalid();
  return text;
}

export function cachedEquation(value: unknown): Result | null {
  const data = record(value);
  if (data?.version !== PAPER_ANALYSIS_VERSION || typeof data.text !== 'string') return null;
  try {
    const text = cleanEquationLatex(data.text);
    if (text !== data.text) return null;
    const usage = record(data.usage);
    return {
      text,
      usage:
        tokens(usage?.input) && tokens(usage?.output)
          ? { input: usage.input, output: usage.output }
          : null,
    };
  } catch {
    return null;
  }
}
