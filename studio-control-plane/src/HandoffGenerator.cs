using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

namespace ClaudeStudio.ControlPlane {
    // Generates human-reviewable, sanitized plain-text HANDOFF.md briefs.
    // Never touches native chat databases, account UUIDs, or OAuth credentials.
    public static class HandoffGenerator {
        // Omit whole suspect lines, including lines from git. A human still reviews
        // the remaining project names, paths, commit subjects and free-form text.
        static readonly Regex SensitiveLine = new Regex(
            @"claude://|[a-z][a-z0-9+.-]*://[^\s/]+@|\bBearer\s+\S+|\bsk-ant-[\w-]+|" +
            @"(?:authorization|api[_-]?key|password|access[_-]?token|refresh[_-]?token|auth[_-]?token|oauth[_-]?token)[""']?\s*[:=]",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100));

        static string FilterBrief(string text) {
            var filtered = new StringBuilder();
            using (var reader = new StringReader(text)) {
                string line;
                while ((line = reader.ReadLine()) != null) {
                    try { filtered.AppendLine(SensitiveLine.IsMatch(line) ? "[REDACTED]" : line); }
                    catch (RegexMatchTimeoutException) { filtered.AppendLine("[REDACTED]"); }
                }
            }
            return filtered.ToString();
        }

        static string RunGitReadOnly(string repoDir, string arguments) {
            try {
                var psi = new ProcessStartInfo {
                    FileName = "git.exe",
                    Arguments = "-C \"" + repoDir + "\" " + arguments,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true,
                    StandardOutputEncoding = Encoding.UTF8
                };
                foreach (string name in new[] { "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR" })
                    psi.EnvironmentVariables.Remove(name);
                using (var p = Process.Start(psi)) {
                    if (p == null) return "(git unavailable)";
                    string output = p.StandardOutput.ReadToEnd();
                    if (!p.WaitForExit(3500)) {
                        try { p.Kill(); } catch { }
                        return "(git timeout)";
                    }
                    return p.ExitCode == 0 ? output.Trim() : "(not a git repository)";
                }
            } catch {
                return "(git unavailable)";
            }
        }

        public static string BuildSanitizedBrief(string projectDir, SpaceId fromSpace, SpaceId toSpace, string taskSummary, string nextSteps) {
            string verifiedDir = null;
            string repoName = "(unspecified)";
            string branch = "(n/a)";
            string status = "(n/a)";
            string diffStat = "(n/a)";
            string recent = "(n/a)";

            if (!string.IsNullOrWhiteSpace(projectDir)) {
                try {
                    verifiedDir = ProjectLeaseManager.CanonicalizeDirectoryPath(projectDir);
                    repoName = Path.GetFileName(verifiedDir);
                } catch {
                    repoName = "(rejected unsafe project path)";
                }
            }

            // Do not let git discover a parent repo or follow a .git symlink/junction/gitdir file outside the selection.
            if (verifiedDir != null) {
                string gitDir = Path.Combine(verifiedDir, ".git");
                bool safeGitDir = false;
                try {
                    if (Directory.Exists(gitDir)) {
                        ProjectLeaseManager.CanonicalizeDirectoryPath(gitDir);
                        safeGitDir = true;
                    }
                } catch {
                    safeGitDir = false;
                }
                if (safeGitDir) {
                    branch = RunGitReadOnly(verifiedDir, "branch --show-current");
                    if (string.IsNullOrWhiteSpace(branch)) branch = "(detached/initial)";
                    status = RunGitReadOnly(verifiedDir, "status --short");
                    if (string.IsNullOrWhiteSpace(status)) status = "(clean working tree)";
                    diffStat = RunGitReadOnly(verifiedDir, "diff --stat");
                    if (string.IsNullOrWhiteSpace(diffStat)) diffStat = "(no unstaged diff)";
                    recent = RunGitReadOnly(verifiedDir, "log -n 5 --oneline");
                    if (string.IsNullOrWhiteSpace(recent)) recent = "(no commits)";
                }
            }

            var sb = new StringBuilder();
            sb.AppendLine("# Cross-Space Task Handoff Brief");
            sb.AppendLine();
            sb.AppendLine("> **Isolation Notice**: Native chat sessions, OAuth tokens, `.credentials.json`, `.claude.json`, and account/org UUIDs remain physically isolated per OS user space and are NOT migrated.");
            sb.AppendLine();
            sb.AppendLine("- **Generated (UTC)**: `" + DateTime.UtcNow.ToString("o") + "`");
            sb.AppendLine("- **Handoff Direction**: `Space " + fromSpace + "` -> `Space " + toSpace + "`");
            sb.AppendLine("- **Project**: `" + repoName + "`");
            sb.AppendLine("- **Git Branch**: `" + branch + "`");
            sb.AppendLine();
            sb.AppendLine("## Task Summary");
            sb.AppendLine(string.IsNullOrWhiteSpace(taskSummary) ? "(Fill in what was completed before handoff)" : taskSummary.Trim());
            sb.AppendLine();
            sb.AppendLine("## Recommended Next Steps for Space " + toSpace);
            sb.AppendLine(string.IsNullOrWhiteSpace(nextSteps) ? "(Fill in concrete next actions)" : nextSteps.Trim());
            sb.AppendLine();
            sb.AppendLine("## Working Tree Status (`git status --short`)");
            sb.AppendLine("```text");
            sb.AppendLine(status);
            sb.AppendLine("```");
            sb.AppendLine();
            sb.AppendLine("## Diff Summary (`git diff --stat`)");
            sb.AppendLine("```text");
            sb.AppendLine(diffStat);
            sb.AppendLine("```");
            sb.AppendLine();
            sb.AppendLine("## Recent Commits");
            sb.AppendLine("```text");
            sb.AppendLine(recent);
            sb.AppendLine("```");
            return FilterBrief(sb.ToString());
        }
    }
}
