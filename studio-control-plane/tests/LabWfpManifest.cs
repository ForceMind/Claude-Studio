using System;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace ClaudeStudio.ControlPlane {
    // Compiled only into the integration test build. The caller owns the ACL lease
    // and supplies an administrator-protected directory for these receipts.
    public sealed partial class RealDesktopPsecBackend {
        readonly string labManifestDirectory;
        string[] labDeniedDirectories;
        string[] labDefaultDenyRoots;
        string[] labExtraReadOnly;

        // Only the fixed, per-run fixtures can be selected. Never accept an arbitrary path.
        public void SetLabDenials(string nonce, bool childGrant = false) {
            if (labManifestDirectory == null || !System.Text.RegularExpressions.Regex.IsMatch(nonce, @"\A[0-9a-f]{32}\z"))
                throw new ArgumentException("Bad deny fixture.");
            string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
                "ClaudeStudioPrivacy-" + nonce + "-");
            var paths = childGrant ? new[] { root + "parent" } :
                new[] { root + "denied", root + "deniedB", Path.Combine(root + "shared", "protected") };
            foreach (string path in paths) {
                if (!Directory.Exists(path) || (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0 ||
                    !File.Exists(Path.Combine(path, "privacy-" + nonce + ".test")))
                    throw new InvalidDataException("Expected a synthetic deny fixture.");
            }
            labDeniedDirectories = paths;
        }

        public void SetLabDriveRootDefaultDeny(string nonce, string[] denyRoots, string[] extraReadOnly, bool allowUnmountedProbe = false) {
            if (labManifestDirectory == null || !System.Text.RegularExpressions.Regex.IsMatch(nonce, @"\A[0-9a-f]{32}\z"))
                throw new ArgumentException("Bad default-deny lab nonce.");
            string[] roots = (denyRoots != null && denyRoots.Length > 0)
                ? denyRoots
                : PsecDefaultDenyPolicy.EnumerateLocalDriveRoots();
            if (roots.Length == 0) throw new ArgumentException("Expected drive roots to deny.");
            foreach (string root in roots) {
                if (string.IsNullOrEmpty(root) || !System.Text.RegularExpressions.Regex.IsMatch(root, @"\A[A-Za-z]:\\\z") ||
                    (!allowUnmountedProbe && !Directory.Exists(root)))
                    throw new InvalidDataException("Expected a local drive root: " + root);
            }
            if (extraReadOnly != null) {
                foreach (string ro in extraReadOnly) ProjectLeaseManager.CanonicalizeDirectoryPath(ro);
            }
            labDefaultDenyRoots = roots;
            labExtraReadOnly = extraReadOnly;
        }

        public static string[] GetLabLocalDriveRoots() {
            return PsecDefaultDenyPolicy.EnumerateLocalDriveRoots();
        }

        partial void GetLabDeniedDirectories(ref string[] directories) { directories = labDeniedDirectories; }

        partial void ApplyLabPsecOverrides(ref System.Collections.Generic.List<string> roList,
            ref System.Collections.Generic.List<string> enumAncestors, ref string[] denied) {
            if (labDefaultDenyRoots == null) return;
            if (labExtraReadOnly != null) {
                foreach (string ro in labExtraReadOnly) roList.Add(ProjectLeaseManager.CanonicalizeDirectoryPath(ro));
            }
            enumAncestors = null;
            denied = labDefaultDenyRoots;
        }

        public static bool VerifyLabProjectAclRejected(string path, string hostSid, string writerSid, string readerSid) {
            var recovery = new ProjectAclRecovery(new RegistryAclReceipts(), p => new WindowsProjectAclTree(p));
            var acl = NtfsSingleWriterEnforcer.CreateProjectAcl(hostSid, writerSid, null, readerSid);
            WindowsProjectAclTree.MarkManaged(acl);
            string sddl = acl.GetSecurityDescriptorSddlForm(System.Security.AccessControl.AccessControlSections.Access);
            try {
                recovery.Apply(path, sddl);
                return false;
            } catch (IOException) {
                return true;
            } catch (System.ComponentModel.Win32Exception) {
                return true;
            }
        }

        public static bool HasPendingLabProjectAclReceipts() {
            return new ProjectAclRecovery(new RegistryAclReceipts(), p => new WindowsProjectAclTree(p)).HasPending;
        }

        public RealDesktopPsecBackend(RealDesktopSpaceSpec a, RealDesktopSpaceSpec b, string helperBinDir,
            string upstreamHost, int upstreamPort, bool zeroEgress, UpstreamHealthProbeConfig probe,
            string manifestDirectory)
            : this(a, b, helperBinDir, upstreamHost, upstreamPort, zeroEgress,
                ValidateLabConfig(upstreamHost, upstreamPort, probe, manifestDirectory)) {
            labManifestDirectory = manifestDirectory;
        }

        static UpstreamHealthProbeConfig ValidateLabConfig(string host, int port,
            UpstreamHealthProbeConfig probe, string directory) {
            if (host != "127.0.0.1" || port == 10810 || probe == null ||
                probe.TargetHost != "studio-tls-synth.test" || probe.HttpTargetHost != "studio-http-synth.test" ||
                !Directory.Exists(directory) || Directory.GetFileSystemEntries(directory).Length != 0)
                throw new InvalidOperationException("Invalid loopback fixture or manifest directory.");
            return probe;
        }

        public sealed class LabRuleReceipt {
            public string Space { get; set; }
            public Guid Sublayer { get; set; }
            public Guid[] Keys { get; set; }
            public string ContainerSid { get; set; }
            public ushort Port { get; set; }
            public ushort Weight { get; set; }
        }

        partial void RecordLabRulesBeforeInstall(SpaceId space, Slot slot) {
            if (labManifestDirectory == null) return;
            var record = new LabRuleReceipt { Space = space.ToString(), Sublayer = slot.WfpSub,
                Keys = slot.WfpKeys, ContainerSid = slot.ContainerSid, Port = (ushort)slot.ProxyPort,
                Weight = slot.WfpWeight };
            string destination = Path.Combine(labManifestDirectory, space + ".json");
            // InstallStatic runs only after the complete receipt has been flushed and renamed.
            byte[] bytes = Encoding.UTF8.GetBytes(json.Serialize(record));
            using (var f = new FileStream(destination + ".new", FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                f.Write(bytes, 0, bytes.Length);
                f.Flush(true);
            }
            File.Move(destination + ".new", destination);
        }

        static LabRuleReceipt ReadLabReceipt(string directory, SpaceId id) {
            var record = new JavaScriptSerializer().Deserialize<LabRuleReceipt>(
                File.ReadAllText(Path.Combine(directory, id + ".json"), Encoding.UTF8));
            if (record == null || record.Space != id.ToString() || record.Keys == null ||
                record.Keys.Length != 5 || record.Sublayer == Guid.Empty || record.Port == 10810 ||
                string.IsNullOrEmpty(record.ContainerSid) || !record.ContainerSid.StartsWith("S-1-15-2-", StringComparison.Ordinal))
                throw new InvalidDataException("Invalid WFP lab receipt.");
            return record;
        }

        public static bool VerifyLabRules(string directory, SpaceId space, bool exceptionOpen) {
            var r = ReadLabReceipt(directory, space);
            StudioLabWfp.VerifyStatic(r.Sublayer, r.Keys, r.ContainerSid, r.Port, r.Weight, exceptionOpen);
            return true;
        }

        public static void RecoverLabRules(string directory) {
            foreach (var space in new[] { SpaceId.A, SpaceId.B }) {
                if (!File.Exists(Path.Combine(directory, space + ".json"))) continue;
                var r = ReadLabReceipt(directory, space);
                try {
                    StudioLabWfp.VerifyStaticAbsent(r.Sublayer, r.Keys, r.ContainerSid, r.Port);
                } catch (IOException) {
                    // RemoveStatic checks the full identity and membership of surviving
                    // filters inside one transaction; it refuses a live dynamic exception.
                    StudioLabWfp.RemoveStatic(r.Sublayer, r.Keys, r.ContainerSid, r.Port, r.Weight);
                }
                StudioLabWfp.VerifyStaticAbsent(r.Sublayer, r.Keys, r.ContainerSid, r.Port);
                if (StudioLabWfp.CountFiltersReferencingPackage(r.ContainerSid) != 0)
                    throw new IOException("Residual PSEC filters for the lab identity.");
            }
        }
    }
}
