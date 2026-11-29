import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const webAssetEntries = [
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/demo.css', 'demo.css', 'text/css; charset=utf-8'],
  ['/demo.js', 'demo.js', 'text/javascript; charset=utf-8'],
  ['/workflows.js', 'workflows.js', 'text/javascript; charset=utf-8'],
  ['/ag-ui-client.js', 'ag-ui-client.bundle.js', 'text/javascript; charset=utf-8'],
] as const;

declare const Bun: {
  readonly embeddedFiles?: readonly (Blob & { name: string })[];
  build(options: { entrypoints: string[]; target: 'browser'; minify: boolean }): Promise<{
    success: boolean; outputs: readonly Blob[]; logs: unknown[];
  }>;
};

export function webSourceAsset(name: string): URL {
  return new URL(`../../../examples/web/${name}`, import.meta.url);
}

export async function buildBrowserAgUi(): Promise<Blob> {
  const build = await Bun.build({
    entrypoints: [fileURLToPath(webSourceAsset('ag-ui-client.js'))], target: 'browser', minify: true,
  });
  if (!build.success || build.outputs.length !== 1) {
    throw new Error('Could not build the browser AG-UI client.', { cause: build.logs });
  }
  return build.outputs[0]!;
}

export async function loadWebAssets(): Promise<ReadonlyMap<string, { body: Blob | string; contentType: string }>> {
  if (typeof Bun === 'undefined') throw Error('The web interface requires Bun.');
  const embedded = new Map((Bun.embeddedFiles ?? []).filter(file => file.name.startsWith('web/')).map(file => [file.name, file]));
  const entries = await Promise.all(webAssetEntries.map(async ([route, name, contentType]) => {
    let body: Blob | string;
    if (embedded.size) {
      const asset = embedded.get(`web/${name}`);
      if (!asset) throw Error(`The executable is missing its embedded web asset ${name}.`);
      body = asset;
    } else {
      body = name === 'ag-ui-client.bundle.js' ? await buildBrowserAgUi() : await readFile(webSourceAsset(name), 'utf8');
    }
    return [route, { body, contentType }] as const;
  }));
  return new Map(entries);
}
