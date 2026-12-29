using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using ClaudeStudio.ControlPlane;
using ClaudeStudio.Preview;

// Only a fresh preview engine and its local, sibling synthetic binaries.
static class MailboxTests {
    const BindingFlags Hidden = BindingFlags.NonPublic | BindingFlags.Instance;
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly string Bin = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string Root = Path.Combine(Path.GetTempPath(), "ClaudeStudioTwinPreview-" + Process.GetCurrentProcess().Id);
    static StudioEngine engine;
    static MainWindow window;
    static int count;
    static void Expect(bool ok, string label) {
        if (!ok) throw new Exception(label);
        count++;
        Console.WriteLine("PASS " + label);
    }
    static object Call(object target, string name, params object[] args) {
        return target.GetType().GetMethod(name, Hidden).Invoke(target, args);
    }
    static object Box(SpaceId id) { return Call(engine, "Mailbox", id); }
    static string Field(SpaceId id, string field) {
        object mailbox = Box(id);
        if (mailbox == null) return "Stopped";
        object v = Call(mailbox, "View");
        return Convert.ToString(v.GetType().GetField(field, Hidden).GetValue(v));
    }
    static string State(SpaceId id) { return Field(id, "State"); }
    static string Ticket(SpaceId id) { return Field(id, "Link"); }
    static void Wait(SpaceId id, string state) {
        var timer = Stopwatch.StartNew();
        while (State(id) != state && timer.ElapsedMilliseconds < 8000) {
            window.Dispatcher.Invoke(DispatcherPriority.Background, new Action(() => {}));
            Thread.Sleep(15);
        }
        window.RefreshAllUi();
        window.UpdateLayout();
        Expect(State(id) == state, id + " expected " + state + " actual " + State(id));
    }
    static T Control<T>(string name) where T : FrameworkElement {
        var c = LogicalTreeHelper.FindLogicalNode(window, name) as T;
        if (c == null) throw new Exception("Missing element " + name);
        return c;
    }
    static void Click(string name) {
        window.UpdateLayout();
        Button b = Control<Button>(name);
        if (!b.IsEnabled || !b.IsVisible) throw new Exception("Unavailable " + name);
        b.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
    }
    static string Text(string name) { return Control<TextBlock>(name).Text; }
    static void CapturePreview() {
        window.UpdateLayout();
        var root = (Grid)window.Content;
        var cards = (Grid)root.Children[2];
        var offset = cards.TranslatePoint(new Point(), root);
        var image = new RenderTargetBitmap((int)root.ActualWidth, (int)(root.ActualHeight - offset.Y), 96, 96, PixelFormats.Pbgra32);
        var visual = new DrawingVisual();
        using (var draw = visual.RenderOpen()) {
            var rect = new Rect(0, -offset.Y, root.ActualWidth, root.ActualHeight);
            draw.DrawRectangle(window.Background, null, rect);
            draw.DrawRectangle(new VisualBrush(root), null, rect);
        }
        image.Render(visual);
        var png = new PngBitmapEncoder();
        png.Frames.Add(BitmapFrame.Create(image));
        using (var stream = File.Create(Path.Combine(Bin, "mailbox-preview.png"))) png.Save(stream);
    }
    static string Profile(SpaceId id) { return Path.Combine(Root, "Space-" + id, "desktop-profile"); }
    static string Session(SpaceId id) { return Path.Combine(Profile(id), "account-session.json"); }
    static Dictionary<string, string> Read(string file) {
        return Json.Deserialize<Dictionary<string, string>>(File.ReadAllText(file));
    }
    static void VerifySession(SpaceId id) {
        var who = PreviewLogin.Identity(id.ToString());
        var d = Read(Session(id));
        Expect(who.Matches(d["email"], d["accountUuid"], d["orgUuid"]) && bool.Parse(d["previewSignedIn"]), "account " + id);
        Expect(!d.ContainsKey("accessToken"), "no bearer stored for " + id);
        foreach (string key in new[] { "desktopSessionFile", "coworkSessionFile" }) {
            string file = Path.GetFullPath(d[key]);
            var data = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(file));
            Expect(file.StartsWith(Profile(id) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
                && (string)data["accountUuid"] == who.Account && (string)data["orgUuid"] == who.Org
                && (key != "desktopSessionFile" || ((string)data["email"] == who.Email && (string)data["space"] == who.Space)), id + " " + key);
        }
    }
    static bool Submit(object mailbox, string link) { return ((Task<bool>)Call(mailbox, "Confirm", link)).GetAwaiter().GetResult(); }
    static void UiFlow() {
        SpaceId a = SpaceId.A, b = SpaceId.B;
        Click("OpenMailA");
        Expect(Text("MailTitle").Contains("已停止"), "no mailbox action before launch");
        Click("LaunchA"); Click("LaunchB");
        Wait(a, "Empty"); Wait(b, "Empty");
        Click("BeginA"); Wait(a, "Waiting");
        string cancelled = Ticket(a);
        Click("CancelA"); Wait(a, "Cancelled");
        Click("BeginA"); Wait(a, "Waiting");
        Expect(!Submit(Box(a), cancelled) && Ticket(a) != cancelled, "cancelled link cannot replace current request");
        object old = Box(a);
        string stale = Ticket(a);
        Click("StopA"); Wait(a, "Stopped");
        Expect(!Submit(old, stale) && State(b) == "Empty", "stopped window rejects delayed confirmation");
        Click("LaunchA"); Wait(a, "Empty");
        Click("OpenMailA"); Click("BeginA");
        Click("OpenMailB"); Click("BeginB");
        Wait(a, "Waiting"); Wait(b, "Waiting");
        string ca = Ticket(a), cb = Ticket(b);
        Expect(ca != cb && Text("MailAddress").Contains("b@example.invalid") && !Text("MailAddress").Contains("a@"), "only B letter visible");
        Expect(!Submit(Box(a), stale) && Ticket(a) == ca, "prior run rejected");
        Expect(!Submit(Box(a), cb) && !Submit(Box(b), ca), "cross delivery blocked both ways");
        window.RefreshAllUi();
        Expect(Text("MailWarning").Contains("空间 A") && !Text("MailWarning").Contains("code="), "B warning redacted");
        Click("FolderA");
        Expect(Text("MailAddress").Contains("a@example.invalid") && Text("MailWarning").Contains("空间 B"), "only A letter and warning");
        if (Environment.GetCommandLineArgs().Contains("--capture")) CapturePreview();
        Expect(!Submit(Box(a), ca + "&code=duplicate") && !Submit(Box(b), cb.Replace("state=", "state=x")), "malformed and changed links blocked");
        int pid; string msg;
        Expect(!engine.DeliverOAuthCallback(a, cb, out pid, out msg) && pid == 0, "manual delivery cannot bypass mailbox");
        Expect(!File.Exists(Session(a)) && !File.Exists(Session(b)) && Ticket(a) == ca && Ticket(b) == cb, "both requests preserved and no writes");
        Click("CutA");
        window.RefreshAllUi();
        Expect(!Submit(Box(a), ca) && State(b) == "Waiting", "disconnected A refuses submit without affecting B");
        Click("RecoverA"); window.RefreshAllUi(); Click("CheckA"); Wait(a, "Waiting");
        Expect(Ticket(a) == ca && !File.Exists(Session(a)), "reconcile without replay");
        Click("FolderB");
        // Hold only the controller's completion lock to force the interleaving:
        // user chooses A before B's asynchronous result can update either panel.
        object bBox = Box(b);
        lock (bBox.GetType().GetField("gate", Hidden).GetValue(bBox)) {
            Click("ConfirmB");
            Expect(State(b) == "Processing" && !Control<Button>("BusyB").IsEnabled, "B confirm locked during exchange");
            Click("FolderA");
            Expect(State(b) == "Processing" && Text("MailAddress").Contains("a@example.invalid"), "A selected before B result");
        }
        Wait(b, "SignedIn");
        Expect(Text("MailAddress").Contains("a@example.invalid") && Ticket(a) == ca && !File.Exists(Session(a)), "switch during B confirmation leaves A pending");
        VerifySession(b);
        string saved = File.ReadAllText(Session(b));
        Expect(!Submit(Box(b), cb) && File.ReadAllText(Session(b)) == saved, "used link cannot replace B");
        var box = Box(a);
        var tasks = Enumerable.Range(0, 8).Select(i => Task.Run(() => Submit(box, ca))).ToArray();
        Task.WaitAll(tasks);
        Expect(tasks.Count(t => t.Result) == 1, "exactly one winner among eight concurrent A submissions");
        Wait(a, "SignedIn");
        VerifySession(a);
        Expect(File.ReadAllText(Session(b)) == saved, "B byte content unchanged");
        Click("StopA"); Click("LaunchA"); Wait(a, "SignedIn");
        VerifySession(a);
        Expect(!Submit(Box(a), ca) && File.ReadAllText(Session(b)) == saved, "reopened A reads only own identity and rejects old link");
        string log = string.Join("\n", engine.GetAuditLog().Select(e => e.Message)) + engine.BuildSanitizedDiagnosticJson();
        string files = string.Join("\n", Directory.EnumerateFiles(Root, "*.json", SearchOption.AllDirectories).Select(File.ReadAllText));
        Expect(!System.Text.RegularExpressions.Regex.IsMatch(files + log, @"preview-[0-9a-fA-F]{48}"), "no synthetic bearer on disk or in log");
        Expect(new[] { "claude://preview/", "?state=", "&code=", ca, cb }
            .All(v => !log.Contains(v) && !files.Contains(v)), "no links or codes in diagnostics, audit or profiles");
        Click("StopA"); Click("StopB");
    }

