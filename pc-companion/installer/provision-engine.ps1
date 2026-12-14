<#
  Downloads the media engine (MediaMTX + ffmpeg) into the app's bin folder.

  Called from the tray's "Install media engine" item, so it must:
    * run with no console window (the tray starts it hidden)
    * write a machine-readable result the tray can show as a balloon
    * be safe to run twice
    * never leave a half-downloaded binary that looks installed

  Mirrors the Node provisioner (src/tools/provision.ts): vendor/ bundle first,
  then the official URL, then a CDN fallback for MediaMTX. Written in PowerShell
  because the packaged app must work on a PC with no Node installed.
#>
param(
  [string]$BinDir = (Join-Path $env:LOCALAPPDATA 'Programs\FleetCam\bin'),
  [string]$VendorDir = (Join-Path $env:LOCALAPPDATA 'Programs\FleetCam\vendor'),
  [string]$DataDir = (Join-Path $env:ProgramData 'FleetCam'),
  [string]$Mirror = $env:FLEETCAM_DIST_MIRROR
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$resultFile = Join-Path $DataDir 'provision-result.txt'
New-Item -ItemType Directory -Force -Path $BinDir, $DataDir | Out-Null

function Write-Result([string]$message) {
  # The tray reads this file; keep it a single line.
  Set-Content -Path $resultFile -Value $message -Encoding UTF8
}

$mediamtxVersion = 'v1.11.3'
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
$mediamtxAsset = "mediamtx_v1.11.3_windows_$arch.zip"

$mediamtxUrls = @(
  if ($Mirror) { "$Mirror/$mediamtxAsset" },
  "https://github.com/bluenviron/mediamtx/releases/download/$mediamtxVersion/$mediamtxAsset",
  "https://cdn.jsdelivr.net/gh/bluenviron/mediamtx@$mediamtxVersion/$mediamtxAsset"
)
$ffmpegUrl = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip'

function Expand-EngineArchive([string]$zip, [string]$exeName, [string]$target) {
  $tmp = Join-Path $env:TEMP ("fleetcam-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  try {
    Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
    $found = Get-ChildItem -Path $tmp -Recurse -Filter $exeName -File | Select-Object -First 1
    if (-not $found) { throw "$exeName not found inside the archive" }
    # Stage then move, so a partial copy is never mistaken for a working binary.
    $staging = "$target.part"
    Copy-Item -LiteralPath $found.FullName -Destination $staging -Force
    # Unblock: Windows marks downloaded executables, which can trip SmartScreen.
    Unblock-File -LiteralPath $staging -ErrorAction SilentlyContinue
    Move-Item -LiteralPath $staging -Destination $target -Force
  } finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}

function Get-FromVendor([string]$file, [string]$exeName) {
  $candidates = @(
    (Join-Path $VendorDir $file),
    (Join-Path $VendorDir "*$exeName.zip")
  )
  foreach ($pattern in $candidates) {
    $hit = Get-ChildItem -Path $pattern -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($hit) { return $hit.FullName }
  }
  return $null
}

try {
  Write-Result 'Starting download…'

  # ---- MediaMTX ----
  $target = Join-Path $BinDir 'mediamtx.exe'
  if (Test-Path $target) {
    $result = 'OK media engine already installed'
  } else {
    $zip = Get-FromVendor $mediamtxAsset 'mediamtx'
    if ($zip) {
      Expand-EngineArchive $zip 'mediamtx.exe' $target
      $result = 'OK installed from the vendor bundle'
    } else {
      $downloaded = $false
      foreach ($url in $mediamtxUrls) {
        if (-not $url) { continue }
        try {
          $zip = Join-Path $env:TEMP 'fleetcam-mediamtx.zip'
          Write-Result "Downloading from $url …"
          Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing -TimeoutSec 120
          if ((Get-Item $zip).Length -lt 100KB) { throw 'download was too small to be the archive' }
          Expand-EngineArchive $zip 'mediamtx.exe' $target
          Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
          $downloaded = $true
          break
        } catch {
          # Try the next mirror; only report if all of them fail.
          continue
        }
      }
      if (-not $downloaded) {
        Write-Result "FAILED could not download MediaMTX. Copy mediamtx.exe into $BinDir and try again."
        exit 1
      }
      $result = 'OK media engine installed'
    }
  }

  # ---- ffmpeg (optional: recording/transcode fallback) ----
  $ffmpegTarget = Join-Path $BinDir 'ffmpeg.exe'
  if (-not (Test-Path $ffmpegTarget)) {
    try {
      $ffZip = Get-FromVendor 'ffmpeg-master-latest-win64-gpl.zip' 'ffmpeg'
      if (-not $ffZip) {
        $ffZip = Join-Path $env:TEMP 'fleetcam-ffmpeg.zip'
        Invoke-WebRequest -Uri $ffmpegUrl -OutFile $ffZip -UseBasicParsing -TimeoutSec 300
      }
      Expand-EngineArchive $ffZip 'ffmpeg.exe' $ffmpegTarget
      $result = "$result + ffmpeg"
    } catch {
      # Video works without ffmpeg; only passthrough recording is affected.
      $result = "$result (ffmpeg skipped)"
    }
  }

  Write-Result $result
  exit 0
} catch {
  Write-Result "FAILED $($_.Exception.Message)"
  exit 1
}
