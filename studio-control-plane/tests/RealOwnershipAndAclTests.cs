using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;
using Microsoft.Win32;
using ClaudeStudio.ControlPlane;

// Real-machine (Option 1: single-session, no Windows reboot, 100% rollback) verification of:
//   A) PersistentAccountPair + WindowsPersistentAccountStore + SpaceAccountProvisioner (real SAM, HKLM, DPAPI vault, Profile, SID delete)
//   B) ProjectAclRecovery + RegistryAclReceipts + WindowsProjectAclTree (real NTFS DACL backup, dual-user Modify/RX enforcement,
//      protected subdirs, new-file inheritance rebuild via CreatePrivateObjectSecurityEx, interrupted-crash checkpoint recovery, exact restore)
// Zero WFP rules, zero real clients, zero host repo/10810/WindowsApps/C:\ /desktop ACL changes.
static class RealOwnershipAndAclTests {
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool ImpersonateLoggedOnUser(IntPtr hToken);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool RevertToSelf();

    const string AcctA = "ClaudeOwnLabA";
    const string AcctB = "ClaudeOwnLabB";
    const string AcctExtC = "ClaudeOwnExtC";

    static string Sha256Hex(string filePath) {
        using (var sha = SHA256.Create()) {
            return BitConverter.ToString(sha.ComputeHash(File.ReadAllBytes(filePath))).Replace("-", "");
        }
    }

