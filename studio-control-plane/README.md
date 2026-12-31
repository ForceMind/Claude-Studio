# Claude Studio 控制台软件 (Phase 5–10)

双击即用的轻量原生 Windows x64 WPF 双空间控制台软件（`bin\ClaudeStudioControlPlane.exe`，仅约 `259 KB`），所有操作均可在图形界面内直接完成，**运行期零 PowerShell 脚本、零 Electron、零 Node.js、零外部工具链依赖**。

## 独立邮箱与模拟登录（安全预览模式）

在控制台中分别点「启动模拟窗口 A」「启动模拟窗口 B」，从空间卡点「打开邮箱」，再在各自邮箱点「发起登录」。让两边都处于等待状态，先确认 B，此时 A 的邮件应仍可用。再切回 A 确认，两边各自显示本空间的登录结果。每封模拟邮件有效五分钟，取消只撤销本次请求。

点击确认后，模拟器先签发一次性回调，此时还没有写入登录资料。控制台核对原请求的状态值、账户、邮箱和组织，只通过发起请求的模拟进程管道送回该回调。切换邮箱不会改变投递目标。模拟器核对完整回调后才写入会话，控制台核对回执后才显示成功。确认和回调共用五秒超时，超时不会自动重发，请点「查看状态」核对原会话。

此入口只收发合成邮件，不需要外部邮箱、代理或协议注册。单独停止再打开模拟器可读回当前控制台内的会话，全部急停或退出控制台会清理预览资料。网络演练的状态与模拟窗口运行状态分别显示。实机手动回调入口拒绝模拟回调，真实登录的回调归属仍需单独验证。

在 Windows 交互桌面从仓库根目录运行 `./studio-control-plane/test-mailbox.ps1 -Capture` 可构建并复测邮箱及窗口聚焦。脚本会短时打开控制台和模拟窗口，在工作树的 `.prototype/mailbox-check/` 保留本地构建和界面截图，不修改在用安装。

聚焦测试需要已连接、解锁的 Windows 桌面。若「A/B 模拟聚焦测试」小窗显示等待提示，单击小窗并松开鼠标，然后等测试自行切换 A、B。若小窗被挡住，可用 Alt+Tab 选中它。四秒内未取得前台时最多再等两分钟。无人值守可用 `-NoFocusWait` 取消额外等待。

锁屏、断开会话或未取得前台时，`TwinFocus.exe` 报 `BLOCKED` 并返回 2，脚本停止。桌面恢复后可在仓库根目录运行 `./.prototype/mailbox-check/TwinFocus.exe` 单独复测聚焦。产品窗口核对失败返回 1，全部通过返回 0。

## 隐私验证

**安全预览仅限合成数据。** A、B 共用当前 Windows 令牌。各自的资料目录、临时目录和项目参数能减少误传，但无法阻止同一用户直接访问文件或连接其他回环端口。请勿向预览窗口提供真实凭据。原生启动器保留目标账户的 Windows 运行时和工具搜索路径，移除其他继承变量。依赖自定义环境变量的开发工具可能需要重新配置。

