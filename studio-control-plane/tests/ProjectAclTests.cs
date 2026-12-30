using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Text;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;
using ClaudeStudio.ControlPlane;

class ProjectAclTests {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr tmpl);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(SafeFileHandle h, uint code, byte[] inBuf, int inLen, IntPtr outBuf, int outLen, out uint ret, IntPtr ovl);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetShortPathNameW(string longPath, StringBuilder shortPath, uint cchBuffer);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateHardLinkW(string fileName, string existingFileName, IntPtr reserved);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.U1)]
    static extern bool CreateSymbolicLinkW(string symlinkFileName, string targetFileName, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint GetLogicalDrives();
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool DefineDosDeviceW(uint flags, string deviceName, string targetPath);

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

    static bool SetCustomReparsePoint(string dir) {
        using (var h = CreateFileW(dir, 0x40000000 /* GENERIC_WRITE */, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
            if (h.IsInvalid) return false;
            var buf = new byte[28];
            Buffer.BlockCopy(BitConverter.GetBytes((uint)0x0000000A), 0, buf, 0, 4);
            Buffer.BlockCopy(BitConverter.GetBytes((ushort)4), 0, buf, 4, 2);
            Buffer.BlockCopy(Guid.NewGuid().ToByteArray(), 0, buf, 8, 16);
            buf[24] = 0x54; buf[25] = 0x45; buf[26] = 0x53; buf[27] = 0x54;
            uint ret;
            return DeviceIoControl(h, 0x000900A4 /* FSCTL_SET_REPARSE_POINT */, buf, buf.Length, IntPtr.Zero, 0, out ret, IntPtr.Zero);
        }
    }

    static void ClearCustomReparsePoint(string dir) {
        using (var h = CreateFileW(dir, 0x40000000, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
            if (h.IsInvalid) return;
            IntPtr outBuf = Marshal.AllocHGlobal(1024);
            try {
                uint ret;
                if (!DeviceIoControl(h, 0x000900A8 /* FSCTL_GET_REPARSE_POINT */, null, 0, outBuf, 1024, out ret, IntPtr.Zero)) return;
                var del = new byte[24];
                Marshal.Copy(outBuf, del, 0, 24);
                del[4] = 0; del[5] = 0;
                DeviceIoControl(h, 0x000900AC /* FSCTL_DELETE_REPARSE_POINT */, del, 24, IntPtr.Zero, 0, out ret, IntPtr.Zero);
            } finally { Marshal.FreeHGlobal(outBuf); }
        }
    }

    static void SafeRemoveDirLink(string linkPath) {
        if (!Directory.Exists(linkPath)) {
            IntPtr probe = IntPtr.Zero;
            using (var h = CreateFileW(linkPath, 0, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
                if (h.IsInvalid) return;
                probe = h.DangerousGetHandle();
            }
            if (probe == IntPtr.Zero) return;
        }
        // Directory.Delete(path, false) calls Win32 RemoveDirectoryW, which deletes ONLY the junction/symlink itself.
        Directory.Delete(linkPath, false);
    }

    static void RunPathGuardRegression(string baseDir) {
        string lab = Path.Combine(baseDir, "path-guard-lab");
        string realParent = Path.Combine(lab, "real-parent");
        string onlyA = Path.Combine(realParent, "onlyA");
        string onlyB = Path.Combine(realParent, "onlyB");
        string shared = Path.Combine(realParent, "shared");
        string secret = Path.Combine(realParent, "secret-target");
        string longDir = Path.Combine(lab, "very-long-directory-name-for-83-check");
        string deletedTarget = Path.Combine(lab, "deleted-target");
        string juncToSecret = Path.Combine(lab, "junc-to-secret");
        string juncParent = Path.Combine(lab, "junc-parent");
        string brokenJunc = Path.Combine(lab, "broken-junc");
        string customRp = Path.Combine(lab, "custom-rp");
        string projWithJunc = Path.Combine(lab, "proj-with-junc");
        string projWithJuncLink = Path.Combine(projWithJunc, "link-to-secret");
        string projWithCustomRp = Path.Combine(lab, "proj-with-custom-rp");
        string projWithCustomRpChild = Path.Combine(projWithCustomRp, "custom-child");
        string projWithHardLink = Path.Combine(lab, "proj-with-hardlink");
        string hardLinkFile = Path.Combine(projWithHardLink, "hl-secret.txt");
        string tplSrc = Path.Combine(lab, "tpl-src");
        string tplDst = Path.Combine(lab, "tpl-dst");
        string symDirToSecret = Path.Combine(lab, "sym-to-secret");
        string symFileToCred = Path.Combine(tplSrc, "CLAUDE-sym.md");
        bool hasDirSymlink = false, hasFileSymlink = false;
        bool customRpSet = false, customChildRpSet = false;

        foreach (string d in new[] { onlyA, onlyB, shared, secret, longDir, deletedTarget, customRp, projWithJunc, projWithCustomRpChild, projWithHardLink, tplSrc })
            Directory.CreateDirectory(d);

        string secretMarker = Path.Combine(secret, "marker.txt");
        string onlyAMarker = Path.Combine(onlyA, "marker.txt");
        string credFile = Path.Combine(tplSrc, ".credentials.json");
        string safeFile = Path.Combine(tplSrc, "CLAUDE.md");
        string hlCredTemplate = Path.Combine(tplSrc, "CLAUDE-hl.md");
        File.WriteAllText(secretMarker, "secret-v0", new UTF8Encoding(false));
        File.WriteAllText(onlyAMarker, "onlyA-v0", new UTF8Encoding(false));
        File.WriteAllText(credFile, "{\"secret\":\"synthetic\"}", new UTF8Encoding(false));
        File.WriteAllText(safeFile, "# safe template\n", new UTF8Encoding(false));

        try {
            RunCmd("cmd.exe", "/c mklink /J \"" + juncToSecret + "\" \"" + secret + "\"");
            RunCmd("cmd.exe", "/c mklink /J \"" + juncParent + "\" \"" + realParent + "\"");
            RunCmd("cmd.exe", "/c mklink /J \"" + brokenJunc + "\" \"" + deletedTarget + "\"");
            Directory.Delete(deletedTarget, false);
            RunCmd("cmd.exe", "/c mklink /J \"" + projWithJuncLink + "\" \"" + secret + "\"");
            Check(CreateHardLinkW(hardLinkFile, secretMarker, IntPtr.Zero), "failed to create synthetic hardlink fixture");
            Check(CreateHardLinkW(hlCredTemplate, credFile, IntPtr.Zero), "failed to create template hardlink fixture");
            customRpSet = SetCustomReparsePoint(customRp);
            customChildRpSet = SetCustomReparsePoint(projWithCustomRpChild);
            Check(customRpSet && customChildRpSet, "failed to create custom GUID reparse point fixture");

            // Symlinks succeed when elevated or Developer Mode is enabled; record truthfully if OS denies privilege 1314.
            hasDirSymlink = CreateSymbolicLinkW(symDirToSecret, secret, 1 /* SYMBOLIC_LINK_FLAG_DIRECTORY */);
            hasFileSymlink = CreateSymbolicLinkW(symFileToCred, credFile, 0);

            string secretSddlBefore = NtfsSingleWriterEnforcer.CaptureOriginalSddl(secret);
            var leases = new ProjectLeaseManager();
            var receipts = new Receipts();
            var acl = new ProjectAclRecovery(receipts, p => new WindowsProjectAclTree(p));
            Action<ProjectMountRecord, ProjectMountRecord> dryApply = (_, next) => {
                using (var tree = new WindowsProjectAclTree(next.CanonicalPath)) { tree.VerifyTopology(); }
            };

            // 1. Legitimate canonical paths work and enforce single-writer / shared R/O.
            Check(leases.RequestMount(SpaceId.A, onlyA, ProjectAccessMode.ReadWrite, dryApply).Ok, "onlyA mount failed");
            Check(leases.RequestMount(SpaceId.B, onlyB, ProjectAccessMode.ReadWrite, dryApply).Ok, "onlyB mount failed");
            Check(leases.RequestMount(SpaceId.A, shared, ProjectAccessMode.ReadWrite, dryApply).Ok, "shared A R/W failed");
            Check(leases.RequestMount(SpaceId.B, shared, ProjectAccessMode.ReadOnly, dryApply).Ok, "shared B R/O failed");
            var caseSlashConflict = leases.RequestMount(SpaceId.B, shared.ToUpperInvariant() + @"\", ProjectAccessMode.ReadWrite, dryApply);
            Check(!caseSlashConflict.Ok && caseSlashConflict.Code == "WRITE_CONFLICT", "case/trailing-slash alias bypassed write conflict");

            // 2. All unauthorized aliases, junctions, symlinks, custom reparse points, and unconfirmable targets MUST fail closed.
            var rejectedPaths = new List<KeyValuePair<string, string>> {
                new KeyValuePair<string, string>("junction-root", juncToSecret),
                new KeyValuePair<string, string>("junction-ancestor", Path.Combine(juncParent, "secret-target")),
                new KeyValuePair<string, string>("broken-junction", brokenJunc),
                new KeyValuePair<string, string>("custom-reparse", customRp),
                new KeyValuePair<string, string>("dotdot-traversal", onlyA + @"\..\secret-target"),
                new KeyValuePair<string, string>("dot-segment", secret + @"\."),
                new KeyValuePair<string, string>("double-backslash", secret.Replace(@"\secret-target", @"\\secret-target")),
                new KeyValuePair<string, string>("forward-slash", secret.Replace('\\', '/')),
                new KeyValuePair<string, string>("trailing-dot", secret + "."),
                new KeyValuePair<string, string>("trailing-space", secret + " "),
                new KeyValuePair<string, string>("ads-colon", secret + ":stream"),
                new KeyValuePair<string, string>("extended-prefix", @"\\?\" + secret),
                new KeyValuePair<string, string>("device-prefix", @"\\.\" + secret),
                new KeyValuePair<string, string>("unc-loopback", @"\\127.0.0.1\" + secret[0] + @"$\" + secret.Substring(3)),
                new KeyValuePair<string, string>("drive-root", Path.GetPathRoot(secret)),
                new KeyValuePair<string, string>("drive-relative", secret[0] + ":secret-target")
            };
            var shortBuf = new StringBuilder(1024);
            uint shortLen = GetShortPathNameW(longDir, shortBuf, (uint)shortBuf.Capacity);
            bool testedShort83 = shortLen > 0 && !string.Equals(shortBuf.ToString(), longDir, StringComparison.OrdinalIgnoreCase);
            if (testedShort83) rejectedPaths.Add(new KeyValuePair<string, string>("short-83", shortBuf.ToString()));
            if (hasDirSymlink) rejectedPaths.Add(new KeyValuePair<string, string>("dir-symlink", symDirToSecret));

            foreach (var item in rejectedPaths) {
                var r = leases.RequestMount(SpaceId.A, item.Value, ProjectAccessMode.ReadWrite, dryApply);
                Check(!r.Ok && r.Code == "INVALID_PATH", "expected fail-closed INVALID_PATH for " + item.Key + " got " + r.Code);
                Fails(() => acl.Apply(item.Value, "D:P(A;OICI;FA;;;SY)"));
                bool treeRejected = false;
                try { using (var t = new WindowsProjectAclTree(item.Value)) { } }
                catch (IOException) { treeRejected = true; }
                catch (System.ComponentModel.Win32Exception) { treeRejected = true; }
                Check(treeRejected, "WindowsProjectAclTree did not reject " + item.Key);
            }
            Check(!leases.ListProjects().Any(p => string.Equals(p.CanonicalPath, secret, StringComparison.OrdinalIgnoreCase)),
                "secret-target was erroneously registered via alias/reparse path");

            // 3. Internal junction / custom reparse / hardlink inside a project MUST be rejected before any ACL change.
            foreach (string badProj in new[] { projWithJunc, projWithCustomRp, projWithHardLink }) {
                Fails(() => acl.Apply(badProj, "D:P(A;OICI;FA;;;SY)"));
                bool enforcerRejected = false;
                try { NtfsSingleWriterEnforcer.ApplySingleWriterAcl(badProj, SpaceAccountProvisioner.CurrentUserSid(), null, null); }
                catch (IOException) { enforcerRejected = true; }
                Check(enforcerRejected, "NtfsSingleWriterEnforcer did not reject " + Path.GetFileName(badProj));
            }
            Check(!acl.HasPending, "rejected reparse/hardlink project left recovery receipt");
            Check(NtfsSingleWriterEnforcer.CaptureOriginalSddl(secret) == secretSddlBefore, "secret-target ACL changed by rejected operations");

            // 4. Template sync rejects hardlinks/symlinks/junction destinations and allows canonical safe file.
            var hlRes = ProjectLeaseManager.SyncReadOnlyStaticTemplate(hlCredTemplate, tplDst, true);
            Check(!hlRes.Ok && hlRes.Code == "INVALID_PATH", "template sync accepted hard-linked credential file");
            if (hasFileSymlink) {
                var symRes = ProjectLeaseManager.SyncReadOnlyStaticTemplate(symFileToCred, tplDst, true);
                Check(!symRes.Ok && symRes.Code == "INVALID_PATH", "template sync accepted symlinked credential file");
            }
            var juncDstRes = ProjectLeaseManager.SyncReadOnlyStaticTemplate(safeFile, juncToSecret, true);
            Check(!juncDstRes.Ok && juncDstRes.Code == "INVALID_PATH" && !File.Exists(Path.Combine(secret, "CLAUDE.md")),
                "template sync wrote into junction destination");
            var juncAncDstRes = ProjectLeaseManager.SyncReadOnlyStaticTemplate(safeFile, Path.Combine(juncParent, "new-tpl"), true);
            Check(!juncAncDstRes.Ok && juncAncDstRes.Code == "INVALID_PATH" && !Directory.Exists(Path.Combine(realParent, "new-tpl")),
                "template sync created directory through ancestor junction");
            var okTpl = ProjectLeaseManager.SyncReadOnlyStaticTemplate(safeFile, tplDst, true);
            Check(okTpl.Ok && File.Exists(Path.Combine(tplDst, "CLAUDE.md")), "canonical safe template sync failed");

            // 5. Directory identity swap detection (Volume + FileId + CreationTime TOCTOU guard)
            string swapDir = Path.Combine(lab, "swap-dir");
            Directory.CreateDirectory(swapDir);
            var swapMount = leases.RequestMount(SpaceId.A, swapDir, ProjectAccessMode.ReadWrite);
            Check(swapMount.Ok, "initial swapDir mount failed");
            Directory.Delete(swapDir, false);
            System.Threading.Thread.Sleep(25);
            Directory.CreateDirectory(swapDir);
            var swapRead = leases.RequestMount(SpaceId.B, swapDir, ProjectAccessMode.ReadOnly);
            var swapHandoff = leases.ControlledHandoffWriter(swapDir, SpaceId.B, _ => true);
            bool swapRegisterRejected = false;
            try { leases.RegisterProject(swapDir); } catch (IOException) { swapRegisterRejected = true; }
            Check(!swapRead.Ok && swapRead.Code == "IDENTITY_CHANGED", "directory swap not caught on RequestMount");
            Check(!swapHandoff.Ok && swapHandoff.Code == "IDENTITY_CHANGED", "directory swap not caught on Handoff");
            Check(swapRegisterRejected, "directory swap not caught on RegisterProject");

            // 6. HandoffGenerator rejects junction project roots, .git junctions, and .git gitdir redirection files
            string gitReal = Path.Combine(lab, "git-real");
            string gitJuncRoot = Path.Combine(lab, "git-junc-root");
            string gitWithJuncDotGit = Path.Combine(lab, "git-with-junc-dotgit");
            string gitWithFileDotGit = Path.Combine(lab, "git-with-file-dotgit");
            Directory.CreateDirectory(gitReal);
            Directory.CreateDirectory(gitWithJuncDotGit);
            Directory.CreateDirectory(gitWithFileDotGit);
            RunCmd("git.exe", "-C \"" + gitReal + "\" init -q");
            RunCmd("git.exe", "-C \"" + gitReal + "\" config user.name \"Synth\"");
            RunCmd("git.exe", "-C \"" + gitReal + "\" config user.email \"synth@example.invalid\"");
            File.WriteAllText(Path.Combine(gitReal, "a.txt"), "v0\n", new UTF8Encoding(false));
            RunCmd("git.exe", "-C \"" + gitReal + "\" add a.txt");
            RunCmd("git.exe", "-C \"" + gitReal + "\" commit -q -m \"sentinel-commit-xyz\"");
            RunCmd("cmd.exe", "/c mklink /J \"" + gitJuncRoot + "\" \"" + gitReal + "\"");
            RunCmd("cmd.exe", "/c mklink /J \"" + Path.Combine(gitWithJuncDotGit, ".git") + "\" \"" + Path.Combine(gitReal, ".git") + "\"");
            File.WriteAllText(Path.Combine(gitWithFileDotGit, ".git"), "gitdir: " + Path.Combine(gitReal, ".git") + "\n", new UTF8Encoding(false));
            try {
                string okBrief = HandoffGenerator.BuildSanitizedBrief(gitReal, SpaceId.A, SpaceId.B, "s", "n");
                string juncRootBrief = HandoffGenerator.BuildSanitizedBrief(gitJuncRoot, SpaceId.A, SpaceId.B, "s", "n");
                string juncGitBrief = HandoffGenerator.BuildSanitizedBrief(gitWithJuncDotGit, SpaceId.A, SpaceId.B, "s", "n");
                string fileGitBrief = HandoffGenerator.BuildSanitizedBrief(gitWithFileDotGit, SpaceId.A, SpaceId.B, "s", "n");
                Check(okBrief.Contains("sentinel-commit-xyz"), "canonical git handoff missing expected commit");
                Check(juncRootBrief.Contains("rejected unsafe project path") && !juncRootBrief.Contains("sentinel-commit-xyz"),
                    "handoff followed junction project root");
                Check(!juncGitBrief.Contains("sentinel-commit-xyz"), "handoff followed .git junction");
                Check(!fileGitBrief.Contains("sentinel-commit-xyz"), "handoff followed .git gitdir file");
            } finally {
                SafeRemoveDirLink(gitJuncRoot);
                SafeRemoveDirLink(Path.Combine(gitWithJuncDotGit, ".git"));
                Check(Directory.Exists(Path.Combine(gitReal, ".git")), "git link cleanup damaged git-real");
            }

            // 7. Real session-scoped SUBST virtual drive rejection via DefineDosDeviceW (immediately removed & read back)
            uint drives = GetLogicalDrives();
            string substDev = null;
            uint substBit = 0;
            for (int idx = 25; idx >= 12; idx--) {
                uint bit = 1U << idx;
                if ((drives & bit) == 0) { substDev = ((char)('A' + idx)) + ":"; substBit = bit; break; }
            }
            Check(substDev != null, "no free drive letter available for session SUBST verification");
            Check(DefineDosDeviceW(0, substDev, realParent), "DefineDosDeviceW(add) failed");
            bool substVerified = false;
            try {
                string substSecret = substDev + @"\secret-target";
                var substLease = leases.RequestMount(SpaceId.A, substSecret, ProjectAccessMode.ReadWrite);
                bool substTreeRejected = false;
                try { using (var t = new WindowsProjectAclTree(substSecret)) { } } catch (IOException) { substTreeRejected = true; }
                string substBrief = HandoffGenerator.BuildSanitizedBrief(substSecret, SpaceId.A, SpaceId.B, "s", "n");
                Check(!substLease.Ok && substLease.Code == "INVALID_PATH", "SUBST virtual drive was not rejected by ProjectLeaseManager");
                Check(substTreeRejected, "SUBST virtual drive was not rejected by WindowsProjectAclTree");
                Check(substBrief.Contains("rejected unsafe project path"), "SUBST virtual drive was not rejected by HandoffGenerator");
                substVerified = true;
            } finally {
                Check(DefineDosDeviceW(2 | 4 /* DDD_REMOVE_DEFINITION | DDD_EXACT_MATCH_ON_REMOVE */, substDev, realParent),
                    "DefineDosDeviceW(remove) failed");
                Check((GetLogicalDrives() & substBit) == 0, "temporary SUBST drive remained after removal");
            }

            Console.WriteLine(string.Format("PASS path-guard-regression rejected={0} short83={1} customReparse=True symlinksTested={2} identitySwap=True handoffGuards=True substTested={3}",
                rejectedPaths.Count, testedShort83, hasDirSymlink && hasFileSymlink, substVerified));

            // 8. Reserved system/broad-root mount rejection & PsecDefaultDenyPolicy invariants
            string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            string sys32 = Environment.SystemDirectory;
            string progFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string progData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
            string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            string usersRoot = Path.GetDirectoryName(userProfile.TrimEnd('\\'));
            foreach (string reserved in new[] { winDir, sys32, progFiles, progData, usersRoot, userProfile }) {
                if (string.IsNullOrEmpty(reserved) || !Directory.Exists(reserved)) continue;
                var rr = leases.RequestMount(SpaceId.A, reserved, ProjectAccessMode.ReadWrite);
                Check(!rr.Ok && rr.Code == "RESERVED_PATH", "expected RESERVED_PATH for " + reserved + " got " + rr.Code);
                bool regThrew = false;
                try { leases.RegisterProject(reserved); } catch (IOException) { regThrew = true; }
                Check(regThrew, "RegisterProject did not reject reserved root " + reserved);
            }
            string[] detectedDrives = PsecDefaultDenyPolicy.EnumerateLocalDriveRoots();
            Check(detectedDrives.Length >= 1 && detectedDrives.Contains(Path.GetPathRoot(winDir).ToUpperInvariant()),
                "EnumerateLocalDriveRoots missed system drive");
            var plan = PsecDefaultDenyPolicy.BuildDriveRootDefaultDenyPlan(
                detectedDrives, winDir, new[] { onlyA }, new[] { onlyB }, new[] { shared }, new string[0], new[] { secret });
            Check(plan.EnumerateDirs.Length == 0 &&
                plan.DenyDirs.Length == detectedDrives.Length &&
                plan.ReadOnlyDirs.Contains(winDir, StringComparer.OrdinalIgnoreCase) &&
                !plan.ReadWriteDirs.Contains(winDir, StringComparer.OrdinalIgnoreCase),
                "PsecDefaultDenyPolicy plan invariants violated");
            // Policy builder MUST reject: Windows in RW, overlapping RW/RO project, and project overlapping peer/protected root.
            Fails(() => PsecDefaultDenyPolicy.BuildDriveRootDefaultDenyPlan(
                detectedDrives, winDir, new[] { winDir }, new string[0], new string[0], new string[0], null));
            Fails(() => PsecDefaultDenyPolicy.BuildDriveRootDefaultDenyPlan(
                detectedDrives, winDir, new[] { onlyA }, new string[0], new[] { shared }, new[] { shared }, null));
            Fails(() => PsecDefaultDenyPolicy.BuildDriveRootDefaultDenyPlan(
                detectedDrives, winDir, new[] { onlyA }, new string[0], new[] { secret }, new string[0], new[] { secret }));
            Fails(() => PsecDefaultDenyPolicy.BuildDriveRootDefaultDenyPlan(
                detectedDrives, winDir, new[] { onlyA }, new string[0], new[] { winDir }, new string[0], null));

            // Electron-compatible ancestor-split default-deny: non-target drives stay whole-drive denied;
            // target drives enumerate only strict ancestors and deny non-ancestor sibling directories.
            string splitParent = Path.Combine(lab, "split-sim");
            string splitAllowed = Path.Combine(splitParent, "allowed");
            string splitSibling = Path.Combine(splitParent, "sibling-secret");
            Directory.CreateDirectory(splitAllowed);
            Directory.CreateDirectory(splitSibling);
            var ePlan = PsecDefaultDenyPolicy.BuildElectronCompatibleDefaultDenyPlan(
                new[] { @"C:\", Path.GetPathRoot(lab).ToUpperInvariant(), @"Z:\" },
                winDir,
                new[] { splitAllowed },
                new[] { onlyB },
                new string[0],
                new string[0],
                new string[0],
                maxDenyEntries: 65536);
            Check(ePlan.DenyDirs.Contains(@"Z:\", StringComparer.OrdinalIgnoreCase), "ePlan must whole-drive deny non-target drive Z:\\");
            Check(ePlan.DenyDirs.Contains(splitSibling, StringComparer.OrdinalIgnoreCase), "ePlan must deny non-ancestor sibling dir");
            Check(!ePlan.DenyDirs.Contains(splitAllowed, StringComparer.OrdinalIgnoreCase), "ePlan must not deny allowed target dir");
            Check(ePlan.EnumerateDirs.Contains(Path.GetPathRoot(winDir).ToUpperInvariant(), StringComparer.OrdinalIgnoreCase), "ePlan must enumerate system drive root for Node lstat");
            Check(ePlan.EnumerateDirs.Contains(splitParent, StringComparer.OrdinalIgnoreCase), "ePlan must enumerate strict parent of allowed target");
            Check(!ePlan.EnumerateDirs.Contains(splitAllowed, StringComparer.OrdinalIgnoreCase), "ePlan must not enumerate allowed target itself");
            // Fail-closed rule cap guard: exceeding maxDenyEntries must throw IOException rather than silently dropping denied siblings.
            Fails(() => PsecDefaultDenyPolicy.BuildElectronCompatibleDefaultDenyPlan(
                new[] { @"C:\", Path.GetPathRoot(lab).ToUpperInvariant(), @"Z:\" },
                winDir,
                new[] { splitAllowed },
                new[] { onlyB },
                new string[0],
                new string[0],
                new string[0],
                maxDenyEntries: 1));
            Console.WriteLine("PASS default-deny-policy drives=" + string.Join(",", detectedDrives) + " ePlanDeny=" + ePlan.DenyDirs.Length + " ePlanEnum=" + ePlan.EnumerateDirs.Length);
        } finally {
            // Safe cleanup: remove reparse points & hardlinks FIRST without following into targets!
            if (customRpSet) ClearCustomReparsePoint(customRp);
            if (customChildRpSet) ClearCustomReparsePoint(projWithCustomRpChild);
            if (hasDirSymlink) SafeRemoveDirLink(symDirToSecret);
            if (hasFileSymlink && File.Exists(symFileToCred)) File.Delete(symFileToCred);
            foreach (string lnk in new[] { juncToSecret, juncParent, brokenJunc, projWithJuncLink }) SafeRemoveDirLink(lnk);
            if (File.Exists(hardLinkFile)) File.Delete(hardLinkFile);
            if (File.Exists(hlCredTemplate)) File.Delete(hlCredTemplate);
            // Verify link cleanup did NOT follow links and delete target contents!
            Check(File.Exists(secretMarker) && File.ReadAllText(secretMarker, Encoding.UTF8) == "secret-v0",
                "link cleanup damaged secret-target marker!");
            Check(File.Exists(onlyAMarker) && File.ReadAllText(onlyAMarker, Encoding.UTF8) == "onlyA-v0",
                "link cleanup damaged onlyA marker!");
            string copiedTpl = Path.Combine(tplDst, "CLAUDE.md");
            if (File.Exists(copiedTpl)) File.SetAttributes(copiedTpl, FileAttributes.Normal);
            if (Directory.Exists(lab)) {
                foreach (string f in Directory.GetFiles(lab, "*", SearchOption.AllDirectories)) {
                    try { File.SetAttributes(f, FileAttributes.Normal); } catch { }
                }
                Directory.Delete(lab, true);
            }
            Check(!Directory.Exists(lab), "path-guard-lab directory not cleaned");
        }
    }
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

    public static int Main(string[] args) {
        try {
            RunMain(args);
            return 0;
        } catch (Exception ex) {
            Console.Error.WriteLine(ex.GetType().FullName + ": " + ex.Message);
            Console.Error.WriteLine(ex.StackTrace);
            return 1;
        }
    }

    static void RunMain(string[] args) {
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
        RunPathGuardRegression(path);
        Console.WriteLine("PASS backup-before-write, failed handoff, crash retry, replacement check, ACL conflict, inheritance, overlap, move/delete, last unmount and concurrent topology check, and NTFS handle readback.");
    }
}
