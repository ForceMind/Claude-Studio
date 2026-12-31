using System;
using System.Collections.Generic;
using ClaudeStudio.ControlPlane;

class AccountOwnershipTests {
    const string A = "SynthSpaceA", B = "SynthSpaceB";
    const string first = "S-1-5-21-1-2-3-1101", second = "S-1-5-21-1-2-3-1102";
    sealed class Fake : IPersistentAccountStore {
        public readonly Dictionary<string, string> Local = new Dictionary<string, string>();
        public readonly string[] Records = new string[2];
        public readonly List<string> Writes = new List<string>();
        public bool FailRemoveB, FailRecordB, IgnoreRemove;
        public string Record(int slot) { return Records[slot]; }
        public string Sid(string name) { string sid; return Local.TryGetValue(name, out sid) ? sid : null; }
        public bool SidExists(string sid) { return Local.ContainsValue(sid); }
        public string Create(string name, string password) {
            Writes.Add("create " + name);
            string sid = name == A ? first : second;
            Local.Add(name, sid);
            return sid;
        }
        public void Record(int slot, string value) {
            if (slot == 1 && value != null && FailRecordB) throw new InvalidOperationException("simulated write failure");
            Writes.Add("record"); Records[slot] = value;
        }
        public void Remove(string name, string sid) {
            if (FailRemoveB && name == B) throw new InvalidOperationException("simulated failure");
            if (Sid(name) != sid) throw new Exception("unowned remove");
            Writes.Add("remove " + name);
            if (!IgnoreRemove) Local.Remove(name);
        }
    }
    static void Check(bool yes, string text) { if (!yes) throw new Exception(text); }
    static void Refuses(Action action) {
        try { action(); } catch (InvalidOperationException) { return; }
        throw new Exception("expected refusal");
    }
    static string[] Start(Fake f) {
        return new PersistentAccountPair(f, A, B).Start(() => { f.Writes.Add("credentials"); return new[] { "synthA", "synthB" }; });
    }
    static void Remove(Fake f) { new PersistentAccountPair(f,A,B).Uninstall(); }
    static void ZeroMutations(Fake f) {
        f.Writes.Clear();
        Refuses(() => Start(f)); Refuses(() => Remove(f));
        Check(f.Writes.Count == 0, "preflight allowed a mutation");
    }
    public static void Main() {
        var collision = new Fake(); collision.Local[B] = second;
        ZeroMutations(collision); Check(collision.Local.Count == 1 && collision.Local[B] == second, "foreign B changed");
        var pair = new PersistentAccountPair(collision, A, B);
        Refuses(() => pair.CheckVault(new SpaceVaultPayload { AccountA = A, AccountB = B }));
        Refuses(() => pair.CheckVault(new SpaceVaultPayload { AccountA = B, AccountB = A, OwnershipVersion = 1 }));
        pair.CheckVault(new SpaceVaultPayload { AccountA = A, AccountB = B, OwnershipVersion = 1 });
        var partial = new Fake { FailRecordB = true };
        Refuses(() => Start(partial));
        Check(partial.Local.Count == 1 && partial.Local.ContainsKey(A) && partial.Records[0] != null && partial.Records[1] == null, "failed creation cleanup");
        partial.FailRecordB = false; Start(partial); Remove(partial);
        var f = new Fake(); Start(f);
        Check(f.Local.Count == 2 && f.Records[0] != null && f.Records[1] != null, "creation evidence missing");
        f.Writes.Clear(); Start(f);
        Check(f.Writes.Count == 1 && f.Writes[0] == "credentials", "existing account modified");
        f.Local[B] = first; ZeroMutations(f); f.Local[B] = second;
        f.Local.Remove(B); f.Local["Renamed"] = second; ZeroMutations(f);
        f.Local.Remove("Renamed"); f.Local[B] = second;
        string record = f.Records[0]; f.Records[0] = "unreadable"; ZeroMutations(f); f.Records[0] = record;
        f.FailRemoveB = true; Refuses(() => Remove(f));
        Check(!f.Local.ContainsKey(A) && f.Records[0] == null && f.Records[1] != null, "partial uninstall evidence lost");
        f.FailRemoveB = false; Remove(f); Remove(f);
        Check(f.Local.Count == 0 && f.Records[1] == null, "retry failed");
        var errors = new List<Exception>();
        var lab = new Fake { FailRemoveB = true };
        lab.Local[A] = first; lab.Local[B] = second;
        TemporaryAccountCleanup.RemoveAndVerify(lab, "B", B, second, () => true, errors);
        TemporaryAccountCleanup.RemoveAndVerify(lab, "A", A, first, () => true, errors);
        Check(errors.Count == 1 && errors[0].Message.Contains(" B ") && errors[0].InnerException.Message == "simulated failure"
            && lab.Sid(A) == null && lab.Sid(B) == second, "error hidden or peer cleanup skipped");
        lab.FailRemoveB = false;
        TemporaryAccountCleanup.RemoveAndVerify(lab, "B", B, first, () => true, errors);
        Check(errors.Count == 2 && lab.Sid(B) == second && lab.Writes.Count == 1, "reused name not protected");
        lab.IgnoreRemove = true;
        TemporaryAccountCleanup.RemoveAndVerify(lab, "B", B, second, () => true, errors);
        Check(errors.Count == 3 && lab.Sid(B) == second, "no readback after apparent success");
        lab.IgnoreRemove = false;
        TemporaryAccountCleanup.RemoveAndVerify(lab, "B", B, second, () => false, errors);
        Check(errors.Count == 4 && lab.Sid(B) == null, "profile left behind without warning");
        lab.Local[B] = second;
        TemporaryAccountCleanup.RemoveAndVerify(lab, "B", B, second, () => { throw new UnauthorizedAccessException(); }, errors);
        Check(errors.Count == 5 && errors[4].InnerException is UnauthorizedAccessException, "profile check failed silently");
        var failure = TemporaryAccountCleanup.Report("Cleanup", errors);
        Check(failure.Message.Contains(" B ") && failure.Message.Contains("simulated failure") &&
            ((AggregateException)failure.InnerException).InnerExceptions.Count == errors.Count,
            "top-level dialog lost the affected space or suppressed the cause");
        Console.WriteLine("PASS temporary cleanup, peer continuity, changed identity, user and profile readback, verification error");
        Console.WriteLine("PASS collision, pair preflight, create, reuse, replaced SID, renamed SID, malformed record, legacy vault, swapped vault, failed receipt, partial uninstall and idempotent retry");
    }
}
