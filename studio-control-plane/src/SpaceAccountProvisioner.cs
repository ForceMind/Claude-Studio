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
        public int OwnershipVersion { get; set; }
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
        struct LOCALGROUP_MEMBERS_INFO_0 {
            public IntPtr lgrmi0_sid;
        }

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        static extern uint NetUserAdd(string servername, uint level, ref USER_INFO_1 buf, out uint parm_err);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        static extern uint NetUserGetInfo(string servername, string username, uint level, out IntPtr bufptr);

        [DllImport("samlib.dll")] static extern int SamConnect(IntPtr local, out IntPtr server, uint access, IntPtr attributes);
        [DllImport("samlib.dll")] static extern int SamOpenDomain(IntPtr server, uint access, byte[] domainSid, out IntPtr domain);
        [DllImport("samlib.dll")] static extern int SamOpenUser(IntPtr domain, uint access, uint rid, out IntPtr user);
        [DllImport("samlib.dll")] static extern int SamDeleteUser(IntPtr user);
        [DllImport("samlib.dll")] static extern int SamCloseHandle(IntPtr handle);
        [DllImport("ntdll.dll")] static extern uint RtlNtStatusToDosError(int status);

        static void RequireSam(int status, string action) {
            if (status != 0) throw new System.ComponentModel.Win32Exception((int)RtlNtStatusToDosError(status), action);
        }

        [DllImport("netapi32.dll")]
        static extern uint NetApiBufferFree(IntPtr buffer);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        static extern uint NetLocalGroupAddMembers(string servername, string groupname, uint level, ref LOCALGROUP_MEMBERS_INFO_0 buf, uint totalentries);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool DeleteProfileW(string lpSidString, string lpProfilePath, string lpComputerName);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct USER_INFO_23 {
            public string name, fullName, comment;
            public uint flags;
            public IntPtr sid;
        }

        static string ReadCreatedSid(string username, string receipt) {
            IntPtr buffer;
            uint status = NetUserGetInfo(null, username, 23, out buffer);
            if (status != 0) throw new InvalidOperationException("Cannot verify newly created account: " + status);
            try {
                var info = (USER_INFO_23)Marshal.PtrToStructure(buffer, typeof(USER_INFO_23));
                if (info.comment != receipt || info.sid == IntPtr.Zero)
                    throw new InvalidOperationException("New account creation receipt changed.");
                return new SecurityIdentifier(info.sid).Value;
            } finally { NetApiBufferFree(buffer); }
        }

        [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool GetUserProfileDirectoryW(IntPtr token, StringBuilder directory, ref uint length);

        internal static string ProfileDirectory(IntPtr token) {
            uint length = 0;
            GetUserProfileDirectoryW(token, null, ref length);
            if (length == 0 || length > 32768) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            var directory = new StringBuilder((int)length);
            if (!GetUserProfileDirectoryW(token, directory, ref length))
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            return directory.ToString();
        }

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
            if (res == 2221) return false;
            throw new InvalidOperationException("NetUserGetInfo failed: " + res);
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

        public static string CreateStandardSpaceAccount(string username, string password, string comment) {
            string error;
            if (!ValidateSafeAccountName(username, out error)) throw new ArgumentException(error);
            string receipt = comment + " " + Guid.NewGuid().ToString("N");
            var info = new USER_INFO_1 {
                usri1_name = username, usri1_password = password, usri1_priv = USER_PRIV_USER,
                usri1_comment = receipt, usri1_flags = UF_SCRIPT | UF_PASSWD_CANT_CHANGE | UF_DONT_EXPIRE_PASSWD
            };
            uint parmErr;
            uint result = NetUserAdd(null, 1, ref info, out parmErr);
            if (result != 0) throw new InvalidOperationException("NetUserAdd failed: " + result);
            // Read the one-time creation receipt and SID from the same local SAM record.
            // The comment alone never authorizes adoption, reuse, or uninstall.
            string sid = ReadCreatedSid(username, receipt);
            var identitySid = new SecurityIdentifier(sid);
            try {
                byte[] bytes = new byte[identitySid.BinaryLength];
                identitySid.GetBinaryForm(bytes, 0);
                var pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned);
                try {
                    var member = new LOCALGROUP_MEMBERS_INFO_0 { lgrmi0_sid = pinned.AddrOfPinnedObject() };
                    uint added = NetLocalGroupAddMembers(null, GetLocalizedUsersGroupName(), 0, ref member, 1);
                    if (added != 0 && added != 1378) throw new InvalidOperationException("NetLocalGroupAddMembers failed: " + added);
                } finally { pinned.Free(); }
                return sid;
            } catch {
                DeleteStandardSpaceAccountAndProfile(username, sid);
                throw;
            }
        }

        public static void DeleteStandardSpaceAccountAndProfile(string username, string knownSid) {
            string error;
            if (!ValidateSafeAccountName(username, out error)) throw new InvalidOperationException(error);
            if (string.IsNullOrEmpty(knownSid) || ResolveUserSid(username) != knownSid)
                throw new InvalidOperationException("Account ownership changed before profile removal.");
            var sid = new SecurityIdentifier(knownSid);
            var domainSid = sid.AccountDomainSid;
            if (domainSid == null) throw new InvalidOperationException("Expected a local SAM account.");
            var domainBytes = new byte[domainSid.BinaryLength];
            domainSid.GetBinaryForm(domainBytes, 0);
            uint rid = uint.Parse(knownSid.Substring(knownSid.LastIndexOf('-') + 1), System.Globalization.CultureInfo.InvariantCulture);
            IntPtr server = IntPtr.Zero, domain = IntPtr.Zero, user = IntPtr.Zero;
            try {
                RequireSam(SamConnect(IntPtr.Zero, out server, 0x21 /* connect, lookup domain */, IntPtr.Zero), "SamConnect");
                RequireSam(SamOpenDomain(server, 0x200 /* lookup */, domainBytes, out domain), "SamOpenDomain");
                RequireSam(SamOpenUser(domain, 0x10000 /* DELETE */, rid, out user), "SamOpenUser");
                if (ResolveUserSid(username) != knownSid) throw new InvalidOperationException("Space account identity changed.");
                if (!DeleteProfileW(knownSid, null, null)) {
                    int code = Marshal.GetLastWin32Error();
                    if (code != 2 && code != 3) throw new System.ComponentModel.Win32Exception(code, "DeleteProfileW failed");
                }
                // Keep the handle bound to the original RID, even if the name is concurrently reused.
                RequireSam(SamDeleteUser(user), "SamDeleteUser");
                user = IntPtr.Zero; // successful deletion consumes the SAM handle
            } finally {
                if (user != IntPtr.Zero) SamCloseHandle(user);
                if (domain != IntPtr.Zero) SamCloseHandle(domain);
                if (server != IntPtr.Zero) SamCloseHandle(server);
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
            string tmp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try {
                File.WriteAllBytes(tmp, enc);
                if (File.Exists(path)) File.Replace(tmp, path, null);
                else File.Move(tmp, path);
            } finally { if (File.Exists(tmp)) File.Delete(tmp); }
        }

        public static SpaceVaultPayload LoadVault(string customPath = null) {
            string path = string.IsNullOrWhiteSpace(customPath) ? DefaultVaultPath : customPath;
            if (!File.Exists(path)) return null;
            try {
                byte[] enc = File.ReadAllBytes(path);
                byte[] plain = ProtectedData.Unprotect(enc, VaultEntropy, DataProtectionScope.CurrentUser);
                var vault = new JavaScriptSerializer().Deserialize<SpaceVaultPayload>(Encoding.UTF8.GetString(plain));
                if (vault == null || vault.Schema != "claude-studio-dpapi-vault-v1") throw new InvalidDataException("Unknown vault format.");
                return vault;
            } catch (Exception ex) {
                throw new InvalidDataException("Existing credential vault could not be read.", ex);
            }
        }

        public static void DeleteVault(string customPath = null) {
            string path = string.IsNullOrWhiteSpace(customPath) ? DefaultVaultPath : customPath;
            if (File.Exists(path)) File.Delete(path);
        }
    }
}
