# Setup & Installation Guide (Windows)

Step-by-step instructions to get **create-me** running on the booth laptop,
from a clean Windows machine to a working kiosk. The numbered authentication
steps below describe Vertex AI. To use a Gemini Developer API key instead, add
`IMAGE_PROVIDER=gemini` and `GEMINI_API_KEY` to the ignored project `.env`,
then run `docker compose up --build`; no GCP ADC file is needed. API billing
is separate from Google AI subscriptions. Never commit or share the key.

For AWS deployment and the shared proxy, see [DEPLOY.md](DEPLOY.md).

---

## 1. Install Docker Desktop

1. Download Docker Desktop for Windows: https://www.docker.com/products/docker-desktop/
2. Run the installer. Keep the default option **"Use WSL 2 instead of Hyper-V"**
   checked if prompted (recommended, lighter-weight).
3. Reboot if the installer asks you to.
4. Launch **Docker Desktop** from the Start menu and wait for the whale icon
   in the system tray to stop animating (that means the Docker engine is
   running).
5. Verify it works — open **PowerShell** and run:

   ```powershell
   docker --version
   docker run hello-world
   ```

   You should see a "Hello from Docker!" message. If you get an error about
   WSL2 not being installed, Docker Desktop will prompt you to install it —
   follow that prompt, reboot, and re-launch Docker Desktop.

> If this laptop can't run Docker Desktop (e.g. WSL2/Hyper-V unsupported
> hardware, Windows Home edition issues), you can instead run the app
> directly with Node.js — see [Appendix: Running without Docker](#appendix-running-without-docker).

---

## 2. Authenticate to your GCP project

This section describes Vertex AI authentication. The app defaults to Nano Banana
2.1; local Gemini Developer API users can skip this section and use the
configuration at the top of this guide. Vertex uses Application Default
Credentials (ADC) instead of a personal API key.

1. Install the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install)
   if it isn't already on this laptop.
2. Sign in and set up ADC (opens a browser window to sign in):

   ```powershell
   gcloud auth login
   gcloud auth application-default login
   ```

3. Ask whoever manages the GCP project for its **project ID**, and confirm
   your account has been granted a role that can call Vertex AI there (e.g.
   `roles/aiplatform.user`) — ask an admin to run:

   ```powershell
   gcloud projects add-iam-policy-binding PROJECT_ID --member="user:YOUR_EMAIL" --role="roles/aiplatform.user"
   ```

4. Note the ADC file path written by step 2 — on Windows it's:

   ```
   $env:APPDATA\gcloud\application_default_credentials.json
   ```

   You'll mount this file into the container in step 4 below so it never
   needs to be baked into an image or committed anywhere.

---

## 3. Get the project files onto the laptop

If you have the project as a folder already (e.g. copied via USB drive or
already cloned), just note its path — you'll need it in step 4. Otherwise,
if it's in a git repository:

```powershell
git clone <your-repo-url> create-me
cd create-me
```

---

## 4. Build and run the container

Open **PowerShell**, `cd` into the project folder, then:

```powershell
docker build -t create-me .
docker run -p 3000:8080 `
  -e VERTEX_PROJECT_ID=your-gcp-project-id `
  -e OPERATOR_PIN=4821 `
  -e GOOGLE_APPLICATION_CREDENTIALS=/gcp/adc.json `
  -v "$env:APPDATA\gcloud\application_default_credentials.json:/gcp/adc.json:ro" `
  create-me
