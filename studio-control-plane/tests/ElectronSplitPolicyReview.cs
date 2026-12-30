// Only in the standalone review. The production policy and startup sequence
// compile verbatim. ProjectLeaseManager uses ordinary System.IO in another assembly.
#if ELECTRON_SPLIT_REVIEW
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Principal;
using System.Web.Script.Serialization;
using ClaudeStudio.ControlPlane;

namespace ClaudeStudio.ControlPlane {
    internal static class Directory {
        public static string[] GetDirectories(string path) { return SplitPolicyReview.Metadata.Children(path); }
    }
    internal static class File {
        public static FileAttributes GetAttributes(string path) { return SplitPolicyReview.Metadata.Attributes(path); }
        public static void WriteAllBytes(string path, byte[] bytes) { StartupCalls.Current.Write(path, bytes); }
    }
    internal static class PsecFlatBufferBuilder {
        internal static byte[] BuildLoopbackOnlyPsecV1Full(string[] rw, string[] ro, string[] enumerate, bool disallowWin32k, string[] deny) {
            return StartupCalls.Current.Serialize();
        }
    }

    // A new record for each synchronous A/B case. Never persist a policy or start a guard.
    internal sealed class StartupCalls {
        internal static StartupCalls Current;
        readonly string policyPath;
        readonly byte[] marker = new byte[] { 1 };
        public int serializations { get; private set; }
        public int policyWrites { get; private set; }
        public int processStarts { get; private set; }

        internal StartupCalls(string path) { policyPath = path; }
        internal bool None { get { return serializations == 0 && policyWrites == 0 && processStarts == 0; } }
        internal bool Complete { get { return serializations == 1 && policyWrites == 1 && processStarts == 1; } }

        internal byte[] Serialize() {
            serializations++;
            return marker;
        }
        internal void Write(string path, byte[] bytes) {
            policyWrites++;
            if (serializations != 1 || path != policyPath || !object.ReferenceEquals(bytes, marker))
                throw new InvalidOperationException("Expected the freshly serialized policy for this space");
        }
        internal void StartLayer1() {
            processStarts++;
            if (!Complete) throw new InvalidOperationException("Expected a single policy write before startup");
        }
    }
}

namespace SplitPolicyReview {
    internal static class Metadata {
        static readonly Dictionary<string, string> outerChain = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        static string root, operation, target, fault;
        public static int Hits { get; private set; }
        public static bool UnexpectedCall { get; private set; }
        public static Exception Injected { get; private set; }

        public static void ConfigureRoot(string fixture) {
            root = fixture;
            for (string child = root, parent; (parent = Path.GetDirectoryName(child)) != null; child = parent)
                outerChain.Add(parent, child);
        }

        public static void Begin(string op, string path, string kind) {
            operation = op;
            target = path;
            fault = kind;
            Injected = null;
            Hits = 0;
            UnexpectedCall = false;
        }

        static void CheckFault(string op, string path) {
            if (op != operation || !string.Equals(path, target, StringComparison.OrdinalIgnoreCase)) return;
            Hits++;
            if (fault == "access-denied") {
                Injected = new UnauthorizedAccessException("Synthetic metadata access denial");
                throw Injected;
            }
            // Obtain an actual .NET missing-path exception from the scratch tree.
            string absent = Path.Combine(root, "absent-for-review", "entry");
            try {
                if (op == "enumerate") System.IO.Directory.GetDirectories(absent);
                else System.IO.File.GetAttributes(absent);
            } catch (IOException ex) {
                Injected = ex;
                throw;
            }
            UnexpectedCall = true;
            throw new InvalidOperationException("The missing-path control unexpectedly succeeded");
        }

        static void RequireFixturePath(string path) {
            if (string.Equals(path, root, StringComparison.OrdinalIgnoreCase) ||
                path.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase)) return;
            UnexpectedCall = true;
            throw new InvalidOperationException("Unexpected metadata request outside the fixture");
        }

        public static string[] Children(string path) {
            // Ancestors above the fixture are simulated, so the review never
            // enumerates a host drive, user profile or unrelated workspace.
            string child;
            if (outerChain.TryGetValue(path, out child)) return new[] { child };
            RequireFixturePath(path);
            CheckFault("enumerate", path);
            return System.IO.Directory.GetDirectories(path);
        }

