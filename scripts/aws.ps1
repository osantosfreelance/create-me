<#
.SYNOPSIS
  Deploy and operate CREATE ME on an AWS Lightsail instance.

.DESCRIPTION
  Runs everything over ssh/scp against a Lightsail (or any Ubuntu/Debian)
  instance. The app runs in Docker behind Caddy, which provides automatic
  HTTPS via Let's Encrypt (browsers only allow camera access over HTTPS).
  Saved photos live on the instance's local disk at /opt/create-me/data —
  no S3 bucket is involved. Back them up with -Action backup before deleting
  the instance.

  Image generation uses the Gemini Developer API key from the local .env.

  Prerequisites (local): OpenSSH client (ssh, scp), git, tar.
  Prerequisites (AWS): a Lightsail instance (Ubuntu 22.04/24.04, >= 1 GB RAM)
  with a static IP and ports 80 + 443 open. Pass -InstanceName to have this
  script open the ports via the AWS CLI (if installed).

.PARAMETER Action
  setup          - Install Docker on the instance and create /opt/create-me.
  deploy         - Upload the current commit, write config, build and start.
  backup         - Download /opt/create-me/data to -BackupPath.
  restore        - Upload a backup from -BackupPath (replaces current data).
  database-reset - Delete ALL saved photos on the instance (needs -Force).
  logs           - Tail the app + Caddy logs.
  teardown       - Stop and remove the containers (data is kept on disk).

.EXAMPLE
  pwsh ./scripts/aws.ps1 -Action setup  -HostName 203.0.113.10 -KeyPath ~/.ssh/lightsail.pem -InstanceName create-me
  pwsh ./scripts/aws.ps1 -Action deploy -HostName 203.0.113.10 -KeyPath ~/.ssh/lightsail.pem `
    -EnvPath ./.env -SessionCodes "my-event:1" -OperatorPin 4821
  pwsh ./scripts/aws.ps1 -Action backup -HostName 203.0.113.10 -KeyPath ~/.ssh/lightsail.pem -BackupPath C:\backups\create-me
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("setup", "deploy", "backup", "restore", "database-reset", "logs", "teardown")]
  [string]$Action,

  # Public (static) IP or DNS name of the instance.
  [Parameter(Mandatory = $true)]
  [string]$HostName,

  [string]$User = "ubuntu",

  # SSH private key (the Lightsail default key pair .pem works).
  [string]$KeyPath,

  # Public hostname served over HTTPS. Defaults to "<ip-with-dashes>.sslip.io",
  # a free wildcard DNS name that resolves to the IP so Let's Encrypt works
  # without owning a domain.
  [string]$Domain,

  [string]$SessionCodes = "demo:1",
  [string]$OperatorPin,

  [string]$EnvPath = ".env",
  [string]$GeminiImageModel,
  [switch]$Shared,

  # Lightsail instance name; when set and the aws CLI is available, setup
  # opens ports 80/443 on the instance firewall.
  [string]$InstanceName,

  [string]$BackupPath,
  [switch]$Force
)

$ErrorActionPreference = "Stop"
$RemoteRoot = "/opt/create-me"
$ComposeFile = "$RemoteRoot/app/deploy/lightsail/docker-compose.yml"
$Compose = 'sudo docker compose --env-file /opt/create-me/app.env -f /opt/create-me/app/deploy/lightsail/docker-compose.yml $(if [ -f /opt/create-me/shared-mode ]; then printf %s "-f /opt/create-me/app/deploy/lightsail/docker-compose.shared.yml"; fi)'
$Target = "$User@$HostName"

$sshOpts = @("-o", "StrictHostKeyChecking=accept-new", "-o", "ServerAliveInterval=30")
if ($KeyPath) { $sshOpts += @("-i", $KeyPath) }

function Invoke-Remote([string]$Script) {
  # Normalize to LF so bash on the instance doesn't choke on CRs.
  $Script = $Script -replace "`r", ""
  $Script | & ssh @sshOpts $Target "bash -se"
  if ($LASTEXITCODE -ne 0) { throw "Remote command failed (exit $LASTEXITCODE)." }
}

function Copy-ToRemote([string]$Local, [string]$Remote) {
  & scp @sshOpts $Local "${Target}:$Remote"
  if ($LASTEXITCODE -ne 0) { throw "scp upload of $Local failed." }
}

function Copy-FromRemote([string]$Remote, [string]$Local) {
  & scp @sshOpts "${Target}:$Remote" $Local
  if ($LASTEXITCODE -ne 0) { throw "scp download of $Remote failed." }
}

function Get-SiteAddress {
  if ($Domain) { return $Domain }
  if ($HostName -match '^\d{1,3}(\.\d{1,3}){3}$') { return ($HostName -replace '\.', '-') + ".sslip.io" }
  return $HostName
}