    static T RunAsToken<T>(IntPtr token, Func<T> action) {
        if (!ImpersonateLoggedOnUser(token))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "ImpersonateLoggedOnUser failed");
        try { return action(); }
        finally { RevertToSelf(); }
    }

    static bool ExpectUnauthorized(IntPtr token, Action action) {
        return RunAsToken(token, () => {
            try { action(); return false; }
            catch (UnauthorizedAccessException) { return true; }
        });
    }

    static bool ExpectThrows<TEx>(Action action, out string msg) where TEx : Exception {
        msg = null;
        try { action(); return false; }
        catch (TEx ex) { msg = ex.Message; return true; }
    }

    static string BuildMarkedAclSddl(string hostSid, string writerSid, string readerASid, string readerBSid) {
        var acl = NtfsSingleWriterEnforcer.CreateProjectAcl(hostSid, writerSid, readerASid, readerBSid);
        WindowsProjectAclTree.MarkManaged(acl);
        return acl.GetSecurityDescriptorSddlForm(AccessControlSections.Access);
    }

    static void RunCmd(string exe, string args) {
        var psi = new ProcessStartInfo {
            FileName = exe, Arguments = args, UseShellExecute = false,
            RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true
        };
        using (var p = Process.Start(psi)) {
            p.WaitForExit(10000);
            if (p.ExitCode != 0) throw new InvalidOperationException(exe + " " + args + " exited " + p.ExitCode);
        }
    }

    static Dictionary<string, string> SnapshotTreeSddl(string root) {
        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        using (var tree = new WindowsProjectAclTree(root)) {
            foreach (string id in tree.Ids) {
                map[tree.PathFor(id)] = tree.Read(id);
            }
        }
        return map;
    }

    static bool HasManagedMarkers(string sddl) {
        // S-1-0-0 (NullSid) or S-1-3-4 (OwnerRights)
        return sddl.IndexOf("S-1-0-0", StringComparison.OrdinalIgnoreCase) >= 0 ||
               sddl.IndexOf("S-1-3-4", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    static bool IsProfileKeyPresent(string sid) {
        if (string.IsNullOrEmpty(sid)) return false;
        using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\" + sid, false)) {
            return k != null;
        }
    }

    static int Main(string[] args) {
        if (args.Length < 2) {
            Console.Error.WriteLine("Usage: RealOwnershipAndAclTests.exe <runId> <reportPath>");
            return 2;
        }
        string runId = args[0];
        string reportPath = args[1];

        if (!SpaceAccountProvisioner.IsCurrentProcessElevated()) {
            Console.Error.WriteLine("Must run elevated.");
            return 3;
        }

        string hostSid = SpaceAccountProvisioner.CurrentUserSid();
        string tempRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "ClaudeStudioAclRealLab-" + runId);
        string projRoot = Path.Combine(tempRoot, "project");
        string srcDir = Path.Combine(projRoot, "src");
        string protDir = Path.Combine(projRoot, "protected");
        string appFile = Path.Combine(srcDir, "app.txt");
        string keepFile = Path.Combine(protDir, "keep.txt");
        string newByA = Path.Combine(srcDir, "new-by-a.txt");
        string newByB = Path.Combine(srcDir, "new-by-b.txt");
        string juncProject = Path.Combine(tempRoot, "junction-project");
        string juncLink = Path.Combine(juncProject, "link-to-src");

        var checks = new Dictionary<string, bool>();
        var details = new Dictionary<string, object>();
        var cleanupErrors = new List<string>();
        string errorMsg = null;

        IntPtr tokA = IntPtr.Zero, tokB = IntPtr.Zero, profA = IntPtr.Zero, profB = IntPtr.Zero;
        string sidA = null, sidB = null, sidExtC = null;
        string profDirA = null, profDirB = null;
        string markerFileA = null, markerFileB = null;
        string markerHashA = null, markerHashB = null;

        try {
            // Pre-flight cleanliness checks (refuse to overwrite pre-existing state!)
            if (SpaceAccountProvisioner.UserExists(AcctA) || SpaceAccountProvisioner.UserExists(AcctB) || SpaceAccountProvisioner.UserExists(AcctExtC))
                throw new InvalidOperationException("Expected temporary lab accounts ClaudeOwnLabA/B/ExtC to be absent before test.");
            using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\ClaudeStudioSandbox", false)) {
                if (k != null) throw new InvalidOperationException("Expected HKLM\\SOFTWARE\\ClaudeStudioSandbox to be absent before test.");
            }
            if (File.Exists(SpaceAccountProvisioner.DefaultVaultPath))
                throw new InvalidOperationException("Expected default DPAPI vault.dat to be absent before test.");

            // === PART A0: Empty-HKLM External Unowned Account Collision Guard (refuses to adopt existing SAM account!) ===
            var store = new WindowsPersistentAccountStore();
            string extPass = SpaceAccountProvisioner.GenerateRandomStrongPassword();
            sidExtC = SpaceAccountProvisioner.CreateStandardSpaceAccount(AcctExtC, extPass, "External Unregistered Control");
            string errUnownedAdopt;
            bool rejUnownedAdopt = ExpectThrows<InvalidOperationException>(() => {
                new PersistentAccountPair(store, AcctExtC, AcctB).Start(() => new[] { "x", "y" });
            }, out errUnownedAdopt);
            bool unownedKeptClean = SpaceAccountProvisioner.UserExists(AcctExtC) &&
                (SpaceAccountProvisioner.ResolveUserSid(AcctExtC) == sidExtC) &&
                (store.Record(0) == null) && (store.Record(1) == null) && !SpaceAccountProvisioner.UserExists(AcctB);

            // === PART A1: Real Persistent Account Creation, HKLM Ownership Record, Real Token & Profile Write ===
            var pair = new PersistentAccountPair(store, AcctA, AcctB);
            string[] passwords1 = null;
            string[] sids1 = pair.Start(delegate {
                var v = new SpaceVaultPayload {
                    OwnershipVersion = 1,
                    AccountA = AcctA, PasswordA = SpaceAccountProvisioner.GenerateRandomStrongPassword(),
                    AccountB = AcctB, PasswordB = SpaceAccountProvisioner.GenerateRandomStrongPassword()
                };
                SpaceAccountProvisioner.SaveVault(v);
                pair.CheckVault(v);
                passwords1 = new[] { v.PasswordA, v.PasswordB };
                return passwords1;
            });
            sidA = sids1[0];
            sidB = sids1[1];

            string hklmRecA = store.Record(0);
            string hklmRecB = store.Record(1);
            bool hklmMatches = (hklmRecA == AcctA + "|" + sidA) && (hklmRecB == AcctB + "|" + sidB);

            using (var pwA = SpaceAccountProvisioner.ToSecureString(passwords1[0]))
            using (var pwB = SpaceAccountProvisioner.ToSecureString(passwords1[1])) {
                tokA = StudioPsecGuardHost.AcquireOwnedSeedToken(AcctA, pwA, sidA);
                tokB = StudioPsecGuardHost.AcquireOwnedSeedToken(AcctB, pwB, sidB);
            }
            profA = StudioPsecGuardHost.LoadOwnedProfile(tokA, AcctA, sidA);
            profB = StudioPsecGuardHost.LoadOwnedProfile(tokB, AcctB, sidB);
            profDirA = SpaceAccountProvisioner.ProfileDirectory(tokA);
            profDirB = SpaceAccountProvisioner.ProfileDirectory(tokB);

            // Verify both real tokens are standard users in Users and NOT Administrators
            bool stdA, stdB;
            using (var idA = new WindowsIdentity(tokA))
            using (var idB = new WindowsIdentity(tokB)) {
                var usersSid = new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null);
                var adminSid = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
                stdA = (idA.User.Value == sidA) && idA.Groups.Contains(usersSid) && !idA.Groups.Contains(adminSid);
                stdB = (idB.User.Value == sidB) && idB.Groups.Contains(usersSid) && !idB.Groups.Contains(adminSid);
            }

            // Write isolated synthetic profile files under each standard user's real profile directory
            string dirDataA = Path.Combine(profDirA, @"AppData\Local\ClaudeStudioSpace");
            string dirDataB = Path.Combine(profDirB, @"AppData\Local\ClaudeStudioSpace");
            Directory.CreateDirectory(dirDataA);
            Directory.CreateDirectory(dirDataB);
            markerFileA = Path.Combine(dirDataA, "session-marker.txt");
            markerFileB = Path.Combine(dirDataB, "session-marker.txt");
            File.WriteAllText(markerFileA, "space=A\nrun=" + runId + "\n", new UTF8Encoding(false));
            File.WriteAllText(markerFileB, "space=B\nrun=" + runId + "\n", new UTF8Encoding(false));
            markerHashA = Sha256Hex(markerFileA);
            markerHashB = Sha256Hex(markerFileB);

            checks["realAccountCreateAndOwnershipRecord"] =
                hklmMatches && stdA && stdB && (sidA != sidB) &&
                Directory.Exists(profDirA) && Directory.Exists(profDirB) &&
                File.Exists(SpaceAccountProvisioner.DefaultVaultPath);

            // === PART A2: Unload Profiles & Reuse Same Accounts via HKLM + DPAPI Vault (Same-Boot Real Reuse) ===
            StudioPsecGuardHost.UnloadLabProfile(tokA, profA); profA = IntPtr.Zero;
            StudioPsecGuardHost.UnloadLabProfile(tokB, profB); profB = IntPtr.Zero;
            StudioPsecGuardHost.CloseToken(tokA); tokA = IntPtr.Zero;
            StudioPsecGuardHost.CloseToken(tokB); tokB = IntPtr.Zero;

            var pair2 = new PersistentAccountPair(new WindowsPersistentAccountStore(), AcctA, AcctB);
            string[] passwords2 = null;
            string[] sids2 = pair2.Start(delegate {
                var loadedVault = SpaceAccountProvisioner.LoadVault();
                if (loadedVault == null) throw new InvalidOperationException("DPAPI vault missing on reload.");
                pair2.CheckVault(loadedVault);
                passwords2 = new[] { loadedVault.PasswordA, loadedVault.PasswordB };
                return passwords2;
            });
            using (var pwA2 = SpaceAccountProvisioner.ToSecureString(passwords2[0]))
            using (var pwB2 = SpaceAccountProvisioner.ToSecureString(passwords2[1])) {
                tokA = StudioPsecGuardHost.AcquireOwnedSeedToken(AcctA, pwA2, sids2[0]);
                tokB = StudioPsecGuardHost.AcquireOwnedSeedToken(AcctB, pwB2, sids2[1]);
            }
            profA = StudioPsecGuardHost.LoadOwnedProfile(tokA, AcctA, sids2[0]);
            profB = StudioPsecGuardHost.LoadOwnedProfile(tokB, AcctB, sids2[1]);

            checks["realAccountReuseAndProfilePreserved"] =
                (sids2[0] == sidA) && (sids2[1] == sidB) &&
                (Sha256Hex(markerFileA) == markerHashA) && (Sha256Hex(markerFileB) == markerHashB);

            // === PART A3: Negative Ownership Guards (Unowned External Account, Renamed Pair, Legacy/Swapped Vault) ===
            string errExt, errRen, errLegacy, errSwap;
            bool rejExt = ExpectThrows<InvalidOperationException>(() => {
                new PersistentAccountPair(new WindowsPersistentAccountStore(), AcctExtC, AcctB).Start(() => new[] { "x", "y" });
            }, out errExt);
            bool rejRenamed = ExpectThrows<InvalidOperationException>(() => {
                new PersistentAccountPair(new WindowsPersistentAccountStore(), AcctA, "ClaudeOwnRenamedB").Start(() => new[] { "x", "y" });
            }, out errRen);
            bool rejLegacyVault = ExpectThrows<InvalidOperationException>(() => {
                pair2.CheckVault(new SpaceVaultPayload { OwnershipVersion = 0, AccountA = AcctA, AccountB = AcctB, PasswordA = "p1", PasswordB = "p2" });
            }, out errLegacy);
            bool rejSwappedVault = ExpectThrows<InvalidOperationException>(() => {
                pair2.CheckVault(new SpaceVaultPayload { OwnershipVersion = 1, AccountA = AcctB, AccountB = AcctA, PasswordA = "p1", PasswordB = "p2" });
            }, out errSwap);
            bool extStillIntact = SpaceAccountProvisioner.UserExists(AcctExtC) && (SpaceAccountProvisioner.ResolveUserSid(AcctExtC) == sidExtC);

            checks["realAccountNegativeGuardsPreserveExternal"] =
                rejUnownedAdopt && unownedKeptClean && rejExt && rejRenamed && rejLegacyVault && rejSwappedVault && extStillIntact;

            // === PART B: Real NTFS Project Directory ACL Backup, Dual-User Enforcement, Crash Checkpoint & Exact Restore ===
            Directory.CreateDirectory(srcDir);
            Directory.CreateDirectory(protDir);
            File.WriteAllText(appFile, "v0-host\n", new UTF8Encoding(false));
            File.WriteAllText(keepFile, "protected-v0\n", new UTF8Encoding(false));

            // Make `protected\` explicitly DACL-protected (discretionary ACL protection ON, preserving copied ACEs)
            var protSec = Directory.GetAccessControl(protDir);
            protSec.SetAccessRuleProtection(true, true);
            Directory.SetAccessControl(protDir, protSec);

            string canonicalProjRoot = ProjectLeaseManager.CanonicalizeDirectoryPath(projRoot);
            var baselineSddls = SnapshotTreeSddl(canonicalProjRoot);
            bool protWasProtected = baselineSddls[protDir].StartsWith("D:P", StringComparison.Ordinal);

            var receipts = new RegistryAclReceipts();
            var recovery = new ProjectAclRecovery(receipts, p => new WindowsProjectAclTree(p));

            // B1. Stage 1 Mount: A = Writer (Modify), B = Reader (ReadAndExecute)
            string sddlStage1 = BuildMarkedAclSddl(hostSid, sidA, null, sidB);
            recovery.Apply(canonicalProjRoot, sddlStage1);
            var rec1 = receipts.Read(canonicalProjRoot);
            bool receipt1Valid = (rec1 != null) && !rec1.NeedsRecovery && (rec1.Entries.Count == baselineSddls.Count);

            // Real standard user A writes existing file AND creates a brand-new file in src\
            bool aWriteExistingOk = RunAsToken(tokA, () => {
                File.WriteAllText(appFile, "v1-by-A\n", new UTF8Encoding(false));
                return File.ReadAllText(appFile, Encoding.UTF8).Contains("v1-by-A");
            });
            bool aCreateNewOk = RunAsToken(tokA, () => {
                File.WriteAllText(newByA, "created-by-A\n", new UTF8Encoding(false));
                return File.Exists(newByA);
            });
            // Real standard user B can READ both files, but CANNOT overwrite existing file OR create new file!
            bool bReadOk = RunAsToken(tokB, () =>
                File.ReadAllText(appFile, Encoding.UTF8).Contains("v1-by-A") &&
                File.ReadAllText(keepFile, Encoding.UTF8).Contains("protected-v0"));
            bool bWriteDenied = ExpectUnauthorized(tokB, () => File.WriteAllText(appFile, "illegal-B\n", new UTF8Encoding(false)));
            bool bCreateDenied = ExpectUnauthorized(tokB, () => File.WriteAllText(Path.Combine(srcDir, "denied-b.txt"), "no\n", new UTF8Encoding(false)));

            checks["realNtfsStage1DualUserEnforcement"] =
                protWasProtected && receipt1Valid && aWriteExistingOk && aCreateNewOk && bReadOk && bWriteDenied && bCreateDenied;

            // B2. Stage 2 Handoff: B = Writer (Modify), A = Reader (ReadAndExecute)
            string sddlStage2 = BuildMarkedAclSddl(hostSid, sidB, sidA, null);
            recovery.Apply(canonicalProjRoot, sddlStage2);

            bool bWriteExistingOk = RunAsToken(tokB, () => {
                File.WriteAllText(appFile, "v2-by-B\n", new UTF8Encoding(false));
                return File.ReadAllText(appFile, Encoding.UTF8).Contains("v2-by-B");
            });
            bool bCreateNewOk = RunAsToken(tokB, () => {
                File.WriteAllText(newByB, "created-by-B\n", new UTF8Encoding(false));
                return File.Exists(newByB);
            });
            bool aReadAfterHandoffOk = RunAsToken(tokA, () =>
                File.ReadAllText(appFile, Encoding.UTF8).Contains("v2-by-B") &&
                File.ReadAllText(newByB, Encoding.UTF8).Contains("created-by-B"));
            bool aWriteDenied = ExpectUnauthorized(tokA, () => File.WriteAllText(appFile, "illegal-A\n", new UTF8Encoding(false)));
            bool aCreateDenied = ExpectUnauthorized(tokA, () => File.WriteAllText(Path.Combine(srcDir, "denied-a.txt"), "no\n", new UTF8Encoding(false)));

            checks["realNtfsStage2HandoffEnforcement"] =
                bWriteExistingOk && bCreateNewOk && aReadAfterHandoffOk && aWriteDenied && aCreateDenied;

            // B3. Real NTFS Negative Guards: Junction Reparse Point Rejected + External ACL Tamper Preserves HKLM Checkpoint
            Directory.CreateDirectory(juncProject);
            RunCmd("cmd.exe", "/c mklink /J \"" + juncLink + "\" \"" + srcDir + "\"");
            string errJunc;
            bool rejJunction = ExpectThrows<IOException>(() => {
                recovery.Apply(ProjectLeaseManager.CanonicalizeDirectoryPath(juncProject), sddlStage2);
            }, out errJunc);

            // External ACL tamper on keepFile -> Restore MUST throw & keep HKLM receipt intact!
            string preTamperKeepSddl;
            using (var t = new WindowsProjectAclTree(canonicalProjRoot)) {
                string kid = t.Ids.First(id => string.Equals(t.PathFor(id), keepFile, StringComparison.OrdinalIgnoreCase));
                preTamperKeepSddl = t.Read(kid);
                var fSec = File.GetAccessControl(keepFile);
                fSec.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier("S-1-5-32-545"), FileSystemRights.ReadData, AccessControlType.Allow));
                File.SetAccessControl(keepFile, fSec);
            }
            string errTamper;
            bool rejTamper = ExpectThrows<IOException>(() => recovery.Restore(canonicalProjRoot), out errTamper);
            bool receiptPreservedOnTamper = (receipts.Read(canonicalProjRoot) != null);
            // Revert synthetic tamper back to preTamperKeepSddl so we can continue testing crash recovery & restore
            using (var t = new WindowsProjectAclTree(canonicalProjRoot)) {
                string kid = t.Ids.First(id => string.Equals(t.PathFor(id), keepFile, StringComparison.OrdinalIgnoreCase));
                t.Write(kid, preTamperKeepSddl);
            }

            checks["realNtfsNegativeGuards"] = rejJunction && rejTamper && receiptPreservedOnTamper;

            // B4. Real-Disk Interrupted Crash Checkpoint Recovery (partial apply prefix + NeedsRecovery=true -> fresh ProjectAclRecovery.RestoreAll())
            var currentReceipt = receipts.Read(canonicalProjRoot);
            // Simulate a mid-handoff crash back to Stage 1: root already written to Stage 1 (After), children still at Stage 2 (Before), NeedsRecovery=true!
            string rootIdStr = currentReceipt.RootId;
            var crashReceipt = new AclReceipt {
                Root = currentReceipt.Root,
                RootId = currentReceipt.RootId,
                NeedsRecovery = true,
                Entries = new List<AclEntry>()
            };
            using (var t = new WindowsProjectAclTree(canonicalProjRoot)) {
                var origById = new Dictionary<string, string>();
                var known = currentReceipt.Entries.ToDictionary(e => e.Id);
                foreach (string id in t.Ids) {
                    string cur = t.Read(id);
                    AclEntry prev;
                    string orig = known.TryGetValue(id, out prev) ? prev.Original : t.RestoreNew(id, cur, origById);
                    origById[id] = orig;
                    crashReceipt.Entries.Add(new AclEntry {
                        Id = id, Path = t.PathFor(id), Original = orig,
                        Before = cur, After = t.ForFileType(id, sddlStage1)
                    });
                }
                receipts.Save(crashReceipt);
                // Write ONLY the root (index 0) to After, leaving all descendants at Before (real partial crash state!)
                t.Write(crashReceipt.Entries[0].Id, crashReceipt.Entries[0].After);
            }

            var reopenedRecovery = new ProjectAclRecovery(new RegistryAclReceipts(), p => new WindowsProjectAclTree(p));
            bool sawNeedsRecovery = reopenedRecovery.HasPending && reopenedRecovery.NeedsRecovery;
            reopenedRecovery.RestoreAll();
            bool clearedAfterCrashRestore = !reopenedRecovery.HasPending && !reopenedRecovery.NeedsRecovery;

            checks["realNtfsCrashCheckpointRecovery"] = sawNeedsRecovery && clearedAfterCrashRestore;

            // B5. Exact Pre-Mount SDDL Restoration & New-File Inheritance Rebuild (CreatePrivateObjectSecurityEx)
            var postRestoreSddls = SnapshotTreeSddl(canonicalProjRoot);
            bool allOriginalSddlsIdentical = true;
            var sddlDiffs = new List<string>();
            foreach (var kv in baselineSddls) {
                string after;
                if (!postRestoreSddls.TryGetValue(kv.Key, out after) || !string.Equals(kv.Value, after, StringComparison.Ordinal)) {
                    allOriginalSddlsIdentical = false;
                    sddlDiffs.Add(kv.Key + " | before=" + kv.Value + " | after=" + after);
                }
            }
            bool newFilesClean =
                postRestoreSddls.ContainsKey(newByA) && !HasManagedMarkers(postRestoreSddls[newByA]) &&
                postRestoreSddls.ContainsKey(newByB) && !HasManagedMarkers(postRestoreSddls[newByB]) &&
                (postRestoreSddls[newByA].IndexOf(sidA, StringComparison.OrdinalIgnoreCase) < 0 ||
                 postRestoreSddls[newByA].IndexOf("S-1-15-2-1", StringComparison.OrdinalIgnoreCase) < 0) &&
                (postRestoreSddls[newByB].IndexOf("S-1-15-2-1", StringComparison.OrdinalIgnoreCase) < 0);

            checks["realNtfsExactRestoreAndNewFileInheritance"] =
                allOriginalSddlsIdentical && newFilesClean && (receipts.Roots().Count() == 0);

            details["sddlDiffs"] = sddlDiffs;
            details["newByARestoredSddl"] = postRestoreSddls.ContainsKey(newByA) ? postRestoreSddls[newByA] : "(missing)";
            details["newByBRestoredSddl"] = postRestoreSddls.ContainsKey(newByB) ? postRestoreSddls[newByB] : "(missing)";
            details["protectedDirRestoredProtected"] = postRestoreSddls[protDir].StartsWith("D:P", StringComparison.Ordinal);

            // === PART A4: Real Uninstall by SID/RID (SamOpenUser + DeleteProfileW + SamDeleteUser) ===
            // Unload profile handles & close tokens before Uninstall (as LiveSessionHost does!)
            StudioPsecGuardHost.UnloadLabProfile(tokA, profA); profA = IntPtr.Zero;
            StudioPsecGuardHost.UnloadLabProfile(tokB, profB); profB = IntPtr.Zero;
            StudioPsecGuardHost.CloseToken(tokA); tokA = IntPtr.Zero;
            StudioPsecGuardHost.CloseToken(tokB); tokB = IntPtr.Zero;

            var pairUninstall = new PersistentAccountPair(new WindowsPersistentAccountStore(), AcctA, AcctB);
            pairUninstall.CheckVault(SpaceAccountProvisioner.LoadVault());
            pairUninstall.Uninstall();
            SpaceAccountProvisioner.DeleteVault();

            bool uninstalledA = !SpaceAccountProvisioner.UserExists(AcctA) && !Directory.Exists(profDirA) && !IsProfileKeyPresent(sidA);
            bool uninstalledB = !SpaceAccountProvisioner.UserExists(AcctB) && !Directory.Exists(profDirB) && !IsProfileKeyPresent(sidB);
            bool hklmSlotsCleared = (store.Record(0) == null) && (store.Record(1) == null);
            bool vaultGone = !File.Exists(SpaceAccountProvisioner.DefaultVaultPath);

            checks["realUninstallBySidAndProfileGone"] = uninstalledA && uninstalledB && hklmSlotsCleared && vaultGone;

            details["sidA"] = sidA;
            details["sidB"] = sidB;
            details["rejectedErrors"] = new Dictionary<string, string> {
                { "emptySlotUnownedAdopt", errUnownedAdopt },
                { "externalMismatch", errExt }, { "renamedPair", errRen },
                { "legacyVault", errLegacy }, { "swappedVault", errSwap },
                { "junction", errJunc }, { "externalAclTamper", errTamper }
            };
        } catch (Exception ex) {
            errorMsg = ex.ToString();
        } finally {
            if (tokA != IntPtr.Zero && profA != IntPtr.Zero) { try { StudioPsecGuardHost.UnloadLabProfile(tokA, profA); } catch { } }
            if (tokB != IntPtr.Zero && profB != IntPtr.Zero) { try { StudioPsecGuardHost.UnloadLabProfile(tokB, profB); } catch { } }
            if (tokA != IntPtr.Zero) { try { StudioPsecGuardHost.CloseToken(tokA); } catch { } }
            if (tokB != IntPtr.Zero) { try { StudioPsecGuardHost.CloseToken(tokB); } catch { } }

            // Clean up junction before deleting tempRoot
            if (Directory.Exists(juncLink)) { try { RunCmd("cmd.exe", "/c rmdir \"" + juncLink + "\""); } catch (Exception ex) { cleanupErrors.Add("junc: " + ex.Message); } }
            if (Directory.Exists(tempRoot)) { try { Directory.Delete(tempRoot, true); } catch (Exception ex) { cleanupErrors.Add("tempRoot: " + ex.Message); } }

            // Clean up any remaining accounts (including external control AcctExtC!)
            foreach (var item in new[] { new { N = AcctA, S = sidA }, new { N = AcctB, S = sidB }, new { N = AcctExtC, S = sidExtC } }) {
                try {
                    if (SpaceAccountProvisioner.UserExists(item.N)) {
                        string s = item.S ?? SpaceAccountProvisioner.ResolveUserSid(item.N);
                        SpaceAccountProvisioner.DeleteStandardSpaceAccountAndProfile(item.N, s);
                    }
                } catch (Exception ex) { cleanupErrors.Add("user-" + item.N + ": " + ex.Message); }
            }

            // Clean up vault & empty LocalAppData folder & HKLM\SOFTWARE\ClaudeStudioSandbox tree
            try { SpaceAccountProvisioner.DeleteVault(); } catch (Exception ex) { cleanupErrors.Add("vault: " + ex.Message); }
            try {
                string appDir = Path.GetDirectoryName(SpaceAccountProvisioner.DefaultVaultPath);
                if (Directory.Exists(appDir) && Directory.GetFileSystemEntries(appDir).Length == 0) Directory.Delete(appDir, false);
            } catch (Exception ex) { cleanupErrors.Add("appDir: " + ex.Message); }
            try {
                Registry.LocalMachine.DeleteSubKeyTree(@"SOFTWARE\ClaudeStudioSandbox", false);
            } catch (Exception ex) { cleanupErrors.Add("hklm: " + ex.Message); }
        }

        bool cleanUsers = !SpaceAccountProvisioner.UserExists(AcctA) && !SpaceAccountProvisioner.UserExists(AcctB) && !SpaceAccountProvisioner.UserExists(AcctExtC);
        bool cleanHklm;
        using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\ClaudeStudioSandbox", false)) cleanHklm = (k == null);
        bool cleanDirs = !Directory.Exists(tempRoot) && !File.Exists(SpaceAccountProvisioner.DefaultVaultPath) &&
            !Directory.Exists(Path.GetDirectoryName(SpaceAccountProvisioner.DefaultVaultPath));
        checks["fullRollbackClean"] = (cleanupErrors.Count == 0) && cleanUsers && cleanHklm && cleanDirs;

        bool allOk = (errorMsg == null) && (checks.Count >= 9);
        foreach (var kv in checks) if (!kv.Value) allOk = false;

        var report = new Dictionary<string, object> {
            { "runId", runId },
            { "mode", "option1-single-session-no-reboot" },
            { "outcome", allOk ? "passed-real-ownership-and-ntfs-acl" : "failed-real-ownership-and-ntfs-acl" },
            { "utcFinished", DateTime.UtcNow.ToString("o") },
            { "error", errorMsg },
            { "checks", checks },
            { "details", details },
            { "cleanup", new Dictionary<string, object> {
                { "errors", cleanupErrors },
                { "allTempUsersGone", cleanUsers },
                { "hklmTreeGone", cleanHklm },
                { "tempDirsAndVaultGone", cleanDirs }
            }}
        };
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(reportPath)));
        File.WriteAllText(reportPath, new JavaScriptSerializer().Serialize(report), new UTF8Encoding(false));
        return allOk ? 0 : 1;
    }
}
