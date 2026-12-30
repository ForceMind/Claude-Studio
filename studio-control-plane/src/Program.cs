using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace ClaudeStudio.ControlPlane {
    public static class Program {
        [STAThread]
        public static int Main(string[] args) {
            if (args != null && args.Length >= 2 && string.Equals(args[0], "--self-test", StringComparison.OrdinalIgnoreCase)) {
                bool packagedPreview = args.Length == 3 && args[2] == "--packaged-preview";
                return RunSelfTest(args[1], packagedPreview);
            }
            if (args != null && args.Length >= 2 && string.Equals(args[0], "--ephemeral-e2e-test", StringComparison.OrdinalIgnoreCase)) {
                return RunPureCSharpEphemeralE2E(args[1]);
            }
            if (args != null && args.Length >= 1 && (
                string.Equals(args[0], "--live-ephemeral", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(args[0], "--live-ephemeral-lab", StringComparison.OrdinalIgnoreCase))) {
                return RunInteractiveLiveMode(LiveSessionMode.EphemeralLab, "--live-ephemeral");
            }
            if (args != null && args.Length >= 1 && string.Equals(args[0], "--live-persistent", StringComparison.OrdinalIgnoreCase)) {
                return RunInteractiveLiveMode(LiveSessionMode.PersistentDaily, "--live-persistent");
            }
            if (args != null && args.Length >= 1 && string.Equals(args[0], "--uninstall-persistent", StringComparison.OrdinalIgnoreCase)) {
                return RunInteractiveUninstall();
            }

            // Default: double-clicking ClaudeStudioControlPlane.exe opens the clean WPF Console immediately!
            using (var engine = new StudioEngine()) {
                var saved = StudioConfigStore.Load();
                string cfgSummary;
                engine.ApplyUserConfig(saved, out cfgSummary);
                var app = new Application();
                var win = new MainWindow(engine);
                app.Run(win);
            }
            return 0;
        }

        static bool RelaunchElevated(string flag) {
            try {
                string selfExe = Process.GetCurrentProcess().MainModule.FileName;
                Process.Start(new ProcessStartInfo {
                    FileName = selfExe,
                    Arguments = flag,
                    UseShellExecute = true,
                    Verb = "runas"
                });
                return true;
            } catch (System.ComponentModel.Win32Exception ex) {
                if (ex.NativeErrorCode != 1223) {
                    MessageBox.Show("无法提升管理员权限：" + ex.Message, "Claude Studio 控制台", MessageBoxButton.OK, MessageBoxImage.Warning);
                }
                return false;
            }
        }

        static int RunInteractiveUninstall() {
            if (!SpaceAccountProvisioner.IsCurrentProcessElevated()) {
                RelaunchElevated("--uninstall-persistent");
                return 0;
            }
            try {
                var cfg = StudioConfigStore.Load();
                string summary = LiveSessionHost.UninstallPersistentResources(cfg, true);
                MessageBox.Show("长期双空间清理完成：\n" + summary, "Claude Studio 控制台", MessageBoxButton.OK, MessageBoxImage.Information);
                return 0;
            } catch (Exception ex) {
                MessageBox.Show("清理过程中出现错误：\n" + ex.Message, "Claude Studio 控制台", MessageBoxButton.OK, MessageBoxImage.Error);
                return 1;
            }
        }

        static int RunInteractiveLiveMode(LiveSessionMode mode, string selfFlag) {
            if (!SpaceAccountProvisioner.IsCurrentProcessElevated()) {
                RelaunchElevated(selfFlag);
                return 0;
            }

            var app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
            var cfg = StudioConfigStore.Load();
            LiveSessionHost host = null;
            Exception bootErr = null;

            // Clean dark-mode startup progress splash while pure-C# LiveSessionHost prepares accounts & app staging!
            var splash = new Window {
                Title = "Claude Studio 控制台 · 正在初始化",
                Width = 480, Height = 150,
                WindowStartupLocation = WindowStartupLocation.CenterScreen,
                ResizeMode = ResizeMode.NoResize,
                WindowStyle = WindowStyle.ToolWindow,
                Background = new SolidColorBrush((Color)ColorConverter.ConvertFromString("#0F172A")),
                Foreground = new SolidColorBrush((Color)ColorConverter.ConvertFromString("#F8FAFC")),
                FontFamily = new FontFamily("Segoe UI, Microsoft YaHei UI")
            };
            var statusText = new TextBlock {
                Text = "正在初始化双空间安全隔离引擎...",
                FontSize = 13.5, TextWrapping = TextWrapping.Wrap,
                VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center,
                Margin = new Thickness(20)
            };
            splash.Content = statusText;

            splash.ContentRendered += (s, e) => {
                new Thread(() => {
                    try {
                        host = LiveSessionHost.Start(mode, cfg, msg => {
                            splash.Dispatcher.BeginInvoke(new Action(() => statusText.Text = msg));
                        });
                    } catch (Exception ex) {
                        bootErr = ex;
                    } finally {
                        splash.Dispatcher.BeginInvoke(new Action(() => splash.Close()));
                    }
                }) { IsBackground = true }.Start();
            };

            splash.ShowDialog();

            if (bootErr != null || host == null) {
                MessageBox.Show("实机双空间引擎初始化失败：\n" + (bootErr != null ? bootErr.Message : "未知错误"),
                    "Claude Studio 控制台", MessageBoxButton.OK, MessageBoxImage.Error);
                app.Shutdown(1);
                return 1;
            }

            Exception cleanupFailure = null;
            try {
                app.ShutdownMode = ShutdownMode.OnMainWindowClose;
                var win = new MainWindow(host.Engine);
                app.Run(win);
            } finally {
                try { host.Dispose(); } catch (Exception ex) { cleanupFailure = ex; }
            }
            if (cleanupFailure == null) return 0;
            MessageBox.Show(cleanupFailure.Message, "项目权限恢复待处理", MessageBoxButton.OK, MessageBoxImage.Error);
            return 1;
        }

        // Automated E2E verification of the EXACT pure-C# LiveSessionHost(EphemeralLab) path used by the GUI!
        static int RunPureCSharpEphemeralE2E(string reportOutPath) {
            var checks = new Dictionary<string, bool>();
            var details = new Dictionary<string, object>();
            string errorMsg = null;
            string stageDirSeen = "";
            string[] observedContainerSids = new string[0];

            try {
                var cfg = new StudioUserConfig { LiveForwardUpstream = false, UpstreamPort = 0 };
                using (var host = LiveSessionHost.Start(LiveSessionMode.EphemeralLab, cfg)) {
                    stageDirSeen = host.StagedAppDir;
                    details["claudeVersion"] = host.ClaudeInfo.Version;
                    details["claudeSource"] = host.ClaudeInfo.SourceNote;

                    var snapA = host.Engine.StartSpace(SpaceId.A);
                    var snapB = host.Engine.StartSpace(SpaceId.B);
                    Thread.Sleep(3500);

                    int cbPidA; string cbMsgA;
                    bool cbOkA = host.Engine.DeliverOAuthCallback(SpaceId.A, "claude://standalone-e2e/cb?code=E2E_SECRET_123&state=E2E_ST_A", out cbPidA, out cbMsgA);
                    bool secretClean = true;
                    foreach (var log in host.Engine.GetAuditLog()) {
                        if (log.Message.IndexOf("E2E_SECRET_123", StringComparison.Ordinal) >= 0) secretClean = false;
                    }

                    // Render live WPF MainWindow attached directly to pure-C# LiveSessionHost engine!
                    var win = new MainWindow(host.Engine);
                    win.ShowActivated = false;
                    win.Left = -20000;
                    win.Show();
                    win.UpdateLayout();
                    win.RefreshTelemetryOnly();
                    bool wpfOk = (win.ActualWidth >= 900) && (win.ActualHeight >= 600);
                    win.ExitCleanly();

                    observedContainerSids = host.Backend.GetAllObservedContainerSids();
                    checks["pureCSharpLiveDualRealDesktopStarted"] =
                        (snapA.State == SpaceNetworkState.ProxyOnline) &&
                        (snapB.State == SpaceNetworkState.ProxyOnline) &&
                        (snapA.ContainerSid != snapB.ContainerSid) &&
                        (snapA.ProxyPort != snapB.ProxyPort);
                    checks["pureCSharpOAuthCallbackAndRedaction"] = cbOkA && (cbPidA > 0) && secretClean;
                    checks["pureCSharpLiveWpfWindowAndExit"] = wpfOk &&
                        host.Engine.IsSpaceStopped(SpaceId.A) && host.Engine.IsSpaceStopped(SpaceId.B);
                    details["spaceAHelperPid"] = cbPidA;
                    details["spaceAPort"] = snapA.ProxyPort;
                    details["spaceBPort"] = snapB.ProxyPort;
                }

                // After LiveSessionHost.Dispose(): verify 100% pure-C# rollback!
                int residualWfp = 0;
                foreach (string csid in observedContainerSids) residualWfp += StudioLabWfp.CountFiltersReferencingPackage(csid);
                bool labAGone = !SpaceAccountProvisioner.UserExists("ClaudeStudioLabA") && !Directory.Exists(@"C:\Users\ClaudeStudioLabA");
                bool labBGone = !SpaceAccountProvisioner.UserExists("ClaudeStudioLabB") && !Directory.Exists(@"C:\Users\ClaudeStudioLabB");
                bool stageGone = string.IsNullOrEmpty(stageDirSeen) || !Directory.Exists(stageDirSeen);
                checks["pureCSharpZeroResidualRollback"] = (residualWfp == 0) && labAGone && labBGone && stageGone;
                details["residualWfpFilters"] = residualWfp;
                details["labAGone"] = labAGone;
                details["labBGone"] = labBGone;
                details["stageGone"] = stageGone;
            } catch (Exception ex) {
                errorMsg = ex.ToString();
            }

            bool allOk = (errorMsg == null) && checks.Count >= 4;
            foreach (var kv in checks) if (!kv.Value) allOk = false;
            var rep = new Dictionary<string, object> {
                { "outcome", allOk ? "passed-phase10-pure-csharp-standalone-app" : "failed-phase10-pure-csharp-standalone-app" },
                { "utcFinished", DateTime.UtcNow.ToString("o") },
                { "error", errorMsg },
                { "checks", checks },
                { "details", details }
            };
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(reportOutPath)));
            File.WriteAllText(reportOutPath, new JavaScriptSerializer().Serialize(rep), new UTF8Encoding(false));
            return allOk ? 0 : 1;
        }

        static void RunCmd(string exe, string arguments) {
            var psi = new ProcessStartInfo {
                FileName = exe, Arguments = arguments, UseShellExecute = false,
                RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true
            };
            using (var p = Process.Start(psi)) {
                p.WaitForExit(10000);
                if (p.ExitCode != 0) throw new InvalidOperationException(exe + " " + arguments + " failed with " + p.ExitCode);
            }
        }

        static int RunSelfTest(string reportOutPath, bool packagedPreview) {
            string tempRoot = Path.Combine(Path.GetTempPath(), "ClaudeStudioPhase5SelfTest-" + Guid.NewGuid().ToString("N").Substring(0, 12));
            string repoDir = Path.Combine(tempRoot, "demo-repo");
            string aliasDir = Path.Combine(tempRoot, "demo-alias");
            string tplSrcDir = Path.Combine(tempRoot, "tpl-src");
            string tplDstDir = Path.Combine(tempRoot, "tpl-dst");
            TcpListener mockUpstream = null;

            var checks = new Dictionary<string, bool>();
            var details = new Dictionary<string, object>();
            string errorMsg = null;

            try {
                if (packagedPreview) {
                    var adapter = ClientAdapterProfile.DiscoverDefaultSyntheticTwin();
                    string bin = AppDomain.CurrentDomain.BaseDirectory;
                    checks["packagedSyntheticPreviewIsLocal"] = adapter.IsAvailable &&
                        string.Equals(adapter.DesktopExecutablePath, Path.Combine(bin, "ClaudeDesktopTwin.exe"), StringComparison.OrdinalIgnoreCase) &&
                        string.Equals(adapter.CliExecutablePath, Path.Combine(bin, "ClaudeCliTwin.exe"), StringComparison.OrdinalIgnoreCase);
                }
                Directory.CreateDirectory(repoDir);
                Directory.CreateDirectory(tplSrcDir);
                RunCmd("git.exe", "-C \"" + repoDir + "\" init -q");
                RunCmd("git.exe", "-C \"" + repoDir + "\" config user.name \"Synthetic Tester\"");
                RunCmd("git.exe", "-C \"" + repoDir + "\" config user.email \"lab@example.invalid\"");
                File.WriteAllText(Path.Combine(repoDir, "README.md"), "baseline\n", new UTF8Encoding(false));
                RunCmd("git.exe", "-C \"" + repoDir + "\" add README.md");
                RunCmd("git.exe", "-C \"" + repoDir + "\" commit -q -m \"init\"");
                File.WriteAllText(Path.Combine(repoDir, "README.md"), "baseline\nupdated in Space A\n", new UTF8Encoding(false));
                RunCmd("cmd.exe", "/c mklink /J \"" + aliasDir + "\" \"" + repoDir + "\"");

                using (var engine = new StudioEngine()) {
                    // 1. Reserved port 10810 hard guard
                    string err10810;
                    bool blocked10810 = !engine.ConfigureUpstream("127.0.0.1", 10810, false, out err10810);
                    checks["reservedPort10810Protected"] = blocked10810;

                    // 2. Cold-start Fail-Closed when upstream is offline
                    mockUpstream = new TcpListener(IPAddress.Loopback, 0);
                    mockUpstream.Start();
                    int upPort = ((IPEndPoint)mockUpstream.LocalEndpoint).Port;
                    mockUpstream.Stop();
                    string errUp;
                    engine.ConfigureUpstream("127.0.0.1", upPort, false, out errUp);
                    var coldA = engine.StartSpace(SpaceId.A);
                    checks["failClosedColdStartWhenUpstreamOffline"] = (coldA.State == SpaceNetworkState.ColdBlocked) && coldA.StaticBlockActive && !coldA.DynamicExceptionOpen;

                    // 3. Bring synthetic upstream online -> Reconnect A & Start B -> Soft Disconnect A only -> B stays online
                    mockUpstream = new TcpListener(IPAddress.Loopback, upPort);
                    mockUpstream.Start();
                    var onA = engine.ReconnectSpaceNetwork(SpaceId.A);
                    var onB = engine.StartSpace(SpaceId.B);
                    var cutA = engine.DisconnectSpaceNetworkOnly(SpaceId.A);
                    var stillB = engine.GetSnapshot(SpaceId.B);
                    checks["dualOnlineAndSoftDisconnectIsolation"] =
                        (onA.State == SpaceNetworkState.ProxyOnline) &&
                        (onB.State == SpaceNetworkState.ProxyOnline) &&
                        (onA.ProxyPort != onB.ProxyPort) &&
                        (onA.ContainerSid != onB.ContainerSid) &&
                        (cutA.State == SpaceNetworkState.FaultCutoff) && cutA.StaticBlockActive && !cutA.DynamicExceptionOpen &&
                        (stillB.State == SpaceNetworkState.ProxyOnline) && stillB.DynamicExceptionOpen;

                    // 4. Single-Writer Project Lease + Windows Junction Alias Rejection + Controlled Handoff
                    var grantA = engine.Leases.RequestMount(SpaceId.A, repoDir, ProjectAccessMode.ReadWrite);
                    var roB = engine.Leases.RequestMount(SpaceId.B, repoDir, ProjectAccessMode.ReadOnly);
                    var conflictDirect = engine.Leases.RequestMount(SpaceId.B, repoDir, ProjectAccessMode.ReadWrite);
                    var conflictCaseSlash = engine.Leases.RequestMount(SpaceId.B, repoDir.ToUpperInvariant() + @"\", ProjectAccessMode.ReadWrite);
                    var rejectJunctionMount = engine.Leases.RequestMount(SpaceId.B, aliasDir, ProjectAccessMode.ReadWrite);
                    var rejectJunctionHandoff = engine.Leases.ControlledHandoffWriter(aliasDir, SpaceId.B, engine.IsSpaceStopped);
                    var handoffWhileARunning = engine.Leases.ControlledHandoffWriter(repoDir, SpaceId.B, engine.IsSpaceStopped);
                    engine.StopSpaceAndRollback(SpaceId.A);
                    var handoffAfterAStopped = engine.Leases.ControlledHandoffWriter(repoDir, SpaceId.B, engine.IsSpaceStopped);
                    checks["singleWriterJunctionAndControlledHandoff"] =
                        grantA.Ok && roB.Ok &&
                        (!conflictDirect.Ok && conflictDirect.Code == "WRITE_CONFLICT") &&
                        (!conflictCaseSlash.Ok && conflictCaseSlash.Code == "WRITE_CONFLICT") &&
                        (!rejectJunctionMount.Ok && rejectJunctionMount.Code == "INVALID_PATH") &&
                        (!rejectJunctionHandoff.Ok && rejectJunctionHandoff.Code == "INVALID_PATH") &&
                        (!handoffWhileARunning.Ok && handoffWhileARunning.Code == "WRITER_STILL_RUNNING") &&
                        handoffAfterAStopped.Ok && (handoffAfterAStopped.Holder == SpaceId.B);

                    // 5. Static Template Opt-In & Identity Artifact Hard-Block
                    string safeTpl = Path.Combine(tplSrcDir, "CLAUDE.md");
                    string credTpl = Path.Combine(tplSrcDir, ".credentials.json");
                    File.WriteAllText(safeTpl, "# Shared coding style\n", new UTF8Encoding(false));
                    File.WriteAllText(credTpl, "{\"token\":\"synthetic\"}\n", new UTF8Encoding(false));
                    var defaultOff = ProjectLeaseManager.SyncReadOnlyStaticTemplate(safeTpl, tplDstDir, false);
                    var blockedCred = ProjectLeaseManager.SyncReadOnlyStaticTemplate(credTpl, tplDstDir, true);
                    var allowedSafe = ProjectLeaseManager.SyncReadOnlyStaticTemplate(safeTpl, tplDstDir, true);
                    string syncedFile = Path.Combine(tplDstDir, "CLAUDE.md");
                    bool syncedReadOnly = File.Exists(syncedFile) && ((File.GetAttributes(syncedFile) & FileAttributes.ReadOnly) != 0);
                    checks["staticTemplateOptInAndIdentityBlocked"] =
                        (!defaultOff.Ok && defaultOff.Code == "OPT_IN_REQUIRED") &&
                        (!blockedCred.Ok && blockedCred.Code == "FORBIDDEN_IDENTITY_ARTIFACT") &&
                        allowedSafe.Ok && syncedReadOnly;

                    // 6. Sanitized Plain-Text HANDOFF.md Generation
                    string brief = HandoffGenerator.BuildSanitizedBrief(repoDir, SpaceId.A, SpaceId.B, "Completed Phase 5 engine", "Verify UI");
                    checks["sanitizedHandoffBriefGenerated"] =
                        brief.Contains("NOT migrated") &&
                        brief.Contains("Space A` -> `Space B") &&
                        brief.Contains("README.md") &&
                        brief.Contains("Completed Phase 5 engine");

                    // 7. OAuth Callback Router Validation & Secret Redaction + Config Persistence Round-Trip
                    int cbPid; string cbMsg;
                    bool rejScheme = !engine.DeliverOAuthCallback(SpaceId.B, "https://evil.example/cb?code=1", out cbPid, out cbMsg);
                    bool rejQuote = !engine.DeliverOAuthCallback(SpaceId.B, "claude://auth?code=a\"b", out cbPid, out cbMsg);
                    bool rejStoppedA = !engine.DeliverOAuthCallback(SpaceId.A, "claude://auth/callback?code=SECRET_A_999&state=STATE_A", out cbPid, out cbMsg);
                    string validUrl = "claude://auth/callback?code=SECRET_B_777&state=STATE_B";
                    string normalized;
                    bool validSyntax = OAuthCallbackRouter.ValidateAndSanitizeCallbackUrl(validUrl, out normalized, out cbMsg);
                    string sanitized = OAuthCallbackRouter.BuildRedactedPreview(normalized);
                    bool rejectUnbound = !engine.DeliverOAuthCallback(SpaceId.B, validUrl, out cbPid, out cbMsg) && cbPid == 0;
                    bool auditSecretLeaked = false;
                    foreach (var logItem in engine.GetAuditLog()) {
                        if (logItem.Message.IndexOf("SECRET_B_777", StringComparison.Ordinal) >= 0 ||
                            logItem.Message.IndexOf("STATE_B", StringComparison.Ordinal) >= 0) {
                            auditSecretLeaked = true;
                        }
                    }
                    checks["oauthCallbackValidationAndSecretRedaction"] = rejScheme && rejQuote && rejStoppedA && validSyntax &&
                        rejectUnbound && !sanitized.Contains("SECRET_B_777") && !sanitized.Contains("STATE_B") && !auditSecretLeaked;

                    string cfgTempPath = Path.Combine(tempRoot, "studio-config.json");
                    string cfgErr;
                    var badCfg10810 = new StudioUserConfig { UpstreamHost = "127.0.0.1", UpstreamPort = 10810 };
                    bool blockedSave10810 = !StudioConfigStore.Save(badCfg10810, out cfgErr, cfgTempPath);
                    var exportedCfg = engine.ExportUserConfig(false);
                    bool savedOk = StudioConfigStore.Save(exportedCfg, out cfgErr, cfgTempPath);
                    var loadedCfg = StudioConfigStore.Load(cfgTempPath);
                    // Verify privacy & default-deny switches default cleanly and round-trip when opted in.
                    bool defaultOffDeny = !engine.EnableDriveRootDefaultDeny && !exportedCfg.EnableDriveRootDefaultDeny && !loadedCfg.EnableDriveRootDefaultDeny;
                    bool defaultProxyPrivacy = engine.BlockThirdPartyTelemetry && exportedCfg.BlockThirdPartyTelemetry && loadedCfg.BlockThirdPartyTelemetry &&
                        !engine.EnableStrictDomainAllowlist && !exportedCfg.EnableStrictDomainAllowlist && !loadedCfg.EnableStrictDomainAllowlist &&
                        loadedCfg.StrictDomainAllowlistCsv == StudioUserConfig.DefaultStrictDomainAllowlistCsv;
                    string badTok;
                    bool badCsvUrl = StudioConfigStore.ParseDomainAllowlistCsv("https://evil.example/path", out badTok) == null && badTok != null;
                    bool badCsvCred = StudioConfigStore.ParseDomainAllowlistCsv("user@host.example", out badTok) == null && badTok != null;
                    bool badCsvWild = StudioConfigStore.ParseDomainAllowlistCsv("*.anthropic.com", out badTok) == null && badTok != null;
                    engine.EnableDriveRootDefaultDeny = true;
                    engine.BlockThirdPartyTelemetry = false;
                    engine.StrictDomainAllowlistCsv = "claude.ai, canary-private-corp.invalid";
                    engine.EnableStrictDomainAllowlist = true;
                    var optedCfg = engine.ExportUserConfig(false);
                    string optPath = Path.Combine(tempRoot, "studio-config-opt.json");
                    bool optSaved = StudioConfigStore.Save(optedCfg, out cfgErr, optPath);
                    var optLoaded = StudioConfigStore.Load(optPath);
                    bool optRoundTrip = optSaved && optLoaded.EnableDriveRootDefaultDeny &&
                        !optLoaded.BlockThirdPartyTelemetry && optLoaded.EnableStrictDomainAllowlist &&
                        optLoaded.StrictDomainAllowlistCsv == "claude.ai,canary-private-corp.invalid";
                    string optDiag = engine.BuildSanitizedDiagnosticJson();
                    bool diagNoCustomDomainLeak = optDiag.Contains("\"strictDomainAllowlistEnabled\":true") &&
                        optDiag.Contains("\"strictDomainAllowlistCount\":2") &&
                        optDiag.IndexOf("canary-private-corp.invalid", StringComparison.OrdinalIgnoreCase) < 0;
                    engine.EnableDriveRootDefaultDeny = false;
                    engine.BlockThirdPartyTelemetry = true;
                    engine.EnableStrictDomainAllowlist = false;
                    engine.StrictDomainAllowlistCsv = StudioUserConfig.DefaultStrictDomainAllowlistCsv;
                    checks["sanitizedConfigPersistenceRoundTrip"] = blockedSave10810 && savedOk && defaultOffDeny &&
                        defaultProxyPrivacy && badCsvUrl && badCsvCred && badCsvWild && optRoundTrip && diagNoCustomDomainLeak &&
                        (loadedCfg.UpstreamPort == upPort) && (loadedCfg.Projects.Count == 1) && !loadedCfg.StaticTemplateSyncOptIn;

                    // 8. Phase 10 Pure-C# Official Locator & DPAPI Vault Round-Trip & Account Name Validation
                    var located = OfficialClaudeLocator.Discover(null);
                    string vaultPath = Path.Combine(tempRoot, "test-vault.dat");
                    SpaceAccountProvisioner.SaveVault(new SpaceVaultPayload {
                        AccountA = "ClaudeSpaceA", PasswordA = "SynthPassA!1", AccountB = "ClaudeSpaceB", PasswordB = "SynthPassB!2"
                    }, vaultPath);
                    byte[] rawVaultBytes = File.ReadAllBytes(vaultPath);
                    string rawVaultAscii = Encoding.UTF8.GetString(rawVaultBytes);
                    var loadedVault = SpaceAccountProvisioner.LoadVault(vaultPath);
                    string acctErr;
                    bool badHostAcct = !SpaceAccountProvisioner.ValidateSafeAccountName(Environment.UserName, out acctErr);
                    bool badAdminAcct = !SpaceAccountProvisioner.ValidateSafeAccountName("Administrator", out acctErr);
                    bool goodSpaceAcct = SpaceAccountProvisioner.ValidateSafeAccountName("ClaudeSpaceA", out acctErr);
                    checks["pureCSharpLocatorAndDpapiVault"] =
                        located.Found &&
                        (rawVaultAscii.IndexOf("SynthPassA!1", StringComparison.Ordinal) < 0) &&
                        (loadedVault != null && loadedVault.PasswordA == "SynthPassA!1" && loadedVault.PasswordB == "SynthPassB!2") &&
                        badHostAcct && badAdminAcct && goodSpaceAcct;

                    // 9. Live WPF MainWindow Construction, Measure/Arrange Render Smoke & Tray/Hotkey/Timer Lifecycle
                    var win = new MainWindow(engine);
                    win.ShowActivated = false;
                    win.Left = -20000;
                    win.Show();
                    win.UpdateLayout();
                    win.RefreshTelemetryOnly();
                    bool wpfRendered = (win.ActualWidth >= 900) && (win.ActualHeight >= 600);
                    win.ExitCleanly();
                    checks["wpfWindowAndTrayLifecycleClean"] = wpfRendered;

                    // 10. Emergency Kill-Switch & Host Continuity & Sanitized Diagnostic Export (zero host username PII)
                    engine.StartSpace(SpaceId.A);
                    engine.StartSpace(SpaceId.B);
                    engine.EmergencyKillSwitchAll();
                    var postA = engine.GetSnapshot(SpaceId.A);
                    var postB = engine.GetSnapshot(SpaceId.B);
                    string diagJson = engine.BuildSanitizedDiagnosticJson();
                    bool zeroPii = string.IsNullOrEmpty(Environment.UserName) ||
                        diagJson.IndexOf(Environment.UserName, StringComparison.OrdinalIgnoreCase) < 0;
                    checks["killSwitchRollbackAndSanitizedDiagnostics"] =
                        (postA.State == SpaceNetworkState.Stopped) && !postA.StaticBlockActive && !postA.DynamicExceptionOpen &&
                        (postB.State == SpaceNetworkState.Stopped) && !postB.StaticBlockActive && !postB.DynamicExceptionOpen &&
                        engine.HostContinuous && zeroPii &&
                        diagJson.IndexOf("windowsNativeTimezone", StringComparison.OrdinalIgnoreCase) >= 0 &&
                        diagJson.Contains("zh-CN,zh;q=0.9") && diagJson.Contains("en-US,en;q=0.9");

                    details["upstreamPort"] = upPort;
                    details["hostNativeTimezone"] = NativeTimezoneHelper.ReadWin32NativeTimezone();
                    details["detectedClaudeVersion"] = located.Version;
                    details["diagnosticJsonBytes"] = diagJson.Length;
                }
            } catch (Exception ex) {
                errorMsg = ex.ToString();
            } finally {
                if (mockUpstream != null) { try { mockUpstream.Stop(); } catch { } }
                if (Directory.Exists(aliasDir)) { try { RunCmd("cmd.exe", "/c rmdir \"" + aliasDir + "\""); } catch { } }
                if (Directory.Exists(tempRoot)) {
                    try {
                        foreach (string f in Directory.GetFiles(tempRoot, "*", SearchOption.AllDirectories)) {
                            File.SetAttributes(f, FileAttributes.Normal);
                        }
                        Directory.Delete(tempRoot, true);
                    } catch { }
                }
            }

            checks["selfTestTempCleanup"] = !Directory.Exists(tempRoot);
            bool allOk = (errorMsg == null);
            foreach (var kv in checks) if (!kv.Value) allOk = false;

            var report = new Dictionary<string, object> {
                { "outcome", allOk ? "passed-phase5-control-plane-selftest" : "failed-phase5-control-plane-selftest" },
                { "utcFinished", DateTime.UtcNow.ToString("o") },
                { "error", errorMsg },
                { "checks", checks },
                { "details", details }
            };
            var ser = new JavaScriptSerializer();
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(reportOutPath)));
            File.WriteAllText(reportOutPath, ser.Serialize(report), new UTF8Encoding(false));
            return allOk ? 0 : 1;
        }
    }
}
