# Claude Browser · Windows

[官网](https://claude-studio.xincreates.com/) · [GitHub Pages 镜像](https://forcemind.github.io/Claude-Studio/) · [下载 Windows x64 安装版 v0.11.0](https://github.com/ForceMind/Claude-Studio/releases/download/v0.11.0/ClaudeBrowser-Setup.exe) · [下载 Windows x64 便携版 v0.11.0](https://github.com/ForceMind/Claude-Studio/releases/download/v0.11.0/ClaudeBrowser.exe)

**Windows x64 0.11.0 实验内核版** 已发布。安装版与便携版使用同一份预编译实验内核 Electron 45.4.1，均为未签名的手动下载包，未启用生产自动更新。

[GitHub 版本说明](https://github.com/ForceMind/Claude-Studio/releases/tag/v0.11.0) · [下载 SHA-256 清单](https://github.com/ForceMind/Claude-Studio/releases/download/v0.11.0/SHA256SUMS.txt) · [两小时压力测试](#两小时压力测试)

升级前请完全退出应用。安装版沿用原安装目录。便携版请在原位置替换 EXE，保留同级的 `.browser-local` 目录。

## Windows 0.11.0 实验内核版

- **账号和邮箱**　仍在同一个窗口切换账号。每个账号和每个共享邮箱默认使用独立的浏览器主进程和资料目录。A、B 可以共用一个邮箱登录，各自保留邮箱标签。点击邮件中的 Claude 登录链接时，先核对来源账号，也可以改选目标账号。
- **账号环境**　可分别设置代理端口、网页语言、时区、本机字体访问和详细浏览器信息。账号端口留空时沿用共用端口。环境卡显示进程模式、配置与网页读数。设备和 Windows 用户仍然共用，应用级隔离不提供独立的物理设备身份。
- **设备指纹配置**　每个账号可保存自己的配置，重启后继续使用。可在环境卡查看设备指纹摘要，在账号设置中选择「重新生成指纹」。[跨环境测试](https://github.com/ForceMind/Claude-Studio/actions/runs/49734362357)覆盖跨源页面、iframe、三类 Worker、弹窗和二次导航。两个合成账号在首次启动和重启后的 28 组读数均与各自主页面一致。
- **窗口与弹窗**　修复主窗口重新获得焦点后挡住网页、隐藏主窗口时弹窗仍可见，以及 150% 缩放下最大化后网页尺寸偏大的问题。
- **资料迁移**　首次打开某个空间时，应用会按需将旧分区复制到资料根目录下的 `instances/<空间>/`，并记录迁移结果。原有账号分区保留在 `electron/Partitions/`。网站是否要求重新登录取决于会话有效期。
- **清除与回退**　从修复提交 [8fb5a19](https://github.com/ForceMind/Claude-Studio/commit/8fb5a1998afd5995b3094c51c09033704a52155d) 起，独立模式下清除登录或移除账号会保留旧分区备份，并阻止该账号重新导入旧登录。清除登录不会物理擦除备份。需要排查兼容性时，完全退出后给同一修复版添加启动参数 `--shared-browser-process`。此模式使用另一套会话，旧版 EXE 无法识别清理记录，可能重新载入旧登录。

### 弹窗首次连接失败时如何恢复

压力测试发现，弹窗偶尔会在连接本地代理时失败（Chromium `-130`），停在初始网址。现在，独立实例的弹窗首次打开网页遇到该错误时会等待 500 毫秒。只有地址未变、原账号会话仍有效且代理在线时，才会在原弹窗重试一次。应用不会重发带表单数据的请求，也不会在页面已跳转、用户开始新导航或关闭弹窗后重试。

### 两小时压力测试

2026 年 12 月 17 日，GitHub Actions 的 Windows 运行器使用预编译实验内核 Electron 45.4.1，在 150% 缩放下连续切换两个合成账号。测试页面由本机回环服务提供。

| 检查项 | 实测结果 |
| --- | --- |
| 账号切换 | 13,107 次。中位数 39.18 毫秒，95% 的切换在 43.67 毫秒内完成 |
| 弹窗 | 1,457 次打开、账号归属核对、跳转和关闭全部通过 |
| 进程 | 121 次采样均为 14 个进程，主壳及两个账号的主进程和页面渲染器未重启，退出后 14 个进程全部结束 |
| 内存 | 三个进程组合计私有内存从 515 MiB 增至 570 MiB，峰值 580 MiB。第 61–90 分钟和第 91–120 分钟的均值分别为 571.8 和 572.9 MiB |

切换计时从发出指令到目标页可见、另一账号隐藏。两小时内没有自然触发代理重试。另在 100% 和 150% 缩放下主动模拟代理连接失败，两次均只重试一次就完成跳转。结果仅覆盖合成环境，未验证真实站点登录、物理双屏拖动或更长时间运行。

[实验内核两小时日志](https://github.com/ForceMind/Claude-Studio/actions/runs/50115145175) · [官方内核短测](https://github.com/ForceMind/Claude-Studio/actions/runs/50113660865) · [故障复现与修复记录](ROADMAP.md#windows-0110-p1-实验内核两小时压力测试2026-12-17) · [迁移与清理范围](ROADMAP.md#windows-0100-独立实例清理与旧分区保护)

## 选择 Windows 版本

- 便携版 ClaudeBrowser.exe 可以直接双击。它会把程序临时解包后运行，资料保存在 EXE 同级的 .browser-local。
- 安装版 ClaudeBrowser-Setup.exe 默认安装到当前 Windows 用户的程序目录。0.7.1 起可在安装向导中更改程序目录，并添加桌面与开始菜单快捷方式。有便携版的目录请为安装版预留独立子目录。首次打开可使用新资料，或直接读写现有便携版的同一份资料。选择便携版所在目录或其中的 `.browser-local` 都可以。安装和卸载默认保留账号资料。两个入口共享资料时，请先退出正在运行的入口。若在共享资料中移除了初始账号，请通过 0.6.0 或更新版本打开该目录。

便携版可直接双击下载的 **ClaudeBrowser.exe**，也可按下方步骤从源码生成工作树根目录的副本。应用带有 Electron / Chromium，打开后从账户 A 开始。顶部标签栏管理当前账户的网页，地址栏右侧可以打开 Claude、邮箱，以及切换当前账户。

## 使用

点地址栏右侧的账户名称打开环境卡，在卡内切换账户。点「添加账号」或按 Ctrl+Shift+N，输入名称并保存，应用会切到新账号。环境卡分别列出账户配置和当前网页实测的语言、时区，并显示运行中的 Electron 和 Chromium 版本。各账号共用本机设备。打开共享邮箱时，卡片标明当前标签属于哪个账号，以及选用的邮箱条目。

在账号网页打开环境卡，点「刷新检测」。代理连通时，应用通过当前账号的会话向 [ipify](https://www.ipify.org/) 查询实际出口，同时重读网页语言和时区。检测失败可在原页重试。共享邮箱标签不参与账号网页检测。

- 第一次使用时，在「账户与代理设置」点「自动识别」，读取 Windows 已开启的单一本机 HTTP 代理端口，也可以手动填写。保存后端口才生效。网页语言、时区和邮箱服务可以下拉选择或自定义。初始配置和新建账户的网页语言默认使用英语（美国），已有账户保留原设置。时区按中文城市和地区显示，附当前 UTC 偏移与 IANA 标识，并按当地时区规则切换夏令时。中文相关的预设放在末尾。未设置邮箱时默认使用 Gmail。
- 每个账户使用独立的持久会话，登录窗口保留发起页面的账户和 opener。切换账户时会切换标签，并隐藏其他账户的弹窗。
- `Ctrl+T` 新建标签，`Ctrl+W` 关闭当前标签，`Ctrl+Shift+T` 恢复最近关闭的标签，`Ctrl+L` 聚焦地址栏。右键标签可固定，拖动同组标签可调整顺序。窗口菜单提供切换、导航和全屏操作。
- 下次启动会恢复每个账户的标签和选中页。保存的网页地址省略查询参数、片段及识别出的临时认证地址。登录是否保持取决于网站会话。

便携版按 EXE 所在目录定位 `.browser-local`。安装版可选择直接使用这份资料，也可使用自己的资料目录。账号配置保存在资料根目录下的 `settings.json`，标签记录保存在 `window-state.json`。请勿同时用两个入口打开同一份资料。

## 账号与标签

- 「账户与代理设置」支持上移、下移、清除指定账号的本机登录及移除账号。移除会删除对应空间、本机网站资料和标签记录，至少保留一个账号。清理需要确认，会关闭该账号的页面和授权窗口并清除 Cookie、网站存储及缓存。该账号的网页本地草稿可能一并清除。账号设置和安全的标签地址仍可恢复。
- 窗口变窄时，「查看全部标签」接管放不下的标签，当前标签保持可见。默认独立实例模式下，撤销关闭会按可恢复的网址重新打开标签。单进程回退模式可暂存最多 5 个普通网页，最长 10 分钟。

## 邮箱空间

1. 在工具栏点击「邮箱」，进入「邮箱空间」，添加用于辨认的邮箱名称、地址和邮箱服务。添加后会在当前账号打开该邮箱，在服务商页面登录即可。默认服务为 Gmail。
2. 切到另一个 Claude 账号，从「邮箱」菜单选同一个邮箱会在那个账号打开自己的邮箱标签。每个邮箱单独保存登录，打开同一邮箱的多个标签共用该邮箱登录。旧账号专用邮箱仍从「此账号的旧邮箱」打开。首次在独立邮箱空间使用时需要登录一次。
3. 邮件打开可识别的 claude.ai 顶层 HTTPS 链接时，选择框默认选来源 Claude 账号。可改选其他账号，确认后在目标账号新建 Claude 标签。取消回到原邮件。Claude 的 Cookie、本地资料和标签按 Claude 账号隔离。邮箱自身的登录流程仍使用邮箱会话。

## Windows 自动更新

配置了正式签名策略的应用每次打开会检查更新，保持运行时每天北京时间 12:00 再检查一次。睡眠或断网错过的检查在恢复后补查。下载和退出安装分别需要确认。更新使用单独的代理会话，验证 Ed25519 清单、发布序号、可下载范围、文件哈希和 Windows Authenticode 发布者。

普通本机构建的安装版和便携版均显示「未配置生产更新源」。正式构建需要授权的 Windows 签名身份和本机 .NET Framework 编译器。便携版运行 `npm.cmd run build -- --release-policy=<absolute-path>`，使用 `win32-x64` 目标，产物位于 `release/windows/stable`。安装版运行 `npm.cmd run build:installer -- --release-policy=<absolute-path>`，使用 `win32-x64-setup` 目标，产物位于 `release/windows/stable/installer`。两种版型分别使用自己的 HTTPS 清单地址、安装包路径范围、发布序号和防降级记录。安装版的签名清单必须包含 `"edition": "setup"`，资产文件名为 `ClaudeBrowser-Setup.exe`。

安装版更新先保存账号资料并退出程序，再调用当前用户的 NSIS 安装流程。安装完成后校验本机程序的版本及签名，通过后重新打开。从未配置更新源的旧版本过渡时，需要先手动安装首个带正式更新策略的版本。已实测签名测试版从 0.6.99 通过回环更新源升到 0.7.0，自动重启并保留合成 A、B 的配置、标签及各自的登录。真实站点会话仍待验证。

正式自动更新的安装包使用版本标签 `windows-setup-v<version>` 下的 `ClaudeBrowser-Setup.exe`，清单里的下载地址必须指向该版本资产。安装版的生产策略可固定 `https://raw.githubusercontent.com/ForceMind/Claude-Studio/windows-updates/win32-x64-setup.json` 为清单地址，并将 `https://github.com/ForceMind/Claude-Studio/releases/download/` 设为资产路径前缀。先上传并核对已签名的安装包，再更新 Ed25519 签名清单。应用只允许受策略认可的 GitHub Setup 资产经专用代理跳转一次到 GitHub Release CDN，下载后仍验证清单中的大小、SHA-256 和 Windows 发布者签名。

## 构建与验证

本机固定更新目录由工作树里的 .browser-local/install-directory.txt 指定。通过包检查后，构建会把更新后的 ClaudeBrowser.exe 复制到该目录。

开发环境需要 Windows x64 和 Node.js 22.18 或更新版本。在浏览器工作树运行 `npm.cmd ci`、`npm.cmd run setup` 和 `npm.cmd run build`。构建先在 `release/` 生成便携包，解包验证后更新根目录 `ClaudeBrowser.exe`。便携版可用 `npm.cmd run verify:package` 复核根目录的包。安装版用 npm.cmd run build:installer 构建到 release/windows/installer，可用 npm.cmd run verify:package -- --installer 复核。安装版构建和便携版更新策略分开。给打包命令附加 -- --check-only 可生成独立检查包到 release/windows/checks/<version>/，适合只检查代码和包内容。

`npm.cmd run typecheck` 检查 Electron 和 React 代码的类型。`npm.cmd test` 使用合成地址、临时设置和回环代理验证账户、导航恢复及代理故障。EXE 校验直接读取包内的 x64 内核、入口和渲染资源。公开官网本轮采用静态检查，桌面应用的自签升级另有合成会话实测。代理端口可连接仅表示 TCP 监听正常。实际站点登录、语言和时区读数、DNS 代发及宿主联网对照见[浏览器分支路线图](ROADMAP.md#浏览器原型分支)。

### Windows GitHub Actions

`claude-browser` 的应用源码、依赖或工作流变更会触发 Windows x64 合成测试、安装版与便携版检查，以及 0.8.2 和 0.8.6 合成资料迁移。双包实测还覆盖默认独立模式、重启、清理 A 后的旧分区摘要与单进程回退。常规 CI 下载项目固定的官方 Electron。手动触发 `windows-ci.yml` 时，勾选 `p1_soak` 可运行两小时连续压测。该选项要求预先配置实验内核输入，任务上限为 165 分钟，普通推送仍为 40 分钟。预编译实验内核的输入和验收证据见 [Windows CI 接手](ROADMAP.md#windows-github-actions)。
