// Compile only with ElectronSplitPolicyReview.cs and the two production policy sources.
// The controller assembly supplies the original MainWindow, StudioEngine and preview launcher.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Automation.Peers;
using System.Windows.Automation.Provider;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Threading;
using ClaudeStudio.ControlPlane;
using SplitPolicyReview;
using Forms = System.Windows.Forms;
using IO = System.IO;

static partial class StartupUiTests {
    static readonly string Bin = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string Twin = IO.Path.Combine(Bin, "ClaudeDesktopTwin.exe");
    static readonly List<object> Results = new List<object>();
    static readonly List<int> TwinPids = new List<int>();

    static void Check(bool ok, string label) {
        if (!ok) throw new InvalidOperationException(label);
    }

    // Only the existing pipe-based preview launcher can start a child. No real session host,
    // account provisioning, proxy, WFP or ACL backend is constructed.
    sealed partial class Twins : ISpaceRuntimeBackend, IDesktopSpaceBackend {
        readonly StudioEngine preview = new StudioEngine();
        readonly string tree, spaces;
        public string BackendModeLabel { get { return "A/B 模拟器启动提示测试"; } }
        public string Fault;
        public int AttemptsA, AttemptsB, StopsB;
        public Process A, B;
        public string FailedOperation;

        public Twins(string root) {
            tree = root;
            spaces = IO.Path.Combine(root, "spaces");
            Metadata.ConfigureRoot(tree);
            Check(!preview.IsLiveBackend && preview.UpstreamPort == 0 && preview.ClientAdapter.IsAvailable &&
                preview.ClientAdapter.Kind == ClientAdapterKind.SyntheticTwin &&
                preview.ClientAdapter.DesktopExecutablePath == Twin, "Only the local synthetic twin is allowed");
        }

        public bool StartColdBlocked(SpaceId id, out SpaceRuntimeSnapshot snapshot, out string note) {
            if (id == SpaceId.A) AttemptsA++;
            else { Check(id == SpaceId.B, "Invalid space"); AttemptsB++; }
            string op = id == SpaceId.A ? Fault : null;
            Metadata.Begin(op, op == "enumerate" ? spaces : IO.Path.Combine(spaces, "unselected"),
                op == "enumerate" ? "access-denied" : "missing-path");
            string path = IO.Path.Combine(tree, "psec-" + id + ".bin");
            StartupCalls.Current = new StartupCalls(path);
            FailedOperation = null;
            try {
                // Force only this synthetic plan through the split builder. Do not change any switch.
                PsecPolicyStartup.Run(path, () => PsecDefaultDenyPolicy.BuildElectronCompatibleDefaultDenyPlan(
                    new[] { IO.Path.GetPathRoot(tree) }, IO.Path.Combine(tree, "runtime"), null, null,
                    new[] { IO.Path.Combine(spaces, id.ToString()) }, null, null), () => {
                        StartupCalls.Current.StartLayer1();
                        // Wait for this launch's local status reply. A first paint can precede
                        // the WinForms message loop, and MainModule may still be null at spawn.
                        Func<int> readyCount = () => preview.GetAuditLog().Count(e =>
                            e.Space == id.ToString() && e.Category == "PREVIEW_MAIL" && e.Message == "Empty");
                        int prior = readyCount();
                        string result;
                        Check(preview.LaunchTwinPreviewForSpace(id, "", out result), "Twin launch failed");
                        int pid = int.Parse(result.Split(new[] { "PID=" }, StringSplitOptions.None)[1].Split(',')[0]);
                        TwinPids.Add(pid);
                        Process child = Process.GetProcessById(pid);
                        if (id == SpaceId.A) A = child; else B = child;
                        Check(child.WaitForInputIdle(6000) &&
                            SpinWait.SpinUntil(() => {
                                child.Refresh();
                                return readyCount() == prior + 1 && child.MainWindowHandle != IntPtr.Zero &&
                                    child.MainWindowTitle.Contains("| Space " + id + " |");
                            }, 6000) && child.MainModule != null && child.MainModule.FileName == Twin,
                            "Expected the correct synthetic window and local status reply");
                    });
            } catch (IO.IOException ex) {
                if (Metadata.Injected != null && object.ReferenceEquals(ex.InnerException, Metadata.Injected))
                    FailedOperation = op;
                throw;
            } catch (Exception ex) {
                Console.Error.WriteLine("Unexpected test launch error " + ex.GetType().Name + " at " + ex.TargetSite.Name);
                throw;
            }
            var process = id == SpaceId.A ? A : B;
            note = "Synthetic preview only";
            snapshot = new SpaceRuntimeSnapshot {
                Id = id, Pid = process.Id, WindowHandle = process.MainWindowHandle.ToInt64(),
                State = SpaceNetworkState.ColdBlocked, LastTransitionUtc = DateTime.UtcNow.ToString("o")
            };
            return true;
        }

