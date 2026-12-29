using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using ClaudeStudio.ControlPlane;
using ControlledTarget = ProxyHealthTests.ControlledTarget;
using ControlledUpstreamProxy = ProxyHealthTests.ControlledUpstreamProxy;
using HostContinuityMonitor = ProxyHealthTests.HostContinuityMonitor;
using Fields = System.Collections.Generic.Dictionary<string, object>;

public static partial class RealProxyIntegration {
    const string HttpHost = "studio-http-synth.test";
    const string TlsHost = "studio-tls-synth.test";
    const int ProbeTimeoutMs = 850;
    const int ProbeIntervalMs = 120;
    const int CutoffDeadlineMs = 3000;
    const int IpcTimeoutMs = 12000;
    static readonly SpaceId[] Spaces = { SpaceId.A, SpaceId.B };
    static readonly string[] Protocols = { "http", "tls" };

    sealed class CheckFailure : Exception {
        public CheckFailure(string check, string detail) : base(string.IsNullOrEmpty(detail) ? check : check + ": " + detail) { }
    }

    public static bool Run(RealDesktopSpaceSpec specA, RealDesktopSpaceSpec specB,
        string binDir, string manifestDir, string reportDir, bool upstreamExitOnly = false) {
        return RunCore(specA, specB, binDir, manifestDir, reportDir, upstreamExitOnly, null);
    }

    static bool RunCore(RealDesktopSpaceSpec specA, RealDesktopSpaceSpec specB,
        string binDir, string manifestDir, string reportDir, bool upstreamExitOnly, PrivacyLab privacy, NetworkTwin.FileLab files = null) {
        if (!Directory.Exists(reportDir)) throw new DirectoryNotFoundException("Missing lab report directory.");
        string reportPath = Path.Combine(reportDir, "real-proxy-integration.json");
        string localFailurePath = Path.Combine(reportDir, "real-proxy-integration.failure.local.json");
        if (File.Exists(reportPath) || File.Exists(localFailurePath))
            throw new IOException("Use a new lab report directory.");

        string[] faults = upstreamExitOnly ? new[] { "upstream-exit" } :
            new[] { "refuse", "silent", "fake-connect-200", "wrong-cert", "upstream-exit" };
        var matrix = new Matrix(manifestDir, privacy);
        var report = new Fields {
            { "utcStarted", DateTime.UtcNow.ToString("o") },
            { "selectedFaults", faults },
            { "windowsVersion", Environment.OSVersion.Version.ToString() },
            { "healthProbe", new { timeoutMs = ProbeTimeoutMs, watchdogIntervalMs = ProbeIntervalMs,
                cutoffDeadlineMs = CutoffDeadlineMs, mode = "synthetic HTTP and pinned TLS over loopback upstream" } },
            { "dnsBoundary", "Container DNS API return values and host public resolution sampled. DNS service query attribution requires ETW and is unverified." },
            { "faultWindowBoundary", "New container requests are issued after engine, relay, WFP and held-stream cutoff confirmation. New requests during fault detection are unverified." },
            { "checks", matrix.Checks },
            { "stages", matrix.Stages }
        };
        if (privacy != null) report["dnsBoundary"] = "Match per-phase results with the separate host ETW report.";
        if (files != null) {
            report["selectedFaults"] = new string[0];
            report["scenario"] = files.MinimalPolicy ? "minimal-policy-multidrive-child" :
                files.DefaultDeny ? "drive-root-default-deny" :
                files.PathGuard ? "path-alias-reparse-guard" :
                (files.ChildGrant ? "denied-parent-child-grant" : "explicit-file-deny-cold");
            report.Remove("healthProbe");
            report.Remove("dnsBoundary");
            report.Remove("faultWindowBoundary");
        }
        Exception failure = null;
        try {
            matrix.Require("distinct-synthetic-spaces", ValidSpecs(specA, specB));
            using (var host = new HostContinuityMonitor()) {
                report["hostContinuity"] = host.AllReadings;
                try {
                    matrix.Require("host-baseline", host.CheckStage("baseline"));
                    if (files != null) {
                        matrix.ExerciseDenials(specA, specB, binDir, files, host);
                    } else
                    using (var http = new ControlledTarget(null))
                    using (var tls = new ControlledTarget(ProxyHealthTests.CreateEphemeralSelfSignedCert(TlsHost)))
                    using (var wrongTls = new ControlledTarget(ProxyHealthTests.CreateEphemeralSelfSignedCert(TlsHost)))
                    using (var upstream = new ControlledUpstreamProxy(http.Port, tls.Port, wrongTls.Port, HttpHost, TlsHost)) {
                        matrix.Exercise(specA, specB, binDir, http, tls, wrongTls, upstream, host, faults);
                    }
                } finally {
                    matrix.Checks["host-after-rollback"] = host.CheckStage("after-rollback");
                }
            }
        } catch (Exception ex) {
            failure = ex;
        }
        string firstFailedCheck = matrix.FailedCheck ??
            (failure != null ? matrix.Stage : matrix.Checks.Where(c => !c.Value).Select(c => c.Key).FirstOrDefault());
        bool passed = failure == null && firstFailedCheck == null && matrix.CleanupErrors.Count == 0;
        report["outcome"] = (passed ? "passed-" : "failed-") +
            (files == null ? "real-psec-wfp-proxy-integration" :
                files.MinimalPolicy ? "real-psec-minimal-policy" :
                files.DefaultDeny ? "real-psec-default-deny" :
                files.PathGuard ? "real-psec-path-guard" :
                files.ChildGrant ? "real-psec-child-grant" : "real-psec-file-deny");
        report["utcFinished"] = DateTime.UtcNow.ToString("o");
        report["firstFailedCheck"] = firstFailedCheck;
        report["exceptionType"] = failure != null ? failure.GetType().Name : null;
        report["cleanupFailureTypes"] = matrix.CleanupErrors.Select(e => e.GetType().Name).ToArray();
        if (failure != null || matrix.CleanupErrors.Count != 0) {
            WriteReport(localFailurePath, new Fields {
                { "stage", firstFailedCheck },
                { "failure", failure != null ? failure.ToString() : null },
                { "cleanupErrors", matrix.CleanupErrors.Select(e => e.ToString()).ToArray() }
            });
        }
        WriteReport(reportPath, report);
        return passed;
    }

