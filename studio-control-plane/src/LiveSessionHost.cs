using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Threading;

namespace ClaudeStudio.ControlPlane {
    public enum LiveSessionMode {
        PreviewOnly = 0,
        EphemeralLab = 1,
        PersistentDaily = 2
    }

    // Pure-C# Live Session Host embedded directly inside ClaudeStudioControlPlane.exe.
    // Eliminates ALL PowerShell launcher scripts for end-user operation:
    //   - EphemeralLab: creates temp ClaudeStudioLabA/B, stages read-only official claude.exe copy,
    //     boots RealDesktopPsecBackend + StudioEngine, and performs 100% full cleanup on Dispose().
    //   - PersistentDaily: provisions user-named standard accounts (with DPAPI-encrypted local vault),
    //     reuses version-cached read-only app staging, preserves per-space isolated profiles across launches,
    //     and still removes 100% of WFP filters & running processes on Dispose().
    public sealed class LiveSessionHost : IDisposable {
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

        sealed class AccountHandle {
            public string Name;
            public string Sid;
            public IntPtr OrigToken;
            public IntPtr CopyToken;
            public IntPtr ProfileHandle;
        }

        readonly LiveSessionMode mode;
        readonly Dictionary<SpaceId, AccountHandle> accounts = new Dictionary<SpaceId, AccountHandle>();
        readonly string stagedAppDir;
        readonly bool deleteStageOnDispose;
        readonly bool deleteAccountsOnDispose;
        readonly TcpListener embeddedTestUpstream;
        readonly RealDesktopPsecBackend backend;
        readonly StudioEngine engine;
        readonly OfficialClaudeInstallInfo claudeInfo;
        bool disposed;

        public LiveSessionMode Mode { get { return mode; } }
        public StudioEngine Engine { get { return engine; } }
        public RealDesktopPsecBackend Backend { get { return backend; } }
        public OfficialClaudeInstallInfo ClaudeInfo { get { return claudeInfo; } }
        public string StagedAppDir { get { return stagedAppDir; } }

        LiveSessionHost(LiveSessionMode sessionMode, OfficialClaudeInstallInfo info, string stageDir,
            bool delStage, bool delAccts, TcpListener localUp, RealDesktopPsecBackend bk, StudioEngine eng,
            Dictionary<SpaceId, AccountHandle> acctHandles) {
            mode = sessionMode;
            claudeInfo = info;
            stagedAppDir = stageDir;
            deleteStageOnDispose = delStage;
            deleteAccountsOnDispose = delAccts;
            embeddedTestUpstream = localUp;
            backend = bk;
            engine = eng;
            accounts = acctHandles;
        }