    // Independently challenge the child boundary, without the controller's first check.
    static PreviewLogin Exchange(Process p, string action, string ticket = null, string corrupt = null, int ttl = 30000) {
        var c = PreviewLogin.Identity("A");
        c.Action = action;
        c.Link = ticket;
        c.Until = DateTime.UtcNow.AddMilliseconds(ttl).Ticks;
        if (corrupt == "email") c.Email = "b@example.invalid";
        if (corrupt == "account") c.Account = "preview-account-b";
        if (corrupt == "org") c.Org = "preview-org-b";
        p.StandardInput.WriteLine(Json.Serialize(c));
        p.StandardInput.Flush();
        var read = p.StandardOutput.ReadLineAsync();
        if (!read.Wait(6000) || read.Result == null) throw new Exception("Missing twin receipt");
        return Json.Deserialize<PreviewLogin>(read.Result);
    }
    static void TestChild() {
        string profile = Path.Combine(Root, "independent-negative-control");
        var psi = new ProcessStartInfo(Path.Combine(Bin, "ClaudeDesktopTwin.exe"),
            "--space=A --preview-mail=1 --user-data-dir=\"" + profile + "\"") {
            UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true
        };
        using (var p = Process.Start(psi)) {
            try {
                Expect(Exchange(p, "status").Action == "status", "child ready");
                var first = Exchange(p, "begin", null, null, 350);
                Expect(first.Action == "waiting", "short-lived test mail");
                Thread.Sleep(420);
                Expect(Exchange(p, "confirm", first.Link).Action == "rejected", "expired in child");
                foreach (string field in new[] { "email", "account", "org" }) {
                    string ticket = Exchange(p, "begin").Link;
                    Expect(Exchange(p, "confirm", ticket.Replace("/A/", "/B/")).Action == "rejected", "child rejects swapped link " + field);
                    Expect(Exchange(p, "confirm", ticket, field).Action == "mismatch", "child rejects wrong " + field);
                    Expect(Exchange(p, "confirm", ticket).Action == "rejected", "no replay after mismatch " + field);
                }
                Expect(!Directory.EnumerateFiles(profile, "*.json", SearchOption.AllDirectories).Any(), "no partial files after failed validation");
            } finally {
                p.StandardInput.Close();
                if (!p.WaitForExit(2500)) { p.Kill(); p.WaitForExit(2000); }
            }
        }
    }

