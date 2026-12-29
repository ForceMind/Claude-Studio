#define WIN32_LEAN_AND_MEAN
#include <windows.h>

// Pure-KERNEL32 Layer-2 PSEC Container Guardian for Desktop Apps (Electron / .NET WinForms).
// Runs inside the hardened Layer-2 Process/Thread SD (receives 4 Static BLOCK ALE_PACKAGE_ID WFP BEFORE ResumeThread),
// injects strictly isolated per-space user-profile environment variables, spawns the real Desktop root process
// inside the SAME PSEC 1.1 container & Job object, and optionally dispatches validated in-container
// `claude://` OAuth callback helper invocations into the exact same container SID.

static void ToWide(const char* s, wchar_t* d, int cap) {
    MultiByteToWideChar(CP_UTF8, 0, s, -1, d, cap);
}

// Only this guardian and its children are affected. Keep the target account's
// runtime search path for installed tools, not arbitrary credentials or SDK overrides.
static BOOL KeepRuntimeVariable(const wchar_t* key) {
    static const wchar_t* const names[] = {
        L"SystemRoot", L"SystemDrive", L"windir", L"ComSpec", L"OS", L"Path", L"PATHEXT",
        L"ProgramData", L"ProgramFiles", L"ProgramFiles(x86)", L"ProgramW6432",
        L"CommonProgramFiles", L"CommonProgramFiles(x86)", L"CommonProgramW6432",
        L"ALLUSERSPROFILE", L"PUBLIC", L"PROCESSOR_ARCHITECTURE", L"NUMBER_OF_PROCESSORS"
    };
    for (unsigned i = 0; i < ARRAYSIZE(names); ++i) {
        if (CompareStringOrdinal(names[i], -1, key, -1, TRUE) == CSTR_EQUAL) return TRUE;
    }
    return FALSE;
}

static BOOL PrepareEnvironment(const wchar_t* config) {
    // The absolute config lives in the space's sealed, read-only launcher directory.
    wchar_t cwd[512];
    int slash = -1;
    for (int i = 0; config[i]; ++i) {
        cwd[i] = config[i];
        if (config[i] == L'\\') slash = i;
    }
    if (slash < 2) return FALSE;
    cwd[slash] = 0;
    if (!SetCurrentDirectoryW(cwd)) return FALSE;

    wchar_t* block = GetEnvironmentStringsW();
    if (!block) return FALSE;
    BOOL ok = TRUE;
    for (const wchar_t* p = block; *p; p += lstrlenW(p) + 1) {
        if (*p == L'=') continue; // Windows drive state, not an environment key.
        DWORD n = 0;
        while (p[n] && p[n] != L'=') ++n;
        wchar_t* key = (wchar_t*)HeapAlloc(GetProcessHeap(), 0, (n + 1) * sizeof(wchar_t));
        if (!key) { ok = FALSE; break; }
        for (DWORD i = 0; i < n; ++i) key[i] = p[i];
        key[n] = 0;
        if (!KeepRuntimeVariable(key) && !SetEnvironmentVariableW(key, NULL)) ok = FALSE;
        HeapFree(GetProcessHeap(), 0, key);
        if (!ok) break;
    }
    FreeEnvironmentStringsW(block);
    return ok && SetEnvironmentVariableW(L"DISABLE_TELEMETRY", L"1")
        && SetEnvironmentVariableW(L"DISABLE_ERROR_REPORTING", L"1");
}

static int IntToAscii(DWORD v, char* out) {
    char tmp[16];
    int n = 0;
    if (v == 0) { out[0] = '0'; out[1] = '\0'; return 1; }
    while (v > 0 && n < 15) { tmp[n++] = (char)('0' + (v % 10)); v /= 10; }
    for (int i = 0; i < n; i++) out[i] = tmp[n - 1 - i];
    out[n] = '\0';
    return n;
}

static int CopyAscii(char* dst, int cap, int pos, const char* src) {
    while (*src && pos < cap - 1) dst[pos++] = *src++;
    dst[pos] = '\0';
    return pos;
}

