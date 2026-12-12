import { ESLint } from 'eslint';
import { expect, it } from 'vitest';

// Run counterexamples through the real project configuration. No fixture files, edits or ignores.
it('rejects forbidden dependencies, private host access, realm checks and type escapes', async () => {
  const lint = new ESLint();
  const cases = [
    ['core', "export * from '../reader/session'", 'no-restricted-imports'],
    ['core', "import type { MainWindow } from '../main/controller'", 'no-restricted-imports'],
    ['platform', "import '../modules/worksets'", 'no-restricted-imports'],
    [
      'toolkit/reader',
      "type T = import('../../main/controller').Controller",
      'no-restricted-syntax',
    ],
    ['toolkit/main', "import('../../reader/session')", 'no-restricted-syntax'],
    ['main', 'Zotero.Items.get(1)', 'no-restricted-globals'],
    ['reader', 'globalThis.Services.focus', 'no-restricted-properties'],
    ['modules/reader-selection', 'reader?._internalReader', 'no-restricted-properties'],
    ['reader', 'node instanceof HTMLInputElement', 'no-restricted-syntax'],
    ['toolkit/reader', 'value as any', 'no-restricted-syntax'],
    ['core', '// @ts-ignore\nconst value: number = false', '@typescript-eslint/ban-ts-comment'],
  ] as const;
  for (const [layer, code, rule] of cases) {
    const [result] = await lint.lintText(code, { filePath: `src/${layer}/probe.ts` });
    expect(result?.messages, `${layer}: ${code}`).toContainEqual(
      expect.objectContaining({ ruleId: rule, severity: 2 }),
    );
  }
  const [allowed] = await lint.lintText(
    "import { readerWindow } from '../toolkit'; readerWindow(reader)",
    { filePath: 'src/reader/probe.ts' },
  );
  expect(allowed?.messages).toEqual([]);
});
