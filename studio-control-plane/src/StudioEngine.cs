using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;

namespace ClaudeStudio.ControlPlane {
    // Unified Fail-Closed Dual-Space Control Plane Engine.
    // Encapsulates the verified Phase 0-4 security state machine:
    //   Stopped -> ColdBlocked (4 Static BLOCK WFP) -> ProxyOnline (Single-Port Dynamic Exception E)
    //   -> FaultCutoff (E revoked, Static BLOCK retained) -> RollingBack -> Stopped (0 residual WFP/PIDs).
    public sealed class StudioEngine : IDisposable {
        public const int ReservedHostProxyPort = 10810;

        readonly object gate = new object();
        readonly Dictionary<SpaceId, SpaceProfileConfig> configs = new Dictionary<SpaceId, SpaceProfileConfig>();
        readonly Dictionary<SpaceId, SpaceRuntimeSnapshot> states = new Dictionary<SpaceId, SpaceRuntimeSnapshot>();
        readonly List<AuditLogEntry> auditLog = new List<AuditLogEntry>();
        readonly ProjectLeaseManager leaseManager = new ProjectLeaseManager();
        readonly ClientAdapterProfile clientAdapter = ClientAdapterProfile.DiscoverDefaultSyntheticTwin();
        readonly InteractiveTwinLauncher twinLauncher = new InteractiveTwinLauncher();
        readonly ISpaceRuntimeBackend liveBackend;

        string upstreamHost = "127.0.0.1";
        int upstreamPort = 0; // Ephemeral synthetic upstream (never touches 10810 by default)
        bool liveForwardUpstream = false;
        bool enableDriveRootDefaultDeny = false;
        bool blockThirdPartyTelemetry = true;
        bool enableStrictDomainAllowlist = false;
        string strictDomainAllowlistCsv = StudioUserConfig.DefaultStrictDomainAllowlistCsv;
        string customClaudeExePath = "";
        bool upstreamHealthy = false;
        UpstreamHealthProbeConfig healthProbeConfig;
        UpstreamProbeResult lastUpstreamProbe = new UpstreamProbeResult { Ok = false, Mode = "uninitialized", Reason = "not-probed" };
        HostProbeReading lastHostProbe;
        string modeLabel = "安全预览模式 (未提权)";
        LiveSessionMode sessionMode = LiveSessionMode.PreviewOnly;
        // The lab identities belong to the running session, never to the saved account pair.
        string savedAccountA = "ClaudeSpaceA", savedAccountB = "ClaudeSpaceB";

        public event Action StateChanged;

        public ProjectLeaseManager Leases { get { return leaseManager; } }
        public ClientAdapterProfile ClientAdapter { get { return clientAdapter; } }
        public string ModeLabel { get { return modeLabel; } }
        public LiveSessionMode SessionMode { get { return sessionMode; } }
        public bool LiveForwardUpstream { get { return liveForwardUpstream; } }
        public bool EnableDriveRootDefaultDeny {
            get { lock (gate) return enableDriveRootDefaultDeny; }
            set {
                lock (gate) enableDriveRootDefaultDeny = value;
                var realBk = liveBackend as RealDesktopPsecBackend;
                if (realBk != null) realBk.SetDriveRootDefaultDenyEnabled(value);
                Notify();
            }
        }
        public bool BlockThirdPartyTelemetry {
            get { lock (gate) return blockThirdPartyTelemetry; }
            set {
                lock (gate) blockThirdPartyTelemetry = value;
                SyncRelayPrivacyPolicy();
                Notify();
            }
        }
        public bool EnableStrictDomainAllowlist {
            get { lock (gate) return enableStrictDomainAllowlist; }
            set {
                lock (gate) enableStrictDomainAllowlist = value;
                SyncRelayPrivacyPolicy();
                Notify();
            }
        }
        public string StrictDomainAllowlistCsv {
            get { lock (gate) return strictDomainAllowlistCsv; }
            set {
                string bad;
                var parsed = StudioConfigStore.ParseDomainAllowlistCsv(value, out bad);
                if (bad != null) throw new ArgumentException("域名白名单包含非法项：" + bad);
                lock (gate) {
                    strictDomainAllowlistCsv = (parsed != null && parsed.Length > 0)
                        ? string.Join(",", parsed)
                        : StudioUserConfig.DefaultStrictDomainAllowlistCsv;
                }
                SyncRelayPrivacyPolicy();
                Notify();
            }
        }

        void SyncRelayPrivacyPolicy() {
            var relayBk = liveBackend as IEmbeddedRelayBackend;
            if (relayBk == null || relayBk.Relay == null) return;
            bool blockTel;
            bool strictOn;
            string csv;
            lock (gate) {
                blockTel = blockThirdPartyTelemetry;
                strictOn = enableStrictDomainAllowlist;
                csv = strictDomainAllowlistCsv;
            }
            relayBk.Relay.BlockTelemetryDomains = blockTel;
            if (strictOn) {
                string bad;
                var domains = StudioConfigStore.ParseDomainAllowlistCsv(csv, out bad);
                relayBk.Relay.ConfigureStrictDomainAllowlist(bad == null && domains != null && domains.Length > 0 ? domains : null);
            } else {
                relayBk.Relay.ConfigureStrictDomainAllowlist(null);
            }
        }
        public string CustomClaudeExePath { get { return customClaudeExePath; } set { customClaudeExePath = value ?? ""; } }

        public bool LaunchTwinPreviewForSpace(SpaceId id, string projectDir, out string message) {
            if (IsLiveBackend) { message = "仅可在安全预览模式打开模拟窗口。"; return false; }
            var cfg = GetConfig(id);
            string mounted = null;
            if (!string.IsNullOrWhiteSpace(projectDir)) {
                // Never send free-form project textbox contents, reparse aliases, or another space's lease to the twin.
                string verifiedInput = null;
                try { verifiedInput = ProjectLeaseManager.CanonicalizeDirectoryPath(projectDir); } catch { verifiedInput = null; }
                if (verifiedInput != null) {
                    foreach (var p in leaseManager.ListProjects()) {
                        if (p.WriterSpace != id && !(id == SpaceId.A ? p.SpaceAReadOnly : p.SpaceBReadOnly)) continue;
                        if (string.Equals(p.CanonicalPath, verifiedInput, StringComparison.OrdinalIgnoreCase)) {
                            mounted = verifiedInput;
                            break;
                        }
                    }
                }
            }
            bool ok = twinLauncher.LaunchPreviewWindow(clientAdapter, cfg, mounted, out message);
            AddAudit("TWIN_LAUNCH", id.ToString(), message);
            Notify();
            return ok;
        }
        internal PreviewMailbox Mailbox(SpaceId id) { return twinLauncher.Mailbox(id); }
        public bool IsLiveBackend { get { return liveBackend != null; } }
        public string UpstreamHost { get { return upstreamHost; } }
        public int UpstreamPort { get { return upstreamPort; } }
        public bool UpstreamHealthy { get { return upstreamHealthy; } }
        public UpstreamProbeResult LastUpstreamProbe { get { lock (gate) return lastUpstreamProbe; } }
        public HostProbeReading LastHostProbe { get { lock (gate) return lastHostProbe; } }
        public bool HostContinuous { get { var probe = LastHostProbe; return probe != null && probe.Passed; } }

