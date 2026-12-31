using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace ClaudeStudio.ControlPlane {
    public sealed class PersistedProjectEntry {
        public string CanonicalPath { get; set; }
        public string WriterSpace { get; set; }
        public bool SpaceAReadOnly { get; set; }
        public bool SpaceBReadOnly { get; set; }
    }

    // Sanitized user preference store (ZERO credentials, ZERO passwords, ZERO OAuth tokens, ZERO private proxy auth).
    public sealed class StudioUserConfig {
        public const string DefaultStrictDomainAllowlistCsv = "claude.ai,anthropic.com,claude.com,claudeusercontent.com";

        public string Schema { get; set; }
        public string UpstreamHost { get; set; }
        public int UpstreamPort { get; set; }
        public bool LiveForwardUpstream { get; set; }
        public bool StaticTemplateSyncOptIn { get; set; }
        public bool EnableDriveRootDefaultDeny { get; set; }
        public bool BlockThirdPartyTelemetry { get; set; }
        public bool EnableStrictDomainAllowlist { get; set; }
        public string StrictDomainAllowlistCsv { get; set; }
        public string CustomClaudeExePath { get; set; }
        public string SpaceAAccountName { get; set; }
        public string SpaceALanguage { get; set; }
        public string SpaceATimezone { get; set; }
        public string SpaceAChildLang { get; set; }
        public int SpaceAOffsetMinutes { get; set; }
        public string SpaceBAccountName { get; set; }
        public string SpaceBLanguage { get; set; }
        public string SpaceBTimezone { get; set; }
        public string SpaceBChildLang { get; set; }
        public int SpaceBOffsetMinutes { get; set; }
        public List<PersistedProjectEntry> Projects { get; set; }
        public string LastSavedUtc { get; set; }

        public StudioUserConfig() {
            Schema = "claude-studio-config-v2";
            UpstreamHost = "127.0.0.1";
            UpstreamPort = 0;
            LiveForwardUpstream = false;
            StaticTemplateSyncOptIn = false;
            EnableDriveRootDefaultDeny = false;
            BlockThirdPartyTelemetry = true;
            EnableStrictDomainAllowlist = false;
            StrictDomainAllowlistCsv = DefaultStrictDomainAllowlistCsv;
            CustomClaudeExePath = "";
            SpaceAAccountName = "ClaudeSpaceA";
            SpaceALanguage = "zh-CN";
            SpaceATimezone = "Asia/Shanghai";
            SpaceAChildLang = "zh_CN.UTF-8";
            SpaceAOffsetMinutes = 480;
            SpaceBAccountName = "ClaudeSpaceB";
            SpaceBLanguage = "en-US";
            SpaceBTimezone = "America/Los_Angeles";
            SpaceBChildLang = "en_US.UTF-8";
            SpaceBOffsetMinutes = -420;
            Projects = new List<PersistedProjectEntry>();
            LastSavedUtc = DateTime.UtcNow.ToString("o");
        }
    }

    public static class StudioConfigStore {
        internal static bool ValidateUpstream(string host, int port, bool allowReserved, out string error) {
            error = null;
            if (!IsPlainProxyHost(host)) error = "请输入单独的代理主机名或 IP，不能包含网址、端口或凭据。";
            else if (port < 1 || port > 65535) error = "请输入 1 至 65535 之间的代理端口。";
            else if (!allowReserved && port == StudioEngine.ReservedHostProxyPort)
                error = "10810 是宿主保留端口，请使用独立的代理端口。";
            return error == null;
        }

        internal static bool IsPlainProxyHost(string host) {
            if (string.IsNullOrWhiteSpace(host) || host.IndexOfAny(new[] { '@', '/', '\\', '?', '#', '%' }) >= 0) return false;
            return Uri.CheckHostName(host.Trim()) != UriHostNameType.Unknown;
        }

        public static string[] ParseDomainAllowlistCsv(string csv, out string invalidToken) {
            invalidToken = null;
            var list = new List<string>();
            if (string.IsNullOrWhiteSpace(csv)) return list.ToArray();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string raw in csv.Split(new[] { ',', ';', '\r', '\n', ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries)) {
                string t = raw.Trim();
                if (t.Length == 0) continue;
                if (t.IndexOfAny(new[] { '/', '\\', '@', '?', '#', '%', '*', ':' }) >= 0 || !IsPlainProxyHost(t)) {
                    invalidToken = t;
                    return null;
                }
                string norm = t.TrimEnd('.').ToLowerInvariant();
                if (norm.Length == 0 || norm.Length > 253) {
                    invalidToken = t;
                    return null;
                }
                if (seen.Add(norm)) list.Add(norm);
            }
            return list.ToArray();
        }

        public static string DefaultConfigPath {
            get {
                string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                return Path.Combine(localApp, "ClaudeStudioControlPlane", "config.json");
            }
        }

        public static StudioUserConfig Load(string customPath = null) {
            string path = string.IsNullOrWhiteSpace(customPath) ? DefaultConfigPath : customPath;
            if (!File.Exists(path)) return new StudioUserConfig();
            try {
                string raw = File.ReadAllText(path, Encoding.UTF8);
                var ser = new JavaScriptSerializer();
                var cfg = ser.Deserialize<StudioUserConfig>(raw);
                if (cfg == null) return new StudioUserConfig();
                if (cfg.Projects == null) cfg.Projects = new List<PersistedProjectEntry>();
                if (string.IsNullOrWhiteSpace(cfg.SpaceAAccountName)) cfg.SpaceAAccountName = "ClaudeSpaceA";
                if (string.IsNullOrWhiteSpace(cfg.SpaceBAccountName)) cfg.SpaceBAccountName = "ClaudeSpaceB";
                if (string.IsNullOrWhiteSpace(cfg.SpaceALanguage)) cfg.SpaceALanguage = "zh-CN";
                if (string.IsNullOrWhiteSpace(cfg.SpaceATimezone)) cfg.SpaceATimezone = "Asia/Shanghai";
                if (string.IsNullOrWhiteSpace(cfg.SpaceAChildLang)) cfg.SpaceAChildLang = "zh_CN.UTF-8";
                if (string.IsNullOrWhiteSpace(cfg.SpaceBLanguage)) cfg.SpaceBLanguage = "en-US";
                if (string.IsNullOrWhiteSpace(cfg.SpaceBTimezone)) cfg.SpaceBTimezone = "America/Los_Angeles";
                if (string.IsNullOrWhiteSpace(cfg.SpaceBChildLang)) cfg.SpaceBChildLang = "en_US.UTF-8";
                string badAllow;
                var parsedAllow = ParseDomainAllowlistCsv(cfg.StrictDomainAllowlistCsv, out badAllow);
                if (parsedAllow == null || parsedAllow.Length == 0) {
                    cfg.StrictDomainAllowlistCsv = StudioUserConfig.DefaultStrictDomainAllowlistCsv;
                    if (badAllow != null) cfg.EnableStrictDomainAllowlist = false;
                } else {
                    cfg.StrictDomainAllowlistCsv = string.Join(",", parsedAllow);
                }
                string validationError;
                if (!ValidateStoredUpstream(cfg, out validationError)) {
                    cfg.UpstreamHost = "127.0.0.1";
                    cfg.UpstreamPort = 0;
                    cfg.LiveForwardUpstream = false;
                }
                return cfg;
            } catch {
                return new StudioUserConfig();
            }
        }

        static bool ValidateStoredUpstream(StudioUserConfig cfg, out string error) {
            // Zero is only the internal, unconfigured preview default. The user form always requires a port.
            error = null;
            return (cfg.UpstreamPort == 0 && !cfg.LiveForwardUpstream && IsPlainProxyHost(cfg.UpstreamHost)) ||
                ValidateUpstream(cfg.UpstreamHost, cfg.UpstreamPort, false, out error);
        }

        public static bool Save(StudioUserConfig cfg, out string error, string customPath = null) {
            error = null;
            if (cfg == null) { error = "Config object is null."; return false; }
            if (!ValidateStoredUpstream(cfg, out error)) return false;
            string path = string.IsNullOrWhiteSpace(customPath) ? DefaultConfigPath : customPath;
            try {
                cfg.Schema = "claude-studio-config-v2";
                cfg.LastSavedUtc = DateTime.UtcNow.ToString("o");
                string dir = Path.GetDirectoryName(Path.GetFullPath(path));
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                var ser = new JavaScriptSerializer();
                File.WriteAllText(path, ser.Serialize(cfg), new UTF8Encoding(false));
                return true;
            } catch (Exception ex) {
                error = ex.Message;
                return false;
            }
        }
    }
}