```

Replace `your-gcp-project-id` with the project ID from step 2, and `4821` with
your own **operator PIN** (digits only). The PIN unlocks the kiosk's hidden
operator menu (see step 6). If you leave it out, the menu is disabled.

Leave this PowerShell window open — it's running the server and shows logs.
The first `docker build` takes a minute or two (downloads a base image);
subsequent builds are much faster.

**Alternative using docker-compose** (equivalent, slightly more convenient
if you'll restart it often):

```powershell
$env:VERTEX_PROJECT_ID = "your-gcp-project-id"
$env:ADC_PATH = "$env:APPDATA\gcloud\application_default_credentials.json"
$env:OPERATOR_PIN = "4821"
docker compose -f docker-compose.yml -f docker-compose.vertex.yml up --build
```

To stop the app: press `Ctrl+C` in that window, or `docker compose down` if
you used compose.

---

## 5. Open it in a browser

1. On the same laptop, open a browser (Chrome or Edge recommended — Safari
   also supports webcam capture, but hasn't been tested here) and go to:

   ```
   http://localhost:3000
   ```

2. The browser will ask for **camera permission** — click **Allow**. If you
   accidentally block it, you can reset this in the browser's site settings
   (click the padlock/info icon in the address bar → Camera → Allow).
3. Enter your **session code** once. The kiosk remembers it on this browser
   and opens on the **attract screen** ("Tap to start"). Tap it, then
   **Take Photo** (a countdown runs; 3 s by default, set in the operator menu). Pick a style chip or enter a short
   prompt (e.g. "add a wizard hat"), and click **Generate** to confirm that
   everything (Vertex AI auth, network, camera) works end to end before the
   event starts. You should get two variants to choose from.

---

## 6. Set up kiosk mode for the event

So attendees see a clean, fullscreen app with no browser chrome:

**Chrome:**
```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" --kiosk http://localhost:3000
```

**Edge:**
```powershell
& "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --kiosk http://localhost:3000
```

Press `Alt+F4` to exit kiosk mode when the event is over.

Tips for a booth setup:
- Disable Windows sleep/screen-lock while the booth is active (Settings →
  System → Power & sleep → set both to "Never" for the duration of the
  event, then restore afterward).
- If using an external/USB webcam instead of a built-in one, plug it in
  *before* opening the browser tab, and confirm the browser is using the
  right camera (address bar padlock → Camera, if multiple are detected).
- The app shows a "Still there?" warning after 75 seconds of inactivity and
  returns to the attract screen at 90 seconds, so you don't need to manually
  reset between attendees.
- **Operator menu:** tap the **top-left corner 5 times within 3 seconds** and
  enter the `OPERATOR_PIN`. From the menu you can change the session, toggle
  fullscreen, mute or unmute sounds, or reload the kiosk.
- **Big screen:** open `http://<laptop>:3000/portal.html?wall=1` on a second
  display to get a live slideshow of saved photos with QR codes (wall mode).
  In the regular portal, **Manage** lets you hide or delete photos.
- **iPad:** Safari can't go fullscreen from a web page. Use Guided Access
  (Settings → Accessibility → Guided Access) instead.

---

## 7. Between events / resetting

Generated photos aren't kept, but photos an attendee explicitly **Saved** are
written to a persistent store (see the Privacy and "Saving Photos" sections in
`README.md`) and now survive restarts. Restarting alone no longer clears them:

```powershell
docker restart create-me
```

To fully reset for a new event, delete the saved-photo volume as well:

```powershell
docker compose down -v
docker compose up --build
```

(If you started the container with plain `docker run`, remove the volume you
mounted at `/data`.)

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `docker: command not found` in PowerShell | Docker Desktop isn't installed or not on PATH — reinstall, and make sure Docker Desktop is actually running (whale icon in tray). |
| Docker Desktop won't start / WSL2 errors | Run `wsl --update` in PowerShell (as admin), reboot, relaunch Docker Desktop. |
| Page won't load at `localhost:3000` | Check the PowerShell window running the container for errors; make sure no other app is using port 3000 (`netstat -ano \| findstr :3000`), or change the port mapping, e.g. `-p 8080:3000` and browse to `localhost:8080`. |
| "Image generation is not configured correctly" | ADC wasn't mounted/valid, or `VERTEX_PROJECT_ID` wasn't set. Re-run `gcloud auth application-default login`, confirm the ADC path in your `docker run`/`docker compose` command matches `$env:APPDATA\gcloud\application_default_credentials.json`, and that your account has `roles/aiplatform.user` on the project. |
| Camera preview is black / permission denied | Check browser camera permissions (padlock icon → Camera → Allow) and make sure no other app (Zoom/Teams/Camera app) is already using the webcam. |
| Image generation fails / times out | Check internet connectivity on the laptop — the app needs to reach `aiplatform.googleapis.com`. Corporate/venue Wi-Fi with strict firewalls can block this. |
| "Too many requests" / 429 errors | Built-in rate limiting (see README "Guardrails" section), or rarely Vertex AI's own dynamic shared quota under very heavy concurrent load — wait a few seconds and retry; expected under heavy rapid use, not a fixed daily cap. |

---

## Appendix: Running without Docker

If Docker isn't an option on the booth laptop, you can run it directly with
Node.js 18+ instead:

```powershell
npm install
$env:VERTEX_PROJECT_ID = "your-gcp-project-id"
npm start
```

This picks up Application Default Credentials from `gcloud auth
application-default login` (step 2) directly from the host — no container
mount needed. Then open `http://localhost:3000` as in step 5. Functionally
identical to the Docker route — Docker is just recommended for easy
setup/teardown and to avoid needing Node.js installed and configured on the
booth laptop.