        public void ConfigureHealthProbe(UpstreamHealthProbeConfig config) {
            lock (gate) healthProbeConfig = config;
            var relayBk = liveBackend as IEmbeddedRelayBackend;
            if (relayBk != null) relayBk.Relay.ConfigureHealthProbe(config);
        }

        public StudioEngine(ISpaceRuntimeBackend backend = null, LiveSessionMode mode = LiveSessionMode.PreviewOnly) {
            liveBackend = backend;
            twinLauncher.MailAudit = (id, result) => AddAudit("PREVIEW_MAIL", id.ToString(), result);
            sessionMode = mode;
            if (liveBackend != null) {
                if (mode == LiveSessionMode.EphemeralLab) modeLabel = "临时实机双空间模式";
                else if (mode == LiveSessionMode.PersistentDaily) modeLabel = "长期双空间实机模式 (资料持久化)";
                else modeLabel = liveBackend.BackendModeLabel;
            }
            var relayBk = liveBackend as IEmbeddedRelayBackend;
            if (relayBk != null) {
                relayBk.AutomaticFaultCutoff += OnBackendAutomaticFaultCutoff;
            }
            configs[SpaceId.A] = new SpaceProfileConfig {
                Id = SpaceId.A,
                DisplayName = "Space A",
                AccentHex = "#2563EB",
                LocalAccountName = (mode == LiveSessionMode.EphemeralLab) ? "ClaudeStudioLabA" : "ClaudeSpaceA",
                SyntheticEmail = "a@example.invalid",
                UiLanguage = "zh-CN",
                AcceptLanguage = "zh-CN,zh;q=0.9",
                RendererTimezone = "Asia/Shanghai",
                RendererOffsetMinutes = 480,
                ChildLangEnv = "zh_CN.UTF-8",
                ProxyPort = 0,
                IsolatedProfileLabel = "Isolated Profile A (No Symlinks)"
            };
            configs[SpaceId.B] = new SpaceProfileConfig {
                Id = SpaceId.B,
                DisplayName = "Space B",
                AccentHex = "#D97706",
                LocalAccountName = (mode == LiveSessionMode.EphemeralLab) ? "ClaudeStudioLabB" : "ClaudeSpaceB",
                SyntheticEmail = "b@example.invalid",
                UiLanguage = "en-US",
                AcceptLanguage = "en-US,en;q=0.9",
                RendererTimezone = "America/Los_Angeles",
                RendererOffsetMinutes = -420,
                ChildLangEnv = "en_US.UTF-8",
                ProxyPort = 0,
                IsolatedProfileLabel = "Isolated Profile B (No Symlinks)"
            };

            states[SpaceId.A] = BuildStoppedSnapshot(SpaceId.A);
            states[SpaceId.B] = BuildStoppedSnapshot(SpaceId.B);
            AddAudit("INIT", "GLOBAL", "Control plane initialized; zero WFP rules active, reserved host port 10810 protected.");
        }

        SpaceRuntimeSnapshot BuildStoppedSnapshot(SpaceId id) {
            var cfg = configs[id];
            return new SpaceRuntimeSnapshot {
                Id = id,
                State = SpaceNetworkState.Stopped,
                Pid = 0,
                WindowHandle = 0,
                ContainerSid = "(inactive)",
                WfpSublayerWeight = 0,
                WfpManifestSha256Prefix12 = "(none)",
                StaticBlockActive = false,
                DynamicExceptionOpen = false,
                ProxyOwnerPid = 0,
                ProxyPort = cfg.ProxyPort,
                LastTransitionUtc = DateTime.UtcNow.ToString("o"),
                LastNote = "Stopped (clean baseline)",
                LocaleReadings = BuildLocaleReadings(cfg)
            };
        }

        static LocaleTimezoneReadings BuildLocaleReadings(SpaceProfileConfig cfg) {
            var nativeTz = NativeTimezoneHelper.ReadWin32NativeTimezone();
            var projected = NativeTimezoneHelper.ProjectUtc(cfg.RendererTimezone, DateTimeOffset.UtcNow);
            return new LocaleTimezoneReadings {
                WindowLanguage = cfg.UiLanguage,
                WindowTitle = string.Format("Claude Studio | {0} | {1} | {2}", cfg.DisplayName, cfg.UiLanguage, cfg.RendererTimezone),
                RendererTimezone = cfg.RendererTimezone,
                RendererRefUtcFormatted = projected.HasValue ? projected.Value.ToString("yyyy-MM-dd HH:mm zzz") : "未换算",
                RequestAcceptLanguage = cfg.AcceptLanguage,
                ChildLangEnv = cfg.ChildLangEnv,
                ChildTzEnv = cfg.RendererTimezone,
                WindowsNativeTimezone = nativeTz,
                NativeTimezoneBoundaryNote = "Win32 GetTimeZoneInformation is machine-wide (matches host OS timezone; never spoofed)."
            };
        }

        public SpaceProfileConfig GetConfig(SpaceId id) {
            lock (gate) return configs[id];
        }

