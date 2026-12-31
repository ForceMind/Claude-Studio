using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Interop;
using ClaudeStudio.ControlPlane;

static partial class StartupUiTests {
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    static int FocusReadbacks;

    sealed partial class Twins {
        public readonly Dictionary<SpaceId, IntPtr> Jobs = new Dictionary<SpaceId, IntPtr>();
        public readonly Dictionary<SpaceId, RealDesktopSpaceSpec> Specs = new Dictionary<SpaceId, RealDesktopSpaceSpec>();
        public bool WrongImage;

        // Independent unnamed jobs contain only our two verified synthetic processes.
        public void Attach(SpaceId id, Process child) {
            Check(child.MainModule.FileName == Twin && !child.HasExited, "Not a synthetic twin");
            IntPtr old;
            if (Jobs.TryGetValue(id, out old)) CloseHandle(old);
            IntPtr job = Jobs[id] = CreateJobObjectW(IntPtr.Zero, null);
            Check(job != IntPtr.Zero && AssignProcessToJobObject(job, child.Handle), "Test job membership");
        }

        public bool TryFocusWindow(SpaceId id, out long hwnd) {
            return DesktopWindowFocus.TryFocusJobWindow(Jobs[id], WrongImage ? Twin + ".missing" : Twin, out hwnd);
        }

        public void PrepareLaunchLocale(SpaceId id, DesktopLaunchLocale locale) {
            var spec = Specs[id] = new RealDesktopSpaceSpec();
            spec.SetLaunchLocale(locale);
            preview.UpdateSpacePreferences(id, null, spec.UiLanguage, spec.EnvTimezone);
            Check(preview.GetConfig(id).ChildLangEnv == spec.EnvLang, "Language mismatch in launch spec");
        }
    }

    static void CheckUnmeasured(StudioEngine engine, MainWindow window) {
        var json = engine.BuildSanitizedDiagnosticJson();
        Check(engine.LastHostProbe == null && !engine.GetSnapshot(SpaceId.A).DnsSendCount.HasValue &&
            Control<TextBlock>(window, "hostBadge").Text.Contains("未检测") &&
            Find<TextBlock>(window).Count(t => t.Text.Contains("系统 DNS 代发: 未检测")) == 2 &&
            json.Contains("\"hostContinuous\":null") && json.Contains("\"dnsSendCount\":null") &&
            json.Contains("\"clientMeasured\":false"), "Unmeasured value is presented as measured");
        var winter = new DateTimeOffset(2026, 1, 15, 12, 0, 0, TimeSpan.Zero);
        var summer = winter.AddMonths(6);
        Check(NativeTimezoneHelper.ProjectUtc("America/Los_Angeles", winter).Value.Offset.TotalHours == -8 &&
            NativeTimezoneHelper.ProjectUtc("America/Los_Angeles", summer).Value.Offset.TotalHours == -7 &&
            NativeTimezoneHelper.ProjectUtc("Asia/Shanghai", winter).Value.Offset.TotalHours == 8 &&
            NativeTimezoneHelper.ProjectUtc("Asia/Shanghai", summer).Value.Offset.TotalHours == 8 &&
            !NativeTimezoneHelper.ProjectUtc("Unknown/Test", winter).HasValue, "Timezone projection");
    }

    static void SelectController(MainWindow window) {
        var handle = new WindowInteropHelper(window).Handle;
        window.Activate();
        if (GetForegroundWindow() != handle) {
            var request = Task.Run(() => AutomationElement.FromHandle(handle).SetFocus());
            PumpUntil(() => request.IsCompleted, "Test controller activation timeout");
            if (request.IsFaulted) throw request.Exception.GetBaseException();
        }
        PumpUntil(() => GetForegroundWindow() == handle, "Test controller not in foreground");
    }