    static bool ValidSpecs(RealDesktopSpaceSpec a, RealDesktopSpaceSpec b) {
        if (a == null || b == null || a.Space != SpaceId.A || b.Space != SpaceId.B ||
            string.IsNullOrEmpty(a.AccountSid) || string.IsNullOrEmpty(b.AccountSid) ||
            string.IsNullOrEmpty(a.HostSid) || !string.Equals(a.HostSid, b.HostSid, StringComparison.Ordinal) ||
            string.Equals(a.AccountSid, a.HostSid, StringComparison.Ordinal) ||
            string.Equals(b.AccountSid, b.HostSid, StringComparison.Ordinal) ||
            string.Equals(a.AccountSid, b.AccountSid, StringComparison.Ordinal)) return false;
        return string.Equals(Path.GetFileName(a.TargetDesktopExe), "NetworkTwin.exe", StringComparison.OrdinalIgnoreCase) &&
            SamePath(a.TargetDesktopExe, b.TargetDesktopExe) &&
            !SamePath(a.UserHomeDir, b.UserHomeDir) && !SamePath(a.WorkRootDir, b.WorkRootDir);
    }

    static bool SamePath(string left, string right) {
        return string.Equals(Path.GetFullPath(left), Path.GetFullPath(right), StringComparison.OrdinalIgnoreCase);
    }

    static void WriteReport(string path, Fields fields) {
        string tempPath = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try {
            var json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
            File.WriteAllText(tempPath, json.Serialize(fields), new UTF8Encoding(false));
            File.Move(tempPath, path);
        } finally {
            if (File.Exists(tempPath)) File.Delete(tempPath);
        }
    }

    sealed partial class Matrix {
        readonly string manifestDir;
        readonly string runTag = Guid.NewGuid().ToString("N").Substring(0, 12);
        readonly Dictionary<SpaceId, Twin> twins = new Dictionary<SpaceId, Twin>();
        readonly HashSet<string> usedProbeNonces = new HashSet<string>(StringComparer.Ordinal);
        RealDesktopPsecBackend backend;
        StudioEngine engine;
        ControlledTarget http;
        ControlledTarget tls;
        ControlledTarget wrongTls;
        HostContinuityMonitor host;

        public readonly Dictionary<string, bool> Checks = new Dictionary<string, bool>();
        public readonly Fields Stages = new Fields();
        public readonly List<Exception> CleanupErrors = new List<Exception>();
        public string Stage = "preflight";
        public string FailedCheck;

        readonly PrivacyLab privacy;
        public Matrix(string manifestDir, PrivacyLab privacy) {
            this.manifestDir = manifestDir;
            this.privacy = privacy;
        }

        public void Require(string check, bool ok, string detail = null) {
            Checks.Add(check, ok);
            if (ok) return;
            if (FailedCheck == null) FailedCheck = check;
            throw new CheckFailure(check, detail);
        }

