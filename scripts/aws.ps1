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
  $Script | & ssh @sshOpts $Target "sed 's/\r$//' | bash -se"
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
    if (-not $Shared) {
      Invoke-Remote @'
sudo sh -c 'if [ -e /opt/create-me/shared-mode ] || [ -L /opt/create-me/shared-mode ]; then echo "Existing shared deployment requires -Shared; refusing to switch to standalone." >&2; exit 1; fi'
'@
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
    $deploymentId = [guid]::NewGuid().ToString("N")
    $remoteTemp = "/tmp/create-me-$deploymentId"
    $stagedSecret = "$RemoteRoot/secrets/.gemini-api-key.$deploymentId.new"
    $remoteTempCreated = $false
    $secretReserved = $false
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
      $remoteTempCreated = $true
      Write-Host "Uploading code and configuration..."
      Copy-ToRemote $archive "$remoteTemp/app.tar.gz"
      Copy-ToRemote $envFile "$remoteTemp/app.env"

      $secretPrepare = 'sudo sh -c ''set -eu; umask 077; install -d -m 711 -o root -g root /opt/create-me/secrets; (set -C; : > "KEY_STAGE")'''.Replace('KEY_STAGE', $stagedSecret)
      Invoke-Remote $secretPrepare
      $secretReserved = $true
      $secretCommand = 'sudo sh -c ''set -eu; t=KEY_STAGE; test -f "$t"; test ! -L "$t"; trap "rm -f $t" EXIT; trap "exit 1" HUP INT TERM; head -c KEY_LENGTH > "$t"; test "$(wc -c < "$t")" -eq KEY_LENGTH; chown 1001:1001 "$t"; chmod 400 "$t"; trap - EXIT HUP INT TERM'''.Replace('KEY_STAGE', $stagedSecret).Replace('KEY_LENGTH', [string]$geminiKey.Length)
      $geminiKey | & ssh @sshOpts $Target $secretCommand
      if ($LASTEXITCODE -ne 0) { throw "Gemini key upload failed." }

      $sharedFlag = if ($Shared) { "1" } else { "0" }
      $deployScript = @'
sudo bash -se <<'CREATE_ME_DEPLOY'
set -euo pipefail
umask 077
root=/opt/create-me
id=DEPLOYMENT_ID
remote_temp=REMOTE_TEMP
shared=SHARED_FLAG
marker="$root/shared-mode"
marker_anchor="$root/.shared-mode.$id.new"
app_stage="$root/.app.$id.new"
app_backup="$root/.app.$id.previous"
env_stage="$root/.app.env.$id.new"
env_backup="$root/.app.env.$id.previous"
key="$root/secrets/gemini-api-key"
key_stage="$root/secrets/.gemini-api-key.$id.new"
key_anchor="$root/secrets/.gemini-api-key.$id.active"
key_backup="$root/secrets/.gemini-api-key.$id.previous"
override="$root/.compose.$id.rollback.yml"
app_image="create-me-rollback:$id"
caddy_image="create-me-caddy-rollback:$id"

exec 9>"$root/.deploy.lock"
if ! flock -n 9; then
  echo 'Another CREATE ME deployment is in progress.' >&2
  exit 1
fi
marker_was_present=0
if [ -e "$marker" ] || [ -L "$marker" ]; then
  if [ "$shared" -ne 1 ]; then
    echo 'Existing shared deployment requires -Shared; refusing to switch to standalone.' >&2
    exit 1
  fi
  if [ ! -f "$marker" ]; then
    echo 'The shared-mode marker is not a regular file.' >&2
    exit 1
  fi
  marker_was_present=1
fi
for path in "$marker_anchor" "$app_stage" "$app_backup" "$env_stage" "$env_backup" "$key_anchor" "$key_backup" "$override"; do
  if [ -e "$path" ] || [ -L "$path" ]; then
    echo 'Deployment transaction paths already exist; refusing to overwrite them.' >&2
    exit 1
  fi
done
if [ ! -f "$key_stage" ] || [ -L "$key_stage" ]; then
  echo 'The staged Gemini key is missing or invalid.' >&2
  exit 1
fi

app_staged=0
env_staged=0
app_saved=0
env_saved=0
app_installed=0
env_installed=0
app_install_started=0
env_install_started=0
old_key_saved=0
anchor_created=0
key_rotation_started=0
marker_anchor_created=0
marker_creation_started=0
app_touched=0
caddy_touched=0
app_tagged=0
caddy_tagged=0
app_tag_kept=0
caddy_tag_kept=0
override_created=0
committed=0
key_restored=1
config_restored=1
mode_restored=1
previous_app_running=
previous_caddy_running=

service_ids() {
  docker ps -q --filter 'label=com.docker.compose.project=create-me' --filter "label=com.docker.compose.service=$1"
}

contains_id() {
  local candidate="$1" previous="$2" item
  for item in $previous; do
    [ "$item" = "$candidate" ] && return 0
  done
  return 1
}

is_running() {
  [ "$(docker inspect --format '{{.State.Running}}' "$1" 2>/dev/null)" = true ]
}

write_override() {
  if [ "$override_created" -eq 0 ]; then
    override_created=1
    {
      printf 'services:\n'
      if [ "$app_tagged" -eq 1 ]; then printf '  app:\n    image: %s\n' "$app_image"; fi
      if [ "$caddy_tagged" -eq 1 ]; then printf '  caddy:\n    image: %s\n' "$caddy_image"; fi
    } > "$override" || return 1
  fi
}

recover_service() {
  local service="$1" previous="$2" tagged="$3" item count=0 restored=1 current
  for item in $previous; do
    count=$((count + 1))
    if ! is_running "$item"; then
      docker start "$item" >/dev/null 2>&1 || restored=0
    fi
    if ! is_running "$item"; then restored=0; fi
  done
  if ! current="$(service_ids "$service")"; then
    printf 'Could not inspect %s containers during rollback.\n' "$service" >&2
    return 1
  fi
  if [ "$restored" -eq 1 ]; then
    for item in $current; do
      if ! contains_id "$item" "$previous"; then
        if ! docker stop "$item" >/dev/null 2>&1; then
          printf 'Could not stop a replacement %s container during rollback.\n' "$service" >&2
          restored=0
        fi
      fi
    done
    [ "$restored" -eq 1 ]
    return
  fi
  if [ -z "$current" ] && [ "$count" -eq 1 ] && [ "$tagged" -eq 1 ] && [ "$config_restored" -eq 1 ] &&
     { [ "$service" != app ] || { [ "$key_restored" -eq 1 ] && [ "$old_key_saved" -eq 1 ]; }; } &&
     [ -f "$root/app.env" ] && [ -f "$root/app/deploy/lightsail/docker-compose.yml" ]; then
    local -a args=(--env-file "$root/app.env" -f "$root/app/deploy/lightsail/docker-compose.yml")
    if [ "$marker_was_present" -eq 1 ]; then
      args+=(-f "$root/app/deploy/lightsail/docker-compose.shared.yml")
    fi
    if write_override && docker compose "${args[@]}" -f "$override" up -d --no-build --no-deps --force-recreate "$service" >/dev/null 2>&1; then
      if [ "$service" = app ]; then app_tag_kept=1; else caddy_tag_kept=1; fi
      printf 'Restored the previous %s container.\n' "$service" >&2
      return 0
    fi
  fi
  if [ -n "$current" ]; then
    printf 'Could not restore the previous %s container; leaving the running replacement untouched.\n' "$service" >&2
  else
    printf 'Could not restore the previous %s container automatically.\n' "$service" >&2
  fi
  return 1
}

finish() {
  local status=$?
  trap - EXIT HUP INT TERM
  set +e
  if [ -e "$app_backup" ] || [ -L "$app_backup" ]; then app_saved=1; fi
  if [ -e "$env_backup" ] || [ -L "$env_backup" ]; then env_saved=1; fi
  if [ -e "$key_backup" ] || [ -L "$key_backup" ]; then old_key_saved=1; fi
  if [ -e "$key_anchor" ] || [ -L "$key_anchor" ]; then anchor_created=1; fi
  if [ "$app_install_started" -eq 1 ] && [ ! -e "$app_stage" ] && [ ! -L "$app_stage" ] && { [ -e "$root/app" ] || [ -L "$root/app" ]; }; then app_installed=1; fi
  if [ "$env_install_started" -eq 1 ] && [ ! -e "$env_stage" ] && [ ! -L "$env_stage" ] && { [ -e "$root/app.env" ] || [ -L "$root/app.env" ]; }; then env_installed=1; fi
  if [ "$committed" -eq 0 ]; then
    if [ "$key_rotation_started" -eq 1 ]; then
      if [ "$old_key_saved" -eq 1 ]; then
        if [ ! -f "$key_backup" ]; then
          echo 'The previous Gemini key backup is missing.' >&2
          key_restored=0
        else
          if ! cat "$key_backup" > "$key_anchor"; then
            echo 'Could not restore the key in containers using the new bind mount.' >&2
            key_restored=0
          fi
          if [ -e "$key" ] && [ "$key" -ef "$key_backup" ]; then
            if ! rm -f -- "$key_backup"; then
              echo 'Could not remove the extra previous-key link.' >&2
            fi
          elif ! mv -fT -- "$key_backup" "$key"; then
            printf 'Could not restore the previous Gemini key; its backup remains at %s.\n' "$key_backup" >&2
            key_restored=0
          fi
        fi
      else
        if ! : > "$key_anchor"; then
          echo 'Could not clear the key in containers using the new bind mount.' >&2
          key_restored=0
        fi
        if [ -e "$key" ] && [ "$key" -ef "$key_anchor" ]; then
          if ! rm -f -- "$key"; then
            echo 'Could not remove the key from the failed initial deployment.' >&2
            key_restored=0
          fi
        elif [ -e "$key" ] || [ -L "$key" ]; then
          echo 'The key path changed during deployment and was left untouched.' >&2
          key_restored=0
        fi
      fi
    elif [ "$old_key_saved" -eq 1 ]; then
      if ! rm -f -- "$key_backup"; then echo 'Could not remove the extra previous-key link.' >&2; fi
    fi
    if [ "$marker_creation_started" -eq 1 ]; then
      if [ -e "$marker" ] && [ "$marker" -ef "$marker_anchor" ]; then
        if ! rm -f -- "$marker"; then
          echo 'Could not restore the previous deployment mode.' >&2
          config_restored=0
          mode_restored=0
        fi
      elif [ -e "$marker" ] || [ -L "$marker" ]; then
        echo 'The shared-mode marker changed during deployment and was left untouched.' >&2
        config_restored=0
        mode_restored=0
      fi
    elif [ "$shared" -eq 0 ] && { [ -e "$marker" ] || [ -L "$marker" ]; }; then
      echo 'The shared-mode marker appeared during deployment and was left untouched.' >&2
      config_restored=0
      mode_restored=0
    fi
    if [ "$env_installed" -eq 1 ] && ! mv -T -- "$root/app.env" "$env_stage"; then
      echo 'Could not move the failed deployment configuration aside.' >&2
      config_restored=0
    fi
    if [ "$env_saved" -eq 1 ]; then
      if [ -e "$root/app.env" ] || [ -L "$root/app.env" ] || ! mv -T -- "$env_backup" "$root/app.env"; then
        printf 'Could not restore the previous configuration; its backup remains at %s.\n' "$env_backup" >&2
        config_restored=0
      fi
    fi
    if [ "$app_installed" -eq 1 ] && ! mv -T -- "$root/app" "$app_stage"; then
      echo 'Could not move the failed deployment files aside.' >&2
      config_restored=0
    fi
    if [ "$app_saved" -eq 1 ]; then
      if [ -e "$root/app" ] || [ -L "$root/app" ] || ! mv -T -- "$app_backup" "$root/app"; then
        printf 'Could not restore the previous application files; their backup remains at %s.\n' "$app_backup" >&2
        config_restored=0
      fi
    fi
    if [ "$app_touched" -eq 1 ]; then recover_service app "$previous_app_running" "$app_tagged" || true; fi
    if [ "$caddy_touched" -eq 1 ]; then
      if [ "$mode_restored" -eq 1 ]; then
        recover_service caddy "$previous_caddy_running" "$caddy_tagged" || true
      else
        echo 'Leaving the proxy untouched because the deployment mode changed.' >&2
      fi
    fi
    if [ "$status" -eq 0 ]; then status=1; fi
  else
    if [ "$old_key_saved" -eq 1 ] && ! rm -f -- "$key_backup"; then
      echo 'Could not remove the previous Gemini key backup.' >&2
      status=1
    fi
    if [ "$app_saved" -eq 1 ] && ! rm -rf -- "$app_backup"; then
      echo 'Could not remove the previous application files.' >&2
      status=1
    fi
    if [ "$env_saved" -eq 1 ] && ! rm -f -- "$env_backup"; then
      echo 'Could not remove the previous deployment configuration.' >&2
      status=1
    fi
  fi
  if [ "$marker_anchor_created" -eq 1 ] && ! rm -f -- "$marker_anchor"; then
    echo 'Could not remove the temporary shared-mode marker.' >&2
    status=1
  fi
  if [ "$anchor_created" -eq 1 ] && ! rm -f -- "$key_anchor"; then
    echo 'Could not remove the temporary Gemini key link.' >&2
    status=1
  fi
  if ! rm -f -- "$key_stage"; then
    echo 'Could not remove the staged Gemini key.' >&2
    status=1
  fi
  if [ "$app_staged" -eq 1 ] && ! rm -rf -- "$app_stage"; then
    echo 'Could not remove the staged application files.' >&2
    status=1
  fi
  if [ "$env_staged" -eq 1 ] && ! rm -f -- "$env_stage"; then
    echo 'Could not remove the staged deployment configuration.' >&2
    status=1
  fi
  if [ "$override_created" -eq 1 ] && ! rm -f -- "$override"; then
    echo 'Could not remove the rollback configuration.' >&2
    status=1
  fi
  if [ "$app_tagged" -eq 1 ] && [ "$app_tag_kept" -eq 0 ]; then
    docker image rm "$app_image" >/dev/null 2>&1 || echo 'Could not remove the temporary app image tag.' >&2
  fi
  if [ "$caddy_tagged" -eq 1 ] && [ "$caddy_tag_kept" -eq 0 ]; then
    docker image rm "$caddy_image" >/dev/null 2>&1 || echo 'Could not remove the temporary Caddy image tag.' >&2
  fi
  if [ "$committed" -eq 1 ] && [ "$status" -ne 0 ]; then
    echo 'Deployment was applied; a later failure did not roll back the key rotation.' >&2
  fi
  exit "$status"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM

previous_app_running="$(service_ids app)"
previous_caddy_running="$(service_ids caddy)"
for item in $previous_app_running; do
  image="$(docker inspect --format '{{.Image}}' "$item")"
  docker image tag "$image" "$app_image"
  app_tagged=1
  break
done
for item in $previous_caddy_running; do
  image="$(docker inspect --format '{{.Image}}' "$item")"
  docker image tag "$image" "$caddy_image"
  caddy_tagged=1
  break
done

app_staged=1
mkdir "$app_stage"
tar -xzf "$remote_temp/app.tar.gz" -C "$app_stage"
env_staged=1
install -m 600 -o root -g root "$remote_temp/app.env" "$env_stage"
if [ -e "$root/app" ] || [ -L "$root/app" ]; then
  mv -T -- "$root/app" "$app_backup"
  app_saved=1
fi
app_install_started=1
mv -T -- "$app_stage" "$root/app"
app_installed=1
if [ -e "$root/app.env" ] || [ -L "$root/app.env" ]; then
  mv -T -- "$root/app.env" "$env_backup"
  env_saved=1
fi
env_install_started=1
mv -T -- "$env_stage" "$root/app.env"
env_installed=1

compose_args=(--env-file "$root/app.env" -f "$root/app/deploy/lightsail/docker-compose.yml")
if [ "$shared" -eq 1 ]; then
  compose_args+=(-f "$root/app/deploy/lightsail/docker-compose.shared.yml")
  docker network inspect osantosfreelance-shared >/dev/null 2>&1 || docker network create osantosfreelance-shared >/dev/null 2>&1 || docker network inspect osantosfreelance-shared >/dev/null
fi
docker compose "${compose_args[@]}" build app
if [ "$shared" -eq 0 ] && { [ -e "$marker" ] || [ -L "$marker" ]; }; then
  echo 'Existing shared deployment requires -Shared; refusing to switch to standalone.' >&2
  exit 1
fi
mkdir -p "$root/data"
chown -R 1001:1001 "$root/data"
ln -- "$key_stage" "$key_anchor"
anchor_created=1
if [ -e "$key" ] || [ -L "$key" ]; then
  if [ ! -f "$key" ] || [ -L "$key" ]; then
    echo 'The existing Gemini key is not a regular file.' >&2
    exit 1
  fi
  ln -- "$key" "$key_backup"
  old_key_saved=1
fi
key_rotation_started=1
mv -fT -- "$key_stage" "$key"
app_touched=1
docker compose "${compose_args[@]}" up -d --no-build --no-deps --force-recreate app
caddy_touched=1
if [ "$shared" -eq 1 ]; then
  docker compose --env-file "$root/app.env" -f "$root/app/deploy/lightsail/docker-compose.yml" stop caddy
  if [ "$marker_was_present" -eq 0 ]; then
    marker_anchor_created=1
    (set -C; : > "$marker_anchor")
    marker_creation_started=1
    ln -- "$marker_anchor" "$marker"
  fi
else
  if [ -e "$marker" ] || [ -L "$marker" ]; then
    echo 'Existing shared deployment requires -Shared; refusing to switch to standalone.' >&2
    exit 1
  fi
  docker compose "${compose_args[@]}" up -d --no-build --no-deps --force-recreate caddy
fi
docker compose "${compose_args[@]}" ps
committed=1
CREATE_ME_DEPLOY
'@
      $deployScript = $deployScript.Replace('DEPLOYMENT_ID', $deploymentId).Replace('REMOTE_TEMP', $remoteTemp).Replace('SHARED_FLAG', $sharedFlag)
      Write-Host "Building and starting containers (first build takes a few minutes)..."
      Invoke-Remote $deployScript
    } finally {
      $geminiKey = $null
      Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
      if ($remoteTempCreated) {
        try {
          $cleanupScript = "status=0; rm -rf -- $remoteTemp || status=1"
          if ($secretReserved) { $cleanupScript += "; sudo rm -f -- $stagedSecret || status=1" }
          $cleanupScript += '; exit $status'
          Invoke-Remote $cleanupScript
        } catch {
          Write-Warning "Could not remove remote deployment temporary files."
        }
      }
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
