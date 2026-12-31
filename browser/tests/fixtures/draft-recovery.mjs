import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { createElectronWorkerSpawner, InstanceManager } from '../../instances/manager.ts';
import { until } from './offline-scenarios.mjs';

export const draftPath = '/chat/11111111-2222-3333-4444-555555555555';
export const draftHtml = '<!doctype html><div id="reader" style="height:160px;overflow-y:auto">' +
  '<div data-testid="user-message" style="height:2000px">fixture</div></div>' +
  '<div id="editor" class="ProseMirror" contenteditable="true"></div>';

export async function checkDraftRecovery({ root, tempDir, executable, certPem, mainUrl, proxyPort }) {
  const origin = new URL(mainUrl).origin;
  assert.equal(new URL(origin).hostname, 'fp-main.test');
  const url = origin + draftPath;
  const dir = path.join(tempDir, 'draft-app');
  const dataRoot = path.join(tempDir, 'draft-data');
  await mkdir(dir);
  await mkdir(dataRoot);
  await Promise.all(['main.cjs', 'page-preload.cjs', 'profile-empty.html'].map(name =>
    copyFile(path.join(root, 'dist-app', name), path.join(dir, name))));
  // The trusted origin substitution lives only in this throw-away worker. No production switch.
  await build({
    bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'],
    entryPoints: [path.join(root, 'browser/instances/worker-main.ts')],
    outfile: path.join(dir, 'instance-worker.cjs'),
    plugins: [{ name: 'loopback-draft', setup(builder) {
      builder.onLoad({ filter: /[\\/]session-recovery\.ts$/ }, async ({ path: file }) => {
        const source = await readFile(file, 'utf8');
        assert.ok(source.includes('https://claude.ai'));
        return { contents: source.replaceAll('https://claude.ai', origin), loader: 'ts' };
      });
    }}]
  });
  const id = 'draft-tab';
  for (const visible of [true, false]) {
    const manager = new InstanceManager({
      dataRoot, proxyPort, accounts: ['A', 'B'].map(accountId => ({ accountId, initialUrl: url,
        profile: { name: 'fixture', language: 'en-US', zone: 'America/New_York', mail: '', restoreSession: true } })),
      spawnWorker: createElectronWorkerSpawner({
        electronExecutable: executable, workerEntryPath: path.join(dir, 'main.cjs'),
        dispatchViaMain: true, trustedCertPemPath: certPem, trustedHosts: ['fp-main.test']
      })
    });
    try {
      manager.setContentBounds({ x: 60, y: 100, width: 860, height: 580 });
      manager.setHostVisible(visible);
      // Same tab ID and URL under two owners must resolve to different saved records.
      for (const account of ['A', 'B']) {
        const text = 'last edit ' + account;
        const top = account === 'A' ? 431 : 782;
        const evaluate = code => manager.evalInPage(account, code, id);
        await manager.activate(account, { focus: false, firstTab: { id, url } });
        if (visible) {
          await until(() => manager.snapshot(account).visible, 'visible draft editor');
          assert.equal(await evaluate('document.querySelector("#editor").textContent'), '');
          await evaluate('document.querySelector("#editor").textContent = ' + JSON.stringify(text) +
            '; document.querySelector("#reader").scrollTop = ' + top);
          await evaluate('window.undoMarker = ' + JSON.stringify(account));
          manager.closeTab(account, id, true);
          await manager.openTab(account, id, url, true);
          assert.equal(await evaluate('window.undoMarker'), account);
          assert.equal(await evaluate('document.querySelector("#reader").scrollTop'), top);
          assert.equal(manager.snapshot(account).tabs.filter(t => t.id === id).length, 1);
          console.log('PASS undo original document:', account);
          const login = origin + '/login';
          await manager.openTab(account, 'private', login, false);
          await manager.evalInPage(account, 'window.undoMarker = true', 'private');
          manager.closeTab(account, 'private', true);
          await manager.openTab(account, 'private', login, false);
          assert.equal(await manager.evalInPage(account, '!!window.undoMarker', 'private'), false);
          manager.closeTab(account, 'private');
          console.log('PASS private page not cached:', account);
          // Keep the previous destructive-close test: the disk path must still work independently.
          manager.closeTab(account, id);
          await manager.openTab(account, id, url, true);
        }
        const scenario = visible ? 'immediate close and undo' : 'hidden cold restart';
        await until(() => evaluate('document.querySelector("#editor")?.textContent === ' + JSON.stringify(text) +
          ' && document.querySelector("#reader")?.scrollTop === ' + top), account + ' ' + scenario, 12000);
        assert.equal(manager.snapshot(account).visible, visible);
        if (visible) {
          const second = draftPath.replace('11111111', '22222222');
          const switchTo = (route, value, position) => evaluate(
            'history.pushState(null, "", ' + JSON.stringify(route) + ');' +
            'document.querySelector("#editor").textContent = ' + JSON.stringify(value) + ';' +
            'document.querySelector("#reader").scrollTop = ' + position);
          await switchTo(second, 'second-' + account, 162);
          await new Promise(resolve => setTimeout(resolve, 2750));
          await switchTo(draftPath, '', 0);
          await until(() => evaluate('document.querySelector("#editor").textContent === ' + JSON.stringify(text) +
            ' && document.querySelector("#reader").scrollTop === ' + top), 'first conversation', 8000);
          await switchTo(second, '', 0);
          await until(() => evaluate('document.querySelector("#editor").textContent === ' + JSON.stringify('second-' + account) +
            ' && document.querySelector("#reader").scrollTop === 162'), 'second conversation', 8000);
          console.log('PASS per-conversation drafts', account);
        }
        console.log('PASS draft and scroll:', account, scenario, top);
      }
    } finally { await manager.shutdownAll(); }
  }
}
