import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildBrowserAgUi, webAssetEntries, webSourceAsset } from '../../packages/app/src/web-assets.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));

export async function compileCompositor(output, target, relinkDirectory) {
  const outfile = resolve(output);
  await mkdir(dirname(outfile), { recursive: true });
  const assetStage = await mkdtemp(join(tmpdir(), 'compositor-release-assets-'));
  try {
    // Bun retains the final directory name as the web/ prefix in the executable.
    const web = join(assetStage, 'web');
    await mkdir(web);
    for (const [, name] of webAssetEntries) {
      const destination = join(web, name);
      if (name === 'ag-ui-client.bundle.js') {
        const sdk = await buildBrowserAgUi();
        await writeFile(destination, new Uint8Array(await sdk.arrayBuffer()));
      } else {
        await cp(webSourceAsset(name), destination);
      }
    }
    const command = ['build', '--compile', `--asset=${web}`, 'packages/app/src/bin.ts', '--outfile', outfile];
    if (target) command.push(`--target=${target}`);
    execFileSync(process.execPath, command, { cwd: root, stdio: 'inherit' });
    if (relinkDirectory) {
      const relink = resolve(relinkDirectory);
      await mkdir(relink, { recursive: true });
      await cp(web, join(relink, 'web'), { recursive: true });
      execFileSync(process.execPath, ['build', '--target=bun', 'packages/app/src/bin.ts', '--outfile', join(relink, 'app.js')], {
        cwd: root, stdio: 'inherit',
      });
    }
  } finally {
    await rm(assetStage, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const output = process.argv[2];
  if (!output) throw Error('Usage: bun tools/release/compile.mjs <output>');
  await compileCompositor(output);
}
