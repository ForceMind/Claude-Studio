using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Web.Script.Serialization;
using ClaudeStudio.ControlPlane;

class ProjectAclTests {
    sealed class Receipts : IAclReceipts {
        readonly Dictionary<string, string> values = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        readonly JavaScriptSerializer json = new JavaScriptSerializer();
        public bool DenySave;
        public IEnumerable<string> Roots() { return values.Keys.ToArray(); }
        public AclReceipt Read(string path) { return values.ContainsKey(path) ? json.Deserialize<AclReceipt>(values[path]) : null; }
        public void Save(AclReceipt receipt) {
            if (DenySave) throw new IOException("backup failed");
            values[receipt.Root] = json.Serialize(receipt);
        }
        public void Remove(string path) { values.Remove(path); }
    }

    sealed class Tree : IProjectAclTree {
        public readonly Dictionary<string, string> Data = new Dictionary<string, string> { { "root", "original/ordinary" }, { "file", "original/protected" } };
        public readonly List<string> Order = new List<string> { "root", "file" };
        public readonly HashSet<string> Deleted = new HashSet<string>();
        public readonly HashSet<int> Faults = new HashSet<int>();
        public string RootId { get; set; }
        public int Writes { get; private set; }
        public bool Unstable;
        public IReadOnlyList<string> Ids { get { return Order; } }
        public string PathFor(string id) { return id; }
        public string Read(string id) { return Data[id]; }
        public string RestoreNew(string id, string current, IDictionary<string, string> originalById) {
            return current == "new/inherited" ? originalById["root"] + "/inherited" : current;
        }
        public string ForFileType(string id, string acl) { return acl; }
        public bool IsDeleted(string id) { return Deleted.Contains(id); }
        public void VerifyTopology() { if (Unstable) throw new IOException("tree changed"); }
        public void Write(string id, string acl) {
            Data[id] = acl;
            if (Faults.Contains(++Writes)) throw new IOException("simulated partial write");
        }
        public void Dispose() { }
    }

    static void Check(bool good, string detail) { if (!good) throw new Exception(detail); }
    static void Fails(Action action) {
        try { action(); } catch (IOException) { return; }
        throw new Exception("expected IOException");
    }