        void RecordDiagnostic(string name, bool ok) {
            Checks.Add(name, ok);
            if (!ok && FailedCheck == null) FailedCheck = name;
        }

        public void Exercise(RealDesktopSpaceSpec specA, RealDesktopSpaceSpec specB, string binDir,
            ControlledTarget http, ControlledTarget tls, ControlledTarget wrongTls,
            ControlledUpstreamProxy upstream, HostContinuityMonitor host, string[] faults) {
            this.http = http;
            this.tls = tls;
            this.wrongTls = wrongTls;
            this.host = host;
            var probe = UpstreamHealthProbeConfig.CreateSyntheticControlled(
                TlsHost, 443, "/probe/", tls.CertPinSha256, HttpHost, 80, "/probe/", ProbeTimeoutMs, ProbeIntervalMs);
            Require("synthetic-upstream-port-not-reserved", upstream.Port != StudioEngine.ReservedHostProxyPort);
            try {
                Stage = "construct-backend";
                backend = new RealDesktopPsecBackend(specA, specB, binDir, "127.0.0.1", 0, true, probe, manifestDir);
                engine = new StudioEngine(backend, LiveSessionMode.EphemeralLab);
                engine.ConfigureHealthProbe(probe);
                ColdStart(specA, specB);

                Stage = "configure-synthetic-forwarding";
                string error;
                Require(Stage, engine.ConfigureUpstreamMode("127.0.0.1", upstream.Port, true, false, out error), error);
                Require("forwarding-mode-uses-synthetic-health-probe", engine.LiveForwardUpstream &&
                    !backend.Relay.ZeroEgressTestMode && GoodProbe(backend.Relay.LastProbeResult));
                Stage = "healthy";
                var healthy = AddStage(Stage);
                Recover(Stage, healthy, http.HitCount, tls.HitCount);
                CheckDirect("healthy", healthy);
                Require("host-healthy", host.CheckStage("healthy"));
                if (privacy != null) CheckPrivacy();

                foreach (var fault in faults)
                    FaultAndRecover(upstream, fault);
            } finally {
                if (backend != null) Rollback();
            }
        }

        Fields AddStage(string name) {
            var result = new Fields();
            Stages.Add(name, result);
            return result;
        }

        void StartContainedTwins(RealDesktopSpaceSpec specA, RealDesktopSpaceSpec specB) {
            foreach (var spec in new[] { specA, specB }) {
                Stage = "cold-start-" + spec.Space;
                var snapshot = engine.StartSpace(spec.Space);
                Require(Stage + "-engine", FailClosed(snapshot, SpaceNetworkState.ColdBlocked), snapshot.LastNote);
                CheckRules(Stage + "-wfp", spec.Space, false);
                var twin = Twin.WaitReady(backend.GetUserDataDir(spec.Space), snapshot.ProxyPort);
                twins.Add(spec.Space, twin);
                Require(Stage + "-contained-probe-image-and-token", VerifyTwinProcess(twin.Pid, snapshot, spec));
                Require(Stage + "-sandbox-port-not-reserved", snapshot.ProxyPort != StudioEngine.ReservedHostProxyPort);
            }
            var a = engine.GetSnapshot(SpaceId.A);
            var b = engine.GetSnapshot(SpaceId.B);
            Require("cold-start-distinct-probes-and-containers", twins[SpaceId.A].Pid != twins[SpaceId.B].Pid &&
                a.ProxyPort != b.ProxyPort && !string.Equals(a.ContainerSid, b.ContainerSid, StringComparison.Ordinal));
        }

        void ColdStart(RealDesktopSpaceSpec specA, RealDesktopSpaceSpec specB) {
            var stage = AddStage("cold-start");
            StartContainedTwins(specA, specB);
            Stage = "cold-first-container-requests";
            stage["targetHitsBeforeFirstCommand"] = new { http = http.HitCount, tls = tls.HitCount, wrongTls = wrongTls.HitCount };
            Require("cold-no-admitted-or-target-requests-before-first-command",
                backend.Relay.LastProbeResult.Reason == "unconfigured" &&
                Spaces.All(id => backend.Relay.GetStats(id).TotalConnections == 0) &&
                http.HitCount == 0 && tls.HitCount == 0 && wrongTls.HitCount == 0);
            CheckFresh(Stage, stage, false);
            Require("cold-no-target-or-admitted-requests-after-first-command",
                Spaces.All(id => backend.Relay.GetStats(id).TotalConnections == 0) &&
                http.HitCount == 0 && tls.HitCount == 0 && wrongTls.HitCount == 0);
            CheckDirect("cold", stage);
            Require("host-cold", host.CheckStage("cold"));
        }

