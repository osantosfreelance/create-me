<#
.SYNOPSIS
  Multi-purpose GCP helper for the create-me Cloud Run service.

.DESCRIPTION
  One entry point for every GCP-side operation, selected with -Action:

    setup           Prepare infrastructure only: enable the required APIs
                    (including Vertex AI), create the photo bucket, and
                    (re-)apply the IAM bindings the service needs for the photo
                    bucket and for calling the Gemini image model on
                    Vertex AI. Safe to re-run; it never builds or deploys.

    deploy          Full deploy: everything `setup` does (the bucket is created
                    on demand), then build + push the image and roll out a new
                    Cloud Run revision.

  Image generation runs on Vertex AI (model id configured in
  `server/gemini.js`, overridable with -VertexImageModel) using the Cloud
  Run service's own IAM identity (its attached service account) — there is no
  API key and no Google AI Studio / personal account involved, so request data
  and billing stay inside -ProjectId. The deployed revision authenticates to
  Vertex AI automatically via the metadata server; `setup`/`deploy` just need
  to grant that service account `roles/aiplatform.user` once, which both
  actions do.

    database-reset  Delete every saved photo from the bucket and restart the
                    service so its in-memory photo index is rebuilt, leaving
                    the deployment as if it were freshly provisioned.

    backup          Download the bucket, including photo metadata and images,
                    to a new local directory specified by -BackupPath.

    restore         Merge a completed backup into the existing bucket and
                    restart the service to rebuild its in-memory index.

    verify          Smoke-test the deployed service over HTTP: kiosk and portal
                    pages load with the expected controls, /api/health reports
                    the AI as configured, and OPERATOR_PIN is set. Read-only;
                    use -Proxy on networks that need an HTTP proxy.

    teardown        Remove everything this script creates: the Cloud Run
                    service, the photo bucket (including every saved photo),
                    the pushed container image, and the service account's
                    roles/aiplatform.user grant for Vertex AI. The GCP project
                    itself — and the enabled APIs — are left intact.

.EXAMPLE
  pwsh ./scripts/gcp.ps1 -Action setup -ProjectId YOUR_PROJECT_ID

.EXAMPLE
  pwsh ./scripts/gcp.ps1 -Action deploy -ProjectId YOUR_PROJECT_ID

.EXAMPLE
  pwsh ./scripts/gcp.ps1 -Action database-reset -ProjectId YOUR_PROJECT_ID -Force

.EXAMPLE
  pwsh ./scripts/gcp.ps1 -Action backup -ProjectId YOUR_PROJECT_ID -BackupPath C:\backups\create-me-2026

.EXAMPLE
  pwsh ./scripts/gcp.ps1 -Action restore -ProjectId YOUR_PROJECT_ID -BackupPath C:\backups\create-me-2026

.EXAMPLE
  pwsh ./scripts/gcp.ps1 -Action verify -ProjectId YOUR_PROJECT_ID

.EXAMPLE
  pwsh ./scripts/gcp.ps1 -Action teardown -ProjectId YOUR_PROJECT_ID
#>
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("setup", "deploy", "database-reset", "backup", "restore", "verify", "teardown")]
  [string]$Action,

  [Parameter(Mandatory = $true)]
  [string]$ProjectId,
  [string]$Region = "europe-west1",
  [string]$ServiceName = "create-me",
  # Pipe-separated `code:assetIndex` pairs ("|" avoids clashing with gcloud's
  # comma-delimited --set-env-vars parsing).
  [string]$SessionCodes = "demo:1",
  # GCS bucket mounted into the service at /data so saved photos survive
  # restarts and redeploys. Defaults to "<ProjectId>-<ServiceName>-photos".
  [string]$BucketName = "",
  # Vertex AI location used to call the image model. Defaults to "global",
  # which is the only endpoint that serves the newest image models — a
  # specific region (e.g. "europe-west1") 404s unless that model is served
  # there. Use "eu" to keep processing inside the EU.
  [string]$VertexLocation = "",
  # Optional Vertex image model id override (see server/gemini.js). Empty
  # keeps the app's built-in default; set it to switch models without a code
  # change, e.g. -VertexImageModel gemini-2.5-flash-image.
  [string]$VertexImageModel = "",
  # A new directory for backup, or an existing completed backup for restore.
  [string]$BackupPath = "",
  # verify only: HTTP proxy (e.g. http://proxy:8080), used with your Windows credentials.
  [string]$Proxy = "",
  # database-reset / restore / teardown: skip the interactive confirmation.
  [switch]$Force
)

