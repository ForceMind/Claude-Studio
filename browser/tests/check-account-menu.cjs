// Measure the already-warm account switch in the real Windows application menu.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

module.exports = async function measureAccountMenu(win) {
  const { Menu } = require('electron');
  const shell = code => win.webContents.executeJavaScript(code);
  const switchTo = id => shell(`(async () => {
    const start = performance.now();
    const error = await window.claudeBrowser.send({ type: 'account', id: ${JSON.stringify(id)} });
    if (error) throw new Error(error);
    return performance.now() - start;
  })()`);
  const radios = () => Menu.getApplicationMenu().items.find(i => i.label === '账户').submenu.items
    .filter(i => i.type === 'radio');
  function check(id) {
    assert.deepEqual(radios().filter(item => item.checked).map(item => item.label), ['账户 ' + id]);
  }

  for (const [id, title] of [['B', 'Page 0'], ['A', 'Page 9']]) {
    await switchTo(id);
    let ready = false;
    for (let attempt = 0; attempt < 250 && !ready; attempt++) {
      const state = await shell('window.claudeBrowser.read()');
      ready = state.account === id && state.tabs.some(tab => tab.title === title && tab.loading === false);
      if (!ready) await delay(40);
    }
    assert.ok(ready, 'both account pages must be warm');
    check(id);
  }

  const build = Menu.buildFromTemplate;
  const install = Menu.setApplicationMenu;
  let builds = 0, installs = 0, buildMs = 0, installMs = 0;
  Menu.buildFromTemplate = function (template) {
    if (!template.some(item => item.label === '账户')) return build.call(this, template);
    const start = performance.now();
    const result = build.call(this, template);
    buildMs += performance.now() - start;
    builds++;
    return result;
  };
  Menu.setApplicationMenu = function (menu) {
    const start = performance.now();
    const result = install.call(this, menu);
    installMs += performance.now() - start;
    installs++;
    return result;
  };
  try {
    const samples = [];
    for (let i = 0; i < 40; i++) {
      const id = i % 2 === 0 ? 'B' : 'A';
      samples.push(await switchTo(id));
      check(id);
    }
    samples.sort((a, b) => a - b);
    console.log('Account switch menu:', JSON.stringify({
      switches: samples.length, builds, installs, buildMs, installMs, commandP50Ms: (samples[19] + samples[20]) / 2
    }));
  } finally {
    Menu.buildFromTemplate = build;
    Menu.setApplicationMenu = install;
  }
};
