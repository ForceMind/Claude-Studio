// Build next to ClaudeStudioControlPlane.exe and both Twins, on an interactive desktop.
using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Automation;
using System.Windows.Forms;
using ClaudeStudio.ControlPlane;

static class TwinFocus {
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(System.Drawing.Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool WTSQuerySessionInformation(IntPtr server, int session, int infoClass, out IntPtr data, out int bytes);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr data);

    static void Check(bool ok, string label) {
        if (!ok) throw new Exception(label);
        Console.WriteLine("PASS " + label);
    }

    static Process Launch(StudioEngine engine, SpaceId id) {
        string message;
        Check(engine.LaunchTwinPreviewForSpace(id, "", out message), "launch " + id);
        Process p = Process.GetProcessById(int.Parse(message.Split(new [] { "PID=" }, StringSplitOptions.None)[1].Split(',')[0]));
        Check(p.WaitForInputIdle(6000) && SpinWait.SpinUntil(() => {
            p.Refresh();
            return p.MainWindowHandle != IntPtr.Zero && p.MainWindowTitle.Contains("| Space " + id + " |");
        }, 6000), "ready " + id);
        return p;
    }

    static void Verify(Process p, IntPtr original, string label) {
        int owner;
        p.Refresh();
        IntPtr front = GetForegroundWindow();
        GetWindowThreadProcessId(front, out owner);
        Check(!p.HasExited && p.MainWindowHandle == original && front == original && owner == p.Id && !IsIconic(front),
            label + " PID=" + p.Id + " HWND=" + original + " actual=" + owner + "/" + front);
    }

    static void Start(StudioEngine engine, SpaceId id) {
        engine.StartSpace(id);
        var last = engine.GetAuditLog().Last();
        Check(last.Category == "FOCUS" && last.Space == id.ToString(), last.Category + " " + last.Message);
    }

    sealed class ControllerUnavailable : Exception {
        internal ControllerUnavailable(string reason) : base(reason) { }
    }

    static void RequireInteractiveDesktop() {
        // A connected session can still be locked. Only inspect the fixed header of
        // WTSINFOEXW (the level-1 union begins at byte 8 in this x64 test).
        int session;
        using (var self = Process.GetCurrentProcess()) session = self.SessionId;
        int bytes;
        IntPtr data;
        if (!WTSQuerySessionInformation(IntPtr.Zero, session, 25 /* WTSSessionInfoEx */, out data, out bytes))
            throw new ControllerUnavailable("Session status unavailable, Win32=" + Marshal.GetLastWin32Error());
        try {
            if (IntPtr.Size != 8 || data == IntPtr.Zero || bytes < 20 || Marshal.ReadInt32(data) != 1 ||
                Marshal.ReadInt32(data, 8) != session)
                throw new ControllerUnavailable("Unknown session information format");
            if (Marshal.ReadInt32(data, 12) != 0 /* WTSActive */)
                throw new ControllerUnavailable("Desktop session not active. Reconnect before testing.");
            int flags = Marshal.ReadInt32(data, 16);
            if (flags == 0 /* WTS_SESSIONSTATE_LOCK */)
                throw new ControllerUnavailable("Windows session locked. Unlock before testing.");
            if (flags != 1 /* WTS_SESSIONSTATE_UNLOCK */)
                throw new ControllerUnavailable("Windows session lock state unknown");
        } finally { WTSFreeMemory(data); }
    }

    static string FrontOwner(IntPtr controller, IntPtr a, IntPtr b) {
        IntPtr front = GetForegroundWindow();
        if (front == IntPtr.Zero) return "none";
        if (front == controller) return "controller";
        if (front == a) return "A";
        if (front == b) return "B";
        return "other";
    }

