import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, MouseEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  languageOptions, timeZoneOptions, zoneWithCity, mailboxOptions, preferenceGroups,
  chineseLanguage, chineseZone, chineseMailbox, checkLocalFontsOrigin, effectiveMailbox
} from '../preferences.mjs';
import {
  generateDeviceFingerprint, resolveDeviceFingerprint, sameDeviceFingerprint, shortGpuName
} from '../fingerprint.mjs';
import { compareEnvironment, effectiveProxyTarget, environmentWidth, home, profileName, redactProxyUrl, sameAccountEnvironment, webURL } from './model';
import type { Account, AccountEnvironment, Bridge, Command, Profile, ShellState } from './model';
import { visibleTabs } from './tab-layout';
import './renderer.css';

declare global {
  interface Window { claudeBrowser: Bridge; }
}

const claudeOrigin = new URL(home).origin;

const paths = {
  back: 'M10 4.5 4.5 10l5.5 5.5M4.5 10h11',
  forward: 'm10 4.5 5.5 5.5-5.5 5.5M15.5 10h-11',
  reload: 'M16 8a6.25 6.25 0 1 0-.5 5M16 4v4h-4',
  stop: 'M7 5.5h6A1.5 1.5 0 0 1 14.5 7v6a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 13V7A1.5 1.5 0 0 1 7 5.5Z',
  plus: 'M10 4.5v11m-5.5-5.5h11',
  close: 'm5.5 5.5 9 9m0-9-9 9',
  sidebar: 'M5 4.5h10a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 14V6A1.5 1.5 0 0 1 5 4.5Zm7 0v11',
  menu: 'M4 5.5h12M4 10h12M4 14.5h12',
  tabs: 'M7.25 4H15a1 1 0 0 1 1 1v7.75a1 1 0 0 1-1 1H7.25a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM4 7v8a1 1 0 0 0 1 1h8',
  globe: 'M16.5 10a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0ZM3.5 10h13M10 3.5c3.25 3.4 3.25 9.6 0 13m0-13c-3.25 3.4-3.25 9.6 0 13',
  mail: 'M5 5h10a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 15 15H5a1.5 1.5 0 0 1-1.5-1.5v-7A1.5 1.5 0 0 1 5 5Zm-1 1.75 6 4.4 6-4.4',
  chevron: 'm5 8 5 5 5-5',
  pin: 'M7 4h6m-5 0v3l-2.5 3v1H14.5v-1L12 7V4m-2 7v5'
};
type IconName = keyof typeof paths;

function Icon({ name }: { name: IconName }) {
  return <svg viewBox="0 0 20 20" width="17" height="17" aria-hidden="true">
    <path d={paths[name]} fill="none" stroke="currentColor" strokeWidth="1.55"
      strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}

function AppIcon({ label = '' }: { label?: string }) {
  return <img className="app-icon" src="./icon.png" alt={label} draggable={false}/>;
}

