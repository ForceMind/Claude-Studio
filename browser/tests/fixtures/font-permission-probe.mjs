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
  const win = new BrowserWindow({ show: true, webPreferences: { sandbox: true } });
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
      for (const [key, item] of Object.entries(views)) item.setVisible(key === id);
      win.show();
      win.moveTop();
      win.focus();
      view.webContents.focus();
      const deadline = Date.now() + 5000;
      while (!await view.webContents.executeJavaScript("document.hasFocus() && document.visibilityState === 'visible'")) {
        if (Date.now() >= deadline) throw new Error(id + ' ' + JSON.stringify({
          windowVisible: win.isVisible(), windowFocused: win.isFocused(), bounds: win.getBounds(),
          page: await view.webContents.executeJavaScript('[document.visibilityState, document.hasFocus()]')
        }));
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const state = await view.webContents.executeJavaScript(
        "navigator.permissions.query({name: 'local-fonts'}).then(permission => permission.state)");
      const result = await view.webContents.executeJavaScript(`(async () => {
        try {
          const fonts = await window.queryLocalFonts();
          if (!Array.isArray(fonts)) throw new TypeError('Expected a list');
          return { read: fonts.length === 0 ? 'empty' : 'nonempty' };
        } catch (error) { return { read: error.name, message: error.message }; }
      })()`, true);
      assert.equal(state, id === 'A' ? 'granted' : 'denied');
      if (id === 'A') assert.equal(result.read, 'nonempty', JSON.stringify(result));
      else assert.ok(['empty', 'NotAllowedError'].includes(result.read), JSON.stringify(result));
      results.push({ id, state, ...result });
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
