using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;
using Microsoft.Win32;
using ClaudeStudio.ControlPlane;

// Two-stage real-machine cross-Windows-reboot persistent account ownership verifier:
//   Stage 1 ("prepare"): creates ClaudeRebootLabA/B via PersistentAccountPair + WindowsPersistentAccountStore,
//     saves DPAPI vault.dat, loads real profiles, writes isolated synthetic profile files, unloads profile handles,
//     and records pre-reboot manifest (SIDs, file SHA-256s, OS LastBootUpTime).
//   Stage 2 ("verify"): confirms OS actually rebooted (LastBootUpTime changed), reloads DPAPI vault,
//     re-runs PersistentAccountPair.Start to prove exact SID reuse across reboot, verifies bit-identical profile files,
//     runs PersistentAccountPair.Uninstall (SamOpenUser + DeleteProfileW + SamDeleteUser), and verifies 100% rollback.
static class CrossRebootOwnershipTests {
    const string AcctA = "ClaudeRebootLabA";
    const string AcctB = "ClaudeRebootLabB";

    static string Sha256Hex(string filePath) {
        using (var sha = SHA256.Create()) {
            return BitConverter.ToString(sha.ComputeHash(File.ReadAllBytes(filePath))).Replace("-", "");
        }
    }

    static bool IsProfileKeyPresent(string sid) {
        if (string.IsNullOrEmpty(sid)) return false;
        using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\" + sid, false)) {
            return k != null;
        }
    }

    static int RunPrepare(string runId, string bootTimeIso, string statePath) {
        if (SpaceAccountProvisioner.UserExists(AcctA) || SpaceAccountProvisioner.UserExists(AcctB))
            throw new InvalidOperationException("Expected ClaudeRebootLabA/B to be absent before Stage 1.");
        using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\ClaudeStudioSandbox", false)) {
            if (k != null) throw new InvalidOperationException("Expected HKLM\\SOFTWARE\\ClaudeStudioSandbox to be absent before Stage 1.");
        }
        if (File.Exists(SpaceAccountProvisioner.DefaultVaultPath))
            throw new InvalidOperationException("Expected default DPAPI vault.dat to be absent before Stage 1.");

        var store = new WindowsPersistentAccountStore();
        var pair = new PersistentAccountPair(store, AcctA, AcctB);
        string[] passwords = null;
        IntPtr tokA = IntPtr.Zero, tokB = IntPtr.Zero, profA = IntPtr.Zero, profB = IntPtr.Zero;

        try {
            string[] sids = pair.Start(delegate {
                var v = new SpaceVaultPayload {
                    OwnershipVersion = 1,
                    AccountA = AcctA, PasswordA = SpaceAccountProvisioner.GenerateRandomStrongPassword(),
                    AccountB = AcctB, PasswordB = SpaceAccountProvisioner.GenerateRandomStrongPassword()
                };
                SpaceAccountProvisioner.SaveVault(v);
                pair.CheckVault(v);
                passwords = new[] { v.PasswordA, v.PasswordB };
                return passwords;
            });

            using (var pwA = SpaceAccountProvisioner.ToSecureString(passwords[0]))
            using (var pwB = SpaceAccountProvisioner.ToSecureString(passwords[1])) {
                tokA = StudioPsecGuardHost.AcquireOwnedSeedToken(AcctA, pwA, sids[0]);
                tokB = StudioPsecGuardHost.AcquireOwnedSeedToken(AcctB, pwB, sids[1]);
            }
            profA = StudioPsecGuardHost.LoadOwnedProfile(tokA, AcctA, sids[0]);
            profB = StudioPsecGuardHost.LoadOwnedProfile(tokB, AcctB, sids[1]);
            string profDirA = SpaceAccountProvisioner.ProfileDirectory(tokA);
            string profDirB = SpaceAccountProvisioner.ProfileDirectory(tokB);

            string fileA = Path.Combine(profDirA, @"AppData\Local\ClaudeStudioSpace\cross-reboot-marker.txt");
            string fileB = Path.Combine(profDirB, @"AppData\Local\ClaudeStudioSpace\cross-reboot-marker.txt");
            Directory.CreateDirectory(Path.GetDirectoryName(fileA));
            Directory.CreateDirectory(Path.GetDirectoryName(fileB));
            File.WriteAllText(fileA, "space=A\nrunId=" + runId + "\nstage=pre-reboot\n", new UTF8Encoding(false));
            File.WriteAllText(fileB, "space=B\nrunId=" + runId + "\nstage=pre-reboot\n", new UTF8Encoding(false));
            string shaA = Sha256Hex(fileA);
            string shaB = Sha256Hex(fileB);

            // Unload profiles cleanly before reboot
            StudioPsecGuardHost.UnloadLabProfile(tokA, profA); profA = IntPtr.Zero;
            StudioPsecGuardHost.UnloadLabProfile(tokB, profB); profB = IntPtr.Zero;
            StudioPsecGuardHost.CloseToken(tokA); tokA = IntPtr.Zero;
            StudioPsecGuardHost.CloseToken(tokB); tokB = IntPtr.Zero;

            var state = new Dictionary<string, object> {
                { "runId", runId },
                { "stage", "prepared-awaiting-reboot" },
                { "utcPrepared", DateTime.UtcNow.ToString("o") },
                { "preRebootOsBootTimeUtc", bootTimeIso },
                { "accountA", AcctA },
                { "accountB", AcctB },
                { "sidA", sids[0] },
                { "sidB", sids[1] },
                { "hklmRecordA", store.Record(0) },
                { "hklmRecordB", store.Record(1) },
                { "profileDirA", profDirA },
                { "profileDirB", profDirB },
                { "markerFileA", fileA },
                { "markerFileB", fileB },
                { "markerSha256A", shaA },
                { "markerSha256B", shaB },
                { "vaultExists", File.Exists(SpaceAccountProvisioner.DefaultVaultPath) }
            };
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(statePath)));
            File.WriteAllText(statePath, new JavaScriptSerializer().Serialize(state), new UTF8Encoding(false));
            return 0;
        } finally {
            if (tokA != IntPtr.Zero && profA != IntPtr.Zero) { try { StudioPsecGuardHost.UnloadLabProfile(tokA, profA); } catch { } }
            if (tokB != IntPtr.Zero && profB != IntPtr.Zero) { try { StudioPsecGuardHost.UnloadLabProfile(tokB, profB); } catch { } }
            if (tokA != IntPtr.Zero) { try { StudioPsecGuardHost.CloseToken(tokA); } catch { } }
            if (tokB != IntPtr.Zero) { try { StudioPsecGuardHost.CloseToken(tokB); } catch { } }
        }
    }

    static int RunVerifyAndClean(string statePath, string postBootTimeIso, string reportPath) {
        var json = new JavaScriptSerializer();
        var pre = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(statePath, Encoding.UTF8));
        string runId = (string)pre["runId"];
        string preBoot = (string)pre["preRebootOsBootTimeUtc"];
        string expectedSidA = (string)pre["sidA"];
        string expectedSidB = (string)pre["sidB"];
        string expectedProfDirA = (string)pre["profileDirA"];
        string expectedProfDirB = (string)pre["profileDirB"];
        string markerFileA = (string)pre["markerFileA"];
        string markerFileB = (string)pre["markerFileB"];
        string expectedShaA = (string)pre["markerSha256A"];
        string expectedShaB = (string)pre["markerSha256B"];

        var checks = new Dictionary<string, bool>();
        var cleanupErrors = new List<string>();
        string errorMsg = null;
        IntPtr tokA = IntPtr.Zero, tokB = IntPtr.Zero, profA = IntPtr.Zero, profB = IntPtr.Zero;

        try {
            // 1. Confirm an actual Windows OS reboot occurred!
            DateTime preDt = DateTime.Parse(preBoot).ToUniversalTime();
            DateTime postDt = DateTime.Parse(postBootTimeIso).ToUniversalTime();
            checks["actualWindowsRebootConfirmed"] = (postDt > preDt);

            // 2. Verify HKLM ownership records & DPAPI vault survived reboot, and PersistentAccountPair reuses exact SIDs
            var store = new WindowsPersistentAccountStore();
            string hklmA = store.Record(0);
            string hklmB = store.Record(1);
            var pair = new PersistentAccountPair(store, AcctA, AcctB);
            string[] passwords = null;
            string[] sidsAfter = pair.Start(delegate {
                var loadedVault = SpaceAccountProvisioner.LoadVault();
                if (loadedVault == null) throw new InvalidOperationException("DPAPI vault missing after reboot.");
                pair.CheckVault(loadedVault);
                passwords = new[] { loadedVault.PasswordA, loadedVault.PasswordB };
                return passwords;
            });

            checks["postRebootHklmAndDpapiVaultIntact"] =
                (hklmA == AcctA + "|" + expectedSidA) &&
                (hklmB == AcctB + "|" + expectedSidB) &&
                (sidsAfter[0] == expectedSidA) && (sidsAfter[1] == expectedSidB);

            // 3. Re-acquire standard tokens & load profiles after reboot; verify synthetic profile files bit-identical!
            using (var pwA = SpaceAccountProvisioner.ToSecureString(passwords[0]))
            using (var pwB = SpaceAccountProvisioner.ToSecureString(passwords[1])) {
                tokA = StudioPsecGuardHost.AcquireOwnedSeedToken(AcctA, pwA, sidsAfter[0]);
                tokB = StudioPsecGuardHost.AcquireOwnedSeedToken(AcctB, pwB, sidsAfter[1]);
            }
            profA = StudioPsecGuardHost.LoadOwnedProfile(tokA, AcctA, sidsAfter[0]);
            profB = StudioPsecGuardHost.LoadOwnedProfile(tokB, AcctB, sidsAfter[1]);
            string actualProfDirA = SpaceAccountProvisioner.ProfileDirectory(tokA);
            string actualProfDirB = SpaceAccountProvisioner.ProfileDirectory(tokB);

            bool stdA, stdB;
            using (var idA = new WindowsIdentity(tokA))
            using (var idB = new WindowsIdentity(tokB)) {
                var usersSid = new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null);
                var adminSid = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
                stdA = (idA.User.Value == expectedSidA) && idA.Groups.Contains(usersSid) && !idA.Groups.Contains(adminSid);
                stdB = (idB.User.Value == expectedSidB) && idB.Groups.Contains(usersSid) && !idB.Groups.Contains(adminSid);
            }

            string actualShaA = File.Exists(markerFileA) ? Sha256Hex(markerFileA) : "";
            string actualShaB = File.Exists(markerFileB) ? Sha256Hex(markerFileB) : "";
            checks["postRebootTokenLoginAndProfilesBitIdentical"] =
                stdA && stdB &&
                string.Equals(actualProfDirA, expectedProfDirA, StringComparison.OrdinalIgnoreCase) &&
                string.Equals(actualProfDirB, expectedProfDirB, StringComparison.OrdinalIgnoreCase) &&
                (actualShaA == expectedShaA) && (actualShaB == expectedShaB);

            // 4. Unload profiles & run product Uninstall by SID/RID + DeleteVault
            StudioPsecGuardHost.UnloadLabProfile(tokA, profA); profA = IntPtr.Zero;
            StudioPsecGuardHost.UnloadLabProfile(tokB, profB); profB = IntPtr.Zero;
            StudioPsecGuardHost.CloseToken(tokA); tokA = IntPtr.Zero;
            StudioPsecGuardHost.CloseToken(tokB); tokB = IntPtr.Zero;

            var pairUn = new PersistentAccountPair(new WindowsPersistentAccountStore(), AcctA, AcctB);
            pairUn.CheckVault(SpaceAccountProvisioner.LoadVault());
            pairUn.Uninstall();
            SpaceAccountProvisioner.DeleteVault();

            checks["postRebootUninstallBySidClean"] =
                !SpaceAccountProvisioner.UserExists(AcctA) && !Directory.Exists(expectedProfDirA) && !IsProfileKeyPresent(expectedSidA) &&
                !SpaceAccountProvisioner.UserExists(AcctB) && !Directory.Exists(expectedProfDirB) && !IsProfileKeyPresent(expectedSidB) &&
                (store.Record(0) == null) && (store.Record(1) == null) &&
                !File.Exists(SpaceAccountProvisioner.DefaultVaultPath);
        } catch (Exception ex) {
            errorMsg = ex.ToString();
        } finally {
            if (tokA != IntPtr.Zero && profA != IntPtr.Zero) { try { StudioPsecGuardHost.UnloadLabProfile(tokA, profA); } catch { } }
            if (tokB != IntPtr.Zero && profB != IntPtr.Zero) { try { StudioPsecGuardHost.UnloadLabProfile(tokB, profB); } catch { } }
            if (tokA != IntPtr.Zero) { try { StudioPsecGuardHost.CloseToken(tokA); } catch { } }
            if (tokB != IntPtr.Zero) { try { StudioPsecGuardHost.CloseToken(tokB); } catch { } }

            foreach (var item in new[] { new { N = AcctA, S = expectedSidA }, new { N = AcctB, S = expectedSidB } }) {
                try {
                    if (SpaceAccountProvisioner.UserExists(item.N))
                        SpaceAccountProvisioner.DeleteStandardSpaceAccountAndProfile(item.N, item.S);
                } catch (Exception ex) { cleanupErrors.Add(item.N + ": " + ex.Message); }
            }
            try { SpaceAccountProvisioner.DeleteVault(); } catch (Exception ex) { cleanupErrors.Add("vault: " + ex.Message); }
            try {
                string appDir = Path.GetDirectoryName(SpaceAccountProvisioner.DefaultVaultPath);
                if (Directory.Exists(appDir) && Directory.GetFileSystemEntries(appDir).Length == 0) Directory.Delete(appDir, false);
            } catch (Exception ex) { cleanupErrors.Add("appDir: " + ex.Message); }
            try { Registry.LocalMachine.DeleteSubKeyTree(@"SOFTWARE\ClaudeStudioSandbox", false); }
            catch (Exception ex) { cleanupErrors.Add("hklm: " + ex.Message); }
        }

        bool cleanUsers = !SpaceAccountProvisioner.UserExists(AcctA) && !SpaceAccountProvisioner.UserExists(AcctB);
        bool cleanHklm;
        using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\ClaudeStudioSandbox", false)) cleanHklm = (k == null);
        bool cleanVault = !File.Exists(SpaceAccountProvisioner.DefaultVaultPath) &&
            !Directory.Exists(Path.GetDirectoryName(SpaceAccountProvisioner.DefaultVaultPath));
        checks["fullRollbackClean"] = (cleanupErrors.Count == 0) && cleanUsers && cleanHklm && cleanVault;

        bool allOk = (errorMsg == null) && (checks.Count >= 5);
        foreach (var kv in checks) if (!kv.Value) allOk = false;

        var report = new Dictionary<string, object> {
            { "runId", runId },
            { "mode", "option2-cross-windows-reboot" },
            { "outcome", allOk ? "passed-real-cross-reboot-account-reuse" : "failed-real-cross-reboot-account-reuse" },
            { "preRebootOsBootTimeUtc", preBoot },
            { "postRebootOsBootTimeUtc", postBootTimeIso },
            { "utcFinished", DateTime.UtcNow.ToString("o") },
            { "error", errorMsg },
            { "checks", checks },
            { "cleanup", new Dictionary<string, object> {
                { "errors", cleanupErrors },
                { "allTempUsersGone", cleanUsers },
                { "hklmTreeGone", cleanHklm },
                { "vaultAndDirGone", cleanVault }
            }}
        };
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(reportPath)));
        File.WriteAllText(reportPath, json.Serialize(report), new UTF8Encoding(false));
        return allOk ? 0 : 1;
    }

    static int Main(string[] args) {
        if (!SpaceAccountProvisioner.IsCurrentProcessElevated()) {
            Console.Error.WriteLine("Must run elevated.");
            return 3;
        }
        if (args.Length >= 4 && args[0] == "prepare") {
            return RunPrepare(args[1], args[2], args[3]);
        }
        if (args.Length >= 4 && args[0] == "verify") {
            return RunVerifyAndClean(args[1], args[2], args[3]);
        }
        Console.Error.WriteLine("Usage: prepare <runId> <bootTimeIso> <statePath> | verify <statePath> <bootTimeIso> <reportPath>");
        return 2;
    }
}
