# Windows 账号隐私内核原型

此目录保存独立实验补丁。固定 Electron 45.4.1 提交 `deaded07eebdfe9a3737884933b1acbe65971f64`，其 DEPS 选择 Chromium 156.0.8078.100 提交 `46876a0c2df3492ed67a8846950ba6d37170b58c`。应用本目录补丁前，先执行 Electron 自带的源码同步及补丁钩子。正常的 Windows 应用构建仍使用项目已固定的预编译 Electron。[Electron DEPS](https://raw.githubusercontent.com/electron/electron/v45.4.1/DEPS) · [Windows 构建说明](https://www.electronjs.org/docs/latest/development/build-instructions-windows/)

固定版本的补丁已在 Windows x64 实际编译和链接，隔离工具链使用 Windows SDK 10.0.28000.0。三轮严格原生合成测试通过。运行证据、内核校验和、Windows 检查包及旧资料迁移的状态见 [路线图](../../../ROADMAP.md#独立-electron-原型进度)。

## 策略路径

Electron 在可信主进程创建每个持久账号 Session 时，将策略写入对应的 Chromium `BrowserContext`。浏览器启动渲染进程时提供初始策略。Chromium 选用已有渲染进程时会排除属于其他 `BrowserContext` 的进程。策略在 Blink 的原生值读取入口生效，涵盖同一进程中的文档和 Worker，保留基本提示及站点现有 Permissions Policy。原型只支持 Chromium 的多进程模式。

切换设置时更新浏览器进程持有的策略，然后仅向同一个 `BrowserContext` 的现存进程发送更新。已启动的进程确认收到策略，后来启动的进程继承新策略。后续读取和配置确认之间的关系由合成测试验证。已交给脚本的值无法撤回。原型补丁影响脚本读取，HTTP 继续使用应用现有的出口过滤。固定 Electron 的 GetClientHintsControllerDelegate() 返回 nullptr，固定 Chromium 的导航代码只在 delegate 存在时解析并保存 Accept-CH。这与官方内核合成对照的结果一致，两种模式均未自然发出三项高熵请求头。已用显式注入的三项请求头建立 HTTP 过滤正对照。 [Electron 固定源码](https://github.com/electron/electron/blob/deaded07eebdfe9a3737884933b1acbe65971f64/shell/browser/electron_browser_context.cc#L699-L702) · [Chromium 固定导航源码](https://chromium.googlesource.com/chromium/src/+/46876a0c2df3492ed67a8846950ba6d37170b58c/content/browser/renderer_host/navigation_request.cc)

## 构建和测试

使用独立的 `.prototype` 下源码 checkout。官方 `depot_tools` 拉取 Electron 固定提交及 DEPS。钩子完成后，从浏览器工作树根目录执行以下命令。补丁脚本要求两个源码基线都匹配，并在改动前核对两个补丁。脚本只构建实验用 Electron 二进制。

```powershell
pwsh -File browser/platform/electron-privacy/build.ps1 -Checkout .prototype/ep/source -DepotTools .prototype/ep/tools
$electron = (Resolve-Path -LiteralPath '.prototype/ep/source/src/out/AccountPrivacy/electron.exe').Path
node browser/tests/check-client-hint-runtime.mjs --native-privacy "--electron=$electron"
```

Windows 上可以通过 `-OutputName` 指定 `out` 下的短目录名，默认值为 `AccountPrivacy`。本次构建通过 `.prototype` 中的目录链接缩短源码位置和输出位置。链接指向同一份隔离源码和原输出目录，保留已有编译缓存。短路径复验记录见 [路线图](../../../ROADMAP.md#独立-electron-原型进度)。

复用链接目录时，固定 DevTools 的 esbuild 需要将源码、生成目录和依赖记录统一到同一套路径。已有隔离 checkout 中的构建修补分别保存在 `.prototype/ep/local-chromium-windows-build.patch` 与 `.prototype/ep/local-devtools-build-path.patch`，对应 Chromium 源码根和 DevTools 子仓库。

Electron 自身的类型检查修补单独保存在 `.prototype/ep/local-electron-build-types.patch`，对应 Electron 源码根。它将内部类型引用固定到该构建生成的声明文件。

官方 Electron 可运行不加参数的合成测试。严格的原生模式必须收到原型二进制路径，缺少私有 Session 方法时退出失败。验收先覆盖账号 A/B 的首次读取、Worker 直接响应及缓存文档，再对已在运行的 Worker 切换设置、重启两次、在任何标签页打开前唤醒既有注册并核对读数。应用壳现在能在首次创建账号会话时提供原生选项，并在设置落盘后等待该账号的回执。已配置账号的原生回执失败时先断开该账号，既有账号资料仍可恢复。保持官方 Electron 时，应用自动沿用原有响应策略和 HTTP 过滤。旧版的 Worker、Cookie 与缓存均应保留。

## Windows 检查包和旧资料

0.8.5 的便携和安装检查包均通过解包校验。0.8.2 合成资料经旧包播种，再由 0.8.5 原生候选迁移并重启复查。包路径、SHA-256 与具体检查见 [路线图](../../../ROADMAP.md#独立-electron-原型进度)。

原生严格测试通过后，在 Chromium 的 `src` 目录构建官方 `electron:electron_dist_zip` 目标并把 `out/AccountPrivacy/dist.zip` 解到浏览器工作树内独立的 `.prototype/ep/distribution` 目录。从浏览器工作树根目录运行以下命令。实验包写入 `release/windows/native-checks`，按显式提供的二进制与运行库验包。

```powershell
$dist = (Resolve-Path -LiteralPath '.prototype/ep/distribution').Path
$electron = Join-Path $dist 'electron.exe'
node browser/tests/check-client-hint-runtime.mjs --native-privacy "--electron=$electron"
node browser/build.mjs --package --check-only "--native-electron-dist=$dist"
node browser/build.mjs --package --installer --check-only "--native-electron-dist=$dist"
node browser/tests/check-client-hint-upgrade.mjs 0.8.2 0.8.5 "--native-electron=$electron"
```

迁移的种子步骤使用官方 Electron，候选首次打开与重启使用指定原型。下一次跟进上游安全版本时，重新固定全部提交和原生发行物的 SHA-256，再复验完整流程。切回官方 Electron 时从检查包省略实验参数，按相同的旧资料夹具复查账号、标签、邮箱和会话。
