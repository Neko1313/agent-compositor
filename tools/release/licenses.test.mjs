import { expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyLicenseNotices } from './licenses.mjs';

it('retains native notices and separate nested dependency versions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ac-license-package-'));
  const destination = join(root, 'licenses');
  const packages = [
    ['node_modules/@fixture/native-codec', { name: '@fixture/native-codec', version: '0.1.0' }, {
      LICENSE: 'MIT', 'LICENSE-FFMPEG': 'LGPL', 'FFMPEG-SOURCE.md': 'Source and relinking instructions',
      'AUTHORS-LIBWEBP': 'Authors', 'PATENTS-LIBWEBP': 'Patent notice',
    }],
    ['node_modules/example-runtime', { name: 'example-runtime', version: '1.0.0' }, { LICENSE: 'OLDER_NOTICE' }],
    ['packages/fixture/node_modules/example-runtime', { name: 'example-runtime', version: '2.0.0' }, { LICENSE: 'NESTED_NOTICE' }],
  ];
  try {
    for (const [directory, metadata, files] of packages) {
      await mkdir(join(root, directory), { recursive: true });
      for (const [name, content] of Object.entries({ 'package.json': JSON.stringify(metadata), ...files })) {
        await writeFile(join(root, directory, name), content);
      }
    }
    await copyLicenseNotices(root, destination, undefined, packages.map(([directory]) => join(directory, 'package.json')));
    for (const [file, expected] of Object.entries(packages[0][2])) {
      expect(await readFile(join(destination, '@fixture/native-codec', file), 'utf8')).toBe(expected);
    }
    expect(await readFile(join(destination, 'example-runtime/LICENSE'), 'utf8')).toBe('OLDER_NOTICE');
    expect(await readFile(join(destination, 'example-runtime@2.0.0/LICENSE'), 'utf8')).toBe('NESTED_NOTICE');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
