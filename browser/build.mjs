import { build } from 'esbuild';
import { copyFile, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { desktopTarget, normalizeDesktopPolicy, releaseFuses } from './update/desktop-policy.mjs';
import { sha256 } from './update/release-manifest.mjs';
import { installedMarker } from './shell/windows-edition.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = path.join(root, 'dist-app');
const entry = name => path.join(root, 'browser', 'shell', name);
const packaging = process.argv.includes('--package');
const installer = process.argv.includes('--installer');
const buildAll = process.argv.includes('--all');
const checkOnly = process.argv.includes('--check-only');
const policyArgument = process.argv.find(argument => argument.startsWith('--release-policy='));
const nativeDistArgument = process.argv.find(argument => argument.startsWith('--native-electron-dist='));
let nativeElectronDist;
if (packaging && (process.platform !== 'win32' || process.arch !== 'x64')) {
  throw new Error('本项目的 Windows 发布包需要 Windows x64 构建环境。');
}
const verifierFile = path.join(out, 'windows-authenticode.exe');
let release = null;
let windowsTarget;
if ((installer || checkOnly || buildAll) && !packaging) throw new Error('所选目标需要打包。');
if (buildAll && (!checkOnly || installer)) throw new Error('--all 仅用于同时构建无签名便携和安装检查包。');
if (checkOnly && policyArgument) throw new Error('本地检查包使用无签名构建。');
if (nativeDistArgument) {
  if (!checkOnly && !policyArgument) throw new Error('实验内核需检查包或项目签名策略。');
  const supplied = nativeDistArgument.slice('--native-electron-dist='.length);
  if (!path.isAbsolute(supplied)) throw new Error('请输入实验 Electron 归档的绝对目录。');
  nativeElectronDist = await realpath(supplied);
  const relative = path.relative(await realpath(path.join(root, '.prototype')), nativeElectronDist);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('实验 Electron 归档必须位于本项目 .prototype 的子目录中。');
  }
  if (!(await stat(path.join(nativeElectronDist, 'electron.exe'))).isFile()) {
    throw new Error('实验 Electron 归档缺少 electron.exe。');
  }
}
if (policyArgument) {
  if (!packaging) throw new Error('生产更新策略只用于签名打包。');
  const config = normalizeDesktopPolicy(JSON.parse(await readFile(policyArgument.slice('--release-policy='.length), 'utf8')));
  const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  windowsTarget = desktopTarget(config, 'win32', 'x64', version, installer ? 'setup' : undefined);
  if (nativeElectronDist && !windowsTarget.projectTrust) throw new Error('实验内核不能进入正式签名通道。');
  if (windowsTarget.projectTrust) process.env.ELECTRON_BUILDER_OFFLINE = 'true';
  release = { config };
}

await mkdir(out, { recursive: true });
if (windowsTarget) {
  const { compileWindowsVerifier } = await import('./platform/windows-artifact.mjs');
  await compileWindowsVerifier(verifierFile, {
    installPins: windowsTarget.signerPins, projectTrust: windowsTarget.projectTrust, version: windowsTarget.installedVersion
  });
} else {
  await rm(verifierFile, { force: true });
}

