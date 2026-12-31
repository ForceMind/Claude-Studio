import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { reference } from './fixtures/media-reference.mjs';
import {
  buildFingerprintInitScript,
  buildWorkerFingerprintScript,
  checkDeviceFingerprint,
  generateDeviceFingerprint,
  resolveDeviceFingerprint,
  sameDeviceFingerprint,
  shortGpuName
} from '../fingerprint.mjs';
import { addProfile, checkProfile, defaults, loadSettings, saveSettings } from '../settings.mjs';

test('每账号默认派生确定性且互不相同的设备指纹，并支持设置持久化与校验', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-fp-settings-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fpA1 = resolveDeviceFingerprint('A', defaults.profiles.A);
  const fpA2 = resolveDeviceFingerprint('A', defaults.profiles.A);
  const fpB = resolveDeviceFingerprint('B', defaults.profiles.B);
  assert.deepEqual(fpA1, fpA2, '同一账号未保存显式设备指纹时派生结果确定一致');
  assert.notEqual(fpA1.seed, fpB.seed, '不同账号默认派生不同的设备指纹种子');
  assert.equal(sameDeviceFingerprint(fpA1, fpB), false);

  assert.throws(() => checkDeviceFingerprint({ ...fpA1, seed: 'not-hex' }), /种子/);
  assert.throws(() => checkDeviceFingerprint({ ...fpA1, hardwareConcurrency: 999 }), /CPU/);
  assert.throws(() => checkDeviceFingerprint({ ...fpA1, deviceMemory: 5 }), /内存/);
  assert.throws(() => checkDeviceFingerprint({ ...fpA1, screenWidth: 100 }), /屏幕/);

  const custom = generateDeviceFingerprint('0123456789abcdef');
  const next = addProfile(structuredClone(defaults), {
    name: '账号 C',
    language: 'en-US',
    zone: 'America/New_York',
    mail: ''
  });
  assert.ok(next.settings.profiles[next.id].fingerprint?.device?.seed, '新增账号自动生成独立设备指纹');

  next.settings.profiles.A = checkProfile({
    ...next.settings.profiles.A,
    fingerprint: { version: 1, localFontsOrigin: null, limitClientHints: true, device: custom }
  });
  await saveSettings(root, next.settings);
  const reloaded = await loadSettings(root);
  assert.deepEqual(reloaded.profiles.A.fingerprint?.device, custom, '设备指纹经磁盘持久化后完整保留');
  assert.equal(shortGpuName(custom.webglRenderer).length > 0, true);

  const script = buildFingerprintInitScript(custom);
  assert.match(script, /__cb_fp_v1__/);
  assert.match(script, /hardwareConcurrency/);
  assert.match(script, /getParameter/);
  const legacy = reference.buildFingerprintInitScript(custom);
  assert.match(legacy, /toDataURL/);
  assert.match(legacy, /getChannelData/);
  const mediaOverrides = /toDataURL|toBlob|convertToBlob|getChannelData|copyFromChannel|getImageData|measureText|getBoundingClientRect|getClientRects|getVoices|\.readPixels/;
  assert.doesNotMatch(script, mediaOverrides);
  // Ensure generated script parses cleanly as JavaScript.
  assert.doesNotThrow(() => new Function(script));
  const workerScript = buildWorkerFingerprintScript(custom);
  assert.match(workerScript, /__cb_wfp_v1__/);
  assert.doesNotMatch(workerScript, mediaOverrides);
  assert.match(workerScript, /WorkerNavigator/);
  assert.match(workerScript, /hardwareConcurrency/);
  assert.match(workerScript, /deviceMemory/);
  assert.doesNotThrow(() => new Function(workerScript));
});
