using System;
using System.Diagnostics;
using System.IO;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32;

namespace ClaudeStudio.ControlPlane {
    public sealed class OfficialClaudeInstallInfo {
        public bool Found { get; set; }
        public string PackageFullName { get; set; }
        public string Version { get; set; }
        public string InstallRoot { get; set; }
        public string AppDir { get; set; }
        public string ClaudeExePath { get; set; }
        public string SourceNote { get; set; }
    }

    // Pure-C# auto-discovery and read-only staging for Official Claude Desktop (ZERO PowerShell dependency).
    // Never modifies WindowsApps ACL or the installed package.
    public static class OfficialClaudeLocator {
        public static OfficialClaudeInstallInfo Discover(string customExeOverride = null) {
            if (!string.IsNullOrWhiteSpace(customExeOverride) && File.Exists(customExeOverride)) {
                string full = Path.GetFullPath(customExeOverride);
                string appDir = Path.GetDirectoryName(full);
                string ver = ReadFileVersion(full);
                return new OfficialClaudeInstallInfo {
                    Found = true,
                    PackageFullName = "Custom(" + Path.GetFileName(full) + ")",
                    Version = ver,
                    InstallRoot = Directory.GetParent(appDir) != null ? Directory.GetParent(appDir).FullName : appDir,
                    AppDir = appDir,
                    ClaudeExePath = full,
                    SourceNote = "Custom user-selected claude.exe"
                };
            }

            // 1. Primary: HKCU MSIX Repository (fast, works both non-elevated and elevated!)
            var fromHkcu = TryDiscoverFromRegistry(Registry.CurrentUser,
                @"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages");
            if (fromHkcu != null) return fromHkcu;

            // 2. Fallback: HKLM AppxAllUserStore
            var fromHklm = TryDiscoverFromAllUsersStore();
            if (fromHklm != null) return fromHklm;

            // 3. Fallback: direct WindowsApps scan (works when elevated)
            try {
                string winApps = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "WindowsApps");
                if (Directory.Exists(winApps)) {
                    string[] dirs = Directory.GetDirectories(winApps, "Claude_*");
                    Array.Sort(dirs, StringComparer.OrdinalIgnoreCase);
                    for (int i = dirs.Length - 1; i >= 0; i--) {
                        string exe = Path.Combine(dirs[i], "app", "claude.exe");
                        if (File.Exists(exe)) {
                            string pkgName = Path.GetFileName(dirs[i]);
                            return new OfficialClaudeInstallInfo {
                                Found = true,
                                PackageFullName = pkgName,
                                Version = ParseMsixVersion(pkgName, exe),
                                InstallRoot = dirs[i],
                                AppDir = Path.Combine(dirs[i], "app"),
                                ClaudeExePath = exe,
                                SourceNote = "WindowsApps MSIX"
                            };
                        }
                    }
                }
            } catch { }

            // 4. Fallback: Classic Squirrel/NSIS per-user install
            try {
                string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                string classic = Path.Combine(localApp, "AnthropicClaude", "claude.exe");
                if (File.Exists(classic)) {
                    return new OfficialClaudeInstallInfo {
                        Found = true,
                        PackageFullName = "AnthropicClaude",
                        Version = ReadFileVersion(classic),
                        InstallRoot = Path.GetDirectoryName(classic),
                        AppDir = Path.GetDirectoryName(classic),
                        ClaudeExePath = classic,
                        SourceNote = "LocalAppData AnthropicClaude"
                    };
                }
            } catch { }

            return new OfficialClaudeInstallInfo {
                Found = false,
                SourceNote = "未自动检测到官方 Claude Desktop，请在“空间与代理设置”中手动指定 claude.exe"
            };
        }

        static OfficialClaudeInstallInfo TryDiscoverFromRegistry(RegistryKey hive, string subKeyPath) {
            try {
                using (var key = hive.OpenSubKey(subKeyPath, false)) {
                    if (key == null) return null;
                    string[] names = key.GetSubKeyNames();
                    Array.Sort(names, StringComparer.OrdinalIgnoreCase);
                    for (int i = names.Length - 1; i >= 0; i--) {
                        if (!names[i].StartsWith("Claude_", StringComparison.OrdinalIgnoreCase)) continue;
                        using (var sub = key.OpenSubKey(names[i], false)) {
                            if (sub == null) continue;
                            string root = sub.GetValue("PackageRootFolder") as string;
                            if (string.IsNullOrEmpty(root)) continue;
                            string exe = Path.Combine(root, "app", "claude.exe");
                            if (File.Exists(exe)) {
                                return new OfficialClaudeInstallInfo {
                                    Found = true,
                                    PackageFullName = names[i],
                                    Version = ParseMsixVersion(names[i], exe),
                                    InstallRoot = root,
                                    AppDir = Path.Combine(root, "app"),
                                    ClaudeExePath = exe,
                                    SourceNote = "Official MSIX (Registry)"
                                };
                            }
                        }
                    }
                }
            } catch { }
            return null;
        }