const electron = { bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22' };
const bundleMain = () => build({ ...electron, entryPoints: [entry('main.ts')], outfile: path.join(out, 'main.cjs'),
  define: { __DESKTOP_RELEASE__: JSON.stringify(release) } });
await Promise.all([
  ...(release ? [] : [bundleMain()]),
  build({ ...electron, entryPoints: [path.join(root, 'browser', 'instances', 'worker-main.ts')], outfile: path.join(out, 'instance-worker.cjs') }),
  build({ ...electron, entryPoints: [entry('preload.ts')], outfile: path.join(out, 'preload.cjs') }),
  build({ ...electron, entryPoints: [entry('page-preload.ts')], outfile: path.join(out, 'page-preload.cjs') }),
  build({
    bundle: true, platform: 'browser', target: 'chrome135', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    entryPoints: [entry('renderer.tsx')], outfile: path.join(out, 'renderer.js'),
    minify: true, legalComments: 'inline'
  }),
  ...['index.html', 'profile-empty.html'].map(name => copyFile(entry(name), path.join(out, name))),
  copyFile(path.join(root, 'browser', 'assets', 'icon.png'), path.join(out, 'icon.png'))
]);

if (packaging) {
  const tempRoot = path.join(root, '.build-temp');
  await mkdir(tempRoot, { recursive: true });
  process.env.TEMP = tempRoot;
  process.env.TMP = tempRoot;
  process.env.ELECTRON_BUILDER_CACHE ??= path.join(root, '.electron-builder-cache');
  // Unsigned check packages use 7-Zip normal level (-mx=5) unless explicitly overridden,
  // avoiding multi-minute LZMA2 ultra (-mx=9) stalls while keeping release builds unchanged.
  if (checkOnly) process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL ??= '5';
  const { Arch, Platform, build: packageApp } = await import('electron-builder');
  const { verifyPackage, sha256: hashFile } = await import('./verify-package.mjs');
  const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const checksRoot = path.join('release', 'windows', nativeElectronDist ? 'native-checks' : 'checks', version);
  async function packageEdition(isInstaller) {
    const prepackaged = buildAll && isInstaller ? path.join(root, checksRoot, 'portable', 'win-unpacked') : undefined;
    const installerMarkerFile = prepackaged ? path.join(prepackaged, 'resources', installedMarker) : path.join(tempRoot, installedMarker);
    if (isInstaller && !prepackaged) await writeFile(installerMarkerFile, 'installed\n');
    const output = checkOnly ? path.join(checksRoot, isInstaller ? 'installer' : 'portable') :
      windowsTarget?.projectTrust ? path.join('release/windows/project', version, isInstaller ? 'installer' : 'portable') :
      isInstaller ? (release ? 'release/windows/stable/installer' : 'release/windows/installer') :
      (release ? 'release/windows/stable' : 'release');
    // The portable EXE is finalized before the shared application directory gets the installation marker.
    const marker = prepackaged ? await open(installerMarkerFile, 'wx') : undefined;
    try {
      if (marker) {
        try {
          await marker.writeFile('installed\n');
        } finally {
          await marker.close();
        }
        console.log('NSIS reuses ' + path.relative(root, prepackaged));
      }
      await packageApp({ projectDir: root, targets: Platform.WINDOWS.createTarget([isInstaller ? 'nsis' : 'portable'], Arch.x64), publish: 'never',
        prepackaged,
        config: {
          directories: { output },
          ...(nativeElectronDist ? { electronDist: nativeElectronDist } : {}),
          ...(isInstaller && !prepackaged ? { extraResources: [{ from: installerMarkerFile, to: installedMarker }] } : {}),
          ...(release ? {
            forceCodeSigning: true, electronFuses: releaseFuses, win: { signExecutable: true, ...(windowsTarget.projectTrust ? { signtoolOptions: { signingHashAlgorithms: ['sha256'] } } : {}) },
            async beforePack({ packager }) {
              if (!await packager.signIf(verifierFile)) throw new Error('正式包需要先签名 Windows 安装助手。');
              release.verifierHash = sha256(await readFile(verifierFile));
              await bundleMain();
            }
          } : {})
        } });
    } finally {
      if (marker) await rm(installerMarkerFile);
    }

    return path.join(root, output, isInstaller ? 'ClaudeBrowser-Setup.exe' : 'ClaudeBrowser.exe');
  }

  const electronExecutable = nativeElectronDist && path.join(nativeElectronDist, 'electron.exe');

  async function verifyEdition(artifact, isInstaller) {
    const hash = await verifyPackage(artifact, { installer: isInstaller, verifierHash: release?.verifierHash, electronExecutable });
    if (release) {
      if (!release.verifierHash) throw new Error('正式包缺少签名安装助手。');
      const { verifyWindowsArtifact } = await import('./platform/windows-artifact.mjs');
      const result = await verifyWindowsArtifact(artifact, { verifierPath: verifierFile,
        signerPins: windowsTarget.signerPins, projectTrust: windowsTarget.projectTrust, version: windowsTarget.installedVersion, edition: isInstaller ? 'setup' : 'portable' });
      if (result.sha256 !== hash) throw new Error('签名验证的包与已解包验证的文件不同。');
      console.log('已生成签名发布候选包：' + artifact);
    } else if (isInstaller || checkOnly) {
      console.log('Windows 包已通过校验：' + artifact);
    } else {
      const launcher = path.join(root, 'ClaudeBrowser.exe');
      const backup = path.join(root, 'release', 'previous-launcher.exe');
      const pending = path.join(tempRoot, 'launcher-' + randomUUID() + '.tmp');
      const current = await hashFile(launcher).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (current && current !== hash) {
        const { constants } = await import('node:fs');
        await copyFile(launcher, backup, constants.COPYFILE_EXCL).catch(error => {
          if (error.code !== 'EEXIST') throw error;
        });
      }
      try {
        await copyFile(artifact, pending);
        if (await hashFile(pending) !== hash) throw new Error('复制后的 EXE 校验失败。');
        await rename(pending, launcher);
      } finally {
        await rm(pending, { force: true });
      }
      console.log('入口已更新：' + launcher);
      const { updateLocalLauncher } = await import('./local-install.mjs');
      const installed = await updateLocalLauncher(artifact, hash);
      if (installed) console.log('本机已更新：' + installed);
    }
  }

  if (buildAll) {
    const portable = await packageEdition(false);
    // Verification reads the finalized EXE into its own scratch directory, while NSIS reads win-unpacked.
    const results = await Promise.allSettled([
      verifyEdition(portable, false),
      packageEdition(true).then(artifact => verifyEdition(artifact, true))
    ]);
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length) {
      for (const error of failures) console.error(error?.stack?.slice(-700) ?? error);
      throw new AggregateError(failures, 'Windows 双包构建或校验失败。');
    }
  } else {
    await verifyEdition(await packageEdition(installer), installer);
  }
}
