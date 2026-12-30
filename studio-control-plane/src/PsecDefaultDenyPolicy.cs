using System;
using System.Collections.Generic;
using System.IO;
using System.Text.RegularExpressions;

namespace ClaudeStudio.ControlPlane {
    // Pure, deterministic policy builder for drive-root default-deny PSEC configurations.
    // Not enabled by default in ordinary product builds until explicitly opted in / approved.
    internal sealed class PsecFilesystemPlan {
        public string[] ReadWriteDirs { get; set; }
        public string[] ReadOnlyDirs { get; set; }
        public string[] DenyDirs { get; set; }
        public string[] EnumerateDirs { get; set; }
    }

    internal static class PsecDefaultDenyPolicy {
        static readonly Regex DriveRootPattern = new Regex(@"\A[A-Za-z]:\\\z", RegexOptions.CultureInvariant);

        public static string[] EnumerateLocalDriveRoots() {
            var roots = new List<string>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var drive in DriveInfo.GetDrives()) {
                if (drive.DriveType != DriveType.Fixed &&
                    drive.DriveType != DriveType.Removable &&
                    drive.DriveType != DriveType.Ram) {
                    continue;
                }
                string root = (drive.Name ?? "").Trim();
                if (!DriveRootPattern.IsMatch(root)) continue;
                string upper = root.ToUpperInvariant();
                if (seen.Add(upper)) roots.Add(upper);
            }
            roots.Sort(StringComparer.OrdinalIgnoreCase);
            return roots.ToArray();
        }

        static string NormalizeNoTrailingSlash(string path) {
            return string.IsNullOrWhiteSpace(path) ? null : path.Trim().TrimEnd('\\');
        }

        static bool SameOrDescendant(string path, string ancestor) {
            if (string.IsNullOrEmpty(path) || string.IsNullOrEmpty(ancestor)) return false;
            string p = NormalizeNoTrailingSlash(path);
            string a = NormalizeNoTrailingSlash(ancestor);
            if (string.Equals(p, a, StringComparison.OrdinalIgnoreCase)) return true;
            return p.StartsWith(a + "\\", StringComparison.OrdinalIgnoreCase);
        }

        static bool OverlapsEitherWay(string left, string right) {
            return SameOrDescendant(left, right) || SameOrDescendant(right, left);
        }

        // Prevents authorizing OS roots, Program Files, top-level Users/ProgramData/UserProfile roots,
        // or space profile/work roots as project mounts (which would punch broad holes through drive-root fs_deny).
        public static bool IsReservedProjectMountPath(string canonicalPath, string[] spaceProtectedRoots, out string reason) {
            reason = null;
            if (string.IsNullOrWhiteSpace(canonicalPath)) {
                reason = "Project path is empty.";
                return true;
            }
            string norm = NormalizeNoTrailingSlash(canonicalPath);
            if (norm.Length <= 2 || DriveRootPattern.IsMatch(canonicalPath)) {
                reason = "Drive roots cannot be mounted as projects.";
                return true;
            }

            string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            string progFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string progFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string progData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
            string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string usersRoot = !string.IsNullOrEmpty(userProfile) ? Path.GetDirectoryName(NormalizeNoTrailingSlash(userProfile)) : null;

            foreach (string tree in new[] { winDir, progFiles, progFilesX86 }) {
                if (!string.IsNullOrEmpty(tree) && SameOrDescendant(norm, tree)) {
                    reason = "System runtime or Program Files directory cannot be mounted as a project: " + norm;
                    return true;
                }
            }

            foreach (string exactRoot in new[] { progData, usersRoot, userProfile, appData, localAppData, Path.GetTempPath() }) {
                if (string.IsNullOrEmpty(exactRoot)) continue;
                if (string.Equals(norm, NormalizeNoTrailingSlash(exactRoot), StringComparison.OrdinalIgnoreCase)) {
                    reason = "Broad system or user root directory cannot be mounted as a project: " + norm;
                    return true;
                }
            }

            if (spaceProtectedRoots != null) {
                foreach (string protectedRoot in spaceProtectedRoots) {
                    if (string.IsNullOrEmpty(protectedRoot)) continue;
                    if (OverlapsEitherWay(norm, protectedRoot)) {
                        reason = "Project path overlaps a managed space profile or work directory: " + norm;
                        return true;
                    }
                }
            }

            return false;
        }

