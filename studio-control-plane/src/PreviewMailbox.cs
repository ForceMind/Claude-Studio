using System;
using System.Diagnostics;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using ClaudeStudio.Preview;

namespace ClaudeStudio.ControlPlane {
    internal enum MailState { Checking, Empty, Sending, Waiting, Processing, SignedIn, Cancelled, Expired, Failed, Unknown, Stopped }

    internal sealed class MailView {
        internal MailState State;
        internal string Notice;
        internal string Link; // in-memory confirmation binding, never rendered or logged
        internal bool Offline;
    }

    // Each object belongs to exactly one child process. It is never reused across launches.
    internal sealed class PreviewMailbox {
        readonly object gate = new object();
        readonly Process process;
        readonly PreviewLogin identity;
        readonly Action<string> audit;
        readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 4096 };
        Task<PreviewLogin> exchange;
        MailState state = MailState.Unknown;
        long expires;
        string link;
        string notice;
        bool stopped;
        bool offline;
        bool busy;

        internal PreviewMailbox(Process process, SpaceId id, Action<string> audit) {
            this.process = process;
            this.audit = audit;
            identity = PreviewLogin.Identity(id.ToString());
        }

        internal void Stop() {
            lock (gate) {
                stopped = true;
                link = null;
                notice = null;
                state = MailState.Stopped;
            }
        }

        internal void SetOffline(bool value) {
            lock (gate) {
                if (stopped || value == offline) return;
                offline = value;
                link = null;
                state = MailState.Unknown;
                notice = offline ? "连接已中断。恢复后请核对当前空间的登录状态。" : "连接已恢复。请先核对登录状态。";
            }
        }

        void Update() {
            if (!stopped && process.HasExited) Stop();
            if (state == MailState.Waiting && DateTime.UtcNow.Ticks >= expires) {
                state = MailState.Expired;
                link = null;
                notice = "邮件已过期，请重新发起登录。";
                audit("expired");
            }
        }

        internal MailView View() {
            lock (gate) {
                Update();
                return new MailView { State = state, Link = link, Notice = notice, Offline = offline };
            }
        }

        internal Task<bool> Check() { return Send("status", null); }
        internal Task<bool> Begin() { return Send("begin", null); }
        internal Task<bool> Cancel(string ticket) { return Send("cancel", ticket); }
        internal Task<bool> Confirm(string ticket) { return Send("confirm", ticket); }

        // Never switch on the currently selected tab after an await. Compare the whole
        // issued URI (including the run, request, state and code) before any exchange.
        async Task<bool> Send(string action, string ticket) {
            Task<PreviewLogin> operation;
            lock (gate) {
                Update();
                if (stopped || busy || offline || (exchange != null && !exchange.IsCompleted)) return false;
                if (action == "begin") {
                    if (state != MailState.Empty && state != MailState.Cancelled && state != MailState.Expired && state != MailState.Failed)
                        return false;
                    state = MailState.Sending;
                } else if (action == "status") {
                    state = MailState.Checking;
                } else {
                    if (state != MailState.Waiting || link == null || link != ticket) {
                        string peer = identity.Space == "A" ? "B" : "A";
                        notice = ticket != null && ticket.StartsWith("claude://preview/" + peer + "/", StringComparison.Ordinal)
                            ? "已拦截来自空间 " + peer + " 的链接。当前请求未变。"
                            : "该链接已失效或不属于本次请求。";
                        audit("rejected");
                        return false;
                    }
                    state = MailState.Processing;
                }
                busy = true;
                notice = null;
                var command = PreviewLogin.Identity(identity.Space);
                command.Action = action;
                command.Link = ticket;
                command.Until = DateTime.UtcNow.Add(PreviewLogin.Lifetime).Ticks;
                exchange = operation = Task.Run(() => {
                    try {
                        process.StandardInput.WriteLine(json.Serialize(command));
                        process.StandardInput.Flush();
                        string text = process.StandardOutput.ReadLine();
                        return text == null ? null : json.Deserialize<PreviewLogin>(text);
                    } catch (Exception) { return null; }
                });
            }

            Task completed = await Task.WhenAny(operation, Task.Delay(5000)).ConfigureAwait(false);
            lock (gate) {
                busy = false;
                Update();
                if (stopped || offline || state == MailState.Unknown) return false;
                var reply = completed == operation ? operation.Result : null;
                link = null;
                if (reply == null || reply.Space != identity.Space ||
                    !identity.Matches(reply.Email, reply.Account, reply.Org)) {
                    state = MailState.Unknown;
                    notice = "尚未核实结果。请先查看当前空间的状态，勿重复提交。";
                } else if (reply.Action == "mismatch") {
                    state = MailState.Failed;
                    notice = "账户或邮箱与本空间不符，已拒绝写入。";
                } else if (reply.Action == "expired") {
                    state = MailState.Expired;
                    notice = "邮件已过期，请重新发起登录。";
                } else if (reply.Action == "confirmed" && action == "confirm" && reply.SignedIn) {
                    state = MailState.SignedIn;
                } else if (reply.Action == "cancelled" && action == "cancel") {
                    state = MailState.Cancelled;
                } else if ((reply.Action == "waiting" && action == "begin") || (reply.Action == "status" && action == "status")) {
                    if (reply.SignedIn) state = MailState.SignedIn;
                    else if (reply.Link == null && action == "status") state = MailState.Empty;
                    else if (reply.Link != null && reply.Link.StartsWith("claude://preview/" + identity.Space + "/", StringComparison.Ordinal)) {
                        expires = reply.Until;
                        link = reply.Link;
                        state = MailState.Waiting;
                        Update();
                    } else state = MailState.Unknown;
                } else {
                    state = MailState.Unknown;
                    notice = "请求未完成，请核对当前空间的状态。";
                }
                audit(state.ToString());
                return state == MailState.Empty || state == MailState.Waiting || state == MailState.SignedIn || state == MailState.Cancelled;
            }
        }
    }
}