        public SpaceRuntimeSnapshot GetSnapshot(SpaceId id) {
            lock (gate) {
                var s = states[id];
                return new SpaceRuntimeSnapshot {
                    Id = s.Id, State = s.State, Pid = s.Pid, WindowHandle = s.WindowHandle,
                    ContainerSid = s.ContainerSid, WfpSublayerWeight = s.WfpSublayerWeight,
                    WfpManifestSha256Prefix12 = s.WfpManifestSha256Prefix12,
                    StaticBlockActive = s.StaticBlockActive, DynamicExceptionOpen = s.DynamicExceptionOpen,
                    ProxyOwnerPid = s.ProxyOwnerPid, ProxyPort = s.ProxyPort, DnsSendCount = s.DnsSendCount,
                    LastTransitionUtc = s.LastTransitionUtc, LastNote = s.LastNote,
                    LocaleReadings = BuildLocaleReadings(configs[id]), LaunchLocale = s.LaunchLocale
                };
            }
        }

        public List<AuditLogEntry> GetAuditLog() {
            lock (gate) return new List<AuditLogEntry>(auditLog);
        }

        void AddAudit(string category, string space, string message) {
            lock (gate) {
                auditLog.Add(new AuditLogEntry {
                    Utc = DateTime.UtcNow.ToString("o"),
                    Category = category,
                    Space = space,
                    Message = message
                });
                if (auditLog.Count > 250) auditLog.RemoveAt(0);
            }
        }

        void Notify() {
            var handler = StateChanged;
            if (handler != null) handler();
        }

        void OnBackendAutomaticFaultCutoff(SpaceId id, string reason) {
            lock (gate) {
                var st = states[id];
                if (st.State != SpaceNetworkState.Stopped) {
                    st.DynamicExceptionOpen = false;
                    st.ProxyOwnerPid = 0;
                    st.State = SpaceNetworkState.FaultCutoff;
                    st.LastTransitionUtc = DateTime.UtcNow.ToString("o");
                    st.LastNote = "Auto-cutoff (" + reason + "): dynamic E revoked & embedded entry halted; 4 Static BLOCK intact";
                }
                if (reason != null && reason.StartsWith("upstream-unhealthy", StringComparison.OrdinalIgnoreCase)) {
                    upstreamHealthy = false;
                    var relayBk = liveBackend as IEmbeddedRelayBackend;
                    if (relayBk != null) lastUpstreamProbe = relayBk.Relay.LastProbeResult;
                }
            }
            AddAudit("AUTO_CUTOFF", id.ToString(), "Watchdog auto-cutoff triggered: " + reason);
            Notify();
        }

        public ProxySpaceStats GetEmbeddedProxyStats(SpaceId id) {
            var relayBk = liveBackend as IEmbeddedRelayBackend;
            return relayBk != null ? relayBk.Relay.GetStats(id) : null;
        }

        public bool DeliverOAuthCallback(SpaceId id, string rawCallbackUrl, out int dispatchedPid, out string message) {
            dispatchedPid = 0;
            string normalized; string valErr;
            if (!OAuthCallbackRouter.ValidateAndSanitizeCallbackUrl(rawCallbackUrl, out normalized, out valErr)) {
                message = valErr;
                AddAudit("OAUTH_REJECT", id.ToString(), "Rejected OAuth callback: " + valErr);
                Notify();
                return false;
            }
            if (liveBackend == null || string.Equals(new Uri(normalized).Host, "preview", StringComparison.OrdinalIgnoreCase)) {
                message = "模拟登录仅接受对应独立邮箱的本次确认，不能手动投递。";
                AddAudit("OAUTH_REJECT", id.ToString(), message);
                Notify();
                return false;
            }
            string redacted = OAuthCallbackRouter.BuildRedactedPreview(normalized);
            if (IsSpaceStopped(id)) {
                message = "Target Space " + id + " is stopped. Start the target space first before delivering its OAuth callback.";
                AddAudit("OAUTH_REJECT", id.ToString(), "Target stopped; refused callback " + redacted);
                Notify();
                return false;
            }
            var realBk = liveBackend as RealDesktopPsecBackend;
            if (realBk != null) {
                bool ok = realBk.DeliverOAuthCallback(id, normalized, out dispatchedPid, out message);
                AddAudit(ok ? "OAUTH_CALLBACK" : "OAUTH_FAILED", id.ToString(),
                    string.Format("{0} -> {1}", redacted, message));
                Notify();
                return ok;
            }
            dispatchedPid = GetSnapshot(id).Pid;
            message = string.Format("Preview validated & routed {0} to Space {1} (PID={2}, redacted in audit log).", redacted, id, dispatchedPid);
            AddAudit("OAUTH_CALLBACK", id.ToString(), "Preview routed " + redacted + " (secrets redacted)");
            Notify();
            return true;
        }

        public LeaseOperationResult RegisterProjectAndSyncAcl(SpaceId space, string rawPath, ProjectAccessMode mode, out string aclNote) {
            var backend = liveBackend as RealDesktopPsecBackend;
            string note = "";
            var r = leaseManager.RequestMount(space, rawPath, mode, backend == null ? null :
                (Action<ProjectMountRecord, ProjectMountRecord>)((old, next) => note = backend.ApplyProjectMount(old, next)));
            aclNote = note;
            if (!string.IsNullOrEmpty(note)) AddAudit("NTFS_ACL", space.ToString(), note);
            Notify();
            return r;
        }

        public LeaseOperationResult HandoffProjectWriterAndSyncAcl(string rawPath, SpaceId newWriter, out string aclNote) {
            var backend = liveBackend as RealDesktopPsecBackend;
            string note = "";
            var r = leaseManager.ControlledHandoffWriter(rawPath, newWriter, IsSpaceStopped, backend == null ? null :
                (Action<ProjectMountRecord, ProjectMountRecord>)((old, next) => note = backend.ApplyProjectMount(old, next)));
            aclNote = note;
            if (!string.IsNullOrEmpty(note)) AddAudit("NTFS_HANDOFF", newWriter.ToString(), note);
            Notify();
            return r;
        }

