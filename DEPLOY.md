# Deployment

CREATE ME can be hosted on **Google Cloud Run** (`scripts/gcp.ps1`, photos in a
GCS bucket) or on an **AWS Lightsail** instance (`scripts/aws.ps1`, photos on
the instance's local disk). Both call Gemini via **Vertex AI**, so you need a
GCP project with billing enabled either way.

## Google Cloud Run

### Quick Deploy

```powershell
pwsh .\scripts\gcp.ps1 -Action deploy -ProjectId YOUR_PROJECT_ID -SessionCodes "my-event:1"
```

**Important:** `create-me` calls Gemini via **Vertex AI** using the Cloud Run
service's own IAM identity, so there is no `GEMINI_API_KEY` to set.
`scripts/gcp.ps1` grants the required `roles/aiplatform.user` automatically.
Just make sure the target project has billing enabled, because Vertex AI
requires it.

### After Deployment

The deploy tries to allow unauthenticated access. If your organization policy
blocks the `allUsers` invoker binding, enable public access manually:

1. Open the [Cloud Run Console](https://console.cloud.google.com/run).
2. Click the `create-me` service.
3. Open the **Security** tab.
4. Under **Authentication**, select **Allow public access**.
5. Save.

### Operator PIN

The kiosk's hidden operator menu (5 taps in the top-left corner) is unlocked
by `OPERATOR_PIN`. The deploy scripts deliberately do **not** set it, so it
never ends up in the repo or in build logs. Set it on the service after
deploying:

```powershell
gcloud run services update create-me --region europe-west1 --update-env-vars OPERATOR_PIN=4821
```

> **Re-run this after every deploy.** `scripts/gcp.ps1` and `cloudbuild.yaml`
> deploy with `--set-env-vars`, which replaces the whole env-var list, so a
> redeploy drops the PIN.

If it is unset, the menu is disabled. To change sessions on a kiosk, clear the
browser's site data instead.

### Saved Photo Storage

Photos attendees tap **Save** on are persisted to a GCS bucket mounted into the
service at `/data`. The `deploy` action creates the bucket and its IAM binding
automatically on the first run:

```powershell
pwsh .\scripts\gcp.ps1 -Action deploy -ProjectId YOUR_PROJECT_ID
```

To prepare the infrastructure (APIs, bucket, IAM) without building or
deploying — or to repair the IAM binding on an existing bucket:

```powershell
pwsh .\scripts\gcp.ps1 -Action setup -ProjectId YOUR_PROJECT_ID
```

The service is pinned to a single instance because the operator portal's live
updates use an in-process WebSocket registry.

#### Backing up and restoring saved photos

```powershell
pwsh .\scripts\gcp.ps1 -Action backup -ProjectId YOUR_PROJECT_ID -BackupPath C:\backups\create-me-event
pwsh .\scripts\gcp.ps1 -Action restore -ProjectId YOUR_PROJECT_ID -BackupPath C:\backups\create-me-event
```

The backup path must not already exist. The backup contains all bucket objects,
including images and their JSON metadata; there is no separate database.
`backup.json` is created only after the download succeeds. Store the backup
securely: it contains photos and session codes.

Restore requires an existing bucket and a completed backup. It merges the
backup, overwriting matching objects but retaining other objects, and restarts
the Cloud Run service to rebuild its photo index. Confirm the project ID when
prompted, or use `-Force` for automation. `-BucketName`, `-Region`, and
`-ServiceName` select the destination and service as with other actions.

Pause photo saves and deletions throughout backup or restore (including the
restart): transfers are not atomic snapshots. If an upload fails, it may have
partially changed the bucket; keep operations paused and retry restore. A
backup does not include bucket settings, IAM, or the Cloud Run configuration.

#### Clearing saved photos between events

```powershell
pwsh .\scripts\gcp.ps1 -Action database-reset -ProjectId YOUR_PROJECT_ID
```

This deletes every object in the bucket and then restarts the service on a fresh
revision. The restart is required: the running revision hydrates its photo index
at boot and holds it in memory, so simply emptying the bucket leaves it serving
entries for files that no longer exist. Add `-Force` to skip the confirmation
prompt (useful in automation).

#### Tearing everything down

```powershell
pwsh .\scripts\gcp.ps1 -Action teardown -ProjectId YOUR_PROJECT_ID
```

Deletes the Cloud Run service, the photo bucket (emptied first, since a
non-empty bucket cannot be removed), the container images under
`gcr.io/<project>/create-me`, and revokes the `roles/aiplatform.user` grant
given to the service account for calling Vertex AI. The GCP project itself —
and the enabled APIs (Cloud Run, Vertex AI, etc.) — are **not** deleted, so a
later `-Action deploy` re-creates everything from scratch. Image cleanup is
best-effort and never fails the teardown. Add `-Force` to skip the confirmation
prompt.

### Gemini via Vertex AI

Image generation runs on Vertex AI, authenticated via the Cloud Run service's
attached compute service account — no API key, no Google AI Studio account.
`scripts/gcp.ps1 -Action setup` (and `deploy`) grant that service account
`roles/aiplatform.user` on the project automatically; re-run `setup` if you
ever need to repair this binding.

**Throughput:** Vertex AI's Gemini models use dynamic shared quota (DSQ) —
unlike the AI Studio free tier (which caps a personal API key at a few hundred
requests/day), there's no fixed daily cap here; cost and capacity scale with
the project's billing. If `/api/generate` ever returns 429s under heavy
concurrent load, check/raise quota under **IAM & Admin → Quotas** in the Cloud
Console (filter by `aiplatform`), or deploy with `-VertexLocation global` to
pool across regions instead of one region's quota.

**Latency** is unchanged from the Gemini API (same underlying model), typically
5-15s per image.

**If you need to change the Vertex AI location after deploying:**
```powershell
gcloud run services update create-me --region europe-west1 --update-env-vars VERTEX_LOCATION=global --project=YOUR_PROJECT_ID
```

## AWS Lightsail

Runs on one Lightsail instance: the app in Docker behind Caddy (automatic
Let's Encrypt HTTPS), with saved photos on the instance's local disk at
`/opt/create-me/data`. No S3 is used.

### Prerequisites

- An Ubuntu 22.04/24.04 Lightsail instance with 1 GB of RAM or more, a
  **static IP**, and its SSH key.
- OpenSSH (`ssh`/`scp`) and `git` locally. The `aws` CLI is optional; it is
  only used to open ports 80/443.
- A GCP service-account key JSON with `roles/aiplatform.user` (Vertex AI
  User). See [README](README.md#deploying-to-aws-lightsail) for the
  `gcloud` commands.

### Deploy

```powershell
pwsh .\scripts\aws.ps1 -Action setup  -HostName 203.0.113.10 -KeyPath ~\.ssh\lightsail.pem -InstanceName create-me
pwsh .\scripts\aws.ps1 -Action deploy -HostName 203.0.113.10 -KeyPath ~\.ssh\lightsail.pem `
  -GcpKeyPath .\vertex-sa.json -SessionCodes "my-event:1" -OperatorPin 4821
```

The kiosk is then served at `https://203-0-113-10.sslip.io/` (or at
`-Domain`, if you pass one), and the portal at `/portal`. `deploy` uploads
the current **commit** (`git archive HEAD`), so commit your changes first.
Unlike Cloud Run, the operator PIN is written to the instance's env file
and survives redeploys; re-run `deploy` to change it.

### Operations

```powershell
pwsh .\scripts\aws.ps1 -Action backup  -HostName 203.0.113.10 -KeyPath ~\.ssh\lightsail.pem -BackupPath C:\backups\create-me
pwsh .\scripts\aws.ps1 -Action restore -HostName 203.0.113.10 -KeyPath ~\.ssh\lightsail.pem -BackupPath C:\backups\create-me
pwsh .\scripts\aws.ps1 -Action database-reset -HostName 203.0.113.10 -KeyPath ~\.ssh\lightsail.pem -Force
pwsh .\scripts\aws.ps1 -Action logs     -HostName 203.0.113.10 -KeyPath ~\.ssh\lightsail.pem
pwsh .\scripts\aws.ps1 -Action teardown -HostName 203.0.113.10 -KeyPath ~\.ssh\lightsail.pem
```

`teardown` only removes the containers. Photos stay on the instance until you
delete it, and deleting the instance destroys its disk, so **back up first**.
Also release the static IP, or it keeps being billed.