static void WriteCallbackAck(const wchar_t* ackPath, BOOL ok, DWORD pid, DWORD err) {
    if (!ackPath || !ackPath[0]) return;
    char json[256];
    char num[16];
    int p = 0;
    p = CopyAscii(json, sizeof(json), p, "{\"dispatched\":");
    p = CopyAscii(json, sizeof(json), p, ok ? "true" : "false");
    p = CopyAscii(json, sizeof(json), p, ",\"pid\":");
    IntToAscii(pid, num);
    p = CopyAscii(json, sizeof(json), p, num);
    p = CopyAscii(json, sizeof(json), p, ",\"err\":");
    IntToAscii(err, num);
    p = CopyAscii(json, sizeof(json), p, num);
    p = CopyAscii(json, sizeof(json), p, "}");

    HANDLE h = CreateFileW(ackPath, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h != INVALID_HANDLE_VALUE) {
        DWORD w = 0;
        WriteFile(h, json, (DWORD)p, &w, NULL);
        CloseHandle(h);
    }
}

static void TryDispatchCallback(const wchar_t* exePath, const wchar_t* cmdFile, const wchar_t* ackFile) {
    if (!cmdFile[0] || GetFileAttributesW(cmdFile) == INVALID_FILE_ATTRIBUTES) return;

    HANDLE h = CreateFileW(cmdFile, GENERIC_READ | DELETE, 0, NULL, OPEN_EXISTING, FILE_FLAG_DELETE_ON_CLOSE, NULL);
    if (h == INVALID_HANDLE_VALUE) return;
    char raw[3072];
    DWORD got = 0;
    BOOL read = ReadFile(h, raw, sizeof(raw), &got, NULL);
    CloseHandle(h);
    if (!read || got >= sizeof(raw)) {
        WriteCallbackAck(ackFile, FALSE, 0, ERROR_INVALID_DATA);
        return;
    }
    raw[got] = '\0';
    while (got > 0 && (raw[got - 1] == '\r' || raw[got - 1] == '\n')) raw[--got] = '\0';
    if (got == 0) {
        WriteCallbackAck(ackFile, FALSE, 0, ERROR_INVALID_DATA);
        return;
    }

    wchar_t cbCmd[3072];
    cbCmd[0] = L'\0';
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, raw, -1, cbCmd, 3072)) {
        WriteCallbackAck(ackFile, FALSE, 0, ERROR_INVALID_DATA);
        return;
    }

    STARTUPINFOW csi;
    ZeroMemory(&csi, sizeof(csi));
    csi.cb = sizeof(csi);
    PROCESS_INFORMATION cpi;
    ZeroMemory(&cpi, sizeof(cpi));
    if (CreateProcessW(exePath, cbCmd, NULL, NULL, FALSE, 0, NULL, NULL, &csi, &cpi)) {
        // Record the exact in-container PID immediately so host audit can verify container SID match.
        WriteCallbackAck(ackFile, TRUE, cpi.dwProcessId, 0);
        // Do not block the guardian indefinitely; secondary Electron hands off via single-instance IPC and exits.
        WaitForSingleObject(cpi.hProcess, 1200);
        CloseHandle(cpi.hProcess);
        CloseHandle(cpi.hThread);
    } else {
        WriteCallbackAck(ackFile, FALSE, 0, GetLastError());
    }
}

static int ParseArgs(wchar_t a[4][512]) {
    const wchar_t* p = GetCommandLineW();
    int idx = 0;
    while (*p && idx < 4) {
        while (*p == L' ' || *p == L'\t') p++;
        if (!*p) break;
        int n = 0;
        if (*p == L'"') {
            p++;
            while (*p && *p != L'"' && n < 511) a[idx][n++] = *p++;
            if (*p == L'"') p++;
        } else {
            while (*p && *p != L' ' && *p != L'\t' && n < 511) a[idx][n++] = *p++;
        }
        a[idx][n] = L'\0';
        idx++;
    }
    return idx;
}

