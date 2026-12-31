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
    static Dictionary<string, byte[]> Snapshot(string directory) {
        return Directory.EnumerateFiles(directory, "*.json", SearchOption.AllDirectories)
            .ToDictionary(file => file, File.ReadAllBytes);
    }
    static bool Unchanged(string directory, Dictionary<string, byte[]> snapshot) {
        var current = Snapshot(directory);
        return current.Count == snapshot.Count &&
            snapshot.All(pair => current.ContainsKey(pair.Key) && current[pair.Key].SequenceEqual(pair.Value));
    }
    static string[] CallbackOrder() {
        return engine.GetAuditLog().Where(e => e.Category == "PREVIEW_MAIL" && e.Message == "callback-dispatched")
            .Select(e => e.Space).ToArray();
    }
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
        Expect(State(a) == "Waiting" && State(b) == "Waiting" && ca.StartsWith(PreviewLogin.MailPrefix("A")) &&
            cb.StartsWith(PreviewLogin.MailPrefix("B")) && !ca.Contains("code=") && !cb.Contains("code="),
            "both inboxes waiting, neither letter is a callback");
        Expect(ca != cb && Text("MailAddress").Contains("b@example.invalid") && !Text("MailAddress").Contains("a@"), "only B letter visible");
        Expect(!Submit(Box(a), stale) && Ticket(a) == ca, "prior run rejected");
        Expect(!Submit(Box(a), cb) && !Submit(Box(b), ca), "cross delivery blocked both ways");
        window.RefreshAllUi();
        Expect(Text("MailWarning").Contains("空间 A") && !Text("MailWarning").Contains("code="), "B warning redacted");
        Click("FolderA");
        Expect(Text("MailAddress").Contains("a@example.invalid") && Text("MailWarning").Contains("空间 B"), "only A letter and warning");
        if (Environment.GetCommandLineArgs().Contains("--capture")) CapturePreview();
        Expect(!Submit(Box(a), ca + "&code=duplicate") && !Submit(Box(b), cb + "x"), "malformed and changed links blocked");
        int pid; string msg;
        Expect(!engine.DeliverOAuthCallback(a, cb, out pid, out msg) && pid == 0, "manual delivery cannot bypass mailbox");
        Expect(Snapshot(Profile(a)).Count == 0 && Snapshot(Profile(b)).Count == 0 && CallbackOrder().Length == 0 &&
            Ticket(a) == ca && Ticket(b) == cb, "both requests preserved and no writes");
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
        Expect(Text("MailAddress").Contains("a@example.invalid") && State(a) == "Waiting" && Ticket(a) == ca &&
            Snapshot(Profile(a)).Count == 0 && CallbackOrder().SequenceEqual(new[] { "B" }),
            "switch during B confirmation leaves A pending");
        VerifySession(b);
        var bFiles = Snapshot(Profile(b));
        Expect(bFiles.Count == 4, "B profile contains only its own account, settings and two sessions");
        string saved = File.ReadAllText(Session(b));
        Expect(!Submit(Box(b), cb) && File.ReadAllText(Session(b)) == saved, "used link cannot replace B");
        var box = Box(a);
        var tasks = Enumerable.Range(0, 8).Select(i => Task.Run(() => Submit(box, ca))).ToArray();
        Task.WaitAll(tasks);
        Expect(tasks.Count(t => t.Result) == 1, "exactly one winner among eight concurrent A submissions");
        Wait(a, "SignedIn");
        VerifySession(a);
        Expect(State(b) == "SignedIn" && Unchanged(Profile(b), bFiles), "B byte content unchanged across all four files");
        Expect(CallbackOrder().SequenceEqual(new[] { "B", "A" }), "callback order B then A exactly once");
        var aFiles = Snapshot(Profile(a));
        Expect(aFiles.Count == 4, "A profile contains only its own account, settings and two sessions");
        Click("StopA"); Click("LaunchA"); Wait(a, "SignedIn");
        VerifySession(a);
        Expect(!Submit(Box(a), ca) && File.ReadAllText(Session(b)) == saved, "reopened A reads only own identity and rejects old link");
        Click("StopB"); Click("LaunchB"); Wait(b, "SignedIn");
        VerifySession(b);
        Expect(!Submit(Box(b), cb) && State(a) == "SignedIn" && Unchanged(Profile(a), aFiles) && Unchanged(Profile(b), bFiles)
            && CallbackOrder().Length == 2, "reopened B and A preserve separate profiles without replay");
        string log = string.Join("\n", engine.GetAuditLog().Select(e => e.Message)) + engine.BuildSanitizedDiagnosticJson();
        string files = string.Join("\n", Directory.EnumerateFiles(Root, "*.json", SearchOption.AllDirectories).Select(File.ReadAllText));
        Expect(!System.Text.RegularExpressions.Regex.IsMatch(files + log, @"preview-[0-9a-fA-F]{48}"), "no synthetic bearer on disk or in log");
        Expect(new[] { "claude://preview/", "mail.example.invalid/", "?state=", "&code=", ca, cb }
            .All(v => !log.Contains(v) && !files.Contains(v)), "no links or codes in diagnostics, audit or profiles");
        Click("StopA"); Click("StopB");
    }

    // Independently challenge the child boundary, without the controller's first check.
    static PreviewLogin Exchange(Process p, string action, string ticket = null, string corrupt = null, int ttl = 30000,
        string space = "A") {
        var c = PreviewLogin.Identity(space);
        c.Action = action;
        if (action == "callback") c.Callback = ticket;
        else c.Link = ticket;
        c.Until = DateTime.UtcNow.AddMilliseconds(ttl).Ticks;
        if (corrupt == "email") c.Email = "b@example.invalid";
        if (corrupt == "account") c.Account = "preview-account-b";
        if (corrupt == "org") c.Org = "preview-org-b";
        var serializer = new JavaScriptSerializer();
        p.StandardInput.WriteLine(serializer.Serialize(c));
        p.StandardInput.Flush();
        var read = p.StandardOutput.ReadLineAsync();
        if (!read.Wait(6000) || read.Result == null) throw new Exception("Missing twin receipt");
        return serializer.Deserialize<PreviewLogin>(read.Result);
    }
    static Process Child(string space, string profile) {
        var psi = new ProcessStartInfo(Path.Combine(Bin, "ClaudeDesktopTwin.exe"),
            "--space=" + space + " --preview-mail=1 --user-data-dir=\"" + profile + "\"") {
            UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true
        };
        return Process.Start(psi);
    }

    static void StopChild(Process p) {
        p.StandardInput.Close();
        if (!p.WaitForExit(2500)) { p.Kill(); p.WaitForExit(2000); }
        Expect(p.HasExited && p.ExitCode == 0, "synthetic child exited normally");
    }

    static void TestChild() {
        string profile = Path.Combine(Root, "independent-negative-control");
        using (var p = Child("A", profile)) {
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
                    var approved = Exchange(p, "confirm", Exchange(p, "begin").Link);
                    Expect(approved.Action == "approved" && Exchange(p, "callback", approved.Callback, field).Action == "mismatch",
                        "child rejects wrong callback " + field);
                    Expect(Exchange(p, "callback", approved.Callback).Action == "rejected", "no callback replay after mismatch " + field);
                }
                var brief = Exchange(p, "begin", ttl: 350);
                var late = Exchange(p, "confirm", brief.Link);
                Thread.Sleep(420);
                Expect(late.Action == "approved" && Exchange(p, "callback", late.Callback).Action == "rejected",
                    "expired callback cannot create a session");
                Expect(!Directory.EnumerateFiles(profile, "*.json", SearchOption.AllDirectories).Any(), "no partial files after failed validation");
            } finally { StopChild(p); }
        }
    }

    // Stop between the two hops. Both actual children must still have empty
    // profiles. Rejection of the peer's callback must leave the original usable.
    static void TestParallelCallbacks() {
        string dirA = Path.Combine(Root, "wire-A"), dirB = Path.Combine(Root, "wire-B");
        using (var a = Child("A", dirA))
        using (var b = Child("B", dirB)) {
            try {
                var startA = Task.Run(() => Exchange(a, "begin"));
                var startB = Task.Run(() => Exchange(b, "begin", space: "B"));
                Task.WaitAll(startA, startB);
                var mailA = startA.Result;
                var mailB = startB.Result;
                Expect(mailA.Action == "waiting" && mailB.Action == "waiting" && mailA.State != mailB.State &&
                    mailA.Link != mailB.Link && mailA.Callback == null && mailB.Callback == null, "concurrent A and B requests");
                var approvedB = Exchange(b, "confirm", mailB.Link, space: "B");
                var approvedA = Exchange(a, "confirm", mailA.Link);
                string cbA = approvedA.Callback, cbB = approvedB.Callback;
                Expect(approvedA.Action == "approved" && approvedB.Action == "approved" && cbA != cbB &&
                    !approvedA.SignedIn && !approvedB.SignedIn && Snapshot(dirA).Count == 0 && Snapshot(dirB).Count == 0,
                    "two distinct callbacks issued, mail approval alone writes nothing");
                var check = typeof(OAuthCallbackRouter).GetMethod("MatchesPreviewRequest", BindingFlags.Static | BindingFlags.NonPublic);
                Func<string, string, bool> matches = (state, url) => (bool)check.Invoke(null, new object[] { state, url });
                Expect(matches(mailA.State, cbA) && matches(mailB.State, cbB) &&
                    !matches(mailA.State, cbB) && !matches(mailB.State, cbA) &&
                    !matches(mailA.State, cbA + "&code=duplicate") && !matches(mailB.State, cbB + "&state=duplicate"),
                    "controller rejects exchanged or ambiguous callbacks");
                int pid; string note;
                Expect(!engine.DeliverOAuthCallback(SpaceId.A, cbB, out pid, out note) && pid == 0 &&
                    !engine.DeliverOAuthCallback(SpaceId.B, cbA, out pid, out note) && pid == 0,
                    "manual callback entry cannot change the requested space");
                Expect(Exchange(a, "callback", cbB).Action == "rejected" &&
                    Exchange(b, "callback", cbA, space: "B").Action == "rejected" &&
                    Exchange(a, "callback", cbB.Replace(mailB.State, mailA.State)).Action == "rejected" &&
                    Snapshot(dirA).Count == 0 && Snapshot(dirB).Count == 0, "both children refuse foreign callbacks before any write");
                var doneB = Exchange(b, "callback", cbB, space: "B");
                var savedB = Snapshot(dirB);
                Expect(doneB.Action == "confirmed" && doneB.SignedIn && doneB.State == mailB.State &&
                    savedB.Count == 4 && Snapshot(dirA).Count == 0, "B callback writes only B");
                var doneA = Exchange(a, "callback", cbA);
                var savedA = Snapshot(dirA);
                Expect(doneA.Action == "confirmed" && doneA.SignedIn && doneA.State == mailA.State &&
                    savedA.Count == 4 && Unchanged(dirB, savedB), "A callback leaves B unchanged");
                Expect(Exchange(a, "callback", cbA).Action == "rejected" &&
                    Exchange(b, "callback", cbB, space: "B").Action == "rejected" &&
                    Unchanged(dirA, savedA) && Unchanged(dirB, savedB), "neither callback can write twice");
            } finally { try { StopChild(a); } finally { StopChild(b); } }
        }
    }

    // Run the controller's real pipe handler against two miscorrelated replies
    // followed by a slow success. All three have the correct synthetic identity.
    static int DelayFixture() {
        bool saved = false;
        int attempt = 0;
        string state = null, callback = null;
        string line;
        while ((line = Console.ReadLine()) != null) {
            var command = Json.Deserialize<PreviewLogin>(line);
            var reply = PreviewLogin.Identity("A");
            if (command.Action == "begin") {
                attempt++;
                state = Guid.NewGuid().ToString("N");
                string returnedState = attempt == 1 ? Guid.NewGuid().ToString("N") : state;
                callback = PreviewLogin.CallbackPrefix + returnedState + "&code=" + Guid.NewGuid().ToString("N");
                reply.Action = "waiting";
                reply.Until = command.Until;
                reply.Link = PreviewLogin.MailPrefix("A") + "attempt-" + attempt;
                reply.State = state;
            } else if (command.Action == "confirm") {
                reply.Action = "approved";
                reply.Callback = callback;
            } else if (command.Action == "callback") {
                if (saved || attempt == 1 || command.Callback != callback) return 2;
                if (attempt == 3) {
                    saved = true;
                    Thread.Sleep(5400);
                }
                reply.State = attempt == 2 ? Guid.NewGuid().ToString("N") : state;
                reply.Action = "confirmed";
            } else reply.Action = "status";
            reply.SignedIn = saved || reply.Action == "confirmed";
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
                var events = new List<string>();
                var box = Activator.CreateInstance(type, Hidden, null,
                    new object[] { p, SpaceId.A, new Action<string>(events.Add) }, null);
                Func<string> current = () => {
                    var view = Call(box, "View");
                    return view.GetType().GetField("State", Hidden).GetValue(view).ToString();
                };
                Func<bool> ready = () => ((Task<bool>)Call(box, "Check")).Result && ((Task<bool>)Call(box, "Begin")).Result;
                string prefix = PreviewLogin.MailPrefix("A") + "attempt-";
                Expect(ready() && !Submit(box, prefix + 1) && current() == "Unknown" &&
                    events.Contains("callback-rejected") && !events.Contains("callback-dispatched"),
                    "wrong callback state rejected before dispatch despite matching email");
                Expect(ready() && !Submit(box, prefix + 2) && current() == "Unknown" &&
                    events.Contains("receipt-rejected") && !events.Contains("SignedIn"),
                    "wrong receipt state cannot confirm even with matching account");
                Expect(ready(), "delay fixture ready");
                Expect(!Submit(box, prefix + 3), "confirmation timeout");
                Thread.Sleep(700);
                Expect(current() == "Unknown", "late receipt cannot silently confirm");
                Expect(((Task<bool>)Call(box, "Check")).Result && current() == "SignedIn", "explicit reconciliation");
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
                try { window.Show(); UiFlow(); TestParallelCallbacks(); TestChild(); TestTimeout(); }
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
