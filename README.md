# create-me

A photo booth web app for events: attendees take a
webcam selfie, describe how they want to look (e.g. _"Make me a man with a
long beard, steampunk background"_), and get back an AI-edited version of
their photo — which they can save on the spot.

- **Image generation:** [Google Gemini Nano Banana 2.1](https://ai.google.dev/),
  using either the Gemini Developer API with an AI Studio API key or Vertex AI
  with GCP credentials. Both generate two variants per request.
- **Runs on:** a single booth laptop, packaged as one Docker container. Image
  generation requires internet access. It can also be hosted on
  [Google Cloud Run](#deploying-to-google-cloud-run) or an
  [AWS Lightsail](#deploying-to-aws-lightsail) instance.
- **Privacy:** no prompts and no image bytes are ever logged, and photos pass
  through memory for the duration of a request / browser tab only, cleared on
  "Start over" or after 90 seconds of inactivity. The one exception is the
  opt-in **Save** button (see below): a saved photo *is* written to durable
  storage so an operator can retrieve it later via a QR code. The kiosk also
  remembers the **session code** in the browser's `localStorage` so attendees
  never see the login screen (see [Kiosk mode](#kiosk-mode)).

## Requirements

- Docker Desktop (or Docker Engine) installed on the booth laptop.
- Internet access at the venue.
- A webcam and a browser that supports `getUserMedia` (Chrome/Edge recommended).
- A billed Gemini Developer API key, or a GCP project with Vertex AI enabled.

> **New to this project or setting up for the first time?** See
> [`SETUP.md`](./SETUP.md) for a detailed, step-by-step Windows installation
> walkthrough (installing Docker Desktop, Vertex AI auth, kiosk mode, and
> troubleshooting).

## Running on the booth laptop

For Gemini Developer API, set `IMAGE_PROVIDER=gemini` and `GEMINI_API_KEY`
in the ignored local `.env`, then run `docker compose up --build`. Set
`GEMINI_IMAGE_MODEL` optionally; the default is `gemini-nano-banana-2.1`.
The key is server-side only, and API usage is billed separately from a Google
AI subscription. `GET /api/health` checks configuration presence, not validity.

For Vertex AI (the default), authenticate with `gcloud auth application-default
login`, set `VERTEX_PROJECT_ID` and `ADC_PATH`, then run:

```powershell
docker compose -f docker-compose.yml -f docker-compose.vertex.yml up --build
```

Open `http://localhost:3000`, allow camera access, and optionally launch the
browser in kiosk mode. See [Kiosk mode](#kiosk-mode).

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
- **Capture countdown.** Take Photo runs a countdown with beeps (3, 5 or
  10 s, operator setting, default 3),
  followed by a flash and a shutter sound. The sounds are synthesised with
  WebAudio, so there are no audio files. They can be muted from the operator
  menu.
- **Style presets.** One-tap style chips on the prompt screen. They combine
  with optional free text, which is appended as `<preset prompt>. <text>`.
  The server looks presets up **by id**, so the preset text can't be spoofed,
  and the combined prompt still goes through the guardrails. The photo shrinks
  to fit so the chips and Continue are visible without scrolling (on a
  landscape iPad the photo sits left of the choices).
- **Photo "transforming" while it loads.** The AI can't stream partial images,
  so the loading screen shows the attendee's own framed photo with an animated
  effect (slow colour shift, light sweep, sparkles) and status lines that move
  on every few seconds ("Reading your features…", "Creating your Superhero
  look…"). The dance question replaces it when the dance GIF is on.
- **Two variants.** Every generation produces **two** images in parallel. The
  attendee picks one on the result screen, and an animated before/after wipe
  (plus a draggable slider) compares it with the original photo. The first
  finished variant is shown right away and the second appears when ready. If
  one variant fails, the other is still shown.
- **"Still there?"** 15 seconds before the 90-second idle reset, a countdown
  dialog appears. Any tap dismisses it. The reset never fires while a
  generation is in flight.
- **Hardening.** Context menus, text selection, image dragging and long-press
  callouts are blocked. The mouse cursor hides after 3 seconds without
  movement. A Screen Wake Lock keeps the display on, and the first tap on the
  attract screen requests fullscreen where the browser allows it.
- **Operator menu.** Tap the **top-left corner 5 times within 3 seconds** to
  open a PIN pad. The correct PIN opens a menu with **Change session**,
   **Remaining generations**, **Camera**, **Mirror camera on/off**, **Face identity check**
   (off / lenient / balanced / strict — adds cost; the grade appears a few seconds after the photo),
   **Photo quality** (2K ~20s / 1K ~15s), **Dance GIF on/off**,
   **Enter/Exit fullscreen**, and **Sound on/off**.
   Mirror, identity check, photo quality, photo countdown, dance GIF
   (on/off and countdown) and sound are **shared by every kiosk using the same session code**: they are
   stored on the server, loaded whenever the kiosk starts, wakes from the
   attract screen or opens the menu, and pushed live to the other kiosks over
   the WebSocket. If the server can't be reached, the change applies to that
   kiosk only. Until an operator saves a setting for a session, each kiosk
   keeps its own; the first save shares that kiosk's whole setup.
   The **camera** is the exception: it is saved on each kiosk only, since
   every iPad has its own cameras (e.g. one with a USB capture card).
   The PIN comes from the `OPERATOR_PIN` environment variable (digits, up to 12) and is
  checked server-side, with rate limiting. **If `OPERATOR_PIN` is not set, the
  menu is disabled.** To change sessions you then have to clear the site data
   in the browser. The limit is saved per session and starts at zero.
   **Generate** and **Continue** each reserve one count before the result is
   shown, whether or not the photo is saved. Generate uses that single count
   for both variants; at zero, the kiosk blocks new photos until an operator
   increases the count.
- **Camera choice.** The operator menu's **Camera** dropdown lists **Auto
  (front camera)** plus every camera the device reports — e.g. an iPad's
  front and back cameras and a USB HDMI capture card (a DSLR/mirrorless via
  HDMI). The choice is shared with the session's other kiosks by camera name
  (device ids differ per iPad) and the list refreshes when a camera is plugged in or out. If the chosen
  camera is missing, the kiosk uses the front camera and switches back when it
  reappears. USB cameras in Safari need iPadOS 17+; on the camera, enable a
  clean HDMI output so on-screen info does not end up in photos.
- **Dance GIF while waiting (operator setting, default on).** While the AI
  generates, the loading screen switches to a clearly labelled **bonus dance
  video** ("Your photo is taken", "Bonus: DANCE VIDEO", "not another photo"),
  so nobody thinks the kiosk went back to the photo camera. It first asks
  "Want to record a short boomerang dance video while you wait?": **No
  thanks** switches to the loading screen (their photo transforming); **Yes** starts the dance.
  If the photos are ready before anyone answers, the question stays up for 5
  more seconds ("Your photo is ready! Showing it in N…"), then the photos show
  without a GIF. After a Yes, even a late one, the photos wait until the video
  is finished. If the generation fails, the dance still finishes and its GIF
  is kept: the error screen says so, and the retry with the same photo (Back
  to Edit) offers it with the new photos without asking to dance again.
  **Start over** with a dance GIF on screen asks "Keep your dance video for
  your next photo?" (**Keep my dance video** / **Start fresh** / Cancel). If
  kept, the next turn does not ask to dance: the loading screen plays the kept
  dance video with "Your dance video is kept — your new photos are being
  processed…", and the GIF is offered (and saveable) with the new photos. An
  idle reset to the slideshow always forgets it. A "5-second dance
  video starts in N" countdown (3, 5 or 10 s, operator setting) is followed by a
  5-second recording (10 fps, 480 px) with a red pulsing border, a
  "REC · DANCE VIDEO" badge, a progress bar and a large "N seconds left"
  timer. When it ends, a full-frame "DONE! You can stop dancing" (with a
  double beep) shows for about a second. The clip is encoded on the
  iPad into an Instagram-style boomerang GIF: played 2.5x faster, ~2 s forward
  then ~2 s backward, looping. It is offered as a third option next to the AI
  photos, saves like a photo (one GIF per generation, checked server-side to
  be a real GIF under 9 MB) and shows in the portal and wall mode. It is
  skipped when no prompt is used; turning it off removes the countdown and
  recording before the result.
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
  - A newly saved photo interrupts the rotation with a "Just in!" badge and
    stays on screen while the attendee is still on the kiosk's result screen.
    When that kiosk moves on (Start over, Retake, Change style, idle reset),
    the wall goes back to the rotation once the photo has been up for at
    least 8 seconds. The server stops holding it after 2 minutes anyway, for
    example if the kiosk tab was closed. A newer save from another kiosk takes
    over the wall straight away.
  - API: `POST /api/wall/release` with `{"ids": [...]}` (the kiosk's saved
    photo ids). It only releases the held photo if it is one of those ids.
    `GET /api/photos` also returns the held photo id as `spotlight`.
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
| `demo`       | `public/photo-frame-1.png`, `public/1-watermark.png` |

`demo` is only a development default (the server logs a warning when
`SESSION_CODES` is unset) — **always set your own codes for a real event**.

After a code is accepted, the browser loads `/photo-frame-<index>.png` (or
`/<index>-photo-frame.png` for older assets) and `/<index>-watermark.png`.
Missing assets are skipped. Drop artwork into `public/` with the matching
filename to enable it.

In the PIN-protected operator menu, use **Save framing** to set the current
session's photo scale (0.3–1.2) and vertical offset (−0.5–0.5). Settings are
stored on the server under `DATA_DIR/framing`, separately for each session
code, and loaded when a kiosk opens that session. **Reset framing** restores
the configured default. The preview and export both increase scale or limit
offset as needed to cover the PNG's transparent opening. While the menu is open
the preview shows the live view of the camera selected in the **Camera**
dropdown, cropped and mirrored exactly like the photo will be (it falls back
to the configured sample, or a pattern, when no camera is available). The line
under it names the camera that is actually live, so a chosen camera that could
not be opened (and fell back) is obvious.

Set the default per asset index with `photoZoom` in `config/kiosk.json`:
`scale` is relative to the frame, and `marginTop` shifts the photo vertically
as a fraction of the frame height (negative moves it up).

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

AWS uses the Gemini Developer API, not Vertex AI. Put the rotated
`GEMINI_API_KEY` in the ignored local `.env`; the deploy script securely
updates the instance copy on each deployment. The Google API is billed
separately from the Lightsail instance. See [DEPLOY.md](DEPLOY.md#aws-lightsail)
for shared-proxy setup, DNS, and the deployment commands.

The deployment script uploads committed `HEAD`, so uncommitted changes are not
deployed. On a shared host, configure Chord Assistant's Caddy with a separate
hostname and the shared Docker network before opening the booth. See the
[Lightsail deployment guide](DEPLOY.md#aws-lightsail) for current commands.
Back up `/opt/create-me/data` before deleting an instance; deleting the
instance destroys its saved photos.

## App flow

0. **Attract** — the idle home screen (sample/recent photos + "Tap to start").
   Tapping it starts the camera, requests fullscreen and unlocks sound.
1. **Camera** — live webcam preview. "Take Photo" runs a countdown (3 s by default),
   then flash + shutter, and captures a frame.
2. **Prompt** — shows the captured photo with optional style preset chips and
   a text box to describe the desired look; "Retake" goes back. The primary
   button reads "Continue" while both are empty (keeps the original photo, no
   AI call) and switches to "Generate" once a preset is picked or text is
   entered (sends the photo + preset id + text to the backend).
3. **Loading** — backend calls the configured image provider server-side,
   generating two variants in parallel. Credentials never reach the browser.
4. **Result** — a before/after wipe reveals the AI version; the attendee picks
   one of the two variants and can drag across the photo to compare. "Change style"
   returns to the prompt to tweak and regenerate, "Start over" clears everything
   and goes straight to the camera for the next person (the attract slideshow
   only comes back after inactivity) and "Save" persists the chosen variant and shows a QR code.
   Attendees often only look at the first photo: the save dialog and the
   "Still there?" warning mention any unopened photo / dance GIF ("See my
   other photos"), and after 10 seconds without opening them a pulsing "You
   also have 1 more photo and your dance GIF" banner appears and the unseen
   thumbnails bounce until tapped.
5. After 75 seconds of inactivity a "Still there?" countdown appears; at 90
   seconds the kiosk clears everything and returns to the attract screen.

### Mirroring

The live camera preview is mirrored by default, because a selfie view that
moves the opposite way to the subject is disorienting. Operators can turn this
off per device with **Mirror camera** in the operator menu (e.g. for a camera
whose image is already mirrored). The preview's mirror is **baked into the
capture** in `captureFrame()`, so the captured image is the single source of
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

For Gemini Developer API, Nano Banana 2.1's 1K image output is currently
$0.0336 per image, or $0.0672 for two variants, plus input and any text/thinking
charges. For 200 successful shots, image output alone is $13.44; retries and
regenerations cost more. Rates and availability change: check [Gemini API
pricing](https://aistudio.google.com/docs/pricing) and, for Vertex deployments,
[Vertex pricing](https://cloud.google.com/vertex-ai/generative-ai/pricing).
To request one variant instead, set `VARIANT_COUNT` in `server/index.js` to `1`.

### Choosing the image model

The model id lives in `server/gemini.js` (`DEFAULT_IMAGE_MODEL`) and can be
overridden with `GEMINI_IMAGE_MODEL` for the Developer API or
`VERTEX_IMAGE_MODEL` for Vertex AI. For Cloud Run:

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
| **Nano Banana 2 Lite** | Lower input and thinking prices; 1K-only. Compare face fidelity on representative kiosk photos. |
| **gemini-2.5-flash-image** | Legacy model; consult Google's deprecation schedule before using it. |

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
- **Minimal thinking** (`thinkingConfig: { thinkingLevel: "MINIMAL" }`) is the
  main latency lever — the default thinking budget was responsible for ~18s
  generations (~28s at 2K), and these edits need no deep reasoning.
  `imageConfig` pins a square output so the result matches the square frame
  without being cropped into. Its size is an operator setting (**Photo
  quality**): **2K** (default, ~20s) gives the face enough pixels to keep fine
  identity detail; **1K** (~15s) is faster. `IMAGE_SIZE=1K|2K` sets the
  server default for kiosks that don't send one.
- **Progressive results.** `/api/generate` answers as soon as the **first**
  variant is ready, so the attendee waits for the fastest generation rather
  than the slowest. The other variant (shown as a spinner thumbnail) and the
  identity verdicts are long-polled from `/api/generate/status`. The jobs live
  in memory, which is fine because the service runs as one instance.
- **Self-healing config.** `thinkingConfig`/`imageConfig` are newer fields that
  some model/API-version combinations reject outright with a 400
  (`Unknown name "thinking_config" at 'generation_config'`). When that happens
  the request is retried with **only the rejected field removed** — so an
  unsupported latency hint doesn't also cost the supported aspect-ratio
  pinning — and the rejection is remembered per model+location, so only the
  first generation after a deploy pays the extra round-trip. Look for
  `vertex:dropping-unsupported-config` in the logs. A 400 that isn't about
  these optional fields is never retried.

- **Face identity check (operator setting, default "balanced").** Right after
  the photo is taken the kiosk asks a small model (`gemini-3-flash-preview`,
  override with `VERTEX_CHECK_MODEL` / `GEMINI_CHECK_MODEL`) where the face is
  and crops a close-up, which is sent with the photo as an identity reference.
  Every generated variant is then graded 0–10 for "same person" (permanent
  facial structure only — hair, makeup, outfit and art style are ignored).
  Grading runs **after** the photo is shown: a "Checking it still looks like
  you…" bar appears under it, and every variant stays visible — one below the
  threshold (lenient 5 / balanced 6 / strict 7) gets a warning badge and a
  notice suggesting another option or "Change style". A grading error never
  flags a photo. This adds ~3 extra model calls per photo (cost), but no extra
  waiting before the photo appears, and can be turned off in the operator menu.
- **Same framing.** The model is told to keep each person at the same size and
  position — zooming out shrinks the face and loses likeness; fitting the
  photo into the frame is done afterwards by the operator framing setting.
- **Same expression.** The model is told to keep each person's exact facial
  expression (a smile stays the same smile, a neutral face stays neutral);
  the likeness grade treats a changed expression as a mismatch.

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
- **Always photorealistic:** the result is always a real-looking photo. Art
  styles and genres (anime, comic, cartoon, painting, superhero…) are applied
  like a live-action cosplay shoot — hair, costume, makeup, props, auras and
  background — never by redrawing the photo as an illustration. Named
  characters (Iron Man, Black Widow…) become original costumes inspired by
  them. If the model still refuses because the result looks like copyrighted
  content, the variant is retried once with a stricter "original costume"
  note; a second refusal shows a "describe the costume instead" hint.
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
  drift on an individual generation, so "Change style" (return to the prompt and
  regenerate) is offered in the UI.
- **Rate limiting:** `/api/generate` and `/api/credits/reserve` share a
  per-IP cap (6/min), limiting paid API calls and generation-credit abuse; a
  looser global limiter (120/min) guards against blunt traffic floods.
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

## Regression tests

```powershell
npm install        # once: also installs the e2e browser driver (puppeteer-core)
npm test           # unit tests (node --test)
npm run test:e2e   # end-to-end kiosk scenarios in a headless browser
```

`npm run test:e2e` (`e2e/run.js`) boots the real server for each scenario with
the AI replaced by a fast fake (`e2e/mock-server.js`, no cloud credentials and
no cost), drives the kiosk in a headless Edge/Chrome with a fake camera and
checks the operator menu (camera, mirror and live framing preview, identity
check, photo quality), settings shared live between two kiosks, the dance GIF
(countdown, recording, GIF option, saving, portal/wall), progressive results with the background likeness grade
and warnings, saving (the Save button's spinner, and a photo that arrives
after another was saved), the portal and wall mode (including holding a just-saved photo until
the kiosk starts over), the prompt screen fitting iPad Safari without
scrolling, the loading "transforming" effect, the "other photos" nudge,
keeping the dance video on Start over, "Change style" / "Start over" and the error
screen. Scenarios live in `e2e/scenarios.js`; add one there for every new
feature. Options: `-- --only <name>` to run matching scenarios, `-- --headed`
to watch. Set `E2E_BROWSER` to a Chrome/Edge executable if none is found;
screenshots go to `e2e/output/`.

After a Cloud Run deploy, smoke-test the live service (read-only; add
`-Proxy http://proxy:8080` behind a corporate proxy):

```powershell
pwsh ./scripts/gcp.ps1 -Action verify -ProjectId YOUR_PROJECT_ID
```
## Project structure

```
config/
  kiosk.json      - per-session style presets, attract samples and flags
server/
  index.js        - Express app: static file serving + API endpoints
  gemini.js       - Gemini Nano Banana 2.1 REST API client
  guardrails.js   - prompt/image validation and abuse-prevention rules
  identity.js     - face identity check levels and verdicts
  variant-jobs.js - in-memory state for progressive results (/api/generate/status)
  storage.js      - durable file-backed store for saved photos (DATA_DIR),
                    incl. hide/delete moderation
  realtime.js     - WebSocket fan-out that pushes photo and settings changes
  kiosk-config.js - loads and validates config/kiosk.json
  kiosk-settings.js - shared operator settings per session code (DATA_DIR)
public/
  index.html  - kiosk UI markup (attract / camera / prompt / loading / result / error screens)
  style.css   - kiosk styling
  app.js      - attract loop, countdown capture, presets, variants and
                before/after compare, save, idle reset, operator menu
  camera-select.js - camera list / saved-choice matching for the operator menu
  gif-encoder.js - in-browser GIF encoder for the boomerang dance GIF
  kiosk.js    - kiosk hardening: no context menu/selection, cursor auto-hide,
                wake lock, fullscreen helpers
  no-zoom.js  - locks both pages at 100% zoom (pinch / double-tap / ctrl-wheel)
  samples/    - optional attract-screen sample images (see config/kiosk.json)
  portal.html - operator portal markup
  portal.css  - operator portal styling
  portal.js   - operator portal: gallery, QR codes, live updates (WebSocket
                with automatic polling fallback), moderation, wall mode
e2e/
  run.js        - end-to-end regression runner (npm run test:e2e)
  scenarios.js  - kiosk scenarios checked by run.js
  mock-server.js - real server with a fake AI, used by run.js
  fixtures.js   - generated placeholder images for the fake AI
deploy/lightsail/
  docker-compose.yml - Lightsail stack: app + Caddy (automatic HTTPS)
  Caddyfile          - Caddy reverse-proxy config
scripts/
  gcp.ps1     - Google Cloud Run deploy / verify / backup / restore / reset / teardown
  aws.ps1     - AWS Lightsail deploy / backup / restore / reset / teardown
Dockerfile
docker-compose.yml
cloudbuild.yaml
```
