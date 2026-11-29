using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;

namespace ClaudeStudio.ControlPlane {
    public sealed class SpaceVaultPayload {
        public string Schema { get; set; }
        public string AccountA { get; set; }
        public string PasswordA { get; set; }
        public string AccountB { get; set; }
        public string PasswordB { get; set; }
        public string UpdatedUtc { get; set; }
    }

    // Pure-C# Win32 Local Standard User Provisioner & DPAPI Vault (ZERO PowerShell dependency).
    // Strictly creates standard users in BUILTIN\Users (S-1-5-32-545) ONLY — never Administrators.
    // Passwords for persistent user spaces are encrypted per-current-user via Windows DPAPI in vault.dat
    // and never written to config.json, logs, or diagnostics.
    public static class SpaceAccountProvisioner {
        const uint USER_PRIV_USER = 1;
        const uint UF_SCRIPT = 0x0001;
        const uint UF_PASSWD_CANT_CHANGE = 0x0040;
        const uint UF_DONT_EXPIRE_PASSWD = 0x10000;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct USER_INFO_1 {
            public string usri1_name;
            public string usri1_password;
            public uint usri1_password_age;
            public uint usri1_priv;
            public string usri1_home_dir;
            public string usri1_comment;
            public uint usri1_flags;
            public string usri1_script_path;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct USER_INFO_1003 {
            public string usri1003_password;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct LOCALGROUP_MEMBERS_INFO_3 {
            public string lgrmi3_domainandname;
        }

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        static extern uint NetUserAdd(string servername, uint level, ref USER_INFO_1 buf, out uint parm_err);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        static extern uint NetUserSetInfo(string servername, string username, uint level, ref USER_INFO_1003 buf, out uint parm_err);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        static extern uint NetUserGetInfo(string servername, string username, uint level, out IntPtr bufptr);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        static extern uint NetUserDel(string servername, string username);

        [DllImport("netapi32.dll")]
        static extern uint NetApiBufferFree(IntPtr buffer);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        static extern uint NetLocalGroupAddMembers(string servername, string groupname, uint level, ref LOCALGROUP_MEMBERS_INFO_3 buf, uint totalentries);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool DeleteProfileW(string lpSidString, string lpProfilePath, string lpComputerName);

        public static bool IsCurrentProcessElevated() {
            using (var id = WindowsIdentity.GetCurrent()) {
                return new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator);
            }
        }

        public static string CurrentUserSid() {
            using (var id = WindowsIdentity.GetCurrent()) {
                return id.User.Value;
            }
        }

        public static bool UserExists(string username) {
            if (string.IsNullOrWhiteSpace(username)) return false;
            IntPtr buf;
            uint res = NetUserGetInfo(null, username, 0, out buf);
            if (res == 0) {
                if (buf != IntPtr.Zero) NetApiBufferFree(buf);
                return true;
            }
            return false;
        }

        public static string ResolveUserSid(string username) {
            var nt = new NTAccount(Environment.MachineName, username);
            return ((SecurityIdentifier)nt.Translate(typeof(SecurityIdentifier))).Value;
        }

        static string GetLocalizedUsersGroupName() {
            var usersSid = new SecurityIdentifier("S-1-5-32-545");
            string full = ((NTAccount)usersSid.Translate(typeof(NTAccount))).Value;
            int idx = full.IndexOf('\\');
            return idx >= 0 ? full.Substring(idx + 1) : full;
        }

        public static bool ValidateSafeAccountName(string name, out string error) {
            error = null;
            if (string.IsNullOrWhiteSpace(name)) { error = "Account name cannot be empty."; return false; }
            string t = name.Trim();
            if (t.Length < 3 || t.Length > 20) { error = "Windows local account name must be 3..20 characters."; return false; }
            foreach (char c in t) {
                if (!char.IsLetterOrDigit(c) && c != '_' && c != '-') {
                    error = "Account name may only contain letters, digits, '_' or '-'.";
                    return false;
                }
            }
            string lower = t.ToLowerInvariant();
            if (lower == "administrator" || lower == "guest" || lower == "system" || lower == "defaultaccount" ||
                string.Equals(t, Environment.UserName, StringComparison.OrdinalIgnoreCase)) {
                error = "Refused to use reserved or current host account name: " + t;
                return false;
            }
            return true;
        }

        public static string GenerateRandomStrongPassword() {
            byte[] bytes = new byte[24];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(bytes);
            return "Aa1!" + Convert.ToBase64String(bytes);
        }

        public static SecureString ToSecureString(string plain) {
            var sec = new SecureString();
            if (plain != null) {
                foreach (char ch in plain) sec.AppendChar(ch);
            }
            sec.MakeReadOnly();
            return sec;
        }

        public static void EnsureStandardSpaceAccount(string username, string password, string comment, bool syncPasswordIfExists, out string userSid, out bool createdNew) {
            string valErr;
            if (!ValidateSafeAccountName(username, out valErr)) throw new ArgumentException(valErr);
            createdNew = false;

            if (!UserExists(username)) {
                var info = new USER_INFO_1 {
                    usri1_name = username,
                    usri1_password = password,
                    usri1_priv = USER_PRIV_USER,
                    usri1_home_dir = null,
                    usri1_comment = comment ?? "Claude Studio Isolated Standard Space",
                    usri1_flags = UF_SCRIPT | UF_PASSWD_CANT_CHANGE | UF_DONT_EXPIRE_PASSWD,
                    usri1_script_path = null
                };
                uint parmErr;
                uint res = NetUserAdd(null, 1, ref info, out parmErr);
                if (res != 0) throw new InvalidOperationException(string.Format("NetUserAdd({0}) failed with Win32/NetApi error {1} (parm={2}).", username, res, parmErr));
                createdNew = true;
            } else if (syncPasswordIfExists) {
                var pwInfo = new USER_INFO_1003 { usri1003_password = password };
                uint parmErr;
                uint res = NetUserSetInfo(null, username, 1003, ref pwInfo, out parmErr);
                if (res != 0) throw new InvalidOperationException(string.Format("NetUserSetInfo({0}) failed with error {1}.", username, res));
            }

            string usersGroup = GetLocalizedUsersGroupName();
            var member = new LOCALGROUP_MEMBERS_INFO_3 { lgrmi3_domainandname = username };
            uint grpRes = NetLocalGroupAddMembers(null, usersGroup, 3, ref member, 1);
            // 0 = OK, 1378 (ERROR_MEMBER_IN_ALIAS) = already member
            if (grpRes != 0 && grpRes != 1378) {
                throw new InvalidOperationException(string.Format("NetLocalGroupAddMembers({0}, {1}) failed with error {2}.", usersGroup, username, grpRes));
            }
            userSid = ResolveUserSid(username);
        }

        public static void DeleteStandardSpaceAccountAndProfile(string username, string knownSid = null) {
            if (string.IsNullOrWhiteSpace(username)) return;
            string sid = knownSid;
            if (string.IsNullOrEmpty(sid)) {
                try { sid = ResolveUserSid(username); } catch { }
            }
            if (!string.IsNullOrEmpty(sid)) {
                try { DeleteProfileW(sid, null, null); } catch { }
            }
            string profDir = Path.Combine(@"C:\Users", username);
            if (Directory.Exists(profDir)) {
                try { Directory.Delete(profDir, true); } catch { }
            }
            if (UserExists(username)) {
                uint delRes = NetUserDel(null, username);
                if (delRes != 0 && delRes != 2221 /* NERR_UserNotFound */) {
                    throw new InvalidOperationException(string.Format("NetUserDel({0}) failed with error {1}.", username, delRes));
                }
            }
        }

        // === DPAPI Per-Current-User Vault ===
        static readonly byte[] VaultEntropy = Encoding.UTF8.GetBytes("ClaudeStudioControlPlane.DPAPI.Vault.v1");

        public static string DefaultVaultPath {
            get {
                string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                return Path.Combine(localApp, "ClaudeStudioControlPlane", "vault.dat");
            }
        }

        public static void SaveVault(SpaceVaultPayload payload, string customPath = null) {
            if (payload == null) throw new ArgumentNullException("payload");
            payload.Schema = "claude-studio-dpapi-vault-v1";
            payload.UpdatedUtc = DateTime.UtcNow.ToString("o");
            string path = string.IsNullOrWhiteSpace(customPath) ? DefaultVaultPath : customPath;
            string dir = Path.GetDirectoryName(Path.GetFullPath(path));
            if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
            byte[] plain = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(payload));
            byte[] enc = ProtectedData.Protect(plain, VaultEntropy, DataProtectionScope.CurrentUser);
            File.WriteAllBytes(path, enc);
        }

        public static SpaceVaultPayload LoadVault(string customPath = null) {
            string path = string.IsNullOrWhiteSpace(customPath) ? DefaultVaultPath : customPath;
            if (!File.Exists(path)) return null;
            try {
                byte[] enc = File.ReadAllBytes(path);
                byte[] plain = ProtectedData.Unprotect(enc, VaultEntropy, DataProtectionScope.CurrentUser);
                return new JavaScriptSerializer().Deserialize<SpaceVaultPayload>(Encoding.UTF8.GetString(plain));
            } catch {
                return null;
            }
        }

        public static void DeleteVault(string customPath = null) {
            string path = string.IsNullOrWhiteSpace(customPath) ? DefaultVaultPath : customPath;
            if (File.Exists(path)) { try { File.Delete(path); } catch { } }
        }
    }
}
