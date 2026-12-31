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
            string pending, pendingState, pendingCallback;
            long deadline;

            void ClearRequest() {
                pending = pendingState = pendingCallback = null;
                deadline = 0;
            }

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
                if (pendingState != null && now >= deadline) ClearRequest();
                if (command.Action == "status") {
                    // A status check follows a lost or interrupted exchange. Never
                    // return an unconsumed callback to the inbox or replay it.
                    if (pendingCallback != null) ClearRequest();
                    reply.Action = "status";
                } else if (command.Action == "begin") {
                    if (pendingState != null || reply.SignedIn) return reply;
                    deadline = Math.Min(command.Until, now + PreviewLogin.Lifetime.Ticks);
                    if (deadline <= now) { reply.Action = "expired"; return reply; }
                    pendingState = TwinUtil.NewRandomHex(16);
                    pending = PreviewLogin.MailPrefix(expected.Space) + run + "/" + TwinUtil.NewRandomHex(16);
                    reply.Action = "waiting";
                } else if (command.Action == "callback") {
                    if (pendingCallback == null || command.Callback != pendingCallback || command.Link != null) return reply;
                    reply.State = pendingState;
                    ClearRequest(); // Consume before any side effect, including a failed save.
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
                    return reply;
                } else {
                    if (pending == null || command.Link != pending) return reply;
                    if (command.Action == "cancel") {
                        ClearRequest();
                        reply.Action = "cancelled";
                    } else if (command.Action == "confirm") {
                        pending = null;
                        if (!expected.Matches(command.Email, command.Account, command.Org)) {
                            ClearRequest();
                            reply.Action = "mismatch";
                            return reply;
                        }
                        // Confirming a letter issues a single-use callback. It cannot create a session.
                        pendingCallback = PreviewLogin.CallbackPrefix + pendingState + "&code=" + TwinUtil.NewRandomHex(16);
                        reply.Callback = pendingCallback;
                        reply.Action = "approved";
                        return reply;
                    } else return reply;
                }
                reply.Link = pending;
                reply.State = pendingState;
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
