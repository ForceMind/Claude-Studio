import type { Account, Profile } from '../shell/model.ts';

export type Rect = { x: number; y: number; width: number; height: number };

export type InstanceStatus = 'stopped' | 'starting' | 'running' | 'crashed';

export type InstanceSnapshot = {
  accountId: Account;
  status: InstanceStatus;
  pid: number | null;
  rendererPid: number | null;
  userDataDir: string;
  url: string;
  title: string;
  visible: boolean;
  bounds: Rect | null;
  lastExitCode: number | null;
  lastSignal: string | null;
  restarts: number;
};

export type InstanceLaunchConfig = {
  accountId: Account;
  userDataDir: string;
  proxyPort: number;
  profile: Profile;
  initialUrl: string;
  trustedCertPemPath?: string;
  trustedHosts?: string[];
};

export type HostToWorkerMessage =
  | { type: 'show'; bounds: Rect; focus?: boolean }
  | { type: 'hide' }
  | { type: 'set-bounds'; bounds: Rect }
  | { type: 'navigate'; url: string }
  | { type: 'focus' }
  | { type: 'eval'; id: string; code: string }
  | { type: 'shutdown' };

export type WorkerToHostMessage =
  | {
      type: 'ready';
      accountId: Account;
      browserPid: number;
      rendererPid: number | null;
      userDataDir: string;
      url: string;
      title: string;
      visible: boolean;
      bounds: Rect | null;
    }
  | {
      type: 'state';
      url: string;
      title: string;
      rendererPid: number | null;
      visible: boolean;
      bounds: Rect | null;
    }
  | { type: 'focused' }
  | { type: 'eval-result'; id: string; ok: boolean; value?: unknown; error?: string }
  | { type: 'error'; message: string };