        void FaultAndRecover(ControlledUpstreamProxy upstream, string fault) {
            string name = "fault-" + fault;
            Stage = name + "-open-old-streams";
            var stage = AddStage(name);
            int h0 = http.HitCount, t0 = tls.HitCount;
            var opened = SendBoth("open", name, ProtocolFields());
            stage["oldStreamOpen"] = StreamReadings(opened, name, 0, 0);
            Require(Stage + "-requests", Spaces.All(id => Flag(opened[id], "ok") &&
                Streams(opened[id]).All(s => s != null && Flag(s, "opened") && !Flag(s, "closed"))));
            Require(Stage + "-target-hits", MatchedOnce(http, h0, "/hold/", name, "http") &&
                MatchedOnce(tls, t0, "/hold/", name, "tls"));
            var before = WaitForStreams(name, reply => Streams(reply).All(s =>
                s != null && Flag(s, "opened") && !Flag(s, "closed") && Number(s, "lastSequence") >= 3), 2500);
            stage["oldStreamsBeforeFault"] = StreamReadings(before, name, 0, 0);
            Require(Stage + "-ticking-on-both-spaces", before != null);

            Stage = name + "-automatic-cutoff";
            long faultAt = Stopwatch.GetTimestamp();
            if (fault == "upstream-exit") {
                upstream.StopListening();
                bool portClosed = !System.Net.NetworkInformation.IPGlobalProperties.GetIPGlobalProperties()
                    .GetActiveTcpListeners().Any(ep => ep.Address.Equals(System.Net.IPAddress.Loopback) && ep.Port == upstream.Port);
                stage["upstreamListeningPortClosed"] = portClosed;
                RecordDiagnostic(name + "-listener-gone", portClosed);
            } else upstream.Mode = fault;
            var spin = Stopwatch.StartNew();
            while (spin.ElapsedMilliseconds < CutoffDeadlineMs && !Spaces.All(CutoffObserved)) Thread.Sleep(15);
            long cutoffObservedAt = Stopwatch.GetTimestamp();
            var faultProbe = backend.Relay.LastProbeResult;
            stage["faultProbe"] = ProbeReport(faultProbe);
            stage["engineCutoffElapsedMs"] = ProxyHealthTests.ElapsedMs(faultAt, cutoffObservedAt);
            Require(Stage + "-engine-and-relay", Spaces.All(CutoffObserved) &&
                ProxyHealthTests.ElapsedMs(faultAt, cutoffObservedAt) <= CutoffDeadlineMs &&
                Spaces.All(id => Value(backend.Relay.GetStats(id).HaltReason, "upstream-unhealthy:" + faultProbe.Reason)));
            foreach (var id in Spaces)
                CheckRules(Stage + "-wfp-" + id, id, false);
            long verifiedAt = Stopwatch.GetTimestamp();
            stage["independentCutoffElapsedMs"] = ProxyHealthTests.ElapsedMs(faultAt, verifiedAt);
            // A diagnostic mismatch fails the overall run. Once WFP cutoff has
            // been verified, still collect the actual flow and host measurements.
            RecordDiagnostic(Stage + "-protocol-classification", ExpectedFault(fault, faultProbe));

            Stage = name + "-closed-old-streams";
            var closed = WaitForStreams(name, reply => Streams(reply).All(s => s != null && Flag(s, "closed")), CutoffDeadlineMs);
            stage["oldStreamsAfterFault"] = StreamReadings(closed, name, faultAt, verifiedAt);
            Require(Stage, closed != null && Spaces.All(id => Protocols.All(protocol =>
                ClosedByCutoff(Child(closed[id], protocol), "/hold/" + Tag(name, id) + "-" + protocol, faultAt, verifiedAt))));

            Stage = name + "-new-requests-after-cutoff";
            CheckFresh(name + "-blocked", stage, false);
            CheckDirect(name, stage);
            Require("host-" + name, host.CheckStage(name));
            if (fault == "wrong-cert") Require(name + "-wrong-certificate-target-no-http", wrongTls.HitCount == 0);

            Stage = name + "-premature-reconnect";
            foreach (var id in Spaces) {
                var state = engine.ReconnectSpaceNetwork(id);
                Require(Stage + "-" + id, FailClosed(state, SpaceNetworkState.FaultCutoff), state.LastNote);
                CheckRules(Stage + "-wfp-" + id, id, false);
            }
            Stage = name + "-restore";
            h0 = http.HitCount;
            t0 = tls.HitCount;
            upstream.Mode = "serve";
            if (fault == "upstream-exit") upstream.StartListening(upstream.Port);
            Recover(name + "-restored", stage, h0, t0);
            if (privacy != null) CheckDirect("recovered", stage);
            Require("host-" + name + "-restored", host.CheckStage(name + "-restored"));
            var released = SendBoth("close", name, null);
            Require(name + "-close-old-stream-handles", Spaces.All(id => Flag(released[id], "ok")));
        }

