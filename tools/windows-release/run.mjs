import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileWindowsVerifier, verifyWindowsArtifact } from '../../browser/platform/windows-artifact.mjs';
import { editions, importManifestKey, releasePair } from './release.mjs';
import { github } from './github.mjs';
import { rehearsal } from './rehearsal.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
process.chdir(root);
const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const [mode = '--rehearse', tag, ...extra] = process.argv.slice(2);
if (extra.length || (mode === '--publish' ? tag !== 'v' + version :
  !['--rehearse', '--verify'].includes(mode) || tag !== undefined)) {
  throw new Error('Use --rehearse, --verify or --publish v<exact package version>');
}

const vault = path.resolve('.prototype/project-signing-v1');
const config = {};
for (const { kind } of editions) config[kind] = JSON.parse(await readFile(path.join(vault, kind + '.json'), 'utf8'));

function signingKey() {
  if (mode !== '--publish') throw new Error('Signing disabled');
  const bytes = execFileSync(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', [
      "$ErrorActionPreference='Stop'", 'Add-Type -AssemblyName System.Security',
      "$blob=[IO.File]::ReadAllBytes((Resolve-Path -LiteralPath 'manifest.pk8.dpapi').Path)",
      '$key=[Security.Cryptography.ProtectedData]::Unprotect($blob,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
      '[Console]::OpenStandardOutput().Write($key,0,$key.Length)'
    ].join(';')], { cwd: vault, windowsHide: true, timeout: 15000 });
  return importManifestKey(bytes);
}

const temp = path.resolve('.prototype/release-checks');
await mkdir(temp, { recursive: true });
const scratch = await mkdtemp(path.join(temp, 'windows-'));
try {
  const demo = mode === '--rehearse' ? rehearsal(config) : undefined;
  const remote = github(scratch, demo?.execute);
  const result = await releasePair({
    version, scratch, remote, directory: path.resolve('release/windows/project', version),
    policies: demo?.policies ?? config, getKey: demo?.getKey ?? signingKey,
    checkOnly: mode === '--verify', retry: demo ? [] : [5000, 15000, 30000, 60000, 90000, 120000],
    async verify(file, { kind, policy }, version) {
      const verifierPath = await compileWindowsVerifier(path.join(scratch, kind + '.exe'),
        { installPins: policy.signerPins, projectTrust: true, version });
      const { sha256 } = await verifyWindowsArtifact(file, { verifierPath, signerPins: policy.signerPins,
        version, edition: kind, projectTrust: true });
      return sha256;
    }
  });
  console.log(mode, result);
  if (demo) console.log('Offline simulation only. Uploads:', demo.state.uploads, 'atomic commits:', demo.state.commits);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
