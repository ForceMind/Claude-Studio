import path from 'node:path';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { checkLocalFontsOrigin } from './preferences.mjs';
import { checkDeviceFingerprint, generateDeviceFingerprint } from './fingerprint.mjs';

export const accounts = ['A', 'B'];
export const maxProfiles = 32;
export const maxMailboxes = 32;

function validAccountId(id) {
  return accounts.includes(id) ||
    (typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id));
}
export const defaults = {
  port: null,
  profiles: {
    A: { language: 'en-US', zone: 'Asia/Shanghai', mail: '' },
    B: { language: 'en-US', zone: 'America/Los_Angeles', mail: '' }
  },
  mailboxes: {}
};

export function checkAccount(id) {
  if (!accounts.includes(id)) throw new Error('无效的账户。');
  return id;
}

export function checkPort(value) {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error('代理端口应为 1–65535 的整数。');
  return value;
}

export function checkProfile(profile) {
  if (!profile || typeof profile !== 'object') throw new Error('账户设置格式错误。');
  const { language, zone, mail, name, proxyPort } = profile;
  if (typeof language !== 'string' || typeof zone !== 'string' || typeof mail !== 'string')
    throw new Error('账户设置格式错误。');
  if (proxyPort !== undefined && proxyPort !== null) checkPort(proxyPort);
  try {
    if (language !== 'system') Intl.getCanonicalLocales(language);
    if (zone !== 'system') new Intl.DateTimeFormat('en', { timeZone: zone });
  } catch { throw new Error('请使用有效的语言代码和 IANA 时区。'); }
  if (mail) {
    let url;
    try { url = new URL(mail); } catch { throw new Error('请输入完整的 HTTPS 邮箱主页地址。'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
      throw new Error('仅保存 HTTPS 邮箱主页地址，请去掉账号密码、查询参数和片段。');
  }
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 40 || /[\u0000-\u001f\u007f]/.test(name))) {
    throw new Error('请输入 1–40 个字符的账号名称。');
  }
  for (const flag of [profile.autoLocale, profile.restoreSession]) {
    if (flag !== undefined && typeof flag !== 'boolean') throw new Error('账号恢复或地区设置无效。');
  }
  let matchedLocale;
  if (profile.autoLocale && profile.matchedLocale !== undefined) {
    const { language: lang, zone: tz } = profile.matchedLocale ?? {};
    if (typeof lang !== 'string' || !/^[a-z]{2,3}-[A-Z]{2}$/.test(lang) ||
        typeof tz !== 'string' || !tz.includes('/')) throw new Error('自动地区设置无效。');
    Intl.getCanonicalLocales(lang);
    new Intl.DateTimeFormat('en', { timeZone: tz });
    matchedLocale = { language: lang, zone: tz };
  }
  const fingerprint = profile.fingerprint;
  const checked = {
    language, zone, mail,
    ...(profile.autoLocale ? { autoLocale: true } : {}), ...(matchedLocale ? { matchedLocale } : {}),
    ...(profile.restoreSession ? { restoreSession: true } : {}),
    ...(name !== undefined ? { name: name.trim() } : {}),
    ...(proxyPort !== undefined && proxyPort !== null ? { proxyPort } : {})
  };
  if (fingerprint === undefined) return checked;
  if (fingerprint?.version !== 1) throw new Error('指纹隐私配置版本无效。');
  const origin = fingerprint.localFontsOrigin;
  const limitClientHints = fingerprint.limitClientHints;
  if (limitClientHints !== undefined && typeof limitClientHints !== 'boolean') {
    throw new Error('详细浏览器信息设置格式无效。');
  }
  const device = fingerprint.device === undefined ? undefined : checkDeviceFingerprint(fingerprint.device);
  return {
    ...checked,
    fingerprint: {
      version: /** @type {const} */ (1), localFontsOrigin: origin === null ? null : checkLocalFontsOrigin(origin),
      ...(limitClientHints === undefined ? {} : { limitClientHints }),
      ...(device === undefined ? {} : { device })
    }
  };
}

export const validMailboxId = id => typeof id === 'string' && !accounts.includes(id) && validAccountId(id);

export function checkMailbox(draft) {
  if (!draft || typeof draft !== 'object') throw new Error('邮箱设置格式错误。');
  const { name, address, url } = draft;
  if (typeof name !== 'string' || !name.trim() || name.length > 40 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error('请输入 1–40 个字符的邮箱名称。');
  }
  if (typeof address !== 'string' || address.length > 254 || !/^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+\.[^\s@\x00-\x1f\x7f]+$/.test(address.trim())) {
    throw new Error('请输入用于辨认这个邮箱的邮箱地址。');
  }
  if (!url) throw new Error('请输入 HTTPS 邮箱主页。');
  const checked = checkProfile({ language: 'system', zone: 'system', mail: url });
  const home = new URL(checked.mail);
  if (/(?:^|\.)claude\.ai\.?$/i.test(home.hostname)) throw new Error('请输入邮箱服务的主页。');
  return { name: name.trim(), address: address.trim(), url: home.href };
}