int WINAPI wWinMain(HINSTANCE h1, HINSTANCE h2, PWSTR c, int s) {
    (void)h1; (void)h2; (void)c; (void)s;
    wchar_t a[4][512];
    if (ParseArgs(a) < 2) return 2;

    HANDLE f = CreateFileW(a[1], GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (f == INVALID_HANDLE_VALUE) return 3;
    char buf[4096];
    DWORD got = 0;
    ReadFile(f, buf, sizeof(buf) - 1, &got, NULL);
    CloseHandle(f);
    buf[got] = '\0';

    wchar_t exePath[512] = L"", cmdLine[1536] = L"", stopPath[512] = L"";
    wchar_t homeDir[512] = L"", localDir[512] = L"", roamDir[512] = L"", tmpDir[512] = L"";
    wchar_t userName[128] = L"", proxyUrl[128] = L"", langVal[64] = L"", tzVal[64] = L"";
    wchar_t cbCmdFile[512] = L"", cbAckFile[512] = L"";

    char* p = buf;
    while (*p) {
        char* line = p;
        while (*p && *p != '\r' && *p != '\n') p++;
        if (*p) { *p++ = '\0'; while (*p == '\r' || *p == '\n') p++; }
        if (line[0] == 'e' && line[1] == '=') ToWide(line + 2, exePath, 512);
        else if (line[0] == 'a' && line[1] == '=') ToWide(line + 2, cmdLine, 1536);
        else if (line[0] == 's' && line[1] == '=') ToWide(line + 2, stopPath, 512);
        else if (line[0] == 'h' && line[1] == '=') ToWide(line + 2, homeDir, 512);
        else if (line[0] == 'L' && line[1] == '=') ToWide(line + 2, localDir, 512);
        else if (line[0] == 'R' && line[1] == '=') ToWide(line + 2, roamDir, 512);
        else if (line[0] == 'T' && line[1] == '=') ToWide(line + 2, tmpDir, 512);
        else if (line[0] == 'u' && line[1] == '=') ToWide(line + 2, userName, 128);
        else if (line[0] == 'p' && line[1] == '=') ToWide(line + 2, proxyUrl, 128);
        else if (line[0] == 'g' && line[1] == '=') ToWide(line + 2, langVal, 64);
        else if (line[0] == 'z' && line[1] == '=') ToWide(line + 2, tzVal, 64);
        else if (line[0] == 'c' && line[1] == '=') ToWide(line + 2, cbCmdFile, 512);
        else if (line[0] == 'o' && line[1] == '=') ToWide(line + 2, cbAckFile, 512);
    }

    if (!PrepareEnvironment(a[1])) return ERROR_BAD_ENVIRONMENT;
    if (homeDir[0]) { SetEnvironmentVariableW(L"USERPROFILE", homeDir); SetEnvironmentVariableW(L"HOME", homeDir); }
    if (localDir[0]) SetEnvironmentVariableW(L"LOCALAPPDATA", localDir);
    if (roamDir[0]) SetEnvironmentVariableW(L"APPDATA", roamDir);
    if (tmpDir[0]) { SetEnvironmentVariableW(L"TEMP", tmpDir); SetEnvironmentVariableW(L"TMP", tmpDir); }
    if (userName[0]) SetEnvironmentVariableW(L"USERNAME", userName);
    if (proxyUrl[0]) {
        if (!SetEnvironmentVariableW(L"HTTP_PROXY", proxyUrl) ||
            !SetEnvironmentVariableW(L"HTTPS_PROXY", proxyUrl) ||
            !SetEnvironmentVariableW(L"ALL_PROXY", proxyUrl) ||
            !SetEnvironmentVariableW(L"NO_PROXY", L"")) return ERROR_BAD_ENVIRONMENT;
    }
    if (langVal[0]) SetEnvironmentVariableW(L"LANG", langVal);
    if (tzVal[0]) SetEnvironmentVariableW(L"TZ", tzVal);

    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    if (!CreateProcessW(exePath, cmdLine, NULL, NULL, FALSE, 0, NULL, NULL, &si, &pi)) {
        return (int)GetLastError();
    }

    // Keep container guardian alive until stop signal or target process exits;
    // also poll for single-use validated OAuth callback requests to execute inside THIS container!
    for (;;) {
        if (stopPath[0] && GetFileAttributesW(stopPath) != INVALID_FILE_ATTRIBUTES) break;
        TryDispatchCallback(exePath, cbCmdFile, cbAckFile);
        if (WaitForSingleObject(pi.hProcess, 150) == WAIT_OBJECT_0) break;
    }

    if (WaitForSingleObject(pi.hProcess, 0) == WAIT_TIMEOUT) {
        TerminateProcess(pi.hProcess, 0);
        WaitForSingleObject(pi.hProcess, 3000);
    }
    CloseHandle(pi.hProcess);
    CloseHandle(pi.hThread);
    return 0;
}