        public static LiveSessionHost Start(LiveSessionMode sessionMode, StudioUserConfig cfg, Action<string> progress = null, bool forceRebuildAppStage = false) {
            if (!SpaceAccountProvisioner.IsCurrentProcessElevated()) {
                throw new UnauthorizedAccessException("实机模式需要管理员权限（UAC）以创建受隔离的标准账户令牌与 PSEC/WFP 规则。");
            }
            if (cfg == null) cfg = new StudioUserConfig();
            Action<string> report = s => { if (progress != null) progress(s); };

            report("正在定位官方 Claude Desktop 安装包...");
            var info = OfficialClaudeLocator.Discover(cfg.CustomClaudeExePath);
            if (!info.Found) {
                throw new FileNotFoundException("未找到官方 Claude Desktop（claude.exe）。请先安装官方桌面版或在设置中指定路径。");
            }

            string hostSid = SpaceAccountProvisioner.CurrentUserSid();
            string runId = Guid.NewGuid().ToString("N").Substring(0, 12);
            string binDir = AppDomain.CurrentDomain.BaseDirectory;

            bool isEphemeral = (sessionMode == LiveSessionMode.EphemeralLab);
            string nameA = isEphemeral ? "ClaudeStudioLabA" : (string.IsNullOrWhiteSpace(cfg.SpaceAAccountName) ? "ClaudeSpaceA" : cfg.SpaceAAccountName.Trim());
            string nameB = isEphemeral ? "ClaudeStudioLabB" : (string.IsNullOrWhiteSpace(cfg.SpaceBAccountName) ? "ClaudeSpaceB" : cfg.SpaceBAccountName.Trim());
            if (string.Equals(nameA, nameB, StringComparison.OrdinalIgnoreCase)) {
                throw new InvalidOperationException("Space A 与 Space B 不能使用相同的 Windows 账户名。");
            }

            if (isEphemeral && (SpaceAccountProvisioner.UserExists(nameA) || SpaceAccountProvisioner.UserExists(nameB))) {
                throw new InvalidOperationException("检测到已存在的临时账户 ClaudeStudioLabA/B，请先清理后再启动临时演练。");
            }

            string passA, passB;
            if (isEphemeral) {
                passA = SpaceAccountProvisioner.GenerateRandomStrongPassword();
                passB = SpaceAccountProvisioner.GenerateRandomStrongPassword();
            } else {
                var vault = SpaceAccountProvisioner.LoadVault();
                bool vaultMatches = vault != null &&
                    string.Equals(vault.AccountA, nameA, StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(vault.AccountB, nameB, StringComparison.OrdinalIgnoreCase) &&
                    !string.IsNullOrEmpty(vault.PasswordA) && !string.IsNullOrEmpty(vault.PasswordB);
                if (vaultMatches) {
                    passA = vault.PasswordA;
                    passB = vault.PasswordB;
                } else {
                    passA = SpaceAccountProvisioner.GenerateRandomStrongPassword();
                    passB = SpaceAccountProvisioner.GenerateRandomStrongPassword();
                    SpaceAccountProvisioner.SaveVault(new SpaceVaultPayload {
                        AccountA = nameA, PasswordA = passA, AccountB = nameB, PasswordB = passB
                    });
                }
            }

            var acctHandles = new Dictionary<SpaceId, AccountHandle>();
            string stageDir = isEphemeral
                ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "ClaudeStudioAppTemp-" + runId)
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "ClaudeStudioAppCache", SanitizeDirToken(info.Version));
            TcpListener localUp = null;
            RealDesktopPsecBackend bk = null;
            StudioEngine eng = null;

