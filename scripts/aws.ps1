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

  Image generation still uses Gemini on Vertex AI, so the instance needs GCP
  credentials: pass -GcpKeyPath with a service-account key JSON (role
  "Vertex AI User", roles/aiplatform.user) or an authorized-user ADC file.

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
    -GcpKeyPath ./vertex-sa.json -VertexProjectId YOUR_PROJECT_ID -SessionCodes "my-event:1" -OperatorPin 4821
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

  [string]$VertexProjectId,
  [string]$VertexLocation,
  [string]$GcpKeyPath,

  # Lightsail instance name; when set and the aws CLI is available, setup
  # opens ports 80/443 on the instance firewall.
  [string]$InstanceName,

  [string]$BackupPath,
  [switch]$Force
)

$ErrorActionPreference = "Stop"
$RemoteRoot = "/opt/create-me"
$ComposeFile = "$RemoteRoot/app/deploy/lightsail/docker-compose.yml"
$Compose = "sudo docker compose --env-file $RemoteRoot/app.env -f $ComposeFile"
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
    Assert-Value $GcpKeyPath "-GcpKeyPath is required: a GCP service-account key JSON with the Vertex AI User role."
    if (-not (Test-Path $GcpKeyPath)) { throw "GCP key file not found: $GcpKeyPath" }
    if (-not $VertexProjectId) {
      $keyJson = Get-Content $GcpKeyPath -Raw | ConvertFrom-Json
      $VertexProjectId = $keyJson.project_id
      Assert-Value $VertexProjectId "-VertexProjectId is required (it couldn't be read from the key file)."
    }
    if ($SessionCodes -eq "demo:1") {
      Write-Warning "Using the default session code 'demo'. Pass -SessionCodes for a real event."
    }

    $siteAddress = Get-SiteAddress
    $repoRoot = (& git rev-parse --show-toplevel).Trim()
    $status = & git -C $repoRoot status --porcelain
    if ($status) { Write-Warning "Uncommitted changes are NOT deployed - only HEAD is uploaded." }

    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("create-me-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
      $archive = Join-Path $tmp "app.tar.gz"
      & git -C $repoRoot archive --format=tar.gz -o $archive HEAD
      if ($LASTEXITCODE -ne 0) { throw "git archive failed." }

      $envLines = @(
        "SITE_ADDRESS=$siteAddress",
        "SESSION_CODES=$SessionCodes",
        "VERTEX_PROJECT_ID=$VertexProjectId"
      )
      if ($VertexLocation) { $envLines += "VERTEX_LOCATION=$VertexLocation" }
      if ($OperatorPin) { $envLines += "OPERATOR_PIN=$OperatorPin" }
      $envFile = Join-Path $tmp "app.env"
      [IO.File]::WriteAllText($envFile, (($envLines -join "`n") + "`n"))

      Write-Host "Uploading code and configuration..."
      Copy-ToRemote $archive "/tmp/create-me-app.tar.gz"
      Copy-ToRemote $envFile "/tmp/create-me-app.env"
      Copy-ToRemote (Resolve-Path $GcpKeyPath).Path "/tmp/create-me-gcp.json"
    } finally {
      Remove-Item -Recurse -Force $tmp
    }

    Write-Host "Building and starting containers (first build takes a few minutes)..."
    Invoke-Remote @"
set -euo pipefail
sudo rm -rf $RemoteRoot/app && sudo mkdir -p $RemoteRoot/app $RemoteRoot/data
sudo tar -xzf /tmp/create-me-app.tar.gz -C $RemoteRoot/app
sudo install -m 600 -o root -g root /tmp/create-me-app.env $RemoteRoot/app.env
# Readable by the container's appuser (uid 1001) only.
sudo install -m 400 -o 1001 -g 1001 /tmp/create-me-gcp.json $RemoteRoot/gcp-credentials.json
sudo chown -R 1001:1001 $RemoteRoot/data
rm -f /tmp/create-me-app.tar.gz /tmp/create-me-app.env /tmp/create-me-gcp.json
$Compose up -d --build --remove-orphans
sudo docker image prune -f >/dev/null
$Compose ps
"@
    Write-Host ""
    Write-Host "Deployed. Kiosk: https://$siteAddress/   Portal: https://$siteAddress/portal"
    Write-Host "The HTTPS certificate is issued on first request; allow ~30 seconds."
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