$ErrorActionPreference = "Stop"

# The container runs as this uid/gid (pinned in the Dockerfile). gcsfuse mounts
# are root-owned by default, so these are passed through as mount options —
# without them the app cannot write saved photos to /data.
$ContainerUid = 1001
$ContainerGid = 1001

# Docker build context and .env live at the repo root; resolve it from the
# script location so the script works from any working directory.
$RepoRoot = Split-Path -Parent $PSScriptRoot

if (-not $BucketName) {
  $BucketName = "$ProjectId-$ServiceName-photos"
}

if (-not $VertexLocation) {
  # NOT $Region: the newest image models (e.g. gemini-nano-banana-2.1) are
  # served only from the "global" endpoint, so pinning Vertex to the Cloud Run
  # region makes every generation fail with a 404 "Publisher model not found".
  # Use "eu" to keep processing inside the EU, or a specific region only if the
  # configured model is actually served there.
  $VertexLocation = "global"
}

function Invoke-Gcloud {
  param([Parameter(Mandatory = $true)][string[]]$GcloudArgs)
  & gcloud @GcloudArgs
  if ($LASTEXITCODE -ne 0) { throw "gcloud command failed: gcloud $($GcloudArgs -join ' ')" }
}

function Set-ActiveProject {
  Write-Host "Setting gcloud project to $ProjectId..."
  Invoke-Gcloud -GcloudArgs @("config", "set", "project", $ProjectId)
}

function Enable-RequiredApis {
  Write-Host "Enabling required APIs..."
  Invoke-Gcloud -GcloudArgs @("services", "enable", "run.googleapis.com", "artifactregistry.googleapis.com", "containerregistry.googleapis.com", "storage.googleapis.com", "aiplatform.googleapis.com")
}

# The service runs as the project's default compute service account unless
# overridden; both the bucket IAM binding and the Vertex AI IAM binding grant
# roles to this same identity.
function Get-ServiceAccount {
  $projectNumber = & gcloud projects describe $ProjectId --format="value(projectNumber)"
  if ($LASTEXITCODE -ne 0 -or -not $projectNumber) { throw "Could not resolve project number for $ProjectId" }
  return "$projectNumber-compute@developer.gserviceaccount.com"
}

function Set-VertexAiIam {
  $serviceAccount = Get-ServiceAccount

  Write-Host "Granting roles/aiplatform.user on project $ProjectId to $serviceAccount..."
  Invoke-Gcloud -GcloudArgs @(
    "projects", "add-iam-policy-binding", $ProjectId,
    "--member", "serviceAccount:$serviceAccount",
    "--role", "roles/aiplatform.user",
    "--condition=None"
  )
  Write-Host "✓ Vertex AI IAM configured" -ForegroundColor Green
}

