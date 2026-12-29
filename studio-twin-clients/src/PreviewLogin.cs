using System;

namespace ClaudeStudio.Preview {
    // Private, line-delimited JSON on the twin's inherited stdin/stdout only.
    // No host protocol registration, callback files, real credentials or external issuer.
    internal sealed class PreviewLogin {
        public string Action { get; set; }
        public string Space { get; set; }
        public string Email { get; set; }
        public string Account { get; set; }
        public string Org { get; set; }
        public string Link { get; set; }
        public long Until { get; set; }
        public bool SignedIn { get; set; }

        public static PreviewLogin Identity(string space) {
            if (space != "A" && space != "B") throw new ArgumentException("Invalid preview space");
            string key = space.ToLowerInvariant();
            return new PreviewLogin {
                Space = space, Email = key + "@example.invalid",
                Account = "preview-account-" + key, Org = "preview-org-" + key
            };
        }

        public bool Matches(string email, string account, string org) {
            return Email == email && Account == account && Org == org;
        }

        public static readonly TimeSpan Lifetime = TimeSpan.FromMinutes(5);
    }
}