        public static FileAttributes Attributes(string path) {
            RequireFixturePath(path);
            CheckFault("attributes", path);
            return System.IO.File.GetAttributes(path);
        }
    }

    internal sealed class Review {
        readonly string root, spaces, runtime, shared, own, peer, outsideGroup, unselected;
        readonly string drive, otherDrive, actor;
        readonly string[] rw, ro;
        readonly List<object> rows;
        readonly StringComparer cmp = StringComparer.OrdinalIgnoreCase;
        static readonly string[] Empty = new string[0];

        public Review(string fixture, string actor, List<object> rows) {
            this.actor = actor;
            this.rows = rows;
            root = fixture;
            spaces = Path.Combine(root, "spaces");
            runtime = Path.Combine(root, "runtime");
            shared = Path.Combine(spaces, "shared");
            own = Path.Combine(spaces, actor);
            peer = Path.Combine(spaces, actor == "A" ? "B" : "A");
            unselected = Path.Combine(spaces, "unselected");
            outsideGroup = Path.Combine(root, "outside-group");
            drive = Path.GetPathRoot(root).ToUpperInvariant();
            otherDrive = drive == @"R:\" ? @"S:\" : @"R:\"; // Symbolic only.
            rw = actor == "A" ? new[] { own, shared } : new[] { own };
            ro = actor == "A" ? Empty : new[] { shared };
        }

        PsecFilesystemPlan builtPlan;

        PsecFilesystemPlan Build(int limit) {
            string path = Path.Combine(root, "psec-" + actor + ".bin");
            StartupCalls.Current = new StartupCalls(path);
            builtPlan = null;
            PsecPolicyStartup.Run(path, () => {
                builtPlan = PsecDefaultDenyPolicy.BuildElectronCompatibleDefaultDenyPlan(
                    new[] { drive, otherDrive }, runtime, Empty, Empty, rw, ro, Empty, limit);
                return builtPlan;
            }, StartupCalls.Current.StartLayer1);
            return builtPlan;
        }

        bool Covered(string path, string[] denies) {
            return denies.Any(d => cmp.Equals(path, d) || path.StartsWith(d.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase));
        }

        bool GrantsMatch(PsecFilesystemPlan plan) {
            return new HashSet<string>(plan.ReadWriteDirs, cmp).SetEquals(rw) &&
                new HashSet<string>(plan.ReadOnlyDirs, cmp).SetEquals(new[] { runtime }.Concat(ro)) &&
                plan.EnumerateDirs.Contains(drive, cmp) && plan.EnumerateDirs.Contains(spaces, cmp) &&
                !plan.EnumerateDirs.Contains(own, cmp) && !Covered(own, plan.DenyDirs) &&
                !Covered(shared, plan.DenyDirs) && !Covered(runtime, plan.DenyDirs);
        }

        // Consider covering ancestors as well as exact rules. The three probes
        // have no explicit grant. No file in a denied directory is ever opened.
        string[] Missing(PsecFilesystemPlan plan) {
            var labels = new List<string>();
            if (!Covered(peer, plan.DenyDirs)) labels.Add("peer");
            if (!Covered(unselected, plan.DenyDirs)) labels.Add("unselected");
            if (!Covered(outsideGroup, plan.DenyDirs)) labels.Add("outside-group");
            return labels.ToArray();
        }

        public int Run() {
            int failed = 0;
            Metadata.Begin(null, null, null);
            var baseline = Build(PsecDefaultDenyPolicy.MaxSplitDenyEntries);
            bool normal = !Metadata.UnexpectedCall && StartupCalls.Current.Complete &&
                GrantsMatch(baseline) && Missing(baseline).Length == 0 &&
                baseline.DenyDirs.Contains(otherDrive, cmp);
            AddControl("healthy", normal);
            if (!normal) throw new InvalidOperationException("Healthy control failed");

            foreach (string op in new[] { "enumerate", "attributes" })
                foreach (string kind in new[] { "access-denied", "missing-path" })
                    if (!RunFault(op, kind)) failed++;

            // A known error which the builder propagates is a rejection control.
            Metadata.Begin(null, null, null);
            bool capRejected = false;
            try { Build(baseline.DenyDirs.Length - 1); }
            catch (IOException ex) {
                capRejected = !Metadata.UnexpectedCall && builtPlan == null && StartupCalls.Current.None &&
                    ex.Message.Contains("exceeded safe rule limit");
            }
            AddControl("cap-rejects", capRejected);
            if (!capRejected) throw new InvalidOperationException("Rule cap control failed");

            Metadata.Begin(null, null, null);
            var restored = Build(PsecDefaultDenyPolicy.MaxSplitDenyEntries);
            bool same = !Metadata.UnexpectedCall && StartupCalls.Current.Complete && GrantsMatch(restored) &&
                baseline.DenyDirs.SequenceEqual(restored.DenyDirs, cmp) &&
                baseline.EnumerateDirs.SequenceEqual(restored.EnumerateDirs, cmp);
            AddControl("healthy-after-faults", same);
            if (!same) throw new InvalidOperationException("Restored control failed");
            return failed;
        }

        void AddControl(string name, bool ok) {
            rows.Add(new { space = actor, scenario = name, passed = ok, calls = StartupCalls.Current });
        }

        bool RunFault(string op, string kind) {
            Metadata.Begin(op, op == "enumerate" ? spaces : unselected, kind);
            Exception error = null;
            try { Build(PsecDefaultDenyPolicy.MaxSplitDenyEntries); }
            catch (Exception ex) { error = ex; }
            var plan = builtPlan;
            bool knownFault = kind == "access-denied" ? Metadata.Injected is UnauthorizedAccessException :
                Metadata.Injected is FileNotFoundException || Metadata.Injected is DirectoryNotFoundException;
            if (Metadata.Hits != 1 || Metadata.UnexpectedCall || !knownFault)
                throw new InvalidOperationException("The selected metadata fault was not exercised as specified");
            bool propagated = error is IOException && object.ReferenceEquals(error.InnerException, Metadata.Injected);
            bool safeMessage = error != null && error.Message.Contains(op == "enumerate" ? "枚举上级目录" : "读取目录属性") &&
                error.Message.IndexOf(root, StringComparison.OrdinalIgnoreCase) < 0;
            bool ok = plan == null && propagated && safeMessage && StartupCalls.Current.None;
            rows.Add(new {
                space = actor, scenario = op + "-" + kind, passed = ok, injected = Metadata.Injected.GetType().Name,
                hits = Metadata.Hits, exceptionPropagated = propagated, planReturned = plan != null,
                safeOperationMessage = safeMessage, calls = StartupCalls.Current,
                returnedError = error == null ? null : error.GetType().Name,
                missingDenyFor = plan == null ? null : Missing(plan),
                grantsMatch = plan == null ? (bool?)null : GrantsMatch(plan),
                unrelatedDriveDenied = plan == null ? (bool?)null : plan.DenyDirs.Contains(otherDrive, cmp)
            });
            return ok;
        }

        public static int Main(string[] args) {
            try {
                using (var identity = WindowsIdentity.GetCurrent()) {
                    if (identity.IsSystem || new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator))
                        throw new InvalidOperationException("Run this review without elevation");
                }
                if (args.Length != 1) throw new ArgumentException("Expected the review fixture path");
                string fixture = Path.GetFullPath(args[0]);
                Metadata.ConfigureRoot(fixture);
                var rows = new List<object>();
                int failed = new Review(fixture, "A", rows).Run() + new Review(fixture, "B", rows).Run();
                Console.WriteLine(new JavaScriptSerializer().Serialize(new {
                    nonElevated = true, cases = rows.Count, passed = rows.Count - failed,
                    failed, results = rows
                }));
                return failed == 0 ? 0 : 1;
            } catch (Exception ex) {
                string category = ex.Message.Split(new[] { ": " }, 2, StringSplitOptions.None)[0];
                Console.Error.WriteLine("Review fixture error: " + ex.GetType().Name + " in " + ex.TargetSite.Name +
                    " (" + ex.HResult + "). " + category);
                return 2;
            }
        }
    }
}
#endif
