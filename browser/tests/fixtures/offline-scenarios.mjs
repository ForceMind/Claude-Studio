import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export async function until(condition, description, limit = 5000) {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    if (await condition()) return;
    await delay(50);
  }
  throw new Error('INCOMPLETE: ' + description);
}

export async function checkMailRouting(manager, mainUrl, mailUrl, seen) {
  const mailbox = 'mailbox:shared-1';
  const syntheticLink = 'https://claude.ai/login?token=offline-magic';
  const original = manager.openTab;
  const routed = [];
  // Observe the exact host decision, then load a reserved loopback fixture
  // instead of sending a login-shaped URL to a public service.
  manager.openTab = function (id, tabId, url, activate) {
    assert.equal(url, syntheticLink);
    assert.equal(activate, true);
    routed.push(id);
    return original.call(this, id, tabId, mainUrl + 'handoff/' + id, activate);
  };
  try {
    for (const target of [undefined, 'A', 'B']) {
      await manager.activate(mailbox, { focus: false });
      const before = ['A', 'B'].map(id => manager.snapshot(id).tabs.length);
      await manager.evalInPage(mailbox, 'void window.open(' + JSON.stringify(syntheticLink) + ', "_blank")');
      await until(() => manager.claudeLink, 'mailbox link interception');
      assert.ok(manager.claudeLink, 'Mailbox Claude link must be intercepted by trusted shell');
      assert.equal(manager.claudeLink.url, syntheticLink);
      assert.equal(manager.claudeLink.sourceSpace, mailbox);
      const request = manager.claudeLink.id;
      const choice = await manager.resolveClaudeLink(request, target);
      assert.equal(manager.claudeLink, null);
      assert.equal(choice.cancelled, !target);
      assert.equal((await manager.resolveClaudeLink(request, 'B')).cancelled, true, 'single use');
      if (!target) {
        assert.deepEqual(routed, []);
        assert.deepEqual(['A', 'B'].map(id => manager.snapshot(id).tabs.length), before);
        continue;
      }
      const other = target === 'A' ? 'B' : 'A';
      assert.ok(choice.tabId);
      const data = await manager.evalInPage(target,
        '({href:location.href, owner:localStorage.getItem("owner"), cookie:document.cookie})', choice.tabId);
      assert.equal(data.href, mainUrl + 'handoff/' + target);
      assert.equal(data.owner, 'TOKEN_' + target);
      assert.equal(data.cookie, 'owner=TOKEN_' + target);
      assert.equal(manager.snapshot(other).tabs.length, before[other === 'A' ? 0 : 1]);
      assert.equal(await manager.evalInPage(other, 'localStorage.getItem("owner")'), 'TOKEN_' + other);
      assert.equal(await manager.evalInPage(mailbox, 'location.href'), mailUrl);
      assert.equal(await manager.evalInPage(mailbox, 'document.cookie'), '');
      manager.closeTab(target, choice.tabId);
      await until(() => !manager.snapshot(target).tabs.some(tab => tab.id === choice.tabId), 'handoff tab closed');
    }
    assert.deepEqual(routed, ['A', 'B']);
    assert.deepEqual(seen.filter(r => r.path.startsWith('/handoff/')).map(r => [r.path, r.cookie]),
      [['/handoff/A', 'owner=TOKEN_A'], ['/handoff/B', 'owner=TOKEN_B']]);
  } finally {
    manager.openTab = original;
  }
}

export async function checkBusyAccount(manager, stream, upload) {
  const show = id => manager.activate(id, { focus: false });
  const check = async reason => {
    const pid = manager.snapshot('B').pid;
    await show('A');
    assert.ok(!(await manager.hibernateIdle(Date.now() + 60_000)).includes('B'), reason);
    assert.equal(manager.snapshot('B').pid, pid);
    await show('B');
  };
  await show('B');
  await manager.evalInPage('B', 'void (window.activeTransfer = fetch("/stream").then(res => res.text()))');
  await until(() => stream(), 'stream reached server');
  try { await check('active response body'); }
  finally { stream()?.end('complete'); }
  assert.equal(await manager.evalInPage('B', 'window.activeTransfer'), 'start-complete');
  await manager.evalInPage('B', `void (window.activeUpload =
    fetch('/upload', { method: 'POST', body: new Blob([new Uint8Array(4194304)]) }).then(res => res.text()))`);
  await until(() => upload(), 'upload reached server');
  try { await check('pending POST upload'); }
  finally { upload()?.resume(); }
  assert.equal(await manager.evalInPage('B', 'window.activeUpload'), '4194304');
  await manager.evalInPage('B', 'void (window.childWindow = window.open("/hold", "_blank", "width=410,height=320"))');
  await until(() => manager.evalInPage('B', 'window.childWindow?.location.pathname === "/hold"'), 'popup opened');
  await check('open popup');
  await manager.evalInPage('B', 'window.childWindow.close()');
  await until(() => manager.evalInPage('B', 'window.childWindow.closed'), 'popup closed');
  await show('A');
}