# Used by teardown to decide whether there's anything to revoke/report, and to
# avoid a failing "remove" call when the grant was never applied (e.g. setup
# was never run, or it already failed/was skipped).
function Test-VertexAiIamGranted {
  param([Parameter(Mandatory = $true)][string]$ServiceAccount)

  $bindings = & gcloud projects get-iam-policy $ProjectId `
    --flatten="bindings[].members" `
    --filter="bindings.role=roles/aiplatform.user AND bindings.members=serviceAccount:$ServiceAccount" `
    --format="value(bindings.members)" 2>$null
  if ($LASTEXITCODE -ne 0) { return $false }
  return [bool]$bindings
}

function Test-BucketExists {
  # `buckets describe` exits non-zero when the bucket is absent, which is an
  # expected case here; don't let it trip $ErrorActionPreference.
  & gcloud storage buckets describe "gs://$BucketName" --project $ProjectId --format="value(name)" 2>$null | Out-Null
  return ($LASTEXITCODE -eq 0)
}

# Creates the bucket if missing. Returns $true when it had to create it, so the
# caller can decide whether the IAM binding also needs (re-)applying.
function New-PhotoBucketIfMissing {
  Write-Host "🏗  Ensuring photo bucket gs://$BucketName..." -ForegroundColor Cyan

  if (Test-BucketExists) {
    Write-Host "✓ Bucket gs://$BucketName already exists" -ForegroundColor Green
    return $false
  }

  Write-Host "Creating bucket gs://$BucketName in $Region..."
  Invoke-Gcloud -GcloudArgs @(
    "storage", "buckets", "create", "gs://$BucketName",
    "--project", $ProjectId,
    "--location", $Region,
    "--uniform-bucket-level-access",
    "--public-access-prevention"
  )
  Write-Host "✓ Bucket created" -ForegroundColor Green
  return $true
}

function Set-PhotoBucketIam {
  # The service runs as the project's default compute service account unless
  # overridden; it needs read/write on the bucket's objects to persist photos.
  $serviceAccount = Get-ServiceAccount

  Write-Host "Granting roles/storage.objectAdmin on gs://$BucketName to $serviceAccount..."
  Invoke-Gcloud -GcloudArgs @(
    "storage", "buckets", "add-iam-policy-binding", "gs://$BucketName",
    "--member", "serviceAccount:$serviceAccount",
    "--role", "roles/storage.objectAdmin",
    "--project", $ProjectId
  )
  Write-Host "✓ Bucket IAM configured" -ForegroundColor Green
}

# Vertex AI (and almost every billable GCP API) refuses to serve requests
# without an active billing account on the project — a project in this state
# would deploy successfully and then fail every single /api/generate call, so
# check for it up front with an actionable error instead.
function Confirm-BillingEnabled {
  $billingEnabled = & gcloud beta billing projects describe $ProjectId --format="value(billingEnabled)" 2>$null
  if ($LASTEXITCODE -ne 0) {
    Write-Host "⚠ Could not verify billing status for $ProjectId (continuing)." -ForegroundColor Yellow
    return
  }
  if ($billingEnabled -ne "True") {
    throw "Project $ProjectId has no active billing account. Vertex AI requires billing to be enabled — " +
      "link one at https://console.cloud.google.com/billing/linkedaccount?project=$ProjectId before continuing."
  }
  Write-Host "✓ Billing is enabled on $ProjectId" -ForegroundColor Green
}

function Test-ServiceExists {
  & gcloud run services describe $ServiceName --region $Region --project $ProjectId --format="value(name)" 2>$null | Out-Null
  return ($LASTEXITCODE -eq 0)
}

function Invoke-Setup {
  Write-Host "🔧 Preparing infrastructure for $ServiceName in $ProjectId..." -ForegroundColor Cyan
  Set-ActiveProject
  Confirm-BillingEnabled
  Enable-RequiredApis
  Write-Host ""
  New-PhotoBucketIfMissing | Out-Null
  # Unlike deploy, setup always re-applies both bindings so it can be used to
  # repair IAM on an existing bucket/project.
  Set-PhotoBucketIam
  Set-VertexAiIam
  Write-Host ""
  Write-Host "✅ Infrastructure ready." -ForegroundColor Green
  Write-Host "Photo bucket: gs://$BucketName" -ForegroundColor Green
  Write-Host "Vertex AI location: $VertexLocation" -ForegroundColor Green
  Write-Host "Next: pwsh ./scripts/gcp.ps1 -Action deploy -ProjectId $ProjectId" -ForegroundColor Green
}

function Invoke-Deploy {
  Write-Host "🔧 Deploying $ServiceName to Cloud Run..." -ForegroundColor Cyan
  Set-ActiveProject
  Confirm-BillingEnabled
  Enable-RequiredApis

  Write-Host ""
  # The service mounts this bucket at /data, so it MUST exist before the
  # revision starts. If it doesn't, the container dies on a gcsfuse mount error
  # that Cloud Run only surfaces as an opaque "failed to start and listen on
  # port" timeout — so create it on demand rather than requiring a separate
  # setup run.
  $bucketCreated = New-PhotoBucketIfMissing
  if ($bucketCreated) { Set-PhotoBucketIam }
  # Always (re-)applied: cheap/idempotent, and guarantees a freshly-created
  # project's compute service account can call Vertex AI before the first
  # /api/generate request ever reaches it.
  Set-VertexAiIam
  Write-Host ""

  $imageUrl = "gcr.io/$ProjectId/${ServiceName}:latest"

  Write-Host "Building Docker image: $imageUrl..."
  & docker build -f (Join-Path $RepoRoot "Dockerfile") -t $imageUrl $RepoRoot
  if ($LASTEXITCODE -ne 0) { throw "Docker build failed" }

  Write-Host "Pushing image to GCR..."
  & docker push $imageUrl
  if ($LASTEXITCODE -ne 0) { throw "Docker push failed" }

  Write-Host "Deploying to Cloud Run..."
  # --execution-environment=gen2 is required for GCS volume mounts.
  # min/max instances are pinned to 1 because the operator portal's WebSocket
  # subscribers are tracked in-process: a second instance would not see photos
  # saved against the first. --cpu-boost speeds up the (rare, since
  # min-instances=1) cold start; --concurrency=200 matches deploy/gcp/cloudbuild.yaml so
  # a burst of kiosk requests is never queued behind Cloud Run itself — the
  # only throughput ceiling in practice is Vertex AI's own quota.
  # Only pass VERTEX_IMAGE_MODEL when explicitly overridden, so the app's
  # built-in default model stays the single source of truth otherwise.
  $envVars = "FORCE_HTTP=true,DATA_DIR=/data,CREDITS_BUCKET=$BucketName,SESSION_CODES=$SessionCodes,VERTEX_PROJECT_ID=$ProjectId,VERTEX_LOCATION=$VertexLocation"
  if ($VertexImageModel) { $envVars += ",VERTEX_IMAGE_MODEL=$VertexImageModel" }

  Invoke-Gcloud -GcloudArgs @(
    "run", "deploy", $ServiceName,
    "--image", $imageUrl,
    "--region", $Region,
    "--project", $ProjectId,
    "--platform", "managed",
    "--allow-unauthenticated",
    "--port", "8080",
    "--memory", "512Mi",
    "--cpu", "1",
    "--cpu-boost",
    "--concurrency", "200",
    "--timeout", "3600",
    "--execution-environment", "gen2",
    "--min-instances", "1",
    "--max-instances", "1",
    "--add-volume", "name=photo-data,type=cloud-storage,bucket=$BucketName,mount-options=uid=$ContainerUid;gid=$ContainerGid",
    "--add-volume-mount", "volume=photo-data,mount-path=/data",
    "--set-env-vars", $envVars
  )

  # Public access is applied separately: some org policies (e.g. domain-restricted
  # sharing) block the allUsers binding that --allow-unauthenticated sets, and that
  # must not fail the whole deploy — the revision is already live at this point.
  Write-Host "Ensuring public access is enabled..."
  & gcloud run services add-iam-policy-binding $ServiceName `
    --region=$Region `
    --project=$ProjectId `
    --member=allUsers `
    --role=roles/run.invoker `
    --quiet 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Host "⚠ Could not grant public (allUsers) access — this is usually an org policy." -ForegroundColor Yellow
    Write-Host "  The service is deployed but will require authentication until an admin allows it." -ForegroundColor Yellow
  }
  else {
    Write-Host "✓ Public access enabled" -ForegroundColor Green
  }

  $serviceUrl = & gcloud run services describe $ServiceName --region $Region --project $ProjectId --format "value(status.url)" 2>$null
  if ($LASTEXITCODE -eq 0) {
    Write-Host ""
    Write-Host "✅ Deployment complete!" -ForegroundColor Green
    Write-Host "Service URL: $serviceUrl" -ForegroundColor Green
    Write-Host "Saved photos: gs://$BucketName (mounted at /data)" -ForegroundColor Green
    Write-Host "Vertex AI: project=$ProjectId location=$VertexLocation (via Cloud Run's compute service account)" -ForegroundColor Green
    Write-Host "Vertex AI uses pay-as-you-go dynamic shared quota — no fixed daily cap like the AI Studio free tier." -ForegroundColor Green
    Write-Host "If you ever see 429s under heavy concurrent load, check/raise quota here (filter by 'aiplatform'):" -ForegroundColor Green
    Write-Host "  https://console.cloud.google.com/iam-admin/quotas?project=$ProjectId" -ForegroundColor Green
  }
}

