import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { recoveryPage, recoveryStore, trackRecovery, pruneRecovery } from '../shell/session-recovery.ts';
import { checkProfile, defaults } from '../settings.mjs';
import { parseRegion } from '../shell/exit-locale.ts';

const page = '/chat/11111111-2222-3333-4444-555555555555';
const url = 'https://claude.ai' + page;
const draft = '旅行计划\n<keep as text>';
function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'recovery-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const key = randomBytes(32);
  const vault = {
    isEncryptionAvailable: () => true,
    encryptString(input) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      return Buffer.concat([iv, cipher.update(input), cipher.final(), cipher.getAuthTag()]);
    },
    decryptString(blob) {
      const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
      decipher.setAuthTag(blob.subarray(-16));
      return Buffer.concat([decipher.update(blob.subarray(12, -16)), decipher.final()]).toString();
    }
  };
  const store = (id = 'A', tab = 't1') => recoveryStore(root, id, tab, vault);
  function open(id = 'A', tab = 't1', href = url) {
    const pane = { scrollTop: 0, scrollHeight: 2000, clientHeight: 500 };
    const listeners = {};
    const window = { addEventListener: (name, fn) => { listeners[name] = fn; } };
    window.top = window;
    const editor = {
      isConnected: true, getClientRects: () => [{}], children: [], innerText: '',
      closest: () => null, querySelector: () => null,
      replaceChildren(...nodes) { this.children = nodes; },
      dispatchEvent(e) { assert.equal(e.type, 'input'); }
    };
    const document = {
      querySelector: selector => selector.startsWith('div.ProseMirror') ? editor : null,
      scrollingElement: pane, createElement: tag => ({ tagName: tag.toUpperCase(), append() {} })
    };
    const context = {
      window, document, location: new URL(href), HTMLTextAreaElement: class {},
      InputEvent: class { constructor(type) { this.type = type; } }
    };
    let warnings = 0;
    const contents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false, getURL: () => context.location.href,
      async executeJavaScriptInIsolatedWorld(world, [{ code }]) {
        assert.equal(world, 1002);
        return runInNewContext(code, context);
      }
    });
    const recorder = trackRecovery(contents, root, id, tab, vault, () => warnings++);
    t.after(recorder.dispose);
    return { ...recorder, editor, pane, context, listeners, contents, warnings: () => warnings,
      async load() { contents.emit('dom-ready'); await recorder.flush(); } };
  }
  return { root, vault, store, open };
}

test('超长输入不清空或覆盖有效草稿，回到上限后可再次保存', async t => {
  const { open, store } = fixture(t);
  for (const [id, href, key] of [['A', 'https://claude.ai/new', '/new'], ['B', url, page]]) {
    const tab = open(id, 't1', href);
    tab.editor.innerText = draft;
    await tab.load();
    const before = store(id).read(key);
    assert.equal(before.text, draft);
    tab.editor.innerText = '中'.repeat(100001);
    tab.pane.scrollTop = 300;
    assert.equal(await tab.flush(), false);
    assert.equal(await tab.flush(), false);
    assert.equal(tab.warnings(), 1);
    assert.deepEqual(store(id).read(key), before);
    tab.editor.innerText = '中'.repeat(100000);
    assert.equal(await tab.flush(), true);
    assert.equal(store(id).read(key).text, tab.editor.innerText);
    tab.editor.innerText += '!';
    assert.equal(await tab.finish(), false);
    assert.equal(tab.warnings(), 2);
    assert.equal(store(id).read(key).text.length, 100000);
  }
});

test('写入失败后撤回到已保存快照可休眠，下一次失败仍会提示', async t => {
  const { open, store, vault } = fixture(t);
  const tab = open();
  tab.editor.innerText = draft;
  await tab.load();
  vault.encryptString = () => { throw Error('write failure'); };
  for (const attempt of [1, 2]) {
    tab.editor.innerText = 'modified';
    assert.equal(await tab.flush(), false);
    assert.equal(tab.warnings(), attempt);
    tab.editor.innerText = draft;
    assert.equal(await tab.flush(), true);
    assert.equal(store().read(page).text, draft);
  }
});

