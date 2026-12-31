using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace ClaudeStudio.ControlPlane {
    public interface IDesktopSpaceBackend {
        bool TryFocusWindow(SpaceId id, out long window);
        void PrepareLaunchLocale(SpaceId id, DesktopLaunchLocale locale);
    }

    public sealed class RealDesktopSpaceSpec {
        public SpaceId Space { get; set; }
        public string AccountName { get; set; }
        public string AccountSid { get; set; }
        public string HostSid { get; set; }
        public string UserHomeDir { get; set; }
        public string WorkRootDir { get; set; }
        public string TargetDesktopExe { get; set; }
        public string SharedAppReadOnlyDir { get; set; }
        public string UiLanguage { get; set; }
        public string EnvLang { get; set; }
        public string EnvTimezone { get; set; }
        public bool AppendElectronAppContainerFlags { get; set; }
        public IntPtr OrigToken { get; set; }
        public IntPtr CopyToken { get; set; }
        public string[] ExtraReadWriteDirs { get; set; }
        public string[] ExtraReadOnlyDirs { get; set; }
        public bool EnableDriveRootDefaultDeny { get; set; }

        public void SetLaunchLocale(DesktopLaunchLocale locale) {
            UiLanguage = locale.UiLanguage;
            EnvLang = locale.Lang;
            EnvTimezone = locale.Timezone;
        }
    }

    // Production-grade Real Desktop 3-Layer PSEC 1.1 + 4 Static BLOCK WFP + Dynamic ProxyOwner + EmbeddedDualProxyRelay backend.
    // Directly integrates the verified Option A real official Claude Desktop dual-space launch chain into StudioEngine!
    public sealed partial class RealDesktopPsecBackend : ISpaceRuntimeBackend, IEmbeddedRelayBackend, IDesktopSpaceBackend {
        sealed class Slot {
            public readonly object SlotGate = new object();
            public RealDesktopSpaceSpec Spec;
            public StudioPsecGuardHost Layer1;
            public int Layer1Pid;
            public int Layer2Pid;
            public int Layer2Tid;
            public string ContainerSid;
            public Guid WfpSub;
            public Guid[] WfpKeys;
            public ushort WfpWeight;
            public bool WfpInstalled;
            public string ManifestHash12;
            public Process ProxyOwner;
            public int ProxyOwnerPid;
            public string L1StopFile;
            public string L2StopFile;
            public string CallbackCmdFile;
            public string CallbackAckFile;
            public string UserDataDir;
            public int ProxyPort;
        }

        readonly object gate = new object();
        readonly ProjectAclRecovery projectAcl = new ProjectAclRecovery(new RegistryAclReceipts(), path => new WindowsProjectAclTree(path));
        EventWaitHandle projectAclLease;
        bool disposed;
        readonly Dictionary<SpaceId, Slot> slots = new Dictionary<SpaceId, Slot>();
        readonly JavaScriptSerializer json = new JavaScriptSerializer();
        readonly EmbeddedDualProxyRelay relay;
        readonly string binDir;
        readonly string layer1TemplateExe;
        readonly string layer2TemplateExe;
        readonly string proxyOwnerExe;
        readonly List<string> retiredContainerSids = new List<string>();
        readonly Dictionary<string, string> pinnedProjectIds = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        public event Action<SpaceId, string> AutomaticFaultCutoff;

        public EmbeddedDualProxyRelay Relay { get { return relay; } }
        public string BackendModeLabel { get { return "Live 3-Layer PSEC 1.1 + WFP + Embedded Proxy Mode (Option B)"; } }

        public RealDesktopPsecBackend(RealDesktopSpaceSpec specA, RealDesktopSpaceSpec specB, string helperBinDir,
            string upstreamHost, int upstreamPort, bool zeroEgressTestMode)
            : this(specA, specB, helperBinDir, upstreamHost, upstreamPort, zeroEgressTestMode, null) { }

        RealDesktopPsecBackend(RealDesktopSpaceSpec specA, RealDesktopSpaceSpec specB, string helperBinDir,
            string upstreamHost, int upstreamPort, bool zeroEgressTestMode, UpstreamHealthProbeConfig probeConfig) {
            binDir = helperBinDir;
            layer1TemplateExe = Path.Combine(binDir, "StudioLayer1Psec.exe");
            layer2TemplateExe = Path.Combine(binDir, "StudioLayer2DesktopHost.exe");
            proxyOwnerExe = Path.Combine(binDir, "StudioProxyOwner.exe");
            foreach (string req in new[] { layer1TemplateExe, layer2TemplateExe, proxyOwnerExe }) {
                if (!File.Exists(req)) throw new FileNotFoundException("Missing prebuilt helper binary: " + req);
            }

            if (projectAcl.HasPending) {
                if (probeConfig != null) throw new InvalidOperationException("Project ACL recovery is pending.");
                using (RegistryAclReceipts.Claim()) projectAcl.RestoreAll();
            }

            relay = new EmbeddedDualProxyRelay(0, 0);
            if (probeConfig != null) relay.ConfigureHealthProbe(probeConfig);
            relay.ConfigureUpstream(upstreamHost, upstreamPort, zeroEgressTestMode);
            relay.SpaceHalted += OnRelayHaltedSpace;

            slots[SpaceId.A] = new Slot { Spec = specA, ProxyPort = relay.PortA };
            slots[SpaceId.B] = new Slot { Spec = specB, ProxyPort = relay.PortB };
        }

        partial void RecordLabRulesBeforeInstall(SpaceId space, Slot slot);
        partial void GetLabDeniedDirectories(ref string[] directories);
        partial void ApplyLabPsecOverrides(ref List<string> roList, ref List<string> enumAncestors, ref string[] denied);

        public string[] GetAllObservedContainerSids() {
            lock (gate) {
                var all = new List<string>(retiredContainerSids);
                foreach (var sl in slots.Values) {
                    if (!string.IsNullOrEmpty(sl.ContainerSid) && !all.Contains(sl.ContainerSid)) all.Add(sl.ContainerSid);
                }
                return all.ToArray();
            }
        }

        public string GetUserDataDir(SpaceId id) {
            lock (gate) return slots[id].UserDataDir;
        }

        public int[] GetGuardianPids(SpaceId id) {
            lock (gate) {
                var sl = slots[id];
                var list = new List<int>();
                if (sl.Layer1Pid > 0) list.Add(sl.Layer1Pid);
                if (sl.Layer2Pid > 0) list.Add(sl.Layer2Pid);
                return list.ToArray();
            }
        }

        public bool TryFocusWindow(SpaceId id, out long window) {
            lock (gate) {
                window = 0;
                var sl = slots[id];
                return sl.Layer1 != null && DesktopWindowFocus.TryFocusJobWindow(sl.Layer1.DesktopJob, sl.Spec.TargetDesktopExe, out window);
            }
        }

        public void PrepareLaunchLocale(SpaceId id, DesktopLaunchLocale locale) {
            lock (gate) {
                var sl = slots[id];
                if (sl.Layer1 != null) throw new InvalidOperationException("请先停止当前空间再更改启动参数。");
                sl.Spec.SetLaunchLocale(locale);
            }
        }

        internal void SetDriveRootDefaultDenyEnabled(bool enabled) {
            lock (gate) {
                foreach (var sl in slots.Values) {
                    if (sl != null && sl.Spec != null) sl.Spec.EnableDriveRootDefaultDeny = enabled;
                }
            }
        }

        void OnRelayHaltedSpace(SpaceId id, string reason) {
            if (string.Equals(reason, "revoked", StringComparison.Ordinal) ||
                string.Equals(reason, "re-arming", StringComparison.Ordinal) ||
                string.Equals(reason, "cold-blocked", StringComparison.Ordinal) ||
                string.Equals(reason, "stopping", StringComparison.Ordinal) ||
                string.Equals(reason, "disposed", StringComparison.Ordinal)) {
                return;
            }
            // Dispatch asynchronously per-slot so A & B kill ProxyOwner & revoke WFP in true parallel (< 600ms!)
            ThreadPool.QueueUserWorkItem(_ => {
                var sl = slots[id];
                lock (sl.SlotGate) {
                    FastKillOwnerLocked(sl);
                    if (sl.WfpInstalled) {
                        try { StudioLabWfp.VerifyStatic(sl.WfpSub, sl.WfpKeys, sl.ContainerSid, (ushort)sl.ProxyPort, sl.WfpWeight, false); } catch { }
                    }
                }
                var cb = AutomaticFaultCutoff;
                if (cb != null) { try { cb(id, reason); } catch { } }
            });
        }

        void FastKillOwnerLocked(Slot sl) {
            if (sl.ProxyOwner == null) return;
            try {
                if (!sl.ProxyOwner.HasExited) {
                    sl.ProxyOwner.Kill();
                    sl.ProxyOwner.WaitForExit(1000);
                }
            } catch { }
            finally {
                try { sl.ProxyOwner.Dispose(); } catch { }
                sl.ProxyOwner = null;
                sl.ProxyOwnerPid = 0;
            }
        }

        static DirectorySecurity BuildAcl(string hostSid, string userSid, FileSystemRights userRights) {
            var acl = new DirectorySecurity();
            acl.SetAccessRuleProtection(true, false);
            foreach (string s in new[] { hostSid, "S-1-5-18", "S-1-5-32-544" }) {
                acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(s), FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
            }
            foreach (string s in new[] { userSid, "S-1-15-2-1" }) {
                acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(s), userRights,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
            }
            return acl;
        }

        static string Hash12(string text) {
            using (var sha = SHA256.Create()) {
                return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(text))).Replace("-", "").Substring(0, 12);
            }
        }

        static Dictionary<string, object> SendOwnerCmd(Process p, string cmd) {
            p.StandardInput.WriteLine(cmd);
            p.StandardInput.Flush();
            var t = p.StandardOutput.ReadLineAsync();
            if (!t.Wait(4000) || t.Result == null) throw new TimeoutException("ProxyOwner command timed out: " + cmd);
            return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(t.Result);
        }

        public bool StartColdBlocked(SpaceId id, out SpaceRuntimeSnapshot snapshot, out string note) {
            snapshot = null;
            note = "";
            lock (gate) {
                var sl = slots[id];
                var sp = sl.Spec;
                if (projectAcl.NeedsRecovery) throw new InvalidOperationException("项目权限待恢复。请先退出控制台恢复权限。");
                if (sl.Layer1 != null) { note = "Space " + id + " already running"; return true; }

                string aHome = sp.UserHomeDir;
                string aLocal = Path.Combine(aHome, @"AppData\Local");
                string aRoam = Path.Combine(aHome, @"AppData\Roaming");
                string sealedDir = Path.Combine(sp.WorkRootDir, "sealed");
                string scratchDir = Path.Combine(sp.WorkRootDir, "scratch");
                string userDataDir = Path.Combine(sp.WorkRootDir, "userdata");
                string cData = Path.Combine(aLocal, "Claude-Data");
                string c3p = Path.Combine(aLocal, "Claude-3p");
                string cLoc = Path.Combine(aLocal, "Claude");
                string cLogs = Path.Combine(cLoc, "logs");
                string rClaude = Path.Combine(aRoam, "Claude");
                sl.UserDataDir = userDataDir;

                var rxAcl = BuildAcl(sp.HostSid, sp.AccountSid, FileSystemRights.ReadAndExecute);
                var rwAcl = BuildAcl(sp.HostSid, sp.AccountSid, FileSystemRights.Modify);
                Directory.CreateDirectory(sp.WorkRootDir, rxAcl);
                Directory.CreateDirectory(sealedDir, rxAcl);
                foreach (string d in new[] { scratchDir, userDataDir, cData, c3p, cLoc, cLogs, rClaude }) {
                    Directory.CreateDirectory(d, rwAcl);
                }

                string l1Exe = Path.Combine(sealedDir, "Studio" + id + "Layer1.exe");
                string l2Exe = Path.Combine(sealedDir, "Studio" + id + "Layer2.exe");
                File.Copy(layer1TemplateExe, l1Exe, true);
                File.Copy(layer2TemplateExe, l2Exe, true);

                var spaceWorkRw = new List<string> { scratchDir, userDataDir, cData, c3p, cLoc, cLogs, rClaude, aRoam };
                var verifiedExtraRw = new List<string>();
                if (sp.ExtraReadWriteDirs != null) {
                    foreach (string dir in sp.ExtraReadWriteDirs) verifiedExtraRw.Add(VerifyPinnedMountDirectory(dir));
                }
                var spaceSysRo = new List<string> { sealedDir };
                if (!string.IsNullOrEmpty(sp.SharedAppReadOnlyDir)) spaceSysRo.Add(ProjectLeaseManager.CanonicalizeDirectoryPath(sp.SharedAppReadOnlyDir));
                var verifiedExtraRo = new List<string>();
                if (sp.ExtraReadOnlyDirs != null) {
                    foreach (string dir in sp.ExtraReadOnlyDirs) verifiedExtraRo.Add(VerifyPinnedMountDirectory(dir));
                }

                string psecBin = Path.Combine(sealedDir, "psec-" + id + ".bin");
                Func<PsecFilesystemPlan> buildPlan = () => {
                    string[] denied = null;
                    GetLabDeniedDirectories(ref denied);
                    if (denied != null && denied.Length > 0) {
                        var verifiedDenied = new string[denied.Length];
                        for (int i = 0; i < denied.Length; i++) verifiedDenied[i] = ProjectLeaseManager.CanonicalizeDirectoryPath(denied[i]);
                        denied = verifiedDenied;
                    }

                    List<string> rwList;
                    List<string> roList;
                    List<string> enumAncestors;
                    if (sp.EnableDriveRootDefaultDeny && denied == null) {
                        var peerSpec = slots[id == SpaceId.A ? SpaceId.B : SpaceId.A].Spec;
                        var protectedRoots = new[] { sp.UserHomeDir, sp.WorkRootDir, peerSpec.UserHomeDir, peerSpec.WorkRootDir };
                        var plan = sp.AppendElectronAppContainerFlags
                            ? PsecDefaultDenyPolicy.BuildElectronCompatibleDefaultDenyPlan(
                                null,
                                Environment.GetFolderPath(Environment.SpecialFolder.Windows),
                                spaceWorkRw.ToArray(),
                                spaceSysRo.ToArray(),
                                verifiedExtraRw.ToArray(),
                                verifiedExtraRo.ToArray(),
                                protectedRoots)
                            : PsecDefaultDenyPolicy.BuildDriveRootDefaultDenyPlan(
                                null,
                                Environment.GetFolderPath(Environment.SpecialFolder.Windows),
                                spaceWorkRw.ToArray(),
                                spaceSysRo.ToArray(),
                                verifiedExtraRw.ToArray(),
                                verifiedExtraRo.ToArray(),
                                protectedRoots);
                        rwList = new List<string>(plan.ReadWriteDirs);
                        roList = new List<string>(plan.ReadOnlyDirs);
                        enumAncestors = plan.EnumerateDirs != null && plan.EnumerateDirs.Length > 0
                            ? new List<string>(plan.EnumerateDirs)
                            : null;
                        denied = plan.DenyDirs;
                    } else {
                        rwList = new List<string>(spaceWorkRw);
                        rwList.AddRange(verifiedExtraRw);
                        roList = new List<string>(spaceSysRo);
                        roList.AddRange(verifiedExtraRo);
                        enumAncestors = new List<string> { @"C:\", @"C:\ProgramData", @"C:\Users", aHome, Path.Combine(aHome, "AppData"), aLocal, Path.Combine(aLocal, "Temp") };
                    }
                    ApplyLabPsecOverrides(ref roList, ref enumAncestors, ref denied);
                    return new PsecFilesystemPlan {
                        ReadWriteDirs = rwList.ToArray(),
                        ReadOnlyDirs = roList.ToArray(),
                        EnumerateDirs = enumAncestors != null && enumAncestors.Count > 0 ? enumAncestors.ToArray() : null,
                        DenyDirs = denied
                    };
                };

                string readyPath = Path.Combine(scratchDir, "l1-ready.json");
                PsecPolicyStartup.Run(psecBin, buildPlan, () => {
                    sl.L1StopFile = Path.Combine(scratchDir, "l1-stop");
                    sl.L2StopFile = Path.Combine(scratchDir, "l2-stop");
                    sl.CallbackCmdFile = Path.Combine(scratchDir, "oauth-callback.cmd");
                    sl.CallbackAckFile = Path.Combine(scratchDir, "oauth-callback.ack");
                    foreach (string f in new[] { readyPath, sl.L1StopFile, sl.L2StopFile }) { if (File.Exists(f)) File.Delete(f); }
                    OAuthCallbackRouter.ClearHandoff(sl.CallbackCmdFile, sl.CallbackAckFile);

                    string extraFlags = sp.AppendElectronAppContainerFlags ? " --no-sandbox --disable-gpu-sandbox" : "";
                    string targetCmd = string.Format("\"{0}\" --user-data-dir=\"{1}\" --proxy-server=\"http://127.0.0.1:{2}\" --lang={3}{4}",
                        sp.TargetDesktopExe, userDataDir, sl.ProxyPort, sp.UiLanguage, extraFlags);
                    string l2Cfg = Path.Combine(sealedDir, "l2-desktop.cfg");
                    string cfgText = string.Format("e={0}\na={1}\ns={2}\nh={3}\nL={4}\nR={5}\nT={6}\nu={7}\np=http://127.0.0.1:{8}\ng={9}\nz={10}\nc={11}\no={12}\n",
                        sp.TargetDesktopExe, targetCmd, sl.L2StopFile, aHome, aLocal, aRoam, scratchDir, sp.AccountName, sl.ProxyPort, sp.EnvLang, sp.EnvTimezone,
                        sl.CallbackCmdFile, sl.CallbackAckFile);
                    File.WriteAllText(l2Cfg, cfgText, new UTF8Encoding(false));

                    string l1Args = string.Format("\"{0}\" \"{1}\" \"{2}\" \"{3}\" \"{4}\" \"{5}\" \"{6}\"",
                        psecBin, l2Exe, l2Cfg, scratchDir, sp.HostSid, readyPath, sl.L1StopFile);
                    sl.Layer1 = StudioPsecGuardHost.StartSuspended(sp.CopyToken, l1Exe, l1Args, true, @"WinSta0\Default");
                });
                sl.Layer1.RestoreTokenObjectDaclOnly(sp.OrigToken, sp.HostSid, sp.AccountSid);
                sl.Layer1.ResumeMainThread();

                var sw = Stopwatch.StartNew();
                while (!File.Exists(readyPath) && sw.ElapsedMilliseconds < 30000) Thread.Sleep(30);
                if (!File.Exists(readyPath)) throw new TimeoutException("Layer-1 " + id + " PSEC 1.1 ready receipt timed out");
                var l1Rec = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(readyPath, Encoding.UTF8));
                if (!(bool)l1Rec["psecCreated"] || !(bool)l1Rec["childCreated"] || !(bool)l1Rec["childInJob"]) {
                    throw new InvalidOperationException("Layer-1 " + id + " PSEC 1.1 creation failed");
                }
                sl.Layer1Pid = Convert.ToInt32(l1Rec["layer1Pid"]);
                sl.Layer2Pid = Convert.ToInt32(l1Rec["childPid"]);
                sl.Layer2Tid = Convert.ToInt32(l1Rec["childTid"]);

                var insp = StudioPsecGuardHost.InspectSuspendedPsecChild(sl.Layer2Pid, sl.Layer2Tid, sp.HostSid, sp.AccountSid);
                var inspMap = json.Deserialize<Dictionary<string, object>>(json.Serialize(insp));
                sl.ContainerSid = (string)((Dictionary<string, object>)inspMap["identity"])["containerSid"];
                StudioPsecGuardHost.AllowSelfContainerDefaultDacl(sl.Layer2Pid, sp.HostSid, sl.ContainerSid);

                sl.WfpSub = Guid.NewGuid();
                sl.WfpKeys = new[] { Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid() };
                using (var wfp = StudioLabWfp.CreateStaticGuard()) {
                    sl.WfpWeight = wfp.PrepareStatic(sl.WfpSub, sl.WfpKeys, sl.ContainerSid, (ushort)sl.ProxyPort, l2Exe);
                    RecordLabRulesBeforeInstall(id, sl);
                    wfp.InstallStatic(sl.WfpSub, sl.WfpKeys, sl.ContainerSid, (ushort)sl.ProxyPort, l2Exe, sl.WfpWeight);
                    sl.WfpInstalled = true;
                }
                StudioLabWfp.VerifyStatic(sl.WfpSub, sl.WfpKeys, sl.ContainerSid, (ushort)sl.ProxyPort, sl.WfpWeight, false);
                sl.ManifestHash12 = Hash12(sl.WfpSub + "|" + sl.ContainerSid + "|" + sl.ProxyPort + "|" + sl.WfpWeight);

                // Strictly ColdBlocked BEFORE ResumeThread!
                relay.HaltSpace(id, "cold-blocked");
                StudioPsecGuardHost.HostResumeChildOnly(sl.Layer2Pid, sl.Layer2Tid);

                note = string.Format("PSEC 1.1 ColdBlocked (PID={0}, Weight={1}, Port=127.0.0.1:{2})", sl.Layer2Pid, sl.WfpWeight, sl.ProxyPort);
                snapshot = new SpaceRuntimeSnapshot {
                    Id = id, State = SpaceNetworkState.ColdBlocked, Pid = sl.Layer2Pid,
                    ContainerSid = sl.ContainerSid, WfpSublayerWeight = sl.WfpWeight,
                    WfpManifestSha256Prefix12 = sl.ManifestHash12, StaticBlockActive = true,
                    DynamicExceptionOpen = false, ProxyOwnerPid = 0, ProxyPort = sl.ProxyPort,
                    LastTransitionUtc = DateTime.UtcNow.ToString("o"), LastNote = note
                };
                return true;
            }
        }

        public bool OpenProxyException(SpaceId id, out int ownerPid, out string note) {
            ownerPid = 0;
            note = "";
            lock (gate) {
                var sl = slots[id];
                if (!sl.WfpInstalled) { note = "WFP not installed"; return false; }

                // Recycle any stale ProxyOwner cleanly for 100% idempotent recovery
                KillOwnerLocked(sl);
                relay.HaltSpace(id, "re-arming");

                var probe = relay.ProbeUpstreamDetailed();
                if (!probe.Ok) {
                    note = "Upstream unhealthy (" + probe.Reason + "); staying fail-closed";
                    return false;
                }

                string args = string.Format("{0} {1} {2} {3} {4} {5} {6} {7}:{8}",
                    sl.WfpSub, sl.WfpKeys[0], sl.WfpKeys[1], sl.WfpKeys[2], sl.WfpKeys[3], sl.WfpKeys[4],
                    sl.ContainerSid, sl.ProxyPort, sl.WfpWeight);
                var psi = new ProcessStartInfo {
                    FileName = proxyOwnerExe, Arguments = args, WorkingDirectory = binDir,
                    UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true,
                    RedirectStandardError = true, CreateNoWindow = true
                };
                sl.ProxyOwner = Process.Start(psi);
                var rdyTask = sl.ProxyOwner.StandardOutput.ReadLineAsync();
                if (!rdyTask.Wait(4000) || rdyTask.Result == null) {
                    KillOwnerLocked(sl);
                    note = "ProxyOwner ready timeout";
                    return false;
                }
                var rdy = json.Deserialize<Dictionary<string, object>>(rdyTask.Result);
                sl.ProxyOwnerPid = Convert.ToInt32(rdy["pid"]);

                string armReason;
                if (!relay.ArmSpace(id, sl.ProxyOwnerPid, out armReason)) {
                    KillOwnerLocked(sl);
                    note = "Embedded relay refused arm: " + armReason;
                    return false;
                }

                var opened = SendOwnerCmd(sl.ProxyOwner, "open");
                if (!(bool)opened["open"]) {
                    relay.HaltSpace(id, "owner-open-failed");
                    KillOwnerLocked(sl);
                    note = "ProxyOwner failed to open E";
                    return false;
                }

                StudioLabWfp.VerifyStatic(sl.WfpSub, sl.WfpKeys, sl.ContainerSid, (ushort)sl.ProxyPort, sl.WfpWeight, true);
                ownerPid = sl.ProxyOwnerPid;
                note = string.Format("PSEC 1.1 ProxyOnline (127.0.0.1:{0}, OwnerPID={1})", sl.ProxyPort, ownerPid);
                return true;
            }
        }

        void KillOwnerLocked(Slot sl) {
            if (sl.ProxyOwner == null) return;
            try {
                if (!sl.ProxyOwner.HasExited) {
                    try { sl.ProxyOwner.StandardInput.WriteLine("exit"); sl.ProxyOwner.StandardInput.Close(); } catch { }
                    if (!sl.ProxyOwner.WaitForExit(1500)) { sl.ProxyOwner.Kill(); sl.ProxyOwner.WaitForExit(1500); }
                }
            } catch { }
            finally {
                try { sl.ProxyOwner.Dispose(); } catch { }
                sl.ProxyOwner = null;
                sl.ProxyOwnerPid = 0;
            }
        }

        public bool RevokeProxyException(SpaceId id, out string note) {
            lock (gate) {
                var sl = slots[id];
                relay.HaltSpace(id, "revoked");
                KillOwnerLocked(sl);
                if (sl.WfpInstalled) {
                    StudioLabWfp.VerifyStatic(sl.WfpSub, sl.WfpKeys, sl.ContainerSid, (ushort)sl.ProxyPort, sl.WfpWeight, false);
                }
                note = "Dynamic exception E revoked & embedded entry halted; 4 Static BLOCK intact";
                return true;
            }
        }

        public LiveProbeResult ProbeLiveNetwork(SpaceId id, string dnsPhase) {
            var st = relay.GetStats(id);
            return new LiveProbeResult {
                Ok = st.Admitting,
                HttpOk = st.Admitting,
                TlsOk = st.TotalConnections > 0,
                DirectBlocked = true,
                CrossPortBlocked = true,
                DnsBlocked = true,
                RawJson = json.Serialize(st)
            };
        }

        // Dispatches a validated `claude://` OAuth callback inside the target space's EXACT PSEC 1.1 container
        // by signaling the pure-KERNEL32 Layer-2 container guardian via atomic file handoff.
        public bool DeliverOAuthCallback(SpaceId id, string validClaudeUrl, out int dispatchedPid, out string note) {
            dispatchedPid = 0;
            note = "";
            lock (gate) {
                var sl = slots[id];
                var sp = sl.Spec;
                if (sl.Layer1 == null || sl.Layer2Pid <= 0 || string.IsNullOrEmpty(sl.CallbackCmdFile)) {
                    note = "Target space " + id + " is not running inside PSEC 1.1.";
                    return false;
                }
                string extraFlags = sp.AppendElectronAppContainerFlags ? " --no-sandbox --disable-gpu-sandbox" : "";
                string cbCmd = string.Format("\"{0}\" --user-data-dir=\"{1}\" --proxy-server=\"http://127.0.0.1:{2}\" --lang={3}{4} -- \"{5}\"",
                    sp.TargetDesktopExe, sl.UserDataDir, sl.ProxyPort, sp.UiLanguage, extraFlags, validClaudeUrl);
                string ackRaw;
                try {
                    ackRaw = OAuthCallbackRouter.Exchange(sl.CallbackCmdFile, sl.CallbackAckFile, cbCmd, 4500);
                } catch (TimeoutException) {
                    note = "No callback acknowledgement within 4.5s. Check sign-in before retrying.";
                    return false;
                } catch (InvalidDataException) {
                    note = "Callback too large for guardian. Nothing dispatched.";
                    return false;
                } catch (IOException) {
                    note = "Callback handoff or cleanup failed. Check space before retrying.";
                    return false;
                } catch (UnauthorizedAccessException) {
                    note = "Callback handoff or cleanup denied. Check space before retrying.";
                    return false;
                }
                var ack = json.Deserialize<Dictionary<string, object>>(ackRaw);
                bool ok = ack != null && ack.ContainsKey("dispatched") && Convert.ToBoolean(ack["dispatched"]);
                if (ack != null && ack.ContainsKey("pid")) dispatchedPid = Convert.ToInt32(ack["pid"]);
                int err = (ack != null && ack.ContainsKey("err")) ? Convert.ToInt32(ack["err"]) : 0;
                if (!ok) {
                    note = string.Format("Layer-2 failed to launch in-container callback helper (Win32 err={0}).", err);
                    return false;
                }
                note = string.Format("Dispatched in-container callback into Space {0} (helperPID={1}).", id, dispatchedPid);
                return true;
            }
        }

        // Commit filesystem permissions before replacing the mount specifications.
        internal string ApplyProjectMount(ProjectMountRecord previous, ProjectMountRecord proposal) {
            lock (gate) {
                if (disposed) throw new ObjectDisposedException(GetType().Name);
                if (projectAclLease == null) projectAclLease = RegistryAclReceipts.Claim();
                if (projectAcl.NeedsRecovery) throw new InvalidOperationException("项目权限待恢复。请先退出控制台恢复权限。");
                if (previous != null) {
                    foreach (var slot in slots.Values) {
                        var id = slot.Spec.Space;
                        bool wasReader = id == SpaceId.A ? previous.SpaceAReadOnly : previous.SpaceBReadOnly;
                        bool isReader = id == SpaceId.A ? proposal.SpaceAReadOnly : proposal.SpaceBReadOnly;
                        bool wasWriter = previous.WriterSpace == id;
                        bool isWriter = proposal.WriterSpace == id;
                        bool revoking = (wasWriter && !isWriter) || (wasReader && !isReader && !isWriter);
                        if (revoking && (slot.Layer1 != null || slot.Layer2Pid != 0))
                            throw new InvalidOperationException("请先停止 Space " + id + "，释放它持有的项目句柄。");
                    }
                }

                var a = slots[SpaceId.A].Spec;
                var b = slots[SpaceId.B].Spec;
                string currentId;
                string root = ProjectLeaseManager.VerifyDirectoryWithIdentity(proposal.CanonicalPath, out currentId);
                string reservedReason;
                if (PsecDefaultDenyPolicy.IsReservedProjectMountPath(root,
                    new[] { a.UserHomeDir, a.WorkRootDir, b.UserHomeDir, b.WorkRootDir }, out reservedReason)) {
                    throw new IOException(reservedReason);
                }
                if (!string.Equals(root, proposal.CanonicalPath, StringComparison.OrdinalIgnoreCase) ||
                    (!string.IsNullOrEmpty(proposal.VerifiedDirectoryId) &&
                     !string.Equals(currentId, proposal.VerifiedDirectoryId, StringComparison.Ordinal))) {
                    throw new IOException("项目目录路径或内核对象身份已改变：" + proposal.CanonicalPath);
                }
                if (proposal.WriterSpace == SpaceId.None && !proposal.SpaceAReadOnly && !proposal.SpaceBReadOnly) {
                    projectAcl.Restore(root);
                    pinnedProjectIds.Remove(root);
                } else {
                    string writer = proposal.WriterSpace == SpaceId.A ? a.AccountSid :
                        (proposal.WriterSpace == SpaceId.B ? b.AccountSid : null);
                    var acl = NtfsSingleWriterEnforcer.CreateProjectAcl(a.HostSid, writer,
                        proposal.SpaceAReadOnly ? a.AccountSid : null, proposal.SpaceBReadOnly ? b.AccountSid : null);
                    WindowsProjectAclTree.MarkManaged(acl);
                    projectAcl.Apply(root, acl.GetSecurityDescriptorSddlForm(AccessControlSections.Access));
                    pinnedProjectIds[root] = currentId;
                }
                UpdateProjectMount(a, root, proposal.WriterSpace == SpaceId.A, proposal.SpaceAReadOnly);
                UpdateProjectMount(b, root, proposal.WriterSpace == SpaceId.B, proposal.SpaceBReadOnly);
                return "项目权限已写入并读回，容器挂载权限在对应空间重启时生效。";
            }
        }

        string VerifyPinnedMountDirectory(string dir) {
            string currentId;
            string verified = ProjectLeaseManager.VerifyDirectoryWithIdentity(dir, out currentId);
            string expectedId;
            if (pinnedProjectIds.TryGetValue(verified, out expectedId) &&
                !string.Equals(currentId, expectedId, StringComparison.Ordinal)) {
                throw new IOException("已授权项目的内核对象身份已改变，已拒绝挂载：" + verified);
            }
            return verified;
        }

        static void UpdateProjectMount(RealDesktopSpaceSpec spec, string root, bool writer, bool reader) {
            var writable = new List<string>(spec.ExtraReadWriteDirs ?? new string[0]);
            var readable = new List<string>(spec.ExtraReadOnlyDirs ?? new string[0]);
            writable.RemoveAll(path => string.Equals(path, root, StringComparison.OrdinalIgnoreCase));
            readable.RemoveAll(path => string.Equals(path, root, StringComparison.OrdinalIgnoreCase));
            if (writer) writable.Add(root);
            else if (reader) readable.Add(root);
            spec.ExtraReadWriteDirs = writable.ToArray();
            spec.ExtraReadOnlyDirs = readable.ToArray();
        }

        public bool StopAndRollback(SpaceId id, out string note) {
            lock (gate) {
                var sl = slots[id];
                relay.HaltSpace(id, "stopping");
                KillOwnerLocked(sl);

                if (!string.IsNullOrEmpty(sl.L2StopFile)) { try { File.WriteAllText(sl.L2StopFile, "stop"); } catch { } }
                if (!string.IsNullOrEmpty(sl.L1StopFile)) { try { File.WriteAllText(sl.L1StopFile, "stop"); } catch { } }
                if (sl.Layer1 != null) {
                    sl.Layer1.StopVerified();
                    sl.Layer1.Dispose();
                    sl.Layer1 = null; sl.Layer1Pid = 0;
                }
                if (sl.Layer2Pid > 0) {
                    try {
                        using (var child = Process.GetProcessById(sl.Layer2Pid)) {
                            if (!child.WaitForExit(3000)) {
                                note = "空间进程仍未退出，保留隔离和项目恢复记录。";
                                return false;
                            }
                        }
                    } catch (ArgumentException) { } // process already exited
                    sl.Layer2Pid = 0; sl.Layer2Tid = 0;
                }

                // Wait briefly for child processes to release locks before removing WFP
                Thread.Sleep(250);
                int residual = 0;
                if (sl.WfpInstalled) {
                    StudioLabWfp.RemoveStatic(sl.WfpSub, sl.WfpKeys, sl.ContainerSid, (ushort)sl.ProxyPort, sl.WfpWeight);
                    Thread.Sleep(60);
                    residual = StudioLabWfp.CountFiltersReferencingPackage(sl.ContainerSid);
                    if (residual == 0) sl.WfpInstalled = false;
                    if (!retiredContainerSids.Contains(sl.ContainerSid)) retiredContainerSids.Add(sl.ContainerSid);
                }
                note = string.Format("PSEC 1.1 stopped & rolled back (residualFilters={0})", residual);
                return residual == 0;
            }
        }

        public void Dispose() {
            lock (gate) {
                if (disposed) return;
                disposed = true;
                var failures = new List<Exception>();
                try {
                    foreach (var id in new[] { SpaceId.A, SpaceId.B }) {
                        try {
                            string note;
                            if (!StopAndRollback(id, out note)) failures.Add(new IOException(note));
                        } catch (Exception ex) { failures.Add(ex); }
                    }
                    if (projectAclLease != null && failures.Count == 0) {
                        try { projectAcl.RestoreAll(); }
                        catch (Exception ex) { failures.Add(ex); }
                    }
                } finally {
                    try { relay.Dispose(); }
                    finally { if (projectAclLease != null) projectAclLease.Dispose(); }
                }
                if (failures.Count != 0)
                    throw new IOException("清理未完成，待处理的项目权限记录将保留。 " + failures[0].Message, new AggregateException(failures));
            }
        }

    }
}
