using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace ClaudeStudio.ControlPlane {
    // Pluggable client runtime adapter:
    //   - During development: binds to high-fidelity ClaudeDesktopTwin.exe + ClaudeCliTwin.exe
    //   - Future production opt-in: binds to official Claude Desktop + Claude Code CLI via the EXACT same
    //     flags/env contract (--user-data-dir, --proxy-server, CLAUDE_CONFIG_DIR, HTTP_PROXY, HTTPS_PROXY, LANG, TZ)
    //     with zero control-plane redesign!
    public enum ClientAdapterKind {
        SyntheticTwin = 0,
        OfficialExternal = 1
    }

    public sealed class ClientAdapterProfile {
        public ClientAdapterKind Kind { get; set; }
        public string DisplayName { get; set; }
        public string DesktopExecutablePath { get; set; }
        public string CliExecutablePath { get; set; }
        public bool RequireIsolatedUserDataDir { get; set; }
        public bool ForbidSymlinkedConfigDir { get; set; }

        public static ClientAdapterProfile DiscoverDefaultSyntheticTwin() {
            string asmLoc = typeof(ClientAdapterProfile).Assembly.Location;
            string exeDir = !string.IsNullOrEmpty(asmLoc) ? Path.GetDirectoryName(asmLoc) : Environment.CurrentDirectory;
            // Prefer the installed siblings, then support the existing source-tree build layout.
            string[] candidates = {
                exeDir,
                Path.GetFullPath(Path.Combine(exeDir, @"..\..\studio-twin-clients\bin")),
                Path.GetFullPath(Path.Combine(Environment.CurrentDirectory, @"studio-twin-clients\bin"))
            };
            string foundDir = candidates[0];
            foreach (string c in candidates) {
                if (File.Exists(Path.Combine(c, "ClaudeDesktopTwin.exe")) && File.Exists(Path.Combine(c, "ClaudeCliTwin.exe"))) {
                    foundDir = c;
                    break;
                }
            }
            return new ClientAdapterProfile {
                Kind = ClientAdapterKind.SyntheticTwin,
                DisplayName = "High-Fidelity Synthetic Twin (ClaudeDesktopTwin + ClaudeCliTwin)",
                DesktopExecutablePath = Path.Combine(foundDir, "ClaudeDesktopTwin.exe"),
                CliExecutablePath = Path.Combine(foundDir, "ClaudeCliTwin.exe"),
                RequireIsolatedUserDataDir = true,
                ForbidSymlinkedConfigDir = true
            };
        }

        public bool IsAvailable {
            get {
                return !string.IsNullOrEmpty(DesktopExecutablePath) && File.Exists(DesktopExecutablePath)
                    && !string.IsNullOrEmpty(CliExecutablePath) && File.Exists(CliExecutablePath);
            }
        }

        // Produces the exact Electron / Desktop CLI arguments shared by both SyntheticTwin and OfficialExternal.
        public string BuildDesktopLaunchArgs(SpaceProfileConfig cfg, string userDataDir, string cliConfigDir,
            string projectDir, string apiHost, string tlsPin) {
            var sb = new StringBuilder();
            sb.AppendFormat("--user-data-dir=\"{0}\" ", userDataDir);
            if (cfg.ProxyPort > 0) sb.AppendFormat("--proxy-server=\"http://127.0.0.1:{0}\" ", cfg.ProxyPort);
            sb.AppendFormat("--lang=\"{0}\" ", cfg.UiLanguage);
            if (Kind == ClientAdapterKind.SyntheticTwin) {
                sb.AppendFormat("--space=\"{0}\" --tz=\"{1}\" ", cfg.Id, cfg.RendererTimezone);
                if (!string.IsNullOrEmpty(projectDir)) sb.AppendFormat("--project-dir=\"{0}\" ", projectDir);
                if (!string.IsNullOrEmpty(CliExecutablePath)) sb.AppendFormat("--cli-exe=\"{0}\" ", CliExecutablePath);
                if (!string.IsNullOrEmpty(cliConfigDir)) sb.AppendFormat("--cli-config-dir=\"{0}\" ", cliConfigDir);
                if (!string.IsNullOrEmpty(apiHost)) sb.AppendFormat("--api-host=\"{0}\" ", apiHost);
                if (!string.IsNullOrEmpty(tlsPin)) sb.AppendFormat("--tls-pin=\"{0}\" ", tlsPin);
            }
            return sb.ToString().Trim();
        }

        // Produces the exact isolated environment variables shared by both ClaudeCliTwin and official Claude Code CLI.
        public Dictionary<string, string> BuildIsolatedCliEnvironment(SpaceProfileConfig cfg, string cliConfigDir,
            string apiHost, string tlsPin) {
            var env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            env["CLAUDE_CONFIG_DIR"] = cliConfigDir;
            env["LANG"] = cfg.ChildLangEnv;
            env["TZ"] = cfg.RendererTimezone;
            env["DISABLE_TELEMETRY"] = "1";
            env["DISABLE_ERROR_REPORTING"] = "1";
            env["NO_PROXY"] = "";
            if (cfg.ProxyPort > 0) {
                string proxyUrl = "http://127.0.0.1:" + cfg.ProxyPort;
                env["HTTP_PROXY"] = proxyUrl;
                env["HTTPS_PROXY"] = proxyUrl;
                env["ALL_PROXY"] = proxyUrl;
            }
            if (Kind == ClientAdapterKind.SyntheticTwin) {
                if (!string.IsNullOrEmpty(apiHost)) env["CLAUDE_TWIN_API_HOST"] = apiHost;
                if (!string.IsNullOrEmpty(tlsPin)) env["CLAUDE_TWIN_TLS_PIN"] = tlsPin;
            }
            return env;
        }
    }

    // Launches an isolated interactive ClaudeDesktopTwin window for visual walkthroughs in Safe-Control mode
    // (never touches official clients, never modifies system accounts/WFP/port 10810).
    public sealed class InteractiveTwinLauncher : IDisposable {
        readonly Dictionary<SpaceId, Process> activeWindows = new Dictionary<SpaceId, Process>();
        readonly Dictionary<SpaceId, PreviewMailbox> mailboxes = new Dictionary<SpaceId, PreviewMailbox>();
        internal Action<SpaceId, string> MailAudit;
        internal PreviewMailbox Mailbox(SpaceId id) {
            PreviewMailbox mailbox;
            return mailboxes.TryGetValue(id, out mailbox) ? mailbox : null;
        }

        void Forget(SpaceId id, Process process) {
            mailboxes[id].Stop();
            mailboxes.Remove(id);
            activeWindows.Remove(id);
            process.Dispose();
        }
        readonly string sandboxTempRoot;
        bool ownsTempRoot;
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int cmd);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);

        static bool OwnsWindow(Process process, IntPtr hwnd) {
            int pid;
            return hwnd != IntPtr.Zero && GetWindowThreadProcessId(hwnd, out pid) != 0
                && pid == process.Id && !process.HasExited;
        }

        // Null means no running twin. A denied focus request must never spawn a second copy.
        internal bool? FocusExisting(SpaceId id, out string message) {
            Process process;
            message = null;
            if (!activeWindows.TryGetValue(id, out process)) return null;
            if (process.HasExited) {
                Forget(id, process);
                return null;
            }
            message = "空间 " + id + " 的模拟窗口尚未就绪或未能切到前台，未重复启动。";
            try {
                process.Refresh();
                IntPtr hwnd = process.MainWindowHandle;
                if (!OwnsWindow(process, hwnd)) return false;
                if (IsIconic(hwnd)) ShowWindowAsync(hwnd, 9); // SW_RESTORE
                SetForegroundWindow(hwnd);
                var wait = Stopwatch.StartNew();
                do {
                    if (!OwnsWindow(process, hwnd)) return false;
                    if (GetForegroundWindow() == hwnd && !IsIconic(hwnd)) {
                        message = string.Format("已聚焦空间 {0} 模拟窗口 (PID={1}, HWND={2})", id, process.Id, hwnd);
                        return true;
                    }
                    Thread.Sleep(10);
                } while (wait.ElapsedMilliseconds < 250);
            } catch (InvalidOperationException) { } // Exited while resolving the window.
            return false;
        }

        public InteractiveTwinLauncher() {
            sandboxTempRoot = Path.Combine(Path.GetTempPath(), "ClaudeStudioTwinPreview-" + Process.GetCurrentProcess().Id);
        }

        public bool LaunchPreviewWindow(ClientAdapterProfile adapter, SpaceProfileConfig cfg, string projectDir, out string message) {
            if (adapter == null || !adapter.IsAvailable) {
                message = "未找到模拟客户端二进制（请先运行 studio-twin-clients/build.ps1）。";
                return false;
            }
            if (adapter.Kind != ClientAdapterKind.SyntheticTwin) {
                message = "开发阶段安全拦截：仅允许启动合成模拟客户端，禁止启动官方客户端。";
                return false;
            }
            bool? focused = FocusExisting(cfg.Id, out message);
            if (focused.HasValue) return focused.Value;
            if (!ownsTempRoot) {
                // PID recycling must never re-open or remove another preview's old sessions.
                if (Directory.Exists(sandboxTempRoot)) {
                    message = "预览临时目录已存在，已拒绝复用。请重开控制台。";
                    return false;
                }
                Directory.CreateDirectory(sandboxTempRoot);
                ownsTempRoot = true;
            }
            string spaceRoot = Path.Combine(sandboxTempRoot, "Space-" + cfg.Id);
            string userDataDir = Path.Combine(spaceRoot, "desktop-profile");
            string cliCfgDir = Path.Combine(spaceRoot, "cli-config");
            Directory.CreateDirectory(userDataDir);
            Directory.CreateDirectory(cliCfgDir);
            string roaming = Directory.CreateDirectory(Path.Combine(spaceRoot, @"AppData\Roaming")).FullName;
            string local = Directory.CreateDirectory(Path.Combine(spaceRoot, @"AppData\Local")).FullName;
            string temp = Directory.CreateDirectory(Path.Combine(local, "Temp")).FullName;

            string args = adapter.BuildDesktopLaunchArgs(cfg, userDataDir, cliCfgDir, projectDir, "api.claude-twin.test", "");
            var psi = new ProcessStartInfo {
                FileName = adapter.DesktopExecutablePath,
                WorkingDirectory = spaceRoot,
                Arguments = args + " --preview-mail=1",
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                UseShellExecute = false
            };
            // Only pass the Windows runtime and this preview's own paths. Never mutate the parent.
            var env = psi.EnvironmentVariables;
            env.Clear();
            string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            env["SystemRoot"] = env["windir"] = windows;
            env["SystemDrive"] = Path.GetPathRoot(windows).TrimEnd('\\');
            env["PATH"] = Environment.SystemDirectory + ";" + windows;
            env["ComSpec"] = Path.Combine(Environment.SystemDirectory, "cmd.exe");
            env["HOME"] = env["USERPROFILE"] = spaceRoot;
            env["APPDATA"] = roaming;
            env["LOCALAPPDATA"] = local;
            env["TEMP"] = env["TMP"] = temp;
            foreach (var kv in adapter.BuildIsolatedCliEnvironment(cfg, cliCfgDir, "api.claude-twin.test", "")) {
                psi.EnvironmentVariables[kv.Key] = kv.Value;
            }
            var proc = Process.Start(psi);
            activeWindows[cfg.Id] = proc;
            SpaceId id = cfg.Id;
            var mailbox = new PreviewMailbox(proc, id, result => {
                if (MailAudit != null) MailAudit(id, result);
            });
            mailboxes[id] = mailbox;
            mailbox.Check();
            message = string.Format("已启动 Space {0} 合成模拟窗口 (PID={1}, 独立预览资料)", cfg.Id, proc.Id);
            return true;
        }

        internal bool CloseWindow(SpaceId id) {
            Process process;
            if (!activeWindows.TryGetValue(id, out process)) return true;
            try {
                if (!process.HasExited) {
                    process.CloseMainWindow();
                    if (!process.WaitForExit(750)) process.Kill();
                    if (!process.WaitForExit(1500)) return false;
                }
            } catch (InvalidOperationException) { if (!process.HasExited) return false; }
            catch (System.ComponentModel.Win32Exception) { return false; }
            Forget(id, process);
            return true;
        }

        public void CloseAllAndCleanup() {
            foreach (var id in new List<SpaceId>(activeWindows.Keys)) {
                CloseWindow(id);
            }
            if (activeWindows.Count != 0 || !ownsTempRoot) return;
            try {
                if (Directory.Exists(sandboxTempRoot)) Directory.Delete(sandboxTempRoot, true);
                ownsTempRoot = false;
            } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }

        public void Dispose() {
            CloseAllAndCleanup();
        }
    }
}