        static OfficialClaudeInstallInfo TryDiscoverFromAllUsersStore() {
            try {
                using (var key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Appx\AppxAllUserStore\Applications", false)) {
                    if (key == null) return null;
                    foreach (string name in key.GetSubKeyNames()) {
                        if (!name.StartsWith("Claude_", StringComparison.OrdinalIgnoreCase)) continue;
                        using (var sub = key.OpenSubKey(name, false)) {
                            if (sub == null) continue;
                            string manifest = sub.GetValue("Path") as string;
                            if (string.IsNullOrEmpty(manifest)) continue;
                            string root = Path.GetDirectoryName(manifest);
                            string exe = Path.Combine(root, "app", "claude.exe");
                            if (File.Exists(exe)) {
                                return new OfficialClaudeInstallInfo {
                                    Found = true,
                                    PackageFullName = name,
                                    Version = ParseMsixVersion(name, exe),
                                    InstallRoot = root,
                                    AppDir = Path.Combine(root, "app"),
                                    ClaudeExePath = exe,
                                    SourceNote = "Official MSIX (AllUsersStore)"
                                };
                            }
                        }
                    }
                }
            } catch { }
            return null;
        }

        static string ParseMsixVersion(string pkgFullName, string exePath) {
            if (!string.IsNullOrEmpty(pkgFullName)) {
                string[] parts = pkgFullName.Split('_');
                if (parts.Length >= 2 && !string.IsNullOrEmpty(parts[1])) return parts[1];
            }
            return ReadFileVersion(exePath);
        }

        static string ReadFileVersion(string exePath) {
            try {
                var vi = FileVersionInfo.GetVersionInfo(exePath);
                if (!string.IsNullOrEmpty(vi.ProductVersion)) return vi.ProductVersion;
                if (!string.IsNullOrEmpty(vi.FileVersion)) return vi.FileVersion;
            } catch { }
            return "unknown";
        }

        // Stages a read-only copy of official Claude Desktop `app\` with deterministic RX ACLs for Space A, Space B,
        // and ALL APPLICATION PACKAGES (S-1-15-2-1), leaving WindowsApps untouched.
        // Reuses cached copy when marker matches so subsequent persistent launches are instantaneous!
        public static string StageAppReadOnly(OfficialClaudeInstallInfo info, string stageDir, string hostSid, string sidA, string sidB, bool forceRebuild) {
            if (info == null || !info.Found || !Directory.Exists(info.AppDir)) {
                throw new DirectoryNotFoundException("Official Claude Desktop app directory not found.");
            }
            string markerPath = Path.Combine(stageDir, ".studio-stage-marker.txt");
            string expectedMarker = (info.PackageFullName ?? "") + "|" + (info.Version ?? "") + "|" + sidA + "|" + sidB;
            string stagedExe = Path.Combine(stageDir, "claude.exe");

            if (!forceRebuild && File.Exists(stagedExe) && File.Exists(markerPath)) {
                try {
                    string cur = File.ReadAllText(markerPath, Encoding.UTF8).Trim();
                    if (string.Equals(cur, expectedMarker, StringComparison.Ordinal)) {
                        ApplyReadOnlyStageAcl(stageDir, hostSid, sidA, sidB);
                        return stagedExe;
                    }
                } catch { }
            }

            if (forceRebuild && Directory.Exists(stageDir)) {
                try { Directory.Delete(stageDir, true); } catch { }
            }

            Directory.CreateDirectory(stageDir);
            ApplyReadOnlyStageAcl(stageDir, hostSid, sidA, sidB);

            var psi = new ProcessStartInfo {
                FileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "robocopy.exe"),
                Arguments = string.Format("\"{0}\" \"{1}\" /E /R:1 /W:1 /MT:8 /NFL /NDL /NJH /NJS /NC /NS", info.AppDir, stageDir),
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true
            };
            using (var p = Process.Start(psi)) {
                p.StandardOutput.ReadToEnd();
                p.StandardError.ReadToEnd();
                p.WaitForExit(120000);
                if (p.ExitCode >= 8) {
                    throw new InvalidOperationException("Failed to stage official Claude Desktop app directory (robocopy exit=" + p.ExitCode + ").");
                }
            }

            if (!File.Exists(stagedExe)) {
                throw new FileNotFoundException("Staged claude.exe missing after copy: " + stagedExe);
            }
            ApplyReadOnlyStageAcl(stageDir, hostSid, sidA, sidB);
            File.WriteAllText(markerPath, expectedMarker, new UTF8Encoding(false));
            return stagedExe;
        }

        static void ApplyReadOnlyStageAcl(string stageDir, string hostSid, string sidA, string sidB) {
            var acl = new DirectorySecurity();
            acl.SetAccessRuleProtection(true, false);
            foreach (string s in new[] { hostSid, "S-1-5-18", "S-1-5-32-544" }) {
                acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(s), FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
            }
            foreach (string s in new[] { sidA, sidB, "S-1-15-2-1" }) {
                if (string.IsNullOrEmpty(s)) continue;
                acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(s), FileSystemRights.ReadAndExecute,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
            }
            Directory.SetAccessControl(stageDir, acl);
        }
    }
}
