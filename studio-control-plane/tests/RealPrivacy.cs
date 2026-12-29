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

    public static bool RunChildGrant(RealDesktopSpaceSpec a, RealDesktopSpaceSpec b, string binDir,
        string manifestDir, string reportDir, string nonce) {
        return RunFileLab(a, b, binDir, manifestDir, reportDir, nonce, true);
    }

    public static bool RunDenyPaths(RealDesktopSpaceSpec a, RealDesktopSpaceSpec b, string binDir,
        string manifestDir, string reportDir, string nonce) {
        return RunFileLab(a, b, binDir, manifestDir, reportDir, nonce, false);
    }

    static bool RunFileLab(RealDesktopSpaceSpec a, RealDesktopSpaceSpec b, string binDir,
        string manifestDir, string reportDir, string nonce, bool childGrant) {
        if (!Regex.IsMatch(nonce, @"\A[0-9a-f]{32}\z") || !ValidSpecs(a, b) ||
            a.AccountName != "CSProxyA" + nonce.Substring(0, 12) || b.AccountName != "CSProxyB" + nonce.Substring(0, 12))
            throw new InvalidOperationException("Invalid file lab accounts");
        var lab = new FileLab(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), nonce, childGrant);
        foreach (string key in lab.Keys) {
            string dir = lab.Dir(key);
            if ((File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0 ||
                File.ReadAllText(Path.Combine(dir, "privacy-" + nonce + ".test")) != nonce + "-" + key)
                throw new InvalidDataException("Unexpected file fixture");
        }
        a.ExtraReadWriteDirs = new[] { lab.Dir("onlyA"), lab.Dir("shared") };
        b.ExtraReadWriteDirs = new[] { lab.Dir("onlyB") };
        b.ExtraReadOnlyDirs = new[] { lab.Dir("shared") };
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

    static bool PolicyMatches(RealDesktopSpaceSpec spec, FileLab lab) {
        byte[] data = File.ReadAllBytes(Path.Combine(spec.WorkRootDir, "sealed", "psec-" + spec.Space + ".bin"));
        var rw = ReadPsecPaths(data, 4);
        var ro = ReadPsecPaths(data, 5);
        var deny = ReadPsecPaths(data, 6);
        var enumerate = ReadPsecPaths(data, 8);
        if (deny.Length != (lab.ChildGrant ? 1 : 3)) return false;
        foreach (string key in lab.Keys) {
            string dir = lab.Dir(key);
            bool blocked = lab.ChildGrant ? key == "parent" : key == "denied" || key == "deniedB" || key == "protected";
            if (rw.Contains(dir) != (key == "only" + spec.Space || (key == "shared" && spec.Space == SpaceId.A)) ||
                ro.Contains(dir) != (key == "shared" && spec.Space == SpaceId.B) ||
                deny.Contains(dir) != blocked || enumerate.Contains(dir)) return false;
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
                backend.SetLabDenials(lab.Nonce, lab.ChildGrant);
                engine = new StudioEngine(backend, LiveSessionMode.EphemeralLab);
                engine.ConfigureHealthProbe(probe);
                StartContainedTwins(a, b);
                Stage = "file-policy";
                foreach (var spec in new[] { a, b }) Require("policy-" + spec.Space, PolicyMatches(spec, lab));
                Require("host-during", monitor.CheckStage("during"));
                CheckFileAccess(lab);
                CheckProjectEdits(lab);
                foreach (var id in Spaces) {
                    CheckRules("file-final-wfp-" + id, id, false);
                    Require("file-still-cold-" + id, FailClosed(engine.GetSnapshot(id), SpaceNetworkState.ColdBlocked) &&
                        backend.Relay.GetStats(id).TotalConnections == 0);
                }
            } finally {
                if (backend != null) Rollback();
            }
        }

        static Fields FileCommand(FileLab lab, SpaceId id) {
            return new Fields { { "nonce", lab.Nonce }, { "actor", id.ToString() },
                { "layout", lab.ChildGrant ? "child-grant" : "explicit-deny" } };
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
                    bool own = key == "only" + id || key == "only" + id + "Src";
                    bool shared = key == "shared" || key == "sharedSrc";
                    bool read = own || shared || key == "unmounted" || key == "unmountedB";
                    bool write = own || (id == SpaceId.A ? shared || key == "unmounted" : key == "unmountedB");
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
                var edits = lab.ChildGrant ? new[] { "only" + id, "only" + id + "Src", "shared", "sharedSrc" }
                                           : new[] { "only" + id, "shared" };
                foreach (string key in edits) {
                    var edit = Child(reply, key);
                    bool readOnly = id == SpaceId.B && (key == "shared" || key == "sharedSrc");
                    RecordDiagnostic("edit-" + key + "-" + id, Number(edit, "before") == 0 && Number(edit, "after") == 0 &&
                        Number(edit, "update") == (readOnly ? 5 : 0));
                }
            }
            foreach (string key in lab.Keys) {
                string tail = key == "onlyB" || key == "onlyBSrc" ? "-edited-B" :
                    key == "onlyA" || key == "onlyASrc" || key == "shared" || key == "sharedSrc" ? "-edited-A" : "";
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