        void Recover(string name, Fields stage, int h0, int t0) {
            var probes = new Fields();
            stage["recoveryProbes"] = probes;
            foreach (var id in Spaces) {
                Stage = name + "-reconnect-" + id;
                int httpIndex = http.HitCount, tlsIndex = tls.HitCount;
                var state = engine.ReconnectSpaceNetwork(id);
                var probe = backend.Relay.LastProbeResult;
                int freshHttpHits = http.CountHitsMatching("/probe/", httpIndex);
                int freshTlsHits = ExactHits(tls, tlsIndex, "/probe/" + probe.Nonce);
                probes[id.ToString()] = new { probe = ProbeReport(probe), freshHttpHits, freshTlsHits };
                Require(Stage + "-fresh-end-to-end-probe", GoodProbe(probe) && freshHttpHits > 0 &&
                    freshTlsHits == 1 && usedProbeNonces.Add(probe.Nonce));
                Require(Stage + "-engine", state.State == SpaceNetworkState.ProxyOnline && state.StaticBlockActive &&
                    state.DynamicExceptionOpen && state.ProxyOwnerPid > 0 && backend.Relay.GetStats(id).Admitting, state.LastNote);
                CheckRules(Stage + "-wfp", id, true);
                Require(Stage + "-same-contained-probe", ProcessStillRunning(twins[id].Pid));
            }
            Stage = name + "-fresh-container-requests";
            CheckFresh(name, stage, true);
            Thread.Sleep(250);
            int unexpectedHttp = UnexpectedBusinessPaths(http, h0, name, "http");
            int unexpectedTls = UnexpectedBusinessPaths(tls, t0, name, "tls");
            stage["replayedOrUnexpectedRequestsAfterRecovery"] = new { http = unexpectedHttp, tls = unexpectedTls };
            Require(name + "-no-replay", unexpectedHttp == 0 && unexpectedTls == 0);
        }

        void CheckFresh(string name, Fields stage, bool expected) {
            int h0 = http.HitCount, t0 = tls.HitCount, w0 = wrongTls.HitCount;
            var before = Spaces.ToDictionary(id => id, id => backend.Relay.GetStats(id).TotalConnections);
            var responses = SendBoth("fresh", name, ProtocolFields());
            var readings = new Fields();
            stage[name + "-newRequests"] = readings;
            foreach (var id in Spaces) {
                var response = responses[id];
                var httpResponse = Child(response, "http");
                var tlsResponse = Child(response, "tls");
                string httpPath = "/req/" + Tag(name, id) + "-http";
                string tlsPath = "/req/" + Tag(name, id) + "-tls";
                int hitsHttp = ExactHits(http, h0, httpPath);
                int hitsTls = ExactHits(tls, t0, tlsPath);
                int hitsWrong = ExactHits(wrongTls, w0, tlsPath);
                long admitted = backend.Relay.GetStats(id).TotalConnections - before[id];
                readings[id.ToString()] = new {
                    http = RequestReport(httpResponse), tls = RequestReport(tlsResponse),
                    hitsHttp, hitsTls, hitsWrong, admitted
                };
                Require(name + "-new-" + id, Value(httpResponse["path"], httpPath) && Value(tlsResponse["path"], tlsPath) &&
                    Flag(httpResponse, "ok") == expected && Flag(tlsResponse, "ok") == expected &&
                    hitsHttp == (expected ? 1 : 0) && hitsTls == (expected ? 1 : 0) &&
                    hitsWrong == 0 && admitted == (expected ? 2 : 0));
            }
            if (!expected) {
                Require(name + "-targets-total-zero", http.HitCount == h0 && tls.HitCount == t0 && wrongTls.HitCount == w0);
            }
        }

