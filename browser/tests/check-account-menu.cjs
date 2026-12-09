// Measure the already-warm account switch in the real Windows application menu.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

module.exports = async function measureAccountMenu(win) {
  const { Menu, dialog } = require('electron');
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
    assert.equal(builds, 0, 'switching warmed accounts must reuse the installed menu');
    assert.equal(installs, 0, 'switching accounts must not reinstall the application menu');
    samples.sort((a, b) => a - b);
    console.log('Account switch menu:', JSON.stringify({
      switches: samples.length, builds, installs, buildMs, installMs, commandP50Ms: (samples[19] + samples[20]) / 2
    }));
  } finally {
    Menu.buildFromTemplate = build;
    Menu.setApplicationMenu = install;
  }

  const dispatch = async command => assert.equal(await shell('window.claudeBrowser.send(' + JSON.stringify(command) + ')'), undefined);
  const state = () => shell('window.claudeBrowser.read()');
  const installed = Menu.getApplicationMenu();
  const b = radios().find(item => item.accelerator === 'Ctrl+Alt+2');
  b.click({}, win, win.webContents);
  for (let i = 0; i < 100 && (await state()).account !== 'B'; i++) await delay(10);
  assert.equal((await state()).account, 'B');
  assert.equal(Menu.getApplicationMenu(), installed);
  check('B');

  await dispatch({ type: 'account-order', id: 'B', direction: -1 });
  assert.deepEqual(radios().map(item => item.label), ['账户 B', '账户 A']);
  check('B');
  const profile = (await state()).settings.profiles.B;
  await dispatch({ type: 'settings', open: true });
  for (let i = 0; i < 100 && !await shell('!!document.querySelector("form.settings-card")'); i++) await delay(10);
  await shell('window.claudeBrowser.markSettingsDirty(true)');
  const confirm = dialog.showMessageBox;
  let asked = 0;
  try {
    dialog.showMessageBox = async () => { asked++; return { response: 0 }; };
    radios().find(item => item.label === '账户 A').click({}, win, win.webContents);
    await dispatch({ type: 'settings', open: true }); // Queued after the native click.
    assert.equal(asked, 1);
    assert.equal((await state()).account, 'B');
    check('B');
  } finally {
    dialog.showMessageBox = confirm;
  }
  await dispatch({ type: 'save', id: 'B', port: (await state()).settings.port, profile: { ...profile, name: 'Menu fixture' } });
  assert.deepEqual(radios().map(item => [item.label, item.checked, item.accelerator]), [
    ['Menu fixture', true, 'Ctrl+Alt+2'], ['账户 A', false, 'Ctrl+Alt+1']
  ]);
};