# Gates a destructive action behind typing the project id. Returns $false when
# the operator declines, so callers can bail out without deleting anything.
function Confirm-Destructive {
  param([Parameter(Mandatory = $true)][string]$Warning)

  if ($Force) { return $true }

  Write-Host ""
  Write-Host $Warning -ForegroundColor Yellow
  $answer = Read-Host "Type the project id ($ProjectId) to confirm"
  if ($answer -ne $ProjectId) {
    Write-Host "Aborted — no changes were made." -ForegroundColor Yellow
    return $false
  }
  return $true
}

function Restart-PhotoService {
  if (Test-ServiceExists) {
    Write-Host "Restarting the service so its photo index is rebuilt..."
    $stamp = [guid]::NewGuid().ToString()
    Invoke-Gcloud -GcloudArgs @(
      "run", "services", "update", $ServiceName,
      "--region", $Region,
      "--project", $ProjectId,
      "--update-env-vars", "DATA_RESET_AT=$stamp",
      "--quiet"
    )
    Write-Host "✓ Service restarted on a fresh revision" -ForegroundColor Green
  }
  else {
    Write-Host "⚠ Service $ServiceName not found in $Region — skipped the restart." -ForegroundColor Yellow
  }
}

function Invoke-Backup {
  if ([string]::IsNullOrWhiteSpace($BackupPath)) {
    throw "Specify a new local directory with -BackupPath."
  }
  if (Test-Path -LiteralPath $BackupPath) {
    throw "Backup path already exists: $BackupPath. Choose a new directory."
  }

  Set-ActiveProject
  if (-not (Test-BucketExists)) {
    throw "Bucket gs://$BucketName does not exist. Run -Action setup first."
  }

  $backupDir = New-Item -ItemType Directory -Path $BackupPath
  $dataDir = Join-Path $backupDir.FullName "data"
  New-Item -ItemType Directory -Path $dataDir | Out-Null
  Write-Host "Downloading gs://$BucketName to $dataDir..."
  Write-Host "⚠ Pause photo saves and deletions during backup for a consistent snapshot." -ForegroundColor Yellow
  Invoke-Gcloud -GcloudArgs @(
    "storage", "rsync", "gs://$BucketName", $dataDir,
    "--recursive", "--project", $ProjectId
  )

  # A manifest is written only after a successful transfer, so a failed backup
  # cannot be mistaken for a completed one.
  @{
    formatVersion = 1
    bucket = $BucketName
    project = $ProjectId
    createdAt = (Get-Date).ToUniversalTime().ToString("o")
  } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $backupDir.FullName "backup.json") -Encoding utf8
  Write-Host "✓ Backup complete: $($backupDir.FullName)" -ForegroundColor Green
  Write-Host "⚠ The backup contains photos and session codes; protect it accordingly." -ForegroundColor Yellow
}