    // Local activation and a completed UIA request do not establish foreground ownership.
    // Never send input or give the target twin focus on behalf of the code under test.
    static void SelectController(Form controller, IntPtr a, IntPtr b, int step, bool allowWait) {
        const int automaticMs = 4000, manualMs = 120000;
        RequireInteractiveDesktop();
        IntPtr handle = controller.Handle;
        string initial = FrontOwner(handle, a, b);
        controller.Activate();
        Application.DoEvents();
        Task select = null;
        if (!controller.IsDisposed && GetForegroundWindow() != handle)
            select = Task.Run(() => AutomationElement.FromHandle(handle).SetFocus());
        var wait = Stopwatch.StartNew();
        long nextSessionCheck = automaticMs;
        bool prompted = false;
        while (true) {
            Application.DoEvents();
            if (controller.IsDisposed || !controller.Visible)
                throw new ControllerUnavailable("Controller closed at step " + step);
            bool settled = select == null || select.IsCompleted;
            string result = select == null ? "unused" : select.IsFaulted
                ? select.Exception.GetBaseException().GetType().Name : select.Status.ToString();
            if (settled && GetForegroundWindow() == handle && !IsIconic(handle) && Control.MouseButtons == MouseButtons.None) {
                if (prompted) {
                    controller.TopMost = false;
                    controller.Controls[0].Text = "正在验证 A/B 模拟窗口切换";
                    if (GetForegroundWindow() != handle)
                        throw new ControllerUnavailable("Controller lost foreground at step " + step);
                }
                Console.WriteLine("READY step={0} from={1} UIA={2} waited={3}", step, initial, result, prompted);
                return;
            }
            if (wait.ElapsedMilliseconds >= automaticMs) {
                if (wait.ElapsedMilliseconds >= nextSessionCheck) {
                    RequireInteractiveDesktop();
                    nextSessionCheck = wait.ElapsedMilliseconds + 1000;
                }
                string detail = "step=" + step + " front=" + FrontOwner(handle, a, b) + " UIA=" + result;
                if (!allowWait || wait.ElapsedMilliseconds >= automaticMs + manualMs)
                    throw new ControllerUnavailable(detail);
                if (!prompted) {
                    prompted = true;
                    controller.Controls[0].Text = "请单击此测试窗口，然后松开鼠标。\r\n取得前台后自动继续，最多等待 2 分钟。";
                    controller.TopMost = true;
                    controller.Update();
                    var center = controller.PointToScreen(new System.Drawing.Point(
                        controller.ClientSize.Width / 2, controller.ClientSize.Height / 2));
                    bool exposed = GetAncestor(WindowFromPoint(center), 2 /* GA_ROOT */) == handle;
                    Console.WriteLine("WAIT controller " + detail + " centerVisible=" + exposed);
                    if (!exposed) Console.WriteLine("WAIT Select A/B test controller with Alt+Tab.");
                }
            }
            Thread.Sleep(25);
        }
    }

    [STAThread]
    static int Main(string[] args) {
        bool allowWait = !args.Contains("--no-wait");
        string root = Path.Combine(Path.GetTempPath(), "ClaudeStudioTwinPreview-" + Process.GetCurrentProcess().Id);
        try {
            RequireInteractiveDesktop();
            Console.WriteLine("READY desktop active and unlocked");
            if (Directory.Exists(root)) throw new Exception("Preview directory already exists");
            using (var controller = new Form { Text = "A/B 模拟聚焦测试", Width = 420, Height = 116, StartPosition = FormStartPosition.CenterScreen })
            using (var engine = new StudioEngine()) {
                controller.Controls.Add(new Label { Dock = DockStyle.Fill, TextAlign = System.Drawing.ContentAlignment.MiddleCenter,
                    Text = "正在验证 A/B 模拟窗口切换" });
                Check(!engine.IsLiveBackend && engine.UpstreamPort == 0 && engine.ClientAdapter.Kind == ClientAdapterKind.SyntheticTwin
                    && engine.ClientAdapter.DesktopExecutablePath == Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "ClaudeDesktopTwin.exe"),
                    "preview only, sibling twin, no upstream");
                using (Process a = Launch(engine, SpaceId.A))
                using (Process b = Launch(engine, SpaceId.B)) {
                    IntPtr ha = a.MainWindowHandle, hb = b.MainWindowHandle;
                    Check(a.Id != b.Id && ha != hb, "distinct twins");
                    string note;
                    controller.Show();
                    SelectController(controller, ha, hb, 1, allowWait);
                    Check(engine.LaunchTwinPreviewForSpace(SpaceId.A, "", out note), "repeat A: " + note);
                    Verify(a, ha, "A original foreground");
                    SelectController(controller, ha, hb, 2, allowWait);
                    Start(engine, SpaceId.B);
                    Verify(b, hb, "B foreground");
                    ShowWindowAsync(ha, 6);
                    Check(SpinWait.SpinUntil(() => IsIconic(ha), 2000), "A minimized");
                    SelectController(controller, ha, hb, 3, allowWait);
                    Start(engine, SpaceId.A);
                    Verify(a, ha, "A restored");
                    SelectController(controller, ha, hb, 4, allowWait);
                    Check(engine.LaunchTwinPreviewForSpace(SpaceId.B, "", out note), "repeat B: " + note);
                    Verify(b, hb, "B original foreground");
                    SelectController(controller, ha, hb, 5, allowWait);
                    Start(engine, SpaceId.A);
                    Verify(a, ha, "A warm focus");
                    Check(!Directory.EnumerateFiles(root, "warm-activation.json", SearchOption.AllDirectories).Any(), "no duplicate activation");
                    engine.StopSpaceAndRollback(SpaceId.A);
                    Check(a.WaitForExit(2000) && !b.HasExited, "stop A only");
                    SelectController(controller, IntPtr.Zero, hb, 6, allowWait);
                    Start(engine, SpaceId.B);
                    Verify(b, hb, "B survives");
                    engine.StopSpaceAndRollback(SpaceId.B);
                    Check(b.WaitForExit(2000), "stop B");
                }
            }
            Check(!Directory.Exists(root), "preview cleanup");
            return 0;
        } catch (ControllerUnavailable ex) {
            Console.Error.WriteLine("BLOCKED controller foreground required before switching: " + ex.Message);
            return 2;
        } catch (Exception ex) {
            Console.Error.WriteLine("FAIL " + ex.Message);
            return 1;
        }
    }
}
