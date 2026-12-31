using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using Forms = System.Windows.Forms;
using MediaBrushes = System.Windows.Media.Brushes;
using MediaColor = System.Windows.Media.Color;
using MediaBrush = System.Windows.Media.SolidColorBrush;

namespace ClaudeStudio.ControlPlane {
    public sealed partial class MainWindow : Window {
        [DllImport("user32.dll", SetLastError = true)]
        static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
        [DllImport("user32.dll", SetLastError = true)]
        static extern bool UnregisterHotKey(IntPtr hWnd, int id);

        const uint MOD_ALT = 0x0001;
        const uint MOD_CONTROL = 0x0002;
        const int WM_HOTKEY = 0x0312;
        const int ERROR_HOTKEY_ALREADY_REGISTERED = 1409;
        const int HOTKEY_SPACE_A = 0x4101;
        const int HOTKEY_SPACE_B = 0x4202;

        readonly StudioEngine engine;
        readonly OfficialClaudeInstallInfo detectedClaude;
        Forms.NotifyIcon trayIcon;
        HwndSource hwndSource;
        DispatcherTimer liveRefreshTimer;
        bool allowExit;

        // Global bar controls
        CheckBox liveForwardCheck;
        TextBox upstreamHostBox;
        TextBox upstreamPortBox;
        TextBlock upstreamBadge;
        TextBlock hostBadge;

        // Space card controls
        sealed class SpaceCardUi {
            public TextBlock TitleText;
            public TextBlock SubTitleText;
            public Forms.ToolStripItem TrayStart;
            public bool HotkeyRegistered;
            public int? HotkeyError;
            public string HotkeyText;
            public TextBlock StatePill;
            public Border StatePillBorder;
            public TextBlock SidText;
            public TextBlock WfpText;
            public TextBlock PortDnsText;
            public TextBlock NoteText;
            public Button Twin;
            public TextBlock MailStatus;
            public TextBlock NetworkState;
            public Button Cut;
            public Button Recover;
            public bool NetworkBlocked;
        }
        readonly Dictionary<SpaceId, SpaceCardUi> cardUi = new Dictionary<SpaceId, SpaceCardUi>();

        // Settings tab controls
        TextBox claudeExeBox;
        TextBlock claudeDetectStatus;
        CheckBox defaultDenyCheck;
        CheckBox blockTelemetryCheck;
        CheckBox strictAllowlistCheck;
        TextBox allowlistBox;
        TextBox acctABox;
        ComboBox langACombo;
        ComboBox tzACombo;
        TextBox acctBBox;
        ComboBox langBCombo;
        ComboBox tzBCombo;
        TextBlock settingsStatusText;

        // Projects & templates controls
        TextBox projectPathBox;
        ListBox projectListBox;
        TextBlock projectStatusText;
        CheckBox templateOptInCheck;
        TextBox templateSourceBox;
        TextBlock templateStatusText;

        // Handoff controls
        ComboBox handoffDirCombo;
        TextBox handoffSummaryBox;
        TextBox handoffNextBox;
        TextBox handoffPreviewBox;

        // OAuth / Diagnostics / Audit controls
        TextBox oauthUrlBox;
        TextBlock oauthStatusText;
        TextBox localeMatrixBox;
        TextBox auditLogBox;

        static MediaBrush HexBrush(string hex) {
            var c = (MediaColor)System.Windows.Media.ColorConverter.ConvertFromString(hex);
            var b = new MediaBrush(c);
            b.Freeze();
            return b;
        }

        public MainWindow(StudioEngine studioEngine) {
            engine = studioEngine;
            detectedClaude = OfficialClaudeLocator.Discover(engine.CustomClaudeExePath);
            Title = "Claude Studio 控制台 · " + engine.ModeLabel;
            Width = 1120;
            Height = 820;
            MinWidth = 960;
            MinHeight = 700;
            WindowStartupLocation = WindowStartupLocation.CenterScreen;
            Background = HexBrush("#0F172A");
            Foreground = HexBrush("#F8FAFC");
            FontFamily = new System.Windows.Media.FontFamily("Segoe UI, Microsoft YaHei UI");

            Content = BuildLayout();
            engine.StateChanged += () => Dispatcher.BeginInvoke(new Action(RefreshAllUi));

            SourceInitialized += OnSourceInitialized;
            Closing += OnWindowClosing;
            Closed += OnWindowClosed;

            SetupTrayIcon();
            liveRefreshTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
            liveRefreshTimer.Tick += (s, e) => {
                RegisterMissingHotkeys();
                RefreshTelemetryOnly();
            };
            liveRefreshTimer.Start();
            RefreshAllUi();
        }

        void OnSourceInitialized(object sender, EventArgs e) {
            var helper = new WindowInteropHelper(this);
            hwndSource = HwndSource.FromHwnd(helper.Handle);
            if (hwndSource != null) {
                hwndSource.AddHook(WndProc);
                RegisterMissingHotkeys();
                RefreshTelemetryOnly();
            }
        }

        static int HotkeyId(SpaceId id) { return id == SpaceId.A ? HOTKEY_SPACE_A : HOTKEY_SPACE_B; }

        // A conflict must never release or re-register the other space's working shortcut.
        void RegisterMissingHotkeys() {
            if (hwndSource == null || hwndSource.IsDisposed || hwndSource.Handle == IntPtr.Zero) return;
            foreach (var pair in cardUi) {
                var id = pair.Key;
                var card = pair.Value;
                if (card.HotkeyRegistered) continue;

                char key = id == SpaceId.A ? '1' : '2';
                bool ok = RegisterHotKey(hwndSource.Handle, HotkeyId(id), MOD_CONTROL | MOD_ALT, key);
                int error = ok ? 0 : Marshal.GetLastWin32Error();
                if (!ok && card.HotkeyError == error) continue;

                card.HotkeyRegistered = ok;
                card.HotkeyError = ok ? (int?)null : error;
                string status = ok ? "已注册" : error == ERROR_HOTKEY_ALREADY_REGISTERED
                    ? "已被占用，自动重试中"
                    : "注册失败（错误 " + error + "），自动重试中";
                card.HotkeyText = "Ctrl+Alt+" + key + " " + status;
                card.SubTitleText.Foreground = HexBrush(!ok ? "#FBBF24" : engine.IsLiveBackend ? "#94A3B8" : "#B6C5D8");
                card.TrayStart.Text = "启动 / 聚焦 Space " + id + " (" + card.HotkeyText + ")";
            }
        }

        IntPtr WndProc(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled) {
            if (msg == WM_HOTKEY) {
                int id = wParam.ToInt32();
                var space = id == HOTKEY_SPACE_A ? SpaceId.A : id == HOTKEY_SPACE_B ? SpaceId.B : SpaceId.None;
                if (space != SpaceId.None && cardUi[space].HotkeyRegistered) {
                    handled = true;
                    StartOrFocusSpace(space, fromShortcut: true);
                }
            }
            return IntPtr.Zero;
        }

        void SetupTrayIcon() {
            trayIcon = new Forms.NotifyIcon {
                Icon = SystemIcons.Shield,
                Visible = true,
                Text = "Claude Studio 双空间控制台"
            };
            var menu = new Forms.ContextMenuStrip();
            menu.Items.Add("显示控制台", null, (s, e) => ShowAndActivate());
            foreach (var id in new[] { SpaceId.A, SpaceId.B }) {
                cardUi[id].TrayStart = menu.Items.Add("启动 / 聚焦 Space " + id, null,
                    (s, e) => StartOrFocusSpace(id, fromShortcut: true));
            }
            menu.Items.Add(new Forms.ToolStripSeparator());
            menu.Items.Add("一键全部急停离线", null, (s, e) => engine.EmergencyKillSwitchAll());
            menu.Items.Add("退出并全量回收 WFP 规则", null, (s, e) => ExitCleanly());
            trayIcon.ContextMenuStrip = menu;
            trayIcon.DoubleClick += (s, e) => ShowAndActivate();
        }

        void StartOrFocusSpace(SpaceId id, bool fromShortcut = false) {
            bool focused;
            try { engine.StartSpace(id, out focused); }
            catch (Exception ex) {
                MessageBox.Show("空间 " + id + " 启动失败。" + ex.Message, "启动异常", MessageBoxButton.OK, MessageBoxImage.Warning);
                return;
            }
            if (fromShortcut && !focused) ShowAndActivate();
        }

        void ShowAndActivate() {
            Show();
            WindowState = WindowState.Normal;
            Activate();
        }

        public void ExitCleanly() {
            allowExit = true;
            engine.EmergencyKillSwitchAll();
            Close();
        }

