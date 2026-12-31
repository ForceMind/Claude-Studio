// Opt-in interactive desktop regression. No injected window messages or menu callbacks.
// Both combinations must be free initially. Use the same non-elevated per-run binaries as the UI suite.
using System;
using System.Diagnostics;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Automation;
using System.Windows.Interop;
using System.Windows.Threading;
using ClaudeStudio.ControlPlane;
using Forms = System.Windows.Forms;
using Point = System.Drawing.Point;
using UI = System.Windows.Automation.AutomationElement;

static partial class StartupUiTests {
    const int Taken = 1409; // ERROR_HOTKEY_ALREADY_REGISTERED
    const int KeyA = 0x31, KeyB = 0x32;
    static object DesktopResult;

    [DllImport("user32.dll", SetLastError = true)] static extern bool RegisterHotKey(IntPtr hwnd, int id, uint mods, uint key);
    [DllImport("user32.dll", SetLastError = true)] static extern bool UnregisterHotKey(IntPtr hwnd, int id);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] input, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string cls, string name);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("shell32.dll")] static extern int Shell_NotifyIconGetRect(ref IconIdentifier id, out IconRect rect);
    [StructLayout(LayoutKind.Sequential)]
    struct IconIdentifier {
        public int size;
        public IntPtr window;
        public int id;
        public Guid guid;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IconRect { public int left, top, right, bottom; }

    // x64 INPUT with the keyboard/mouse union at offset 8.
    [StructLayout(LayoutKind.Explicit, Size = 40)]
    struct Input {
        [FieldOffset(0)] public uint Type;
        [FieldOffset(8)] public ushort Key;
        [FieldOffset(12)] public uint KeyFlags;
        [FieldOffset(20)] public uint MouseFlags;
    }

    static void RequireIdleInput() {
        foreach (int vk in new[] { 1, 2, 4, 0x10, 0x11, 0x12, 0x5b, 0x5c, KeyA, KeyB })
            Check(GetAsyncKeyState(vk) >= 0, "User input in progress, stopped");
    }

    static void PumpUntil(Func<bool> condition, string reason, int timeout = 4000) {
        var watch = Stopwatch.StartNew();
        do {
            Dispatcher.CurrentDispatcher.Invoke(DispatcherPriority.Background, new Action(() => {}));
            if (condition()) return;
            Thread.Sleep(20);
        } while (watch.ElapsedMilliseconds < timeout);
        throw new TimeoutException(reason);
    }

    // Register on a different thread, release immediately if available. No keyboard input.
    static int KeyStatus(int key) {
        return Task.Run(() => {
            if (!RegisterHotKey(IntPtr.Zero, 0x6801, 3, (uint)key)) return Marshal.GetLastWin32Error();
            Check(UnregisterHotKey(IntPtr.Zero, 0x6801), "Could not release test registration");
            return 0;
        }).Result;
    }

    static void CheckKeysFree() {
        int a = KeyStatus(KeyA), b = KeyStatus(KeyB);
        Check(a == 0 && b == 0, "Shortcuts unavailable. A=" + a + " B=" + b);
    }

    // Separate, short-lived owner of Ctrl+Alt+1. EOF on the parent pipe releases it even on failure.
    static int ReserveA() {
        Check(Console.IsInputRedirected && Console.IsOutputRedirected, "Expected private test pipes");
        var dispatcher = Dispatcher.CurrentDispatcher;
        var frame = new DispatcherFrame();
        using (var owner = new HwndSource(new HwndSourceParameters("A/B shortcut test") {
            ParentWindow = new IntPtr(-3), WindowStyle = 0
        })) {
            owner.AddHook((IntPtr hwnd, int msg, IntPtr wp, IntPtr lp, ref bool handled) => {
                if (msg == 0x312 && wp.ToInt32() == 0x6802 && lp.ToInt32() == (KeyA << 16 | 3)) {
                    Console.WriteLine("A-received");
                    handled = true;
                }
                return IntPtr.Zero;
            });
            Check(RegisterHotKey(owner.Handle, 0x6802, 3, KeyA), "Ctrl+Alt+1 already in use");
            try {
                Task.Run(() => {
                    Console.ReadLine();
                    dispatcher.BeginInvoke(new Action(() => frame.Continue = false));
                });
                Console.WriteLine("A-held");
                Dispatcher.PushFrame(frame);
            } finally { Check(UnregisterHotKey(owner.Handle, 0x6802), "Release A failed"); }
        }
        return 0;
    }

    static void Chord(MainWindow window, Twins twins, int key) {
        Check(key == KeyA || key == KeyB, "Unexpected shortcut");
        var handle = new WindowInteropHelper(window).Handle;
        // B is also an intended foreground target. A global shortcut must work from its window.
        Func<bool> inTest = () => {
            IntPtr front = GetForegroundWindow();
            int owner;
            return front == handle || (front != IntPtr.Zero && !twins.B.HasExited &&
                front == twins.B.MainWindowHandle && GetWindowThreadProcessId(front, out owner) != 0 && owner == twins.B.Id);
        };
        if (!inTest() && !window.Activate()) {
            var focus = Task.Run(() => UI.FromHandle(handle).SetFocus());
            PumpUntil(() => focus.IsCompleted, "Test controller focus request timed out");
            if (focus.IsFaulted) throw focus.Exception.GetBaseException();
        }
        PumpUntil(inTest, "Neither test controller nor B in foreground");
        Check(KeyStatus(key) == Taken, "Shortcut owner missing");
        RequireIdleInput();
        Check(inTest(), "Focus changed");
        Input[] chord = {
            new Input { Type = 1, Key = 0x11 }, new Input { Type = 1, Key = 0x12 },
            new Input { Type = 1, Key = (ushort)key }, new Input { Type = 1, Key = (ushort)key, KeyFlags = 2 },
            new Input { Type = 1, Key = 0x12, KeyFlags = 2 }, new Input { Type = 1, Key = 0x11, KeyFlags = 2 }
        };
        Check(SendInput(6, chord, Marshal.SizeOf(typeof(Input))) == 6, "Shortcut input incomplete");
    }

    // Locate just our uniquely labelled notification icon or the shell's hidden icons button.
    // No guessed screen coordinates and no click when the element under the mouse differs.
    sealed class TrayClicks : IDisposable {
        readonly Forms.NotifyIcon icon;
        readonly Forms.ToolStripMenuItem item;
        readonly Point original = Forms.Cursor.Position;
        readonly string tag = "AB-Sandbox-Test-" + Guid.NewGuid().ToString("N").Substring(0, 8);
        Point lastPosition;
        public int RightDown, Opened, LeftDown;

        public TrayClicks(MainWindow window) {
            icon = (Forms.NotifyIcon)typeof(MainWindow).GetField("trayIcon", Hidden).GetValue(window);
            icon.Text = tag;
            item = icon.ContextMenuStrip.Items.OfType<Forms.ToolStripMenuItem>()
                .Single(i => i.Text.StartsWith("启动 / 聚焦 Space A "));
            icon.MouseDown += (s, e) => { if (e.Button == Forms.MouseButtons.Right) RightDown++; };
            icon.ContextMenuStrip.Opened += (s, e) => Opened++;
            item.MouseDown += (s, e) => { if (e.Button == Forms.MouseButtons.Left) LeftDown++; };
        }

        static UI Named(UI parent, string name) {
            return parent.FindFirst(TreeScope.Descendants, new PropertyCondition(UI.NameProperty, name));
        }

        static UI TestIcon(UI parent, string tag) {
            // Explorer decorates the accessible name with status text in the overflow panel.
            var buttons = parent.FindAll(TreeScope.Descendants,
                new PropertyCondition(UI.ClassNameProperty, "SystemTray.NormalButton"));
            return buttons.Cast<UI>().SingleOrDefault(button => button.Current.Name.Contains(tag));
        }

        static UI VisibleIcon(UI taskbar, string name) {
            UI element = TestIcon(taskbar, name);
            if (element != null && !element.Current.IsOffscreen && !element.Current.BoundingRectangle.IsEmpty) return element;
            foreach (string cls in new[] { "TopLevelWindowForOverflowXamlIsland", "NotifyIconOverflowWindow" }) {
                IntPtr popup = FindWindow(cls, null);
                if (popup == IntPtr.Zero || !IsWindowVisible(popup)) continue;
                UI host = UI.FromHandle(popup);
                if (host.Current.ProcessId != taskbar.Current.ProcessId) continue;
                element = TestIcon(host, name);
                if (element != null && !element.Current.IsOffscreen) return element;
            }
            return null;
        }

        void Move(Point target) {
            RequireIdleInput();
            Forms.Cursor.Position = lastPosition = target;
            Thread.Sleep(60);
            Check(Forms.Cursor.Position == target, "Pointer moved, click cancelled");
        }

        void Click(bool right) {
            RequireIdleInput();
            Check(Forms.Cursor.Position == lastPosition, "Pointer changed");
            Input[] click = {
                new Input { MouseFlags = right ? 8u : 2u }, new Input { MouseFlags = right ? 16u : 4u }
            };
            Check(SendInput(2, click, Marshal.SizeOf(typeof(Input))) == 2, "Mouse input incomplete");
        }

        void RightClickIcon(UI target) {
            Check(target != null && target.Current.Name.Contains(tag) && target.Current.IsEnabled &&
                !target.Current.IsOffscreen, "Tray element unavailable");
            var rect = target.Current.BoundingRectangle;
            Check(!rect.IsEmpty && rect.Width > 0 && rect.Height > 0, "No tray element rectangle");
            Move(new Point((int)(rect.Left + rect.Width / 2), (int)(rect.Top + rect.Height / 2)));
            // UIA FromPoint can report only the taskbar itself on scaled XAML desktops.
            // Require the current shell rectangle for this exact NotifyIcon HWND and ID.
            var id = new IconIdentifier {
                size = Marshal.SizeOf(typeof(IconIdentifier)),
                window = ((Forms.NativeWindow)typeof(Forms.NotifyIcon).GetField("window", Hidden).GetValue(icon)).Handle,
                id = (int)typeof(Forms.NotifyIcon).GetField("id", Hidden).GetValue(icon)
            };
            int owner;
            IconRect actual;
            Check(GetWindowThreadProcessId(id.window, out owner) != 0 && owner == Process.GetCurrentProcess().Id,
                "Notification icon is not owned by the test process");
            int status = Shell_NotifyIconGetRect(ref id, out actual);
            Check(status >= 0 && actual.left <= lastPosition.X && actual.right > lastPosition.X &&
                actual.top <= lastPosition.Y && actual.bottom > lastPosition.Y, "Notification icon rectangle mismatch " + status);
            Check(target.Current.Name.Contains(tag) && target.Current.BoundingRectangle == rect &&
                GetWindowThreadProcessId(WindowFromPoint(lastPosition), out owner) != 0 && owner == target.Current.ProcessId,
                "Notification icon moved or obscured");
            Click(true);
        }

        public void StartA(Twins twins) {
            int prior = twins.AttemptsA, opened = Opened, right = RightDown, left = LeftDown;
            var taskbar = UI.FromHandle(FindWindow("Shell_TrayWnd", null));
            UI target = VisibleIcon(taskbar, tag);
            if (target == null) {
                var chevron = Named(taskbar, "显示隐藏的图标") ?? Named(taskbar, "Show hidden icons");
                Check(chevron != null && chevron.Current.ControlType == ControlType.Button, "No shell overflow button");
                ((InvokePattern)chevron.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
                Console.Error.WriteLine("Expanded shell notification area");
                var previous = System.Windows.Rect.Empty;
                PumpUntil(() => {
                    target = VisibleIcon(taskbar, tag);
                    if (target == null) return false;
                    var current = target.Current.BoundingRectangle;
                    if (!current.IsEmpty && current == previous) return true;
                    previous = current;
                    return false;
                }, "Test icon not found in overflow");
            }
            RightClickIcon(target);
            var menu = icon.ContextMenuStrip;
            PumpUntil(() => menu.Visible && Opened == opened + 1 && RightDown == right + 1, "Tray menu did not open");
            Check(item.Enabled && item.Visible, "Space A menu item unavailable");
            var r = item.Bounds;
            var local = new Point(r.Left + r.Width / 2, r.Top + r.Height / 2);
            Move(menu.PointToScreen(local));
            Check(menu.Visible && menu.GetItemAt(local) == item && WindowFromPoint(lastPosition) == menu.Handle,
                "Pointer is not over Space A in the test menu");
            Click(false);
            PumpUntil(() => twins.AttemptsA > prior, "No launch from tray click");
            Check(LeftDown == left + 1, "No left mouse event on Space A");
        }

        public void Dispose() {
            if (icon.ContextMenuStrip.Visible) icon.ContextMenuStrip.Close();
            if (Forms.Cursor.Position == lastPosition) Forms.Cursor.Position = original;
        }
    }

    static void CheckBShortcut(StudioEngine engine, Twins twins, MainWindow window, Dialogs dialogs) {
        Func<int> deliveries = () => engine.GetAuditLog().Count(e => e.Space == "B" && e.Category == "FOCUS");
        int before = deliveries(), attempts = twins.AttemptsA, warnings = dialogs.Count;
        Chord(window, twins, KeyB);
        PumpUntil(() => deliveries() == before + 1, "B shortcut not received");
        Check(dialogs.CheckB() && GetForegroundWindow() == twins.B.MainWindowHandle &&
            twins.AttemptsA == attempts && dialogs.Count == warnings &&
            ShowsShortcut(window, SpaceId.B, "已注册"), "B shortcut changed a space");
    }

    static void CheckPreviewShortcuts() {
        // The preview has a separate subtitle refresh path. Use no network or launch actions here.
        using (var preview = new StudioEngine()) {
            preview.CustomClaudeExePath = Twin;
            var window = CreateWindow(preview);
            try {
                window.ShowActivated = false;
                window.Show();
                window.RefreshAllUi();
                Check(ShowsShortcut(window, SpaceId.A, "已被占用，自动重试中") &&
                    ShowsShortcut(window, SpaceId.B, "已注册"), "Preview lost per-space shortcut state");
            } finally { window.Close(); }
        }
    }

    static void ExerciseDesktop(StudioEngine engine, Twins twins) {
        CheckKeysFree();
        var info = new ProcessStartInfo(typeof(StartupUiTests).Assembly.Location, "--reserve-a") {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true
        };
        using (var dialogs = new Dialogs())
        using (var holder = Process.Start(info)) {
            MainWindow window = null;
            try {
                var ready = holder.StandardOutput.ReadLineAsync();
                Check(ready.Wait(4000) && ready.Result == "A-held", "Test registration unavailable");
                int conflict = KeyStatus(KeyA);
                Check(conflict == Taken && KeyStatus(KeyB) == 0, "Expected a conflict on A only");
                CheckPreviewShortcuts();
                Check(KeyStatus(KeyA) == Taken && KeyStatus(KeyB) == 0, "Preview cleanup affected shortcut ownership");
                window = CreateWindow(engine);
                window.Show();
                window.UpdateLayout();
                var controller = new WindowInteropHelper(window).Handle;
                Check(KeyStatus(KeyA) == Taken && KeyStatus(KeyB) == Taken && !holder.HasExited, "Startup registration");
                var b = StartB(engine, twins, window, dialogs);
                twins.Attach(SpaceId.B, twins.B);
                Check(ShowsShortcut(window, SpaceId.A, "已被占用，自动重试中") &&
                    ShowsShortcut(window, SpaceId.B, "已注册"), "Missing conflict warning or incorrect B status");

                var received = holder.StandardOutput.ReadLineAsync();
                twins.Fault = "enumerate";
                Chord(window, twins, KeyA);
                PumpUntil(() => received.IsCompleted, "Shortcut not received by first owner");
                Check(received.Result == "A-received" && dialogs.Count == 0 && twins.AttemptsA == 0 &&
                    engine.IsSpaceStopped(SpaceId.A) && dialogs.CheckB(), "Unexpected routing while A is reserved");
                CheckBShortcut(engine, twins, window, dialogs);

                int clicks;
                using (var tray = new TrayClicks(window)) {
                    ExerciseEntry(engine, twins, b, dialogs, "mouseTray", () => tray.StartA(twins));
                    clicks = tray.LeftDown;
                    Check(tray.RightDown == 3 && tray.Opened == 3 && clicks == 3 && !holder.HasExited,
                        "Incomplete notification icon mouse sequence");
                }

                Check(ShowsShortcut(window, SpaceId.A, "已被占用，自动重试中") &&
                    ShowsShortcut(window, SpaceId.B, "已注册"), "Status lost after a tray launch");
                int priorAttempts = twins.AttemptsA, priorWarnings = dialogs.Count;
                holder.StandardInput.Close();
                Check(holder.WaitForExit(3000) && holder.ExitCode == 0 && dialogs.CheckB(), "Test owner cleanup");
                var elapsed = Stopwatch.StartNew();
                PumpUntil(() => {
                    Check(window.IsLoaded && new WindowInteropHelper(window).Handle == controller &&
                        dialogs.CheckB() && ShowsShortcut(window, SpaceId.B, "已注册"),
                        "Controller or B changed during re-registration");
                    return ShowsShortcut(window, SpaceId.A, "已注册");
                }, "A did not recover in the original window");
                elapsed.Stop();
                Check(KeyStatus(KeyA) == Taken && KeyStatus(KeyB) == Taken && engine.IsSpaceStopped(SpaceId.A) &&
                    twins.A == null && twins.AttemptsA == priorAttempts && dialogs.Count == priorWarnings,
                    "Re-registration started A, showed a warning or lost a shortcut");
                CheckBShortcut(engine, twins, window, dialogs);
                ExerciseEntry(engine, twins, b, dialogs, "globalHotkey", () => {
                    int before = twins.AttemptsA;
                    Chord(window, twins, KeyA);
                    PumpUntil(() => twins.AttemptsA > before, "A shortcut did not reach the controller");
                });
                Check(dialogs.Count == 4 && twins.AttemptsA == 6 && twins.AttemptsB == 1 &&
                    !engine.EnableDriveRootDefaultDeny && engine.UpstreamPort == 0 && dialogs.CheckB(),
                    "Unexpected desktop result");
                DesktopResult = new { conflict, holderPid = holder.Id, holderReceivedA = true, conflictDialogs = 0,
                    attemptsAWhilePressingReservedKey = 0, bHotkeyBeforeAndAfter = true, trayMouseSequences = clicks,
                    previewLabelsChecked = true, aConflictShown = true, recoveryMs = elapsed.ElapsedMilliseconds,
                    sameController = new WindowInteropHelper(window).Handle == controller,
                    aRegisteredInPlace = ShowsShortcut(window, SpaceId.A, "已注册"),
                    bLaunches = twins.AttemptsB, bStopsBeforeCleanup = twins.StopsB };
            } finally {
                if (!holder.HasExited) {
                    holder.StandardInput.Close();
                    if (!holder.WaitForExit(3000)) { holder.Kill(); holder.WaitForExit(2000); }
                }
                if (window != null) window.Close();
            }
        }
    }
}