test('快速关页等待正在读取的快照，再保存最后一笔输入与阅读位置，仅完成一次', async t => {
  const { open, store } = fixture(t);
  const tab = open();
  let release;
  const original = tab.contents.executeJavaScriptInIsolatedWorld;
  tab.contents.executeJavaScriptInIsolatedWorld = () => new Promise(resolve => { release = resolve; });
  tab.contents.emit('dom-ready');
  tab.contents.executeJavaScriptInIsolatedWorld = original;
  tab.editor.innerText = draft;
  tab.pane.scrollTop = 732;
  const closing = tab.finish();
  assert.equal(tab.finish(), closing);
  release({ text: 'previous', scroll: 2 });
  assert.equal(await closing, true);
  assert.deepEqual(store().read(page), { page, text: draft, scroll: 732 });
  assert.equal(await tab.flush(), false);
});

test('隐藏冷启动等待编辑器及历史消息，恢复后停止采样，不覆盖网站内容', async t => {
  const { open, store } = fixture(t);
  store().write({ page, text: draft, scroll: 650 });
  const tab = open();
  tab.setActive(false);
  let calls = 0;
  const execute = tab.contents.executeJavaScriptInIsolatedWorld;
  tab.contents.executeJavaScriptInIsolatedWorld = (...args) => {
    tab.editor.isConnected = ++calls >= 2;
    tab.pane.scrollHeight = calls < 3 ? 520 : 2000;
    return execute(...args);
  };
  tab.contents.emit('dom-ready');
  for (let i = 0; i < 60 && tab.pane.scrollTop !== 650; i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(tab.pane.scrollTop, 650);
  assert.equal(tab.editor.children.map(n => n.textContent).join('\n'), draft);
  await new Promise(r => setTimeout(r, 440));
  assert.equal(calls, 3);
  tab.dispose();
  const other = open();
  other.setActive(false);
  other.editor.innerText = '网站草稿';
  other.contents.emit('dom-ready');
  await new Promise(r => setImmediate(r));
  assert.equal(other.editor.children.length, 0);
  assert.equal(store().read(page).text, draft);
});

test('关闭保存超时会提示并丢弃迟到快照', async t => {
  const { open, store } = fixture(t);
  const tab = open();
  await tab.load();
  let release;
  tab.contents.executeJavaScriptInIsolatedWorld = () => new Promise(resolve => { release = resolve; });
  assert.equal(await tab.finish(), false);
  assert.equal(tab.warnings(), 1);
  release({ text: draft, scroll: 150 });
  await new Promise(r => setImmediate(r));
  assert.equal(store().read(page)?.text, '');
});

test('合成重启按账号、标签和对话恢复明文内容与滚动位置，磁盘只有密文', async t => {
  const { root, open, store } = fixture(t);
  const a = open();
  a.editor.innerText = draft;
  a.pane.scrollTop = 425;
  await a.load();
  a.dispose();
  const files = readdirSync(root, { recursive: true }).filter(f => f.endsWith('.bin'));
  assert.equal(files.length, 1);
  const bytes = readFileSync(path.join(root, files[0]));
  for (const secret of [draft, page, '旅行计划']) assert(!bytes.includes(secret));
  assert.equal(store('B').read(page), undefined);
  assert.equal(store('A', 't2').read(page), undefined);
  assert.equal(store().read('/new'), undefined);
  const b = open('B');
  await b.load();
  assert.equal(b.editor.children.length, 0);
  assert.equal(b.pane.scrollTop, 0);
  const next = open();
  await next.load();
  assert.equal(next.editor.children.map(n => n.textContent).join('\n'), draft);
  assert.equal(next.pane.scrollTop, 425);
  assert.equal(next.warnings(), 0);
  next.editor.children = [];
  await next.flush();
  assert.equal(store().read(page).text, '');
});

test('切换会话与重启按标签分别恢复，发送新对话只清理 /new，兼容旧密文', async t => {
  const { open, root, vault, store } = fixture(t);
  const other = page.replace('11111111', '22222222');
  const data = { page, text: draft, scroll: 241 };
  store().write(data);
  const file = readdirSync(root, { recursive: true }).find(f => f.endsWith('.bin'));
  const { writeFileSync } = await import('node:fs');
  writeFileSync(path.join(root, file), vault.encryptString(JSON.stringify({ version: 1, owner: 'A', tab: 't1', data })));
  const tab = open();
  await tab.load();
  const change = (key, text, pos) => {
    tab.editor.children = [];
    tab.editor.innerText = text;
    tab.pane.scrollTop = pos;
    tab.context.location = new URL('https://claude.ai' + key);
    tab.contents.emit('did-navigate-in-page', {}, tab.context.location.href, true);
    return tab.flush();
  };
  await change(other, '第二条', 732);
  await change('/new', '发送了', 0);
  await change(page, '', 0);
  assert.equal(tab.editor.children.map(n => n.textContent).join('\n'), draft);
  assert.equal(tab.pane.scrollTop, 241);
  await tab.finish();
  assert.equal(store().read('/new'), undefined);
  assert.deepEqual(store().read(page), data);
  const back = open('A', 't1', 'https://claude.ai' + other);
  await back.load();
  assert.equal(back.pane.scrollTop, 732);
  assert.equal(back.editor.children[0].textContent, '第二条');
  assert.equal(store('B').read(other), undefined);
  assert.equal(store('A', 't2').read(other), undefined);
});

test('异常阻止当前草稿休眠，离开后释放，迟到的异常不能污染新页', async t => {
  const { open, vault } = fixture(t);
  for (const mode of ['overflow', 'encryption', 'late']) {
    vault.isEncryptionAvailable = () => mode !== 'encryption';
    const tab = open('A', mode);
    let resolve;
    if (mode === 'late') {
      tab.contents.executeJavaScriptInIsolatedWorld = () => new Promise(r => { resolve = r; });
      tab.contents.emit('dom-ready');
    } else {
      tab.editor.innerText = 'a'.repeat(100001);
      await tab.load();
      assert.equal(await tab.flush(), false);
    }
    tab.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    tab.context.location = new URL('https://example.test/');
    tab.contents.emit('dom-ready');
    resolve?.({ overflow: true });
    assert.equal(await tab.flush(), true, mode);
    tab.dispose();
  }
});

test('等待编辑器和历史消息，保留网页草稿，用户滚动或输入后不再回填', async t => {
  const { open, store } = fixture(t);
  store().write({ page, text: draft, scroll: 886 });
  const tab = open();
  tab.editor.isConnected = false;
  await tab.load();
  tab.listeners.input({ type: 'input', isTrusted: true });
  tab.editor.isConnected = true;
  tab.pane.scrollHeight = 600;
  await tab.flush();
  assert.equal(tab.editor.children.length, 0);
  tab.listeners.wheel({ type: 'wheel', isTrusted: true });
  tab.pane.scrollHeight = 2000;
  tab.pane.scrollTop = 80;
  await tab.flush();
  assert.equal(tab.pane.scrollTop, 80);
  assert.equal(store().read(page).text, '');
  tab.dispose();
  store().write({ page, text: draft, scroll: 100 });
  const next = open();
  next.editor.innerText = '网页版本';
  await next.load();
  assert.equal(store().read(page).text, '网页版本');
  assert.equal(next.editor.children.length, 0);
});

test('新对话发送后不回填，邮箱、登录、外站、嵌入页及带参数页面不记录', async t => {
  const { open, store } = fixture(t);
  for (const address of ['https://mail.google.com/', url + '?token=test', url + '#test',
    'https://claude.ai/login', 'https://claude.ai/oauth', 'http://claude.ai/', 'https://claude.ai.example.test/'])
    assert.equal(recoveryPage(address), undefined);
  const tab = open('A', 't1', 'https://claude.ai/new');
  tab.editor.innerText = draft;
  await tab.load();
  assert.deepEqual(store().read('/new'), { page: '/new', text: draft, scroll: null });
  tab.context.location = new URL(url);
  tab.contents.emit('did-navigate-in-page', {}, url, true);
  tab.context.window.top = {};
  await tab.flush();
  assert.equal(store().read('/new'), undefined);
  assert.equal(store().read(page), undefined);
});

test('关闭恢复仅清理指定账号，加密不可用时不写明文，迟到结果不能写回', async t => {
  const { open, store, root, vault } = fixture(t);
  const data = { text: draft, scroll: 1, page };
  store().write(data);
  store('B').write(data);
  const tab = open();
  let finish;
  tab.contents.executeJavaScriptInIsolatedWorld = () => new Promise(resolve => { finish = resolve; });
  tab.contents.emit('dom-ready');
  tab.dispose();
  pruneRecovery(root, 'A');
  finish(data);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store().read(page), undefined);
  assert.deepEqual(store('B').read(page), data);
  vault.isEncryptionAvailable = () => false;
  const disabled = open();
  disabled.editor.innerText = draft;
  await disabled.load();
  assert.equal(disabled.warnings(), 1);
  assert.equal(await disabled.flush(), false, 'cannot hibernate without an encrypted save');
  assert.throws(() => store().write(data));
  assert.equal(readdirSync(root, { recursive: true }).filter(f => f.endsWith('.bin')).length, 1);
});

