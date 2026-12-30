import { webFrame } from 'electron';
import { buildFingerprintInitScript, checkDeviceFingerprint } from '../fingerprint.mjs';

const prefix = '--cb-device-fp=';
const langPrefix = '--cb-device-lang=';
const arg = process.argv.find(item => item.startsWith(prefix));
const langArg = process.argv.find(item => item.startsWith(langPrefix));
if (arg) {
  try {
    const fp = checkDeviceFingerprint(JSON.parse(atob(arg.slice(prefix.length))));
    const language = langArg ? langArg.slice(langPrefix.length) : 'en-US';
    void webFrame.executeJavaScript(buildFingerprintInitScript(fp, { language })).catch(() => {});
  } catch {
    // Ignore malformed arguments without affecting page execution.
  }
}