    public static void Main(string[] args) {
        string path = args[0];
        var receipts = new Receipts { DenySave = true };
        var tree = new Tree { RootId = "root" };
        var acl = new ProjectAclRecovery(receipts, _ => tree);
        var leases = new ProjectLeaseManager();
        Action<ProjectMountRecord, ProjectMountRecord> apply = (_, next) => {
            if (next.WriterSpace == SpaceId.None) acl.Restore(next.CanonicalPath);
            else acl.Apply(next.CanonicalPath, next.WriterSpace.ToString());
        };
        string root = ProjectLeaseManager.CanonicalizeDirectoryPath(path);
        Check(!leases.RequestMount(SpaceId.A, path, ProjectAccessMode.ReadWrite, apply).Ok, "reported success without a backup");
        Check(tree.Writes == 0 && leases.ListProjects().Count == 0, "backup failure touched permissions or leases");
        receipts.DenySave = false;
        Check(leases.RequestMount(SpaceId.A, path, ProjectAccessMode.ReadWrite, apply).Ok, "initial mount failed");
        Check(tree.Data.Values.All(x => x == "A"), "initial mount not applied");
        int count = tree.Writes;
        tree.Faults.Add(count + 2);
        var handoff = leases.ControlledHandoffWriter(path, SpaceId.B, _ => true, apply);
        Check(!handoff.Ok && handoff.Code == "ACL_SYNC_FAILED" && handoff.Holder == SpaceId.A, "failed handoff reported success");
        Check(leases.ListProjects().Single().WriterSpace == SpaceId.A && tree.Data.Values.All(x => x == "A"), "handoff did not restore A");

        count = tree.Writes;
        tree.Faults.Add(count + 2);
        tree.Faults.Add(count + 3);
        Check(!leases.ControlledHandoffWriter(path, SpaceId.B, _ => true, apply).Ok && acl.NeedsRecovery, "partial rollback lost journal");
        tree.RootId = "replacement";
        count = tree.Writes;
        Fails(() => acl.RestoreAll());
        Check(count == tree.Writes && acl.HasPending, "replacement root was modified");
        tree.RootId = "root";
        tree.Data["file"] = "external ACL edit";
        Fails(() => acl.RestoreAll());
        Check(count == tree.Writes && acl.HasPending, "external ACL was overwritten");
        tree.Data["file"] = "B";
        tree.Order.Add("new");
        tree.Data.Add("new", "new/inherited");
        var reopened = new ProjectAclRecovery(receipts, _ => tree);
        reopened.RestoreAll();
        reopened.RestoreAll();
        Check(!reopened.HasPending && tree.Data["root"] == "original/ordinary" && tree.Data["file"] == "original/protected"
            && tree.Data["new"] == "original/ordinary/inherited", "restart failed to restore original and new file permissions");

        acl.Apply(root, "A");
        Fails(() => acl.Apply(Path.Combine(root, "nested"), "B"));
        tree.Data.Remove("file");
        tree.Order.Remove("file");
        Fails(() => acl.Restore(root));
        Check(acl.HasPending, "moved item lost recovery receipt");
        tree.Deleted.Add("file");
        acl.Restore(root);
        Check(!acl.HasPending, "verified deletion prevented recovery");
        acl.Apply(root, "A");
        Check(leases.RequestMount(SpaceId.A, path, ProjectAccessMode.Denied, apply).Ok && !acl.HasPending, "last unmount did not restore");

        tree.Unstable = true;
        Fails(() => acl.Apply(root, "A"));
        Check(acl.NeedsRecovery, "unstable tree lost the recovery record");
        tree.Unstable = false;
        acl.Restore(root);

        var parent = "D:P(A;OICI;FA;;;SY)";
        var child = new RawSecurityDescriptor("O:BAG:BAD:(A;ID;FA;;;BA)(A;;FR;;;WD)");
        var rebuilt = new RawSecurityDescriptor(WindowsProjectAclTree.RebuildInheritance(parent, child, false));
        Check(rebuilt.DiscretionaryAcl.Cast<KnownAce>().Any(a => a.SecurityIdentifier.Value == "S-1-5-18"), "Windows did not inherit the original parent ACE");
        Check(rebuilt.DiscretionaryAcl.Cast<KnownAce>().Any(a => a.SecurityIdentifier.Value == "S-1-1-0"), "explicit child ACE was lost");
        Check(!rebuilt.DiscretionaryAcl.Cast<KnownAce>().Any(a => a.SecurityIdentifier.Value == "S-1-5-32-544"), "old inherited child ACE survived");
        string liveFixture = Path.Combine(path, "read-only-ntfs-fixture");
        string originalFixture = Path.Combine(liveFixture, "original.txt");
        Directory.CreateDirectory(liveFixture);
        try {
            File.WriteAllText(originalFixture, "fixture data");
            string canonical = ProjectLeaseManager.CanonicalizeDirectoryPath(liveFixture);
            using (var actual = new WindowsProjectAclTree(canonical)) {
                Check(actual.Ids.Count == 2 && actual.Ids.All(x => new RawSecurityDescriptor(actual.Read(x)).DiscretionaryAcl != null),
                    "cannot read exclusive-identity handles for the synthetic NTFS tree");
                actual.VerifyTopology();
            }
        } finally {
            File.Delete(originalFixture);
            Directory.Delete(liveFixture);
        }
        Console.WriteLine("PASS backup-before-write, failed handoff, crash retry, replacement check, ACL conflict, inheritance, overlap, move/delete, last unmount and concurrent topology check, and NTFS handle readback.");
    }
}
