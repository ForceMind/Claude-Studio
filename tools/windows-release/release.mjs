import { createPrivateKey } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkReleaseManifest, isNewerVersion, sha256, signReleaseManifest } from '../../browser/update/release-manifest.mjs';
import { desktopTarget } from '../../browser/update/desktop-policy.mjs';

export const repo = 'ForceMind/Claude-Studio';
export const branch = 'windows-updates';
export const expiry = Date.parse('2036-01-01T00:00:00+08:00');
const base = 'https://github.com/' + repo + '/releases/download/';
export const editions = [
  { kind: 'setup', edition: 'setup', dir: 'installer', name: 'ClaudeBrowser-Setup.exe', feed: 'win32-x64-setup.json' },
  { kind: 'portable', edition: undefined, dir: 'portable', name: 'ClaudeBrowser.exe', feed: 'win32-x64.json' }
];

function ensure(ok, message) {
  if (!ok) throw new Error(message);
}

// DPAPI can wrap PKCS#8 in either the PEM or binary encoding.
export function importManifestKey(bytes) {
  try {
    const key = bytes[0] === 0x30
      ? createPrivateKey({ key: bytes, format: 'der', type: 'pkcs8' })
      : createPrivateKey(bytes);
    ensure(key.asymmetricKeyType === 'ed25519', 'Expected an Ed25519 signing key');
    return key;
  } finally { bytes.fill(0); }
}

export function targets(policies) {
  return editions.map(item => {
    const policy = desktopTarget(policies[item.kind], 'win32', 'x64', '0.0.0', item.edition);
    ensure(policy.projectTrust && policy.assets.length === 1 && policy.assets[0] === base &&
      policy.feed === 'https://raw.githubusercontent.com/' + repo + '/' + branch + '/' + item.feed,
    'Unexpected release policy: ' + item.kind);
    return { ...item, policy };
  });
}

function verifyPair(pair, feeds, previous) {
  const checked = pair.map(({ policy, feed }, i) => {
    const result = checkReleaseManifest(feeds[feed], { ...policy, previous: previous?.[i].state });
    ensure(policy.isGitHubReleaseAsset(result), 'Unexpected GitHub asset: ' + feed);
    return result;
  });
  ensure(checked[0].version === checked[1].version, 'Feed versions disagree');
  return checked;
}

export function manifest(item, version, sequence, asset) {
  const { product, channel, platform, arch, edition } = item.policy;
  return { schema: 1, product, channel, platform, arch, edition, version, sequence,
    expiresAt: expiry, size: asset.size, sha256: asset.hash, url: base + 'v' + version + '/' + item.name };
}

export function checkAssets(actual, expected) {
  ensure(actual.length === expected.length, 'Unexpected number of release assets');
  for (const file of expected) {
    const uploaded = actual.find(a => a.name === file.name);
    ensure(uploaded?.state === 'uploaded' && uploaded.size === file.size &&
      uploaded.digest === 'sha256:' + file.hash, 'GitHub size or hash mismatch: ' + file.name);
  }
}

// If a CDN still serves the old generation, retry only the read, never the write.
async function readBack(remote, pair, feeds, oid, previous, retry) {
  const snapshot = await remote.snapshot();
  ensure(snapshot.oid === oid, 'Remote branch moved during readback');
  for (const { feed } of pair) ensure(snapshot.feeds[feed] === feeds[feed], 'Committed feed mismatch: ' + feed);
  for (let attempt = 0; ; attempt++) {
    try {
      const live = await remote.publicFeeds(pair);
      const checked = verifyPair(pair, live, previous);
      for (const { feed } of pair) ensure(live[feed] === feeds[feed], 'Public feed mismatch: ' + feed);
      return checked;
    } catch (error) {
      if (attempt >= retry.length) throw error;
      await sleep(retry[attempt]);
    }
  }
}

export async function releasePair({ version, policies, directory, scratch, verify, getKey, remote,
  retry = [], checkOnly = false }) {
  ensure(Date.now() < expiry, 'The 2035 signing window has closed');
  isNewerVersion(version, version);
  const pair = targets(policies);
  const { oid, feeds: old } = await remote.snapshot();
  const previous = verifyPair(pair, old);
  const same = previous[0].version === version;
  ensure(same || (!checkOnly && isNewerVersion(version, previous[0].version)), 'Refusing downgrade or wrong version');
  const files = [];
  for (const [i, item] of pair.entries()) {
    const file = path.join(directory, item.dir, item.name);
    const { size } = await stat(file);
    ensure(size > 0 && size <= item.policy.maxAssetBytes, 'Invalid EXE size');
    const hash = await verify(file, item, version);
    ensure(sha256(await readFile(file)) === hash, 'Local EXE changed: ' + item.name);
    if (same) ensure(previous[i].sha256 === hash && previous[i].size === size,
      'Refusing to replace a published version');
    files.push({ file, name: item.name, size, hash });
  }
  const sums = files.map(f => f.hash + '  ' + f.name + '\n').join('');
  const checksum = path.join(scratch, 'SHA256SUMS.txt');
  await writeFile(checksum, sums, { flag: 'wx' });
  files.push({ file: checksum, name: 'SHA256SUMS.txt', size: Buffer.byteLength(sums), hash: sha256(sums) });
  const tag = 'v' + version;
  let head = oid, feeds = old;
  if (!same) {
    const key = await getKey();
    feeds = Object.fromEntries(pair.map((item, i) => {
      const sequence = previous[i].state.sequence + 1;
      ensure(Number.isSafeInteger(sequence), 'Sequence overflow');
      const payload = manifest(item, version, sequence, files[i]);
      return [item.feed, signReleaseManifest(payload, key) + '\n'];
    }));
    verifyPair(pair, feeds, previous);
    await remote.stage(tag, files, assets => checkAssets(assets, files), oid, 'v' + previous[0].version);
  }
  // A failed readback after publishing a Release leaves the old feed live.
  // Retrying with identical files reuses the release, never overwrites an asset.
  checkAssets(await remote.published(tag), files);
  for (const file of files) {
    const digest = await remote.downloadHash(base + tag + '/' + file.name, file.size);
    ensure(digest === file.hash, 'Public download mismatch: ' + file.name);
  }
  if (!same) {
    checkAssets(await remote.published(tag), files);
    head = await remote.commit(oid, feeds, tag);
  }
  const result = await readBack(remote, pair, feeds, head, previous, retry);
  return { tag, changed: !same, head, feeds: result.map(r => ({
    sequence: r.state.sequence, expires: new Date(r.expiresAt).toISOString(), sha256: r.sha256 })) };
}