    // A local delay fixture acknowledges exactly one confirm after the UI deadline.
    // The controller must not infer success until a later explicit status call.
    static int DelayFixture() {
        bool saved = false;
        string line;
        while ((line = Console.ReadLine()) != null) {
            var command = Json.Deserialize<PreviewLogin>(line);
            var reply = PreviewLogin.Identity("A");
            if (command.Action == "begin") {
                reply.Action = "waiting";
                reply.Until = command.Until;
                reply.Link = "claude://preview/A/delayed";
            } else if (command.Action == "confirm") {
                if (saved) return 2;
                saved = true;
                Thread.Sleep(5400);
                reply.Action = "confirmed";
            } else reply.Action = "status";
            reply.SignedIn = saved;
            Console.WriteLine(Json.Serialize(reply));
            Console.Out.Flush();
        }
        return saved ? 0 : 3;
    }
    static void TestTimeout() {
        var psi = new ProcessStartInfo(Assembly.GetExecutingAssembly().Location, "--delay-fixture") {
            UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, CreateNoWindow = true
        };
        using (var p = Process.Start(psi)) {
            try {
                var type = typeof(StudioEngine).Assembly.GetType("ClaudeStudio.ControlPlane.PreviewMailbox");
                var box = Activator.CreateInstance(type, Hidden, null,
                    new object[] { p, SpaceId.A, new Action<string>(s => {}) }, null);
                Expect(((Task<bool>)Call(box, "Check")).Result && ((Task<bool>)Call(box, "Begin")).Result, "delay fixture ready");
                Expect(!Submit(box, "claude://preview/A/delayed"), "confirmation timeout");
                Thread.Sleep(700);
                var v = Call(box, "View");
                Expect(v.GetType().GetField("State", Hidden).GetValue(v).ToString() == "Unknown", "late receipt cannot silently confirm");
                Expect(((Task<bool>)Call(box, "Check")).Result &&
                    v.GetType().GetField("State", Hidden).GetValue(Call(box, "View")).ToString() == "SignedIn", "explicit reconciliation");
            } finally {
                p.StandardInput.Close();
                if (!p.WaitForExit(2000)) { p.Kill(); p.WaitForExit(2000); }
            }
            Expect(p.ExitCode == 0, "no replay on timeout");
        }
    }

    [STAThread]
    static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "--delay-fixture") return DelayFixture();
        try {
            if (Directory.Exists(Root)) throw new Exception("Preview directory already exists");
            using (engine = new StudioEngine()) {
                Expect(!engine.IsLiveBackend && engine.UpstreamPort == 0 && engine.ClientAdapter.Kind == ClientAdapterKind.SyntheticTwin
                    && engine.ClientAdapter.DesktopExecutablePath == Path.Combine(Bin, "ClaudeDesktopTwin.exe"), "local preview binaries only");
                window = new MainWindow(engine);
                try { window.Show(); UiFlow(); TestChild(); TestTimeout(); }
                finally { window.ExitCleanly(); }
            }
            Expect(!Directory.Exists(Root), "preview profiles cleaned up");
            Console.WriteLine("TOTAL " + count);
            return 0;
        } catch (Exception e) {
            Console.Error.WriteLine(e);
            return 1;
        }
    }
}