function Invoke-Restore {
  if ([string]::IsNullOrWhiteSpace($BackupPath)) {
    throw "Specify a completed backup directory with -BackupPath."
  }
  $manifestPath = Join-Path $BackupPath "backup.json"
  $dataDir = Join-Path $BackupPath "data"
  if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf) -or
      -not (Test-Path -LiteralPath $dataDir -PathType Container)) {
    throw "Invalid or incomplete backup at ${BackupPath}: backup.json and data directory are required."
  }
  $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
  if ($manifest.formatVersion -ne 1 -or -not $manifest.bucket -or -not $manifest.project) {
    throw "Invalid or unsupported backup manifest at $manifestPath."
  }

  Set-ActiveProject
  if (-not (Test-BucketExists)) {
    throw "Bucket gs://$BucketName does not exist. Run -Action setup first."
  }
  Write-Host "Backup source: gs://$($manifest.bucket) (project $($manifest.project))"
  Write-Host "⚠ Pause photo saves and deletions during restore and restart to avoid inconsistent data." -ForegroundColor Yellow
  if (-not (Confirm-Destructive "Restore will overwrite matching objects in gs://$BucketName; other objects will be kept.")) {
    return
  }

  Write-Host "Uploading backup to gs://$BucketName..."
  try {
    Invoke-Gcloud -GcloudArgs @(
      "storage", "rsync", $dataDir, "gs://$BucketName",
      "--recursive", "--checksums-only", "--project", $ProjectId
    )
  }
  catch {
    throw "Restore upload failed and may be partial. Keep photo operations paused and retry restore before using the service. $($_.Exception.Message)"
  }
  Restart-PhotoService
  Write-Host "✓ Restore complete." -ForegroundColor Green
}

