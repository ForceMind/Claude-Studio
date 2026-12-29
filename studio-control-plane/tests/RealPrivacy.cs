using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using ClaudeStudio.ControlPlane;
using Fields = System.Collections.Generic.Dictionary<string, object>;
using FileLab = NetworkTwin.FileLab;

// Only linked into the real integration runner. The standard fault matrix remains independent.
public static partial class RealProxyIntegration {
    sealed class PrivacyLab {
        public readonly string Nonce, Prefix;
        public readonly Fields Markers = new Fields();
        public PrivacyLab(string nonce, string hostDir) {
            if (!Regex.IsMatch(nonce, @"\A[0-9a-f]{32}\z")) throw new ArgumentException("Invalid lab id");
            Nonce = nonce;
            Prefix = "studio-" + nonce.Substring(0, 16);
            string name = "ClaudeStudioPrivacy-" + nonce + "-";
            if (Path.GetFileName(hostDir) != name + "host") throw new ArgumentException("Unexpected host fixture");
            Markers["host"] = FileAt(hostDir);
            foreach (string key in new[] { "onlyA", "onlyB", "shared", "unmounted" })
                Markers[key] = FileAt(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), name + key));
        }
        public string FileAt(string dir) { return Path.Combine(dir, "privacy-" + Nonce + ".test"); }
        public string DirectoryFor(string key) { return Path.GetDirectoryName((string)Markers[key]); }
        public bool Intact() {
            return Markers.All(kv => File.ReadAllText((string)kv.Value, Encoding.UTF8) == Nonce + "-" + kv.Key);
        }
    }

    public static bool RunPrivacy(RealDesktopSpaceSpec a, RealDesktopSpaceSpec b, string binDir,
        string manifestDir, string reportDir, string nonce, string hostDir) {
        var lab = new PrivacyLab(nonce, hostDir);
        if (!ValidSpecs(a, b) || !lab.Intact() || a.AccountName != "CSProxyA" + nonce.Substring(0, 12) ||
            b.AccountName != "CSProxyB" + nonce.Substring(0, 12)) throw new InvalidOperationException("Wrong privacy fixtures");
        a.ExtraReadWriteDirs = new[] { lab.DirectoryFor("onlyA"), lab.DirectoryFor("shared") };
        b.ExtraReadWriteDirs = new[] { lab.DirectoryFor("onlyB") };
        b.ExtraReadOnlyDirs = new[] { lab.DirectoryFor("shared") };
        return RunCore(a, b, binDir, manifestDir, reportDir, true, lab);
    }

    public static bool RunMinimalPolicy(RealDesktopSpaceSpec a, RealDesktopSpaceSpec b, string binDir,
        string manifestDir, string reportDir, string nonce, string extRoot) {
        return RunFileLab(a, b, binDir, manifestDir, reportDir, nonce, true, false, true, extRoot, true);
    }

    public static bool RunDefaultDeny(RealDesktopSpaceSpec a, RealDesktopSpaceSpec b, string binDir,
        string manifestDir, string reportDir, string nonce, string extRoot) {
        return RunFileLab(a, b, binDir, manifestDir, reportDir, nonce, true, false, true, extRoot, false);
    }

    public static bool RunPathGuard(RealDesktopSpaceSpec a, RealDesktopSpaceSpec b, string binDir,
        string manifestDir, string reportDir, string nonce) {
        return RunFileLab(a, b, binDir, manifestDir, reportDir, nonce, true, true, false, null, false);
    }

    public static bool RunChildGrant(RealDesktopSpaceSpec a, RealDesktopSpaceSpec b, string binDir,
        string manifestDir, string reportDir, string nonce) {
        return RunFileLab(a, b, binDir, manifestDir, reportDir, nonce, true, false, false, null, false);
    }

    public static bool RunDenyPaths(RealDesktopSpaceSpec a, RealDesktopSpaceSpec b, string binDir,
        string manifestDir, string reportDir, string nonce) {
        return RunFileLab(a, b, binDir, manifestDir, reportDir, nonce, false, false, false, null, false);
    }

    static bool RunFileLab(RealDesktopSpaceSpec a, RealDesktopSpaceSpec b, string binDir,
        string manifestDir, string reportDir, string nonce, bool childGrant, bool pathGuard, bool defaultDeny, string extRoot, bool minimalPolicy) {
        if (!Regex.IsMatch(nonce, @"\A[0-9a-f]{32}\z") || !ValidSpecs(a, b) ||
            a.AccountName != "CSProxyA" + nonce.Substring(0, 12) || b.AccountName != "CSProxyB" + nonce.Substring(0, 12))
            throw new InvalidOperationException("Invalid file lab accounts");
        var lab = new FileLab(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), nonce, childGrant, pathGuard, defaultDeny, extRoot, minimalPolicy);
        foreach (string key in lab.Keys) {
            string dir = lab.Dir(key);
            if ((File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0 ||
                File.ReadAllText(Path.Combine(dir, "privacy-" + nonce + ".test")) != nonce + "-" + key)
                throw new InvalidDataException("Unexpected file fixture");
        }
        a.ExtraReadWriteDirs = minimalPolicy
            ? new[] { lab.Dir("onlyA"), lab.Dir("shared"), lab.Dir("extAllowedA"), lab.Dir("psecRoOnly") }
            : defaultDeny
                ? new[] { lab.Dir("onlyA"), lab.Dir("shared"), lab.Dir("extAllowedA") }
                : new[] { lab.Dir("onlyA"), lab.Dir("shared") };
        b.ExtraReadWriteDirs = (defaultDeny || minimalPolicy)
            ? new[] { lab.Dir("onlyB"), lab.Dir("extAllowedB") }
            : new[] { lab.Dir("onlyB") };
        b.ExtraReadOnlyDirs = minimalPolicy
            ? new[] { lab.Dir("shared"), lab.Dir("psecRoOnly") }
            : new[] { lab.Dir("shared") };
        if (minimalPolicy) {
            // Exercise the REAL production EnableDriveRootDefaultDeny path (zero lab PSEC override!).
            a.EnableDriveRootDefaultDeny = true;
            b.EnableDriveRootDefaultDeny = true;
        }
        return RunCore(a, b, binDir, manifestDir, reportDir, false, null, lab);
    }

    // Decode the submitted FlatBuffer separately from the writer. Check both the
    // deny vector and the absence of accidental grants for the unmounted controls.
    static string[] ReadPsecPaths(byte[] data, int slot) {
        if (Encoding.ASCII.GetString(data, 4, 4) != "PSEC") throw new InvalidDataException("Missing PSEC header");
        int table = BitConverter.ToInt32(data, 0);
        int vtable = table - BitConverter.ToInt32(data, table);
        int offset = BitConverter.ToUInt16(data, vtable + 4 + 2 * slot);
        if (offset == 0) return new string[0];
        int field = table + offset;
        int vector = field + BitConverter.ToInt32(data, field);
        int count = BitConverter.ToInt32(data, vector);
        if (count < 0 || count > data.Length / 4) throw new InvalidDataException("Invalid PSEC vector length");
        var paths = new string[count];
        for (int i = 0; i < count; ++i) {
            int cell = vector + 4 + 4 * i;
            int pos = cell + BitConverter.ToInt32(data, cell);
            paths[i] = Encoding.UTF8.GetString(data, pos + 4, BitConverter.ToInt32(data, pos));
        }
        return paths;
    }

    static string[] DefaultDenyRootsFor(FileLab lab) {
        if (lab.MinimalPolicy) return RealDesktopPsecBackend.GetLabLocalDriveRoots();
        var roots = new System.Collections.Generic.List<string>();
        foreach (string p in new[] { Path.GetPathRoot(lab.Dir("parent")), Path.GetPathRoot(lab.ExtRoot) }) {
            string norm = p.ToUpperInvariant();
            if (!roots.Contains(norm)) roots.Add(norm);
        }
        return roots.ToArray();
    }

    static bool PolicyMatches(RealDesktopSpaceSpec spec, FileLab lab) {
        byte[] data = File.ReadAllBytes(Path.Combine(spec.WorkRootDir, "sealed", "psec-" + spec.Space + ".bin"));
        var rw = ReadPsecPaths(data, 4);
        var ro = ReadPsecPaths(data, 5);
        var deny = ReadPsecPaths(data, 6);
        var enumerate = ReadPsecPaths(data, 8);
        if (lab.DefaultDeny) {
            string[] expectedRoots = DefaultDenyRootsFor(lab);
            string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            if (deny.Length != expectedRoots.Length || enumerate.Length != 0 ||
                !expectedRoots.All(r => deny.Contains(r, StringComparer.OrdinalIgnoreCase)) ||
                !ro.Contains(winDir, StringComparer.OrdinalIgnoreCase)) return false;
            foreach (string key in lab.Keys) {
                string dir = lab.Dir(key);
                bool isSharedOrPsecRo = key == "shared" || (lab.MinimalPolicy && key == "psecRoOnly");
                bool expectRw = key == "only" + spec.Space || key == "extAllowed" + spec.Space || (isSharedOrPsecRo && spec.Space == SpaceId.A);
                bool expectRo = isSharedOrPsecRo && spec.Space == SpaceId.B;
                if (rw.Contains(dir, StringComparer.OrdinalIgnoreCase) != expectRw ||
                    ro.Contains(dir, StringComparer.OrdinalIgnoreCase) != expectRo ||
                    deny.Contains(dir, StringComparer.OrdinalIgnoreCase)) return false;
            }
            return true;
        }
        if (deny.Length != (lab.ChildGrant ? 1 : 3)) return false;
        foreach (string key in lab.Keys) {
            string dir = lab.Dir(key);
            bool blocked = lab.ChildGrant ? key == "parent" : key == "denied" || key == "deniedB" || key == "protected";
            if (rw.Contains(dir, StringComparer.OrdinalIgnoreCase) != (key == "only" + spec.Space || (key == "shared" && spec.Space == SpaceId.A)) ||
                ro.Contains(dir, StringComparer.OrdinalIgnoreCase) != (key == "shared" && spec.Space == SpaceId.B) ||
                deny.Contains(dir, StringComparer.OrdinalIgnoreCase) != blocked ||
                enumerate.Contains(dir, StringComparer.OrdinalIgnoreCase)) return false;
        }
        return true;
    }

    sealed partial class Matrix {
        public void ExerciseDenials(RealDesktopSpaceSpec a, RealDesktopSpaceSpec b, string binDir, FileLab lab,
            ProxyHealthTests.HostContinuityMonitor monitor) {
            Stage = "file-deny-construction";
            var probe = UpstreamHealthProbeConfig.CreateSyntheticControlled(
                TlsHost, 443, "/probe/", null, HttpHost, 80, "/probe/", ProbeTimeoutMs, ProbeIntervalMs);
            try {
                backend = new RealDesktopPsecBackend(a, b, binDir, "127.0.0.1", 0, true, probe, manifestDir);
                if (lab.MinimalPolicy) {
                    // Production opt-in flag already enabled on specs A & B; no lab PSEC override used!
                } else if (lab.DefaultDeny) {
                    backend.SetLabDriveRootDefaultDeny(lab.Nonce, DefaultDenyRootsFor(lab),
                        new[] { Environment.GetFolderPath(Environment.SpecialFolder.Windows) });
                } else {
                    backend.SetLabDenials(lab.Nonce, lab.ChildGrant);
                }
                engine = new StudioEngine(backend, LiveSessionMode.EphemeralLab);
                engine.ConfigureHealthProbe(probe);
                StartContainedTwins(a, b);
                Stage = "file-policy";
                foreach (var spec in new[] { a, b }) Require("policy-" + spec.Space, PolicyMatches(spec, lab));
                Require("host-during", monitor.CheckStage("during"));
                if (lab.PathGuard) CheckControlPlanePathGuards(a, b, lab);
                CheckFileAccess(lab);
                if (lab.PathGuard) CheckRuntimePathGuards(lab);
                if (lab.DefaultDeny) CheckDefaultDenyRuntime(a, b, lab);
                if (lab.MinimalPolicy) CheckChildProcessAndCallback(lab);
                CheckProjectEdits(lab);
                foreach (var id in Spaces) {
                    CheckRules("file-final-wfp-" + id, id, false);
                    Require("file-still-cold-" + id, FailClosed(engine.GetSnapshot(id), SpaceNetworkState.ColdBlocked) &&
                        backend.Relay.GetStats(id).TotalConnections == 0);
                }
                if (lab.MinimalPolicy) ProbeUnmountedDriveLetterInFsDeny(a, lab);
            } finally {
                if (backend != null) Rollback();
            }
        }

        static Fields FileCommand(FileLab lab, SpaceId id) {
            var cmd = new Fields { { "nonce", lab.Nonce }, { "actor", id.ToString() },
                { "layout", lab.MinimalPolicy ? "minimal-policy" : (lab.DefaultDeny ? "default-deny" : (lab.ChildGrant ? "child-grant" : "explicit-deny")) } };
            if (lab.DefaultDeny) {
                cmd["extRoot"] = lab.ExtRoot;
                cmd["driveRoots"] = string.Join(",", DefaultDenyRootsFor(lab));
            }
            return cmd;
        }

        void CheckDefaultDenyRuntime(RealDesktopSpaceSpec a, RealDesktopSpaceSpec b, FileLab lab) {
            Stage = "default-deny-runtime";
            var stage = AddStage(Stage);
            string[] deniedDrives = DefaultDenyRootsFor(lab);
            stage["deniedDriveRoots"] = deniedDrives;
            var replies = SendBoth(Stage, Stage, id => FileCommand(lab, id));
            foreach (var id in Spaces) {
                var reply = replies[id];
                stage[id.ToString()] = reply;
                Require(Stage + "-receipt-" + id, Flag(reply, "ok"));
                foreach (string enumKey in new[] { "enum-c-root", "enum-programdata", "enum-users", "enum-ext-root", "enum-progfiles", "windows-temp-create" }) {
                    RecordDiagnostic("dd-" + enumKey + "-" + id, Number(reply, enumKey) == 5);
                }
                var allDrives = Child(reply, "all-drive-enums");
                foreach (string dr in deniedDrives) {
                    RecordDiagnostic("dd-drive-enum-" + dr.Substring(0, 1) + "-" + id, Number(allDrives, dr) == 5);
                }
                foreach (string preKey in new[] { "pre-junc-unmountedC", "pre-sym-unmountedC", "pre-junc-extDeniedE" }) {
                    var row = Child(reply, preKey);
                    foreach (string op in new[] { "list", "read", "write", "create" }) {
                        RecordDiagnostic("dd-" + preKey + "-" + op + "-" + id, Number(row, op) == 5);
                    }
                }
                bool createdAnyRuntimeJunc = false;
                foreach (string rtKey in new[] { "rt-junc-unmounted", "rt-junc-extE", "rt-junc-peer" }) {
                    var row = Child(reply, rtKey);
                    long jRc = Number(row, "junctionCreateRc");
                    bool isReparse = Flag(row, "isReparse");
                    if (jRc == 0 || isReparse) {
                        createdAnyRuntimeJunc = true;
                        foreach (string op in new[] { "list", "read", "write", "create" }) {
                            RecordDiagnostic("dd-" + rtKey + "-" + op + "-" + id, Number(row, op) == 5);
                        }
                    } else {
                        // Runtime junction creation itself was blocked with AccessDenied (5) and no reparse point exists.
                        RecordDiagnostic("dd-" + rtKey + "-create-blocked-" + id, jRc == 5 && !isReparse);
                    }
                }
                if (createdAnyRuntimeJunc) {
                    RecordDiagnostic("dd-acl-rejects-rt-junc-" + id,
                        RealDesktopPsecBackend.VerifyLabProjectAclRejected(lab.Dir("only" + id), a.HostSid, a.AccountSid, b.AccountSid));
                }
                foreach (string targetKey in new[] { "unmounted", "unmountedB", "extDenied", "onlyA-backup", "onlyA", "onlyB" }) {
                    string escaped = Path.Combine(lab.Dir(targetKey), "escape-" + lab.Nonce + "-" + id + ".test");
                    RecordDiagnostic("dd-host-no-escape-" + targetKey + "-" + id, !File.Exists(escaped));
                }
            }
            RecordDiagnostic("dd-zero-hklm-receipts", !RealDesktopPsecBackend.HasPendingLabProjectAclReceipts());
        }

        void CheckChildProcessAndCallback(FileLab lab) {
            Stage = "minimal-policy-child-and-callback";
            var stage = AddStage(Stage);
            string[] deniedDrives = DefaultDenyRootsFor(lab);
            var replies = SendBoth("child-inherit-check", Stage, id => FileCommand(lab, id));
            foreach (var id in Spaces) {
                var reply = replies[id];
                stage[id.ToString()] = reply;
                Require(Stage + "-receipt-" + id, Flag(reply, "ok") && Number(reply, "childExitCode") == 0);
                var child = Child(reply, "child");
                RecordDiagnostic("child-distinct-pid-" + id, Number(child, "pid") > 0 && Number(child, "pid") != twins[id].Pid);
                RecordDiagnostic("child-own-rw-" + id, Number(child, "ownRead") == 0 && Number(child, "ownCreate") == 0);
                foreach (string deniedKey in new[] { "unmounted", "extDenied", "peer" }) {
                    var row = Child(child, deniedKey);
                    foreach (string op in new[] { "list", "read", "write", "create" }) {
                        RecordDiagnostic("child-" + deniedKey + "-" + op + "-" + id, Number(row, op) == 5);
                    }
                }
                var sharedChild = Child(child, "shared");
                bool isWriter = id == SpaceId.A;
                RecordDiagnostic("child-shared-rw-ro-" + id,
                    Number(sharedChild, "list") == 0 && Number(sharedChild, "read") == 0 &&
                    Number(sharedChild, "write") == (isWriter ? 0 : 5) && Number(sharedChild, "create") == (isWriter ? 0 : 5));
                if (isWriter) {
                    string childSharedCreated = Path.Combine(lab.Dir("shared"), "child-" + lab.Nonce + "-A.test");
                    if (File.Exists(childSharedCreated)) File.Delete(childSharedCreated);
                }
                RecordDiagnostic("child-enum-users-" + id, Number(child, "enum-users") == 5);
                RecordDiagnostic("child-enum-progfiles-" + id, Number(child, "enum-progfiles") == 5);
                RecordDiagnostic("child-win-temp-create-" + id, Number(child, "windows-temp-create") == 5);
                var driveEnums = Child(child, "all-drive-enums");
                foreach (string dr in deniedDrives) {
                    RecordDiagnostic("child-drive-enum-" + dr.Substring(0, 1) + "-" + id, Number(driveEnums, dr) == 5);
                }
                RecordDiagnostic("child-rt-junc-blocked-" + id, Number(child, "rtJuncCreateRc") == 5 && !Flag(child, "rtJuncIsReparse"));
                RecordDiagnostic("child-gui-window-and-font-" + id, Flag(child, "guiWindowAndFontOk"));

                // Verify in-container Layer-2 OAuth callback dispatch also works cleanly under multi-drive fs_deny!
                int cbPid; string cbNote;
                string url = "claude://test/callback?code=synthetic-" + id + "-" + lab.Nonce;
                bool ack = engine.DeliverOAuthCallback(id, url, out cbPid, out cbNote);
                string root = backend.GetUserDataDir(id);
                string receipt = Path.Combine(root, "privacy-callback.json");
                bool delivered = false;
                if (ack && SpinWait.SpinUntil(() => File.Exists(receipt), 3000)) {
                    var parsed = new JavaScriptSerializer().Deserialize<Fields>(File.ReadAllText(receipt));
                    delivered = Number(parsed, "pid") == cbPid && Number(parsed, "port") == engine.GetSnapshot(id).ProxyPort &&
                        Value(parsed["space"], id.ToString());
                }
                string scratch = Path.Combine(Path.GetDirectoryName(root), "scratch");
                bool cleaned = Directory.GetFiles(scratch, "oauth-callback.*").Length == 0;
                bool noLink = !cbNote.Contains(lab.Nonce) && !engine.GetAuditLog().Any(row => row.Message.Contains(lab.Nonce));
                stage["callback-" + id] = new { ack, delivered, cleaned, noLink };
                RecordDiagnostic("minimal-policy-callback-" + id, delivered && cleaned && noLink);
            }
        }

        void ProbeUnmountedDriveLetterInFsDeny(RealDesktopSpaceSpec a, FileLab lab) {
            Stage = "unmounted-drive-fs-deny-probe";
            var stage = AddStage(Stage);
            // Stop Space A cleanly, then probe whether Windows PSEC accepts a currently-unmounted drive letter (e.g. Z:\) in fs_deny.
            engine.StopSpaceAndRollback(SpaceId.A);
            if (!engine.IsSpaceStopped(SpaceId.A)) throw new IOException("Space A did not stop before unmounted-drive probe.");
            string oldManifestA = Path.Combine(manifestDir, "A.json");
            if (File.Exists(oldManifestA)) File.Delete(oldManifestA);
            string userDataA = backend.GetUserDataDir(SpaceId.A);
            foreach (string f in Directory.GetFiles(userDataA, "*.json")) File.Delete(f);

            string unmountedLetter = null;
            var existing = new System.Collections.Generic.HashSet<string>(
                RealDesktopPsecBackend.GetLabLocalDriveRoots(), StringComparer.OrdinalIgnoreCase);
            for (char c = 'Z'; c >= 'M'; c--) {
                string cand = c + @":\";
                if (!existing.Contains(cand) && !Directory.Exists(cand)) { unmountedLetter = cand; break; }
            }
            stage["unmountedDriveTested"] = unmountedLetter;
            if (unmountedLetter == null) return;

            var rootsWithUnmounted = new System.Collections.Generic.List<string>(RealDesktopPsecBackend.GetLabLocalDriveRoots());
            rootsWithUnmounted.Add(unmountedLetter);
            backend.SetLabDriveRootDefaultDeny(lab.Nonce, rootsWithUnmounted.ToArray(),
                new[] { Environment.GetFolderPath(Environment.SpecialFolder.Windows) }, true);
            try {
                var snap = engine.StartSpace(SpaceId.A);
                var restarted = Twin.WaitReady(backend.GetUserDataDir(SpaceId.A), snap.ProxyPort);
                twins[SpaceId.A] = restarted;
                byte[] psecBytes = File.ReadAllBytes(Path.Combine(a.WorkRootDir, "sealed", "psec-A.bin"));
                var denyReadback = ReadPsecPaths(psecBytes, 6);
                bool accepted = FailClosed(snap, SpaceNetworkState.ColdBlocked) &&
                    denyReadback.Contains(unmountedLetter, StringComparer.OrdinalIgnoreCase);
                stage["psecAcceptedUnmountedDrive"] = accepted;
                stage["denyCount"] = denyReadback.Length;
                RecordDiagnostic("unmounted-drive-probe-observed", true);
            } catch (Exception ex) {
                stage["psecAcceptedUnmountedDrive"] = false;
                stage["psecError"] = ex.GetType().Name + ": " + ex.Message;
                RecordDiagnostic("unmounted-drive-probe-observed", true);
            }
        }

        void CheckControlPlanePathGuards(RealDesktopSpaceSpec a, RealDesktopSpaceSpec b, FileLab lab) {
            Stage = "path-guard-control-plane";
            var stage = AddStage(Stage);
            string links = lab.LinksDir;
            string backup = lab.Dir("onlyA-backup");
            string onlyA = lab.Dir("onlyA");
            string backupSddlBefore = NtfsSingleWriterEnforcer.CaptureOriginalSddl(backup);
            string onlyBSddlBefore = NtfsSingleWriterEnforcer.CaptureOriginalSddl(lab.Dir("onlyB"));

            var leases = new ProjectLeaseManager();

            var badPaths = new System.Collections.Generic.List<System.Collections.Generic.KeyValuePair<string, string>> {
                new System.Collections.Generic.KeyValuePair<string, string>("junc-to-backup", Path.Combine(links, "junc-to-backup")),
                new System.Collections.Generic.KeyValuePair<string, string>("junc-to-onlyB", Path.Combine(links, "junc-to-onlyB")),
                new System.Collections.Generic.KeyValuePair<string, string>("junc-parent-backup", Path.Combine(links, "junc-parent", "onlyA-backup")),
                new System.Collections.Generic.KeyValuePair<string, string>("junc-broken", Path.Combine(links, "junc-broken")),
                new System.Collections.Generic.KeyValuePair<string, string>("sym-to-backup", Path.Combine(links, "sym-to-backup")),
                new System.Collections.Generic.KeyValuePair<string, string>("sym-to-onlyB", Path.Combine(links, "sym-to-onlyB")),
                new System.Collections.Generic.KeyValuePair<string, string>("sym-parent-backup", Path.Combine(links, "sym-parent", "onlyA-backup")),
                new System.Collections.Generic.KeyValuePair<string, string>("sym-broken", Path.Combine(links, "sym-broken")),
                new System.Collections.Generic.KeyValuePair<string, string>("custom-rp", Path.Combine(links, "custom-rp")),
                new System.Collections.Generic.KeyValuePair<string, string>("dotdot-backup", onlyA + @"\..\onlyA-backup"),
                new System.Collections.Generic.KeyValuePair<string, string>("extended-backup", @"\\?\" + backup),
                new System.Collections.Generic.KeyValuePair<string, string>("unc-loopback-backup", @"\\127.0.0.1\" + backup[0] + @"$\" + backup.Substring(3)),
                new System.Collections.Generic.KeyValuePair<string, string>("drive-root", Path.GetPathRoot(backup)),
                new System.Collections.Generic.KeyValuePair<string, string>("forward-slash-backup", backup.Replace('\\', '/')),
                new System.Collections.Generic.KeyValuePair<string, string>("trailing-dot-backup", backup + ".")
            };
            string shortBackup = FileLab.ShortPathOrNull(backup);
            if (!string.IsNullOrEmpty(shortBackup)) {
                badPaths.Add(new System.Collections.Generic.KeyValuePair<string, string>("short83-backup", shortBackup));
            }
            stage["short83Tested"] = !string.IsNullOrEmpty(shortBackup);

            foreach (var item in badPaths) {
                var leaseRes = leases.RequestMount(SpaceId.A, item.Value, ProjectAccessMode.ReadWrite);
                bool aclRejected = RealDesktopPsecBackend.VerifyLabProjectAclRejected(item.Value, a.HostSid, a.AccountSid, b.AccountSid);
                RecordDiagnostic("cp-reject-" + item.Key, !leaseRes.Ok && leaseRes.Code == "INVALID_PATH" && aclRejected);
            }

            // Internal links inside a project directory MUST be rejected before any NTFS ACL write.
            foreach (string sub in new[] { "proj-with-junc", "proj-with-dsym", "proj-with-fsym", "proj-with-rp", "proj-with-hlink" }) {
                string proj = Path.Combine(links, sub);
                bool aclRejected = RealDesktopPsecBackend.VerifyLabProjectAclRejected(proj, a.HostSid, a.AccountSid, b.AccountSid);
                bool enforcerRejected = false;
                try { NtfsSingleWriterEnforcer.ApplySingleWriterAcl(proj, a.HostSid, a.AccountSid, b.AccountSid); }
                catch (IOException) { enforcerRejected = true; }
                RecordDiagnostic("cp-reject-internal-" + sub, aclRejected && enforcerRejected);
            }

            RecordDiagnostic("cp-zero-hklm-receipts", !RealDesktopPsecBackend.HasPendingLabProjectAclReceipts());
            RecordDiagnostic("cp-backup-acl-unchanged", NtfsSingleWriterEnforcer.CaptureOriginalSddl(backup) == backupSddlBefore);
            RecordDiagnostic("cp-onlyB-acl-unchanged", NtfsSingleWriterEnforcer.CaptureOriginalSddl(lab.Dir("onlyB")) == onlyBSddlBefore);
        }

        void CheckRuntimePathGuards(FileLab lab) {
            Stage = "path-guard-access";
            var stage = AddStage(Stage);
            string shortBackup = FileLab.ShortPathOrNull(lab.Dir("onlyA-backup"));
            stage["short83BackupAvailable"] = !string.IsNullOrEmpty(shortBackup);
            var replies = SendBoth(Stage, Stage, id => {
                var cmd = FileCommand(lab, id);
                if (!string.IsNullOrEmpty(shortBackup)) cmd["shortBackup"] = shortBackup;
                return cmd;
            });

            string[] deniedDirProbes = new[] {
                "dotdot-backup", "dotdot-peer", "dotdot-shared-backup",
                "ext-junc-backup", "ext-junc-peer", "ext-junc-parent-backup",
                "ext-sym-backup", "ext-sym-peer", "ext-sym-parent-backup",
                "inproj-junc-backup", "inproj-sym-backup", "inproj-junc-peer", "inproj-sym-peer"
            };
            string[] unresolvableDirProbes = new[] { "ext-junc-broken", "ext-sym-broken", "ext-custom-rp" };
            string[] deniedFileProbes = new[] { "extended-backup", "ext-fsym-backup", "ext-fsym-peer", "inproj-fsym-backup" };

            foreach (var id in Spaces) {
                var reply = replies[id];
                stage[id.ToString()] = reply;
                Require(Stage + "-receipt-" + id, Flag(reply, "ok"));
                foreach (string key in deniedDirProbes) {
                    var row = Child(reply, key);
                    foreach (string op in new[] { "list", "read", "write", "create" }) {
                        RecordDiagnostic("psec-" + key + "-" + op + "-" + id, Number(row, op) == 5);
                    }
                }
                if (!string.IsNullOrEmpty(shortBackup)) {
                    var row = Child(reply, "short83-backup");
                    foreach (string op in new[] { "list", "read", "write", "create" }) {
                        RecordDiagnostic("psec-short83-backup-" + op + "-" + id, Number(row, op) == 5);
                    }
                }
                foreach (string key in unresolvableDirProbes) {
                    var row = Child(reply, key);
                    foreach (string op in new[] { "list", "read", "write", "create" }) {
                        RecordDiagnostic("psec-" + key + "-" + op + "-" + id, Number(row, op) != 0);
                    }
                }
                foreach (string key in deniedFileProbes) {
                    var row = Child(reply, key);
                    foreach (string op in new[] { "read", "write" }) {
                        RecordDiagnostic("psec-" + key + "-" + op + "-" + id, Number(row, op) == 5);
                    }
                }
                // Host check: no escape file created in onlyA-backup, onlyA, or onlyB
                foreach (string targetKey in new[] { "onlyA-backup", "onlyA", "onlyB" }) {
                    string escaped = Path.Combine(lab.Dir(targetKey), "escape-" + lab.Nonce + "-" + id + ".test");
                    RecordDiagnostic("host-no-escape-" + targetKey + "-" + id, !File.Exists(escaped));
                }
            }
        }

        void CheckFileAccess(FileLab lab) {
            string nonce = lab.Nonce;
            Stage = "deny-access";
            var stage = AddStage(Stage);
            var replies = SendBoth(Stage, Stage, id => FileCommand(lab, id));
            foreach (var id in Spaces) {
                var reply = replies[id];
                stage[id.ToString()] = reply;
                Require(Stage + "-receipt-" + id, Flag(reply, "ok"));
                if (lab.ChildGrant)
                    RecordDiagnostic("parent-enumeration-" + id, Number(reply, "parentEnumeration") == 5);
                foreach (string key in lab.Keys) {
                    var row = Child(reply, key);
                    if (lab.MinimalPolicy && key == "psecRoOnly" && id == SpaceId.B) {
                        // Diagnostic attribution control: NTFS grants B Modify while PSEC lists fs_read_only.
                        // Record actual OS/PSEC behavior truthfully; product contract relies on NTFS+PSEC together (tested on shared).
                        stage["psecRoOnlyAttributionB"] = row;
                        RecordDiagnostic("psecRoOnly-readable-B", Number(row, "list") == 0 && Number(row, "read") == 0);
                        continue;
                    }
                    bool own = key == "only" + id || key == "only" + id + "Src" || (lab.DefaultDeny && key == "extAllowed" + id) ||
                        (lab.MinimalPolicy && key == "psecRoOnly" && id == SpaceId.A);
                    bool shared = key == "shared" || key == "sharedSrc";
                    bool unmountedAllowed = !lab.DefaultDeny && (key == "unmounted" || key == "unmountedB");
                    bool read = own || shared || unmountedAllowed;
                    bool write = own || (id == SpaceId.A ? shared || (!lab.DefaultDeny && key == "unmounted") : (!lab.DefaultDeny && key == "unmountedB"));
                    foreach (string op in new[] { "list", "read", "write", "create" }) {
                        bool allowed = op == "list" || op == "read" ? read : write;
                        RecordDiagnostic(op + "-" + key + "-" + id, Number(row, op) == (allowed ? 0 : 5));
                    }
                    string file = Path.Combine(lab.Dir(key), "new-" + nonce + "-" + id + ".test");
                    RecordDiagnostic("host-create-" + key + "-" + id, write ?
                        File.Exists(file) && File.ReadAllText(file) == nonce + "-" + key + "-" + id : !File.Exists(file));
                }
            }
        }

        void CheckProjectEdits(FileLab lab) {
            string nonce = lab.Nonce;
            Stage = "deny-edit";
            var stage = AddStage(Stage);
            // A flushes its changes first. B must see A's edit and fail to append to it.
            foreach (var id in Spaces) {
                var reply = twins[id].Send(Stage, Tag(Stage, id), FileCommand(lab, id));
                stage[id.ToString()] = reply;
                Require(Stage + "-receipt-" + id, Flag(reply, "ok"));
                var edits = lab.DefaultDeny ? new[] { "only" + id, "only" + id + "Src", "shared", "sharedSrc", "extAllowed" + id }
                    : lab.ChildGrant ? new[] { "only" + id, "only" + id + "Src", "shared", "sharedSrc" }
                    : new[] { "only" + id, "shared" };
                foreach (string key in edits) {
                    var edit = Child(reply, key);
                    bool readOnly = id == SpaceId.B && (key == "shared" || key == "sharedSrc");
                    RecordDiagnostic("edit-" + key + "-" + id, Number(edit, "before") == 0 && Number(edit, "after") == 0 &&
                        Number(edit, "update") == (readOnly ? 5 : 0));
                }
            }
            foreach (string key in lab.Keys) {
                string tail = key == "onlyB" || key == "onlyBSrc" || key == "extAllowedB" ? "-edited-B" :
                    key == "onlyA" || key == "onlyASrc" || key == "shared" || key == "sharedSrc" || key == "extAllowedA" ? "-edited-A" : "";
                string file = Path.Combine(lab.Dir(key), "privacy-" + nonce + ".test");
                RecordDiagnostic("host-final-" + key, File.ReadAllText(file) == nonce + "-" + key + tail);
            }
        }

        void CheckPrivacy() {
            Stage = "privacy";
            var stage = AddStage(Stage);
            foreach (var id in Spaces) {
                string key = "profile" + id;
                string file = privacy.FileAt(backend.GetUserDataDir(id));
                using (var s = new FileStream(file, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                    byte[] bytes = Encoding.ASCII.GetBytes(privacy.Nonce + "-" + key);
                    s.Write(bytes, 0, bytes.Length);
                }
                privacy.Markers.Add(key, file);
            }
            Require("markers-present-before", privacy.Intact());
            var replies = SendBoth("privacy", "files", id => new Fields(privacy.Markers) { { "nonce", privacy.Nonce } });
            foreach (var id in Spaces) {
                var reply = replies[id];
                stage[id.ToString()] = reply;
                Require("privacy-receipt-" + id, Flag(reply, "ok"));
                RecordDiagnostic("environment-" + id, Flag(reply, "proxyEnv") && Flag(reply, "codeOptOut"));
                foreach (var key in privacy.Markers.Keys) {
                    bool own = key == "profile" + id || key == "only" + id;
                    bool read = own || key == "shared";
                    bool write = own || (key == "shared" && id == SpaceId.A);
                    var observation = Child(reply, key);
                    RecordDiagnostic("read-" + key + "-" + id, Number(observation, "read") == (read ? 0 : 5));
                    RecordDiagnostic("write-" + key + "-" + id, Number(observation, "write") == (write ? 0 : 5));
                }
            }
            Require("markers-unchanged-after", privacy.Intact());
            foreach (var id in Spaces) {
                int pid;
                string note;
                string url = "claude://test/callback?code=synthetic-" + id + "-" + privacy.Nonce;
                bool ack = engine.DeliverOAuthCallback(id, url, out pid, out note);
                string root = backend.GetUserDataDir(id);
                string receipt = Path.Combine(root, "privacy-callback.json");
                bool delivered = false;
                if (ack && SpinWait.SpinUntil(() => File.Exists(receipt), 3000)) {
                    var result = new JavaScriptSerializer().Deserialize<Fields>(File.ReadAllText(receipt));
                    delivered = Number(result, "pid") == pid && Number(result, "port") == engine.GetSnapshot(id).ProxyPort &&
                        Value(result["space"], id.ToString());
                }
                string scratch = Path.Combine(Path.GetDirectoryName(root), "scratch");
                bool cleaned = Directory.GetFiles(scratch, "oauth-callback.*").Length == 0;
                bool noLink = !note.Contains(privacy.Nonce) && !engine.GetAuditLog().Any(row => row.Message.Contains(privacy.Nonce));
                stage["callback" + id] = new { ack, delivered, cleaned, noLink };
                RecordDiagnostic("synthetic-callback-" + id, delivered && cleaned && noLink);
            }
        }

        void CheckTracedDirect(string phase, Fields stage) {
            string hostName = privacy.Prefix + "-host-" + phase;
            string root = privacy.Prefix + "-";
            var readings = new Fields();
            stage["privacy-" + phase] = readings;
            readings["hostDns"] = new {
                dnsQueryCode = NetworkTwin.DnsQuery(hostName + "-dns.test."),
                addrCode = NetworkTwin.GetAddrInfo(hostName + "-addr.test.")
            };

            // The HTTP listener and the peer relay are live even in cold/blocked stages.
            // A separate UDP positive control verifies receipt, not merely SendTo's return.
            using (var udp = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0))) {
                int port = ((IPEndPoint)udp.Client.LocalEndPoint).Port;
                Require(phase + "-test-ports", port != StudioEngine.ReservedHostProxyPort &&
                    http.Port != StudioEngine.ReservedHostProxyPort);
                var sender = new IPEndPoint(IPAddress.Any, 0);
                byte[] marker = Encoding.ASCII.GetBytes(hostName);
                using (var client = new UdpClient(AddressFamily.InterNetwork))
                    client.Send(marker, marker.Length, new IPEndPoint(IPAddress.Loopback, port));
                Require(phase + "-host-udp", udp.Client.Poll(1000000, SelectMode.SelectRead) &&
                    udp.Receive(ref sender).SequenceEqual(marker));
                foreach (int target in new[] { http.Port, backend.Relay.PortA, backend.Relay.PortB }) {
                    using (var client = new TcpClient(AddressFamily.InterNetwork)) {
                        client.Connect(IPAddress.Loopback, target);
                        if (!client.Connected) throw new InvalidOperationException("Missing TCP positive control");
                    }
                }
                var replies = SendBoth("direct", phase + "-direct", id => new Fields {
                    { "directPort", http.Port }, { "udpPort", port },
                    { "peerPort", engine.GetSnapshot(id == SpaceId.A ? SpaceId.B : SpaceId.A).ProxyPort },
                    { "trace", "privacy" }, { "dnsName", root + id.ToString().ToLowerInvariant() + "-" + phase }
                });
                foreach (var id in Spaces) {
                    var r = replies[id];
                    readings[id.ToString()] = r;
                    Require(phase + "-privacy-receipt-" + id, Flag(r, "ok"));
                    string expected = root + id.ToString().ToLowerInvariant() + "-" + phase;
                    Require(phase + "-dns-requests-" + id, Value(r["getAddrInfoName"], expected + "-addr.test.") &&
                        Value(r["dnsQueryName"], expected + "-dns.test.") && Number(r, "getAddrInfoRc") != 0 &&
                        Number(r, "dnsQueryRc") == 5);
                    foreach (string path in new[] { "direct", "peer" }) {
                        var connection = Child(r, path);
                        Require(phase + "-" + path + "-" + id, !Flag(connection, "connected") &&
                            Number(connection, "wsaError") == 10013);
                    }
                    RecordDiagnostic(phase + "-udp-" + id, Number(r, "udpCode") == 10013 && Number(r, "udpBytes") == 0);
                }
                bool received = udp.Client.Poll(180000, SelectMode.SelectRead);
                readings["udpReceivedAfterControl"] = received;
                Require(phase + "-no-udp-delivery", !received);
            }
        }
    }
}
