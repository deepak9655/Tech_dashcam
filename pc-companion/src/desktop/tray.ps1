<#
  FleetCam tray icon — Windows 10/11.

  Started by the gateway at launch (src/desktop/shell.ts). Uses WinForms
  NotifyIcon, which is part of the .NET Framework installed on every Windows
  machine, so this needs no build step, no native module and no bundling.

  Menu:
    Open FleetCam      -> launch the window (or the default browser if the shell is absent)
    Open data folder   -> recordings / logs
    Copy dashboard URL -> clipboard, for another machine on the LAN
    Quit               -> stop the gateway

  Arguments are supplied by the caller:
    -Url     dashboard URL
    -DataDir folder to reveal in Explorer
    -Title   tooltip / menu label
    -Exe     path to the launcher to re-invoke for "Open" (optional)
#>
param(
  [Parameter(Mandatory = $true)][string]$Url,
  [Parameter(Mandatory = $true)][string]$DataDir,
  [string]$Title = 'FleetCam',
  [string]$Exe = ''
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

# Draw a small van icon at runtime instead of shipping an .ico file.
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
$notify.Icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())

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

$folder = $menu.Items.Add('Open data folder')
$folder.add_Click({
  if ($DataDir -and (Test-Path $DataDir)) { Start-Process explorer.exe $DataDir }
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
