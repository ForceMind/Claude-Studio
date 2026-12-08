using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace ClaudeStudio.ControlPlane {
    public sealed class UpstreamHealthProbeConfig {
        public string TargetHost { get; set; }
        public int TargetPort { get; set; }
        public string RequestMethod { get; set; }
        public string RequestPathPrefix { get; set; }
        public bool AppendFreshNonce { get; set; }
        public bool RequireBodyNonceMatch { get; set; }
        public string PinnedLeafCertSha256 { get; set; }

        // Optional dual-protocol HTTP forward probe (for N3 controlled synthetic targets)
        public bool AlsoProbeHttpForward { get; set; }
        public string HttpTargetHost { get; set; }
        public int HttpTargetPort { get; set; }
        public string HttpPathPrefix { get; set; }

        public int TimeoutMs { get; set; }
        public int WatchIntervalMs { get; set; }

        public UpstreamHealthProbeConfig() {
            TargetHost = "claude.ai";
            TargetPort = 443;
            RequestMethod = "HEAD";
            RequestPathPrefix = "/";
            AppendFreshNonce = false;
            RequireBodyNonceMatch = false;
            PinnedLeafCertSha256 = null;
            AlsoProbeHttpForward = false;
            HttpTargetHost = null;
            HttpTargetPort = 80;
            HttpPathPrefix = "/";
            TimeoutMs = 2500;
            WatchIntervalMs = 2000;
        }

        public static UpstreamHealthProbeConfig CreateDefaultLiveHttps() {
            return new UpstreamHealthProbeConfig {
                TargetHost = "claude.ai",
                TargetPort = 443,
                RequestMethod = "HEAD",
                RequestPathPrefix = "/",
                AppendFreshNonce = false,
                RequireBodyNonceMatch = false,
                PinnedLeafCertSha256 = null,
                AlsoProbeHttpForward = false,
                TimeoutMs = 2500,
                WatchIntervalMs = 2000
            };
        }

        public static UpstreamHealthProbeConfig CreateSyntheticControlled(
            string tlsHost, int tlsPort, string tlsPathPrefix, string pinnedLeafSha256,
            string httpHost, int httpPort, string httpPathPrefix,
            int timeoutMs, int watchIntervalMs) {
            return new UpstreamHealthProbeConfig {
                TargetHost = tlsHost,
                TargetPort = tlsPort,
                RequestMethod = "GET",
                RequestPathPrefix = tlsPathPrefix,
                AppendFreshNonce = true,
                RequireBodyNonceMatch = true,
                PinnedLeafCertSha256 = pinnedLeafSha256,
                AlsoProbeHttpForward = !string.IsNullOrWhiteSpace(httpHost),
                HttpTargetHost = httpHost,
                HttpTargetPort = httpPort > 0 ? httpPort : 80,
                HttpPathPrefix = string.IsNullOrEmpty(httpPathPrefix) ? "/" : httpPathPrefix,
                TimeoutMs = timeoutMs > 0 ? timeoutMs : 800,
                WatchIntervalMs = watchIntervalMs > 0 ? watchIntervalMs : 120
            };
        }
    }

    public sealed class UpstreamProbeResult {
        public bool Ok { get; set; }
        public string Mode { get; set; }
        public string Reason { get; set; }
        public double ElapsedMs { get; set; }
        public string Nonce { get; set; }
        public bool TcpConnected { get; set; }
        public int ConnectStatusCode { get; set; }
        public bool TlsAuthenticated { get; set; }
        public int OriginStatusCode { get; set; }
        public bool OriginNonceMatched { get; set; }
        public bool HttpForwardChecked { get; set; }
        public bool HttpForwardOk { get; set; }
        public int HttpForwardStatusCode { get; set; }
        public string UtcChecked { get; set; }
    }

    // Protocol-level end-to-end upstream HTTP proxy health verifier.
    // Never treats raw TCP connect OR HTTP CONNECT 200 alone as proof of upstream health:
    //   1. Connects over IPv4 to the configured upstream proxy (never resolves TargetHost locally).
    //   2. Issues HTTP CONNECT <TargetHost>:<TargetPort> and requires 200.
    //   3. Completes TLS 1.2 handshake inside the tunnel (system cert validation, or pinned leaf SHA-256 for controlled targets).
    //   4. Sends an HTTP request inside the authenticated TLS tunnel and validates the origin HTTP response
    //      (plus fresh per-probe nonce echo when probing a controlled synthetic target).
    //   5. Optionally probes forward HTTP GET through the same upstream in parallel under one bounded deadline.
    public static class UpstreamProtocolProbe {
        public static string FreshNonce() {
            byte[] b = new byte[8];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(b);
            return BitConverter.ToString(b).Replace("-", "").ToLowerInvariant();
        }

        public static UpstreamProbeResult ProbeZeroEgressTcp(string host, int port, int timeoutMs = 350) {
            var sw = Stopwatch.StartNew();
            var res = new UpstreamProbeResult {
                Mode = "zero-egress-tcp",
                UtcChecked = DateTime.UtcNow.ToString("o")
            };
            if (port <= 0 || string.IsNullOrWhiteSpace(host)) {
                res.Reason = "unconfigured";
                res.ElapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2);
                return res;
            }
            if (port == StudioEngine.ReservedHostProxyPort) {
                res.Reason = "reserved-10810";
                res.ElapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2);
                return res;
            }
            try {
                using (var tcp = new TcpClient(AddressFamily.InterNetwork)) {
                    var ar = tcp.BeginConnect(host, port, null, null);
                    if (ar.AsyncWaitHandle.WaitOne(timeoutMs)) {
                        tcp.EndConnect(ar);
                        res.TcpConnected = true;
                        res.Ok = true;
                        res.Reason = "ok";
                    } else {
                        res.Reason = "tcp-connect-timeout";
                    }
                }
            } catch {
                res.Reason = "tcp-connect-failed";
            }
            res.ElapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2);
            return res;
        }

        public static UpstreamProbeResult ProbeProtocol(string upstreamHost, int upstreamPort, UpstreamHealthProbeConfig cfg) {
            var sw = Stopwatch.StartNew();
            if (cfg == null) cfg = UpstreamHealthProbeConfig.CreateDefaultLiveHttps();
            int deadlineMs = cfg.TimeoutMs > 100 ? cfg.TimeoutMs : 2500;
            string nonce = cfg.AppendFreshNonce ? FreshNonce() : "";

            var res = new UpstreamProbeResult {
                Mode = cfg.AlsoProbeHttpForward ? "protocol-http+https" : "protocol-https",
                Nonce = nonce,
                HttpForwardChecked = cfg.AlsoProbeHttpForward,
                UtcChecked = DateTime.UtcNow.ToString("o")
            };

            if (upstreamPort <= 0 || string.IsNullOrWhiteSpace(upstreamHost)) {
                res.Reason = "unconfigured";
                res.ElapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2);
                return res;
            }
            if (upstreamPort == StudioEngine.ReservedHostProxyPort) {
                res.Reason = "reserved-10810";
                res.ElapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2);
                return res;
            }

            if (!cfg.AlsoProbeHttpForward) {
                RunHttpsTunnelProbe(upstreamHost, upstreamPort, cfg, nonce, deadlineMs, sw, res);
                res.ElapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2);
                return res;
            }

            // Dual-protocol (HTTP forward + HTTPS CONNECT/TLS/HTTP) in parallel under one strict deadline
            string httpNonce = FreshNonce();
            var tlsResult = new UpstreamProbeResult { Mode = res.Mode, Nonce = nonce, UtcChecked = res.UtcChecked };
            var httpResult = new UpstreamProbeResult { Mode = "http-forward", Nonce = httpNonce, UtcChecked = res.UtcChecked };

            var tTls = Task.Run(() => RunHttpsTunnelProbe(upstreamHost, upstreamPort, cfg, nonce, deadlineMs, sw, tlsResult));
            var tHttp = Task.Run(() => RunHttpForwardProbe(upstreamHost, upstreamPort, cfg, httpNonce, deadlineMs, sw, httpResult));

            bool finished = Task.WaitAll(new Task[] { tTls, tHttp }, deadlineMs + 150);
            res.TcpConnected = tlsResult.TcpConnected || httpResult.TcpConnected;
            res.ConnectStatusCode = tlsResult.ConnectStatusCode;
            res.TlsAuthenticated = tlsResult.TlsAuthenticated;
            res.OriginStatusCode = tlsResult.OriginStatusCode;
            res.OriginNonceMatched = tlsResult.OriginNonceMatched;
            res.HttpForwardOk = httpResult.Ok;
            res.HttpForwardStatusCode = httpResult.OriginStatusCode;

            if (!finished) {
                res.Ok = false;
                res.Reason = "probe-deadline";
            } else if (!tlsResult.Ok) {
                res.Ok = false;
                res.Reason = tlsResult.Reason;
            } else if (!httpResult.Ok) {
                res.Ok = false;
                res.Reason = "http-forward-" + httpResult.Reason;
            } else {
                res.Ok = true;
                res.Reason = "ok";
            }
            res.ElapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2);
            return res;
        }

        static int RemainingMs(Stopwatch sw, int deadlineMs) {
            int rem = deadlineMs - (int)sw.ElapsedMilliseconds;
            return rem > 0 ? rem : 0;
        }

        static void ForceAbortSocket(Socket s) {
            if (s == null) return;
            try { s.LingerState = new LingerOption(true, 0); } catch { }
            try { s.Dispose(); } catch { }
        }

        static bool IsSocketTimeout(Exception ex) {
            while (ex != null) {
                var se = ex as SocketException;
                if (se != null && se.SocketErrorCode == SocketError.TimedOut) return true;
                ex = ex.InnerException;
            }
            return false;
        }

        static void RunHttpsTunnelProbe(string upstreamHost, int upstreamPort, UpstreamHealthProbeConfig cfg,
            string nonce, int deadlineMs, Stopwatch sw, UpstreamProbeResult res) {
            Socket sock = null;
            Timer killer = null;
            bool timedOut = false;
            try {
                sock = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                var captured = sock;
                int firstRem = RemainingMs(sw, deadlineMs);
                if (firstRem <= 0) { res.Reason = "probe-deadline"; return; }
                killer = new Timer(_ => { timedOut = true; ForceAbortSocket(captured); }, null, firstRem, Timeout.Infinite);

                // 1. TCP connect to upstream proxy
                var ar = sock.BeginConnect(upstreamHost, upstreamPort, null, null);
                int cRem = RemainingMs(sw, deadlineMs);
                if (cRem <= 0 || !ar.AsyncWaitHandle.WaitOne(cRem)) {
                    res.Reason = "tcp-connect-timeout";
                    return;
                }
                sock.EndConnect(ar);
                res.TcpConnected = true;

                int ioRem = Math.Max(50, RemainingMs(sw, deadlineMs));
                sock.ReceiveTimeout = ioRem;
                sock.SendTimeout = ioRem;

                using (var ns = new NetworkStream(sock, false)) {
                    // 2. Send HTTP CONNECT (never resolve TargetHost locally)
                    string authority = cfg.TargetHost + ":" + cfg.TargetPort;
                    string connectReq = string.Format(
                        "CONNECT {0} HTTP/1.1\r\nHost: {0}\r\nProxy-Connection: keep-alive\r\n\r\n", authority);
                    byte[] connectBytes = Encoding.ASCII.GetBytes(connectReq);
                    ns.Write(connectBytes, 0, connectBytes.Length);
                    ns.Flush();

                    string connectHead = ReadHttpHeader(ns);
                    if (connectHead == null) {
                        res.Reason = timedOut ? "connect-timeout" : "connect-closed";
                        return;
                    }
                    int connectCode = ParseStatusCode(connectHead);
                    res.ConnectStatusCode = connectCode;
                    if (connectCode != 200) {
                        res.Reason = "connect-refused";
                        return;
                    }

                    // 3. Do NOT stop at CONNECT 200: authenticate TLS 1.2 end-to-end through the tunnel!
                    bool certMismatch = false;
                    RemoteCertificateValidationCallback certCb = (sender, cert, chain, sslErrors) => {
                        if (!string.IsNullOrWhiteSpace(cfg.PinnedLeafCertSha256)) {
                            if (cert == null) { certMismatch = true; return false; }
                            string leafHex = ComputeCertSha256Hex(cert);
                            bool match = string.Equals(leafHex, cfg.PinnedLeafCertSha256.Trim(), StringComparison.OrdinalIgnoreCase);
                            if (!match) certMismatch = true;
                            return match;
                        }
                        if (sslErrors != SslPolicyErrors.None) { certMismatch = true; return false; }
                        return true;
                    };

                    using (var ssl = new SslStream(ns, false, certCb)) {
                        try {
                            ssl.ReadTimeout = Math.Max(50, RemainingMs(sw, deadlineMs));
                            ssl.WriteTimeout = Math.Max(50, RemainingMs(sw, deadlineMs));
                            ssl.AuthenticateAsClient(cfg.TargetHost, null, SslProtocols.Tls12, false);
                        } catch (Exception sslEx) {
                            bool isTo = timedOut || sw.ElapsedMilliseconds >= deadlineMs || IsSocketTimeout(sslEx);
                            res.Reason = isTo ? "tls-timeout" : (certMismatch ? "tls-cert-mismatch" : "tls-handshake-failed");
                            return;
                        }
                        res.TlsAuthenticated = true;

                        // 4. Send actual HTTP request inside the authenticated TLS tunnel
                        string method = string.IsNullOrWhiteSpace(cfg.RequestMethod) ? "HEAD" : cfg.RequestMethod.Trim().ToUpperInvariant();
                        string path = (cfg.RequestPathPrefix ?? "/") + (cfg.AppendFreshNonce ? nonce : "");
                        string httpReq = string.Format(
                            "{0} {1} HTTP/1.1\r\nHost: {2}\r\nConnection: close\r\nUser-Agent: ClaudeStudioHealthProbe/1\r\n\r\n",
                            method, path, cfg.TargetHost);
                        byte[] reqBytes = Encoding.ASCII.GetBytes(httpReq);
                        ssl.Write(reqBytes, 0, reqBytes.Length);
                        ssl.Flush();

                        string originHead = ReadHttpHeader(ssl);
                        if (originHead == null) {
                            res.Reason = timedOut ? "origin-http-timeout" : "origin-http-closed";
                            return;
                        }
                        int originCode = ParseStatusCode(originHead);
                        res.OriginStatusCode = originCode;

                        if (cfg.RequireBodyNonceMatch) {
                            if (originCode != 200) {
                                res.Reason = "origin-status-invalid";
                                return;
                            }
                            string body = ReadHttpBody(ssl, originHead, 8192);
                            bool matched = !string.IsNullOrEmpty(nonce) && body != null &&
                                body.IndexOf(nonce, StringComparison.Ordinal) >= 0;
                            res.OriginNonceMatched = matched;
                            if (!matched) {
                                res.Reason = timedOut ? "origin-http-timeout" : "origin-nonce-mismatch";
                                return;
                            }
                        } else {
                            if (originCode < 100 || originCode > 599) {
                                res.Reason = "origin-status-invalid";
                                return;
                            }
                        }

                        res.Ok = true;
                        res.Reason = "ok";
                    }
                }
            } catch (Exception ex) {
                bool isTo = timedOut || sw.ElapsedMilliseconds >= deadlineMs || IsSocketTimeout(ex);
                if (string.IsNullOrEmpty(res.Reason)) {
                    res.Reason = isTo
                        ? (res.TcpConnected ? (res.ConnectStatusCode == 200 ? (res.TlsAuthenticated ? "origin-http-timeout" : "tls-timeout") : "connect-timeout") : "tcp-connect-timeout")
                        : (res.TcpConnected ? (res.ConnectStatusCode == 200 ? (res.TlsAuthenticated ? "origin-http-closed" : "tls-handshake-failed") : "connect-closed") : "tcp-connect-failed");
                }
            } finally {
                if (killer != null) { try { killer.Dispose(); } catch { } }
                ForceAbortSocket(sock);
            }
        }

        static void RunHttpForwardProbe(string upstreamHost, int upstreamPort, UpstreamHealthProbeConfig cfg,
            string nonce, int deadlineMs, Stopwatch sw, UpstreamProbeResult res) {
            Socket sock = null;
            Timer killer = null;
            bool timedOut = false;
            try {
                sock = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                var captured = sock;
                int firstRem = RemainingMs(sw, deadlineMs);
                if (firstRem <= 0) { res.Reason = "timeout"; return; }
                killer = new Timer(_ => { timedOut = true; ForceAbortSocket(captured); }, null, firstRem, Timeout.Infinite);

                var ar = sock.BeginConnect(upstreamHost, upstreamPort, null, null);
                int cRem = RemainingMs(sw, deadlineMs);
                if (cRem <= 0 || !ar.AsyncWaitHandle.WaitOne(cRem)) {
                    res.Reason = "timeout";
                    return;
                }
                sock.EndConnect(ar);
                res.TcpConnected = true;

                int ioRem = Math.Max(50, RemainingMs(sw, deadlineMs));
                sock.ReceiveTimeout = ioRem;
                sock.SendTimeout = ioRem;

                using (var ns = new NetworkStream(sock, false)) {
                    string hostPort = cfg.HttpTargetPort == 80 ? cfg.HttpTargetHost : (cfg.HttpTargetHost + ":" + cfg.HttpTargetPort);
                    string url = "http://" + hostPort + (cfg.HttpPathPrefix ?? "/") + nonce;
                    string req = string.Format(
                        "GET {0} HTTP/1.1\r\nHost: {1}\r\nProxy-Connection: close\r\nConnection: close\r\n\r\n",
                        url, cfg.HttpTargetHost);
                    byte[] bytes = Encoding.ASCII.GetBytes(req);
                    ns.Write(bytes, 0, bytes.Length);
                    ns.Flush();

                    string head = ReadHttpHeader(ns);
                    if (head == null) {
                        res.Reason = timedOut ? "timeout" : "closed";
                        return;
                    }
                    int code = ParseStatusCode(head);
                    res.OriginStatusCode = code;
                    if (code != 200) {
                        res.Reason = "refused";
                        return;
                    }
                    string body = ReadHttpBody(ns, head, 8192);
                    bool matched = !string.IsNullOrEmpty(nonce) && body != null &&
                        body.IndexOf(nonce, StringComparison.Ordinal) >= 0;
                    res.OriginNonceMatched = matched;
                    if (!matched) {
                        res.Reason = timedOut ? "timeout" : "nonce-mismatch";
                        return;
                    }
                    res.Ok = true;
                    res.Reason = "ok";
                }
            } catch (Exception ex) {
                bool isTo = timedOut || sw.ElapsedMilliseconds >= deadlineMs || IsSocketTimeout(ex);
                if (string.IsNullOrEmpty(res.Reason)) {
                    res.Reason = isTo ? "timeout" : "failed";
                }
            } finally {
                if (killer != null) { try { killer.Dispose(); } catch { } }
                ForceAbortSocket(sock);
            }
        }

        static string ReadHttpHeader(Stream stream) {
            var bytes = new List<byte>(256);
            while (bytes.Count < 16384) {
                int b = stream.ReadByte();
                if (b < 0) return null;
                bytes.Add((byte)b);
                int n = bytes.Count;
                if (n >= 4 && bytes[n - 4] == 13 && bytes[n - 3] == 10 && bytes[n - 2] == 13 && bytes[n - 1] == 10) {
                    return Encoding.ASCII.GetString(bytes.ToArray(), 0, n);
                }
            }
            return null;
        }

        static string ReadHttpBody(Stream stream, string headerBlock, int maxBytes) {
            int contentLength = -1;
            string[] lines = headerBlock.Split(new[] { "\r\n" }, StringSplitOptions.RemoveEmptyEntries);
            for (int i = 1; i < lines.Length; i++) {
                int colon = lines[i].IndexOf(':');
                if (colon <= 0) continue;
                string key = lines[i].Substring(0, colon).Trim();
                if (string.Equals(key, "Content-Length", StringComparison.OrdinalIgnoreCase)) {
                    int parsed;
                    if (int.TryParse(lines[i].Substring(colon + 1).Trim(), out parsed) && parsed >= 0) {
                        contentLength = Math.Min(parsed, maxBytes);
                    }
                }
            }
            var ms = new MemoryStream();
            byte[] buf = new byte[1024];
            while (ms.Length < maxBytes) {
                int want = buf.Length;
                if (contentLength >= 0) {
                    int left = contentLength - (int)ms.Length;
                    if (left <= 0) break;
                    if (left < want) want = left;
                }
                int n;
                try { n = stream.Read(buf, 0, want); }
                catch { break; }
                if (n <= 0) break;
                ms.Write(buf, 0, n);
            }
            return Encoding.UTF8.GetString(ms.ToArray());
        }

        static int ParseStatusCode(string headerBlock) {
            if (string.IsNullOrEmpty(headerBlock)) return 0;
            int eol = headerBlock.IndexOf("\r\n", StringComparison.Ordinal);
            string first = eol > 0 ? headerBlock.Substring(0, eol) : headerBlock;
            string[] parts = first.Split(' ');
            if (parts.Length < 2 || !parts[0].StartsWith("HTTP/", StringComparison.OrdinalIgnoreCase)) return 0;
            int code;
            return int.TryParse(parts[1], out code) ? code : 0;
        }

        static string ComputeCertSha256Hex(X509Certificate cert) {
            using (var sha = SHA256.Create()) {
                return BitConverter.ToString(sha.ComputeHash(cert.GetRawCertData())).Replace("-", "");
            }
        }
    }
}
