# k20 desk heartbeat. Reports "Windows is awake" plus CPU / memory / GPU
# to the Mac gateway. No admin, no hub. CPU temperature only if WMI allows it.
# GPU numbers come from nvidia-smi when it is on PATH.
#
# 地址不写死：这台机器的网卡会在有线 / 主 WiFi 之间换（有线一掉线，IP 就从
# 10.14.14.x 变成 192.168.0.0/19），所以每一拍失败后都会重新找 Mac：
#   1. 上次成功的地址（%APPDATA%\k20-desk\endpoint.json）
#   2. 配置里 url 的 origin
#   3. UDP 17891 广播 "K20-DISCOVER"，Mac 回 "K20-HERE http://<ip>:17890"
# 找到就记住，下次直接用；再换网就再找一次。

param(
  [switch]$Install,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$AppDir = Join-Path $env:LOCALAPPDATA 'k20-desk'
$ConfigPath = Join-Path $env:APPDATA 'k20-desk\desk.json'
$EndpointPath = Join-Path $env:APPDATA 'k20-desk\endpoint.json'
$ScriptCopy = Join-Path $AppDir 'desk.ps1'
$LogPath = Join-Path $AppDir 'desk.log'
$Startup = [Environment]::GetFolderPath('Startup')
$VbsPath = Join-Path $Startup 'k20-desk.vbs'
$LauncherVbs = Join-Path $AppDir 'k20-desk.vbs'
$TaskName = 'k20-desk'
$DiscoverPort = 17891
$DiscoverMagic = 'K20-DISCOVER'
$DiscoverCooldownSec = 20

$script:base = $null
$script:lastDiscover = [DateTime]::MinValue
$script:failing = $false

function Write-Log([string]$Line) {
  New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
  $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  Add-Content -Path $LogPath -Value "$stamp $Line" -Encoding utf8
  if ((Get-Item $LogPath).Length -gt 256KB) {
    $tail = Get-Content -Path $LogPath -Tail 400
    Set-Content -Path $LogPath -Value $tail -Encoding utf8
  }
}

function Read-Config {
  if (-not (Test-Path $ConfigPath)) {
    New-Item -ItemType Directory -Force -Path (Split-Path $ConfigPath) | Out-Null
    @{ url = ''; token = ''; interval_sec = 5 } | ConvertTo-Json | Set-Content -Path $ConfigPath -Encoding utf8
    Write-Log "config missing, wrote template $ConfigPath"
    return $null
  }
  $raw = Get-Content -Raw -Path $ConfigPath | ConvertFrom-Json
  $url = [string]$raw.url
  $token = [string]$raw.token
  if ([string]::IsNullOrWhiteSpace($url) -or [string]::IsNullOrWhiteSpace($token)) {
    Write-Log 'config missing url or token'
    return $null
  }
  $interval = 5
  if ($raw.interval_sec) { $interval = [int]$raw.interval_sec }
  if ($interval -lt 1) { $interval = 1 }
  return @{ url = $url.Trim(); token = $token; interval = $interval }
}

function Get-Round([double]$Value) {
  return [math]::Round($Value, 1)
}

function Get-Origin([string]$Url) {
  try {
    $u = [Uri]$Url
    if ($u.Port -gt 0) { return "$($u.Scheme)://$($u.Host):$($u.Port)" }
    return "$($u.Scheme)://$($u.Host)"
  } catch { return $null }
}

function Read-Endpoint {
  try {
    if (-not (Test-Path $EndpointPath)) { return $null }
    $raw = Get-Content -Raw -Path $EndpointPath | ConvertFrom-Json
    $base = [string]$raw.base
    if ([string]::IsNullOrWhiteSpace($base)) { return $null }
    return $base.Trim()
  } catch { return $null }
}

function Write-Endpoint([string]$Base) {
  try {
    New-Item -ItemType Directory -Force -Path (Split-Path $EndpointPath) | Out-Null
    @{ base = $Base; at = (Get-Date).ToString('s') } | ConvertTo-Json | Set-Content -Path $EndpointPath -Encoding utf8
  } catch {}
}

function Invoke-Discover {
  # 广播找 Mac。回复的源地址由 Mac 侧按「和请求同网段的那块网卡」决定，
  # 所以 WiFi 上问到的就是 WiFi 侧地址，有线问到的就是有线侧地址。
  $found = @()
  $now = Get-Date
  if (($now - $script:lastDiscover).TotalSeconds -lt $DiscoverCooldownSec) { return $found }
  $script:lastDiscover = $now
  $udp = $null
  try {
    $udp = New-Object System.Net.Sockets.UdpClient
    $udp.EnableBroadcast = $true
    $udp.Client.ReceiveTimeout = 700
    $msg = [Text.Encoding]::ASCII.GetBytes($DiscoverMagic)
    $targets = New-Object System.Collections.ArrayList
    [void]$targets.Add('255.255.255.255')
    foreach ($ni in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
      if ($ni.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) { continue }
      foreach ($ua in $ni.GetIPProperties().UnicastAddresses) {
        if ($ua.Address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { continue }
        $mask = $ua.IPv4Mask
        if ($null -eq $mask) { continue }
        $ipb = $ua.Address.GetAddressBytes()
        $mb = $mask.GetAddressBytes()
        if ($ipb.Length -ne 4 -or $mb.Length -ne 4) { continue }
        $bb = New-Object 'byte[]' 4
        for ($i = 0; $i -lt 4; $i++) { $bb[$i] = [byte]([int]$ipb[$i] -bor (255 - [int]$mb[$i])) }
        [void]$targets.Add((New-Object System.Net.IPAddress -ArgumentList (,$bb)).ToString())
      }
    }
    foreach ($target in ($targets | Select-Object -Unique)) {
      try {
        $ep = New-Object System.Net.IPEndPoint -ArgumentList ([System.Net.IPAddress]::Parse($target)), $DiscoverPort
        $udp.Send($msg, $msg.Length, $ep) | Out-Null
      } catch {}
    }
    $deadline = (Get-Date).AddMilliseconds(1500)
    while ((Get-Date) -lt $deadline) {
      try {
        $from = New-Object System.Net.IPEndPoint -ArgumentList ([System.Net.IPAddress]::Any), 0
        $data = $udp.Receive([ref]$from)
        $text = [Text.Encoding]::ASCII.GetString($data)
        if ($text -match '^K20-HERE\s+(\S+)$') { $found += $Matches[1].TrimEnd('/') }
      } catch { break }
    }
  } catch {
  } finally {
    if ($udp) { try { $udp.Close() } catch {} }
  }
  return $found
}

function Get-DeskSample {
  $sample = @{}
  try {
    $loads = @(Get-CimInstance -ClassName Win32_Processor | ForEach-Object { $_.LoadPercentage } | Where-Object { $_ -ne $null })
    if ($loads.Count -gt 0) {
      $cpu = @{ percent = (Get-Round (($loads | Measure-Object -Average).Average)) }
      try {
        $zones = @(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop)
        $temps = @($zones | ForEach-Object { ($_.CurrentTemperature / 10) - 273.15 } | Where-Object { $_ -ge 20 -and $_ -le 110 })
        if ($temps.Count -gt 0) {
          $cpu.temp_celsius = Get-Round (($temps | Measure-Object -Maximum).Maximum)
        }
      } catch {}
      $sample.cpu = $cpu
    }
  } catch {}
  try {
    $os = Get-CimInstance -ClassName Win32_OperatingSystem
    $totalKb = [double]$os.TotalVisibleMemorySize
    $freeKb = [double]$os.FreePhysicalMemory
    if ($totalKb -gt 0) {
      $usedKb = $totalKb - $freeKb
      $sample.memory = @{
        percent = Get-Round (100 * $usedKb / $totalKb)
        used_gb = Get-Round ($usedKb / 1MB)
        total_gb = Get-Round ($totalKb / 1MB)
      }
    }
  } catch {}
  $nvsmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
  if ($nvsmi) {
    try {
      $line = (& nvidia-smi --query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total --format=csv,noheader,nounits | Select-Object -First 1)
      if ($line) {
        $parts = @($line -split ',' | ForEach-Object { $_.Trim() })
        $gpu = @{}
        if ($parts.Count -ge 1 -and $parts[0]) { $gpu.name = $parts[0] }
        $util = 0.0
        if ($parts.Count -ge 2 -and [double]::TryParse($parts[1], [ref]$util)) { $gpu.percent = Get-Round $util }
        $temp = 0.0
        if ($parts.Count -ge 3 -and [double]::TryParse($parts[2], [ref]$temp)) { $gpu.temp_celsius = Get-Round $temp }
        $used = 0.0
        $total = 0.0
        if ($parts.Count -ge 5 -and [double]::TryParse($parts[3], [ref]$used) -and [double]::TryParse($parts[4], [ref]$total) -and $total -gt 0) {
          $gpu.vram_percent = Get-Round (100 * $used / $total)
        }
        if ($gpu.Count -gt 0) { $sample.gpu = $gpu }
      }
    } catch {}
  }
  return $sample
}

function Send-BeatTo([string]$Base, [hashtable]$Config, [bool]$Online) {
  $body = @{ online = $Online }
  if ($Online) {
    $sample = Get-DeskSample
    foreach ($key in @('cpu', 'memory', 'gpu')) {
      if ($sample.ContainsKey($key)) { $body[$key] = $sample[$key] }
    }
  }
  $json = $body | ConvertTo-Json -Compress -Depth 4
  $headers = @{ Authorization = "Bearer $($Config.token)" }
  Invoke-RestMethod -Method Post -Uri "$Base/v1/desk" -Headers $headers -ContentType 'application/json; charset=utf-8' -Body $json -TimeoutSec 3 | Out-Null
}

function Resolve-Base([hashtable]$Config) {
  $candidates = New-Object System.Collections.ArrayList
  $cached = Read-Endpoint
  if ($cached) { [void]$candidates.Add($cached) }
  $origin = Get-Origin $Config.url
  if ($origin) { [void]$candidates.Add($origin) }
  foreach ($found in @(Invoke-Discover)) { [void]$candidates.Add($found) }
  foreach ($base in ($candidates | Select-Object -Unique)) {
    try {
      Send-BeatTo $base $Config $true
      Write-Endpoint $base
      Write-Log "endpoint -> $base"
      return $base
    } catch {
      continue
    }
  }
  return $null
}

function Set-TraySafely([bool]$Ok) {
  try { Set-Tray $Ok } catch {}
}

function Write-LauncherVbs([string]$Path) {
  $vbs = @"
Set sh = CreateObject("Wscript.Shell")
sh.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""$ScriptCopy""", 0, False
"@
  Set-Content -Path $Path -Value $vbs -Encoding ascii
}

function Wait-ExistingExit([int]$TimeoutMs = 8000) {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
    $alive = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*k20-desk\desk.ps1*' })
    if ($alive.Count -eq 0) { return }
    Start-Sleep -Milliseconds 250
  }
}

function Install-DeskTask {
  $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//nologo `"$LauncherVbs`""
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
}

if ($Uninstall) {
  try { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop } catch {}
  if (Test-Path $VbsPath) { Remove-Item $VbsPath -Force }
  if (Test-Path $LauncherVbs) { Remove-Item $LauncherVbs -Force }
  if (Test-Path $ScriptCopy) { Remove-Item $ScriptCopy -Force }
  Write-Log 'uninstalled'
  return
}

if ($Install) {
  $cfg = Read-Config
  if ($null -eq $cfg) {
    Write-Host "Fill in $ConfigPath then run -Install again."
    return
  }
  New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
  if ($PSCommandPath -ne $ScriptCopy) {
    Copy-Item -Path $PSCommandPath -Destination $ScriptCopy -Force
  }
  Write-LauncherVbs $LauncherVbs
  # 自启只走计划任务这一条路。启动文件夹里的 vbs 是早期版本留下的，登录时它
  # 会和计划任务各拉起一个实例（每 5 秒发两拍、托盘两个图标），必须清掉。
  if (Test-Path $VbsPath) { Remove-Item $VbsPath -Force -ErrorAction SilentlyContinue }
  # 覆盖脚本后必须换掉旧实例，否则跑的还是内存里的老代码。
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*k20-desk\desk.ps1*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  # 等旧实例真的退干净再拉新的，否则它会抢着单实例锁把自己挤掉。
  Wait-ExistingExit
  Install-DeskTask
  Start-ScheduledTask -TaskName $TaskName
  Write-Log 'installed'
  Write-Host "Installed. Task: $TaskName  Log: $LogPath"
  return
}

$cfg = Read-Config
if ($null -eq $cfg) { exit 1 }

# 单实例闸：计划任务、手工双击、旧启动项都可能各拉起一个。只让第一个跑，
# 后来的直接退出——否则每 5 秒会发两拍，网关和托盘都会看到「两个 k20」。
$mutex = New-Object System.Threading.Mutex($false, 'Local\k20-desk-heartbeat')
try {
  if (-not $mutex.WaitOne(0)) { exit 0 }
} catch [System.Threading.AbandonedMutexException] {
  # 上一个实例是被强杀的，锁已经落到我们手里，继续。
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Icon = [System.Drawing.SystemIcons]::Application
$icon.Visible = $true
$icon.Text = 'k20 desk'
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$exit = $menu.Items.Add('退出')
$exit.Add_Click({
  try {
    if ($script:base) { Send-BeatTo $script:base $cfg $false }
  } catch {}
  $icon.Visible = $false
  [System.Windows.Forms.Application]::Exit()
})
$icon.ContextMenuStrip = $menu

$script:lastOk = $false
function Set-Tray([bool]$Ok) {
  if ($Ok -eq $script:lastOk -and $icon.Text -ne 'k20 desk') { return }
  $script:lastOk = $Ok
  $icon.Text = $(if ($Ok) { 'k20 屏：在线' } else { 'k20 屏：上报失败' })
}

function Send-Beat([bool]$Online) {
  if (-not $script:base) {
    $script:base = Resolve-Base $cfg
    if (-not $script:base) { throw '找不到 Mac（UDP 发现没有应答）' }
  }
  try {
    Send-BeatTo $script:base $cfg $Online
  } catch {
    # 地址失效（换网卡 / Mac 换网段）：清掉，下一拍重新发现。
    $script:base = $null
    throw
  }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = $cfg.interval * 1000
$timer.Add_Tick({
  try {
    Send-Beat $true
    Set-TraySafely $true
    if ($script:failing) { $script:failing = $false; Write-Log 'beat recovered' }
  } catch {
    Set-TraySafely $false
    if (-not $script:failing) { $script:failing = $true; Write-Log "beat failed: $($_.Exception.Message)" }
  }
})
$timer.Start()
try {
  Send-Beat $true
  Set-TraySafely $true
} catch {
  Set-TraySafely $false
  $script:failing = $true
  Write-Log "beat failed: $($_.Exception.Message)"
}

# Sleep = 4, wake = 7. A failed subscription still relies on the 20s timeout.
try {
  $watcher = New-Object System.Management.ManagementEventWatcher
  $watcher.Query = "SELECT * FROM Win32_PowerManagementEvent"
  $watcher.Add_EventArrived({
    $kind = $_.NewEvent.Properties['EventType'].Value
    if ($kind -eq 4) {
      try { Send-Beat $false } catch { Write-Log "sleep beat failed: $($_.Exception.Message)" }
    } elseif ($kind -eq 7) {
      try { Send-Beat $true; Set-TraySafely $true } catch { Set-TraySafely $false }
    }
  })
  $watcher.Start()
} catch {
  Write-Log "power watch failed: $($_.Exception.Message)"
}

[System.Windows.Forms.Application]::Add_ApplicationExit({
  try {
    if ($script:base) { Send-BeatTo $script:base $cfg $false }
  } catch {}
})
[System.Windows.Forms.Application]::Run()