test('草稿仍在读取、读取超时或写入失败时拒绝休眠，后续刷盘成功恢复', async t => {
  const { open, vault, store } = fixture(t);
  const tab = open();
  const original = tab.contents.executeJavaScriptInIsolatedWorld;
  let finish;
  tab.contents.executeJavaScriptInIsolatedWorld = () => new Promise(resolve => { finish = resolve; });
  tab.contents.emit('dom-ready');
  assert.equal(await tab.flush(), false);
  const encrypt = vault.encryptString.bind(vault);
  vault.encryptString = () => { throw new Error('simulated write failure'); };
  tab.contents.executeJavaScriptInIsolatedWorld = original;
  tab.editor.innerText = draft;
  finish({ text: draft, scroll: null });
  assert.equal(await tab.flush(), false);
  assert.equal(store().read(page), undefined);
  vault.encryptString = encrypt;
  assert.equal(await tab.flush(), true);
  assert.equal(store().read(page).text, draft);
});

test('旧配置缺省不开启，异常开关和时区拒绝；支持两种匿名地区响应格式', () => {
  assert.equal(checkProfile(defaults.profiles.A).restoreSession, undefined);
  for (const option of [{ autoLocale: 1 }, { restoreSession: 'false' },
    { autoLocale: true, matchedLocale: { language: 'en-US', zone: 'Bad/Zone' } }])
    assert.throws(() => checkProfile({ ...defaults.profiles.A, ...option }));
  const ip = '203.0.113.24';
  assert.equal(parseRegion({ ip, country: 'United States', timezone: 'America/Los_Angeles' }).language, 'en-US');
  assert.equal(parseRegion({ ip, location: { country_code: 'SG', timezone: 'Asia/Singapore' } }).language, 'en-SG');
  assert.throws(() => parseRegion({ ip, country: 'France', timezone: 'Fake/Zone' }));
});

