using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace ClaudeStudio.ControlPlane {
    internal sealed class WindowsProjectAclTree : IProjectAclTree {
        const uint Dacl = 4, Protected = 0x80000000, Unprotected = 0x20000000;
        const uint BackupAndOpenReparse = 0x02200000, MaximumAllowed = 0x02000000;
        const uint FileObject = 1;
        static readonly SecurityIdentifier MountMarker = new SecurityIdentifier(WellKnownSidType.NullSid, null);

        [StructLayout(LayoutKind.Sequential)]
        struct FileInfoByHandle {
            public uint Attributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
            public uint Volume, SizeHigh, SizeLow, Links, IdHigh, IdLow;
        }

        [StructLayout(LayoutKind.Explicit, Size = 24)]
        struct FileId {
            [FieldOffset(0)] public uint Size;
            [FieldOffset(4)] public int Type;
            [FieldOffset(8)] public long Id;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct FileGenericAccess { public uint Read, Write, Execute, All; }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern SafeFileHandle OpenFileById(SafeFileHandle volumeHint, ref FileId id, uint access, uint share, IntPtr sa, uint flags);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfoByHandle info);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, uint length, uint flags);
        [DllImport("kernel32.dll")]
        static extern IntPtr LocalFree(IntPtr value);
        [DllImport("advapi32.dll")]
        static extern uint GetSecurityInfo(SafeFileHandle handle, uint type, uint flags, IntPtr owner, IntPtr group, IntPtr dacl,
            IntPtr sacl, out IntPtr descriptor);
        [DllImport("advapi32.dll")]
        static extern uint SetSecurityInfo(SafeFileHandle handle, uint type, uint flags, IntPtr owner, IntPtr group, byte[] acl, IntPtr sacl);
        [DllImport("advapi32.dll")]
        static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool CreatePrivateObjectSecurityEx(byte[] parent, byte[] creator, out IntPtr descriptor, IntPtr type,
            bool container, uint flags, IntPtr token, ref FileGenericAccess mapping);
        [DllImport("advapi32.dll")]
        static extern bool DestroyPrivateObjectSecurity(ref IntPtr descriptor);

        sealed class Entry {
            public SafeFileHandle Handle;
            public string Path, Parent;
            public bool Directory;
        }

        readonly Dictionary<string, Entry> entries = new Dictionary<string, Entry>();
        readonly List<string> order = new List<string>();
        public string RootId { get; private set; }
        public IReadOnlyList<string> Ids { get { return order; } }

        public WindowsProjectAclTree(string root) {
            string drive = Path.GetPathRoot(root);
            if (string.IsNullOrEmpty(drive) || drive.StartsWith(@"\\", StringComparison.Ordinal) ||
                string.Equals(root.TrimEnd('\\'), drive.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(new DriveInfo(drive).DriveFormat, "NTFS", StringComparison.OrdinalIgnoreCase))
                throw new IOException("项目权限管理需要一个本地 NTFS 子目录：" + root);
            try {
                RootId = Open(root, null);
                if (!entries[RootId].Directory) throw new IOException("项目根目录已改变：" + root);
                for (int i = 0; i < order.Count; i++) {
                    string id = order[i];
                    var entry = entries[id];
                    if (!entry.Directory) continue;
                    foreach (string child in Directory.EnumerateFileSystemEntries(entry.Path)) Open(child, id);
                }
            } catch { Dispose(); throw; }
        }

        static string Id(FileInfoByHandle info) {
            return string.Format("{0:X8}:{1:X8}{2:X8}:{3:X8}{4:X8}", info.Volume, info.IdHigh, info.IdLow,
                info.Created.dwHighDateTime, info.Created.dwLowDateTime);
        }

        string Open(string path, string parent) {
            // Excluding delete sharing pins each ancestor once checked and prevents replacement.
            var file = CreateFileW(path, MaximumAllowed, 3, IntPtr.Zero, 3, BackupAndOpenReparse, IntPtr.Zero);
            try {
                if (file.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(), "无法打开项目项：" + path);
                FileInfoByHandle info;
                if (!GetFileInformationByHandle(file, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
                bool dir = (info.Attributes & (uint)FileAttributes.Directory) != 0;
                if ((info.Attributes & (uint)FileAttributes.ReparsePoint) != 0 || (!dir && info.Links != 1))
                    throw new IOException("项目包含重解析点或硬链接：" + path);
                var final = new StringBuilder(32768);
                uint count = GetFinalPathNameByHandleW(file, final, (uint)final.Capacity, 0);
                if (count == 0 || count >= final.Capacity ||
                    !string.Equals(final.ToString(), @"\\?\" + path, StringComparison.OrdinalIgnoreCase))
                    throw new IOException("项目实际路径已改变：" + path);
                string id = Id(info);
                entries.Add(id, new Entry { Handle = file, Path = path, Parent = parent, Directory = dir });
                order.Add(id);
                file = null;
                return id;
            } finally { if (file != null) file.Dispose(); }
        }

        public void VerifyTopology() {
            var expected = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var entry in entries.Values) if (entry.Parent != null) expected.Add(entry.Path);
            foreach (var entry in entries.Values) {
                if (!entry.Directory) continue;
                foreach (var child in Directory.EnumerateFileSystemEntries(entry.Path)) {
                    if (!expected.Remove(child)) throw new IOException("项目目录内容在操作中改变：" + entry.Path);
                }
            }
            if (expected.Count != 0) throw new IOException("项目目录内容在操作中改变。");
        }

        public bool IsDeleted(string id) {
            var fileId = new FileId { Size = 24, Id = unchecked((long)Convert.ToUInt64(id.Split(':')[1], 16)) };
            using (var handle = OpenFileById(entries[RootId].Handle, ref fileId, 0x80, 7, IntPtr.Zero, BackupAndOpenReparse)) {
                if (handle.IsInvalid) {
                    int code = Marshal.GetLastWin32Error();
                    if (code == 2 || code == 3) return true;
                    throw new Win32Exception(code, "无法核对原项目项是否已删除。");
                }
                return false; // A live file ID cannot establish deletion, even if its creation time changed.
            }
        }

        static void Require(uint code, string subject) {
            if (code != 0) throw new Win32Exception((int)code, subject);
        }

        static RawSecurityDescriptor Decode(IntPtr descriptor) {
            var data = new byte[checked((int)GetSecurityDescriptorLength(descriptor))];
            Marshal.Copy(descriptor, data, 0, data.Length);
            return new RawSecurityDescriptor(data, 0);
        }

        RawSecurityDescriptor Descriptor(string id) {
            IntPtr result;
            Require(GetSecurityInfo(entries[id].Handle, FileObject, 7, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out result), entries[id].Path);
            try { return Decode(result); }
            finally { LocalFree(result); }
        }

        static string AccessText(RawSecurityDescriptor sd) {
            if (sd.DiscretionaryAcl == null) throw new IOException("项目项使用空指针 DACL，无法安全恢复。");
            var flags = ControlFlags.DiscretionaryAclPresent | (sd.ControlFlags & ControlFlags.DiscretionaryAclProtected);
            return new RawSecurityDescriptor(flags, null, null, null, sd.DiscretionaryAcl).GetSddlForm(AccessControlSections.Access);
        }

        public string PathFor(string id) { return entries[id].Path; }
        public string Read(string id) { return AccessText(Descriptor(id)); }

        public void Write(string id, string acl) {
            var descriptor = new RawSecurityDescriptor(acl);
            byte[] data = new byte[descriptor.DiscretionaryAcl.BinaryLength];
            descriptor.DiscretionaryAcl.GetBinaryForm(data, 0);
            var entry = entries[id];
            FileInfoByHandle info;
            if (!GetFileInformationByHandle(entry.Handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (Id(info) != id || (!entry.Directory && info.Links != 1) || (info.Attributes & (uint)FileAttributes.ReparsePoint) != 0)
                throw new IOException("项目项身份已改变：" + entry.Path);
            // MAXIMUM_ALLOWED suppresses SetSecurityInfo propagation to existing descendants.
            var protection = (descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0 ? Protected : Unprotected;
            Require(SetSecurityInfo(entry.Handle, FileObject, Dacl | protection, IntPtr.Zero, IntPtr.Zero, data, IntPtr.Zero), entry.Path);
        }

        internal static void MarkManaged(DirectorySecurity directory) {
            foreach (var sid in new[] { MountMarker, new SecurityIdentifier("S-1-3-4") }) {
                directory.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.ReadPermissions,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
            }
        }

        public string ForFileType(string id, string directoryAcl) {
            var sd = new RawSecurityDescriptor(directoryAcl);
            if (!entries[id].Directory) {
                foreach (GenericAce ace in sd.DiscretionaryAcl) ace.AceFlags = AceFlags.None;
            }
            return AccessText(sd);
        }

        public string RestoreNew(string id, string current, IDictionary<string, string> originalById) {
            var sd = Descriptor(id);
            if (AccessText(sd) != current) throw new IOException("项目项权限在读取中改变：" + PathFor(id));
            bool marker = false;
            foreach (GenericAce ace in sd.DiscretionaryAcl) {
                var known = ace as KnownAce;
                if (known == null || !MountMarker.Equals(known.SecurityIdentifier)) continue;
                if ((ace.AceFlags & AceFlags.Inherited) == 0)
                    throw new IOException("遇到无法确认来源的项目权限标记：" + PathFor(id));
                marker = true;
            }
            if (!marker) return current;
            var entry = entries[id];
            string parent;
            if (entry.Parent == null || !originalById.TryGetValue(entry.Parent, out parent) ||
                (sd.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0)
                throw new IOException("新项目项的继承权限需要人工核对：" + entry.Path);
            // Keep the new object's explicit ACEs, owner and group. Windows derives original-parent inheritance.
            return RebuildInheritance(parent, sd, entry.Directory);
        }

        internal static string RebuildInheritance(string parent, RawSecurityDescriptor sd, bool container) {
            for (int i = sd.DiscretionaryAcl.Count - 1; i >= 0; i--) {
                if ((sd.DiscretionaryAcl[i].AceFlags & AceFlags.Inherited) != 0) sd.DiscretionaryAcl.RemoveAce(i);
            }
            var parentSd = new RawSecurityDescriptor(parent);
            var mapping = new FileGenericAccess { Read = 0x120089, Write = 0x120116, Execute = 0x1200A0, All = 0x1F01FF };
            IntPtr result;
            if (!CreatePrivateObjectSecurityEx(Binary(parentSd), Binary(sd), out result, IntPtr.Zero, container,
                0x19 /* auto-inherit DACL, skip owner and privilege checks */, IntPtr.Zero, ref mapping))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "无法重建项目项的继承权限。");
            try { return AccessText(Decode(result)); }
            finally { DestroyPrivateObjectSecurity(ref result); }
        }

        static byte[] Binary(RawSecurityDescriptor descriptor) {
            var data = new byte[descriptor.BinaryLength];
            descriptor.GetBinaryForm(data, 0);
            return data;
        }

        public void Dispose() {
            foreach (var item in entries.Values) item.Handle.Dispose();
        }
    }
}
