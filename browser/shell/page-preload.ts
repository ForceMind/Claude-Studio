import { webFrame } from 'electron';
import { buildFingerprintInitScript, checkDeviceFingerprint } from '../fingerprint.mjs';

const prefix = '--cb-device-fp=';
const arg = process.argv.find(item => item.startsWith(prefix));
if (arg) {
  try {
    const fp = checkDeviceFingerprint(JSON.parse(atob(arg.slice(prefix.length))));
    void webFrame.executeJavaScript(buildFingerprintInitScript(fp)).catch(() => {});
  } catch {
    // Ignore malformed arguments without affecting page execution.
  }
}
