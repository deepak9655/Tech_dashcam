<#
  FleetCam tray icon — Windows 10/11.

  Started by the gateway at launch (src/desktop/shell.ts). Uses WinForms
  NotifyIcon, which is part of the .NET Framework installed on every Windows
  machine, so this needs no build step, no native module and no bundling.

  Menu:
    Open FleetCam           -> launch the window (or the browser if no shell)
    Install media engine    -> one-click MediaMTX/ffmpeg download
    Open data folder        -> recordings / logs
    View log                -> the file support will ask for
    Copy dashboard URL      -> clipboard, for another machine on the LAN
    Quit                    -> stop the gateway

  Arguments are supplied by the caller:
    -Url     dashboard URL
    -DataDir folder to reveal in Explorer
    -Title   tooltip / menu label
    -Exe     path to the launcher to re-invoke for "Open" (optional)
    -BinDir  app's bin/ folder; where the media engine is installed
    -AppDir  app folder, used to run the provisioning script
    -IconFile bundled .ico for the tray (optional)
#>
param(
  [Parameter(Mandatory = $true)][string]$Url,
  [Parameter(Mandatory = $true)][string]$DataDir,
  [string]$Title = 'FleetCam',
  [string]$Exe = '',
  [string]$BinDir = '',
  [string]$AppDir = '',
  [string]$IconFile = ''
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# A single instance per machine: a second gateway would fight over the ports.
$mutexName = 'Global\FleetCamTray'
$mutex = New-Object System.Threading.Mutex($false, $mutexName)
if (-not $mutex.WaitOne(0)) { exit 0 }

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Text = "$Title — gateway running"
$notify.Visible = $true

# Prefer the real icon so the tray matches the shortcut and taskbar.
$trayIcon = $null
if ($IconFile -and (Test-Path $IconFile)) {
  try { $trayIcon = New-Object System.Drawing.Icon($IconFile) } catch { $trayIcon = $null }
}

# Draw a small van icon at runtime if no .ico was supplied.
$bmp = New-Object System.Drawing.Bitmap 32, 32
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = 'AntiAlias'
$g.Clear([System.Drawing.Color]::Transparent)
$body = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(34, 211, 238))
$g.FillRectangle($body, 4, 12, 24, 10)
$g.FillRectangle($body, 8, 7, 12, 6)
$dark = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(11, 18, 32))
$g.FillEllipse($dark, 7, 21, 7, 7)
$g.FillEllipse($dark, 19, 21, 7, 7)
$g.Dispose()
if ($trayIcon) { $notify.Icon = $trayIcon }
else { $notify.Icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon()) }

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$open = $menu.Items.Add("Open $Title")
$open.add_Click({
  if ($Exe -and (Test-Path $Exe)) {
    Start-Process -FilePath $Exe
  } else {
    # Fallback: the default browser still works, it just shows the URL.
    Start-Process $Url
  }
})

$copy = $menu.Items.Add('Copy dashboard URL')
$copy.add_Click({
  try {
    [System.Windows.Forms.Clipboard]::SetText($Url)
    $notify.ShowBalloonTip(1500, $Title, "Copied $Url", 'Info')
  } catch {
    $notify.ShowBalloonTip(2000, $Title, $Url, 'Info')
  }
})

# The single highest-value action for a new install: fetching the media engine
# without a terminal. Runs in the background so the menu cannot hang.
$engine = $menu.Items.Add('Install media engine')
$engine.add_Click({
  if (-not $BinDir) { return }
  $have = ''
  foreach ($name in @('mediamtx.exe', 'mediamtx')) {
    $candidate = Join-Path $BinDir $name
    if (Test-Path $candidate) { $have = $candidate; break }
  }
  if ($have) {
    $notify.ShowBalloonTip(2000, $Title, 'Media engine is already installed.', 'Info')
    return
  }
  $notify.ShowBalloonTip(3000, $Title, 'Downloading the media engine… you will be told when it finishes.', 'Info')
  $script = if ($AppDir) { Join-Path $AppDir 'provision-engine.ps1' } else { '' }
  if (-not $script -or -not (Test-Path $script)) {
    $notify.ShowBalloonTip(4000, $Title, 'Cannot find the installer helper. Copy mediamtx.exe into the bin folder instead.', 'Warning')
    return
  }
  $job = Start-Process -FilePath 'powershell.exe' `
    -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', $script) `
    -PassThru -WindowStyle Hidden
  $job.WaitForExit(180000) | Out-Null
  # provision-engine.ps1 writes its result here.
  $resultFile = Join-Path $DataDir 'provision-result.txt'
  $result = if (Test-Path $resultFile) { (Get-Content $resultFile -Raw).Trim() } else { '' }
  if ($result -like 'OK*') {
    $notify.ShowBalloonTip(4000, $Title, 'Media engine installed. Restart FleetCam to enable video.', 'Info')
  } else {
    $notify.ShowBalloonTip(6000, $Title, "Media engine install failed. $result", 'Error')
  }
})

$folder = $menu.Items.Add('Open data folder')
$folder.add_Click({
  if ($DataDir -and (Test-Path $DataDir)) { Start-Process explorer.exe $DataDir }
})

$logItem = $menu.Items.Add('View log')
$logItem.add_Click({
  $log = Join-Path $DataDir 'fleetcam.log'
  if (Test-Path $log) { Start-Process notepad.exe $log }
  else { $notify.ShowBalloonTip(2000, $Title, 'No log file yet.', 'Info') }
})

$null = $menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

# Health line: the menu shows whether the dashboard is answering right now.
$status = $menu.Items.Add('Checking gateway…')
$status.Enabled = $false

$quit = $menu.Items.Add('Quit')
$quit.add_Click({
  $notify.Visible = $false
  $notify.Dispose()
  # The gateway owns this process; killing it makes the server exit cleanly.
  Stop-Process -Id $PID -Force
})

$notify.ContextMenuStrip = $menu
$notify.add_MouseDoubleClick({ $open.PerformClick() })

# Poll /health so the tray reflects the truth rather than a stale label.
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.add_Tick({
  try {
    $r = Invoke-WebRequest -Uri "$Url/api/snapshot" -TimeoutSec 3 -UseBasicParsing
    if ($r.StatusCode -eq 200) {
      $status.Text = 'Gateway: online'
      $notify.Text = "$Title — running"
    } else {
      $status.Text = "Gateway: HTTP $($r.StatusCode)"
    }
  } catch {
    $status.Text = 'Gateway: not responding'
    $notify.Text = "$Title — NOT RESPONDING"
  }
})
$timer.Start()

$notify.ShowBalloonTip(2000, $Title, "Gateway running. Dashboard: $Url", 'Info')

[System.Windows.Forms.Application]::Run()