    static void ExerciseDailyWindows(StudioEngine engine, Twins twins, MainWindow dailyWindow, string entry,
        SpaceRuntimeSnapshot a, SpaceRuntimeSnapshot b) {
        if (entry == "button") twins.Attach(SpaceId.B, twins.B);
        twins.Attach(SpaceId.A, twins.A);
        int starts = twins.AttemptsA + twins.AttemptsB;
        if (entry == "button") {
            twins.WrongImage = true;
            engine.StartSpace(SpaceId.A);
            Check(engine.GetAuditLog().Last().Category == "FOCUS_FAILED", "Wrong executable accepted");
            twins.WrongImage = false;
            Check(twins.A.MainWindowTitle.Contains("zh-CN | Asia/Shanghai"), "Initial A preferences");
            engine.UpdateSpacePreferences(SpaceId.A, null, "ja-JP", "Asia/Tokyo");
            dailyWindow.RefreshAllUi();
            Check(engine.GetSnapshot(SpaceId.A).LaunchLocale.Timezone == "Asia/Shanghai" &&
                Find<TextBlock>(dailyWindow).Any(t => t.Text.Contains("待重开")) &&
                Control<TextBox>(dailyWindow, "localeMatrixBox").Text.Contains("未实测"), "Launch settings mislabeled");
        } else {
            Check(a.LaunchLocale.Timezone == "Asia/Tokyo" && twins.Specs[SpaceId.A].EnvLang == "ja_JP.UTF-8" &&
                twins.A.MainWindowTitle.Contains("ja-JP | Asia/Tokyo"), "A did not pick up new preferences");
        }
        Check(b.LaunchLocale.Timezone == "America/Los_Angeles" &&
            twins.B.MainWindowTitle.Contains("en-US | America/Los_Angeles"), "B preferences changed");
        foreach (var s in new[] { b, a }) {
            var hwnd = new IntPtr(s.WindowHandle);
            SelectController(dailyWindow);
            ShowWindowAsync(hwnd, 6); // minimize only this verified synthetic window
            PumpUntil(() => IsIconic(hwnd), "Could not minimize twin");
            Invoke(dailyWindow, s.Id, entry);
            int owner;
            Check(GetForegroundWindow() == hwnd && !IsIconic(hwnd) && GetWindowThreadProcessId(hwnd, out owner) != 0 &&
                owner == s.Pid && engine.GetSnapshot(s.Id).WindowHandle == s.WindowHandle &&
                engine.GetAuditLog().Last().Category == "FOCUS" && twins.AttemptsA + twins.AttemptsB == starts,
                entry + " foreground or process mismatch " + s.Id);
            FocusReadbacks++;
        }
    }

    static T Control<T>(MainWindow window, string name) {
        return (T)typeof(MainWindow).GetField(name, Hidden).GetValue(window);
    }

    // Invoke the real pre-save form logic. Never call the default user store or the UAC launcher.
    static void ExerciseSettings(string temp) {
        var path = Path.Combine(temp, "synthetic-config.json");
        var local = new TcpListener(IPAddress.Loopback, 0);
        local.Start();
        try {
            int port = ((IPEndPoint)local.LocalEndpoint).Port;
            Check(port != StudioEngine.ReservedHostProxyPort, "Unexpected test port");
            var original = new StudioUserConfig { SpaceAAccountName = "SavedA", SpaceBAccountName = "SavedB",
                CustomClaudeExePath = Twin, UpstreamPort = port };
            string message;
            Check(StudioConfigStore.Save(original, out message, path), "Seed data");
            using (var lab = new StudioEngine(null, LiveSessionMode.EphemeralLab))
            using (var dialogs = new Dialogs()) {
                lab.ApplyUserConfig(StudioConfigStore.Load(path), out message);
                var window = CreateWindow(lab);
                try {
                    var update = typeof(MainWindow).GetMethod("ApplySettingsFormToEngine", Hidden);
                    var input = Control<TextBox>(window, "upstreamPortBox");
                    var toggle = Control<CheckBox>(window, "liveForwardCheck");
                    Control<ComboBox>(window, "langACombo").Text = "ja-JP";
                    toggle.IsChecked = true;
                    int rejected = 0;
                    foreach (string invalid in new[] { "", "abc", "-1", "0", "65536", "999999999999", "10810" }) {
                        input.Text = invalid;
                        Check(!(bool)update.Invoke(window, null), "Invalid port accepted");
                        Check(dialogs.Count == ++rejected, "Proxy dialog count " + dialogs.Count + " expected " + rejected);
                        Check(Control<TextBlock>(window, "settingsStatusText").Text.Contains("未保存"), "Settings status not updated");
                        Check(dialogs.Title == "设置检查" && dialogs.Body.Contains("未应用"), "Missing proxy error in dialog");
                        Check(lab.UpstreamPort == port && !lab.LiveForwardUpstream &&
                            lab.GetConfig(SpaceId.A).UiLanguage == "zh-CN", "Partial changes after invalid port");
                    }
                    input.Text = port.ToString();
                    toggle.IsChecked = false;
                    Check((bool)update.Invoke(window, null) && lab.UpstreamHealthy, "Corrected loopback port");
                    var output = lab.ExportUserConfig(false);
                    Check(lab.GetConfig(SpaceId.A).LocalAccountName == "ClaudeStudioLabA" &&
                        lab.GetConfig(SpaceId.B).LocalAccountName == "ClaudeStudioLabB" &&
                        StudioConfigStore.Save(output, out message, path), "Temporary account isolation");
                    output.UpstreamPort = 65536;
                    Check(!StudioConfigStore.Save(output, out message, path), "Out-of-range persisted");
                } finally { window.Close(); }
            }
            using (var daily = new StudioEngine(null, LiveSessionMode.PersistentDaily)) {
                daily.ApplyUserConfig(StudioConfigStore.Load(path), out message);
                Check(daily.GetConfig(SpaceId.A).LocalAccountName == "SavedA" &&
                    daily.GetConfig(SpaceId.B).LocalAccountName == "SavedB" &&
                    daily.GetConfig(SpaceId.A).UiLanguage == "ja-JP" && daily.UpstreamPort == port,
                    "Temporary save overwrote persistent account pair or lost valid settings");
            }
        } finally {
            local.Stop();
            if (System.IO.File.Exists(path)) System.IO.File.Delete(path);
        }
    }
}
