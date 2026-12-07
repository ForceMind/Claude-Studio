import { contextBridge, ipcRenderer } from 'electron';
import type { Bridge, ShellState } from './model';

const bridge: Bridge = {
  read: () => ipcRenderer.invoke('shell:read'),
  detectProxy: () => ipcRenderer.invoke('shell:detect-proxy'),
  markSettingsDirty: dirty => ipcRenderer.send('shell:settings-dirty', dirty),
  confirmSettingsDiscard: () => ipcRenderer.invoke('shell:discard-settings'),
  send: command => ipcRenderer.invoke('shell:command', command),
  subscribe(listener) {
    const receive = (_event: Electron.IpcRendererEvent, state: ShellState) => listener(state);
    ipcRenderer.on('shell:state', receive);
    return () => { ipcRenderer.removeListener('shell:state', receive); };
  },
  onAddress(listener) {
    const receive = () => listener();
    ipcRenderer.on('shell:address', receive);
    return () => { ipcRenderer.removeListener('shell:address', receive); };
  }
};

contextBridge.exposeInMainWorld('claudeBrowser', bridge);