            try {
                report(isEphemeral ? "正在创建临时隔离标准账户 (Space A / Space B)..." : "正在初始化持久化标准账户 (Space A / Space B)...");
                foreach (var item in new[] { new { Id = SpaceId.A, Name = nameA, Pass = passA }, new { Id = SpaceId.B, Name = nameB, Pass = passB } }) {
                    string sid; bool created;
                    SpaceAccountProvisioner.EnsureStandardSpaceAccount(item.Name, item.Pass,
                        isEphemeral ? ("Ephemeral Lab " + item.Id) : ("Claude Studio Persistent " + item.Id),
                        !isEphemeral, out sid, out created);

                    var secPw = SpaceAccountProvisioner.ToSecureString(item.Pass);
                    IntPtr orig = StudioPsecGuardHost.AcquireSeclogonSeedToken(item.Name, Environment.MachineName, secPw);
                    IntPtr prof = StudioPsecGuardHost.LoadLabProfile(orig, item.Name);
                    IntPtr copy = StudioPsecGuardHost.DuplicateHardened(orig, hostSid);
                    acctHandles[item.Id] = new AccountHandle {
                        Name = item.Name, Sid = sid, OrigToken = orig, CopyToken = copy, ProfileHandle = prof
                    };
                }

                report("正在准备官方 Claude Desktop 只读暂存副本（零修改 WindowsApps）...");
                string stagedExe = OfficialClaudeLocator.StageAppReadOnly(info, stageDir, hostSid,
                    acctHandles[SpaceId.A].Sid, acctHandles[SpaceId.B].Sid, forceRebuildAppStage);

                // Configure upstream: if LiveForwardUpstream is false OR port invalid/10810, spin up built-in zero-egress local test upstream!
                bool liveForward = cfg.LiveForwardUpstream && cfg.UpstreamPort > 0 && cfg.UpstreamPort != StudioEngine.ReservedHostProxyPort;
                string upHost = string.IsNullOrWhiteSpace(cfg.UpstreamHost) ? "127.0.0.1" : cfg.UpstreamHost.Trim();
                int upPort = cfg.UpstreamPort;
                if (!liveForward) {
                    localUp = new TcpListener(IPAddress.Loopback, 0);
                    localUp.Start();
                    SetHandleInformation(localUp.Server.Handle, 1 /* HANDLE_FLAG_INHERIT */, 0);
                    var capturedUp = localUp;
                    new Thread(() => {
                        while (true) {
                            try { using (var c = capturedUp.AcceptTcpClient()) { } }
                            catch { break; }
                        }
                    }) { IsBackground = true, Name = "StudioLocalTestUpstreamDrain" }.Start();
                    upHost = "127.0.0.1";
                    upPort = ((IPEndPoint)localUp.LocalEndpoint).Port;
                }

                string workSub = isEphemeral ? ("AppData\\Local\\Temp\\ClaudeStudioRun-" + runId) : "AppData\\Local\\ClaudeStudioSpace";
                var specA = BuildSpaceSpec(SpaceId.A, acctHandles[SpaceId.A], hostSid, stagedExe, stageDir, workSub,
                    cfg.SpaceALanguage, cfg.SpaceAChildLang, cfg.SpaceATimezone);
                var specB = BuildSpaceSpec(SpaceId.B, acctHandles[SpaceId.B], hostSid, stagedExe, stageDir, workSub,
                    cfg.SpaceBLanguage, cfg.SpaceBChildLang, cfg.SpaceBTimezone);

                report("正在启动纯 C# 双入口内嵌代理与 PSEC 1.1 引擎...");
                bk = new RealDesktopPsecBackend(specA, specB, binDir, upHost, upPort, !liveForward);
                eng = new StudioEngine(bk, sessionMode);
                string cfgSummary;
                eng.ApplyUserConfig(cfg, out cfgSummary);
                string upErr;
                eng.ConfigureUpstreamMode(upHost, upPort, liveForward, false, out upErr);

                return new LiveSessionHost(sessionMode, info, stageDir, isEphemeral, isEphemeral, localUp, bk, eng, acctHandles);
            } catch {
                try { if (eng != null) eng.Dispose(); } catch { }
                try { if (bk != null) bk.Dispose(); } catch { }
                try { if (localUp != null) localUp.Stop(); } catch { }
                CleanupAccounts(acctHandles, isEphemeral);
                if (isEphemeral && Directory.Exists(stageDir)) { try { Directory.Delete(stageDir, true); } catch { } }
                throw;
            }
        }

        static RealDesktopSpaceSpec BuildSpaceSpec(SpaceId id, AccountHandle h, string hostSid, string stagedExe, string stageDir,
            string workSub, string uiLang, string childLang, string tz) {
            string home = Path.Combine(@"C:\Users", h.Name);
            return new RealDesktopSpaceSpec {
                Space = id,
                AccountName = h.Name,
                AccountSid = h.Sid,
                HostSid = hostSid,
                UserHomeDir = home,
                WorkRootDir = Path.Combine(home, workSub),
                TargetDesktopExe = stagedExe,
                SharedAppReadOnlyDir = stageDir,
                UiLanguage = string.IsNullOrWhiteSpace(uiLang) ? (id == SpaceId.A ? "zh-CN" : "en-US") : uiLang,
                EnvLang = string.IsNullOrWhiteSpace(childLang) ? (id == SpaceId.A ? "zh_CN.UTF-8" : "en_US.UTF-8") : childLang,
                EnvTimezone = string.IsNullOrWhiteSpace(tz) ? (id == SpaceId.A ? "Asia/Shanghai" : "America/Los_Angeles") : tz,
                AppendElectronAppContainerFlags = true,
                OrigToken = h.OrigToken,
                CopyToken = h.CopyToken
            };
        }

