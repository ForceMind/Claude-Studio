using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace ClaudeStudio.ControlPlane {
    // Enforces Layer-0 architectural invariants:
    //  1. Single-Writer lease per verified canonical local directory (fail-closed on reparse points, symlinks, junctions, and path aliases).
    //  2. Controlled writer handoff requires the previous writer space to be stopped/released first.
    //  3. Static template sync is opt-in (default OFF) and hard-blocks all identity/session artifacts and reparse/hardlink bypasses.
    public sealed class ProjectLeaseManager {
        [StructLayout(LayoutKind.Sequential)]
        struct ByHandleFileInfo {
            public uint Attributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
            public uint Volume, SizeHigh, SizeLow, Links, IdHigh, IdLow;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandle(IntPtr hFile, out ByHandleFileInfo info);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern uint GetFinalPathNameByHandleW(IntPtr hFile, StringBuilder path, uint cch, uint flags);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool CloseHandle(IntPtr h);

        static readonly IntPtr InvalidHandle = new IntPtr(-1);
        const uint FileFlagBackupSemantics = 0x02000000;
        const uint FileFlagOpenReparsePoint = 0x00200000;
        const uint ReparsePointAttr = (uint)FileAttributes.ReparsePoint;
        const uint DirectoryAttr = (uint)FileAttributes.Directory;

        // Hard denylist preventing ClaudeDock-style cross-account session / credential contamination.
        static readonly string[] ForbiddenIdentitySegments = {
            ".credentials.json",
            "account-session.json",
            ".pending-oauth.json",
            "oauth-callback.cmd",
            "vault.dat",
            ".claude.json",
            "claude-code-sessions",
            "local-agent-mode-sessions",
            "file-history",
            "projects",
            "plans",
            "todos",
            "tasks",
            "cookies",
            "local storage",
            "session storage",
            "keychain",
            "login data"
        };

        readonly object gate = new object();
        readonly Dictionary<string, ProjectMountRecord> projects = new Dictionary<string, ProjectMountRecord>(StringComparer.OrdinalIgnoreCase);

        static string ValidateLocalPathSyntax(string rawPath, bool allowTrailingSlash) {
            if (string.IsNullOrWhiteSpace(rawPath)) throw new ArgumentException("Project path cannot be empty");
            if (rawPath.Length > 32000) throw new IOException("Path exceeds supported length.");
            foreach (char ch in rawPath) {
                if (ch < 0x20 || ch == '*' || ch == '?' || ch == '"' || ch == '/' || ch == '<' || ch == '>' || ch == '|') {
                    throw new IOException("Rejected non-canonical or unsafe path syntax: " + rawPath);
                }
            }
            if (rawPath.StartsWith(@"\\", StringComparison.Ordinal)) {
                throw new IOException("UNC, device, and extended-prefix paths are rejected: " + rawPath);
            }
            if (rawPath.Length < 3 || !char.IsLetter(rawPath[0]) || rawPath[1] != ':' || rawPath[2] != '\\') {
                throw new IOException("Expected an absolute local drive path: " + rawPath);
            }
            string candidate = rawPath;
            if (allowTrailingSlash && candidate.Length > 3 && candidate.EndsWith(@"\", StringComparison.Ordinal)) {
                candidate = candidate.Substring(0, candidate.Length - 1);
            }
            if (candidate.EndsWith(@"\", StringComparison.Ordinal)) {
                throw new IOException("Drive root or trailing separator path rejected: " + rawPath);
            }
            if (candidate.IndexOf(@"\\", StringComparison.Ordinal) >= 0) {
                throw new IOException("Redundant path separator rejected: " + rawPath);
            }
            string remainder = candidate.Substring(3);
            if (remainder.Length == 0) {
                throw new IOException("Drive root cannot be authorized: " + rawPath);
            }
            string[] segments = remainder.Split('\\');
            foreach (string seg in segments) {
                if (seg.Length == 0 || seg == "." || seg == ".." ||
                    seg.EndsWith(" ", StringComparison.Ordinal) || seg.EndsWith(".", StringComparison.Ordinal) ||
                    seg.IndexOf(':') >= 0) {
                    throw new IOException("Path traversal, stream, or alias segment rejected: " + rawPath);
                }
            }
            string full = Path.GetFullPath(candidate);
            if (!string.Equals(full, candidate, StringComparison.OrdinalIgnoreCase)) {
                throw new IOException("Path did not match normalized local form: " + rawPath);
            }
            return candidate;
        }

        static string VerifyKernelFinalPath(IntPtr handle, string expectedLocalPath) {
            var sb = new StringBuilder(32768);
            uint len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0 /* FILE_NAME_NORMALIZED */);
            if (len == 0 || len >= sb.Capacity) {
                throw new IOException("Unable to confirm kernel target identity (fail-closed): " + expectedLocalPath);
            }
            string resolved = sb.ToString();
            if (resolved.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase) ||
                !resolved.StartsWith(@"\\?\", StringComparison.Ordinal)) {
                throw new IOException("Non-local or unconfirmed kernel target path rejected: " + expectedLocalPath);
            }
            string finalPath = resolved.Substring(4).TrimEnd('\\');
            if (!string.Equals(finalPath, expectedLocalPath, StringComparison.OrdinalIgnoreCase)) {
                throw new IOException("Path alias or ancestor reparse point rejected (target mismatch): " + expectedLocalPath);
            }
            return finalPath;
        }

        static string FormatFileIdentity(ByHandleFileInfo info) {
            return string.Format("{0:X8}:{1:X8}{2:X8}:{3:X8}{4:X8}", info.Volume, info.IdHigh, info.IdLow,
                info.Created.dwHighDateTime, info.Created.dwLowDateTime);
        }

        public static string CanonicalizeDirectoryPath(string rawPath) {
            string ignored;
            return VerifyDirectoryWithIdentity(rawPath, out ignored);
        }

        internal static string VerifyDirectoryWithIdentity(string rawPath, out string identity) {
            string candidate = ValidateLocalPathSyntax(rawPath, true);
            IntPtr h = CreateFileW(candidate, 0, 7 /* R|W|D */, IntPtr.Zero, 3 /* OPEN_EXISTING */,
                FileFlagBackupSemantics | FileFlagOpenReparsePoint, IntPtr.Zero);
            if (h == InvalidHandle) {
                throw new IOException("Directory does not exist or cannot be verified (fail-closed): " + candidate);
            }
            try {
                ByHandleFileInfo info;
                if (!GetFileInformationByHandle(h, out info)) {
                    throw new IOException("Unable to read directory identity (fail-closed): " + candidate);
                }
                if ((info.Attributes & ReparsePointAttr) != 0) {
                    throw new IOException("Reparse point, symlink, or junction rejected: " + candidate);
                }
                if ((info.Attributes & DirectoryAttr) == 0) {
                    throw new IOException("Path is not a directory: " + candidate);
                }
                string finalPath = VerifyKernelFinalPath(h, candidate);
                identity = FormatFileIdentity(info);
                return finalPath;
            } finally {
                CloseHandle(h);
            }
        }

        internal static string VerifyCanonicalLocalFile(string rawPath) {
            string candidate = ValidateLocalPathSyntax(rawPath, false);
            IntPtr h = CreateFileW(candidate, 0, 7 /* R|W|D */, IntPtr.Zero, 3 /* OPEN_EXISTING */,
                FileFlagOpenReparsePoint, IntPtr.Zero);
            if (h == InvalidHandle) {
                throw new IOException("File does not exist or cannot be verified (fail-closed): " + candidate);
            }
            try {
                ByHandleFileInfo info;
                if (!GetFileInformationByHandle(h, out info)) {
                    throw new IOException("Unable to read file identity (fail-closed): " + candidate);
                }
                if ((info.Attributes & ReparsePointAttr) != 0) {
                    throw new IOException("Reparse point or symlink file rejected: " + candidate);
                }
                if ((info.Attributes & DirectoryAttr) != 0) {
                    throw new IOException("Expected a regular file, not a directory: " + candidate);
                }
                if (info.Links != 1) {
                    throw new IOException("Hard-linked file rejected: " + candidate);
                }
                return VerifyKernelFinalPath(h, candidate);
            } finally {
                CloseHandle(h);
            }
        }

        static string EnsureVerifiedTargetDirectory(string rawTargetDir) {
            string candidate = ValidateLocalPathSyntax(rawTargetDir, true);
            // Verify every already-existing ancestor (including broken reparse points) before creating missing subdirectories.
            string probe = candidate;
            while (!string.IsNullOrEmpty(probe) && probe.Length > 3) {
                IntPtr h = CreateFileW(probe, 0, 7, IntPtr.Zero, 3, FileFlagBackupSemantics | FileFlagOpenReparsePoint, IntPtr.Zero);
                if (h != InvalidHandle) {
                    CloseHandle(h);
                    CanonicalizeDirectoryPath(probe);
                    break;
                }
                probe = Path.GetDirectoryName(probe);
            }
            Directory.CreateDirectory(candidate);
            return CanonicalizeDirectoryPath(candidate);
        }

        public ProjectMountRecord RegisterProject(string rawPath, string displayName = null) {
            string identity;
            string canon = VerifyDirectoryWithIdentity(rawPath, out identity);
            string reservedReason;
            if (PsecDefaultDenyPolicy.IsReservedProjectMountPath(canon, null, out reservedReason)) {
                throw new IOException(reservedReason);
            }
            lock (gate) {
                ProjectMountRecord existing;
                if (projects.TryGetValue(canon, out existing)) {
                    if (!string.IsNullOrEmpty(existing.VerifiedDirectoryId) &&
                        !string.Equals(existing.VerifiedDirectoryId, identity, StringComparison.Ordinal)) {
                        throw new IOException("Project directory identity changed on disk (fail-closed): " + canon);
                    }
                    return Clone(existing);
                }
                var rec = new ProjectMountRecord {
                    DisplayName = string.IsNullOrWhiteSpace(displayName) ? Path.GetFileName(canon) : displayName.Trim(),
                    CanonicalPath = canon,
                    VerifiedDirectoryId = identity,
                    WriterSpace = SpaceId.None,
                    SpaceAReadOnly = false,
                    SpaceBReadOnly = false,
                    LastUpdatedUtc = DateTime.UtcNow.ToString("o")
                };
                projects[canon] = rec;
                return Clone(rec);
            }
        }

        public List<ProjectMountRecord> ListProjects() {
            lock (gate) {
                var list = new List<ProjectMountRecord>(projects.Count);
                foreach (var kv in projects) list.Add(Clone(kv.Value));
                return list;
            }
        }

        public LeaseOperationResult RequestMount(SpaceId space, string candidatePath, ProjectAccessMode mode) {
            return RequestMount(space, candidatePath, mode, null);
        }

        internal LeaseOperationResult RequestMount(SpaceId space, string candidatePath, ProjectAccessMode mode, Action<ProjectMountRecord, ProjectMountRecord> apply) {
            if (space != SpaceId.A && space != SpaceId.B) {
                return new LeaseOperationResult { Ok = false, Code = "INVALID_SPACE", Message = "Space must be A or B" };
            }
            string canon, identity;
            try { canon = VerifyDirectoryWithIdentity(candidatePath, out identity); }
            catch (Exception ex) {
                return new LeaseOperationResult { Ok = false, Code = "INVALID_PATH", Message = ex.Message };
            }
            string reservedReason;
            if (PsecDefaultDenyPolicy.IsReservedProjectMountPath(canon, null, out reservedReason)) {
                return new LeaseOperationResult { Ok = false, Code = "RESERVED_PATH", Message = reservedReason, CanonicalPath = canon };
            }

            lock (gate) {
                ProjectMountRecord rec;
                ProjectMountRecord previous;
                if (!projects.TryGetValue(canon, out previous)) {
                    rec = new ProjectMountRecord {
                        DisplayName = Path.GetFileName(canon),
                        CanonicalPath = canon,
                        VerifiedDirectoryId = identity,
                        WriterSpace = SpaceId.None
                    };
                } else {
                    if (!string.IsNullOrEmpty(previous.VerifiedDirectoryId) &&
                        !string.Equals(previous.VerifiedDirectoryId, identity, StringComparison.Ordinal)) {
                        return new LeaseOperationResult {
                            Ok = false,
                            Code = "IDENTITY_CHANGED",
                            Message = "Project directory identity changed since registration (fail-closed): " + canon,
                            CanonicalPath = canon,
                            Holder = previous.WriterSpace
                        };
                    }
                    rec = Clone(previous);
                    rec.VerifiedDirectoryId = identity;
                }

                if (mode == ProjectAccessMode.ReadWrite) {
                    if (rec.WriterSpace != SpaceId.None && rec.WriterSpace != space) {
                        return new LeaseOperationResult {
                            Ok = false,
                            Code = "WRITE_CONFLICT",
                            Message = string.Format("Write conflict: Space {0} already holds single-writer lease on canonical path {1}", rec.WriterSpace, canon),
                            CanonicalPath = canon,
                            Holder = rec.WriterSpace
                        };
                    }
                    rec.WriterSpace = space;
                    if (space == SpaceId.A) rec.SpaceAReadOnly = false;
                    else rec.SpaceBReadOnly = false;
                    rec.LastUpdatedUtc = DateTime.UtcNow.ToString("o");
                    var failed = Commit(previous, rec, apply);
                    if (failed != null) return failed;
                    return new LeaseOperationResult {
                        Ok = true, Code = "OK", Message = "Single-writer R/W lease granted to Space " + space,
                        CanonicalPath = canon, Holder = space
                    };
                }

                if (mode == ProjectAccessMode.ReadOnly) {
                    if (rec.WriterSpace == space) rec.WriterSpace = SpaceId.None;
                    if (space == SpaceId.A) rec.SpaceAReadOnly = true;
                    else rec.SpaceBReadOnly = true;
                    rec.LastUpdatedUtc = DateTime.UtcNow.ToString("o");
                    var failed = Commit(previous, rec, apply);
                    if (failed != null) return failed;
                    return new LeaseOperationResult {
                        Ok = true, Code = "OK", Message = "Read-only R/O mount granted to Space " + space,
                        CanonicalPath = canon, Holder = rec.WriterSpace
                    };
                }

                // Denied / Unmount
                if (rec.WriterSpace == space) rec.WriterSpace = SpaceId.None;
                if (space == SpaceId.A) rec.SpaceAReadOnly = false;
                else rec.SpaceBReadOnly = false;
                rec.LastUpdatedUtc = DateTime.UtcNow.ToString("o");
                var unmountFailed = Commit(previous, rec, apply);
                if (unmountFailed != null) return unmountFailed;
                return new LeaseOperationResult {
                    Ok = true, Code = "OK", Message = "Project unmounted from Space " + space,
                    CanonicalPath = canon, Holder = rec.WriterSpace
                };
            }
        }

        public LeaseOperationResult ControlledHandoffWriter(string candidatePath, SpaceId targetSpace, Func<SpaceId, bool> isSpaceStopped) {
            return ControlledHandoffWriter(candidatePath, targetSpace, isSpaceStopped, null);
        }

        internal LeaseOperationResult ControlledHandoffWriter(string candidatePath, SpaceId targetSpace, Func<SpaceId, bool> isSpaceStopped, Action<ProjectMountRecord, ProjectMountRecord> apply) {
            if (targetSpace != SpaceId.A && targetSpace != SpaceId.B) {
                return new LeaseOperationResult { Ok = false, Code = "INVALID_SPACE", Message = "Target space must be A or B" };
            }
            string canon, identity;
            try { canon = VerifyDirectoryWithIdentity(candidatePath, out identity); }
            catch (Exception ex) {
                return new LeaseOperationResult { Ok = false, Code = "INVALID_PATH", Message = ex.Message };
            }
            string reservedReason;
            if (PsecDefaultDenyPolicy.IsReservedProjectMountPath(canon, null, out reservedReason)) {
                return new LeaseOperationResult { Ok = false, Code = "RESERVED_PATH", Message = reservedReason, CanonicalPath = canon };
            }

            lock (gate) {
                ProjectMountRecord rec;
                if (!projects.TryGetValue(canon, out rec)) {
                    return new LeaseOperationResult { Ok = false, Code = "NOT_REGISTERED", Message = "Project not registered", CanonicalPath = canon };
                }
                if (!string.IsNullOrEmpty(rec.VerifiedDirectoryId) &&
                    !string.Equals(rec.VerifiedDirectoryId, identity, StringComparison.Ordinal)) {
                    return new LeaseOperationResult {
                        Ok = false,
                        Code = "IDENTITY_CHANGED",
                        Message = "Project directory identity changed since registration (fail-closed): " + canon,
                        CanonicalPath = canon,
                        Holder = rec.WriterSpace
                    };
                }
                var previous = rec;
                rec = Clone(previous);
                SpaceId prev = rec.WriterSpace;
                if (prev != SpaceId.None && prev != targetSpace) {
                    if (isSpaceStopped != null && !isSpaceStopped(prev)) {
                        return new LeaseOperationResult {
                            Ok = false,
                            Code = "WRITER_STILL_RUNNING",
                            Message = string.Format("Cannot hand off write lease: stop Space {0} first to release handles cleanly.", prev),
                            CanonicalPath = canon,
                            Holder = prev
                        };
                    }
                    // Demote previous writer to R/O and grant targetSpace R/W
                    if (prev == SpaceId.A) rec.SpaceAReadOnly = true;
                    else rec.SpaceBReadOnly = true;
                }
                rec.WriterSpace = targetSpace;
                if (targetSpace == SpaceId.A) rec.SpaceAReadOnly = false;
                else rec.SpaceBReadOnly = false;
                rec.LastUpdatedUtc = DateTime.UtcNow.ToString("o");
                var failed = Commit(previous, rec, apply);
                if (failed != null) return failed;
                return new LeaseOperationResult {
                    Ok = true,
                    Code = "OK",
                    Message = string.Format("Controlled writer handoff complete: Space {0} -> Space {1}", prev, targetSpace),
                    CanonicalPath = canon,
                    Holder = targetSpace
                };
            }
        }

        LeaseOperationResult Commit(ProjectMountRecord previous, ProjectMountRecord proposal, Action<ProjectMountRecord, ProjectMountRecord> apply) {
            try {
                if (apply != null) apply(previous == null ? null : Clone(previous), Clone(proposal));
            } catch (Exception ex) {
                return new LeaseOperationResult {
                    Code = "ACL_SYNC_FAILED", Message = ex.Message, CanonicalPath = proposal.CanonicalPath,
                    Holder = previous == null ? SpaceId.None : previous.WriterSpace
                };
            }
            projects[proposal.CanonicalPath] = proposal;
            return null;
        }

        public static bool IsForbiddenIdentityPath(string path) {
            if (string.IsNullOrWhiteSpace(path)) return true;
            string norm = path.Replace('/', '\\').ToLowerInvariant();
            string[] parts = norm.Split(new[] { '\\' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string part in parts) {
                if (part == ".env" || part.StartsWith(".env.", StringComparison.Ordinal)) return true;
                foreach (string bad in ForbiddenIdentitySegments) {
                    if (part == bad || part.Contains(bad)) return true;
                }
            }
            return false;
        }

        public static TemplateSyncResult SyncReadOnlyStaticTemplate(string sourceFile, string targetDirectory, bool userExplicitlyOptedIn) {
            if (!userExplicitlyOptedIn) {
                return new TemplateSyncResult {
                    Ok = false,
                    Code = "OPT_IN_REQUIRED",
                    Message = "Static template sync is disabled by default; explicit opt-in is required."
                };
            }
            if (string.IsNullOrWhiteSpace(sourceFile)) {
                return new TemplateSyncResult { Ok = false, Code = "SOURCE_MISSING", Message = "Template source file does not exist." };
            }
            if (IsForbiddenIdentityPath(sourceFile)) {
                return new TemplateSyncResult {
                    Ok = false,
                    Code = "FORBIDDEN_IDENTITY_ARTIFACT",
                    Message = "Blocked: identity/session/credential files can NEVER be synced across spaces."
                };
            }
            string verifiedSource;
            try {
                verifiedSource = VerifyCanonicalLocalFile(sourceFile);
            } catch (Exception ex) {
                string code = !File.Exists(sourceFile) && !Directory.Exists(sourceFile) ? "SOURCE_MISSING" : "INVALID_PATH";
                return new TemplateSyncResult { Ok = false, Code = code, Message = ex.Message };
            }
            string fileName = Path.GetFileName(verifiedSource);
            if (IsForbiddenIdentityPath(verifiedSource) || IsForbiddenIdentityPath(fileName)) {
                return new TemplateSyncResult {
                    Ok = false,
                    Code = "FORBIDDEN_IDENTITY_ARTIFACT",
                    Message = "Blocked: forbidden filename or resolved identity artifact."
                };
            }
            string verifiedTargetDir;
            try {
                verifiedTargetDir = EnsureVerifiedTargetDirectory(targetDirectory);
            } catch (Exception ex) {
                return new TemplateSyncResult { Ok = false, Code = "INVALID_PATH", Message = ex.Message };
            }
            string dest = Path.Combine(verifiedTargetDir, fileName);
            IntPtr existingDest = CreateFileW(dest, 0, 7, IntPtr.Zero, 3, FileFlagBackupSemantics | FileFlagOpenReparsePoint, IntPtr.Zero);
            if (existingDest != InvalidHandle) {
                CloseHandle(existingDest);
                try {
                    VerifyCanonicalLocalFile(dest);
                } catch (Exception ex) {
                    return new TemplateSyncResult { Ok = false, Code = "INVALID_PATH", Message = "Refused unsafe template destination: " + ex.Message };
                }
                File.SetAttributes(dest, FileAttributes.Normal);
            }
            byte[] data = File.ReadAllBytes(verifiedSource);
            File.WriteAllBytes(dest, data);
            File.SetAttributes(dest, FileAttributes.ReadOnly);
            string hash12;
            using (var sha = SHA256.Create()) {
                hash12 = BitConverter.ToString(sha.ComputeHash(data)).Replace("-", "").Substring(0, 12);
            }
            return new TemplateSyncResult {
                Ok = true,
                Code = "OK",
                Message = "Synced read-only static template " + fileName,
                SourceSha256Prefix12 = hash12
            };
        }

        static ProjectMountRecord Clone(ProjectMountRecord r) {
            return new ProjectMountRecord {
                DisplayName = r.DisplayName,
                CanonicalPath = r.CanonicalPath,
                VerifiedDirectoryId = r.VerifiedDirectoryId,
                WriterSpace = r.WriterSpace,
                SpaceAReadOnly = r.SpaceAReadOnly,
                SpaceBReadOnly = r.SpaceBReadOnly,
                LastUpdatedUtc = r.LastUpdatedUtc
            };
        }
    }
}
