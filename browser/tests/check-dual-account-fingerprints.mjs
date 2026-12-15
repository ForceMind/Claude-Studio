// Real multi-process dual-account fingerprint verification across official & experimental Electron.
// Verifies Account A and Account B produce deterministic, mutually distinct hardware, screen,
// WebGL, Canvas 2D, and AudioBuffer fingerprints as observed directly by a webpage.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { generateDeviceFingerprint } from '../fingerprint.mjs';
import { createElectronWorkerSpawner, InstanceManager } from '../instances/manager.ts';

assert.equal(process.platform, 'win32');
const root = fileURLToPath(new URL('../../', import.meta.url));
const electronArg = process.argv.find(arg => arg.startsWith('--electron='));
const executable = electronArg ? electronArg.slice('--electron='.length) : electron;

const parent = path.join(root, '.prototype');
await mkdir(parent, { recursive: true });
const dataDir = await mkdtemp(path.join(parent, 'dual-fp-check-'));

const proxy = http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><title>Fingerprint Probe</title><h1>OK</h1>');
});
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
const port = proxy.address().port;

const fpA = generateDeviceFingerprint('1111222233334444');
const fpB = generateDeviceFingerprint('aaaabbbbccccdddd');
// Guarantee distinct hardware/screen/GPU values for strict comparison.
fpA.hardwareConcurrency = 8;
fpA.deviceMemory = 8;
fpA.screenWidth = 1920;
fpA.screenHeight = 1080;
fpA.devicePixelRatio = 1.25;
fpA.webglVendor = 'Google Inc. (NVIDIA)';
fpA.webglRenderer = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)';

fpB.hardwareConcurrency = 12;
fpB.deviceMemory = 4;
fpB.screenWidth = 2560;
fpB.screenHeight = 1440;
fpB.devicePixelRatio = 1.5;
fpB.webglVendor = 'Google Inc. (AMD)';
fpB.webglRenderer = 'ANGLE (AMD, AMD Radeon RX 6600 (0x000073FF) Direct3D11 vs_5_0 ps_5_0, D3D11)';

const probeCode = `(() => {
  const canvas = document.createElement('canvas');
  canvas.width = 240;
  canvas.height = 60;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#f60';
  ctx.fillRect(10, 10, 120, 30);
  ctx.fillStyle = '#069';
  ctx.font = '16px sans-serif';
  ctx.fillText('ClaudeStudioFP-0.11', 14, 34);
  const dataUrl1 = canvas.toDataURL();
  const dataUrl2 = canvas.toDataURL();

  let webglVendor = null;
  let webglRenderer = null;
  const glCanvas = document.createElement('canvas');
  const gl = glCanvas.getContext('webgl') || glCanvas.getContext('experimental-webgl');
  if (gl) {
    webglVendor = gl.getParameter(37445);
    webglRenderer = gl.getParameter(37446);
  }

  let audioSum1 = null;
  let audioSum2 = null;
  try {
    const ac = new OfflineAudioContext(1, 512, 44100);
    const buf = ac.createBuffer(1, 512, 44100);
    const ch1 = buf.getChannelData(0);
    const ch2 = buf.getChannelData(0);
    audioSum1 = ch1.reduce((acc, v) => acc + v, 0);
    audioSum2 = ch2.reduce((acc, v) => acc + v, 0);
  } catch {}

  return {
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory,
    screenWidth: screen.width,
    screenHeight: screen.height,
    availHeight: screen.availHeight,
    dpr: window.devicePixelRatio,
    webglVendor,
    webglRenderer,
    canvasStable: dataUrl1 === dataUrl2,
    canvasDataUrl: dataUrl1,
    audioStable: audioSum1 === audioSum2,
    audioSum: audioSum1,
    toStringLooksNative: Function.prototype.toString.call(HTMLCanvasElement.prototype.toDataURL).includes('[native code]')
  };
})()`;

const manager = new InstanceManager({
  dataRoot: dataDir,
  proxyPort: port,
  accounts: [
    {
      accountId: 'A',
      profile: {
        name: '账号 A', language: 'en-US', zone: 'America/Los_Angeles', mail: '',
        fingerprint: { version: 1, localFontsOrigin: null, limitClientHints: true, device: fpA }
      },
      initialUrl: 'http://fp-probe.test/a'
    },
    {
      accountId: 'B',
      profile: {
        name: '账号 B', language: 'ja-JP', zone: 'Asia/Tokyo', mail: '',
        fingerprint: { version: 1, localFontsOrigin: null, limitClientHints: true, device: fpB }
      },
      initialUrl: 'http://fp-probe.test/b'
    }
  ],
  spawnWorker: createElectronWorkerSpawner({
    electronExecutable: executable,
    workerEntryPath: path.join(root, 'dist-app', 'main.cjs'),
    dispatchViaMain: true
  })
});

const sha = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 16);

try {
  await manager.activate('A', { focus: false });
  await manager.activate('B', { focus: false });

  const readA = await manager.evalInPage('A', probeCode);
  const readB = await manager.evalInPage('B', probeCode);

  assert.equal(readA.hardwareConcurrency, 8);
  assert.equal(readB.hardwareConcurrency, 12);
  assert.equal(readA.deviceMemory, 8);
  assert.equal(readB.deviceMemory, 4);
  assert.equal(readA.screenWidth, 1920);
  assert.equal(readA.screenHeight, 1080);
  assert.equal(readA.dpr, 1.25);
  assert.equal(readB.screenWidth, 2560);
  assert.equal(readB.screenHeight, 1440);
  assert.equal(readB.dpr, 1.5);
  assert.equal(readA.webglVendor, fpA.webglVendor);
  assert.equal(readA.webglRenderer, fpA.webglRenderer);
  assert.equal(readB.webglVendor, fpB.webglVendor);
  assert.equal(readB.webglRenderer, fpB.webglRenderer);
  assert.equal(readA.canvasStable, true, 'Account A Canvas hash must be deterministic across reads');
  assert.equal(readB.canvasStable, true, 'Account B Canvas hash must be deterministic across reads');
  assert.notEqual(sha(readA.canvasDataUrl), sha(readB.canvasDataUrl), 'Account A and B Canvas hashes must differ');
  assert.equal(readA.audioStable, true, 'Account A AudioBuffer must be idempotent across reads');
  assert.equal(readB.audioStable, true, 'Account B AudioBuffer must be idempotent across reads');
  assert.notEqual(readA.audioSum, readB.audioSum, 'Account A and B AudioBuffer fingerprints must differ');
  assert.equal(readA.toStringLooksNative, true);
  assert.equal(readB.toStringLooksNative, true);

  console.log(JSON.stringify({
    engine: electronArg ? 'experimental-electron' : 'official-electron',
    accountA: {
      cpu: readA.hardwareConcurrency,
      mem: readA.deviceMemory,
      screen: `${readA.screenWidth}x${readA.screenHeight}@${readA.dpr}`,
      webgl: readA.webglRenderer,
      canvasHash: sha(readA.canvasDataUrl),
      audioSum: readA.audioSum
    },
    accountB: {
      cpu: readB.hardwareConcurrency,
      mem: readB.deviceMemory,
      screen: `${readB.screenWidth}x${readB.screenHeight}@${readB.dpr}`,
      webgl: readB.webglRenderer,
      canvasHash: sha(readB.canvasDataUrl),
      audioSum: readB.audioSum
    },
    allDistinctAndStable: true
  }, null, 2));
} finally {
  await manager.shutdownAll();
  await new Promise(resolve => proxy.close(resolve));
  await rm(dataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 }).catch(() => {});
}