        public bool OpenProxyException(SpaceId id, out int ownerPid, out string note) {
            ownerPid = 0; note = "Synthetic preview, no network"; return false;
        }
        public bool RevokeProxyException(SpaceId id, out string note) { throw new NotSupportedException(); }
        public LiveProbeResult ProbeLiveNetwork(SpaceId id, string phase) { throw new NotSupportedException(); }
        public bool StopAndRollback(SpaceId id, out string note) {
            if (id == SpaceId.B) StopsB++;
            Process child = id == SpaceId.A ? A : B;
            preview.StopSpaceAndRollback(id);
            note = "Twin stopped";
            if (child != null && !child.WaitForExit(2000)) return false;
            if (child != null) child.Dispose();
            if (id == SpaceId.A) A = null; else B = null;
            return true;
        }
        public void Dispose() {
            try { preview.Dispose(); }
            finally { foreach (var job in Jobs.Values) CloseHandle(job); }
        }
    }

    delegate bool Visit(IntPtr hwnd, IntPtr data);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern bool EnumThreadWindows(uint thread, Visit visit, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr hwnd, Visit visit, IntPtr data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hwnd, int msg, IntPtr wp, IntPtr lp);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, int msg, IntPtr wp, IntPtr lp);
    [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr hwnd, int msg, IntPtr wp, IntPtr lp,
        uint flags, uint ms, out IntPtr result);

    static bool Responds(Process process, SpaceRuntimeSnapshot original) {
        if (process == null || process.HasExited || process.Id != original.Pid) return false;
        process.Refresh();
        var hwnd = process.MainWindowHandle;
        int owner;
        IntPtr result;
        return hwnd != IntPtr.Zero && hwnd.ToInt64() == original.WindowHandle && IsWindowVisible(hwnd) &&
            GetWindowThreadProcessId(hwnd, out owner) != 0 && owner == original.Pid &&
            SendMessageTimeout(hwnd, 0 /* WM_NULL */, IntPtr.Zero, IntPtr.Zero, 2, 1200, out result) != IntPtr.Zero;
    }

    static string Text(IntPtr hwnd, bool className) {
        var text = new StringBuilder(512);
        if (className) GetClassName(hwnd, text, text.Capacity);
        else GetWindowText(hwnd, text, text.Capacity);
        return text.ToString();
    }

    // Observe native MessageBox windows on this test's WPF thread only. Close the dialog
    // after reading its displayed text and checking B while A is still waiting for OK.
    sealed class Dialogs : IDisposable {
        readonly uint uiThread = GetCurrentThreadId();
        readonly ManualResetEvent stop = new ManualResetEvent(false);
        readonly Thread observer;
        public volatile int Count;
        public string Title, Body;
        public volatile bool BWhileOpen;
        public volatile Func<bool> CheckB;

        public Dialogs() {
            observer = new Thread(() => {
                while (!stop.WaitOne(40)) EnumThreadWindows(uiThread, Observe, IntPtr.Zero);
            }) { IsBackground = true };
            observer.Start();
        }
        bool Observe(IntPtr dialog, IntPtr data) {
            if (!IsWindowVisible(dialog) || Text(dialog, true) != "#32770") return true;
            string title = Text(dialog, false);
            string body = "";
            EnumChildWindows(dialog, (child, unused) => {
                if (Text(child, true) == "Static" && IsWindowVisible(child)) body += Text(child, false);
                return true;
            }, IntPtr.Zero);
            // The native dialog may be visible one poll before its text control.
            // Don't count or dismiss it until the actual message can be asserted.
            if (string.IsNullOrEmpty(title) || string.IsNullOrWhiteSpace(body)) return true;
            Title = title;
            Body = body;
            try { BWhileOpen = CheckB != null && CheckB(); }
            catch (InvalidOperationException) { BWhileOpen = false; }
            Count++;
            Console.Error.WriteLine("Warning " + Count + ", startup title=" + (Title == "启动异常") +
                ", text length=" + Body.Length + ", B responsive=" + BWhileOpen);
            PostMessage(dialog, 0x10 /* WM_CLOSE */, IntPtr.Zero, IntPtr.Zero);
            return true;
        }
        public void Dispose() {
            stop.Set();
            if (observer.Join(2500)) stop.Dispose();
        }
    }

    const BindingFlags Hidden = BindingFlags.Instance | BindingFlags.NonPublic;
    static IEnumerable<T> Find<T>(DependencyObject root) where T : DependencyObject {
        if (root is T) yield return (T)root;
        foreach (var child in LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>())
            foreach (var match in Find<T>(child)) yield return match;
    }

    static bool ShowsShortcut(MainWindow window, SpaceId id, string status) {
        string label = "Ctrl+Alt+" + (id == SpaceId.A ? "1" : "2") + " " + status;
        var card = Find<Border>(window).Single(b => b.Child is DockPanel && Find<TextBlock>(b)
            .Any(t => t.Text.StartsWith("Space " + id + " · ") || t.Text == "空间 " + id));
        var icon = (Forms.NotifyIcon)typeof(MainWindow).GetField("trayIcon", Hidden).GetValue(window);
        return Find<TextBlock>(card).Any(t => t.IsVisible && t.Text.Contains(label)) &&
            icon.ContextMenuStrip.Items.OfType<Forms.ToolStripMenuItem>()
                .Any(i => i.Enabled && i.Available && i.Text == "启动 / 聚焦 Space " + id + " (" + label + ")");
    }

    static void Invoke(MainWindow window, SpaceId id, string entry) {
        Console.Error.WriteLine("Invoke " + entry + " " + id);
        if (entry == "button") {
            var card = Find<Border>(window).Single(b => b.Child is DockPanel &&
                Find<TextBlock>(b).Any(t => t.Text.StartsWith("Space " + id + " · ")) &&
                Find<Button>(b).Any(x => Convert.ToString(x.Content).Contains("启动 / 聚焦")));
            var start = Find<Button>(card).Single(b => Convert.ToString(b.Content).Contains("启动 / 聚焦"));
            Check(start.IsVisible && start.IsEnabled, "Space button unavailable");
            ((IInvokeProvider)new ButtonAutomationPeer(start)).Invoke();
        } else if (entry == "hotkey") {
            // Exercise the actual WPF HWND hook without sending keys to the foreground application.
            int key = id == SpaceId.A ? KeyA : KeyB;
            SendMessage(new WindowInteropHelper(window).Handle, 0x0312 /* WM_HOTKEY */,
                new IntPtr(id == SpaceId.A ? 0x4101 : 0x4202), new IntPtr((key << 16) | 3));
        } else {
            Check(entry == "tray", "Unknown entry");
            var icon = (Forms.NotifyIcon)typeof(MainWindow).GetField("trayIcon", Hidden).GetValue(window);
            var item = icon.ContextMenuStrip.Items.OfType<Forms.ToolStripMenuItem>()
                .Single(i => i.Text.StartsWith("启动 / 聚焦 Space " + id + " "));
            Check(icon.Visible && item.Enabled && item.Available, "Tray action unavailable");
            item.PerformClick();
        }
        // WPF automation queues the click at Input priority. Flush it and any UI refresh.
        window.Dispatcher.Invoke(DispatcherPriority.Background, new Action(() => {}));
        Console.Error.WriteLine("Returned " + entry + " " + id);
    }

    static SpaceRuntimeSnapshot StartB(StudioEngine engine, Twins twins, MainWindow window, Dialogs dialogs) {
        Invoke(window, SpaceId.B, "button");
        var b = engine.GetSnapshot(SpaceId.B);
        Check(dialogs.Count == 0 && b.State == SpaceNetworkState.ColdBlocked && StartupCalls.Current.Complete &&
            Responds(twins.B, b), "B baseline");
        dialogs.CheckB = () => {
            var current = engine.GetSnapshot(SpaceId.B);
            return current.Pid == b.Pid && current.WindowHandle == b.WindowHandle &&
                current.State == b.State && current.LastTransitionUtc == b.LastTransitionUtc &&
                twins.AttemptsB == 1 && twins.StopsB == 0 && Responds(twins.B, b);
        };
        return b;
    }

    static void ExerciseEntry(StudioEngine engine, Twins twins, SpaceRuntimeSnapshot b, Dialogs dialogs,
        string entry, Action start, MainWindow focusWindow = null) {
        foreach (string op in new[] { "enumerate", "attributes" }) {
            int before = dialogs.Count, attempts = twins.AttemptsA;
            dialogs.BWhileOpen = false;
            twins.Fault = op;
            start();
            string expected = "空间 A 启动失败。" + (op == "enumerate" ? "无法枚举上级目录" : "无法读取目录属性") +
                "，已中止构建文件隔离策略。请检查目录是否存在及读取权限后重试。";
            Check(dialogs.Count == before + 1 && dialogs.Title == "启动异常" && dialogs.Body == expected,
                entry + "/" + op + " expected one matching visible warning");
            var failed = engine.GetSnapshot(SpaceId.A);
            Check(twins.AttemptsA == attempts + 1 && twins.FailedOperation == op && Metadata.Hits == 1 &&
                !Metadata.UnexpectedCall && StartupCalls.Current.None && twins.A == null &&
                failed.State == SpaceNetworkState.Stopped && failed.Pid == 0 && failed.WindowHandle == 0,
                entry + "/" + op + " A was not stopped");
            Check(dialogs.BWhileOpen && dialogs.CheckB(), entry + "/" + op + " B continuity during failure");
            Results.Add(new { entry, op, outcome = "blocked", title = dialogs.Title, message = dialogs.Body,
                calls = StartupCalls.Current, bPid = b.Pid, bHwnd = b.WindowHandle, bDuringDialog = dialogs.BWhileOpen,
                bResponsive = true, aPid = failed.Pid, aState = failed.State.ToString() });
        }

        // Remove only the injected fault. Retry through the same entry, keeping B alive.
        int count = dialogs.Count, prior = twins.AttemptsA;
        twins.Fault = null;
        start();
        var a = engine.GetSnapshot(SpaceId.A);
        Check(twins.AttemptsA == prior + 1 && twins.FailedOperation == null && Metadata.Hits == 0 &&
            !Metadata.UnexpectedCall && StartupCalls.Current.Complete && dialogs.Count == count &&
            a.State == SpaceNetworkState.ColdBlocked && a.Pid != b.Pid && a.WindowHandle != b.WindowHandle &&
            Responds(twins.A, a) && dialogs.CheckB(), entry + " retry");
        Results.Add(new { entry, outcome = "retried", calls = StartupCalls.Current,
            bPid = b.Pid, bHwnd = b.WindowHandle, bResponsive = true, aPid = a.Pid,
            aHwnd = a.WindowHandle, aState = a.State.ToString(), aResponsive = true });
        if (focusWindow != null) ExerciseDailyWindows(engine, twins, focusWindow, entry, a, b);
        engine.StopSpaceAndRollback(SpaceId.A);
        Check(engine.IsSpaceStopped(SpaceId.A) && twins.A == null && dialogs.CheckB(), entry + " A only stop");
    }

    static void Exercise(StudioEngine engine, Twins twins, MainWindow window) {
        CheckUnmeasured(engine, window);
        using (var dialogs = new Dialogs()) {
            Check(ShowsShortcut(window, SpaceId.A, "已注册") && ShowsShortcut(window, SpaceId.B, "已注册"),
                "Expected both shortcuts on cards and tray");
            var b = StartB(engine, twins, window, dialogs);
            foreach (string entry in new[] { "button", "hotkey", "tray" })
                ExerciseEntry(engine, twins, b, dialogs, entry, () => Invoke(window, SpaceId.A, entry), window);
            Check(dialogs.Count == 6 && twins.AttemptsA == 9 && twins.AttemptsB == 1 &&
                !engine.EnableDriveRootDefaultDeny && engine.UpstreamPort == 0, "Unexpected side effects");
        }
    }

    static MainWindow CreateWindow(StudioEngine engine) {
        var window = new MainWindow(engine);
        // Dispose the synthetic windows directly, skipping the normal exit's host DNS probe.
        typeof(MainWindow).GetField("allowExit", Hidden).SetValue(window, true);
        return window;
    }

    [STAThread]
    static int Main(string[] args) {
        try {
            using (var user = WindowsIdentity.GetCurrent())
                Check(!user.IsSystem && !new WindowsPrincipal(user).IsInRole(WindowsBuiltInRole.Administrator),
                    "Use an ordinary Windows desktop token");
            if (args.SequenceEqual(new[] { "--reserve-a" })) return ReserveA();
            if (args.SequenceEqual(new[] { "--keys-free" })) { CheckKeysFree(); return 0; }
            bool desktop = args.SequenceEqual(new[] { "--desktop-input" });
            Check(desktop || args.Length == 0, "Unknown startup test mode");
            var dir = IO.Directory.GetParent(Bin.TrimEnd('\\')).FullName;
            string temp = IO.Path.Combine(dir, "temp");
            Check(Environment.UserInteractive && IO.Path.GetTempPath().TrimEnd('\\') == temp &&
                !new StudioUserConfig().EnableDriveRootDefaultDeny, "Expected an isolated temp folder and default settings");
            using (var twins = new Twins(IO.Path.Combine(dir, "tree")))
            using (var engine = new StudioEngine(twins)) {
                Check(IO.File.Exists(Twin) && !engine.EnableDriveRootDefaultDeny, "Expected twin and unchanged defaults");
                engine.CustomClaudeExePath = Twin; // In memory only. Bypass real installation discovery.
                if (desktop) ExerciseDesktop(engine, twins);
                else {
                    ExerciseSettings(temp);
                    var window = CreateWindow(engine);
                    try {
                        window.Show();
                        window.UpdateLayout();
                        Exercise(engine, twins, window);
                    } finally { window.Close(); }
                }
            }
            Check(!IO.Directory.Exists(IO.Path.Combine(temp, "ClaudeStudioTwinPreview-" + Process.GetCurrentProcess().Id)),
                "Preview directory left over");
            var json = new JavaScriptSerializer().Serialize(new {
                nonElevated = true, defaultDeny = false, twinPids = TwinPids, results = Results, desktopInput = DesktopResult,
                focusReadbacks = FocusReadbacks, dailySettings = !desktop
            });
            IO.File.WriteAllText(IO.Path.Combine(dir, "report.json"), json, new UTF8Encoding(false));
            return 0;
        } catch (Exception ex) {
            Console.Error.WriteLine("Startup UI test failed: " + ex.GetType().Name + " at " +
                ex.TargetSite.Name + " - " + ex.Message);
            return 1;
        }
    }
}
