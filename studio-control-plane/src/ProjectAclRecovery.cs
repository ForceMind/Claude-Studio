using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;

namespace ClaudeStudio.ControlPlane {
    internal sealed class AclEntry {
        public string Id { get; set; }
        public string Path { get; set; }
        public string Original { get; set; }
        public string Before { get; set; }
        public string After { get; set; }
    }

    internal sealed class AclReceipt {
        public string Root { get; set; }
        public string RootId { get; set; }
        public List<AclEntry> Entries { get; set; }
        public bool NeedsRecovery { get; set; }
    }

    internal interface IProjectAclTree : IDisposable {
        string RootId { get; }
        IReadOnlyList<string> Ids { get; }
        string PathFor(string id);
        string Read(string id);
        string RestoreNew(string id, string current, IDictionary<string, string> originalById);
        string ForFileType(string id, string directoryAcl);
        bool IsDeleted(string id);
        void VerifyTopology();
        void Write(string id, string acl);
    }

    internal interface IAclReceipts {
        IEnumerable<string> Roots();
        AclReceipt Read(string root);
        void Save(AclReceipt receipt);
        void Remove(string root);
    }

    internal sealed class RegistryAclReceipts : IAclReceipts {
        readonly string path = @"SOFTWARE\ClaudeStudioSandbox\ProjectAcl\" + SpaceAccountProvisioner.CurrentUserSid();
        readonly JavaScriptSerializer serializer = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };

        static string Name(string root) {
            using (var hash = SHA256.Create()) return Convert.ToBase64String(hash.ComputeHash(Encoding.UTF8.GetBytes(root.TrimEnd('\\').ToUpperInvariant())));
        }

        public IEnumerable<string> Roots() {
            using (var key = Registry.LocalMachine.OpenSubKey(path)) {
                if (key == null) return new string[0];
                return key.GetValueNames().Select(name => Decode(key.GetValue(name), name).Root).ToArray();
            }
        }

        AclReceipt Decode(object stored, string name) {
            var data = stored as byte[];
            if (data == null) throw new IOException("Invalid project ACL recovery record.");
            var receipt = serializer.Deserialize<AclReceipt>(Encoding.UTF8.GetString(data));
            if (receipt == null || string.IsNullOrEmpty(receipt.Root) || Name(receipt.Root) != name ||
                string.IsNullOrEmpty(receipt.RootId) || receipt.Entries == null)
                throw new IOException("Invalid project ACL recovery record.");
            return receipt;
        }

        public AclReceipt Read(string root) {
            using (var key = Registry.LocalMachine.OpenSubKey(path)) {
                string name = Name(root);
                object stored = key == null ? null : key.GetValue(name);
                return stored == null ? null : Decode(stored, name);
            }
        }

        public void Save(AclReceipt receipt) {
            var data = Encoding.UTF8.GetBytes(serializer.Serialize(receipt));
            using (var key = Registry.LocalMachine.CreateSubKey(path)) {
                string name = Name(receipt.Root);
                key.SetValue(name, data, RegistryValueKind.Binary);
                key.Flush();
                if (!data.SequenceEqual((byte[])key.GetValue(name))) throw new IOException("Project ACL backup verification failed.");
            }
        }

        public void Remove(string root) {
            using (var key = Registry.LocalMachine.OpenSubKey(path, true)) {
                if (key == null) return;
                key.DeleteValue(Name(root), false);
                key.Flush();
            }
        }