function Invoke-DatabaseReset {
  Write-Host "🧹 Resetting saved photo storage for $ServiceName..." -ForegroundColor Cyan
  Set-ActiveProject

  if (-not (Test-BucketExists)) {
    throw "Bucket gs://$BucketName does not exist. Run -Action setup first."
  }

  if (-not (Confirm-Destructive "This permanently deletes EVERY saved photo in gs://$BucketName.")) {
    return
  }

  Write-Host "Deleting objects under gs://$BucketName/..."
  # `storage rm` exits non-zero when the prefix matches nothing, which is the
  # already-empty case and not an error for a reset.
  & gcloud storage rm --recursive "gs://$BucketName/**" --project $ProjectId --quiet 2>$null
  if ($LASTEXITCODE -ne 0) {
    Write-Host "✓ Bucket was already empty" -ForegroundColor Green
  }
  else {
    Write-Host "✓ All saved photos deleted" -ForegroundColor Green
  }

  # The running revision hydrates its photo index once at boot and keeps it in
  # memory, so emptying the bucket is not enough — the service has to be
  # restarted or it will keep serving entries for files that no longer exist.
  Restart-PhotoService

  Write-Host ""
  Write-Host "✅ Storage reset complete — the deployment is back to a fresh state." -ForegroundColor Green
}

