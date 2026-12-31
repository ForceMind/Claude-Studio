using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using ClaudeStudio.Preview;

namespace ClaudeStudio.ControlPlane {
    // Validates and redacts `claude://` OAuth / deep-link callbacks before dispatching them
    // into a specific space's isolated PSEC 1.1 container via Layer-2 guardian IPC.
    // Syntax validation does not establish ownership of a real sign-in.
    public static class OAuthCallbackRouter {
        public const int MaxUrlLength = 2048;

        // Only for our in-memory simulator protocol. The state comes from the
        // initiating child's pending request, never from the selected UI tab.
        internal static bool MatchesPreviewRequest(string expectedState, string callback) {
            if (!PreviewLogin.IsNonce(expectedState) || callback == null) return false;
            string prefix = PreviewLogin.CallbackPrefix + expectedState + "&code=";
            return callback.StartsWith(prefix, StringComparison.Ordinal) &&
                PreviewLogin.IsNonce(callback.Substring(prefix.Length));
        }

        public static bool ValidateAndSanitizeCallbackUrl(string rawUrl, out string normalizedUrl, out string error) {
            normalizedUrl = null;
            error = null;

            if (string.IsNullOrWhiteSpace(rawUrl)) {
                error = "Callback URL cannot be empty.";
                return false;
            }

            string trimmed = rawUrl.Trim();
            if (trimmed.Length > MaxUrlLength) {
                error = "Callback URL exceeds maximum safe length (2048).";
                return false;
            }

            if (!trimmed.StartsWith("claude://", StringComparison.OrdinalIgnoreCase)) {
                error = "Only claude:// protocol callbacks are permitted (rejected non-claude scheme).";
                return false;
            }

            for (int i = 0; i < trimmed.Length; i++) {
                char c = trimmed[i];
                if (char.IsControl(c) || c == '"' || c == '\'' || c == '`' || c == '<' || c == '>' || c == '|' || c == '^' || c == ' ') {
                    error = "Callback URL contains forbidden control, whitespace, or shell quote characters.";
                    return false;
                }
            }

            Uri parsed;
            if (!Uri.TryCreate(trimmed, UriKind.Absolute, out parsed) ||
                !string.Equals(parsed.Scheme, "claude", StringComparison.OrdinalIgnoreCase)) {
                error = "Malformed claude:// URI syntax.";
                return false;
            }

            if (string.IsNullOrWhiteSpace(parsed.Host)) {
                error = "Callback URL must specify a non-empty claude:// host action.";
                return false;
            }

            normalizedUrl = trimmed;
            return true;
        }

        // Even the authority, path, parameter names and fragment may contain sensitive values.
        public static string BuildRedactedPreview(string validClaudeUrl) {
            return string.IsNullOrEmpty(validClaudeUrl) ? "(empty)" : "claude://[REDACTED]";
        }

        // Only called under the backend slot lock, using its fixed scratch paths.
        internal static void ClearHandoff(string command, string ack) {
            foreach (string path in new[] { command, command + ".tmp", ack }) {
                for (int attempt = 0; ; ++attempt) {
                    try { File.Delete(path); break; }
                    catch (IOException) {
                        if (attempt >= 5) throw;
                        Thread.Sleep(20);
                    }
                }
            }
        }

        internal static string Exchange(string command, string ack, string line, int timeoutMs) {
            ClearHandoff(command, ack);
            byte[] bytes = new UTF8Encoding(false, true).GetBytes(line);
            if (bytes.Length >= 3072) throw new InvalidDataException("Callback exceeds guardian buffer.");
            try {
                using (var f = new FileStream(command + ".tmp", FileMode.CreateNew, FileAccess.Write, FileShare.None))
                    f.Write(bytes, 0, bytes.Length);
                File.Move(command + ".tmp", command);
                var sw = Stopwatch.StartNew();
                while (sw.ElapsedMilliseconds < timeoutMs) {
                    // The guardian creates the ack with exclusive sharing before writing its JSON.
                    if (File.Exists(ack)) {
                        try { return File.ReadAllText(ack, Encoding.UTF8); }
                        catch (IOException) { /* still being written */ }
                    }
                    Thread.Sleep(40);
                }
                throw new TimeoutException();
            } finally {
                ClearHandoff(command, ack);
            }
        }
    }
}