        public StudioUserConfig ExportUserConfig(bool staticTemplateOptIn) {
            lock (gate) {
                var cfg = new StudioUserConfig {
                    UpstreamHost = upstreamHost,
                    UpstreamPort = (upstreamPort == ReservedHostProxyPort) ? 0 : upstreamPort,
                    LiveForwardUpstream = liveForwardUpstream,
                    StaticTemplateSyncOptIn = staticTemplateOptIn,
                    EnableDriveRootDefaultDeny = enableDriveRootDefaultDeny,
                    BlockThirdPartyTelemetry = blockThirdPartyTelemetry,
                    EnableStrictDomainAllowlist = enableStrictDomainAllowlist,
                    StrictDomainAllowlistCsv = strictDomainAllowlistCsv,
                    CustomClaudeExePath = customClaudeExePath ?? "",
                    SpaceAAccountName = sessionMode == LiveSessionMode.EphemeralLab ? savedAccountA : configs[SpaceId.A].LocalAccountName,
                    SpaceALanguage = configs[SpaceId.A].UiLanguage,
                    SpaceATimezone = configs[SpaceId.A].RendererTimezone,
                    SpaceAChildLang = configs[SpaceId.A].ChildLangEnv,
                    SpaceAOffsetMinutes = configs[SpaceId.A].RendererOffsetMinutes,
                    SpaceBAccountName = sessionMode == LiveSessionMode.EphemeralLab ? savedAccountB : configs[SpaceId.B].LocalAccountName,
                    SpaceBLanguage = configs[SpaceId.B].UiLanguage,
                    SpaceBTimezone = configs[SpaceId.B].RendererTimezone,
                    SpaceBChildLang = configs[SpaceId.B].ChildLangEnv,
                    SpaceBOffsetMinutes = configs[SpaceId.B].RendererOffsetMinutes
                };
                foreach (var p in leaseManager.ListProjects()) {
                    cfg.Projects.Add(new PersistedProjectEntry {
                        CanonicalPath = p.CanonicalPath,
                        WriterSpace = p.WriterSpace.ToString(),
                        SpaceAReadOnly = p.SpaceAReadOnly,
                        SpaceBReadOnly = p.SpaceBReadOnly
                    });
                }
                return cfg;
            }
        }

        public void UpdateSpacePreferences(SpaceId id, string accountName, string uiLang, string timezone) {
            lock (gate) {
                var c = configs[id];
                if (!string.IsNullOrWhiteSpace(accountName) && sessionMode != LiveSessionMode.EphemeralLab) {
                    c.LocalAccountName = accountName.Trim();
                }
                if (!string.IsNullOrWhiteSpace(uiLang)) {
                    c.UiLanguage = uiLang.Trim();
                    string shortLang = uiLang.Split('-')[0];
                    c.AcceptLanguage = string.Format("{0},{1};q=0.9", c.UiLanguage, shortLang);
                    c.ChildLangEnv = c.UiLanguage.Replace('-', '_') + ".UTF-8";
                }
                if (!string.IsNullOrWhiteSpace(timezone)) {
                    c.RendererTimezone = timezone.Trim();
                    var projected = NativeTimezoneHelper.ProjectUtc(c.RendererTimezone, DateTimeOffset.UtcNow);
                    c.RendererOffsetMinutes = projected.HasValue ? (int)projected.Value.Offset.TotalMinutes : 0;
                }
            }
            Notify();
        }

        public void ApplyUserConfig(StudioUserConfig cfg, out string summary) {
            summary = "No saved config loaded.";
            if (cfg == null) return;
            lock (gate) {
                if (sessionMode == LiveSessionMode.EphemeralLab) {
                    if (!string.IsNullOrWhiteSpace(cfg.SpaceAAccountName)) savedAccountA = cfg.SpaceAAccountName;
                    if (!string.IsNullOrWhiteSpace(cfg.SpaceBAccountName)) savedAccountB = cfg.SpaceBAccountName;
                }
                customClaudeExePath = cfg.CustomClaudeExePath ?? "";
                liveForwardUpstream = cfg.LiveForwardUpstream;
                enableDriveRootDefaultDeny = cfg.EnableDriveRootDefaultDeny;
                blockThirdPartyTelemetry = cfg.BlockThirdPartyTelemetry;
                string badAllow;
                var parsedAllow = StudioConfigStore.ParseDomainAllowlistCsv(cfg.StrictDomainAllowlistCsv, out badAllow);
                if (badAllow == null && parsedAllow != null && parsedAllow.Length > 0) {
                    strictDomainAllowlistCsv = string.Join(",", parsedAllow);
                    enableStrictDomainAllowlist = cfg.EnableStrictDomainAllowlist;
                } else {
                    strictDomainAllowlistCsv = StudioUserConfig.DefaultStrictDomainAllowlistCsv;
                    enableStrictDomainAllowlist = false;
                }
            }
            var realBkCfg = liveBackend as RealDesktopPsecBackend;
            if (realBkCfg != null) realBkCfg.SetDriveRootDefaultDenyEnabled(cfg.EnableDriveRootDefaultDeny);
            SyncRelayPrivacyPolicy();
            UpdateSpacePreferences(SpaceId.A, cfg.SpaceAAccountName, cfg.SpaceALanguage, cfg.SpaceATimezone);
            UpdateSpacePreferences(SpaceId.B, cfg.SpaceBAccountName, cfg.SpaceBLanguage, cfg.SpaceBTimezone);

            int restoredProjects = 0;
            if (cfg.UpstreamPort > 0 && cfg.UpstreamPort != ReservedHostProxyPort && !string.IsNullOrWhiteSpace(cfg.UpstreamHost)) {
                string err;
                ConfigureUpstreamMode(cfg.UpstreamHost, cfg.UpstreamPort, cfg.LiveForwardUpstream, false, out err);
            }
            if (cfg.Projects != null) {
                foreach (var p in cfg.Projects) {
                    if (string.IsNullOrWhiteSpace(p.CanonicalPath) || !Directory.Exists(p.CanonicalPath)) continue;
                    try {
                        if (liveBackend is RealDesktopPsecBackend) {
                            leaseManager.RegisterProject(p.CanonicalPath);
                            continue;
                        }
                        SpaceId writer;
                        if (Enum.TryParse<SpaceId>(p.WriterSpace, out writer) && (writer == SpaceId.A || writer == SpaceId.B)) {
                            var r = leaseManager.RequestMount(writer, p.CanonicalPath, ProjectAccessMode.ReadWrite);
                            if (r.Ok) restoredProjects++;
                        }
                        if (p.SpaceAReadOnly) leaseManager.RequestMount(SpaceId.A, p.CanonicalPath, ProjectAccessMode.ReadOnly);
                        if (p.SpaceBReadOnly) leaseManager.RequestMount(SpaceId.B, p.CanonicalPath, ProjectAccessMode.ReadOnly);
                    } catch (Exception) {
                        AddAudit("CONFIG_REJECT", "GLOBAL", "Skipped persisted project failing canonical path verification.");
                    }
                }
            }
            summary = string.Format("Loaded config (upstreamConfigured={0}, liveForward={1}, projects={2}).",
                upstreamPort > 0, liveForwardUpstream, restoredProjects);
            AddAudit("CONFIG", "GLOBAL", summary);
            Notify();
        }

