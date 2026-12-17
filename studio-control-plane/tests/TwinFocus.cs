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

    static void SelectController(Form controller) {
        controller.Activate();
        Application.DoEvents();
        if (GetForegroundWindow() == controller.Handle) return;
        // Simulate selecting the controller only. Never automate the target twin or change foreground policy.
        var handle = controller.Handle;
        var select = Task.Factory.StartNew(() => AutomationElement.FromHandle(handle).SetFocus());
        var wait = Stopwatch.StartNew();
        while (!controller.IsDisposed && wait.ElapsedMilliseconds < 4000) {
            Application.DoEvents();
            if (select.IsCompleted && GetForegroundWindow() == handle) return;
            Thread.Sleep(25);
        }
        throw new Exception("Controller not in foreground");
    }

    [STAThread]
    static int Main() {
        string root = Path.Combine(Path.GetTempPath(), "ClaudeStudioTwinPreview-" + Process.GetCurrentProcess().Id);
        try {
            if (Directory.Exists(root)) throw new Exception("Preview directory already exists");
            using (var controller = new Form { Text = "A/B 模拟聚焦测试", Width = 420, Height = 116, TopMost = true })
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
                    SelectController(controller);
                    Check(engine.LaunchTwinPreviewForSpace(SpaceId.A, "", out note), "repeat A: " + note);
                    Verify(a, ha, "A original foreground");
                    SelectController(controller);
                    Start(engine, SpaceId.B);
                    Verify(b, hb, "B foreground");
                    ShowWindowAsync(ha, 6);
                    Check(SpinWait.SpinUntil(() => IsIconic(ha), 2000), "A minimized");
                    SelectController(controller);
                    Start(engine, SpaceId.A);
                    Verify(a, ha, "A restored");
                    SelectController(controller);
                    Check(engine.LaunchTwinPreviewForSpace(SpaceId.B, "", out note), "repeat B: " + note);
                    Verify(b, hb, "B original foreground");
                    SelectController(controller);
                    Start(engine, SpaceId.A);
                    Verify(a, ha, "A warm focus");
                    Check(!Directory.EnumerateFiles(root, "warm-activation.json", SearchOption.AllDirectories).Any(), "no duplicate activation");
                    engine.StopSpaceAndRollback(SpaceId.A);
                    Check(a.WaitForExit(2000) && !b.HasExited, "stop A only");
                    SelectController(controller);
                    Start(engine, SpaceId.B);
                    Verify(b, hb, "B survives");
                    engine.StopSpaceAndRollback(SpaceId.B);
                    Check(b.WaitForExit(2000), "stop B");
                }
            }
            Check(!Directory.Exists(root), "preview cleanup");
            return 0;
        } catch (Exception ex) {
            Console.Error.WriteLine("FAIL " + ex.Message);
            return 1;
        }
    }
}
