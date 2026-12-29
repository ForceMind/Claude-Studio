import { execFileSync } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { branch, editions, repo } from './release.mjs';
import { sha256 } from '../../browser/update/release-manifest.mjs';

function run(command, args, input) {
  return execFileSync(command, args, { input, encoding: 'utf8', windowsHide: true,
    maxBuffer: 4 * 1024 * 1024, timeout: 30 * 60_000 }).trim();
}

export function github(scratch, execute = run) {
  const gh = (...args) => execute('gh', args);
  const api = route => JSON.parse(gh('api', 'repos/' + repo + '/' + route));
  const head = () => api('git/ref/heads/' + branch).object.sha;
  const view = tag => JSON.parse(gh('release', 'view', tag, '-R', repo, '--json',
    'tagName,isDraft,isPrerelease,targetCommitish,assets'));
  const curl = (...args) => execute('curl.exe', ['-q', '-fsS', '--proto', '=https', '--max-time', '1500', ...args]);

  return {
    snapshot() {
      const oid = head();
      const feeds = {};
      for (const { feed } of editions) {
        const file = api('contents/' + feed + '?ref=' + oid);
        if (file.type !== 'file' || file.encoding !== 'base64' || file.size > 16384) throw new Error('Bad feed file');
        feeds[feed] = Buffer.from(file.content, 'base64').toString();
      }
      return { oid, feeds };
    },
    stage(tag, files, check, oid, previousTag) {
      const git = (...args) => execute('git', args);
      const sha = git('rev-parse', 'HEAD');
      if (git('branch', '--show-current') !== 'claude-browser' || git('status', '--porcelain') ||
        api('git/ref/heads/claude-browser').object.sha !== sha) throw new Error('Use a clean, synchronized claude-browser');
      const latest = api('releases/latest');
      if (![previousTag, tag].includes(latest.tag_name)) throw new Error('Latest release diverges from feeds');
      const list = JSON.parse(gh('release', 'list', '-R', repo, '--limit', '100', '--json', 'tagName'));
      if (latest.tag_name !== tag && !list.some(row => row.tagName === tag)) {
        if (git('ls-remote', 'origin', 'refs/tags/' + tag)) throw new Error('Tag already exists');
        gh('release', 'create', tag, '-R', repo, '--draft', '--target', sha, '--title',
          'Claude Browser ' + tag + ' · Windows x64', '--notes',
          '安装版和便携版均为项目自签版本。请核对附件 SHA256SUMS.txt，Windows 可能提示未知发布者。');
      }
      const release = view(tag);
      if (release.targetCommitish !== sha || release.tagName !== tag || release.isPrerelease) {
        throw new Error('Different release already exists');
      }
      if (!release.isDraft) return;
      // Resume interrupted uploads, without --clobber.
      const missing = files.filter(f => !release.assets.some(a => a.name === f.name));
      if (missing.length) gh('release', 'upload', tag, '-R', repo, ...missing.map(f => f.file));
      const uploaded = view(tag);
      if (!uploaded.isDraft || uploaded.isPrerelease || uploaded.targetCommitish !== sha ||
        api('releases/latest').tag_name !== previousTag) throw new Error('Release changed during upload');
      check(uploaded.assets);
      if (head() !== oid) throw new Error('Feed changed before publishing');
      gh('release', 'edit', tag, '-R', repo, '--draft=false', '--latest');
    },
    published(tag) {
      const release = view(tag);
      if (release.isDraft || release.isPrerelease || release.tagName !== tag ||
        api('releases/latest').tag_name !== tag) throw new Error('Expected public Latest release');
      return release.assets;
    },
    async downloadHash(url, size) {
      const file = path.join(scratch, 'download.tmp');
      try {
        curl('--retry', '2', '--retry-delay', '3', '-L', '--max-redirs', '1', '--max-filesize', String(size), '-o', file, url);
        const data = await readFile(file);
        if (data.length !== size) throw new Error('Public download truncated');
        return sha256(data);
      } finally { await rm(file, { force: true }); }
    },
    commit(oid, feeds, tag) {
      const input = {
        branch: { repositoryNameWithOwner: repo, branchName: branch },
        expectedHeadOid: oid, message: { headline: 'Update Windows manifests for ' + tag },
        fileChanges: { additions: editions.map(({ feed }) => ({
          path: feed, contents: Buffer.from(feeds[feed]).toString('base64')
        })) }
      };
      const query = 'mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }';
      const response = JSON.parse(execute('gh', ['api', 'graphql', '--input', '-'],
        JSON.stringify({ query, variables: { input } })));
      const commit = response.data?.createCommitOnBranch?.commit?.oid;
      if (response.errors || !commit) throw new Error('Atomic feed update failed');
      return commit;
    },
    publicFeeds(pair) {
      return Object.fromEntries(pair.map(({ feed, policy }) =>
        [feed, curl('--max-filesize', '16384', policy.feed) + '\n']));
    }
  };
}