        static string SanitizeDirToken(string s) {
            if (string.IsNullOrWhiteSpace(s)) return "default";
            var chars = s.ToCharArray();
            for (int i = 0; i < chars.Length; i++) {
                if (!char.IsLetterOrDigit(chars[i]) && chars[i] != '.' && chars[i] != '-' && chars[i] != '_') chars[i] = '_';
            }
            return new string(chars);
        }

        static void CleanupAccounts(Dictionary<SpaceId, AccountHandle> map, bool deleteAccounts) {
            foreach (var h in map.Values) {
                try { if (h.OrigToken != IntPtr.Zero && h.ProfileHandle != IntPtr.Zero) StudioPsecGuardHost.UnloadLabProfile(h.OrigToken, h.ProfileHandle); } catch { }
                try { if (h.CopyToken != IntPtr.Zero) StudioPsecGuardHost.CloseToken(h.CopyToken); } catch { }
                try { if (h.OrigToken != IntPtr.Zero) StudioPsecGuardHost.CloseToken(h.OrigToken); } catch { }
                h.ProfileHandle = IntPtr.Zero; h.CopyToken = IntPtr.Zero; h.OrigToken = IntPtr.Zero;
            }
            if (deleteAccounts) {
                Thread.Sleep(250);
                foreach (var h in map.Values) {
                    try { SpaceAccountProvisioner.DeleteStandardSpaceAccountAndProfile(h.Name, h.Sid); } catch { }
                }
            }
        }

        public static string UninstallPersistentResources(StudioUserConfig cfg, bool removeWindowsAccounts) {
            if (!SpaceAccountProvisioner.IsCurrentProcessElevated()) {
                throw new UnauthorizedAccessException("卸载长期空间资源需要管理员权限 (UAC)。");
            }
            var notes = new List<string>();
            SpaceAccountProvisioner.DeleteVault();
            notes.Add("已删除 DPAPI 本地密钥库");

            string cacheRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "ClaudeStudioAppCache");
            if (Directory.Exists(cacheRoot)) {
                try { Directory.Delete(cacheRoot, true); notes.Add("已清理只读程序暂存缓存"); }
                catch (Exception ex) { notes.Add("缓存清理部分受阻: " + ex.Message); }
            }

            if (removeWindowsAccounts && cfg != null) {
                foreach (string acct in new[] { cfg.SpaceAAccountName, cfg.SpaceBAccountName }) {
                    if (string.IsNullOrWhiteSpace(acct)) continue;
                    string err;
                    if (!SpaceAccountProvisioner.ValidateSafeAccountName(acct, out err)) continue;
                    if (SpaceAccountProvisioner.UserExists(acct)) {
                        SpaceAccountProvisioner.DeleteStandardSpaceAccountAndProfile(acct);
                        notes.Add("已删除标准账户及隔离资料: " + acct);
                    }
                }
            }
            return string.Join("；", notes.ToArray());
        }

        public void Dispose() {
            if (disposed) return;
            disposed = true;
            try { engine.EmergencyKillSwitchAll(); } catch { }
            try { engine.Dispose(); } catch { }
            try { backend.Dispose(); } catch { }
            try { if (embeddedTestUpstream != null) embeddedTestUpstream.Stop(); } catch { }
            Thread.Sleep(300);
            CleanupAccounts(accounts, deleteAccountsOnDispose);
            if (deleteStageOnDispose && !string.IsNullOrEmpty(stagedAppDir) && Directory.Exists(stagedAppDir)) {
                try { Directory.Delete(stagedAppDir, true); } catch { }
            }
        }
    }
}