export function addMailbox(settings, draft) {
  const entries = Object.values(settings.mailboxes);
  if (entries.length >= maxMailboxes) throw new Error('邮箱空间已达上限。');
  const mailbox = checkMailbox(draft);
  if (entries.some(item => item.address.toLowerCase() === mailbox.address.toLowerCase())) {
    throw new Error('这个邮箱已经添加，请直接选择使用。');
  }
  const id = randomUUID();
  return { id, settings: { ...settings, mailboxes: { ...settings.mailboxes, [id]: mailbox } } };
}

export function profilePath(root, id) {
  return path.join(root, 'profiles', checkAccount(id));
}

export async function loadSettings(root) {
  let raw;
  try { raw = await readFile(path.join(root, 'settings.json'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return structuredClone(defaults); throw error; }
  const data = JSON.parse(raw);
  if (data.port !== null) checkPort(data.port);
  if (!data.profiles || typeof data.profiles !== 'object' || Array.isArray(data.profiles)) {
    throw new Error('账号配置格式错误。');
  }
  const entries = Object.entries(data.profiles);
  if (!entries.length) throw new Error('至少需要保留一个账号。');
  if (entries.length > maxProfiles) throw new Error('账号配置超过允许的数量。');
  const profiles = Object.fromEntries(entries.map(([id, value]) => {
    if (!validAccountId(id)) throw new Error('账号标识无效。');
    const profile = checkProfile(value);
    if (!accounts.includes(id) && !profile.name) throw new Error('自建账号缺少名称。');
    return [id, profile];
  }));
  const mailboxData = data.mailboxes === undefined ? {} : data.mailboxes;
  if (!mailboxData || typeof mailboxData !== 'object' || Array.isArray(mailboxData)) throw new Error('邮箱空间配置格式错误。');
  const mailboxEntries = Object.entries(mailboxData);
  if (mailboxEntries.length > maxMailboxes) throw new Error('邮箱空间配置超过允许的数量。');
  const mailboxes = Object.fromEntries(mailboxEntries.map(([id, value]) => {
    if (!validMailboxId(id)) throw new Error('邮箱空间标识无效。');
    return [id, checkMailbox(value)];
  }));
  return { port: data.port, profiles, mailboxes };
}

export function addProfile(settings, draft) {
  if (Object.keys(settings.profiles).length >= maxProfiles) throw new Error('最多支持 ' + maxProfiles + ' 个账号空间。');
  const profile = checkProfile(draft);
  profile.fingerprint ??= { version: 1, localFontsOrigin: null, limitClientHints: false };
  profile.fingerprint.device ??= generateDeviceFingerprint();
  if (!profile.name) throw new Error('请输入账号名称。');
  const id = randomUUID();
  return { id, settings: { ...settings, profiles: { ...settings.profiles, [id]: profile } } };
}

export function moveProfile(settings, id, direction) {
  if (!Object.hasOwn(settings.profiles, id) || (direction !== -1 && direction !== 1)) {
    throw new Error('无效的账号排序。');
  }
  const entries = Object.entries(settings.profiles);
  const from = entries.findIndex(([key]) => key === id);
  const to = from + direction;
  if (to < 0 || to >= entries.length) return settings;
  [entries[from], entries[to]] = [entries[to], entries[from]];
  return { ...settings, profiles: Object.fromEntries(entries) };
}

export function removeProfile(settings, id) {
  if (!Object.hasOwn(settings.profiles, id)) throw new Error('无效的账号。');
  const { [id]: removed, ...profiles } = settings.profiles;
  if (!Object.keys(profiles).length) throw new Error('至少需要保留一个账号。');
  return { ...settings, profiles };
}

export async function saveSettings(root, settings) {
  await mkdir(root, { recursive: true });
  const temp = path.join(root, randomUUID() + '.tmp');
  try {
    await writeFile(temp, JSON.stringify(settings, null, 2), { flag: 'wx', flush: true });
    await rename(temp, path.join(root, 'settings.json'));
  } finally {
    await rm(temp, { force: true });
  }
}

export function launchOptions(profile, relayPort) {
  const system = new Intl.DateTimeFormat().resolvedOptions();
  const language = profile.language === 'system' ? system.locale : profile.language;
  const timezoneId = profile.zone === 'system' ? system.timeZone : profile.zone;
  return {
    channel: 'msedge', headless: false, chromiumSandbox: true, viewport: null,
    locale: language, timezoneId, timeout: 20000,
    proxy: { server: 'http://127.0.0.1:' + checkPort(relayPort), bypass: '<-loopback>' },
    args: [
      '--lang=' + language, '--disable-quic', '--disable-background-networking',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
    ]
  };
}
