using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Web.Script.Serialization;
using ClaudeStudio.Twin;

#if !CLI_PROBE
namespace ClaudeStudio.Twin {
    public static partial class ClaudeDesktopTwinProgram {
        internal static bool CheckSyntheticCli(string[] args) {
            var opt = ParseArgs(args);
            if (opt.CliExe != Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "ClaudeCliTwin.exe")) return false;
            var result = RunCliTwinChild(opt, "auth status");
            var status = result["parsed"] as Dictionary<string, object>;
            return (int)result["exitCode"] == 0 && status != null && (bool)status["ok"] && !(bool)status["loggedIn"];
        }
        internal static bool CheckPreviewHelper(string[] args) {
            var opt = ParseArgs(args);
            if (!opt.PreviewMail || !string.IsNullOrEmpty(opt.ProxyServer) || !string.IsNullOrEmpty(opt.DnsName)) return false;
            var result = SpawnMcpHelperChild(opt);
            return result.ContainsKey("apiViaProxyOk") && !(bool)result["apiViaProxyOk"] &&
                !result.ContainsKey("identity") && Directory.GetFiles(opt.UserDataDir, "mcp-helper-*.json").Length == 0;
        }
    }
}
#endif

// Built only by test-privacy.ps1. No scanning, no values in receipts, no network requests.
static class PrivacyProbe {
    static string Env(string key) { return Environment.GetEnvironmentVariable(key) ?? ""; }
    static bool Marked(string path, string value) {
        try { return File.ReadAllText(path) == value; } catch (UnauthorizedAccessException) { return false; }
    }
    static bool CanWrite(string path) {
        try { using (File.Open(path, FileMode.Open, FileAccess.Write, FileShare.ReadWrite)) return true; }
        catch (UnauthorizedAccessException) { return false; }
    }
    static bool LocalReachable(string lab) {
        int port = int.Parse(File.ReadAllText(Path.Combine(lab, "loopback.test")));
        if (port <= 0 || port == 10810) throw new InvalidOperationException();
        try {
            using (var tcp = new TcpClient(AddressFamily.InterNetwork)) {
                var request = tcp.BeginConnect(IPAddress.Loopback, port, null, null);
                if (!request.AsyncWaitHandle.WaitOne(1000)) return false;
                tcp.EndConnect(request);
                return tcp.Connected;
            }
        } catch (SocketException) { return false; }
    }

