using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace ClaudeStudio.ControlPlane {
    public interface IEmbeddedRelayBackend {
        EmbeddedDualProxyRelay Relay { get; }
        event Action<SpaceId, string> AutomaticFaultCutoff;
    }

    public sealed class ProxySpaceStats {
        public bool Admitting { get; set; }
        public int ActiveTunnels { get; set; }
        public long TotalConnections { get; set; }
        public long BlockedTelemetryConnections { get; set; }
        public long BlockedAllowlistConnections { get; set; }
        public long Generation { get; set; }
        public string LastTarget { get; set; }
        public string HaltReason { get; set; }
        public long LastHaltTimestamp { get; set; }
        public string LastHaltUtc { get; set; }
        public string LastProbeReason { get; set; }
        public double LastProbeElapsedMs { get; set; }
    }

    // Pure-C# per-space IPv4 loopback HTTP/HTTPS CONNECT proxy relay embedded directly inside ClaudeStudioControlPlane.exe.
    // Zero Node.js or external runtime dependencies.
    // Supports:
    //   - Dedicated loopback entry port per space (127.0.0.1:Pa for A, 127.0.0.1:Pb for B)
    //   - Protocol-level end-to-end upstream health monitor (CONNECT + TLS + HTTP response; never TCP/CONNECT-200 alone)
    //   - ProxyOwner PID watchdog
    //   - Generation-fenced fail-closed halt & forced close of all active tunnels and in-flight sockets (no old-request replay)
    //   - Optional ZeroEgressTestMode (logs CONNECT and replies 502 without touching external internet)
    public sealed class EmbeddedDualProxyRelay : IDisposable {
        sealed class TunnelPair : IDisposable {
            public readonly Socket Client;
            public readonly Socket Upstream;
            public TunnelPair(Socket client, Socket upstream) { Client = client; Upstream = upstream; }
            public void Dispose() {
                Abort(Client);
                Abort(Upstream);
            }
            static void Abort(Socket s) {
                if (s == null) return;
                try { s.LingerState = new LingerOption(true, 0); } catch { }
                try { s.Dispose(); } catch { }
            }
        }

        sealed class SpaceEntry {
            public SpaceId Space;
            public int Port;
            public TcpListener Listener;
            public Thread AcceptThread;
            public readonly object Gate = new object();
            public bool Admitting;
            public long Generation;
            public int OwnerPid;
            public long TotalConnections;
            public long BlockedTelemetryConnections;
            public long BlockedAllowlistConnections;
            public string LastTarget = "";
            public string HaltReason = "cold-blocked";
            public long LastHaltTimestamp;
            public string LastHaltUtc = "";
            public readonly HashSet<TunnelPair> Active = new HashSet<TunnelPair>();
            public readonly HashSet<Socket> Pending = new HashSet<Socket>();
        }

        readonly object cfgGate = new object();
        readonly object probeGate = new object();
        readonly Dictionary<SpaceId, SpaceEntry> entries = new Dictionary<SpaceId, SpaceEntry>();
        readonly ManualResetEventSlim wakeWatchdog = new ManualResetEventSlim(false);
        readonly Thread watchThread;
        volatile bool disposed;

        static readonly string[] KnownTelemetryDomainSuffixes = {
            "sentry.io",
            "segment.io",
            "segment.com",
            "statsig.com",
            "statsigapi.net",
            "featuregates.org",
            "datadoghq.com",
            "datadoghq.eu",
            "honeycomb.io",
            "amplitude.com",
            "mixpanel.com",
            "intercom.io",
            "intercomcdn.com",
            "launchdarkly.com",
            "bugsnag.com",
            "rollbar.com",
            "posthog.com",
            "fullstory.com",
            "logrocket.io",
            "logrocket.com",
            "newrelic.com",
            "nr-data.net",
            "branch.io",
            "appsflyer.com",
            "sift.com",
            "siftscience.com",
            "google-analytics.com",
            "googletagmanager.com",
            "doubleclick.net"
        };

        string upstreamHost = "127.0.0.1";
        int upstreamPort = 0;
        bool zeroEgressTestMode = false;
        bool blockTelemetryDomains = true;
        string[] strictAllowedDomains = null;
        bool upstreamHealthy = false;
        UpstreamHealthProbeConfig customProbeConfig;
        UpstreamProbeResult lastProbeResult = new UpstreamProbeResult { Ok = false, Mode = "uninitialized", Reason = "not-probed" };

        public event Action<SpaceId, string> SpaceHalted;
        internal Action<SpaceId, string, string> TargetHostObserver;

        public int PortA { get { return entries[SpaceId.A].Port; } }
        public int PortB { get { return entries[SpaceId.B].Port; } }
        public bool UpstreamHealthy { get { lock (cfgGate) return upstreamHealthy; } }
        public bool ZeroEgressTestMode { get { lock (cfgGate) return zeroEgressTestMode; } }
        public bool BlockTelemetryDomains {
            get { lock (cfgGate) return blockTelemetryDomains; }
            set { lock (cfgGate) blockTelemetryDomains = value; }
        }
        public int StrictDomainAllowlistCount {
            get { lock (cfgGate) return strictAllowedDomains != null ? strictAllowedDomains.Length : 0; }
        }
        public UpstreamProbeResult LastProbeResult { get { lock (cfgGate) return lastProbeResult; } }

        public void ConfigureStrictDomainAllowlist(string[] allowedSuffixes) {
            lock (cfgGate) {
                if (allowedSuffixes == null || allowedSuffixes.Length == 0) {
                    strictAllowedDomains = null;
                    return;
                }
                var list = new List<string>();
                foreach (string raw in allowedSuffixes) {
                    string norm = NormalizeHostToken(raw);
                    if (!string.IsNullOrEmpty(norm)) list.Add(norm);
                }
                strictAllowedDomains = list.Count > 0 ? list.ToArray() : null;
            }
        }

        internal static string NormalizeHostToken(string raw) {
            if (string.IsNullOrWhiteSpace(raw)) return null;
            string s = raw.Trim().ToLowerInvariant();
            if (s.StartsWith("[", StringComparison.Ordinal)) {
                int close = s.IndexOf(']');
                if (close <= 1) return null;
                s = s.Substring(1, close - 1);
            } else {
                int colon = s.IndexOf(':');
                if (colon >= 0) s = s.Substring(0, colon);
            }
            s = s.TrimEnd('.');
            if (s.Length == 0 || s.Length > 253) return null;
            foreach (char ch in s) {
                if (!(char.IsLetterOrDigit(ch) || ch == '.' || ch == '-' || ch == ':')) return null;
            }
            return s;
        }

        internal static string ExtractTargetHost(string firstLine, string head) {
            if (string.IsNullOrWhiteSpace(firstLine)) return null;
            string[] parts = firstLine.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length >= 2) {
                string method = parts[0];
                string target = parts[1];
                if (string.Equals(method, "CONNECT", StringComparison.OrdinalIgnoreCase)) {
                    return NormalizeHostToken(target);
                }
                Uri uri;
                if (Uri.TryCreate(target, UriKind.Absolute, out uri) && !string.IsNullOrEmpty(uri.Host)) {
                    return NormalizeHostToken(uri.Host);
                }
            }
            if (!string.IsNullOrEmpty(head)) {
                foreach (string line in head.Split(new[] { "\r\n" }, StringSplitOptions.RemoveEmptyEntries)) {
                    if (line.StartsWith("Host:", StringComparison.OrdinalIgnoreCase)) {
                        return NormalizeHostToken(line.Substring(5));
                    }
                }
            }
            return null;
        }

        static bool HostMatchesSuffix(string host, string suffix) {
            if (string.IsNullOrEmpty(host) || string.IsNullOrEmpty(suffix)) return false;
            return string.Equals(host, suffix, StringComparison.OrdinalIgnoreCase) ||
                host.EndsWith("." + suffix, StringComparison.OrdinalIgnoreCase);
        }

        public static bool IsKnownTelemetryDomain(string host) {
            string norm = NormalizeHostToken(host);
            if (string.IsNullOrEmpty(norm)) return false;
            foreach (string suffix in KnownTelemetryDomainSuffixes) {
                if (HostMatchesSuffix(norm, suffix)) return true;
            }
            return false;
        }

        enum TargetBlockKind {
            None = 0,
            Telemetry = 1,
            Allowlist = 2
        }

        TargetBlockKind EvaluateTargetHostPolicy(string targetHost) {
            bool blockTel;
            string[] allowlist;
            lock (cfgGate) {
                blockTel = blockTelemetryDomains;
                allowlist = strictAllowedDomains;
            }
            if (blockTel && !string.IsNullOrEmpty(targetHost) && IsKnownTelemetryDomain(targetHost)) return TargetBlockKind.Telemetry;
            if (allowlist != null) {
                if (string.IsNullOrEmpty(targetHost)) return TargetBlockKind.Allowlist;
                foreach (string allowed in allowlist) {
                    if (HostMatchesSuffix(targetHost, allowed)) return TargetBlockKind.None;
                }
                return TargetBlockKind.Allowlist;
            }
            return TargetBlockKind.None;
        }

        public EmbeddedDualProxyRelay(int portA, int portB) {
            entries[SpaceId.A] = StartEntry(SpaceId.A, portA);
            entries[SpaceId.B] = StartEntry(SpaceId.B, portB);
            watchThread = new Thread(WatchLoop) { IsBackground = true, Name = "StudioProxyWatchdog" };
            watchThread.Start();
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

        SpaceEntry StartEntry(SpaceId id, int requestedPort) {
            var listener = new TcpListener(IPAddress.Loopback, requestedPort);
            listener.Server.ExclusiveAddressUse = true;
            listener.Start(32);
            // Prevent child processes (e.g., StudioProxyOwner.exe) from inheriting this listening socket handle!
            SetHandleInformation(listener.Server.Handle, 1 /* HANDLE_FLAG_INHERIT */, 0);
            int actualPort = ((IPEndPoint)listener.LocalEndpoint).Port;
            var e = new SpaceEntry { Space = id, Port = actualPort, Listener = listener, Admitting = false };
            e.AcceptThread = new Thread(() => AcceptLoop(e)) { IsBackground = true, Name = "StudioProxyAccept-" + id };
            e.AcceptThread.Start();
            return e;
        }

        public void ConfigureHealthProbe(UpstreamHealthProbeConfig config) {
            lock (cfgGate) {
                customProbeConfig = config;
            }
        }

        public void ConfigureUpstream(string host, int port, bool zeroEgressMode) {
            lock (cfgGate) {
                upstreamHost = string.IsNullOrWhiteSpace(host) ? "127.0.0.1" : host.Trim();
                upstreamPort = port;
                zeroEgressTestMode = zeroEgressMode;
            }
            ProbeUpstreamNow();
        }

        public UpstreamProbeResult ProbeUpstreamDetailed() {
            lock (probeGate) {
                string host; int port; bool zeroEgress; UpstreamHealthProbeConfig customCfg;
                lock (cfgGate) {
                    host = upstreamHost;
                    port = upstreamPort;
                    zeroEgress = zeroEgressTestMode;
                    customCfg = customProbeConfig;
                }

                UpstreamProbeResult res;
                if (customCfg != null) {
                    res = UpstreamProtocolProbe.ProbeProtocol(host, port, customCfg);
                } else if (zeroEgress) {
                    res = UpstreamProtocolProbe.ProbeZeroEgressTcp(host, port, 350);
                } else {
                    res = UpstreamProtocolProbe.ProbeProtocol(host, port, UpstreamHealthProbeConfig.CreateDefaultLiveHttps());
                }

                lock (cfgGate) {
                    upstreamHealthy = res.Ok;
                    lastProbeResult = res;
                }
                return res;
            }
        }

        public bool ProbeUpstreamNow() {
            return ProbeUpstreamDetailed().Ok;
        }

        public bool ArmSpace(SpaceId id, int ownerPid, out string reason) {
            if (ownerPid <= 0 || !IsPidAlive(ownerPid)) {
                reason = "ProxyOwner PID not alive";
                return false;
            }
            // Recovery gate: ALWAYS execute a fresh end-to-end probe before admitting traffic!
            var probe = ProbeUpstreamDetailed();
            if (!probe.Ok) {
                HaltSpace(id, "upstream-unhealthy:" + probe.Reason);
                reason = "Upstream unhealthy (" + probe.Reason + ")";
                return false;
            }
            var e = entries[id];
            lock (e.Gate) {
                e.Generation++;
                e.OwnerPid = ownerPid;
                e.Admitting = true;
                e.HaltReason = "";
            }
            wakeWatchdog.Set();
            reason = "armed";
            return true;
        }

        public void HaltSpace(SpaceId id, string reason) {
            var e = entries[id];
            bool wasAdmitting;
            lock (e.Gate) {
                wasAdmitting = e.Admitting;
                e.Admitting = false;
                e.Generation++;
                e.OwnerPid = 0;
                e.HaltReason = reason ?? "halted";
                e.LastHaltTimestamp = Stopwatch.GetTimestamp();
                e.LastHaltUtc = DateTime.UtcNow.ToString("o");
                foreach (var p in e.Active) p.Dispose();
                e.Active.Clear();
                foreach (var s in e.Pending) {
                    try { s.LingerState = new LingerOption(true, 0); } catch { }
                    try { s.Dispose(); } catch { }
                }
                e.Pending.Clear();
            }
            if (wasAdmitting) {
                var cb = SpaceHalted;
                if (cb != null) { try { cb(id, reason); } catch { } }
            }
        }

        public ProxySpaceStats GetStats(SpaceId id) {
            var e = entries[id];
            UpstreamProbeResult lp;
            lock (cfgGate) lp = lastProbeResult;
            lock (e.Gate) {
                return new ProxySpaceStats {
                    Admitting = e.Admitting,
                    ActiveTunnels = e.Active.Count,
                    TotalConnections = e.TotalConnections,
                    BlockedTelemetryConnections = e.BlockedTelemetryConnections,
                    BlockedAllowlistConnections = e.BlockedAllowlistConnections,
                    Generation = e.Generation,
                    LastTarget = e.LastTarget,
                    HaltReason = e.HaltReason,
                    LastHaltTimestamp = e.LastHaltTimestamp,
                    LastHaltUtc = e.LastHaltUtc,
                    LastProbeReason = lp != null ? lp.Reason : "",
                    LastProbeElapsedMs = lp != null ? lp.ElapsedMs : 0
                };
            }
        }

        static bool IsPidAlive(int pid) {
            if (pid <= 0) return false;
            try {
                using (var p = Process.GetProcessById(pid)) return !p.HasExited;
            } catch { return false; }
        }

        int GetWatchIntervalMs() {
            lock (cfgGate) {
                if (customProbeConfig != null && customProbeConfig.WatchIntervalMs > 0) return customProbeConfig.WatchIntervalMs;
                return zeroEgressTestMode ? 150 : 2000;
            }
        }

        void WatchLoop() {
            var sinceLastProbe = Stopwatch.StartNew();
            while (!disposed) {
                try {
                    bool anyAdmitting;
                    lock (entries[SpaceId.A].Gate) anyAdmitting = entries[SpaceId.A].Admitting;
                    if (!anyAdmitting) { lock (entries[SpaceId.B].Gate) anyAdmitting = entries[SpaceId.B].Admitting; }

                    if (anyAdmitting) {
                        // Fast Owner-PID check every tick (~100ms)
                        foreach (SpaceId id in new[] { SpaceId.A, SpaceId.B }) {
                            var e = entries[id];
                            bool adm; int opid;
                            lock (e.Gate) { adm = e.Admitting; opid = e.OwnerPid; }
                            if (adm && !IsPidAlive(opid)) {
                                HaltSpace(id, "exception-owner-exit");
                            }
                        }

                        // Re-check admitting after owner check
                        lock (entries[SpaceId.A].Gate) anyAdmitting = entries[SpaceId.A].Admitting;
                        if (!anyAdmitting) { lock (entries[SpaceId.B].Gate) anyAdmitting = entries[SpaceId.B].Admitting; }

                        bool woken = wakeWatchdog.IsSet;
                        int intervalMs = GetWatchIntervalMs();
                        if (anyAdmitting && (woken || sinceLastProbe.ElapsedMilliseconds >= intervalMs)) {
                            wakeWatchdog.Reset();
                            // Snapshot generations before running protocol probe so a concurrent re-arm is not clobbered
                            long genA, genB;
                            bool admA, admB;
                            lock (entries[SpaceId.A].Gate) { admA = entries[SpaceId.A].Admitting; genA = entries[SpaceId.A].Generation; }
                            lock (entries[SpaceId.B].Gate) { admB = entries[SpaceId.B].Admitting; genB = entries[SpaceId.B].Generation; }

                            var probe = ProbeUpstreamDetailed();
                            sinceLastProbe.Restart();
                            if (!probe.Ok) {
                                string haltReason = "upstream-unhealthy:" + probe.Reason;
                                HaltIfSameGeneration(SpaceId.A, admA, genA, haltReason);
                                HaltIfSameGeneration(SpaceId.B, admB, genB, haltReason);
                            }
                        }
                    } else {
                        wakeWatchdog.Reset();
                    }
                } catch { }
                wakeWatchdog.Wait(100);
            }
        }

        void HaltIfSameGeneration(SpaceId id, bool wasAdmitting, long expectedGen, string reason) {
            if (!wasAdmitting) return;
            var e = entries[id];
            bool stillSame;
            lock (e.Gate) stillSame = e.Admitting && e.Generation == expectedGen;
            if (stillSame) HaltSpace(id, reason);
        }

        void AcceptLoop(SpaceEntry e) {
            while (!disposed) {
                Socket client = null;
                try {
                    client = e.Listener.AcceptSocket();
                    var captured = client;
                    ThreadPool.QueueUserWorkItem(_ => HandleClient(e, captured));
                } catch {
                    if (client != null) { try { client.Dispose(); } catch { } }
                    if (disposed) return;
                    Thread.Sleep(30);
                }
            }
        }

        static string ReadHttpHead(NetworkStream ns) {
            var bytes = new List<byte>(512);
            while (bytes.Count < 16384) {
                int b = ns.ReadByte();
                if (b < 0) return null;
                bytes.Add((byte)b);
                int n = bytes.Count;
                if (n >= 4 && bytes[n - 4] == 13 && bytes[n - 3] == 10 && bytes[n - 2] == 13 && bytes[n - 1] == 10) {
                    return Encoding.ASCII.GetString(bytes.ToArray(), 0, n);
                }
            }
            return null;
        }

        void HandleClient(SpaceEntry e, Socket client) {
            TunnelPair pair = null;
            Socket upSock = null;
            bool trackedClientPending = false;
            try {
                client.NoDelay = true;
                client.ReceiveTimeout = 6000;
                client.SendTimeout = 6000;

                bool adm; int opid; long gen;
                lock (e.Gate) {
                    adm = e.Admitting;
                    opid = e.OwnerPid;
                    gen = e.Generation;
                    if (adm) { e.Pending.Add(client); trackedClientPending = true; }
                }
                if (!adm || !IsPidAlive(opid)) {
                    if (adm) HaltSpace(e.Space, "exception-owner-exit");
                    SendQuickReply(client, "HTTP/1.1 503 Space Proxy Halted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    client.Dispose();
                    return;
                }

                using (var cns = new NetworkStream(client, false)) {
                    string head = ReadHttpHead(cns);
                    if (string.IsNullOrEmpty(head)) { client.Dispose(); return; }
                    string firstLine = head.Split(new[] { "\r\n" }, StringSplitOptions.None)[0];
                    string[] parts = firstLine.Split(' ');
                    string targetHost = ExtractTargetHost(firstLine, head);
                    TargetBlockKind blockKind = EvaluateTargetHostPolicy(targetHost);
                    string blockReason = blockKind == TargetBlockKind.Telemetry ? "telemetry"
                        : (blockKind == TargetBlockKind.Allowlist ? "allowlist" : "none");
                    var observer = TargetHostObserver;
                    if (observer != null) { try { observer(e.Space, targetHost ?? "(unknown)", blockReason); } catch { } }

                    lock (e.Gate) {
                        if (!e.Admitting || e.Generation != gen) {
                            SendQuickReply(client, "HTTP/1.1 503 Space Proxy Halted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                            client.Dispose();
                            return;
                        }
                        e.TotalConnections++;
                        if (blockKind == TargetBlockKind.Telemetry) {
                            e.BlockedTelemetryConnections++;
                            e.LastTarget = "BLOCKED_TELEMETRY";
                        } else if (blockKind == TargetBlockKind.Allowlist) {
                            e.BlockedAllowlistConnections++;
                            e.LastTarget = "BLOCKED_ALLOWLIST";
                        } else {
                            // A request target can contain credentials, paths and query strings.
                            e.LastTarget = string.Equals(parts[0], "CONNECT", StringComparison.OrdinalIgnoreCase) ? "CONNECT" : "HTTP";
                        }
                    }

                    if (blockKind == TargetBlockKind.Telemetry) {
                        SendQuickReply(client, "HTTP/1.1 403 Telemetry Domain Blocked\r\nX-Claude-Studio-Policy: telemetry-domain-blocked\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        client.Dispose();
                        return;
                    }
                    if (blockKind == TargetBlockKind.Allowlist) {
                        SendQuickReply(client, "HTTP/1.1 403 Domain Not In Allowlist\r\nX-Claude-Studio-Policy: strict-domain-allowlist\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        client.Dispose();
                        return;
                    }

                    string uHost; int uPort; bool zeroEgress;
                    lock (cfgGate) { uHost = upstreamHost; uPort = upstreamPort; zeroEgress = zeroEgressTestMode; }
                    if (uPort <= 0) {
                        SendQuickReply(client, "HTTP/1.1 503 Upstream Unconfigured\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        client.Dispose();
                        return;
                    }

                    if (zeroEgress) {
                        // Still confirm local test upstream listener is alive, then return synthetic 502 (ZERO external internet egress!)
                        using (var probe = new TcpClient(AddressFamily.InterNetwork)) {
                            var ar = probe.BeginConnect(uHost, uPort, null, null);
                            if (!ar.AsyncWaitHandle.WaitOne(700)) {
                                wakeWatchdog.Set();
                                SendQuickReply(client, "HTTP/1.1 503 Local Test Upstream Offline\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                                client.Dispose();
                                return;
                            }
                            probe.EndConnect(ar);
                            byte[] ping = Encoding.ASCII.GetBytes(firstLine + "\r\n\r\n");
                            probe.GetStream().Write(ping, 0, ping.Length);
                        }
                        SendQuickReply(client, "HTTP/1.1 502 Local Zero-Egress Upstream\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        client.Dispose();
                        return;
                    }

                    // Live forwarding mode: tunnel transparently to configured upstream HTTP proxy
                    upSock = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                    var connectAr = upSock.BeginConnect(uHost, uPort, null, null);
                    if (!connectAr.AsyncWaitHandle.WaitOne(2500)) {
                        upSock.Dispose(); upSock = null;
                        wakeWatchdog.Set();
                        SendQuickReply(client, "HTTP/1.1 504 Upstream Timeout\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        client.Dispose();
                        return;
                    }
                    try {
                        upSock.EndConnect(connectAr);
                    } catch {
                        upSock.Dispose(); upSock = null;
                        wakeWatchdog.Set();
                        SendQuickReply(client, "HTTP/1.1 502 Upstream Connect Failed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        client.Dispose();
                        return;
                    }

                    pair = new TunnelPair(client, upSock);
                    upSock = null;
                    lock (e.Gate) {
                        if (trackedClientPending) { e.Pending.Remove(client); trackedClientPending = false; }
                        if (!e.Admitting || e.Generation != gen) {
                            pair.Dispose();
                            pair = null;
                            return;
                        }
                        e.Active.Add(pair);
                    }

                    byte[] rawHead = Encoding.ASCII.GetBytes(head);
                    pair.Upstream.Send(rawHead, 0, rawHead.Length, SocketFlags.None);
                    pair.Client.ReceiveTimeout = 0; pair.Client.SendTimeout = 15000;
                    pair.Upstream.ReceiveTimeout = 0; pair.Upstream.SendTimeout = 15000;

                    var tUp = new Thread(() => Pump(pair.Client, pair.Upstream, pair)) { IsBackground = true };
                    tUp.Start();
                    Pump(pair.Upstream, pair.Client, pair);
                    tUp.Join(1500);
                }
            } catch {
                if (pair != null) pair.Dispose();
                else {
                    if (upSock != null) { try { upSock.Dispose(); } catch { } }
                    try { client.Dispose(); } catch { }
                }
            } finally {
                if (trackedClientPending) {
                    lock (e.Gate) { e.Pending.Remove(client); }
                }
                if (pair != null) {
                    lock (e.Gate) { e.Active.Remove(pair); }
                    pair.Dispose();
                }
            }
        }

        static void SendQuickReply(Socket s, string ascii) {
            try { byte[] b = Encoding.ASCII.GetBytes(ascii); s.Send(b, 0, b.Length, SocketFlags.None); } catch { }
        }

        static void Pump(Socket src, Socket dst, TunnelPair pair) {
            byte[] buf = new byte[16384];
            try {
                while (true) {
                    int n = src.Receive(buf);
                    if (n <= 0) { try { dst.Shutdown(SocketShutdown.Send); } catch { } return; }
                    int off = 0;
                    while (off < n) {
                        int s = dst.Send(buf, off, n - off, SocketFlags.None);
                        if (s <= 0) { pair.Dispose(); return; }
                        off += s;
                    }
                }
            } catch { pair.Dispose(); }
        }

        public void Dispose() {
            disposed = true;
            try { wakeWatchdog.Set(); } catch { }
            foreach (SpaceId id in new[] { SpaceId.A, SpaceId.B }) {
                HaltSpace(id, "disposed");
                try { entries[id].Listener.Stop(); } catch { }
            }
            try { wakeWatchdog.Dispose(); } catch { }
        }
    }
}
