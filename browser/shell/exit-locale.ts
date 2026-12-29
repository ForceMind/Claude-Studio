import { isIP } from 'node:net';
import { createUpdateTransport } from '../update/proxy-transport.mjs';
import type { Session } from 'electron';
import type { Profile } from './model';

export const regionEndpoint = 'https://api.ipapi.is/';
export function appliedProfile(profile: Profile): Profile {
  return profile.autoLocale && profile.matchedLocale ? { ...profile, ...profile.matchedLocale } : profile;
}

// The anonymous response uses English country names. Resolve them using the same ICU as Chromium.
const aliases: Record<string, string> = {
  'United States of America': 'US', 'South Korea': 'KR', 'Hong Kong': 'HK', 'Macao': 'MO',
  'Taiwan': 'TW', 'Czech Republic': 'CZ', 'Turkey': 'TR', 'Russian Federation': 'RU', 'Vietnam': 'VN'
};
const regions = new Map<string, string>();
function regionCode(name: string) {
  if (!regions.size) {
    const display = new Intl.DisplayNames('en', { type: 'region', fallback: 'none' });
    for (const a of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') for (const b of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      const key = a + b;
      const label = display.of(key);
      // ICU also names retired aliases (FX = FR, UK = GB); persist the canonical region.
      if (label) regions.set(label, new Intl.Locale('und-' + key).region ?? key);
    }
  }
  return Object.hasOwn(aliases, name) ? aliases[name] : regions.get(name);
}

export function parseRegion(data: any) {
  const info = data?.location ?? data;
  const country = info?.country_code ?? regionCode(info?.country);
  const zone = info?.timezone;
  if (data?.error || data?.is_bogon || !isIP(data?.ip) || typeof country !== 'string' ||
      !/^[A-Z]{2}$/.test(country) || typeof zone !== 'string' || !/^[A-Za-z]+\/[A-Za-z_+\-/0-9]+$/.test(zone))
    throw new Error('缺少有效的出口地区或时区');
  new Intl.DateTimeFormat('en', { timeZone: zone });
  const primary = country === 'SG' ? 'en' : new Intl.Locale('und-' + country).maximize().language;
  if (!primary || primary === 'und') throw new Error('地区语言未知');
  const language = Intl.getCanonicalLocales(primary + '-' + country)[0];
  const label = new Intl.DisplayNames('zh-CN', { type: 'region' }).of(country);
  const city = typeof info.city === 'string' && /^[\p{L}\p{M} .’'-]{1,60}$/u.test(info.city) ? info.city : '';
  return { address: data.ip as string, region: [label, city].filter(Boolean).join(' · '), language, zone };
}

// Use an ephemeral partition without page cookies. The transport verifies the fixed relay before fetch.
export async function lookupRegion(partition: Session, port: number, signal: AbortSignal) {
  const transport = createUpdateTransport({ session: partition, readPort: () => port, openRequest: () => {
    throw new Error('不允许跳转');
  } });
  try {
    const response = await transport.request(regionEndpoint, AbortSignal.any([signal, AbortSignal.timeout(6000)]));
    if (!response.ok || !response.body) throw new Error('地区查询不可用');
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 32768) throw new Error('地区响应过大');
        chunks.push(Buffer.from(value));
      }
    } finally { await reader.cancel().catch(() => {}); }
    signal.throwIfAborted();
    return parseRegion(JSON.parse(Buffer.concat(chunks).toString()));
  } finally { transport.close(); }
}
