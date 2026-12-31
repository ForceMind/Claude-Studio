import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { build } from 'esbuild';
import { legacyMediaSource } from './legacy-media.mjs';

// Comparison only. Keep the pre-0.13 media assertions in a separate temporary
// process. The default run always exercises the actual dist-app files.
const source = legacyMediaSource(await readFile(new URL('../../fingerprint.mjs', import.meta.url), 'utf8'));
export const reference = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
export const historical = process.argv.includes('--historical-media');

export function runReference() {
  if (historical) return;
  execFileSync(process.execPath, [...process.argv.slice(1), '--historical-media'], {
    stdio: 'inherit', windowsHide: true, timeout: 180_000
  });
}

export async function workerEntry(root, scratch) {
  const app = path.join(root, 'dist-app');
  if (!historical) return path.join(app, 'main.cjs');
  const dir = path.join(scratch, 'reference');
  await mkdir(dir);
  await Promise.all(['main.cjs', 'profile-empty.html'].map(f => copyFile(path.join(app, f), path.join(dir, f))));
  await build({
    bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'],
    entryPoints: {
      'instance-worker': path.join(root, 'browser/instances/worker-main.ts'),
      'page-preload': path.join(root, 'browser/shell/page-preload.ts')
    },
    outdir: dir, outExtension: { '.js': '.cjs' },
    plugins: [{ name: 'media-regression-control', setup(builder) {
      builder.onLoad({ filter: /[\\/]fingerprint\.mjs$/ }, () => ({ contents: source, loader: 'js' }));
    }}]
  });
  return path.join(dir, 'main.cjs');
}
