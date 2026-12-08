import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export const POPUP_PS1_SOURCE = String.raw`param(
  [Parameter(Mandatory = $true)]
  [int]$Port
)

$ErrorActionPreference = 'Stop'
$Token = $env:CB_POPUP_TOKEN
if ([string]::IsNullOrWhiteSpace($Token)) {
  exit 2
}

Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Net.Http

$BaseUrl = "http://127.0.0.1:$Port"
$Http = New-Object System.Net.Http.HttpClient
$Http.Timeout = [TimeSpan]::FromSeconds(120)
$Http.DefaultRequestHeaders.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", $Token)

function Invoke-ApiSync([string]$Method, [string]$Path, [string]$JsonBody = "") {
  if ($Method -eq "GET") {
    $resp = $Http.GetAsync("$BaseUrl$Path").GetAwaiter().GetResult()
  } else {
    $content = New-Object System.Net.Http.StringContent($JsonBody, [System.Text.Encoding]::UTF8, "application/json")
    $resp = $Http.PostAsync("$BaseUrl$Path", $content).GetAwaiter().GetResult()
  }
  $text = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
  if (-not $resp.IsSuccessStatusCode) {
    throw "HTTP $([int]$resp.StatusCode): $text"
  }
  return ($text | ConvertFrom-Json)
}

try {
  $initialState = Invoke-ApiSync "GET" "/state"
} catch {
  exit 1
}

[xml]$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize"
        SizeToContent="Height"
        Width="410"
        MaxHeight="560"
        FontFamily="Microsoft YaHei UI, Segoe UI">
  <Border CornerRadius="10"
          Background="#18181B"
          BorderBrush="#32323A"
          BorderThickness="1"
          Padding="14,12,14,12"
          Margin="6">
    <Border.Effect>
      <DropShadowEffect BlurRadius="14" ShadowDepth="3" Opacity="0.55" Color="#000000"/>
    </Border.Effect>
    <Grid>
      <Grid.RowDefinitions>
        <RowDefinition Height="Auto"/>
        <RowDefinition Height="Auto"/>
        <RowDefinition Height="*"/>
        <RowDefinition Height="Auto"/>
      </Grid.RowDefinitions>

      <!-- Header -->
      <Grid Grid.Row="0" Margin="0,0,0,10">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="Auto"/>
        </Grid.ColumnDefinitions>
        <StackPanel Grid.Column="0" Orientation="Horizontal" VerticalAlignment="Center">
          <TextBlock Text="CodeBuddy 账号与积分" Foreground="#F4F4F5" FontSize="13.5" FontWeight="SemiBold" VerticalAlignment="Center"/>
          <Border x:Name="CountPill" Background="#27272A" CornerRadius="8" Padding="7,2" Margin="8,0,0,0" VerticalAlignment="Center">
            <TextBlock x:Name="CountText" Text="0" Foreground="#A1A1AA" FontSize="11"/>
          </Border>
        </StackPanel>
        <Button x:Name="RefreshBtn" Grid.Column="1" Content="刷新积分" Cursor="Hand" Margin="0,0,6,0"
                Padding="10,4" FontSize="11.5" Foreground="#E4E4E7" Background="#27272A" BorderBrush="#3F3F46" BorderThickness="1">
          <Button.Resources>
            <Style TargetType="Border">
              <Setter Property="CornerRadius" Value="6"/>
            </Style>
          </Button.Resources>
        </Button>
        <Button x:Name="CloseBtn" Grid.Column="2" Content="×" Cursor="Hand"
                Width="24" Height="24" FontSize="14" Foreground="#A1A1AA" Background="Transparent" BorderThickness="0"/>
      </Grid>

      <!-- Feedback Banner -->
      <Border x:Name="Banner" Grid.Row="1" Visibility="Collapsed" CornerRadius="6" Padding="9,6" Margin="0,0,0,10" BorderThickness="1">
        <TextBlock x:Name="BannerText" FontSize="11.5" TextWrapping="Wrap"/>
      </Border>

      <!-- Account List -->
      <ScrollViewer Grid.Row="2" VerticalScrollBarVisibility="Auto" MaxHeight="380">
        <StackPanel x:Name="AccountList"/>
      </ScrollViewer>

      <!-- Footer -->
      <StackPanel Grid.Row="3" Orientation="Vertical" Margin="0,10,0,0">
        <Grid Margin="0,0,0,6">
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="*"/>
            <ColumnDefinition Width="Auto"/>
            <ColumnDefinition Width="Auto"/>
            <ColumnDefinition Width="Auto"/>
          </Grid.ColumnDefinitions>
          <TextBlock x:Name="FooterTime" Grid.Column="0" Text="未扫描" Foreground="#71717A" FontSize="11" VerticalAlignment="Center"/>
          <Button x:Name="AddCnBtn" Grid.Column="1" Content="+国内" Cursor="Hand" Margin="0,0,5,0"
                  Padding="8,4" FontSize="11" Foreground="#93C5FD" Background="#1E293B" BorderBrush="#334155" BorderThickness="1">
            <Button.Resources>
              <Style TargetType="Border">
                <Setter Property="CornerRadius" Value="6"/>
              </Style>
            </Button.Resources>
          </Button>
          <Button x:Name="AddAiBtn" Grid.Column="2" Content="+海外" Cursor="Hand" Margin="0,0,5,0"
                  Padding="8,4" FontSize="11" Foreground="#C4B5FD" Background="#241E38" BorderBrush="#3B315E" BorderThickness="1">
            <Button.Resources>
              <Style TargetType="Border">
                <Setter Property="CornerRadius" Value="6"/>
              </Style>
            </Button.Resources>
          </Button>
          <Button x:Name="RestoreBtn" Grid.Column="3" Content="恢复原账号" Visibility="Collapsed" Cursor="Hand"
                  Padding="8,4" FontSize="11" Foreground="#FDE68A" Background="#3B2B14" BorderBrush="#78501A" BorderThickness="1">
            <Button.Resources>
              <Style TargetType="Border">
                <Setter Property="CornerRadius" Value="6"/>
              </Style>
            </Button.Resources>
          </Button>
        </Grid>
        <StackPanel Orientation="Horizontal" HorizontalAlignment="Right">
          <Button x:Name="ClearCurrentBtn" Content="清除当前账号" Cursor="Hand" Margin="0,0,6,0"
                  Padding="9,4" FontSize="11" Foreground="#FCA5A5" Background="#2E1518" BorderBrush="#7F1D1D" BorderThickness="1">
            <Button.Resources>
              <Style TargetType="Border">
                <Setter Property="CornerRadius" Value="6"/>
              </Style>
            </Button.Resources>
          </Button>
          <Button x:Name="CheckinBtn" Content="每日签到" Cursor="Hand" Margin="0,0,6,0"
                  Padding="9,4" FontSize="11" Foreground="#D4D4D8" Background="#27272A" BorderBrush="#3F3F46" BorderThickness="1">
            <Button.Resources>
              <Style TargetType="Border">
                <Setter Property="CornerRadius" Value="6"/>
              </Style>
            </Button.Resources>
          </Button>
          <Button x:Name="ImportBtn" Content="导入当前" Cursor="Hand"
                  Padding="9,4" FontSize="11" Foreground="#D4D4D8" Background="#27272A" BorderBrush="#3F3F46" BorderThickness="1">
            <Button.Resources>
              <Style TargetType="Border">
                <Setter Property="CornerRadius" Value="6"/>
              </Style>
            </Button.Resources>
          </Button>
        </StackPanel>
      </StackPanel>
    </Grid>
  </Border>
</Window>
'@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$win = [Windows.Markup.XamlReader]::Load($reader)

$CountText = $win.FindName("CountText")
$RefreshBtn = $win.FindName("RefreshBtn")
$CloseBtn = $win.FindName("CloseBtn")
$Banner = $win.FindName("Banner")
$BannerText = $win.FindName("BannerText")
$AccountList = $win.FindName("AccountList")
$FooterTime = $win.FindName("FooterTime")
$AddCnBtn = $win.FindName("AddCnBtn")
$AddAiBtn = $win.FindName("AddAiBtn")
$RestoreBtn = $win.FindName("RestoreBtn")
$ClearCurrentBtn = $win.FindName("ClearCurrentBtn")
$CheckinBtn = $win.FindName("CheckinBtn")
$ImportBtn = $win.FindName("ImportBtn")

$script:busy = $false
$script:hasActiveAccount = $false
$script:loadedAt = [DateTime]::UtcNow
$script:switchButtons = New-Object System.Collections.ArrayList
$script:confirmKey = ""
$script:confirmBtn = $null
$script:confirmDefaultText = ""
$script:confirmTimer = New-Object System.Windows.Threading.DispatcherTimer
$script:confirmTimer.Interval = [TimeSpan]::FromSeconds(4)
$script:confirmTimer.Add_Tick({
  Reset-Confirm
})

function Reset-Confirm {
  $script:confirmTimer.Stop()
  if ($null -ne $script:confirmBtn -and -not [string]::IsNullOrWhiteSpace($script:confirmDefaultText)) {
    $script:confirmBtn.Content = $script:confirmDefaultText
  }
  $script:confirmKey = ""
  $script:confirmBtn = $null
  $script:confirmDefaultText = ""
}

function Invoke-WithConfirm([string]$key, $btn, [string]$defaultText, [string]$confirmText, [ScriptBlock]$onConfirmed) {
  if ($script:confirmKey -eq $key) {
    Reset-Confirm
    & $onConfirmed
    return
  }
  Reset-Confirm
  $script:confirmKey = $key
  $script:confirmBtn = $btn
  $script:confirmDefaultText = $defaultText
  $btn.Content = $confirmText
  $script:confirmTimer.Start()
}

function BrushFromHex([string]$hex) {
  return (New-Object System.Windows.Media.BrushConverter).ConvertFromString($hex)
}

function Format-Num([double]$n) {
  if ([Math]::Abs($n - [Math]::Round($n)) -lt 0.001) {
    return [string][Math]::Round($n)
  }
  return $n.ToString("0.##")
}

function Set-Banner([string]$kind, [string]$msg) {
  if ([string]::IsNullOrWhiteSpace($msg)) {
    $Banner.Visibility = [System.Windows.Visibility]::Collapsed
    return
  }
  $Banner.Visibility = [System.Windows.Visibility]::Visible
  if ($kind -eq "ok") {
    $Banner.Background = BrushFromHex "#132A1E"
    $Banner.BorderBrush = BrushFromHex "#1F5E3B"
    $BannerText.Foreground = BrushFromHex "#86EFAC"
  } elseif ($kind -eq "err") {
    $Banner.Background = BrushFromHex "#2E1518"
    $Banner.BorderBrush = BrushFromHex "#7F1D1D"
    $BannerText.Foreground = BrushFromHex "#FCA5A5"
  } else {
    $Banner.Background = BrushFromHex "#1B2336"
    $Banner.BorderBrush = BrushFromHex "#2C4270"
    $BannerText.Foreground = BrushFromHex "#93C5FD"
  }
  $BannerText.Text = $msg
}

function Set-Busy([bool]$isBusy, [string]$busyHint = "") {
  $script:busy = $isBusy
  $RefreshBtn.IsEnabled = -not $isBusy
  $AddCnBtn.IsEnabled = -not $isBusy
  $AddAiBtn.IsEnabled = -not $isBusy
  $RestoreBtn.IsEnabled = -not $isBusy
  $ClearCurrentBtn.IsEnabled = (-not $isBusy) -and $script:hasActiveAccount
  $CheckinBtn.IsEnabled = -not $isBusy
  $ImportBtn.IsEnabled = -not $isBusy
  foreach ($b in $script:switchButtons) {
    $b.IsEnabled = -not $isBusy
  }
  if ($isBusy -and -not [string]::IsNullOrWhiteSpace($busyHint)) {
    $RefreshBtn.Content = $busyHint
  } else {
    $RefreshBtn.Content = "刷新积分"
  }
}

function Start-AsyncApi([string]$Method, [string]$Path, [string]$JsonBody, [string]$BusyHint, [ScriptBlock]$OnDone) {
  if ($script:busy) { return }
  Set-Busy $true $BusyHint

  if ($Method -eq "GET") {
    $task = $Http.GetAsync("$BaseUrl$Path")
  } else {
    $content = New-Object System.Net.Http.StringContent($JsonBody, [System.Text.Encoding]::UTF8, "application/json")
    $task = $Http.PostAsync("$BaseUrl$Path", $content)
  }

  $timer = New-Object System.Windows.Threading.DispatcherTimer
  $timer.Interval = [TimeSpan]::FromMilliseconds(40)
  $timer.Add_Tick({
    if (-not $task.IsCompleted) { return }
    $timer.Stop()
    try {
      $resp = $task.GetAwaiter().GetResult()
      $text = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
      $parsed = $null
      if (-not [string]::IsNullOrWhiteSpace($text)) {
        $parsed = $text | ConvertFrom-Json
      }
      if (-not $resp.IsSuccessStatusCode) {
        Set-Banner "err" "请求失败: HTTP $([int]$resp.StatusCode)"
      } else {
        & $OnDone $parsed
      }
    } catch {
      Set-Banner "err" "操作异常: $($_.Exception.Message)"
    } finally {
      Set-Busy $false
    }
  }.GetNewClosure())
  $timer.Start()
}

function Render-State($state) {
  Reset-Confirm
  $AccountList.Children.Clear()
  $script:switchButtons.Clear()

  $script:hasActiveAccount = ($null -ne $state -and -not [string]::IsNullOrWhiteSpace([string]$state.activeAccountId))
  $ClearCurrentBtn.IsEnabled = (-not $script:busy) -and $script:hasActiveAccount

  $accounts = @()
  if ($null -ne $state -and $null -ne $state.accounts) {
    $accounts = @($state.accounts)
  }
  $CountText.Text = "$($accounts.Count) 个账号"

  if ($null -ne $state.lastScanAt -and [double]$state.lastScanAt -gt 0) {
    $dt = [DateTimeOffset]::FromUnixTimeMilliseconds([int64]$state.lastScanAt).ToLocalTime()
    $FooterTime.Text = "最近扫描: $($dt.ToString('HH:mm:ss'))"
  } else {
    $FooterTime.Text = "尚未扫描积分"
  }

  if ($null -ne $state -and [bool]$state.hasLoginStash) {
    $RestoreBtn.Visibility = [System.Windows.Visibility]::Visible
  } else {
    $RestoreBtn.Visibility = [System.Windows.Visibility]::Collapsed
  }

  if ($accounts.Count -eq 0) {
    $empty = New-Object System.Windows.Controls.TextBlock
    $empty.Text = "未找到账号，可点击下方「+国内」「+海外」登录新账号或「导入当前」"
    $empty.Foreground = BrushFromHex "#A1A1AA"
    $empty.FontSize = 12
    $empty.TextWrapping = [System.Windows.TextWrapping]::Wrap
    $empty.Margin = New-Object System.Windows.Thickness(4, 12, 4, 12)
    [void]$AccountList.Children.Add($empty)
    return
  }

  foreach ($acc in $accounts) {
    $isActive = [bool]$acc.isActive
    $isInVault = [bool]$acc.isInVault
    $region = [string]$acc.region

    $card = New-Object System.Windows.Controls.Border
    $card.CornerRadius = New-Object System.Windows.CornerRadius(8)
    $card.BorderThickness = New-Object System.Windows.Thickness(1)
    $card.Padding = New-Object System.Windows.Thickness(10, 8, 10, 8)
    $card.Margin = New-Object System.Windows.Thickness(0, 0, 0, 7)
    if ($isActive) {
      $card.Background = BrushFromHex "#182920"
      $card.BorderBrush = BrushFromHex "#22C55E"
    } else {
      $card.Background = BrushFromHex "#202026"
      $card.BorderBrush = BrushFromHex "#2E2E36"
    }

    $grid = New-Object System.Windows.Controls.Grid
    $colLeft = New-Object System.Windows.Controls.ColumnDefinition
    $colLeft.Width = New-Object System.Windows.GridLength(1, [System.Windows.GridUnitType]::Star)
    $colRight = New-Object System.Windows.Controls.ColumnDefinition
    $colRight.Width = [System.Windows.GridLength]::Auto
    [void]$grid.ColumnDefinitions.Add($colLeft)
    [void]$grid.ColumnDefinitions.Add($colRight)

    $left = New-Object System.Windows.Controls.StackPanel
    $left.Orientation = [System.Windows.Controls.Orientation]::Vertical
    [System.Windows.Controls.Grid]::SetColumn($left, 0)

    # Top row: dot + nickname + region pill + plan pill
    $topRow = New-Object System.Windows.Controls.StackPanel
    $topRow.Orientation = [System.Windows.Controls.Orientation]::Horizontal

    $dot = New-Object System.Windows.Controls.TextBlock
    $dot.Text = if ($isActive) { "●" } else { "○" }
    $dot.Foreground = if ($isActive) { BrushFromHex "#4ADE80" } else { BrushFromHex "#71717A" }
    $dot.FontSize = 11
    $dot.Margin = New-Object System.Windows.Thickness(0, 1, 6, 0)
    $dot.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
    [void]$topRow.Children.Add($dot)

    $nameTb = New-Object System.Windows.Controls.TextBlock
    $nameTb.Text = [string]$acc.nickname
    $nameTb.Foreground = BrushFromHex "#F4F4F5"
    $nameTb.FontSize = 13
    $nameTb.FontWeight = [System.Windows.FontWeights]::SemiBold
    $nameTb.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
    [void]$topRow.Children.Add($nameTb)

    $regPill = New-Object System.Windows.Controls.Border
    $regPill.CornerRadius = New-Object System.Windows.CornerRadius(4)
    $regPill.Padding = New-Object System.Windows.Thickness(5, 1, 5, 1)
    $regPill.Margin = New-Object System.Windows.Thickness(7, 0, 0, 0)
    $regPill.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
    $regTb = New-Object System.Windows.Controls.TextBlock
    $regTb.FontSize = 10.5
    if ($region -eq "cn") {
      $regPill.Background = BrushFromHex "#1E3A5F"
      $regTb.Foreground = BrushFromHex "#93C5FD"
      $regTb.Text = "国内"
    } else {
      $regPill.Background = BrushFromHex "#2E2547"
      $regTb.Foreground = BrushFromHex "#C4B5FD"
      $regTb.Text = "海外"
    }
    $regPill.Child = $regTb
    [void]$topRow.Children.Add($regPill)

    if ($null -ne $acc.credits -and -not [string]::IsNullOrWhiteSpace([string]$acc.credits.planName)) {
      $planPill = New-Object System.Windows.Controls.Border
      $planPill.Background = BrushFromHex "#27272A"
      $planPill.CornerRadius = New-Object System.Windows.CornerRadius(4)
      $planPill.Padding = New-Object System.Windows.Thickness(5, 1, 5, 1)
      $planPill.Margin = New-Object System.Windows.Thickness(5, 0, 0, 0)
      $planPill.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
      $planTb = New-Object System.Windows.Controls.TextBlock
      $planTb.Text = [string]$acc.credits.planName
      $planTb.Foreground = BrushFromHex "#D4D4D8"
      $planTb.FontSize = 10.5
      $planPill.Child = $planTb
      [void]$topRow.Children.Add($planPill)
    }

    [void]$left.Children.Add($topRow)

    # Bottom row: credits summary
    $subTb = New-Object System.Windows.Controls.TextBlock
    $subTb.FontSize = 11.5
    $subTb.Margin = New-Object System.Windows.Thickness(16, 3, 6, 0)
    $subTb.TextWrapping = [System.Windows.TextWrapping]::Wrap
    if ($null -eq $acc.credits) {
      $subTb.Text = "$($acc.domain) · 尚未扫描"
      $subTb.Foreground = BrushFromHex "#A1A1AA"
    } elseif ($acc.credits.status -eq "ok") {
      $tot = Format-Num ([double]$acc.credits.total)
      $bas = Format-Num ([double]$acc.credits.baseRemain)
      $bon = Format-Num ([double]$acc.credits.bonusRemain)
      $subTb.Text = "剩余 $tot 分（基础 $bas + 赠送 $bon）"
      if ([double]$acc.credits.total -lt 50) {
        $subTb.Foreground = BrushFromHex "#FCA5A5"
      } else {
        $subTb.Foreground = BrushFromHex "#D4D4D8"
      }
    } else {
      $errMsg = if ([string]::IsNullOrWhiteSpace([string]$acc.credits.error)) { "查询失败" } else { [string]$acc.credits.error }
      $subTb.Text = "$($acc.domain) · $errMsg"
      $subTb.Foreground = BrushFromHex "#FCA5A5"
    }
    [void]$left.Children.Add($subTb)

    [void]$grid.Children.Add($left)

    # Right controls: active badge / Switch button + Remove button
    $rightPanel = New-Object System.Windows.Controls.StackPanel
    $rightPanel.Orientation = [System.Windows.Controls.Orientation]::Horizontal
    $rightPanel.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
    [System.Windows.Controls.Grid]::SetColumn($rightPanel, 1)

    if ($isActive) {
      $activePill = New-Object System.Windows.Controls.Border
      $activePill.Background = BrushFromHex "#14532D"
      $activePill.BorderBrush = BrushFromHex "#22C55E"
      $activePill.BorderThickness = New-Object System.Windows.Thickness(1)
      $activePill.CornerRadius = New-Object System.Windows.CornerRadius(6)
      $activePill.Padding = New-Object System.Windows.Thickness(9, 5, 9, 5)
      $activePill.Margin = New-Object System.Windows.Thickness(0, 0, 5, 0)
      $activePill.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
      $activeTb = New-Object System.Windows.Controls.TextBlock
      $activeTb.Text = "✓ 当前"
      $activeTb.Foreground = BrushFromHex "#86EFAC"
      $activeTb.FontSize = 11.5
      $activeTb.FontWeight = [System.Windows.FontWeights]::SemiBold
      $activePill.Child = $activeTb
      [void]$rightPanel.Children.Add($activePill)
    } else {
      $swBtn = New-Object System.Windows.Controls.Button
      $swBtn.Content = if ($isInVault) { "切换" } else { "未入库" }
      $swBtn.IsEnabled = $isInVault -and (-not $script:busy)
      $swBtn.Cursor = [System.Windows.Input.Cursors]::Hand
      $swBtn.Padding = New-Object System.Windows.Thickness(11, 5, 11, 5)
      $swBtn.Margin = New-Object System.Windows.Thickness(0, 0, 5, 0)
      $swBtn.FontSize = 11.5
      $swBtn.FontWeight = [System.Windows.FontWeights]::SemiBold
      $swBtn.Foreground = BrushFromHex "#FFFFFF"
      $swBtn.Background = if ($isInVault) { BrushFromHex "#2563EB" } else { BrushFromHex "#3F3F46" }
      $swBtn.BorderThickness = New-Object System.Windows.Thickness(0)
      $swBtn.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
      $style = New-Object System.Windows.Style([System.Windows.Controls.Border])
      $style.Setters.Add((New-Object System.Windows.Setter([System.Windows.Controls.Border]::CornerRadiusProperty, (New-Object System.Windows.CornerRadius(6)))))
      [void]$swBtn.Resources.Add([System.Windows.Controls.Border], $style)

      $targetId = [string]$acc.id
      $swBtn.Add_Click({
        Reset-Confirm
        $payload = (@{ accountId = $targetId } | ConvertTo-Json -Compress)
        Start-AsyncApi "POST" "/switch" $payload "切号中…" {
          param($res)
          if ($null -ne $res.state) { Render-State $res.state }
          if ($res.ok) { Set-Banner "ok" "✓ $($res.message)" } else { Set-Banner "err" "$($res.message)" }
        }
      }.GetNewClosure())

      [void]$script:switchButtons.Add($swBtn)
      [void]$rightPanel.Children.Add($swBtn)
    }

    $remLabel = if ($isActive) { "清除" } else { "移除" }
    $remBtn = New-Object System.Windows.Controls.Button
    $remBtn.Content = $remLabel
    $remBtn.IsEnabled = -not $script:busy
    $remBtn.Cursor = [System.Windows.Input.Cursors]::Hand
    $remBtn.Padding = New-Object System.Windows.Thickness(8, 5, 8, 5)
    $remBtn.FontSize = 11
    $remBtn.Foreground = if ($isActive) { BrushFromHex "#FCA5A5" } else { BrushFromHex "#A1A1AA" }
    $remBtn.Background = if ($isActive) { BrushFromHex "#2E1518" } else { BrushFromHex "#27272A" }
    $remBtn.BorderBrush = if ($isActive) { BrushFromHex "#7F1D1D" } else { BrushFromHex "#3F3F46" }
    $remBtn.BorderThickness = New-Object System.Windows.Thickness(1)
    $remBtn.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
    $remStyle = New-Object System.Windows.Style([System.Windows.Controls.Border])
    $remStyle.Setters.Add((New-Object System.Windows.Setter([System.Windows.Controls.Border]::CornerRadiusProperty, (New-Object System.Windows.CornerRadius(6)))))
    [void]$remBtn.Resources.Add([System.Windows.Controls.Border], $remStyle)

    $removeId = [string]$acc.id
    $removeBtnRef = $remBtn
    $removeDefault = $remLabel
    $remBtn.Add_Click({
      Invoke-WithConfirm "remove:$removeId" $removeBtnRef $removeDefault "确认?" {
        $payload = (@{ accountId = $removeId } | ConvertTo-Json -Compress)
        Start-AsyncApi "POST" "/remove" $payload "移除中…" {
          param($res)
          if ($null -ne $res.state) { Render-State $res.state }
          if ($res.ok) { Set-Banner "ok" "✓ $($res.message)" } else { Set-Banner "err" "$($res.message)" }
        }
      }.GetNewClosure()
    }.GetNewClosure())

    [void]$script:switchButtons.Add($remBtn)
    [void]$rightPanel.Children.Add($remBtn)
    [void]$grid.Children.Add($rightPanel)

    $card.Child = $grid
    [void]$AccountList.Children.Add($card)
  }
}

$CloseBtn.Add_Click({ Close-Popup })

$RefreshBtn.Add_Click({
  Set-Banner "info" "正在扫描全部账号积分…"
  Start-AsyncApi "POST" "/scan" "{}" "扫描中…" {
    param($res)
    if ($null -ne $res.state) { Render-State $res.state }
    if ($res.ok) { Set-Banner "ok" "✓ $($res.message)" } else { Set-Banner "err" "$($res.message)" }
  }
})

$CheckinBtn.Add_Click({
  Set-Banner "info" "正在执行全账号每日签到并发送 hi (GLM-5.3-Flash)…"
  Start-AsyncApi "POST" "/checkin" "{}" "签到中…" {
    param($res)
    if ($null -ne $res.state) { Render-State $res.state }
    if ($res.ok) { Set-Banner "ok" "✓ $($res.message)" } else { Set-Banner "err" "$($res.message)" }
  }
})

$ImportBtn.Add_Click({
  Start-AsyncApi "POST" "/import" "{}" "导入中…" {
    param($res)
    if ($null -ne $res.state) { Render-State $res.state }
    if ($res.ok) { Set-Banner "ok" "✓ $($res.message)" } else { Set-Banner "err" "$($res.message)" }
  }
})

$AddCnBtn.Add_Click({
  Start-AsyncApi "POST" "/add-account" '{"region":"cn"}' "准备中…" {
    param($res)
    if ($null -ne $res.state) { Render-State $res.state }
    if ($res.ok) { Set-Banner "info" "$($res.message)" } else { Set-Banner "err" "$($res.message)" }
  }
})

$AddAiBtn.Add_Click({
  Start-AsyncApi "POST" "/add-account" '{"region":"ai"}' "准备中…" {
    param($res)
    if ($null -ne $res.state) { Render-State $res.state }
    if ($res.ok) { Set-Banner "info" "$($res.message)" } else { Set-Banner "err" "$($res.message)" }
  }
})

$RestoreBtn.Add_Click({
  Reset-Confirm
  Start-AsyncApi "POST" "/restore-stash" "{}" "恢复中…" {
    param($res)
    if ($null -ne $res.state) { Render-State $res.state }
    if ($res.ok) { Set-Banner "ok" "✓ $($res.message)" } else { Set-Banner "err" "$($res.message)" }
  }
})

$ClearCurrentBtn.Add_Click({
  Invoke-WithConfirm "clear-current" $ClearCurrentBtn "清除当前账号" "确认清除?" {
    Start-AsyncApi "POST" "/clear-current" "{}" "清除中…" {
      param($res)
      if ($null -ne $res.state) { Render-State $res.state }
      if ($res.ok) { Set-Banner "ok" "✓ $($res.message)" } else { Set-Banner "err" "$($res.message)" }
    }
  }
})

$win.Add_PreviewKeyDown({
  param($s, $e)
  if ($e.Key -eq [System.Windows.Input.Key]::Escape) {
    Close-Popup
  }
})

$win.Add_Loaded({
  $script:loadedAt = [DateTime]::UtcNow
  $cursor = [System.Windows.Forms.Cursor]::Position
  $source = [System.Windows.PresentationSource]::FromVisual($win)
  if ($null -ne $source -and $null -ne $source.CompositionTarget) {
    $pt = $source.CompositionTarget.TransformFromDevice.Transform((New-Object System.Windows.Point($cursor.X, $cursor.Y)))
  } else {
    $pt = New-Object System.Windows.Point($cursor.X, $cursor.Y)
  }
  $work = [System.Windows.SystemParameters]::WorkArea
  $w = $win.ActualWidth
  $h = $win.ActualHeight
  $left = $pt.X - ($w / 2.0)
  if ($left -lt $work.Left + 8) { $left = $work.Left + 8 }
  if ($left + $w -gt $work.Right - 8) { $left = $work.Right - $w - 8 }

  $top = $pt.Y - $h - 10
  if ($top -lt $work.Top + 8) { $top = $pt.Y + 14 }
  if ($top + $h -gt $work.Bottom - 8) { $top = $work.Bottom - $h - 8 }

  $win.Left = $left
  $win.Top = $top
  [void]$win.Activate()
})

$script:closing = $false
function Close-Popup {
  if ($script:closing) { return }
  $script:closing = $true
  try { $win.Close() } catch {}
}

$win.Add_Closing({
  $script:closing = $true
})

$win.Add_Deactivated({
  $elapsed = ([DateTime]::UtcNow - $script:loadedAt).TotalMilliseconds
  if ($elapsed -gt 350 -and (-not $script:busy) -and (-not $script:closing)) {
    Close-Popup
  }
})

$win.Add_Closed({
  try { $Http.Dispose() } catch {}
})

Render-State $initialState
[void]$win.ShowDialog()
`

export function ensurePopupScriptFile(): string {
  const hash = crypto.createHash('sha256').update(POPUP_PS1_SOURCE, 'utf8').digest('hex').slice(0, 10)
  const filePath = path.join(os.tmpdir(), `orca-cb-popup-${hash}.ps1`)
  if (!fs.existsSync(filePath)) {
    // Write UTF-8 with BOM so Windows PowerShell 5.1 parses Chinese characters cleanly
    const bom = Buffer.from([0xef, 0xbb, 0xbf])
    const body = Buffer.from(POPUP_PS1_SOURCE, 'utf8')
    fs.writeFileSync(filePath, Buffer.concat([bom, body]))
  }
  return filePath
}