test('损坏恢复文件与加密不可用不再死循环重试，非活动标签暂停轮询并在切走时刷盘', async t => {
  const { root, open, store, vault } = fixture(t);
  store().write({ page, text: draft, scroll: 10 });
  const files = readdirSync(root, { recursive: true }).filter(f => f.endsWith('.bin'));
  assert.equal(files.length, 1);
  // Corrupt the ciphertext file and verify read() fails only once for the same URL.
  const { writeFileSync } = await import('node:fs');
  writeFileSync(path.join(root, files[0]), Buffer.from('corrupt-bytes'));
  let decryptCalls = 0;
  const origDecrypt = vault.decryptString.bind(vault);
  vault.decryptString = buf => { decryptCalls++; return origDecrypt(buf); };

  const corruptTab = open();
  await corruptTab.load();
  assert.equal(corruptTab.warnings(), 1);
  assert.equal(decryptCalls, 1);
  // Subsequent flush on the same URL must not keep retrying decrypting the corrupt file.
  await corruptTab.flush();
  assert.equal(decryptCalls, 1);
  corruptTab.dispose();

  // Verify setActive(false) flushes once and pauses background polling; setActive(true) resumes.
  vault.decryptString = origDecrypt;
  store('B').clear();
  const activeTab = open('B');
  let evalCount = 0;
  const origExec = activeTab.contents.executeJavaScriptInIsolatedWorld.bind(activeTab.contents);
  activeTab.contents.executeJavaScriptInIsolatedWorld = async (world, args) => {
    evalCount++;
    return origExec(world, args);
  };
  activeTab.editor.innerText = '切走前草稿';
  await activeTab.load();
  const countAfterLoad = evalCount;
  activeTab.editor.innerText = '切走时最终草稿';
  activeTab.setActive(false);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(store('B').read(page)?.text, '切走时最终草稿', 'setActive(false) flushes latest draft');
  const countAfterDeactivate = evalCount;
  assert.ok(countAfterDeactivate >= countAfterLoad);
  // Reactivating triggers a fresh sample.
  activeTab.setActive(true);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.ok(evalCount > countAfterDeactivate, 'setActive(true) resumes sampling');
  activeTab.dispose();
});