        void OnWindowClosing(object sender, System.ComponentModel.CancelEventArgs e) {
            if (!allowExit) {
                engine.EmergencyKillSwitchAll();
            }
        }

        void OnWindowClosed(object sender, EventArgs e) {
            if (liveRefreshTimer != null) { liveRefreshTimer.Stop(); liveRefreshTimer = null; }
            foreach (var pair in cardUi) {
                if (!pair.Value.HotkeyRegistered) continue;
                if (hwndSource != null && !hwndSource.IsDisposed && hwndSource.Handle != IntPtr.Zero)
                    UnregisterHotKey(hwndSource.Handle, HotkeyId(pair.Key));
                pair.Value.HotkeyRegistered = false;
            }
            if (hwndSource != null) { hwndSource.RemoveHook(WndProc); hwndSource = null; }
            if (trayIcon != null) { trayIcon.Visible = false; trayIcon.Dispose(); trayIcon = null; }
        }

        UIElement BuildLayout() {
            var root = new Grid { Margin = new Thickness(14) };
            root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto }); // Mode banner
            root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto }); // Global proxy bar
            root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto }); // Dual cards
            root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) }); // Tabs

            var banner = BuildModeBanner();
            Grid.SetRow(banner, 0);
            root.Children.Add(banner);

            var topBar = BuildGlobalBar();
            Grid.SetRow(topBar, 1);
            root.Children.Add(topBar);

            var cardsGrid = new Grid { Margin = new Thickness(0, 10, 0, 10) };
            cardsGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            cardsGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(12) });
            cardsGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

            var cardA = BuildSpaceCard(SpaceId.A);
            Grid.SetColumn(cardA, 0);
            cardsGrid.Children.Add(cardA);

            var cardB = BuildSpaceCard(SpaceId.B);
            Grid.SetColumn(cardB, 2);
            cardsGrid.Children.Add(cardB);

            Grid.SetRow(cardsGrid, 2);
            root.Children.Add(cardsGrid);

            var tabs = BuildTabs();
            Grid.SetRow(tabs, 3);
            root.Children.Add(tabs);
            return root;
        }

        Border BuildModeBanner() {
            bool isLive = engine.IsLiveBackend;
            bool isPersistent = engine.SessionMode == LiveSessionMode.PersistentDaily;
            string bgHex = isPersistent ? "#064E3B" : (isLive ? "#134E4A" : "#1E293B");
            string borderHex = isPersistent ? "#10B981" : (isLive ? "#14B8A6" : "#3B82F6");

            var border = new Border {
                Background = HexBrush(bgHex),
                BorderBrush = HexBrush(borderHex),
                BorderThickness = new Thickness(1.2),
                CornerRadius = new CornerRadius(10),
                Padding = new Thickness(14, 9, 14, 9),
                Margin = new Thickness(0, 0, 0, 10)
            };
            var dock = new DockPanel { LastChildFill = true };

            var rightBtns = new WrapPanel { VerticalAlignment = VerticalAlignment.Center };
            if (!isLive) {
                var ephBtn = MakeButton("▶ 临时实机（创建两个本地标准账户）", "#0F766E", "#FFFFFF");
                ephBtn.FontWeight = FontWeights.Bold;
                ephBtn.Click += (s, e) => ElevateIntoMode("--live-ephemeral", false);
                var perBtn = MakeButton("★ 启动长期双空间实机模式（保留资料）", "#2563EB", "#FFFFFF");
                perBtn.FontWeight = FontWeights.Bold;
                perBtn.Click += (s, e) => StartPersistentModeWithConfirm();
                rightBtns.Children.Add(ephBtn);
                rightBtns.Children.Add(perBtn);
            } else {
                var noteBadge = new TextBlock {
                    Text = isPersistent
                        ? "已连接实机 PSEC 1.1 · 关闭窗口自动清零 WFP，保留独立登录资料"
                        : "临时实机 · 正常退出时尝试清理两个本地账户及资料，失败会提示",
                    Foreground = HexBrush("#CCFBF1"), FontSize = 12, FontWeight = FontWeights.SemiBold,
                    VerticalAlignment = VerticalAlignment.Center
                };
                rightBtns.Children.Add(noteBadge);
            }
            DockPanel.SetDock(rightBtns, Dock.Right);
            dock.Children.Add(rightBtns);

            var left = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
            left.Children.Add(new TextBlock {
                Text = "当前模式：" + engine.ModeLabel,
                FontSize = 14, FontWeight = FontWeights.Bold, Foreground = HexBrush("#F8FAFC")
            });
            string claudeLabel = detectedClaude.Found
                ? string.Format("官方 Claude Desktop 已就绪：v{0}（零修改宿主安装）", detectedClaude.Version)
                : "未自动检测到官方 Claude Desktop（请在「空间与代理设置」中指定 claude.exe）";
            left.Children.Add(new TextBlock {
                Text = claudeLabel,
                FontSize = 11.5, Foreground = HexBrush(detectedClaude.Found ? "#A7F3D0" : "#FDE68A"),
                Margin = new Thickness(0, 2, 0, 0)
            });
            dock.Children.Add(left);

            border.Child = dock;
            return border;
        }

        void ElevateIntoMode(string flag, bool closeCurrentOnSuccess) {
            if (!detectedClaude.Found && flag != "--uninstall-persistent") {
                MessageBox.Show("尚未检测到官方 Claude Desktop，请先在「空间与代理设置」中指定 claude.exe。", "未检测到客户端", MessageBoxButton.OK, MessageBoxImage.Warning);
                return;
            }
            if (!SaveCurrentConfigSilent()) return;
            try {
                string selfExe = Process.GetCurrentProcess().MainModule.FileName;
                Process.Start(new ProcessStartInfo {
                    FileName = selfExe,
                    Arguments = flag,
                    UseShellExecute = true,
                    Verb = "runas"
                });
                if (closeCurrentOnSuccess || flag == "--live-ephemeral" || flag == "--live-persistent") {
                    ExitCleanly();
                }
            } catch (System.ComponentModel.Win32Exception ex) {
                if (ex.NativeErrorCode != 1223) {
                    MessageBox.Show("无法启动管理员模式：" + ex.Message, "启动失败", MessageBoxButton.OK, MessageBoxImage.Warning);
                }
            } catch (Exception ex) {
                MessageBox.Show("启动异常：" + ex.Message, "启动失败", MessageBoxButton.OK, MessageBoxImage.Warning);
            }
        }

        void StartPersistentModeWithConfirm() {
            if (!ApplySettingsFormToEngine()) return;
            var cfg = engine.ExportUserConfig(templateOptInCheck != null && templateOptInCheck.IsChecked == true);
            string errA, errB;
            if (!SpaceAccountProvisioner.ValidateSafeAccountName(cfg.SpaceAAccountName, out errA)) {
                MessageBox.Show("Space A 账户名无效：" + errA, "设置检查", MessageBoxButton.OK, MessageBoxImage.Warning); return;
            }
            if (!SpaceAccountProvisioner.ValidateSafeAccountName(cfg.SpaceBAccountName, out errB)) {
                MessageBox.Show("Space B 账户名无效：" + errB, "设置检查", MessageBoxButton.OK, MessageBoxImage.Warning); return;
            }
            if (string.Equals(cfg.SpaceAAccountName, cfg.SpaceBAccountName, StringComparison.OrdinalIgnoreCase)) {
                MessageBox.Show("Space A 与 Space B 不能使用相同的账户名。", "设置检查", MessageBoxButton.OK, MessageBoxImage.Warning); return;
            }

            string netDesc = (cfg.LiveForwardUpstream && cfg.UpstreamPort > 0)
                ? string.Format("转发至指定上游代理 {0}:{1}", cfg.UpstreamHost, cfg.UpstreamPort)
                : "本地零外网演练模式（可在启动后随时切换至指定上游）";
            var ans = MessageBox.Show(
                string.Format(
                    "将通过 UAC 启动【长期双空间实机模式】：\n\n" +
                    "• Space A 标准账户：{0}（{1} · {2}）\n" +
                    "• Space B 标准账户：{3}（{4} · {5}）\n" +
                    "• 代理出口模式：{6}\n" +
                    "• 账户随机强密码仅经 Windows DPAPI 加密存放在当前用户目录，随时可在软件内一键卸载清理；\n" +
                    "• 绝不修改宿主 WindowsApps、C:\\、桌面 ACL、系统 DNS 或 10810 端口。\n\n是否继续？",
                    cfg.SpaceAAccountName, cfg.SpaceALanguage, cfg.SpaceATimezone,
                    cfg.SpaceBAccountName, cfg.SpaceBLanguage, cfg.SpaceBTimezone, netDesc),
                "确认启动长期双空间实机模式", MessageBoxButton.YesNo, MessageBoxImage.Question);
            if (ans != MessageBoxResult.Yes) return;
            ElevateIntoMode("--live-persistent", true);
        }

        bool SaveCurrentConfigSilent() {
            if (!ApplySettingsFormToEngine()) return false;
            string error;
            if (StudioConfigStore.Save(engine.ExportUserConfig(templateOptInCheck != null && templateOptInCheck.IsChecked == true), out error)) return true;
            MessageBox.Show(error, "保存失败", MessageBoxButton.OK, MessageBoxImage.Warning);
            return false;
        }

        Border BuildGlobalBar() {
            var border = new Border {
                Background = HexBrush("#1E293B"),
                BorderBrush = HexBrush("#334155"),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(10),
                Padding = new Thickness(14, 9, 14, 9)
            };
            var dock = new DockPanel { LastChildFill = true };

            var killBtn = MakeButton("一键全部离线 (急停)", "#DC2626", "#FFFFFF");
            killBtn.FontWeight = FontWeights.Bold;
            killBtn.Click += (s, e) => engine.EmergencyKillSwitchAll();
            DockPanel.SetDock(killBtn, Dock.Right);
            dock.Children.Add(killBtn);

            var left = new WrapPanel { VerticalAlignment = VerticalAlignment.Center };
            liveForwardCheck = new CheckBox {
                Content = "转发至真实上游",
                IsChecked = engine.LiveForwardUpstream,
                Foreground = HexBrush("#E2E8F0"),
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 10, 0),
                ToolTip = "取消勾选=本地零外网演练；勾选=经独立指定上游代理正常访问外部服务"
            };
            left.Children.Add(liveForwardCheck);

            left.Children.Add(new TextBlock {
                Text = "上游：", VerticalAlignment = VerticalAlignment.Center,
                Foreground = HexBrush("#CBD5E1"), FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 4, 0)
            });
            upstreamHostBox = new TextBox {
                Text = string.IsNullOrWhiteSpace(engine.UpstreamHost) ? "127.0.0.1" : engine.UpstreamHost,
                Width = 88, Padding = new Thickness(6, 4, 6, 4),
                Background = HexBrush("#0F172A"), Foreground = MediaBrushes.White, BorderBrush = HexBrush("#475569")
            };
            upstreamPortBox = new TextBox {
                Text = engine.UpstreamPort > 0 ? engine.UpstreamPort.ToString() : "59100",
                Width = 60, Padding = new Thickness(6, 4, 6, 4), Margin = new Thickness(4, 0, 6, 0),
                Background = HexBrush("#0F172A"), Foreground = MediaBrushes.White, BorderBrush = HexBrush("#475569")
            };
            left.Children.Add(upstreamHostBox);
            left.Children.Add(upstreamPortBox);

            var applyBtn = MakeButton("应用并检测", "#334155", "#F8FAFC");
            applyBtn.Click += (s, e) => {
                int port;
                if (ReadUpstreamForm(out port)) ApplyUpstreamForm(port);
            };
            left.Children.Add(applyBtn);

            var saveCfgBtn = MakeButton("保存配置", "#1E40AF", "#FFFFFF");
            saveCfgBtn.Click += (s, e) => {
                if (!ApplySettingsFormToEngine()) return;
                string err;
                var cfg = engine.ExportUserConfig(templateOptInCheck != null && templateOptInCheck.IsChecked == true);
                if (StudioConfigStore.Save(cfg, out err)) {
                    MessageBox.Show("已保存脱敏配置（不含任何密码或凭据）：\n" + StudioConfigStore.DefaultConfigPath, "保存成功", MessageBoxButton.OK, MessageBoxImage.Information);
                } else {
                    MessageBox.Show("保存失败：" + err, "配置保存拦截", MessageBoxButton.OK, MessageBoxImage.Warning);
                }
            };
            left.Children.Add(saveCfgBtn);

            upstreamBadge = new TextBlock { Text = "● 上游未连通", Foreground = HexBrush("#F59E0B"), VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(10, 0, 10, 0), FontWeight = FontWeights.SemiBold };
            left.Children.Add(upstreamBadge);

            hostBadge = new TextBlock { Text = "宿主未检测", Foreground = HexBrush("#94A3B8"), VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 8, 0), FontWeight = FontWeights.SemiBold };
            left.Children.Add(hostBadge);

            var hostBtn = MakeButton("测宿主对照", "#334155", "#E2E8F0");
            hostBtn.Click += (s, e) => { string d; engine.ProbeHostContinuity(out d); };
            left.Children.Add(hostBtn);

            dock.Children.Add(left);
            border.Child = dock;
            return border;
        }

        Border BuildSpaceCard(SpaceId id) {
            var cfg = engine.GetConfig(id);
            var accent = HexBrush(cfg.AccentHex);
            var card = new Border {
                Background = HexBrush("#1E293B"),
                BorderBrush = HexBrush("#334155"),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(10),
                ClipToBounds = true
            };
            var outer = new DockPanel();
            var stripe = new Border { Background = accent, Height = 5 };
            DockPanel.SetDock(stripe, Dock.Top);
            outer.Children.Add(stripe);

            var body = new StackPanel { Margin = new Thickness(14, 10, 14, 10) };
            var header = new DockPanel { Margin = new Thickness(0, 0, 0, 8) };
            var pillText = new TextBlock { Text = "已停止", FontSize = 12, FontWeight = FontWeights.Bold, Foreground = MediaBrushes.White };
            var pillBorder = new Border { Background = HexBrush("#475569"), CornerRadius = new CornerRadius(10), Padding = new Thickness(10, 3, 10, 3), Child = pillText };
            DockPanel.SetDock(pillBorder, Dock.Right);
            header.Children.Add(pillBorder);

            var titleText = new TextBlock { FontSize = 15, FontWeight = FontWeights.Bold, Foreground = HexBrush("#F8FAFC") };
            var subTitleText = new TextBlock { FontSize = 11.5, Foreground = HexBrush("#94A3B8"), Margin = new Thickness(0, 2, 0, 0),
                TextWrapping = TextWrapping.Wrap };
            var titleStack = new StackPanel();
            titleStack.Children.Add(titleText);
            if (engine.IsLiveBackend) titleStack.Children.Add(subTitleText);
            header.Children.Add(titleStack);
            body.Children.Add(header);

            var sidText = new TextBlock { FontSize = 11.5, Foreground = HexBrush("#CBD5E1"), TextTrimming = TextTrimming.CharacterEllipsis, Margin = new Thickness(0, 2, 0, 2) };
            var wfpText = new TextBlock { FontSize = 11.5, Foreground = HexBrush("#CBD5E1"), Margin = new Thickness(0, 2, 0, 2) };
            var portDnsText = new TextBlock { FontSize = 11.5, Foreground = HexBrush("#CBD5E1"), Margin = new Thickness(0, 2, 0, 2) };
            var noteText = new TextBlock { FontSize = 11, Foreground = HexBrush("#94A3B8"), TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 4, 0, 8), MinHeight = 26 };
            var details = engine.IsLiveBackend ? body : new StackPanel();
            details.Children.Add(sidText);
            details.Children.Add(wfpText);
            details.Children.Add(portDnsText);
            details.Children.Add(noteText);

            var actions = new WrapPanel();
            string startLabel = engine.IsLiveBackend ? "▶ 启动 / 聚焦真实 Claude" : "启动 / 聚焦";
            var startBtn = MakeButton(startLabel, cfg.AccentHex, "#FFFFFF");
            startBtn.FontWeight = FontWeights.SemiBold;
            startBtn.Click += (s, e) => StartOrFocusSpace(id);
            var cutBtn = MakeButton("临时断网", "#B45309", "#FFFFFF");
            cutBtn.Click += (s, e) => engine.DisconnectSpaceNetworkOnly(id);
            var recBtn = MakeButton("恢复代理", "#047857", "#FFFFFF");
            recBtn.Click += (s, e) => engine.ReconnectSpaceNetwork(id);
            var stopBtn = engine.IsLiveBackend ? MakeButton("停止并回收", "#475569", "#FFFFFF")
                : MailButton("Stop" + id, "停止", SpaceId.None);
            stopBtn.Click += (s, e) => engine.StopSpaceAndRollback(id);

            Button twinBtn = null;
            TextBlock mailStatus = null, networkState = null;
            if (engine.IsLiveBackend) {
                actions.Children.Add(startBtn);
                actions.Children.Add(cutBtn);
                actions.Children.Add(recBtn);
                actions.Children.Add(stopBtn);
            } else {
                titleText.FontSize = 19;
                pillBorder.VerticalAlignment = VerticalAlignment.Center;
                mailStatus = MailText("", 17, "#F8FAFC");
                body.Children.Add(mailStatus);
                var locale = new DockPanel { Margin = new Thickness(0, 0, 0, 7) };
                subTitleText.FontSize = 14;
                subTitleText.VerticalAlignment = VerticalAlignment.Center;
                subTitleText.Foreground = HexBrush("#B6C5D8");
                foreach (Button control in new[] { cutBtn, recBtn }) {
                    DockPanel.SetDock(control, Dock.Right);
                    control.Background = HexBrush("#1E293B");
                    control.Foreground = HexBrush("#CBD5E1");
                    control.BorderBrush = HexBrush("#64748B");
                    control.BorderThickness = new Thickness(1);
                    control.Template = MailButtonTemplate;
                    locale.Children.Add(control);
                }
                locale.Children.Add(subTitleText);
                body.Children.Add(locale);
                twinBtn = MailButton("Launch" + id, "启动模拟窗口 " + id, id);
                twinBtn.Click += (s, e) => {
                    string msg;
                    if (!engine.LaunchTwinPreviewForSpace(id, projectPathBox != null ? projectPathBox.Text : "", out msg)) {
                        MessageBox.Show(msg, "模拟客户端启动提示", MessageBoxButton.OK, MessageBoxImage.Information);
                    }
                };
                actions.Children.Add(twinBtn);
                var open = MailButton("OpenMail" + id, "打开邮箱", SpaceId.None);
                open.Click += (s, e) => SelectMailbox(id);
                actions.Children.Add(open);
                actions.Children.Add(stopBtn);
                foreach (Button action in actions.Children) action.Width = 127;
                cutBtn.Name = "Cut" + id;
                recBtn.Name = "Recover" + id;
                networkState = MailText("", 12, "#CBD5E1");
                startBtn.Content = "启动网络演练";
                details.Children.Insert(0, startBtn);
            }
            body.Children.Add(actions);
            if (!engine.IsLiveBackend)
                body.Children.Add(new Expander { Header = networkState, Foreground = MediaBrushes.White,
                    Content = new ScrollViewer { Content = details, MaxHeight = 145, VerticalScrollBarVisibility = ScrollBarVisibility.Auto } });

            outer.Children.Add(body);
            card.Child = outer;
            cardUi[id] = new SpaceCardUi {
                TitleText = titleText, SubTitleText = subTitleText,
                StatePill = pillText, StatePillBorder = pillBorder,
                Twin = twinBtn, MailStatus = mailStatus, NetworkState = networkState,
                Cut = cutBtn, Recover = recBtn,
                SidText = sidText, WfpText = wfpText, PortDnsText = portDnsText, NoteText = noteText
            };
            return card;
        }

        TabControl BuildTabs() {
            var tabs = new TabControl { Background = HexBrush("#1E293B"), BorderBrush = HexBrush("#334155"), Foreground = MediaBrushes.White };
            tabs.Items.Add(new TabItem { Header = "空间与代理设置", Content = BuildSettingsTab() });
            tabs.Items.Add(new TabItem { Header = "项目单写者 & 静态模板", Content = BuildProjectsTab() });
            if (engine.IsLiveBackend) {
                tabs.Items.Add(new TabItem { Header = "OAuth 回调定向路由", Content = BuildOAuthCallbackTab() });
            } else {
                mailboxTab = new TabItem { Header = "邮箱与登录", Content = BuildMailboxPanel() };
                tabs.Items.Add(mailboxTab);
            }
            tabs.Items.Add(new TabItem { Header = "纯文本 Handoff 抽屉", Content = BuildHandoffTab() });
            tabs.Items.Add(new TabItem { Header = "5 项语言/时区 & 脱敏诊断", Content = BuildDiagnosticsTab() });
            tabs.Items.Add(new TabItem { Header = "审计与回滚日志", Content = BuildAuditTab() });
            if (!engine.IsLiveBackend) StylePreviewTabs(tabs);
            return tabs;
        }

        UIElement BuildSettingsTab() {
            var scroll = new ScrollViewer { VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
            var stack = new StackPanel { Margin = new Thickness(12) };

            // 1. Official Claude Desktop executable path
            var exeGroup = new Border { Background = HexBrush("#0F172A"), BorderBrush = HexBrush("#334155"), BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(6), Padding = new Thickness(10), Margin = new Thickness(0, 0, 0, 10) };
            var exeStack = new StackPanel();
            exeStack.Children.Add(new TextBlock { Text = "官方 Claude Desktop 程序路径（留空则自动识别已安装的官方 MSIX 版，只读复制，绝不改动原安装）", Foreground = HexBrush("#CBD5E1"), FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 6) });
            var exeRow = new DockPanel();
            var browseExeBtn = MakeButton("浏览文件...", "#334155", "#FFFFFF");
            browseExeBtn.Click += (s, e) => {
                var dlg = new Forms.OpenFileDialog { Filter = "Claude Desktop (claude.exe)|claude.exe|Executable (*.exe)|*.exe", Title = "选择官方 claude.exe" };
                if (dlg.ShowDialog() == Forms.DialogResult.OK) {
                    claudeExeBox.Text = dlg.FileName;
                    var info = OfficialClaudeLocator.Discover(dlg.FileName);
                    claudeDetectStatus.Text = info.Found ? ("已选定：v" + info.Version + " · " + info.ClaudeExePath) : info.SourceNote;
                }
            };
            var detectBtn = MakeButton("自动检测", "#1D4ED8", "#FFFFFF");
            detectBtn.Click += (s, e) => {
                claudeExeBox.Text = "";
                var info = OfficialClaudeLocator.Discover(null);
                claudeDetectStatus.Text = info.Found ? ("自动检测到：v" + info.Version + " · " + info.ClaudeExePath) : info.SourceNote;
            };
            DockPanel.SetDock(browseExeBtn, Dock.Right);
            DockPanel.SetDock(detectBtn, Dock.Right);
            exeRow.Children.Add(browseExeBtn);
            exeRow.Children.Add(detectBtn);
            claudeExeBox = new TextBox {
                Text = engine.CustomClaudeExePath ?? "", Padding = new Thickness(6, 4, 6, 4), Margin = new Thickness(0, 0, 8, 0),
                Background = HexBrush("#1E293B"), Foreground = MediaBrushes.White, BorderBrush = HexBrush("#475569")
            };
            exeRow.Children.Add(claudeExeBox);
            exeStack.Children.Add(exeRow);
            claudeDetectStatus = new TextBlock {
                Text = detectedClaude.Found ? ("当前生效：v" + detectedClaude.Version + " · " + detectedClaude.ClaudeExePath) : detectedClaude.SourceNote,
                Foreground = HexBrush("#94A3B8"), FontSize = 11.5, Margin = new Thickness(0, 4, 0, 0)
            };
            exeStack.Children.Add(claudeDetectStatus);
            exeGroup.Child = exeStack;
            stack.Children.Add(exeGroup);

            // 2. Space A & Space B preferences side-by-side
            var spacesGrid = new Grid { Margin = new Thickness(0, 0, 0, 10) };
            spacesGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            spacesGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(12) });
            spacesGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

            var cfgA = engine.GetConfig(SpaceId.A);
            var cfgB = engine.GetConfig(SpaceId.B);
            var panelA = BuildSpaceSettingBox("Space A 长期标准空间配置", "#2563EB", cfgA, out acctABox, out langACombo, out tzACombo);
            var panelB = BuildSpaceSettingBox("Space B 长期标准空间配置", "#D97706", cfgB, out acctBBox, out langBCombo, out tzBCombo);
            Grid.SetColumn(panelA, 0); spacesGrid.Children.Add(panelA);
            Grid.SetColumn(panelB, 2); spacesGrid.Children.Add(panelB);
            stack.Children.Add(spacesGrid);

            var denyGroup = new Border { Background = HexBrush("#0F172A"), BorderBrush = HexBrush("#334155"), BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(6), Padding = new Thickness(10), Margin = new Thickness(0, 0, 0, 10) };
            var denyStack = new StackPanel();
            defaultDenyCheck = new CheckBox {
                Content = "实验性：启用全本地盘符默认拒绝 (PSEC fs_deny，默认关闭，重启空间后生效；不改宿主磁盘 ACL)",
                IsChecked = engine.EnableDriveRootDefaultDeny,
                Foreground = HexBrush("#E2E8F0"),
                FontSize = 12
            };
            denyStack.Children.Add(defaultDenyCheck);
            denyStack.Children.Add(new TextBlock {
                Text = "开启后非系统盘整盘拒访，系统盘仅放行最小祖先链及 Windows 只读、本空间资料与已挂载项目，其余同级目录拒访（官方客户端已通过零外网冒烟，默认仍保持关闭）。",
                Foreground = HexBrush("#94A3B8"), FontSize = 11, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(20, 4, 0, 8)
            });

            blockTelemetryCheck = new CheckBox {
                Content = "代理层拦截已知第三方遥测 / 崩溃上报域名（默认开启，命中直接返回 403，不建立上游连接）",
                IsChecked = engine.BlockThirdPartyTelemetry,
                Foreground = HexBrush("#E2E8F0"),
                FontSize = 12
            };
            denyStack.Children.Add(blockTelemetryCheck);
            denyStack.Children.Add(new TextBlock {
                Text = "覆盖 Sentry / Statsig / Segment / Datadog / Amplitude / PostHog 等第三方域名；不引入 TLS MITM，无法剥离 claude.ai 同源加密隧道内的第一方事件。",
                Foreground = HexBrush("#94A3B8"), FontSize = 11, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(20, 4, 0, 8)
            });

            strictAllowlistCheck = new CheckBox {
                Content = "可选：启用严格域名白名单（默认关闭；开启后仅放行下方域名后缀，拦截其余如 Chromium 组件更新等外连）",
                IsChecked = engine.EnableStrictDomainAllowlist,
                Foreground = HexBrush("#E2E8F0"),
                FontSize = 12
            };
            denyStack.Children.Add(strictAllowlistCheck);
            allowlistBox = new TextBox {
                Text = engine.StrictDomainAllowlistCsv,
                Padding = new Thickness(6, 4, 6, 4),
                Margin = new Thickness(20, 4, 0, 0),
                Background = HexBrush("#1E293B"),
                Foreground = MediaBrushes.White,
                BorderBrush = HexBrush("#475569"),
                FontFamily = new System.Windows.Media.FontFamily("Consolas"),
                FontSize = 11.5,
                ToolTip = "逗号分隔的裸域名后缀（如 claude.ai,anthropic.com,claude.com,claudeusercontent.com）；禁止填 URL、端口或凭据。"
            };
            denyStack.Children.Add(allowlistBox);
            denyGroup.Child = denyStack;
            stack.Children.Add(denyGroup);

            // 3. Action buttons (100% pure GUI, zero scripts!)
            var ops = new WrapPanel { Margin = new Thickness(0, 2, 0, 6) };
            var saveAllBtn = MakeButton("保存全部设置", "#1E40AF", "#FFFFFF");
            saveAllBtn.Click += (s, e) => {
                if (!ApplySettingsFormToEngine()) return;
                string err;
                if (StudioConfigStore.Save(engine.ExportUserConfig(templateOptInCheck != null && templateOptInCheck.IsChecked == true), out err)) {
                    settingsStatusText.Foreground = HexBrush("#34D399");
                    settingsStatusText.Text = "设置已保存至 " + StudioConfigStore.DefaultConfigPath;
                } else {
                    settingsStatusText.Foreground = HexBrush("#F87171");
                    settingsStatusText.Text = "保存失败：" + err;
                }
                RefreshAllUi();
            };
            var launchEphBtn = MakeButton("临时实机（创建两个本地标准账户 · UAC）", "#0F766E", "#FFFFFF");
            launchEphBtn.Click += (s, e) => ElevateIntoMode("--live-ephemeral", true);
            var launchPerBtn = MakeButton("以此设置启动长期双空间 (UAC)", "#2563EB", "#FFFFFF");
            launchPerBtn.Click += (s, e) => StartPersistentModeWithConfirm();
            var uninstallBtn = MakeButton("彻底卸载并清理长期空间 (UAC)", "#991B1B", "#FFFFFF");
            uninstallBtn.Click += (s, e) => {
                var c1 = MessageBox.Show(
                    "此操作将停止全部空间、删除本地 DPAPI 密钥库与程序暂存缓存，并删除所配置的长期标准账户及其隔离资料目录。\n宿主自身账户、宿主机安装版 Claude 与宿主设置不受影响。\n\n确定要彻底清理吗？",
                    "确认卸载长期双空间", MessageBoxButton.YesNo, MessageBoxImage.Warning);
                if (c1 != MessageBoxResult.Yes) return;
                ElevateIntoMode("--uninstall-persistent", false);
            };
            ops.Children.Add(saveAllBtn);
            ops.Children.Add(launchEphBtn);
            ops.Children.Add(launchPerBtn);
            ops.Children.Add(uninstallBtn);
            stack.Children.Add(ops);

            settingsStatusText = new TextBlock { Foreground = HexBrush("#93C5FD"), FontSize = 12, TextWrapping = TextWrapping.Wrap };
            stack.Children.Add(settingsStatusText);
            scroll.Content = stack;
            return scroll;
        }

        Border BuildSpaceSettingBox(string header, string accentHex, SpaceProfileConfig cfg, out TextBox acctBox, out ComboBox langCombo, out ComboBox tzCombo) {
            var b = new Border { Background = HexBrush("#0F172A"), BorderBrush = HexBrush(accentHex), BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(6), Padding = new Thickness(10) };
            var sp = new StackPanel();
            sp.Children.Add(new TextBlock { Text = header, Foreground = HexBrush("#F8FAFC"), FontWeight = FontWeights.Bold, Margin = new Thickness(0, 0, 0, 8) });

            sp.Children.Add(new TextBlock { Text = "Windows 隔离标准账户名（仅属 Users 组）：", Foreground = HexBrush("#94A3B8"), FontSize = 11.5 });
            acctBox = new TextBox {
                Text = cfg.LocalAccountName, Padding = new Thickness(6, 4, 6, 4), Margin = new Thickness(0, 2, 0, 8),
                Background = HexBrush("#1E293B"), Foreground = MediaBrushes.White, BorderBrush = HexBrush("#475569"),
                IsReadOnly = (engine.SessionMode == LiveSessionMode.EphemeralLab)
            };
            sp.Children.Add(acctBox);

            var row = new Grid();
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(10) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

            var lStack = new StackPanel();
            lStack.Children.Add(new TextBlock { Text = "界面 / 请求语言：", Foreground = HexBrush("#94A3B8"), FontSize = 11.5 });
            langCombo = new ComboBox { Margin = new Thickness(0, 2, 0, 0), IsEditable = true };
            foreach (string l in new[] { "zh-CN", "en-US", "ja-JP" }) langCombo.Items.Add(l);
            langCombo.Text = cfg.UiLanguage;
            lStack.Children.Add(langCombo);
            Grid.SetColumn(lStack, 0); row.Children.Add(lStack);

            var tStack = new StackPanel();
            tStack.Children.Add(new TextBlock { Text = "渲染器 / 子进程时区：", Foreground = HexBrush("#94A3B8"), FontSize = 11.5 });
            tzCombo = new ComboBox { Margin = new Thickness(0, 2, 0, 0), IsEditable = true };
            foreach (string tz in new[] { "Asia/Shanghai", "America/Los_Angeles", "America/New_York", "Asia/Tokyo", "Europe/London", "UTC" }) tzCombo.Items.Add(tz);
            tzCombo.Text = cfg.RendererTimezone;
            tStack.Children.Add(tzCombo);
            Grid.SetColumn(tStack, 2); row.Children.Add(tStack);

            sp.Children.Add(row);
            b.Child = sp;
            return b;
        }

        bool ReadUpstreamForm(out int port) {
            int.TryParse(upstreamPortBox.Text.Trim(), out port); // 0 is rejected, including blank or malformed input.
            string error;
            if (StudioConfigStore.ValidateUpstream(upstreamHostBox.Text, port, false, out error)) return true;
            if (settingsStatusText != null) {
                settingsStatusText.Text = "设置未保存。" + error;
                settingsStatusText.Foreground = HexBrush("#F87171");
            }
            MessageBox.Show(error + " 本次代理设置未应用，原配置保持不变。", "设置检查", MessageBoxButton.OK, MessageBoxImage.Warning);
            return false;
        }

        bool ApplyUpstreamForm(int port) {
            string error;
            if (engine.ConfigureUpstreamMode(upstreamHostBox.Text, port, liveForwardCheck.IsChecked == true, false, out error))
                return true;
            MessageBox.Show(error + " 本次代理设置未应用，原配置保持不变。", "设置检查", MessageBoxButton.OK, MessageBoxImage.Warning);
            return false;
        }

        bool ApplySettingsFormToEngine() {
            int port;
            if (!ReadUpstreamForm(out port)) return false;
            string[] parsed = null;
            bool strictOn = strictAllowlistCheck != null && strictAllowlistCheck.IsChecked == true;
            if (allowlistBox != null) {
                string badDomain;
                parsed = StudioConfigStore.ParseDomainAllowlistCsv(allowlistBox.Text, out badDomain);
                if (badDomain != null) {
                    MessageBox.Show("严格域名白名单包含非法项（请只填裸域名后缀，不能含网址、端口、通配符或凭据）：" + badDomain, "设置检查", MessageBoxButton.OK, MessageBoxImage.Warning);
                    return false;
                }
                if (strictOn && (parsed == null || parsed.Length == 0)) {
                    MessageBox.Show("启用严格域名白名单时，至少需要保留一个合法域名后缀。", "设置检查", MessageBoxButton.OK, MessageBoxImage.Warning);
                    return false;
                }
            }
            if (claudeExeBox != null) engine.CustomClaudeExePath = claudeExeBox.Text.Trim();
            if (defaultDenyCheck != null) engine.EnableDriveRootDefaultDeny = defaultDenyCheck.IsChecked == true;
            if (blockTelemetryCheck != null) engine.BlockThirdPartyTelemetry = blockTelemetryCheck.IsChecked == true;
            if (allowlistBox != null) {
                engine.StrictDomainAllowlistCsv = parsed != null && parsed.Length > 0
                    ? string.Join(",", parsed)
                    : StudioUserConfig.DefaultStrictDomainAllowlistCsv;
                engine.EnableStrictDomainAllowlist = strictOn;
            } else if (strictAllowlistCheck != null) {
                engine.EnableStrictDomainAllowlist = strictAllowlistCheck.IsChecked == true;
            }
            if (acctABox != null && langACombo != null && tzACombo != null) {
                engine.UpdateSpacePreferences(SpaceId.A, acctABox.Text, langACombo.Text, tzACombo.Text);
            }
            if (acctBBox != null && langBCombo != null && tzBCombo != null) {
                engine.UpdateSpacePreferences(SpaceId.B, acctBBox.Text, langBCombo.Text, tzBCombo.Text);
            }
            return ApplyUpstreamForm(port);
        }

        UIElement BuildOAuthCallbackTab() {
            var stack = new StackPanel { Margin = new Thickness(12) };
            var banner = new Border { Background = HexBrush("#1E3A5F"), CornerRadius = new CornerRadius(6), Padding = new Thickness(10, 8, 10, 8), Margin = new Thickness(0, 0, 0, 10) };
            banner.Child = new TextBlock {
                Text = "Windows 全局 claude:// 协议注册无法区分 Space A 与 Space B。在浏览器完成登录后，复制完整 claude:// 回调地址并点击下方目标空间按钮，控制台将直接把回调注入对应空间的 PSEC 1.1 容器内（日志自动脱敏 code/state/token）。",
                Foreground = HexBrush("#BFDBFE"), FontSize = 12, TextWrapping = TextWrapping.Wrap
            };
            stack.Children.Add(banner);

            stack.Children.Add(new TextBlock { Text = "粘贴 claude:// 回调 URL：", Foreground = HexBrush("#CBD5E1"), FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 4) });
            oauthUrlBox = new TextBox {
                IsUndoEnabled = false,
                Text = "", Padding = new Thickness(8, 6, 8, 6), Margin = new Thickness(0, 0, 0, 10),
                Background = HexBrush("#0F172A"), Foreground = MediaBrushes.White, BorderBrush = HexBrush("#475569"),
                FontFamily = new System.Windows.Media.FontFamily("Consolas"), FontSize = 12
            };
            stack.Children.Add(oauthUrlBox);

            var btnRow = new WrapPanel { Margin = new Thickness(0, 0, 0, 8) };
            var sendA = MakeButton("定向投递至 Space A 容器", "#2563EB", "#FFFFFF");
            sendA.Click += (s, e) => DispatchOAuthTo(SpaceId.A);
            var sendB = MakeButton("定向投递至 Space B 容器", "#D97706", "#FFFFFF");
            sendB.Click += (s, e) => DispatchOAuthTo(SpaceId.B);
            var clearBtn = MakeButton("清空输入", "#475569", "#FFFFFF");
            clearBtn.Click += (s, e) => { oauthUrlBox.Text = ""; oauthStatusText.Text = ""; };
            btnRow.Children.Add(sendA);
            btnRow.Children.Add(sendB);
            btnRow.Children.Add(clearBtn);
            stack.Children.Add(btnRow);

            oauthStatusText = new TextBlock { Foreground = HexBrush("#93C5FD"), FontSize = 12, TextWrapping = TextWrapping.Wrap };
            stack.Children.Add(oauthStatusText);
            return stack;
        }

        void DispatchOAuthTo(SpaceId id) {
            int pid; string msg;
            string url = oauthUrlBox.Text;
            oauthUrlBox.Clear();
            bool ok = engine.DeliverOAuthCallback(id, url, out pid, out msg);
            oauthStatusText.Foreground = HexBrush(ok ? "#34D399" : "#F87171");
            oauthStatusText.Text = string.Format("[{0}] {1}", ok ? "OK" : "BLOCKED", msg);
        }

        UIElement BuildProjectsTab() {
            var grid = new Grid { Margin = new Thickness(12) };
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });

            var addBar = new DockPanel { Margin = new Thickness(0, 0, 0, 8) };
            var addBtn = MakeButton("注册并赋 Space A 写权", "#2563EB", "#FFFFFF");
            addBtn.Click += (s, e) => {
                string aclNote;
                var r = engine.RegisterProjectAndSyncAcl(SpaceId.A, projectPathBox.Text, ProjectAccessMode.ReadWrite, out aclNote);
                projectStatusText.Text = string.Format("[{0}] {1}{2}", r.Code, r.Message, string.IsNullOrEmpty(aclNote) ? "" : (" | " + aclNote));
                RefreshAllUi();
            };
            var browseDirBtn = MakeButton("浏览目录...", "#334155", "#FFFFFF");
            browseDirBtn.Click += (s, e) => {
                using (var dlg = new Forms.FolderBrowserDialog { Description = "选择要授权给双空间的项目目录" }) {
                    if (dlg.ShowDialog() == Forms.DialogResult.OK) projectPathBox.Text = dlg.SelectedPath;
                }
            };
            DockPanel.SetDock(addBtn, Dock.Right);
            DockPanel.SetDock(browseDirBtn, Dock.Right);
            addBar.Children.Add(addBtn);
            addBar.Children.Add(browseDirBtn);
            projectPathBox = new TextBox {
                Text = Environment.CurrentDirectory, Padding = new Thickness(6, 4, 6, 4), Margin = new Thickness(0, 0, 8, 0),
                Background = HexBrush("#0F172A"), Foreground = MediaBrushes.White, BorderBrush = HexBrush("#475569")
            };
            addBar.Children.Add(projectPathBox);
            Grid.SetRow(addBar, 0);
            grid.Children.Add(addBar);

            projectListBox = new ListBox {
                Background = HexBrush("#0F172A"), Foreground = HexBrush("#E2E8F0"),
                BorderBrush = HexBrush("#334155"), FontFamily = new System.Windows.Media.FontFamily("Consolas"), FontSize = 12
            };
            Grid.SetRow(projectListBox, 1);
            grid.Children.Add(projectListBox);

            var opBar = new WrapPanel { Margin = new Thickness(0, 8, 0, 4) };
            var bRo = MakeButton("Space B 挂载只读", "#334155", "#FFFFFF");
            bRo.Click += (s, e) => {
                string aclNote;
                var r = engine.RegisterProjectAndSyncAcl(SpaceId.B, projectPathBox.Text, ProjectAccessMode.ReadOnly, out aclNote);
                projectStatusText.Text = string.Format("[{0}] {1}{2}", r.Code, r.Message, string.IsNullOrEmpty(aclNote) ? "" : (" | " + aclNote));
                RefreshAllUi();
            };
            var bRwConflict = MakeButton("测试并发给 B 写权 (冲突检测)", "#991B1B", "#FFFFFF");
            bRwConflict.Click += (s, e) => {
                string aclNote;
                var r = engine.RegisterProjectAndSyncAcl(SpaceId.B, projectPathBox.Text, ProjectAccessMode.ReadWrite, out aclNote);
                projectStatusText.Text = string.Format("[{0}] {1}", r.Code, r.Message);
                RefreshAllUi();
            };
            var handoffB = MakeButton("受控交接写权 → Space B", "#D97706", "#FFFFFF");
            handoffB.Click += (s, e) => {
                string aclNote;
                var r = engine.HandoffProjectWriterAndSyncAcl(projectPathBox.Text, SpaceId.B, out aclNote);
                projectStatusText.Text = string.Format("[{0}] {1}{2}", r.Code, r.Message, string.IsNullOrEmpty(aclNote) ? "" : (" | " + aclNote));
                RefreshAllUi();
            };
            var handoffA = MakeButton("受控交接写权 → Space A", "#2563EB", "#FFFFFF");
            handoffA.Click += (s, e) => {
                string aclNote;
                var r = engine.HandoffProjectWriterAndSyncAcl(projectPathBox.Text, SpaceId.A, out aclNote);
                projectStatusText.Text = string.Format("[{0}] {1}{2}", r.Code, r.Message, string.IsNullOrEmpty(aclNote) ? "" : (" | " + aclNote));
                RefreshAllUi();
            };
            opBar.Children.Add(bRo);
            opBar.Children.Add(bRwConflict);
            opBar.Children.Add(handoffB);
            opBar.Children.Add(handoffA);
            projectStatusText = new TextBlock { Foreground = HexBrush("#93C5FD"), VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(8, 0, 0, 0) };
            opBar.Children.Add(projectStatusText);
            Grid.SetRow(opBar, 2);
            grid.Children.Add(opBar);

            var tplBorder = new Border { Background = HexBrush("#0F172A"), BorderBrush = HexBrush("#334155"), BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(6), Padding = new Thickness(10), Margin = new Thickness(0, 8, 0, 0) };
            var tplStack = new StackPanel();
            templateOptInCheck = new CheckBox { Content = "手动启用只读静态模板单向同步（默认关闭；系统硬拦截 .credentials.json / .claude.json / 会话目录）", Foreground = HexBrush("#CBD5E1"), IsChecked = false };
            tplStack.Children.Add(templateOptInCheck);
            var tplRow = new DockPanel { Margin = new Thickness(0, 6, 0, 0) };
            var syncBtn = MakeButton("测试同步校验", "#334155", "#FFFFFF");
            syncBtn.Click += (s, e) => {
                string outDir = Path.Combine(Path.GetTempPath(), "ClaudeStudioStaticTplCheck");
                var res = ProjectLeaseManager.SyncReadOnlyStaticTemplate(templateSourceBox.Text, outDir, templateOptInCheck.IsChecked == true);
                templateStatusText.Text = string.Format("[{0}] {1}", res.Code, res.Message);
            };
            var browseTplBtn = MakeButton("浏览文件...", "#334155", "#FFFFFF");
            browseTplBtn.Click += (s, e) => {
                var dlg = new Forms.OpenFileDialog { Title = "选择只读静态模板文件 (如 CLAUDE.md)" };
                if (dlg.ShowDialog() == Forms.DialogResult.OK) templateSourceBox.Text = dlg.FileName;
            };
            DockPanel.SetDock(syncBtn, Dock.Right);
            DockPanel.SetDock(browseTplBtn, Dock.Right);
            tplRow.Children.Add(syncBtn);
            tplRow.Children.Add(browseTplBtn);
            templateSourceBox = new TextBox { Text = "", Padding = new Thickness(6, 3, 6, 3), Margin = new Thickness(0, 0, 8, 0), Background = HexBrush("#1E293B"), Foreground = MediaBrushes.White, BorderBrush = HexBrush("#475569") };
            tplRow.Children.Add(templateSourceBox);
            tplStack.Children.Add(tplRow);
            templateStatusText = new TextBlock { Foreground = HexBrush("#94A3B8"), FontSize = 11.5, Margin = new Thickness(0, 4, 0, 0) };
            tplStack.Children.Add(templateStatusText);
            tplBorder.Child = tplStack;
            Grid.SetRow(tplBorder, 3);
            grid.Children.Add(tplBorder);

            return grid;
        }

        UIElement BuildHandoffTab() {
            var grid = new Grid { Margin = new Thickness(12) };
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

            var banner = new Border { Background = HexBrush("#1E3A5F"), CornerRadius = new CornerRadius(6), Padding = new Thickness(10, 6, 10, 6), Margin = new Thickness(0, 0, 0, 8) };
            banner.Child = new TextBlock {
                Text = "安全声明：原生聊天记录、OAuth 凭据与 Account/Org UUID 按 OS 标准账户物理隔离，不跨号迁移。仅通过人工审阅的纯文本 HANDOFF.md 交接项目任务。",
                Foreground = HexBrush("#BFDBFE"), FontSize = 12, TextWrapping = TextWrapping.Wrap
            };
            Grid.SetRow(banner, 0);
            grid.Children.Add(banner);

            var form = new StackPanel { Margin = new Thickness(0, 0, 0, 8) };
            var row1 = new WrapPanel { Margin = new Thickness(0, 0, 0, 6) };
            handoffDirCombo = new ComboBox { Width = 180, Margin = new Thickness(0, 0, 8, 0) };
            handoffDirCombo.Items.Add("Space A -> Space B");
            handoffDirCombo.Items.Add("Space B -> Space A");
            handoffDirCombo.SelectedIndex = 0;
            row1.Children.Add(handoffDirCombo);

            var genBtn = MakeButton("生成脱敏 HANDOFF.md", "#2563EB", "#FFFFFF");
            genBtn.Click += (s, e) => {
                SpaceId from = handoffDirCombo.SelectedIndex == 0 ? SpaceId.A : SpaceId.B;
                SpaceId to = from == SpaceId.A ? SpaceId.B : SpaceId.A;
                handoffPreviewBox.Text = HandoffGenerator.BuildSanitizedBrief(projectPathBox.Text, from, to, handoffSummaryBox.Text, handoffNextBox.Text);
            };
            var copyBtn = MakeButton("复制到剪贴板", "#334155", "#FFFFFF");
            copyBtn.Click += (s, e) => { if (!string.IsNullOrEmpty(handoffPreviewBox.Text)) Clipboard.SetText(handoffPreviewBox.Text); };
            row1.Children.Add(genBtn);
            row1.Children.Add(copyBtn);
            form.Children.Add(row1);

            handoffSummaryBox = new TextBox { Text = "已完成本阶段功能开发与单测", Padding = new Thickness(6, 4, 6, 4), Margin = new Thickness(0, 0, 0, 4), Background = HexBrush("#0F172A"), Foreground = MediaBrushes.White, BorderBrush = HexBrush("#475569") };
            handoffNextBox = new TextBox { Text = "请在目标空间新会话中阅读 git diff 后继续审查", Padding = new Thickness(6, 4, 6, 4), Background = HexBrush("#0F172A"), Foreground = MediaBrushes.White, BorderBrush = HexBrush("#475569") };
            form.Children.Add(handoffSummaryBox);
            form.Children.Add(handoffNextBox);
            Grid.SetRow(form, 1);
            grid.Children.Add(form);

            handoffPreviewBox = new TextBox {
                IsReadOnly = true, AcceptsReturn = true, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                TextWrapping = TextWrapping.Wrap, Background = HexBrush("#0F172A"), Foreground = HexBrush("#E2E8F0"),
                BorderBrush = HexBrush("#334155"), FontFamily = new System.Windows.Media.FontFamily("Consolas"), FontSize = 12, Padding = new Thickness(8)
            };
            Grid.SetRow(handoffPreviewBox, 2);
            grid.Children.Add(handoffPreviewBox);
            return grid;
        }

        UIElement BuildDiagnosticsTab() {
            var grid = new Grid { Margin = new Thickness(12) };
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

            var bar = new WrapPanel { Margin = new Thickness(0, 0, 0, 8) };
            var refreshBtn = MakeButton("刷新配置与启动参数", "#334155", "#FFFFFF");
            refreshBtn.Click += (s, e) => RefreshAllUi();
            var exportBtn = MakeButton("导出脱敏诊断包 (JSON)", "#047857", "#FFFFFF");
            exportBtn.Click += (s, e) => {
                string json = engine.BuildSanitizedDiagnosticJson();
                string path = Path.Combine(Path.GetTempPath(), "claude-studio-sanitized-diag-" + DateTime.UtcNow.ToString("yyyyMMdd-HHmmss") + ".json");
                File.WriteAllText(path, json, new UTF8Encoding(false));
                MessageBox.Show("已导出脱敏诊断包：\n" + path, "导出完成", MessageBoxButton.OK, MessageBoxImage.Information);
            };
            bar.Children.Add(refreshBtn);
            bar.Children.Add(exportBtn);
            Grid.SetRow(bar, 0);
            grid.Children.Add(bar);

            localeMatrixBox = new TextBox {
                IsReadOnly = true, AcceptsReturn = true, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                TextWrapping = TextWrapping.Wrap,
                Background = HexBrush("#0F172A"), Foreground = HexBrush("#E2E8F0"), BorderBrush = HexBrush("#334155"),
                FontFamily = new System.Windows.Media.FontFamily("Consolas"), FontSize = 12, Padding = new Thickness(10)
            };
            Grid.SetRow(localeMatrixBox, 1);
            grid.Children.Add(localeMatrixBox);
            return grid;
        }

        UIElement BuildAuditTab() {
            var grid = new Grid { Margin = new Thickness(12) };
            auditLogBox = new TextBox {
                IsReadOnly = true, AcceptsReturn = true, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                Background = HexBrush("#0F172A"), Foreground = HexBrush("#CBD5E1"), BorderBrush = HexBrush("#334155"),
                FontFamily = new System.Windows.Media.FontFamily("Consolas"), FontSize = 11.5, Padding = new Thickness(8)
            };
            grid.Children.Add(auditLogBox);
            return grid;
        }

        static Button MakeButton(string text, string bgHex, string fgHex) {
            return new Button {
                Content = text,
                Background = HexBrush(bgHex),
                Foreground = HexBrush(fgHex),
                BorderThickness = new Thickness(0),
                Padding = new Thickness(10, 5, 10, 5),
                Margin = new Thickness(0, 0, 6, 4),
                Cursor = System.Windows.Input.Cursors.Hand
            };
        }

        public void RefreshTelemetryOnly() {
            string modeTag = engine.LiveForwardUpstream ? "实转发" : "零外网演练";
            var lp = engine.LastUpstreamProbe;
            string reasonTag = (!engine.UpstreamHealthy && lp != null && !string.IsNullOrEmpty(lp.Reason) && lp.Reason != "not-probed")
                ? (" · " + lp.Reason)
                : "";
            upstreamBadge.Text = engine.UpstreamHealthy
                ? string.Format("● 上游在线 ({0}:{1} · {2})", engine.UpstreamHost, engine.UpstreamPort, modeTag)
                : string.Format("● 上游离线 ({0}:{1} · {2}{3})", engine.UpstreamHost, engine.UpstreamPort, modeTag, reasonTag);
            upstreamBadge.Foreground = HexBrush(engine.UpstreamHealthy ? "#10B981" : "#F59E0B");
            var host = engine.LastHostProbe;
            hostBadge.Text = host == null ? "宿主未检测" : string.Format("宿主 {0} UTC · 回环{1} · 解析{2}",
                host.CheckedUtc.Substring(11, 8), host.LoopbackTcp ? "通过" : "失败", host.PublicDns ? "通过" : "失败");
            hostBadge.ToolTip = (host == null ? "" : host.CheckedUtc + "\n") +
                "仅检测新建本机回环连接和域名解析。公网连接和已有连接未检测。";
            hostBadge.Foreground = HexBrush(host == null ? "#94A3B8" : host.Passed ? "#10B981" : "#EF4444");

            foreach (SpaceId id in new[] { SpaceId.A, SpaceId.B }) {
                var cfg = engine.GetConfig(id);
                var snap = engine.GetSnapshot(id);
                var ui = cardUi[id];
                var launched = snap.LaunchLocale;
                bool pending = launched != null && (launched.UiLanguage != cfg.UiLanguage || launched.Timezone != cfg.RendererTimezone);
                ui.TitleText.Text = string.Format("{0} · {1} · {2}{3}", cfg.DisplayName,
                    launched == null ? cfg.UiLanguage : launched.UiLanguage, launched == null ? cfg.RendererTimezone : launched.Timezone,
                    pending ? " · 待重开" : "");
                if (engine.IsLiveBackend)
                    ui.SubTitleText.Text = string.Format("OS 标准账户 {0}  ·  {1}  ·  资料物理隔离", cfg.LocalAccountName, ui.HotkeyText);

                string pillLabel; string pillBg;
                switch (snap.State) {
                    case SpaceNetworkState.ProxyOnline: pillLabel = "仅代理放行"; pillBg = "#059669"; break;
                    case SpaceNetworkState.ColdBlocked: pillLabel = "冷封网 (零放行)"; pillBg = "#D97706"; break;
                    case SpaceNetworkState.FaultCutoff: pillLabel = "已断流 (静态封网)"; pillBg = "#DC2626"; break;
                    case SpaceNetworkState.RollingBack: pillLabel = "回滚中"; pillBg = "#6366F1"; break;
                    default: pillLabel = "已停止"; pillBg = "#475569"; break;
                }
                ui.StatePill.Text = pillLabel;
                ui.StatePillBorder.Background = HexBrush(pillBg);
                ui.SidText.Text = "PSEC Container SID: " + snap.ContainerSid;
                ui.WfpText.Text = string.Format("WFP: StaticBlock={0} | DynamicE={1} | 权重={2} | 清单={3}",
                    snap.StaticBlockActive ? "ON(4)" : "OFF", snap.DynamicExceptionOpen ? "OPEN" : "CLOSED",
                    snap.WfpSublayerWeight, snap.WfpManifestSha256Prefix12);
                var pStats = engine.GetEmbeddedProxyStats(id);
                string proxyExtra = pStats != null
                    ? string.Format(" | 代理命中={0} (活跃隧道={1})", pStats.TotalConnections, pStats.ActiveTunnels)
                    : "";
                ui.PortDnsText.Text = string.Format("专用入口: {0}{1} | 系统 DNS 代发: {2} | PID: {3}",
                    snap.ProxyPort > 0 ? ("127.0.0.1:" + snap.ProxyPort) : "(未分配)", proxyExtra,
                    snap.DnsSendCount.HasValue ? snap.DnsSendCount.Value.ToString() : "未检测", snap.Pid);
                ui.NoteText.Text = snap.LastNote;
                if (!engine.IsLiveBackend) {
                    ui.NetworkState.Text = "网络演练 · " + pillLabel;
                    ui.NetworkBlocked = snap.State == SpaceNetworkState.FaultCutoff || snap.State == SpaceNetworkState.ColdBlocked;
                }
            }
            if (!engine.IsLiveBackend) RefreshMailbox();
        }

        public void RefreshAllUi() {
            RefreshTelemetryOnly();

            projectListBox.Items.Clear();
            foreach (var p in engine.Leases.ListProjects()) {
                projectListBox.Items.Add(string.Format("{0,-22} | Writer={1,-4} | A_RO={2,-5} | B_RO={3,-5} | {4}",
                    p.DisplayName, p.WriterSpace, p.SpaceAReadOnly, p.SpaceBReadOnly, p.CanonicalPath));
            }

            var sb = new StringBuilder();
            sb.AppendLine("下次启动配置 · 客户端语言、时区、请求头及子进程环境未实测");
            foreach (var space in new[] { SpaceId.A, SpaceId.B }) {
                var snap = engine.GetSnapshot(space);
                var cfg = snap.LocaleReadings;
                var launch = snap.LaunchLocale;
                sb.AppendLine("空间 " + space);
                sb.AppendLine(string.Format("  界面语言配置 {0}　预期请求语言 {1}", cfg.WindowLanguage, cfg.RequestAcceptLanguage));
                sb.AppendLine(string.Format("  配置时区 {0}　按规则换算 {1}", cfg.RendererTimezone, cfg.RendererRefUtcFormatted));
                sb.AppendLine(string.Format("  子进程配置 LANG={0}　TZ={1}", cfg.ChildLangEnv, cfg.ChildTzEnv));
                sb.AppendLine(launch == null ? "  本次实机启动参数未记录" :
                    string.Format("  本次实机启动参数 --lang={0}　LANG={1}　TZ={2}", launch.UiLanguage, launch.Lang, launch.Timezone));
            }
            var native = NativeTimezoneHelper.ReadWin32NativeTimezone();
            sb.AppendLine(string.Format("Windows 原生时区（宿主共享） Bias={0}min　标准时间 {1}　夏令时间 {2}",
                native.BiasMinutes, native.StandardName, native.DaylightName));
            localeMatrixBox.Text = sb.ToString();

            var logSb = new StringBuilder();
            var entries = engine.GetAuditLog();
            for (int i = entries.Count - 1; i >= 0; i--) {
                var e = entries[i];
                logSb.AppendLine(string.Format("[{0}] [{1,-15}] [{2,-6}] {3}", e.Utc, e.Category, e.Space, e.Message));
            }
            auditLogBox.Text = logSb.ToString();
        }
    }
}
