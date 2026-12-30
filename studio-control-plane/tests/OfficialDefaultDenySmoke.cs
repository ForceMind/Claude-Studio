using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using ClaudeStudio.ControlPlane;

// Disposable, strictly zero-egress offline smoke of Official Claude Desktop (read-only staged copy)
// directly exercising the PRODUCTION EnableDriveRootDefaultDeny = true path (Electron ancestor-split default-deny:
// whole-drive fs_deny on non-system drives, strict ancestor fs_enumerate + sibling fs_deny on C:\, C:\Windows RO).
// Zero external internet egress, zero real accounts/emails, zero port 10810, zero WindowsApps modifications, 100% rollback.
// under production EnableDriveRootDefaultDeny = true (all mounted local drives in fs_deny, C:\Windows RO).
// Zero external internet egress, zero real accounts/emails, zero port 10810, zero WindowsApps modifications, 100% rollback.
static class OfficialDefaultDenySmoke {
    [DllImport("user32.dll")]
    static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetClassNameW(IntPtr hwnd, StringBuilder sb, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowTextW(IntPtr hwnd, StringBuilder sb, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc cb, IntPtr lParam);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool QueryFullProcessImageName(IntPtr proc, int flags, StringBuilder path, ref int size);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr h);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool OpenProcessToken(IntPtr proc, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetTokenInformation(IntPtr token, int category, IntPtr data, int size, out int required);

    static string[] ReadPsecPaths(byte[] data, int slot) {
        if (Encoding.ASCII.GetString(data, 4, 4) != "PSEC") throw new InvalidDataException("Missing PSEC header");
        int table = BitConverter.ToInt32(data, 0);
        int vtable = table - BitConverter.ToInt32(data, table);
        int offset = BitConverter.ToUInt16(data, vtable + 4 + 2 * slot);
        if (offset == 0) return new string[0];
        int field = table + offset;
        int vector = field + BitConverter.ToInt32(data, field);
        int count = BitConverter.ToInt32(data, vector);
        var paths = new string[count];
        for (int i = 0; i < count; ++i) {
            int cell = vector + 4 + 4 * i;
            int pos = cell + BitConverter.ToInt32(data, cell);
            paths[i] = Encoding.UTF8.GetString(data, pos + 4, BitConverter.ToInt32(data, pos));
        }
        return paths;
    }

    static string ReadTokenSid(IntPtr token, int category) {
        int req;
        GetTokenInformation(token, category, IntPtr.Zero, 0, out req);
        if (req < IntPtr.Size || req > 65536) return null;
        IntPtr buf = Marshal.AllocHGlobal(req);
        try {
            if (!GetTokenInformation(token, category, buf, req, out req)) return null;
            IntPtr sid = Marshal.ReadIntPtr(buf);
            return sid == IntPtr.Zero ? null : new SecurityIdentifier(sid).Value;
        } finally { Marshal.FreeHGlobal(buf); }
    }

    static List<int> FindContainerClaudePids(string stagedExe, string expectedContainerSid) {
        var pids = new List<int>();
        string fullTarget = Path.GetFullPath(stagedExe);
        foreach (var p in Process.GetProcessesByName("claude")) {
            try {
                IntPtr h = OpenProcess(0x1000, false, p.Id);
                if (h == IntPtr.Zero) continue;
                try {
                    var sb = new StringBuilder(1024);
                    int len = sb.Capacity;
                    if (!QueryFullProcessImageName(h, 0, sb, ref len)) continue;
                    if (!string.Equals(Path.GetFullPath(sb.ToString()), fullTarget, StringComparison.OrdinalIgnoreCase)) continue;
                    IntPtr tok;
                    if (!OpenProcessToken(h, 8, out tok)) continue;
                    try {
                        string csid = ReadTokenSid(tok, 31);
                        if (string.Equals(csid, expectedContainerSid, StringComparison.Ordinal)) pids.Add(p.Id);
                    } finally { CloseHandle(tok); }
                } finally { CloseHandle(h); }
            } catch { } finally { p.Dispose(); }
        }
        return pids;
    }

    static object InspectWindowsForPids(HashSet<int> pidSet, string stageDir, out bool hasErrorDialog) {
        int totalHwnds = 0, visibleHwnds = 0;
        bool errDlg = false;
        var items = new List<object>();
        EnumWindows((hwnd, _) => {
            int pid;
            GetWindowThreadProcessId(hwnd, out pid);
            if (pidSet.Contains(pid)) {
                totalHwnds++;
                bool vis = IsWindowVisible(hwnd);
                if (vis) visibleHwnds++;
                var cls = new StringBuilder(128);
                var txt = new StringBuilder(256);
                GetClassNameW(hwnd, cls, cls.Capacity);
                GetWindowTextW(hwnd, txt, txt.Capacity);
                string clsStr = cls.ToString();
                string titleStr = SanitizeLogLine(txt.ToString(), stageDir);
                var childTexts = new List<string>();
                if (string.Equals(clsStr, "#32770", StringComparison.Ordinal)) {
                    if (vis) errDlg = true;
                    EnumChildWindows(hwnd, (ch, __) => {
                        var ctxt = new StringBuilder(512);
                        GetWindowTextW(ch, ctxt, ctxt.Capacity);
                        string s = SanitizeLogLine(ctxt.ToString(), stageDir);
                        if (s.Length > 0 && !childTexts.Contains(s) && childTexts.Count < 16) childTexts.Add(s);
                        return true;
                    }, IntPtr.Zero);
                    try {
                        var root = AutomationElement.FromHandle(hwnd);
                        if (root != null) {
                            var all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
                            for (int i = 0; i < all.Count && childTexts.Count < 24; i++) {
                                string nm = SanitizeLogLine(all[i].Current.Name ?? "", stageDir);
                                if (nm.Length > 0 && !childTexts.Contains(nm)) childTexts.Add(nm);
                                object vp;
                                if (all[i].TryGetCurrentPattern(ValuePattern.Pattern, out vp)) {
                                    string vv = SanitizeLogLine(((ValuePattern)vp).Current.Value ?? "", stageDir);
                                    if (vv.Length > 0 && !childTexts.Contains(vv)) childTexts.Add(vv);
                                }
                            }
                        }
                    } catch { }
                }
                items.Add(new {
                    visible = vis,
                    className = clsStr,
                    title = titleStr,
                    dialogTexts = childTexts
                });
            }
            return true;
        }, IntPtr.Zero);
        hasErrorDialog = errDlg;
        return new { totalHwnds, visibleHwnds, hasErrorDialog = errDlg, items };
    }

    static List<string> ListRelativeEntries(string dir) {
        var list = new List<string>();
        try {
            if (!Directory.Exists(dir)) return list;
            foreach (string entry in Directory.GetFileSystemEntries(dir)) {
                list.Add(Path.GetFileName(entry) + (Directory.Exists(entry) ? "/" : ""));
                if (list.Count >= 30) break;
            }
            list.Sort(StringComparer.OrdinalIgnoreCase);
        } catch { }
        return list;
    }

    static string SanitizeLogLine(string line, string stageDir) {
        if (string.IsNullOrEmpty(line)) return "";
        string s = line.Trim();
        if (!string.IsNullOrEmpty(stageDir)) s = s.Replace(stageDir, "<STAGE>");
        s = System.Text.RegularExpressions.Regex.Replace(s, @"(?i)C:\\Users\\ClaudeStudioLab[AB][^\\\s""']*", "<LAB_PROFILE>");
        s = System.Text.RegularExpressions.Regex.Replace(s, @"(?i)C:\\Users\\[^\\\s""']+", "<USER_DIR>");
        s = System.Text.RegularExpressions.Regex.Replace(s, @"S-1-5-21-[0-9\-]+", "<SID>");
        if (s.Length > 220) s = s.Substring(0, 220) + "...";
        return s;
    }

    static object ReadSanitizedLogSnippets(string profileDir, string userDataDir, string stageDir) {
        var summaries = new List<string>();
        var sampleErrors = new List<string>();
        var dirs = new[] {
            userDataDir,
            Path.Combine(profileDir, @"AppData\Roaming\Claude"),
            Path.Combine(profileDir, @"AppData\Local\Claude")
        };
        foreach (string logDir in dirs) {
            try {
                if (!Directory.Exists(logDir)) continue;
                foreach (string f in Directory.GetFiles(logDir, "*.log", SearchOption.AllDirectories)) {
                    string name = Path.GetFileName(f);
                    string text = "";
                    try {
                        using (var fs = new FileStream(f, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                        using (var sr = new StreamReader(fs, Encoding.UTF8))
                            text = sr.ReadToEnd();
                    } catch { continue; }
                    int lines = 0, eacces = 0, enoent = 0, errLines = 0;
                    foreach (string rawLine in text.Split('\n')) {
                        lines++;
                        bool isEacces = rawLine.IndexOf("EACCES", StringComparison.OrdinalIgnoreCase) >= 0 ||
                            rawLine.IndexOf("Access is denied", StringComparison.OrdinalIgnoreCase) >= 0 ||
                            rawLine.IndexOf("EPERM", StringComparison.OrdinalIgnoreCase) >= 0;
                        bool isEnoent = rawLine.IndexOf("ENOENT", StringComparison.OrdinalIgnoreCase) >= 0;
                        bool isErr = rawLine.IndexOf("[error]", StringComparison.OrdinalIgnoreCase) >= 0;
                        if (isEacces) eacces++;
                        if (isEnoent) enoent++;
                        if (isErr) errLines++;
                        if ((isEacces || isEnoent || isErr) && sampleErrors.Count < 12) {
                            string clean = SanitizeLogLine(rawLine, stageDir);
                            if (clean.Length > 0 && !sampleErrors.Contains(clean)) sampleErrors.Add(clean);
                        }
                    }
                    summaries.Add(string.Format("{0}: lines={1} err={2} eacces={3} enoent={4}", name, lines, errLines, eacces, enoent));
                }
            } catch { }
        }
        return new { summaries, sampleErrors };
    }

    static int Main(string[] args) {
        if (args.Length < 1) {
            Console.Error.WriteLine("Usage: OfficialDefaultDenySmoke.exe <reportPath> [--strict-allowlist]");
            return 2;
        }
        string reportPath = args[0];
        bool strictAllowlist = args.Any(a => string.Equals(a, "--strict-allowlist", StringComparison.OrdinalIgnoreCase));
        if (!SpaceAccountProvisioner.IsCurrentProcessElevated()) {
            Console.Error.WriteLine("Must run elevated.");
            return 3;
        }

        var checks = new Dictionary<string, bool>();
        var details = new Dictionary<string, object>();
        var hostCounts = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);
        var hostGate = new object();
        string errorMsg = null;
        string stageDirSeen = "";
        string[] observedContainerSids = new string[0];

        try {
            if (SpaceAccountProvisioner.UserExists("ClaudeStudioLabA") || SpaceAccountProvisioner.UserExists("ClaudeStudioLabB"))
                throw new InvalidOperationException("Temporary lab accounts already exist before smoke.");

            var cfg = new StudioUserConfig {
                LiveForwardUpstream = false,
                UpstreamPort = 0,
                EnableDriveRootDefaultDeny = true,
                BlockThirdPartyTelemetry = true,
                EnableStrictDomainAllowlist = strictAllowlist
            };

            string[] expectedDrives = PsecDefaultDenyPolicy.EnumerateLocalDriveRoots();
            string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            details["policyMode"] = "production-electron-ancestor-split-default-deny";
            details["strictAllowlistEnabled"] = strictAllowlist;
            details["expectedLocalDrives"] = expectedDrives;

            using (var host = LiveSessionHost.Start(LiveSessionMode.EphemeralLab, cfg)) {
                stageDirSeen = host.StagedAppDir;
                string stagedExe = Path.Combine(stageDirSeen, "claude.exe");
                details["claudeVersion"] = host.ClaudeInfo.Version;
                details["claudeSource"] = host.ClaudeInfo.SourceNote;
                details["zeroEgressTestMode"] = host.Backend.Relay.ZeroEgressTestMode;

                host.Backend.Relay.TargetHostObserver = (space, bareHost, blockReason) => {
                    lock (hostGate) {
                        string key = bareHost ?? "(unknown)";
                        Dictionary<string, object> row;
                        if (!hostCounts.TryGetValue(key, out row)) {
                            row = new Dictionary<string, object> {
                                { "host", key },
                                { "blockedReason", blockReason ?? "none" },
                                { "countA", 0 },
                                { "countB", 0 }
                            };
                            hostCounts[key] = row;
                        }
                        string col = space == SpaceId.A ? "countA" : "countB";
                        row[col] = (int)row[col] + 1;
                    }
                };

                var snapA = host.Engine.StartSpace(SpaceId.A);
                var snapB = host.Engine.StartSpace(SpaceId.B);

                // Independently verify psec-A.bin and psec-B.bin written by production EnableDriveRootDefaultDeny = true!
                bool policyAOk = false, policyBOk = false;
                foreach (var id in new[] { SpaceId.A, SpaceId.B }) {
                    string userData = host.Backend.GetUserDataDir(id);
                    string sealedDir = Path.Combine(Path.GetDirectoryName(userData), "sealed");
                    byte[] psec = File.ReadAllBytes(Path.Combine(sealedDir, "psec-" + id + ".bin"));
                    var deny = ReadPsecPaths(psec, 6);
                    var ro = ReadPsecPaths(psec, 5);
                    var en = ReadPsecPaths(psec, 8);
                    string sysRoot = Path.GetPathRoot(winDir);
                    bool otherDrivesDenied = expectedDrives
                        .Where(d => !string.Equals(d, sysRoot, StringComparison.OrdinalIgnoreCase))
                        .All(d => deny.Contains(d, StringComparer.OrdinalIgnoreCase));
                    string peerProfile = id == SpaceId.A ? @"C:\Users\ClaudeStudioLabB" : @"C:\Users\ClaudeStudioLabA";
                    string hostProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                    bool siblingsDenied = deny.Contains(peerProfile, StringComparer.OrdinalIgnoreCase) &&
                        deny.Contains(@"C:\Program Files", StringComparer.OrdinalIgnoreCase) &&
                        deny.Contains(@"C:\Program Files (x86)", StringComparer.OrdinalIgnoreCase) &&
                        (string.IsNullOrEmpty(hostProfile) || deny.Contains(hostProfile, StringComparer.OrdinalIgnoreCase));
                    bool ok = otherDrivesDenied && siblingsDenied &&
                        en.Contains(sysRoot, StringComparer.OrdinalIgnoreCase) &&
                        ro.Contains(winDir, StringComparer.OrdinalIgnoreCase);
                    details["psecDenyCount" + id] = deny.Length;
                    details["psecEnumCount" + id] = en.Length;
                    if (id == SpaceId.A) policyAOk = ok; else policyBOk = ok;
                }
                checks["psecDriveRootDefaultDenyVerified"] = policyAOk && policyBOk;

                // Observe offline cold startup for 20 seconds (zero external egress!)
                Thread.Sleep(10000);
                int pidsA10 = FindContainerClaudePids(stagedExe, snapA.ContainerSid).Count;
                int pidsB10 = FindContainerClaudePids(stagedExe, snapB.ContainerSid).Count;
                Thread.Sleep(10000);

                var pidsA = FindContainerClaudePids(stagedExe, snapA.ContainerSid);
                var pidsB = FindContainerClaudePids(stagedExe, snapB.ContainerSid);
                bool errDlgA, errDlgB;
                var winA = InspectWindowsForPids(new HashSet<int>(pidsA), stageDirSeen, out errDlgA);
                var winB = InspectWindowsForPids(new HashSet<int>(pidsB), stageDirSeen, out errDlgB);
                var statsA = host.Backend.Relay.GetStats(SpaceId.A);
                var statsB = host.Backend.Relay.GetStats(SpaceId.B);

                string udA = host.Backend.GetUserDataDir(SpaceId.A);
                string udB = host.Backend.GetUserDataDir(SpaceId.B);
                var udEntriesA = ListRelativeEntries(udA);
                var udEntriesB = ListRelativeEntries(udB);
                details["spaceA"] = new {
                    state = snapA.State.ToString(),
                    proxyPort = snapA.ProxyPort,
                    claudeProcessCountAt10s = pidsA10,
                    claudeProcessCountAt20s = pidsA.Count,
                    windows = winA,
                    relayTotalConnections = statsA.TotalConnections,
                    relayBlockedTelemetry = statsA.BlockedTelemetryConnections,
                    relayBlockedAllowlist = statsA.BlockedAllowlistConnections,
                    userDataEntries = udEntriesA,
                    roamingClaudeEntries = ListRelativeEntries(@"C:\Users\ClaudeStudioLabA\AppData\Roaming\Claude"),
                    localClaudeEntries = ListRelativeEntries(@"C:\Users\ClaudeStudioLabA\AppData\Local\Claude"),
                    logs = ReadSanitizedLogSnippets(@"C:\Users\ClaudeStudioLabA", udA, stageDirSeen)
                };
                details["spaceB"] = new {
                    state = snapB.State.ToString(),
                    proxyPort = snapB.ProxyPort,
                    claudeProcessCountAt10s = pidsB10,
                    claudeProcessCountAt20s = pidsB.Count,
                    windows = winB,
                    relayTotalConnections = statsB.TotalConnections,
                    relayBlockedTelemetry = statsB.BlockedTelemetryConnections,
                    relayBlockedAllowlist = statsB.BlockedAllowlistConnections,
                    userDataEntries = udEntriesB,
                    roamingClaudeEntries = ListRelativeEntries(@"C:\Users\ClaudeStudioLabB\AppData\Roaming\Claude"),
                    localClaudeEntries = ListRelativeEntries(@"C:\Users\ClaudeStudioLabB\AppData\Local\Claude"),
                    logs = ReadSanitizedLogSnippets(@"C:\Users\ClaudeStudioLabB", udB, stageDirSeen)
                };

                checks["zeroEgressModeActive"] = host.Backend.Relay.ZeroEgressTestMode &&
                    snapA.ProxyPort != StudioEngine.ReservedHostProxyPort &&
                    snapB.ProxyPort != StudioEngine.ReservedHostProxyPort &&
                    snapA.ContainerSid != snapB.ContainerSid;
                checks["dualOfficialClaudeAliveUnder4DriveDeny"] = pidsA.Count > 0 && pidsB.Count > 0 && !errDlgA && !errDlgB && udEntriesA.Count > 0 && udEntriesB.Count > 0;
                if (strictAllowlist) {
                    bool coreAllowed = false, nonAnthropicBlocked = true;
                    lock (hostGate) {
                        foreach (var row in hostCounts.Values) {
                            string h = (string)row["host"];
                            string r = (string)row["blockedReason"];
                            if (string.Equals(h, "claude.ai", StringComparison.OrdinalIgnoreCase) && r == "none") coreAllowed = true;
                            if (!h.EndsWith("anthropic.com", StringComparison.OrdinalIgnoreCase) &&
                                !h.EndsWith("claude.ai", StringComparison.OrdinalIgnoreCase) &&
                                !h.EndsWith("claude.com", StringComparison.OrdinalIgnoreCase) &&
                                !h.EndsWith("claudeusercontent.com", StringComparison.OrdinalIgnoreCase) &&
                                r == "none") nonAnthropicBlocked = false;
                        }
                    }
                    checks["strictAllowlistPolicyVerifiedOnOfficial"] = coreAllowed && nonAnthropicBlocked;
                }

                observedContainerSids = host.Backend.GetAllObservedContainerSids();
            }

            // Post-Dispose independent verification
            int residualWfp = 0;
            foreach (string csid in observedContainerSids) residualWfp += StudioLabWfp.CountFiltersReferencingPackage(csid);
            bool labAGone = !SpaceAccountProvisioner.UserExists("ClaudeStudioLabA") && !Directory.Exists(@"C:\Users\ClaudeStudioLabA");
            bool labBGone = !SpaceAccountProvisioner.UserExists("ClaudeStudioLabB") && !Directory.Exists(@"C:\Users\ClaudeStudioLabB");
            bool stageGone = string.IsNullOrEmpty(stageDirSeen) || !Directory.Exists(stageDirSeen);
            checks["fullZeroResidualRollback"] = residualWfp == 0 && labAGone && labBGone && stageGone;
            details["rollback"] = new { residualWfp, labAGone, labBGone, stageGone };
        } catch (Exception ex) {
            errorMsg = ex.ToString();
        }

        lock (hostGate) {
            details["observedAttemptedHosts"] = hostCounts.Values
                .OrderBy(r => (string)r["host"], StringComparer.OrdinalIgnoreCase)
                .ToArray();
        }

        bool allOk = errorMsg == null && checks.Count >= 4 && checks.Values.All(v => v);
        var rep = new Dictionary<string, object> {
            { "outcome", allOk ? "passed-official-default-deny-offline-smoke" : "failed-official-default-deny-offline-smoke" },
            { "utcFinished", DateTime.UtcNow.ToString("o") },
            { "error", errorMsg },
            { "checks", checks },
            { "details", details }
        };
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(reportPath)));
        File.WriteAllText(reportPath, new JavaScriptSerializer().Serialize(rep), new UTF8Encoding(false));
        return allOk ? 0 : 1;
    }
}
