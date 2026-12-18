// Offline publisher. This file is not bundled with the client.
import { createPrivateKey } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { compileWindowsVerifier, verifyWindowsArtifact } from '../platform/windows-artifact.mjs';
import { desktopTarget } from './desktop-policy.mjs';
import { signReleaseManifest, checkReleaseManifest } from './release-manifest.mjs';

const [kind, config, file, sequence, expiry, output] = process.argv.slice(2);
if (!['setup', 'portable'].includes(kind) || !output || !process.env.CLAUDE_MANIFEST_KEY) {
  throw new Error('Expected setup|portable policy.json artifact.exe sequence expiry-UTC output.json and CLAUDE_MANIFEST_KEY (PEM path)');
}
const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url)));
const edition = kind === 'setup' ? 'setup' : undefined;
const target = desktopTarget(JSON.parse(await readFile(config)), 'win32', 'x64', version, edition);
const name = edition ? 'ClaudeBrowser-Setup.exe' : 'ClaudeBrowser.exe';
const url = target.assets[0] + 'v' + version + '/' + name;
if (!target.projectTrust || path.basename(file) !== name || !target.isGitHubReleaseAsset({ url, version }) ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(expiry)) throw new Error('Invalid project release arguments');
const scratch = await mkdtemp(path.join(path.dirname(path.resolve(output)), '.verify-'));
try {
  const verifierPath = await compileWindowsVerifier(path.join(scratch, 'verify.exe'),
    { projectTrust: true, installPins: target.signerPins, version });
  const { sha256 } = await verifyWindowsArtifact(path.resolve(file), {
    verifierPath, signerPins: target.signerPins, projectTrust: true, version, edition: kind
  });
  const key = createPrivateKey({ key: await readFile(process.env.CLAUDE_MANIFEST_KEY),
    passphrase: process.env.CLAUDE_MANIFEST_PASSPHRASE });
  const envelope = signReleaseManifest({ schema: 1, product: target.product, channel: target.channel,
    platform: target.platform, arch: target.arch, edition, version, sequence: Number(sequence),
    expiresAt: Date.parse(expiry), size: (await stat(file)).size, sha256, url }, key);
  checkReleaseManifest(envelope, target);
  await writeFile(output, envelope + '\n', { flag: 'wx' });
  console.log(name, version, sha256);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
