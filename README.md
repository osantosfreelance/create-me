# create-me

A photo booth web app for events: attendees take a
webcam selfie, describe how they want to look (e.g. _"Make me a man with a
long beard, steampunk background"_), and get back an AI-edited version of
their photo — which they can save on the spot.

- **Image generation:** [Google Gemini Nano Banana 2.1](https://ai.google.dev/) —
  image-to-image editing with improved prompt adherence (chosen over the
  cheaper gemini-2.5-flash-image specifically because it follows the
  identity-preservation instructions in `server/gemini.js` more reliably),
  called via **Vertex AI** using the deployment's own GCP IAM identity (no
  API key, no personal Google AI Studio account — request data and billing
  stay inside your GCP project).
- **Runs on:** a single booth laptop, packaged as one Docker container — the
  only outbound network call is to Vertex AI (`aiplatform.googleapis.com`),
  so the laptop needs internet access. It can also be hosted on
  [Google Cloud Run](#deploying-to-google-cloud-run) or an
  [AWS Lightsail](#deploying-to-aws-lightsail) instance.
- **Privacy:** no prompts and no image bytes are ever logged, and photos pass
  through memory for the duration of a request / browser tab only, cleared on
  "Cancel" or after 90 seconds of inactivity. The one exception is the
  opt-in **Save** button (see below): a saved photo *is* written to durable
  storage so an operator can retrieve it later via a QR code. The kiosk also
  remembers the **session code** in the browser's `localStorage` so attendees
  never see the login screen (see [Kiosk mode](#kiosk-mode)).

## Requirements

- Docker Desktop (or Docker Engine) installed on the booth laptop.
- Internet access at the venue (calls Vertex AI).
- A webcam and a browser that supports `getUserMedia` (Chrome/Edge recommended).
- A GCP project with billing enabled and the Vertex AI API available — see
  [Deploying to Google Cloud Run](#deploying-to-google-cloud-run). For local
  dev, the `gcloud` CLI and a Google account with access to that project.

> **New to this project or setting up for the first time?** See
> [`SETUP.md`](./SETUP.md) for a detailed, step-by-step Windows installation
> walkthrough (installing Docker Desktop, Vertex AI auth, kiosk mode, and
> troubleshooting).

## Running on the booth laptop

The booth laptop runs this container pointed at a GCP project where Vertex AI
is enabled (see [Deploying to Google Cloud Run](#deploying-to-google-cloud-run)
for the one-time project setup). Locally this uses your own IAM identity via
Application Default Credentials (ADC) instead of a Cloud Run service account.

1. Authenticate once on the host machine (opens a browser sign-in):

   ```powershell
   gcloud auth application-default login
   ```

2. Build and run the container, pointing it at your GCP project:

   ```powershell
   docker build -t create-me .
   docker run -p 3000:3000 `
     -e VERTEX_PROJECT_ID=your-gcp-project-id `
     -e GOOGLE_APPLICATION_CREDENTIALS=/gcp/adc.json `
     -v "$env:APPDATA\gcloud\application_default_credentials.json:/gcp/adc.json:ro" `
     create-me
   ```

   Or with docker-compose:

   ```powershell
   $env:VERTEX_PROJECT_ID = "your-gcp-project-id"
   $env:ADC_PATH = "$env:APPDATA\gcloud\application_default_credentials.json"
   docker compose up --build
   ```

3. Open a browser at `http://localhost:3000` on the booth laptop.
4. For kiosk mode, launch the browser fullscreen pointed at that URL, e.g.
   in Chrome: `chrome --kiosk http://localhost:3000`. See
   [Kiosk mode](#kiosk-mode) for the operator menu and other kiosk features.
5. Grant camera permission when prompted (first launch only).

To reset between events, clear the saved-photo store: remove the Docker
volume (`docker compose down -v`) or empty the GCS bucket. Restarting the
container on its own no longer discards saved photos — that's the point of
the persistent store.

## Kiosk mode

The kiosk page (`/`) is built to run unattended on a tablet in a stand or a
touch laptop:

- **Enter the session code once.** The kiosk stores it in `localStorage` and
  re-validates it on every load, so after a reload or reboot it goes straight
  to the attract screen. If the code is no longer valid it falls back to the
  login screen.
- **Attract screen.** The idle home screen: a big "Tap to start" over a
  crossfading slideshow. It shows the bundled samples for the session first,
  then the session's most recent **saved, non-hidden** photos. Attendees
  opted into those by tapping Save, but you can set
  `"attractShowsRecentPhotos": false` in `config/kiosk.json` to show only
  samples. The camera is switched off while this screen shows.
- **Capture countdown.** Take Photo runs a 3-2-1 countdown with beeps,
  followed by a flash and a shutter sound. The sounds are synthesised with
  WebAudio, so there are no audio files. They can be muted from the operator
  menu.
- **Style presets.** One-tap style chips on the prompt screen. They combine
  with optional free text, which is appended as `<preset prompt>. <text>`.
  The server looks presets up **by id**, so the preset text can't be spoofed,
  and the combined prompt still goes through the guardrails.
- **Two variants.** Every generation produces **two** images in parallel. The
  attendee picks one on the result screen, and an animated before/after wipe
  (plus a draggable slider) compares it with the original photo. If one
  variant fails, the other is still shown.
- **"Still there?"** 15 seconds before the 90-second idle reset, a countdown
  dialog appears. Any tap dismisses it. The reset never fires while a
  generation is in flight.
- **Hardening.** Context menus, text selection, image dragging and long-press
  callouts are blocked. The mouse cursor hides after 3 seconds without
  movement. A Screen Wake Lock keeps the display on, and the first tap on the
  attract screen requests fullscreen where the browser allows it.
- **Operator menu.** Tap the **top-left corner 5 times within 3 seconds** to
  open a PIN pad. The correct PIN opens a menu with **Change session**,
  **Enter/Exit fullscreen**, **Sound on/off** and **Reload kiosk**. The PIN
  comes from the `OPERATOR_PIN` environment variable (digits, up to 12) and is
  checked server-side, with rate limiting. **If `OPERATOR_PIN` is not set, the
  menu is disabled.** To change sessions you then have to clear the site data
  in the browser.
- **iPad / iPhone.** Safari does not allow web pages to go fullscreen. Use
  **Guided Access** (Settings → Accessibility → Guided Access) to lock the
  device to the browser.

### Presets and attract samples (`config/kiosk.json`)

```json
{
  "default": {
    "attractShowsRecentPhotos": true,
    "samples": [{ "before": "/samples/1/me.jpg", "after": "/samples/1/me-anime.jpg" }],
    "presets": [{ "id": "anime", "label": "Anime", "emoji": "🌸", "prompt": "Turn me into an anime character..." }]
  },
  "sessions": {
    "2": { "presets": [ ... ] }
  }
}
```

- `sessions` is keyed by the session's asset index (`1`–`5`, see
  [Session Codes](#session-codes-access-control--branding)). Any key set
  there **replaces** the matching key in `default` for that session.
- Preset ids are lowercase letters, digits and dashes. There can be up to 16
  presets, and each prompt is at most 300 characters.
- Sample images live under `public/samples/` (`.png`, `.jpg` or `.webp`, up to
  24 pairs). `before` is optional: with it, the slideshow plays
  "Before" → "After ✨", and without it only the result is shown. Use photos
  you have the rights and consent to show.
- The file is read once at startup, so restart the server after editing it.
  `KIOSK_CONFIG_PATH` overrides its location.

## Saving Photos & the Operator Portal

On the result screen, attendees can tap **Save** to keep a copy on the
server and get a QR code (and link) they can scan to download it later —
handy if they want it on their phone. The QR link (`/<uuid>`) opens a small
viewer page with a big **Download photo** button: on phones it opens the
share sheet (choose **Save Image** to put it in Photos/Gallery), on desktops
it downloads the file. The raw image is at `/<uuid>/image`
(`?download=1` forces a file download).

- Saved photos are written to a **file-backed store** under `DATA_DIR`
  (defaults to `./data`; the containers set it to `/data`). Each photo is
  stored as an image file plus a small JSON metadata sidecar, in a
  per-session directory named after a SHA-256 hash of the session code —
  the code itself never becomes a directory name.
- **Photos persist across restarts and redeploys.** There is no size cap and
  no expiry: the store grows until an operator clears it. The `/api/photos`
  save endpoint is rate limited, which is what bounds how fast it can grow.
- In Docker, `/data` is a named volume (see `docker-compose.yml`). On Cloud
  Run it's a mounted GCS bucket, created automatically by
  `scripts/gcp.ps1`.
- Operators can view saved photos (for their session code) at
  `/portal.html` — gated behind the same session code used at the kiosk.
  Photos are listed newest-first, each thumbnail carries a QR code pointing at
  the full-size image, and tapping a thumbnail enlarges that QR code in the
  same dialog the kiosk shows after an attendee taps Save.
- **The portal updates live.** It holds a WebSocket to `/ws` and new photos
  appear the moment they're saved, with a Live/Reconnecting indicator and a
  Refresh button as a manual fallback. The connection auto-reconnects and
  reloads the full gallery on every reconnect, so nothing is missed.
- **If WebSockets are blocked, the portal polls instead.** Corporate proxies
  and TLS-inspecting middleboxes often strip the HTTP `Upgrade` header, so the
  socket can never open. After two failed attempts the portal falls back to
  polling `/api/photos` every 5s (indicator reads "Live (polling)") and keeps
  retrying the socket in the background, upgrading back to push updates if the
  network later allows it. Either way the operator never has to refresh by
  hand.
- **Moderation.** Tap **Manage** in the portal to show **Hide/Unhide** and
  **Delete** on each photo. These controls are off by default, so attendees
  browsing a public portal screen don't see them.
  - **Hide** removes the photo from the wall and the kiosk's attract
    slideshow, but its QR code and link keep working, so an attendee who
    already scanned it doesn't lose it. In the portal it appears dimmed with
    a "Hidden" badge.
  - **Delete** (with a confirmation) removes the file permanently, and its
    link returns 404 from then on.
  - Both changes are pushed live to every open portal and wall.
  - API: `PATCH /api/photos/:id` with `{"hidden": true|false}` and
    `DELETE /api/photos/:id`, both requiring the session code.
- **Wall mode.** The **Wall mode** button turns the portal into a fullscreen
  slideshow for a big screen next to the booth. You can also open
  `/portal.html?wall=1`, which starts wall mode after login.
  - Each visible photo is shown with a large QR code for about 8 seconds,
    newest first.
  - A newly saved photo interrupts the rotation with a "Just in!" badge.
  - Press **Esc**, or use the faded × in the top-right corner, to exit.

Because WebSocket subscribers are tracked in-process, the service must run as
a **single instance**. The provided Cloud Run deploy pins `--min-instances=1
--max-instances=1` for exactly this reason; scaling out would need an external
fan-out (Pub/Sub, Redis) and each instance would otherwise only push photos it
handled itself.

## Session Codes (Access Control & Branding)

Every API call requires a valid **session code**. Each code maps to an asset
index that selects its branding assets:

| Session code | Assets                                               |
| ------------ | ---------------------------------------------------- |
| `demo`       | `public/1-photo-frame.png`, `public/1-watermark.png` |

`demo` is only a development default (the server logs a warning when
`SESSION_CODES` is unset) — **always set your own codes for a real event**.

After a code is accepted, the browser loads `/<index>-photo-frame.png` and
`/<index>-watermark.png`. **If a file doesn't exist, it is simply skipped** — on
screen and in downloaded images. Drop the artwork into `public/` with the
matching filename to enable it; no code change is needed. The repo ships
without frames, so sessions run unbranded until you add your own.

If your frame's transparent window doesn't match the default photo placement,
tune it per session with `photoZoom` in `config/kiosk.json`. `scale` is the
photo's size relative to the frame (0.3–1.2), and `marginTop` shifts it
vertically as a fraction of the frame height (-0.5–0.5):

```json
"sessions": {
  "1": { "photoZoom": { "scale": 0.94, "marginTop": -0.04 } }
}
```

To override the codes, set `SESSION_CODES` to a comma-separated list of
`code:index` pairs (the index is optional and defaults to the entry's position):

```powershell
docker run -p 3000:3000 -e VERTEX_PROJECT_ID=your-gcp-project-id -e SESSION_CODES=my-event:1 create-me
```

Or with docker-compose, add to your `.env`:

```
SESSION_CODES=my-event:1,other-event:2
```

Entries may also be separated with `|` instead of `,` (useful for tools like
`gcloud --set-env-vars`, which treat commas as their own delimiter).

The legacy single-code `SESSION_CODE` variable is still honoured when
`SESSION_CODES` is not set.

Session code behaviour:

- The app displays a login screen on first load
- Users must enter a valid session code to proceed
- The code is kept in memory for the browser session only
- All API calls are validated server-side

This is useful for:

- Preventing remote abuse (rate-limiting API costs)
- Multiple events using the same booth laptop
- Sharing a deployment among several teams

## Deploying to Google Cloud Run

Create-me can be deployed to Google Cloud Run with `scripts/gcp.ps1`.

### Prerequisites

- GCP project with billing enabled
- `gcloud` CLI installed and configured
- Docker and git installed locally

### Deployment Steps

1. Clone or navigate to the create-me repo:

   ```powershell
   cd C:\path\to\create-me
   ```

2. Create a GCP project (or reuse an existing one):

   ```powershell
   gcloud projects create YOUR_PROJECT_ID --name="CREATE ME"
   ```

3. Enable billing (required for Cloud Run):

   ```powershell
   gcloud billing accounts list
   gcloud beta billing projects link YOUR_PROJECT_ID --billing-account=YOUR_BILLING_ACCOUNT_ID
   ```

4. Run the GCP script (from anywhere) with `-Action deploy`. The photo bucket is
   created automatically on the first run, so no extra steps are needed:

   ```powershell
   pwsh .\scripts\gcp.ps1 -Action deploy -ProjectId YOUR_PROJECT_ID
   ```

   Or with custom values:

   ```powershell
   pwsh .\scripts\gcp.ps1 -Action deploy -ProjectId my-project-123 -Region us-central1 -ServiceName create-me-custom -SessionCodes "my-event:1" -OperatorPin 4821
   ```

   `scripts/gcp.ps1` is the single entry point for all GCP operations, selected
   with `-Action`:

   | Action | What it does |
   | --- | --- |
   | `setup` | Infrastructure only — enable APIs (Cloud Run, Storage, **Vertex AI**), create the photo bucket, and (re-)apply its IAM binding plus `roles/aiplatform.user` for Vertex AI. Safe to re-run; never builds or deploys. Use it to repair IAM on an existing bucket/project. |
   | `deploy` | Everything `setup` does (bucket created on demand), then build, push and roll out a new Cloud Run revision. |
   | `backup` | Download all bucket objects, including photos and JSON metadata, to a new local directory specified by `-BackupPath`. |
   | `restore` | Merge a completed `-BackupPath` backup into the existing bucket and restart the service. Matching objects are overwritten; other objects remain. Add `-Force` to skip confirmation. |
   | `database-reset` | Delete every saved photo from the bucket and restart the service so its in-memory photo index is rebuilt. Add `-Force` to skip the confirmation prompt. |
   | `teardown` | Delete the Cloud Run service, the photo bucket (and every photo in it), the pushed container images, and revoke the Vertex AI `roles/aiplatform.user` grant. The GCP project (and its enabled APIs) are left intact. Add `-Force` to skip the confirmation prompt. |

   See [backup and restore](DEPLOY.md#backing-up-and-restoring-saved-photos)
   for examples, consistency precautions, and backup security.

   Default parameters:

   - **ProjectId:** required, no default
   - **Region:** `europe-west1`
   - **ServiceName:** `create-me`
   - **SessionCodes:** `demo:1`. Override it with `-SessionCodes "my-event:1|other-event:2"`
   - **BucketName:** `<ProjectId>-<ServiceName>-photos`
   - **VertexLocation:** `global` — the only endpoint that serves the newest
     image models. **Do not pin this to the Cloud Run region**: a specific
     region such as `europe-west1` fails every generation with a 404
     (`Publisher model ... not found`) unless the configured model is served
     there. For EU-only data processing use `-VertexLocation eu` (the EU
     multi-region) and confirm availability in the
     [Vertex AI Model Garden](https://console.cloud.google.com/vertex-ai/model-garden).

5. The `deploy` action will:

   - Set your GCP project and verify billing is enabled (Vertex AI requires it)
   - Enable required APIs (Cloud Run, Cloud Build, Artifact Registry, Cloud
     Storage, **Vertex AI**)
   - Create the photo bucket if missing (uniform access, public access
     prevention) and grant the runtime service account `roles/storage.objectAdmin`
   - Grant the runtime service account `roles/aiplatform.user` so it can call
     Vertex AI
   - Build, push, and deploy the image, mounting the bucket at `/data`
   - Output the service URL and the bucket holding saved photos

6. The deployed service will:

   - Listen on port 8080 (Cloud Run standard)
   - Call Vertex AI as the Cloud Run service's own IAM identity (its attached
     compute service account) — no API key to configure or rotate
   - Enforce the session codes you specified (`SESSION_CODES`)
   - Run pinned at exactly 1 instance (required by the portal's WebSocket)
   - Persist saved photos to the mounted bucket at `DATA_DIR=/data`

7. Visit the service URL in your browser. Users must enter the session code
   to access the app.

### Notes

- **TLS:** Cloud Run terminates TLS at the platform edge; the container listens
  on plain HTTP (`FORCE_HTTP=true`).
- **Pricing:** Cloud Run charges per request (~$0.40 per million requests) plus
  image processing. Vertex AI calls are the primary cost, billed pay-as-you-go
  to the GCP project. Gemini Nano Banana 2.1 is priced per generated image
  (resolution-tiered) rather than the flat gemini-2.5-flash-image rate this
  app previously used — check current [Vertex AI generative AI pricing](https://cloud.google.com/vertex-ai/generative-ai/pricing)
  before a large event. The photo bucket adds GCS storage costs that grow
  with the number of saved photos.
- **Throughput/rate limits:** Vertex AI's Gemini models use dynamic shared
  quota (DSQ) — there is **no fixed daily request cap** like the Google AI
  Studio free tier (which is what limits a personal API key to a few hundred
  requests/day). A booth generating one photo every few seconds is far below
  what DSQ supports; if you ever do see `429` responses under sustained heavy
  concurrent load, check/raise the project's quota at
  **IAM & Admin → Quotas** in the Cloud Console (filter by `aiplatform`), or
  pass `-VertexLocation global` to `scripts/gcp.ps1` to pool across regions
  instead of a single region's quota.
- **Latency:** generation time (typically ~5-15s) is unchanged — it's the same
  underlying model serving infrastructure as the Gemini API, Vertex AI just
  authenticates differently.
- **Storage:** saved photos live in the GCS bucket mounted at `/data`. The mount
  requires `--execution-environment=gen2`. To reset between events, run
  `pwsh .\scripts\gcp.ps1 -Action database-reset -ProjectId YOUR_PROJECT_ID` — emptying the bucket by hand
  is not enough, because the running revision keeps its photo index in memory
  and must be restarted.
- **Scaling:** instances are pinned to exactly 1 (`--min-instances=1
  --max-instances=1`). This is **required**: the operator portal's WebSocket
  subscribers are tracked in-process, so a second instance wouldn't push photos
  saved against the first. Don't raise `--max-instances` without adding an
  external fan-out.
- **Multiple instances:** to deploy multiple versions (e.g., for different
  events), modify `_SERVICE_NAME` in the script or `cloudbuild.yaml`.

## Deploying to AWS Lightsail

`scripts/aws.ps1` deploys to a single Lightsail instance over SSH. The app runs
in Docker behind [Caddy](https://caddyserver.com/), which gets a Let's Encrypt
HTTPS certificate automatically (browsers only allow camera access over
HTTPS). **Saved photos are stored on the instance's own disk** at
`/opt/create-me/data`, so no S3 bucket is needed. See
`deploy/lightsail/docker-compose.yml` and `deploy/lightsail/Caddyfile`.

Image generation still goes through Vertex AI. You also need a GCP project
with the Vertex AI API enabled and a **service-account key** with the
*Vertex AI User* role (`roles/aiplatform.user`):

```powershell
gcloud services enable aiplatform.googleapis.com --project YOUR_PROJECT_ID
gcloud iam service-accounts create create-me-vertex --project YOUR_PROJECT_ID
gcloud projects add-iam-policy-binding YOUR_PROJECT_ID `
  --member serviceAccount:create-me-vertex@YOUR_PROJECT_ID.iam.gserviceaccount.com `
  --role roles/aiplatform.user
gcloud iam service-accounts keys create .\vertex-sa.json `
  --iam-account create-me-vertex@YOUR_PROJECT_ID.iam.gserviceaccount.com
```

Keep `vertex-sa.json` out of git, and delete the key after the event.

### Steps

1. In the Lightsail console, create an **Ubuntu 22.04/24.04** instance with
   1 GB of RAM or more, attach a **static IP**, and download the SSH key pair.
2. Install Docker and open ports 80/443. `-InstanceName` uses the `aws` CLI
   if it is installed; otherwise, open the ports in the instance's *Networking* tab:

   ```powershell
   pwsh .\scripts\aws.ps1 -Action setup -HostName 203.0.113.10 -KeyPath ~\.ssh\lightsail.pem -InstanceName create-me
   ```

3. Deploy the current commit. Uncommitted changes are not uploaded:

   ```powershell
   pwsh .\scripts\aws.ps1 -Action deploy -HostName 203.0.113.10 -KeyPath ~\.ssh\lightsail.pem `
     -GcpKeyPath .\vertex-sa.json -SessionCodes "my-event:1" -OperatorPin 4821
   ```

   Without `-Domain`, the site is served at `https://203-0-113-10.sslip.io`, a
   free wildcard DNS name for the IP. To use your own domain, point an A
   record at the static IP and pass `-Domain booth.example.com`.
   `-VertexProjectId` defaults to the key file's `project_id`.

| Action | What it does |
| --- | --- |
| `setup` | Installs Docker, creates `/opt/create-me`, adds a 1 GB swap file, and optionally opens ports 80/443. |
| `deploy` | Uploads HEAD (`git archive`), writes `/opt/create-me/app.env` and the GCP key, and runs `docker compose up -d --build`. Re-run it to update the app or to change the codes or PIN. |
| `backup` | Downloads `/opt/create-me/data` as a timestamped `.tar.gz` into `-BackupPath`. |
| `restore` | Replaces the instance's data with a backup (a file, or the newest one in a folder) and restarts. |
| `database-reset` | Deletes every saved photo and restarts the app. Requires `-Force`. |
| `logs` | Follows the app and Caddy logs. |
| `teardown` | Stops and removes the containers. Photos stay on disk until you delete the instance. |

**Costs:** the Lightsail instance has a flat monthly price, and Vertex AI calls
are billed to your GCP project as usual. Back up photos before deleting the
instance, because its disk (and every saved photo) is deleted with it.

## App flow

0. **Attract** — the idle home screen (sample/recent photos + "Tap to start").
   Tapping it starts the camera, requests fullscreen and unlocks sound.
1. **Camera** — live webcam preview. "Take Photo" runs a 3-2-1 countdown,
   then flash + shutter, and captures a frame.
2. **Prompt** — shows the captured photo with optional style preset chips and
   a text box to describe the desired look; "Retake" goes back. The primary
   button reads "Continue" while both are empty (keeps the original photo, no
   AI call) and switches to "Generate" once a preset is picked or text is
   entered (sends the photo + preset id + text to the backend).
3. **Loading** — backend calls Vertex AI server-side using the deployment's own
   IAM identity (no API key ever exists in the browser or in a shareable form),
   generating two variants in parallel.
4. **Result** — a before/after wipe reveals the AI version; the attendee picks
   one of the two variants and can drag across the photo to compare. "Back"
   returns to the prompt to tweak and regenerate, "Cancel" starts over and
   "Save" persists the chosen variant and shows a QR code.
5. After 75 seconds of inactivity a "Still there?" countdown appears; at 90
   seconds the kiosk clears everything and returns to the attract screen.

### Mirroring

The live camera preview is mirrored, because a selfie view that moves the
opposite way to the subject is disorienting. That mirror is **baked into the
capture** in `takePhoto()`, so the mirrored image is the single source of
truth from that point on: it is what Gemini receives, what gets composed with
the photo frame, what is saved, and what the operator portal shows. The still
images (`#captured-photo`, `#result-photo`) therefore must **not** carry a
`scaleX(-1)` — only `<video>` does. Flipping anywhere downstream would mirror
any text Gemini renders into the image.

### Responsive layout

The kiosk runs on anything from a phone to a tablet in a stand to a laptop, so
the square photo stage is capped by the leftover viewport height rather than
just by width — the buttons under it must always be reachable without
scrolling. Each screen declares how much height its chrome (header, controls,
footer, padding) needs via the `--stage-chrome` custom property, with
`--stage-extra` added on narrow viewports where the result screen's buttons
wrap onto a second row. Height media queries compact the typography and
spacing on short screens and lower `--stage-chrome` in step, so the photo
reclaims the space. If you add or remove controls on a screen, re-check its
`--stage-chrome` value.

## Cost estimate

This app uses **Gemini Nano Banana 2.1**, priced per generated image and
resolution tier (check [Vertex AI generative AI pricing](https://cloud.google.com/vertex-ai/generative-ai/pricing)
for current rates — it was chosen over the cheaper gemini-2.5-flash-image for
better instruction-following/identity preservation, see `server/gemini.js`).
For an event with ~200 attendees generating once each, budget for
roughly 200-400 generation requests once retries/regenerates are included.
**Each request produces two images** (the attendee picks one), so that is
about **400-800 billed images**. To halve the cost, set `VARIANT_COUNT` in
`server/index.js` to `1`.

### Choosing the image model

The model id lives in `server/gemini.js` (`DEFAULT_IMAGE_MODEL`) and can be
overridden at runtime with the **`VERTEX_IMAGE_MODEL`** env var — no code
change or image rebuild needed:

```powershell
# Cloud Run (takes effect on the next revision)
gcloud run services update create-me --region europe-west1 `
  --update-env-vars VERTEX_IMAGE_MODEL=<model-id> --project=<project-id>

# or at deploy time
.\scripts\gcp.ps1 -Action deploy -ProjectId <project-id> -VertexImageModel <model-id>
```

An id that isn't a plausible publisher model id is ignored (the built-in
default is used instead) so a typo can't reshape the Vertex endpoint URL.

Model trade-offs for this app, whose core promise is _"keep my face, change
the style"_:

| Model | Why / why not |
| --- | --- |
| **Nano Banana 2.1** (default) | Best balance — strong prompt adherence and character consistency, 1K/2K/4K output. |
| **Nano Banana Pro** | Highest fidelity; worth trying if 2.1 still drifts on faces. Most expensive. |
| **Nano Banana 2 Lite** | **Not recommended here.** Fastest/cheapest, but weaker character consistency and 1K-only — it trades away exactly the identity preservation this app depends on, for almost no saving at 1K. |
| **gemini-2.5-flash-image** | The previous default; cheapest, but drifts off the subject's face noticeably more. |

> Verify the exact id in [Vertex AI Model Garden](https://console.cloud.google.com/vertex-ai/model-garden)
> before switching — Google renames these fairly often, and a wrong id makes
> every generation fail with "model unavailable".

### Identity preservation & latency tuning

Keeping the attendee's actual face is this app's core promise, and it is not
something the model guarantees on its own. Several things work together in
`server/gemini.js` and `public/app.js`:

- **Instructions, not sampling config.** Nano Banana models do **not** support
  `temperature`/`topP`/`topK`/`seed` — setting them is silently ignored. All
  identity preservation therefore lives in `SYSTEM_INSTRUCTION` plus a
  `FACE_LOCK_REMINDER` placed *after* the image in the user turn (instructions
  adjacent to the pixels are followed more reliably).
- **"Upscale" is explicitly scoped.** Attendees often type "upscale"/"enhance";
  left undefined the model treats that as licence to re-render (and thereby
  beautify/replace) the face. The instruction pins it to denoise/sharpen/
  relight of existing pixels only.
- **Capture resolution matters more than it looks.** The square centre crop
  discards everything outside `min(width, height)`, so the camera is asked for
  1920x1440. The less facial detail the model receives, the more it invents.
- **`thinkingLevel: "minimal"`** is the main latency lever — the default
  thinking budget was responsible for ~18s generations, and these edits need
  no deep reasoning. `imageConfig` pins a square 1K output so the result
  matches the square frame without being cropped into (and avoids slower,
  costlier 2K/4K).
- **Self-healing config.** `thinkingLevel`/`imageConfig` are newer fields that
  some model/API-version combinations reject outright with a 400
  (`Unknown name "thinkingLevel" at 'generation_config'`). When that happens
  the request is retried with **only the rejected field removed** — so an
  unsupported latency hint doesn't also cost the supported aspect-ratio
  pinning — and the rejection is remembered per model+location, so only the
  first generation after a deploy pays the extra round-trip. Look for
  `vertex:dropping-unsupported-config` in the logs. A 400 that isn't about
  these optional fields is never retried.

  > As of writing, Vertex's `v1` endpoint rejects `thinkingLevel` but accepts
  > `imageConfig`, so generations run with the square-1K pinning and the
  > default thinking budget. If a future API version accepts it, the latency
  > improvement applies automatically with no code change.

If faces still drift after this, the remaining options are **Nano Banana Pro**
(higher fidelity, slower/pricier) or compositing the original face region back
over the generated image — a guaranteed fix, but one that needs face detection
and can look seam-y when lighting changes a lot.

## Guardrails & abuse protection

Since this may run unattended at a booth and could be resold as a product,
several layers of defense are built in (all server-side, so they can't be
bypassed by tampering with the browser):

- **Prompt validation** (`server/guardrails.js`): strips control characters,
  enforces a 500-character max, and rejects prompt-injection attempts (e.g.
  "ignore previous instructions", "reveal your system prompt", jailbreak
  phrasing) and a strict denylist (sexual/revealing content, violence/gore,
  guns/explosives, hate symbols, drugs) — all before any paid API call is made.
- **Identity-change rejection** (`server/guardrails.js`): requests to swap,
  change, hide or cover a face, turn someone into a child, gender-swap, change
  skin tone, or reshape features (nose job, slimmer face, bigger eyes, …) are
  rejected up front. Beautifying and ageing/de-ageing an adult *are* allowed,
  but the model may only change the surface (skin, wrinkles, hair colour) —
  facial structure must stay identical so the person is 100% recognisable.
- **Face visibility:** the model is told every face must stay fully visible.
  Costumes that normally hide the face (Power Rangers, Iron Man, astronauts,
  knights, masks, goggles…) are drawn with the helmet open/removed, visor up
  or mask pulled off. Prompts that mention such costumes get an extra
  reminder next to the photo (`analyzePrompt()` → `buildFaceReminder()`).
  Only illustrated styles (cartoon, anime, comic, painting…) may redraw the
  face, and it must stay a recognisable likeness.
- **Image validation:** only `image/jpeg`, `image/png`, `image/webp` are
  accepted; base64 is checked for validity and capped at 10MB decoded.
- **Structural separation from the model:** the user's prompt is sent to
  Gemini as data alongside a fixed `systemInstruction`, never concatenated
  into an instruction string, and explicit `safetySettings` are applied
  (blocking harassment/hate/sexual/dangerous content) as defense-in-depth on
  top of Gemini's own filters. Requests blocked by Gemini's safety system
  surface a friendly "try a different description" message.
- **Facial/body structure preservation:** the `systemInstruction`
  (`server/gemini.js`) explicitly forbids altering the subject's underlying
  face shape, features, skin tone, apparent age/ethnicity, or body
  build/proportions — even for "makeover"/"glow up"-style requests. Edits like
  haircuts, makeup, costumes, outfits, accessories, and background/lighting
  changes are allowed, but must be layered on top of the same underlying
  face and body rather than a regenerated/different-looking one. This is a
  model-level instruction, not a hard guarantee — image models can still
  drift on an individual generation, so "Back" (return to the prompt and
  regenerate) is offered in the UI.
- **Rate limiting:** `/api/generate` is capped per-IP (6/min) since it's the
  only endpoint that costs money and can be abused; a looser global limiter
  (120/min) guards against blunt traffic floods.
- **Security headers:** `helmet` sets a restrictive CSP, `X-Frame-Options`,
  `X-Content-Type-Options`, etc.
- **Client-side feedback:** the UI mirrors a subset of these checks (character
  counter, instant rejection message) purely for UX — the server always
  re-validates and is the sole source of truth.

None of this replaces human moderation for a large public deployment, but it
raises the bar significantly for casual abuse and keeps API costs bounded.

## Troubleshooting

- **Camera doesn't start:** check browser permissions (site settings ->
  Camera -> Allow) and make sure no other app is using the webcam.
- **"Image generation is not configured correctly":** Application Default
  Credentials aren't available to the container (local dev), or the service
  account lacks `roles/aiplatform.user` (Cloud Run — re-run
  `pwsh .\scripts\gcp.ps1 -Action setup`). See the Vertex AI auth section in
  `SETUP.md`.
- **"Image generation is not configured correctly (model unavailable)" /
  404 `Publisher model ... not found`:** the configured image model isn't
  served at the configured `VERTEX_LOCATION`. The newest image models are
  **global-endpoint only**, so this is almost always caused by pinning
  Vertex to a specific region (e.g. `europe-west1`). Fix it without a
  rebuild:

  ```powershell
  gcloud run services update create-me --region europe-west1 `
    --update-env-vars VERTEX_LOCATION=global --project=<project-id>
  ```

  The exact model id and location are printed on every request
  (`vertex:request model=... location=...`) in the Cloud Run logs.
- **429 / "busy" errors:** Vertex AI is throttling the project (rare — it uses
  dynamic shared quota with no fixed daily cap); wait a few seconds and retry
  (the UI surfaces this as a friendly message), or check quota under
  **IAM & Admin → Quotas** in the Cloud Console.
- **Portal shows "Live (polling)" instead of "Live":** the WebSocket to `/ws`
  couldn't be established — usually a proxy/ingress in front of the app that
  doesn't forward WebSocket upgrade headers. This is only a performance note,
  not a fault: the gallery still updates automatically, just on a 5s poll
  rather than instantly, and it upgrades itself back to "Live" if the socket
  ever succeeds.
- **Saved photos disappear after a restart:** `DATA_DIR` is pointing at a
  non-persistent path. In Docker make sure the `photo-data` volume is mounted
  at `/data`; on Cloud Run make sure the bucket volume mount and
  `--execution-environment=gen2` are present.

## Project structure

```
config/
  kiosk.json      - per-session style presets, attract samples and flags
server/
  index.js        - Express app: static file serving + API endpoints
  gemini.js       - Gemini Nano Banana 2.1 REST API client
  guardrails.js   - prompt/image validation and abuse-prevention rules
  storage.js      - durable file-backed store for saved photos (DATA_DIR),
                    incl. hide/delete moderation
  realtime.js     - WebSocket fan-out that pushes photo changes to the portal
  kiosk-config.js - loads and validates config/kiosk.json
public/
  index.html  - kiosk UI markup (attract / camera / prompt / loading / result / error screens)
  style.css   - kiosk styling
  app.js      - attract loop, countdown capture, presets, variants and
                before/after compare, save, idle reset, operator menu
  kiosk.js    - kiosk hardening: no context menu/selection, cursor auto-hide,
                wake lock, fullscreen helpers
  no-zoom.js  - locks both pages at 100% zoom (pinch / double-tap / ctrl-wheel)
  samples/    - optional attract-screen sample images (see config/kiosk.json)
  portal.html - operator portal markup
  portal.css  - operator portal styling
  portal.js   - operator portal: gallery, QR codes, live updates (WebSocket
                with automatic polling fallback), moderation, wall mode
deploy/lightsail/
  docker-compose.yml - Lightsail stack: app + Caddy (automatic HTTPS)
  Caddyfile          - Caddy reverse-proxy config
scripts/
  gcp.ps1     - Google Cloud Run deploy / backup / restore / reset / teardown
  aws.ps1     - AWS Lightsail deploy / backup / restore / reset / teardown
Dockerfile
docker-compose.yml
cloudbuild.yaml
```