        internal static EventWaitHandle Claim() {
            bool created;
            var handle = new EventWaitHandle(false, EventResetMode.ManualReset, @"Global\ClaudeStudioSandbox-ProjectAcl", out created);
            if (created) return handle;
            handle.Dispose();
            throw new InvalidOperationException("已有控制台正在管理项目权限，请先关闭该控制台。");
        }
    }

    internal sealed class ProjectAclRecovery {
        readonly IAclReceipts receipts;
        readonly Func<string, IProjectAclTree> openTree;

        internal ProjectAclRecovery(IAclReceipts receipts, Func<string, IProjectAclTree> openTree) {
            this.receipts = receipts;
            this.openTree = openTree;
        }

        internal bool HasPending { get { return receipts.Roots().Any(); } }
        internal bool NeedsRecovery {
            get {
                foreach (string root in receipts.Roots()) {
                    var receipt = receipts.Read(root);
                    if (receipt != null && receipt.NeedsRecovery) return true;
                }
                return false;
            }
        }

        internal void Apply(string root, string access) {
            ValidateRootSyntax(root);
            foreach (string active in receipts.Roots()) {
                if (Overlap(root, active) || Overlap(active, root))
                    throw new IOException("项目目录与已有挂载重叠，请先卸载已有项目。");
            }
            Change(root, access);
        }

        static void ValidateRootSyntax(string root) {
            if (string.IsNullOrWhiteSpace(root) || root.StartsWith(@"\\", StringComparison.Ordinal) ||
                root.IndexOf('/') >= 0 || root.IndexOf(@"\\", StringComparison.Ordinal) >= 0)
                throw new IOException("项目根目录路径格式不受支持：" + root);
            string trimmed = root.TrimEnd('\\');
            if (trimmed.Length <= 2 || !char.IsLetter(trimmed[0]) || trimmed[1] != ':' || (trimmed.Length > 2 && trimmed[2] != '\\'))
                throw new IOException("项目根目录必须是本地子目录：" + root);
            foreach (string seg in trimmed.Substring(3).Split('\\')) {
                if (seg.Length == 0 || seg == "." || seg == ".." ||
                    seg.EndsWith(" ", StringComparison.Ordinal) || seg.EndsWith(".", StringComparison.Ordinal) ||
                    seg.IndexOf(':') >= 0)
                    throw new IOException("项目根目录包含非法路径段：" + root);
            }
        }

        static bool Overlap(string parent, string child) {
            string p = parent.TrimEnd('\\');
            string c = child.TrimEnd('\\');
            return c.StartsWith(p + "\\", StringComparison.OrdinalIgnoreCase);
        }

        internal void Restore(string root) { Change(root, null); }

        internal void RestoreAll() {
            var failures = new List<Exception>();
            foreach (string root in receipts.Roots()) {
                try { Restore(root); }
                catch (Exception ex) { failures.Add(ex); }
            }
            if (failures.Count != 0)
                throw new IOException("部分项目权限待恢复： " + string.Join("；", failures.Select(e => e.Message)), new AggregateException(failures));
        }

        void Change(string root, string access) {
            bool restoring = access == null;
            var previous = receipts.Read(root);
            if (restoring && previous == null) return;
            if (!restoring && previous != null && previous.NeedsRecovery)
                throw new IOException("项目存在尚未恢复的权限变更：" + root);
            using (var tree = openTree(root)) {
                if (previous != null && previous.RootId != tree.RootId)
                    throw new IOException("项目目录身份已改变，恢复记录已保留：" + root);
                var known = previous == null ? new Dictionary<string, AclEntry>() : previous.Entries.ToDictionary(e => e.Id);
                var present = new HashSet<string>(tree.Ids);
                foreach (var item in known.Values) {
                    if (!present.Contains(item.Id) && !tree.IsDeleted(item.Id))
                        throw new IOException("项目中的原文件已移出目录，恢复记录已保留：" + item.Path);
                }
                var original = new Dictionary<string, string>();
                var next = new AclReceipt { Root = root, RootId = tree.RootId, Entries = new List<AclEntry>(), NeedsRecovery = true };
                foreach (string id in tree.Ids) {
                    string current = tree.Read(id);
                    AclEntry saved;
                    if (known.TryGetValue(id, out saved) && current != saved.After) {
                        bool knownInterruptedState = previous.NeedsRecovery && (current == saved.Before || current == saved.Original);
                        if (!knownInterruptedState)
                            throw new IOException("项目权限已被其他操作更改，恢复记录已保留：" + tree.PathFor(id));
                    }
                    string baseline = saved == null ? tree.RestoreNew(id, current, original) : saved.Original;
                    original.Add(id, baseline);
                    next.Entries.Add(new AclEntry {
                        Id = id, Path = tree.PathFor(id), Original = baseline,
                        Before = current, After = restoring ? baseline : tree.ForFileType(id, access)
                    });
                }

                // Persist both endpoints before the first write. A crash can leave any prefix applied.
                receipts.Save(next);
                var attempted = new List<AclEntry>();
                try {
                    foreach (var item in next.Entries) {
                        if (tree.Read(item.Id) != item.Before) throw new IOException("项目权限在操作中改变：" + item.Path);
                        if (item.Before == item.After) continue;
                        attempted.Add(item);
                        tree.Write(item.Id, item.After);
                        if (tree.Read(item.Id) != item.After) throw new IOException("项目权限写入后校验失败：" + item.Path);
                    }
                    tree.VerifyTopology();
                    foreach (var item in next.Entries) {
                        if (tree.Read(item.Id) != item.After) throw new IOException("项目权限在提交前改变：" + item.Path);
                    }
                    if (restoring) receipts.Remove(root);
                    else { next.NeedsRecovery = false; receipts.Save(next); }
                } catch (Exception failure) {
                    try {
                        foreach (var item in attempted) {
                            string current = tree.Read(item.Id);
                            if (current == item.Before) continue;
                            if (current != item.After) throw new IOException("权限读数异常：" + item.Path);
                            tree.Write(item.Id, item.Before);
                            if (tree.Read(item.Id) != item.Before) throw new IOException("权限回退读回失败：" + item.Path);
                        }
                        tree.VerifyTopology();
                        foreach (var item in next.Entries) {
                            if (tree.Read(item.Id) != item.Before) throw new IOException("项目权限回退后状态不一致：" + item.Path);
                        }
                        if (previous == null) receipts.Remove(root);
                        else receipts.Save(previous);
                    } catch (Exception recovery) {
                        throw new IOException("项目权限待恢复，已保留检查点：" + root, new AggregateException(failure, recovery));
                    }
                    throw;
                }
            }
        }
    }
}