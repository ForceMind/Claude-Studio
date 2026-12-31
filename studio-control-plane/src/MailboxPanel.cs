using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;

namespace ClaudeStudio.ControlPlane {
    public sealed partial class MainWindow {
        TabItem mailboxTab;
        SpaceId selectedMailbox = SpaceId.A;
        readonly Dictionary<SpaceId, Button> folders = new Dictionary<SpaceId, Button>();
        TextBlock mailTitle, mailAddress, mailDescription, mailWarning;
        StackPanel mailActions;
        PreviewMailbox renderedMailbox;
        MailView renderedView;
        SpaceId renderedId;
        readonly Dictionary<SpaceId, TextBlock> folderStates = new Dictionary<SpaceId, TextBlock>();

        // Static markup only. Mail text and URLs are never parsed as XAML.
        static readonly ControlTemplate MailButtonTemplate = (ControlTemplate)System.Windows.Markup.XamlReader.Parse(@"
            <ControlTemplate xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation' TargetType='Button'>
              <Border CornerRadius='5' Background='{TemplateBinding Background}' Padding='{TemplateBinding Padding}'
                      BorderBrush='{TemplateBinding BorderBrush}' BorderThickness='{TemplateBinding BorderThickness}'>
                <ContentPresenter HorizontalAlignment='{TemplateBinding HorizontalContentAlignment}' VerticalAlignment='Center'/>
              </Border>
              <ControlTemplate.Triggers>
                <Trigger Property='IsMouseOver' Value='True'><Setter Property='Opacity' Value='0.85'/></Trigger>
                <Trigger Property='IsPressed' Value='True'><Setter Property='Opacity' Value='0.7'/></Trigger>
                <Trigger Property='IsEnabled' Value='False'><Setter Property='Opacity' Value='0.55'/></Trigger>
              </ControlTemplate.Triggers>
            </ControlTemplate>");

        static void StylePreviewTabs(TabControl tabs) {
            var template = (ControlTemplate)System.Windows.Markup.XamlReader.Parse(@"
                <ControlTemplate xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation' TargetType='TabItem'>
                  <Border Name='TabBorder' Background='#0F172A' Padding='18,10' BorderThickness='0,0,0,3' BorderBrush='#334155'>
                    <TextBlock Name='Caption' Text='{TemplateBinding Header}' Foreground='#E2E8F0' FontSize='15'/>
                  </Border>
                  <ControlTemplate.Triggers>
                    <Trigger Property='IsSelected' Value='True'>
                      <Setter TargetName='TabBorder' Property='BorderBrush' Value='#68B7FF'/>
                      <Setter TargetName='Caption' Property='Foreground' Value='#68B7FF'/>
                      <Setter TargetName='Caption' Property='FontWeight' Value='Bold'/>
                    </Trigger>
                    <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='Caption' Property='Foreground' Value='#A1D3FF'/></Trigger>
                  </ControlTemplate.Triggers>
                </ControlTemplate>");
            string[] labels = { "空间与代理设置", "项目权限", "邮箱与登录", "项目交接", "诊断", "日志" };
            for (int i = 0; i < tabs.Items.Count; i++) {
                var item = (TabItem)tabs.Items[i];
                item.ToolTip = item.Header;
                item.Header = labels[i];
                item.Template = template;
            }
        }

        static TextBlock MailText(string text, double size, string color) {
            return new TextBlock {
                Text = text, FontSize = size, Foreground = HexBrush(color),
                TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 0, 0, 8)
            };
        }

        static Button MailButton(string name, string title, SpaceId accent) {
            var b = MakeButton(title, accent == SpaceId.B ? "#FFBF47" : accent == SpaceId.A ? "#2563EB" : "#334155",
                accent == SpaceId.B ? "#0F172A" : "#FFFFFF");
            b.Name = name;
            b.Template = MailButtonTemplate;
            if (accent == SpaceId.None) {
                b.Background = HexBrush("#1E293B");
                b.BorderBrush = HexBrush("#788DA6");
                b.BorderThickness = new Thickness(1);
            }
            b.FontWeight = FontWeights.SemiBold;
            b.FontSize = 14;
            b.Padding = new Thickness(12, 8, 12, 8);
            return b;
        }

        static string MailLabel(MailState state) {
            switch (state) {
                case MailState.Empty: return "未登录";
                case MailState.Checking: return "正在核对";
                case MailState.Sending: return "等待邮件";
                case MailState.Waiting: return "等待确认";
                case MailState.Processing: return "处理中";
                case MailState.SignedIn: return "已登录";
                case MailState.Cancelled: return "已取消";
                case MailState.Expired: return "链接失效";
                case MailState.Unknown: return "未确认";
                case MailState.Failed: return "验证失败";
                default: return "已停止";
            }
        }

        UIElement BuildMailboxPanel() {
            var root = new Grid { Margin = new Thickness(12, 10, 12, 10) };
            root.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(275) });
            root.ColumnDefinitions.Add(new ColumnDefinition());
            var nav = new StackPanel { Margin = new Thickness(0, 0, 18, 0) };
            var heading = MailText("独立邮箱", 19, "#F8FAFC");
            heading.FontWeight = FontWeights.Bold;
            nav.Children.Add(heading);
            foreach (var id in new[] { SpaceId.A, SpaceId.B }) {
                var folder = MailButton("Folder" + id, "", SpaceId.None);
                folder.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                folder.BorderThickness = new Thickness(1);
                folder.Padding = new Thickness(14, 10, 12, 10);
                var row = new DockPanel();
                var badge = new Border { Background = HexBrush(id == SpaceId.A ? "#2984EC" : "#FFBF47"),
                    Width = 34, Height = 34, CornerRadius = new CornerRadius(6), Margin = new Thickness(0, 0, 10, 0),
                    Child = new TextBlock { Text = id.ToString(), FontSize = 19, FontWeight = FontWeights.Bold,
                        Foreground = HexBrush(id == SpaceId.A ? "#FFFFFF" : "#0F172A"),
                        HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center } };
                row.Children.Add(badge);
                var labels = new StackPanel();
                folderStates[id] = new TextBlock { Foreground = HexBrush("#F8FAFC"), FontSize = 15 };
                labels.Children.Add(folderStates[id]);
                labels.Children.Add(new TextBlock { Text = engine.GetConfig(id).SyntheticEmail, Foreground = HexBrush("#CBD5E1"),
                    FontSize = 13, FontWeight = FontWeights.Normal, Margin = new Thickness(0, 3, 0, 0) });
                row.Children.Add(labels);
                folder.Content = row;
                folder.Click += (s, e) => SelectMailbox(id);
                folders[id] = folder;
                nav.Children.Add(folder);
            }
            nav.Children.Add(MailText("数字表示待确认的模拟登录请求", 12, "#B6C5D8"));
            root.Children.Add(nav);
            var pane = new StackPanel { Margin = new Thickness(20, 0, 0, 0) };
            pane.Children.Add(MailText("模拟邮件", 13, "#B6C5D8"));
            mailTitle = MailText("", 22, "#F8FAFC");
            mailTitle.Name = "MailTitle";
            mailTitle.FontWeight = FontWeights.Bold;
            mailAddress = MailText("", 15, "#CBD5E1");
            mailAddress.Name = "MailAddress";
            mailDescription = MailText("", 15, "#F1F5F9");
            mailWarning = MailText("", 14, "#FFAAA4");
            mailWarning.Name = "MailWarning";
            mailWarning.Background = HexBrush("#422936");
            mailWarning.Padding = new Thickness(10);
            mailActions = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 8, 0, 8) };
            pane.Children.Add(mailTitle);
            pane.Children.Add(mailAddress);
            pane.Children.Add(mailDescription);
            pane.Children.Add(mailActions);
            pane.Children.Add(mailWarning);
            var content = new Border { Child = pane, BorderBrush = HexBrush("#475569"), BorderThickness = new Thickness(1, 0, 0, 0) };
            Grid.SetColumn(content, 1);
            root.Children.Add(content);
            return new ScrollViewer { Content = root, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        }

        void SelectMailbox(SpaceId id) {
            selectedMailbox = id;
            mailboxTab.IsSelected = true;
            RefreshMailbox();
        }

        void RefreshMailbox() {
            foreach (var id in new[] { SpaceId.A, SpaceId.B }) {
                var box = engine.Mailbox(id);
                var view = box == null ? new MailView { State = MailState.Stopped } : box.View();
                var cfg = engine.GetConfig(id);
                var card = cardUi[id];
                string label = MailLabel(view.State);
                bool running = view.State != MailState.Stopped;
                string accent = id == SpaceId.A ? "#68B7FF" : "#FFC050";
                card.TitleText.Text = "空间 " + id;
                card.SubTitleText.Text = (cfg.UiLanguage == "zh-CN" ? "简体中文" : cfg.UiLanguage == "en-US" ? "English" : cfg.UiLanguage)
                    + "   /   " + cfg.RendererTimezone + "   ·   " + card.HotkeyText;
                bool recover = view.Offline || card.NetworkBlocked;
                card.Recover.Visibility = recover ? Visibility.Visible : Visibility.Collapsed;
                card.Cut.Visibility = recover ? Visibility.Collapsed : Visibility.Visible;
                card.StatePill.Text = running ? "运行中" : "已停止";
                card.StatePillBorder.Background = HexBrush(running ? "#047857" : "#475569");
                card.MailStatus.Text = cfg.SyntheticEmail + "     ·     " + label;
                card.MailStatus.Foreground = HexBrush(view.State == MailState.SignedIn ? "#70DCA7" : accent);
                card.Twin.Content = running ? "聚焦 " + id + " 窗口" : "启动模拟窗口 " + id;
                var folder = folders[id];
                folderStates[id].Text = "空间 " + id + "     " + (view.State == MailState.Waiting ? "待确认  1" : label);
                folderStates[id].Foreground = HexBrush(view.State == MailState.SignedIn ? "#70DCA7" : "#F8FAFC");
                folder.Background = HexBrush(id != selectedMailbox ? "#1E293B" : id == SpaceId.A ? "#203C60" : "#413527");
                folder.BorderBrush = HexBrush(id == selectedMailbox ? accent : "#334155");
                if (id != selectedMailbox) continue;
                if (renderedId == id && renderedMailbox == box && renderedView != null &&
                    renderedView.State == view.State && renderedView.Link == view.Link && renderedView.Notice == view.Notice) continue;
                renderedId = id;
                renderedMailbox = box;
                renderedView = view;
                RenderMail(id, box, view);
            }
        }

        async void MailAction(Func<Task<bool>> send) {
            var pending = send();
            RefreshMailbox();
            await pending;
            if (IsLoaded) RefreshAllUi();
        }

        void RenderMail(SpaceId id, PreviewMailbox box, MailView view) {
            mailActions.Children.Clear();
            mailTitle.Text = "空间 " + id + " · " + MailLabel(view.State);
            mailAddress.Text = "收件人    " + engine.GetConfig(id).SyntheticEmail;
            mailDescription.Text = "仅使用当前空间的合成邮箱，不会访问真实邮箱。";
            mailWarning.Text = view.Notice ?? "";
            mailWarning.Visibility = string.IsNullOrEmpty(view.Notice) ? Visibility.Collapsed : Visibility.Visible;
            Button button;
            switch (view.State) {
                case MailState.Waiting:
                    mailTitle.Text = "确认登录空间 " + id;
                    mailDescription.Text = "本次登录由空间 " + id + " 发起。链接在发出后 5 分钟内有效。";
                    button = MailButton("Confirm" + id, "确认登录 " + id, id);
                    button.Click += (s, e) => MailAction(() => box.Confirm(view.Link));
                    mailActions.Children.Add(button);
                    button = MailButton("Cancel" + id, "取消", SpaceId.None);
                    button.Click += (s, e) => MailAction(() => box.Cancel(view.Link));
                    break;
                case MailState.SignedIn:
                case MailState.Stopped:
                    mailDescription.Text = view.State == MailState.SignedIn
                        ? "模拟器已核对账户并保存登录状态。"
                        : "请先启动本空间的模拟窗口。旧链接不能用于重开的窗口。";
                    button = MailButton("Return" + id, "返回空间 " + id, SpaceId.None);
                    button.Click += (s, e) => {
                        var target = cardUi[id].Twin;
                        if (view.State == MailState.SignedIn && engine.Mailbox(id) == box && box.View().State == MailState.SignedIn)
                            target.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                        else target.Focus();
                    };
                    break;
                case MailState.Processing:
                case MailState.Sending:
                case MailState.Checking:
                    button = MailButton("Busy" + id, MailLabel(view.State) + "…", SpaceId.None);
                    button.IsEnabled = false;
                    break;
                case MailState.Unknown:
                    button = MailButton("Check" + id, "查看 " + id + " 的状态", id);
                    button.IsEnabled = !view.Offline;
                    button.Click += (s, e) => MailAction(() => box.Check());
                    break;
                default:
                    button = MailButton("Begin" + id, (view.State == MailState.Empty ? "发起登录 " : "重新发起登录 ") + id, id);
                    button.Click += (s, e) => MailAction(() => box.Begin());
                    break;
            }
            mailActions.Children.Add(button);
        }
    }
}