function Tool({ icon, label, disabled, onClick }: {
  icon: IconName; label: string; disabled?: boolean; onClick: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  return <button type="button" className="tool" aria-label={label} title={label}
    disabled={disabled} onClick={onClick}><Icon name={icon}/></button>;
}

const customPreference = '__custom__';

function PreferenceField({ label, value, presets, discouraged, customLabel, placeholder, inputType = 'text', disabled,
  change }: {
  label: string;
  value: string;
  presets: { value: string; label: string }[];
  discouraged: (value: string) => boolean;
  customLabel: string;
  placeholder: string;
  inputType?: 'text' | 'url';
  disabled: boolean;
  change: (value: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const selectId = useId();
  const { regular, last } = preferenceGroups(presets, editing ? '' : value, discouraged);
  return <div className="preference-field">
    <label htmlFor={selectId}>{label}</label>
    <select id={selectId} value={editing ? customPreference : value} disabled={disabled} onChange={event => {
      const next = event.target.value;
      setEditing(next === customPreference);
      change(next === customPreference ? '' : next);
    }}>
      {regular.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      <option value={customPreference}>{customLabel}</option>
      {last.length > 0 && <optgroup label="中文相关选项">
        {last.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </optgroup>}
    </select>
    {editing && <input required type={inputType} value={value} placeholder={placeholder} aria-label={customLabel}
      disabled={disabled} onChange={event => change(event.target.value)}/>}
  </div>;
}

function accountSettingsForm(profile: Profile | undefined, id: Account) {
  const localFontsOrigin = profile?.fingerprint?.localFontsOrigin ?? '';
  return {
    name: profile ? profileName(id, profile) : '',
    group: profile?.group ?? '',
    autoLocale: profile?.autoLocale ?? false,
    restoreSession: profile?.restoreSession ?? false,
    language: profile?.language ?? 'en-US',
    zone: profile?.zone ?? 'system',
    mail: effectiveMailbox(profile?.mail ?? ''),
    proxyPort: profile?.proxyUrl ?? (profile?.proxyPort ? String(profile.proxyPort) : ''),
    fontAccess: localFontsOrigin ? 'site' : 'blocked',
    localFontsOrigin,
    limitClientHints: profile?.fingerprint?.limitClientHints ?? false,
    device: profile ? resolveDeviceFingerprint(id, profile) : generateDeviceFingerprint()
  };
}

function SettingsPanel({ state, send }: {
  state: ShellState;
  send: (command: Command, onError?: (message: string) => void) => Promise<boolean>;
}) {
  const adding = state.panel === 'add-account';
  const [id, setId] = useState<Account>(state.account);
  const [filter, setFilter] = useState('');
  const [zones] = useState(() => timeZoneOptions());
  const stored = accountSettingsForm(adding ? undefined : state.settings.profiles[id], id);
  const [form, setForm] = useState(stored);
  const match = form.autoLocale && !adding ? state.settings.profiles[id]?.matchedLocale : undefined;
  const [port, setPort] = useState(state.settings.port?.toString() ?? '');
  const [idleMinutes, setIdleMinutes] = useState(String(state.settings.idleHibernateMinutes ?? 30));
  const [saving, setSaving] = useState(false);
  const [managing, setManaging] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [proxyHint, setProxyHint] = useState('');
  const [fontError, setFontError] = useState('');
  const [saveError, setSaveError] = useState('');
  const fontInput = useRef<HTMLInputElement>(null);
  const busy = saving || managing || detecting;
  let originError = fontError;
  if (form.fontAccess === 'site') {
    try { checkLocalFontsOrigin(form.localFontsOrigin.trim()); }
    catch { originError = '请填写完整的 HTTPS 来源，不含路径或参数。'; }
  }
  const dirty = port !== (state.settings.port?.toString() ?? '') ||
    idleMinutes !== String(state.settings.idleHibernateMinutes ?? 30) ||
    form.autoLocale !== stored.autoLocale || form.restoreSession !== stored.restoreSession ||
    form.name !== stored.name || form.group !== stored.group || form.language !== stored.language || form.zone !== stored.zone ||
    form.mail !== stored.mail || form.proxyPort !== stored.proxyPort || form.fontAccess !== stored.fontAccess || form.limitClientHints !== stored.limitClientHints ||
    !sameDeviceFingerprint(form.device, stored.device) ||
    (form.fontAccess === 'site' && form.localFontsOrigin !== stored.localFontsOrigin);
  const profileIds = Object.keys(state.settings.profiles);
  const normalizedFilter = filter.trim().toLowerCase();
  const filteredProfiles = Object.entries(state.settings.profiles).filter(([option, profile]) => {
    if (!normalizedFilter || option === id) return true;
    const label = (profileName(option, profile) + ' ' + (profile.group ?? '')).toLowerCase();
    return label.includes(normalizedFilter);
  });
  const position = profileIds.indexOf(id);

  useLayoutEffect(() => {
    window.claudeBrowser.markSettingsDirty(dirty);
  }, [dirty]);
  useLayoutEffect(() => () => window.claudeBrowser.markSettingsDirty(false), []);

  async function choose(next: Account) {
    if (next === id || busy) return;
    setManaging(true);
    try {
      if (dirty && !await window.claudeBrowser.confirmSettingsDiscard()) return;
      setId(next);
      setForm(accountSettingsForm(state.settings.profiles[next], next));
      setPort(state.settings.port?.toString() ?? '');
      setIdleMinutes(String(state.settings.idleHibernateMinutes ?? 30));
      setProxyHint('');
      setFontError('');
      setSaveError('');
    } catch {
      setSaveError('无法切换要编辑的账号，请重试。');
    } finally {
      setManaging(false);
    }
  }

  async function detect() {
    setDetecting(true);
    setProxyHint('');
    try {
      const detected = await window.claudeBrowser.detectProxy();
      if (detected === null) setProxyHint('Windows 没有单一的本机 HTTP 代理端口，请手动填写。');
      else {
        setPort(String(detected));
        setProxyHint('已从 Windows 代理设置识别端口，保存后生效。');
      }
    } catch {
      setProxyHint('暂时无法读取 Windows 代理设置，请手动填写。');
    } finally {
      setDetecting(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setSaveError('');
    setFontError('');
    let localFontsOrigin: string | null = null;
    if (form.fontAccess === 'site') {
      try {
        localFontsOrigin = checkLocalFontsOrigin(form.localFontsOrigin.trim());
      } catch (error) {
        setFontError(error instanceof Error ? error.message : '请填写有效的网站来源。');
        fontInput.current?.focus();
        return;
      }
    }
    const trimmedProxy = form.proxyPort.trim();
    const numericProxy = /^\d+$/.test(trimmedProxy);
    const trimmedGroup = form.group.trim();
    const profile: Profile = {
      autoLocale: form.autoLocale, restoreSession: form.restoreSession,
      name: form.name.trim(),
      ...(trimmedGroup ? { group: trimmedGroup } : {}),
      language: form.language.trim(), zone: form.zone.trim(), mail: form.mail.trim(),
      ...(trimmedProxy ? (numericProxy ? { proxyPort: Number(trimmedProxy) } : { proxyUrl: trimmedProxy }) : {}),
      fingerprint: { version: 1, localFontsOrigin, limitClientHints: form.limitClientHints, device: form.device }
    };
    setSaving(true);
    try {
      await send(adding
        ? { type: 'create-account', profile }
        : { type: 'save', id, port: Number(port), profile, idleHibernateMinutes: Number(idleMinutes) }, setSaveError);
    } finally {
      setSaving(false);
    }
  }

  async function manage(command: Command) {
    if (busy) return;
    setManaging(true);
    try { await send(command); }
    finally { setManaging(false); }
  }

  return <form className="settings-card" onSubmit={submit}>
    <div className="card-heading">
      <h1>{adding ? '添加账号空间' : '账户与代理设置'}</h1>
      <Tool icon="close" disabled={busy} label="关闭设置" onClick={() => void manage({ type: 'settings', open: false })}/>
    </div>
    {!adding && <>
      <div className="proxy-field">
        <label htmlFor="proxy-port">共用本地代理端口</label>
        <div className="proxy-input-row">
          <input id="proxy-port" autoFocus type="number" min="1" max="65535" step="1" placeholder="HTTP 或 mixed 端口"
            required value={port} onChange={e => { setPort(e.target.value); setProxyHint(''); }} disabled={busy}/>
          <button className="secondary" type="button" disabled={busy} onClick={() => void detect()}>
            {detecting ? '识别中…' : '自动识别'}
          </button>
        </div>
        {proxyHint && <p className="hint" role="status">{proxyHint}</p>}
      </div>
      <div className="profile-picker">
        <label>要编辑的账号
          <select value={id} disabled={busy} onChange={event => void choose(event.target.value)}>
            {filteredProfiles.map(([option, profile]) =>
              <option key={option} value={option}>
                {profile.group ? `[${profile.group}] ` : ''}{profileName(option, profile)}
              </option>)}
          </select>
        </label>
        <button className="secondary" type="button" disabled={busy} onClick={() => void manage({ type: 'add-account' })}>
          添加账号
        </button>
      </div>
      {profileIds.length > 2 && <label>筛选账号（按名称或分组）
        <input type="search" value={filter} placeholder="输入关键词过滤上方账号列表" disabled={busy}
          onChange={e => setFilter(e.target.value)}/>
      </label>}
      <div className="profile-actions" role="group" aria-label="管理当前选中的账号">
        <button className="secondary" type="button" disabled={busy || position <= 0}
          onClick={() => void manage({ type: 'account-order', id, direction: -1 })}>上移</button>
        <button className="secondary" type="button" disabled={busy || position >= profileIds.length - 1}
          onClick={() => void manage({ type: 'account-order', id, direction: 1 })}>下移</button>
        <button className="secondary" type="button" disabled={busy}
          onClick={() => void manage({ type: 'account-clear', id })}>清除本机登录</button>
        <button className="secondary" type="button" disabled={busy || profileIds.length <= 1}
          onClick={() => void manage({ type: 'account-remove', id })}>移除账号</button>
      </div>
    </>}
    <div className="field-pair">
      <label>账号名称
        <input autoFocus={adding} required maxLength={40} value={form.name} placeholder="例如：个人、工作"
          disabled={busy} onChange={e => setForm({ ...form, name: e.target.value })}/>
      </label>
      <label>账号分组（可选）
        <input maxLength={24} value={form.group} placeholder="例如：工作、测试"
          disabled={busy} onChange={e => setForm({ ...form, group: e.target.value })}/>
      </label>
    </div>
    <label>此账号独立代理（可选，支持端口或 http/socks5 IPv4 地址）
      <input type="text" spellCheck={false} autoComplete="off" value={form.proxyPort}
        placeholder="留空用共用端口；例如 10808 或 socks5://user:pass@127.0.0.1:1080"
        disabled={busy} onChange={e => setForm({ ...form, proxyPort: e.target.value })}/>
    </label>
    <fieldset className="font-access-settings" disabled={busy}>
      <legend>账号环境 · {form.name.trim() || '新账号'}</legend>
      <label className="account-option">
        <input type="checkbox" checked={form.autoLocale}
          onChange={e => setForm({ ...form, autoLocale: e.target.checked })}/>
        根据代理出口自动匹配语言和时区
      </label>
      <p className="hint">开启后，启动账号或更换代理时通过该代理向 ipapi.is 查询地区。服务可见出口 IP，失败时沿用原设置。</p>
      <div className="field-pair">
      {form.autoLocale ? <>
        <label>网页语言<input readOnly disabled value={match ? languageOptions.find(l => l.value === match.language)?.label ?? match.language : '保存后匹配'}/></label>
        <label>时区<input readOnly disabled value={match ? zoneWithCity(match.zone) : '保存后匹配'}/></label>
      </> : <>
      <PreferenceField key={id + '-language'} label="网页语言" presets={languageOptions}
        discouraged={chineseLanguage} value={form.language} change={language => setForm({ ...form, language })}
        customLabel="自定义语言代码" placeholder="例如 en-CA" disabled={busy}/>
      <PreferenceField key={id + '-zone'} label="时区" presets={zones} discouraged={chineseZone}
        value={form.zone} change={zone => setForm({ ...form, zone })}
        customLabel="自定义 IANA 时区" placeholder="例如 America/Toronto" disabled={busy}/>
      </>}
        <label>本机字体访问
          <select value={form.fontAccess} onChange={event => {
            setForm({ ...form, fontAccess: event.target.value });
            setFontError('');
          }}>
            <option value="blocked">阻止</option>
            <option value="site">只允许指定网站</option>
          </select>
        </label>
        <label>详细浏览器信息
          <select value={form.limitClientHints ? 'limited' : 'standard'}
            onChange={event => setForm({ ...form, limitClientHints: event.target.value === 'limited' })}>
            <option value="standard">标准</option>
            <option value="limited">限制</option>
          </select>
        </label>
      </div>
        {form.fontAccess === 'site' && <label>允许的网站
          <input ref={fontInput} inputMode="url" spellCheck={false} autoComplete="off"
            placeholder="https://docs.example.org" value={form.localFontsOrigin}
            aria-invalid={Boolean(originError)} aria-describedby={originError ? 'font-origin-error' : 'font-access-hint'}
            onChange={event => {
              setForm({ ...form, localFontsOrigin: event.target.value });
              setFontError('');
            }}/>
          {originError && <span id="font-origin-error" className="settings-error" role="alert">{originError}</span>}
        </label>}
      <div className="proxy-input-row">
        <p className="hint" style={{ margin: 0, flex: 1 }}>
          独立设备指纹（种子 <code>{form.device.seed.slice(0, 8)}</code>）：{shortGpuName(form.device.webglRenderer)} · {form.device.hardwareConcurrency} 核 / {form.device.deviceMemory} GB · {form.device.screenWidth}×{form.device.screenHeight} @{form.device.devicePixelRatio}x · 图片与音频原生读写
        </p>
        <button className="secondary" type="button" disabled={busy}
          onClick={() => setForm({ ...form, device: generateDeviceFingerprint() })}>
          重新生成指纹
        </button>
      </div>
      <p id="font-access-hint" className="hint">字体授权仅限指定网站的顶层页面。限制详细信息时，基本浏览器标识仍可读取。</p>
      <p className="hint">时区按当地规则切换夏令时。{!adding && '修改环境只会重新打开所选账号的网页并关闭它的弹窗。'}</p>
    </fieldset>
    <fieldset className="font-access-settings" disabled={busy}>
      <legend>重启恢复</legend>
      <label className="account-option">
        <input type="checkbox" checked={form.restoreSession}
          onChange={e => setForm({ ...form, restoreSession: e.target.checked })}/>
        恢复此账号的 Claude 草稿和阅读位置
      </label>
      <p className="hint">仅在本机加密保存，优先保留网页已有草稿。不保存邮箱、登录表单或附件。关闭并保存会清除此账号的本机恢复记录。</p>
    </fieldset>
    {!adding && <fieldset className="font-access-settings" disabled={busy}>
      <legend>资源管理与脱敏诊断</legend>
      <label>后台空闲账号自动休眠
        <select value={idleMinutes} onChange={e => setIdleMinutes(e.target.value)}>
          {![0, 10, 30, 60].includes(Number(idleMinutes)) &&
            <option value={idleMinutes}>{idleMinutes} 分钟后休眠（已保存）</option>}
          <option value="0">关闭（保持后台运行）</option>
          <option value="10">10 分钟后休眠</option>
          <option value="30">30 分钟后休眠（默认）</option>
          <option value="60">60 分钟后休眠</option>
        </select>
      </label>
      <p className="hint">仅休眠隐藏且无在途请求的后台账号进程以释放内存，切回时自动恢复。</p>
      <div className="profile-actions">
        <button className="secondary" type="button" disabled={busy}
          onClick={() => void manage({ type: 'export-backup' })}>导出匿名配置摘要</button>
        <button className="secondary" type="button" disabled={busy}
          onClick={() => void manage({ type: 'export-diagnostics' })}>导出诊断报告</button>
      </div>
      <p className="hint">诊断报告仅列出最近 100 条跳转、弹窗与链接事件的类型和账号序号。默认仅本次运行保留，可在主菜单「诊断」中开启本机加密保存或清空记录。</p>
    </fieldset>}
    <PreferenceField key={id + '-mail'} label="此账号的旧邮箱" presets={mailboxOptions} discouraged={chineseMailbox}
      value={form.mail} change={mail => setForm({ ...form, mail })} customLabel="自定义 HTTPS 邮箱主页"
      placeholder="https://" inputType="url" disabled={busy}/>
    {!adding && <p className="hint">切换编辑对象不会切换浏览空间。更改共用代理端口会重新连接所有账号。</p>}
    {saveError && <p className="settings-error" role="alert">{saveError}</p>}
    <div className="form-actions">
      <button type="button" className="secondary" disabled={busy}
        onClick={() => void manage({ type: 'settings', open: false })}>取消</button>
      <button type="submit" className="primary" disabled={busy || !!originError}>
        {saving ? '保存中' : adding ? '添加账号' : !dirty && saveError.includes('内核尚未确认') ? '重试应用' : '保存设置'}
      </button>
    </div>
  </form>;
}

function MailboxSpace({ state, send }: { state: ShellState; send: (command: Command) => Promise<boolean> }) {
  const [name, setName] = useState('');
  const [mailAddress, setMailAddress] = useState('');
  const [url, setURL] = useState(effectiveMailbox(''));
  const [saving, setSaving] = useState(false);
  const entries = Object.entries(state.settings.mailboxes);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    try {
      await send({ type: 'mailbox-add', owner: state.account, mailbox: { name, address: mailAddress, url } });
    } finally {
      setSaving(false);
    }
  }

  return <form className="settings-card mailbox-space" onSubmit={submit}>
    <div className="card-heading">
      <h1>邮箱空间</h1>
      <Tool icon="close" label="关闭邮箱空间" disabled={saving} onClick={() => void send({ type: 'mailboxes', open: false })}/>
    </div>
    {entries.length > 0 && <div className="mailbox-list" aria-label="已添加的邮箱">
      {entries.map(([id, mailbox]) => <button className="mailbox-item" type="button" key={id} disabled={saving}
        onClick={() => void send({ type: 'mailbox-open', owner: state.account, id })}>
        <Icon name="mail"/><span><strong>{mailbox.name}</strong><small>{mailbox.address}</small></span>
      </button>)}
    </div>}
    <p className="hint">添加后会打开邮箱，请在邮箱网页完成登录。所有 Claude 账号都能选择这个邮箱。</p>
    <div className="field-pair">
      <label>邮箱名称<input autoFocus required maxLength={40} value={name} disabled={saving}
        placeholder="例如：工作邮箱" onChange={event => setName(event.target.value)}/></label>
      <label>邮箱地址<input required type="email" maxLength={254} value={mailAddress} disabled={saving}
        placeholder="name@example.com" onChange={event => setMailAddress(event.target.value)}/></label>
    </div>
    <PreferenceField label="邮箱服务" presets={mailboxOptions} discouraged={chineseMailbox} value={url} change={setURL}
      customLabel="自定义 HTTPS 邮箱主页" placeholder="https://" inputType="url" disabled={saving}/>
    <div className="form-actions"><button type="submit" className="primary" disabled={saving}>
      {saving ? '添加中…' : '添加邮箱并打开'}
    </button></div>
  </form>;
}

function ClaudeLinkDialog({ state, send }: { state: ShellState; send: (command: Command) => Promise<boolean> }) {
  const request = state.claudeLink!;
  const [target, setTarget] = useState(request.source);
  const [opening, setOpening] = useState(false);
  const heading = useId();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (opening) return;
    setOpening(true);
    try { await send({ type: 'claude-link', id: request.id, target }); }
    finally { setOpening(false); }
  }

  return <form className="settings-card claude-link-dialog" role="dialog" aria-labelledby={heading} onSubmit={submit}>
    <div className="card-heading"><h1 id={heading}>打开 Claude 链接</h1><span className="hint">claude.ai</span></div>
    <p className="hint">在哪个账号打开？</p>
    <div className="mailbox-list" role="group" aria-label="目标 Claude 账号">
      {Object.entries(state.settings.profiles).map(([id, profile]) => <label className="claude-link-option" key={id}>
        <input type="radio" name="claude-target" checked={target === id} autoFocus={id === request.source}
          disabled={opening} onChange={() => setTarget(id)}/>
        <span>{profileName(id, profile)}</span>{id === request.source && <small>来源账号</small>}
      </label>)}
    </div>
    <div className="form-actions">
      <button className="secondary" type="button" disabled={opening}
        onClick={() => void send({ type: 'claude-link', id: request.id })}>取消</button>
      <button className="primary" type="submit" disabled={opening}>
        在{profileName(target, state.settings.profiles[target])}打开
      </button>
    </div>
  </form>;
}

function accountBadge(id: Account, name: string): string {
  return id === 'A' || id === 'B' ? id : (Array.from(name)[0] ?? '').toLocaleUpperCase();
}

const statusText: Record<ShellState['status'], string> = {
  unset: '未设置代理', connecting: '正在连接代理', offline: '代理离线', online: '代理端口可连接'
};

const detectedTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });
const exitText = { unmeasured: '尚未检测', checking: '正在检测…', failed: '检测失败，可刷新重试' };
const pageText: Record<AccountEnvironment['page']['state'], string> = {
  idle: '尚未读取网页',
  checking: '正在读取网页…',
  checked: '已读取当前网页',
  failed: '读取失败，可在此页刷新重试',
  mailbox: '切到账号网页后可读取其环境',
  unavailable: '网页就绪后可读取环境'
};

const fontPermissionText = {
  idle: '待检测',
  checking: '检测中…',
  granted: '允许',
  denied: '已阻止',
  prompt: '需要授权',
  unavailable: '无法读取，可刷新重试',
  failed: '读取失败，可刷新重试',
  mailbox: '不适用'
};

function EnvironmentCard({ state, environment, send }: {
  state: ShellState;
  environment: AccountEnvironment;
  send: (command: Command) => Promise<boolean>;
}) {
  const { configured, exit, page, pageOrigin, status, versions } = environment;
  const profile = state.settings.profiles[state.account];
  const name = profileName(state.account, profile);
  const activeTab = state.tabs.find(tab => tab.id === state.active);
  const mailbox = activeTab?.mailboxId ? state.settings.mailboxes[activeTab.mailboxId] : undefined;
  const reading = page.state === 'checked' ? page.reading : undefined;
  const fontOrigin = profile.fingerprint?.localFontsOrigin;
  const hintsStatus = page.state === 'checked' ? {
    available: '可读取详细提示', limited: '未读到详细提示', unavailable: '无法读取'
  }[page.reading.clientHints ?? 'unavailable'] : page.state === 'mailbox' ? '不适用' :
    page.state === 'checking' ? '检测中…' : page.state === 'failed' ? '读取失败，可刷新重试' : '待检测';
  const fontStatus = page.state === 'checked' ? page.reading.localFonts : page.state === 'unavailable' ? 'idle' : page.state;
  const { matches, verdict } = compareEnvironment(profile, environment);
  const sameSettings = Object.entries(state.settings.profiles).filter(([id, other]) =>
    id !== state.account && sameAccountEnvironment(profile, other)).length;
  const rendererText = {
    pending: '待对照 · 请在两个账号中分别打开网页并等待加载完成',
    separate: '已加载的账号标签与其他账号使用不同的主框架渲染进程',
    overlap: '检测到与其他账号共用主框架渲染进程',
    mailbox: '当前为共享邮箱，不参与账号进程对照'
  }[environment.renderers];
  const rows = [
    ['网页语言', (!profile.matchedLocale && profile.language === 'system' ? '系统 · ' : '') + configured.language, reading?.language],
    ['网页时区', (!profile.matchedLocale && profile.zone === 'system' ? '系统 · ' : '') + zoneWithCity(configured.zone),
      reading && zoneWithCity(reading.zone)],
    ['本机字体访问', fontOrigin ? '指定网站' : '阻止', fontPermissionText[fontStatus]],
    ['详细浏览器信息', profile.fingerprint?.limitClientHints ? '限制' : '标准', hintsStatus]
  ];
  const checking = exit.state === 'checking' || page.state === 'checking';
  const canReadPage = page.state === 'idle' || page.state === 'checked' || page.state === 'failed';
  const accountList = useRef<HTMLDivElement>(null);

  useEffect(() => {
    accountList.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [state.account]);

  return <aside id="account-environment" className="environment" style={{ width: environmentWidth }}
    aria-labelledby="environment-title">
    <div className="environment-heading">
      <h2 id="environment-title">账户环境</h2>
      <Tool icon="close" label="关闭环境卡" onClick={() => void send({ type: 'environment', open: false })}/>
    </div>
    <div className="environment-accounts" ref={accountList} role="group" aria-label="切换账户">
      {Object.entries(state.settings.profiles).map(([id, accountProfile]) => {
        const accountName = profileName(id, accountProfile);
        return <button key={id} type="button" aria-pressed={state.account === id}
          onClick={() => void send({ type: 'account', id })} title={accountName}>
          <span className="account-mark" data-account={id}>{accountBadge(id, accountName)}</span>
          <span className="account-name">{accountName}</span>
        </button>;
      })}
    </div>
    <button className="secondary environment-add" type="button" onClick={() => void send({ type: 'add-account' })}>
      <Icon name="plus"/>添加账号
    </button>

    <dl className="environment-fields">
      <div>
        <dt>资料归属</dt>
        <dd>{name}{profile.group ? ` · ${profile.group}` : ''}<small>账号网页的会话与站点资料按账号保存{environment.hibernations ? ` · 已休眠唤醒 ${environment.hibernations} 次` : ''}</small></dd>
      </div>
      <div>
        <dt>代理状态</dt>
        <dd>
          <span className="proxy-status" data-status={status}>{statusText[status]}</span>
          {(() => {
            const activeTarget = effectiveProxyTarget(mailbox ? undefined : profile, state.settings.port);
            if (!activeTarget) return null;
            const dedicated = !mailbox && Boolean(profile.proxyUrl || profile.proxyPort);
            const display = typeof activeTarget === 'string' ? redactProxyUrl(activeTarget) : `127.0.0.1:${activeTarget}`;
            return <small>{display}{dedicated ? '（账号独立）' : ''}</small>;
          })()}
        </dd>
      </div>
      <div>
        <dt>实际出口</dt>
        <dd aria-live="polite" aria-atomic="true">
          {exit.state === 'checked' ? <code className="exit-address">{exit.address}</code> : exit.state === 'unmeasured' && status !== 'online' ? '代理连通后可测' : exitText[exit.state]}
          {!mailbox && environment.localeRegion && <small>{environment.localeRegion}</small>}
          {(exit.state === 'checked' || exit.state === 'failed') &&
            <small>{exit.state === 'checked' ? '成功于' : '失败于'} {detectedTime.format(exit.checkedAt)}（本机时间）</small>}
        </dd>
      </div>
      {!mailbox && profile.autoLocale && <div><dt>匹配方式</dt>
        <dd aria-live="polite">跟随代理出口
          {exit.state === 'failed' && <small>地区查询失败，沿用{profile.matchedLocale ? '上次匹配' : '手动设置'}。</small>}
          {environment.localePending && <small>新地区尚未应用，刷新检测可重试。</small>}
        </dd></div>}
    </dl>
    <section className="environment-font-access" aria-label="账号环境对照">
      <h3>{name} 的环境</h3>
      {mailbox ? <p>共享邮箱 · {mailbox.name}，账号网页检测不适用。</p> : <>
        <div className="environment-verdict" role="status" data-match={verdict === '网页一致'}>
          <span>已保存</span>
          <span>{{ pending: '待应用', failed: '应用失败', applied: '已应用', mailbox: '不适用' }[environment.application]}</span>
          <span>{verdict === '网页一致' ? '四项已验证' : verdict}</span>
        </div>
        <table className="environment-comparison">
          <thead><tr><th>检测项</th><th>已保存</th><th>当前网页</th></tr></thead>
          <tbody>{rows.map(([label, saved, value], i) =>
            <tr key={label}>
              <th scope="row" id={i === 3 ? 'environment-client-hints-title' : undefined}>{label}</th>
              <td>{saved}</td>
              <td data-match={matches[i]}>{value ?? '—'}{matches[i] === false && <small>与设置不同</small>}</td>
            </tr>)}</tbody>
        </table>
        {fontOrigin && <p className="environment-source">字体授权来源 · {fontOrigin}</p>}
        <p className="environment-source">{pageOrigin ?? '尚无网页'} · {pageText[page.state]}
          {'checkedAt' in page && <span> · {detectedTime.format(page.checkedAt)}</span>}</p>
        {(matches[2] === false || matches[3] === false) && <p className="environment-source">网站自身的权限策略也可能限制读取。</p>}
        {profile.fingerprint?.limitClientHints && environment.clientHintsScope && <p className="environment-source">
          {environment.clientHintsScope === 'native' ? '详细信息限制范围 · 原生策略及请求头' :
            '详细信息限制范围 · 网页及请求头，未完整覆盖 Service Worker。'}
        </p>}
      </>}
    </section>

    <dl className="environment-fields">
      <div>
        <dt>浏览器内核</dt>
        <dd>Chromium {versions.chromium}<small>Electron {versions.electron}</small></dd>
      </div>
      {!mailbox && environment.deviceFingerprint && (() => {
        const fp = environment.deviceFingerprint;
        const otherEntries = Object.entries(state.settings.profiles).filter(([otherId]) => otherId !== state.account);
        const sameSeedCount = otherEntries.filter(([otherId, otherProfile]) =>
          resolveDeviceFingerprint(otherId, otherProfile).seed === fp.seed).length;
        return <div>
          <dt>设备配置</dt>
          <dd>
            {shortGpuName(fp.webglRenderer)} · {fp.hardwareConcurrency} 核 / {fp.deviceMemory} GB
            <small>屏幕 {fp.screenWidth}×{fp.screenHeight} @{fp.devicePixelRatio}x · 种子 {fp.seed.slice(0, 8)}</small>
            <small>以上为已保存配置，未在当前网页验证设备参数</small>
            {otherEntries.length > 0 && <small>
              {sameSeedCount ? `另有 ${sameSeedCount} 个账号使用相同设备指纹种子` : '当前配置种子与其他账号不同'}
            </small>}
          </dd>
        </div>;
      })()}
      <div>
        <dt>设备</dt>
        <dd>{environment.processIsolation === 'isolated-instance'
          ? '各账号共用本机设备，独立浏览器主进程与资料目录'
          : '各账号共用电脑和浏览器主进程'}
          <small data-renderers={environment.renderers}>{rendererText}</small>
          {!mailbox && Object.keys(state.settings.profiles).length > 1 && <small>
            {sameSettings ? `另有 ${sameSettings} 个账号的四项环境设置完全相同` : '四项环境设置与其他账号至少有一项不同'}
          </small>}
        </dd>
      </div>
      <div>
        <dt>当前邮箱</dt>
        <dd>{mailbox ? <>
          {mailbox.name}
          <small>标签归属　{name}</small>
          <small>邮箱资料　共享邮箱空间</small>
          <small>登记地址　{mailbox.address}</small>
          <small>登录状态请在邮箱网页查看</small>
        </> : activeTab?.destination === 'mail' ? <>
          此账号的旧邮箱
          <small>归属　{name}</small>
          <small>登记地址　—</small>
        </> : '当前标签为账号网页'}</dd>
      </div>
    </dl>
    <div className="environment-actions">
      <button type="button" className="primary" disabled={checking || (status !== 'online' && !canReadPage)}
        onClick={() => void send({ type: 'check-exit', id: state.account, tabId: state.active })}>
        {checking ? '检测中…' : '刷新检测'}
      </button>
      <button type="button" className="secondary"
        onClick={() => void send({ type: 'settings', open: true })}>账户设置</button>
    </div>
    <p className="environment-source">{!mailbox && profile.autoLocale ?
      '刷新会通过当前账号代理向 ipapi.is 查询出口地区。应用变化前会先确认。' :
      mailbox ? '刷新会通过共享邮箱代理向 ipify 查询邮箱出口 IP。' :
        '代理连通时，刷新会通过当前账号代理向 ipify 查询出口 IP。'}</p>
  </aside>;
}

function App() {
  const [state, setState] = useState<ShellState>();
  const [issue, setIssue] = useState('');
  const addressRef = useRef<HTMLInputElement>(null);
  const mailButton = useRef<HTMLButtonElement>(null);
  const firstMailboxAction = useRef<HTMLButtonElement>(null);
  const edit = useRef(false);
  const drag = useRef<string | undefined>(undefined);
  const tabRail = useRef<HTMLDivElement>(null);
  const [railWidth, setRailWidth] = useState(0);
  const [draftURL, setDraftURL] = useState('');
  const active = state?.tabs.find(tab => tab.id === state.active);
  const url = active?.url ?? '';
  const hasActive = Boolean(active);

  useEffect(() => {
    let alive = true;
    let received = false;
    const bridge = window.claudeBrowser;
    if (!bridge) {
      setIssue('应用界面未能连接到浏览器主进程。');
      return;
    }
    const unsubscribe = bridge.subscribe(value => { received = true; setState(value); });
    const addressShortcut = bridge.onAddress(() => {
      addressRef.current?.focus();
      addressRef.current?.select();
    });
    void bridge.read().then(value => { if (alive && !received) setState(value); }, () => {
      if (alive) setIssue('应用界面未能读取账户状态。');
    });
    return () => { alive = false; unsubscribe(); addressShortcut(); };
  }, []);

  useEffect(() => {
    if (!edit.current) setDraftURL(url);
  }, [url]);

  useLayoutEffect(() => {
    const element = tabRail.current;
    if (!element) return;
    const measure = () => setRailWidth(element.clientWidth);
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasActive]);

  async function send(command: Command, onError: (message: string) => void = setIssue): Promise<boolean> {
    setIssue('');
    try {
      const result = await window.claudeBrowser.send(command);
      if (result) onError(result);
      return !result;
    } catch {
      onError('应用界面未能完成操作。');
      return false;
    }
  }

  useEffect(() => {
    if (state?.mailPicker) firstMailboxAction.current?.focus();
  }, [state?.mailPicker]);

  function menu(name: 'app' | 'accounts' | 'tabs', event: MouseEvent<HTMLButtonElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    void send({ type: 'menu', menu: name, x: bounds.left, y: bounds.bottom });
  }

  function submitAddress(event: FormEvent) {
    event.preventDefault();
    void send({ type: 'navigate', url: draftURL }).then(ok => {
      if (ok && addressRef.current === document.activeElement) addressRef.current?.blur();
    });
  }

  if (!state || !active) return <div className="boot" role="status">{issue || '正在打开 Claude Browser…'}</div>;
  const shownTabs = visibleTabs(state.tabs, active.id, railWidth);
  const hiddenCount = state.tabs.length - shownTabs.length;

  const currentName = profileName(state.account, state.settings.profiles[state.account]);
  const badge = accountBadge(state.account, currentName);
  const message = issue || state.notice;
  let stage: ReactNode;
  if (state.claudeLink) {
    stage = <ClaudeLinkDialog key={state.claudeLink.id} state={state} send={send}/>;
  } else if (state.panel === 'mailboxes') {
    stage = <MailboxSpace key={state.account} state={state} send={send}/>;
  } else if (state.mailPicker) {
    stage = null;
  } else if (state.panel) {
    stage = <SettingsPanel key={state.account + ':' + state.panel} state={state} send={send}/>;
  } else if (state.status === 'unset') {
    stage = <div className="page-state">
      <span className="account-mark" data-account={state.account}>{badge}</span>
      <h1>设置本地代理</h1>
      <p>输入本机 HTTP 或 mixed 代理端口，即可打开「{currentName}」的网页。</p>
      <button className="primary" onClick={() => void send({ type: 'settings', open: true })}>打开设置</button>
    </div>;
  } else if (active.error) {
    stage = <div className="page-state">
      <h1>无法打开网页</h1>
      <p role="status">{active.error}</p>
      <div className="form-actions">
        <button className="secondary" onClick={() => void send({ type: 'settings', open: true })}>账户设置</button>
        <button className="primary" onClick={() => void send({ type: 'retry' })}>重试</button>
      </div>
    </div>;
  } else {
    stage = <div className="page-state" role="status">
      <span className="spinner"/>
      <p>{state.status === 'connecting' ? '正在连接本地代理…' : '正在打开网页…'}</p>
    </div>;
  }

  const mailboxes = Object.entries(state.settings.mailboxes);

  return <div className="shell" onKeyDown={event => {
    if (event.key !== 'Escape') return;
    if (state.claudeLink) {
      event.preventDefault();
      void send({ type: 'claude-link', id: state.claudeLink.id });
    } else if (state.mailPicker) {
      event.preventDefault();
      void send({ type: 'mail-picker', open: false });
      mailButton.current?.focus();
    }
  }}>
    <header className={state.fullscreen ? 'chrome fullscreen' : 'chrome'}>
      <div className="titlebar">
        <span className="brand"><AppIcon label="Claude Browser"/></span>
        <div className="tab-rail" ref={tabRail}>
          <div className="tabs" role="tablist" aria-label={currentName + ' 的标签页'}>
          {shownTabs.map(tab => {
            const title = (tab.mailboxId && state.settings.mailboxes[tab.mailboxId]?.name) || tab.title || (tab.destination === 'mail' ? '邮箱' : tab.destination === 'claude' ?
              'Claude' : webURL(tab.url)?.host || '新标签页');
            return <div key={tab.id} className={'tab' + (tab.id === active.id ? ' active' : '') + (tab.pinned ? ' pinned' : '')}
              draggable onContextMenu={event => {
                event.preventDefault();
                void send({ type: 'tab-menu', id: tab.id });
              }}
              onDragStart={event => {
                drag.current = tab.id;
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('application/x-claude-tab', tab.id);
              }}
              onDragEnd={() => { drag.current = undefined; }}
              onDragOver={event => { if (drag.current) event.preventDefault(); }}
              onDrop={event => {
                const from = drag.current;
                if (!from) return;
                event.preventDefault();
                drag.current = undefined;
                void send({ type: 'move', id: from, target: tab.id });
              }}
              onAuxClick={event => {
                if (event.button === 1) void send({ type: 'close', id: tab.id });
              }}>
              <button type="button" className="tab-label" role="tab" aria-selected={tab.id === active.id} title={title}
                onClick={() => void send({ type: 'select', id: tab.id })}>
                {tab.loading ? <span className="spinner"/> : webURL(tab.url)?.origin === claudeOrigin ?
                  <AppIcon/> : <Icon name={tab.destination === 'mail' ? 'mail' : 'globe'}/>}
                <span className="tab-title">{title}</span>
                {tab.pinned && <span className="pin-mark" role="img" aria-label="已固定"><Icon name="pin"/></span>}
              </button>
              <Tool icon="close" label={'关闭 ' + title} onClick={() => void send({ type: 'close', id: tab.id })}/>
            </div>;
          })}
          </div>
          {hiddenCount > 0 && <Tool icon="tabs" label={'查看全部标签，' + hiddenCount + ' 个已收纳'}
            onClick={event => menu('tabs', event)}/>}
        </div>
        <Tool icon="plus" label="新建标签页（Ctrl+T）"
          onClick={() => void send({ type: 'new' })}/>
        <div className="drag-space"/>
      </div>
      <nav className="toolbar" aria-label="网页导航">
        <Tool icon="back" label="后退" disabled={!active.back} onClick={() => void send({ type: 'back' })}/>
        <Tool icon="forward" label="前进" disabled={!active.forward} onClick={() => void send({ type: 'forward' })}/>
        <Tool icon={active.loading ? 'stop' : 'reload'} label={active.loading ? '停止' : '重新加载'}
          onClick={() => void send({ type: active.loading ? 'stop' : 'reload' })}/>
        <form className="address" onSubmit={submitAddress}>
          <Icon name="globe"/>
          <input ref={addressRef} aria-label="网页地址" placeholder="输入网页地址" spellCheck={false} autoComplete="off"
            value={draftURL} onChange={e => setDraftURL(e.target.value)}
            onFocus={() => { edit.current = true; }}
            onBlur={() => { edit.current = false; setDraftURL(url); }}
            onKeyDown={event => { if (event.key === 'Escape') addressRef.current?.blur(); }}/>
        </form>
        <button className="destination" onClick={() => void send({ type: 'open', destination: 'claude' })}>
          <AppIcon/>Claude
        </button>
        <div className="mail-entry">
          <button type="button" className="destination" ref={mailButton} aria-expanded={state.mailPicker}
            aria-controls="mail-picker" onClick={() => void send({ type: 'mail-picker', open: !state.mailPicker })}>
            <Icon name="mail"/>邮箱<Icon name="chevron"/>
          </button>
          {state.mailPicker && <div id="mail-picker" className="mail-picker" role="group" aria-label="从邮箱空间选择邮箱">
            <strong>从邮箱空间选择</strong>
            {mailboxes.length === 0 && <p className="hint">添加并登录后，各 Claude 账号都能复用。</p>}
            <div className="mailbox-list">
              {mailboxes.map(([id, mailbox], index) => <button className="mailbox-item" type="button" key={id}
                ref={index === 0 ? firstMailboxAction : undefined}
                onClick={() => void send({ type: 'mailbox-open', owner: state.account, id })}>
                <Icon name="mail"/><span><strong>{mailbox.name}</strong><small>{mailbox.address}</small></span>
              </button>)}
            </div>
            <button className="secondary" ref={mailboxes.length === 0 ? firstMailboxAction : undefined} type="button"
              onClick={() => void send({ type: 'mailboxes', open: true })}>
              {mailboxes.length === 0 ? '去邮箱空间添加邮箱' : '管理邮箱空间'}
            </button>
            <button className="secondary" type="button" onClick={() => void send({ type: 'open', destination: 'mail' })}>
              此账号的旧邮箱
            </button>
          </div>}
        </div>
        <div className="divider"/>
        <button className="account" aria-expanded={!!state.environment} aria-controls="account-environment"
          aria-label={'账户环境 · ' + currentName} title={currentName + ' · ' + statusText[state.status]}
          onClick={() => void send({ type: 'environment', open: !state.environment })}>
          <span className="account-mark" data-account={state.account}>{badge}</span>
          <span className="account-name">{currentName}</span><Icon name="sidebar"/>
        </button>
        <Tool icon="menu" label="窗口菜单" onClick={event => menu('app', event)}/>
      </nav>
      {message && <div className="notice" role="alert">{message}</div>}
    </header>
    <main className="stage">
      {state.mailPicker && <div className="mail-picker-backdrop" aria-hidden="true"
        onClick={() => void send({ type: 'mail-picker', open: false })}/>}
      <div className="stage-page">{stage}</div>
      {state.environment && <EnvironmentCard state={state} environment={state.environment} send={send}/>}
    </main>
  </div>;
}

createRoot(document.getElementById('root')!).render(<App/>);