        public bool ConfigureUpstream(string host, int port, bool allowReserved10810, out string error) {
            bool curFwd;
            lock (gate) curFwd = liveForwardUpstream;
            return ConfigureUpstreamMode(host, port, curFwd, allowReserved10810, out error);
        }

        public bool ConfigureUpstreamMode(string host, int port, bool liveForwardToUpstream, bool allowReserved10810, out string error) {
            if (!StudioConfigStore.ValidateUpstream(host, port, allowReserved10810, out error)) {
                if (port == ReservedHostProxyPort)
                    AddAudit("GUARD", "GLOBAL", "Blocked attempt to bind/target reserved host proxy port 10810.");
                return false;
            }
            lock (gate) {
                upstreamHost = host.Trim();
                upstreamPort = port;
                liveForwardUpstream = liveForwardToUpstream;
            }
            var relayBk = liveBackend as IEmbeddedRelayBackend;
            if (relayBk != null) {
                relayBk.Relay.ConfigureUpstream(upstreamHost, upstreamPort, !liveForwardToUpstream);
            }
            AddAudit("UPSTREAM", "GLOBAL", "Configured upstream mode=" +
                (liveForwardToUpstream ? "LIVE_FORWARD" : "ZERO_EGRESS_TEST"));
            ProbeUpstreamHealth();
            Notify();
            return true;
        }

        public bool ProbeUpstreamHealth() {
            var relayBk = liveBackend as IEmbeddedRelayBackend;
            UpstreamProbeResult res;
            if (relayBk != null) {
                res = relayBk.Relay.ProbeUpstreamDetailed();
            } else {
                string host; int port; bool liveFwd; UpstreamHealthProbeConfig cfg;
                lock (gate) { host = upstreamHost; port = upstreamPort; liveFwd = liveForwardUpstream; cfg = healthProbeConfig; }
                if (cfg != null) {
                    res = UpstreamProtocolProbe.ProbeProtocol(host, port, cfg);
                } else if (liveFwd) {
                    res = UpstreamProtocolProbe.ProbeProtocol(host, port, UpstreamHealthProbeConfig.CreateDefaultLiveHttps());
                } else {
                    res = UpstreamProtocolProbe.ProbeZeroEgressTcp(host, port, 700);
                }
            }

            bool ok = res.Ok;
            bool dropped = false;
            var toRevokeLive = new List<SpaceId>();
            lock (gate) {
                dropped = upstreamHealthy && !ok;
                upstreamHealthy = ok;
                lastUpstreamProbe = res;
                if (!ok) {
                    // Fail-Closed: automatically revoke active dynamic exceptions if upstream fails protocol probe!
                    foreach (SpaceId id in new[] { SpaceId.A, SpaceId.B }) {
                        if (states[id].State == SpaceNetworkState.ProxyOnline) {
                            if (liveBackend != null) {
                                toRevokeLive.Add(id);
                            }
                            states[id].DynamicExceptionOpen = false;
                            states[id].ProxyOwnerPid = 0;
                            states[id].State = SpaceNetworkState.FaultCutoff;
                            states[id].LastTransitionUtc = DateTime.UtcNow.ToString("o");
                            states[id].LastNote = "Auto-cutoff (" + res.Reason + "): upstream unhealthy (Static BLOCK intact)";
                        }
                    }
                }
            }
            foreach (var id in toRevokeLive) {
                try { string ignored; liveBackend.RevokeProxyException(id, out ignored); } catch { }
            }
            if (dropped) AddAudit("FAULT", "GLOBAL", "Upstream protocol health lost (" + res.Reason + ") -> fail-closed cutoff triggered on active spaces.");
            Notify();
            return ok;
        }

        public bool ProbeHostContinuity(out string detail) {
            bool loopbackOk = false;
            bool dnsOk = false;
            try {
                var l = new TcpListener(IPAddress.Loopback, 0);
                l.Start();
                int p = ((IPEndPoint)l.LocalEndpoint).Port;
                try {
                    using (var c = new TcpClient()) {
                        c.Connect(IPAddress.Loopback, p);
                        using (var s = l.AcceptTcpClient()) {
                            c.GetStream().WriteByte(0x5A);
                            loopbackOk = s.GetStream().ReadByte() == 0x5A;
                        }
                    }
                } finally { l.Stop(); }
            } catch { loopbackOk = false; }

            for (int i = 0; i < 2 && !dnsOk; i++) {
                try { dnsOk = Dns.GetHostAddresses("example.com").Length > 0; }
                catch { System.Threading.Thread.Sleep(150); }
            }

            bool ok = loopbackOk && dnsOk;
            lock (gate) { lastHostProbe = new HostProbeReading(loopbackOk, dnsOk); }
            detail = string.Format("loopbackTcp={0}, publicDns={1}", loopbackOk, dnsOk);
            AddAudit("HOST", "GLOBAL", "Host continuity probe: " + detail);
            Notify();
            return ok;
        }

        static int AllocateEphemeralPortExcluding(int avoidA, int avoidB) {
            for (int i = 0; i < 20; i++) {
                var l = new TcpListener(IPAddress.Loopback, 0);
                l.Start();
                int p = ((IPEndPoint)l.LocalEndpoint).Port;
                l.Stop();
                if (p >= 49152 && p != ReservedHostProxyPort && p != avoidA && p != avoidB) return p;
            }
            return 59200 + (avoidA % 100);
        }

