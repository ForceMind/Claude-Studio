# Windows 同桌面双空间路线图

## Windows 0.13.3 合成验收（已通过，未发布）

- 草稿与休眠 · 合成用例先复现跨会话空草稿和异常后休眠被阻止，修复后 14/14 单测通过。每个账号的每个标签最近 20 条会话共用一份加密记录，兼容旧版单条。仅清当前页面，完整导航提交后释放旧错误。
- 迁移与内存 · 0.13.2 两条错误都发生在重启加载 /a 时，旧合成代理主动销毁所有连接。改为限定域名和临时证书的回环 HTTPS 服务，要求两个旧版本重启均读到夹具页面。长压按主壳、A、B 分别观测主进程和渲染器私有内存、主进程堆、活动资源及监听器，静置 30 秒再测。
- 更新与诊断 · 按包类型及已验签清单摘要区分未完成下载。重启重新检查并确认下载后，读取本地前缀计算哈希，仍执行整包校验与平台验签，错位或损坏后丢弃。安装版、便携版均合成验证两次中断后 0 → 6 → 11 字节续传。窗口菜单「诊断」默认不落盘，可选加密保留最近 100 条事件。清除账号时同步清理，关闭保留会清空记录。
- 本机类型检查通过，合成单测 181 通过、3 跳过（平台反向用例和本卷无 8.3 别名的两项）。初次回归发现诊断刷盘监听器干扰退出测试，改在最终退出时同步刷盘后通过，保留原断言。
- 功能提交 [b667248](https://github.com/ForceMind/Claude-Studio/commit/b6672489c503f802fd8167d5f9705c2a7cfb4b61) 的 [官方内核短测](https://github.com/ForceMind/Claude-Studio/actions/runs/53016422988) 和 [实验内核完整验收](https://github.com/ForceMind/Claude-Studio/actions/runs/53017492658/job/164162187378) 均通过。两轮各 183 通过、1 平台跳过、0 失败。复用实验 Electron 45.4.1，electron.exe SHA-256 为 F15D5D4767C1F59904CE67003A7797342F6854F9194751A4607A4F1D944A934A，未重编内核。
- 两轮均验证 0.8.2、0.8.6 重启后的 HTTPS 合成页，未再出现 ERR_EMPTY_RESPONSE 和 ERR_SOCKET_NOT_CONNECTED。两种包均通过迁移、清除和重启保护。跨环境 28/28 MATCH、0 INCOMPLETE，A/B 在同一标签往返两个会话、立即撤销、隐藏冷重启后草稿与阅读位置 431、782 通过。弹窗脱敏记录检查通过。续传、记录加密与清理使用合成单测，未连接生产更新源进行实际升级。
- 150% 缩放连续 7,200.455 秒，切换账号 12,994 次，P50 41.95 毫秒、P95 45.64 毫秒、最大 186.72 毫秒。弹窗 1,444 次，循环内自然代理恢复 0 次。121 次采样中进程数保持 4/5/5，主进程及渲染器身份不变，A、B 各 2 个 WebContents，应用监听器数保持 5/3/3，所有 14 个进程退出。
- 私有内存（主壳、A、B 合计）首样 511 MiB，15 分钟 573，60 分钟 583，120 分钟 579，静置 30 秒 548。后四个 15 分钟窗口中位数 579、579、581、582 MiB。首末主壳渲染器 52 → 73 MiB，三组主进程合计 195 → 219 MiB。增量集中在预热期，静置回落 31 MiB，未看到进程、页面或监听器持续累积。私有内存未回到首样，不能排除更长运行时的增长。
- [实验内核未签名检查包与 SHA256SUMS.txt](https://github.com/ForceMind/Claude-Studio/actions/runs/53017492658/artifacts/18359435256) 保留 3 天。两份 EXE 分别解包验证。仅使用合成资料，未接触真实账号或替换安装，未发布新版或更新清单。已核对临时下载密钥、摘要变量、未公开草稿和 14 个本地分片全部清理，GitHub Latest 仍为 v0.13.2。

| 实验内核检查包 | 字节 | SHA-256 |
| --- | ---: | --- |
| ClaudeBrowser-Setup.exe | 155114124 | 9367e7575e253984174f310faf5e2d4a437ab6612cd950fcebcf0ebc4cc2096b |
| ClaudeBrowser.exe | 143898502 | 5b2365443a2e3d406fc9a39184bcebc1b5e9fc0a29e7c1d7a120ddbe4d0d3d3a |

## Windows 0.13.2 项目签名版发布

- [GitHub Latest v0.13.2](https://github.com/ForceMind/Claude-Studio/releases/tag/v0.13.2) 指向 `2d74742`。安装版、便携版与 [SHA256SUMS.txt](https://github.com/ForceMind/Claude-Studio/releases/download/v0.13.2/SHA256SUMS.txt) 经过公开下载回检，大小和 SHA-256 与下表一致。
- [生产清单 f12c5e8](https://github.com/ForceMind/Claude-Studio/commit/f12c5e8776de73da12b1c1520ed8cea4dc9d403f) 同时更新两个版型，从序号 7 升至 8。已从公开地址回读并核验 Ed25519 签名、文件、大小和摘要，有效至北京时间 2035 年 12 月 31 日结束。
- [仓库首页](https://github.com/ForceMind/Claude-Studio/commit/a9c987b97213888d99bc07a0fa1eb042d243c898)及[浏览器分支](https://github.com/ForceMind/Claude-Studio/commit/e8bc36af4c236dd4c2ffdd4ea70c2c3d9c6ab7aa)已核对安装版、便携版和校验清单链接。[Cloudflare Pages 生产部署](https://1557e698.claude-studio-1pm.pages.dev)与 [GitHub Pages 构建](https://github.com/ForceMind/Claude-Studio/actions/runs/53006345456)使用同一份官网文件。[官网](https://claude-studio.xincreates.com/)、[默认域名](https://claude-studio-1pm.pages.dev/)及[镜像](https://forcemind.github.io/Claude-Studio/)均返回 HTTP 200，首页与部署文件逐字节一致。
- 正式更新源验收通过。[安装版](https://github.com/ForceMind/Claude-Studio/actions/runs/53006347349/job/164124893339)及[便携版](https://github.com/ForceMind/Claude-Studio/actions/runs/53006347349/job/164124893623)均由公开的 0.13.1 升级到 0.13.2。便携版另外使用带当前更新助手的 0.13.1 版本号测试副本，确认实际使用 Windows 8.3 临时短路径。三次均从生产源下载 0.13.2，核对 SHA-256，收到 INSTALLED 回执。自动重启和再次启动后，A、B 合成登录独立，设置、四个标签、顺序及选中项保留。

## Windows 0.13.2 项目签名候选与升级演练

1. **签名原包验收通过**。基于 `818213e`（功能代码 `f66d39b`），复用已核对 SHA-256 的预编译实验 Electron 45.4.1。长期项目自签双包输出至 `release/windows/project/0.13.2/`，附 `SHA256SUMS.txt`。安装包和便携包均已解包，逐一核对外层程序、主程序、更新助手、内置公钥和下载策略。与 `029d89b` 一致的 0.13.1 更新模块和原包内助手，使用本地原包字节与仅在内存中签发的短时 Ed25519 清单，分别通过下载后及安装前验签。签名演练期间未发布应用或改动生产清单。

| 签名原包 | 字节 | SHA-256 |
| --- | ---: | --- |
| 安装版 ClaudeBrowser-Setup.exe | 154477976 | `04019e3f9a40fc4a70ffcd86cfa3a3869f1b0a51a1b8901a0aa795511eb6a612` |
| 便携版 ClaudeBrowser.exe | 140903368 | `1202d2adcfce082aed197b733556d1474040c2fcbb323600f5c6ac3f9122db6d` |

2. **实际升级与二次启动通过**。使用 0.13.1 与 0.13.2 源码、独立安装标识、临时证书、回环 HTTPS 和合成资料构建隔离副本。脚本确认下载及安装，旧版实际下载、验签、退出并调用更新助手。NSIS 安装版和便携替换都收到 `INSTALLED`，从启动旧版至第二次恢复核验分别耗时 62.398 秒和 99.910 秒。两版均核对传输摘要、升级后程序及三个独立启动进程，便携版旧包备份与起始包字节一致。
   - 仅旧版发放 A、B 的合成登录。自动重启及再次隐藏冷启动后，登录保持独立，设置、四个标签、顺序、选中项均保留。草稿及阅读位置首次恢复到 312、564，修改后第二次恢复到 431、782。每版均核对两份加密记录。测试安装项已卸载。演练日志保存在本机 `.prototype/local0132/`。

3. **本机原位升级通过**。旧版文件与 0.13.1 的签名安装版相符。0.13.2 的项目签名安装包以更新模式执行，NSIS 用时 19.94 秒，退出码 0。注册版本 0.13.2，主程序版本 0.13.2.0。主程序、ASAR 及安装标记均与候选包一致。仍沿用原外部便携资料，资料选择、设置、标签状态的摘要及资料文件元数据与升级前相同。应用保持关闭，没有读取个人登录凭据或验证线上会话。已清理测试副本、临时密钥和合成资料。

## Windows 0.13.2 候选

以 17cdae3 为基线，限合成资料，不改本机安装、公开下载或更新清单。按顺序验收以下五项。

1. 已完成 · 超过 10 万字符时保留最近有效记录、告警并阻止休眠。新对话和已有对话均覆盖。
2. 已完成 · 临时写入失败后撤回已保存内容，恢复正常刷盘和休眠判定。本机 12 项草稿合成测试通过。
3. 已完成 · 独立实例复用普通页面，每实例最多 5 页、10 分钟。排除登录、邮箱、链接交接、活动弹窗等页面。A、B 同标签 ID 和网址撤销后各自找回原网页内存标记，登录页标记均未保留。另测强制销毁后立即撤销和隐藏冷启动，草稿与阅读位置 431、782 均恢复。
4. 已完成 · 现有诊断报告按顺序导出最近 100 条事件，仅保留事件类型和动态账号序号。仅存于本次运行内存，清除账号时同步移除关联记录。页面加载结果不代表登录结果。
5. 已完成 · [功能提交 f66d39b](https://github.com/ForceMind/Claude-Studio/commit/f66d39b231a6205888c8d0c8d03b7c0543ecef6f) 的[常规 CI](https://github.com/ForceMind/Claude-Studio/actions/runs/52962675645)与[实验内核两小时压测及双包验收](https://github.com/ForceMind/Claude-Studio/actions/runs/52964419491/job/163984897803)均通过。该轮验收时的公开版为 0.13.1。

### 0.13.2 验收记录

- 本机类型检查通过，179 项非浏览器测试中 176 项通过、3 项按平台或卷条件跳过。云端 Windows x64 类型检查通过，178 项通过，跳过 1 项非 Windows 用例，0 失败。复用实验 Electron 45.4.1，归档和 EXE 的 SHA-256 分别以 0E60DEFE 和 F15D5D47 开头，均通过完整摘要验证。未在本机启动浏览器或重编内核。
- 0.8.2 和 0.8.6 合成迁移、重启、清除与回退保护通过。迁移站点仍各有一条加载警告 ERR_EMPTY_RESPONSE 和 ERR_SOCKET_NOT_CONNECTED，原因未确认。跨环境 28/28 MATCH，0 组 INCOMPLETE。合成邮箱转交、取消、脱敏报告以及弹窗打开、加载和关闭事件检查通过。1 倍及 1.5 倍布局、遮挡、弹窗与代理故障恢复通过。
- 150% 缩放连续 7,200.347 秒，切换账号 13,370 次，P50 37.75 毫秒，P95 42.31 毫秒，最大 151.66 毫秒。弹窗 1,486 次，循环中自然触发的代理恢复 0 次。121 次采样中主壳、A、B 进程数保持 4、5、5，主进程与渲染器身份稳定。三组私有内存首末值分别为 182→215、175→183、160→183 MiB，合计增加 64 MiB。退出时 14 个进程全部结束。仅代表本轮合成负载，不据此排除更长时间的内存增长。
- [未签名检查归档 18336592311](https://github.com/ForceMind/Claude-Studio/actions/runs/52964419491/artifacts/18336592311) 按工作流保留 3 天，含双包与 SHA256SUMS.txt。上传摘要与 Actions 归档元数据一致，ZIP 共 299,009,755 字节，SHA-256 为 5c66fb923674ceec7bbedfe54c9dc8a557d0a22e23a9c2411ebd498df07fbffa。临时内核草稿、14 个分片、下载密钥与摘要变量已清理。未签名发行、未更新生产清单、未使用真实账号或换装。

| 已独立解包校验的检查包 | 字节 | SHA-256 |
| --- | ---: | --- |
| 安装版 ClaudeBrowser-Setup.exe | 155112770 | 79ddfbfc9a8c8f19c621b8253528a6b72287c05ba648bb9d32a15e698ca1a0fe |
| 便携版 ClaudeBrowser.exe | 143896348 | 8669a33a7a25d7caf01858f157854e36b0f09bbe75d8aed6fb80b8cbf5003257 |

## Windows 0.13.1 项目签名版发布

- [GitHub Latest v0.13.1](https://github.com/ForceMind/Claude-Studio/releases/tag/v0.13.1) 指向 `029d89b`。安装版、便携版与 [SHA256SUMS.txt](https://github.com/ForceMind/Claude-Studio/releases/download/v0.13.1/SHA256SUMS.txt) 经过公开下载回检，大小和 SHA-256 与下表一致。
- [生产清单 6299288](https://github.com/ForceMind/Claude-Studio/commit/62992887725ee2be7f3427c4cc5813710a6be870) 同时更新两个版型，从序号 6 升至 7。已从公开地址回读并核验 Ed25519 签名、文件、大小和摘要，有效至北京时间 2035 年 12 月 31 日结束。
- [默认分支首页](https://github.com/ForceMind/Claude-Studio/commit/4ff48913d59ed0ee466a872e22d71c2b9764cf77)和[浏览器分支文档](https://github.com/ForceMind/Claude-Studio/commit/f387164c412d2ef9c60f4e1fe9e7c61ff7cb2a0f)均已核对安装版、便携版和校验清单链接。[Cloudflare Pages 生产部署](https://5fb699b4.claude-studio-1pm.pages.dev)与 [GitHub Pages 构建](https://github.com/ForceMind/Claude-Studio/actions/runs/52957642736)使用相同的官网文件。[官网](https://claude-studio.xincreates.com/)、[默认域名](https://claude-studio-1pm.pages.dev/)和[镜像](https://forcemind.github.io/Claude-Studio/)均返回 HTTP 200，首页与发布文件逐字节一致。
- 正式更新源实测通过。[安装版](https://github.com/ForceMind/Claude-Studio/actions/runs/52957645059/job/163962451920)任务用时 1 分 34 秒，[便携版](https://github.com/ForceMind/Claude-Studio/actions/runs/52957645059/job/163962452251)任务用时 5 分 28 秒，含 Windows 8.3 短路径复验。三次均由公开的 0.13.0 读取序号 7、下载并核验 0.13.1，更新助手返回 `INSTALLED`。自动重启和再次启动后，A、B 合成登录保持独立，设置、四个标签、顺序与选中项均保留。

## Windows 0.13.1 项目签名候选与升级演练

1. **签名原包已验收**。基于 `5baca5a`（应用代码 `57663d2`），复用预编译实验 Electron 45.4.1。两种分发形式均使用长期项目自签证书，输出在 `release/windows/project/0.13.1/`，附 `SHA256SUMS.txt`。已解包核对外层程序、主程序、更新助手、内置清单公钥和对应下载策略。使用与 `45ad750` 一致的 0.13.0 更新模块和原包内助手，通过仅驻内存的短时项目签名清单及本地原包字节，分别完成下载后和安装前验签。签名演练阶段未发布应用或修改生产清单。

| 签名原包 | 字节 | SHA-256 |
| --- | ---: | --- |
| 安装版 ClaudeBrowser-Setup.exe | 154476632 | `9ed9da1f7bf1ce4e2848d658b3150fa4b5d0388f03785658cf47a22f6e81c4dd` |
| 便携版 ClaudeBrowser.exe | 140909528 | `afc3930428e8494613bc5a2a0e3f61d928defecabbac24edfaebe73903fe5634` |

2. **两种实际更新演练通过**。从 0.13.0 和 0.13.1 源码构建隔离副本，使用单独安装标识、临时测试证书、回环 HTTPS 与合成资料。脚本操作应用内确认，实际执行检查、下载、验签、退出、安装与自动重启。两版均收到 `INSTALLED`，核对传输摘要、升级后主程序、三个进程 ID 和再次冷启动。从旧版启动计至第二次恢复核验，安装版 NSIS 覆盖演练用时 103.724 秒，便携版替换演练用时 128.757 秒，均不含首次部署。便携版 `previous.exe` 与旧版字节一致。测试安装项已卸载。
   - 每版仅在旧版发放 A、B 各自的合成登录。自动重启及再次冷启动后，服务端均识别原账号。设置、四个标签、顺序、选中项保持不变。首次恢复两份草稿和位置 312、564，修改后强制隐藏窗口冷启动，确认两实例不可见且分别恢复到 431、782。使用两份加密记录。演练日志在本机 `.prototype/local0131/`。
3. **本机安装版升级通过**。安装程序以更新模式原位覆盖，NSIS 退出码 0，用时 25.53 秒。注册版本为 0.13.1，主程序版本为 0.13.1.0。已安装的主程序、ASAR 和安装标记 SHA-256 均与验收通过的安装版一致。沿用原有外部便携资料目录，升级前后资料选择、设置和标签状态文件摘要及资料目录文件元数据一致。未读取登录凭据或启动真实账号，线上会话有效性未实测。临时测试密钥、测试安装项、副本和合成资料已清理。

## Windows 0.13.1 候选修复与验收

[修复提交 57663d2](https://github.com/ForceMind/Claude-Studio/commit/57663d219e49fe911159add0f7b03bc400847c2d) 已通过 [Windows Actions 52943341126](https://github.com/ForceMind/Claude-Studio/actions/runs/52943341126/job/163914733072)，用时 7 分 41 秒。复用已编译的实验 Electron 45.4.1，运行器校验 ZIP 与 EXE 的 SHA-256。检查包验收时公开版为 0.13.0。该轮没有签发更新清单、发布应用、替换本机安装或使用真实账号。

1. **快速关标签**。网页脱离视图后，等待已有采样并在 1.1 秒期限内尝试保存最后一次输入和阅读位置。同 ID 快速撤销和进程退出均等待保存，超时提示且丢弃迟到结果。回环 HTTPS 专项中，A、B 使用相同网址和标签 ID，编辑后立即关闭并撤销。两份不同的草稿和阅读位置 431、782 均恢复。
2. **隐藏冷启动**。文档就绪后按已有加密记录恢复，编辑器或历史消息未就绪时最多重试约 15 秒，不启动常驻后台采样。合成测试只在临时工作进程副本中将可信来源替换为回环测试域名。关闭进程后以同一份合成资料隐藏启动，A、B 均在保持不可见时恢复对应草稿及位置 431、782。10 项恢复测试含网页草稿优先、发送后不回填和超时保护。
3. **安装版与便携版弱网下载**。连续 90 秒无进度才超时，本次下载内最多退避重试 3 次。按实际落盘位置续传，严格核对 206 范围，200 从头重写。退避后重新核对候选清单，保留完整哈希及平台签名验证。22 项更新测试覆盖持续慢速、断流、错误区间、签名过期和代理转发。退出后不保留未验完的半包。
4. **发布工具慢网处理**。草稿逐文件上传，每份上限 2 小时。超时后核对草稿 ID、分支和摘要，仅重试缺失文件。大附件按 8 MiB 连续区间回读后核对整包哈希。14 项模拟发布测试通过，含回执丢失、分段断流、错误范围和并发变更。未在生产源上传新版或做真实升级。

### 0.13.1 验收记录

- 本机类型检查通过，176 项非浏览器测试中 173 项通过、3 项按平台或卷条件跳过、0 失败。云端类型检查通过，175 项通过、1 项非 Windows 用例跳过、0 失败，两项 8.3 短路径测试均通过。
- 两种包的旧版合成资料迁移、重启、清除 A 和回退保护断言通过。0.8.2、0.8.6 迁移阶段分别出现一条合成站点加载警告 `ERR_EMPTY_RESPONSE`、`ERR_SOCKET_NOT_CONNECTED`。检出时一次网络空响应由 Actions 重试恢复。
- 1 倍及 1.5 倍缩放的布局、窗口、弹窗和代理恢复通过。跨环境一致性 28/28，0 组不完整。原生内容与历史媒体对照均通过。运行常规合成套件，未另跑可选的两小时压力测试、物理输入法和扬声器测试或系统级抓包。
- [未签名检查包及 SHA256SUMS.txt](https://github.com/ForceMind/Claude-Studio/actions/runs/52943341126/artifacts/18322160037) 按既有策略保留 3 天。两份 EXE 分别解包核对。临时内核草稿、本机 14 个分片、下载密钥和哈希变量均已清理。原内核保留。

| 检查包 | 字节 | SHA-256 |
| --- | ---: | --- |
| 安装版 ClaudeBrowser-Setup.exe | 155111533 | `ced72bf7297ef474db4a5ecd7a8ca8412f8420abe32f758cddf4f2ac15dec3f2` |
| 便携版 ClaudeBrowser.exe | 143896006 | `077ada97e0f935c9f5acae5370195e5a67e061efa894881eb77aad209b255957` |

## Windows 0.13.0 项目签名版发布

- [GitHub Latest v0.13.0](https://github.com/ForceMind/Claude-Studio/releases/tag/v0.13.0) 指向 `45ad750`，复用下表已验收的安装版和便携版。[SHA256SUMS.txt](https://github.com/ForceMind/Claude-Studio/releases/download/v0.13.0/SHA256SUMS.txt) 与两个公开下载文件逐一匹配。
- 首次上传超时后在原草稿补传缺失附件。安装版整包回检超时，保留来自公开地址的开头，按 HTTP 206 补齐并检查连续性和重叠内容。便携版按 17 段回检。两版均核对每段范围、长度、全文件大小和 SHA-256。临时入口仅替换下载读法，签名、验包、发布分支保护和回读使用原发布模块。
- [生产清单 cdc0b4a](https://github.com/ForceMind/Claude-Studio/commit/cdc0b4a3e9b70f1f4a34a151c398596d89623236) 将两份清单在同一提交从序号 5 升至 6。已回读正式地址并验证 Ed25519 签名，均指向对应的 0.13.0 附件，有效至北京时间 2035 年 12 月 31 日结束。
- 已更新[默认分支首页](https://github.com/ForceMind/Claude-Studio/commit/bd35ce64d51aa2e66793dcf6cdec1e3b846c9fb8)的浏览器入口。[浏览器分支文档和验收配置 328a29c](https://github.com/ForceMind/Claude-Studio/commit/328a29c430fc5758206fc5c40a6f7041ad093150) 同步到 0.13.0。[官网](https://claude-studio.xincreates.com/)、[Cloudflare Pages 默认域名](https://claude-studio-1pm.pages.dev/)及 [GitHub Pages 镜像](https://forcemind.github.io/Claude-Studio/) 均返回 HTTP 200，HTML 与 `docs/index.html` 一致，含各两处安装版、便携版入口和校验清单。对应 [Cloudflare 部署](https://9983f8df.claude-studio-1pm.pages.dev/)及 [GitHub Pages 构建](https://github.com/ForceMind/Claude-Studio/actions/runs/52932529528)。
- [正式更新源合成验收](https://github.com/ForceMind/Claude-Studio/actions/runs/52932531810) 通过。[安装版](https://github.com/ForceMind/Claude-Studio/actions/runs/52932531810/job/163878605515) 用时 1 分 47 秒，[便携版](https://github.com/ForceMind/Claude-Studio/actions/runs/52932531810/job/163878605698) 用时 5 分 55 秒。Windows 运行器使用公开 0.12.2 原包，启动读取序号 6，实际下载 0.13.0，SHA-256 匹配并收到 `INSTALLED`。自动重启和二次启动后，A、B 的合成登录仍独立，设置、4 个标签、顺序和选中项均保留。此次发布未操作真实账号或替换本机安装。

### 项目签名与本机升级记录

1. 已完成原包检查。基于 `3f5e91a`（应用代码 `fa98371`），复用已编译的实验 Electron 45.4.1。长期项目证书签署的安装版与便携版均经解包、资源及入口复核。本地目录为 `release/windows/project/0.13.0/`，校验文件为 `SHA256SUMS.txt`。

| 候选原包 | 字节 | SHA-256 |
|---|---:|---|
| `installer/ClaudeBrowser-Setup.exe` | 154,475,640 | `4c93cb08ea394899500b10ec0cc17eab8b5a84c9bfdf8505117263b45707d3cc` |
| `portable/ClaudeBrowser.exe` | 140,896,856 | `32567b9b19e264f043b3fddca6539345403ec4b82962ee73a999527c02a6286a` |

2. 已完成原包离线更新验签。复核 0.12.2 和 0.13.0 两种分发形式的外层程序、主程序、更新助手和内置策略。以仅驻内存的短效项目 Ed25519 签名清单和本地原包字节运行 0.12.2 更新模块，旧包内助手分别通过下载后和安装前验签。未使用线上源下发候选包。
3. 已完成实际升级演练。以 0.12.2（`6b0a832`）和本批 0.13.0 源码构建独立安装标识的测试副本，用临时测试证书、回环 HTTPS 源和合成资料隔离正式注册项。由脚本操作下载、安装确认，更新助手实际完成 NSIS 覆盖或便携替换并自动重启。两版均校验传输哈希、`INSTALLED` 回执、新进程、安装文件和第二次冷启动。安装版 51.928 秒，便携版 75.457 秒（旧应用启动至第二次恢复校验，不含首次部署），便携版 `previous.exe` 与旧测试包字节一致。
   - 每版 A、B 仅在旧版首次发放合成登录，重启后验证服务端仍收到各自登录、配置和 4 个标签不变。两份加密记录在升级后恢复草稿及位置 312、564，更新草稿后冷启动恢复 431、782。
   - 首次强制隐藏冷启动时 A 恢复超时，原数据保留。对同一份资料改用正常窗口启动后两账号恢复，再从旧版完整重跑双包通过。保留全部断言，未修改产品逻辑。强制隐藏启动不计为通过。临时注册项已移除。合成日志在本机 `.prototype/local013/`。
4. 已使用长期签名的安装版原包将本机 0.12.2 原位升级至 0.13.0，NSIS 退出码 0。注册版本、主程序版本、主程序文件、ASAR 及安装标记通过核对。保留原资料目录，选择文件和目录内全部文件在升级前后联合摘要一致。程序保持关闭，未验证真实站点的登录有效性。
5. 已清理演练私钥、临时程序和合成资料。保留签名双包、0.12.2 回退包及本地日志。以上为发布前的验收记录，后续公开发行结果见本节开头。

## Windows 0.13.0 候选 · 可靠性与网页兼容性

范围为 `5b00d35` 上的 3 项 P0、10 项 P1。仅合成资料，Windows 实验内核沿用已核对的 ZIP `0e60defe21de37f2…` 和 EXE `f15d5d4767c1f599…`。不重编 Chromium，不安装、不发布，不更改线上更新清单。

1. 已完成 · 配置被截断或只剩备份时原子恢复，保留有效副本，校验目录不提前写入，恢复启动不清草稿。地区任务按完整上游匹配，诊断与配置摘要只导出匿名选项。类型检查和 34 项合成单测通过。
2. 已完成 · 邮箱按空间读取及刷新出口，设置放弃时恢复休眠选项；四项环境与设备配置分栏说明，使用真实标签渲染 PID。后台休眠先确认页面、HTTP 请求、弹窗、音频与草稿刷盘，再核对活动空间。49 项本地合成回归通过。
3. 已完成 · 原生编辑、音频、图片与语音兼容性，离线报告区分断言失败、采集不全和未测；共享邮箱取消及转给 A、B 后核对目标合成 Cookie 和站点存储。新增传输、弹窗与草稿失败保护回归。本地 `npm.cmd run typecheck` 通过，`npm.cmd test` 151 通过、3 跳过（非 Windows 反向测试、本卷无 8.3 别名两项）、0 失败。未在本机运行浏览器。
4. 已完成 · GitHub Actions 实验内核常规完整合成回归、双包独立验包和 SHA-256 清单复核，临时输入已清理。

| 编号 | 行为和验收依据 |
|---|---|
| P0-01 | 先校验再修复设置，保留坏副本与有效备份，二次读取一致；安装版沿用目录与恢复草稿覆盖在 `enhanced-features` 和 `production-shell`。 |
| P0-02 | 在 A 编辑 B 的独立代理 URL，匹配结束后放行 B 导航；切换上游作废旧响应。 |
| P0-03 | 匿名配置摘要和诊断均使用字段白名单；不再导出账号名、邮箱、自由文本、代理地址、设备种子及稳定 ID，摘要不作为可还原备份。 |
| P1-01～04 | 共享邮箱和账号出口按空间区分；放弃编辑还原休眠值；区分已保存、应用及当前网页四项验证，设备配置另列；渲染隔离仅比较已就绪的真实标签 PID。 |
| P1-05 | 休眠前检查活动请求、流式响应、上传、授权弹窗、邮箱选择、音频与加密刷盘。保留切回作废、拒绝休眠及唤醒重启断言。 |
| P1-06～08 | 产品恢复原生音频采样和复制、文字几何、像素与 PNG 导出、语音对象。旧配置字段可读；相同源内容不再要求跨账号改变。旧版差异断言仅在独立临时对照进程运行，产品用 `dist-app` 原件验证。 |
| P1-09～10 | 缺失上下文、ICE 超时或断言失败必须报告并失败；未做系统级抓包，不推断宿主零流量。测试链接在目标导航前映射到回环域名，使用虚构数据。 |

### Windows 0.13.0 实验内核验收记录

- [Windows checks and packages · fa98371](https://github.com/ForceMind/Claude-Studio/actions/runs/52901061371/job/163775697574) 通过。沿用 Electron 45.4.1，runner 校验归档 SHA-256 `0e60defe21de37f275c2d097cd3532a0d7353f3f54a834ecba16599629fd3f2c`，内核 EXE `f15d5d4767c1f59904ce67003a7797342f6854f9194751a4607a4f1d944a934a`。类型检查通过，单测 153 通过、1 跳过、0 失败。Windows 8.3 短路径两项均通过，跳过项仅适用非 Windows x64。
- 0.8.2 旧壳合成资料完成迁移与重启。0.8.6 合成资料在两种检查包均通过升级、重启、清除 A 和共享模式回退验证，A 的旧登录未回流。0.8.2 夹具主动断开回环连接，日志中的 `ERR_EMPTY_RESPONSE` 对应这一设置。未接触真实站点、账号和个人资料。
- 真实 React 设置窗放弃修改后恢复 30 分钟。A/B 环境卡均呈现 4 行，对 HTTP 读数不全明确提示。100% 和 150% 缩放各通过 30 次移动、6 个虚拟显示器偏移、遮挡、窗口焦点、弹窗、代理恢复、30 次切换与 4 个弹窗的短时稳定性检查，均正常退出。三轮原生合成回归通过，A/B 首次与重启后 7 类上下文合计 28/28 MATCH、0 INCOMPLETE。
- 当前构建与历史媒体对照分别通过。产品 A、B 各验证 4 个音频偏移、3 种 PNG 导出和解码、4 档缩放的中英文混排选区与长文本编辑、3 个原生语音对象的赋值。对照仅保留旧断言，不计入产品媒体能力。未实测物理输入法候选窗、扬声器播放、真实多屏或长时间压力。
- 合成邮箱验证取消、A 和 B 三条路径，核对目标存储及一次性选择。后台流式响应、暂停中的 4 MiB 上传和授权弹窗均阻止休眠，结束后可休眠并恢复。两个账号的本地 ICE 收集正常结束，收到 0 个候选；不作系统 DNS、网卡流量或物理设备隔离结论。
- [GitHub Actions 未签名检查归档](https://github.com/ForceMind/Claude-Studio/actions/runs/52901061371/artifacts/18303569392) 保留 3 天。本地检查副本为 `release/windows/native-checks/0.13.0/Windows-x64-checks-18303569392.zip`。299,005,734 字节，SHA-256 `9d08746871d7343ae3301db9f404ef8db244a77a82875a9c43362760b06cfba3`，与 GitHub 摘要一致。双包经独立解包验入口、安装标识、ASAR 和内核资源，下载复算与 `SHA256SUMS.txt` 及 runner 记录一致。

| 归档成员 | 字节 | SHA-256 |
|---|---:|---|
| `installer/ClaudeBrowser-Setup.exe` | 155,110,213 | `15fc244dc1da618d3ea8257c67b3a482a9a2f0ec5455d6ab89e52c588aa1bbfa` |
| `portable/ClaudeBrowser.exe` | 143,894,884 | `73f5b47a4c044851d091e08614abb29e44325dc10013f3daccf52ce0d2f9cfaa` |

已回读确认临时草稿、标签、Actions 下载密钥与哈希变量均不存在。已清除本地临时分片及传输脚本，原始预编译内核保留。验收止于候选包，无安装、签名、发布、部署或线上更新清单变更。

## Windows 0.12.2 后续增强与全离线指纹浏览器模拟实验室

- 以 `33cd174` 为基线，完成剩余工程与指纹隔离能力补齐（未变更公开下载包、更新清单或本机 0.12.2 安装）：
  - **Worker / Audio / MediaDevices 指纹一致性补齐**（`browser/fingerprint.mjs`）：Worker 侧补齐 `WebGLRenderingContext` / `WebGL2RenderingContext` 及 `OffscreenCanvasRenderingContext2D.getImageData` / `OffscreenCanvas.convertToBlob`（与主文档共享账号种子 PRNG），消除主文档与 Worker 的 GPU/Canvas 交叉检验差异；主文档补齐 `AudioBuffer.copyFromChannel`、`AnalyserNode.getFloatFrequencyData`、`navigator.mediaDevices.enumerateDevices` 拓扑隔离与 `navigator.webdriver` 标准化。
  - **带认证 HTTP 与 SOCKS5 零 DNS 泄漏代理中继**（`browser/relay.mjs`、`browser/settings.mjs`、`browser/shell/network.ts`）：在保持原有本机端口零开销 TCP 转发的同时，支持按账号配置 `http://[user:pass@]ip:port` 与 `socks5://[user:pass@]ip:port`；严格限制仅允许数字 IPv4 上游（杜绝宿主系统 DNS 泄漏），SOCKS5 握手遵循 RFC 1928/1929 并强制使用 `ATYP=0x03` 将目标域名交由上游远端解析。
  - **`settings.json` 备份自愈、账号分组筛选、休眠设置与脱敏诊断**（`browser/settings.mjs`、`browser/shell/diagnostics.ts`、`browser/shell/main.ts`、`browser/shell/renderer.tsx`）：`settings.json` 写入前保留 `.bak` 并在损坏时隔离 `.corrupt` 自动恢复；设置页新增账号分组、关键词筛选、后台空闲休眠时长（关闭 / 10 / 30 / 60 分钟，支持运行期实时生效）以及脱敏配置备份/诊断报告导出（严格隐藏密码、邮箱地址与凭据）；移除最后一个引用共享邮箱的账号时给出保留提示。
- **全离线、零联网、零泄露指纹浏览器模拟实验室**（`browser/tests/check-offline-fingerprint-lab.mjs`，已接入 `.github/workflows/windows-ci.yml`）：
  - 全程仅在 `127.0.0.1` 回环运行临时自签 SAN HTTPS 虚拟站（`fp-main.test` / `fp-cross.test` / `mail-sim.test` / `oauth-idp.test`），账号 A 走带认证 SOCKS5 上游、账号 B 走带认证 HTTP 上游、共享邮箱走独立代理，零公网请求。
  - 本机实测结果：`npm.cmd run typecheck` 通过；`npm.cmd test` **148 通过 / 0 失败 / 1 跳过**；离线指纹实验室 16 项对标维度在官方 Electron 45.4.1（`clientHintsScope=page`）与预编译实验内核 Electron 45.4.1（`clientHintsScope=native`）均 **16/16 PASS**，SOCKS5 `ATYP=0x03` 远程域名解析 3/3、WebRTC IPv4 泄漏 0、断网失败关闭 0 直连逃逸、休眠唤醒进程切换（`50508 -> 55688`）后指纹与 4 层存储 100% 确定性复现。
  - [Windows CI 52704026622](https://github.com/ForceMind/Claude-Studio/actions/runs/52704026622) 在 `28a4d26` 全绿通过（4m40s），云端干净 Windows 节点同样完整通过 148 项单元测试、双包构建校验、旧资料迁移重启、`check-windows-p1.cjs`、`check-client-hint-runtime.mjs` 及新建的 16 维全离线指纹实验室。
  - **“同网双机”深度硬件指纹隔离升级（24 维全离线实验室双内核通过）**：
    - 在 `browser/fingerprint.mjs`、`browser/shell/page-preload.ts`、`browser/shell/network.ts` 新增 `deriveHardwareProfile(fp, language)`，基于账号种子确定性派生 10 项深层硬件/系统差异：WebGL 按 NVIDIA/AMD/Intel 显卡族生成真实硬件参数表（`MAX_VIEWPORT_DIMS` / `MAX_VARYING_VECTORS` 等）与主文档/Worker 同步的 3D `readPixels` 微扰；`Canvas.measureText` + Worker `OffscreenCanvas.measureText` + `Range.getBoundingClientRect` 亚像素字体渲染隔离；`window.matchMedia`（`resolution`/`device-pixel-ratio`/`device-width`）与 `outerWidth/outerHeight` 自洽校验；独立电源画像 `navigator.getBattery()`；主文档与 Worker 一致的独立硬盘配额 `navigator.storage.estimate().quota`；按账号语言匹配的 `speechSynthesis.getVoices()`；独立声卡 `AudioContext.baseLatency` / `AudioDestinationNode.maxChannelCount` 与 `AnalyserNode` 频域隔离；`maxTouchPoints` / `screen.orientation` 及标准模式下的 Windows Build `platformVersion`（JS 与 HTTP `Sec-CH-UA-Platform-Version` 同步，开启限制模式时仍严格置空）。
    - 本机在官方 Electron 45.4.1 与预编译实验内核 Electron 45.4.1 复跑 24 维离线实验室均 **24/24 PASS**（含 `Object.keys(navigator).length === 0` 与 `Function.prototype.toString` 原生签名反穿帮自检）；[Windows CI 52718717048](https://github.com/ForceMind/Claude-Studio/actions/runs/52718717048) 在 `9edc519` 全绿通过（5m31s）。

## Windows 0.12.2 项目签名版发布

- [v0.12.2](https://github.com/ForceMind/Claude-Studio/releases/tag/v0.12.2) 绑定 `6b0a832`（预编译实验内核 Electron 45.4.1）。使用 `tools/windows-release/run.mjs --publish v0.12.2` 完成项目自签双包核验、GitHub Release 附件上传、公开下载 SHA-256 回检与 `windows-updates` 原子提交。
  - 安装版 `ClaudeBrowser-Setup.exe`：154,467,704 字节，SHA-256 `038bfc1bd2e2aa89556b116fe4caf6171f51f9264a06962ea93791b576a0cb0a`。
  - 便携版 `ClaudeBrowser.exe`：140,896,568 字节，SHA-256 `a88e2860fdcfe9d6aa901aa0bdbedb7561fbd9671d965c5a0d1544de0003b94a`。
- [更新分支 71b88ca](https://github.com/ForceMind/Claude-Studio/commit/71b88ca2b7115f0987e697b3020c09f197f5ddb5) 同时更新安装版与便携版 Ed25519 清单并完成线上回读验签，序号由 4 升至 5，有效至北京时间 2035 年 12 月 31 日结束。0.12.0 / 0.12.1 可通过应用内更新菜单发现并升级至 0.12.2。
- 仓库 `README.md`、`docs/index.html`（官网与 GitHub Pages 镜像）及 `tools/windows-upgrade/versions.json`（0.12.1 → 0.12.2，序号 5）已同步。
- [正式源升级验收 52681648922](https://github.com/ForceMind/Claude-Studio/actions/runs/52681648922) 在 `fd0d30c` 双版全绿通过：安装版（1m40s）与便携版（5m39s）均从公开发行的 0.12.1 通过线上 `windows-updates`（序号 5）自动下载、验签、替换并重启至 0.12.2，合成账号登录、设置与标签完整保留。
- 本机安装版（`D:\App\Claude Studio\Installed\ClaudeBrowser`）已获授权原位静默升级：0.12.1.0 → 0.12.2.0，NSIS 返回 0，主程序 `ClaudeBrowser.exe` 与 `resources\app.asar` SHA-256 与 0.12.2 签名候选完全一致。未启动真实会话，未触碰用户账号资料。

## Windows 0.12.2 P0/P1 稳定性与独立实例体验补齐

- 以 `f5172f5`（0.12.2 候选）为基线，完成全量源码审计确认的 P0 与 P1 缺陷修复，未触碰本机安装、正式发布或真实账号资料。
- P0 自动更新退出交接：`InstanceManager` 新增可恢复的 `stopAll()`，`main.ts` 的 `prepareUpdateExit()` 在向原生安装助手发送 `COMMIT` 前先优雅停止全部独立实例进程，确保各账号加密草稿、Cookie 刷盘并释放 `ClaudeBrowser.exe` 句柄；若安装交接提前失败，宿主仍可按需重启实例。
- P1 独立实例代理状态、链接新标签与页面能力对齐：
  - `worker-main.ts` 接入 `AccountNetwork(() => publishState())` 并向主壳透传 `proxyOnline`，主壳 `activeEnvironment()` 和 `snapshot()` 真实反映代理掉线与恢复；同时修复共享进程兼容模式 `snapshot().status` 未按账号 `proxyPort` 判定的问题。
  - `worker-main.ts` 补齐右键菜单（新标签打开、剪贴板、前进/后退/刷新）、非 HTTP(S) 协议拦截（`will-navigate`/`will-redirect`）、主框架加载失败与渲染进程崩溃错误回传，以及弹窗 `Ctrl+W` 与账号标题前缀。
  - `worker-main.ts` 按 `linkedTabMode(disposition)` 区分新标签与独立弹窗，新标签直接在 worker 内接管 Chromium 原生 `guest` `WebContents`（保留 `window.opener` 与 `window.close()` 联动关标签）并同步主壳标签栏。
  - 修复 `instanceExits` 在途异步回调覆盖旧状态竞态，并为 worker 出口探测增加 `AbortController` 取消机制。
- P1 草稿恢复轮询与错误退避：`session-recovery.ts` 修复密文损坏或本机加密不可用时的 1.2 秒无限重试，并新增 `setActive(boolean)`，在独立实例与共享模式下均暂停后台隐藏标签轮询并在切走时刷盘一次。
- 本机验证：`npm.cmd run typecheck` 通过；`npm.cmd test` 141 通过、1 跳过、0 失败（新增实例协议/状态透传及草稿退避/休眠回归用例）；`check-main-isolated-mode.mjs` 在官方 Electron 45.4.1（首请求 534.9ms）与预编译实验内核 45.4.1（首请求 778ms）均通过重启恢复验证；`check-dual-account-fingerprints.mjs` 通过（`allDistinctAndStable: true`）。
- [Windows CI 52521091850](https://github.com/ForceMind/Claude-Studio/actions/runs/52521091850) 在 `af24319` 全绿通过（4m55s）：类型检查与 141 项单元测试、安装版/便携版双包构建校验、0.8.2/0.8.6 旧资料迁移与重启、页面状态发布与 `check-windows-p1.cjs`（1x/1.5x DPI 布局、弹窗、代理恢复）、合成账号隐私测试全部通过。0.12.2 仍为未发布修复候选，未改动公开下载源与本机安装。
- P2 资源回收与状态自愈补充：
  - `InstanceManager` 新增后台空闲实例自动休眠（默认 30 分钟，`CLAUDE_BROWSER_IDLE_HIBERNATE_MS` 可配、`0` 关闭）：仅对隐藏、无在途请求、无待确认登录链接的后台运行实例执行优雅停止（刷盘草稿与 Cookie 后释放进程树内存），切回时自动无缝重启恢复，并在快照中以 `hibernations` 区分于异常崩溃重启。
  - `state.ts` 为 `window-state.json` 增加写入前 `.bak` 备份与损坏隔离恢复：主文件截断或结构异常时隔离为 `.corrupt` 并优先从 `.bak` 恢复，均损坏时安全回退默认工作区；权限错误仍显式报错不吞错。本机单元测试增至 143 通过、1 跳过、0 失败；[Windows CI 52551826280](https://github.com/ForceMind/Claude-Studio/actions/runs/52551826280) 在 `190ba51` 全绿通过（4m45s）。

## Windows 便携版短路径升级

- 以 `c60a91e` 为基线。先在同一固定盘只改变解包目录的 8.3 拼写，检查原生交接是否在 READY 前拒绝。随后按证据修复并在托管 Windows 上回归，保留签名、进程、路径、回滚和合成资料断言。禁止触碰实际账号、本机安装和发布源。
- [复现 52503478804](https://github.com/ForceMind/Claude-Studio/actions/runs/52503478804) 在 `882da97` 仅短名用例失败。长短名文件 ID 一致，旧助手在 READY 前返回 UNSAFE_PATH。旧代码对传入的 8.3 路径和 .NET 展开后的路径做字符串全等检查，提前拒绝，尚未写入安装回执。外部测试等待退出才表现为超时。
- 修复候选 0.12.2。先检查原始路径语法，再仅对便携内层映像和对应进程的短路径调用 GetLongPathName，随后执行原有的规范路径、重解析点、文件身份、父进程、签名及摘要检查。未修改启动器、安装目录、任务目录的接纳规则。本机非浏览器测试 15 通过，所在磁盘不提供短名，2 项改在托管 Windows 强制执行。
- 短名实包验收保留原版升级对照。随后在便携版运行器内用当前源码、官方 Electron 和一次性自签证书生成起始夹具，版本标签使用原起点，仅用于触发真实更新。强制 NSIS 从短名解包，目标仍须通过线上清单验签和正式包 SHA-256 核对。夹具不上传，不使用项目私钥。
- [Windows CI 52503999117](https://github.com/ForceMind/Claude-Studio/actions/runs/52503999117) 在 `34645ca` 通过。139 项通过、1 项跳过、0 失败。真实 8.3 别名完成 READY、COMMITTED、INSTALLED，备份和资料保持一致。短名中的目录穿越、junction 和不匹配进程被拒绝。官方 Electron 45.4.1 的 0.12.2 双版检查包、迁移和合成回归通过。
- [升级验收 52504579614](https://github.com/ForceMind/Claude-Studio/actions/runs/52504579614) 在 `37bf41c` 通过。正式安装版、便携版均按常规路径从 0.12.0 升到 0.12.1。另以带修复、仅标记为 0.12.0 的临时便携起始包测试短路径。两次启动均记录短名为 true，正式 GitHub 下载摘要匹配，确认安装约 6 秒后收到 INSTALLED，进程 6160 → 7736 自动重启。旧文件备份、自动重启和二次启动的 A/B 同源独立合成登录、设置、四个标签及活动页均通过。
- 0.12.2 仅为未发布修复候选。旧包内置的安装助手在替换前执行，不能从下载目标提前获得修复。遇到该错误的旧版用户可退出后手动替换便携 EXE，保留同级 `.browser-local`。本次未触碰个人资料、本机安装或生产渠道。

## Windows 正式更新源验收

- 目标为安装版和便携版从 0.12.0 原包更新到 0.12.1。已核对 GitHub 发布附件摘要、更新分支 `93499b5` 和两版清单序号 4。
- 使用两个独立的 GitHub 托管 Windows 运行器，分别验证启动自动检查、确认下载和安装、实际替换、无人补启动的新进程、再次启动后的合成 A/B 登录、账号设置及四个标签。不接入个人资料，不更换本机程序。
- [正式源验收 52496409084](https://github.com/ForceMind/Claude-Studio/actions/runs/52496409084) 在 `349cd3b` 双版通过。未改动发布包。启动自动发现序号 4，分别通过原生菜单确认下载和退出安装，两个下载文件的 SHA-256 均与公开版本一致。两版均返回 INSTALLED。安装版进程 8272 → 2152，便携版 9076 → 6440，均自行重启到 0.12.1，便携版的 previous.exe 与旧原包一致。
- 自动重启后从 A 切换到 B，再正常关闭并第二次启动。两版两次均收到 A、B 同源各自的原始持久 Cookie，设置、四个标签的标识、顺序、地址及活动页一致。仅回环合成资料，未验证真实站点登录。虚拟机随任务销毁，未上传资料或密钥。
- 限制：[早期运行](https://github.com/ForceMind/Claude-Studio/actions/runs/52495417501) 的便携版解包路径含 Windows 短文件名，确认安装后等待旧进程退出超时。改用虚拟机本地固定盘的规范临时路径后通过。后续复现和修复范围见[便携版短路径升级](#windows-便携版短路径升级)。安装版和便携版的实测保留了两次原生确认及应用自行重启的要求。
- [工作流](.github/workflows/windows-live-upgrade.yml) 已保留，仅读仓库。当前版本可在上述 Actions 运行页重新运行全部作业。下一版发布后更新 [版本清单](tools/windows-upgrade/versions.json) 中的起止版本、线上序号、两版原包和目标包 SHA-256 及目标大小，推送到 claude-browser 即触发。只适用于当时生产源指向的目标版本。

## Windows 0.12.1 项目签名版发布

- [v0.12.1](https://github.com/ForceMind/Claude-Studio/releases/tag/v0.12.1) 绑定 `1c41332`。[Windows CI](https://github.com/ForceMind/Claude-Studio/actions/runs/52476236503) 通过。安装版、便携版和 [SHA256SUMS.txt](https://github.com/ForceMind/Claude-Studio/releases/download/v0.12.1/SHA256SUMS.txt) 已公开，GitHub 附件大小和摘要与本地一致。
- 已从公开地址下载并核验两个 EXE 和校验文件。便携版首次下载中断，旧清单保持有效。随后按 HTTP 206 分段重取，核对每段位置、长度和完整文件摘要后，使用同一发布模块完成签发、原子提交及回读，未覆盖 Release 附件。
- [更新分支 93499b5](https://github.com/ForceMind/Claude-Studio/commit/93499b542cec57fffb6dc35fd58cac2122f69ac8) 同时更新安装版和便携版。两个正式地址的 Ed25519 清单均已回读验签，序号由 3 升至 4，0.12.0 可发现 0.12.1，有效至北京时间 2035 年 12 月 31 日结束。
- [仓库首页下载入口](https://github.com/ForceMind/Claude-Studio/commit/05db4d98781e01aebb7962facd787b4bab943cca) 已更新。浏览器分支 README 与 `docs/` 共用 v0.12.1 附件。[官网](https://claude-studio.xincreates.com/)和 [GitHub Pages](https://forcemind.github.io/Claude-Studio/) 使用本次文档提交的同一份页面。

### 签名与升级演练

- 以 d459d7b 和预编译实验 Electron 45.4.1 生成长期项目自签双包，逐包解压、资源及签名校验通过。安装版 SHA-256 `1b1332197f77161b642d395e6f039e10cfa8c5a1261fc5754bc1bfe764df413a`，便携版 `059371b78665e0dbedd4dace167f7d214aaad538c5617bb243733f8c38545a13`。
- 旧版 0.12.0 更新模块和原包验签助手使用仅内存短期签发的 Ed25519 清单，离线验证两个长期签名原包的下载与安装前复验。核对主程序、助手和外壳的项目签名及内置更新策略。
- 实际替换使用独立安装标识、临时测试证书和回环 HTTPS，避免碰触真实安装及公开源。首轮读数 431.3333 与测试要求的 431 不符，已将合成阅读区缩放到整像素，原断言保留。
- 两版从 0.12.0 实际下载、验证、替换并自动重启到 0.12.1，均得到 INSTALLED 回执。便携版 previous.exe 与原文件一致。两版的合成 A/B 独立登录、设置、四个标签及活动页保留。新版创建两份加密草稿，再次启动恢复原文和 431 / 782 阅读位置。测试段耗时安装版 53.2 秒、便携版 78.4 秒。日志保存在本机 `.prototype/signed-0121-drill/`。
- 本机安装版已用长期签名原包由 0.12.0 升至 0.12.1。NSIS 返回 0，注册版本和安装目录正确，主程序、ASAR、安装标记与候选一致。沿用原便携资料路径，目录选择文件和全部资料的内容摘要未变。未启动真实会话，未验证服务端登录有效性。临时安装、测试密钥和合成资料已清理，未发布或修改线上更新源。

## Windows 账号环境、重启恢复与更新进度（0.12.1 本地双包验收通过，未发布）

基线 d0fd27d，0.12.0。已核对账号设置、进程启动、出口检测和下载菜单。只读计划审查已完成。[静态效果图](browser/design/account-recovery-update.png) 使用合成数据，展示设置页和环境卡相关区域，以及重新打开的更新菜单。沿用棕橙色操作、绿色成功、灰色不可用。现有未画出的设置仍保留。旧的定时续签目标保持暂停。

- 代理出口匹配按账号开启，保留旧手动设置。启动账号或更换代理时仅通过对应代理查询地区，第三方可见代理出口 IP。时区使用城市对应的 IANA 区域，语言采用当地默认语言，多语言地区允许改回手动。查询失败沿用上次有效结果或原手动值，禁止直连兜底。独立进程启动及共享会话连接前应用，丢弃过期查询结果。
- 重启恢复按账号开启。Claude 新对话和已有会话的文字草稿、已有会话的阅读位置按空间、标签和页面隔离，在 Windows 本机加密保存。网页已有草稿优先，排除邮箱、授权页、其他表单和附件。加密失败不落明文，发送或清理后不回填。
- 更新菜单按实际写入字节显示进度、已下载大小和总量。重开能看当前进度，区分下载、验证、成功和失败状态，安装和便携两版保留原有签名验证和安装确认。
- 已确认视觉布局。已逐张核对三张静态交互线稿，交互已确认。图中版本、地区和对话均为示例。
  1. [出口匹配](browser/design/account-exit-locale-wireframe.png) 展示账号选择、匹配、实测与失败回退。手动刷新发现新地区时，先确认是否重开网页再应用。
  2. [草稿和阅读位置](browser/design/account-draft-restore-wireframe.png) 展示按账号启用、自动保存、回到原对话和冲突处理。用户已开始输入或滚动时不覆盖。停用并保存时清理该账号本机恢复记录。
  3. [更新下载进度](browser/design/windows-download-progress-wireframe.png) 展示确认下载、重开菜单查看、验包、安装确认及失败重试。
- 已按确认的交互实现三项。两个账号选项默认关闭，用户可在「账户与代理设置」按账号启用。
- 下载进度已接入两版共用的下载流和「更新」菜单。以成功写入字节和清单大小计算，任务栏同步进度，验签通过才允许安装。更新模块 17 项测试及类型检查通过。
- 出口匹配已接入独立进程和共享会话启动前的配置，使用独立无持久 Cookie 分区、固定本机代理和 [ipapi.is 匿名查询](https://ipapi.is/developers.html)。采用地区默认语言，新加坡默认英语，失败保留上次值。合成主窗口两项通过，覆盖手动确认/取消、切换、迟到、失败和持久化。已修正旧地区码 FX 覆盖 FR。未请求真实出口。
- 恢复功能已接入独立进程和共享进程。限定 Claude 顶层对话，按账号和标签加密存储，正常退出前刷盘，清理登录、移除和关闭功能时清理恢复记录。临时加密密钥与模拟编辑器的五项专项测试通过，含用户输入、滚动、切页与迟到写入。0.12.1 为未发布的本地候选。
- 0.12.1 最终验收通过。类型检查通过，137 项通过、1 项非 Windows 检查按平台跳过、0 失败。补充了独立进程恢复目录隔离、切换时隐藏旧实例，以及两版 50% 进度时重开窗口菜单、损坏包禁止安装的回归。测试与构建日志位于本机 `.prototype/release-checks/windows-0121-{tests,build}.log`。
- 已复用哈希核对过的实验 Electron 45.4.1，构建参数 `--package --all --check-only` 配合预编译内核路径。两个 EXE 独立完整解包通过，版本、版型标记、内核、图标、主进程、实例进程、预载和界面资源均已核对。产物位于 `release/windows/native-checks/0.12.1/`。
  - 安装版 `installer/ClaudeBrowser-Setup.exe`，155100286 字节，SHA-256 `e05bab4850bd2fd061709a89ff0b017d8429921d0a4a78adefd7034e4e95831c`。
  - 便携版 `portable/ClaudeBrowser.exe`，143884191 字节，SHA-256 `fd0c0fd203c2e9208985783f9d5c7aea5241c5404db9d213184dd940c3ebeba1`。
- 验收边界为非浏览器合成测试和本地未签名检查包，检查包不带生产安装助手。未操作个人资料，未运行浏览器、安装、签发更新清单或发布。真实出口服务、Claude 编辑器、Windows safeStorage 实机读写与原生菜单视觉仍未验证。

## Windows 双版发布自动化（0.12.0 演练与 0.12.1 发布）

从已签名的双包开始，在浏览器仓库根目录运行 [发布工具](tools/windows-release/run.mjs)。新版本自动签发安装版与便携版两份 Ed25519 更新清单，默认有效至北京时间 2035 年 12 月 31 日结束。每版从各自已验签的生产序号加一。到达 2036 年 1 月 1 日零点后停止签发，须提前调整期限。该策略不延长 Windows 代码签名证书的有效期。

- **默认演练** `node tools/windows-release/run.mjs` 使用本机两份公开策略、临时 Ed25519 密钥、真实双包与模拟 GitHub。不会读取生产私钥、联网发布或改动安装。运行回归用 `node --test tools/windows-release/release.test.mjs browser/tests/desktop-updates.test.mjs browser/tests/windows-update.test.mjs`。
- **线上只读验收** `node tools/windows-release/run.mjs --verify` 要求本地版本与生产一致，会完整下载两个 EXE 和 SHA256SUMS.txt，比对发布附件、签名清单和本地双包。
- **仅获发布授权后执行** `node tools/windows-release/run.mjs --publish v<版本>`。使用与远端同步的干净 claude-browser 分支、package.json 的确切版本和下方「构建与签发」生成的项目签名双包。需本机 gh、curl.exe、.prototype/project-signing-v1 下的 setup.json、portable.json 及当前 Windows 用户保护的清单签名密钥。仅发布新版本时解密，密钥不交给 GitHub。手动单版签发入口仅用于另行授权的维护。
- **签发与校验** 两个 EXE 必须通过项目证书、版型、版本和 SHA-256 检查。新清单先用客户端策略验签，再创建或续传同版本 GitHub 草稿。三个附件的大小和 GitHub 摘要全部吻合后才公开 Release。重新下载三个文件并计算摘要后复核 Latest，确认分支未变后将两份清单一次提交到 windows-updates，最后从提交和两个公开地址分别回读验签。
- **中断恢复** Release 和更新分支分两步写入。若 Release 已公开但附件复验失败，旧清单保持不动。核对原因后用相同提交和原包重跑，不覆盖附件。同版清单已生效时只读复验。遇到其他发布抢先、分支变化或同版内容变化会报错。公开地址有缓存时仅重试读取。
- **演练记录** 33 项测试通过，含连续两版、独立序号、错版、错误密钥、损坏附件、并发冲突、重复执行及缓存滞后。用 0.12.0 真实双包离线演练，模拟上传三个附件，单次模拟提交两份清单，序号均从 3 升至 4，到期时间均为 2035-12-31T16:00:00Z。只读核对生产 f1bb57e 两份公开清单的签名及内容、Latest 元数据、两个下载链接 HTTP 200 和 SHA256SUMS.txt，均与本机双包一致，线上序号仍为 3。首次安装包回下载在 600 秒超时。单文件上限改为 1500 秒并增加只读重试后，--verify 完整下载并核对安装版（155103336 字节）、便携版（143894080 字节）及校验文件，回读两份清单成功，changed 为 false。未使用生产私钥、创建远端草稿、公开发版、部署网站或更换本机程序。0.12.1 首次生产写入和分段复核记录见本页顶部。

## Windows 0.12.0 项目签名版发布

长期项目签名密钥已分离保存加密备份和恢复码，已在不调用 DPAPI 的独立进程验证双密钥恢复、策略绑定和密文篡改拒绝。已复用预编译实验 Electron 45.4.1，使用长期项目证书构建两版，核对外层 EXE、主程序、助手和内置策略。使用长期 Ed25519 密钥签发本机短期清单，通过模拟下载、篡改拒绝和安装前复核，临时签发文件已清理。

- 类型检查通过。首次并行构建期间便携模拟更新锁测试出现访问拒绝，构建后单独复测 6/6 通过，原断言全量复测 126 通过、1 跳过。
- 本机安装版由 0.11.0 原位升级至 0.12.0，安装返回 0，程序、ASAR、安装标记与候选一致，卸载项版本已核对。原资料选择和资料树内容摘要未变。未启动真实站点，未核实服务端会话有效性。
- [v0.12.0](https://github.com/ForceMind/Claude-Studio/releases/tag/v0.12.0) 对应源码 `a936377`。[Windows CI](https://github.com/ForceMind/Claude-Studio/actions/runs/50226710491) 通过。安装版、便携版及 [SHA-256 清单](https://github.com/ForceMind/Claude-Studio/releases/download/v0.12.0/SHA256SUMS.txt) 均已核对 GitHub 返回的摘要、大小和下载可用性。
- [生产更新分支](https://github.com/ForceMind/Claude-Studio/tree/windows-updates) 的 [f1bb57e](https://github.com/ForceMind/Claude-Studio/commit/f1bb57e6f5d0b222449545b48da643eeda5a604a) 将安装版与便携版 Ed25519 清单一次性续签至北京时间 2035 年 12 月 31 日结束（2035-12-31 16:00 UTC 到期）。两版序号均由 2 升至 3，版本、地址、大小和 SHA-256 保持不变。已从两个正式 URL 回读验签，0.12.0 更新模块在合成资料中保存序号 3，未触发重装。保留过期、错版、篡改和回退拒绝。未设置自动续签任务。后续发布须递增序号，下一次至少为 4。0.11.0 及更早版本仍须手动升级一次。

## Windows 双版自动更新（项目自签）

已实现并以临时密钥验证。公开 0.11.0 没有内置更新策略，首次需要手动升级到带公钥的新版本。此后启动和北京时间中午检查，下载与退出安装分别确认。安装版沿用当前用户 NSIS，便携版同卷替换并保留备份。未改 Windows 根证书库，首次安装仍可能显示未知发布者。正式通道仍要求系统信任。

长期 RSA-3072 项目证书（2036-12-18 到期）与独立 Ed25519 密钥已生成并通过 DPAPI CurrentUser 加解密签名验证。私钥仅以密文保存在本机忽略目录，未配置自动发布。演练使用分离的测试身份。

### 双版实际升级演练（2026-12-18）

- 在独立目录用预编译实验 Electron 45.4.1 构建并解包验证两版各两份测试包。0.11.1 → 0.11.2 仅为演练编号。隔离进程名、安装 GUID、资料目录和证书，使用回环 HTTPS 更新源及代理。测试副本自动触发菜单并确认下载和安装，正式客户端仍需用户确认。未访问生产源或真实账号。
- 安装版通过当前用户 NSIS 原位更新，便携版通过同卷替换并核对 previous.exe。修复便携版之前需手动重开的问题，完成身份、摘要和签名校验并写入安装回执后重新启动。两版均得到 INSTALLED 回执，自动重启后的主进程 PID 不同，新文件哈希与对应候选一致。
- 两版各自核对 A、B 在同一测试域的独立 HttpOnly 登录 Cookie（下载开始后不再签发）、账号配置、4 个标签的 ID 与网址及活动标签，均保留。类型检查及 38 项专项测试通过。已卸载测试安装项并删除测试私钥。长期签名身份通过密文回读、签名验签和双策略公钥匹配，未用于签发演练包。首次公开接入见 0.12.0 发布记录。

### 构建与签发

- 每版单独使用一份 schema 1 策略，product 为 `com.claudestudio.browser`，channel 为 `stable`，publicKey 为独立 Ed25519 SPKI PEM。targets 仅含本版目标 `win32-x64` 或 `win32-x64-setup`。目标中显式设置 `projectTrust: true`、正整数 minSequence、signerPins（DER 证书 SHA-256 小写十六进制数组）、feed（`https://raw.githubusercontent.com/ForceMind/Claude-Studio/windows-updates/<目标>.json`）和 assets（仅含 `https://github.com/ForceMind/Claude-Studio/releases/download/` 的数组）。
- 配置构建进程的 CSC_LINK 与 CSC_KEY_PASSWORD。用独立的自签 RSA 证书（至少 2048 位、SHA256、非 CA、仅 digitalSignature 用途、codeSigning EKU）。`npm.cmd run build -- --release-policy=<策略绝对路径>` 和 `npm.cmd run build:installer -- --release-policy=<策略绝对路径>` 可附加 `--native-electron-dist=<预编译目录>`，输出在 `release/windows/project/<版本>/`。更新助手的信任策略在编译时固定。WinTrust 核验文件与签名，项目链策略仅容许固定单证书链缺少系统根信任，仍检查有效期。自签包不使用时间戳，须在证书过期前用同时固定新旧证书的过渡版轮换，否则需要手动升级。
- 离线签发时将 CLAUDE_MANIFEST_KEY 指向 Ed25519 私钥 PEM，加密时由 CLAUDE_MANIFEST_PASSPHRASE 提供口令。执行 `node browser/update/sign-project-manifest.mjs <portable或setup> <策略> <EXE> <递增序号> <YYYY-MM-DDTHH:mm:ssZ> <新清单文件>`。工具先验签再签清单并用客户端公钥复核，不上传。各版使用独立序号。经批准后应先核对 GitHub v版本标签中对应的 ClaudeBrowser.exe 和 ClaudeBrowser-Setup.exe，再同步两份清单。旧安装版标签仍可识别。
- 早期安装前检查使用一天有效期的测试证书。复用实验 Electron 45.4.1，双包解包、主程序、助手与外层签名均通过。合成 0.10.0 状态读取 0.11.0 临时签名清单，使用本地文件模拟 GitHub 响应，双版均通过发现、下载、验签、安装前复核。错误固定证书、系统通道收到自签包、PE 篡改、暂存文件被改写均拒绝。类型检查通过，单测 126 通过、1 跳过。临时私钥及 PFX 已删除。安装与重启结果见上方双版实际升级演练。

## Windows 0.11.0 实验内核版发布（2026-12-17）

[GitHub Releases](https://github.com/ForceMind/Claude-Studio/releases/tag/v0.11.0) 发布[两小时压测](https://github.com/ForceMind/Claude-Studio/actions/runs/50115145175)通过的原始 Windows x64 双包，标签 `v0.11.0` 对应源码 `8aa6d47`。两份 EXE 均未签名，使用手动下载，未启用生产自动更新。公开附件的文件名与[校验清单](https://github.com/ForceMind/Claude-Studio/releases/download/v0.11.0/SHA256SUMS.txt)一致，已逐项核对 GitHub 服务端的大小和 SHA-256。

| 文件 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `ClaudeBrowser-Setup.exe` | 155094852 | `800b2c36ff57442aa49c7166311055901bb0a95cfae65d04db51c989ee574f4a` |
| `ClaudeBrowser.exe` | 143880623 | `c93e0c66570c2a9115ed9049ded2ba3592d573e5bd3eb7a97df2459221531fd5` |

[README](README.md#windows-0110-实验内核版) 与[官网](https://claude-studio.xincreates.com/)的安装版、便携版和清单均指向同一版本。

## Windows 0.11.0 P1 实验内核两小时压力测试（2026-12-17）

[连续压测 50115145175](https://github.com/ForceMind/Claude-Studio/actions/runs/50115145175) 在 `8aa6d47` 上通过。沿用预编译实验 Electron 45.4.1，核对归档及 EXE 原始哈希。工作流手动勾选 `p1_soak` 时要求预编译内核，任务上限 165 分钟，150% 缩放下的操作循环单独计时 120 分钟。普通推送上限仍为 40 分钟。

- [首轮](https://github.com/ForceMind/Claude-Studio/actions/runs/50098375401)约第 35 分钟出现 A 弹窗停在首个网址，未在原有 12 秒内完成跳转。[增加诊断后的复现](https://github.com/ForceMind/Claude-Studio/actions/runs/50108525327)显示 Chromium 错误 `-130`，渲染器未崩溃，回环服务未收到该请求。已定位到本地代理连接阶段，底层套接字失败原因尚未确认。
- [修复](browser/instances/popup-recovery.ts)仅用于独立实例弹窗首次无表单导航。遇到该错误后等待 500 毫秒，在原地址、原账号会话和代理仍有效时只重试一次。跳转、页面提交、新导航和关闭会取消恢复。两档缩放单独注入代理连接故障，验证仅重试一次并跳转成功。没有放宽原超时或失败断言。
- **连续 7,200.023 秒**。两个合成账号切换 13,107 次，切换中位数 39.18 毫秒，P95 为 43.67 毫秒，最大 199.62 毫秒。计时从发出切换指令到目标页可见且另一空间隐藏。1,457 次弹窗打开、归属、跳转和关闭均通过，循环中自然触发的代理恢复为 0 次。前两轮失败时间及注入测试不计入该结果。
- **121 次采样**。主壳 / A / B 进程组各为 4 / 5 / 5，三个主进程及对应页面渲染器的 PID 保持一致。每次采样时 A/B 各有 2 个 WebContents，关窗后末次采样的 14 个进程均退出。三组合计工作集从 2,031 降至 602 MiB，私有内存从 515 增至 570 MiB，峰值 580 MiB。第 61–90 分钟和第 91–120 分钟的私有内存均值分别为 571.8、572.9 MiB。后半程未见明显持续增长，不能据此排除更长时间的泄漏。
- [官方内核短测](https://github.com/ForceMind/Claude-Studio/actions/runs/50113660865)及实验内核均通过类型检查、123 项单测（另 1 项平台跳过）、安装版和便携版解包、旧资料迁移重启与合成回归。临时草稿、14 个分片、Actions 密钥及变量均已清理。本轮未在本机编译、启动应用、操作真实账号、替换安装或正式发布。

## Windows 0.11.0 P1 实验内核复验与本机升级（2026-12-16）

- [Windows CI 49831898336](https://github.com/ForceMind/Claude-Studio/actions/runs/49831898336) 在 `930cab5`（功能提交 `95b4513`）复用此前编好的 Electron 45.4.1。14 个分片逐一核对，云端重组 ZIP 和内核 EXE 的 SHA-256 均匹配。本机未编译。类型检查、单测（122 通过、1 跳过、0 失败）、安装版和便携版解包、0.8.2 / 0.8.6 合成资料迁移重启、P1 及严格原生回归均通过。
- 100% 和 150% 两档各 30 次窗口移动缩放、最大化还原、6 个虚拟跨屏位置、遮挡与焦点、隐藏、弹窗跳转及切换均通过。100% 短测 15.293 秒，切换 29 次、弹窗开关 4 次。150% 持续 600.195 秒，切换 1,148 次、弹窗开关 128 次。10 次采样中 A/B 各保持 2 个 WebContents，退出后两账号进程均已结束。运行器为单虚拟屏，尚未覆盖物理混合 DPI 双屏、真实 GPU 遮挡或数小时运行。
- [未签名检查包 17017164432](https://github.com/ForceMind/Claude-Studio/actions/runs/49831898336/artifacts/17017164432) 保留 3 天。下载后核对 ZIP SHA-256 `f712aede039577e1f1bd19875282836d8a58b497d3776a9b3a2d12217d8eea4e`、文件路径和清单。安装版 SHA-256 `d6fbf3a5fbb21d87dd41223a1851fdfb5ab34b1c9c3babbeeb00cd44a86b9409`，便携版 `d5c54736c0975b7bdde84ef92e041640b5238e228222524dc9508b3abc448026`。临时草稿、输入密钥与变量及本地分片已清理。
- 验收通过后经授权在本机原目录静默升级，退出码 0。登记版本仍为 0.11.0。安装后的 EXE 和 ASAR 与验收安装包一致，PE 代码段匹配预编译内核，确认 P1 排层修复。ASAR SHA-256 为 `c9adc50f2d7827cdd47bd99002918a1b6a0cc54f5c3c0fa2c80208472a1ce634`。资料定位、设置和标签文件哈希一致，会话目录文件数、路径大小及修改时间摘要、非空 Cookie 存储文件数均不变。未读取凭据内容、未启动本机浏览器或核验真实站点登录有效性，未公开发行。

## Windows 0.11.0 P1 窗口合成验收（2026-12-16）

功能基线 `95b4513`。[短测](https://github.com/ForceMind/Claude-Studio/actions/runs/49808323040)和[连续运行](https://github.com/ForceMind/Claude-Studio/actions/runs/49809572394)均在 Windows Server 2025、官方 Electron 45.4.1 上通过。类型检查通过，单测 122 通过、1 跳过、0 失败，安装版和便携版校验、0.8.2 / 0.8.6 合成迁移重启及既有专项通过。版本号维持 0.11.0，未发布或替换本机程序。

- **遮挡与隐藏**。[首次复现](https://github.com/ForceMind/Claude-Studio/actions/runs/49804246394)中，主壳恢复焦点后挡住网页，主壳隐藏时网页和弹窗仍可见。`70e4344` 补齐显示和隐藏事件及布局可见性判断。[后续诊断](https://github.com/ForceMind/Claude-Studio/actions/runs/49806978770)显示延后调用 `moveTop()` 仍失败，指定参照窗口的 `moveAbove()` 成功。`95b4513` 通过内部 `show.above` 传递主壳窗口标识，恢复网页相对层级并保留主壳键盘焦点。Win32 窗口顺序、其他窗口遮挡、隐藏后再移动均已复验。
- **DPI 和移动**。150% 最大化时目标 683 × 387、实际 685 × 389（逻辑像素）。在 Windows 两次定位后，对仍相差 2 的宽或高做一次补偿。100% 和 150% 各连续移动缩放 30 次，检查最终贴合、最大化及还原，沿用每项最多 1 个逻辑像素的误差。每档另注入 6 个虚拟跨屏位置，覆盖负坐标和纵向偏移，核对发往账号进程的矩形。
- **弹窗与持续运行**。合成页原生弹窗跳转、父子关系、切换 A/B、设置面板、最小化还原和关闭通过。长测任务在 100% 下运行 15.366 秒（31 次切换、4 次开关弹窗），150% 下运行 600.067 秒（1,220 次切换、136 次开关弹窗）。150% 的 10 次采样中，两个账号各保持 2 个 WebContents，主壳 / A / B 进程组工作集由 337 / 452 / 479 MiB 到最后一次采样 156 / 161 / 165 MiB。两档均无账号主进程重启，关窗后两账号主进程均已退出。
- **复验入口与边界**。[窗口专项](browser/tests/check-windows-p1.cjs)随现有 Windows CI 的 `Measure page load state messages` 步骤执行，推送跑短测，手动触发 `windows-ci.yml` 时 150% 连续运行 10 分钟。使用临时资料和回环代理，结束后清理。运行器只有一块虚拟显示器，缩放分两次启动强制指定。尚未实测物理混合 DPI 双屏拖动、真实站点、实验内核本轮改动或数小时以上运行。工作集采样不能排除长时泄漏。

## Windows 0.11.0 跨环境完整一致性（28/28 `MATCH`）

2026-12-16（本机时间），在 `2f337f9` 基线上补齐全部 7 类网页执行环境的非阻塞同步（[network.ts](browser/shell/network.ts)、[fingerprint.mjs](browser/fingerprint.mjs)、[page-preload.ts](browser/shell/page-preload.ts)、[build.mjs](browser/build.mjs)、[verify-package.mjs](browser/verify-package.mjs)），保留 `waitForDebuggerOnStart: false`、沙盒隔离与既有全部强制断言：

- **原生弹窗首屏与二次导航（[page-preload.ts](browser/shell/page-preload.ts)）**：新增零 API 暴露的沙盒网页预加载脚本（`sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`），通过 `webPreferences.additionalArguments` 传入账号设备环境并在首屏及每次重定向脚本执行前经 `webFrame.executeJavaScript` 同步应用，消除 `setWindowOpenHandler` 先导航后异步附着 CDP 的首屏/跳转竞态，并随 `dist-app/page-preload.cjs` 纳入双包解包逐字节校验。邮箱空间不加载该预加载脚本。
- **跨源 OOPIF iframe**：子目标附着时追加 `Emulation.setHardwareConcurrencyOverride`、`Page.enable` 与 `Page.addScriptToEvaluateOnNewDocument`（递归应用至嵌套 iframe），使跨源 iframe 的 CPU、内存、屏幕、WebGL、Canvas、Audio 与主页面一致。
- **Dedicated Worker、Shared Worker 与 Service Worker**：普通标签页的子目标 `Target.setAutoAttach` 扩展 `service_worker` / `shared_worker` 过滤，并通过 `Target.getTargetInfo` + `Target.setDiscoverTargets` 按当前账号自身的 `browserContextId` 严格筛选附着同上下文 `shared_worker`（跨账号 `browserContextId` 一律忽略），对附着的 `worker`、`shared_worker` 与 `service_worker` 发送 `Emulation.setHardwareConcurrencyOverride` 与 [buildWorkerFingerprintScript](browser/fingerprint.mjs)（在 `WorkerNavigator.prototype` 设置 `hardwareConcurrency`/`deviceMemory` 并保留 `[native code]` `toString`）。
- **本机双内核与云端 CI 验证结果**：
  - `npm.cmd run typecheck` 通过；`npm.cmd test` 122 通过、1 按平台跳过、0 失败（[popup.test.mjs](browser/tests/popup.test.mjs) 新增跨源 iframe、Worker 及 `browserContextId` 隔离的 `shared_worker` 断言）。
  - [check-client-hint-runtime.mjs](browser/tests/check-client-hint-runtime.mjs) 在官方 Electron 45.4.1 与本机实验 Electron 45.4.1（EXE SHA-256 `f15d5d4767c1f59904ce67003a7797342f6854f9194751a4607a4f1d944a934a`）双内核全部必过项通过：跨环境完整字段比较由最初的 **4/28 一致** 逐步提升至 `a26cfe8`（[CI #49707036560](https://github.com/ForceMind/Claude-Studio/actions/runs/49707036560)，16/28）→ `d28248b`（[CI #49708689618](https://github.com/ForceMind/Claude-Studio/actions/runs/49708689618)，20/28）→ `7565722`（[官方内核 Windows CI #49719595963](https://github.com/ForceMind/Claude-Studio/actions/runs/49719595963)，4m02s，**28/28 完整一致、0 组 `INCOMPLETE` 警告**）。
  - **实验内核云端双包与 28/28 全量验收通过**：复用既有预编译实验 Electron 45.4.1（ZIP SHA-256 `0e60defe21de37f275c2d097cd3532a0d7353f3f54a834ecba16599629fd3f2c`、EXE SHA-256 `f15d5d4767c1f59904ce67003a7797342f6854f9194751a4607a4f1d944a934a`）完成 [实验内核 Windows CI #49734362357](https://github.com/ForceMind/Claude-Studio/actions/runs/49734362357)（6m35s，类型检查、122 项单测、三轮原生隐私回归、28/28 跨环境 `MATCH`、0.8.2/0.8.6 迁移、清除 A 与回退保护、便携版与安装版解包校验全部通过）。[未签名实验双包及 SHA256SUMS.txt](https://github.com/ForceMind/Claude-Studio/actions/runs/49734362357/artifacts/16970780223) 在 Actions 保留 3 天；临时草稿、14 个分片、Actions 密钥与哈希变量及本机临时分片均已清理并回读确认。
    - `otherSite`、`frame`（跨源 iframe）、`dedicatedWorker`、`sharedWorker`、`serviceWorker`、`popup`、`next` 七类执行环境在官方与实验双内核的 A/B 首次与重启后全部达到 **4/4 `MATCH`**；语言/时区 28/28、请求语言 16/16、弹窗导航 CPU 稳定性 4/4、重启稳定性 14/14、存储隔离全部通过。
  - 本轮未修改其他工作树、未重编 Chromium、未访问真实账号、未替换本机安装或执行公开发布。

| 实验内核检查包（Run #49734362357） | 字节数 | SHA-256 |
| --- | ---: | --- |
| `ClaudeBrowser.exe` | 143879372 | `9584624de2a39625d42f17958837e019e9a88832aa75e2246515fc68063987fa` |
| `ClaudeBrowser-Setup.exe` | 155094339 | `0b9730c1956e8fcebd8573b28c79fb93bbcc37bed71fbd2a612549d61a13d01c` |

- **本机安装版 `0.11.0`（`7565722`，28/28 一致版）原位升级（已获授权完成）**：复用同一份实验内核在本地构建并通过 `verify-package.mjs` 全量解包校验（便携版 SHA-256 `6416f255b54020874e15580a167d7e51d3c6a4cdb014104cdd2d6200a3296021`，安装版 SHA-256 `c344cf3ce553be864b5e61b55fc221e61acfe4cefbd794aef3b119da85810ff0`），在无运行中进程时静默原位升级本机安装目录（`SetupExitCode=0`）。已核实已安装 `app.asar` 与本地构建逐字节一致（SHA-256 `7127AF1309CFAAE3B545EA21E73359261EBBBDAABEEDFFFEA062A6B36368C684`），包含 `page-preload.cjs`、跨源 iframe / Worker / SharedWorker 同步逻辑及安装版标记，原资料定位文件完好保留；未启动应用或操作真实账号。

## Windows 0.11.0 原生弹窗 CPU 读数稳定性

2026-12-15（本机时间），修复提交 `b9ca215`。[实验内核 Windows CI](https://github.com/ForceMind/Claude-Studio/actions/runs/49695638979/job/153080058448) 全部必过项通过。[未签名双包及 SHA256SUMS.txt](https://github.com/ForceMind/Claude-Studio/actions/runs/49695638979/artifacts/16951679052) 在 Actions 保留 3 天，仍为 0.11.0 检查包。

- 原生弹窗先开始导航，再异步应用账号设置。此前在此期间立即跳转，CPU 读数可能发生变化。[会话初始化](browser/shell/network.ts)及[文档初始化](browser/fingerprint.mjs)现在均保留弹窗的 Chromium 原生 CPU 读数，普通标签的账号设置不变。弹窗与主页面的 CPU 读数可不同，不同账号的弹窗可能读到相同值。
- 新增[弹窗单测](browser/tests/popup.test.mjs)在修复前复现失败，修复后本机类型检查与 12 项相关单测通过。[专项](browser/tests/fixtures/account-contexts.mjs)新增首屏与二次导航 CPU 相等的强制检查，所有原断言保留。A、B 首次和重启后共 4/4 组跳转稳定，完整重启对照由 13/14 提升到 14/14。账号切换、存储隔离、28/28 组语言和时区、16/16 组适用请求语言通过。跨环境完整字段比较仍有 24/28 组存在差异或不可用，详见 CI 警告。
- 复用原有实验 Electron 45.4.1，云端 ZIP 和 EXE 的 SHA-256 均与本机预编译版本一致。类型检查、121 项单测、三轮原生隐私回归、双包解包校验、0.8.2 和 0.8.6 合成资料迁移与重启均通过，1 项单测跳过。两包均完成 0.8.6 合成资料清除 A 和回退检查。未在本机重新编译、启动浏览器、访问真实账号或替换安装。临时草稿、分片及 Actions 临时输入已清理。

| 检查包 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `ClaudeBrowser.exe` | 143878058 | `291f029b1da83813b7ee5310362fa6fe632d59205513209671416ec14efc36da` |
| `ClaudeBrowser-Setup.exe` | 155093478 | `81d5a5142ab107ea00d4b9dde0751cb72126c8e1714e266ed6ef509c61e46056` |

## Windows 0.11.0 实验内核双包优先验收

2026-12-15，`bcfe489` 只调整 [Windows CI](.github/workflows/windows-ci.yml) 的执行顺序。对比 YAML 确认各步骤命令、权限、上传条件和全部断言不变。[实验内核运行 49603371548](https://github.com/ForceMind/Claude-Studio/actions/runs/49603371548/job/152752475794) 已完成。**双包验收通过，完整专项失败，整轮 CI 失败。** 运行器核对了原有实验 Electron 45.4.1 的 ZIP 和 EXE，SHA-256 与下节记录相同。本机没有重新编译、启动浏览器或替换安装版。

- 第 7 至 10 步通过。类型检查通过，单测 120 通过、1 跳过。两包均完成解包校验，0.8.2、0.8.6 合成迁移与重启通过。两包在 0.8.6 独立实例迁移、重启、清除 A 后均保留各自的 A/B 页面基线和旧分区摘要，回退后 A 未恢复旧登录。页面加载消息检查通过。
- 第 11 步保留全部失败断言。三轮原生隐私回归完成，28 组环境语言和时区、16 组适用的请求语言均一致，存储归属通过。跨环境完整字段仍有 24 组差异或不可用。14 组重启对照中 13 组一致，A 原生弹窗二次导航的 CPU 读数变化触发 `A next changed after restart`。
- 第 12 步按原有条件跳过上传，回读运行产物为空。下表为该次运行器的验包记录，没有可下载的发布包。临时草稿、14 个分片、Actions 密钥与哈希变量均已清理。

| 检查包 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `ClaudeBrowser.exe` | 143879114 | `2713012d72d08631e0fff42870605488ba9da49d85e1b5ebe2465b05209e859e` |
| `ClaudeBrowser-Setup.exe` | 155093424 | `f8629e3b607416debd3d851e997dbc504780c713ffff942c3f5525cb5f3005a7` |

## Windows 0.11.0 账号语言与时区修复

2026-12-15，`f6b656e`、`32d2158`、`ae095b2`、`319d1c2`。上一轮有语言差异的 4 组、时区差异的 4 组在本轮均恢复一致。**实验内核仍未通过原生弹窗二次导航重启检查。**

- 独立实例启动时按账号设置传入浏览器语言。专用 Worker 和跨进程 iframe 接收网页语言，跨进程 iframe 还接收页面时区。子页面设置不暂停导航，跟随系统时跳过相应设置。未改硬件读数、认证流程或系统设置。
- [专项检查](browser/tests/fixtures/account-contexts.mjs)逐项核对语言、时区和有对应证据的页面请求语言。任何一项不符都使检查失败。保留全部重启比较，两个账号完成后统一报告。存储归属错误仍立即终止。
- [官方内核对照](https://github.com/ForceMind/Claude-Studio/actions/runs/49586529624)使用 `ae095b2`。安装版和便携版构建、迁移、重启及清除登录检查通过。其后 `319d1c2` 只改验收脚本。
- [实验内核完整专项](https://github.com/ForceMind/Claude-Studio/actions/runs/49587871593)使用原有 ZIP（SHA-256 `0e60defe21de37f275c2d097cd3532a0d7353f3f54a834ecba16599629fd3f2c`）和 Electron 45.4.1（EXE SHA-256 `f15d5d4767c1f59904ce67003a7797342f6854f9194751a4607a4f1d944a934a`）。类型检查、120 项单测和三轮原生隐私回归通过，1 项单测跳过。A、B 正反序启动共 28 组，语言和时区 28/28、适用页面请求语言 16/16，存储归属通过。7 种环境 × 2 个账号的重启比较中 13/14 一致，A 弹窗二次导航的 CPU 读数变化触发失败。[前一次实验](https://github.com/ForceMind/Claude-Studio/actions/runs/49586817257)在 B 同一位置也出现过该现象，当前流程因此跳过实验内核双包验收。
- 完整字段比较仍为 4 组一致、24 组不完整。Worker 的 CPU、内存及 iframe、弹窗的设备读数与主页面存在差异或不可用。未在本机重编内核、启动浏览器、访问真实账号或替换安装版。

## Windows 0.11.0 账号环境专项验收

2026-12-15，测试提交 `3123739`、`47efde7`、`02b836b`。[Windows CI 最终报告](https://github.com/ForceMind/Claude-Studio/actions/runs/49571120675) 使用官方 Electron 45.4.1、合成 A/B 资料和两个仅通过回环代理访问的 HTTPS 测试站点。重启及存储隔离通过，**跨环境读数一致性未通过**。本轮只变更测试和文档，没有修改应用行为、替换本机安装或使用真实账号。实验内核未重跑这组专项。

- [独立实例验收](browser/tests/fixtures/account-contexts.mjs) 先按 A/B 顺序启动，完全退出两个账号进程后重新从磁盘读取设置，按 B/A 顺序再启动。A 使用旧资料的缺省配置，B 使用显式保存的配置。核对进程正常退出、切换和重启前后各自读数、Cookie、localStorage、Cache Storage 及 Service Worker 注册。合成标记未串号。两次启动中各环境自身读数稳定。
- 同一账号各环境与主页面比较共 28 组（2 个账号 × 2 次启动 × 7 种环境）。4 组一致，24 组存在差异或有字段不可用。在 Actions 摘要单列 `INCOMPLETE` 并发出警告。CI 成功表示存储、重启及构建等强制断言通过，不能据此判断所有环境读数一致。

| 环境 | 与主页面的比较 |
| --- | --- |
| 第二站点顶层标签 | A、B 首次和重启后均一致，第二站点各自保留独立存储 |
| Dedicated、Shared、Service Worker | CPU、内存读数均有差异，A 的 Dedicated Worker 另有语言差异 |
| 跨站 iframe | 时区、CPU、内存、屏幕、音频有差异，A 另有语言差异，GPU 读数不可用 |
| 同源原生弹窗首屏及再次导航 | Cookie、存储、语言、时区符合预期，CPU、内存、屏幕、音频有差异，GPU 读数不可用 |

- [正式入口双包验收](browser/tests/check-isolated-packages.mjs) 在安装版和便携版分别完成 0.8.6 合成迁移、完整退出重开和清除 A 再重开。两账号主页面读数保持各自基线，B 与共享邮箱保留合成登录，旧分区摘要不变，回退后 A 未恢复旧登录。另有 0.8.2、0.8.6 共享模式迁移重启检查。类型检查通过，单测 118 通过、1 跳过、0 失败。
- 范围限制：完整跨环境矩阵运行于源码构建的独立账号进程，双包验收读取顶层页面。测试只检验应用级行为，不能证明物理设备不同或真实服务会接受登录。检查报告只记录差异项，不输出原始设备读数和 Cookie。

## Windows 0.11.0 独立账号设备指纹引擎（第一层）

2026-12-15，按已更新的项目约定（[AGENTS.md](AGENTS.md)，提交 `de7f332`），在独立浏览器主进程与独立资料目录基础上落地 `0.11.0` 第一层每账号确定性设备指纹引擎（无需重编 Chromium，完全向后兼容既有 `settings.json`）：

- **每账号确定性指纹档案（[fingerprint.mjs](browser/fingerprint.mjs)、[settings.mjs](browser/settings.mjs)、[model.ts](browser/shell/model.ts)）**：
  - 每个账号支持持久化的 `fingerprint.device`（16 位十六进制 `seed`、`hardwareConcurrency`、`deviceMemory`、`screenWidth`/`screenHeight`/`devicePixelRatio`、Windows ANGLE `webglVendor`/`webglRenderer`、`canvasNoise`/`audioNoise`）。
  - 既有账号未显式保存 `device` 时按稳定账号 ID 自动派生确定性且互不相同的设备指纹；新增账号自动生成随机种子并持久化；支持严格输入校验与零破坏迁移。
- **CDP + 页面早期注入引擎（[network.ts](browser/shell/network.ts)）**：
  - 在 `AccountNetwork.applyEnvironment` 中通过 CDP `Emulation.setHardwareConcurrencyOverride` 与 `Page.addScriptToEvaluateOnNewDocument` 为顶层页面配置环境（跨站 iframe 与弹窗的实测限制见上方专项验收），并保留 `Function.prototype.toString` 的 `[native code]` 表现。
  - Canvas 2D（`toDataURL`/`toBlob`/`getImageData`）与 AudioBuffer（`getChannelData`）基于账号稳定种子施加轻量确定性微扰，保证同一账号多次读取一致、不同账号结果互异。
- **设置与环境卡 UI（[main.ts](browser/shell/main.ts)、[renderer.tsx](browser/shell/renderer.tsx)）**：
  - 账户设置面板展示当前账号的设备指纹摘要并提供「重新生成指纹」按钮（保存后仅重启对应账号实例）。
  - 右侧「账户环境」卡片新增「设备指纹」栏目，展示显卡、CPU/内存、屏幕、种子摘要及跨账号指纹种子独立性对照。
- **双内核实测结果**：
  - `npm.cmd run typecheck` 通过；`npm.cmd test` 118 通过、1 按平台跳过、0 失败（含 [fingerprint.test.mjs](browser/tests/fingerprint.test.mjs)）。
  - [check-dual-account-fingerprints.mjs](browser/tests/check-dual-account-fingerprints.mjs) 在官方 Electron 45.4.1 与实验 Electron 45.4.1 双内核均通过：实测网页主世界读回账号 A（`8 核 / 8 GB / 1920x1080@1.25 / RTX 3060 / Canvas 79200ec693ec9625`）与账号 B（`12 核 / 4 GB / 2560x1440@1.5 / RX 6600 / Canvas ffbfac8f8941a99e`）全部稳定且互不相同。
  - 官方内核 Windows CI [Run #49555439887](https://github.com/ForceMind/Claude-Studio/actions/runs/49555439887)（`c304b25`）全部通过（3m56s）。
  - 本机实验内核 `0.11.0` 双包构建并通过全量解包校验：便携版（143,877,370 bytes，SHA-256 `b020bbbdd5392537214d7dd0794aa1a2e6b3e4cd5403f9111cfee15735cda522`）与安装版（155,092,993 bytes，SHA-256 `5e3401d707d0d79c2e9819274bb19748d062081b1a0d699421517e6f8de8fe44`）；经授权完成本机安装版静默原位升级至 `0.11.0`（`SetupExitCode=0`），已核实 `app.asar` 版本 `0.11.0` 含独立实例与设备指纹引擎，原用户资料完好保留。
- **已知边界（第二层待按需评估）**：应用层 + CDP 注入尚未覆盖 Dedicated/Service Worker 内部原生 C++ 硬件接口与底层 TLS/HTTP2（JA3/JA4）指纹；正式签名与公开发行待用户确认后执行。

## Windows 0.10.0 文档与官网

README 与官网区分 0.10.0 开发候选和 0.8.6 公开下载，补充独立实例、资料迁移、清理及回退说明。正式签名、更新清单和发行仍待单独确认。

## Windows 0.10.0 独立实例清理与旧分区保护

- 已复现。基线 `f640cfe` 上以合成 A、B 在无端口、实例未启动时清除 A 并移除 B，主壳仍向 `persist:account-A`、`persist:account-B` 各调用一次清理。与旧分区作为回滚备份的约定冲突。
- 独立模式不再清理旧分区。清除或移除前按账号在 `instances/.login-resets/` 原子更新随机代号。迁移与本版本共享模式识别代号，已清账号在共享模式改用新的分区，重复清理会更换代号。未清账号和邮箱沿用原分区。清理等待在途迁移并阻止迟到启动。
- 保护范围为旧 `electron/Partitions/` 中的账号数据。主壳仍将 `electron/` 用作 userData，整个目录并非只读。保留的旧数据未物理擦除，旧 EXE 不识别新标记。不能把运行旧 EXE 视为本版本的回退开关。
- 本地类型检查及 36 项针对性合成测试通过，含未迁移、清理并发、移除重用、损坏记录和单进程回退。[官方 Windows CI](https://github.com/ForceMind/Claude-Studio/actions/runs/49536971271/job/152515719995) 在 `8fb5a19` 上通过，117 通过、1 跳过。两种 EXE 均验证 0.8.6 合成资料迁移、清除 A 后独立模式重启，旧分区文件清单和内容摘要未变，B 与邮箱登录仍在，单进程回退时 A 的首请求不带旧 Cookie。[实验内核 Windows CI](https://github.com/ForceMind/Claude-Studio/actions/runs/49540697261/job/152528786652) 在同一提交复验通过，117 通过、1 跳过、0 失败。ZIP 和 EXE 摘要符合固定值；两包通过相同的分区摘要、Cookie 及回退断言。移除账号和迁移并发使用合成单测，双包原生对话框实测的是清除 A。
- [实验内核 0.10.0 未签名检查包和 SHA256SUMS.txt](https://github.com/ForceMind/Claude-Studio/actions/runs/49540697261/artifacts/16879523982) 保留 3 天。下表为 Windows runner 启动到合成 A 页面就绪的单次读数。测试使用合成资料，未操作真实账号、替换本机安装或公开发布。临时草稿、分片、密钥及哈希变量均已清理。

| 实验内核检查包 | 首次迁移 | 重启 | 清除后重启 | SHA-256 |
| --- | ---: | ---: | ---: | --- |
| ClaudeBrowser.exe | 10890 ms | 12338 ms | 9434 ms | `5f2d1296c2b2387302b2f38c303e6af0a231d35d1ca56b9a12ce977f3b4d72d1` |
| ClaudeBrowser-Setup.exe 安装后 | 1304 ms | 962 ms | 1067 ms | `81660d063b52ce4a183e321acad44e5410f2643595cc0a0eb319f5e8f6ba9a71` |

### 0.10.0 清理修复版原位安装

云端归档下载超时，改用与 `8fb5a19` 相同的应用源码与已校验实验内核本地打包。NSIS 两阶段写入之间等待并移开中间文件，完整解包校验通过。本地未签名安装包 SHA-256 为 `734fd9099bc434f536c16fdb2b3452a1ba5960fc4ef253e5f805b98b5173d969`。安装退出码 0，版本仍为 0.10.0。已安装 ASAR 与本地构建一致，含清理保护、独立实例入口和默认开关。内核代码段、资料位置、设置、标签摘要和会话文件元数据摘要与升级前一致。未启动应用或验证真实登录。

## Windows 0.10.0 独立实例 P0 修复与接手

2026-12-15，将版本号由 `0.9.1` 升级为 `0.10.0`（区分于早期不含独立实例功能的 `0.9.1` 本机安装版），修复源码审查发现的 4 项高优先级（P0）问题并补齐对应回归测试：

1. **环境卡进程隔离展示不再写死**：[model.ts](browser/shell/model.ts)、[main.ts](browser/shell/main.ts) 与 [renderer.tsx](browser/shell/renderer.tsx) 新增 `processIsolation` 字段；独立实例模式展示「各账号共用本机设备，独立浏览器主进程与资料目录」，默认模式保持「各账号共用电脑和浏览器主进程」。仍明确区分应用级实例隔离与物理设备身份。
2. **共享邮箱 Claude 链接来源账号按真实 `tabId` 解析**：[main.ts](browser/shell/main.ts) 收到独立共享邮箱实例的 `claude-link` 后，改为在 `saved.workspaces` 中按 `tabId` 与 `mailboxId` 反查所属账号，避免快速切账号时将来源误归属到当前选中账号。
3. **独立实例导航地址持久化闭环**：[protocol.ts](browser/instances/protocol.ts)、[worker-main.ts](browser/instances/worker-main.ts)、[manager.ts](browser/instances/manager.ts) 与 [main.ts](browser/shell/main.ts) 接入 `navigated` 事件（覆盖主框架 `did-navigate` 与 `did-navigate-in-page`），跨文档导航时失效旧网页环境读数，并同步写回 `saved.workspaces` 与 `window-state.json`。
4. **内核详细浏览器信息限制能力如实上报**：[worker-main.ts](browser/instances/worker-main.ts) 在实例就绪时按实际内核 API（`setRestrictHighEntropyUserAgentHints`）动态检测并上报 `clientHintsScope`（实验内核 `'native'` / 官方内核 `'page'`），[main.ts](browser/shell/main.ts) 不再写死 `'native'`。

### 0.10.0 P0/P1 与 P3 交互/关窗加固结果（双内核）

- **P0 官方内核 Windows CI 验收通过**：`8aad0a0` 的 [Windows CI #49507686504](https://github.com/ForceMind/Claude-Studio/actions/runs/49507686504) 全部通过（4m50s，含双包校验、0.8.2/0.8.6 迁移、独立实例重启与清理）。
- **P3 独立实例快捷键转发**：[protocol.ts](browser/instances/protocol.ts)、[worker-main.ts](browser/instances/worker-main.ts)、[manager.ts](browser/instances/manager.ts) 与 [main.ts](browser/shell/main.ts) 接入 `before-input-event` 快捷键转发（`Ctrl+T`/`W`/`Shift+T`/`Tab`/`Shift+Tab`/`L`/`R`/`Shift+R`/`F5`/`F11`/`Alt+Left`/`Right`/`Ctrl+Alt+1`/`2`/`Ctrl+Shift+N`/`W`），网页聚焦于独立子进程时壳快捷键仍可直达主壳。
- **P3 窗口优雅退出刷盘与跨 DPI/最大化贴合**：
  - [main.ts](browser/shell/main.ts) 在 `win.on('close')` 中改为隐藏窗口后等待 `instances.shutdownAll()`（上限 3 秒）刷盘并退出全部独立实例再销毁主窗口，修复关窗后立刻重开可能丢失独立实例近期 Cookie 的问题。
  - [main.ts](browser/shell/main.ts) 补齐 `maximize`/`unmaximize`、`display-metrics-changed` 布局同步及标签菜单 `pageTitle` 独立实例标题读取；[worker-main.ts](browser/instances/worker-main.ts) 补齐跨 DPI 显示器 `setBounds` 二次校准；新增 `--shared-browser-process` 回退开关（保留原账号分区作为备份）。
- **双内核复测**：
  - `npm.cmd run typecheck` 通过；`npm.cmd test` 115 通过、1 按平台跳过、0 失败（含 [instances-manager.test.mjs](browser/tests/instances-manager.test.mjs) 新增 `onShortcut`、`clientHintsScope`、`onNavigate`、`onClaudeLink` 断言）。
  - [check-main-isolated-mode.mjs](browser/tests/check-main-isolated-mode.mjs)（新增 `window.open` 原生弹窗 Cookie/语言继承 + `WM_CLOSE` 优雅关窗重启恢复 `/after-nav` 与持久 Cookie）：官方 Electron 45.4.1（`firstRequestMs=568.4 ms`）与本机实验 Electron 45.4.1（`firstRequestMs=1404.1 ms`）均通过。
  - [check-dual-instance-phase2.mjs](browser/tests/check-dual-instance-phase2.mjs)（含双内核 `clientHintsScope` 断言）：官方 Electron 45.4.1（`'page'`，`1136.8 ms`）与本机实验 Electron 45.4.1（`'native'`，`1754 ms`）9/9 项均通过。

- **P3 默认开启与一键回退（`ae9cc13`）**：[main.ts](browser/shell/main.ts) 将独立实例切换为默认开启；设置 `CLAUDE_BROWSER_ISOLATED_INSTANCES=0` 或传入 `--shared-browser-process` 可立即切回单进程模式，旧账号分区的保护范围见本页清理说明。
  - 官方内核 Windows CI [Run #49519962599](https://github.com/ForceMind/Claude-Studio/actions/runs/49519962599) 全部通过（4m21s），[check-isolated-packages.mjs](browser/tests/check-isolated-packages.mjs) 在不传任何环境变量的默认启动下通过便携版与安装版的 0.8.6 迁移、重启及原生清除 A 验收。
  - 本机双内核默认启动验证（[check-main-isolated-mode.mjs](browser/tests/check-main-isolated-mode.mjs) 无环境变量）：官方 Electron 45.4.1（`670.3 ms`）与实验 Electron 45.4.1（`608.1 ms`）均通过；`npm.cmd test` 115 通过、1 跳过、0 失败；`check-page-publish.cjs` 单进程回退路径通过。
- **P4 本机实验内核 `0.10.0` 打包校验与原位升级（已获授权完成）**：
  - 复用已编译实验内核（`distribution-0e60defe21de37f2`）产出并通过 `verify-package.mjs` 全量解包校验：便携版（143,873,273 bytes，SHA-256 `78f7ee926f0a84cbe6437300fd669b2f3115cc612c985924d4fb27368b9b27e0`）与安装版（155,088,310 bytes，SHA-256 `d42f774818979db2917fd8c2c7d8ec96f39d09f69248337bf17218ab6df080c8`），均留存本机未公开分发。
  - 经用户授权对本机安装版完成静默原位升级至 `0.10.0`（`SetupExitCode=0`），已核实安装目录 `app.asar` 版本为 `0.10.0` 且包含 `instance-worker.cjs`，系统卸载项更新为 `Claude Browser 0.10.0`，原有用户资料定位文件保留未动。

### 剩余未完成阶段（P5 与实机观察项）

- **实机体验复核**：首次手动启动 `0.10.0` 时将按需无损迁移旧账号分区至 `instances/<space>/`（保留旧账号分区）；多显示器跨屏高 DPI 拖动与真实站点登录由用户按实际场景体验确认。
- **P5（文档与正式发行）**：面向用户的文档已更新。正式受信任代码签名、独立 Ed25519 更新清单与公开发行（需用户另行授权）。

## Windows 独立实例双包升级验收

- 已核对 `e5e27ba` 与 [Windows CI](https://github.com/ForceMind/Claude-Studio/actions/runs/49478055614)。原测试验证两包内容，并用便携版 ASAR 检查旧版升级，未运行开启独立实例的两个成品。
- `1b76c85` 的 [Windows CI](https://github.com/ForceMind/Claude-Studio/actions/runs/49501748302/job/152393669154) 通过。官方 Electron 45.4.1，0.9.1 无签名检查包，类型检查通过，单测 115 通过、1 跳过、0 失败。两份 EXE 分别解包校验。[检查包和 SHA256SUMS.txt](https://github.com/ForceMind/Claude-Studio/actions/runs/49501748302/artifacts/16860761434) 保留 3 天。
- 从 [旧版回归](browser/tests/check-client-hint-upgrade.mjs) 接入 [双包运行测试](browser/tests/check-isolated-packages.mjs)。保留 0.8.2 与 0.8.6 的 ASAR 升级检查。新增场景在一次性 Windows runner 中从 0.8.6 ASAR 生成合成分区，分别启动便携 EXE、静默安装后启动安装版 EXE。仅测试进程设置 `CLAUDE_BROWSER_ISOLATED_INSTANCES=1`。
- 两包均通过首次迁移、正常重启、原生确认清除 A 后再重启。每轮检查 A 账号页、B 的共享邮箱页及 B 账号页的标签 ID、请求顺序和同源 Cookie，三份迁移回执保持不变。清理后 A 的请求不再带旧 Cookie，B 和共享邮箱仍各自携带正确值。

| 从启动 EXE 到 A 合成页面就绪，单次读数 | 首次迁移 | 正常重启 | 清除 A 后重启 |
| --- | ---: | ---: | ---: |
| 便携版（含自解压） | 8529 ms | 7180 ms | 6175 ms |
| 安装版（不含安装） | 938 ms | 487 ms | 896 ms |

- 修复恢复时误加载邮箱地址或重复打开首页，统一 Windows 短路径下主壳加载与来源校验的 URL，消除相同布局的显隐和尺寸消息回传循环。[首跑](https://github.com/ForceMind/Claude-Studio/actions/runs/49498871101) 发现主壳读取被拒，随后两轮定位到原生确认自动化问题，最终按进程、窗口类及按钮文字匹配。
- 默认模式未改。此次仅验证旧资料迁移，未执行旧安装程序原位覆盖、真实站点登录、本机替换或发布。合成资料随一次性 runner 销毁。

## Windows 独立账号浏览器实例（第一阶段：最小双实例原型）

2026-12-14，在保留 0.9.1 正式主程序与资料格式不变的前提下，参考 Ant Browser 的独立实例管理方式，完成最小可运行双实例原型，验证「每账号独立浏览器主进程 + 独立 `userData` 资料根目录 + 同窗口切换贴合 + 单实例崩溃隔离与恢复」在 Windows + Electron 45.4.1 上的工程可行性。

- **原型模块**：[protocol.ts](browser/instances/protocol.ts)（Node 原生 IPC 协议，不开网络端口）、[manager.ts](browser/instances/manager.ts)（实例目录校验、生命周期状态机、几何贴合与崩溃隔离）、[worker-main.ts](browser/instances/worker-main.ts)（每账号独立 Electron 主进程、独立 `userData`/`sessionData`、复用现有 `AccountNetwork`）、[host-main.ts](browser/instances/host-main.ts)（同窗口协调壳，无边框贴合切换与崩溃恢复界面）。
- **验证入口**：单测 [instances-manager.test.mjs](browser/tests/instances-manager.test.mjs)（已纳入 `npm test`，共 113 通过、1 按平台跳过、0 失败）；真实多进程端到端验收入口 `node browser/tests/check-dual-instance-prototype.mjs`（支持 `--electron=<path>` 复用已编译实验内核）。

### 第一阶段实测结果（官方与实验双内核）

使用独立临时资料根目录、回环 CONNECT 代理与合成 HTTPS 页面，分别在官方 Electron 45.4.1 与本机已编译实验内核（SHA-256 `F15D5D4767C1F59904CE67003A7797342F6854F9194751A4607A4F1D944A934A`）完成端到端验收：

| 指标 / 验收项 | 官方 Electron 45.4.1 | 实验 Electron 45.4.1 |
| --- | ---: | ---: |
| 进程隔离（Host / A 初次 / B / A 恢复 PID） | 4 个独立 OS 主进程 | 4 个独立 OS 主进程 |
| 资料根目录隔离（`instances/A` vs `instances/B`） | 各自仅含本账号 `Partitions` | 各自仅含本账号 `Partitions` |
| 复用现有环境差异（A `en-US/Los_Angeles/CH=3` vs B `ja-JP/Tokyo/CH=0`） | 通过 | 通过 |
| 同窗口移动/缩放贴合 & 热切保留内存 DOM | 通过（B→A 0.8 ms / A→B 0.9 ms） | 通过（B→A 2.2 ms / A→B 1.2 ms） |
| 强杀 A 主进程（`SIGKILL`）故障隔离 | Host 与 B 主/渲染 PID、内存 `<input>`、Cookie/LS 100% 完好 | 同左 |
| 独立重启恢复 A（新主进程 PID + 恢复持久 Cookie/LS） | 通过（210.5 ms） | 通过（275.9 ms） |
| 退出清理（无孤儿进程残留） | 通过 | 通过 |
| Host 启动 / A 冷启 / B 冷启耗时 | 230.0 / 339.6 / 374.8 ms | 2678.9 / 524.9 / 328.8 ms |
| 内存开销（Host 含子树 12 进程 / A 4 进程 / B 4 进程） | 1084.3 MB（A 384.0 / B 407.6 / 壳约 292.7） | 1504.4 MB（A 541.6 / B 567.3 / 壳约 395.5） |

- **排障记录**：首次运行中发现 `worker` 在切换隐藏后未刷盘且合成 Cookie 缺少 `Max-Age` 时，强杀后无法恢复刚写入的数据；已在 `worker-main.ts` 退入后台（`hide`）时触发 `network.flushStorage()` 并在合成页使用持久 Cookie，随后双内核复测通过。
- **隔离边界（严格区分）**：
  - **已证实（实例隔离）**：每账号独立浏览器主进程、独立 GPU/网络/渲染进程树、独立 `userData` 资料根目录、独立生命周期与单实例崩溃故障隔离。
  - **未具备（系统隔离与物理设备特征）**：Host 与各实例仍运行于同一 Windows 登录用户、同一桌面会话与同一物理设备，共享 OS 内核、硬件/显卡与系统级权限边界；本原型不伪造物理设备身份，也不改变 Windows 用户/ACL/WFP。
- **未验证项**：多标签页与弹窗（`setWindowOpenHandler`）在独立实例内的完整交互、共享邮箱独立实例及 Claude 登录链接跨进程路由、高 DPI 多显示器跨屏拖动与原生 Win32 Owner Z-order 细节、以及正式安装版/便携版打包与真实站点登录。

### 第二阶段进展：无损迁移、多标签与共享邮箱跨进程路由（已双内核实测）

2026-12-14，按已确认方案完成独立实例引擎的核心能力补齐，并在官方与实验双内核上通过真实多进程端到端验证：

1. **无损分区迁移（[migration.ts](browser/instances/migration.ts)）**：首次启动账号或共享邮箱实例时，将旧 `<root>/electron/Partitions/<partition>` 经临时目录复制校验后原子移入 `<root>/instances/<space>/Partitions/<partition>`，同时复制 `<root>/electron/Local State`（保留 Windows DPAPI `os_crypt.encrypted_key`，使旧版加密 Cookie 直接可读）并原子写入 `migration-v1.json` 幂等回执。原 `<root>/electron/` 全程只读保留作回滚备份。
2. **多标签、隔离世界环境检测与共享邮箱跨进程仲裁（[protocol.ts](browser/instances/protocol.ts)、[worker-main.ts](browser/instances/worker-main.ts)、[manager.ts](browser/instances/manager.ts)、[host-main.ts](browser/instances/host-main.ts)）**：
   - 每个独立实例内以多 `WebContentsView` 管理本账号多个标签页（`open-tab`/`select-tab`/`close-tab`），并通过隔离世界 `1001` 执行 `read-env` 环境读数。
   - 共享邮箱运行于独立主进程 `instances/mailbox-<id>`，拦截 `https://claude.ai` 顶层 GET 链接后通过 Node IPC 上报 Host Shell；取消前目标零请求且原邮件草稿保留，确认后由 Host Shell 路由至目标账号独立实例新建标签。

| 第二阶段真实多进程实测（[check-dual-instance-phase2.mjs](browser/tests/check-dual-instance-phase2.mjs)） | 官方 Electron 45.4.1 | 实验 Electron 45.4.1 |
| --- | ---: | ---: |
| 独立主进程（Host / A / B / 共享邮箱 / A 恢复） | 5 个不同 OS PID | 5 个不同 OS PID |
| 旧版单进程迁移 + 启动全部 3 个独立实例耗时 | 1073.6 ms | 1588.2 ms |
| A、B、共享邮箱 DPAPI 加密 Cookie & LocalStorage 无损读回 | 全部通过（原 `electron/` 未改动） | 同左 |
| A 实例内多标签切换（保留内存 DOM）& A/B 隔离世界环境读数 | 通过（A `en-US/Los_Angeles/available`；B `ja-JP/Tokyo/limited`） | 同左 |
| 共享邮箱 Claude 链接：取消零请求保草稿 → 路由至 B 恰好 1 次且带 B Cookie | 通过（`claudeHandoffHits=1`） | 同左 |
| 同时强杀 A 与共享邮箱主进程 → Host 与 B（含接手标签）完好 → A 独立恢复 | 通过（零孤儿退出） | 同左 |

- **正式打包入口与原生弹窗集成（已双内核实测）**：
  - [build.mjs](browser/build.mjs) 已编译产出 `dist-app/instance-worker.cjs` 并随 `app.asar` 打包，[verify-package.mjs](browser/verify-package.mjs) 已纳入逐字节核验与关键安全标记断言。
  - [main.ts](browser/shell/main.ts) 在 `start()` 入口（单实例锁与 `userData` 初始化之前）接入 `CLAUDE_INSTANCE_WORKER=1` 分流，使同一份已签名 EXE 与 `app.asar` 可直接作为独立账号/邮箱浏览器主进程运行（无需额外可执行文件）。
  - [worker-main.ts](browser/instances/worker-main.ts) 已补齐 `setWindowOpenHandler` 原生弹窗（随实例 `show`/`hide` 同步显隐并随退出销毁）。经 `dist-app/main.cjs` 统一分流在官方（`migrateAndLaunchAllMs=1290.8 ms`）与实验（`2090.2 ms`）双内核复跑 [check-dual-instance-phase2.mjs](browser/tests/check-dual-instance-phase2.mjs)，9/9 项全部通过（含账号 B 独立进程内原生弹窗首请求携带 B 迁移 Cookie）。
- **正式 `main.ts` 受控独立实例模式集成（已双内核实测）**：
  - [main.ts](browser/shell/main.ts) 在保持默认模式 100% 兼容的前提下，接入 `CLAUDE_BROWSER_ISOLATED_INSTANCES=1` 受控开关：启用后直接复用正式 React 主窗口 UI（标签栏、地址栏、账号切换、环境卡、设置表单、共享邮箱选择器、Claude 链接确认框与错误重试页），底层账号/共享邮箱网页托管全部交由 `InstanceManager` + 独立浏览器主进程，覆盖 `move`/`resize`/`minimize`/`restore`/`close` 同步、前进/后退/刷新/停止、隔离世界环境读数、设置保存后仅重启受影响实例、以及单实例崩溃后点击「重试」恢复。
  - 真实启动正式 `dist-app/main.cjs`（`CLAUDE_BROWSER_ISOLATED_INSTANCES=1`，[check-main-isolated-mode.mjs](browser/tests/check-main-isolated-mode.mjs)）双内核均通过：官方 Electron 45.4.1 首请求 `1172.3 ms`，实验 Electron 45.4.1 首请求 `1418.3 ms`，均确认经账号 A 独立主进程发出 `Accept-Language: ja-JP,ja;q=0.9` 并在 `instances/A/Partitions/account-a` 生成独立资料根与 `migration-v1.json`。
- **按账号独立代理端口、独立出口检测与实例目录清理（已双内核实测）**：
  - [settings.mjs](browser/settings.mjs)、[model.ts](browser/shell/model.ts)、[renderer.tsx](browser/shell/renderer.tsx) 新增可选的账号级 `proxyPort`（留空继承共用 `settings.port`，完全向后兼容旧资料）；环境卡标注账号独立端口，独立实例模式下 `check-exit` 由对应账号主进程经各自代理执行 `probeExit`。
  - [manager.ts](browser/instances/manager.ts) 与 [main.ts](browser/shell/main.ts) 补齐 `clearInstanceLogin`（仅清理 `Partitions`/`Cache`，保留 `migration-v1.json` 防止重启后从旧 `electron/` 迁回已清除登录）与 `deleteInstanceData`（移除账号时停止并删除对应 `instances/<id>` 根目录）。
  - 双内核真实多进程实测（[check-per-account-proxy.mjs](browser/tests/check-per-account-proxy.mjs)）：官方（A `28212` / B `42124`）与实验（A `48484` / B `41348`）均验证 A 仅走 P1（`en-US/Los_Angeles/available`）、B 仅走 P2（`ja-JP/Tokyo/limited`），停止 P1 后 B 仍经 P2 返回 HTTP 200。
- **后续切换默认模式前置项**见[双包升级验收](#windows-独立实例双包升级验收)。官方内核双包已通过合成资料迁移。实验内核成品复验、高 DPI 多屏及窗口层级实机体验、默认模式选择仍待处理。
- **诚实边界重申**：每账号现已具备「独立浏览器主进程 + 独立 `userData` 根目录 + 独立代理端口/语言/时区/字体权限/详细提示限制（实验内核覆盖 Service Worker & SharedWorker）+ 独立清理/崩溃恢复」，属于**应用级独立实例与环境配置隔离**，不伪造物理硬件特征，也不替代 Windows 独立用户/系统级沙盒。

## Windows 同窗账号进程边界

范围为会话归属保护、当前已加载账号标签的进程和配置对照、系统隔离可行性评估。沿用原环境卡，不改变 Windows 或资料格式。主进程只传比较结论，不传 PID。
1. 会话归属校验已接入，8 项模拟测试通过，含错误会话的普通网页挂载、弹窗和清除登录保护。
2. 设备行已接入同配置账号数及主框架进程对照，未加载、读数失效、共享邮箱不报告分离。类型检查和 36 项定向测试通过。
3. 0.9.1 候选 `1350430` 在[官方 Electron 45.4.1 Windows CI](https://github.com/ForceMind/Claude-Studio/actions/runs/49281292606/job/151624505226) 通过，耗时 3 分 18 秒。111 项通过、1 项跳过、0 失败。同站 4 个标签（A 两页、B 一页、邮箱一页）在三轮启动中均为 3 个会话、4 个主框架渲染进程、跨空间重叠 0、浏览器主进程 1、GPU 进程 1。切换 B 和 A 时 React 与主进程结果相同。0.8.2、0.8.6 迁移与重启、[双包检查](https://github.com/ForceMind/Claude-Studio/actions/runs/49281292606/artifacts/16748688613)通过。未复测实验内核、未替换安装版或发布。
4. 可行性结论：保留同窗时可按持久会话隔离资料并观察到网页进程分离。进程数由 Chromium 调度，不承诺固定分配。环境卡只比较已加载的账号标签主框架，排除邮箱和暂存的已关页面，不能推断子框架、后台 Worker、系统 DNS 或硬件身份。当前 main.ts 使用一个 userData 和单实例锁，由同一主进程挂载 WebContentsView。若要独立浏览器主进程，需要另行设计各自的资料根、进程通信及跨窗口呈现。Windows 用户级隔离还涉及独立系统身份、目录权限与登录迁移。原有模拟器记录不证明当前安装版具备这些能力。本轮未更改宿主权限、网络或系统账户。

### Windows 0.9.1 实验内核验收

复用既有 Electron 45.4.1 实验内核，ZIP 与 EXE 摘要与 0.9.0 原生记录一致。提交 `33f0847` 相比官方内核测试仅更新文档。[Windows Actions](https://github.com/ForceMind/Claude-Studio/actions/runs/49284284813/job/151634777516) 4 分 7 秒通过，111 项通过、1 项跳过、0 项失败。三轮合成场景均为 4 个标签、3 个会话、4 个主框架渲染进程，未观察到跨空间重叠。浏览器主进程与 GPU 进程各 1 个。原生 Worker 严格检查通过，SharedWorker 的三项详细提示 A/B 读数为 3/0、0/3、0/3。两次环境卡与主进程均显示分离。0.8.2 和 0.8.6 合成资料分别通过迁移和重启。

[未签名实验双包](https://github.com/ForceMind/Claude-Studio/actions/runs/49284284813/artifacts/16750985855)保留 3 天。独立解包日志与归档目录、SHA256SUMS.txt 一致。临时内核草稿、分片和 CI 输入已清理。未公开发布。

| 文件 | 字节 | SHA-256 |
|---|---:|---|
| ClaudeBrowser.exe | 143854520 | `d0f916019990771943ac6944816d1b5bb85d4d16feb48489b1890b76a716bdc9` |
| ClaudeBrowser-Setup.exe | 155078424 | `8b1ad86a7ad78d116516912105e0753b9b3fcf65da82372293ec3e07655c7373` |

本机安装版 0.9.0 → 0.9.1 原位升级通过版本和内核核验。安装登记、主程序、ASAR 入口及版本标记符合预期，PE 代码段匹配原生实验内核。资料位置、账号设置和标签记录哈希一致。会话目录条目数相同但首次元数据摘要不一致，未留逐项基线，原因未定。随后四次摘要稳定，未发现下载完成后新增或修改的资料条目，各在用分区与非空 Cookie 文件均在。未读取凭据，未打开真实网页验证登录。

## Windows 0.9.0 独立账号环境配置

范围仅限同窗账号的配置、权限、应用状态与合成验收。沿用账号 ID 和原分区。独立代理、其他平台、发布和本机替换不在本批范围。验收以配置、应用、网页实测分别取证，不能据此宣称不同物理设备。

- P0 完成。0.8.6 官方包基线见下方发布记录。旧配置允许省略 fingerprint，字体默认阻止，详细提示默认标准。官方内核的普通页面限制不能覆盖所有后台 Worker。
- P1 基线核对完成。再次核对预编译 ZIP 和 EXE 的 SHA-256，分别与下方 2026-12-08 原生记录一致。复用 48235550255 的严格合成结果及 48219890530 的官方对照，原生补丁、会话实现及对应探针相对 6ae1d0f 无变化。原生方案可进入候选验证。历史结果不代替新版本双包验收。
- P2 完成。新建账号补齐第 1 版权限对象，旧资料按原值解析，不因读取改写。账号单测 6 项通过，含 32 个账号、三轮文件保存重载和同名重建。进程冷启动另在 P5 验证。
- P3 主进程区分当前会话和保存配置是否匹配、内核接口能力及网页读数。保留先保存后应用、失败后单账号断开重试。类型检查和 28 项定向测试通过。原生接口存在仅代表能力，不代替 Worker 实测。
- [8ec7321 Windows CI](https://github.com/ForceMind/Claude-Studio/actions/runs/49263985442/job/151564844968) 2 分 42 秒通过，108 项通过、1 项跳过、0 失败。官方内核合成回归、安装及便携检查包、旧资料迁移重启通过。检查包仍用 0.8.6 版本号，未发布或替换本机。
- P4 [账号环境与读数效果图](browser/design/account-privacy-status.png)布局已确认。[交互线稿](browser/design/account-privacy-wireframe.png)已确认。两图并排展示编辑和返回环境卡，省略未变动的控件。设置下拉仅选择编辑对象，脏表单切换或取消时确认放弃。环境卡按钮切换浏览空间，旧读数失效。编辑后台账号时不跳转，待该账号会话准备好再标为已应用，打开对应网页后再实测。仅在四项均有有效读数且符合设置时显示网页一致。网站额外限制须独立说明。共享邮箱不参与所属账号网页检测。已实现设置、按行检测和权限差异提示。类型检查及 33 项账号、主进程、环境测试通过。P5 两种内核首跑均通过专项合成步骤，新增 SharedWorker 及同源 LocalStorage、IndexedDB、Cache Storage 三轮隔离测试。
- P6 完成。候选提交 `d4aa787` 在 [实验内核 CI](https://github.com/ForceMind/Claude-Studio/actions/runs/49272450165/job/151593930434) 与 [官方内核 CI](https://github.com/ForceMind/Claude-Studio/actions/runs/49272618099/job/151594513935) 通过。初次打包时对照表缺少原标识，已恢复该标识，增加对照表及判定栏验包，保留原检查。两组各 109 项通过、1 项跳过、0 失败。检查包仅供 Windows x64 合成验收，未签名，Actions 保留 3 天。

### 0.9.0 候选验收结果

| 验收 | 结果及边界 |
|---|---|
| A、B 配置与恢复 | 32 个账号、同名重建、改名排序、单账号清理、保存失败和内核重试通过。额外以本机临时资料强制结束保存完成的 Node 写入进程，A/B 已保存配置完整。仅模拟写进程退出，未中断真实账号。 |
| C 网页与 Worker | 同源、跨源、弹窗、专用 Worker、HTTP 合成头过滤均通过。三轮进程启动，第一轮 A 标准 B 限制，随后互换。实验内核 SharedWorker 及 Service Worker 读到的三项详细提示数分别是 A/B 3/0、0/3、0/3，含受控、直接生成及缓存页面专项。官方两类 Worker 三轮均为 3/3，不能满足完整的 Worker 限制。HTTP 带头正对照为合成请求。 |
| D 会话与邮箱 | 同源同键的 LocalStorage、IndexedDB、Cache Storage 及 Cookie 按 A、B、共享邮箱分别保存和读取。邮件默认账号、改选、取消及重复确认由主进程夹具验证。未使用真实邮箱和 Claude。 |
| E 权限与范围 | 权限按分区及精确来源限制。未改变 Windows 配置，未访问其他浏览器资料。未单独实测宿主其他浏览器。两组真实 Electron 回环页面切换后均读到四行 React 表格，非安全页面权限读数缺失时显示读数不全。未做逐像素视觉验收。 |
| F 双包与迁移 | 两个内核各自解包安装版和便携版，核对入口、内核与资源。0.8.2 无配置及 0.8.6 已有权限的合成资料分别经旧版 ASAR、候选 ASAR、重启，检查标签、邮箱关联、三分区 Cookie 和设置控件。未运行用户目录的安装向导。 |

两个归档的 ZIP 目录、文件字节数与内含 SHA256SUMS.txt 已经远端回读并与独立验包日志核对。临时内核草稿、短期下载输入和本轮本机分片已清理。

| 引擎及检查包 | 字节 | SHA-256 |
|---|---:|---|
| [实验便携版](https://github.com/ForceMind/Claude-Studio/actions/runs/49272450165/artifacts/16743204176) | 143854414 | `9831111ec8466d4095f76245645a691b809e32670634650517fe100883449c19` |
| 实验安装版 | 155077742 | `86434e6f8aa5dcc9c92320397db0f6edd98ba1e55d671f551e23aa96d0f803dd` |
| [官方便携版](https://github.com/ForceMind/Claude-Studio/actions/runs/49272618099/artifacts/16744256136) | 112585392 | `34eda00cba5728aaa2a36f59e788fb37e6477b3384e134a4a16d82533cfc8ca4` |
| 官方安装版 | 121955726 | `174fba86b136848b2166dd63cda83ba481dc8340a7b443aefec07a260d8777b9` |

P7 结论：以实验内核双包作为本轮完整隐私策略候选，保留官方路径作兼容对照。两者同为 Electron 45.4.1，需按产物名区分。未改变默认发布内核，未发布或更新本机。环境卡仅反映可检测的网页权限和偏好，不代表硬件身份，也不能推断真实网站验证结果。

## Windows 0.7.0 接手

- 目标工作分支为 `claude-browser`。Windows x64 可以从源码生成便携版与 NSIS 安装版，命令和产物路径见 [README](README.md)。公开手动下载见 [0.8.1 安装版与便携版](https://github.com/ForceMind/Claude-Studio/releases/tag/v0.8.1)。
- 当前开发基线支持账号排序、清理和移除、会话与标签恢复，以及两种 Windows 版型的独立更新策略。类型检查、87 项非浏览器测试、安装包解包及本地自签升级验收通过，另有 1 项按平台跳过。
- 本机自签实测从测试版 0.6.99 通过回环 HTTPS 源升至 0.7.0，NSIS 安装回执成功，新版自动打开，两个合成账号的配置、标签及独立登录保留。测试安装与证书信任已撤销。
- Windows 正式发布从签名身份和生产清单接手。先完成 Authenticode 签名并核对 EXE、应用程序和更新助手，再发布固定版本 Setup 和 Ed25519 清单。公网更新及真实站点登录仍待验证。
- 本阶段同步源码、脱敏文档及 `docs/` 官网。类型检查与非浏览器回归已复跑，官网的下载说明、相对资源及双账户演示通过静态检查。部署源为该分支的 `docs/`，生产入口为 [Cloudflare Pages](https://claude-studio-1pm.pages.dev/) 和 [GitHub Pages](https://forcemind.github.io/Claude-Studio/)。

### Windows 0.7.1 安装目录

0.7.1 启用 NSIS 安装目录选择，自动更新仍使用已登记的安装位置。类型检查和 Windows x64 解包通过。实机确认普通向导显示可编辑的安装路径，卸载现有 0.7.0 后用新版向导安装到 D 盘独立程序目录。新版程序文件与构建一致，Windows 安装登记、桌面与开始菜单快捷方式指向同一位置，原便携程序哈希和两份资料目录保持。新版 Setup 已交付本机固定目录，旧包已备份。此次验证覆盖安装向导与系统登记，未运行应用浏览器。

### Windows 共享邮箱空间

批准范围为 Windows 桌面实现、非浏览器回归和两种 x64 包内容检查。视觉与交互线稿已确认，方案已做只读审查。

1. 独立邮箱资料。每个邮箱使用唯一会话，A、B 及新增账号分别打开和恢复自己的邮箱标签，旧账号专用邮箱继续可用。
2. Claude 链接移交。邮箱页面触发的官方顶层链接先选择目标账号，默认来源账号。确认后只在目标 Claude 分区新开标签，取消保留原邮件。
3. 0.8.0 通过 TypeScript 检查。90 项非浏览器回归通过，另 1 项按平台跳过。核对了同邮箱 A/B 标签隔离、另一邮箱的独立分区、旧邮箱和标签恢复、账号选择的取消与重复确认、顶层 GET 限制和恢复文件脱敏。

两种 Windows x64 检查包都通过 NSIS 解包，内含 Electron 45.4.1、邮箱入口与账号选择界面。安装包首次构建遇到 NSIS 临时文件占用，重建时用 electron-builder 的静态提取器生成卸载组件，并核对其与首次构建组件的字节一致性。

| 0.8.0 检查包 | 工作树内路径 | SHA-256 |
|---|---|---|
| 便携版 | release/windows/checks/0.8.0/portable/ClaudeBrowser.exe | 0a7f44bebc9169ef75dd53a7e6e0ce1680362efb1b0256cc111fbadf01ea0776 |
| 安装版 | release/windows/checks/0.8.0/installer/ClaudeBrowser-Setup.exe | ba5d94fcffb3d1e4c81870f5a57917c5edd1342297cd5aa2bdac5f2d1e622a78 |

两包为无签名本地检查产物。本机资料、安装和发布入口保留在原版本。

**0.8.0 Windows 实机结果。** 使用已校验的便携检查包，分别用合成 Cookie 和本地存储端到端验证。在 A、B 各打开独立邮箱标签，两处读到同一个邮箱 Cookie 和本地存储，合成邮箱只登录一次。来源 A 为默认，改选 B 也能完成合成登录。直接同页链接在 Chromium 拒绝后将原邮件替换为错误页。手动返回合成邮件后完成旧包余下测试，正常退出并启动新进程后，两个邮箱标签及共享登录仍在，A、B 的 Claude Cookie 和本地存储保持各自账号的值。登录链接没有重放。原包保留。

**0.8.1 Windows 修复复测。** 先中止邮箱来源主框架导航，再拒绝原分区的目标请求。如果 Chromium 已提交错误文档，壳只尝试恢复最近可安全重载的邮件页。用独立便携包复测了同页链接默认选 A、取消、经邮箱 302 跳转后改选 B、原邮件及其未提交输入保留。确认前目标合成站收到零次登录请求，确认后每条链接只请求一次。正常退出后重新启动，新进程通过同一资料目录恢复邮箱与 A/B 隔离的 Claude 登录。类型检查及 16 项定向非浏览器测试通过。便携包通过解包，位于 release/windows/checks/0.8.1/portable/ClaudeBrowser.exe，SHA-256 为 108941a78c40c09abe9c5d75b83e0649fa0753c10fa5ae9fd779345848e2d787。

两轮运行均以独立临时资料和只映射合成站点的数字回环代理进行，TLS 信任仅限测试进程。已关闭对应浏览器进程、调试端口和代理并清理资料。测试前后核对已安装 EXE 的 SHA-256 和写入时间一致。修复包未安装或发布，真实邮箱和 Claude 未访问。

### Windows 0.8.1 安装验收

- Windows x64 NSIS 安装包用当次构建的中间包静态提取卸载组件，并通过完整解包检查。安装包位于 release/windows/checks/0.8.1/installer/ClaudeBrowser-Setup.exe，SHA-256 为 f36512113b2e43acd1ce8261326ad3850f42632365b5ecdf652d11ae7e049441。
- 经用户授权，按注册的当前用户程序目录从 0.7.1 原位升至 0.8.1。安装进程正常退出，安装后主程序及 ASAR 与解包结果一致。卸载登记、桌面和开始菜单快捷方式指向同一个安装目录。
- 安装版原先没有资料选择记录，已有账号和标签位于便携资料目录。备份旧安装、旧 Setup 及现有资料后，为安装版登记沿用该资料。逐个核对升级前后的资料文件、Chromium 会话存储及便携 EXE 哈希。用 0.8.1 的资料读取逻辑复核账号、活动标签和保存状态与备份一致。真实站点登录未打开验证。0.8.1 的两种无签名 EXE 作为手动下载附件发布到 [GitHub Releases](https://github.com/ForceMind/Claude-Studio/releases/tag/v0.8.1)。

## Windows 账户环境卡视觉确认

2026-11-30，基线 0.8.1（d849c40）。[A/B 账户环境卡合成效果图](browser/design/account-environment-comparison.png)并列展示切换前后的两张快照。产品右侧继续使用单张卡，只显示当前空间。浅暖白沿用现有卡面，陶土色用于当前账户和主操作，绿色、琥珀色和红色分别提示已测、待测和失败。图中地址、时间和读数均为合成演示。邮箱地址表示本次使用的已登记邮箱条目，站点登录身份需要另有证据。Electron 源码锁定 45.4.1，Chromium 实际版本待由运行时读回。A/B 是同机上的独立持久会话和设置，空间 ID 只用于应用内部归属。

| 只读检查 | 0.8.1 源码事实 | 仍需验证 |
| --- | --- | --- |
| 主标签、语言和时区 | [main.ts](browser/shell/main.ts#L490) 以所属空间挂载并等待环境应用，再调用 loadURL。[network.ts](browser/shell/network.ts#L63) 选择持久分区，为每个分区配置回环代理和 Accept-Language，各 relay 转发到同一个设置中的上游端口。[main.ts](browser/shell/main.ts#L155) 只对当前已加载的非共享邮箱网页从隔离世界读取语言与时区。 | 记录配置值与实际读值；校验设置变化及切换期间的陈旧结果。分别取证网站收到的语言和页面时区。 |
| 代理与出口 | [environment.ts](browser/shell/environment.ts#L27) 先验证检测请求的代理路由，再以当前会话查询出口。当前结果按账号保存，断开时失效；成功结果带时间，失败结果目前只有状态。 | 新设计为成功和失败都保留检测时间，并将结果绑定到发起时的账号和配置。卡上的读数范围限本次检测。 |
| 共享邮箱及链接移交 | [mailbox-route.ts](browser/shell/mailbox-route.ts#L5) 按邮箱 ID 维护持久分区，[main.ts](browser/shell/main.ts#L607) 按账号维护标签。相同邮箱 ID 共享邮箱登录。来源分区对目标请求先 stop 后拒绝，仅合格的顶层 GET 被送到待确认对话。[main.ts](browser/shell/main.ts#L622) 消费当前请求 ID，只向所选账号创建目标标签。 | 既有 0.8.1 合成实测覆盖同页、302、改选 B、取消、草稿保留和重启。后续对新设计复验，并区分同一请求的重复确认和用户再次点击。 |
| 后续标签与弹窗 | [main.ts](browser/shell/main.ts#L275) 校验 opener 所属会话，以同一原生 guest 接管标签或独立窗口。壳不再另起第一次导航。[network.ts](browser/shell/network.ts#L159) 同步登记 guest 的会话和代理归属，稍后施加网页环境。邮箱来源重定向仍走邮箱请求拦截。 | 需要用合成目标观察弹窗的第一条请求是否经过 B 的 relay、opener/分区是否归 B、是否只送达一次，并记录第一请求与语言/时区初始化之间的时序。 |

本轮只读源码和既有报告。既有合成实测的零请求及一次送达按上节 0.8.1 范围引用。真实 Claude 提示「无法验证你的浏览器」的根因仍未知。本轮未运行应用或浏览器，也未访问真实站点。

**待视觉确认。** 确认后先交付交互线稿，覆盖空间切换、刷新检测、共享邮箱、来源默认、改选、取消及后续弹窗，再等待交互确认。实施时沿用现有持久分区和标签归属。关键合成回归为从 A 的共享邮箱改选 B，确认前目标零请求，确认后目标只收到一次且归 B，A 的登录和邮件草稿保留。另测 302、取消、弹窗和重启。Windows 便携、安装候选、SHA-256、提交和本路线图进入后续交付。浏览器运行、安装升级、真实站点及发布各按用户确认范围开展。

### 交互线稿（已确认）

视觉方向与以下交互已确认。两张线稿使用合成数据，供核对 Windows 桌面的操作和状态。

- [共享邮箱与登录链接](browser/design/mailbox-account-handoff-wireframe.png)。从工具栏选择已登记邮箱时，在当前账号创建或激活该邮箱标签；另一个账号可打开自己的标签并复用同一邮箱登录。首次使用可添加邮箱并登录。Claude 链接默认选来源账号；改选 B 后仍停留在 A，按钮显示「在账号 B 打开」。确认才在 B 新建并激活标签，后续链接和弹窗沿用目标会话。取消或按 Esc 回到来源邮件。目标账号标签已满时可改选，或取消后清理标签。正常取消路径保留原视图；Chromium 已提交错误文档后的恢复可能重新加载原邮件。普通链接与经 302 跳转的登录链接沿用 0.8.1 的账号选择和重复请求保护。
- [账户切换与刷新检测](browser/design/environment-refresh-wireframe.png)。环境卡每次只显示当前账号。设计中的「刷新检测」分别更新网页读数和出口；同项检测在途期间避免重复发起。网页读取失败可在原文档重试，保留设置值并标注失败。代理离线时显示代理状态和出口不可测；当前标签为共享邮箱时，提示切到账号网页读取语言和时区。配置变更后使受影响的旧结果失效；并发完成的旧读取不能覆盖新结果。
- 实现与设计差距：0.8.1 已按账号保存出口，按标签实例和读取尝试过滤迟到的网页结果。网页读取失败或解码异常后保留空的尝试对象，因此同文档重开卡片也无法重试。后续定向验证应覆盖同文档首次失败后成功、旧检测晚于新检测完成、取消与目标标签已满。
- 阶段验证为源码核对和两份静态图的文字、布局及选中状态检查。浏览器未验证。此设计阶段基线为 0.8.1。当前进入 0.8.2 实现与 Windows 双候选包验收。

### 0.8.2 Windows 候选验收

原页重试和主进程快照已接入。新增合成用例验证原页失败后重试、在途去重、旧文档迟到结果失效、过期标签刷新及目标账号标签已满时保留并取消选择。候选版沿用 0.8.1 的持久分区。环境卡分别显示配置、网页读数、检测时间、内核版本、标签账号和邮箱条目。刷新请求绑定当前账号和活动标签。网页读取失败后可在同文档重试，后台旧读数按视图和读取尝试隔离。

TypeScript 通过。最终 92 项非浏览器回归串行执行，91 项通过，1 项针对非 Windows x64 环境而跳过。此前与打包同时运行时，原生升级夹具等待 READY 超时，结束其临时合成启动器后，在打包结束时串行复跑通过。未修改超时阈值或断言。共享邮箱选账号、取消、拒绝重复确认、目标标签已满、弹窗会话与首请求代理检查均使用测试替身。此轮未运行应用或真实邮件登录。

| Windows x64 候选包 | 工作树内入口 | SHA-256 |
| --- | --- | --- |
| 便携版 | `release/windows/checks/0.8.2/portable/ClaudeBrowser.exe` | `e8c205984a87d2c51c03bd586fbbe7396c2527c61210126982a281ed2ad0670c` |
| 安装版 | `release/windows/checks/0.8.2/installer/ClaudeBrowser-Setup.exe` | `e80764c35731e3fa4b1e465d7f008903dee46bb316cf3b5f96a2ceb01fb045cb` |

两包均独立解包校验。核对 x64 Electron 45.4.1 内核代码、ASAR 主入口、渲染资源、弹窗路由、环境刷新、图标与版型标记。安装版的卸载组件由 electron-builder 从本次 NSIS 中间产物静态提取。两个附件为本地无签名候选包，公开下载仍为 0.8.1。下一步需用户确认后再做独立测试资料的运行和升级演练。真实 Claude 的浏览器验证原因仍待定位。

### Windows 0.8.2 运行与升级验收

在同一份独立合成资料上运行 0.8.1 和 0.8.2 的便携包内核，12 项运行验收全部通过。A、B 的原标签、各自的 Cookie 和本地存储可以跨版本读回并在重启后保留；两个邮箱标签共用一个邮箱登录。邮件链接默认 A、取消、经 302 改选 B 和打开新窗口均通过。确认前目标收到零次请求，确认后一次，取消保留原邮件和草稿。后续原生弹窗的首请求归入 B。

网页读数与账号设置分别核对，运行内核为 Electron 45.4.1、Chromium 156.0.8078.100。出口与网页读取分别注入失败后，在同一文档内刷新恢复。测试仅使用专用回环代理和合成 HTTPS 站点。结束后三个应用进程正常退出，调试与测试服务端口释放，临时资料及证书文件清理。真实 Claude 的浏览器验证未实测。

安装版在当前用户登记的原目录由 0.8.1 原位升级。升级前备份旧程序、安装包、资料定位记录和账号资料。升级后核对安装登记 0.8.2、主程序 0.8.2.0、安装版载荷及定位记录，并逐文件比对 3913 个资料文件。两个手动下载包及 SHA-256 见上表。

## Windows 下一阶段 · 同窗账户的独立指纹配置

**状态：0.8.3 候选已接入账户设置和环境卡，可单独保存每个账号的字体访问权限。两种 Windows x64 包均已解包校验。** Windows 0.8.2 已有持久账号分区、共享邮箱和环境卡。本阶段保留同一主窗口切换账号的操作方式，新增每个账号空间专属、可编辑、可跨重启沿用的浏览器指纹配置。参考 [Ant Browser](https://github.com/black-ant/Ant-Browser) 按空间管理浏览器配置的产品方式。独立代理作为单独一项验收。

### 使用与保存

- 用户在当前窗口选择 A 或 B，看到该账号的标签和指纹配置。新建账号时创建独立配置，以账号的稳定内部 ID 绑定。重命名、排序或切换不会改变绑定。不同空间可选相同的值，也可以各自修改。
- 每份配置持久保存其格式版本和各项取值。对外列为支持的选项须有内核实际行为及合成页的可观测结果。首轮先评估一个与网络、语言和时区无关的指纹隐私控制项，例如是否允许网页读取本机字体列表。选项清单以现有 Windows 内核的能力实测为准。
- 网页创建或恢复时，根据该标签所属空间应用配置。同一账号的新标签和子窗口沿用该账号配置。两个账号里的同一邮箱继续使用邮箱自己的会话；邮件链接选 B 打开时，目标页面从首次加载起使用 B 的配置和登录分区。
- 保存后明确哪些页面需要重新打开才能生效。写入失败时保留上一份有效配置，提示用户重试。升级旧资料时按原账号 ID 补齐配置，保留现有登录分区、标签和邮箱关联；重复启动沿用已保存值。

### 实施顺序与首个可查看成果

1. 核对现用 Electron/Chromium 支持的配置项及生效范围，记录逐项验证办法。首个可查看成果为一组并排的合成页读数：同一窗口、同一代理，A、B 对同一项设置呈现各自选定的实际行为。若内核只支持全局设置，记录为不支持按空间设置，并在采用其他内核方案前重新评估。
2. 接入按账号保存、载入和迁移，将同一绑定用于切换、恢复标签、子窗口和邮件跳转。沿用现有账号设置入口和环境卡，分别展示保存值、实际读数及待生效状态。
3. 在隔离的合成资料上执行下表，随后检查安装版与便携版的打包入口和升级回归。下面是后续实现的验收条件，本次交付为路线图修订。

### Windows 字体权限首轮接手

按稳定账号 ID 在 `settings.json` 的账号配置内保存 `fingerprint`（版本 1）。`localFontsOrigin` 为单个网站来源，空值和旧资料缺省均拒绝。允许只覆盖对应账号已登记的顶层网页，子框架、其他来源和共享邮箱继续拒绝。旧版设置表单保存其他字段时保留该配置。首轮沿用现有窗口与分区，验证账号会话权限后再接入用户设置控件。

已通过 TypeScript、合成运行脚本的语法与打包检查、41 项相关非浏览器回归。测试覆盖相同代理下 A 与 B 的授权差异、改名排序后的配置重读、断开及重新连接后的旧页面、邮箱分区和子框架拒绝。实现基于 Electron 会话的权限检查与请求两个回调。[Electron Session 文档](https://www.electronjs.org/docs/latest/api/session#sessetpermissioncheckhandlerhandler)

实际内核验收入口为 `node browser/tests/check-font-runtime.mjs`。脚本在临时资料中为 A、B 使用相同的上游代理、语言和时区，在一个窗口中执行 A → B → A；每次核对页面权限和能否取得非空结果，并核对代理收到两个页面的请求。共启动三个独立 Electron 进程，依次覆盖首次启动及两次完全重启。测试页只报告是否能读取，不记录字体名称。本轮在 Windows 使用 Electron 45.4.1 / Chromium 156.0.8078.100 连续三次启动，九次读数符合预期。每轮 A 获准并返回非空字体列表，B 权限为拒绝并返回空列表，切回 A 再次得到非空列表。每次均核对同一测试代理收到两个页面请求。首次排查发现该内核拒绝时可返回空列表；页面不可见时则会产生 SecurityError。测试现在等待页面可见并得到焦点，分别检查权限状态和读取结果。使用浏览器工作树下临时 user-data，权限和代理按 Electron 会话设置；此次只运行项目内核，未操作系统浏览器或正式安装的资料。下一步确认设置入口及环境卡的展示。

### 账户设置与环境卡效果图（布局已确认）

[查看 Windows 账户设置与环境卡效果图](browser/design/account-font-settings.png)。左侧为既有账户设置，右侧为从地址栏打开的环境卡。两面板并排用于评审，图中账号、域名、出口、检测时间及网页权限为合成示例。界面沿用暖白底和陶土色选中态，绿色表示代理已连接或网页实测允许。

当前选中账号可选「阻止」或「只允许指定网站」，允许时只保存一个精确来源。共享邮箱保持独立权限。设置变化后受影响账号的页面重新打开，并关闭该账号受影响的弹窗。环境卡分别列出已保存设置、当前网页和网页权限读数。没有当前页有效读数时显示待检测，切入共享邮箱显示不适用，切换账号或页面后不复用旧读数。刷新只查询权限状态，不枚举字体。

2026-12-04 已确认上述布局。

### 本机字体访问交互线稿（交互已确认）

[查看 Windows 交互线稿](browser/design/account-font-settings-wireframe.png)。示例使用账号 A、B 和合成站点。2026-12-07 已确认按线稿接入正式窗口。

1. 从地址栏的账户环境卡切到 A，点「账户设置」时预选 A。「要编辑的账号」加载所选账号自己的已保存值。切换或关闭前如有未保存修改，可继续编辑或放弃修改。
2. 权限默认「阻止」，选择「只允许指定网站」才显示网址输入。允许一个精确来源，包括必要的端口。线上填写 HTTPS 来源，本机测试允许 HTTP localhost。地址无效时在字段旁提示并保留输入。
3. 「保存设置」提交选中账号的修改，保存期间禁用重复提交。写入失败时留在设置页，可重试，先前成功保存的设置继续生效。若仅修改 A 的字体权限，A 当前页重新打开，A 的后台标签下次打开时应用，受影响的 A 弹窗关闭。B 的设置和活跃网页继续使用 B 原有配置。
4. 返回环境卡后分别查看已保存设置、当前网页和网页权限。合成例中 A 允许指定站点，B 在同页显示已阻止。共享邮箱显示不适用。导航、切换和重开时仅取当前页有效读数。无有效读数时显示待检测，查询中显示检测中，失败可用「刷新检测」重试。刷新只查权限状态。页面变化时迟到结果丢弃。

已人工查看线稿图片，核对了入口、保存与恢复步骤、解析权限的边界和状态文案。此阶段尚无新增应用交互实测。

### Windows 0.8.3 界面接入候选

本阶段交付当前窗口内的账号字体权限编辑、环境卡网页权限读数，以及两种 Windows x64 候选包。发布及本机正式安装沿用各自授权。

设置表单现已提交选中账号的权限。保存失败可重试，未保存草稿在切换或关闭前需要确认。环境卡显示当前页的来源及 Chromium 权限状态。无法读取字体权限时保留可读的语言和时区。通过 TypeScript、桌面壳编译及 97 项非浏览器回归，1 项按平台跳过。主入口合成测试覆盖 A 改动与 B 保持独立、写入故障、A 后台标签延迟重开、关闭确认、不受信 IPC 和过期网页读数。两个候选包已解包校验外层 EXE、Electron 45.4.1、包内版本、正式主入口、字体权限设置与环境卡、可信 IPC、图标及安装标记。两包均为无签名候选。

| Windows x64 | 工作树内入口 | SHA-256 |
| --- | --- | --- |
| 便携版 | `release/windows/checks/0.8.3/portable/ClaudeBrowser.exe` | `28d803406bc993bcdeae39ed7abc1a4aaee8df166303f2dac9eaa04ec99e901b` |
| 安装版 | `release/windows/checks/0.8.3/installer/ClaudeBrowser-Setup.exe` | `c4b0b6c11cbb855418628e495c8d04fa4f9858d6fcb9d6c76b56a34c407252e1` |

浏览器未验证。本轮证据覆盖代码、合成状态回归与包内资源。后续使用隔离资料跑实际设置、共享邮箱跳转和从 0.8.2 升级，核对原账号、登录和标签保留。

### Windows 分空间浏览器隐私配置扩展计划（第 1–2 步已验收）

目标是在现有 Windows 主窗口内切换 A、B 和新增账号。每个空间按稳定账号 ID 保存各自的浏览器隐私配置，并在当前网页、新标签和重启后的网页上执行自己的配置。以网站能读到的信息是否按设置发生变化验收。此计划保留准确的应用和内核标识，候选控制优先减少网页可读的非必要信息。参考 Ant Browser 按档案保存配置、按内核判定能力和对照实际网页读数的做法。[Ant 档案持久化](https://github.com/black-ant/Ant-Browser/blob/3a82c05a499e4ddfb29172f4570f8e402f08215d/backend/internal/browser/profile_dao.go#L150-L183) · [Ant 网页读数](https://github.com/black-ant/Ant-Browser/blob/3a82c05a499e4ddfb29172f4570f8e402f08215d/backend/app_browser_fingerprint_check.go#L71-L96)

2026-12-07 已确认执行，第 1–2 步的合成对照和内核结论已交付。测试使用隔离资料、同一个本机测试代理和受控网页。复用 0.8.2 运行记录、字体专项开发构建的九次内核读数和 0.8.3 验包记录。0.8.3 的实际设置界面和旧资料升级各自待运行验收。正式安装、发布、真实站点测试和换内核各有独立决定。

| 顺序 | 交付物 | 通过条件 |
| --- | --- | --- |
| 1. 建立可复用的对照 | 从现有证据和包内代码标出 0.8.2 与 0.8.3 的版本、内核、字体行为及已审计的应用版本字段。准备临时的升级资料和同一张合成测试页。 | 对每个对照项标清已实测、静态核对或待测。标准组能在测试页实际读取待研究字段，否则该项先记为未验证。 |
| 2. 验证一个新控制项 | 首项评估限制网页读取详细的平台和浏览器提示，例如架构、位数和平台详细版本。分别测 JavaScript 读数和 HTTP 请求头。给出按空间可用、仅全局可用、不支持或尚未验证的结论。 | 同机、同一窗口、同一代理、同一站点、同一内核和语言时区，A 使用标准模式、B 使用限制模式。先测出单一变量下的预期差异，再调整 A 确认 B 的行为独立，并完全退出、重启两次复测。HTTP 针对相同的提示协商条件比较。单列顶层页、子框架、工作线程、新窗口首个适用请求与后续导航的作用范围。[UA Client Hints 规范](https://wicg.github.io/ua-client-hints/#permissions-policy-integration) |
| 3. 接入账号配置和界面 | 在现有账户设置编辑经过验证的配置，环境卡显示保存值、当前网页实测值和待生效状态。持久化按账号 ID，保留现有字体授权及登录分区。仅对新增控件交效果图，视觉和交互确认后实现。已确认的本机字体权限继续用现有入口。 | 旧资料加载、账号改名和排序、新增第三个账号、保存失败和重新打开页面均符合预期。旧空间升级保留原设置。保存失效时维持上一次成功应用的策略。面向新空间的默认限制须通过同一版的兼容性验证。 |
| 4. 补齐端到端回归 | 用隔离的 0.8.2 数据升级到候选版。测试同窗 A → B → A、后台页、恢复标签、子窗口和共享邮箱把链接交给 B 的流程。 | 新页面在允许的作用范围内从首次读取起使用所属空间配置。共享邮箱读数属于邮箱会话，目标链接首次加载使用 B 的登录分区和配置。保留账号、测试登录、标签及邮箱关联。旧读数无法覆盖新页面，保存失败可恢复。 |
| 5. 构建 Windows 候选 | 便携版和安装版，附版本、提交、SHA-256、TypeScript、回归和解包校验结果。 | 两包核对到同一份已验收代码、内核、设置入口和资源。首批新增配置至少有一项通过第 2–4 步。仅有不同代理、应用版本、配置 ID 或界面显示不能通过。 |

**首个可查看成果**为同一张合成测试页的 A、B 对照，包含配置、实际字段是否可读、应用和内核版本、首次读数及两次重启结果。公开记录仅保留必要的脱敏读数。

**内核决策**在第 2 步完成。能按会话稳定限制且兼容性通过时，沿用当前 Electron。若目标能力只有全局设置、缺少正对照或缺少可靠作用范围，交付能力报告，该项维持未通过。若需要研究其他内核，另行评审。评估必须覆盖同一主窗口集成、账号资料迁移和后续安全更新。换内核前先确认方案。

**Claude 的浏览器验证报错**单独保留诊断。受控网页的验收用于确认配置是否真正生效。第三方站点的验证通过率属于独立诊断。

### Windows 平台提示首轮证据

- **0.8.2 运行基线。** 既有合成运行记录核对了账号会话、出口查询和实际语言、时区。实际内核为 Electron 45.4.1 / Chromium 156.0.8078.100。字体默认阻止与应用版本字段另由包内源码核对。
- **0.8.3 候选基线。** 两版便携包内的主程序 PE `.text` 段 SHA-256 一致，均为 `a4c127d37323834d5cb6861a1790179b5b58aef994cfa8313b78d7911674049d`。0.8.3 包内新增按来源授权字体，缺省阻止。字体专项开发构建的九次实测复用此前记录，0.8.3 完整设置界面和实际升级仍待验。
- **新控制项合成试验。** 实验复用生产会话的分区、代理、UA 和时区代码，使用两个隔离账号、一个回环代理和自有合成 HTTPS 站点。TLS 证书临时生成，仅实验会话接受匹配的主机和证书，不写入 Windows 信任存储。探针只记录架构、位数和平台版本字段是否出现，另核对通用标识、语言和时区。入口为 `node browser/tests/check-client-hint-runtime.mjs`。

#### 同一代理下的 A、B 网页实测

Windows x64 开发夹具复用 `AccountNetwork`，使用 Electron 45.4.1 / Chromium 156.0.8078.100。A、B 共用同一个回环代理、同一个 HTTPS 页面、英语（美国）和 UTC。对照的是 `navigator.userAgentData.getHighEntropyValues()` 返回的三项详细信息。表内计数为“第一段脚本 / 后续脚本”可读取的字段数。

| 启动 | A 标准模式 | B 限制模式 | 标准组 / 限制组收到的详细 HTTP 提示 |
| --- | --- | --- | --- |
| 初次 | 3 / 3 | 0 / 0 | 0 / 0 |
| 第一次完整重启 | 3 / 3 | 0 / 0 | 0 / 0 |
| 第二次完整重启 | 3 / 3 | 0 / 0 | 0 / 0 |

三个项目为架构、位数、平台版本。限制组仍能获取品牌、移动标志和平台等基本提示，服务器仍收到普通 User-Agent。三轮各确认两个会话通过同一个代理，覆盖顶层页、同源子框架、同源专用工作线程、原生弹窗第一段脚本及弹窗后续导航。在第一轮中单独将 A 切为限制、再恢复标准，B 一直保持限制。共 37 组上下文记录、74 次脚本读数，断言全部通过。跨源子框架和服务工作线程留待整体验收。

HTTP 方面，服务器的 `Accept-CH` 提示已到达两组，但连标准组也没有发送这三个详细请求头。收集的首个请求和后续请求都缺少 HTTP 正对照，所以这轮没有验证 HTTP 层的按空间差异。固定版本 Electron 的客户端提示委托确实返回空值，与这组观测一致。[Electron 45.4.1 源码](https://github.com/electron/electron/blob/v45.4.1/shell/browser/electron_browser_context.cc#L699-L702) · [Chromium 客户端提示处理](https://chromium.googlesource.com/chromium/src/+/main/docs/client_hints/)

**内核结论。** 现有 Electron 能按会话限制这三项 JavaScript 客户端提示，不需要换内核即可进入该控制项的界面设计。下一阶段先交新增控件效果图，文案明确是详细提示的脚本访问权限。完整应用还要验证与站点已有权限策略并存、不同页面来源、保存和升级。本阶段使用实验专用的持久化文件，0.8.3 生产设置和安装包仍是已验包的版本。

两个夹具通过脚本语法检查，账号、环境、原生弹窗和主进程相关的 30 项非浏览器测试均通过。合成窗口、测试代理和证书进程均已退出，临时资料目录已清理。原始记录留在本地忽略目录 `.prototype/client-hints-phase-2.jsonl`，仅包含字段名、可见性和验收状态。

### Windows 0.8.4 脚本详细浏览器提示候选

按本轮确认，沿用原有账户设置与环境卡布局，一次完成接入及候选包验证。旧账号缺省为「标准」。各空间可选「限制」，变更按账号保存并重新打开该账号的页面。应用通过会话响应策略限制网页脚本读取详细提示，环境卡显示保存状态与当前网页读数。共享邮箱保留自己的会话。站点已有的其它权限规则按原样保留。

生产会话合成实测共三轮，标准空间读到架构、位数和平台详细版本，限制空间读到零项。覆盖普通页、同源子框架、专用工作线程、弹窗第一段脚本及弹窗后续导航。单改 A 并重建 A 的会话视图时，B 仍保留原网页和读数。站点原有地理位置限制仍然生效。首轮 HTTP 请求头未取得正对照，跨源和服务工作线程的补测另见下文。TypeScript 检查通过，98 项非浏览器回归通过，1 项按平台跳过。环境卡使用的隔离脚本和普通网页读数相符。临时资料中的 A、B 与共享邮箱三个合成 Cookie 在两个完整重启后各自读回，旧格式账号缺省值也通过运行验证。旧 0.8.2 桌面壳在独立迁移夹具中于进入应用入口前退出，退出码为 4294967295。本机资料的原位升级结果另见下节。两个包均为本地无签名候选。

| Windows x64 | 工作树内入口 | SHA-256 |
| --- | --- | --- |
| 便携版 | `release/windows/checks/0.8.4/portable/ClaudeBrowser.exe` | `89504a6496d439bb9b1cf0596f400ba52dbdb400e147f5bc94445b0f59dba256` |
| 安装版 | `release/windows/checks/0.8.4/installer/ClaudeBrowser-Setup.exe` | `a736e83b7d1e5ad7c52ecac379c1911351f06ec36a5060e7c1616c3508373a7a` |

### Windows 0.8.4 本机原位升级

2026-12-07 使用上表安装包将现有 Windows 安装从 0.8.2 原位升级到 0.8.4。安装器退出码为 0，Windows 卸载登记与主程序版本一致，已安装的主程序、应用归档和安装版标记均与已验包内容一致。固定入口的安装包也已更新。升级前备份了原程序、资料和资料位置文件。升级后，资料位置文件和资料目录的 3,913 个文件逐一通过 SHA-256 比对，覆盖原账号设置、标签状态和 Chromium 会话资料。本轮应用保持关闭，浏览器未验证，真实站点的登录可用性尚未复验。

### Windows 0.8.4 跨上下文验收

2026-12-07 继续验收既有按账号隐私设置。范围包含同窗切换、单独保存、两次冷启动，以及 HTTP 请求头、跨源页面与 Service Worker。沿用生产会话和两个仅由回环代理转发的合成 HTTPS 来源，使用临时用户资料，结论逐项区分通过、未验证和已观察到的限制。保留现有 Windows 安装、程序与用户资料。

复跑命令为 `node browser/tests/check-client-hint-runtime.mjs`。Windows Electron 45.4.1 / Chromium 156.0.8078.100 运行三次。对照字段为架构、位数、平台详细版本。每次启动两个账号使用相同代理、网页语言和时区。记录字段数量，不记录字段值。

| 验收场景 | 标准模式 | 限制模式 | 结论 |
| --- | --- | --- | --- |
| 独立保存和重启 | 初次 A，反向保存后为 B | 初次 B，反向保存后为 A | 单改任一账号时另一账号的原文档未重载。首次保存后完全退出两次，每次从磁盘按 ID 读回相反的配置，两边原字体权限与合成 Cookie 持续隔离。 |
| 网络返回的顶层网页、跨源顶层网页、同源框架、专用 Worker、弹窗 | 3 项 | 0 项 | 通过。 |
| 跨源 iframe，页面未委派 | 0 项 | 0 项 | 合成页面自身的来源限制生效。 |
| 跨源 iframe，页面明确委派 | 3 项 | 0 项 | 通过。 |
| 已被 Service Worker 控制但文档仍来自网络 | 3 项 | 0 项 | 通过。 |
| Service Worker 自身及其直接生成的文档 | 3 项 | 3 项 | 未通过限制验收。初次注册和两次重启后的已有注册表现一致。当前限制通过会话的网络响应注入网页权限策略，不能覆盖这两条路径。 |
| HTTP 请求头 | 0 个详细头 | 0 个详细头 | 服务端统计 152 个样本，涵盖初访导航、协商后同源导航、跨源、弹窗与 Worker 的请求。普通 User-Agent 到达，网页 echo 亦实际收到低熵提示。标准组收到 `Accept-CH` 后仍无详细头，缺少正对照，按账号抑制的能力未证实。与该版 Electron 的客户端提示控制器返回空值一致。[Electron 45.4.1 源码](https://github.com/electron/electron/blob/v45.4.1/shell/browser/electron_browser_context.cc#L699-L702) |

接手时优先评估浏览器内核层能否对 Service Worker 及其合成文档统一执行同一账号的隐私设置，保留站点正常的 Worker 能力。HTTP 单列验收，只有出现真实标准模式正对照后才比较限制模式。本阶段仅更新测试和文档。TypeScript 检查通过，98 项非浏览器回归通过，1 项按平台跳过。测试结束后关闭临时进程、代理和服务并清理资料与证书。真实网站验证仍是独立事项。

### Windows 账号隐私后续实施

先在固定 Electron 中用受支持的服务工作线程预加载接口验证第一段站点脚本，并用已有合成文档观察响应策略覆盖。HTTP 以服务端真实收包验证启用限制的会话是否能移除已经存在的详细头，单列人工合成头与 Electron 自然协商。随后复核整套 Windows 回归及候选包。需更换内核时先提交影响和评估方案。现有安装和真实账号资料不参与这些测试。

Electron 的预加载脚本经上下文桥执行无特权标记。A、B 首次注册和两次重启中共六次，从 Worker 站点第一段脚本均能读到标记。Service Worker 自身及它直接生成的文档仍均读到三项原生提示。该 API 的时序验证通过。它允许执行脚本，仍缺少浏览器级策略入口。现有网络响应钩子也无法向 Worker 直接合成的文档添加策略。保留站点脚本与 Worker 原有能力。

0.8.5 在现有每账号请求钩子中移除这三项已存在的详细 HTTP 头。用 DevTools 在两边加入内容相同的合成请求头，三轮均由服务器实际读到标准账号 3 项、限制账号 0 项，覆盖导航和页面 echo，设置对调后结果随账号配置改变。普通 User-Agent、低熵提示、语言和同批控制头仍到达服务器。每轮共享邮箱在限制账号旁边仍收到 3 项合成头。原生协商样本中两边继续未发送详细头，独立于上述合成正对照。复跑命令为 `node browser/tests/check-client-hint-runtime.mjs --check-service-preload`。

旧资料验收通过。使用 0.8.2 和 0.8.5 检查包中的正式应用归档，经同版 Electron 入口运行。0.8.2 写入临时账号和邮箱的三枚独立合成 Cookie，0.8.5 恢复原标签与邮箱关联，从正常设置入口保存 B 的限制选项，再启动后读回 B 独有的设置和原有会话。修正了旧夹具将网址作为独立进程参数的问题。复跑命令为 `node browser/tests/check-client-hint-upgrade.mjs 0.8.2 0.8.5`。回环服务只接收并断开连接。升级场景运行的是包内应用入口，外层 EXE 按解包流程验证。

TypeScript 与 98 项非浏览器回归通过，1 项按平台跳过。两种 Windows x64 无签名候选均通过解包，主程序、实际入口、内核、界面资源和版型标记已核对。两包使用 SHA-256 完全相同的应用归档，包内含请求头过滤实现。

| 版型 | 工作树路径 | SHA-256 |
| --- | --- | --- |
| 便携 | `release/windows/checks/0.8.5/portable/ClaudeBrowser.exe` | `2b5ea944503f09b73b2132b09c3fb4b5317c11072f89484aab594873f866a830` |
| 安装 | `release/windows/checks/0.8.5/installer/ClaudeBrowser-Setup.exe` | `83082cd97fff5f42c48820dc1d9ba8904161d29af6c0e1fa703e951c1cd7a96e` |

**Service Worker 内核原型，已批准独立构建。** 保持同一个 Electron 主窗口和现有账号分区。拟先在独立的 Windows Electron 构建中，为每个持久账号分区增加浏览器级策略，并在执行上下文创建时应用到已注册的 Service Worker、它直接生成的文档和后续子上下文。首个可查看的结果继续用现有夹具，要求标准模式三个原生字段均可读，限制模式均不可读，双向保存、两次冷启动和已有注册复测都通过。保留 Worker 监听、正常响应及缓存功能。随后复验隔离资料升级、邮箱和标签，并说明如何跟进上游 Electron 安全更新、重建 Windows 双包及回退到官方 Electron。若分区策略无法在保留 Windows 兼容性和安全更新的条件下落地，保留现行候选和实证范围。正式安装及公开发布继续按各自授权。[Electron Windows 原生构建要求](https://www.electronjs.org/docs/latest/development/build-instructions-windows/)

#### 独立 Electron 原型进度

已固定 Electron 提交 `deaded07eebdfe9a3737884933b1acbe65971f64` 和 Chromium 提交 `46876a0c2df3492ed67a8846950ba6d37170b58c`。原型补丁从可信主进程的持久 `BrowserContext` 设置策略，在渲染进程启动时应用初值，并对同一上下文存活的渲染进程等待实时配置回执。Blink 的读取入口仍遵守站点 Permissions Policy。既有设置格式、共享邮箱分区和 HTTP 出口过滤沿用当前版本。源码、构建脚本和验收命令见 [内核原型](browser/platform/electron-privacy/README.md)。

原型补丁在固定上游源码副本上通过应用检查。官方 Electron 的三轮对照确认 Worker 首次读取、直接合成页面和 Cache Storage 文档均可见三项，且原生验收模式会拒绝使用官方二进制误报。严格模式覆盖无标签页唤醒旧 Worker、同一 Worker 实时切换、两次冷启动、直接响应与缓存页面。原生运行及应用候选包仍须依赖实际 Windows 构建结果。

2026-12-07 本机已具备 Visual Studio 2022 C++ Build Tools、Windows SDK 和可用 Python。官方 depot_tools 已获取，默认 vpython 的 CIPD 依赖下载停滞。复用现有 Python 后，`gclient sync` 仍在首个 `src/electron` 检出阶段超过五分钟无输出；独立 Git 浅检出的临时包为零字节，官方 Electron 固定版本源码归档经 135 秒传输约 3.2 MB 后以 curl 28 超时。实际内核编译尚未开始。下一步在能稳定同步 Chromium 源码及 CIPD 依赖的 Windows x64 环境恢复该 checkout，执行构建脚本及严格运行验收，再接入应用设置并检查升级和双包。当轮 TypeScript 和现有 98 项回归通过，1 项跳过；0.8.5 Windows 候选和本机 0.8.4 安装未因原型变化。

恢复后固定 Electron Git 提交已实际检出。用独立目录中的 `python3.exe` 入口和本机已有 Python 运行官方 DEPS 钩子，已越过 Electron 检出与 Python 选择阻塞，开始同步锁定 Chromium 和它的依赖。应用壳仅在首次创建账号会话时提供原生初值。设置按正常入口落盘后，仅给已创建的目标账号送新值并等待回执，写入失败不发送，回执失败断开该账号并允许重试。官方 Electron 仍走现有响应策略和 HTTP 过滤。实验双包独立输出到 `release/windows/native-checks`，验包核对提交的内核代码和运行资源，升级夹具用官方旧包播种并用实验内核复验候选。TypeScript、99 项非浏览器测试和三轮官方 Electron 对照通过，另有 1 项按平台跳过。正式内核原型编译、严格行为对照及实验双包仍待完成。原生进程回执经 Chromium 对外接口封装，Electron 的会话 API 无需直接包含 Chromium 私有 Mojo 类型。Electron 补丁已在实际固定提交上重新执行逐文件应用检查。另在已锁定 Chromium 源码副本上按官方顺序应用五个相关 Electron 补丁，再验证项目补丁全部通过；这项检查覆盖补丁堆叠兼容性。

本轮 Chromium 根仓库同步仍活跃，临时 Git pack 未收到有效数据。官方 Gitiles 分片已提供备用路线。原始 commit 重新计算得 `46876a0c2df3492ed67a8846950ba6d37170b58c`，根树为 `5be6806aa36c8bbe558a16a43e5d33090e99421d`。`build` 分片的 1,509 个文件及 326 个可执行文件模式重建为原树，Vulkan Loader 小分片将一个文件和一个 Gitlink 重建为原树。发现 `content` 大归档传输退出成功但 tar 检查截断后，恢复器增加了按子目录拆分和逐个 Git 对象回退，实际从缓存快速复验并继续验证新分片。两条路径在隔离目录运行。监控进程已经衔接原始同步或验明的备用 checkout，随后执行官方依赖钩子、Windows 编译、原生严格测试、双包检查与旧资料迁移。当前处于等待完整源码阶段，尚无原生候选 EXE。构建状态与日志入口保留在浏览器工作树的 `.prototype/ep`。

固定 Chromium 提交的目录树已通过官方浅 Git 获取，根树与独立计算的结果一致。本地对象包含 43,860 棵 Git 树，可离线逐项枚举 505,395 个文件及 Gitlink 条目，其中源码文件去重后有 470,607 个 blob。单批试验已取回并校验 24 个原先缺失的 blob。Gitiles 备用路径同时继续恢复，过大的归档仍出现截断或限流。续传器改为从已校验的官方 Git 目录树读取分片条目，并按对象类型和 Git 哈希复用已恢复的单元。Windows GN 下载及版本校验已完成，输出 `2578 (510ec7992c30)`。Electron 的 Yarn 预取改用独立的 Node 24、原 lockfile 和本地缓存，Windows Clang 仍在预取。构建队列继续等待完整源码，之后按顺序执行官方钩子、编译、原生合成回归、双包检查和旧资料迁移。

Windows Clang 的 25 个分段合并为 51,791,080 字节，SHA-256 与 Chromium DEPS 固定值 `a0264f61a74f891cc9f55299ae41df080a7091f579a41b5563b35c3dd1ff9b8e` 一致。离线缓存交接通过，解包后的 clang-cl 报告 `x86_64-pc-windows-msvc` 并产出了最小 C++ COFF 对象，这是编译工具验证。已验明完整 Electron Git 缓存可离线交接，缺失源码对象的 Chromium 缓存会被拒绝。源码快照已取得 84,719 / 470,607 个唯一文件对象，续传、分片与构建队列继续运行。Yarn 已下载 625 个依赖包，第一次原生依赖安装找不到 Python。已验证 Node 可从正式重试环境启动固定 Python，并复用了已下载的 Sentry CLI。Node 头文件和 x64 导入库均通过官方 SHA-256 检查。固定 Python 后，原命令 `yarn install --immutable` 成功退出，原生测试依赖完成构建。还需完整 Chromium checkout 和官方依赖同步，随后才能编译原型、运行严格合成验收、验双包及复查迁移。

命令会话重置后，原同步进程已退出。将遗留的 242,798,602 字节 Chromium 临时 pack 按完整对象边界封存，重新建立 Git 索引并逐个对照固定提交。共校验 134,222 个对象，其中 81,260 个源码 blob 之前不在 Git 缓存中。和 Gitiles 的缓存合并去重后，已获得 168,831 / 470,607 个固定文件对象。核对了 Chromium 官方 GitHub 镜像的提交和根树，镜像分批续传与分片恢复均已重新启动。Windows Rust libclang 已通过 DEPS 固定 SHA-256 检查。Node 24.22.3 官方源码包已校验，重建了 4,097 个固定 Git 树。源码包中有 33,360 个目录条目与固定 Git 对象匹配，剩余 13,033 个唯一 blob 仍在补齐。队列仍处于等待完整 Chromium 源码阶段。

Node 24.22.3 的 13,033 个缺失 blob 已通过独立镜像缓存补齐。固定提交 `e63cab040c09d43ceef8cb35508c40044614e906` 与原始带注解标签均完成离线核对。按构建队列的共享 Git 克隆方式复验，44,968 个可达对象齐全，可用作后续 `gclient` 的来源。Chromium 现已取得 201,096 / 470,607 个固定文件对象。官方 GitHub 镜像的 2,048 对象试验用时 18.7 秒，扩大分批后又验证了两批同等大小的对象。V8 按 Chromium Gitlink 开始拉取。Rust 工具链已有独立区间通过核对，整包仍须通过 DEPS 固定 SHA-256 校验。尚未进入 Windows 原生编译。

Windows 构建依赖清单已由官方工具从锁定 DEPS 生成，共 230 项。Windows Siso、Ninja 和 7-Zip 已从固定 CIPD 标签取得，V8 与 Skia 已完成固定提交的离线可达对象核对和检出。阶段快照已去重核对 Chromium 的 311,935 / 470,607 个文件对象及 Rust 的 275,775,488 / 416,611,108 个有效区间字节。全量 Rust SHA-256 和 Chromium 离线连通性仍待补齐。Perfetto 恢复后仍缺 9,972 个 Git 对象，Chromium 官方源补取遇到 TLS 提前关闭。已将缺失项缩小到 6 棵树及其待补文件，并继续分批恢复。当前构建状态为等待完整源码。队列随后执行原生编译、严格合成验收、Windows 双包和旧资料迁移。

Chromium 尾段补齐了最后 29 个源码 blob。固定提交的 470,607 个唯一文件对象和 514,468 个可达 Git 对象均已离线核对，完整对象库通过连通性检查。Windows Rust 工具链的 416,611,108 字节与固定 SHA-256 487387d6c7cfec69b06d613eb0f68331a3b56b1081f73bc673a1b26299865379 匹配。ANGLE、Dawn、Perfetto 均已离线检出固定提交。ICU、FFmpeg、WebRTC 与 PDFium 均已离线检出固定提交。隔离构建目录通过现有已验证的 Git 对象直接写入工作树，避免为浅检出重复打包。另六项已完成固定 Gitlink 检出。字体、媒体和图形第二批 14 项均完成固定提交和可达对象校验，构建队列会在实际目录检出。Windows CPython、TypeScript、WebView2 和 WTL 的固定 CIPD 包已在隔离目录用相同共享缓存断网复装成功。Chromium 与 Electron 已在隔离构建目录完成固定版本检出。官方依赖同步已复用本地校验过的 Node 版本提交与 Perfetto 导航夹具。发现 gclient 对 Node 版本文字触发全量历史获取后，使用与原始注解标签指向相同的固定提交继续同步。gsutil 子进程清除 PYTHONHOME 后曾无法导入 encodings。隔离 Python 现已接上已有标准库和扩展模块，使用无 PYTHONHOME 及 -I -S 的进程分别验证启动和所用模块。后续同步停在 Chromium 的基准素材和独立文档依赖。隔离构建目录使用 Chromium 官方 small 开发配置，另排除 Canvas、帧率与 XR 基准素材及 Chromium 文档站点。官方 gclient 已在同步前核对 Windows 清单，确认上述排除生效，Chromium、Electron、Node、V8、Skia、Dawn、ICU、FFmpeg、WebRTC 和 DevTools 来源与版本保持固定。原生编译目标与项目的合成验收夹具继续使用原有配置。

Breakpad 已通过官方镜像恢复到固定提交 868abe6f016cfeabfb7208681e89031ae667c336，离线连通性检查通过。原生队列复用已经验证的 Chromium 与 Electron 工作树，gclient 同步和 CIPD 安装已成功退出并进入官方构建钩子。实际构建目录中的 GN 2578、Clang 24、Chromium Rust、Windows 构建用 Node v24.12.0 与 Siso v1.6.3 均通过版本启动检查。Windows 原生二进制和运行验收仍待官方钩子及编译完成。

Windows SDK 10.0.28000.0 已通过隔离工具链预检。Electron 官方构建钩子全部退出成功。已分段下载微软的 SDK 公共包和 x86、x64 导入库，用 NuGet 下载端点提供的 SHA-512 校验三包，并验证 rc.exe、midl.exe 与从微软 SDK ISO 提取的 x64 调试 DLL 的签名。隔离 checkout 只为构建进程加载本机 MSVC 和独立 SDK。x86、x64 工具链均解析到同一固定 SDK，宿主 SDK 和注册表保持原状。已补齐官方 GN 需要的 Electron 标签引用文件，使用固定的 v45.4.1 标签生成编译图，GN 实际生成 36,345 个目标。后续以隔离目录内的 prototype-pipeline.json 和编译日志为准。待编译产生 Electron 二进制后，再执行原生严格合成验收、实验双包及旧资料迁移。 [微软 Windows SDK 下载](https://learn.microsoft.com/en-us/windows/apps/windows-sdk/downloads)

Ninja 已开始实际编译。针对 `atldef.h` 缺失，使用本机 Visual Studio 清单中的 ATL 14.44.35208 头文件和 x86、x64 库，核对 VSIX 的 SHA-256 后解到隔离目录，原失败的 `atl_throw.cc` 已产出对象文件。针对 Chromium 的 WebUI ESLint 构建误用外层 Node 类型的问题，按 Chromium 锁文件补回 `undici-types` 7.18.2 的 43 个声明文件，其原失败目标已单独通过依赖校验。当前编译限制为 4 个逻辑处理器，并设置低于正常的进程优先级，后续重试限制为 4 个 Ninja 作业。已有 GitHub Actions 负责 macOS 和 Android。标准 GitHub Windows runner 的磁盘规格为 14 GB，低于 Chromium 官方要求的 100 GB 可用空间。Windows 原生编译阶段继续使用已验证的隔离工具链。 [现有 Actions](https://github.com/ForceMind/Claude-Studio/actions/runs/45338625613) · [GitHub runner 规格](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) · [Chromium Windows 构建要求](https://github.com/chromium/chromium/blob/main/docs/windows_build_instructions.md)

Windows 重启中断了第一次全量编译。Ninja 的最后输出停在 11,687 个任务，系统关机事件和该次退出处于同一秒。重启后沿用同一个输出目录，单独复验此前失败的 network_anonymization_key Mojom 生成和 auth.mojom C++ 编译，两个目标均成功并产出文件。随后自动增量续编，实测进程限制为 4 个逻辑处理器且优先级低于正常。当前验收仍以续编生成的 Electron 二进制为准。

续编期间，Rust 过程宏构建的 Windows 临时路径达到 262 字符并失败。隔离 Chromium checkout 的 `build/action_helpers.py` 现在会在这一条件下缩短临时文件名，同时保留输出文件扩展名。原 Ninja 命令复验退出成功，生成 2,272,256 字节的 `forward_declare_proc_macros.dll` 和非空的编译参数 JSON。该调整属于本机隔离工具链准备，证据保存在 `rust-long-path-repro.stdout.log`，后续已用原输出目录继续编译。

Blink 联合类型生成器随后在 269 字符的目标路径失败。扫描生成的 Ninja 文件发现已声明的输出路径最长为 280 字符。已为原 checkout 和原输出目录添加同一工作树内的短路径入口，输出路径统一缩短 30 个字符。原 Blink 命令复验生成了头文件与 C++ 文件。GN 使用短路径成功生成 36,345 个目标，Ninja 继续用同一输出目录增量编译。

通过目录链接续编后，DevTools 的 esbuild 将源码导入路径解析为真实位置，原生成目录仍使用短路径，导致构建误报 CSS 文件缺失。已在隔离 DevTools checkout 中统一路径解析，原失败命令复验生成了 42,548 字节的 coverage.js。完整编译从短路径继续。隔离构建修补分别保存在 `local-chromium-windows-build.patch` 和 `local-devtools-build-path.patch`，两份文件均通过反向应用检查。

短路径续编时，TypeScript 编译器返回的真实路径与 GN 工作目录的短路径混用，Chromium 依赖校验误报了已存在的标准声明文件。隔离构建修补已统一路径比较。原 Autofill WebUI 构建命令复验生成了 JavaScript 和清单。正反对照确认已声明依赖被接受，未声明依赖继续被拒绝。修补已纳入本地 `local-chromium-windows-build.patch`，并沿用现有缓存继续四核编译。

Electron 构建自身的类型检查随后同时加载了本地生成和上层应用依赖中两份相同的 Electron 声明。隔离 Electron 的构建配置已将这组模块名指向该 checkout 生成的声明。原命令复验通过，编译器的文件列表确认只加载一份 Electron 声明，主进程和渲染进程两个原构建目标也成功生成 JS 包。修补已保存为 `local-electron-build-types.patch`，完整构建继续使用原缓存与四核限制。

Chromium 渲染器编译时，内联的虚函数方法体触发了 Chromium 风格检查。现在将该方法体定义在 `.cc`，保留原有的线程安全读取。原始 Clang 命令分别复验成功，生成 `render_frame_impl.obj`、`render_thread_impl.obj` 和 `renderer_blink_platform_impl.obj`。修复已纳入项目 Chromium 补丁，并从同一输出缓存继续四核编译。

2026-12-08，Windows 原生编译及链接完成。Electron 45.4.1、Chromium 156.0.8078.100。原生可执行文件 SHA-256 为 `F15D5D4767C1F59904CE67003A7797342F6854F9194751A4607A4F1D944A934A`，官方分发目标生成的 `dist.zip` 为 `0E60DEFE21DE37F275C2D097CD3532A0D7353F3F54A834ECBA16599629FD3F2C`，解出的内核与验收二进制一致。应用初始化原生会话时，CDP 仅传语言设置并保留内核实际提供的 Client Hints，修复了受限账号启动时因读取不到完整元数据而发生的配置失败。

严格原生合成回归通过三轮。同代理下 A 标准与 B 受限的 Worker、直接生成页面和缓存页面分别读到 3 项与 0 项。站点跨源委派下保持该差异，站点拒绝时两边均为 0 项。对已运行的 Worker 实时互换策略得到 A 3→0、B 0→3。完成两次冷启动后，原有 Worker 可在打开标签前唤醒，仍按 A 0 项、B 3 项读取。HTTP 对照使用相同合成请求显式携带三项头，应用过滤后标准账号保留三项，受限账号归零，共享邮箱保留三项。当前 Electron 的自然协商在夹具中两种模式都没发出这三项头。TypeScript 检查通过，`npm test` 99 项通过，1 项跳过。原始证据保存于 `.prototype/ep/prototype-native-results.jsonl` 和 `.prototype/ep/native-post-link.stdout.log`。

Windows 0.8.5 两个实验检查包均已通过解包验收，核对内嵌内核代码、运行资源、应用入口和图标。便携版位于 `release/windows/native-checks/0.8.5/portable/ClaudeBrowser.exe`，SHA-256 为 `A53CB57B23D99212762949B49A2B6041D73702B475A399AB5DDC9D77C48B7025`。安装版位于 `release/windows/native-checks/0.8.5/installer/ClaudeBrowser-Setup.exe`，SHA-256 为 `2A4738FD63CCE467D02A750B89169CFE2E038837C5F6C2958F02F8367BF9EC29`。0.8.2 用官方 Electron 写入两个账号和共享邮箱的合成登录标记。0.8.5 原生候选首次打开及再次启动通过，核对原有账号、登录标记、活动标签、邮箱关联和 B 的新设置。迁移夹具退出后清理独立临时资料。两个检查包未签名、未发布，未替换本机安装，真实站点和正式安装升级链未验收。

仓库现有平台 Actions 有 macOS、Android 作业。常规应用校验和基于预编译内核的打包可以安排为独立 Windows Actions 作业。全量 Windows 内核构建需要达到 Chromium 可用磁盘要求的独立 runner。本轮编译阶段已结束，未配置新的 GitHub 工作流或 runner。

### Windows GitHub Actions

使用 `claude-browser` 中的 [Windows 工作流](.github/workflows/windows-ci.yml)。源码、依赖和工作流变更触发 GitHub 托管 Windows x64 作业。常规运行使用锁定的官方 Electron。预编译模式从短时 GitHub Release 附件 URL 下载 ZIP，比较 ZIP 和内核的 SHA-256，再用指定内核运行严格原生合成测试及两种检查包。标准作业还包括 TypeScript、Node 测试和 0.8.2 合成资料迁移。旧版入口从已发布便携包提取并核验哈希，迁移使用临时资料与回环代理。

预编译模式用仓库变量 `WINDOWS_NATIVE_CI_INPUT` 提供 `archiveSha256` 与 `engineSha256`，用 Actions 密钥 `WINDOWS_NATIVE_DOWNLOAD_URL` 提供短时下载地址。分片传输时每行写一个地址，按 ZIP 原始字节顺序排列。runner 先逐片下载、还原 ZIP，再验整包哈希。两项要同时设置，缺失一项或哈希错误会在测试与打包前失败。仓库变量 `WINDOWS_CI_UPLOAD_EXES` 设为 `true` 后，验收成功的未签名 EXE 在 Actions 保留 3 天。检查包不会写入正式 Releases 或更新清单。首轮验收已用本批原生 ZIP 完成，临时 Release 草稿、ZIP 附件与下载设置已清理。常规 Windows 检查包上传保持启用，产物各保留 3 天。 产物名含 `official-electron` 或 `experimental-electron`，用于识别构建采用的内核。下载 ZIP 解压后，可用根目录的 `SHA256SUMS.txt` 核对安装版和便携版。

2026-12-08，首个云端运行中，原生安装交接夹具在 runner 默认临时目录设置下触发 `UNSAFE_PATH`。将测试临时目录明确放到 runner 用户目录下的固定磁盘后，沿用原生安全断言复验通过。成功运行的源码为 `6ae1d0f`，任务验证 Electron 45.4.1 ZIP 与 EXE 的原有 SHA-256，TypeScript 与 99 项 Node 测试通过，1 项跳过。三轮原生合成测试、0.8.2 旧资料迁移和重启检查均通过。云端直接打包已编好的内核。 [预编译内核运行](https://github.com/ForceMind/Claude-Studio/actions/runs/48219890530/job/148017067541)

| GitHub Actions 0.8.5 检查包 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `ClaudeBrowser.exe` | 140845045 | `4a157922fbaa0b40b22b562ee3ff3d8713ed9a2114a66c6d8b80fb0bc1d9edaa` |
| `ClaudeBrowser-Setup.exe` | 154417475 | `f349c11dc996f0adb762b67e9a15da74bcb799f55d66e04973896d119b5f7b30` |

两个 EXE 均通过解包验收。Actions 产物 `16245356586` 含两份未签名检查包，归档 SHA-256 为 `265af7979e3d4482755cada010855257285d65042204377fe6d8ca7a774bca1c`。 [下载 Actions 产物](https://github.com/ForceMind/Claude-Studio/actions/runs/48219890530/artifacts/16245356586)

清理临时原生输入后，使用同一代码提交重跑常规路径。日志确认下载项目锁定的官方 Electron 45.4.1。TypeScript、99 项 Node 测试、三轮合成浏览器回归及 0.8.2 资料迁移和重启检查均通过，1 项 Node 测试按平台跳过。官方内核组中的受限账号普通页面读到 0 项，Service Worker 自身、直接生成页面和缓存页面仍读到 3 项。独立原生内核覆盖这些 Worker 入口。 [官方内核运行](https://github.com/ForceMind/Claude-Studio/actions/runs/48219890530/job/148024665528)

| 常规 Windows 0.8.5 检查包 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `ClaudeBrowser.exe` | 110513900 | `d6db9eff0c64dc902a1c89d2c13db570db672309c447c625f9a20180762d77ad` |
| `ClaudeBrowser-Setup.exe` | 121474916 | `2ad778458e472d2b72258079646af3e71c42b175ecd3bc4a58f6e6362201e95e` |

两份常规未签名检查包均通过解包验收。Actions 产物 `16246297616` 保留 3 天，归档 SHA-256 为 `e09e68761f89906df34200730cccc8616d4a3ed3715b419faadaec4024cdbe46`。 [下载常规双包](https://github.com/ForceMind/Claude-Studio/actions/runs/48219890530/artifacts/16246297616)

产物命名与校验清单在官方、实验两种模式的合成夹具中验证通过。2026-12-08 的云端运行验证了官方内核产物 `windows-x64-checks-official-electron-0.8.5-1`。从 GitHub 实际上传的 ZIP 核对两个 EXE 的相对路径、大小和 `SHA256SUMS.txt`，清单内两项 SHA-256 与验包日志一致。实验内核的新产物命名本轮用合成夹具验证，原生内核的完整实际验收见前述记录。 [Actions 日志](https://github.com/ForceMind/Claude-Studio/actions/runs/48223377707/job/148028904522) · [下载检查包](https://github.com/ForceMind/Claude-Studio/actions/runs/48223377707/artifacts/16247610107)

2026-12-08，实验内核的新版 Windows Actions 双包验收通过。单次上传中断后，将已编译的 Electron 45.4.1 ZIP 按原字节顺序分成八片。GitHub 逐片核对大小与 SHA-256。Windows runner 重组后匹配原 ZIP 及内核 EXE 的原有 SHA-256，再运行 TypeScript、99 项通过及 1 项跳过的 Node 测试、三轮严格原生合成回归和 0.8.2 资料迁移与重启检查。本机仅处理、校验和上传现有 ZIP。 [实验内核运行](https://github.com/ForceMind/Claude-Studio/actions/runs/48235550255/job/148069609901)

| 实验 Windows 0.8.5 检查包的归档路径 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `portable/ClaudeBrowser.exe` | 140845046 | `9ebd83f052a2195fbd3e104b3c867b8dc25085d24918b3a3b5b1acef5f90726c` |
| `installer/ClaudeBrowser-Setup.exe` | 154417477 | `77a16820896152c5495807376c2d29171cdca2161261e16a9739e6ed7b4066e3` |

实际下载 ZIP `windows-x64-checks-experimental-electron-0.8.5-1` 包含以上两个 EXE 和根目录 `SHA256SUMS.txt`。归档目录的路径和大小与验包结果一致，清单两项哈希逐项匹配 runner 检查结果。产物 ID `16252560073`，ZIP SHA-256 为 `dd39ab66d978c212bdc510cc6bbb1b160419ab0efeb8fef92a894e2b387aa6f4`，保留 3 天。临时草稿、下载输入和本机分片均已清理。 [下载实验双包](https://github.com/ForceMind/Claude-Studio/actions/runs/48235550255/artifacts/16252560073)

### Windows 0.8.6 发布

0.8.6 汇总 Windows 启动、切换、页面状态与打包链路的优化。源码版本与锁文件同步提升，使用仓库固定的官方 Electron 构建 Windows x64 安装检查包和便携检查包。逐项验收数据见下方性能记录。已通过 CI 验收的官方内核双包用于 GitHub Releases 手动下载，两个 EXE 均未签名。公开下载版本见 [README](README.md)。

源码版本提交 `7f53241` 已通过 Windows CI。TypeScript 通过，107 项 Node 测试通过、1 项跳过、0 项失败。合成账号、回环页面及菜单回归通过。0.8.2 合成资料播种、0.8.6 迁移和重启均通过。安装版和便携版分别解包核对了 0.8.6 版本、官方 Electron 45.4.1、应用入口、资源及各自版本标记。[Windows CI 日志](https://github.com/ForceMind/Claude-Studio/actions/runs/48459697487/job/148856654161) · [无签名双包与 SHA-256 清单](https://github.com/ForceMind/Claude-Studio/actions/runs/48459697487/artifacts/16360438437)

| 0.8.6 Windows x64 检查包 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `portable/ClaudeBrowser.exe` | 112584827 | `f643d9128ef0ddaa22b995c2b62ba2603af2155ec624faf0e82a262a4795ab54` |
| `installer/ClaudeBrowser-Setup.exe` | 121954772 | `b81bbe51a592fefc829aa7796c50e04e11b9e0820decdec61e3cadb1b422de68` |

Windows x64 安装版、便携版和 `SHA256SUMS.txt` 已发布到 GitHub Releases，标签 `v0.8.6` 指向实际构建提交 `7f53241`。GitHub 记录的两个 EXE 摘要与上表相同。公网回读了校验清单，两个直接下载链接均返回正确的 Windows PE 文件头。默认分支仓库首页 README 的下载入口由 `0b868f2` 更新，浏览器分支 README 与官网源文件由 `ce94e98` 更新。[发布页](https://github.com/ForceMind/Claude-Studio/releases/tag/v0.8.6) · [校验清单](https://github.com/ForceMind/Claude-Studio/releases/download/v0.8.6/SHA256SUMS.txt)

Cloudflare Pages 和 GitHub Pages 均部署了 `ce94e98` 的 `docs/`。Cloudflare 生产部署 ID 为 `6c63c2f5-85a5-416e-9a7d-90f295c0fe35`。两个生产站点及 Cloudflare 自定义域名的首页 HTML 均与提交快照逐字节一致，顶部和下载区的安装版、便携版按钮均指向 `v0.8.6`。验收采用 HTTPS 回读。[官网](https://claude-studio.xincreates.com/) · [Cloudflare Pages](https://claude-studio-1pm.pages.dev/) · [GitHub Pages 镜像](https://forcemind.github.io/Claude-Studio/) · [GitHub Pages 部署记录](https://github.com/ForceMind/Claude-Studio/actions/runs/48467786690)

### Windows 性能与 CI 链路首轮优化

2026-12-08（提交 `59750c7`），在保持原有跨进程契约、资料格式与正式发布包压缩策略不变的前提下，落地两项可复现、可独立评审的优化：

1. **同端口代理健康探测共享（`browser/relay.mjs`）**：原实现为每个账号和共享邮箱空间各自启动每秒 1 次的 TCP `net.connect` 探测，N 个活跃空间空闲时按 O(N) 放大本地连接与唤醒。现按 `(port, interval)` 复用单个上游探测器并引用计数清理，保留掉线断流与恢复广播语义。本机 5 空间空闲 3.2 秒实测：上游探测连接由 **15 次降至 3 次（-80%）**；新增共享探活与掉线广播单元测试（`npm test` 现为 100 通过、1 跳过）。
2. **Windows CI 检查包构建、缓存与并行验包（`browser/build.mjs`、`browser/verify-package.mjs`、`browser/platform/windows-ci-input.ps1`、`.github/workflows/windows-ci.yml`）**：
   - `build.mjs` 新增 `--all` 仅编译一次 `dist-app/` 依次打验便携与安装检查包；仅在 `--check-only` 无签名检查包且未显式覆盖时使用 7-Zip `-mx=5`（正式签名包保持默认 `-mx=9`）。
   - `verify-package.mjs` 将内外 PE `.text` 哈希及 9 项运行时资源校验改为 `Promise.all` 并行执行，所有断言保持不变。
   - CI 缓存 `.electron-builder-cache` 与校验过 SHA-256 的 0.8.2 迁移种子 `app.asar`。

在相同 GitHub 托管 `windows-2025` runner 与官方 Electron 45.4.1 下，实测对照（基线 [48223377707](https://github.com/ForceMind/Claude-Studio/actions/runs/48223377707/job/148028904522) → 冷缓存 [48239342908](https://github.com/ForceMind/Claude-Studio/actions/runs/48239342908/job/148082259801) → 热缓存 [48284472726](https://github.com/ForceMind/Claude-Studio/actions/runs/48284472726/job/148235331093)）：

| 指标 | 优化前 | 优化后（冷缓存） | 优化后（热缓存） | 累计变化 |
| --- | ---: | ---: | ---: | ---: |
| 双包构建与验包（`Build and verify`） | 188.0s | 104.0s | 96.0s | -92.0s（-48.9%） |
| 0.8.2 迁移与重启验证 | 13.0s | 10.0s | 2.0s | -11.0s（-84.6%） |
| CI 作业总耗时 | 282.0s | 174.0s | 157.0s | -125.0s（-44.3%） |
| 检查包体积（便携 / 安装） | 110.5 MB / 121.5 MB | 112.6 MB / 121.9 MB | 112.6 MB / 121.9 MB | +1.87% / +0.38% |

**第二轮应用运行优化（提交 `662a24c`）**：
1. **冷启动预挂载首标签（`browser/shell/main.ts`）**：`createWindow()` 发起 `win.loadFile(html)` 后，若已配置代理端口立即调用 `void mount(account, selected())`，使首标签的本地 relay 连接、Chromium 渲染进程启动、`profile-empty.html` 引导与 CDP 初始化与主窗口启动并行，但不提前发起外部 `loadURL()`。本机真实启动 `dist-app/main.cjs` 测得“进程启动 → 首标签首个 HTTP 请求到达回环代理”耗时从优化前 `[377.5, 412.0, 465.3] ms`（中位数 **412.0 ms**）降至优化后 `[266.5, 268.7, 270.2, 270.3, 289.6] ms`（中位数 **270.2 ms，-141.8 ms / -34.4%**）。
2. **主窗口视图布局去重（`browser/shell/main.ts`）**：在 `LiveTab` 缓存上次应用的 `visible` 与 `bounds`，`layout()` 仅在可见性或矩形实际变化时调用 `setVisible()` / `setBounds()`，消除高频标题与加载事件下的冗余跨进程视图调用；新增单元测试覆盖（`npm test` 现为 101 通过、1 跳过）。
3. **实测无收益未改项**：`network.ts:applyEnvironment()` 中 `Emulation.setUserAgentOverride`（0.5 ms）与 `Emulation.setTimezoneOverride`（0.1 ms）在真实 Electron 45.4.1 上串行总计仅 0.6 ms（并行 2.2 ms），无收益故保留原串行实现。

TypeScript、101 项通过 / 1 项跳过的 Node 测试、官方内核三轮合成隐私回归、双包解包校验及 0.8.2 资料迁移与重启检查均在本机及 CI（[48284472726](https://github.com/ForceMind/Claude-Studio/actions/runs/48284472726/job/148235331093)）通过。本轮未触及原生内核 C++ 补丁与正式发布签名链路。

**剩余瓶颈（待后续排期）**：
- **已实测**：`state.ts:saveState` 每次导航/切标签在主线程同步 `writeFileSync(..., { flush: true })`（本机 NVMe p50 2.71 ms / max 4.68 ms，机械盘或高 I/O 下更明显）；主窗口 `win.ready-to-show` 占冷启动大头（属 Chromium 首个渲染/GPU 进程冷启动开销）。
- **源码定位 / 待实测**：`publish()` 在高频加载事件中未做微任务合并；`switchAccount()` 每次同步重建原生 `Menu`；安装版与便携版现已共用一份 `win-unpacked`，两种 EXE 各自完整解压并验证 `app-64.7z`，便携验包已与安装包构建重叠。

#### 同文档导航状态保存

Windows 合成生产主入口在同一主框架连续切换 40 个不同路径。基线 `2598cfa` 的三轮事件处理累计为 112.61、139.13、83.53 ms，每轮原子替换恢复文件 40 次。改动后三轮为 0.62、0.60、0.65 ms，每轮写盘 1 次。事件处理耗时不含随后写盘及网页加载。本机使用模拟 WebContents 和真实文件系统。

从首个同文档路径变化起安排 100 ms 后保存，后续变化共用一次写入。新建或选择标签、正常关窗和更新退出准备会提前同步刷盘。恢复文件继续使用既有格式、URL 脱敏和原子替换。进程被强杀或断电时，尚未刷盘的同文档路径会恢复到上一次成功保存的位置。普通跨文档导航与用户命令保留同步保存成本。合成用例见 [production-shell.test.mjs](browser/tests/production-shell.test.mjs)。

源码提交 `b91acad` 在官方 Electron 45.4.1 的 [Windows Actions](https://github.com/ForceMind/Claude-Studio/actions/runs/48287597844/job/148246325301) 验收通过。TypeScript 通过，Node 测试 103 通过、1 跳过、0 失败。runner 的 40 次同文档事件累计 0.57 ms，合并为 1 次写盘。合成账号隐私、0.8.2 迁移重启、安装版与便携版解包检查均通过。[0.8.5 检查包](https://github.com/ForceMind/Claude-Studio/actions/runs/48287597844/artifacts/16275497097) 按既有策略保留 3 天。后续可单独测量普通切标签时的同步写盘和加载事件的状态推送成本。

#### 切换标签的保存开销

已核对三个文件与远端 `ff04198` 一致，快进浏览器分支引用和索引后工作树干净。本轮分别测量交替切换、重复选择以及命令完成后的恢复结果。

本轮使用 Windows 合成主进程、两个已挂载标签和真实临时文件。每组 40 条 IPC 命令，每条返回后立即从磁盘恢复并核对选中标签。下表时间是三轮各自 P50 的中位数，发布点为主进程向界面发送目标标签状态，未测屏幕绘制。

| 操作 | 每 40 次原子写盘（前 → 后） | 请求到界面状态发布（前 → 后） | 请求到命令完成（前 → 后） |
| --- | ---: | ---: | ---: |
| 两个标签交替选择 | 40 → 40 | 1.697 → 0.022 ms | 1.708 → 1.882 ms |
| 重复选择已保存的当前标签 | 40 → 0 | 1.625 → 0.017 ms | 1.633 → 0.020 ms |

切换时先更新视图，再异步写入并刷新临时文件，提交前在主线程核对写入次序并原子替换。IPC 成功返回时可立即恢复该选择。重复选择遇到待保存导航、初次保存或上次写入失败时仍会保存。切换期间如发生原生导航、正常关窗或更新退出，关键保存仍采用同步写入。文件编码、原子替换和命令队列仍占用时间。合成回归另外覆盖旧写不能覆盖关窗状态、写入失败后重选重试及其他账号的恢复数据。

源码 `6816540` 的 [Windows CI 第 2 次作业](https://github.com/ForceMind/Claude-Studio/actions/runs/48292848865/job/148265715164) 通过 TypeScript、106 项 Node 测试（另 1 项跳过）、官方内核合成账号测试、安装版与便携版验包和 0.8.2 迁移重启。[第 1 次作业](https://github.com/ForceMind/Claude-Studio/actions/runs/48292848865/job/148264534547) 在清理合成验签 EXE 时遇到 EPERM，同一提交在新 runner 上成功。成功作业中，真实切换的状态发布与命令完成 P50 分别为 0.031 和 15.190 ms，重复选择为 0.016 和 0.021 ms。云端磁盘与本机分别计量。[0.8.5 双包检查产物](https://github.com/ForceMind/Claude-Studio/actions/runs/48292848865/artifacts/16277433285) 按现有策略保留 3 天。

#### 页面加载的界面状态推送

在两次 GitHub 托管 Windows x64 作业中，用官方 Electron 45.4.1、临时资料和只返回合成 HTML 的回环代理，各预热一次，再在同一已挂载标签依次加载 9 个地址，保持环境卡关闭。主进程统计 `shell:state` 的发送次数，真实壳界面通过 preload 订阅计数，逐次核对收发一致。首个样本在两个版本中均观察到加载开始、主文档导航、标题更新和加载结束四个 Chromium 事件。以下时间为每次作业内 9 次加载的中位数。[基线 bc54927](https://github.com/ForceMind/Claude-Studio/actions/runs/48297749273/job/148281543494) · [优化 3737825](https://github.com/ForceMind/Claude-Studio/actions/runs/48298792227/job/148285228535)

| 每次加载 | 优化前 | 优化后 |
| --- | ---: | ---: |
| 界面实际收到的状态消息 | 6 条（9 次共 54 条） | 3 条（9 次共 27 条） |
| 加载范围内相邻、内容完全相同的快照 | 0 条 | 0 条 |
| 主进程累计执行 `webContents.send` | 0.3294 ms | 0.1608 ms |
| 从界面发起导航到收到目标地址、标题和完成状态 | 18.6 ms | 18.5 ms |

基线会在新导航开始前发送旧页面，Chromium 的加载开始事件还可能读回尚未提交的旧地址。现在已挂载标签直接发布目标地址和加载状态，普通页面字段相同时省去一次推送。标题、前进后退状态、加载完成及错误仍可立即发布。环境卡打开时继续处理原生页面就绪变化。IPC 发送次数减半，发送耗时约降 51%。两个作业用了不同的 runner 实例，端到端 0.1 ms 的差值不足以判断加载变快。未测真实站点、屏幕绘制或冷启动。

Windows CI 已通过 TypeScript、107 项 Node 测试（另 1 项跳过）、合成账号回归、安装版与便携版验包、0.8.2 迁移重启。首次基线尝试因测试结束时临时验签 EXE 仍被占用而中断，测试目录清理加入有限重试后，基线和优化作业均通过。[回环测量脚本](browser/tests/check-page-publish.cjs) · [Windows 双包检查产物](https://github.com/ForceMind/Claude-Studio/actions/runs/48298792227/artifacts/16281222619)

#### 切换账号的 Windows 原生菜单开销

在 GitHub 托管 Windows x64 runner 上使用官方 Electron 45.4.1，分别预热 A、B 的回环测试页面，再通过真实壳界面的 IPC 命令交替切换 40 次。每次完成后读取已安装的原生应用菜单，检查只有目标账号被选中。累计计时覆盖整份应用菜单的 `Menu.buildFromTemplate` 和 `Menu.setApplicationMenu`，切号耗时从界面发出命令量到命令返回。[基线 8e6aacc](https://github.com/ForceMind/Claude-Studio/actions/runs/48318998212/job/148356052930) · [优化 437c7c1](https://github.com/ForceMind/Claude-Studio/actions/runs/48320155301/job/148360149715)

| 指标 | 优化前 | 优化后 |
| --- | ---: | ---: |
| 整份应用菜单重建次数 | 40 | 0 |
| 应用菜单重新安装次数 | 40 | 0 |
| 重建累计耗时 | 12.6206 ms | 0 ms |
| 重新安装累计耗时 | 1.0449 ms | 0 ms |
| 单次切号命令中位耗时 | 3.75 ms | 2.00 ms |

普通切号直接按账号 ID 更新已安装菜单的单选勾选。账号配置变化或更新状态变化时仍会重建菜单。40 次切换共省去 13.6655 ms 的重建和安装调用，平均每次 0.342 ms。端到端中位数来自两台 runner 实例，差值还包含 IPC、视图切换及运行环境波动，未测屏幕绘制。

Windows CI 通过类型检查、107 项 Node 测试（另 1 项跳过）、账号合成回归、安装版与便携版验包以及 0.8.2 迁移重启。真实菜单测试覆盖每次切号的勾选、菜单项点击、取消放弃草稿、重排和改名后的快捷键绑定。主进程用例另核对新增及移除后的菜单条目。[菜单实测脚本](browser/tests/check-account-menu.cjs) · [Windows 双包检查产物](https://github.com/ForceMind/Claude-Studio/actions/runs/48320155301/artifacts/16293853163)

#### Windows 双包共用 win-unpacked

在 GitHub 托管 Windows x64 runner 上，用官方 Electron 45.4.1、electron-builder 26.18.0 和检查包默认压缩级别 5 测量同一个双包步骤。两次作业各在一台 runner 上执行，整步使用 GitHub Actions 的起止时间，分段使用 electron-builder 与验包日志时间戳。[基线 437c7c1](https://github.com/ForceMind/Claude-Studio/actions/runs/48320155301/job/148360149715) · [复用 0c011dc](https://github.com/ForceMind/Claude-Studio/actions/runs/48321709036/job/148365696681)

| 双包步骤指标 | 优化前 | 优化后 |
| --- | ---: | ---: |
| `win-unpacked` 生成次数 | 2 | 1 |
| 便携包从生成应用目录到验包完成 | 65.69 秒 | 67.37 秒 |
| 便携包验完到开始生成安装 EXE | 1.61 秒 | 0.25 秒 |
| 安装包从便携验完到安装验完 | 42.07 秒 | 42.10 秒 |
| 双包构建、验包和 SHA-256 清单生成整步 | 110 秒 | 111 秒 |

原安装版从开始生成第二份目录到开始生成安装 EXE 耗时 1.36 秒。现在 `--package --all --check-only` 在便携 EXE 验证通过后，临时向其 `win-unpacked/resources` 写入安装标记，NSIS 使用该目录生成安装 EXE，随后清理标记。CI 只生成一份应用目录，安装包准备时间减少约 1.36 秒，两次作业的总耗时没有显示加速。安装版和便携版继续各自压缩并完整解包校验。该路径适用于无签名双包检查，签名和单包构建沿用各自入口。

Windows CI 通过 TypeScript、107 项 Node 测试（另 1 项跳过）、实际页面与菜单回归、两份 EXE 独立解包验核以及 0.8.2 资料迁移和重启。两个 EXE 都核对了内嵌内核、图标、应用入口与资源，以及各自的版本标记。以下哈希取自实测验包日志，对应检查产物内的 `SHA256SUMS.txt`。[Windows 双包检查产物](https://github.com/ForceMind/Claude-Studio/actions/runs/48321709036/artifacts/16292984197)

| 产物 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `portable/ClaudeBrowser.exe` | 112587217 | `32339a36b070d60f74a030bae4aeda01a49f1a0af9644f7b377a690ed6c54d1a` |
| `installer/ClaudeBrowser-Setup.exe` | 121954877 | `8645429507c0597490bbb4789a7ac5f29d9302acfa4da34ef84b4fd40033d173` |

#### Windows 双包独立解包校验

基线用官方 Electron 45.4.1 构建 0.8.5 两份检查 EXE。在同一 Windows x64 runner 上，从两个 EXE 各自提取 `app-64.7z`，对同一对归档测三轮并取双包墙钟时间中位数。便携版用固实归档，安装版用非固实归档。[基线 CI 与逐轮计时](https://github.com/ForceMind/Claude-Studio/actions/runs/48354942954/job/148485445454) · [对照脚本](browser/tests/compare-package-extraction.mjs)

| 双包解包对照 | 三轮中位数 |
| --- | ---: |
| 串行完整解压 | 10.18 秒 |
| 仅提取需要的成员 | 9.17 秒 |
| 全归档完整性检查后提取需要的成员 | 19.11 秒 |
| 两份归档并行完整解压 | 5.41 秒 |

只提取指定成员省约 1 秒，但其余成员缺少完整性检查。保留完整性检查再提取需要的成员会增加一次数据遍历。实际优化保留两次独立完整解压：便携 EXE 定稿后，7-Zip 在自己的临时目录验包，同时 NSIS 从 `win-unpacked` 生成安装 EXE。安装 EXE 定稿后使用另一份临时目录验包。双包步骤等待两个结果和清理完成，有失败即停止产物上传。

| 实际 Windows CI 流水线 | 串行 `c08df81` | 重叠 `facfc33` |
| --- | ---: | ---: |
| 便携版独立完整解压 | 5.00 秒 | 6.54 秒 |
| 安装版独立完整解压 | 5.23 秒 | 4.86 秒 |
| 双包构建、验包及生成 SHA-256 清单 | 112 秒 | 93 秒 |

优化作业中，安装 EXE 开始构建后约 7.61 秒，便携包才验完。两次作业运行在不同 runner，双包整步的 19 秒差距还包含压缩等阶段的波动。单次归档解压耗时未下降，收益来自流水线重叠。[优化后 CI 和验包日志](https://github.com/ForceMind/Claude-Studio/actions/runs/48356271438/job/148490243002)

两个最终 EXE 各自通过外层 PE、归档完整性、内嵌内核、ASAR 应用入口、渲染资源、版本标记与文件哈希验证。Windows CI 通过类型检查、107 项 Node 测试（另 1 项跳过）、回环页面与菜单测试和 0.8.2 资料迁移重启。[双包与 SHA-256 清单](https://github.com/ForceMind/Claude-Studio/actions/runs/48356271438/artifacts/16311735845)

### 必须通过的验收

| 场景 | 通过条件 |
| --- | --- |
| 同窗切换 | 同一个主窗口依次切 A → B → A。两个空间各有自己的标签和配置。即使 B 的标签正在前台，后台 A 页面的行为仍符合 A 的设置。 |
| 同代理下的实际差异 | A、B 使用相同代理、语言、时区和内核版本，在一个已支持的指纹隐私控制项上选择不同值。由同一合成页观察到预期差异。仅有不同的配置 ID、代理出口、Cookie 或环境卡文字不能通过此项。 |
| 单独修改与重启 | 修改 A 的一项，核对 B 的保存值和实际行为。完全退出全部应用进程后重新启动，恢复两个账号的标签，分别核对配置绑定、保存值与合成页行为。再次重启得到同样结果。 |
| 标签、子窗口与共享邮箱 | A、B 的新标签、后台页和子窗口分别使用所属空间配置。同一邮箱在两边仍共享邮箱登录。邮件链接分别试默认 A、改选 B 和取消，检查目标首次加载归属、配置及账号登录隔离。 |
| 旧资料升级 | 以 0.8.2 合成资料升级，核对原账号、登录标记、标签和邮箱关联；账号改名或排序后仍读回原配置。模拟保存失败再重启，仍读回上一次成功保存的值。 |

验收证据记录应用及内核版本、配置项、预期值、实测行为和重启前后结果。真实站点的“无法验证你的浏览器”原因仍待单独诊断。

## 浏览器原型分支

本节适用于 `claude-browser`。本机使用固定更新目录的 `ClaudeBrowser.exe`，工作树根目录也保留构建副本。启动和构建步骤见 [README](README.md)。原桌面客户端的 S1–S8 历史交接在下文。

| 范围 | 0.2.0 成果 | 验证范围 |
| --- | --- | --- |
| Windows 基础壳 | Electron 主窗口、React 标签和地址栏、窗口菜单、Claude 和邮箱入口。默认进入账户 A，账户 B 在同一窗口切换。 | TypeScript、渲染资源构建及便携包解包检查。 |
| 账户会话 | A、B 各用持久 Chromium 分区。标签、新建和恢复归属当前账户，认证弹窗继承发起账户的分区与 opener。现有设置和 Edge 旧资料按原路径保留。 | 合成数据覆盖设置、恢复和导航规则。实际弹窗及 Cookie 归属待验证。 |
| 语言、时区和代理 | 每账户初始化请求语言、页面语言及渲染器时区，通过各自的数字回环入口连接同一个指定上游。 | 临时 TCP 端口验证 HTTP、CONNECT、活动流、停听、恢复和宿主回环。DNS 代发、WebRTC、实际站点及宿主联网待实测。 |

2026-11-22。按用户确认的范围完成代码和非浏览器检查。未启动便携包、Edge 或浏览器，未访问 Claude 或邮箱。六项非浏览器测试使用独立临时设置目录、合成目标和临时回环端口，测试后关闭监听器并移除测试资料。原生 IPv6 暂缓。

便携包使用 Electron 45.4.1 和 electron-builder 26.18.0。解包核对 x64 内核代码段、主入口、preload、React 资源及打包源码中的弹窗分区配置。根目录 EXE 与验收包的 SHA-256 均为 a9d9a527c329a5e8ccb538901df9d9a4fa51682856bccffd32deab888bec2aee。

0.2.1 图标更新。统一了 Windows 启动器、任务栏、主窗口、登录弹窗、Claude 入口和工具栏图标。便携 EXE 与内嵌 Electron EXE 的默认图标资源各含 10 个尺寸，均逐帧与源 ICO 核对。窗口 PNG 已随 ASAR 打包。TypeScript 与六项非浏览器测试通过，浏览器未验证。根目录 EXE 与验收包的 SHA-256 均为 1b88194331fb2e69d59f1394f047f6cb73612d6a54a903223857cd74d89cc007。

0.2.2 将应用图标换为带 C 形开口的陶土橙放射星芒。便携启动器和内嵌 Electron EXE 的 10 种图标尺寸均已逐帧核对，窗口 PNG 已随 ASAR 打包。浏览器未验证。根目录 EXE 与验收包的 SHA-256 均为 a9171b0bc4da570646bbee600dfbe2bc3d44f4ca0349298a31140e63d3d7b852。

0.2.3 参照 ChatGPT Studio 的图标比例、圆角和留白，重绘居中白色 Claude 星芒与陶土色渐变底。查看了 16、24、48 和 96 像素图标。解包核对便携和内嵌 EXE 的 10 种图标尺寸及窗口 PNG。浏览器未验证。根目录 EXE 与验收包的 SHA-256 均为 83ea50bc443e44f67b7524ad64e29687329849b6e1fec719b9e04d8e3e490079。

0.2.4 更换为墨蓝渐变底和象牙白星芒。查看了 16、24 和 48 像素图标，解包核对便携与内嵌 EXE 的 10 种图标尺寸及窗口 PNG。浏览器未验证。根目录 EXE 与验收包的 SHA-256 均为 5277814043502f67a6cabcc8439bf63abaf1b8de75be423b87cea6eee82affff。

0.3.0 在右侧加入 A/B 账户环境卡。按账户显示代理状态、点按后经本账户代理查询的出口 IP、网页语言和时区。TypeScript、10 项非浏览器测试和 Windows x64 解包检查通过，覆盖代理路径、账户归属、取消及陈旧结果。合成测试关闭了临时转发监听，未查询真实出口。浏览器未验证。根目录 EXE 与验收包的 SHA-256 均为 e82a5e0d54b5b4cfd7bc0447d18ac7c1ea313605c11c6c65220a2365a327c221。

0.3.1 采用已确认的米白底橙色星芒图标。PNG 与预览完全一致，已解包核对内外两层 EXE 的 10 种 ICO 尺寸和窗口资源。根目录 EXE 与验收包的 SHA-256 均为 a4041a30fad2c5440ec7ffe5f2010b89721595745f4f0533ea3af8969f5ccc66。

项目网站部署到 [GitHub Pages](https://forcemind.github.io/Claude-Studio/)，发布源为 ForceMind/Claude-Studio 的 claude-browser 分支 /docs，部署提交 144124127f751f987738772e71d3e0421513bb09。Node 合成测试核对 A/B 演示状态，HTTPS 回读首页、样式、脚本和图标与源码一致。浏览器未验证。

Windows x64 便携版 0.3.1 已发布到 [GitHub Releases](https://github.com/ForceMind/Claude-Studio/releases/tag/v0.3.1)。ClaudeBrowser.exe 附件为 110491626 字节，GitHub 返回的 SHA-256 与上文一致。官网下载按钮随提交 ca794c5c7aeff250a5d6b5c8ee395f5fc90f388d 上线。HTTPS 回读首页及附件名、大小和 HTTP 200 通过。浏览器未验证。

官网已部署到 [Cloudflare Pages](https://claude-studio-1pm.pages.dev/)，项目 claude-studio 采用 Direct Upload，生产分支 claude-browser，发布提交 ca794c5c7aeff250a5d6b5c8ee395f5fc90f388d。生产部署 ed348167-f800-4315-b131-cf08f76855db 已回读，HTTPS 返回首页、样式、脚本与图标和提交一致，Windows 按钮指向 GitHub Release 0.3.1。浏览器未验证。

0.3.2 本机便携版加入网页语言、IANA 时区与邮箱下拉，支持自定义和旧偏好，中文相关项置底并显示不推荐，未配置邮箱时默认 Gmail。自动识别仅读取 Windows 已开启的单一本机 HTTP 代理，结果填入表单，保存后生效。类型检查、13 项非浏览器测试、本机注册表只读查询和 Windows x64 解包通过。浏览器未验证。根目录 EXE SHA-256 为 90d7837f939d685d0b4440033cbfd93d2125cdbe88b22452ff4973d44acc3932。

0.4.0 初始和新建账号默认使用英语（美国）。时区下拉显示主要城市的中文名、当前 UTC 偏移和 IANA 标识。环境卡与窗口菜单支持新增命名账号、保存后切换，各账号沿用独立持久会话，升级保留原 A、B 配置和标签。类型检查、17 项非浏览器测试、Windows x64 解包及本机更新副本校验通过。浏览器未验证。EXE SHA-256 为 512b42520c698c8d35a89fc0362dc4766febe11a2060e0dded945a2ccd2b0b2d。

0.4.1 通用弹窗修复。已定位 0.4.0 的弹窗首个请求等待网页环境初始化，部分调试命令则可能等待导航。方案已审查。主进程已保留 Chromium 原生弹窗及发起账号的会话与代理，解除弹窗首请求对调试命令的等待，并区分脱敏失败阶段。类型检查和 20 项非浏览器测试已通过，覆盖弹窗首导航、代理和账号归属、错误阶段，以及普通标签仍等待其引导。Windows x64 解包检查及本机副本校验通过，浏览器未验证。首个网页脚本的语言、时区读数及真实登录仍需实测。EXE SHA-256 为 d585115083841f8e1cccbc361fe64529544466eb6275c3c8d67013dd70803bae。

0.4.2 网页链接打开方式。先按 Chromium 提供的打开方式区分相邻标签和独立窗口，接管同一个网页实例并保持首次导航与授权回调，再用合成回归测试和 Windows 包检查验收，最后更新本机固定目录。方案已审查。主进程已接管 Chromium 原始导航，类型检查通过。22 项非浏览器测试已通过，覆盖相邻顺序、固定标签、前后台分流和代理归属。Windows x64 解包和本机副本校验已通过。原启动器运行时 Windows 拒绝覆盖，先在本机固定目录交付独立的 0.4.2 EXE，退出后已更新固定文件名并复核版本与 SHA-256。浏览器未验证。EXE SHA-256 为 f9960c8c8467ed4d004bc347bb3ba363c623886ecd0533f7215ef271f162f4fa。

## Windows 主版本交接

批准范围为 Windows 桌面基础功能、便携包与自动更新。已核对交接 ZIP 的 SHA-256 CFE0D187A653B9BA55F69263F442DA19644BCDFD190ADF9DA86DDD9640889912，逐文件检查共享源码与本地 0.4.2 的差异，方案已通过只读审查。

1. 桌面接入与合成回归通过。支持账号排序、单账号清理、按可用宽度收纳标签以及限时恢复同一网页。保留现有账户 ID、相邻标签和授权回调。
2. Windows 更新接入通过 TypeScript、静态入口编译和合成回归。全套 78 项通过、1 项按平台跳过。覆盖北京时间调度、签名清单、防降级、代理、未签名拒绝及合成安装交接。非签名本机包显示未配置生产更新源。等正式签名与生产清单后验收实际安装。
3. 0.5.0 通过 Windows x64 解包检查。D 盘固定入口占用时先交付版本化 EXE，退出后已统一为 ClaudeBrowser.exe 并复核版本及摘要，额外 EXE 已归档。便携包 SHA-256 为 d46f3de7f4f1b0f62def32abf4a2e7fadefc37aa69c9c60d9cc0aa0bc588f7bf。移植源码基线位于 release/windows-handoff/ClaudeBrowser-Windows-0.5.0-source.zip。浏览器未验证。

## Windows 安装版与账号移除

用户确认同时提供 Windows x64 安装版与便携版，由用户选择。方案已审查。账号移除已接入本机确认、剩余账号保护和持久状态整理，类型验证通过。安装版选择资料目录、窗口任务栏标识及便携更新隔离已通过合成主入口测试，Setup 已构建并通过解包验收，核对到安装版专用标记、x64 内核和主入口。全套 81 项非浏览器测试通过，1 项按平台跳过。0.6.0 两种 Windows x64 包均通过解包和 D 盘副本的版本及摘要核对。已正常退出并重新启动本机便携版，从固定入口运行。安装包位于同一交付目录。安装包 SHA-256 为 7ddd55073eda1097f042957f9bae810c5e12fb1312349d28efd2aef0ddf3d19d，便携包为 a44c13372bb53c2cf4cae30b4b37c5ab9892abca16e2eaa753dcd6273424e766。实际安装、卸载和浏览器交互未验证。

## Windows 安装版自动更新

- 安装版和便携版分别使用签名清单、允许下载的路径和防降级状态。应用通常在启动及北京时间 12:00 检查更新。下载与退出安装分别需确认。
- 已实现 GitHub Release 的受限 CDN 跳转。用合成 HTTPS 及真实 Electron 网络会话验证两个连接都走同一个更新代理。公开资产的 HTTP 跳转位置也已回读。
- 0.7.0 在 Windows x64 上通过解包。原生检查接受包内主程序的零修订号，外层 Setup 仍要求精确匹配清单版本。更新助手带有产品名和版本。已签 PE 的解包检查可读取资源，完整签名由原生验签独立核对。

### 本机自签升级验证

在同一 Windows 用户的独立安装路径和全新资料目录进行。签名测试版 0.6.99 与目标 0.7.0 使用同一专用证书，均通过原生离线 WinVerifyTrust。应用从回环源获取 Ed25519 签名清单及已签 Setup，用户确认后完成 NSIS 升级，旧进程退出且新版以新的进程从原测试安装路径重新打开。升级后逐一打开两个合成账号，核对配置、标签和原有登录会话。测试安装、注册项、快捷方式和合成资料已清理，两张临时证书的信任已撤销。

验证范围覆盖本机自签、回环更新源和合成站点。正式签名、生产清单及真实网站登录待验收。测试签名和原始证据保存在本机。

下次实机验证需先取得用户同意。使用独立临时代理和合成站点记录 A、B 和新增账号的进程与请求归属、弹窗 opener、请求语言、网页时区与冬夏偏移。代理故障前后同时观察两边的请求、系统 DNS 与宿主对照。

2026-11-20 更新。目标是在一台 Windows 电脑的同一桌面上运行两个独立空间 A、B。每个空间使用自己的标准用户、应用资料、邮箱、语言和时区。两者共用指定上游代理。代理故障时，两个空间的已有外联应中断，新外联应失败，宿主机仍能解析域名、维持已有连接并建立新连接。

**接手位置是 S1。** A 的零网络能力容器已阻止两种已测的系统 DNS 代发。现在要验证，同一容器里的普通应用和代理监听器能否通过本地 TCP 通信。首个可见结果是一个模拟窗口从容器内另一进程收到自己的随机标记。S1–S8 均为计划，本次交付物是路线图和项目记忆。

## 已有证据

下表取自原工作区的 `.prototype/mock-results/`。文件名用于本机复核，两个关键报告附有 SHA-256 前 12 位。公开仓库保留实测摘要。原始报告含机器标识和网络信息，保存在本机。

| 已测条件 | 观察到的结果 | 本机报告 |
| --- | --- | --- |
| 双窗口与偏好 | 两个模拟窗口同桌面并存。重复打开能回到原窗口，停一边后另一边仍可收发。重开后各自资料保留。A 默认 `zh-CN / Asia/Shanghai`，B 默认 `en-US / America/Los_Angeles`。上海冬夏均 UTC+8，洛杉矶冬季 UTC−8、夏季 UTC−7。两边的 Windows 原生 API 均读到宿主时区。 | `spaces.json` |
| 登录与目录 | 合成登录先完成 B 再完成 A，两个窗口分别得到自己的身份。合成仓库在原目录出现 Git 差异。标准用户下另测了双方私有资料、只读和写者交接，NTFS 权限已回滚。 | `workflows.json`、`windows-acl.json` |
| 初版代理与账户规则 | 模拟器用临时代理演练了停机、拒转、恢复和换端口。按账户加 WFP 规则时，受控直连目标零命中，宿主的新旧回环连接正常。Windows DNS Client 仍为两个账户发出查询。 | `proxy-recovery.json`、`windows-network-windows.json`、`windows-ipv6-dns.json` |
| A，MXC v1.1.0 代理模式，上游从启动时就未监听 | HTTP 失败，容器内 IPv4 TCP、UDP 直连目标各 0 次。两种系统解析调用合计产生 **4 次 DNS 发送、2 次回复**。本轮未接入健康代理。 | `windows-psec-stopped.json` · `CC3EFF7A552A` |
| A，同机同探针，关闭容器入站、出站、宿主回环，省略代理 | 窗口和子进程的三项网络能力均为空。`DnsQuery_W` 返回 5，`GetAddrInfoW` 返回 11001，合计 **0 次发送、0 次回复**。容器外 TCP、UDP 对照各命中 1 次，容器内各 0 次。宿主 DNS 和受控回环 TCP 新旧连接正常，跟踪零丢失，容器过滤器退出后为 0。 | `windows-psec-networkless.json` · `4ED6C1737DD9` |
| 原生 IPv6 | 加实验规则前，现有 TUN 策略已阻断 `::1`。IPv4 映射地址有独立结果。原生 IPv6 缺少可达的正对照，按用户决定暂缓。 | `windows-ipv6-diagnosis.json` |

与最后两次容器实验对应的环境是 Windows 11 26H2 build `26300.9974` 和 Microsoft MXC SDK `1.1.0`。升级后应先核对系统能力和实际令牌。MXC 的代理模式要求授予 `privateNetworkClientServer`。零网络能力模式把容器内部回环列在外部网络策略范围之外，两个独立进程在本机能否互通仍需 S1 取证。[微软版本表](https://github.com/microsoft/mxc/blob/v1.1.0/docs/backends/process-container/os-version-support.md) · [微软网络模型](https://github.com/microsoft/mxc/blob/v1.1.0/docs/backends/process-container/networking.md)

## 拟验证的结构

```text
A 的应用 → A 容器内的 HTTP 代理 → A 专用 IPC ┐
                                          ├→ 宿主转发进程 → 指定上游代理 → 目标
B 的应用 → B 容器内的 HTTP 代理 → B 专用 IPC ┘
```

应用使用自身网络栈支持的代理设置，入口是本容器内的数字回环地址。容器内代理和业务进程都保持零网络能力。只有壳子自己编写的代理组件使用 IPC（本机进程间通信）。宿主转发进程以普通用户运行，连接配置里固定的上游地址，把目标域名交给上游。测试上游仅做合成域名到受控目标的固定映射。HTTP 使用正向代理，HTTPS 使用 CONNECT，TLS 由客户端和目标建立。[HTTP CONNECT 语义](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.3.6)

每条业务链路必须通过指定上游到达，或在本空间内失败。未支持代理的原生子进程、UDP 和 QUIC 允许返回失败。若产品必需功能依赖其中一条，该项记为兼容性阻塞。容器策略约束实际进入容器的进程树。同一用户名下的容器外进程和接受委托的系统服务要另查归属。宿主、启动器、转发进程和用户指定的上游属于受信范围。

实验只使用独立临时端口。PSEC 管理容器生命周期内的过滤器，宿主持续在线并沿用日常代理、原有系统 DNS、网卡和 TUN。若下一步需要新增系统规则、持久权限或改变隔离方式，先说明原因、影响和撤销方法，再按确认范围实施。

## 分步计划

| 步骤 | 前置条件 | 用户可查看的交付物 | 放行依据 |
| --- | --- | --- | --- |
| S1 · A 的容器内回环 | 已有零网络能力基线 | 窗口显示另一进程返回的随机标记，附双方身份和反向对照 | 同一容器两进程互通，容器与普通宿主监听器隔离 |
| S2 · A 的专用 IPC | S1 通过 | 宿主转发进程和容器内代理双向收发标记，记录未授权方的结果 | 通道归属可证，关闭即断，双方端点均回收 |
| S3 · A 的标准代理 | S2 通过 | 普通模拟窗口经临时上游完成 HTTP、HTTPS 请求 | 上游收到原始域名，目标收到同一请求的标记，直连和系统 DNS 代发为零 |
| S4 · A 的故障与恢复 | S3 通过 | 已有流、重试、换端口及宿主健康的逐阶段报告 | 故障期间零旁路，恢复仅经新确认的上游 |
| S5 · A、B 同时联网 | S4 通过 | 两个可操作的模拟窗口及并发请求归属记录 | 共用一个上游，不能跨用入口，停一个不影响另一个，共同故障只影响 A、B |
| S6 · 日常双空间工作流 | S5 通过 | 在新容器下可演示资料、登录、项目、语言和时区 | 在各自标准用户及容器身份下重验业务结果 |
| S7 · 网络覆盖与回滚 | 已有可用的双空间原型 | 每条协议、辅助进程和代发服务的覆盖表，含缺口及恢复记录 | 每个必需路径都有归属、出口或阻断证据，并能安全撤回 |
| S8 · 官方兼容与交付 | 必需路径通过，用户另行批准真实客户端范围 | 适用版本、逐项验收结果、启动与恢复入口 | 真正的桌面程序及其辅助进程满足约定的 A1–A7 |

### S1 · 两个进程能否在 A 容器内通信

1. 复用 A 的零能力策略。固定本轮运行号，在同一次 ProcessContainer 实例中启动可见的模拟客户端和独立监听进程。记录用户 SID、容器 SID、Job 归属、PID 和窗口。读回两个令牌，核对 `internetClient`、`internetClientServer`、`privateNetworkClientServer` 均未授予。给普通宿主另设对照端口。
2. 监听进程独占绑定 `127.0.0.1` 的临时端口。模拟窗口把该端口设为标准 HTTP 代理，向一个新的合成域名发请求。监听进程收到含域名的代理请求后，直接返回本次标记。分别记录绑定、监听、连接、收发的结果。该步无需宿主转发或外部网络。
3. 从容器连接宿主对照监听器，再从普通宿主连接容器监听器。要求跨边界的标记均未送达。与此同时让宿主成功访问自己的对照监听器。用原生子进程复核两项 DNS 探针，按下文规则取证。
4. 窗口读回正确标记、身份与令牌一致、跨边界零命中、DNS 和宿主对照通过并完成清理，才进入 S2。若绑定或连接被拒，报告首个失败调用、错误码、双方令牌与有效对照，在此停下。保留零能力基线，提交其他有系统支持的应用接入方式及其影响供评审。

原工作区的 `mock-desktop/` 下已有 `windows-lab-psec-probe.cs`、`windows-lab-psec-stopped.ps1`、`windows-lab-psec-observe.ps1` 和 `windows-lab-psec-result.ps1`。从这些入口扩展新的实验模式，给 S1 分配独立报告名，保留已有两份对照报告。当前公开文档批次未分发模拟器源码，换机接手时需先取得对应源码和已验证版本的 SDK。

### S2 · 只给容器内代理一条宿主通道

1. 在当前 MXC 接口上核对受支持的双向 IPC 传递方式，首选只交给指定代理进程的成对管道句柄。宿主只交换合成标记。Win32 支持句柄继承，跨 PSEC 启动链的可用性需要单独证明。[微软管道句柄说明](https://learn.microsoft.com/en-us/windows/win32/ipc/pipe-handle-inheritance)
2. 由可信启动器绑定运行号、空间和实际代理进程，业务子进程不继承宿主通道。合法双向标记须到达。同一用户下的无关进程、普通宿主进程尝试加入或冒用 A 均须被拒。停止任一端后，对端能观察断开，重开后旧通道失效。
3. 如果只能通过新的 ACL、命名对象授权或包注册跨过边界，先列明对象、可访问主体、宿主影响和撤销方法，取得确认。不能把通道限定给指定进程时停止。保留 S1 报告，关闭本轮管道和进程。

### S3 · A 经临时上游完成真实的代理协议

1. 接上宿主转发进程、测试上游 P 和合成目标。上游地址由启动器固定，容器只能提交业务目标。转发进程仅连接 P，把主机名原样转交，不进行本地目标解析。给原生 HTTP 客户端和模拟窗口实际使用的 Electron 网络栈分别设置标准代理。
2. 让两套客户端分别请求唯一的合成域名。HTTP 核对目标响应，HTTPS 通过 CONNECT 后在隧道内完成 TLS 和带标记的响应校验。测试证书信任限定在模拟客户端及该测试目标。关联窗口、容器内代理、宿主转发、上游和目标的同一标记。上游的 CONNECT 成功码本身不足以通过。
3. 另用原生子进程尝试直接 TCP、UDP 及两项系统 DNS 调用。要求直连诱饵零命中，DNS 服务未替应用、探针或转发进程发出对应目标名，宿主对照正常。任一侧只有请求日志而无有效目标响应，均保留该链路待验证。清理时先停窗口，再关闭通道、上游和目标。

### S4 · 上游故障时关闭 A 的旧流和新流

| 情况 | 操作与通过条件 |
| --- | --- |
| 冷启动时无代理 | 预留且不监听临时端口。新请求在约定时限内失败，外部目标无命中，系统解析未代发。 |
| 有活动流时停听、拒转或无响应 | 持续发送可编号的标记，记下故障注入、检测、最后送达和断开时间。已接通的隧道也要被关闭。故障后发出的新标记不能到达目标。无响应场景在测试前约定超时，报告实际耗时。 |
| 容器内代理、宿主转发或启动器退出 | 分别中止本轮拥有的组件，检查旧通道和已有流关闭，子进程无残留外联能力，新请求失败。用错误进程占用旧测试端口，验证身份不符时保持离线。 |
| 上游恢复，或从 P 切到 Q | 先暂停新转发、关闭旧流，再校验新上游身份并完成一次到目标的往返。保留 P 监听以观察误用。恢复后新标记只经授权的上游出现，旧端口零新增业务流量。 |

关闭监听端口后，已建立的隧道仍可能收发。宿主转发进程要用穿过上游到达受控目标的健康检查检测这种情况。检测到故障后，关闭相关隧道及待转发的数据，不在恢复后重放旧请求。静默超时要分别报告检测窗口内的在途数据和超时后的零送达。

每种故障均同时测宿主的默认 DNS、已有 TCP 流上的新数据及一条新建 TCP 连接。出现直连、代发或宿主异常时立即回滚。即使界面尚未报告“离线”，网络隔离也应始终生效。

### S5 · 两空间共用上游，分别启停

用另一个标准用户为 B 创建独立容器、代理进程和 IPC 通道。两个窗口及各自的原生子进程在同一交互桌面使用不同标记，并发经过同一测试上游。按操作系统身份归属请求，用请求中自报的 A、B 字段关联日志。

验收顺序为同时成功、互访对方入口被拒、只停 A 而 B 的旧流和新请求正常、重开 A、只停 B 而 A 继续正常、两边在线时停共同上游、恢复。共同故障时分别检查 A、B 的旧流、新请求、直连诱饵和系统 DNS，宿主同期对照必须成功。出现串户时停两边，保留首次错配的通道和进程记录。

### S6 · 在新容器下恢复日常工作流

| 用户操作 | 验收 |
| --- | --- |
| 打开、再次点击、独立停止、重开启动器 | 记录前台窗口句柄及所属进程。相同空间回到原窗口，另一空间继续工作，重开后每个空间只恢复自己的合成资料。 |
| A、B 同时登录，先确认 B 再确认 A | 分别使用模拟邮箱。回调绑定空间、发起请求和单次状态，重复、过期、串户和重开前的旧回调均被拒绝。 |
| 在原目录编辑合成项目 | A、B 各有私有资料。授权写者能在原路径产生 Git 差异，只读者不能写或删，未获授权者不能读。目录别名也只能有一个写者。交接须先释放旧句柄，回滚保留宿主的原项目与改动。涉及新增 ACL 时先确认具体对象。 |
| A 用上海、B 用洛杉矶，只改 A 并重开 | 核对默认界面语言、`Intl`、请求的 `Accept-Language`、子进程读数及冬夏两次 UTC 偏移，B 与宿主作为对照。Windows 原生时区另列。若必需界面依赖宿主时区，记录该功能受限，重新评审需求。[原生时区 API](https://learn.microsoft.com/en-us/windows/win32/api/timezoneapi/nf-timezoneapi-getdynamictimezoneinformation) |

### S7 · 给每一类出口和系统代发路径定结论

建立一张覆盖表。每行记录“发起进程与身份、目标、健康时路径、故障结果、观察点、未测原因”。覆盖已用的 HTTP/HTTPS、长连接、原生 TCP、UDP/QUIC、应用自带加密 DNS、系统 DNS，及应用实际触发的外部浏览器、更新和后台服务。既要测同容器子进程，也要核对由系统另行启动的进程归属。对必需功能，未知身份或未知出口会阻断交付。

原生 IPv6 单列。按现有决定暂缓，待用户确认且能取得同协议、同目标的可达基线后，再测容器阻断。对局域网或外网作保证前，宿主和容器外探针也须在对应网络的受控目标完成正对照。需要调整网卡、TUN 或系统 DNS 才能取证时停在方案评审。缺少基线的协议在发布说明中保留为未验证。

### S8 · 经单独授权验证官方程序并交付

先用空白资料和获准的启动方式验证签名 MSIX 激活、两窗归属和进程树，任一辅助进程被宿主接管即暂停对应流程。经用户同意后，再由账户持有人在官方界面完成交错认证和日常操作。需要用户操作浏览器、接入实际指定代理或重启 Windows 时，按对应授权范围执行。代理故障演练始终使用可停的测试代理。

最终验收逐项对应 A1 双开与聚焦、A2 邮箱与回调、A3 应用及系统正常重启后的资料与会话、A4 项目原路径与权限、A5 正常出口、A6 故障与恢复、A7 语言与时区。每项记录适用的系统、SDK、程序版本和证据。交付启动、聚焦、停止、离线状态、代理恢复和卸载入口，并验证撤回后宿主仍能工作。没有官方授权时，阶段成果停在已验证的模拟器版本。

## 统一的取证与回滚

- **DNS**。每个身份、API 和阶段分配全新完整域名，同时记录调用 PID、DNS Client 服务 PID 以及 ETW 3010（发送）和 3011（回复）。容器外同账户作正对照，宿主在测试期间用另一随机名验证跟踪仍有效。服务归属不明、采集缺段或丢失事件时，结果记为证据不足。调用报错、缓存命中和仅看到零回复均不足以判定无代发。
- **数据路径**。代理、目标与直连诱饵分别计数，用运行号和标记关联。先证明协议和目标在对照条件下可达，再解释容器内的零命中。健康阶段需有上游与目标两端证据。故障阶段的宿主旧连接要实际收发新数据，新连接要得到独立响应。
- **回滚**。开始前登记本轮容器、进程、管道、端口、跟踪和临时目录。有获准的 ACL 或 WFP 变更时，保存原所有者与 DACL、规则 GUID 和独立的回滚入口。结束时先停本轮工作负载，再关通道和监听，撤销本轮规则并恢复原权限。读回过滤器、端口、跟踪、文件权限及宿主对照。出现残留则保持测试空间停止，记录具体对象供续做。
- **交接**。每完成一步，在本页更新日期、阶段、适用版本、报告名、通过或失败的判据、回滚结果和下一步。本机保留详细证据，仓库只收录脱敏摘要。代理地址、机器标识、账户凭据、会话资料和原始跟踪保留在本机。长期范围见[项目记忆](AGENTS.md)。