        public static PsecFilesystemPlan BuildDriveRootDefaultDenyPlan(
            string[] denyDriveRoots,
            string windowsDir,
            string[] spaceWorkRwDirs,
            string[] spaceSystemRoDirs,
            string[] projectRwDirs,
            string[] projectRoDirs,
            string[] spaceProtectedRoots) {

            string[] roots = (denyDriveRoots != null && denyDriveRoots.Length > 0)
                ? denyDriveRoots
                : EnumerateLocalDriveRoots();
            if (roots.Length == 0) throw new InvalidOperationException("No local drive roots found for default-deny policy.");

            var verifiedDeny = new List<string>();
            var denySeen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string r in roots) {
                if (string.IsNullOrEmpty(r) || !DriveRootPattern.IsMatch(r)) {
                    throw new IOException("Expected a local drive root in default-deny policy: " + r);
                }
                string upper = r.ToUpperInvariant();
                if (denySeen.Add(upper)) verifiedDeny.Add(upper);
            }
            verifiedDeny.Sort(StringComparer.OrdinalIgnoreCase);

            string verifiedWin = ProjectLeaseManager.CanonicalizeDirectoryPath(
                string.IsNullOrWhiteSpace(windowsDir) ? Environment.GetFolderPath(Environment.SpecialFolder.Windows) : windowsDir);

            var rw = new List<string>();
            var rwSeen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var ro = new List<string>();
            var roSeen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            Action<string> addRo = dir => {
                string v = ProjectLeaseManager.CanonicalizeDirectoryPath(dir);
                if (roSeen.Add(v)) ro.Add(v);
            };
            Action<string> addRw = dir => {
                string v = ProjectLeaseManager.CanonicalizeDirectoryPath(dir);
                if (SameOrDescendant(v, verifiedWin)) {
                    throw new IOException("Windows system directory cannot be added to fs_read_write: " + v);
                }
                if (rwSeen.Add(v)) rw.Add(v);
            };

            addRo(verifiedWin);
            if (spaceSystemRoDirs != null) {
                foreach (string d in spaceSystemRoDirs) {
                    if (!string.IsNullOrWhiteSpace(d)) addRo(d);
                }
            }
            if (spaceWorkRwDirs != null) {
                foreach (string d in spaceWorkRwDirs) {
                    if (!string.IsNullOrWhiteSpace(d)) addRw(d);
                }
            }

            var verifiedProjRw = new List<string>();
            if (projectRwDirs != null) {
                foreach (string d in projectRwDirs) {
                    if (string.IsNullOrWhiteSpace(d)) continue;
                    string v = ProjectLeaseManager.CanonicalizeDirectoryPath(d);
                    string reason;
                    if (IsReservedProjectMountPath(v, spaceProtectedRoots, out reason)) {
                        throw new IOException(reason);
                    }
                    verifiedProjRw.Add(v);
                    addRw(v);
                }
            }

            if (projectRoDirs != null) {
                foreach (string d in projectRoDirs) {
                    if (string.IsNullOrWhiteSpace(d)) continue;
                    string v = ProjectLeaseManager.CanonicalizeDirectoryPath(d);
                    string reason;
                    if (IsReservedProjectMountPath(v, spaceProtectedRoots, out reason)) {
                        throw new IOException(reason);
                    }
                    foreach (string w in verifiedProjRw) {
                        if (OverlapsEitherWay(v, w)) {
                            throw new IOException("Read-only project overlaps a read-write project in the same space: " + v);
                        }
                    }
                    addRo(v);
                }
            }

