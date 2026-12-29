using System;
using System.IO;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using ClaudeStudio.Preview;

namespace ClaudeStudio.Twin {
    public static partial class ClaudeDesktopTwinProgram {
        // One instance per interactive preview process. Serialize requests on the form's
        // thread, including the final check and the same SaveSession used by the twin.
        sealed class DesktopMailbox {
            readonly string run = TwinUtil.NewRandomHex(16);
            readonly DesktopOptions options;
            readonly PreviewLogin expected;
            string pending;
            long deadline;

            internal DesktopMailbox(DesktopOptions options) {
                this.options = options;
                expected = PreviewLogin.Identity(options.Space);
            }

            internal PreviewLogin Handle(PreviewLogin command, DesktopSessionState session, Action<DesktopSessionState> apply) {
                var reply = PreviewLogin.Identity(options.Space);
                reply.Action = "rejected";
                reply.SignedIn = !string.IsNullOrEmpty(session.AccessToken) &&
                    expected.Matches(session.Email, session.AccountUuid, session.OrgUuid);
                if (command == null || command.Space != expected.Space) return reply;
                long now = DateTime.UtcNow.Ticks;
                if (pending != null && now >= deadline) pending = null;
                if (command.Action == "status") {
                    reply.Action = "status";
                } else if (command.Action == "begin") {
                    if (pending != null || reply.SignedIn) return reply;
                    deadline = Math.Min(command.Until, now + PreviewLogin.Lifetime.Ticks);
                    if (deadline <= now) { reply.Action = "expired"; return reply; }
                    pending = "claude://preview/" + expected.Space + "/" + run + "/" + TwinUtil.NewRandomHex(16)
                        + "?state=" + TwinUtil.NewRandomHex(16) + "&code=" + TwinUtil.NewRandomHex(16);
                    reply.Action = "waiting";
                } else {
                    if (pending == null || command.Link != pending) return reply;
                    if (command.Action == "cancel") {
                        pending = null;
                        reply.Action = "cancelled";
                    } else if (command.Action == "confirm") {
                        pending = null;
                        if (!expected.Matches(command.Email, command.Account, command.Org)) {
                            reply.Action = "mismatch";
                            return reply;
                        }
                        var candidate = new DesktopSessionState {
                            Email = expected.Email, AccountUuid = expected.Account, OrgUuid = expected.Org,
                            AccessToken = "preview-" + TwinUtil.NewRandomHex(24)
                        };
                        SaveSession(options.UserDataDir, candidate, options);
                        apply(candidate);
                        reply.SignedIn = true;
                        reply.Action = "confirmed";
                    }
                }
                reply.Link = pending;
                reply.Until = deadline;
                return reply;
            }
        }

        static void StartMailbox(Form form, DesktopOptions options, Func<DesktopSessionState> current,
            Action<DesktopSessionState> apply) {
            var mailbox = new DesktopMailbox(options);
            var reader = new Thread(() => {
                var json = new JavaScriptSerializer { MaxJsonLength = 4096 };
                try {
                    string line;
                    while ((line = Console.ReadLine()) != null) {
                        var cmd = json.Deserialize<PreviewLogin>(line);
                        var reply = (PreviewLogin)form.Invoke(new Func<PreviewLogin>(() => {
                            try { return mailbox.Handle(cmd, current(), apply); }
                            catch (Exception) { return new PreviewLogin { Action = "failed", Space = options.Space }; }
                        }));
                        Console.WriteLine(json.Serialize(reply));
                        Console.Out.Flush();
                    }
                } catch (IOException) { }
                catch (InvalidOperationException) { }
                catch (ArgumentException) { }
                finally {
                    // The parent owns this preview. An orphan cannot accept a late callback.
                    try { form.BeginInvoke(new Action(form.Close)); } catch (InvalidOperationException) { }
                }
            });
            reader.IsBackground = true;
            reader.Start();
        }
    }
}