function Invoke-Teardown {
  Write-Host "🔥 Tearing down $ServiceName in $ProjectId..." -ForegroundColor Cyan
  Set-ActiveProject

  $imageUrl = "gcr.io/$ProjectId/$ServiceName"
  $serviceExists = Test-ServiceExists
  $bucketExists = Test-BucketExists
  $serviceAccount = Get-ServiceAccount
  $vertexIamGranted = Test-VertexAiIamGranted -ServiceAccount $serviceAccount

  if (-not $serviceExists -and -not $bucketExists -and -not $vertexIamGranted) {
    Write-Host "✓ Nothing to tear down — no service, bucket or Vertex AI grant found." -ForegroundColor Green
    return
  }

  Write-Host ""
  Write-Host "The following will be PERMANENTLY deleted/revoked:" -ForegroundColor Yellow
  if ($serviceExists) { Write-Host "  - Cloud Run service $ServiceName ($Region)" -ForegroundColor Yellow }
  if ($bucketExists) { Write-Host "  - Bucket gs://$BucketName and every saved photo in it" -ForegroundColor Yellow }
  Write-Host "  - Container images under $imageUrl" -ForegroundColor Yellow
  if ($vertexIamGranted) { Write-Host "  - roles/aiplatform.user grant on $serviceAccount (Vertex AI access)" -ForegroundColor Yellow }
  Write-Host "The GCP project itself is NOT deleted, and the Vertex AI API is left enabled (it costs nothing by itself)." -ForegroundColor Yellow

  if (-not (Confirm-Destructive "This cannot be undone.")) { return }

  if ($serviceExists) {
    Write-Host "Deleting Cloud Run service $ServiceName..."
    Invoke-Gcloud -GcloudArgs @(
      "run", "services", "delete", $ServiceName,
      "--region", $Region,
      "--project", $ProjectId,
      "--quiet"
    )
    Write-Host "✓ Service deleted" -ForegroundColor Green
  }
  else {
    Write-Host "⚠ Service $ServiceName not found in $Region — skipped." -ForegroundColor Yellow
  }

  # The bucket must be emptied before it can be removed; `buckets delete`
  # refuses to touch a non-empty bucket.
  if ($bucketExists) {
    Write-Host "Emptying gs://$BucketName..."
    & gcloud storage rm --recursive "gs://$BucketName/**" --project $ProjectId --quiet 2>$null | Out-Null

    Write-Host "Deleting bucket gs://$BucketName..."
    Invoke-Gcloud -GcloudArgs @(
      "storage", "buckets", "delete", "gs://$BucketName",
      "--project", $ProjectId,
      "--quiet"
    )
    Write-Host "✓ Bucket deleted" -ForegroundColor Green
  }
  else {
    Write-Host "⚠ Bucket gs://$BucketName not found — skipped." -ForegroundColor Yellow
  }

  # Vertex AI itself has no deployed/provisioned resource to delete (the app
  # calls Google's shared publisher image model directly) — the only
  # thing `setup`/`deploy` created on that side is this IAM grant, so revoke
  # it to leave the service account with no standing Vertex AI access.
  if ($vertexIamGranted) {
    Write-Host "Revoking roles/aiplatform.user from $serviceAccount..."
    & gcloud projects remove-iam-policy-binding $ProjectId `
      --member="serviceAccount:$serviceAccount" `
      --role="roles/aiplatform.user" `
      --condition=None `
      --quiet 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) {
      Write-Host "⚠ Could not revoke roles/aiplatform.user from $serviceAccount" -ForegroundColor Yellow
    }
    else {
      Write-Host "✓ Vertex AI IAM grant revoked" -ForegroundColor Green
    }
  }
  else {
    Write-Host "⚠ No roles/aiplatform.user grant found on $serviceAccount — skipped." -ForegroundColor Yellow
  }

  # Image cleanup is best-effort: the registry may never have been pushed to,
  # and a leftover image costs only storage — it must not fail the teardown.
  Write-Host "Deleting container images under $imageUrl..."
  $digests = & gcloud container images list-tags $imageUrl --format="value(digest)" --project $ProjectId 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $digests) {
    Write-Host "⚠ No container images found (or registry not accessible) — skipped." -ForegroundColor Yellow
  }
  else {
    foreach ($digest in $digests) {
      & gcloud container images delete "${imageUrl}@${digest}" --quiet --force-delete-tags --project $ProjectId 2>$null | Out-Null
      if ($LASTEXITCODE -ne 0) {
        Write-Host "⚠ Could not delete image ${imageUrl}@${digest}" -ForegroundColor Yellow
      }
    }
    Write-Host "✓ Container images deleted" -ForegroundColor Green
  }

  Write-Host ""
  Write-Host "✅ Teardown complete — the project is empty of $ServiceName resources." -ForegroundColor Green
  Write-Host "Re-create it with: pwsh ./scripts/gcp.ps1 -Action deploy -ProjectId $ProjectId" -ForegroundColor Green
}

