$ErrorActionPreference = "Stop"

$ControlUrl = "http://127.0.0.1:6061"
$ReleaseApi = "https://api.github.com/repos/Krish-006-19/vaulter/releases/latest"
$InstallDirectory = Join-Path $env:LOCALAPPDATA "Vaulter\bin"

Write-Host ""
Write-Host "VAULTER - HOST LAN HELPER" -ForegroundColor Green
Write-Host "This starts the Windows helper required for Docker LAN address detection."
Write-Host ""

Write-Host "[1/4] Checking the local Vaulter control panel..."
try {
    $health = Invoke-RestMethod -Uri "$ControlUrl/healthz" -TimeoutSec 4
    if (-not $health.ok) {
        throw "The control panel health check did not return ok."
    }
}
catch {
    throw "Cannot reach $ControlUrl. Start your existing ghost-vault Docker container first. Your container must publish -p 127.0.0.1:6061:6061. Details: $($_.Exception.Message)"
}

$architecture = $env:PROCESSOR_ARCHITEW6432
if ([string]::IsNullOrWhiteSpace($architecture)) {
    $architecture = $env:PROCESSOR_ARCHITECTURE
}

switch ($architecture.ToUpperInvariant()) {
    "AMD64" { $assetName = "vaulter-lan-agent-windows-amd64.exe" }
    "ARM64" { $assetName = "vaulter-lan-agent-windows-arm64.exe" }
    default {
        throw "Unsupported Windows architecture '$architecture'. Vaulter provides Windows AMD64 and ARM64 helper binaries."
    }
}

Write-Host "[2/4] Finding the latest Vaulter LAN helper release..."
$headers = @{
    "User-Agent" = "Vaulter-LAN-Helper-Launcher"
    "Accept" = "application/vnd.github+json"
}
$release = Invoke-RestMethod -Uri $ReleaseApi -Headers $headers -TimeoutSec 20

$binaryAsset = $release.assets | Where-Object { $_.name -eq $assetName } | Select-Object -First 1
$checksumAsset = $release.assets | Where-Object { $_.name -eq "SHA256SUMS" } | Select-Object -First 1

if (-not $binaryAsset -or -not $checksumAsset) {
    throw "Release '$($release.tag_name)' does not contain $assetName and SHA256SUMS. Check https://github.com/Krish-006-19/vaulter/releases."
}

New-Item -ItemType Directory -Path $InstallDirectory -Force | Out-Null
$helperPath = Join-Path $InstallDirectory $assetName
$checksumPath = Join-Path $InstallDirectory "SHA256SUMS"

Write-Host "[3/4] Downloading and verifying $assetName..."
Invoke-WebRequest -Uri $binaryAsset.browser_download_url -OutFile $helperPath -Headers $headers -UseBasicParsing
Invoke-WebRequest -Uri $checksumAsset.browser_download_url -OutFile $checksumPath -Headers $headers -UseBasicParsing

$checksumLine = Get-Content -Path $checksumPath |
    Where-Object { $_ -match "\s+$([regex]::Escape($assetName))$" } |
    Select-Object -First 1

if (-not $checksumLine) {
    Remove-Item -LiteralPath $helperPath -Force -ErrorAction SilentlyContinue
    throw "No SHA-256 checksum was published for $assetName."
}

$expectedHash = ($checksumLine -split "\s+")[0].ToLowerInvariant()
$actualHash = (Get-FileHash -Path $helperPath -Algorithm SHA256).Hash.ToLowerInvariant()

if ($expectedHash -ne $actualHash) {
    Remove-Item -LiteralPath $helperPath -Force -ErrorAction SilentlyContinue
    throw "SHA-256 verification failed. The downloaded helper was not executed."
}

Write-Host "Verified SHA-256: $actualHash" -ForegroundColor Green
Write-Host "[4/4] Starting the LAN helper. Keep this PowerShell window open."
Write-Host "When registered, the host IP appears in http://localhost:6061 and the QR code is generated."
Write-Host ""
Write-Host "Press Ctrl+C to stop the helper. This does not stop your Docker container."
Write-Host ""

& $helperPath
exit $LASTEXITCODE