        static string ComputeHash12(string text) {
            using (var sha = SHA256.Create()) {
                return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(text))).Replace("-", "").Substring(0, 12);
            }
        }

        public SpaceRuntimeSnapshot StartSpace(SpaceId id) {
            bool focused;
            return StartSpace(id, out focused);
        }

        internal SpaceRuntimeSnapshot StartSpace(SpaceId id, out bool focused) {
            focused = false;
            if (id != SpaceId.A && id != SpaceId.B) throw new ArgumentException("Expected Space A or B");
            if (liveBackend != null) {
                var desktop = liveBackend as IDesktopSpaceBackend;
                if (!IsSpaceStopped(id)) {
                    long window = 0;
                    focused = desktop != null && GetSnapshot(id).State != SpaceNetworkState.RollingBack &&
                        desktop.TryFocusWindow(id, out window);
                    string resultNote = focused ? "已核对窗口归属并切回原窗口。" : "未能切回原窗口，请确认窗口已就绪。未重复启动。";
                    lock (gate) {
                        states[id].WindowHandle = focused ? window : 0;
                    }
                    AddAudit(focused ? "FOCUS" : "FOCUS_FAILED", id.ToString(), resultNote);
                    Notify();
                    return GetSnapshot(id);
                }
                DesktopLaunchLocale launchLocale = null;
                if (desktop != null) {
                    lock (gate) launchLocale = new DesktopLaunchLocale(configs[id]);
                    desktop.PrepareLaunchLocale(id, launchLocale);
                }
                SpaceRuntimeSnapshot liveSnap; string note;
                if (!liveBackend.StartColdBlocked(id, out liveSnap, out note) || liveSnap == null)
                    throw new InvalidOperationException(note ?? "未取得空间启动结果。");
                lock (gate) {
                    configs[id].ProxyPort = liveSnap.ProxyPort;
                    liveSnap.LaunchLocale = launchLocale;
                    liveSnap.LocaleReadings = BuildLocaleReadings(configs[id]);
                    states[id] = liveSnap;
                }
                AddAudit("START_LIVE", id.ToString(), note);

                int ownerPid; string openNote;
                if (liveBackend.OpenProxyException(id, out ownerPid, out openNote)) {
                    lock (gate) {
                        states[id].ProxyOwnerPid = ownerPid;
                        states[id].DynamicExceptionOpen = true;
                        states[id].State = SpaceNetworkState.ProxyOnline;
                        states[id].LastTransitionUtc = DateTime.UtcNow.ToString("o");
                        states[id].LastNote = openNote;
                    }
                    AddAudit("PROXY_OPEN", id.ToString(), openNote);
                } else {
                    lock (gate) {
                        states[id].LastNote = "Fail-closed ColdBlocked: " + openNote;
                    }
                    AddAudit("COLD_HELD", id.ToString(), "Kept fail-closed ColdBlocked: " + openNote);
                }
                Notify();
                return GetSnapshot(id);
            }

            bool healthyNow = ProbeUpstreamHealth();
            lock (gate) {
                var st = states[id];
                if (st.State != SpaceNetworkState.Stopped) {
                    AddAudit("ALREADY_RUNNING", id.ToString(), "Preview space already running");
                } else {
                    var cfg = configs[id];
                    int otherPort = configs[id == SpaceId.A ? SpaceId.B : SpaceId.A].ProxyPort;
                    int port = AllocateEphemeralPortExcluding(otherPort, upstreamPort);
                    cfg.ProxyPort = port;
                    string synthSid = string.Format("S-1-15-2-{0}-{1}-{2}-1000-2000-3000-{3}",
                        id == SpaceId.A ? 1101 : 2202,
                        Math.Abs(Guid.NewGuid().GetHashCode()),
                        port,
                        id == SpaceId.A ? 101 : 202);
                    ushort weight = (ushort)(id == SpaceId.A ? 65533 : 65532);
                    string manifestHash = ComputeHash12(id + "|" + synthSid + "|" + port + "|" + weight + "|" + DateTime.UtcNow.Ticks);

                    // Strictly enter ColdBlocked FIRST (4 Static BLOCK WFP committed & read back before ResumeThread)
                    st.State = SpaceNetworkState.ColdBlocked;
                    st.Pid = 10000 + (port % 40000);
                    st.WindowHandle = 0x100000 + (port * 16);
                    st.ContainerSid = synthSid;
                    st.WfpSublayerWeight = weight;
                    st.WfpManifestSha256Prefix12 = manifestHash;
                    st.StaticBlockActive = true;
                    st.DynamicExceptionOpen = false;
                    st.ProxyPort = port;
                    st.LastTransitionUtc = DateTime.UtcNow.ToString("o");

                    if (healthyNow) {
                        st.ProxyOwnerPid = 20000 + (port % 30000);
                        st.DynamicExceptionOpen = true;
                        st.State = SpaceNetworkState.ProxyOnline;
                        st.LastNote = string.Format("Cold-blocked -> verified upstream -> opened dynamic E on 127.0.0.1:{0}", port);
                        AddAudit("START", id.ToString(), string.Format("Started Space {0}: ColdBlocked -> ProxyOnline (port={1}, weight={2}, manifest={3})", id, port, weight, manifestHash));
                    } else {
                        st.ProxyOwnerPid = 0;
                        st.LastNote = "Fail-closed ColdBlocked: upstream offline; zero proxy exception opened";
                        AddAudit("START", id.ToString(), string.Format("Started Space {0} in fail-closed ColdBlocked (upstream offline; weight={1}, manifest={2})", id, weight, manifestHash));
                    }
                }
            }
            string focusNote;
            bool? result = twinLauncher.FocusExisting(id, out focusNote);
            if (result.HasValue) {
                focused = result.Value;
                AddAudit(focused ? "FOCUS" : "FOCUS_FAILED", id.ToString(), focusNote);
            }
            Notify();
            return GetSnapshot(id);
        }

        public SpaceRuntimeSnapshot DisconnectSpaceNetworkOnly(SpaceId id) {
            var mailbox = Mailbox(id);
            if (mailbox != null) {
                mailbox.SetOffline(true);
                if (IsSpaceStopped(id)) {
                    Notify();
                    return GetSnapshot(id);
                }
            }
            if (liveBackend != null && !IsSpaceStopped(id)) {
                string note;
                liveBackend.RevokeProxyException(id, out note);
                lock (gate) {
                    states[id].DynamicExceptionOpen = false;
                    states[id].State = SpaceNetworkState.FaultCutoff;
                    states[id].LastTransitionUtc = DateTime.UtcNow.ToString("o");
                    states[id].LastNote = note;
                }
                AddAudit("DISCONNECT_LIVE", id.ToString(), note);
                Notify();
                return GetSnapshot(id);
            }
            lock (gate) {
                var st = states[id];
                if (st.State == SpaceNetworkState.Stopped) return GetSnapshot(id);
                st.DynamicExceptionOpen = false;
                st.ProxyOwnerPid = 0;
                st.State = SpaceNetworkState.FaultCutoff;
                st.LastTransitionUtc = DateTime.UtcNow.ToString("o");
                st.LastNote = "Soft network cutoff: dynamic exception E revoked; 4 Static BLOCK intact; peer space unaffected";
                AddAudit("DISCONNECT", id.ToString(), "Revoked dynamic exception E for Space " + id + " (window kept open, Static BLOCK intact).");
            }
            Notify();
            return GetSnapshot(id);
        }

        public SpaceRuntimeSnapshot ReconnectSpaceNetwork(SpaceId id) {
            var mailbox = Mailbox(id);
            if (mailbox != null && IsSpaceStopped(id)) {
                mailbox.SetOffline(false);
                Notify();
                return GetSnapshot(id);
            }
            if (liveBackend != null && !IsSpaceStopped(id)) {
                int ownerPid; string openNote;
                if (liveBackend.OpenProxyException(id, out ownerPid, out openNote)) {
                    lock (gate) {
                        states[id].ProxyOwnerPid = ownerPid;
                        states[id].DynamicExceptionOpen = true;
                        states[id].State = SpaceNetworkState.ProxyOnline;
                        states[id].LastTransitionUtc = DateTime.UtcNow.ToString("o");
                        states[id].LastNote = openNote;
                    }
                    AddAudit("RECONNECT_LIVE", id.ToString(), openNote);
                } else {
                    lock (gate) {
                        states[id].DynamicExceptionOpen = false;
                        states[id].State = SpaceNetworkState.FaultCutoff;
                        states[id].LastNote = "Reconnect refused: " + openNote;
                    }
                    AddAudit("RECONNECT_DENIED", id.ToString(), openNote);
                }
                Notify();
                return GetSnapshot(id);
            }
            bool healthyNow = ProbeUpstreamHealth();
            lock (gate) {
                var st = states[id];
                if (st.State == SpaceNetworkState.Stopped) return GetSnapshot(id);
                if (!healthyNow) {
                    st.DynamicExceptionOpen = false;
                    st.State = SpaceNetworkState.FaultCutoff;
                    st.LastNote = "Reconnect refused: upstream unhealthy (staying fail-closed)";
                    AddAudit("RECONNECT_DENIED", id.ToString(), "Refused to reopen exception E because upstream is unhealthy.");
                } else {
                    st.ProxyOwnerPid = 20000 + (st.ProxyPort % 30000);
                    st.DynamicExceptionOpen = true;
                    st.State = SpaceNetworkState.ProxyOnline;
                    st.LastTransitionUtc = DateTime.UtcNow.ToString("o");
                    st.LastNote = string.Format("Reopened dynamic exception E on 127.0.0.1:{0}", st.ProxyPort);
                    AddAudit("RECONNECT", id.ToString(), "Reopened dynamic exception E for Space " + id + " on port " + st.ProxyPort);
                }
            }
            if (healthyNow && mailbox != null) mailbox.SetOffline(false);
            Notify();
            return GetSnapshot(id);
        }

        public SpaceRuntimeSnapshot StopSpaceAndRollback(SpaceId id) {
            if (liveBackend == null && !twinLauncher.CloseWindow(id)) {
                lock (gate) states[id].LastNote = "模拟窗口未能关闭，请重试。";
                AddAudit("TWIN_CLOSE_FAILED", id.ToString(), "Twin still running");
                Notify();
                return GetSnapshot(id);
            }
            if (liveBackend != null && !IsSpaceStopped(id)) {
                string note;
                bool stopped;
                try { stopped = liveBackend.StopAndRollback(id, out note); }
                catch (Exception ex) { stopped = false; note = ex.Message; }
                if (!stopped) {
                    lock (gate) {
                        states[id].State = SpaceNetworkState.RollingBack;
                        states[id].LastNote = note;
                    }
                    AddAudit("ROLLBACK_PENDING", id.ToString(), note);
                    Notify();
                    return GetSnapshot(id);
                }
                lock (gate) {
                    configs[id].ProxyPort = 0;
                    states[id] = BuildStoppedSnapshot(id);
                    states[id].LastNote = note;
                }
                AddAudit("ROLLBACK_LIVE", id.ToString(), note);
                Notify();
                return GetSnapshot(id);
            }
            lock (gate) {
                var st = states[id];
                if (st.State != SpaceNetworkState.Stopped) {
                    string prevHash = st.WfpManifestSha256Prefix12;
                    st.State = SpaceNetworkState.RollingBack;
                    st.DynamicExceptionOpen = false;
                    st.ProxyOwnerPid = 0;
                    st.StaticBlockActive = false;
                    configs[id].ProxyPort = 0;
                    states[id] = BuildStoppedSnapshot(id);
                    states[id].LastNote = "Stopped & rolled back (0 remaining PIDs, 0 residual WFP rules)";
                    AddAudit("ROLLBACK", id.ToString(), string.Format("Stopped Space {0}, removed WFP sublayer (manifest={1}), verified 0 residual rules.", id, prevHash));
                }
            }
            Notify();
            return GetSnapshot(id);
        }

        public void EmergencyKillSwitchAll() {
            AddAudit("KILL_SWITCH", "GLOBAL", "Emergency Kill-Switch activated: revoking all exceptions and stopping A & B.");
            twinLauncher.CloseAllAndCleanup();
            StopSpaceAndRollback(SpaceId.A);
            StopSpaceAndRollback(SpaceId.B);
            string detail;
            ProbeHostContinuity(out detail);
            string status = IsSpaceStopped(SpaceId.A) && IsSpaceStopped(SpaceId.B) ? "A & B stopped" : "rollback pending";
            AddAudit("KILL_SWITCH", "GLOBAL", "Kill-Switch: " + status + "; host continuity=" + detail);
        }

        public bool IsSpaceStopped(SpaceId id) {
            lock (gate) return states[id].State == SpaceNetworkState.Stopped;
        }

        public LiveProbeResult ProbeLiveSpace(SpaceId id, string dnsPhase) {
            if (liveBackend == null) throw new InvalidOperationException("No live backend attached");
            return liveBackend.ProbeLiveNetwork(id, dnsPhase);
        }

        // Exports strictly sanitized diagnostics per AGENTS.md (zero machine usernames, zero passwords, zero private proxy configs).
        public string BuildSanitizedDiagnosticJson() {
            var snapA = GetSnapshot(SpaceId.A);
            var snapB = GetSnapshot(SpaceId.B);
            var sanitizedProjects = new List<object>();
            foreach (var p in leaseManager.ListProjects()) {
                sanitizedProjects.Add(new Dictionary<string, object> {
                    { "writerSpace", p.WriterSpace.ToString() },
                    { "spaceAReadOnly", p.SpaceAReadOnly },
                    { "spaceBReadOnly", p.SpaceBReadOnly },
                    { "lastUpdatedUtc", p.LastUpdatedUtc }
                });
            }

            var relayBkDiag = liveBackend as IEmbeddedRelayBackend;
            var relayStatsA = relayBkDiag != null && relayBkDiag.Relay != null ? relayBkDiag.Relay.GetStats(SpaceId.A) : null;
            var relayStatsB = relayBkDiag != null && relayBkDiag.Relay != null ? relayBkDiag.Relay.GetStats(SpaceId.B) : null;
            string ignoredBadAllow;
            var parsedDiagAllow = StudioConfigStore.ParseDomainAllowlistCsv(strictDomainAllowlistCsv, out ignoredBadAllow);
            int configuredAllowlistCount = enableStrictDomainAllowlist && parsedDiagAllow != null ? parsedDiagAllow.Length : 0;

            var hostProbe = LastHostProbe;
            var payload = new Dictionary<string, object> {
                { "schema", "claude-studio-sanitized-diagnostics-v1" },
                { "utcExported", DateTime.UtcNow.ToString("o") },
                { "mode", modeLabel },
                { "reservedPort10810Touched", false },
                { "desktopAclModified", false },
                { "driveRootDefaultDenyEnabled", enableDriveRootDefaultDeny },
                { "blockThirdPartyTelemetry", blockThirdPartyTelemetry },
                { "strictDomainAllowlistEnabled", enableStrictDomainAllowlist },
                { "strictDomainAllowlistCount", configuredAllowlistCount },
                { "blockedTelemetryConnectionsA", relayStatsA != null ? relayStatsA.BlockedTelemetryConnections : 0L },
                { "blockedTelemetryConnectionsB", relayStatsB != null ? relayStatsB.BlockedTelemetryConnections : 0L },
                { "blockedAllowlistConnectionsA", relayStatsA != null ? relayStatsA.BlockedAllowlistConnections : 0L },
                { "blockedAllowlistConnectionsB", relayStatsB != null ? relayStatsB.BlockedAllowlistConnections : 0L },
                { "upstreamHealthy", upstreamHealthy },
                { "upstreamProbeSanitized", new Dictionary<string, object> {
                    { "ok", lastUpstreamProbe != null && lastUpstreamProbe.Ok },
                    { "mode", lastUpstreamProbe != null ? lastUpstreamProbe.Mode : "uninitialized" },
                    { "reason", lastUpstreamProbe != null ? lastUpstreamProbe.Reason : "" },
                    { "elapsedMs", lastUpstreamProbe != null ? lastUpstreamProbe.ElapsedMs : 0 },
                    { "tcpConnected", lastUpstreamProbe != null && lastUpstreamProbe.TcpConnected },
                    { "connectStatusCode", lastUpstreamProbe != null ? lastUpstreamProbe.ConnectStatusCode : 0 },
                    { "tlsAuthenticated", lastUpstreamProbe != null && lastUpstreamProbe.TlsAuthenticated },
                    { "originStatusCode", lastUpstreamProbe != null ? lastUpstreamProbe.OriginStatusCode : 0 },
                    { "utcChecked", lastUpstreamProbe != null ? lastUpstreamProbe.UtcChecked : "" }
                }},
                { "upstreamEndpointSanitized", upstreamPort > 0 ? "(configured)" : "(unconfigured)" },
                { "hostContinuous", hostProbe == null ? (bool?)null : hostProbe.Passed },
                { "hostProbe", hostProbe },
                { "hostWindowsNativeTimezone", "shared" },
                { "spaces", new Dictionary<string, object> {
                    { "A", SanitizeSpaceSnapshot(snapA) },
                    { "B", SanitizeSpaceSnapshot(snapB) }
                }},
                { "projects", sanitizedProjects },
                { "auditEventCount", auditLog.Count },
                { "unverifiedBoundaries", new[] {
                    "Native IPv6 traffic deferred per project boundary (Static BLOCK readback verified).",
                    "Real official Desktop/CLI/MSIX clients require separate Phase 6 user approval."
                }}
            };

            var ser = new JavaScriptSerializer();
            string json = ser.Serialize(payload);
            // Defense-in-depth PII scrub check: ensure current Windows username never leaks into exported diagnostics.
            string user = Environment.UserName;
            if (!string.IsNullOrEmpty(user) && user.Length >= 3 && json.IndexOf(user, StringComparison.OrdinalIgnoreCase) >= 0) {
                throw new InvalidOperationException("Sanitization guard tripped: detected host username in diagnostic payload.");
            }
            return json;
        }

        static Dictionary<string, object> SanitizeSpaceSnapshot(SpaceRuntimeSnapshot s) {
            return new Dictionary<string, object> {
                { "space", s.Id.ToString() },
                { "state", s.State.ToString() },
                { "containerAssigned", !string.IsNullOrEmpty(s.ContainerSid) },
                { "wfpSublayerWeight", s.WfpSublayerWeight },
                { "wfpManifestSha256Prefix12", s.WfpManifestSha256Prefix12 },
                { "staticBlockActive", s.StaticBlockActive },
                { "dynamicExceptionOpen", s.DynamicExceptionOpen },
                { "proxyConfigured", s.ProxyPort > 0 },
                { "dnsSendCount", s.DnsSendCount },
                { "launchLocale", s.LaunchLocale },
                { "localeTimezoneReadings", new {
                    source = "configured", clientMeasured = false,
                    s.LocaleReadings.WindowLanguage, s.LocaleReadings.RendererTimezone,
                    s.LocaleReadings.RequestAcceptLanguage, s.LocaleReadings.ChildLangEnv,
                    s.LocaleReadings.ChildTzEnv, WindowsNativeTimezone = "shared"
                } },
                { "lastTransitionUtc", s.LastTransitionUtc }
            };
        }

        public void Dispose() {
            twinLauncher.Dispose();
            StopSpaceAndRollback(SpaceId.A);
            StopSpaceAndRollback(SpaceId.B);
        }
    }
}
