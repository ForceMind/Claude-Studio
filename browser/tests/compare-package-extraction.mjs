import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { installedMarker } from '../shell/windows-edition.ts';

const args = process.argv.slice(2).map(name => path.resolve(name));
assert.equal(args.length, 2, 'Pass the portable and installer EXEs in this order');
const sevenZip = path.resolve('node_modules/electron-winstaller/vendor/7z-x64.exe');
const execute = promisify(execFile);
const run = async args => (await execute(sevenZip, args, { windowsHide: true })).stdout;
const parent = path.resolve('.build-temp');
await mkdir(parent, { recursive: true });
const scratch = await mkdtemp(path.join(parent, 'measure-package-extraction-'));
const members = ['ClaudeBrowser.exe', 'icudtl.dat', 'resources.pak', 'chrome_100_percent.pak',
  'v8_context_snapshot.bin', 'ffmpeg.dll', 'd3dcompiler_47.dll', 'locales/en-US.pak',
  'locales/zh-CN.pak', 'resources/app.asar'];

async function unpack(exe, index) {
  const directory = path.join(scratch, String(index));
  const listing = await run(['l', '-slt', exe]);
  const nested = listing.split(/\r?\n/).map(line => line.match(/^Path = (.+\.7z)$/i)?.[1])
    .find(name => name && /(?:^|[\\/])app-64\.7z$/i.test(name));
  assert.ok(nested);
  await run(['e', '-y', '-bsp0', '-o' + directory, exe, nested]);
  const payload = path.join(directory, 'app-64.7z');
  const description = await run(['l', '-slt', payload]);
  const header = description.split('----------').at(-1);
  const format = description.match(/^Solid = .+$/mi)?.[0];
  assert.ok(format);
  const includes = index === 1 ? [...members, 'resources/' + installedMarker] : members;
  assert.equal(header.includes(installedMarker), index === 1);
  return { payload, includes, format };
}

async function extract(input, tag, selected = false) {
  const start = performance.now();
  const output = path.join(scratch, tag);
  try {
    await run(['x', '-y', '-bsp0', '-o' + output, input.payload, ...(selected ? input.includes : [])]);
    return performance.now() - start;
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}

try {
  const inputs = await Promise.all(args.map(unpack));
  console.log('Inner archive formats:', JSON.stringify(inputs.map(input => input.format)));
  for (let round = 0; round < 3; round++) {
    const serial = [];
    const selected = [];
    const crc = [];
    const indices = round % 2 === 0 ? [0, 1] : [1, 0];
    for (const index of indices) {
      const input = inputs[index];
      const modes = round % 2 === 0 ? ['full', 'selected', 'test'] : ['test', 'selected', 'full'];
      for (const mode of modes) {
        if (mode === 'full') serial[index] = await extract(input, 'full-' + index);
        if (mode === 'selected') selected[index] = await extract(input, 'selected-' + index, true);
        if (mode === 'test') {
          const start = performance.now();
          await run(['t', '-bsp0', input.payload]);
          crc[index] = performance.now() - start;
        }
      }
    }
    const start = performance.now();
    await Promise.all(inputs.map((input, index) => extract(input, 'parallel-' + index)));
    console.log('Inner archive timings (ms):', JSON.stringify({ serial, selected, crc, parallelElapsed: performance.now() - start }));
  }
} finally {
  assert.equal(path.dirname(scratch), parent);
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}