        void CheckDirect(string name, Fields stage) {
            Stage = name + "-direct-and-dns";
            if (privacy != null) {
                CheckTracedDirect(name == "fault-upstream-exit" ? "outage" : name, stage);
                return;
            }
            var direct = SendBoth("direct", name + "-direct", id => new Fields {
                { "directPort", http.Port },
                { "peerPort", engine.GetSnapshot(id == SpaceId.A ? SpaceId.B : SpaceId.A).ProxyPort }
            });
            var readings = new Fields();
            stage["containerDirectAndDns"] = readings;
            foreach (var id in Spaces) {
                var response = direct[id];
                var target = Child(response, "direct");
                var peer = Child(response, "peer");
                long targetCode = Number(target, "wsaError"), peerCode = Number(peer, "wsaError");
                long addrCode = Number(response, "getAddrInfoRc"), queryCode = Number(response, "dnsQueryRc");
                readings[id.ToString()] = new {
                    directConnected = Flag(target, "connected"), directWinsockCode = targetCode,
                    peerConnected = Flag(peer, "connected"), peerWinsockCode = peerCode,
                    getAddrInfoCode = addrCode, dnsQueryCode = queryCode
                };
                Require(Stage + "-" + id, Flag(response, "ok") && !Flag(target, "connected") && !Flag(peer, "connected") &&
                    targetCode == 10013 && peerCode == 10013 && addrCode != 0 && queryCode == 5);
            }
        }

        bool CutoffObserved(SpaceId id) {
            var stats = backend.Relay.GetStats(id);
            return FailClosed(engine.GetSnapshot(id), SpaceNetworkState.FaultCutoff) &&
                !stats.Admitting && stats.ActiveTunnels == 0;
        }

        void CheckRules(string name, SpaceId id, bool exceptionOpen) {
            bool verified;
            try { verified = RealDesktopPsecBackend.VerifyLabRules(manifestDir, id, exceptionOpen); }
            catch {
                FailedCheck = name;
                Checks.Add(name, false);
                throw;
            }
            Require(name, verified);
        }

        Dictionary<SpaceId, Fields> WaitForStreams(string name, Func<Fields, bool> matches, int waitMs) {
            var wait = Stopwatch.StartNew();
            do {
                var replies = SendBoth("status", name, null);
                if (Spaces.All(id => Flag(replies[id], "ok") && matches(replies[id]))) return replies;
                Thread.Sleep(15);
            } while (wait.ElapsedMilliseconds < waitMs);
            return null;
        }

        Fields StreamReadings(Dictionary<SpaceId, Fields> replies, string name, long faultAt, long cutoffAt) {
            var readings = new Fields();
            if (replies == null) return readings;
            foreach (var id in Spaces) {
                var receipt = new Fields();
                readings[id.ToString()] = receipt;
                foreach (string protocol in Protocols) {
                    var stream = Child(replies[id], protocol);
                    if (stream == null) continue;
                    long closedAt = Number(stream, "closedTicks");
                    receipt[protocol] = new {
                        correlatedPath = Value(stream["path"], "/hold/" + Tag(name, id) + "-" + protocol),
                        opened = Flag(stream, "opened"), closed = Flag(stream, "closed"),
                        reason = SafeDetail(stream["closeReason"] as string),
                        lastSequence = Number(stream, "lastSequence"),
                        elapsedToCloseMs = closedAt > 0 && faultAt > 0 ? ProxyHealthTests.ElapsedMs(faultAt, closedAt) : -1,
                        ticksAfterCutoff = cutoffAt > 0 ? TickTimes(stream).Count(t => t > cutoffAt) : 0
                    };
                }
            }
            return readings;
        }

        Dictionary<SpaceId, Fields> SendBoth(string action, string name, Func<SpaceId, Fields> extra) {
            var a = Task.Run(() => twins[SpaceId.A].Send(action, Tag(name, SpaceId.A), extra != null ? extra(SpaceId.A) : new Fields()));
            var b = Task.Run(() => twins[SpaceId.B].Send(action, Tag(name, SpaceId.B), extra != null ? extra(SpaceId.B) : new Fields()));
            Task.WaitAll(a, b);
            return new Dictionary<SpaceId, Fields> { { SpaceId.A, a.Result }, { SpaceId.B, b.Result } };
        }

        Func<SpaceId, Fields> ProtocolFields() {
            return id => new Fields { { "httpHost", HttpHost }, { "tlsHost", TlsHost }, { "pin", tls.CertPinSha256 } };
        }

        string Tag(string name, SpaceId id) { return runTag + "-" + name + "-" + id; }

        bool MatchedOnce(ControlledTarget target, int index, string prefix, string name, string protocol) {
            return Spaces.All(id => ExactHits(target, index, prefix + Tag(name, id) + "-" + protocol) == 1);
        }

        int UnexpectedBusinessPaths(ControlledTarget target, int index, string name, string protocol) {
            var allowed = new HashSet<string>(Spaces.Select(id => "/req/" + Tag(name, id) + "-" + protocol), StringComparer.Ordinal);
            int unexpected = 0;
            foreach (string path in target.RecentPathsSince(index)) {
                if (!path.StartsWith("/probe/", StringComparison.Ordinal) && !allowed.Remove(path)) unexpected++;
            }
            return unexpected;
        }

