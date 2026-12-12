import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

import { describe, expect, it } from 'vitest';

import { listZipMembers, readZipMember, zipDirectory } from '../../tools/zip.mjs';

const expectedMembers = [
  'LICENSE',
  'bootstrap.js',
  'content/native-ui.js',
  'content/preferences/pane.js',
  'content/preferences/pane.xhtml',
  'content/react-runtime.js',
  'content/tutor.pdf',
  'content/tutor.xhtml',
  'content/zotero-neo.js',
  'icons/icon-128x128.png',
  'icons/icon-16x16.png',
  'icons/icon-256x256.png',
  'icons/icon-32x32.png',
  'icons/icon-48x48.png',
  'icons/icon-64x64.png',
  'icons/icon-96x96.png',
  'licenses/fuzzysort-LICENSE',
  'licenses/react-NOTICE',
  'licenses/react-provenance.json',
  'manifest.json',
];

const repositoryRoot = resolve(import.meta.dirname, '../..');

function writeFixtureFile(root: string, member: string, contents: string): void {
  const file = join(root, member);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

function withTemporaryDirectory(run: (directory: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), 'zotero-neo-zip-'));
  try {
    run(directory);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

describe('ZIP package contract', () => {
  it('writes deterministic bytes and sorted POSIX members regardless of source timestamps', () => {
    withTemporaryDirectory((directory) => {
      const source = join(directory, 'addon');
      for (const [member, contents] of [
        ['manifest.json', '{"version":"1.2.3"}'],
        ['icons/icon-256x256.png', 'largest icon'],
        ['content/zotero-neo.js', 'window.ZoteroNeo = true;'],
        ['icons/icon-64x64.png', 'small icon'],
        ['icons/icon-16x16.png', 'smallest icon'],
        ['icons/icon-96x96.png', 'medium icon'],
        ['content/preferences/pane.xhtml', '<html/>'],
        ['bootstrap.js', 'function startup() {}'],
        ['icons/icon-32x32.png', 'compact icon'],
        ['icons/icon-128x128.png', 'large icon'],
        ['icons/icon-48x48.png', 'toolbar icon'],
        ['content/preferences/pane.js', 'window.Pane = true;'],
        ['content/native-ui.js', 'window.NativeUI = true;'],
        ['content/react-runtime.js', 'window.ReactRuntime = true;'],
        ['content/tutor.xhtml', '<window/>'],
      ] as const) {
        writeFixtureFile(source, member, contents);
      }
      writeFileSync(
        join(source, 'content/tutor.pdf'),
        readFileSync(join(repositoryRoot, 'assets/package/content/tutor.pdf')),
      );
      for (const [member, licenseSource] of [
        ['LICENSE', join(repositoryRoot, 'LICENSE')],
        ['licenses/fuzzysort-LICENSE', join(repositoryRoot, 'vendor/fuzzysort/LICENSE')],
        ['licenses/react-NOTICE', join(repositoryRoot, 'vendor/react/NOTICE')],
        ['licenses/react-provenance.json', join(repositoryRoot, 'vendor/react/provenance.json')],
      ]) {
        writeFixtureFile(source, member, readFileSync(licenseSource, 'utf8'));
      }

      const firstArchive = join(directory, 'first.xpi');
      const secondArchive = join(directory, 'second.xpi');
      zipDirectory(source, firstArchive);

      utimesSync(join(source, 'bootstrap.js'), new Date('2001-01-01'), new Date('2001-01-01'));
      utimesSync(
        join(source, 'icons/icon-128x128.png'),
        new Date('2038-01-19'),
        new Date('2038-01-19'),
      );
      zipDirectory(source, secondArchive);

      expect(readFileSync(secondArchive).equals(readFileSync(firstArchive))).toBe(true);
      expect(listZipMembers(firstArchive)).toEqual(expectedMembers);
      expect(
        readZipMember(firstArchive, 'content/tutor.pdf').equals(
          readFileSync(join(repositoryRoot, 'assets/package/content/tutor.pdf')),
        ),
      ).toBe(true);
      expect(readZipMember(firstArchive, 'content/tutor.xhtml').toString()).toBe('<window/>');
      expect(readZipMember(firstArchive, 'LICENSE')).toEqual(
        readFileSync(join(repositoryRoot, 'LICENSE')),
      );
      expect(readZipMember(firstArchive, 'licenses/fuzzysort-LICENSE')).toEqual(
        readFileSync(join(repositoryRoot, 'vendor/fuzzysort/LICENSE')),
      );
      for (const name of ['NOTICE', 'provenance.json']) {
        expect(readZipMember(firstArchive, `licenses/react-${name}`)).toEqual(
          readFileSync(join(repositoryRoot, `vendor/react/${name}`)),
        );
      }
    });
  });

  it('rejects archives whose central directory cannot be parsed', () => {
    withTemporaryDirectory((directory) => {
      const source = join(directory, 'addon');
      writeFixtureFile(source, 'manifest.json', '{}');
      const archive = join(directory, 'addon.xpi');
      zipDirectory(source, archive);

      const corrupt = readFileSync(archive);
      const centralDirectoryOffset = corrupt.readUInt32LE(corrupt.length - 6);
      corrupt.writeUInt32LE(0, centralDirectoryOffset);
      const corruptArchive = join(directory, 'corrupt.xpi');
      writeFileSync(corruptArchive, corrupt);

      expect(() => listZipMembers(corruptArchive)).toThrow(Error);
    });
  });
});
