using System;
using System.Collections.Generic;
using System.IO;
using System.Security.AccessControl;
using System.Security.Principal;

namespace ClaudeStudio.ControlPlane {
    // Applies deterministic Windows NTFS single-writer ACLs on an explicitly approved project directory:
    //   - Host + SYSTEM + Administrators: FullControl
    //   - Writer Space OS SID: Modify
    //   - Reader Space OS SID: ReadAndExecute (write attempts fail with OS AccessDenied / error=5)
    //   - ALL APPLICATION PACKAGES (S-1-15-2-1): Modify (actual write permission is intersected with User SID + PSEC!)
    public static class NtfsSingleWriterEnforcer {
        public static string CaptureOriginalSddl(string directoryPath) {
            string verified = ProjectLeaseManager.CanonicalizeDirectoryPath(directoryPath);
            return Directory.GetAccessControl(verified).GetSecurityDescriptorSddlForm(AccessControlSections.Access);
        }

        public static void ApplySingleWriterAcl(string directoryPath, string hostSid, string writerUserSid, string readerUserSid) {
            string verifiedRoot = ProjectLeaseManager.CanonicalizeDirectoryPath(directoryPath);
            // Validate the entire tree before writing any ACL so symlinks, junctions,
            // custom reparse points, and hard links can never cause out-of-scope ACL edits.
            var dirs = new List<string>();
            var files = new List<string>();
            var pending = new Queue<string>();
            pending.Enqueue(verifiedRoot);
            while (pending.Count > 0) {
                string current = pending.Dequeue();
                foreach (string entry in Directory.EnumerateFileSystemEntries(current)) {
                    FileAttributes attr = File.GetAttributes(entry);
                    if ((attr & FileAttributes.ReparsePoint) != 0) {
                        throw new IOException("Refused reparse point in project tree: " + entry);
                    }
                    if ((attr & FileAttributes.Directory) != 0) {
                        string verifiedDir = ProjectLeaseManager.CanonicalizeDirectoryPath(entry);
                        dirs.Add(verifiedDir);
                        pending.Enqueue(verifiedDir);
                    } else {
                        files.Add(ProjectLeaseManager.VerifyCanonicalLocalFile(entry));
                    }
                }
            }

            var acl = CreateProjectAcl(hostSid, writerUserSid, readerUserSid, null);
            Directory.SetAccessControl(verifiedRoot, acl);
            // Legacy fixture entry point. Live project mounts use ProjectAclRecovery.
            foreach (string childDir in dirs) {
                var dSec = Directory.GetAccessControl(childDir);
                dSec.SetAccessRuleProtection(false, false);
                Directory.SetAccessControl(childDir, dSec);
            }
            foreach (string childFile in files) {
                var fSec = File.GetAccessControl(childFile);
                fSec.SetAccessRuleProtection(false, false);
                File.SetAccessControl(childFile, fSec);
            }
        }

        internal static DirectorySecurity CreateProjectAcl(string hostSid, string writerUserSid, string readerUserSid, string otherReaderSid) {
            var acl = new DirectorySecurity();
            acl.SetAccessRuleProtection(true, false);
            foreach (string adminSid in new[] { hostSid, "S-1-5-18", "S-1-5-32-544" }) {
                acl.AddAccessRule(new FileSystemAccessRule(
                    new SecurityIdentifier(adminSid), FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None, AccessControlType.Allow));
            }
            if (!string.IsNullOrEmpty(writerUserSid)) {
                acl.AddAccessRule(new FileSystemAccessRule(
                    new SecurityIdentifier(writerUserSid), FileSystemRights.Modify,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None, AccessControlType.Allow));
            }
            foreach (string reader in new[] { readerUserSid, otherReaderSid }) {
                if (string.IsNullOrEmpty(reader)) continue;
                acl.AddAccessRule(new FileSystemAccessRule(
                    new SecurityIdentifier(reader), FileSystemRights.ReadAndExecute,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None, AccessControlType.Allow));
            }
            acl.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier("S-1-15-2-1"), FileSystemRights.Modify,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None, AccessControlType.Allow));

            return acl;
        }
    }
}
