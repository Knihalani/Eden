# Install the latest released eden-local binary on Windows, verifying its release checksum first.
# Invoke with: powershell -NoProfile -ExecutionPolicy Bypass -File install-local.ps1
param(
  [string]$BaseUrl = "",
  [string]$InstallDir = ""
)

$ErrorActionPreference = "Stop"

if (-not $BaseUrl) { $BaseUrl = "https://github.com/Knihalani/Eden/releases/latest/download" }
if (-not $InstallDir) { $InstallDir = Join-Path $env:LOCALAPPDATA "Programs\eden\bin" }

if ($PSVersionTable.PSVersion.Major -ge 6) {
  if (-not $IsWindows) { throw "install-local.ps1 installs the Windows binary; use install-local.sh on Linux/macOS" }
} elseif ($env:OS -ne "Windows_NT") {
  throw "install-local.ps1 installs the Windows binary; use install-local.sh on Linux/macOS"
}

# A 32-bit PowerShell on 64-bit Windows reports its own x86 architecture; the OS override names the real one.
$archName = ($(if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE })).ToLowerInvariant()
switch ($archName) {
  "amd64" { $arch = "x64" }
  "arm64" { $arch = "arm64" }
  default { throw "unsupported architecture: $env:PROCESSOR_ARCHITECTURE" }
}
$target = "windows-$arch"
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("eden-local-install-" + [Guid]::NewGuid().ToString("n"))
New-Item -ItemType Directory -Path $tmp | Out-Null

try {
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  } catch {
    # PowerShell Core negotiates TLS without the Windows PowerShell 5.1 compatibility setting.
  }

  $manifest = Invoke-RestMethod -Uri "$BaseUrl/manifest.json"
  $version = [string]$manifest.version
  if (-not $version) { throw "could not read release version" }
  $asset = "eden-local-$version-$target.tar.gz"
  $archive = Join-Path $tmp $asset
  Invoke-WebRequest -Uri "$BaseUrl/$asset" -OutFile $archive
  $sumsFile = Join-Path $tmp "SHA256SUMS"
  Invoke-WebRequest -Uri "$BaseUrl/SHA256SUMS" -OutFile $sumsFile

  $line = Get-Content -LiteralPath $sumsFile | Where-Object { ($_ -split "\s+")[-1] -eq $asset } | Select-Object -First 1
  if (-not $line) { throw "release checksum missing for $asset" }
  $expected = ($line -split "\s+")[0].ToLowerInvariant()
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "checksum mismatch for $asset" }

  $nativeTar = Join-Path $env:SystemRoot "Sysnative\tar.exe"
  $tar = if ($env:PROCESSOR_ARCHITEW6432 -and (Test-Path -LiteralPath $nativeTar)) {
    $nativeTar
  } else {
    (Get-Command tar.exe -ErrorAction SilentlyContinue).Source
  }
  if (-not $tar) { throw "tar.exe is required to extract the release archive" }
  & $tar -xzf $archive -C $tmp
  if ($LASTEXITCODE -ne 0) { throw "tar extraction failed" }

  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  $binary = Join-Path $tmp "eden-local-$version-$target\bin\eden-local.exe"
  if (-not (Test-Path -LiteralPath $binary)) { throw "the release archive does not contain bin/eden-local.exe" }
  Copy-Item -Force -LiteralPath $binary (Join-Path $InstallDir "eden-local.exe")
  $installedBinary = Join-Path $InstallDir "eden-local.exe"
  $installedVersion = & $installedBinary --version 2>$null
  if ($LASTEXITCODE -ne 0) { throw "eden-local installed but could not run on this machine" }
  if ($installedVersion -ne "eden-local $version") { throw "eden-local version mismatch after install: $installedVersion" }
  Write-Host "installed and verified eden-local $version at $installedBinary"
  $quotedBinary = "'" + ($installedBinary -replace "'", "''") + "'"
  Write-Host "next: & $quotedBinary init <files-or-directories>   # choose what Eden may read"
  Write-Host "then embed @knihalani/eden-client (TypeScript) or eden-client (Python) in your agent"

  $onPath = ($env:PATH -split ";") | Where-Object { $_.TrimEnd("\") -ieq $InstallDir.TrimEnd("\") }
  if (-not $onPath) { Write-Host "add $InstallDir to PATH to run eden-local directly" }
} finally {
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $tmp
}
