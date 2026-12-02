import assert from 'node:assert/strict';
import path from 'node:path';
import { app, BrowserWindow, WebContentsView } from 'electron';
import { loadSettings } from '../../settings.mjs';
import { AccountNetwork } from '../../shell/network';

const [root, shellRoot] = process.argv.slice(-2);
const origin = 'http://localhost:43219';
const network = new AccountNetwork(() => {});
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-quic');
app.setPath('userData', root);
app.on('window-all-closed', () => {});

async function run() {
  await app.whenReady();
  const config = await loadSettings(root);
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  const views = {};
  try {
    for (const id of ['A', 'B']) {
      const space = await network.connect(id, config.port, config.profiles[id]);
      const view = new WebContentsView({ webPreferences: network.webPreferences(space) });
      win.contentView.addChildView(view);
      view.setBounds({ x: 0, y: 0, width: 500, height: 320 });
      assert.equal(await network.prepare(view.webContents, space, path.join(shellRoot, 'profile-empty.html')), true);
      await view.webContents.loadURL(origin + '/' + id);
      assert.equal(await view.webContents.executeJavaScript('document.title'), 'Synthetic font permission check');
      views[id] = view;
    }
    const results = [];
    for (const id of ['A', 'B', 'A']) {
      const view = views[id];
      win.contentView.addChildView(view);
      win.show();
      view.webContents.focus();
      const result = await view.webContents.executeJavaScript(`(async () => {
        const state = (await navigator.permissions.query({name: 'local-fonts'})).state;
        try {
          const fonts = await window.queryLocalFonts();
          return { state, exposed: fonts.length > 0 };
        } catch (error) { return { state, exposed: false, error: error.name }; }
      })()`, true);
      assert.deepEqual(result, id === 'A' ? { state: 'granted', exposed: true } :
        { state: 'denied', exposed: false, error: 'NotAllowedError' });
      results.push({ id, ...result });
    }
    console.log(JSON.stringify({ electron: process.versions.electron, chromium: process.versions.chrome, results }));
    await network.flushStorage();
  } finally {
    for (const view of Object.values(views)) view.webContents.close();
    win.destroy();
    network.close();
  }
}

run().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