启动的子进程收到 `DISABLE_TELEMETRY=1` 和 `DISABLE_ERROR_REPORTING=1`。[Claude Code 官方说明](https://code.claude.com/docs/en/env-vars)指出，前者也会关闭功能标志获取。尚未实测真实客户端和插件的执行情况。代理故障保护针对通过代理的连接，正常转发的加密业务内容由客户端与服务端处理。

预览登录文件只保存合成身份、会话位置和登录标记。原生回调交接期间会短暂产生明文文件，辅助进程参数中仍有链接。上游配置只接受主机名或 IP，端口独立填写。配置和空间资料留在本机，诊断导出省略项目名、上游地址、端口、容器 SID 和宿主时区详情。交接文本会遮蔽部分敏感行，仅在所选目录是仓库根目录时收集 Git 摘要，发送前仍需核对文件名、提交标题和正文。

在装有 Visual Studio 2022 Build Tools 和 .NET Framework 的 Windows 交互桌面，从工作树根目录运行 `./studio-control-plane/test-privacy.ps1`。它在 `.prototype/privacy-check/` 单独编译带测试入口的模拟器，短暂运行桌面、CLI、MCP 和原生回调辅助进程。测试只使用临时回环监听和合成标记，结束后清理标记与资料。输出中 `FAIL` 是断言失败，`OBS` 是进程实际可见的信息或可取得的权限，不纳入通过计数。不要将该目录中的测试版模拟器用于打包。真实隔离复测范围见[路线图](../ROADMAP.md)。

## 日常使用（全部在软件界面内完成）

1. 双击运行 `studio-control-plane\bin\ClaudeStudioControlPlane.exe`（首次构建运行一次 `build.ps1` 即可生成 `bin\` 下全部 4 个独立 `.exe`）。
2. 软件顶栏自动识别已安装的官方 Claude Desktop（零修改 `WindowsApps`），直接点击：
   - **临时实机**会创建两个 Windows 本地标准账户。保存设置时保留原来的长期账户名。正常退出时尝试删除临时账户、资料和暂存程序。若清理失败或无法确认结果，控制台会提示待处理项。异常关机可能留下临时资源，请先核对账户归属。
   - **长期双空间实机模式**会创建或复用归属已核对的标准账户，保留各自的资料。首次启动前在「空间与代理设置」填写 A、B 的账户名、语言、时区和上游代理。已登记的账户名应保持不变。真实登录状态跨重启保留尚待验收。
3. 进入实机控制态后，在卡片上直接点击 **「▶ 启动 / 聚焦真实 Claude」**、**「临时断网」**、**「恢复代理」**、**「一键全部离线 (急停)」**，或在标签页内完成 **项目目录选择与单写者交接**、**OAuth `claude://` 回调定向投递**、**脱敏 `HANDOFF.md` 生成** 及 **脱敏诊断导出**。

空间 A 使用 `Ctrl+Alt+1`，空间 B 使用 `Ctrl+Alt+2`。空间卡和托盘菜单分别显示注册状态。若显示“已被占用，自动重试中”，仍可使用卡片或托盘启动。释放冲突的快捷键后，控制台会在下一次刷新时单独重试该键，通常只需一秒。恢复注册不会启动空间，也不会打断另一空间。

再次启动正在运行的实机空间时，控制台只在对应的 Windows 作业对象中查找指定程序的主窗口。Windows 拒绝切换前台或窗口未就绪时不会启动第二份，可查看审计记录。已用独立作业中的两个模拟窗口核对，官方客户端仍需实测。

代理端口无效时，应用、保存与切换实机模式都会停止，旧配置继续使用。启动后修改语言或时区，保存后只需停止并重新打开对应空间。诊断页分开显示下次启动配置、本次传入的启动参数和宿主原生时区。按时区规则换算的时间不能证明应用内生效。

「测宿主对照」只检查新建回环连接和域名解析，显示最近一次结果与时间。它不验证已有连接或公网长连接。实机面板未采集系统 DNS 代发计数时显示「未检测」。

### 长期账户归属（修复分支）

第一次启动请选择两个未被使用的本地账户名。控制台在管理员可写的 HKLM 软件分支按管理者 SID 记录两个空间的名称和实际账户 SID，密码仍保存在当前 Windows 用户的 DPAPI 密钥库。复用或卸载时先校验两个空间。已有同名外部账户、同名重建的账户、旧版无创建记录的账户和不匹配的密钥库均保留原状。保留旧账户和密钥库，确需迁移时单独核实原始归属；请勿删除密钥库来消除提示。

本分支已通过合成身份回归、方式 1（不重启）Windows 11 实机验收（真实 `NetUserAdd`/`HKLM` 归属/DPAPI 复用/按 SID 卸载与临时 NTFS 目录读写隔离/崩溃检查点恢复/精确还原，见 `test-real-ownership-and-acl.ps1`）以及方式 2（跨真实 Windows 重启）长期账户复用与按 SID 卸载清理实机验收（见 `test-real-cross-reboot.ps1` 与路线图）。真实官方客户端的真实登录态跨重启验收按用户另行批准开展。

### 项目目录权限与恢复

项目挂载前备份本地 NTFS 目录及现有子项的 DACL。权限全部写入并读回后才提交单写租约。交接失败时尝试恢复到交接前的位置。最后卸载项目或退出控制台时恢复首次挂载前的权限。退出恢复失败会显示错误并保留本机记录，使用同一 Windows 管理用户重开实机模式可重试。新增文件按原父目录重新计算继承权限并保留显式 ACE，实际磁盘验证见路线图。

恢复会核对对象身份。含重解析点、硬链接或重叠挂载的目录会被拒绝。出现身份替换、文件移出项目、权限冲突时，恢复报错并保留记录。已保存的项目路径在重新打开控制台后仍可用，重新挂载由操作者确认。运行中的空间在重启后读取更新的 PSEC 挂载表。

## 核心模块

- **纯 C# 独立生命周期引擎（`OfficialClaudeLocator.cs` / `SpaceAccountProvisioner.cs` / `LiveSessionHost.cs`）**：内置 MSIX 注册表定位、按版本缓存的只读 `app\` 暂存、Win32 `NetUserAdd`/`DeleteProfileW`/`NetUserDel` 本地标准用户管理（仅属 `Users` 组）、当前用户 DPAPI 本地密钥库（`vault.dat`）与自提权启动进度窗。
- **全局顶栏 & 脱敏配置持久化（`StudioConfig.cs`）**：支持「零外网演练」与「转发至真实上游」一键切换，硬保护宿主保留端口 `10810`，`config.json` 绝不保存密码、Token 或私有代理认证。
- **容器内 `claude://` OAuth 回调定向路由（`OAuthCallbackRouter.cs` + `l2_desktop_host.c`）**：严格校验 `claude://` 协议并经纯 `KERNEL32.dll` 第 2 层守卫原子 IPC 在目标空间精确 PSEC 1.1 容器内拉起回调承接进程，日志自动脱敏为 `[REDACTED]`。
- **纯 C# 内嵌双空间代理与协议级健康探测（`UpstreamProtocolProbe.cs` + `EmbeddedProxyRelay.cs`）**：A/B 独立 IPv4 回环入口（禁止子进程继承监听句柄）；实转发模式执行端到端 `CONNECT` + TLS 1.2 证书校验 + 源站 HTTP 响应探测（不把 TCP 连通或 `CONNECT 200` 当作目标可达），故障时按代次同步中止活跃隧道与在途连接，恢复前强制通过新的端到端探测并防止旧请求重放；默认在代理层拦截已知第三方遥测/崩溃上报域名（返回 `403` 且不建立上游连接），并在「空间与代理设置」页支持可选严格域名白名单（默认关闭，默认允许 `claude.ai,anthropic.com,claude.com,claudeusercontent.com`，可拦截如 `redirector.gvt1.com` 等非白名单外连；不含 TLS MITM，无法拆解 `claude.ai` 同源加密隧道内容）。合成双空间 N3 故障矩阵回归见 `test-proxy-health.ps1`，零外网官方 `claude.exe` 默认拒绝与严格白名单冒烟见 `test-official-default-deny-smoke.ps1`（支持 `-StrictAllowlist`）。
- **真实三层 PSEC 1.1 后端（`RealDesktopPsecBackend.cs`）& NTFS 单写者执行器（`NtfsSingleWriterEnforcer.cs`）**：完整支持实机项目单写者 `Modify`/`ReadAndExecute` 切换与 PSEC 挂载表同步。

## 构建与验收

### Windows x64 安装候选

后续安装包使用日期版本号。打包机本地日期默认为发布日期，也可用 `-ReleaseDate 2026-12-04` 指定。当天首包为 `2026.12.04`，同日第二个交付包加 `-Revision 2`，得到 `2026.12.04.2`。PE 四段数值版本对应 `2026.12.4.1` 和 `2026.12.4.2`。重建历史交付批次时显式传入原日期与序号。已有候选包保留 `0.1.0-rc.1` 及其原始校验值。安装包构建使用 NSIS 3 和完整版 7-Zip。构建机沿用本项目的 .NET Framework 与 Visual Studio C++ Build Tools。初次安装请求管理员权限，程序位于 `%ProgramFiles%\ForceMind Claude Studio Sandbox`，通过开始菜单启动。卸载从 Windows 已安装应用进入，保留本机空间资料和项目权限恢复记录。若要清理长期空间，先使用控制台的长期空间清理功能。

```powershell
.\build-installer.ps1 -OutDir .\candidate -MakeNsis 'C:\Path\To\makensis.exe' -SevenZip 'C:\Path\To\7z.exe' -RunPreviewTest
```

构建脚本从已提交的源码和空暂存目录生成 Setup 与 JSON 校验报告。报告包含源码提交、包内各文件 SHA-256、安装器摘要与签名状态。预览自测从解包目录运行。运行真实桌面程序需要本机另外安装官方 Claude Desktop。

```powershell
# 编译全部 4 个原生 x64 可执行文件到 .\bin\（零警告）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\build.ps1

# 启动控制台软件（日常直接双击即可）
.\bin\ClaudeStudioControlPlane.exe

# 运行 12 项非提权自动化自测（含纯 C# 官方定位与 DPAPI 密钥库校验）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\test-phase5-control-plane.ps1

# 运行双空间代理协议级健康探测与 N3 故障矩阵合成回归（含宿主 DNS/旧连接/新连接对照）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\test-proxy-health.ps1

# A 方案实机联调。在取得本轮管理员授权后，从 studio-control-plane 目录执行。
# bin 使用新目录，reports 使用独立空目录，均位于当前工作树的忽略目录。
$run = Join-Path (Split-Path $PWD.Path -Parent) ('.prototype\proxy-health-' + [guid]::NewGuid().ToString('N'))
$reports = [IO.Directory]::CreateDirectory((Join-Path $run 'reports')).FullName
$bin = Join-Path $run 'bin'
.\build-real-proxy-health.ps1 -OutDir $bin
.\test-real-proxy-health.ps1 -BinDir $bin -ReportDir $reports
# 如仅获准补测上游停止监听，在上一条命令末尾追加 -UpstreamExitOnly。
# 如获准做真实 PSEC 隐私复测，改为追加 -PrivacyOnly。
# 隐私复测另创建五个一次性测试目录，使用临时 DNS Client ETW 跟踪，
# 检查 A/B 资料、宿主标记、项目、回环与两种 DNS 调用。只用合成数据。
# 如仅获准验证 PSEC 显式拒绝指定目录，追加 -DenyPathsOnly，用八个新目录核对独占读写、
# 共享只读与子目录拒绝。如仅获准验证拒绝父目录后单独放行项目，改为追加 -ChildGrantOnly，
# 用十二个新目录对照项目、下层目录、同名前缀备份与父目录外两组同权限路径。
# 如获准执行路径别名、符号链接、Junction 与自定义重解析点防御性回归，改为追加 -PathGuardOnly，
# 同时核对控制平面默认拒绝、ACL 恢复防误操作、真实 PSEC 访问与安全链接清理。
# 如获准验证盘符根默认拒绝（如 C:\ 与 E:\）加最小白名单放行与运行期自建 Junction 拦截，
# 改为追加 -DefaultDenyOnly（不改动任何宿主磁盘 ACL，仅在临时容器 PSEC 中生效）。
# 如获准验证全本地盘符自动发现默认拒绝（直走生产 EnableDriveRootDefaultDeny 开关）、C:\Windows\Temp 写保护、
# 子进程继承、GUI/字体渲染、容器内回调、只读层级归因与未挂载盘符内核行为，改为追加 -MinimalPolicyOnly（零宿主磁盘 ACL 改动，普通配置默认关闭）。
# 七个开关互斥。五类文件测试只用临时标准用户和模拟器，容器保持闭网，
# 只安装限定容器的临时静态阻断，
# 不做上游故障或 DNS 跟踪。结束自动回滚并复测宿主。普通构建不启用拒绝列表。
# 退出码非零时分开核对联调报告中的失败断言与宿主报告中的回滚、DNS 证据。
# 现有结果和未挂载目录、UDP 发送返回值的限制见 ROADMAP.md 顶部。

# 运行方式 1 长期账户归属与临时 NTFS 权限恢复实机验收（需 UAC，结束自动全量清理）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\test-real-ownership-and-acl.ps1

# 运行方式 2 跨 Windows 重启长期账户复用实机验收（第 1 段准备 -> 重启 Windows -> 第 2 段校验并自动全量清理）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\test-real-cross-reboot.ps1 -Stage Prepare
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\test-real-cross-reboot.ps1 -Stage VerifyAndClean

# 运行 Phase 10 纯 C# 独立控制台直驱真实官方 Claude Desktop + 全量回滚实机验收
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\test-phase10-standalone-app.ps1
```
