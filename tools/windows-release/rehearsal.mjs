// Local-only GitHub CLI double. Unknown commands fail instead of falling through to a shell.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { branch, repo, manifest, targets } from './release.mjs';
import { sha256, signReleaseManifest } from '../../browser/update/release-manifest.mjs';

export function rehearsal(config, sequences = [3, 3]) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const policies = structuredClone(config);
  for (const policy of Object.values(policies)) policy.publicKey = publicKey.export({ type: 'spki', format: 'pem' });
  const fixtures = targets(policies);
  const source = 'a'.repeat(40);
  const state = {
    oid: 'b'.repeat(40), latest: 'v0.11.0', commits: 0, uploads: 0,
    feeds: Object.fromEntries(fixtures.map((item, i) => {
      const old = manifest(item, '0.11.0', sequences[i], { size: 3, hash: sha256('old') });
      return [item.feed, signReleaseManifest(old, privateKey) + '\n'];
    }))
  };
  const assets = new Map();

  function execute(command, args, stdin) {
    if (command === 'git') {
      if (args[0] === 'rev-parse') return source;
      if (args[0] === 'branch') return 'claude-browser';
      if (['status', 'ls-remote'].includes(args[0])) return '';
    }
    if (command === 'curl.exe') {
      const url = args.at(-1);
      const feed = fixtures.find(t => t.policy.feed === url);
      if (feed) return state.feeds[feed.feed].trim();
      assert(url.startsWith('https://github.com/' + repo + '/releases/download/' + state.latest + '/'));
      const bytes = readFileSync(assets.get(basename(url)));
      const output = args[args.indexOf('-o') + 1];
      if (args.includes('--range')) {
        const [start, end] = args[args.indexOf('--range') + 1].split('-').map(Number);
        writeFileSync(output, bytes.subarray(start, end + 1));
        return '206 bytes ' + start + '-' + end + '/' + bytes.length;
      }
      writeFileSync(output, bytes);
      return '200';
    }
    if (command === 'gh' && args[0] === 'api') {
      if (args[1] === 'graphql') {
        const { variables: { input } } = JSON.parse(stdin);
        assert.equal(input.expectedHeadOid, state.oid);
        assert.deepEqual(input.branch, { repositoryNameWithOwner: repo, branchName: branch });
        const updates = input.fileChanges.additions;
        assert.deepEqual(updates.map(u => u.path), fixtures.map(t => t.feed));
        state.feeds = Object.fromEntries(updates.map(u => [u.path, Buffer.from(u.contents, 'base64').toString()]));
        state.commits++;
        state.oid = sha256(JSON.stringify(state.feeds)).slice(0, 40);
        return JSON.stringify({ data: { createCommitOnBranch: { commit: { oid: state.oid } } } });
      }
      assert(args[1].startsWith('repos/' + repo + '/'));
      const route = args[1].slice(('repos/' + repo + '/').length);
      if (route === 'releases/latest') return JSON.stringify({ tag_name: state.latest });
      if (route.startsWith('git/ref/heads/')) return JSON.stringify({ object: {
        sha: route.endsWith(branch) ? state.oid : source
      } });
      if (route.startsWith('contents/')) {
        assert(route.endsWith('?ref=' + state.oid));
        const raw = state.feeds[route.split('?')[0].slice(9)];
        return JSON.stringify({ encoding: 'base64', type: 'file', size: raw.length, content: Buffer.from(raw).toString('base64') });
      }
    }
    if (command === 'gh' && args[0] === 'release') {
      const tag = args[2];
      assert(args.includes(repo));
      switch (args[1]) {
        case 'list': return JSON.stringify(state.release ? [state.release] : []);
        case 'create':
          assert(args.includes('--draft') && !state.release);
          assets.clear();
          state.release = { databaseId: 1, tagName: tag, targetCommitish: source, isDraft: true, isPrerelease: false, assets: [] };
          return '';
        case 'view': return JSON.stringify(state.release);
        case 'upload':
          for (const file of args.slice(5)) {
            const name = basename(file), bytes = readFileSync(file);
            assert(!assets.has(name));
            assets.set(name, file);
            state.uploads++;
            state.release.assets.push({ name, size: bytes.length, state: 'uploaded', digest: 'sha256:' + sha256(bytes) });
          }
          return '';
        case 'edit':
          assert(args.includes('--draft=false') && args.includes('--latest'));
          state.release.isDraft = false;
          state.latest = tag;
          return '';
      }
    }
    throw new Error('Unexpected rehearsal command: ' + command + ' ' + args[0]);
  }
  return { policies, getKey: () => privateKey, state, execute };
}