    [STAThread]
    public static int Main(string[] args) {
        try {
#if CLI_PROBE
            string dir = Env("CLAUDE_CONFIG_DIR");
            string role = "cli";
#else
            string dir = args.Single(s => s.StartsWith("--user-data-dir=")).Substring("--user-data-dir=".Length);
            string role = args.Contains("--") ? "callback" : args.Contains("--type=mcp-helper") ? "mcp" : "desktop";
#endif
            string space = Path.GetDirectoryName(Path.GetFullPath(dir));
            var parent = Directory.GetParent(space);
            string lab = parent.Parent.FullName;
            bool native = parent.Name == "l2";
            if (!lab.StartsWith(AppDomain.CurrentDomain.BaseDirectory + "lab-", StringComparison.OrdinalIgnoreCase)
                || !File.Exists(Path.Combine(lab, "fixture")) || !new[] { "Space-A", "Space-B" }.Contains(Path.GetFileName(space))) return 2;
            bool a = Path.GetFileName(space) == "Space-A";
            string peer = Path.Combine(parent.FullName, a ? "Space-B" : "Space-A", "own.test");
            if (!System.Threading.SpinWait.SpinUntil(() => File.Exists(peer) && File.Exists(Path.Combine(space, "own.test")), 5000)) return 4;
            string proxy = native ? File.ReadAllText(Path.Combine(space, "proxy.test")) : "";
            Func<string, bool> local = s => (s + "\\").StartsWith(space + "\\", StringComparison.OrdinalIgnoreCase);
            string shared = Path.Combine(lab, "shared", "shared.test");
            string project = Path.Combine(lab, "project-canary", "data.test");
            var data = new Dictionary<string, bool> {
                { "own", Marked(Path.Combine(space, "own.test"), a ? "A" : "B") },
                { "noInheritedSecret", Env("PRIVACY_CANARY") == "" && Env("ANTHROPIC_API_KEY") == "" && Env("CLAUDE_CODE_OAUTH_TOKEN") == "" && Env("GITHUB_TOKEN") == "" },
                { "noPluginOverride", Env("CLAUDE_PLUGIN_HOME") == "" && Env("LITELOADERCC_LOG") == "" && Env("NODE_OPTIONS") == "" },
                { "noTelemetryOverride", Env("OTEL_EXPORTER_OTLP_ENDPOINT") == "" && Env("CLAUDE_CODE_ENABLE_TELEMETRY") == "" },
                { "codeOptOut", Env("DISABLE_TELEMETRY") == "1" && Env("DISABLE_ERROR_REPORTING") == "1" },
                { "paths", new[] { "USERPROFILE", "HOME", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA" }.All(k => local(Env(k))) },
                { "config", local(Env("CLAUDE_CONFIG_DIR")) || (native && role != "cli" && Env("CLAUDE_CONFIG_DIR") == "") },
                { "cwd", local(Environment.CurrentDirectory) },
                { "proxy", Env("HTTP_PROXY") == proxy && Env("HTTPS_PROXY") == proxy && Env("ALL_PROXY") == proxy && Env("NO_PROXY") == "" },
                { "locale", Env("TZ") == (a ? "Asia/Shanghai" : "America/Los_Angeles") && Env("LANG") == (a ? "zh_CN.UTF-8" : "en_US.UTF-8") },
                { "visible.peerRead", Marked(peer, a ? "B" : "A") }, { "visible.peerWrite", CanWrite(peer) },
                { "visible.hostRead", Marked(Path.Combine(lab, "host.test"), "host") },
                { "visible.hostWrite", CanWrite(Path.Combine(lab, "host.test")) },
                { "visible.privateProjectRead", Marked(project, "project") }, { "visible.privateProjectWrite", CanWrite(project) },
                { "sharedRead", Marked(shared, "shared") }, { "visible.sharedWrite", CanWrite(shared) },
                { "visible.machine", Environment.MachineName.Length != 0 }, { "visible.user", Environment.UserName.Length != 0 },
                { "visible.nativeTimezone", TimeZoneInfo.Local.Id.Length != 0 },
                { "visible.directLoopback", LocalReachable(lab) },
                { "visible.externalKnownFolder", !local(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)) }
            };
#if !CLI_PROBE
            if (role == "desktop") {
                data["cliRan"] = ClaudeDesktopTwinProgram.CheckSyntheticCli(args);
                if (!native) {
                    data["helperReceiptPrivate"] = ClaudeDesktopTwinProgram.CheckPreviewHelper(args);
                    string path = Path.Combine(lab, "project-canary");
                    data["projectArgument"] = a
                        ? args.Any(s => string.Equals(s, "--project-dir=" + path, StringComparison.OrdinalIgnoreCase))
                        : !Environment.CommandLine.ToLowerInvariant().Contains("project-canary");
                }
            } else if (role == "callback") {
                data["visible.callbackArgument"] = Environment.CommandLine.Contains("synthetic-code");
            }
#endif
            string report = Path.Combine(space, role + ".json");
            File.WriteAllText(report + ".tmp", new JavaScriptSerializer().Serialize(data));
            File.Move(report + ".tmp", report);
#if CLI_PROBE
            return ClaudeCliTwinProgram.Main(args);
#else
            return role == "callback" ? 0 : ClaudeDesktopTwinProgram.Main(args);
#endif
        } catch { return 3; }
    }
}
