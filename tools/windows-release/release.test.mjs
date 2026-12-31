import test from 'node:test';
import { existsSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { generateKeyPairSync } from 'node:crypto';
import { github } from './github.mjs';
import { rehearsal } from './rehearsal.mjs';
import { editions, importManifestKey, releasePair, repo, branch } from './release.mjs';
import { sha256 } from '../../browser/update/release-manifest.mjs';

async function fixture(t, sequences) {
  const directory = await mkdtemp(path.join(tmpdir(), 'cb-pair-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configs = {};
  for (const item of editions) {
    await mkdir(path.join(directory, item.dir));
    await writeFile(path.join(directory, item.dir, item.name), item.kind);
    configs[item.kind] = { schema: 1, product: 'com.claudestudio.browser', channel: 'stable',
      targets: { [item.feed.slice(0, -5)]: { minSequence: 1, projectTrust: true, signerPins: ['e'.repeat(64)],
        assets: ['https://github.com/' + repo + '/releases/download/'],
        feed: 'https://raw.githubusercontent.com/' + repo + '/' + branch + '/' + item.feed } } };
  }
  const { policies, getKey, state, execute } = rehearsal(configs, sequences);
  const scratch = await mkdtemp(path.join(directory, 'stage-'));
  const remote = github(scratch, execute);
  const run = async (override = {}) => releasePair({
    directory, version: '0.12.0', policies, remote, getKey, verify: async (_, item) => sha256(item.kind),
    scratch: await mkdtemp(path.join(directory, 'publish-')), ...override
  });
  return { run, state, remote, directory, execute, scratch };
}

test('both signed feeds increment independently and replay is read-only', async t => {
  const { run, state } = await fixture(t, [3, 7]);
  const result = await run();
  assert.deepEqual(result.feeds.map(f => f.sequence), [4, 8]);
  assert(result.feeds.every(f => f.expires === '2035-12-31T16:00:00.000Z'));
  assert.equal(state.uploads, 3);
  assert.equal(state.commits, 1);
  const again = await run({ getKey: () => assert.fail('no repeat signing') });
  assert.equal(again.changed, false);
  assert.equal(state.commits, 1);
  assert.equal(state.uploads, 3);
  await assert.rejects(run({ version: '0.11.1' }), /downgrade/);
});

test('untrusted previous signature and crossed editions fail before signing', async t => {
  const { run, state } = await fixture(t);
  const [a, b] = editions.map(e => e.feed);
  const old = state.feeds[a];
  state.feeds[a] = old.replace('0.11.0', '0.11.1');
  await assert.rejects(run(), /签名无效/);
  state.feeds[a] = state.feeds[b];
  await assert.rejects(run(), /版型/);
  assert.equal(state.uploads, 0);
});

test('wrong signing key, unsigned or changed second EXE cannot publish the first', async t => {
  const { run, state, directory } = await fixture(t);
  await assert.rejects(run({ getKey: () => generateKeyPairSync('ed25519').privateKey }), /签名无效/);
  await assert.rejects(run({ verify: async (_, item) => {
    if (item.kind === 'portable') throw Error('bad authenticode');
    return sha256(item.kind);
  } }), /bad authenticode/);
  await writeFile(path.join(directory, 'portable', 'ClaudeBrowser.exe'), 'wrong');
  await assert.rejects(run(), /changed/);
  assert.equal(state.uploads, 0);
});

test('slow uploads retry only missing assets and accept a lost acknowledgement exactly once', async t => {
  const { run, execute, scratch, state } = await fixture(t);
  const attempts = [];
  const remote = github(scratch, (cmd, args, input, options) => {
    if (cmd !== 'gh' || args[1] !== 'upload') return execute(cmd, args, input);
    assert.equal(args.length, 6);
    assert.equal(options.timeout, 2 * 60 * 60_000);
    assert.equal(options.http1, true);
    assert(!args.includes('--clobber'));
    attempts.push(path.basename(args[5]));
    if (attempts.length === 2) execute(cmd, args);
    if (attempts.length <= 2) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
    return execute(cmd, args);
  });
  await run({ remote });
  assert.deepEqual(attempts, [editions[0].name, editions[0].name, editions[1].name, 'SHA256SUMS.txt']);
  assert.equal(state.uploads, 3);
  assert.equal(state.commits, 1);
});

test('upload retries stop at a changed draft, a bad digest, a permanent error or the retry limit', async t => {
  for (const mode of ['replaced', 'bad bytes', 'denied', 'timeout']) {
    const { run, execute, scratch, state } = await fixture(t);
    let attempts = 0;
    const remote = github(scratch, (cmd, args, input) => {
      if (cmd !== 'gh' || args[1] !== 'upload') return execute(cmd, args, input);
      attempts++;
      if (mode === 'replaced') state.release.databaseId++;
      if (mode === 'bad bytes') {
        execute(cmd, args);
        state.release.assets[0].digest = 'sha256:' + '0'.repeat(64);
      }
      throw new Error(mode === 'denied' ? 'HTTP 403' : 'connection reset');
    });
    await assert.rejects(run({ remote }), /Release changed|hash mismatch|HTTP 403|connection reset/);
    assert.equal(attempts, mode === 'timeout' ? 3 : 1);
    assert(state.release.isDraft);
    assert.equal(state.commits, 0);
  }
});

test('slow public readback retries only the lost segment and rejects bad ranges or lengths', async t => {
  const { scratch } = await fixture(t);
  const block = 8 * 1024 * 1024;
  const bytes = Buffer.alloc(block + 123, 42);
  bytes.fill(8, block);
  for (const mode of ['retry', 'wrong range', 'truncated', 'ignored']) {
    const requests = [];
    const remote = github(scratch, (cmd, args) => {
      assert.equal(cmd, 'curl.exe');
      const range = args[args.indexOf('--range') + 1];
      const [start, end] = range.split('-').map(Number);
      requests.push(range);
      const file = args[args.indexOf('-o') + 1];
      if (start && mode === 'retry' && requests.length === 2) {
        writeFileSync(file, bytes.subarray(start, start + 8));
        throw Object.assign(new Error('network interrupted'), { status: 18 });
      }
      writeFileSync(file, bytes.subarray(start, mode === 'truncated' ? end : end + 1));
      if (mode === 'ignored') return '200';
      return '206 bytes ' + (mode === 'wrong range' ? start + 1 : start) + '-' + end + '/' + bytes.length;
    });
    const result = remote.downloadHash('https://assets.example.test/artifact', bytes.length);
    if (mode === 'retry') {
      assert.equal(await result, sha256(bytes));
      assert.deepEqual(requests, ['0-8388607', '8388608-8388730', '8388608-8388730']);
    } else {
      await assert.rejects(result, /range|truncated/);
      assert.equal(requests.length, 1);
    }
    assert(!existsSync(path.join(scratch, 'download.tmp')));
  }
});

test('uploaded digest mismatch keeps draft private', async t => {
  const { run, remote, state } = await fixture(t);
  const stage = remote.stage;
  remote.stage = (tag, files, check, oid, old) => stage(tag, files, assets => {
    assets[1].digest = 'sha256:' + '0'.repeat(64);
    check(assets);
  }, oid, old);
  await assert.rejects(run(), /hash mismatch/);
  assert(state.release.isDraft);
  assert.equal(state.commits, 0);
});

test('public download corruption blocks feeds and retry reuses published files', async t => {
  const { run, remote, state } = await fixture(t);
  const download = remote.downloadHash;
  remote.downloadHash = () => 'wrong';
  await assert.rejects(run(), /download mismatch/);
  assert(!state.release.isDraft);
  assert.equal(state.commits, 0);
  remote.downloadHash = download;
  await run();
  assert.equal(state.uploads, 3);
  assert.equal(state.commits, 1);
});

test('concurrent feed change prevents a stale commit', async t => {
  const { run, state, remote } = await fixture(t);
  const commit = remote.commit;
  remote.commit = (...args) => { state.oid = 'd'.repeat(40); return commit(...args); };
  await assert.rejects(run(), assert.AssertionError);
  assert.equal(state.commits, 0);
});

test('stale CDN retries the read, persistent corruption is reported without writing twice', async t => {
  const { run, remote, state } = await fixture(t);
  const stale = structuredClone(state.feeds);
  const read = remote.publicFeeds;
  let n = 0;
  remote.publicFeeds = pair => ++n === 1 ? stale : read(pair);
  await run({ retry: [1] });
  assert.equal(n, 2);
  remote.publicFeeds = () => stale;
  await assert.rejects(run(), /序号/);
  assert.equal(state.commits, 1);
});

test('verification mode never publishes a version ahead of the live pair', async t => {
  const { run, state } = await fixture(t);
  await assert.rejects(run({ checkOnly: true }), /wrong version/);
  assert.equal(state.uploads, 0);
});

test('a newer public release blocks stale publishing even if its feeds lag', async t => {
  const { run, state } = await fixture(t);
  state.latest = 'v0.13.0';
  await assert.rejects(run(), /diverges/);
  assert.equal(state.uploads, 0);
  assert.equal(state.commits, 0);
});

test('the following version advances both sequences again', async t => {
  const { run, state, directory } = await fixture(t);
  await run();
  state.release = undefined;
  for (const item of editions) await writeFile(path.join(directory, item.dir, item.name), 'new-' + item.kind);
  const result = await run({ version: '0.12.1', verify: async (_, item) => sha256('new-' + item.kind) });
  assert.deepEqual(result.feeds.map(f => f.sequence), [5, 5]);
  assert.equal(state.commits, 2);
});

test('publisher imports synthetic PKCS#8 and clears source buffers, including failures', () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  for (const format of ['pem', 'der']) {
    const bytes = Buffer.from(privateKey.export({ type: 'pkcs8', format }));
    assert(privateKey.equals(importManifestKey(bytes)));
    assert(bytes.every(b => !b));
  }
  const wrong = generateKeyPairSync('x25519').privateKey.export({ type: 'pkcs8', format: 'der' });
  assert.throws(() => importManifestKey(wrong), /Ed25519/);
  assert(wrong.every(b => !b));
});
