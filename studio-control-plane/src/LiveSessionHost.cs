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
    //     boots RealDesktopPsecBackend + StudioEngine, then checks temporary account removal on Dispose().
    //   - PersistentDaily: provisions user-named standard accounts (with DPAPI-encrypted local vault),
    //     reuses version-cached read-only app staging, preserves per-space isolated profiles across launches,
    //     and still removes 100% of WFP filters & running processes on Dispose().
    public sealed class LiveSessionHost : IDisposable {
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

        sealed class AccountHandle {
            public string Name;
            public string Sid;
            public string ProfilePath;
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
        EventWaitHandle persistentLease;

        static EventWaitHandle ClaimPersistentSession() {
            bool created;
            var lease = new EventWaitHandle(false, EventResetMode.ManualReset,
                @"Global\ClaudeStudioSandbox-PersistentAccounts-v1", out created);
            if (created) return lease;
            lease.Dispose();
            throw new InvalidOperationException("长期空间正在使用，请先关闭对应控制台。");
        }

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
            EventWaitHandle lease = sessionMode == LiveSessionMode.PersistentDaily ? ClaimPersistentSession() : null;
            try {
                var host = StartCore(sessionMode, cfg, progress, forceRebuildAppStage);
                host.persistentLease = lease;
                return host;
            } catch {
                if (lease != null) lease.Dispose();
                throw;
            }
        }

        static LiveSessionHost StartCore(LiveSessionMode sessionMode, StudioUserConfig cfg, Action<string> progress, bool forceRebuildAppStage) {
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

            string[] passwords = null;
            string[] ownedSids = null;
            if (isEphemeral) {
                passwords = new[] { SpaceAccountProvisioner.GenerateRandomStrongPassword(), SpaceAccountProvisioner.GenerateRandomStrongPassword() };
            } else {
                var store = new WindowsPersistentAccountStore();
                var pair = new PersistentAccountPair(store, nameA, nameB);
                ownedSids = pair.Start(delegate {
                    var vault = SpaceAccountProvisioner.LoadVault();
                    if (vault == null) {
                        if (store.Record(0) != null || store.Record(1) != null)
                            throw new InvalidOperationException("已登记空间缺少密钥库，请恢复原密钥库。");
                        vault = new SpaceVaultPayload {
                            OwnershipVersion = 1, AccountA = nameA, PasswordA = SpaceAccountProvisioner.GenerateRandomStrongPassword(),
                            AccountB = nameB, PasswordB = SpaceAccountProvisioner.GenerateRandomStrongPassword()
                        };
                        SpaceAccountProvisioner.SaveVault(vault);
                    }
                    pair.CheckVault(vault);
                    if (string.IsNullOrEmpty(vault.PasswordA) || string.IsNullOrEmpty(vault.PasswordB))
                        throw new InvalidOperationException("密钥库与所选空间不匹配，原记录已保留。");
                    passwords = new[] { vault.PasswordA, vault.PasswordB };
                    return passwords;
                });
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
                for (int i = 0; i < 2; i++) {
                    var id = i == 0 ? SpaceId.A : SpaceId.B;
                    string name = i == 0 ? nameA : nameB;
                    string sid = isEphemeral ? SpaceAccountProvisioner.CreateStandardSpaceAccount(name, passwords[i], "Ephemeral Lab " + id) : ownedSids[i];
                    var h = new AccountHandle { Name = name, Sid = sid };
                    acctHandles[id] = h;
                    using (var password = SpaceAccountProvisioner.ToSecureString(passwords[i])) {
                        h.OrigToken = StudioPsecGuardHost.AcquireOwnedSeedToken(name, password, sid);
                    }
                    h.ProfileHandle = StudioPsecGuardHost.LoadOwnedProfile(h.OrigToken, name, sid);
                    if (isEphemeral) h.ProfilePath = SpaceAccountProvisioner.ProfileDirectory(h.OrigToken);
                    h.CopyToken = StudioPsecGuardHost.DuplicateHardened(h.OrigToken, hostSid);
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
                    cfg.SpaceALanguage, cfg.SpaceAChildLang, cfg.SpaceATimezone, cfg.EnableDriveRootDefaultDeny);
                var specB = BuildSpaceSpec(SpaceId.B, acctHandles[SpaceId.B], hostSid, stagedExe, stageDir, workSub,
                    cfg.SpaceBLanguage, cfg.SpaceBChildLang, cfg.SpaceBTimezone, cfg.EnableDriveRootDefaultDeny);

                report("正在启动纯 C# 双入口内嵌代理与 PSEC 1.1 引擎...");
                bk = new RealDesktopPsecBackend(specA, specB, binDir, upHost, upPort, !liveForward);
                eng = new StudioEngine(bk, sessionMode);
                string cfgSummary;
                eng.ApplyUserConfig(cfg, out cfgSummary);
                string upErr;
                eng.ConfigureUpstreamMode(upHost, upPort, liveForward, false, out upErr);

                return new LiveSessionHost(sessionMode, info, stageDir, isEphemeral, isEphemeral, localUp, bk, eng, acctHandles);
            } catch (Exception startFailure) {
                try { if (eng != null) eng.Dispose(); } catch { }
                try { if (bk != null) bk.Dispose(); } catch { }
                try { if (localUp != null) localUp.Stop(); } catch { }
                var failures = new List<Exception>();
                CleanupAccounts(acctHandles, isEphemeral, failures);
                if (isEphemeral) CleanupStage(stageDir, failures);
                if (failures.Count != 0) {
                    failures.Insert(0, startFailure);
                    throw TemporaryAccountCleanup.Report("启动失败，清理未完成。", failures);
                }
                throw;
            }
        }

        static RealDesktopSpaceSpec BuildSpaceSpec(SpaceId id, AccountHandle h, string hostSid, string stagedExe, string stageDir,
            string workSub, string uiLang, string childLang, string tz, bool enableDriveRootDefaultDeny) {
            string home = SpaceAccountProvisioner.ProfileDirectory(h.OrigToken);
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
                EnableDriveRootDefaultDeny = enableDriveRootDefaultDeny,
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

        static bool ProfileGone(AccountHandle h) {
            using (var profile = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(
                @"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\" + h.Sid)) {
                if (profile != null) return false;
            }
            if (string.IsNullOrEmpty(h.ProfilePath)) return true; // Startup stopped before loading a profile.
            try { File.GetAttributes(h.ProfilePath); return false; }
            catch (FileNotFoundException) { return true; }
            catch (DirectoryNotFoundException) { return true; }
        }

        static void CleanupStage(string path, List<Exception> failures) {
            if (string.IsNullOrEmpty(path)) return;
            try { Directory.Delete(path, true); }
            catch (DirectoryNotFoundException) { }
            catch (Exception ex) { failures.Add(new IOException("临时程序副本清理失败。", ex)); }
        }

        static void CleanupAccounts(Dictionary<SpaceId, AccountHandle> map, bool deleteAccounts, List<Exception> failures) {
            foreach (var entry in map) {
                var h = entry.Value;
                try {
                    if (h.OrigToken != IntPtr.Zero && h.ProfileHandle != IntPtr.Zero)
                        StudioPsecGuardHost.UnloadProfileChecked(h.OrigToken, h.ProfileHandle);
                } catch (Exception ex) { failures.Add(new InvalidOperationException("空间 " + entry.Key + " 用户配置卸载失败。", ex)); }
                try { if (h.CopyToken != IntPtr.Zero) StudioPsecGuardHost.CloseToken(h.CopyToken); } catch { }
                try { if (h.OrigToken != IntPtr.Zero) StudioPsecGuardHost.CloseToken(h.OrigToken); } catch { }
                h.ProfileHandle = IntPtr.Zero; h.CopyToken = IntPtr.Zero; h.OrigToken = IntPtr.Zero;
            }
            if (deleteAccounts && map.Count > 0) {
                Thread.Sleep(250);
                var store = new WindowsPersistentAccountStore();
                foreach (var entry in map) {
                    var h = entry.Value;
                    TemporaryAccountCleanup.RemoveAndVerify(store, entry.Key.ToString(), h.Name, h.Sid, () => ProfileGone(h), failures);
                }
            }
        }

        public static string UninstallPersistentResources(StudioUserConfig cfg, bool removeWindowsAccounts) {
            if (!SpaceAccountProvisioner.IsCurrentProcessElevated()) {
                throw new UnauthorizedAccessException("卸载长期空间资源需要管理员权限 (UAC)。");
            }
            using (ClaimPersistentSession()) {
                return UninstallCore(cfg, removeWindowsAccounts);
            }
        }

        static string UninstallCore(StudioUserConfig cfg, bool removeWindowsAccounts) {
            if (!removeWindowsAccounts || cfg == null) throw new InvalidOperationException("需要明确要卸载的长期空间。");
            var pair = new PersistentAccountPair(new WindowsPersistentAccountStore(), cfg.SpaceAAccountName.Trim(), cfg.SpaceBAccountName.Trim());
            var vault = SpaceAccountProvisioner.LoadVault();
            pair.CheckVault(vault);
            var recovery = new ProjectAclRecovery(new RegistryAclReceipts(), path => new WindowsProjectAclTree(path));
            if (recovery.HasPending) {
                using (RegistryAclReceipts.Claim()) recovery.RestoreAll();
            }
            pair.Uninstall();
            SpaceAccountProvisioner.DeleteVault();
            var notes = new List<string> { "已核对空间归属并清理对应账户和密钥库" };

            string cacheRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "ClaudeStudioAppCache");
            if (Directory.Exists(cacheRoot)) {
                try { Directory.Delete(cacheRoot, true); notes.Add("已清理只读程序暂存缓存"); }
                catch (Exception ex) { notes.Add("缓存清理部分受阻: " + ex.Message); }
            }

            return string.Join("；", notes.ToArray());
        }

        public void Dispose() {
            if (disposed) return;
            disposed = true;
            try { engine.EmergencyKillSwitchAll(); } catch { }
            try { engine.Dispose(); } catch { }
            var failures = new List<Exception>();
            try { backend.Dispose(); } catch (Exception ex) { failures.Add(ex); }
            try { if (embeddedTestUpstream != null) embeddedTestUpstream.Stop(); } catch { }
            Thread.Sleep(300);
            CleanupAccounts(accounts, deleteAccountsOnDispose, failures);
            if (deleteStageOnDispose) CleanupStage(stagedAppDir, failures);
            if (persistentLease != null) persistentLease.Dispose();
            if (failures.Count != 0) throw TemporaryAccountCleanup.Report("以下清理项需要核对。", failures);
        }
    }
}