            return new PsecFilesystemPlan {
                ReadWriteDirs = rw.ToArray(),
                ReadOnlyDirs = ro.ToArray(),
                DenyDirs = verifiedDeny.ToArray(),
                EnumerateDirs = new string[0]
            };
        }

        // Electron / Node.js fs.realpathSync calls lstat() on every ancestor from drive root ('C:\')
        // down to app.asar / userdata / mounted projects. Under PSEC 1.1, putting 'C:\' itself in fs_deny
        // overrides fs_enumerate on exact path 'C:\' and breaks Electron startup with EPERM lstat 'C:\'.
        // This policy keeps whole-drive fs_deny on every local drive without allowed targets (e.g. D:\, E:\, F:\),
        // and on drives with allowed targets places only the exact strict ancestor chain in fs_enumerate while
        // denying all non-ancestor sibling directories at each ancestor level (skipping reparse points and OS Hidden+System dirs).
        public const int MaxSplitDenyEntries = 4096;

        public static PsecFilesystemPlan BuildElectronCompatibleDefaultDenyPlan(
            string[] denyDriveRoots,
            string windowsDir,
            string[] spaceWorkRwDirs,
            string[] spaceSystemRoDirs,
            string[] projectRwDirs,
            string[] projectRoDirs,
            string[] spaceProtectedRoots,
            int maxDenyEntries = MaxSplitDenyEntries) {

            var basePlan = BuildDriveRootDefaultDenyPlan(
                denyDriveRoots, windowsDir, spaceWorkRwDirs, spaceSystemRoDirs,
                projectRwDirs, projectRoDirs, spaceProtectedRoots);

            var allowedTargets = new List<string>();
            allowedTargets.AddRange(basePlan.ReadOnlyDirs);
            allowedTargets.AddRange(basePlan.ReadWriteDirs);

            // Compute exact strict ancestors of every allowed target (excluding the targets themselves).
            var ancestorSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var targetSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string t in allowedTargets) {
                if (string.IsNullOrWhiteSpace(t)) continue;
                string normTarget = NormalizeNoTrailingSlash(t);
                targetSet.Add(normTarget);
                string cur = Path.GetDirectoryName(normTarget);
                while (!string.IsNullOrEmpty(cur)) {
                    string key = cur.Length <= 3 ? cur.ToUpperInvariant() : NormalizeNoTrailingSlash(cur);
                    ancestorSet.Add(key);
                    string next = Path.GetDirectoryName(cur);
                    if (string.Equals(next, cur, StringComparison.OrdinalIgnoreCase)) break;
                    cur = next;
                }
            }

            // Do not split-enumerate inside an already-allowed target subtree.
            var enumAncestors = new List<string>();
            foreach (string a in ancestorSet) {
                bool insideAllowed = false;
                foreach (string t in targetSet) {
                    if (SameOrDescendant(a, t)) { insideAllowed = true; break; }
                }
                if (!insideAllowed) enumAncestors.Add(a);
            }
            enumAncestors.Sort(StringComparer.OrdinalIgnoreCase);
            var enumSet = new HashSet<string>(enumAncestors, StringComparer.OrdinalIgnoreCase);

            var splitDeny = new List<string>();
            var denySeen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            // Any mounted local drive root NOT in enumSet gets whole-drive fs_deny!
            foreach (string driveRoot in basePlan.DenyDirs) {
                if (!enumSet.Contains(driveRoot)) {
                    if (denySeen.Add(driveRoot)) splitDeny.Add(driveRoot);
                }
            }

            // For each enumerated ancestor directory, deny every direct sibling subdirectory that is neither
            // another enumerated ancestor nor an allowed target (skipping NTFS reparse points & Hidden+System dirs).
            foreach (string anc in enumAncestors) {
                string parentPath = anc.Length == 2 && anc[1] == ':' ? anc + "\\" : anc;
                string[] children;
                try { children = Directory.GetDirectories(parentPath); }
                catch (Exception ex) {
                    throw new IOException("无法枚举上级目录，已中止构建文件隔离策略。请检查目录是否存在及读取权限后重试。", ex);
                }
                foreach (string sub in children) {
                    string normSub = NormalizeNoTrailingSlash(sub);
                    if (enumSet.Contains(normSub) || targetSet.Contains(normSub)) continue;
                    FileAttributes attrs;
                    try { attrs = File.GetAttributes(sub); }
                    catch (Exception ex) {
                        throw new IOException("无法读取目录属性，已中止构建文件隔离策略。请检查目录是否存在及读取权限后重试。", ex);
                    }
                    if ((attrs & FileAttributes.ReparsePoint) != 0) continue;
                    if ((attrs & (FileAttributes.System | FileAttributes.Hidden)) == (FileAttributes.System | FileAttributes.Hidden)) continue;
                    if (denySeen.Add(normSub)) {
                        if (maxDenyEntries > 0 && splitDeny.Count >= maxDenyEntries) {
                            throw new IOException("Ancestor-split default-deny exceeded safe rule limit (" + maxDenyEntries + ") under: " + parentPath);
                        }
                        splitDeny.Add(normSub);
                    }
                }
            }
            splitDeny.Sort(StringComparer.OrdinalIgnoreCase);

            return new PsecFilesystemPlan {
                ReadWriteDirs = basePlan.ReadWriteDirs,
                ReadOnlyDirs = basePlan.ReadOnlyDirs,
                DenyDirs = splitDeny.ToArray(),
                EnumerateDirs = enumAncestors.ToArray()
            };
        }
    }
}
