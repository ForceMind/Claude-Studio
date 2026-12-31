import type { LinkEvent } from '../shell/diagnostics.ts';
import type { Account, PageReading, Profile } from '../shell/model.ts';

export type Rect = { x: number; y: number; width: number; height: number };

export type ShortcutAction =
  | 'new-tab'
  | 'close-tab'
  | 'restore-tab'
  | 'next-tab'
  | 'prev-tab'
  | 'focus-address'
  | 'back'
  | 'forward'
  | 'reload'
  | 'force-reload'
  | 'fullscreen'
  | 'switch-account-A'
  | 'switch-account-B'
  | 'add-account'
  | 'close-window';

export type InstanceStatus = 'stopped' | 'starting' | 'running' | 'crashed';

export type TabSummary = {
  id: string;
  url: string;
  title: string;
  loading?: boolean;
  back?: boolean;
  forward?: boolean;
  error?: string;
  rendererPid: number | null;
};

export type InstanceSnapshot = {
  accountId: Account;
  status: InstanceStatus;
  pid: number | null;
  rendererPid: number | null;
  userDataDir: string;
  activeTabId: string | null;
  tabs: TabSummary[];
  clientHintsScope?: 'native' | 'page';
  proxyOnline?: boolean;
  url: string;
  title: string;
  visible: boolean;
  bounds: Rect | null;
  lastExitCode: number | null;
  lastSignal: string | null;
  restarts: number;
  hibernations?: number;
};

export type PendingClaudeLink = {
  id: string;
  sourceSpace: Account;
  sourceTabId: string;
  url: string;
};

export type InstanceLaunchConfig = {
  accountId: Account;
  userDataDir: string;
  proxyPort: number;
  proxyTarget?: number | string;
  profile: Profile;
  recoveryRoot?: string;
  initialUrl: string;
  initialTabId?: string;
  trustedCertPemPath?: string;
  trustedHosts?: string[];
};

export type HostToWorkerMessage =
  | { type: 'show'; bounds: Rect; focus?: boolean; above?: string }
  | { type: 'hide' }
  | { type: 'set-bounds'; bounds: Rect }
  | { type: 'open-tab'; id: string; tabId: string; url: string; activate?: boolean }
  | { type: 'select-tab'; tabId: string }
  | { type: 'close-tab'; tabId: string; retain?: boolean }
  | { type: 'navigate'; tabId?: string; url: string }
  | { type: 'nav'; tabId?: string; action: 'back' | 'forward' | 'reload' | 'force-reload' | 'stop' }
  | { type: 'focus' }
  | { type: 'eval'; id: string; tabId?: string; code: string }
  | { type: 'read-env'; id: string; tabId?: string }
  | { type: 'check-exit'; id: string }
  | { type: 'prepare-hibernate'; id: string }
  | { type: 'shutdown' };

export type WorkerToHostMessage =
  | {
      type: 'ready';
      accountId: Account;
      browserPid: number;
      rendererPid: number | null;
      userDataDir: string;
      activeTabId: string;
      tabs: TabSummary[];
      clientHintsScope: 'native' | 'page';
      proxyOnline?: boolean;
      url: string;
      title: string;
      visible: boolean;
      bounds: Rect | null;
    }
  | {
      type: 'state';
      activeTabId: string | null;
      tabs: TabSummary[];
      proxyOnline?: boolean;
      url: string;
      title: string;
      rendererPid: number | null;
      visible: boolean;
      bounds: Rect | null;
    }
  | { type: 'claude-link'; spaceKey: Account; tabId: string; url: string }
  | { type: 'open-link'; spaceKey: Account; tabId: string; newTabId?: string; url: string; foreground: boolean }
  | { type: 'tab-closed'; spaceKey: Account; tabId: string }
  | { type: 'notice'; spaceKey: Account; message: string }
  | { type: 'navigated'; spaceKey: Account; tabId: string; url: string; sameDocument: boolean }
  | { type: 'link-event'; tabId: string; event: LinkEvent }
  | { type: 'recovery-warning'; overflow?: boolean }
  | { type: 'shortcut'; action: ShortcutAction }
  | { type: 'focused' }
  | { type: 'command-result'; id: string; ok: boolean; value?: unknown; error?: string }
  | { type: 'eval-result'; id: string; ok: boolean; value?: unknown; error?: string }
  | { type: 'env-result'; id: string; ok: boolean; reading?: PageReading; error?: string }
  | { type: 'exit-result'; id: string; ok: boolean; address?: string; error?: string }
  | { type: 'error'; message: string };
