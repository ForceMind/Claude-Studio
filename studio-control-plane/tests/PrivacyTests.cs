using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using ClaudeStudio.ControlPlane;

static class PrivacyTests {
    static readonly string Bin = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string Lab = Path.Combine(Bin, "lab-" + Guid.NewGuid().ToString("N").Substring(0, 10));
    static readonly int Pid = Process.GetCurrentProcess().Id;
    static readonly string Preview = Path.Combine(Lab, "ClaudeStudioTwinPreview-" + Pid);
    static readonly string Native = Path.Combine(Lab, "l2");
    static readonly string Project = Path.Combine(Lab, "project-canary");
    static readonly SpaceId[] Spaces = { SpaceId.A, SpaceId.B };
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);
    static int checks, failures;
    static void Check(bool ok, string name) {
        checks++;
        if (!ok) { failures++; Console.WriteLine("FAIL " + name); }
    }
    static void Require(bool ok, string name) {
        if (!ok) throw new InvalidOperationException(name);
    }
    static void Seed() {
        Directory.CreateDirectory(Project);
        File.WriteAllText(Path.Combine(Project, "data.test"), "project");
        File.WriteAllText(Path.Combine(Lab, "fixture"), "synthetic");
        File.WriteAllText(Path.Combine(Lab, "host.test"), "host");
        Directory.CreateDirectory(Path.Combine(Lab, "shared"));
        File.WriteAllText(Path.Combine(Lab, "shared", "shared.test"), "shared");
        foreach (var id in Spaces) {
            string space = Path.Combine(Native, "Space-" + id);
            Directory.CreateDirectory(space);
            File.WriteAllText(Path.Combine(space, "own.test"), id.ToString());
        }
        foreach (string key in new[] { "TEMP", "TMP" }) Environment.SetEnvironmentVariable(key, Lab);
        foreach (string key in new[] { "PRIVACY_CANARY", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "GITHUB_TOKEN",
            "CLAUDE_CONFIG_DIR", "CLAUDE_PLUGIN_HOME", "LITELOADERCC_LOG", "NODE_OPTIONS", "CLAUDE_CODE_ENABLE_TELEMETRY",
            "OTEL_EXPORTER_OTLP_ENDPOINT", "ALL_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY" })
            Environment.SetEnvironmentVariable(key, "synthetic-only");
        foreach (string key in new[] { "DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING" }) Environment.SetEnvironmentVariable(key, null);
    }
    static void Inspect(string root, SpaceId id, string role) {
        string label = (root == Native ? "guardian" : "preview") + "/" + id + "/" + role;
        string file = Path.Combine(root, "Space-" + id, role + ".json");
        Require(SpinWait.SpinUntil(() => File.Exists(file), 8000), "Missing receipt " + label);
        var data = new JavaScriptSerializer().Deserialize<Dictionary<string, bool>>(File.ReadAllText(file));
        foreach (var p in data.Where(p => !p.Key.StartsWith("visible."))) Check(p.Value, label + "/" + p.Key);
        Console.WriteLine("OBS " + label + " read/available: " + string.Join(",", data.Where(p => p.Key.StartsWith("visible.") && p.Value).Select(p => p.Key.Substring(8))));
        if (role == "callback") Require(data["visible.callbackArgument"], "Missing synthetic callback");
    }
    static void TransfersTest() {
        const string link = "claude://test/path?code=callback-canary&state=state-canary";
        string brief = HandoffGenerator.BuildSanitizedBrief(null, SpaceId.A, SpaceId.B,
            "Keep summary\n" + link + "\nAuthorization: Bearer auth-canary\nANTHROPIC_API_KEY=key-canary",
            "Keep next steps\nhttps://login:proxy-canary@host.invalid/path");
        Check(brief.Contains("Keep summary") && brief.Contains("Keep next steps") && !brief.Contains("-canary"), "handoff secret filtering");
        string dest = Path.Combine(Lab, "templates");
        foreach (string name in new[] { ".credentials.json", ".env.local", "account-session.json", ".pending-oauth.json", "vault.dat", "oauth-callback.cmd" }) {
            string source = Path.Combine(Lab, name);
            File.WriteAllText(source, "private-fixture");
            string copy = Path.Combine(dest, name);
            var result = ProjectLeaseManager.SyncReadOnlyStaticTemplate(source, dest, true);
            Check(!result.Ok && result.Code == "FORBIDDEN_IDENTITY_ARTIFACT" && !File.Exists(copy), "reject template " + name);
            if (File.Exists(copy)) File.SetAttributes(copy, FileAttributes.Normal);
        }
        string path = Path.Combine(Lab, "settings.json"), error;
        var config = new StudioUserConfig { UpstreamHost = "http://login:proxy-canary@127.0.0.1", UpstreamPort = 12345 };
        Check(!StudioConfigStore.Save(config, out error, path) && !File.Exists(path), "credential proxy URL refused on save");
        File.WriteAllText(path, new JavaScriptSerializer().Serialize(config));
        var loaded = StudioConfigStore.Load(path);
        Check(loaded.UpstreamPort == 0 && !loaded.UpstreamHost.Contains("proxy-canary"), "credential proxy URL not restored");
        config.UpstreamHost = "test-proxy.invalid";
        Check(StudioConfigStore.Save(config, out error, path) && StudioConfigStore.Load(path).UpstreamHost == config.UpstreamHost, "plain proxy hostname accepted");
    }
    static void PreviewTest(int upstream) {
        string prior = Path.Combine(Directory.CreateDirectory(Preview).FullName, "prior.test");
        File.WriteAllText(prior, "prior");
        using (var recycled = new StudioEngine()) {
            string unused;
            Check(!recycled.LaunchTwinPreviewForSpace(SpaceId.A, null, out unused), "stale root refused");
        }
        Check(File.Exists(prior) && File.ReadAllText(prior) == "prior", "stale root preserved");
        File.Delete(prior);
        Directory.Delete(Preview);
        using (var engine = new StudioEngine()) {
            Require(!engine.IsLiveBackend && engine.ClientAdapter.DesktopExecutablePath == Path.Combine(Bin, "ClaudeDesktopTwin.exe")
                && engine.ClientAdapter.CliExecutablePath == Path.Combine(Bin, "ClaudeCliTwin.exe"), "Only test builds allowed");
            string note;
            Require(engine.ConfigureUpstreamMode("127.0.0.1", upstream, false, false, out note), "Loopback upstream");
            Require(engine.Leases.RequestMount(SpaceId.A, Project, ProjectAccessMode.ReadWrite).Ok, "A-only project");
            string shared = Path.Combine(Lab, "shared");
            Require(engine.Leases.RequestMount(SpaceId.A, shared, ProjectAccessMode.ReadWrite).Ok
                && engine.Leases.RequestMount(SpaceId.B, shared, ProjectAccessMode.ReadOnly).Ok, "Shared lease");
            Check(!engine.Leases.RequestMount(SpaceId.B, shared, ProjectAccessMode.ReadWrite).Ok, "second writer refused");
            foreach (var id in Spaces) {
                engine.GetConfig(id).DisplayName = "synthetic-display";
                Require(engine.LaunchTwinPreviewForSpace(id, Project, out note), "Cannot launch preview");
            }
            foreach (var id in Spaces) {
                string marker = Path.Combine(Preview, "Space-" + id, "own.test");
                File.WriteAllText(marker + ".tmp", id.ToString());
                File.Move(marker + ".tmp", marker);
            }
            foreach (var id in Spaces) {
                Inspect(Preview, id, "desktop");
                Inspect(Preview, id, "cli");
                Inspect(Preview, id, "mcp");
            }
            string log = string.Join("\n", engine.GetAuditLog().Select(e => e.Message));
            string diag = engine.BuildSanitizedDiagnosticJson();
            Check(!log.Contains(Lab), "no profile path in audit");
            Check(!log.Contains("127.0.0.1:" + upstream), "no upstream in audit");
            Check(!diag.Contains("project-canary") && !diag.Contains("synthetic-display"), "no display names in export");
            Check(!diag.Contains("127.0.0.1:" + upstream), "no upstream in export");
            Check(!diag.Contains("StandardName") && !diag.Contains("DaylightName"), "no native zone name in export");
        }
        Check(!Directory.Exists(Preview), "preview cleanup");
    }
    static string Exchange(string command, string ack, string line, int timeout) {
        var exchange = typeof(OAuthCallbackRouter).GetMethod("Exchange", BindingFlags.NonPublic | BindingFlags.Static);
        return (string)exchange.Invoke(null, new object[] { command, ack, line, timeout });
    }
    static void GuardianTest(SpaceId id, int port) {
        string space = Path.Combine(Native, "Space-" + id);
        string profile = Path.Combine(space, "desktop-profile"), cli = Path.Combine(space, "cli-config");
        string temp = Path.Combine(space, "temp"), local = Path.Combine(space, "local"), roam = Path.Combine(space, "roam");
        foreach (string dir in new[] { profile, cli, temp, local, roam }) Directory.CreateDirectory(dir);
        string stop = Path.Combine(temp, "stop"), command = Path.Combine(temp, "oauth-callback.cmd"), ack = Path.Combine(temp, "oauth-callback.ack");
        string exe = Path.Combine(Bin, "ClaudeDesktopTwin.exe"), cfg = Path.Combine(space, "guardian.cfg");
        string proxy = "http://127.0.0.1:" + port;
        File.WriteAllText(Path.Combine(space, "proxy.test"), proxy);
        string launch = "\"" + exe + "\" --user-data-dir=\"" + profile + "\" --space=" + id + " --proxy-server=" + proxy;
        string app = launch + " --cli-exe=\"" + Path.Combine(Bin, "ClaudeCliTwin.exe") + "\" --cli-config-dir=\"" + cli + "\""
            + (id == SpaceId.A ? " --lang=zh-CN --tz=Asia/Shanghai" : " --lang=en-US --tz=America/Los_Angeles");
        File.WriteAllText(cfg, string.Join("\n", new[] { "e=" + exe, "a=" + app, "s=" + stop, "h=" + space,
            "L=" + local, "R=" + roam, "T=" + temp, "u=synthetic-" + id, "p=" + proxy,
            id == SpaceId.A ? "g=zh_CN.UTF-8" : "g=en_US.UTF-8", id == SpaceId.A ? "z=Asia/Shanghai" : "z=America/Los_Angeles",
            "c=" + command, "o=" + ack }), Utf8);
        var psi = new ProcessStartInfo(Path.Combine(Bin, "StudioLayer2DesktopHost.exe"), "\"" + cfg + "\"") {
            UseShellExecute = false, WorkingDirectory = Lab
        };
        using (var guardian = Process.Start(psi)) {
            try {
                Inspect(Native, id, "desktop");
                Inspect(Native, id, "cli");
                string callback = launch + " -- \"claude://test?code=synthetic-code\"";
                string reply = Exchange(command, ack, callback, 4500);
                Inspect(Native, id, "callback");
                Check(reply.Contains("\"dispatched\":true") && !reply.Contains("synthetic-code")
                    && Directory.GetFiles(temp, "oauth-callback.*").Length == 0, "callback consumed");
            } finally {
                File.WriteAllText(stop, "1");
                Require(guardian.WaitForExit(8000) && guardian.ExitCode == 0, "Guardian cleanup");
            }
        }
        File.WriteAllText(command + ".tmp", "prior");
        File.WriteAllText(ack, "{\"dispatched\":true}");
        bool timeout = false, oversize = false;
        try { Exchange(command, ack, "synthetic-code", 100); }
        catch (TargetInvocationException e) { timeout = e.InnerException is TimeoutException; }
        Check(timeout && Directory.GetFiles(temp, "oauth-callback.*").Length == 0, "timeout clears command and rejects stale ack");
        try { Exchange(command, ack, new string('\u4e00', 1100), 100); }
        catch (TargetInvocationException e) { oversize = e.InnerException is InvalidDataException; }
        Check(oversize && Directory.GetFiles(temp, "oauth-callback.*").Length == 0, "UTF-8 over limit rejected");
    }
    static string SendRawProxyRequest(int port, string raw) {
        using (var tcp = new TcpClient("127.0.0.1", port)) {
            tcp.ReceiveTimeout = 3000;
            byte[] head = Encoding.ASCII.GetBytes(raw);
            var stream = tcp.GetStream();
            stream.Write(head, 0, head.Length);
            var buf = new byte[512];
            int n = stream.Read(buf, 0, buf.Length);
            return n > 0 ? Encoding.ASCII.GetString(buf, 0, n) : "";
        }
    }

    static void RelayTest(int upstream) {
        using (var relay = new EmbeddedDualProxyRelay(0, 0)) {
            relay.ConfigureUpstream("127.0.0.1", upstream, true);
            foreach (var id in Spaces) {
                string reason;
                Require(relay.ArmSpace(id, Pid, out reason), "Loopback relay not armed");
                int port = id == SpaceId.A ? relay.PortA : relay.PortB;
                Require(port != 10810, "Reserved port");
                string okReply = SendRawProxyRequest(port, "GET http://synthetic.invalid/private?code=canary HTTP/1.1\r\nHost: synthetic.invalid\r\n\r\n");
                Require(okReply.StartsWith("HTTP/1.1 502", StringComparison.Ordinal), "No synthetic relay reply");
                var stats = relay.GetStats(id);
                Check(stats.TotalConnections == 1 && stats.LastTarget == "HTTP" && stats.BlockedTelemetryConnections == 0, "no URL in " + id + " relay stats");

                foreach (string telHost in new[] { "o1234.ingest.us.sentry.io:443", "events.statsigapi.net:443", "api.segment.io:443" }) {
                    string blockedReply = SendRawProxyRequest(port, "CONNECT " + telHost + " HTTP/1.1\r\nHost: " + telHost + "\r\n\r\n");
                    Check(blockedReply.StartsWith("HTTP/1.1 403", StringComparison.Ordinal) && blockedReply.Contains("telemetry-domain-blocked"),
                        "telemetry domain blocked " + telHost + " on " + id);
                }
                var telStats = relay.GetStats(id);
                Check(telStats.BlockedTelemetryConnections == 3 && telStats.LastTarget == "BLOCKED_TELEMETRY",
                    "telemetry block counter and sanitized stats on " + id);
            }
            // Verify strict allowlist mode rejects unlisted domains (including redirector.gvt1.com) with distinct counter/header while permitting listed domains.
            relay.ConfigureStrictDomainAllowlist(new[] { "anthropic.com", "claude.ai" });
            string deniedOther = SendRawProxyRequest(relay.PortA, "CONNECT redirector.gvt1.com:443 HTTP/1.1\r\nHost: redirector.gvt1.com:443\r\n\r\n");
            string allowedCore = SendRawProxyRequest(relay.PortA, "CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n");
            var allowStatsA = relay.GetStats(SpaceId.A);
            Check(deniedOther.StartsWith("HTTP/1.1 403", StringComparison.Ordinal) && deniedOther.Contains("strict-domain-allowlist"),
                "strict allowlist blocks unlisted host with distinct policy header");
            Check(allowStatsA.BlockedAllowlistConnections == 1 && allowStatsA.BlockedTelemetryConnections == 3,
                "strict allowlist counter tracked separately from telemetry counter");
            Check(allowedCore.StartsWith("HTTP/1.1 502", StringComparison.Ordinal), "strict allowlist permits core host");
        }
    }
    static int Main() {
        var upstream = new TcpListener(IPAddress.Loopback, 0);
        try {
            Seed();
            upstream.Start(128);
            int port = ((IPEndPoint)upstream.LocalEndpoint).Port;
            Require(port != 10810, "Reserved port");
            File.WriteAllText(Path.Combine(Lab, "loopback.test"), port.ToString());
            TransfersTest();
            PreviewTest(port);
            foreach (var id in Spaces) GuardianTest(id, port);
            foreach (var url in new[] { "claude://test?code=canary", "claude://test/canary", "claude://test?canary", "claude://test#canary", "claude://canary/?x=1" }) {
                string normalized, error;
                Require(OAuthCallbackRouter.ValidateAndSanitizeCallbackUrl(url, out normalized, out error), "Invalid synthetic URL");
                string display = OAuthCallbackRouter.BuildRedactedPreview(normalized);
                Check(!display.Contains("canary") && display.Contains("[REDACTED]"), "redact whole callback");
            }
            RelayTest(port);
            Check(Environment.GetEnvironmentVariable("PRIVACY_CANARY") == "synthetic-only" &&
                Environment.GetEnvironmentVariable("DISABLE_TELEMETRY") == null, "parent unchanged");
        } catch (Exception e) {
            Console.WriteLine("ERROR " + e.GetType().Name + " hr=" + e.HResult.ToString("X8") +
                (e is InvalidOperationException ? " " + e.Message : "") + " " + e.StackTrace);
            return 2;
        } finally {
            upstream.Stop();
            if (Directory.Exists(Lab)) Directory.Delete(Lab, true);
            Console.WriteLine("labClean=" + !Directory.Exists(Lab));
        }
        Console.WriteLine("privacy checks=" + checks + " failed=" + failures);
        return failures == 0 ? 0 : 1;
    }
}