function Get-GeminiKey([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "Env file not found." }
  $matches = @([IO.File]::ReadAllLines((Resolve-Path -LiteralPath $Path).Path) | Where-Object { $_ -match '^\s*(?:export\s+)?GEMINI_API_KEY\s*=' })
  if ($matches.Count -ne 1) { throw "Env file must contain exactly one GEMINI_API_KEY." }
  $value = ($matches[0] -replace '^\s*(?:export\s+)?GEMINI_API_KEY\s*=\s*', '').Trim()
  if ($value -match '^(["''])([^"'']*)\1\s*(?:#.*)?$') { $value = $Matches[2] }
  else { $value = ($value -replace '\s+#.*$', '').Trim() }
  if ($value -notmatch '^[A-Za-z0-9_.-]+$') { throw "GEMINI_API_KEY is empty or has an unsupported format." }
  return $value
}

function Assert-Value([string]$Value, [string]$Message) {
  if (-not $Value) { throw $Message }
}

switch ($Action) {
  "setup" {
    if ($InstanceName) {
      if (Get-Command aws -ErrorAction SilentlyContinue) {
        Write-Host "Opening ports 80 and 443 on Lightsail instance $InstanceName..."
        foreach ($port in 80, 443) {
          & aws lightsail open-instance-public-ports --instance-name $InstanceName `
            --port-info "fromPort=$port,toPort=$port,protocol=TCP" | Out-Null
          if ($LASTEXITCODE -ne 0) { throw "Failed to open port $port." }
        }
      } else {
        Write-Warning "aws CLI not found - open ports 80 and 443 in the Lightsail console (Networking tab)."
      }
    }

    Write-Host "Installing Docker on $HostName..."
    Invoke-Remote @"
set -euo pipefail
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sudo sh
fi
sudo systemctl enable --now docker
sudo mkdir -p $RemoteRoot/app $RemoteRoot/data
sudo chown -R 1001:1001 $RemoteRoot/data
# Small instances (512 MB/1 GB) can run out of memory during docker build.
if [ ! -f /swapfile ]; then
  sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null && sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi
sudo docker --version
"@
    Write-Host "Setup complete. Next: -Action deploy"
  }

  "deploy" {
    $geminiKey = Get-GeminiKey $EnvPath
    $siteAddress = Get-SiteAddress
    if ($siteAddress.Length -gt 253 -or $siteAddress -notmatch '^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$') { throw "A valid DNS hostname is required for deployment." }
    if ($Shared -and -not $Domain) { throw "-Domain is required in shared mode." }
    if ($SessionCodes -match '[\r\n]' -or $OperatorPin -match '[\r\n]') { throw "Configuration values cannot contain newlines." }
    if ($GeminiImageModel -and $GeminiImageModel -notmatch '^[a-z0-9][a-z0-9.-]{0,63}$') { throw "Invalid Gemini image model ID." }
    if ($SessionCodes -eq "demo:1") {
      Write-Warning "Using the default session code 'demo'. Pass -SessionCodes for a real event."
    }

    $repoRoot = (& git rev-parse --show-toplevel).Trim()
    $status = & git -C $repoRoot status --porcelain
    if ($status) { Write-Warning "Uncommitted changes are NOT deployed - only HEAD is uploaded." }
    $envFullPath = (Resolve-Path -LiteralPath $EnvPath).Path
    $repoPrefix = $repoRoot.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    if ($envFullPath.StartsWith($repoPrefix, [StringComparison]::OrdinalIgnoreCase)) {
      $relativeEnvPath = $envFullPath.Substring($repoPrefix.Length).Replace('\', '/')
      if (& git -C $repoRoot ls-files -- $relativeEnvPath) { throw "The selected env file must not be tracked or included in the deployment archive." }
    }
    if (& git -C $repoRoot ls-files -- .env) { throw "The repository's .env must not be tracked or included in the deployment archive." }
    $committedProvider = & git -C $repoRoot show HEAD:server/gemini.js
    if ($LASTEXITCODE -ne 0 -or ($committedProvider -join "`n") -notmatch 'GEMINI_API_KEY_FILE' -or ($committedProvider -join "`n") -notmatch 'IMAGE_PROVIDER') {
      throw "Committed application must support IMAGE_PROVIDER and GEMINI_API_KEY_FILE before AWS deployment."
    }

    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("create-me-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    $remoteTemp = "/tmp/create-me-" + [guid]::NewGuid().ToString("N")
    try {
      $archive = Join-Path $tmp "app.tar.gz"
      & git -C $repoRoot archive --format=tar.gz -o $archive HEAD
      if ($LASTEXITCODE -ne 0) { throw "git archive failed." }

      $envLines = @(
        "SITE_ADDRESS=$siteAddress",
        "SESSION_CODES=$SessionCodes"
      )
      if ($OperatorPin) { $envLines += "OPERATOR_PIN=$OperatorPin" }
      if ($GeminiImageModel) { $envLines += "GEMINI_IMAGE_MODEL=$GeminiImageModel" }
      $envFile = Join-Path $tmp "app.env"
      [IO.File]::WriteAllText($envFile, (($envLines -join "`n") + "`n"))

      Invoke-Remote "set -euo pipefail; umask 077; mkdir $remoteTemp"
      Write-Host "Uploading code and configuration..."
      Copy-ToRemote $archive "$remoteTemp/app.tar.gz"
      Copy-ToRemote $envFile "$remoteTemp/app.env"

      $secretCommand = 'sudo sh -c ''set -eu; umask 077; install -d -m 711 -o root -g root /opt/create-me/secrets; t=$(mktemp /opt/create-me/secrets/.gemini-api-key.XXXXXXXX); trap "rm -f $t" EXIT HUP INT TERM; head -c KEY_LENGTH > "$t"; test "$(wc -c < "$t")" -eq KEY_LENGTH; chown 1001:1001 "$t"; chmod 400 "$t"; mv -f "$t" /opt/create-me/secrets/gemini-api-key'''.Replace('KEY_LENGTH', [string]$geminiKey.Length)
      $geminiKey | & ssh @sshOpts $Target $secretCommand
      if ($LASTEXITCODE -ne 0) { throw "Gemini key upload failed." }

      $modeCommand = if ($Shared) {
        'sudo docker network inspect create-me-shared >/dev/null 2>&1 || sudo docker network create create-me-shared >/dev/null 2>&1 || sudo docker network inspect create-me-shared >/dev/null; sudo docker compose --env-file /opt/create-me/app.env -f /opt/create-me/app/deploy/lightsail/docker-compose.yml stop caddy; sudo docker compose --env-file /opt/create-me/app.env -f /opt/create-me/app/deploy/lightsail/docker-compose.yml rm -f caddy; sudo touch /opt/create-me/shared-mode'
      } else {
        'sudo rm -f /opt/create-me/shared-mode'
      }
      Write-Host "Building and starting containers (first build takes a few minutes)..."
      Invoke-Remote @"
set -euo pipefail
sudo rm -rf $RemoteRoot/app && sudo mkdir -p $RemoteRoot/app $RemoteRoot/data
sudo tar -xzf $remoteTemp/app.tar.gz -C $RemoteRoot/app
sudo install -m 600 -o root -g root $remoteTemp/app.env $RemoteRoot/app.env
sudo chown -R 1001:1001 $RemoteRoot/data
$modeCommand
$Compose up -d --build --force-recreate
$Compose ps
"@
    } finally {
      $geminiKey = $null
      Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
      Invoke-Remote "rm -rf $remoteTemp"
    }
    if ($Shared) {
      Write-Host "Deployed in shared mode. Configure the external proxy for https://$siteAddress/ using create-me-app:8080."
    } else {
      Write-Host "Deployed. Kiosk: https://$siteAddress/   Portal: https://$siteAddress/portal"
      Write-Host "The HTTPS certificate is issued on first request; allow ~30 seconds."
    }
  }

  "backup" {
    Assert-Value $BackupPath "-BackupPath is required."
    New-Item -ItemType Directory -Force -Path $BackupPath | Out-Null
    $name = "create-me-data-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".tar.gz"
    Invoke-Remote "set -euo pipefail; sudo tar -czf /tmp/$name -C $RemoteRoot data; sudo chown `$(id -u) /tmp/$name"
    Copy-FromRemote "/tmp/$name" (Join-Path $BackupPath $name)
    Invoke-Remote "rm -f /tmp/$name"
    Write-Host "Backup saved to $(Join-Path $BackupPath $name)"
  }

  "restore" {
    Assert-Value $BackupPath "-BackupPath is required (a .tar.gz from -Action backup, or a folder containing one)."
    $file = $BackupPath
    if (Test-Path $BackupPath -PathType Container) {
      $file = Get-ChildItem $BackupPath -Filter "create-me-data-*.tar.gz" | Sort-Object Name | Select-Object -Last 1 -ExpandProperty FullName
      Assert-Value $file "No create-me-data-*.tar.gz found in $BackupPath."
    }
    if (-not $Force) {
      $answer = Read-Host "Restore $file over the current data on $HostName? (yes/no)"
      if ($answer -ne "yes") { Write-Host "Aborted."; return }
    }
    Copy-ToRemote $file "/tmp/create-me-restore.tar.gz"
    Invoke-Remote @"
set -euo pipefail
$Compose stop app
sudo rm -rf $RemoteRoot/data
sudo tar -xzf /tmp/create-me-restore.tar.gz -C $RemoteRoot
sudo chown -R 1001:1001 $RemoteRoot/data
rm -f /tmp/create-me-restore.tar.gz
$Compose start app
"@
    Write-Host "Restore complete."
  }

  "database-reset" {
    if (-not $Force) { throw "This deletes ALL saved photos on $HostName. Re-run with -Force to confirm." }
    # The photo index is in memory, so restart the app after clearing.
    Invoke-Remote @"
set -euo pipefail
$Compose stop app
sudo find $RemoteRoot/data -mindepth 1 -delete
$Compose start app
"@
    Write-Host "All saved photos deleted."
  }

  "logs" {
    & ssh @sshOpts -t $Target "$Compose logs -f --tail 200"
  }

  "teardown" {
    Invoke-Remote "set -euo pipefail; $Compose down"
    Write-Host "Containers removed. Photos remain in $RemoteRoot/data on the instance."
    Write-Host "Delete the Lightsail instance (and its static IP) in the console to stop billing."
  }
}
