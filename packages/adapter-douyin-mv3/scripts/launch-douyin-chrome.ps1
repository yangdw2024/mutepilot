# Zero-hardcoded-path launcher for isolated Douyin Creator Center Chrome profile
# Enforces direct domestic routing for ByteDance domains so system HTTP_PROXY (e.g. 7897) never triggers abnormal-IP CAPTCHAs.
param(
  [string]$ProfileDir = (Join-Path $HOME ".mutepilot\chrome-douyin-profile"),
  [string]$CreatorUrl = "https://creator.douyin.com/creator-micro/interactive/comment"
)

$ErrorActionPreference = "Stop"
$ExtensionDir = Resolve-Path (Join-Path $PSScriptRoot "..\extension")

$Candidates = @(
  (Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe"),
  (Join-Path ${env:ProgramFiles(x86)} "Google\Chrome\Application\chrome.exe"),
  (Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe"),
  (Join-Path $env:ProgramFiles "Microsoft\Edge\Application\msedge.exe")
) | Where-Object { $_ -and (Test-Path $_) }

if ($Candidates.Count -eq 0) {
  throw "Chrome or Edge executable not found in standard system locations."
}

$BrowserExe = $Candidates[0]
New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null

$BypassDomains = "*.douyin.com;*.bytedance.com;*.snssdk.com;*.amemv.com;*.byteimg.com;*.zjcdn.com;127.0.0.1;localhost;<local>"

$ArgsList = @(
  "--user-data-dir=$ProfileDir",
  "--proxy-bypass-list=$BypassDomains",
  "--load-extension=$ExtensionDir",
  "--no-first-run",
  "--no-default-browser-check",
  $CreatorUrl
)

Write-Host "[MutePilot] Launching isolated Douyin MV3 profile (direct domestic bypass enabled)..."
Start-Process -FilePath $BrowserExe -ArgumentList $ArgsList