function Invoke-Verify {
  $serviceUrl = & gcloud run services describe $ServiceName --region $Region --project $ProjectId --format "value(status.url)" 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $serviceUrl) {
    throw "Service $ServiceName not found in $Region. Deploy it first."
  }
  Write-Host "🔎 Verifying $serviceUrl..." -ForegroundColor Cyan
  $script:failures = 0
  function Get-Page([string]$Path, [string]$Method = "GET", [string]$Body = $null) {
    $request = @{ Uri = "$serviceUrl$Path"; Method = $Method; UseBasicParsing = $true; TimeoutSec = 30 }
    if ($Body) { $request.Body = $Body; $request.ContentType = "application/json" }
    if ($Proxy) { $request.Proxy = $Proxy; $request.ProxyUseDefaultCredentials = $true }
    try {
      $response = Invoke-WebRequest @request
      return [pscustomobject]@{ Status = [int]$response.StatusCode; Content = [string]$response.Content }
    }
    catch {
      $status = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 0 }
      return [pscustomobject]@{ Status = $status; Content = [string]$_.ErrorDetails.Message }
    }
  }
  function Test-Check([string]$Label, [bool]$Ok, [string]$Detail = "") {
    if ($Ok) { Write-Host "  ✓ $Label" -ForegroundColor Green }
    else {
      Write-Host "  ✗ $Label $Detail" -ForegroundColor Red
      $script:failures++
    }
  }

  $kiosk = Get-Page "/"
  Test-Check "kiosk page loads" ($kiosk.Status -eq 200) "(HTTP $($kiosk.Status))"
  $missing = @("admin-camera", "btn-admin-mirror", "admin-identity", "admin-image-size", "admin-preview-video",
    "result-identity-checking", "btn-regenerate", "btn-start-over") |
    Where-Object { $kiosk.Content -notmatch "id=`"$_`"" }
  Test-Check "kiosk has the operator and result controls" (-not $missing) "(missing: $($missing -join ', '))"

  $portal = Get-Page "/portal.html"
  Test-Check "portal page loads" ($portal.Status -eq 200 -and $portal.Content -match 'id="gallery-grid"') "(HTTP $($portal.Status))"

  $health = Get-Page "/api/health"
  $healthOk = $false
  if ($health.Status -eq 200) { $json = $health.Content | ConvertFrom-Json; $healthOk = $json.ok -and $json.configured }
  Test-Check "/api/health reports the AI as configured" $healthOk "(HTTP $($health.Status): $($health.Content))"

  # A wrong PIN is rejected with 401 when OPERATOR_PIN is set, 404 when it is not.
  $pin = Get-Page "/api/operator/verify" "POST" '{"pin":"verify-probe"}'
  Test-Check "OPERATOR_PIN is set (operator menu enabled)" ($pin.Status -eq 401) "(HTTP $($pin.Status))"

  if ($script:failures) { throw "$($script:failures) verification check(s) failed." }
  Write-Host "✅ $serviceUrl looks healthy." -ForegroundColor Green
}
switch ($Action) {
  "setup" { Invoke-Setup }
  "deploy" { Invoke-Deploy }
  "database-reset" { Invoke-DatabaseReset }
  "backup" { Invoke-Backup }
  "restore" { Invoke-Restore }
  "verify" { Invoke-Verify }
  "teardown" { Invoke-Teardown }
}
