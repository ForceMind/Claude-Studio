using System;
using System.IO;

namespace ClaudeStudio.ControlPlane {
    // A failed build must never start Layer 1 with a partial or previously saved policy.
    internal static class PsecPolicyStartup {
        internal static void Run(string policyPath, Func<PsecFilesystemPlan> buildPlan, Action startLayer1) {
            var plan = buildPlan();
            byte[] bytes = PsecFlatBufferBuilder.BuildLoopbackOnlyPsecV1Full(
                plan.ReadWriteDirs, plan.ReadOnlyDirs, plan.EnumerateDirs, false, plan.DenyDirs);
            File.WriteAllBytes(policyPath, bytes);
            startLayer1();
        }
    }
}
