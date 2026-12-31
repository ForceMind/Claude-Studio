using System;
using System.Collections.Generic;
using System.Security.Principal;
using Microsoft.Win32;

namespace ClaudeStudio.ControlPlane {
    internal interface IPersistentAccountStore {
        string Record(int slot);
        void Record(int slot, string value);
        string Sid(string name);
        bool SidExists(string sid);
        string Create(string name, string password);
        void Remove(string name, string sid);
    }

    // This store uses the elevated application's HKLM branch. User-editable settings and
    // the per-user credential vault cannot authorize adoption or deletion of a local user.
    internal sealed class WindowsPersistentAccountStore : IPersistentAccountStore {
        readonly string keyPath = @"SOFTWARE\ClaudeStudioSandbox\PersistentAccounts\" + SpaceAccountProvisioner.CurrentUserSid();
        static string Slot(int slot) { return slot == 0 ? "A" : "B"; }

        public string Record(int slot) {
            using (var key = Registry.LocalMachine.OpenSubKey(keyPath)) {
                object value = key == null ? null : key.GetValue(Slot(slot), null, RegistryValueOptions.DoNotExpandEnvironmentNames);
                if (value != null && !(value is string)) throw new InvalidOperationException("空间归属记录损坏。");
                return (string)value;
            }
        }

        public void Record(int slot, string value) {
            using (var key = Registry.LocalMachine.CreateSubKey(keyPath)) {
                if (value == null) key.DeleteValue(Slot(slot), false);
                else key.SetValue(Slot(slot), value, RegistryValueKind.String);
                key.Flush();
            }
        }
        public string Sid(string name) {
            return SpaceAccountProvisioner.UserExists(name) ? SpaceAccountProvisioner.ResolveUserSid(name) : null;
        }
        public bool SidExists(string sid) {
            try { new SecurityIdentifier(sid).Translate(typeof(NTAccount)); return true; }
            catch (IdentityNotMappedException) { return false; }
        }
        public string Create(string name, string password) {
            return SpaceAccountProvisioner.CreateStandardSpaceAccount(name, password, "Claude Studio Persistent Space");
        }
        public void Remove(string name, string sid) {
            SpaceAccountProvisioner.DeleteStandardSpaceAccountAndProfile(name, sid);
        }
    }

    // A temporary session only has its original creation receipts. Never adopt or
    // retry by name, and never stop cleanup of the peer after one failed removal.
    internal static class TemporaryAccountCleanup {
        // .NET Framework's AggregateException.Message omits the individual messages.
        // Both startup and exit dialogs display just the top-level message.
        internal static Exception Report(string headline, List<Exception> failures) {
            var details = string.Join(Environment.NewLine, failures.ConvertAll(error => error.Message));
            return new InvalidOperationException(headline + Environment.NewLine + details, new AggregateException(failures));
        }

        internal static void RemoveAndVerify(IPersistentAccountStore store, string space, string name, string sid,
            Func<bool> profileGone, List<Exception> failures) {
            try {
                if (string.IsNullOrEmpty(sid) || store.Sid(name) != sid)
                    throw new InvalidOperationException("账户归属已变化，已停止删除。");
                store.Remove(name, sid);
                if (store.Sid(name) != null || store.SidExists(sid))
                    throw new InvalidOperationException("仍检测到账户记录。");
                if (!profileGone()) throw new InvalidOperationException("仍检测到用户资料。");
            } catch (Exception ex) {
                failures.Add(new InvalidOperationException("空间 " + space + " 临时账户或资料清理未确认。请核对原账户归属后再重试。" +
                    ex.Message, ex));
            }
        }
    }

    internal sealed class PersistentAccountPair {
        readonly IPersistentAccountStore store;
        readonly string[] names;

        internal PersistentAccountPair(IPersistentAccountStore store, string a, string b) {
            this.store = store;
            names = new[] { a, b };
            foreach (string name in names) {
                string error;
                if (!SpaceAccountProvisioner.ValidateSafeAccountName(name, out error) || name != name.Trim())
                    throw new InvalidOperationException(error ?? "空间账户名包含首尾空格。");
            }
            if (string.Equals(a, b, StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("两个空间需要不同账户。");
        }

        string[] Preflight(bool uninstall) {
            var sids = new string[2];
            for (int i = 0; i < names.Length; i++) {
                string name = names[i];
                string record = store.Record(i);
                string current = store.Sid(name);
                if (record == null) {
                    if (current != null) throw new InvalidOperationException("已有同名账户缺少产品创建记录，已保留：" + name);
                    continue;
                }
                string[] parts = record.Split('|');
                if (parts.Length != 2 || !string.Equals(name, parts[0], StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("空间与已登记账户不匹配，请核对原空间配置。");
                SecurityIdentifier sid;
                try { sid = new SecurityIdentifier(parts[1]); }
                catch (ArgumentException) { throw new InvalidOperationException("空间账户 SID 记录损坏。"); }
                if (!sid.IsAccountSid() || sid.Value != parts[1]) throw new InvalidOperationException("空间账户 SID 无效。");
                if (current != parts[1] && !(uninstall && current == null && !store.SidExists(parts[1])))
                    throw new InvalidOperationException("已登记账户的名称或 SID 已变化，已保留：" + name);
                sids[i] = parts[1];
            }
            if (sids[0] != null && sids[0] == sids[1]) throw new InvalidOperationException("两个空间登记了同一身份。");
            return sids;
        }

        internal void CheckVault(SpaceVaultPayload vault) {
            if (vault == null) return;
            if (vault.OwnershipVersion != 1 ||
                !string.Equals(vault.AccountA, names[0], StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(vault.AccountB, names[1], StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("旧版或不匹配的密钥库已保留，无法确认空间归属。");
        }

        internal string[] Start(Func<string[]> passwordsAfterPreflight) {
            var sids = Preflight(false);
            var passwords = passwordsAfterPreflight();
            for (int i = 0; i < names.Length; i++) {
                if (sids[i] != null) continue;
                string created = store.Create(names[i], passwords[i]);
                string receipt = names[i] + "|" + created;
                try { store.Record(i, receipt); }
                catch {
                    // A failed flush may already have committed. Preserve that receipt for retry.
                    if (store.Record(i) == null && store.Sid(names[i]) == created)
                        store.Remove(names[i], created);
                    throw;
                }
                sids[i] = created;
            }
            return sids;
        }

        internal void Uninstall() {
            var sids = Preflight(true);
            for (int i = 0; i < names.Length; i++) {
                if (sids[i] == null) continue;
                string current = store.Sid(names[i]);
                if (current == sids[i]) store.Remove(names[i], sids[i]);
                else if (current != null || store.SidExists(sids[i])) throw new InvalidOperationException("卸载时账户身份改变。");
                store.Record(i, null);
            }
        }
    }
}
