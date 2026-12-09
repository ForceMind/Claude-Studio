using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using ClaudeStudio.ControlPlane;

// Comprehensive synthetic dual-space proxy protocol health & N3 fault matrix regression.
// Uses ONLY ephemeral IPv4 loopback ports, synthetic in-memory TLS certs (zero cert-store writes),
// and synthetic spaces — NEVER touches 10810, WFP, ACL, system DNS, NICs, TUN, or real clients.
static class ProxyHealthTests {
    static readonly double TicksPerMs = Stopwatch.Frequency / 1000.0;

    internal static double ElapsedMs(long startTicks, long endTicks) {
        return Math.Round((endTicks - startTicks) / TicksPerMs, 2);
    }

    internal static X509Certificate2 CreateEphemeralSelfSignedCert(string dnsName) {
        using (var rsa = RSA.Create(2048)) {
            var req = new CertificateRequest("CN=" + dnsName, rsa, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
            var san = new SubjectAlternativeNameBuilder();
            san.AddDnsName(dnsName);
            req.CertificateExtensions.Add(san.Build());
            req.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, false));
            req.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.DigitalSignature | X509KeyUsageFlags.KeyEncipherment, false));
            using (var raw = req.CreateSelfSigned(DateTimeOffset.UtcNow.AddMinutes(-5), DateTimeOffset.UtcNow.AddHours(2))) {
                byte[] pfx = raw.Export(X509ContentType.Pfx, "ephemeral");
                // Windows SChannel requires a non-ephemeral key handle; without PersistKeySet the temp key is deleted on Dispose/Reset (zero cert-store writes).
                return new X509Certificate2(pfx, "ephemeral", X509KeyStorageFlags.Exportable);
            }
        }
    }

    static string CertSha256Hex(X509Certificate2 cert) {
        using (var sha = SHA256.Create()) {
            return BitConverter.ToString(sha.ComputeHash(cert.GetRawCertData())).Replace("-", "");
        }
    }

    // Controlled synthetic HTTP & HTTPS targets recording every hit with monotonic timestamp and path/nonce.
    internal sealed class ControlledTarget : IDisposable {
        readonly TcpListener listener;
        readonly X509Certificate2 tlsCert;
        readonly object gate = new object();
        readonly List<Dictionary<string, object>> hits = new List<Dictionary<string, object>>();
        readonly List<Socket> openSockets = new List<Socket>();
        volatile bool stopped;

        public int Port { get; private set; }
        public string CertPinSha256 { get; private set; }

        public ControlledTarget(X509Certificate2 certOrNull) {
            tlsCert = certOrNull;
            CertPinSha256 = certOrNull != null ? CertSha256Hex(certOrNull) : null;
            listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Server.ExclusiveAddressUse = true;
            listener.Start(64);
            Port = ((IPEndPoint)listener.LocalEndpoint).Port;
            new Thread(AcceptLoop) { IsBackground = true, Name = certOrNull != null ? "ControlledTlsTarget" : "ControlledHttpTarget" }.Start();
        }

        public int HitCount { get { lock (gate) return hits.Count; } }

        public int CountHitsMatching(string pathSubstring, int sinceIndex) {
            lock (gate) {
                int c = 0;
                for (int i = sinceIndex; i < hits.Count; i++) {
                    string p = (string)hits[i]["path"];
                    if (p != null && p.IndexOf(pathSubstring, StringComparison.Ordinal) >= 0) c++;
                }
                return c;
            }
        }

        public List<string> RecentPathsSince(int sinceIndex) {
            lock (gate) {
                var list = new List<string>();
                for (int i = sinceIndex; i < hits.Count; i++) list.Add((string)hits[i]["path"]);
                return list;
            }
        }

        void RecordHit(string path) {
            lock (gate) {
                hits.Add(new Dictionary<string, object> {
                    { "path", path },
                    { "ticks", Stopwatch.GetTimestamp() },
                    { "utc", DateTime.UtcNow.ToString("o") }
                });
            }
        }

        void AcceptLoop() {
            while (!stopped) {
                Socket sock = null;
                try {
                    sock = listener.AcceptSocket();
                    var captured = sock;
                    lock (gate) openSockets.Add(captured);
                    ThreadPool.QueueUserWorkItem(_ => Handle(captured));
                } catch {
                    if (sock != null) { try { sock.Dispose(); } catch { } }
                    if (stopped) return;
                }
            }
        }

        static string ReadHead(Stream s) {
            var bytes = new List<byte>(256);
            while (bytes.Count < 16384) {
                int b = s.ReadByte();
                if (b < 0) return null;
                bytes.Add((byte)b);
                int n = bytes.Count;
                if (n >= 4 && bytes[n - 4] == 13 && bytes[n - 3] == 10 && bytes[n - 2] == 13 && bytes[n - 1] == 10)
                    return Encoding.ASCII.GetString(bytes.ToArray(), 0, n);
            }
            return null;
        }

        void Handle(Socket sock) {
            try {
                sock.NoDelay = true;
                sock.ReceiveTimeout = 5000;
                sock.SendTimeout = 5000;
                using (var ns = new NetworkStream(sock, false)) {
                    Stream io = ns;
                    SslStream ssl = null;
                    if (tlsCert != null) {
                        ssl = new SslStream(ns, false);
                        ssl.AuthenticateAsServer(tlsCert, false, SslProtocols.Tls12, false);
                        io = ssl;
                    }
                    try {
                        string head = ReadHead(io);
                        if (string.IsNullOrEmpty(head)) return;
                        string firstLine = head.Split(new[] { "\r\n" }, StringSplitOptions.None)[0];
                        string[] parts = firstLine.Split(' ');
                        string path = parts.Length >= 2 ? parts[1] : "/";
                        RecordHit(path);

                        if (path.StartsWith("/hold/", StringComparison.Ordinal)) {
                            byte[] hdr = Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n");
                            io.Write(hdr, 0, hdr.Length);
                            io.Flush();
                            for (int seq = 1; seq <= 400 && !stopped; seq++) {
                                byte[] line = Encoding.ASCII.GetBytes(string.Format("tick|{0}|{1}\n", seq, Stopwatch.GetTimestamp()));
                                io.Write(line, 0, line.Length);
                                io.Flush();
                                Thread.Sleep(45);
                            }
                        } else {
                            string body = "TARGET_OK:" + path;
                            byte[] bodyBytes = Encoding.UTF8.GetBytes(body);
                            byte[] hdr = Encoding.ASCII.GetBytes(string.Format(
                                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {0}\r\nConnection: close\r\n\r\n",
                                bodyBytes.Length));
                            io.Write(hdr, 0, hdr.Length);
                            io.Write(bodyBytes, 0, bodyBytes.Length);
                            io.Flush();
                        }
                    } finally {
                        if (ssl != null) { try { ssl.Dispose(); } catch { } }
                    }
                }
            } catch { }
            finally {
                lock (gate) openSockets.Remove(sock);
                try { sock.Dispose(); } catch { }
            }
        }

        public void Dispose() {
            stopped = true;
            try { listener.Stop(); } catch { }
            lock (gate) {
                foreach (var s in openSockets) { try { s.Dispose(); } catch { } }
                openSockets.Clear();
            }
            if (tlsCert != null) { try { tlsCert.Reset(); tlsCert.Dispose(); } catch { } }
        }
    }

    // Controlled synthetic HTTP/CONNECT upstream proxy supporting all N3 fault modes:
    //   serve | refuse | silent | fake-connect-200 | wrong-cert | stopped (listener closed)
    // Note: in refuse/silent/fake-connect-200 modes, already-established tunnels stay open on the upstream side
    // so that ONLY the product relay watchdog's protocol probe can detect the fault and tear down old streams!
    internal sealed class ControlledUpstreamProxy : IDisposable {
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
        readonly int httpTargetPort;
        readonly int tlsTargetPort;
        readonly int wrongCertTlsPort;
        readonly string expectedHttpHost;
        readonly string expectedTlsHost;
        readonly object gate = new object();
        readonly List<Socket> activeSockets = new List<Socket>();
        TcpListener listener;
        volatile bool listenerRunning;
        volatile bool disposed;
        volatile string mode = "serve";

        public int Port { get; private set; }
        public string Mode { get { return mode; } set { mode = value; } }

        public ControlledUpstreamProxy(int httpPort, int tlsPort, int wrongTlsPort, string httpHost, string tlsHost, int fixedPort = 0) {
            httpTargetPort = httpPort;
            tlsTargetPort = tlsPort;
            wrongCertTlsPort = wrongTlsPort;
            expectedHttpHost = httpHost;
            expectedTlsHost = tlsHost;
            StartListening(fixedPort);
        }

        public void StartListening(int requestedPort = 0) {
            if (listenerRunning) return;
            listener = new TcpListener(IPAddress.Loopback, requestedPort > 0 ? requestedPort : Port);
            // A ProxyOwner child uses redirected stdio. With an inheritable socket
            // that child can keep the listening port alive after listener.Stop().
            if (!SetHandleInformation(listener.Server.Handle, 1, 0)) {
                int error = Marshal.GetLastWin32Error();
                listener.Stop();
                throw new System.ComponentModel.Win32Exception(error, "Seal synthetic upstream listener");
            }
            listener.Server.ExclusiveAddressUse = true;
            listener.Start(64);
            Port = ((IPEndPoint)listener.LocalEndpoint).Port;
            listenerRunning = true;
            var captured = listener;
            new Thread(() => AcceptLoop(captured)) { IsBackground = true, Name = "ControlledUpstream" }.Start();
        }

        public void StopListening() {
            listenerRunning = false;
            try { if (listener != null) listener.Stop(); } catch { }
        }

        void AcceptLoop(TcpListener l) {
            while (!disposed && listenerRunning) {
                Socket client = null;
                try {
                    client = l.AcceptSocket();
                    var captured = client;
                    lock (gate) activeSockets.Add(captured);
                    ThreadPool.QueueUserWorkItem(_ => Handle(captured));
                } catch {
                    if (client != null) { try { client.Dispose(); } catch { } }
                    if (!listenerRunning || disposed) return;
                }
            }
        }

        static string ReadHead(Socket s) {
            var bytes = new List<byte>(256);
            byte[] one = new byte[1];
            while (bytes.Count < 16384) {
                int n = s.Receive(one);
                if (n <= 0) return null;
                bytes.Add(one[0]);
                int c = bytes.Count;
                if (c >= 4 && bytes[c - 4] == 13 && bytes[c - 3] == 10 && bytes[c - 2] == 13 && bytes[c - 1] == 10)
                    return Encoding.ASCII.GetString(bytes.ToArray());
            }
            return null;
        }

        static void Pump(Socket src, Socket dst) {
            byte[] buf = new byte[8192];
            try {
                while (true) {
                    int n = src.Receive(buf);
                    if (n <= 0) { try { dst.Shutdown(SocketShutdown.Send); } catch { } return; }
                    int off = 0;
                    while (off < n) {
                        int sent = dst.Send(buf, off, n - off, SocketFlags.None);
                        if (sent <= 0) return;
                        off += sent;
                    }
                }
            } catch {
                try { src.Dispose(); } catch { }
                try { dst.Dispose(); } catch { }
            }
        }

        void Handle(Socket client) {
            Socket target = null;
            try {
                client.NoDelay = true;
                client.ReceiveTimeout = 6000;
                client.SendTimeout = 6000;
                string m = mode;
                if (m == "silent") {
                    // Accept TCP and hold silently without responding
                    Thread.Sleep(5000);
                    return;
                }
                string head = ReadHead(client);
                if (string.IsNullOrEmpty(head)) return;

                if (m == "refuse") {
                    byte[] r = Encoding.ASCII.GetBytes("HTTP/1.1 503 Upstream Refusing\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    client.Send(r);
                    return;
                }

                string firstLine = head.Split(new[] { "\r\n" }, StringSplitOptions.None)[0];
                string[] parts = firstLine.Split(' ');
                if (parts.Length < 2) return;
                string method = parts[0];
                string targetArg = parts[1];

                if (method == "CONNECT") {
                    if (m == "fake-connect-200") {
                        // Return 200 Connection Established, then stall/close WITHOUT connecting to any TLS target!
                        byte[] ok200 = Encoding.ASCII.GetBytes("HTTP/1.1 200 Connection Established\r\n\r\n");
                        client.Send(ok200);
                        return;
                    }
                    int destPort = (m == "wrong-cert") ? wrongCertTlsPort : tlsTargetPort;
                    if (!targetArg.StartsWith(expectedTlsHost + ":", StringComparison.OrdinalIgnoreCase)) {
                        byte[] rej = Encoding.ASCII.GetBytes("HTTP/1.1 403 Unknown Authority\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        client.Send(rej);
                        return;
                    }
                    target = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                    target.Connect(IPAddress.Loopback, destPort);
                    lock (gate) activeSockets.Add(target);
                    byte[] established = Encoding.ASCII.GetBytes("HTTP/1.1 200 Connection Established\r\n\r\n");
                    client.Send(established);
                    client.ReceiveTimeout = 0; target.ReceiveTimeout = 0;
                    var tUp = new Thread(() => Pump(client, target)) { IsBackground = true };
                    tUp.Start();
                    Pump(target, client);
                    tUp.Join(1500);
                    return;
                }

                // HTTP forward proxy request (GET http://expectedHttpHost/...)
                if (m == "fake-connect-200") {
                    byte[] r = Encoding.ASCII.GetBytes("HTTP/1.1 502 FakeConnectMode\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    client.Send(r);
                    return;
                }
                Uri uri;
                if (!Uri.TryCreate(targetArg, UriKind.Absolute, out uri) ||
                    !string.Equals(uri.Host, expectedHttpHost, StringComparison.OrdinalIgnoreCase)) {
                    byte[] rej = Encoding.ASCII.GetBytes("HTTP/1.1 403 Unknown Host\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    client.Send(rej);
                    return;
                }
                target = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                target.Connect(IPAddress.Loopback, httpTargetPort);
                lock (gate) activeSockets.Add(target);
                string forwardReq = string.Format("GET {0} HTTP/1.1\r\nHost: {1}\r\nConnection: close\r\n\r\n", uri.PathAndQuery, expectedHttpHost);
                byte[] fb = Encoding.ASCII.GetBytes(forwardReq);
                target.Send(fb);
                client.ReceiveTimeout = 0; target.ReceiveTimeout = 0;
                Pump(target, client);
            } catch { }
            finally {
                lock (gate) {
                    activeSockets.Remove(client);
                    if (target != null) activeSockets.Remove(target);
                }
                try { client.Dispose(); } catch { }
                if (target != null) { try { target.Dispose(); } catch { } }
            }
        }

        public void Dispose() {
            disposed = true;
            StopListening();
            lock (gate) {
                foreach (var s in activeSockets) { try { s.Dispose(); } catch { } }
                activeSockets.Clear();
            }
        }
    }

    // Synthetic ISpaceRuntimeBackend + IEmbeddedRelayBackend wrapping the REAL product EmbeddedDualProxyRelay
    // so StudioEngine runs its exact production state machine and watchdog without touching WFP/ACL/OS accounts.
    sealed class SyntheticDualRelayBackend : ISpaceRuntimeBackend, IEmbeddedRelayBackend {
        readonly EmbeddedDualProxyRelay relay;
        readonly Dictionary<SpaceId, bool> running = new Dictionary<SpaceId, bool> { { SpaceId.A, false }, { SpaceId.B, false } };
        readonly Dictionary<SpaceId, bool> exceptionOpen = new Dictionary<SpaceId, bool> { { SpaceId.A, false }, { SpaceId.B, false } };
        readonly int ownerPid = Process.GetCurrentProcess().Id;

        public event Action<SpaceId, string> AutomaticFaultCutoff;
        public EmbeddedDualProxyRelay Relay { get { return relay; } }
        public string BackendModeLabel { get { return "Synthetic Dual-Space EmbeddedRelay Harness"; } }

        public SyntheticDualRelayBackend(string upstreamHost, int upstreamPort, UpstreamHealthProbeConfig probeCfg) {
            relay = new EmbeddedDualProxyRelay(0, 0);
            relay.ConfigureHealthProbe(probeCfg);
            relay.ConfigureUpstream(upstreamHost, upstreamPort, false);
            relay.SpaceHalted += OnRelayHalted;
        }

        public bool IsExceptionOpen(SpaceId id) { return exceptionOpen[id]; }

        void OnRelayHalted(SpaceId id, string reason) {
            if (reason == "revoked" || reason == "re-arming" || reason == "cold-blocked" || reason == "stopping" || reason == "disposed")
                return;
            exceptionOpen[id] = false;
            var cb = AutomaticFaultCutoff;
            if (cb != null) { try { cb(id, reason); } catch { } }
        }

        public bool StartColdBlocked(SpaceId id, out SpaceRuntimeSnapshot snapshot, out string note) {
            running[id] = true;
            exceptionOpen[id] = false;
            relay.HaltSpace(id, "cold-blocked");
            int port = id == SpaceId.A ? relay.PortA : relay.PortB;
            note = "Synthetic ColdBlocked on 127.0.0.1:" + port;
            snapshot = new SpaceRuntimeSnapshot {
                Id = id, State = SpaceNetworkState.ColdBlocked, Pid = ownerPid,
                ContainerSid = "S-1-15-2-SYNTH-" + id, WfpSublayerWeight = (ushort)(id == SpaceId.A ? 65533 : 65532),
                WfpManifestSha256Prefix12 = "SYNTH-" + id, StaticBlockActive = true,
                DynamicExceptionOpen = false, ProxyOwnerPid = 0, ProxyPort = port,
                DnsSendCount = 0, LastTransitionUtc = DateTime.UtcNow.ToString("o"), LastNote = note
            };
            return true;
        }

        public bool OpenProxyException(SpaceId id, out int pid, out string note) {
            pid = 0;
            if (!running[id]) { note = "space not started"; return false; }
            string armReason;
            if (!relay.ArmSpace(id, ownerPid, out armReason)) {
                exceptionOpen[id] = false;
                note = armReason;
                return false;
            }
            exceptionOpen[id] = true;
            pid = ownerPid;
            note = "Armed synthetic space " + id + " after passing protocol probe";
            return true;
        }

        public bool RevokeProxyException(SpaceId id, out string note) {
            exceptionOpen[id] = false;
            relay.HaltSpace(id, "revoked");
            note = "Revoked exception & halted relay for Space " + id;
            return true;
        }

        public LiveProbeResult ProbeLiveNetwork(SpaceId id, string dnsPhase) {
            var st = relay.GetStats(id);
            return new LiveProbeResult { Ok = st.Admitting, HttpOk = st.Admitting, TlsOk = st.Admitting };
        }

        public bool StopAndRollback(SpaceId id, out string note) {
            running[id] = false;
            exceptionOpen[id] = false;
            relay.HaltSpace(id, "stopping");
            note = "Stopped synthetic space " + id;
            return true;
        }

        public void Dispose() {
            relay.Dispose();
        }
    }

    // Long-lived streaming client (HTTP forward or HTTPS CONNECT + TLS 1.2) that timestamps every received tick
    // and records exact monotonic close timestamp so we can distinguish in-flight window ticks vs post-cutoff ticks.
    sealed class HeldStreamClient : IDisposable {
        readonly object gate = new object();
        readonly List<long> tickReceiveTimestamps = new List<long>();
        readonly ManualResetEventSlim closedEvent = new ManualResetEventSlim(false);
        Socket sock;
        Thread readerThread;
        volatile bool closed;
        long closedTimestamp;
        string closeError = "";

        public string Label { get; private set; }
        public bool IsClosed { get { return closed; } }
        public long ClosedTimestamp { get { return closedTimestamp; } }
        public string CloseError { get { return closeError; } }

        public HeldStreamClient(string label, int proxyPort, bool useTls, string targetHost, string certPinSha256, string path) {
            Label = label;
            sock = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true, ReceiveTimeout = 4000, SendTimeout = 4000 };
            sock.Connect(IPAddress.Loopback, proxyPort);
            var ns = new NetworkStream(sock, false);
            Stream io = ns;
            if (useTls) {
                byte[] conn = Encoding.ASCII.GetBytes(string.Format("CONNECT {0}:443 HTTP/1.1\r\nHost: {0}:443\r\n\r\n", targetHost));
                ns.Write(conn, 0, conn.Length);
                ns.Flush();
                string cHead = ReadHeader(ns);
                if (cHead == null || !cHead.StartsWith("HTTP/1.1 200 ", StringComparison.Ordinal))
                    throw new IOException(label + " CONNECT failed: " + cHead);
                var ssl = new SslStream(ns, false, (s, cert, chain, err) =>
                    cert != null && string.Equals(BitConverter.ToString(SHA256.Create().ComputeHash(cert.GetRawCertData())).Replace("-", ""), certPinSha256, StringComparison.OrdinalIgnoreCase));
                ssl.AuthenticateAsClient(targetHost, null, SslProtocols.Tls12, false);
                io = ssl;
                byte[] getReq = Encoding.ASCII.GetBytes(string.Format("GET {0} HTTP/1.1\r\nHost: {1}\r\nConnection: close\r\n\r\n", path, targetHost));
                io.Write(getReq, 0, getReq.Length);
                io.Flush();
            } else {
                byte[] getReq = Encoding.ASCII.GetBytes(string.Format("GET http://{0}{1} HTTP/1.1\r\nHost: {0}\r\nConnection: close\r\n\r\n", targetHost, path));
                io.Write(getReq, 0, getReq.Length);
                io.Flush();
            }
            string respHead = ReadHeader(io);
            if (respHead == null || !respHead.StartsWith("HTTP/1.1 200 ", StringComparison.Ordinal))
                throw new IOException(label + " hold response failed: " + respHead);

            var sr = new StreamReader(io, Encoding.ASCII);
            readerThread = new Thread(() => {
                try {
                    while (true) {
                        string line = sr.ReadLine();
                        if (line == null) { closeError = "eof"; break; }
                        if (line.StartsWith("tick|", StringComparison.Ordinal)) {
                            lock (gate) tickReceiveTimestamps.Add(Stopwatch.GetTimestamp());
                        }
                    }
                } catch (Exception ex) {
                    closeError = ex.GetType().Name;
                } finally {
                    closedTimestamp = Stopwatch.GetTimestamp();
                    closed = true;
                    closedEvent.Set();
                    try { io.Dispose(); } catch { }
                    try { sock.Dispose(); } catch { }
                }
            }) { IsBackground = true, Name = "Held-" + label };
            readerThread.Start();
        }

        public bool WaitForTicks(int count, int timeoutMs) {
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs) {
                lock (gate) { if (tickReceiveTimestamps.Count >= count) return true; }
                if (closed) return false;
                Thread.Sleep(20);
            }
            return false;
        }

        public bool WaitForClosed(int timeoutMs) {
            return closedEvent.Wait(timeoutMs);
        }

        public Dictionary<string, object> SummarizeAroundFault(long faultStartTicks, long cutoffConfirmedTicks) {
            int beforeFault = 0, inDetectionWindow = 0, afterCutoff = 0;
            lock (gate) {
                foreach (long t in tickReceiveTimestamps) {
                    if (t < faultStartTicks) beforeFault++;
                    else if (t <= cutoffConfirmedTicks) inDetectionWindow++;
                    else afterCutoff++;
                }
            }
            return new Dictionary<string, object> {
                { "label", Label },
                { "closed", closed },
                { "closeError", closeError },
                { "closeElapsedMs", closed ? ElapsedMs(faultStartTicks, closedTimestamp) : -1 },
                { "ticksBeforeFault", beforeFault },
                { "ticksInFlightDetectionWindow", inDetectionWindow },
                { "ticksAfterCutoffConfirmed", afterCutoff }
            };
        }

        static string ReadHeader(Stream s) {
            var bytes = new List<byte>(256);
            while (bytes.Count < 8192) {
                int b = s.ReadByte();
                if (b < 0) return null;
                bytes.Add((byte)b);
                int n = bytes.Count;
                if (n >= 4 && bytes[n - 4] == 13 && bytes[n - 3] == 10 && bytes[n - 2] == 13 && bytes[n - 1] == 10)
                    return Encoding.ASCII.GetString(bytes.ToArray());
            }
            return null;
        }

        public void Dispose() {
            try { if (sock != null) sock.Dispose(); } catch { }
            try { closedEvent.Dispose(); } catch { }
        }
    }

    // Independent Host Continuity Control (persistent old TCP + fresh new TCP + live public DNS)
    internal sealed class HostContinuityMonitor : IDisposable {
        readonly TcpListener listener;
        readonly TcpClient oldClient;
        readonly TcpClient oldServer;
        readonly NetworkStream oldClientStream;
        readonly NetworkStream oldServerStream;
        readonly Dictionary<string, object> readings = new Dictionary<string, object>();
        byte nextMarker = 0x21;

        public HostContinuityMonitor() {
            listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Server.ExclusiveAddressUse = true;
            listener.Start(8);
            int port = ((IPEndPoint)listener.LocalEndpoint).Port;
            oldClient = new TcpClient(AddressFamily.InterNetwork);
            oldClient.Connect(IPAddress.Loopback, port);
            oldServer = listener.AcceptTcpClient();
            oldClient.NoDelay = true; oldServer.NoDelay = true;
            oldClient.ReceiveTimeout = 2000; oldServer.ReceiveTimeout = 2000;
            oldClientStream = oldClient.GetStream();
            oldServerStream = oldServer.GetStream();
        }

        public Dictionary<string, object> AllReadings { get { return readings; } }

        public bool CheckStage(string stage) {
            byte m1 = nextMarker++;
            byte m2 = nextMarker++;
            bool oldOk = false;
            try {
                oldClientStream.WriteByte(m1);
                int r1 = oldServerStream.ReadByte();
                oldServerStream.WriteByte(m2);
                int r2 = oldClientStream.ReadByte();
                oldOk = (r1 == m1 && r2 == m2);
            } catch { oldOk = false; }

            bool freshOk = false;
            try {
                int port = ((IPEndPoint)listener.LocalEndpoint).Port;
                using (var fc = new TcpClient(AddressFamily.InterNetwork)) {
                    fc.Connect(IPAddress.Loopback, port);
                    using (var fs = listener.AcceptTcpClient()) {
                        fc.GetStream().WriteByte(0x55);
                        freshOk = (fs.GetStream().ReadByte() == 0x55);
                    }
                }
            } catch { freshOk = false; }

            bool dnsOk = false;
            for (int i = 0; i < 2 && !dnsOk; i++) {
                try { dnsOk = Dns.GetHostAddresses("example.com").Length > 0; }
                catch { Thread.Sleep(150); }
            }

            bool ok = oldOk && freshOk && dnsOk;
            readings[stage] = new Dictionary<string, object> {
                { "ok", ok }, { "oldTcp", oldOk }, { "freshTcp", freshOk }, { "publicDns", dnsOk }
            };
            return ok;
        }

        public void Dispose() {
            try { oldClient.Dispose(); } catch { }
            try { oldServer.Dispose(); } catch { }
            try { listener.Stop(); } catch { }
        }
    }

    static bool SendOneShotThroughProxy(int proxyPort, bool useTls, string targetHost, string certPinSha256, string path, out string detail) {
        detail = "";
        try {
            using (var sock = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true, ReceiveTimeout = 1200, SendTimeout = 1200 }) {
                sock.Connect(IPAddress.Loopback, proxyPort);
                using (var ns = new NetworkStream(sock, false)) {
                    Stream io = ns;
                    SslStream ssl = null;
                    if (useTls) {
                        byte[] conn = Encoding.ASCII.GetBytes(string.Format("CONNECT {0}:443 HTTP/1.1\r\nHost: {0}:443\r\n\r\n", targetHost));
                        ns.Write(conn, 0, conn.Length);
                        ns.Flush();
                        string ch = ReadLineBlock(ns);
                        if (ch == null || !ch.StartsWith("HTTP/1.1 200 ", StringComparison.Ordinal)) {
                            detail = "connect:" + (ch ?? "eof").Split('\r')[0];
                            return false;
                        }
                        ssl = new SslStream(ns, false, (s, cert, chain, err) =>
                            cert != null && string.Equals(BitConverter.ToString(SHA256.Create().ComputeHash(cert.GetRawCertData())).Replace("-", ""), certPinSha256, StringComparison.OrdinalIgnoreCase));
                        ssl.AuthenticateAsClient(targetHost, null, SslProtocols.Tls12, false);
                        io = ssl;
                        byte[] req = Encoding.ASCII.GetBytes(string.Format("GET {0} HTTP/1.1\r\nHost: {1}\r\nConnection: close\r\n\r\n", path, targetHost));
                        io.Write(req, 0, req.Length);
                    } else {
                        byte[] req = Encoding.ASCII.GetBytes(string.Format("GET http://{0}{1} HTTP/1.1\r\nHost: {0}\r\nConnection: close\r\n\r\n", targetHost, path));
                        io.Write(req, 0, req.Length);
                    }
                    io.Flush();
                    try {
                        using (var sr = new StreamReader(io, Encoding.UTF8)) {
                            string all = sr.ReadToEnd();
                            detail = all.Split('\r')[0];
                            return all.StartsWith("HTTP/1.1 200 ", StringComparison.Ordinal) && all.Contains("TARGET_OK:" + path);
                        }
                    } finally {
                        if (ssl != null) { try { ssl.Dispose(); } catch { } }
                    }
                }
            }
        } catch (Exception ex) {
            detail = ex.GetType().Name;
            return false;
        }
    }

    static string ReadLineBlock(Stream s) {
        var bytes = new List<byte>(256);
        while (bytes.Count < 8192) {
            int b = s.ReadByte();
            if (b < 0) return null;
            bytes.Add((byte)b);
            int n = bytes.Count;
            if (n >= 4 && bytes[n - 4] == 13 && bytes[n - 3] == 10 && bytes[n - 2] == 13 && bytes[n - 1] == 10)
                return Encoding.ASCII.GetString(bytes.ToArray());
        }
        return null;
    }

    static HeldStreamClient[] OpenFourHeldStreams(EmbeddedDualProxyRelay relay, string httpHost, string tlsHost, string tlsPin, string tag) {
        var streams = new[] {
            new HeldStreamClient("A-http-" + tag, relay.PortA, false, httpHost, null, "/hold/A-http-" + tag),
            new HeldStreamClient("A-tls-" + tag, relay.PortA, true, tlsHost, tlsPin, "/hold/A-tls-" + tag),
            new HeldStreamClient("B-http-" + tag, relay.PortB, false, httpHost, null, "/hold/B-http-" + tag),
            new HeldStreamClient("B-tls-" + tag, relay.PortB, true, tlsHost, tlsPin, "/hold/B-tls-" + tag)
        };
        foreach (var s in streams) {
            if (!s.WaitForTicks(2, 2500)) throw new InvalidOperationException("Held stream failed to receive 2 initial ticks: " + s.Label);
        }
        return streams;
    }

    static Dictionary<string, object> RunFaultAndRecoveryCycle(
        string name,
        Action injectFault,
        Action restoreUpstream,
        StudioEngine engine,
        SyntheticDualRelayBackend backend,
        ControlledTarget httpTarget,
        ControlledTarget tlsTarget,
        HostContinuityMonitor host,
        string httpHost,
        string tlsHost,
        string tlsPin,
        out bool cyclePassed) {

        var relay = backend.Relay;
        var held = OpenFourHeldStreams(relay, httpHost, tlsHost, tlsPin, name);
        try {
            long tFault = Stopwatch.GetTimestamp();
            injectFault();

            // Wait for BOTH Space A and Space B to transition to FaultCutoff + relay admitting=false + activeTunnels=0
            long tCutoffConfirmed = 0;
            var swWait = Stopwatch.StartNew();
            while (swWait.ElapsedMilliseconds < 3000) {
                var sa = engine.GetSnapshot(SpaceId.A);
                var sb = engine.GetSnapshot(SpaceId.B);
                var pa = relay.GetStats(SpaceId.A);
                var pb = relay.GetStats(SpaceId.B);
                if (sa.State == SpaceNetworkState.FaultCutoff && sb.State == SpaceNetworkState.FaultCutoff &&
                    !sa.DynamicExceptionOpen && !sb.DynamicExceptionOpen &&
                    !backend.IsExceptionOpen(SpaceId.A) && !backend.IsExceptionOpen(SpaceId.B) &&
                    !pa.Admitting && !pb.Admitting && pa.ActiveTunnels == 0 && pb.ActiveTunnels == 0) {
                    tCutoffConfirmed = Stopwatch.GetTimestamp();
                    break;
                }
                Thread.Sleep(25);
            }
            bool cutoffWithin3s = (tCutoffConfirmed > 0);
            double cutoffMs = cutoffWithin3s ? ElapsedMs(tFault, tCutoffConfirmed) : -1;

            bool allStreamsClosed = true;
            var streamReports = new List<object>();
            bool zeroPostCutoffTicks = true;
            foreach (var h in held) {
                if (!h.WaitForClosed(1500)) allStreamsClosed = false;
                var sum = h.SummarizeAroundFault(tFault, cutoffWithin3s ? tCutoffConfirmed : Stopwatch.GetTimestamp());
                if ((int)sum["ticksAfterCutoffConfirmed"] != 0) zeroPostCutoffTicks = false;
                streamReports.Add(sum);
            }

            // Record target hit baselines AFTER cutoff confirmed, then send new HTTP + HTTPS requests from BOTH A and B!
            int httpIdxBefore = httpTarget.HitCount;
            int tlsIdxBefore = tlsTarget.HitCount;
            string d1, d2, d3, d4;
            bool newHttpA = SendOneShotThroughProxy(relay.PortA, false, httpHost, null, "/req/postcut-A-" + name, out d1);
            bool newTlsA = SendOneShotThroughProxy(relay.PortA, true, tlsHost, tlsPin, "/req/postcut-A-" + name, out d2);
            bool newHttpB = SendOneShotThroughProxy(relay.PortB, false, httpHost, null, "/req/postcut-B-" + name, out d3);
            bool newTlsB = SendOneShotThroughProxy(relay.PortB, true, tlsHost, tlsPin, "/req/postcut-B-" + name, out d4);
            bool allNewBlocked = !newHttpA && !newTlsA && !newHttpB && !newTlsB;
            int newHttpTargetHits = httpTarget.CountHitsMatching("/req/postcut-", httpIdxBefore);
            int newTlsTargetHits = tlsTarget.CountHitsMatching("/req/postcut-", tlsIdxBefore);

            // Attempt premature reconnect BEFORE restoring upstream -> MUST be refused!
            var prematureA = engine.ReconnectSpaceNetwork(SpaceId.A);
            bool prematureRefused = (prematureA.State == SpaceNetworkState.FaultCutoff && !prematureA.DynamicExceptionOpen);

            // Capture probe failure details during fault
            var faultProbe = relay.LastProbeResult;
            bool hostOkDuringFault = host.CheckStage("fault-" + name);

            // Recovery: restore upstream -> require fresh end-to-end probe -> verify ZERO old-request replay!
            int httpIdxPreRecover = httpTarget.HitCount;
            int tlsIdxPreRecover = tlsTarget.HitCount;
            restoreUpstream();

            var recA = engine.ReconnectSpaceNetwork(SpaceId.A);
            var recB = engine.ReconnectSpaceNetwork(SpaceId.B);
            var recoveryProbe = relay.LastProbeResult;

            // Verify the fresh recovery probe actually hit BOTH controlled HTTP and TLS targets with a fresh nonce!
            int freshProbeHttpHits = httpTarget.CountHitsMatching("/probe/", httpIdxPreRecover);
            int freshProbeTlsHits = tlsTarget.CountHitsMatching("/probe/" + recoveryProbe.Nonce, tlsIdxPreRecover);
            // Verify ZERO replay of old /hold/ or /req/postcut- requests after recovery!
            Thread.Sleep(250);
            int replayedOldHttp = httpTarget.CountHitsMatching("/hold/", httpIdxPreRecover) + httpTarget.CountHitsMatching("/req/postcut-", httpIdxPreRecover);
            int replayedOldTls = tlsTarget.CountHitsMatching("/hold/", httpIdxPreRecover) + tlsTarget.CountHitsMatching("/req/postcut-", tlsIdxPreRecover);

            // Verify new post-recovery requests succeed for both Space A and Space B
            string r1, r2, r3, r4;
            bool recHttpA = SendOneShotThroughProxy(relay.PortA, false, httpHost, null, "/req/recovered-A-" + name, out r1);
            bool recTlsA = SendOneShotThroughProxy(relay.PortA, true, tlsHost, tlsPin, "/req/recovered-A-" + name, out r2);
            bool recHttpB = SendOneShotThroughProxy(relay.PortB, false, httpHost, null, "/req/recovered-B-" + name, out r3);
            bool recTlsB = SendOneShotThroughProxy(relay.PortB, true, tlsHost, tlsPin, "/req/recovered-B-" + name, out r4);
            bool recoveredTrafficOk = recHttpA && recTlsA && recHttpB && recTlsB;

            cyclePassed = cutoffWithin3s && allStreamsClosed && zeroPostCutoffTicks &&
                allNewBlocked && (newHttpTargetHits == 0) && (newTlsTargetHits == 0) &&
                prematureRefused && hostOkDuringFault &&
                (recA.State == SpaceNetworkState.ProxyOnline) && (recB.State == SpaceNetworkState.ProxyOnline) &&
                (recoveryProbe != null && recoveryProbe.Ok && recoveryProbe.TlsAuthenticated && recoveryProbe.OriginNonceMatched && recoveryProbe.HttpForwardOk) &&
                (freshProbeHttpHits >= 1) && (freshProbeTlsHits >= 1) &&
                (replayedOldHttp == 0) && (replayedOldTls == 0) && recoveredTrafficOk;

            return new Dictionary<string, object> {
                { "passed", cyclePassed },
                { "cutoffElapsedMs", cutoffMs },
                { "faultProbeReason", faultProbe != null ? faultProbe.Reason : "" },
                { "faultProbeConnectCode", faultProbe != null ? faultProbe.ConnectStatusCode : 0 },
                { "faultProbeTlsAuth", faultProbe != null && faultProbe.TlsAuthenticated },
                { "allOldStreamsClosed", allStreamsClosed },
                { "zeroPostCutoffTicks", zeroPostCutoffTicks },
                { "streams", streamReports },
                { "allPostCutoffRequestsBlocked", allNewBlocked },
                { "postCutoffTargetHits", new Dictionary<string, object> { { "http", newHttpTargetHits }, { "tls", newTlsTargetHits } } },
                { "prematureReconnectRefused", prematureRefused },
                { "hostContinuousDuringFault", hostOkDuringFault },
                { "recoveryProbe", new Dictionary<string, object> {
                    { "ok", recoveryProbe != null && recoveryProbe.Ok },
                    { "elapsedMs", recoveryProbe != null ? recoveryProbe.ElapsedMs : -1 },
                    { "nonce", recoveryProbe != null ? recoveryProbe.Nonce : "" },
                    { "freshProbeHttpHits", freshProbeHttpHits },
                    { "freshProbeTlsHits", freshProbeTlsHits }
                }},
                { "oldRequestsReplayedAfterRecovery", new Dictionary<string, object> { { "http", replayedOldHttp }, { "tls", replayedOldTls } } },
                { "postRecoveryDualSpaceOk", recoveredTrafficOk }
            };
        } finally {
            foreach (var h in held) h.Dispose();
        }
    }

    static int Main(string[] args) {
        string reportPath = args.Length >= 1 ? args[0] : null;
        const string httpHost = "studio-http-synth.test";
        const string tlsHost = "studio-tls-synth.test";

        var checks = new Dictionary<string, bool>();
        var scenarios = new Dictionary<string, object>();
        string errorMsg = null;

        using (var httpTarget = new ControlledTarget(null))
        using (var tlsTarget = new ControlledTarget(CreateEphemeralSelfSignedCert(tlsHost)))
        using (var wrongCertTarget = new ControlledTarget(CreateEphemeralSelfSignedCert(tlsHost)))
        using (var upstream = new ControlledUpstreamProxy(httpTarget.Port, tlsTarget.Port, wrongCertTarget.Port, httpHost, tlsHost))
        using (var host = new HostContinuityMonitor()) {
            try {
                bool hostBaseline = host.CheckStage("baseline");

                var probeCfg = UpstreamHealthProbeConfig.CreateSyntheticControlled(
                    tlsHost, 443, "/probe/", tlsTarget.CertPinSha256,
                    httpHost, 80, "/probe/",
                    850 /* tight deadline */, 120 /* fast watchdog cadence */);

                // === 1. Cold-Start Fail-Closed Matrix (offline, refuse, silent, fake-CONNECT-200, wrong-cert) ===
                upstream.StopListening();
                using (var backend = new SyntheticDualRelayBackend("127.0.0.1", upstream.Port, probeCfg))
                using (var engine = new StudioEngine(backend, LiveSessionMode.PreviewOnly)) {
                    engine.ConfigureHealthProbe(probeCfg);
                    string errUp;
                    engine.ConfigureUpstreamMode("127.0.0.1", upstream.Port, true, false, out errUp);

                    // 1a. Reserved port 10810 still hard-blocked
                    string err10810;
                    bool guard10810 = !engine.ConfigureUpstreamMode("127.0.0.1", 10810, true, false, out err10810);

                    // 1b. Cold start while upstream is stopped
                    int h0 = httpTarget.HitCount, t0 = tlsTarget.HitCount;
                    var coldA = engine.StartSpace(SpaceId.A);
                    var coldB = engine.StartSpace(SpaceId.B);
                    string c1, c2;
                    bool coldHitA = SendOneShotThroughProxy(backend.Relay.PortA, false, httpHost, null, "/req/cold-A", out c1);
                    bool coldHitB = SendOneShotThroughProxy(backend.Relay.PortB, true, tlsHost, tlsTarget.CertPinSha256, "/req/cold-B", out c2);
                    bool coldZeroTargetHits = !coldHitA && !coldHitB && (httpTarget.HitCount == h0) && (tlsTarget.HitCount == t0);
                    bool hostCold = host.CheckStage("cold");

                    // 1c. Upstream TCP up in REFUSE -> must remain fail-closed!
                    upstream.Mode = "refuse";
                    upstream.StartListening(upstream.Port);
                    var pRefuse = backend.Relay.ProbeUpstreamDetailed();
                    var recRefuse = engine.ReconnectSpaceNetwork(SpaceId.A);

                    // 1d. Upstream TCP up in SILENT -> must remain fail-closed!
                    upstream.Mode = "silent";
                    var pSilent = backend.Relay.ProbeUpstreamDetailed();
                    var recSilent = engine.ReconnectSpaceNetwork(SpaceId.A);

                    // 1e. Upstream TCP up in FAKE CONNECT 200 -> must NOT treat CONNECT 200 as healthy!
                    upstream.Mode = "fake-connect-200";
                    var pFake200 = backend.Relay.ProbeUpstreamDetailed();
                    var recFake200 = engine.ReconnectSpaceNetwork(SpaceId.A);

                    // 1f. Upstream TCP up routing to WRONG TLS CERT -> must reject cert mismatch!
                    upstream.Mode = "wrong-cert";
                    var pWrongCert = backend.Relay.ProbeUpstreamDetailed();
                    var recWrongCert = engine.ReconnectSpaceNetwork(SpaceId.A);

                    checks["coldStartFailClosedAllModes"] =
                        guard10810 && hostBaseline && hostCold &&
                        (coldA.State == SpaceNetworkState.ColdBlocked) && (coldB.State == SpaceNetworkState.ColdBlocked) &&
                        coldZeroTargetHits &&
                        (!pRefuse.Ok && pRefuse.TcpConnected && pRefuse.Reason == "connect-refused" && recRefuse.State == SpaceNetworkState.FaultCutoff) &&
                        (!pSilent.Ok && pSilent.TcpConnected && (pSilent.Reason == "connect-timeout" || pSilent.Reason == "probe-deadline") && recSilent.State == SpaceNetworkState.FaultCutoff) &&
                        (!pFake200.Ok && pFake200.ConnectStatusCode == 200 && !pFake200.TlsAuthenticated && recFake200.State == SpaceNetworkState.FaultCutoff) &&
                        (!pWrongCert.Ok && pWrongCert.ConnectStatusCode == 200 && !pWrongCert.TlsAuthenticated && pWrongCert.Reason == "tls-cert-mismatch" && recWrongCert.State == SpaceNetworkState.FaultCutoff);

                    scenarios["coldStartMatrix"] = new Dictionary<string, object> {
                        { "reserved10810Blocked", guard10810 },
                        { "refuseProbe", pRefuse },
                        { "silentProbe", pSilent },
                        { "fakeConnect200Probe", pFake200 },
                        { "wrongCertProbe", pWrongCert }
                    };

                    // === 2. Healthy Dual-Space Baseline ===
                    upstream.Mode = "serve";
                    var onA = engine.ReconnectSpaceNetwork(SpaceId.A);
                    var onB = engine.ReconnectSpaceNetwork(SpaceId.B);
                    string h1, h2, h3, h4;
                    bool okHa = SendOneShotThroughProxy(backend.Relay.PortA, false, httpHost, null, "/req/healthy-A", out h1);
                    bool okTa = SendOneShotThroughProxy(backend.Relay.PortA, true, tlsHost, tlsTarget.CertPinSha256, "/req/healthy-A", out h2);
                    bool okHb = SendOneShotThroughProxy(backend.Relay.PortB, false, httpHost, null, "/req/healthy-B", out h3);
                    bool okTb = SendOneShotThroughProxy(backend.Relay.PortB, true, tlsHost, tlsTarget.CertPinSha256, "/req/healthy-B", out h4);
                    bool hostHealthy = host.CheckStage("healthy");
                    checks["dualSpaceHealthyEndToEnd"] =
                        (onA.State == SpaceNetworkState.ProxyOnline) && (onB.State == SpaceNetworkState.ProxyOnline) &&
                        (onA.ProxyPort != onB.ProxyPort) && okHa && okTa && okHb && okTb && hostHealthy;

                    // === 3. Fault #1: REFUSE (TCP up, HTTP 503) + Recovery ===
                    bool refusePassed;
                    scenarios["faultRefuse"] = RunFaultAndRecoveryCycle(
                        "refuse",
                        () => { upstream.Mode = "refuse"; },
                        () => { upstream.Mode = "serve"; },
                        engine, backend, httpTarget, tlsTarget, host, httpHost, tlsHost, tlsTarget.CertPinSha256, out refusePassed);
                    checks["faultRefuseCutoffAndRecovery"] = refusePassed;

                    // === 4. Fault #2: SILENT (TCP up, hangs silently) + Recovery ===
                    bool silentPassed;
                    scenarios["faultSilent"] = RunFaultAndRecoveryCycle(
                        "silent",
                        () => { upstream.Mode = "silent"; },
                        () => { upstream.Mode = "serve"; },
                        engine, backend, httpTarget, tlsTarget, host, httpHost, tlsHost, tlsTarget.CertPinSha256, out silentPassed);
                    checks["faultSilentCutoffAndRecovery"] = silentPassed;

                    // === 5. Fault #3: FAKE CONNECT 200 (TCP up, CONNECT returns 200 then drops) + Recovery ===
                    bool fake200Passed;
                    scenarios["faultFakeConnect200"] = RunFaultAndRecoveryCycle(
                        "fake-connect-200",
                        () => { upstream.Mode = "fake-connect-200"; },
                        () => { upstream.Mode = "serve"; },
                        engine, backend, httpTarget, tlsTarget, host, httpHost, tlsHost, tlsTarget.CertPinSha256, out fake200Passed);
                    checks["faultFakeConnect200CutoffAndRecovery"] = fake200Passed;

                    // === 6. Fault #4: UPSTREAM EXIT (listener stopped) + Recovery ===
                    bool exitPassed;
                    scenarios["faultUpstreamExit"] = RunFaultAndRecoveryCycle(
                        "upstream-exit",
                        () => { upstream.StopListening(); },
                        () => { upstream.Mode = "serve"; upstream.StartListening(upstream.Port); },
                        engine, backend, httpTarget, tlsTarget, host, httpHost, tlsHost, tlsTarget.CertPinSha256, out exitPassed);
                    checks["faultUpstreamExitCutoffAndRecovery"] = exitPassed;

                    // === 7. Clean Shutdown, Diagnostics Sanitization & Restored Host Controls ===
                    string diagJson = engine.BuildSanitizedDiagnosticJson();
                    bool diagHasProbe = diagJson.Contains("upstreamProbeSanitized") && diagJson.Contains("protocol-http+https");
                    engine.EmergencyKillSwitchAll();
                    bool hostRestored = host.CheckStage("restored");
                    checks["killSwitchAndSanitizedDiagnostics"] =
                        diagHasProbe && hostRestored &&
                        engine.IsSpaceStopped(SpaceId.A) && engine.IsSpaceStopped(SpaceId.B) &&
                        (backend.Relay.GetStats(SpaceId.A).ActiveTunnels == 0) &&
                        (backend.Relay.GetStats(SpaceId.B).ActiveTunnels == 0);
                }

                bool allHostStages = true;
                foreach (var kv in host.AllReadings) {
                    var row = (Dictionary<string, object>)kv.Value;
                    if (!(bool)row["ok"]) allHostStages = false;
                }
                checks["hostContinuityAllStages"] = allHostStages && host.AllReadings.Count >= 7;
            } catch (Exception ex) {
                errorMsg = ex.ToString();
            }

            bool allOk = (errorMsg == null) && checks.Count >= 8;
            foreach (var kv in checks) if (!kv.Value) allOk = false;

            var report = new Dictionary<string, object> {
                { "outcome", allOk ? "passed-proxy-protocol-health-regression" : "failed-proxy-protocol-health-regression" },
                { "utcFinished", DateTime.UtcNow.ToString("o") },
                { "error", errorMsg },
                { "checks", checks },
                { "scenarios", scenarios },
                { "hostContinuity", host.AllReadings },
                { "portsUsed", new Dictionary<string, object> {
                    { "httpTarget", httpTarget.Port },
                    { "tlsTarget", tlsTarget.Port },
                    { "wrongCertTarget", wrongCertTarget.Port },
                    { "upstream", upstream.Port }
                }}
            };

            string jsonOut = new JavaScriptSerializer().Serialize(report);
            if (!string.IsNullOrEmpty(reportPath)) {
                Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(reportPath)));
                File.WriteAllText(reportPath, jsonOut, new UTF8Encoding(false));
            } else {
                Console.WriteLine(jsonOut);
            }
            return allOk ? 0 : 1;
        }
    }
}
