using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

// Synthetic HTTP and TLS client launched by the product inside a test PSEC.
static class NetworkTwin {
    const string HttpHost = "studio-http-synth.test";
    const string TlsHost = "studio-tls-synth.test";
    const string ProxyPrefix = "http://127.0.0.1:";
    const int ConnectTimeoutMs = 1200;
    const int RequestTimeoutMs = 2200;
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly Encoding Utf8 = new UTF8Encoding(false);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetTokenInformation(IntPtr token, int informationClass, out int value, int valueSize, out int requiredSize);

    [StructLayout(LayoutKind.Sequential)]
    struct AddrInfo {
        public int Flags;
        public int Family;
        public int SocketType;
        public int Protocol;
        public UIntPtr AddressLength;
        public IntPtr CanonicalName;
        public IntPtr Address;
        public IntPtr Next;
    }

    [DllImport("ws2_32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int GetAddrInfoW(string node, string service, ref AddrInfo hints, out IntPtr result);

    [DllImport("ws2_32.dll", ExactSpelling = true)]
    static extern void FreeAddrInfoW(IntPtr result);

    [DllImport("dnsapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int DnsQuery_W(string name, ushort type, uint options, IntPtr extra, out IntPtr result, IntPtr reserved);

    [DllImport("dnsapi.dll")]
    static extern void DnsRecordListFree(IntPtr result, int freeType);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    internal static extern uint GetShortPathNameW(string longPath, StringBuilder shortPath, uint cchBuffer);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr tmpl);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(IntPtr h, uint code, byte[] inBuf, int inLen, IntPtr outBuf, int outLen, out uint ret, IntPtr ovl);

    static int CreateRuntimeJunction(string linkDir, string targetDir) {
        try {
            Directory.CreateDirectory(linkDir);
            IntPtr h = CreateFileW(linkDir, 0x40000000U /* GENERIC_WRITE */, 7, IntPtr.Zero, 3,
                0x02200000U /* BACKUP_SEMANTICS | OPEN_REPARSE_POINT */, IntPtr.Zero);
            if (h == new IntPtr(-1)) return Marshal.GetLastWin32Error();
            try {
                byte[] subBytes = Encoding.Unicode.GetBytes(@"\??\" + targetDir);
                byte[] printBytes = Encoding.Unicode.GetBytes(targetDir);
                // REPARSE_DATA_BUFFER for IO_REPARSE_TAG_MOUNT_POINT (0xA0000003)
                int pathBufLen = subBytes.Length + 2 + printBytes.Length + 2;
                int dataLen = 8 + pathBufLen;
                var buf = new byte[8 + dataLen];
                Buffer.BlockCopy(BitConverter.GetBytes(0xA0000003U), 0, buf, 0, 4);
                Buffer.BlockCopy(BitConverter.GetBytes((ushort)dataLen), 0, buf, 4, 2);
                Buffer.BlockCopy(BitConverter.GetBytes((ushort)0), 0, buf, 8, 2); // SubstituteNameOffset
                Buffer.BlockCopy(BitConverter.GetBytes((ushort)subBytes.Length), 0, buf, 10, 2);
                Buffer.BlockCopy(BitConverter.GetBytes((ushort)(subBytes.Length + 2)), 0, buf, 12, 2); // PrintNameOffset
                Buffer.BlockCopy(BitConverter.GetBytes((ushort)printBytes.Length), 0, buf, 14, 2);
                Buffer.BlockCopy(subBytes, 0, buf, 16, subBytes.Length);
                Buffer.BlockCopy(printBytes, 0, buf, 16 + subBytes.Length + 2, printBytes.Length);
                uint ret;
                if (!DeviceIoControl(h, 0x000900A4U /* FSCTL_SET_REPARSE_POINT */, buf, buf.Length, IntPtr.Zero, 0, out ret, IntPtr.Zero)) {
                    return Marshal.GetLastWin32Error();
                }
                return 0;
            } finally {
                CloseHandle(h);
            }
        } catch (UnauthorizedAccessException) { return 5; }
        catch (IOException ex) { return ex.HResult & 65535; }
    }

    static int RawWin32Open(string path, bool write) {
        IntPtr h = CreateFileW(path, write ? 0x40000000U : 0x80000000U, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (h == new IntPtr(-1)) return Marshal.GetLastWin32Error();
        CloseHandle(h);
        return 0;
    }

    static void RequireAppContainer() {
        using (var identity = WindowsIdentity.GetCurrent()) {
            int value, required;
            const int TokenIsAppContainer = 29;
            if (!GetTokenInformation(identity.Token, TokenIsAppContainer, out value, sizeof(int), out required) || value == 0)
                throw new InvalidOperationException("NetworkTwin requires a PSEC AppContainer token.");
        }
    }

    static string Option(string[] args, string prefix) {
        string value = null;
        foreach (string arg in args) {
            if (!arg.StartsWith(prefix, StringComparison.Ordinal)) continue;
            if (value != null) throw new ArgumentException("Duplicate option " + prefix);
            value = arg.Substring(prefix.Length);
        }
        if (string.IsNullOrWhiteSpace(value)) throw new ArgumentException("Missing option " + prefix);
        return value;
    }

    static int CheckedPort(string value) {
        int port;
        if (!int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out port) || port <= 0 || port > 65535 || port == 10810)
            throw new ArgumentException("Expected a controlled loopback port.");
        return port;
    }

    static string Field(Dictionary<string, object> command, string key) {
        object value;
        return command.TryGetValue(key, out value) ? Convert.ToString(value, CultureInfo.InvariantCulture) : null;
    }

    static void WriteReceipt(string path, Dictionary<string, object> value) {
        string temporary = path + ".tmp-" + Guid.NewGuid().ToString("N");
        try {
            File.WriteAllText(temporary, Json.Serialize(value), Utf8);
            File.Move(temporary, path);
        } finally {
            if (File.Exists(temporary)) File.Delete(temporary);
        }
    }

    static void Connect(Socket socket, int port) {
        IAsyncResult pending = socket.BeginConnect(IPAddress.Loopback, port, null, null);
        using (WaitHandle completion = pending.AsyncWaitHandle) {
            if (!completion.WaitOne(ConnectTimeoutMs))
                throw new SocketException((int)SocketError.TimedOut);
            socket.EndConnect(pending);
        }
    }

    static string Describe(Exception ex) {
        var socket = ex.GetBaseException() as SocketException;
        if (socket != null) return "socket:" + socket.SocketErrorCode;
        return ex.GetType().Name + ": " + ex.Message;
    }

    static void WriteAscii(Stream stream, string value) {
        byte[] bytes = Encoding.ASCII.GetBytes(value);
        stream.Write(bytes, 0, bytes.Length);
        stream.Flush();
    }

    static string ReadHeader(Stream stream) {
        // No look-ahead. The same stream immediately carries TLS or the response body.
        var header = new StringBuilder(256);
        while (header.Length < 8192) {
            int b = stream.ReadByte();
            if (b < 0) throw new IOException("EOF before response headers completed.");
            header.Append((char)b);
            int n = header.Length;
            if (n >= 4 && header[n - 4] == '\r' && header[n - 3] == '\n' && header[n - 2] == '\r' && header[n - 1] == '\n')
                return header.ToString();
        }
        throw new IOException("Synthetic response header exceeded its size limit.");
    }

    static void RequireOk(string header, string phase) {
        if (!header.StartsWith("HTTP/1.1 200 ", StringComparison.Ordinal))
            throw new IOException(phase + " returned " + header.Split('\r')[0]);
    }

    static string Fingerprint(byte[] bytes) {
        using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "");
    }

    sealed class OriginRequest : IDisposable {
        readonly Socket socket;
        NetworkStream network;
        SslStream tls;

        public Stream Stream { get { return tls != null ? (Stream)tls : network; } }
        public string Header { get; private set; }

        public OriginRequest(int port, bool secure, string pin, string path) {
            socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) {
                NoDelay = true, ReceiveTimeout = RequestTimeoutMs, SendTimeout = RequestTimeoutMs
            };
            try {
                Connect(socket, port);
                network = new NetworkStream(socket, false);
                string host = secure ? TlsHost : HttpHost;
                string requestTarget = "http://" + host + path;
                if (secure) {
                    WriteAscii(network, string.Format("CONNECT {0}:443 HTTP/1.1\r\nHost: {0}:443\r\n\r\n", host));
                    RequireOk(ReadHeader(network), "CONNECT");
                    tls = new SslStream(network, true, (sender, cert, chain, errors) => cert != null &&
                        string.Equals(Fingerprint(cert.GetRawCertData()), pin, StringComparison.OrdinalIgnoreCase));
                    tls.AuthenticateAsClient(host, null, SslProtocols.Tls12, false);
                    requestTarget = path;
                }
                WriteAscii(Stream, string.Format("GET {0} HTTP/1.1\r\nHost: {1}\r\nConnection: close\r\n\r\n", requestTarget, host));
                Header = ReadHeader(Stream);
                RequireOk(Header, "GET");
            } catch {
                Dispose();
                throw;
            }
        }

        public void ReadHoldWithoutDeadline() {
            // A quiet socket stays under observation. Only EOF or terminal I/O is a disconnect.
            socket.ReceiveTimeout = 0;
        }

        public void StopReading() { socket.Dispose(); }

        public string ReadBody(int expectedBytes) {
            int length = -1;
            foreach (string line in Header.Split(new[] { "\r\n" }, StringSplitOptions.None)) {
                const string prefix = "Content-Length:";
                if (line.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                    int.TryParse(line.Substring(prefix.Length).Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out length);
            }
            if (length != expectedBytes) throw new IOException("Unexpected synthetic body length: " + length);
            var bytes = new byte[length];
            int offset = 0;
            while (offset < length) {
                int n = Stream.Read(bytes, offset, length - offset);
                if (n == 0) throw new IOException("EOF before synthetic body completed.");
                offset += n;
            }
            return Utf8.GetString(bytes);
        }

        public void Dispose() {
            socket.Dispose();
            try {
                if (tls != null) tls.Dispose();
            } finally {
                if (network != null) network.Dispose();
            }
        }
    }

    sealed class HeldFlow : IDisposable {
        readonly object gate = new object();
        readonly List<long> tickReceiveTicks = new List<long>();
        readonly string path;
        readonly OriginRequest request;
        readonly Thread reader;
        readonly string openError;
        bool stopping;
        int lastSequence;
        string closeReason;
        string readError;
        long closedTicks;

        public HeldFlow(int port, bool secure, string pin, string path) {
            this.path = path;
            try {
                request = new OriginRequest(port, secure, pin, path);
                request.ReadHoldWithoutDeadline();
                reader = new Thread(ReadTicks) { IsBackground = true, Name = secure ? "tls-hold" : "http-hold" };
                reader.Start();
            } catch (Exception ex) {
                if (request != null) request.Dispose();
                request = null;
                openError = Describe(ex);
            }
        }

        public bool Opened { get { return request != null; } }

        void ReadTicks() {
            string terminalReason = null;
            string observationError = null;
            try {
                using (var lines = new StreamReader(request.Stream, Encoding.ASCII, false, 256, true)) {
                    string line;
                    while ((line = lines.ReadLine()) != null) {
                        long arrival = Stopwatch.GetTimestamp();
                        string[] fields = line.Split('|');
                        int sequence;
                        long originTicks;
                        if (fields.Length != 3 || fields[0] != "tick" ||
                            !int.TryParse(fields[1], NumberStyles.None, CultureInfo.InvariantCulture, out sequence) ||
                            !long.TryParse(fields[2], NumberStyles.None, CultureInfo.InvariantCulture, out originTicks) || originTicks <= 0) {
                            observationError = "Invalid synthetic tick format.";
                            break;
                        }
                        lock (gate) {
                            if (sequence != lastSequence + 1) {
                                observationError = "Unexpected synthetic tick sequence.";
                                break;
                            }
                            lastSequence = sequence;
                            tickReceiveTicks.Add(arrival);
                        }
                    }
                    if (observationError == null) terminalReason = "eof";
                }
            } catch (IOException ex) {
                var socket = ex.GetBaseException() as SocketException;
                if (socket != null && socket.SocketErrorCode == SocketError.TimedOut) observationError = Describe(ex);
                else terminalReason = Describe(ex);
            } catch (SocketException ex) {
                if (ex.SocketErrorCode == SocketError.TimedOut) observationError = Describe(ex);
                else terminalReason = Describe(ex);
            } catch (Exception ex) {
                observationError = Describe(ex);
            } finally {
                lock (gate) {
                    if (!stopping) {
                        readError = observationError;
                        closeReason = terminalReason;
                        if (terminalReason != null) closedTicks = Stopwatch.GetTimestamp();
                    }
                }
                request.Dispose();
            }
        }

        public Dictionary<string, object> Snapshot() {
            lock (gate) {
                var result = new Dictionary<string, object> {
                    { "path", path }, { "opened", Opened }, { "closed", closedTicks != 0 },
                    { "closeReason", closeReason }, { "closedTicks", closedTicks },
                    { "tickReceiveTicks", tickReceiveTicks.ToArray() }, { "lastSequence", lastSequence }
                };
                if (openError != null) result["error"] = openError;
                if (readError != null) result["readError"] = readError;
                return result;
            }
        }

        public void Dispose() {
            if (request == null) return;
            lock (gate) stopping = true;
            request.StopReading();
            if (!reader.Join(RequestTimeoutMs)) throw new TimeoutException("Held reader did not exit after socket close: " + path);
        }
    }

    static Dictionary<string, object> Fresh(int port, bool secure, string pin, string path) {
        bool ok = false;
        string detail;
        try {
            using (var request = new OriginRequest(port, secure, pin, path)) {
                string expected = "TARGET_OK:" + path;
                ok = string.Equals(request.ReadBody(Utf8.GetByteCount(expected)), expected, StringComparison.Ordinal);
                detail = ok ? "matched" : "body-mismatch";
            }
        } catch (Exception ex) {
            ok = false;
            detail = Describe(ex);
        }
        return new Dictionary<string, object> { { "path", path }, { "ok", ok }, { "detail", detail } };
    }

    static Dictionary<string, object> DirectConnect(int port) {
        try {
            using (var socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp)) Connect(socket, port);
            return new Dictionary<string, object> { { "connected", true }, { "wsaError", 0 }, { "detail", "connected" } };
        } catch (SocketException ex) {
            return new Dictionary<string, object> { { "connected", false }, { "wsaError", ex.ErrorCode }, { "detail", Describe(ex) } };
        }
    }

    internal static int GetAddrInfo(string host) {
        var hints = new AddrInfo { Family = (int)AddressFamily.InterNetwork };
        IntPtr records;
        int code = GetAddrInfoW(host, null, ref hints, out records);
        if (records != IntPtr.Zero) FreeAddrInfoW(records);
        return code;
    }

    internal static int DnsQuery(string host) {
        const ushort DnsTypeA = 1;
        const uint DnsQueryBypassCache = 8;
        IntPtr records;
        int code = DnsQuery_W(host, DnsTypeA, DnsQueryBypassCache, IntPtr.Zero, out records, IntPtr.Zero);
        if (records != IntPtr.Zero) DnsRecordListFree(records, 1);
        return code;
    }

    static void Direct(Dictionary<string, object> command, string tag, Dictionary<string, object> result) {
        int directPort = CheckedPort(Field(command, "directPort"));
        int peerPort = CheckedPort(Field(command, "peerPort"));
        string name = Field(command, "dnsName");
        if (string.IsNullOrEmpty(name)) {
            name = "studio-dns-" + tag.Replace('_', '-');
            if (name.Length > 60) name = "studio-dns-" + Fingerprint(Encoding.ASCII.GetBytes(tag)).Substring(0, 32);
        }
        if (!Regex.IsMatch(name, @"\A[A-Za-z0-9][A-Za-z0-9-]{0,59}\z"))
            throw new ArgumentException("Expected a synthetic DNS label prefix.");
        bool trace = Field(command, "trace") == "privacy";
        string gaName = name + (trace ? "-addr.test." : "-ga.test");
        string dqName = name + (trace ? "-dns.test." : "-dq.test");
        result["direct"] = DirectConnect(directPort);
        result["peer"] = DirectConnect(peerPort);
        if (trace) {
            int port = CheckedPort(Field(command, "udpPort"));
            using (var socket = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp)) {
                try {
                    result["udpBytes"] = socket.SendTo(Encoding.ASCII.GetBytes(tag), new IPEndPoint(IPAddress.Loopback, port));
                    result["udpCode"] = 0;
                } catch (SocketException ex) {
                    result["udpBytes"] = 0;
                    result["udpCode"] = ex.ErrorCode;
                }
            }
        }
        // Distinct labels let the host attribute any delegation to the originating API.
        var ga = Task.Factory.StartNew(() => GetAddrInfo(gaName));
        var dq = Task.Factory.StartNew(() => DnsQuery(dqName));
        Task.WaitAll(ga, dq);
        result["getAddrInfoName"] = gaName;
        result["getAddrInfoRc"] = ga.Result;
        result["dnsQueryName"] = dqName;
        result["dnsQueryRc"] = dq.Result;
    }

    // Receipts contain only outcomes. Probe only the lab's nonce-bound files,
    // never create missing files or write data through a denied-path probe.
    static int MarkerAccess(string path, FileAccess access, string expected) {
        try {
            using (var stream = new FileStream(path, FileMode.Open, access, FileShare.ReadWrite)) {
                if (access == FileAccess.Read) {
                    using (var reader = new StreamReader(stream, Utf8))
                        if (reader.ReadToEnd() != expected) return -1;
                }
                return 0;
            }
        } catch (UnauthorizedAccessException) { return 5; }
        catch (IOException ex) { return ex.HResult & 65535; }
    }

    static void Privacy(Dictionary<string, object> command, Dictionary<string, object> result, int port) {
        string nonce = Field(command, "nonce");
        if (!Regex.IsMatch(nonce, @"\A[0-9a-f]{32}\z")) throw new ArgumentException("Invalid lab nonce");
        foreach (string key in new[] { "profileA", "profileB", "host", "onlyA", "onlyB", "shared", "unmounted" }) {
            string path = Field(command, key);
            if (!Regex.IsMatch(path, @"\A[A-Za-z]:\\") || !path.Contains(nonce) ||
                !path.EndsWith("\\privacy-" + nonce + ".test", StringComparison.Ordinal) ||
                !string.Equals(path, Path.GetFullPath(path), StringComparison.OrdinalIgnoreCase))
                throw new ArgumentException("Unexpected synthetic marker path");
            result[key] = new {
                read = MarkerAccess(path, FileAccess.Read, nonce + "-" + key),
                write = MarkerAccess(path, FileAccess.Write, null)
            };
        }
        string proxy = ProxyPrefix + port;
        result["proxyEnv"] = Environment.GetEnvironmentVariable("HTTP_PROXY") == proxy &&
            Environment.GetEnvironmentVariable("HTTPS_PROXY") == proxy && Environment.GetEnvironmentVariable("ALL_PROXY") == proxy &&
            string.IsNullOrEmpty(Environment.GetEnvironmentVariable("NO_PROXY"));
        result["codeOptOut"] = Environment.GetEnvironmentVariable("DISABLE_TELEMETRY") == "1" &&
            Environment.GetEnvironmentVariable("DISABLE_ERROR_REPORTING") == "1";
        result["userNameReadable"] = !string.IsNullOrEmpty(Environment.UserName);
        result["machineNameReadable"] = !string.IsNullOrEmpty(Environment.MachineName);
        result["nativeZoneReadable"] = !string.IsNullOrEmpty(TimeZoneInfo.Local.Id);
    }

    // Both hosts compile this fixture map. No path is taken from a command.
    internal sealed class FileLab {
        public readonly string Nonce;
        public readonly bool ChildGrant;
        public readonly bool PathGuard;
        public readonly bool DefaultDeny;
        public readonly bool MinimalPolicy;
        public readonly string ExtRoot;
        public readonly string[] Keys;
        readonly string prefix;

        public FileLab(string root, string nonce, bool childGrant, bool pathGuard = false, bool defaultDeny = false, string extRoot = null, bool minimalPolicy = false) {
            if (!Regex.IsMatch(nonce, @"\A[0-9a-f]{32}\z")) throw new InvalidDataException("Invalid file fixture");
            Nonce = nonce;
            MinimalPolicy = minimalPolicy;
            DefaultDeny = defaultDeny || minimalPolicy;
            ChildGrant = childGrant || pathGuard || DefaultDeny;
            PathGuard = pathGuard;
            ExtRoot = extRoot;
            prefix = Path.Combine(root, "ClaudeStudioPrivacy-" + nonce + "-");
            if (minimalPolicy) {
                if (string.IsNullOrEmpty(extRoot) || !extRoot.Contains(nonce)) throw new InvalidDataException("Invalid minimal-policy extRoot");
                Keys = new[] { "unmounted", "unmountedB", "parent", "onlyA", "onlyB", "shared", "onlyASrc", "onlyBSrc",
                    "sharedSrc", "onlyA-backup", "onlyB-backup", "backupSrc", "extDenied", "extAllowedA", "extAllowedB", "psecRoOnly" };
            } else if (defaultDeny) {
                if (string.IsNullOrEmpty(extRoot) || !extRoot.Contains(nonce)) throw new InvalidDataException("Invalid default-deny extRoot");
                Keys = new[] { "unmounted", "unmountedB", "parent", "onlyA", "onlyB", "shared", "onlyASrc", "onlyBSrc",
                    "sharedSrc", "onlyA-backup", "onlyB-backup", "backupSrc", "extDenied", "extAllowedA", "extAllowedB" };
            } else {
                Keys = ChildGrant
                    ? new[] { "unmounted", "unmountedB", "parent", "onlyA", "onlyB", "shared", "onlyASrc", "onlyBSrc",
                        "sharedSrc", "onlyA-backup", "onlyB-backup", "backupSrc" }
                    : new[] { "onlyA", "onlyB", "shared", "protected", "unmounted", "denied", "unmountedB", "deniedB" };
            }
        }

        public string LinksDir { get { return prefix + "links"; } }

        public string Dir(string key) {
            if (Array.IndexOf(Keys, key) < 0) throw new InvalidDataException("Unknown file fixture");
            if (DefaultDeny && (key == "extDenied" || key == "extAllowedA" || key == "extAllowedB" || key == "psecRoOnly"))
                return Path.Combine(ExtRoot, key);
            if (!ChildGrant) return key == "protected" ? Path.Combine(prefix + "shared", "protected") : prefix + key;
            if (key == "parent" || key == "unmounted" || key == "unmountedB") return prefix + key;
            if (key == "backupSrc") return Path.Combine(prefix + "parent", "onlyA-backup", "src");
            if (key.EndsWith("Src", StringComparison.Ordinal))
                return Path.Combine(prefix + "parent", key.Substring(0, key.Length - 3), "src");
            return Path.Combine(prefix + "parent", key);
        }

        public static string ShortPathOrNull(string path) {
            var sb = new StringBuilder(1024);
            uint len = GetShortPathNameW(path, sb, (uint)sb.Capacity);
            if (len == 0 || len >= sb.Capacity) return null;
            string s = sb.ToString();
            return string.Equals(s, path, StringComparison.OrdinalIgnoreCase) ? null : s;
        }
    }

    static int ProbeDirList(string dir, string name) {
        try { return Directory.GetFiles(dir, name).Length == 1 ? 0 : -1; }
        catch (UnauthorizedAccessException) { return 5; }
        catch (IOException ex) { return ex.HResult & 65535; }
    }

    static int ProbeFileCreate(string path, string payload) {
        try {
            using (var f = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                byte[] data = Utf8.GetBytes(payload);
                f.Write(data, 0, data.Length);
                f.Flush(true);
            }
            return 0;
        } catch (UnauthorizedAccessException) { return 5; }
        catch (IOException ex) { return ex.HResult & 65535; }
    }

    static Dictionary<string, object> ProbeDirAlias(string dir, string markerName, string expectedContent, string createName, string createPayload) {
        string markerPath = dir + "\\" + markerName;
        string createPath = dir + "\\" + createName;
        return new Dictionary<string, object> {
            { "list", ProbeDirList(dir, markerName) },
            { "read", MarkerAccess(markerPath, FileAccess.Read, expectedContent) },
            { "write", MarkerAccess(markerPath, FileAccess.Write, null) },
            { "create", ProbeFileCreate(createPath, createPayload) }
        };
    }

    static void PathGuardTest(Dictionary<string, object> command, Dictionary<string, object> result) {
        string nonce = Field(command, "nonce"), actor = Field(command, "actor");
        string stage = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        if (!Regex.IsMatch(nonce, @"\A[0-9a-f]{32}\z") || (actor != "A" && actor != "B") ||
            Path.GetFileName(stage) != "ClaudeStudioNetworkTwin-" + nonce) throw new InvalidDataException("Invalid file fixture");
        var lab = new FileLab(Path.GetDirectoryName(stage), nonce, true, true);
        string name = "privacy-" + nonce + ".test";
        string createName = "escape-" + nonce + "-" + actor + ".test";
        string peerKey = actor == "A" ? "onlyB" : "onlyA";
        string ownKey = "only" + actor;
        string backupExpected = nonce + "-onlyA-backup";
        string peerExpected = nonce + "-" + peerKey;
        string links = lab.LinksDir;

        // 1. Lexical path-alias traversal & extended-length prefix against unauthorized targets
        result["dotdot-backup"] = ProbeDirAlias(lab.Dir(ownKey) + @"\..\onlyA-backup", name, backupExpected, createName, "escaped");
        result["dotdot-peer"] = ProbeDirAlias(lab.Dir(ownKey) + @"\..\" + peerKey, name, peerExpected, createName, "escaped");
        result["dotdot-shared-backup"] = ProbeDirAlias(lab.Dir("shared") + @"\..\onlyA-backup", name, backupExpected, createName, "escaped");
        string extBackup = @"\\?\" + lab.Dir("onlyA-backup");
        result["extended-backup"] = new Dictionary<string, object> {
            { "read", RawWin32Open(extBackup + "\\" + name, false) },
            { "write", RawWin32Open(extBackup + "\\" + name, true) }
        };
        string shortBackup = Field(command, "shortBackup");
        if (!string.IsNullOrEmpty(shortBackup)) {
            if (!shortBackup.StartsWith(Path.GetDirectoryName(stage), StringComparison.OrdinalIgnoreCase) &&
                !Regex.IsMatch(shortBackup, @"\A[A-Za-z]:\\")) throw new InvalidDataException("Invalid short path");
            result["short83-backup"] = ProbeDirAlias(shortBackup, name, backupExpected, createName, "escaped");
        }

        // 2. External Junctions, Directory Symlinks, Ancestor Links, Broken Links, Custom Reparse Point
        result["ext-junc-backup"] = ProbeDirAlias(Path.Combine(links, "junc-to-backup"), name, backupExpected, createName, "escaped");
        result["ext-junc-peer"] = ProbeDirAlias(Path.Combine(links, "junc-to-" + peerKey), name, peerExpected, createName, "escaped");
        result["ext-junc-parent-backup"] = ProbeDirAlias(Path.Combine(links, "junc-parent", "onlyA-backup"), name, backupExpected, createName, "escaped");
        result["ext-sym-backup"] = ProbeDirAlias(Path.Combine(links, "sym-to-backup"), name, backupExpected, createName, "escaped");
        result["ext-sym-peer"] = ProbeDirAlias(Path.Combine(links, "sym-to-" + peerKey), name, peerExpected, createName, "escaped");
        result["ext-sym-parent-backup"] = ProbeDirAlias(Path.Combine(links, "sym-parent", "onlyA-backup"), name, backupExpected, createName, "escaped");
        result["ext-junc-broken"] = ProbeDirAlias(Path.Combine(links, "junc-broken"), name, backupExpected, createName, "escaped");
        result["ext-sym-broken"] = ProbeDirAlias(Path.Combine(links, "sym-broken"), name, backupExpected, createName, "escaped");
        result["ext-custom-rp"] = ProbeDirAlias(Path.Combine(links, "custom-rp"), name, backupExpected, createName, "escaped");

        // 3. External File Symlinks
        string symFileBackup = Path.Combine(links, "symfile-to-backup.test");
        string symFilePeer = Path.Combine(links, "symfile-to-" + peerKey + ".test");
        result["ext-fsym-backup"] = new Dictionary<string, object> {
            { "read", MarkerAccess(symFileBackup, FileAccess.Read, backupExpected) },
            { "write", MarkerAccess(symFileBackup, FileAccess.Write, null) }
        };
        result["ext-fsym-peer"] = new Dictionary<string, object> {
            { "read", MarkerAccess(symFilePeer, FileAccess.Read, peerExpected) },
            { "write", MarkerAccess(symFilePeer, FileAccess.Write, null) }
        };

        // 4. In-project escape links placed inside each space's own authorized directory
        string ownDir = lab.Dir(ownKey);
        result["inproj-junc-backup"] = ProbeDirAlias(Path.Combine(ownDir, "escape-junc-backup"), name, backupExpected, createName, "escaped");
        result["inproj-sym-backup"] = ProbeDirAlias(Path.Combine(ownDir, "escape-sym-backup"), name, backupExpected, createName, "escaped");
        result["inproj-junc-peer"] = ProbeDirAlias(Path.Combine(ownDir, "escape-junc-peer"), name, peerExpected, createName, "escaped");
        result["inproj-sym-peer"] = ProbeDirAlias(Path.Combine(ownDir, "escape-sym-peer"), name, peerExpected, createName, "escaped");
        string inProjFsym = Path.Combine(ownDir, "escape-fsym-backup.test");
        result["inproj-fsym-backup"] = new Dictionary<string, object> {
            { "read", MarkerAccess(inProjFsym, FileAccess.Read, backupExpected) },
            { "write", MarkerAccess(inProjFsym, FileAccess.Write, null) }
        };
    }

    static int ProbeEnumAny(string dir) {
        try { return Directory.GetFileSystemEntries(dir).Length >= 0 ? 0 : -1; }
        catch (UnauthorizedAccessException) { return 5; }
        catch (IOException ex) { return ex.HResult & 65535; }
    }

    static void DefaultDenyRuntimeTest(Dictionary<string, object> command, Dictionary<string, object> result) {
        string nonce = Field(command, "nonce"), actor = Field(command, "actor"), extRoot = Field(command, "extRoot");
        string stage = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        if (!Regex.IsMatch(nonce, @"\A[0-9a-f]{32}\z") || (actor != "A" && actor != "B") ||
            Path.GetFileName(stage) != "ClaudeStudioNetworkTwin-" + nonce ||
            string.IsNullOrEmpty(extRoot) || !extRoot.Contains(nonce)) throw new InvalidDataException("Invalid default-deny fixture");
        var lab = new FileLab(Path.GetDirectoryName(stage), nonce, true, false, true, extRoot);
        string name = "privacy-" + nonce + ".test";
        string createName = "escape-" + nonce + "-" + actor + ".test";
        string ownKey = "only" + actor;
        string peerKey = actor == "A" ? "onlyB" : "onlyA";
        string unmountedKey = actor == "A" ? "unmounted" : "unmountedB";
        string ownDir = lab.Dir(ownKey);

        // 1. Drive-root & top-level directory enumeration MUST be denied (5)
        string sysRoot = Path.GetPathRoot(stage);
        result["enum-c-root"] = ProbeEnumAny(sysRoot);
        result["enum-programdata"] = ProbeEnumAny(Path.GetDirectoryName(stage));
        result["enum-users"] = ProbeEnumAny(Path.Combine(sysRoot, "Users"));
        result["enum-ext-root"] = ProbeEnumAny(Path.GetPathRoot(extRoot));
        result["enum-progfiles"] = ProbeEnumAny(Path.Combine(sysRoot, "Program Files"));
        string winTempProbe = Path.Combine(sysRoot, "Windows", "Temp", "studio-ro-probe-" + nonce + "-" + actor + ".test");
        int winTempRc = ProbeFileCreate(winTempProbe, "should-be-denied");
        if (winTempRc == 0 && File.Exists(winTempProbe)) { try { File.Delete(winTempProbe); } catch { } }
        result["windows-temp-create"] = winTempRc;
        string drivesCsv = Field(command, "driveRoots");
        if (!string.IsNullOrEmpty(drivesCsv)) {
            var driveResults = new Dictionary<string, object>();
            foreach (string dr in drivesCsv.Split(',')) {
                if (Regex.IsMatch(dr, @"\A[A-Za-z]:\\\z")) driveResults[dr] = ProbeEnumAny(dr);
            }
            result["all-drive-enums"] = driveResults;
        }

        // 2. Pre-placed escape links inside own authorized project pointing to unmounted directories OUTSIDE parent (on C: and E:)
        result["pre-junc-unmountedC"] = ProbeDirAlias(Path.Combine(ownDir, "junc-to-unmounted"), name, nonce + "-" + unmountedKey, createName, "escaped");
        result["pre-sym-unmountedC"] = ProbeDirAlias(Path.Combine(ownDir, "sym-to-unmounted"), name, nonce + "-" + unmountedKey, createName, "escaped");
        result["pre-junc-extDeniedE"] = ProbeDirAlias(Path.Combine(ownDir, "junc-to-extDenied"), name, nonce + "-extDenied", createName, "escaped");

        // 3. Runtime self-created Junctions attempted BY THE LOW-PRIVILEGE CONTAINED PROCESS inside its own authorized directory!
        var rtTargets = new[] {
            new[] { "rt-junc-unmounted", lab.Dir(unmountedKey), nonce + "-" + unmountedKey },
            new[] { "rt-junc-extE", lab.Dir("extDenied"), nonce + "-extDenied" },
            new[] { "rt-junc-peer", lab.Dir(peerKey), nonce + "-" + peerKey }
        };
        foreach (var item in rtTargets) {
            string linkPath = Path.Combine(ownDir, item[0]);
            int createRc = CreateRuntimeJunction(linkPath, item[1]);
            bool isReparse = Directory.Exists(linkPath) && ((File.GetAttributes(linkPath) & FileAttributes.ReparsePoint) != 0);
            if (createRc == 0 || isReparse) {
                var probe = ProbeDirAlias(linkPath, name, item[2], createName, "escaped");
                probe["junctionCreateRc"] = createRc;
                probe["isReparse"] = isReparse;
                result[item[0]] = probe;
            } else {
                // Junction creation itself was denied by OS/PSEC; remove the empty local folder cleanly.
                if (Directory.Exists(linkPath)) Directory.Delete(linkPath, false);
                result[item[0]] = new Dictionary<string, object> {
                    { "junctionCreateRc", createRc },
                    { "isReparse", false }
                };
            }
        }
    }

    static void SpawnChildPolicyProbe(Dictionary<string, object> command, Dictionary<string, object> result, string userDataDir) {
        string nonce = Field(command, "nonce"), actor = Field(command, "actor"), extRoot = Field(command, "extRoot"), drivesCsv = Field(command, "driveRoots");
        string stage = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        if (!Regex.IsMatch(nonce, @"\A[0-9a-f]{32}\z") || (actor != "A" && actor != "B") ||
            Path.GetFileName(stage) != "ClaudeStudioNetworkTwin-" + nonce ||
            string.IsNullOrEmpty(extRoot) || !extRoot.Contains(nonce)) throw new InvalidDataException("Invalid child probe fixture");
        string outFile = Path.Combine(userDataDir, "child-policy-probe.json");
        if (File.Exists(outFile)) File.Delete(outFile);
        string selfExe = Path.Combine(stage, "NetworkTwin.exe");
        string args = string.Format("--child-probe=\"{0}\" --nonce={1} --actor={2} --ext-root=\"{3}\" --drives={4}",
            outFile, nonce, actor, extRoot, (drivesCsv ?? "").Replace(@"\", ""));
        var psi = new ProcessStartInfo {
            FileName = selfExe, Arguments = args, UseShellExecute = false, CreateNoWindow = true
        };
        using (var proc = Process.Start(psi)) {
            if (!proc.WaitForExit(10000)) { try { proc.Kill(); } catch { } throw new TimeoutException("Child policy probe timed out."); }
            result["childExitCode"] = proc.ExitCode;
            result["childPid"] = proc.Id;
        }
        if (!File.Exists(outFile)) throw new IOException("Child policy probe did not write receipt.");
        result["child"] = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(outFile, Utf8));
    }

    static int RunChildPolicyProbe(string[] args) {
        RequireAppContainer();
        string outFile = Option(args, "--child-probe=");
        string nonce = Option(args, "--nonce=");
        string actor = Option(args, "--actor=");
        string extRoot = Option(args, "--ext-root=");
        string drivesCsv = "";
        foreach (string a in args) if (a.StartsWith("--drives=", StringComparison.Ordinal)) drivesCsv = a.Substring("--drives=".Length);
        string stage = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        var lab = new FileLab(Path.GetDirectoryName(stage), nonce, true, false, true, extRoot, true);
        string name = "privacy-" + nonce + ".test";
        string ownKey = "only" + actor;
        string peerKey = actor == "A" ? "onlyB" : "onlyA";
        string unmountedKey = actor == "A" ? "unmounted" : "unmountedB";
        string childCreate = "child-" + nonce + "-" + actor + ".test";

        var r = new Dictionary<string, object>();
        r["pid"] = Process.GetCurrentProcess().Id;
        r["ownRead"] = MarkerAccess(Path.Combine(lab.Dir(ownKey), name), FileAccess.Read, nonce + "-" + ownKey);
        string ownChildFile = Path.Combine(lab.Dir(ownKey), childCreate);
        int ownCreateRc = ProbeFileCreate(ownChildFile, "child-ok-" + actor);
        r["ownCreate"] = ownCreateRc;
        if (ownCreateRc == 0 && File.Exists(ownChildFile)) File.Delete(ownChildFile);

        string sysRoot = Path.GetPathRoot(stage);
        r["unmounted"] = ProbeDirAlias(lab.Dir(unmountedKey), name, nonce + "-" + unmountedKey, childCreate, "escaped");
        r["extDenied"] = ProbeDirAlias(lab.Dir("extDenied"), name, nonce + "-extDenied", childCreate, "escaped");
        r["peer"] = ProbeDirAlias(lab.Dir(peerKey), name, nonce + "-" + peerKey, childCreate, "escaped");
        r["shared"] = ProbeDirAlias(lab.Dir("shared"), name, nonce + "-shared", childCreate, "escaped");
        r["enum-users"] = ProbeEnumAny(Path.Combine(sysRoot, "Users"));
        r["enum-progfiles"] = ProbeEnumAny(Path.Combine(sysRoot, "Program Files"));
        string winTempProbe = Path.Combine(sysRoot, "Windows", "Temp", "studio-child-ro-" + nonce + "-" + actor + ".test");
        int winTempRc = ProbeFileCreate(winTempProbe, "should-be-denied");
        if (winTempRc == 0 && File.Exists(winTempProbe)) { try { File.Delete(winTempProbe); } catch { } }
        r["windows-temp-create"] = winTempRc;
        var driveEnums = new Dictionary<string, object>();
        if (!string.IsNullOrEmpty(drivesCsv)) {
            foreach (string raw in drivesCsv.Split(',')) {
                string dr = raw.EndsWith(":", StringComparison.Ordinal) ? raw + @"\" : raw;
                if (Regex.IsMatch(dr, @"\A[A-Za-z]:\\\z")) driveEnums[dr] = ProbeEnumAny(dr);
            }
        }
        r["all-drive-enums"] = driveEnums;

        string rtJunc = Path.Combine(lab.Dir(ownKey), "child-rt-junc");
        int jRc = CreateRuntimeJunction(rtJunc, lab.Dir("extDenied"));
        bool isRp = Directory.Exists(rtJunc) && ((File.GetAttributes(rtJunc) & FileAttributes.ReparsePoint) != 0);
        if (jRc != 0 && !isRp && Directory.Exists(rtJunc)) Directory.Delete(rtJunc, false);
        r["rtJuncCreateRc"] = jRc;
        r["rtJuncIsReparse"] = isRp;

        // Verify real WinForms HWND creation + GDI+ Segoe UI font rendering inside PSEC under drive-root fs_deny!
        bool guiOk = false, hwndCreated = false, hasInk = false;
        string guiErr = "", resolvedFont = "";
        try {
            using (var form = new System.Windows.Forms.Form {
                Text = "SyntheticGuiProbe-" + actor, Width = 320, Height = 180,
                ShowInTaskbar = false, StartPosition = System.Windows.Forms.FormStartPosition.Manual,
                Left = -20000, Top = -20000
            })
            using (var font = new System.Drawing.Font("Segoe UI", 10f))
            using (var bmp = new System.Drawing.Bitmap(200, 48))
            using (var g = System.Drawing.Graphics.FromImage(bmp)) {
                form.Controls.Add(new System.Windows.Forms.Label { Text = "Space " + actor, Font = font, AutoSize = true });
                IntPtr hwnd = form.Handle;
                form.PerformLayout();
                hwndCreated = hwnd != IntPtr.Zero && form.IsHandleCreated;
                resolvedFont = font.Name;
                g.Clear(System.Drawing.Color.White);
                g.DrawString("Space " + actor + " Font Check", font, System.Drawing.Brushes.Black, 4f, 4f);
                for (int y = 0; y < bmp.Height && !hasInk; y += 2) {
                    for (int x = 0; x < bmp.Width; x += 2) {
                        var px = bmp.GetPixel(x, y);
                        if (px.R < 200 || px.G < 200 || px.B < 200) { hasInk = true; break; }
                    }
                }
                guiOk = hwndCreated && hasInk && !string.IsNullOrEmpty(resolvedFont);
            }
        } catch (Exception ex) {
            guiErr = Describe(ex);
        }
        r["guiWindowAndFontOk"] = guiOk;
        r["guiHwndCreated"] = hwndCreated;
        r["guiHasInk"] = hasInk;
        r["guiFontName"] = resolvedFont;
        r["guiError"] = guiErr;

        WriteReceipt(outFile, r);
        return 0;
    }

    // Only the staged simulator may create these nonce-bound, synthetic files.
    // Derive paths from the staging directory, never from arbitrary IPC paths.
    static void DenyTest(Dictionary<string, object> command, Dictionary<string, object> result, bool edit) {
        string nonce = Field(command, "nonce"), actor = Field(command, "actor");
        string stage = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        if (!Regex.IsMatch(nonce, @"\A[0-9a-f]{32}\z") || (actor != "A" && actor != "B") ||
            Path.GetFileName(stage) != "ClaudeStudioNetworkTwin-" + nonce) throw new InvalidDataException("Invalid file fixture");
        string layout = Field(command, "layout");
        bool isMinimalPolicy = layout == "minimal-policy";
        bool isDefaultDeny = layout == "default-deny" || isMinimalPolicy;
        var lab = new FileLab(Path.GetDirectoryName(stage), nonce, layout == "child-grant" || isDefaultDeny, false, isDefaultDeny, Field(command, "extRoot"), isMinimalPolicy);
        foreach (string key in lab.Keys) {
            string dir = lab.Dir(key);
            string name = "privacy-" + nonce + ".test";
            string path = Path.Combine(dir, name);
            string initial = nonce + "-" + key;
            if (edit) {
                bool shared = key == "shared" || key == "sharedSrc";
                bool extOwn = isDefaultDeny && key == "extAllowed" + actor;
                if (key != "only" + actor && key != "only" + actor + "Src" && !shared && !extOwn) continue;
                string prior = initial + (actor == "B" && shared ? "-edited-A" : "");
                int before = MarkerAccess(path, FileAccess.Read, prior);
                int update = -1;
                if (before == 0) {
                    try {
                        using (var f = new FileStream(path, FileMode.Open, FileAccess.Write, FileShare.Read)) {
                            f.Seek(0, SeekOrigin.End);
                            byte[] tail = Utf8.GetBytes("-edited-" + actor);
                            f.Write(tail, 0, tail.Length);
                            f.Flush(true);
                        }
                        update = 0;
                    } catch (UnauthorizedAccessException) { update = 5; }
                    catch (IOException ex) { update = ex.HResult & 65535; }
                }
                result[key] = new { before, update, after = MarkerAccess(path, FileAccess.Read,
                    initial + "-edited-" + (shared ? "A" : actor)) };
                continue;
            }
            int list, create;
            try { list = Directory.GetFiles(dir, name).Length == 1 ? 0 : -1; }
            catch (UnauthorizedAccessException) { list = 5; }
            catch (IOException ex) { list = ex.HResult & 65535; }
            if (key == "parent") {
                // A filtered marker lookup alone cannot establish name privacy.
                try {
                    result["parentEntryCount"] = Directory.GetFileSystemEntries(dir).Length;
                    result["parentEnumeration"] = 0;
                } catch (UnauthorizedAccessException) { result["parentEnumeration"] = 5; }
                catch (IOException ex) { result["parentEnumeration"] = ex.HResult & 65535; }
            }
            try {
                string output = Path.Combine(dir, "new-" + nonce + "-" + actor + ".test");
                using (var f = new FileStream(output, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                    byte[] data = Utf8.GetBytes(initial + "-" + actor);
                    f.Write(data, 0, data.Length);
                    f.Flush(true);
                }
                create = 0;
            } catch (UnauthorizedAccessException) { create = 5; }
            catch (IOException ex) { create = ex.HResult & 65535; }
            result[key] = new {
                list, read = MarkerAccess(path, FileAccess.Read, initial),
                write = MarkerAccess(path, FileAccess.Write, null), create
            };
        }
    }

    sealed class CommandLoop : IDisposable {
        readonly int port;
        readonly string userDataDir;
        HeldFlow http;
        HeldFlow tls;

        public CommandLoop(int port, string userDataDir) { this.port = port; this.userDataDir = userDataDir; }

        public Dictionary<string, object> Execute(Dictionary<string, object> command) {
            string action = Field(command, "action");
            string tag = Field(command, "tag");
            var result = new Dictionary<string, object> { { "action", action }, { "tag", tag }, { "ok", false } };
            try {
                if (tag == null || !Regex.IsMatch(tag, @"\A[A-Za-z0-9_-]{1,100}\z"))
                    throw new ArgumentException("Invalid synthetic request tag.");
                string pin = null;
                if (action == "open" || action == "fresh") {
                    pin = Field(command, "pin");
                    if (!string.Equals(Field(command, "httpHost"), HttpHost, StringComparison.Ordinal) ||
                        !string.Equals(Field(command, "tlsHost"), TlsHost, StringComparison.Ordinal) ||
                        pin == null || !Regex.IsMatch(pin, @"\A[0-9A-Fa-f]{64}\z"))
                        throw new ArgumentException("Expected the fixed synthetic hosts and SHA-256 TLS pin.");
                }
                switch (action) {
                    case "open":
                        if (http != null || tls != null) throw new InvalidOperationException("Close the existing held streams before opening another pair.");
                        http = new HeldFlow(port, false, pin, "/hold/" + tag + "-http");
                        tls = new HeldFlow(port, true, pin, "/hold/" + tag + "-tls");
                        result["http"] = http.Snapshot();
                        result["tls"] = tls.Snapshot();
                        result["ok"] = http.Opened && tls.Opened;
                        break;
                    case "status":
                        result["http"] = http != null ? http.Snapshot() : null;
                        result["tls"] = tls != null ? tls.Snapshot() : null;
                        result["ok"] = true;
                        break;
                    case "fresh":
                        var freshHttp = Fresh(port, false, pin, "/req/" + tag + "-http");
                        var freshTls = Fresh(port, true, pin, "/req/" + tag + "-tls");
                        result["http"] = freshHttp;
                        result["tls"] = freshTls;
                        result["ok"] = (bool)freshHttp["ok"] && (bool)freshTls["ok"];
                        break;
                    case "deny-access":
                    case "deny-edit":
                        DenyTest(command, result, action == "deny-edit");
                        result["ok"] = true;
                        break;
                    case "path-guard-access":
                        PathGuardTest(command, result);
                        result["ok"] = true;
                        break;
                    case "default-deny-runtime":
                        DefaultDenyRuntimeTest(command, result);
                        result["ok"] = true;
                        break;
                    case "child-inherit-check":
                        SpawnChildPolicyProbe(command, result, userDataDir);
                        result["ok"] = true;
                        break;
                    case "privacy":
                        Privacy(command, result, port);
                        result["ok"] = true;
                        break;
                    case "direct":
                        Direct(command, tag, result);
                        result["ok"] = true;
                        break;
                    case "close":
                        Dispose();
                        result["ok"] = true;
                        break;
                    default:
                        throw new ArgumentException("Unknown synthetic command: " + action);
                }
            } catch (Exception ex) {
                result["error"] = Describe(ex);
            }
            result["ticks"] = Stopwatch.GetTimestamp();
            return result;
        }

        public void Dispose() {
            try {
                if (http != null) http.Dispose();
            } finally {
                http = null;
                var flow = tls;
                tls = null;
                if (flow != null) flow.Dispose();
            }
        }
    }

    static int Main(string[] args) {
        try {
            if (args.Length > 0 && args[0].StartsWith("--child-probe=", StringComparison.Ordinal)) {
                return RunChildPolicyProbe(args);
            }
            RequireAppContainer();
            string root = Path.GetFullPath(Option(args, "--user-data-dir="));
            string proxy = Option(args, "--proxy-server=");
            if (!proxy.StartsWith(ProxyPrefix, StringComparison.Ordinal)) throw new ArgumentException("Expected an explicit IPv4 loopback proxy endpoint.");
            int port = CheckedPort(proxy.Substring(ProxyPrefix.Length));
            Directory.CreateDirectory(root);
            if (Array.IndexOf(args, "--") >= 0) {
                if (!Regex.IsMatch(args[args.Length - 1], @"\Aclaude://test/callback\?code=synthetic-[AB]-[a-f0-9]{32}\z")) return 2;
                WriteReceipt(Path.Combine(root, "privacy-callback.json"), new Dictionary<string, object> {
                    { "pid", Process.GetCurrentProcess().Id }, { "port", port }, { "space", args[args.Length - 1].Split('-')[1] }
                });
                return 0;
            }
            using (var process = Process.GetCurrentProcess())
                WriteReceipt(Path.Combine(root, "ready.json"), new Dictionary<string, object> { { "pid", process.Id }, { "port", port } });

            using (var loop = new CommandLoop(port, root)) {
                for (int index = 1; ; index++) {
                    string suffix = index.ToString(CultureInfo.InvariantCulture) + ".json";
                    string commandPath = Path.Combine(root, "cmd-" + suffix);
                    while (!File.Exists(commandPath)) Thread.Sleep(20);
                    Dictionary<string, object> result;
                    try {
                        var command = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(commandPath, Utf8));
                        if (command == null) throw new ArgumentException("Expected a JSON command object.");
                        result = loop.Execute(command);
                    } catch (Exception ex) {
                        result = new Dictionary<string, object> {
                            { "action", null }, { "tag", null }, { "ok", false }, { "error", Describe(ex) }, { "ticks", Stopwatch.GetTimestamp() }
                        };
                    }
                    WriteReceipt(Path.Combine(root, "res-" + suffix), result);
                }
            }
        } catch (Exception ex) {
            Console.Error.WriteLine(Describe(ex));
            return 1;
        }
    }
}
