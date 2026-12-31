import { execFileSync } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { branch, checkAssets, editions, repo } from './release.mjs';
import { createHash } from 'node:crypto';

function transientUpload(error) {
  return ['ETIMEDOUT', 'ECONNRESET', 'EPIPE'].includes(error.code) ||
    /timed? ?out|unexpected EOF|connection reset|HTTP (?:408|429|50[0234])\b/i.test(String(error.stderr || error.message));
}

function run(command, args, input, { timeout = 30 * 60_000, http1 = false } = {}) {
  return execFileSync(command, args, { input, encoding: 'utf8', windowsHide: true,
    maxBuffer: 4 * 1024 * 1024, timeout,
    ...(http1 && { env: { ...process.env, GODEBUG: [process.env.GODEBUG, 'http2client=0'].filter(Boolean).join(',') } })
  }).trim();
}

export function github(scratch, execute = run) {
  const gh = (...args) => execute('gh', args);
  const api = route => JSON.parse(gh('api', 'repos/' + repo + '/' + route));
  const head = () => api('git/ref/heads/' + branch).object.sha;
  const view = tag => JSON.parse(gh('release', 'view', tag, '-R', repo, '--json',
    'databaseId,tagName,isDraft,isPrerelease,targetCommitish,assets'));
  const curl = (...args) => execute('curl.exe', ['-q', '-fsS', '--proto', '=https', '--max-time', '1500', ...args],
    undefined, { timeout: 80 * 60_000 });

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
      // A lost upload acknowledgement is ambiguous. Read the same draft before retrying.
      const refresh = () => {
        const current = view(tag);
        if (!current.isDraft || current.isPrerelease || current.tagName !== tag ||
            !release.databaseId || current.databaseId !== release.databaseId || current.targetCommitish !== sha ||
            api('releases/latest').tag_name !== previousTag || head() !== oid ||
            api('git/ref/heads/claude-browser').object.sha !== sha) throw new Error('Release changed during upload');
        const present = files.filter(f => current.assets.some(asset => asset.name === f.name));
        checkAssets(current.assets, present);
        return current;
      };
      let uploaded = refresh();
      for (const item of files) {
        for (let attempt = 0; !uploaded.assets.some(asset => asset.name === item.name); attempt++) {
          let failure;
          try {
            execute('gh', ['release', 'upload', tag, '-R', repo, item.file], undefined,
              { timeout: 2 * 60 * 60_000, http1: true });
          } catch (error) { failure = error; }
          uploaded = refresh();
          if (uploaded.assets.some(asset => asset.name === item.name)) break;
          if (!failure) throw new Error('GitHub did not confirm upload: ' + item.name);
          if (attempt >= 2 || !transientUpload(failure)) throw failure;
        }
      }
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
      if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Invalid asset size');
      const file = path.join(scratch, 'download.tmp');
      const digest = createHash('sha256');
      const chunk = 8 * 1024 * 1024;
      for (let start = 0; start < size; start += chunk) {
        const end = Math.min(start + chunk, size) - 1;
        const range = size > chunk ? ['--range', start + '-' + end] : [];
        const expected = range.length ? '206 bytes ' + start + '-' + end + '/' + size : '200';
        for (let attempt = 0; ; attempt++) {
          try {
            const result = curl('--retry', '2', '--retry-delay', '3', '--speed-limit', '1', '--speed-time', '120',
              '-L', '--max-redirs', '1', '--max-filesize', String(end - start + 1), ...range,
              '--write-out', '%{response_code} %header{content-range}', '-o', file, url);
            if (result !== expected) throw new Error('Unexpected public download range');
            const data = await readFile(file);
            if (data.length !== end - start + 1) throw new Error('Public download truncated');
            digest.update(data);
            break;
          } catch (error) {
            // Retry a dropped connection from this segment only. Never concatenate a partial response.
            if (attempt >= 2 || ![18, 52, 56, 92].includes(error.status)) throw error;
          } finally { await rm(file, { force: true }); }
        }
      }
      return digest.digest('hex');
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