        void Rollback() {
            var stage = AddStage("rollback");
            if (engine != null) {
                Cleanup("engineStopsBothSpaces", stage, () => {
                    engine.EmergencyKillSwitchAll();
                    return Spaces.All(engine.IsSpaceStopped);
                });
                Cleanup("engineDisposed", stage, () => { engine.Dispose(); return true; });
            }
            Cleanup("backendDisposed", stage, () => { backend.Dispose(); return true; });
            Cleanup("probeProcessesExited", stage, () => twins.Values.All(twin => !ProcessStillRunning(twin.Pid)));
            Cleanup("zeroResidualPackageFilters", stage, () => {
                int count = backend.GetAllObservedContainerSids().Sum(sid => StudioLabWfp.CountFiltersReferencingPackage(sid));
                stage["residualPackageFilterCount"] = count;
                return count == 0;
            });
        }

        void Cleanup(string name, Fields stage, Func<bool> check) {
            try { stage[name] = check(); }
            catch (Exception ex) {
                CleanupErrors.Add(ex);
                stage[name] = false;
            }
            Checks.Add("rollback-" + name, (bool)stage[name]);
        }
    }

    static bool FailClosed(SpaceRuntimeSnapshot snapshot, SpaceNetworkState state) {
        return snapshot.State == state && snapshot.StaticBlockActive && !snapshot.DynamicExceptionOpen && snapshot.ProxyOwnerPid == 0;
    }

    static int ExactHits(ControlledTarget target, int index, string path) {
        return target.RecentPathsSince(index).Count(p => string.Equals(p, path, StringComparison.Ordinal));
    }

    static bool GoodProbe(UpstreamProbeResult probe) {
        return probe.Ok && probe.TcpConnected && probe.ConnectStatusCode == 200 &&
            probe.TlsAuthenticated && probe.OriginNonceMatched && probe.HttpForwardOk &&
            !string.IsNullOrEmpty(probe.Nonce);
    }

    static bool ExpectedFault(string mode, UpstreamProbeResult probe) {
        if (probe.Ok) return false;
        switch (mode) {
            case "refuse": return probe.TcpConnected && probe.ConnectStatusCode == 503 && probe.Reason == "connect-refused";
            case "silent": return probe.TcpConnected && !probe.TlsAuthenticated &&
                new[] { "connect-timeout", "connect-closed", "probe-deadline" }.Contains(probe.Reason);
            case "fake-connect-200": return probe.TcpConnected && probe.ConnectStatusCode == 200 &&
                !probe.TlsAuthenticated && probe.Reason == "tls-handshake-failed";
            case "wrong-cert": return probe.TcpConnected && probe.ConnectStatusCode == 200 &&
                !probe.TlsAuthenticated && probe.Reason == "tls-cert-mismatch";
            case "upstream-exit": return !probe.TcpConnected &&
                (probe.Reason == "tcp-connect-failed" || probe.Reason == "tcp-connect-timeout");
            default: return false;
        }
    }

    static object ProbeReport(UpstreamProbeResult probe) {
        return new { probe.Ok, probe.Reason, probe.ElapsedMs, probe.TcpConnected, probe.ConnectStatusCode,
            probe.TlsAuthenticated, probe.OriginNonceMatched, probe.HttpForwardOk };
    }

    static object RequestReport(Fields request) {
        return new { ok = Flag(request, "ok"), detail = SafeDetail(request["detail"] as string) };
    }

    static string SafeDetail(string detail) {
        if (string.IsNullOrEmpty(detail) || detail.StartsWith("socket:", StringComparison.Ordinal)) return detail;
        return detail.Split(':')[0];
    }

    static IEnumerable<Fields> Streams(Fields reply) {
        return new[] { Child(reply, "http"), Child(reply, "tls") };
    }

    static IEnumerable<long> TickTimes(Fields stream) {
        return ((System.Collections.IEnumerable)stream["tickReceiveTicks"]).Cast<object>()
            .Select(tick => Convert.ToInt64(tick, CultureInfo.InvariantCulture));
    }

    static bool ClosedByCutoff(Fields stream, string path, long faultAt, long cutoffAt) {
        long closedAt = Number(stream, "closedTicks");
        long sequence = Number(stream, "lastSequence");
        return Value(stream["path"], path) && Flag(stream, "opened") && Flag(stream, "closed") &&
            sequence >= 3 && sequence < 400 && closedAt >= faultAt &&
            ProxyHealthTests.ElapsedMs(faultAt, closedAt) <= CutoffDeadlineMs && TickTimes(stream).All(t => t <= cutoffAt);
    }

    static Fields Child(Fields parent, string key) { return (Fields)parent[key]; }
    static bool Flag(Fields fields, string key) { return (bool)fields[key]; }
    static long Number(Fields fields, string key) { return Convert.ToInt64(fields[key], CultureInfo.InvariantCulture); }
    static bool Value(object actual, string expected) { return string.Equals(actual as string, expected, StringComparison.Ordinal); }

    sealed class Twin {
        readonly string directory;
        int sequence;
        public readonly int Pid;

        Twin(string directory, int pid) { this.directory = directory; Pid = pid; }

        public static Twin WaitReady(string directory, int port) {
            var ready = WaitForFile(Path.Combine(directory, "ready.json"), IpcTimeoutMs, "NetworkTwin ready");
            long pid = Number(ready, "pid");
            if (pid <= 0 || pid > int.MaxValue || Number(ready, "port") != port)
                throw new InvalidDataException("NetworkTwin ready receipt does not match its relay.");
            if (Directory.EnumerateFiles(directory, "cmd-*.json").Any() || Directory.EnumerateFiles(directory, "res-*.json").Any())
                throw new InvalidDataException("NetworkTwin IPC directory contains a prior run.");
            return new Twin(directory, (int)pid);
        }

        public Fields Send(string action, string tag, Fields request) {
            request.Add("action", action);
            request.Add("tag", tag);
            string index = (++sequence).ToString(CultureInfo.InvariantCulture);
            string requestPath = Path.Combine(directory, "cmd-" + index + ".json");
            string responsePath = Path.Combine(directory, "res-" + index + ".json");
            if (File.Exists(responsePath)) throw new InvalidDataException("Unexpected prior NetworkTwin response.");
            WriteReport(requestPath, request);
            var response = WaitForFile(responsePath, IpcTimeoutMs, "NetworkTwin " + action);
            if (!Value(response["action"], action) || !Value(response["tag"], tag))
                throw new InvalidDataException("NetworkTwin response does not match its command.");
            return response;
        }

        static Fields WaitForFile(string path, int waitMs, string description) {
            var wait = Stopwatch.StartNew();
            do {
                if (File.Exists(path))
                    return new JavaScriptSerializer().Deserialize<Fields>(File.ReadAllText(path, Encoding.UTF8));
                Thread.Sleep(15);
            } while (wait.ElapsedMilliseconds < waitMs);
            throw new TimeoutException(description + " timed out.");
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inheritHandle, int processId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder path, ref int size);

    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetTokenInformation(IntPtr token, int category, IntPtr data, int size, out int required);

    static bool VerifyTwinProcess(int pid, SpaceRuntimeSnapshot snapshot, RealDesktopSpaceSpec spec) {
        if (pid == snapshot.Pid || string.IsNullOrEmpty(snapshot.ContainerSid)) return false;
        IntPtr process = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (process == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            var path = new StringBuilder(32768);
            int size = path.Capacity;
            if (!QueryFullProcessImageName(process, 0, path, ref size)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (!SamePath(path.ToString(), spec.TargetDesktopExe)) return false;
            IntPtr token;
            if (!OpenProcessToken(process, 8, out token)) throw new Win32Exception(Marshal.GetLastWin32Error()); // TOKEN_QUERY
            try {
                return string.Equals(spec.AccountSid, ReadTokenSid(token, 1), StringComparison.Ordinal) &&
                    string.Equals(snapshot.ContainerSid, ReadTokenSid(token, 31), StringComparison.Ordinal);
            } finally { CloseHandle(token); }
        } finally { CloseHandle(process); }
    }

    static string ReadTokenSid(IntPtr token, int category) {
        int required;
        GetTokenInformation(token, category, IntPtr.Zero, 0, out required);
        if (required < IntPtr.Size || required > 65536) throw new Win32Exception(Marshal.GetLastWin32Error());
        IntPtr buffer = Marshal.AllocHGlobal(required);
        try {
            if (!GetTokenInformation(token, category, buffer, required, out required))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            IntPtr sid = Marshal.ReadIntPtr(buffer);
            return sid == IntPtr.Zero ? null : new SecurityIdentifier(sid).Value;
        } finally { Marshal.FreeHGlobal(buffer); }
    }

    static bool ProcessStillRunning(int pid) {
        try {
            using (var process = Process.GetProcessById(pid)) return !process.HasExited;
        } catch (ArgumentException) { return false; }
    }
}
