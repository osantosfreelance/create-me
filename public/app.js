'use strict';

/**
 * create-me kiosk frontend.
 * All attendee state (captured photo, prompt, result) lives only in memory (JS
 * variables / DOM), never written to localStorage/sessionStorage/cookies, and
 * is cleared on "Start over" or after an idle timeout so nothing lingers for the
 * next attendee.
 *
 * The only things persisted (localStorage) are operator settings for this
 * device: the session code the operator unlocked the kiosk with, so attendees
 * never see the login screen, plus an offline cache of the shared operator
 * settings (sound, camera, mirror, face identity check, image size, dance
 * GIF). Those are stored on the server per session code, so every kiosk of a
 * session uses the same values and changes are pushed live over /ws. All are
 * changed from the PIN-protected operator menu (5 quick taps on the top-left
 * corner).
 */

(() => {
  const screens = {
    sessionCode: document.getElementById('screen-session-code'),
    attract: document.getElementById('screen-attract'),
    camera: document.getElementById('screen-camera'),
    prompt: document.getElementById('screen-prompt'),
    loading: document.getElementById('screen-loading'),
    result: document.getElementById('screen-result'),
    error: document.getElementById('screen-error'),
  };

  const STORAGE_KEYS = {
    sessionCode: 'createMe.sessionCode',
    muted: 'createMe.muted',
    camera: 'createMe.camera',
    mirror: 'createMe.mirror',
    identity: 'createMe.identityCheck',
    imageSize: 'createMe.imageSize',
    danceGif: 'createMe.danceGif',
    danceCountdown: 'createMe.danceCountdown',
    photoCountdown: 'createMe.photoCountdown',
  };

  // Output resolution sent to the server (operator menu): 2K keeps the most
  // facial detail (~20s), 1K is faster (~15s).
  const IMAGE_SIZES = ['2K', '1K'];
  const DEFAULT_IMAGE_SIZE = '2K';
  const parseImageSize = (value) => (IMAGE_SIZES.includes(value) ? value : DEFAULT_IMAGE_SIZE);
  // Countdowns before the photo and before the dance video (operator menu,
  // shared per session), in seconds.
  const COUNTDOWN_CHOICES = [3, 5, 10];
  const DEFAULT_COUNTDOWN = 3;
  const parseCountdown = (value) => {
    const n = Number(value);
    return COUNTDOWN_CHOICES.includes(n) ? n : DEFAULT_COUNTDOWN;
  };

  function readSetting(key) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function writeSetting(key, value) {
    try {
      if (value === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, value);
    } catch {
      // Private mode / storage disabled: the kiosk still works, it just asks
      // for the session code again after a reload.
    }
  }

  const sessionCodeInput = document.getElementById('session-code-input');
  const btnSessionCodeSubmit = document.getElementById('btn-session-code-submit');
  const sessionCodeError = document.getElementById('session-code-error');

  let currentSessionCode = null;
  let sessionAssetIndex = null;
  // From GET /api/kiosk-config: { presets, samples, attractShowsRecentPhotos }.
  let kioskConfig = { presets: [], samples: [], attractShowsRecentPhotos: false };

  const attractStage = document.getElementById('attract-stage');
  const attractSlides = [document.getElementById('attract-slide-a'), document.getElementById('attract-slide-b')];
  const attractCaption = document.getElementById('attract-caption');

  const video = document.getElementById('video');
  const cameraError = document.getElementById('camera-error');
  const btnTakePhoto = document.getElementById('btn-take-photo');
  const countdownOverlay = document.getElementById('countdown-overlay');
  const countdownNumber = document.getElementById('countdown-number');
  const cameraFlash = document.getElementById('camera-flash');

  const capturedPhoto = document.getElementById('captured-photo');
  const promptInput = document.getElementById('prompt-input');
  const promptLabel = document.getElementById('prompt-label');
  const promptError = document.getElementById('prompt-error');
  const promptCount = document.getElementById('prompt-count');
  const promptMax = document.getElementById('prompt-max');
  const promptHint = document.getElementById('prompt-hint');
  const presetSection = document.getElementById('preset-section');
  const presetChips = document.getElementById('preset-chips');
  const btnRetake = document.getElementById('btn-retake');
  const btnGenerate = document.getElementById('btn-generate');
  const btnMic = document.getElementById('btn-mic');

  const resultStage = document.getElementById('result-stage');
  const resultStack = document.getElementById('result-stack');
  const resultPhoto = document.getElementById('result-photo');
  const resultBefore = document.getElementById('result-before');
  const compareHandle = document.getElementById('compare-handle');
  const resultExtras = document.getElementById('result-extras');
  const resultExtrasHint = document.getElementById('result-extras-hint');
  const variantPicker = document.getElementById('variant-picker');
  const resultMore = document.getElementById('result-more');
  const saveMore = document.getElementById('save-more');
  const btnSaveSeeMore = document.getElementById('btn-save-see-more');
  const stillThereMore = document.getElementById('still-there-more');
  const btnStillSeeMore = document.getElementById('btn-still-see-more');
  const btnStartOver = document.getElementById('btn-start-over');
  const btnRegenerate = document.getElementById('btn-regenerate');
  const btnSave = document.getElementById('btn-save');
  const SAVE_LABEL = btnSave.textContent;
  const saveError = document.getElementById('save-error');

  const saveModal = document.getElementById('save-modal');
  const saveQr = document.getElementById('save-qr');
  const saveLink = document.getElementById('save-link');
  const saveCountdown = document.getElementById('save-countdown');
  const btnSaveModalClose = document.getElementById('btn-save-modal-close');

  const progressBar = document.getElementById('progress-bar');
  const progressSteps = Array.from(progressBar.querySelectorAll('.progress-step'));
  const PROGRESS_ORDER = progressSteps.map((el) => el.dataset.step);

  const fatalErrorText = document.getElementById('fatal-error-text');
  const errorDanceKept = document.getElementById('error-dance-kept');
  const btnErrorBack = document.getElementById('btn-error-back');
  const btnErrorStartOver = document.getElementById('btn-error-start-over');
  const startOverModal = document.getElementById('start-over-modal');
  const magicKept = document.getElementById('magic-kept');

  const attractCreditError = document.getElementById('attract-credit-error');
  const adminCredits = document.getElementById('admin-credits');
  const adminCreditsMessage = document.getElementById('admin-credits-message');
  const btnAdminCredits = document.getElementById('btn-admin-credits');
  let operatorPin = '';
  let saveReceipt = null;

  const stillThereModal = document.getElementById('still-there-modal');
  const stillThereSeconds = document.getElementById('still-there-seconds');

  const operatorHotspot = document.getElementById('operator-hotspot');
  const pinModal = document.getElementById('pin-modal');
  const pinDisplay = document.getElementById('pin-display');
  const pinPad = document.getElementById('pin-pad');
  const pinError = document.getElementById('pin-error');
  const btnPinCancel = document.getElementById('btn-pin-cancel');
  const adminModal = document.getElementById('admin-modal');
  const btnAdminChangeSession = document.getElementById('btn-admin-change-session');
  const btnAdminFullscreen = document.getElementById('btn-admin-fullscreen');
  const btnAdminSound = document.getElementById('btn-admin-sound');
  const adminCamera = document.getElementById('admin-camera');
  const btnAdminMirror = document.getElementById('btn-admin-mirror');
  const adminCameraMessage = document.getElementById('admin-camera-message');
  const adminIdentity = document.getElementById('admin-identity');
  const adminIdentityMessage = document.getElementById('admin-identity-message');
  const adminImageSize = document.getElementById('admin-image-size');
  const adminImageSizeMessage = document.getElementById('admin-image-size-message');
  const btnAdminDance = document.getElementById('btn-admin-dance');
  const adminDanceMessage = document.getElementById('admin-dance-message');
  const danceBox = document.getElementById('dance');
  const danceVideo = document.getElementById('dance-video');
  const danceCount = document.getElementById('dance-count');
  const danceCountdownBox = document.getElementById('dance-countdown');
  const danceStage = document.getElementById('dance-stage');
  const danceProgress = document.getElementById('dance-progress');
  const danceProgressBar = document.getElementById('dance-progress-bar');
  const adminDanceCountdown = document.getElementById('admin-dance-countdown');
  const adminPhotoCountdown = document.getElementById('admin-photo-countdown');
  const adminPhotoCountdownMessage = document.getElementById('admin-photo-countdown-message');
  const danceRec = document.getElementById('dance-rec');
  const danceTimer = document.getElementById('dance-timer');
  const danceTimerNumber = document.getElementById('dance-timer-number');
  const danceDone = document.getElementById('dance-done');
  const danceStatus = document.getElementById('dance-status');
  const danceAsk = document.getElementById('dance-ask');
  const btnDanceYes = document.getElementById('btn-dance-yes');
  const btnDanceNo = document.getElementById('btn-dance-no');
  const resultIdentityWarning = document.getElementById('result-identity-warning');
  const resultIdentityChecking = document.getElementById('result-identity-checking');
  const adminFraming = document.getElementById('admin-framing');
  const adminPhotoScale = document.getElementById('admin-photo-scale');
  const adminPhotoOffset = document.getElementById('admin-photo-offset');
  const adminPreviewPhoto = document.getElementById('admin-preview-photo');
  const adminPreviewSample = document.getElementById('admin-preview-sample');
  const adminPreviewVideo = document.getElementById('admin-preview-video');
  const adminPreviewSource = document.getElementById('admin-preview-source');
  const adminPreviewStatus = document.getElementById('admin-preview-status');
  const adminPreviewLive = document.getElementById('admin-preview-live');
  const magicPhoto = document.getElementById('magic-photo');
  const magicStatus = document.getElementById('magic-status');
  const adminFramingMessage = document.getElementById('admin-framing-message');
  const btnFramingSave = document.getElementById('btn-admin-framing-save');
  const btnFramingReset = document.getElementById('btn-admin-framing-reset');
  const btnAdminClose = document.getElementById('btn-admin-close');

  let mediaStream = null;
  // { photo, gif }: a dance GIF to reuse instead of asking to dance again —
  // filmed before a generation failed (photo = that capture), or kept on
  // "Start over" for the attendee's next turn (photo = null: any capture).
  let keptDance = null;
  const keptDanceGif = () =>
    (keptDance && (keptDance.photo === null || keptDance.photo === capturedImageDataUrl) ? keptDance.gif : null);
  // False while the attract/login screens are up, so a camera that finishes
  // starting after the kiosk went idle is shut straight back off.
  let cameraWanted = false;
  // The operator menu's framing preview shows the live camera too.
  let adminPreviewWanted = false;
  const cameraNeeded = () => cameraWanted || adminPreviewWanted;
  // Operator-chosen camera ({ deviceId, label }) or null for "auto" (front).
  let cameraChoice = cameraSelect.parseSaved(readSetting(STORAGE_KEYS.camera));
  let cameraMirrored = readSetting(STORAGE_KEYS.mirror) !== '0';
  // True when the chosen camera could not be opened and auto was used instead.
  let cameraFellBack = false;
  let cameraStartToken = 0;
  // Face identity check strictness ("off" skips detection and grading).
  let identityLevel = faceCrop.parseLevel(readSetting(STORAGE_KEYS.identity));
  let imageSize = parseImageSize(readSetting(STORAGE_KEYS.imageSize));
  // Film a boomerang GIF while the AI generates (operator setting).
  let danceGifEnabled = readSetting(STORAGE_KEYS.danceGif) !== '0';
  let danceCountdownSeconds = parseCountdown(readSetting(STORAGE_KEYS.danceCountdown));
  let photoCountdownSeconds = parseCountdown(readSetting(STORAGE_KEYS.photoCountdown));
  // Close-up of the attendee's face, cropped in the background right after
  // capture; resolves to { base64, mimeType } or null. In-memory only.
  let faceReferencePromise = null;
  let faceReferenceToken = 0;
  // In-memory only — never persisted to disk/localStorage.
  let capturedImageDataUrl = null;
  let resultImageDataUrl = null;
  let composedResultImage = null;
  let resultVariants = [];
  // Parallel to resultVariants: the server's variant index (or 'gif' for the
  // dance boomerang, always last) and its identity verdict
  // (off | checking | ok | warn | unknown).
  let resultVariantIds = [];
  let resultVariantIdentity = [];
  // Variants still being generated in the background (shown as placeholders).
  let pendingVariantCount = 0;
  // The dance GIF is still being encoded (shown as a placeholder after the photos).
  let gifPending = false;
  // Bumped whenever the result is replaced or abandoned, which stops the
  // background status polling of the previous result.
  let variantFollowToken = 0;
  // Save state is scoped to each variant (keyed by variant id) of the current
  // result and attendee.
  let savedVariantUrls = {};
  let savedVariantErrors = {};
  let selectedVariantIndex = 0;
  // Result options (variant ids) this attendee has opened; the rest get a nudge.
  let viewedVariantIds = new Set();
  let nudgeTimer = null;
  let nudgeActive = false;
  let selectedPresetId = null;
  let generationInFlight = false;
  // Bumped by startOver(): a generation that resolves after the attendee has
  // gone (idle reset / Start over) must not pop its result onto the next person's screen.
  let generationToken = 0;

  // Speech-to-text
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  let recognition = null;
  let isListening = false;

  if (SpeechRecognition) {
    recognition = new SpeechRecognition();
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.lang = navigator.language || 'en-US';

    recognition.addEventListener('result', (e) => {
      let interim = '';
      let final = '';
      for (const result of e.results) {
        if (result.isFinal) final += result[0].transcript;
        else interim += result[0].transcript;
      }
      const base = promptInput.dataset.speechBase || '';
      promptInput.value = base + (final || interim);
      if (final) promptInput.dataset.speechBase = base + final;
      updatePromptCount();
    });

    recognition.addEventListener('end', () => {
      isListening = false;
      btnMic.classList.remove('btn-mic--recording');
      btnMic.setAttribute('aria-label', 'Speak your prompt');
      delete promptInput.dataset.speechBase;
    });

    recognition.addEventListener('error', () => {
      isListening = false;
      btnMic.classList.remove('btn-mic--recording');
      delete promptInput.dataset.speechBase;
    });

    btnMic.hidden = false;

    btnMic.addEventListener('click', () => {
      if (isListening) {
        recognition.stop();
      } else {
        promptInput.dataset.speechBase = promptInput.value;
        recognition.start();
        isListening = true;
        btnMic.classList.add('btn-mic--recording');
        btnMic.setAttribute('aria-label', 'Stop recording');
      }
    });
  }

  const IDLE_TIMEOUT_MS = 90 * 1000; // back to the attract screen after 90s of inactivity
  // How long before the idle reset the "Still there?" warning appears.
  const IDLE_WARNING_MS = 15 * 1000;
  let idleTimer = null;
  let idleWarningTimer = null;
  let idleWarningInterval = null;

  // The kiosk is unattended: once the QR code is on screen, reset for the next
  // attendee on our own rather than waiting for someone to tap Done.
  const SAVE_MODAL_RESET_MS = 30 * 1000;
  let saveModalTimer = null;
  let saveModalInterval = null;

  const MAX_PROMPT_LENGTH = 500;

  // Mirrors (a subset of) the server-side checks in server/guardrails.js, purely
  // for instant UX feedback. The server always re-validates and is the source
  // of truth — this client-side copy must never be relied on for security.
  const INJECTION_PATTERNS = [
    /ignore (all |the |any )?(previous|prior|above|earlier) instructions?/i,
    /disregard (all |the |any )?(previous|prior|above|earlier)/i,
    /system\s*(prompt|instruction|message)/i,
    /jailbreak/i,
    /\bapi[\s_-]?key\b/i,
    /<\s*script[\s>]/i,
  ];

  function clientValidatePrompt(text) {
    const trimmed = text.trim();
    // Prompt is optional: blank means "use the captured photo as-is".
    if (!trimmed) return null;
    if (trimmed.length > MAX_PROMPT_LENGTH) return `Prompt too long (max ${MAX_PROMPT_LENGTH} characters).`;
    for (const pattern of INJECTION_PATTERNS) {
      if (pattern.test(trimmed)) {
        return 'Please only describe how you want your photo to look (no instructions to the system).';
      }
    }
    return null;
  }

  function selectedPreset() {
    return (kioskConfig.presets || []).find((p) => p.id === selectedPresetId) || null;
  }

  // The server joins the preset's prompt and the free text with ". " and
  // validates the combined string against MAX_PROMPT_LENGTH, so the room
  // left for free text shrinks while a preset is selected.
  function freeTextLimit() {
    const preset = selectedPreset();
    return preset ? Math.max(0, MAX_PROMPT_LENGTH - preset.prompt.length - 2) : MAX_PROMPT_LENGTH;
  }

  function updatePromptCount() {
    const limit = freeTextLimit();
    promptInput.maxLength = limit;
    const len = promptInput.value.length;
    promptCount.textContent = `${len}`;
    promptMax.textContent = `${limit}`;
    promptHint.classList.toggle('over-limit', len > limit);
    // Nothing to generate from: the button just continues with the original photo.
    btnGenerate.textContent = promptInput.value.trim() || selectedPreset() ? 'Generate' : 'Continue';
  }
  promptInput.addEventListener('input', updatePromptCount);

  function renderPresetChips() {
    presetChips.innerHTML = '';
    const presets = kioskConfig.presets || [];
    for (const preset of presets) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'preset-chip';
      chip.dataset.presetId = preset.id;
      chip.setAttribute('role', 'radio');
      chip.setAttribute('aria-checked', 'false');
      if (preset.emoji) {
        const emoji = document.createElement('span');
        emoji.className = 'preset-chip-emoji';
        emoji.setAttribute('aria-hidden', 'true');
        emoji.textContent = preset.emoji;
        chip.appendChild(emoji);
      }
      chip.appendChild(document.createTextNode(preset.label));
      chip.addEventListener('click', () => selectPreset(selectedPresetId === preset.id ? null : preset.id));
      presetChips.appendChild(chip);
    }
    const hasPresets = presets.length > 0;
    presetSection.hidden = !hasPresets;
    screens.prompt.classList.toggle('has-presets', hasPresets);
    promptLabel.textContent = hasPresets
      ? 'Add your own details (optional):'
      : 'Describe how you want your image to look (optional):';
    promptInput.placeholder = hasPresets
      ? 'e.g. with a long beard and sunglasses'
      : 'e.g. Make me a man with a long beard, steampunk background';
  }

  function selectPreset(id) {
    selectedPresetId = id;
    presetChips.querySelectorAll('.preset-chip').forEach((chip) => {
      const on = chip.dataset.presetId === id;
      chip.classList.toggle('is-selected', on);
      chip.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    // A newly selected preset may leave less room than the text already typed.
    if (promptInput.value.length > freeTextLimit()) {
      promptInput.value = promptInput.value.slice(0, freeTextLimit());
    }
    updatePromptCount();
  }

  // Photos this attendee saved: the wall holds the newest one until the
  // kiosk leaves the result screen (start over, retake, change style, idle).
  let wallSpotlight = null;

  function sendWallRelease(sessionCode, ids) {
    fetch('/api/wall/release', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Code': sessionCode },
      body: JSON.stringify({ ids }),
      keepalive: true,
    }).catch(() => {
      // The server releases it on its own after a couple of minutes.
    });
  }

  function releaseWallSpotlight() {
    const spotlight = wallSpotlight;
    wallSpotlight = null;
    if (spotlight) sendWallRelease(spotlight.sessionCode, spotlight.ids);
  }

  // Called for every successful save, even one that finishes after the
  // attendee moved on (Start over, new result), so the wall is never held for
  // someone who already left.
  function trackWallSpotlight(sessionCode, id, stillHere) {
    if (typeof id !== 'string' || !id) return;
    if (!stillHere) {
      sendWallRelease(sessionCode, [id]);
      return;
    }
    if (!wallSpotlight || wallSpotlight.sessionCode !== sessionCode) wallSpotlight = { sessionCode, ids: [] };
    wallSpotlight.ids = [...wallSpotlight.ids, id].slice(-20);
  }

  function showScreen(name) {
    Object.values(screens).forEach((el) => el.classList.remove('active'));
    screens[name].classList.add('active');
    updateProgress(name);
    if (name !== 'result') releaseWallSpotlight();
    if (name !== 'loading') stopMagic();
    if (name !== 'result') stopNudge();
    fitStage();
  }

  // The prompt and loading screens stack controls under the square photo
  // (e.g. 3 rows of style chips), so CSS estimates of that height can leave
  // Continue below the fold. Measure the real overflow and shrink the photo
  // by exactly that much so everything fits without scrolling.
  const FIT_MIN_STAGE_PX = 160;
  const fitWraps = [screens.prompt, screens.loading, screens.result]
    .map((screen) => ({ screen, wrap: typeof screen.querySelector === 'function' ? screen.querySelector('.preview-wrap') : null }))
    .filter((entry) => entry.wrap && typeof entry.wrap.getBoundingClientRect === 'function');
  function fitStage() {
    if (typeof window.innerHeight !== 'number') return;
    fitWraps.forEach((entry) => { entry.wrap.style.maxWidth = ''; });
    const active = fitWraps.find((entry) => entry.screen.classList.contains('active'));
    if (!active) return;
    const { wrap } = active;
    const root = document.scrollingElement || document.documentElement;
    const overflow = root.scrollHeight - window.innerHeight;
    const width = wrap.getBoundingClientRect().width;
    if (overflow <= 0 || !width) return;
    wrap.style.maxWidth = `${Math.max(FIT_MIN_STAGE_PX, Math.floor(width - overflow - 2))}px`;
    // In the landscape grid the controls column can be the taller one; a
    // smaller photo then saves nothing, so don't leave it shrunk.
    if (root.scrollHeight - window.innerHeight >= overflow) wrap.style.maxWidth = '';
  }
  window.addEventListener('resize', () => fitStage());

  // Gemini doesn't stream partial images, so while it works the attendee's
  // own framed photo plays a "being transformed" animation (CSS) with
  // rotating status lines — something to watch instead of a bare spinner.
  const MAGIC_STEP_MS = 3500;
  let magicTimer = null;
  // With a kept dance GIF the loading screen plays that instead of the photo.
  function startMagic(preset, keptGif = null) {
    stopMagic();
    const steps = [
      'Reading your features…',
      'Keeping your expression…',
      preset ? `Creating your ${preset.label} look…` : 'Creating your new look…',
      'Mixing the colours…',
      'Painting the details…',
      'Adding the finishing touches…',
    ];
    let i = 0;
    magicPhoto.src = keptGif || capturedImageDataUrl || '';
    magicKept.hidden = !keptGif;
    magicStatus.textContent = steps[0];
    screens.loading.classList.add('is-magic');
    screens.loading.classList.toggle('is-kept-gif', Boolean(keptGif));
    magicTimer = setInterval(() => {
      i = Math.min(i + 1, steps.length - 1);
      magicStatus.textContent = steps[i];
    }, MAGIC_STEP_MS);
  }
  function stopMagic() {
    clearInterval(magicTimer);
    magicTimer = null;
    screens.loading.classList.remove('is-magic', 'is-kept-gif');
  }

  // The error screen is reached from either generation or save, so it keeps the
  // step the attendee was on rather than clearing the bar.
  function updateProgress(name) {
    if (name === 'sessionCode' || name === 'attract') {
      progressBar.hidden = true;
      syncProgressBarHeight();
      return;
    }
    progressBar.hidden = false;
    if (name !== 'error') {
      const current = PROGRESS_ORDER.indexOf(name);
      progressSteps.forEach((step, i) => {
        step.classList.toggle('is-current', i === current);
        step.classList.toggle('is-done', i < current);
        if (i === current) {
          step.setAttribute('aria-current', 'step');
        } else {
          step.removeAttribute('aria-current');
        }
      });
    }
    syncProgressBarHeight();
  }

  // The square photo stage is sized from the leftover viewport height, so the
  // bar's real height (which varies with breakpoint and how many lines the
  // active step's hint wraps to) is measured rather than guessed in CSS.
  function syncProgressBarHeight() {
    const app = document.getElementById('app');
    if (progressBar.hidden) {
      app.style.setProperty('--progress-bar-h', '0px');
      return;
    }
    const height =
      progressBar.getBoundingClientRect().height +
      parseFloat(getComputedStyle(progressBar).marginBottom || '0');
    app.style.setProperty('--progress-bar-h', `${Math.ceil(height)}px`);
  }

  if (window.ResizeObserver) {
    new ResizeObserver(syncProgressBarHeight).observe(progressBar);
  } else {
    window.addEventListener('resize', syncProgressBarHeight);
  }

  function validateSessionCode(code) {
    return fetch('/api/validate-session', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Code': code,
      },
      body: JSON.stringify({ sessionCode: code }),
    }).then(async (res) => ({ ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) }));
  }

  async function submitSessionCode() {
    const code = sessionCodeInput.value.trim();
    if (!code) {
      sessionCodeError.textContent = 'Session code is required.';
      sessionCodeError.hidden = false;
      return;
    }

    btnSessionCodeSubmit.disabled = true;
    sessionCodeError.hidden = true;

    try {
      const { ok, data } = await validateSessionCode(code);
      if (!ok) {
        sessionCodeError.textContent = data.error || 'Invalid or missing session code.';
        sessionCodeError.hidden = false;
        return;
      }
      await activateSession(code, data.assetIndex);
    } catch (err) {
      sessionCodeError.textContent = 'Could not verify session code. Please try again.';
      sessionCodeError.hidden = false;
    } finally {
      sessionCodeInput.value = '';
      btnSessionCodeSubmit.disabled = false;
    }
  }

  sessionCodeInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') submitSessionCode();
  });
  btnSessionCodeSubmit.addEventListener('click', submitSessionCode);

  async function loadKioskConfig() {
    try {
      const res = await fetch('/api/kiosk-config', { headers: { 'X-Session-Code': currentSessionCode || '' } });
      if (!res.ok) throw new Error(`kiosk-config ${res.status}`);
      const data = await res.json();
      kioskConfig = {
        presets: Array.isArray(data.presets) ? data.presets : [],
        samples: Array.isArray(data.samples) ? data.samples : [],
        attractShowsRecentPhotos: data.attractShowsRecentPhotos === true,
        photoZoom: photoFraming.validate(data.photoZoom),
      };
      if (data.settings) applySharedSettings(data.settings);
    } catch (err) {
      // Presets and samples are nice-to-haves: the booth still works without them.
      console.warn('Kiosk config could not be loaded; continuing without presets/samples.', err);
      kioskConfig = { presets: [], samples: [], attractShowsRecentPhotos: false, photoZoom: null };
    }
    renderPresetChips();
    selectPreset(null);
  }

  async function activateSession(code, assetIndex) {
    closeSettingsSocket();
    settingsVersion = -1;
    currentSessionCode = code;
    writeSetting(STORAGE_KEYS.sessionCode, code);
    document.getElementById('app').setAttribute('data-session-code', code);
    applySessionAssets(assetIndex);
    sessionCodeError.hidden = true;
    await Promise.all([loadKioskConfig(), frameOpeningPromise]);
    applyPhotoZoom();
    connectSettingsSocket();
    enterAttract();
  }

  // ---------------------------------------------------------------------------
  // Shared operator settings: kept on the server per session code so every
  // kiosk of a session behaves the same (an operator change on one iPad is
  // pushed to the others over /ws). localStorage is only an offline cache.
  // ---------------------------------------------------------------------------
  let settingsFetchToken = 0;
  // Server settings version last applied (-1 = none yet, 0 = nothing stored
  // for this session, so the kiosk keeps its own local settings).
  let settingsVersion = -1;
  let settingsSocket = null;
  let settingsSocketTimer = null;
  let settingsSocketRetries = 0;
  // A camera switch requested mid-countdown/recording waits until it ends.
  let cameraRestartDeferred = false;

  function cacheSettingsLocally() {
    writeSetting(STORAGE_KEYS.identity, identityLevel === faceCrop.DEFAULT_LEVEL ? null : identityLevel);
    writeSetting(STORAGE_KEYS.imageSize, imageSize === DEFAULT_IMAGE_SIZE ? null : imageSize);
    writeSetting(STORAGE_KEYS.mirror, cameraMirrored ? null : '0');
    writeSetting(STORAGE_KEYS.danceGif, danceGifEnabled ? null : '0');
    writeSetting(STORAGE_KEYS.danceCountdown, danceCountdownSeconds === DEFAULT_COUNTDOWN ? null : String(danceCountdownSeconds));
    writeSetting(STORAGE_KEYS.photoCountdown, photoCountdownSeconds === DEFAULT_COUNTDOWN ? null : String(photoCountdownSeconds));
    writeSetting(STORAGE_KEYS.muted, muted ? '1' : null);
  }

  function applySharedSettings(settings) {
    if (!settings || typeof settings !== 'object') return;
    const version = Number.isSafeInteger(settings.version) && settings.version > 0 ? settings.version : 0;
    // Responses and pushes can arrive out of order: never go back in time.
    if (version < settingsVersion) return;
    settingsVersion = version;
    if (version === 0) return;
    identityLevel = faceCrop.parseLevel(settings.identityCheck);
    imageSize = parseImageSize(settings.imageSize);
    danceGifEnabled = settings.danceGif !== false;
    danceCountdownSeconds = parseCountdown(settings.danceCountdown);
    photoCountdownSeconds = parseCountdown(settings.photoCountdown);
    muted = settings.muted === true;
    const mirror = settings.mirror !== false;
    if (mirror !== cameraMirrored) {
      cameraMirrored = mirror;
      applyCameraMirror();
    }
    cacheSettingsLocally();
    if (!adminModal.hidden) syncAdminFields();
  }

  function restartCameraWhenIdle() {
    if (countdownTimer || danceIsFilming()) {
      cameraRestartDeferred = true;
      return;
    }
    cameraRestartDeferred = false;
    restartCamera();
  }

  function flushDeferredCameraRestart() {
    if (cameraRestartDeferred) restartCameraWhenIdle();
  }

  async function refreshSharedSettings() {
    if (!currentSessionCode) return;
    const sessionCode = currentSessionCode;
    const token = ++settingsFetchToken;
    try {
      const res = await fetch('/api/kiosk-settings', { headers: { 'X-Session-Code': sessionCode }, cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (token === settingsFetchToken && sessionCode === currentSessionCode) applySharedSettings(data.settings);
    } catch {
      // Offline: keep the cached settings.
    }
  }

  // Saves an operator change for every kiosk of the session. The change is
  // already applied (and cached) here, so a failure only means other kiosks
  // won't see it.
  async function pushSharedSettings(update, messageEl, savedText) {
    cacheSettingsLocally();
    const sessionCode = currentSessionCode;
    // A fetch already in flight may carry the old value: ignore its answer.
    settingsFetchToken += 1;
    if (messageEl) messageEl.textContent = `${savedText} Sharing with other kiosks…`;
    // First save for this session: share this kiosk's whole setup, not just
    // the one change, so other kiosks don't fall back to defaults.
    const settings = settingsVersion > 0 ? update : {
      identityCheck: identityLevel,
      imageSize,
      mirror: cameraMirrored,
      danceGif: danceGifEnabled,
      danceCountdown: danceCountdownSeconds,
      photoCountdown: photoCountdownSeconds,
      muted,
      ...update,
    };
    try {
      const res = await fetch('/api/operator/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Code': sessionCode || '' },
        body: JSON.stringify({ pin: operatorPin, settings }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not reach the server.');
      if (sessionCode !== currentSessionCode) return;
      applySharedSettings(data.settings);
      if (messageEl) messageEl.textContent = `${savedText} Applies to every kiosk in this session.`;
    } catch (err) {
      if (messageEl) messageEl.textContent = `${savedText} Saved on this kiosk only (${err.message || 'could not reach the server'}).`;
    }
  }

  function connectSettingsSocket() {
    clearTimeout(settingsSocketTimer);
    settingsSocketTimer = null;
    if (!currentSessionCode || settingsSocket || typeof WebSocket === 'undefined') return;
    const sessionCode = currentSessionCode;
    const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws;
    try {
      ws = new WebSocket(`${scheme}//${window.location.host}/ws`);
    } catch {
      scheduleSettingsSocket();
      return;
    }
    settingsSocket = ws;
    // The session code goes in the body, never the URL.
    ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'subscribe', sessionCode })));
    ws.addEventListener('message', (event) => {
      if (settingsSocket !== ws || sessionCode !== currentSessionCode) return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.type === 'subscribed') {
        settingsSocketRetries = 0;
        // Catch up on changes made while the socket was down.
        refreshSharedSettings();
      } else if (message.type === 'settings') {
        settingsFetchToken += 1;
        applySharedSettings(message.settings);
      }
    });
    ws.addEventListener('close', () => {
      if (settingsSocket !== ws) return;
      settingsSocket = null;
      scheduleSettingsSocket();
    });
    // 'close' always follows 'error', so reconnection is handled there.
    ws.addEventListener('error', () => ws.close());
  }

  function scheduleSettingsSocket() {
    if (!currentSessionCode || settingsSocketTimer) return;
    const delay = Math.min(30000, 1000 * 2 ** settingsSocketRetries) + Math.random() * 500;
    settingsSocketRetries += 1;
    settingsSocketTimer = setTimeout(connectSettingsSocket, delay);
  }

  function closeSettingsSocket() {
    clearTimeout(settingsSocketTimer);
    settingsSocketTimer = null;
    settingsSocketRetries = 0;
    const ws = settingsSocket;
    settingsSocket = null;
    if (ws) ws.close();
  }

  function showSessionLogin(message) {
    stopAttractLoop();
    closeSettingsSocket();
    cameraWanted = false;
    adminPreviewWanted = false;
    stopCamera();
    currentSessionCode = null;
    document.getElementById('app').removeAttribute('data-session-code');
    sessionCodeError.textContent = message || '';
    sessionCodeError.hidden = !message;
    btnSessionCodeSubmit.disabled = false;
    showScreen('sessionCode');
  }

  const RESTORE_RETRY_MS = 5000;

  // The operator unlocks the kiosk once; after that every reload (or crash
  // recovery) goes straight back to the attract screen.
  async function restoreSession() {
    const stored = readSetting(STORAGE_KEYS.sessionCode);
    if (!stored) {
      showSessionLogin();
      return;
    }
    // Keep the login screen out of sight while re-validating so attendees
    // never glimpse it on a reload.
    Object.values(screens).forEach((el) => el.classList.remove('active'));
    try {
      const { ok, status, data } = await validateSessionCode(stored);
      if (ok) {
        await activateSession(stored, data.assetIndex);
        return;
      }
      if (status === 401) {
        writeSetting(STORAGE_KEYS.sessionCode, null);
        showSessionLogin('The saved session code is no longer valid. Please enter a new one.');
        return;
      }
      throw new Error(`validate-session ${status}`);
    } catch (err) {
      // Server not reachable yet (e.g. container still starting): keep the
      // saved code and try again rather than dropping to the login screen.
      showSessionLogin('Cannot reach the server. Retrying\u2026');
      setTimeout(() => {
        if (!currentSessionCode) restoreSession();
      }, RESTORE_RETRY_MS);
    }
  }

  // ---------------------------------------------------------------------------
  // Attract screen: the idle home screen, looping sample before/after pairs
  // from config/kiosk.json and then this session's recent (non-hidden) saves.
  // ---------------------------------------------------------------------------
  const ATTRACT_SLIDE_MS = 3500;
  const ATTRACT_MAX_RECENT = 12;
  const ATTRACT_REFRESH_MS = 30 * 1000;
  let attractTimer = null;
  let attractRun = 0;
  let attractFront = 0;

  async function buildAttractSlides() {
    const slides = [];
    for (const sample of kioskConfig.samples) {
      if (sample.before) slides.push({ src: sample.before, caption: 'Before' });
      slides.push({ src: sample.after, caption: sample.before ? 'After \u2728' : 'Made with CREATE ME' });
    }
    if (kioskConfig.attractShowsRecentPhotos && currentSessionCode) {
      try {
        const res = await fetch('/api/photos', { headers: { 'X-Session-Code': currentSessionCode } });
        if (res.ok) {
          const data = await res.json();
          (data.photos || [])
            .filter((p) => !p.hidden)
            .slice(0, ATTRACT_MAX_RECENT)
            .forEach((p) => slides.push({ src: `/${p.id}/image`, caption: 'Made here today' }));
        }
      } catch {
        // Recent photos are optional; samples (if any) still play.
      }
    }
    return slides;
  }

  function showAttractSlide(slide) {
    const next = attractSlides[1 - attractFront];
    const current = attractSlides[attractFront];
    next.onload = () => {
      next.classList.add('is-visible');
      current.classList.remove('is-visible');
      attractFront = 1 - attractFront;
      attractStage.classList.add('has-slide');
      attractCaption.textContent = slide.caption;
      attractCaption.hidden = !slide.caption;
    };
    next.onerror = null;
    next.src = slide.src;
  }

  async function startAttractLoop() {
    stopAttractLoop();
    const run = attractRun;
    attractStage.classList.remove('has-slide');
    attractSlides.forEach((img) => {
      img.classList.remove('is-visible');
      img.removeAttribute('src');
    });
    attractCaption.hidden = true;

    let slides = await buildAttractSlides();
    if (run !== attractRun || !slides.length) return;

    let i = 0;
    let lastRefresh = Date.now();
    const tick = async () => {
      if (run !== attractRun) return;
      // Refresh after each full cycle (at most every 30s) so newly saved photos join the loop.
      if (i >= slides.length && Date.now() - lastRefresh > ATTRACT_REFRESH_MS) {
        lastRefresh = Date.now();
        const fresh = await buildAttractSlides();
        if (run !== attractRun) return;
        if (fresh.length) slides = fresh;
        i = 0;
      }
      showAttractSlide(slides[i % slides.length]);
      i += 1;
      if (slides.length > 1 || kioskConfig.attractShowsRecentPhotos) {
        attractTimer = setTimeout(tick, ATTRACT_SLIDE_MS);
      }
    };
    tick();
  }

  function stopAttractLoop() {
    attractRun += 1;
    clearTimeout(attractTimer);
    attractTimer = null;
  }

  function enterAttract() {
    // Back to the slideshow means the next person: never reuse a dance video.
    keptDance = null;
    startOverModal.hidden = true;
    cameraWanted = false;
    cancelCountdown();
    if (!adminPreviewWanted) stopCamera();
    hideStillThere();
    showScreen('attract');
    startAttractLoop();
  }

  async function readCredits() {
    const res = await fetch('/api/credits', { headers: { 'X-Session-Code': currentSessionCode || '' }, cache: 'no-store' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not check remaining generations.');
    return data.remaining;
  }

  async function requireCredits() {
    const remaining = await readCredits();
    if (remaining === 0) throw new Error('No generations remaining. Please ask the operator.');
    return remaining;
  }

  async function leaveAttract() {
    if (!screens.attract.classList.contains('active') || !pinModal.hidden || !adminModal.hidden) return;
    try {
      await requireCredits();
      if (!screens.attract.classList.contains('active') || !pinModal.hidden || !adminModal.hidden) return;
      attractCreditError.hidden = true;
    } catch (err) {
      attractCreditError.textContent = err.message || 'Could not check remaining generations.';
      attractCreditError.hidden = false;
      return;
    }
    // First attendee tap: the gesture browsers require for audio and fullscreen.
    unlockAudio();
    if (window.kioskShell) window.kioskShell.enterFullscreen();
    enterCamera();
  }

  function enterCamera() {
    stopAttractLoop();
    showScreen('camera');
    cameraWanted = true;
    if (!mediaStream) startCamera();
    resetIdleTimer();
    // Pick up operator changes even if a push was missed.
    refreshSharedSettings();
  }

  screens.attract.addEventListener('click', leaveAttract);

  // ---------------------------------------------------------------------------
  // Idle handling: "Still there?" warning, then back to the attract screen.
  // ---------------------------------------------------------------------------
  function isAttendeeScreen() {
    return Boolean(currentSessionCode) &&
      !screens.attract.classList.contains('active') &&
      !screens.sessionCode.classList.contains('active');
  }

  function resetIdleTimer() {
    clearTimeout(idleTimer);
    clearTimeout(idleWarningTimer);
    hideStillThere();
    if (!currentSessionCode) return;
    idleWarningTimer = setTimeout(showStillThere, IDLE_TIMEOUT_MS - IDLE_WARNING_MS);
    idleTimer = setTimeout(onIdleTimeout, IDLE_TIMEOUT_MS);
  }

  function onIdleTimeout() {
    hideStillThere();
    if (!isAttendeeScreen()) return;
    // Never pull the screen out from under an attendee waiting on a generation.
    if (generationInFlight) {
      resetIdleTimer();
      return;
    }
    startOver();
  }

  function showStillThere() {
    // The save dialog runs its own (shorter) reset countdown.
    if (!isAttendeeScreen() || generationInFlight || !saveModal.hidden) return;
    let remaining = Math.round(IDLE_WARNING_MS / 1000);
    stillThereSeconds.textContent = String(remaining);
    const more = describeUnseen();
    stillThereMore.textContent = more ? `\u{1F440} Wait! You also have ${more} to see.` : '';
    stillThereMore.hidden = !more;
    btnStillSeeMore.hidden = !more;
    stillThereModal.hidden = false;
    idleWarningInterval = setInterval(() => {
      remaining -= 1;
      if (remaining >= 0) stillThereSeconds.textContent = String(remaining);
    }, 1000);
  }

  function hideStillThere() {
    clearInterval(idleWarningInterval);
    idleWarningInterval = null;
    stillThereModal.hidden = true;
  }

  ['click', 'keydown', 'touchstart', 'pointerdown'].forEach((evt) =>
    document.addEventListener(evt, resetIdleTimer, { passive: true })
  );

  // ---------------------------------------------------------------------------
  // Sound: synthesised with WebAudio (no audio assets to ship or license).
  // ---------------------------------------------------------------------------
  let audioCtx = null;
  let muted = readSetting(STORAGE_KEYS.muted) === '1';

  function unlockAudio() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) {
      try {
        audioCtx = new Ctx();
      } catch {
        return;
      }
    }
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  }

  function playBeep(frequency = 880, durationMs = 90) {
    if (muted || !audioCtx) return;
    const t = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.2, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + durationMs / 1000);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(t);
    osc.stop(t + durationMs / 1000 + 0.02);
  }

  // Two short filtered noise bursts read as a mechanical shutter "ka-chick".
  function playShutter() {
    if (muted || !audioCtx) return;
    const rate = audioCtx.sampleRate;
    const length = Math.floor(rate * 0.09);
    const buffer = audioCtx.createBuffer(1, length, rate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) {
      data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, 4);
    }
    [0, 0.08].forEach((offset, n) => {
      const src = audioCtx.createBufferSource();
      src.buffer = buffer;
      const filter = audioCtx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = n === 0 ? 3200 : 1800;
      filter.Q.value = 0.9;
      const gain = audioCtx.createGain();
      gain.gain.value = n === 0 ? 0.9 : 0.6;
      src.connect(filter).connect(gain).connect(audioCtx.destination);
      src.start(audioCtx.currentTime + offset);
    });
  }

  // Ask for the highest practical resolution: the square centre crop in
  // takePhoto() throws away everything outside min(w,h), so a 1280x960
  // request left only a 960px face crop to send to the model. The less
  // facial detail the model receives, the more it invents when re-rendering —
  // resolution here directly affects how recognisable the result is.
  // "ideal" (not "min") so any webcam still works.
  const CAMERA_RESOLUTION = { width: { ideal: 1920 }, height: { ideal: 1440 } };

  // Devices only expose labels/facingMode after permission has been granted,
  // so this runs as a post-check: if we still ended up on a rear camera, pick
  // a front-facing device explicitly by id and swap the stream.
  async function preferFrontCameraDevice(token) {
    const track = mediaStream && mediaStream.getVideoTracks()[0];
    if (!track || !navigator.mediaDevices.enumerateDevices) return;

    const settings = typeof track.getSettings === 'function' ? track.getSettings() : {};
    if (settings.facingMode === 'user') return;

    const devices = await navigator.mediaDevices.enumerateDevices();
    const cameras = devices.filter((d) => d.kind === 'videoinput');
    if (cameras.length < 2) return;

    const front = cameras.find((d) => /front|face|user|facetime/i.test(d.label || ''));
    if (!front || front.deviceId === settings.deviceId) return;

    const stream = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: { exact: front.deviceId }, ...CAMERA_RESOLUTION },
      audio: false,
    });
    if (!cameraNeeded() || token !== cameraStartToken) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    stopCamera();
    mediaStream = stream;
    setVideoStream(stream);
  }

  async function listVideoDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
    return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  }

  // Resolve the operator's chosen camera to a current device id. Safari can
  // rotate ids, so a label match updates the saved setting.
  async function chosenCameraId() {
    if (!cameraChoice) return null;
    try {
      const match = cameraSelect.resolveSelection(cameraChoice, cameraSelect.listCameras(await listVideoDevices()));
      if (match) {
        if (match.deviceId !== cameraChoice.deviceId) saveCameraChoice(match);
        return match.deviceId;
      }
    } catch {
      // Fall through to the saved id.
    }
    return cameraChoice.deviceId;
  }

  function saveCameraChoice(choice) {
    // Placeholder names ("Camera 2", shown before Safari reveals labels) must
    // not be saved: matching on them later could pick a different camera.
    cameraChoice = choice ? { deviceId: choice.deviceId, label: choice.named === false ? '' : choice.label } : null;
    writeSetting(STORAGE_KEYS.camera, cameraChoice ? JSON.stringify(cameraChoice) : null);
  }

  function applyCameraMirror() {
    video.classList.toggle('is-mirrored', cameraMirrored);
    danceVideo.classList.toggle('is-mirrored', cameraMirrored);
    adminPreviewVideo.classList.toggle('is-mirrored', cameraMirrored);
  }

  async function startCamera(retried = false) {
    const token = ++cameraStartToken;
    cameraError.hidden = true;
    let lastError = null;

    const deviceId = await chosenCameraId();
    if (token !== cameraStartToken) return;
    const chosen = deviceId ? cameraSelect.constraintCandidates(deviceId, CAMERA_RESOLUTION) : [];
    // A chosen camera that is unplugged must not leave the kiosk without a picture.
    const candidates = [...chosen, ...cameraSelect.constraintCandidates(null, CAMERA_RESOLUTION)];

    for (const [index, constraints] of candidates.entries()) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia(constraints);
        if (!cameraNeeded() || token !== cameraStartToken) {
          // The kiosk went idle (or another start superseded this one).
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        stopCamera();
        mediaStream = stream;
        setVideoStream(mediaStream);
        cameraFellBack = Boolean(deviceId) && index >= chosen.length;
        const track = stream.getVideoTracks()[0];
        // Unplugging a capture card ends its track: fall back to another camera.
        if (track) track.addEventListener('ended', () => { if (mediaStream === stream) restartCamera(); });
        if (cameraFellBack && !retried) {
          // Safari hides device ids/labels until a stream is open, so a rotated
          // id could not be matched by label before. Now it can: retry once.
          let freshId = null;
          try {
            freshId = await chosenCameraId();
          } catch {
            // Keep the fallback stream.
          }
          if (freshId && freshId !== deviceId && cameraNeeded() && token === cameraStartToken && mediaStream === stream) {
            stopCamera();
            startCamera(true);
            return;
          }
        }
        if (index >= chosen.length) {
          try {
            await preferFrontCameraDevice(token);
          } catch (err) {
            // Keep the working stream rather than failing over a refinement.
          }
        }
        return;
      } catch (err) {
        lastError = err;
        // A denied permission will not be fixed by relaxing the constraints.
        if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) break;
      }
    }

    if (token !== cameraStartToken) return;
    cameraError.textContent =
      lastError && (lastError.name === 'NotAllowedError' || lastError.name === 'SecurityError')
        ? 'Camera access was blocked. Please allow camera permissions and reload the page.'
        : 'Could not access the camera. Please check permissions and reload the page.';
    cameraError.hidden = false;
  }

  function restartCamera() {
    if (!mediaStream || !cameraNeeded()) return;
    // iOS runs one capture session at a time: release the old camera first.
    stopCamera();
    startCamera();
  }

  function stopCamera() {
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => t.stop());
      mediaStream = null;
    }
    setVideoStream(null);
  }

  // The kiosk view and the operator framing preview show the same stream.
  function setVideoStream(stream) {
    video.srcObject = stream;
    danceVideo.srcObject = stream;
    adminPreviewVideo.srcObject = stream;
    adminPreviewVideo.hidden = !stream;
    // Name the camera actually streaming: a chosen camera that failed to open
    // falls back to another one, and the operator must be able to see that.
    const track = stream && stream.getVideoTracks()[0];
    adminPreviewLive.textContent = track && track.label ? `Live camera: ${track.label}` : '';
    adminPreviewSource.textContent = stream
      ? 'Live view from the selected camera. No photo is taken.'
      : 'Uses the configured sample, or a pattern if no camera is available. No generations are used.';
    if (stream && !adminModal.hidden) adminPreviewVideo.play().catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Capture: countdown (operator setting), flash and shutter, then the frame grab.
  // ---------------------------------------------------------------------------
  // Long enough for the flash to register before the screen changes.
  const FLASH_TO_PROMPT_MS = 350;
  let countdownTimer = null;

  async function startCountdown() {
    if (countdownTimer || !screens.camera.classList.contains('active')) return;
    try {
      btnTakePhoto.disabled = true;
      await requireCredits();
      if (!screens.camera.classList.contains('active')) return;
      cameraError.hidden = true;
    } catch (err) {
      cameraError.textContent = err.message || 'Could not check remaining generations.';
      cameraError.hidden = false;
      btnTakePhoto.disabled = false;
      return;
    }
    unlockAudio();
    btnTakePhoto.disabled = true;
    countdownOverlay.hidden = false;
    let n = photoCountdownSeconds;
    const step = () => {
      if (n === 0) {
        countdownOverlay.hidden = true;
        captureFrame();
        cameraFlash.classList.remove('is-flashing');
        void cameraFlash.offsetWidth; // restart the CSS animation
        cameraFlash.classList.add('is-flashing');
        playShutter();
        countdownTimer = setTimeout(() => {
          countdownTimer = null;
          btnTakePhoto.disabled = false;
          showPromptForCapture();
          flushDeferredCameraRestart();
        }, FLASH_TO_PROMPT_MS);
        return;
      }
      countdownNumber.textContent = String(n);
      countdownNumber.classList.remove('is-ticking');
      void countdownNumber.offsetWidth;
      countdownNumber.classList.add('is-ticking');
      playBeep(n === 1 ? 1175 : 880);
      n -= 1;
      countdownTimer = setTimeout(step, 1000);
    };
    step();
  }

  function cancelCountdown() {
    clearTimeout(countdownTimer);
    countdownTimer = null;
    countdownOverlay.hidden = true;
    btnTakePhoto.disabled = false;
    flushDeferredCameraRestart();
  }

  function captureFrame() {
    const canvas = document.createElement('canvas');
    const videoWidth = video.videoWidth || 1920;
    const videoHeight = video.videoHeight || 1440;
    const cropSize = Math.min(videoWidth, videoHeight);
    const cropX = Math.round((videoWidth - cropSize) / 2);
    const cropY = Math.round((videoHeight - cropSize) / 2);
    canvas.width = cropSize;
    canvas.height = cropSize;
    const ctx = canvas.getContext('2d');
    // The live preview is mirrored by default (see `video.is-mirrored` in
    // style.css) because a selfie view that moves the opposite way to the
    // subject is disorienting. Bake that mirror into the capture so the
    // mirrored image is the single source of truth from here on: what the
    // attendee framed is exactly what Gemini receives, what gets composed with
    // the frame, what is saved, and what the operator portal shows. Flipping
    // anywhere later would mirror any text Gemini renders into the image.
    if (cameraMirrored) {
      ctx.translate(cropSize, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(video, cropX, cropY, cropSize, cropSize, 0, 0, cropSize, cropSize);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    capturedImageDataUrl = canvas.toDataURL('image/jpeg', 0.92);
    capturedPhoto.src = capturedImageDataUrl;
    startFaceReference(canvas, capturedImageDataUrl);
  }

  // Asks the server where the face is (while the attendee picks a style) and
  // crops a close-up from the capture canvas, sent with the generate request
  // as an identity reference. Best-effort: any failure just means no close-up.
  function startFaceReference(canvas, dataUrl) {
    faceReferenceToken += 1;
    faceReferencePromise = null;
    if (identityLevel === 'off' || !currentSessionCode) return;
    const token = faceReferenceToken;
    const { mimeType, base64 } = dataUrlToParts(dataUrl);
    faceReferencePromise = fetch('/api/face-box', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Code': currentSessionCode },
      body: JSON.stringify({ imageBase64: base64, mimeType, sessionCode: currentSessionCode }),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (token !== faceReferenceToken || !data) return null;
        const rect = faceCrop.cropRect(data.box, canvas.width, canvas.height);
        if (!rect) return null;
        const crop = document.createElement('canvas');
        crop.width = rect.outputSize;
        crop.height = rect.outputSize;
        crop.getContext('2d').drawImage(canvas, rect.x, rect.y, rect.size, rect.size, 0, 0, rect.outputSize, rect.outputSize);
        const parts = dataUrlToParts(crop.toDataURL('image/jpeg', 0.92));
        return { base64: parts.base64, mimeType: parts.mimeType };
      })
      .catch(() => null);
  }

  // Waits a little for the face close-up if it is still being prepared.
  const FACE_REFERENCE_WAIT_MS = 1500;
  function awaitFaceReference() {
    if (!faceReferencePromise) return Promise.resolve(null);
    const token = faceReferenceToken;
    return Promise.race([
      faceReferencePromise,
      new Promise((resolve) => setTimeout(() => resolve(null), FACE_REFERENCE_WAIT_MS)),
    ]).then((ref) => (token === faceReferenceToken ? ref : null));
  }

  // ---------------------------------------------------------------------------
  // Dance GIF: while the AI generates, a countdown (operator setting) and a
  // 5-second dance video in the photo frame, turned into an Instagram-style
  // boomerang GIF that is offered next to the AI photos (and saved/shown like
  // any other photo). The screen says loudly that this is a video, not
  // another photo.
  // ---------------------------------------------------------------------------
  const DANCE_SECONDS = 5;
  const DANCE_FPS = 10;
  const DANCE_SIZE = 480;
  // Boomerang speed: 4cs per frame plays the 10fps clip 2.5x faster, so the
  // 5s dance becomes ~2s forward + ~2s backward, looping.
  const DANCE_DELAY_CS = 4;
  // Comfortably under the server's 10MB image limit.
  const DANCE_MAX_BYTES = 9 * 1024 * 1024;
  // How long "DONE! You can stop dancing" stays before the camera is released.
  const DANCE_DONE_MS = 1200;
  // Photos ready but the dance question still unanswered: keep asking this
  // long (with a countdown) before showing the photos without a GIF.
  const DANCE_ASK_GRACE_S = 5;
  let dance = null;

  function danceIsFilming() {
    // 'asking' too: the live preview is on screen and Yes starts filming.
    return Boolean(dance && (dance.phase === 'asking' || dance.phase === 'countdown' || dance.phase === 'recording'));
  }

  function stopDance() {
    const state = dance;
    dance = null;
    danceBox.hidden = true;
    danceAsk.hidden = true;
    danceRec.hidden = true;
    danceProgress.hidden = true;
    danceCountdownBox.hidden = true;
    danceTimer.hidden = true;
    danceDone.hidden = true;
    danceCount.textContent = '';
    danceStage.classList.remove('is-recording', 'is-countdown', 'is-last-second');
    screens.loading.classList.remove('is-dancing');
    if (!state) return;
    state.cancelled = true;
    if (state.resolveChoice) state.resolveChoice(false);
    state.resolveCancellation(null);
    state.timers.forEach((resolve, timer) => {
      clearTimeout(timer);
      resolve();
    });
    state.timers.clear();
    state.resolveFilmed();
    flushDeferredCameraRestart();
  }

  // Offers the dance on the loading screen: the attendee taps Yes (countdown,
  // then filming) or No (loading screen with their photo transforming). Returns { filmed, gif } —
  // filmed resolves when the camera is free again, gif with a data: URL (or
  // null) — or null when the dance is off or there is no live camera picture.
  // Still unanswered when the photos are ready: see lastCallForDance.
  function startDance() {
    stopDance();
    if (!danceGifEnabled || !window.gifEncoder || !mediaStream) return null;
    const state = { phase: 'asking', cancelled: false, timers: new Map() };
    state.filmed = new Promise((resolve) => { state.resolveFilmed = resolve; });
    state.choice = new Promise((resolve) => { state.resolveChoice = resolve; });
    state.cancellation = new Promise((resolve) => { state.resolveCancellation = resolve; });
    dance = state;
    const wait = (ms) => new Promise((resolve) => {
      if (state.cancelled) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        state.timers.delete(timer);
        resolve();
      }, ms);
      state.timers.set(timer, resolve);
    });

    danceBox.hidden = false;
    screens.loading.classList.add('is-dancing');
    danceRec.hidden = true;
    danceProgress.hidden = true;
    danceProgressBar.style.width = '0%';
    danceAsk.hidden = false;
    danceStatus.textContent = 'Your AI photo is being made. Tap Yes to dance while you wait!';
    danceVideo.play().catch(() => {});

    const film = async () => {
      const yes = await state.choice;
      if (state.cancelled) return null;
      if (!yes) {
        // Back to the loading screen (photo transforming).
        if (dance === state) stopDance();
        return null;
      }
      state.phase = 'countdown';
      danceAsk.hidden = true;
      danceStage.classList.add('is-countdown');
      danceStatus.textContent = 'Get ready to dance! 🕺💃';
      const assets = await Promise.race([
        Promise.all([photoFrameImagePromise, watermarkImagePromise]),
        state.cancellation,
      ]);
      if (state.cancelled) return null;
      const [frameImage, watermark] = assets;
      danceCountdownBox.hidden = false;
      for (let n = danceCountdownSeconds; n > 0; n -= 1) {
        if (state.cancelled) return null;
        danceCount.textContent = String(n);
        danceCount.classList.remove('is-ticking');
        void danceCount.offsetWidth; // restart the CSS animation
        danceCount.classList.add('is-ticking');
        playBeep(n === 1 ? 1175 : 880);
        await wait(1000);
      }
      if (state.cancelled) return null;
      state.phase = 'recording';
      danceCount.textContent = '';
      danceCountdownBox.hidden = true;
      danceStage.classList.remove('is-countdown');
      danceStage.classList.add('is-recording');
      danceRec.hidden = false;
      danceProgress.hidden = false;
      danceTimerNumber.textContent = String(DANCE_SECONDS);
      danceTimer.hidden = false;
      danceStatus.textContent = `DANCE! Recording for ${DANCE_SECONDS} seconds 💃🕺`;
      playBeep(1568, 160);

      const canvas = document.createElement('canvas');
      canvas.width = DANCE_SIZE;
      canvas.height = DANCE_SIZE;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const placement = getPhotoPlacement();
      const frames = [];
      const total = DANCE_SECONDS * DANCE_FPS;
      const start = performance.now();
      for (let i = 0; i < total; i += 1) {
        await wait(Math.max(0, start + (i * 1000) / DANCE_FPS - performance.now()));
        if (state.cancelled) return null;
        if (drawDanceFrame(ctx, placement, frameImage, watermark)) {
          frames.push(ctx.getImageData(0, 0, DANCE_SIZE, DANCE_SIZE).data);
        }
        const left = Math.ceil((total - i - 1) / DANCE_FPS);
        danceProgressBar.style.width = `${Math.round(((i + 1) / total) * 100)}%`;
        if (left > 0 && danceTimerNumber.textContent !== String(left)) {
          danceTimerNumber.textContent = String(left);
          danceStage.classList.toggle('is-last-second', left === 1);
        }
        danceStatus.textContent = left > 0 ? `Keep dancing! ${left} second${left === 1 ? '' : 's'} left` : 'Done!';
      }

      state.phase = 'encoding';
      danceRec.hidden = true;
      danceProgress.hidden = true;
      danceTimer.hidden = true;
      danceStage.classList.remove('is-recording', 'is-last-second');
      danceDone.hidden = false;
      danceStatus.textContent = 'Done! Nice moves — making your boomerang GIF…';
      playBeep(1175, 120);
      await wait(180);
      playBeep(1568, 220);
      await wait(DANCE_DONE_MS);
      if (state.cancelled) return null;
      state.resolveFilmed();
      flushDeferredCameraRestart();
      if (frames.length < 2) return null;

      const shouldContinue = () => !state.cancelled;
      let bytes = await Promise.race([
        window.gifEncoder.encodeAsync({
          width: DANCE_SIZE,
          height: DANCE_SIZE,
          frames,
          order: window.gifEncoder.boomerangOrder(frames.length),
          delayCs: DANCE_DELAY_CS,
        }, { shouldContinue }),
        state.cancellation,
      ]);
      if (state.cancelled) return null;
      if (bytes && bytes.length > DANCE_MAX_BYTES) {
        // A very busy scene: keep every other frame (same speed, choppier).
        const half = frames.filter((_, i) => i % 2 === 0);
        bytes = await Promise.race([
          window.gifEncoder.encodeAsync({
            width: DANCE_SIZE,
            height: DANCE_SIZE,
            frames: half,
            order: window.gifEncoder.boomerangOrder(half.length),
            delayCs: DANCE_DELAY_CS * 2,
          }, { shouldContinue }),
          state.cancellation,
        ]);
      }
      if (!bytes || state.cancelled || bytes.length > DANCE_MAX_BYTES) return null;
      state.phase = 'ready';
      danceStatus.textContent = 'Your boomerang GIF is ready! Your AI photo is almost done…';
      return `data:image/gif;base64,${bytesToBase64(bytes)}`;
    };

    state.gif = film().catch((err) => {
      if (!state.cancelled) console.warn('Dance GIF failed.', err);
      return null;
    }).finally(() => {
      state.resolveFilmed();
      if (!state.cancelled) state.phase = 'done';
    });
    return state;
  }

  function answerDance(yes) {
    if (dance && dance.phase === 'asking') dance.resolveChoice(yes);
  }

  // The photos are ready but nobody answered yet: a short last call. Resolves
  // true if they tapped Yes (the photos then wait for the video), false on No,
  // time-out or cancel.
  function lastCallForDance(state) {
    let left = DANCE_ASK_GRACE_S;
    const render = () => {
      danceStatus.textContent = `✅ Your photo is ready! Showing it in ${left}… (tap Yes to dance first)`;
    };
    render();
    const timeout = new Promise((resolve) => {
      const tick = () => {
        const timer = setTimeout(() => {
          state.timers.delete(timer);
          // Answered (or cancelled): stop counting so it can't overwrite the dance status.
          if (state.phase !== 'asking' || state.cancelled) return;
          left -= 1;
          if (left <= 0) {
            resolve(false);
            return;
          }
          render();
          tick();
        }, 1000);
        state.timers.add(timer);
      };
      tick();
    });
    return Promise.race([state.choice, timeout]);
  }

  // Draws one GIF frame exactly like the saved photos: the (mirrored) square
  // camera crop placed in the frame opening, then the frame and watermark.
  function drawDanceFrame(ctx, placement, frameImage, watermark) {
    const videoWidth = danceVideo.videoWidth;
    const videoHeight = danceVideo.videoHeight;
    if (!videoWidth || !videoHeight) return false;
    const crop = Math.min(videoWidth, videoHeight);
    const cropX = (videoWidth - crop) / 2;
    const cropY = (videoHeight - crop) / 2;
    const size = DANCE_SIZE * placement.scale;
    const x = DANCE_SIZE * placement.left;
    const y = DANCE_SIZE * placement.top;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, DANCE_SIZE, DANCE_SIZE);
    if (cameraMirrored) {
      ctx.translate(x + size, y);
      ctx.scale(-1, 1);
      ctx.drawImage(danceVideo, cropX, cropY, crop, crop, 0, 0, size, size);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
    } else {
      ctx.drawImage(danceVideo, cropX, cropY, crop, crop, x, y, size, size);
    }
    if (frameImage) ctx.drawImage(frameImage, 0, 0, DANCE_SIZE, DANCE_SIZE);
    if (watermark) {
      const canvas = ctx.canvas;
      const wmW = Math.round(getWatermarkScale(canvas));
      const wmH = Math.round(wmW * (watermark.naturalHeight / watermark.naturalWidth));
      const pad = Math.round(getWatermarkPadding(canvas));
      ctx.drawImage(watermark, DANCE_SIZE - wmW - pad, DANCE_SIZE - wmH - pad, wmW, wmH);
    }
    return true;
  }

  function bytesToBase64(bytes) {
    let binary = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return window.btoa(binary);
  }

  function showPromptForCapture() {
    promptInput.value = '';
    selectPreset(null);
    promptError.hidden = true;
    showScreen('prompt');
  }

  function dataUrlToParts(dataUrl) {
    const [header, base64] = dataUrl.split(',');
    const mimeMatch = header.match(/data:(.*);base64/);
    return { mimeType: mimeMatch ? mimeMatch[1] : 'image/jpeg', base64 };
  }

  function makeClientRequestId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function setGenerateBusy(isBusy) {
    generationInFlight = isBusy;
    btnGenerate.disabled = isBusy;
    btnRetake.disabled = isBusy;
    btnGenerate.setAttribute('aria-busy', isBusy ? 'true' : 'false');
  }

  async function generate() {
    if (generationInFlight) return;

    if (!currentSessionCode) {
      promptError.textContent = 'Session code is required. Please go back and enter it.';
      promptError.hidden = false;
      return;
    }

    const prompt = promptInput.value.trim();
    const preset = selectedPreset();

    // Keep the original photo without calling AI, but still consume one generation.
    if (!prompt && !preset) {
      setGenerateBusy(true);
      promptError.hidden = true;
      const token = generationToken;
      try {
        const res = await fetch('/api/credits/reserve', {
          method: 'POST',
          headers: {
            'X-Client-Request-Id': makeClientRequestId(),
            'X-Session-Code': currentSessionCode,
          },
        });
        const data = await res.json().catch(() => ({}));
        if (token !== generationToken) return;
        if (!res.ok || typeof data.saveReceipt !== 'string' || !data.saveReceipt) {
          throw new Error(data.error || 'Could not reserve a generation. Please ask the operator.');
        }
        saveReceipt = data.saveReceipt;
        showResult([capturedImageDataUrl], { compare: false });
      } catch (err) {
        if (token !== generationToken) return;
        promptError.textContent = err.message || 'Could not reserve a generation. Please ask the operator.';
        promptError.hidden = false;
      } finally {
        if (token === generationToken) setGenerateBusy(false);
      }
      return;
    }

    const clientError = prompt ? clientValidatePrompt(prompt) : null;
    if (clientError) {
      promptError.textContent = clientError;
      promptError.hidden = false;
      return;
    }

    setGenerateBusy(true);
    promptError.hidden = true;
    // A dance filmed for this same photo before a failed generation is kept
    // and offered with the new results instead of asking to dance again.
    const keptGif = keptDanceGif();
    startMagic(preset, keptGif);
    showScreen('loading');
    const danceRun = keptGif ? null : startDance();

    const { mimeType, base64 } = dataUrlToParts(capturedImageDataUrl);
    const clientRequestId = makeClientRequestId();
    const token = generationToken;

    try {
      const faceReference = identityLevel === 'off' ? null : await awaitFaceReference();
      if (token !== generationToken) return;
      const res = await fetch('/api/generate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Client-Request-Id': clientRequestId,
          'X-Session-Code': currentSessionCode || '',
        },
        body: JSON.stringify({
          imageBase64: base64,
          mimeType,
          prompt,
          presetId: preset ? preset.id : undefined,
          sessionCode: currentSessionCode,
          identityCheck: identityLevel,
          imageSize,
          faceImageBase64: faceReference ? faceReference.base64 : undefined,
          faceMimeType: faceReference ? faceReference.mimeType : undefined,
          danceGif: Boolean(danceRun || keptGif),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (token !== generationToken) return;

      if (!res.ok) {
        throw new Error(data.error || 'Image generation failed.');
      }

      const ready = readyVariants(data);
      if (!ready.length) throw new Error('The AI did not return an image. Please try again.');

      if (danceRun && dance === danceRun && danceRun.phase === 'asking') {
        const yes = await lastCallForDance(danceRun);
        if (token !== generationToken) return;
        // No answer in time: just show the photos.
        if (!yes && dance === danceRun) stopDance();
      }
      // Never cut a dance short: the photo waits until filming is over.
      if (danceRun) await danceRun.filmed;
      if (token !== generationToken) return;

      saveReceipt = data.saveReceipt;
      showResult(ready.map((v) => v.url), {
        compare: true,
        ids: ready.map((v) => v.index),
        identity: ready.map((v) => v.identity),
        pending: countPending(data),
        gif: keptGif ? Promise.resolve(keptGif) : danceRun && dance === danceRun ? danceRun.gif : null,
      });
      keptDance = null;
      if (!data.done && data.jobToken) followVariantJob(data.jobToken, data.version, variantFollowToken);
    } catch (err) {
      if (token !== generationToken) return;
      // Never throw away a dance that was filmed (or is being filmed): let it
      // finish and keep the GIF for the retry with the same photo.
      let gif = keptGif;
      if (danceRun && dance === danceRun && danceRun.phase !== 'asking') {
        gif = await danceRun.gif;
        if (token !== generationToken) return;
      }
      stopDance();
      keptDance = gif ? { photo: capturedImageDataUrl, gif } : null;
      errorDanceKept.hidden = !gif;
      fatalErrorText.textContent = err.message || 'Something went wrong. Please try again.';
      showScreen('error');
    } finally {
      if (token === generationToken) setGenerateBusy(false);
    }
  }

  // Variants in a server snapshot that carry image data.
  function readyVariants(data) {
    return (Array.isArray(data.variants) ? data.variants : [])
      .filter((v) => v && v.status === 'ready' && v.imageBase64 && v.mimeType)
      .map((v) => ({ index: v.index, identity: v.identity, url: `data:${v.mimeType};base64,${v.imageBase64}` }));
  }

  function countPending(data) {
    return (Array.isArray(data.variants) ? data.variants : []).filter((v) => v && v.status === 'pending').length;
  }

  // Long-polls the server for variants that weren't ready yet and for
  // identity-check verdicts, until everything is in or the result is
  // replaced/abandoned (followToken changes).
  async function followVariantJob(jobToken, version, followToken) {
    let failures = 0;
    while (followToken === variantFollowToken) {
      try {
        const res = await fetch('/api/generate/status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Code': currentSessionCode || '' },
          body: JSON.stringify({ jobToken, version, have: resultVariantIds.filter(Number.isInteger), sessionCode: currentSessionCode }),
        });
        const data = await res.json().catch(() => ({}));
        if (followToken !== variantFollowToken) return;
        if (!res.ok) throw new Error(data.error || 'Status check failed.');
        failures = 0;
        version = data.version;
        applyVariantStatus(data);
        if (data.done) return;
      } catch (err) {
        failures += 1;
        if (failures >= 3) {
          console.warn('Giving up on background results.', err);
          if (followToken !== variantFollowToken) return;
          pendingVariantCount = 0;
          resultVariantIdentity = resultVariantIdentity.map((s) => (s === 'checking' ? 'unknown' : s));
          refreshResultChrome();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
  }

  function applyVariantStatus(data) {
    const variants = Array.isArray(data.variants) ? data.variants : [];
    variants.forEach((v) => {
      const at = resultVariantIds.indexOf(v.index);
      if (at !== -1) resultVariantIdentity[at] = v.identity;
    });
    readyVariants(data)
      .filter((v) => !resultVariantIds.includes(v.index))
      .forEach((v) => {
        // AI photos go before the dance GIF, which always stays last.
        const gifAt = resultVariantIds.indexOf(GIF_ID);
        const at = gifAt === -1 ? resultVariants.length : gifAt;
        resultVariants.splice(at, 0, v.url);
        resultVariantIds.splice(at, 0, v.index);
        resultVariantIdentity.splice(at, 0, v.identity);
        if (at <= selectedVariantIndex) selectedVariantIndex += 1;
      });
    pendingVariantCount = countPending(data);
    refreshResultChrome();
  }

  // ---------------------------------------------------------------------------
  // Result: variant picker plus before/after reveal and compare slider.
  // ---------------------------------------------------------------------------
  const REVEAL_DELAY_MS = 300;
  const REVEAL_DURATION_MS = 1200;
  let compareEnabled = false;
  let revealFrame = null;
  let compareDragging = false;

  const GIF_ID = 'gif';
  const isGifVariant = (i) => resultVariantIds[i] === GIF_ID;

  function showResult(images, { compare, ids = [], identity = [], pending = 0, gif = null }) {
    variantFollowToken += 1;
    resultVariants = images;
    resultVariantIds = images.map((_, i) => (Number.isInteger(ids[i]) ? ids[i] : i));
    resultVariantIdentity = images.map((_, i) => identity[i] || 'off');
    pendingVariantCount = pending;
    gifPending = Boolean(gif);
    stopNudge();
    viewedVariantIds = new Set();
    savedVariantUrls = {};
    savedVariantErrors = {};
    setSaveBusy(false);
    compareEnabled = compare;
    selectedVariantIndex = 0;
    refreshResultChrome();

    showScreen('result');
    selectVariant(0, { animate: true });

    if (gif) {
      const followToken = variantFollowToken;
      gif.then((url) => {
        if (followToken !== variantFollowToken) return;
        gifPending = false;
        if (url) {
          resultVariants.push(url);
          resultVariantIds.push(GIF_ID);
          resultVariantIdentity.push('off');
        }
        refreshResultChrome();
      });
    }
  }

  // Re-renders everything around the photo that depends on how many variants
  // there are and their identity verdicts; never touches the selected photo.
  // ---------------------------------------------------------------------------
  // Nudge: attendees tend to look at the first photo only. A while after other
  // options (second photo, dance GIF) are ready and still unopened, the
  // unseen thumbnails bounce and a "tap to see" banner appears; the
  // "Still there?" warning and the save dialog mention them too.
  // ---------------------------------------------------------------------------
  const NUDGE_AFTER_MS = 10 * 1000;

  function unseenVariants() {
    return resultVariants.map((_, i) => i).filter((i) => !viewedVariantIds.has(resultVariantIds[i]));
  }

  // "1 more photo and your dance GIF", or '' when everything has been seen.
  function describeUnseen() {
    if (!screens.result.classList.contains('active')) return '';
    const unseen = unseenVariants();
    const gif = unseen.some(isGifVariant);
    const photos = unseen.length - (gif ? 1 : 0);
    const parts = [];
    if (photos) parts.push(`${photos} more photo${photos === 1 ? '' : 's'}`);
    if (gif) parts.push('your dance GIF');
    return parts.join(' and ');
  }

  function scheduleNudge() {
    if (nudgeTimer || nudgeActive || !describeUnseen()) return;
    nudgeTimer = setTimeout(() => {
      nudgeTimer = null;
      if (!describeUnseen()) return;
      nudgeActive = true;
      renderNudge();
    }, NUDGE_AFTER_MS);
  }

  function renderNudge() {
    const unseen = describeUnseen();
    if (!unseen) nudgeActive = false;
    const changed = resultMore.hidden === nudgeActive;
    resultMore.hidden = !nudgeActive;
    // The banner takes the hint's place so the Save button stays on screen.
    resultExtrasHint.hidden = nudgeActive;
    if (changed) fitStage();
    if (nudgeActive) resultMore.textContent = `\u{1F440} You also have ${unseen} \u2014 tap to see!`;
    const unseenIds = new Set(unseenVariants().map((i) => resultVariantIds[i]));
    variantPicker.querySelectorAll('button.variant-option').forEach((option, j) => {
      option.classList.toggle('is-nudge', nudgeActive && unseenIds.has(resultVariantIds[j]));
    });
  }

  function stopNudge() {
    clearTimeout(nudgeTimer);
    nudgeTimer = null;
    nudgeActive = false;
    resultMore.hidden = true;
    resultExtrasHint.hidden = false;
  }

  function showFirstUnseen() {
    const [next] = unseenVariants();
    if (next !== undefined && screens.result.classList.contains('active')) selectVariant(next, { animate: false });
  }

  function refreshResultChrome() {
    renderVariantPicker();
    const hasVariants = resultVariants.length + pendingVariantCount + (gifPending ? 1 : 0) > 1;
    const hasGif = gifPending || resultVariantIds.includes(GIF_ID);
    resultExtras.hidden = !(hasVariants || compareEnabled);
    resultExtrasHint.textContent = hasVariants
      ? `Pick your favourite${hasGif ? ' (or your dance GIF)' : ''} \u2014 drag across the photo to compare with your original`
      : 'Drag across the photo to compare with your original';
    screens.result.classList.toggle('has-extras', !resultExtras.hidden);
    screens.result.classList.toggle('has-variants', hasVariants);
    updateIdentityNotice();
    renderNudge();
    scheduleNudge();
  }

  function updateIdentityNotice() {
    const state = resultVariantIdentity[selectedVariantIndex];
    resultIdentityChecking.hidden = state !== 'checking';
    resultIdentityWarning.hidden = state !== 'warn';
  }

  function renderVariantPicker() {
    variantPicker.innerHTML = '';
    const total = resultVariants.length + pendingVariantCount + (gifPending ? 1 : 0);
    variantPicker.hidden = total < 2;
    if (variantPicker.hidden) return;
    let photoNumber = 0;
    resultVariants.forEach((src, i) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'variant-option';
      option.setAttribute('role', 'radio');
      const isGif = isGifVariant(i);
      if (!isGif) photoNumber += 1;
      const flagged = resultVariantIdentity[i] === 'warn';
      option.classList.toggle('is-flagged', flagged);
      option.classList.toggle('is-gif', isGif);
      option.classList.toggle('is-selected', i === selectedVariantIndex);
      option.setAttribute('aria-checked', i === selectedVariantIndex ? 'true' : 'false');
      option.setAttribute('aria-label', isGif
        ? 'Your dance GIF'
        : flagged ? `Option ${photoNumber} (may not look like you)` : `Option ${photoNumber}`);
      const img = document.createElement('img');
      img.src = src;
      img.alt = '';
      option.appendChild(img);
      if (flagged) {
        const badge = document.createElement('span');
        badge.className = 'variant-flag';
        badge.setAttribute('aria-hidden', 'true');
        badge.textContent = '!';
        option.appendChild(badge);
      }
      if (isGif) {
        const badge = document.createElement('span');
        badge.className = 'variant-gif';
        badge.setAttribute('aria-hidden', 'true');
        badge.textContent = 'GIF';
        option.appendChild(badge);
      }
      option.addEventListener('click', () => {
        if (i !== selectedVariantIndex) selectVariant(i, { animate: false });
      });
      variantPicker.appendChild(option);
    });
    const placeholder = (label, text) => {
      const el = document.createElement('span');
      el.className = 'variant-option is-pending';
      el.setAttribute('role', 'img');
      el.setAttribute('aria-label', label);
      const spinner = document.createElement('span');
      spinner.className = 'variant-spinner';
      spinner.setAttribute('aria-hidden', 'true');
      el.appendChild(spinner);
      if (text) {
        const badge = document.createElement('span');
        badge.className = 'variant-gif';
        badge.setAttribute('aria-hidden', 'true');
        badge.textContent = text;
        el.appendChild(badge);
      }
      variantPicker.appendChild(el);
    };
    for (let p = 0; p < pendingVariantCount; p += 1) placeholder('Another option is on its way');
    if (gifPending) placeholder('Your dance GIF is on its way', 'GIF');
  }

  function selectVariant(i, { animate }) {
    selectedVariantIndex = i;
    viewedVariantIds.add(resultVariantIds[i]);
    resultImageDataUrl = resultVariants[i];
    composedResultImage = null;
    resultPhoto.src = resultImageDataUrl;
    // The GIF already has the frame and watermark baked in.
    resultStage.classList.toggle('is-gif', isGifVariant(i));
    updateIdentityNotice();
    const saveMessage = savedVariantErrors[resultVariantIds[i]] || '';
    saveError.textContent = saveMessage;
    saveError.hidden = !saveMessage;
    variantPicker.querySelectorAll('button.variant-option').forEach((option, j) => {
      option.classList.toggle('is-selected', j === i);
      option.setAttribute('aria-checked', j === i ? 'true' : 'false');
    });
    setupCompare(animate);
    if (!isGifVariant(i)) prewarmComposedResultImage();
    renderNudge();
  }

  // --compare is how much of the original (from the left edge) is showing.
  function setComparePosition(percent) {
    resultStack.style.setProperty('--compare', `${Math.min(100, Math.max(0, percent))}%`);
  }

  function setupCompare(animate) {
    cancelAnimationFrame(revealFrame);
    if (!compareEnabled || !capturedImageDataUrl || isGifVariant(selectedVariantIndex)) {
      resultBefore.hidden = true;
      compareHandle.hidden = true;
      resultStage.classList.remove('can-compare');
      setComparePosition(0);
      return;
    }
    resultBefore.src = capturedImageDataUrl;
    resultBefore.hidden = false;
    compareHandle.hidden = false;
    resultStage.classList.add('can-compare');

    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!animate || reduceMotion) {
      setComparePosition(0);
      return;
    }
    // Start on the original, then wipe it away to reveal the AI version.
    setComparePosition(100);
    const start = performance.now();
    const frame = (now) => {
      const t = Math.min(1, Math.max(0, (now - start - REVEAL_DELAY_MS) / REVEAL_DURATION_MS));
      const eased = 1 - Math.pow(1 - t, 3);
      setComparePosition(100 * (1 - eased));
      if (t < 1) revealFrame = requestAnimationFrame(frame);
    };
    revealFrame = requestAnimationFrame(frame);
  }

  function compareFromPointer(e) {
    const rect = resultStack.getBoundingClientRect();
    if (!rect.width) return;
    setComparePosition(((e.clientX - rect.left) / rect.width) * 100);
  }

  resultStage.addEventListener('pointerdown', (e) => {
    if (!resultStage.classList.contains('can-compare')) return;
    cancelAnimationFrame(revealFrame);
    compareDragging = true;
    try {
      resultStage.setPointerCapture(e.pointerId);
    } catch {
      // Older browsers: dragging still works while the pointer stays on the photo.
    }
    compareFromPointer(e);
  });
  resultStage.addEventListener('pointermove', (e) => {
    if (compareDragging) compareFromPointer(e);
  });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((type) =>
    resultStage.addEventListener(type, () => {
      compareDragging = false;
    })
  );

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Failed to load image.'));
      img.src = src;
    });
  }

  // Branding assets are per-session: each session code maps to an asset index and the
  // matching `/<index>-photo-frame.png` / `/<index>-watermark.png` files. Sessions
  // without artwork yet simply render (and export) without frame/watermark.
  let watermarkImagePromise = Promise.resolve(null);
  let photoFrameImagePromise = Promise.resolve(null);
  let frameOpeningPromise = Promise.resolve();
  let frameOpening;

  function sessionAssetUrl(name) {
    return sessionAssetIndex ? (name === 'photo-frame' ? `/photo-frame-${sessionAssetIndex}.png` : `/${sessionAssetIndex}-${name}.png`) : null;
  }

  function applySessionAssets(assetIndex) {
    const index = Number.parseInt(assetIndex, 10);
    sessionAssetIndex = Number.isInteger(index) && index > 0 ? index : null;

    document.querySelectorAll('[data-session-asset]').forEach((img) => {
      const url = sessionAssetUrl(img.dataset.sessionAsset);
      img.hidden = true;
      if (!url) {
        img.removeAttribute('src');
        return;
      }
      img.onload = () => {
        img.hidden = false;
      };
      img.onerror = () => {
        if (img.dataset.sessionAsset === 'photo-frame' && img.getAttribute('src') === url) {
          img.src = `/${index}-photo-frame.png`;
        } else {
          img.hidden = true;
        }
      };
      img.src = url;
    });

    const frameUrl = sessionAssetUrl('photo-frame');
    const watermarkUrl = sessionAssetUrl('watermark');
    photoFrameImagePromise = frameUrl
      ? loadImage(frameUrl).catch(() => loadImage(`/${index}-photo-frame.png`)).catch((err) => {
          console.warn('Photo frame could not be preloaded; exported images will skip it.', err);
          return null;
        })
      : Promise.resolve(null);
    frameOpening = undefined;
    frameOpeningPromise = photoFrameImagePromise.then((frame) => {
      if (!frame) return;
      const canvas = document.createElement('canvas');
      canvas.width = frame.naturalWidth;
      canvas.height = frame.naturalHeight;
      try {
        const ctx = canvas.getContext('2d');
        ctx.drawImage(frame, 0, 0);
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
        frameOpening = photoFraming.alphaBounds(pixels.data, pixels.width, pixels.height);
      } catch (err) {
        console.warn('Could not inspect frame transparency; using full-stage coverage.', err);
      }
    });
    watermarkImagePromise = watermarkUrl
      ? loadImage(watermarkUrl).catch((err) => {
          console.warn('Watermark could not be preloaded; exported images will skip it.', err);
          return null;
        })
      : Promise.resolve(null);
  }

  function getWatermarkScale(canvas) {
    return Math.min(canvas.width, canvas.height) * 0.18;
  }

  function getWatermarkPadding(canvas) {
    return Math.min(canvas.width, canvas.height) * 0.02;
  }

  function getPhotoZoom() {
    return kioskConfig.photoZoom || photoFraming.defaults;
  }

  function getPhotoPlacement() {
    return photoFraming.placement(getPhotoZoom(), frameOpening);
  }

  function applyPhotoZoom() {
    const placement = getPhotoPlacement();
    const style = document.getElementById('app').style;
    style.setProperty('--photo-scale', `${placement.scale * 100}%`);
    style.setProperty('--photo-left', `${placement.left * 100}%`);
    style.setProperty('--photo-top', `${placement.top * 100}%`);
    composedResultImage = null;
  }

  async function composeFinalImage(dataUrl, placement) {
    if (!dataUrl) return null;
    const [baseImg, frame, wm] = await Promise.all([loadImage(dataUrl), photoFrameImagePromise, watermarkImagePromise]);
    const baseWidth = baseImg.naturalWidth || baseImg.width;
    const baseHeight = baseImg.naturalHeight || baseImg.height;
    const cropSize = Math.min(baseWidth, baseHeight);
    const cropX = Math.round((baseWidth - cropSize) / 2);
    const cropY = Math.round((baseHeight - cropSize) / 2);

    const canvas = document.createElement('canvas');
    canvas.width = cropSize;
    canvas.height = cropSize;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const drawSize = cropSize * placement.scale;
    ctx.drawImage(baseImg, cropX, cropY, cropSize, cropSize, cropSize * placement.left, cropSize * placement.top, drawSize, drawSize);

    if (frame) {
      ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
    }
    if (wm) {
      const wmW = Math.round(getWatermarkScale(canvas));
      const wmH = Math.round(wmW * (wm.naturalHeight / wm.naturalWidth));
      const pad = Math.round(getWatermarkPadding(canvas));
      ctx.drawImage(wm, canvas.width - wmW - pad, canvas.height - wmH - pad, wmW, wmH);
    }

    // JPEG, not PNG: results are 2K, and a lossless 2048² photo can exceed
    // the 10MB save limit. The composed image is fully opaque anyway.
    return canvas.toDataURL('image/jpeg', 0.92);
  }

  async function getComposedResultImage() {
    if (!composedResultImage && resultImageDataUrl) {
      const pending = composeFinalImage(resultImageDataUrl, getPhotoPlacement()).catch((err) => {
        if (composedResultImage === pending) composedResultImage = null;
        throw err;
      });
      composedResultImage = pending;
    }
    return composedResultImage;
  }

  // Kick off the (cheap) canvas compose as soon as we have a result, without
  // waiting for it, so the composed image is normally already cached by the
  // time the user taps Save.
  function prewarmComposedResultImage() {
    getComposedResultImage().catch((err) => {
      console.warn('Failed to prewarm composed result image.', err);
    });
  }

  // Clears everything an attendee left behind (photos, prompt, dialogs).
  function clearAttendeeState() {
    generationToken += 1;
    capturedImageDataUrl = null;
    faceReferenceToken += 1;
    faceReferencePromise = null;
    resultIdentityWarning.hidden = true;
    saveReceipt = null;
    resultImageDataUrl = null;
    composedResultImage = null;
    resultVariants = [];
    resultVariantIds = [];
    resultVariantIdentity = [];
    pendingVariantCount = 0;
    gifPending = false;
    stopDance();
    resultStage.classList.remove('is-gif');
    variantFollowToken += 1;
    resultIdentityChecking.hidden = true;
    savedVariantUrls = {};
    savedVariantErrors = {};
    selectedVariantIndex = 0;
    setSaveBusy(false);
    setGenerateBusy(false);
    cancelCountdown();
    cancelAnimationFrame(revealFrame);
    capturedPhoto.src = '';
    resultPhoto.src = '';
    resultBefore.removeAttribute('src');
    resultBefore.hidden = true;
    compareHandle.hidden = true;
    variantPicker.innerHTML = '';
    promptInput.value = '';
    delete promptInput.dataset.speechBase;
    if (recognition && isListening) {
      recognition.stop();
    }
    selectPreset(null);
    hideSaveModal();
    saveLink.textContent = '';
    saveQr.innerHTML = '';
    hideStillThere();
    startOverModal.hidden = true;
    closeOperatorDialogs();
    saveError.textContent = '';
    saveError.hidden = true;
  }

  // Automatic resets (idle, save dialog countdown): nobody is at the kiosk,
  // so go back to the attract slideshow.
  function startOver() {
    clearAttendeeState();
    enterAttract();
  }

  // "Start over" buttons: the next person is ready, so go straight to the
  // camera. Falls back to the attract screen (with its error) if no
  // generations are left.
  async function startNextPhoto() {
    clearAttendeeState();
    cancelCountdown();
    enterCamera();
    try {
      await requireCredits();
    } catch (err) {
      if (!screens.camera.classList.contains('active') || countdownTimer) return;
      enterAttract();
      attractCreditError.textContent = err.message || 'Could not check remaining generations.';
      attractCreditError.hidden = false;
    }
  }

  // "Start over" buttons: with a dance GIF on screen (result) or kept after a
  // failure (error screen), ask whether to keep it for the next photo.
  function requestStartOver() {
    const onResult = screens.result.classList.contains('active');
    const gifIndex = resultVariantIds.indexOf(GIF_ID);
    const gif = onResult ? (gifIndex >= 0 ? resultVariants[gifIndex] : null)
      : screens.error.classList.contains('active') ? keptDanceGif() : null;
    if (!gif) {
      keptDance = null;
      startNextPhoto();
      return;
    }
    startOverModal.hidden = false;
    pendingStartOverGif = gif;
  }
  let pendingStartOverGif = null;

  function finishStartOver(keep) {
    if (startOverModal.hidden) return;
    startOverModal.hidden = true;
    keptDance = keep && pendingStartOverGif ? { photo: null, gif: pendingStartOverGif } : null;
    pendingStartOverGif = null;
    startNextPhoto();
  }

  // Used by both "Back to Edit" (generation failure) and "Change style"
  // (unsatisfying result): returns to the prompt screen with the same
  // captured photo and the last-used prompt still populated and editable,
  // instead of forcing a full retake.
  function backToPromptScreen() {
    variantFollowToken += 1;
    stopDance();
    setGenerateBusy(false);
    promptError.hidden = true;
    capturedPhoto.src = capturedImageDataUrl || '';
    showScreen('prompt');
  }

  // Saving can take a few seconds (composing the frame + upload): show a
  // spinner in the button so attendees don't tap again or walk away.
  function setSaveBusy(busy) {
    btnSave.disabled = busy;
    btnSave.classList.toggle('is-saving', busy);
    btnSave.setAttribute('aria-busy', String(busy));
    if (busy) {
      btnSave.innerHTML = '<span class="btn-spinner" aria-hidden="true"></span>Saving…';
    } else {
      btnSave.textContent = SAVE_LABEL;
    }
  }

  async function saveResult() {
    if (!resultImageDataUrl || !currentSessionCode || btnSave.disabled) return;
    saveError.hidden = true;
    saveError.textContent = '';

    const variantId = resultVariantIds[selectedVariantIndex];
    const isGif = variantId === GIF_ID;
    const savedUrls = savedVariantUrls;
    savedVariantErrors[variantId] = '';
    // Capture the selection before composing or sending: the attendee can
    // switch variants, generate a new result, or leave while a save is pending.
    const imageDataUrl = resultImageDataUrl;
    const sessionCode = currentSessionCode;
    const receipt = saveReceipt;
    const isCurrentResult = () => savedVariantUrls === savedUrls && currentSessionCode === sessionCode;
    const isSelectedResult = () => isCurrentResult() && resultVariantIds[selectedVariantIndex] === variantId
      && screens.result.classList.contains('active');
    if (savedUrls[variantId]) {
      showSaveModal(savedUrls[variantId]);
      return;
    }
    setSaveBusy(true);
    try {
      // The dance GIF is saved as-is: its frame and watermark are baked in.
      const composed = isGif ? imageDataUrl : (await getComposedResultImage()) || imageDataUrl;
      if (!isCurrentResult()) return;
      const { mimeType, base64 } = dataUrlToParts(composed);
      const res = await fetch('/api/photos', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Session-Code': sessionCode,
        },
        body: JSON.stringify({ imageBase64: base64, mimeType, sessionCode, saveReceipt: receipt }),
      });
      const data = await res.json();
      if (res.ok && data) trackWallSpotlight(sessionCode, data.id, isCurrentResult() && screens.result.classList.contains('active'));
      if (!isCurrentResult()) return;
      if (!res.ok || typeof data.url !== 'string' || !data.url) {
        throw new Error(data.error || 'Could not save photo.');
      }
      savedUrls[variantId] = data.url;
      if (isSelectedResult()) showSaveModal(data.url);
    } catch (err) {
      if (isCurrentResult()) {
        const message = err.message || 'Could not save photo. Please try again.';
        savedVariantErrors[variantId] = message;
        if (isSelectedResult()) {
          saveError.textContent = message;
          saveError.hidden = false;
        }
      }
    } finally {
      if (isCurrentResult()) setSaveBusy(false);
    }
  }

  function showSaveModal(url) {
    saveQr.innerHTML = '';
    try {
      if (!window.qrcode) throw new Error('QR code generator is unavailable.');
      const qr = window.qrcode(0, 'M');
      qr.addData(url);
      qr.make();
      saveQr.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 4 });
    } catch {
      saveQr.textContent = 'QR code unavailable. Use the link below.';
    }
    saveLink.textContent = url;
    const more = describeUnseen();
    saveMore.textContent = more ? `\u{1F440} Don't miss ${more} \u2014 have a look before you go!` : '';
    saveMore.hidden = !more;
    btnSaveSeeMore.hidden = !more;
    saveModal.hidden = false;
    startSaveModalCountdown();
  }

  function startSaveModalCountdown() {
    clearSaveModalCountdown();
    let remaining = Math.round(SAVE_MODAL_RESET_MS / 1000);
    const render = () => {
      saveCountdown.textContent = `Starting over for the next person in ${remaining}s\u2026`;
    };
    render();
    saveCountdown.hidden = false;
    saveModalInterval = setInterval(() => {
      remaining -= 1;
      if (remaining >= 0) render();
    }, 1000);
    saveModalTimer = setTimeout(startOver, SAVE_MODAL_RESET_MS);
  }

  function clearSaveModalCountdown() {
    if (saveModalTimer) clearTimeout(saveModalTimer);
    if (saveModalInterval) clearInterval(saveModalInterval);
    saveModalTimer = null;
    saveModalInterval = null;
    saveCountdown.hidden = true;
  }

  function hideSaveModal() {
    clearSaveModalCountdown();
    saveModal.hidden = true;
  }

  // ---------------------------------------------------------------------------
  // Operator access: 5 quick taps on the top-left hotspot -> PIN -> menu.
  // ---------------------------------------------------------------------------
  const HOTSPOT_TAPS = 5;
  const HOTSPOT_WINDOW_MS = 3000;
  const PIN_MAX_LENGTH = 12;
  let hotspotTaps = [];
  let pinEntry = '';
  let pinBusy = false;

  operatorHotspot.addEventListener('pointerdown', () => {
    if (!currentSessionCode) return;
    const now = Date.now();
    hotspotTaps = hotspotTaps.filter((t) => now - t < HOTSPOT_WINDOW_MS);
    hotspotTaps.push(now);
    if (hotspotTaps.length >= HOTSPOT_TAPS) {
      hotspotTaps = [];
      openPinPad();
    }
  });

  function renderPin() {
    pinDisplay.textContent = '\u2022'.repeat(pinEntry.length);
  }

  function openPinPad() {
    pinEntry = '';
    renderPin();
    pinError.hidden = true;
    pinModal.hidden = false;
  }

  function closeOperatorDialogs() {
    pinModal.hidden = true;
    adminModal.hidden = true;
    pinEntry = '';
    operatorPin = '';
    if (adminPreviewWanted) {
      adminPreviewWanted = false;
      if (!cameraWanted) stopCamera();
    }
  }

  function pressPinKey(key) {
    if (pinBusy) return;
    pinError.hidden = true;
    if (key === 'back') pinEntry = pinEntry.slice(0, -1);
    else if (key === 'ok') submitPin();
    else if (/^\d$/.test(key) && pinEntry.length < PIN_MAX_LENGTH) pinEntry += key;
    renderPin();
  }

  async function submitPin() {
    if (!pinEntry || pinBusy) return;
    pinBusy = true;
    const submittedPin = pinEntry;
    try {
      const res = await fetch('/api/operator/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: submittedPin }),
      });
      const data = await res.json().catch(() => ({}));
      if (pinModal.hidden || pinEntry !== submittedPin) return;
      if (res.ok) {
        closeOperatorDialogs();
        operatorPin = submittedPin;
        openAdminMenu();
        return;
      }
      pinError.textContent = data.error || 'Incorrect PIN.';
      pinError.hidden = false;
    } catch {
      pinError.textContent = 'Could not reach the server.';
      pinError.hidden = false;
    } finally {
      pinBusy = false;
      pinEntry = '';
      renderPin();
    }
  }

  pinPad.addEventListener('click', (e) => {
    const key = e.target.closest('.pin-key');
    if (key) pressPinKey(key.dataset.key);
  });
  btnPinCancel.addEventListener('click', closeOperatorDialogs);
  document.addEventListener('keydown', (e) => {
    if (pinModal.hidden) return;
    if (/^\d$/.test(e.key)) pressPinKey(e.key);
    else if (e.key === 'Backspace') pressPinKey('back');
    else if (e.key === 'Enter') pressPinKey('ok');
    else if (e.key === 'Escape') closeOperatorDialogs();
  });

  function updateAdminMenu() {
    const shell = window.kioskShell;
    btnAdminFullscreen.hidden = !shell || !shell.canFullscreen();
    btnAdminFullscreen.textContent = shell && shell.isFullscreen() ? 'Exit fullscreen' : 'Enter fullscreen';
    btnAdminSound.textContent = `Sound: ${muted ? 'off' : 'on'}`;
    btnAdminMirror.textContent = `Mirror camera: ${cameraMirrored ? 'on' : 'off'}`;
    btnAdminDance.textContent = `Dance GIF: ${danceGifEnabled ? 'on' : 'off'}`;
  }

  // Shows settings that changed underneath the open menu (another kiosk).
  function syncAdminFields() {
    updateAdminMenu();
    adminIdentity.value = identityLevel;
    adminImageSize.value = imageSize;
    adminDanceCountdown.value = String(danceCountdownSeconds);
    adminPhotoCountdown.value = String(photoCountdownSeconds);
    renderCameraOptions();
  }

  let adminCameras = [];
  let cameraListToken = 0;
  // Option value for a shared camera (known by label only) that this iPad doesn't have.
  const SAVED_CAMERA_VALUE = '__saved__';

  function renderCameraOptions() {
    const option = (value, text) => {
      const el = document.createElement('option');
      el.value = value;
      el.textContent = text;
      adminCamera.appendChild(el);
    };
    adminCamera.replaceChildren();
    option('', 'Auto (front camera)');
    adminCameras.forEach((camera) => option(camera.deviceId, camera.label));
    const match = cameraSelect.resolveSelection(cameraChoice, adminCameras);
    if (cameraChoice && !match) option(cameraChoice.deviceId || SAVED_CAMERA_VALUE, `${cameraChoice.label || 'Saved camera'} (not connected)`);
    adminCamera.value = match ? match.deviceId : cameraChoice ? cameraChoice.deviceId || SAVED_CAMERA_VALUE : '';
    if (cameraFellBack) adminCameraMessage.textContent = 'Selected camera could not be opened — using the front camera.';
    else if (!adminCameras.length) adminCameraMessage.textContent = 'No cameras found.';
  }

  async function refreshCameraList(unlockLabels) {
    const token = ++cameraListToken;
    let devices = [];
    try {
      devices = await listVideoDevices();
      // Safari hides labels until a camera has been opened on this page; open
      // one briefly so the operator sees "Front Camera" / "USB Capture" names.
      if (unlockLabels && !mediaStream && !cameraWanted && devices.some((d) => !d.label || !d.deviceId)) {
        const temp = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        try {
          devices = await listVideoDevices();
        } finally {
          temp.getTracks().forEach((t) => t.stop());
        }
      }
    } catch (err) {
      if (token === cameraListToken) adminCameraMessage.textContent = 'Could not list cameras. Check camera permissions.';
    }
    if (token !== cameraListToken || adminModal.hidden) return;
    adminCameras = cameraSelect.listCameras(devices);
    renderCameraOptions();
  }

  adminCamera.addEventListener('change', () => {
    if (adminCamera.value === SAVED_CAMERA_VALUE) return;
    const camera = adminCameras.find((c) => c.deviceId === adminCamera.value);
    if (!adminCamera.value) saveCameraChoice(null);
    else if (camera) saveCameraChoice(camera);
    else return;
    cameraFellBack = false;
    // Also while the preview stream is still opening (restartCamera would
    // skip that and leave the previously chosen camera on screen).
    if (cameraNeeded()) {
      stopCamera();
      startCamera();
    }
    // Each kiosk has its own cameras, so the choice stays on this iPad.
    adminCameraMessage.textContent = 'Camera saved on this kiosk.';
  });

  btnAdminMirror.addEventListener('click', () => {
    cameraMirrored = !cameraMirrored;
    applyCameraMirror();
    updateAdminMenu();
    pushSharedSettings({ mirror: cameraMirrored }, adminCameraMessage, `Mirroring turned ${cameraMirrored ? 'on' : 'off'}.`);
  });

  adminIdentity.addEventListener('change', () => {
    identityLevel = faceCrop.parseLevel(adminIdentity.value);
    adminIdentity.value = identityLevel;
    pushSharedSettings({ identityCheck: identityLevel }, adminIdentityMessage, identityLevel === 'off'
      ? 'Face identity check turned off.'
      : 'Face identity check saved. Applies from the next photo.');
  });

  adminImageSize.addEventListener('change', () => {
    imageSize = parseImageSize(adminImageSize.value);
    adminImageSize.value = imageSize;
    pushSharedSettings({ imageSize }, adminImageSizeMessage, 'Photo quality saved. Applies from the next photo.');
  });

  btnAdminDance.addEventListener('click', () => {
    danceGifEnabled = !danceGifEnabled;
    updateAdminMenu();
    pushSharedSettings({ danceGif: danceGifEnabled }, adminDanceMessage, `Dance GIF turned ${danceGifEnabled ? 'on' : 'off'}.`);
  });

  adminDanceCountdown.addEventListener('change', () => {
    danceCountdownSeconds = parseCountdown(adminDanceCountdown.value);
    adminDanceCountdown.value = String(danceCountdownSeconds);
    pushSharedSettings({ danceCountdown: danceCountdownSeconds }, adminDanceMessage, `Dance countdown set to ${danceCountdownSeconds} seconds.`);
  });

  adminPhotoCountdown.addEventListener('change', () => {
    photoCountdownSeconds = parseCountdown(adminPhotoCountdown.value);
    adminPhotoCountdown.value = String(photoCountdownSeconds);
    pushSharedSettings({ photoCountdown: photoCountdownSeconds }, adminPhotoCountdownMessage, `Photo countdown set to ${photoCountdownSeconds} seconds.`);
  });

  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', () => {
      if (!adminModal.hidden) refreshCameraList(false);
      // The chosen camera (e.g. a capture card) came back: switch to it, but
      // never mid-countdown or mid-dance.
      if (cameraFellBack) restartCameraWhenIdle();
    });
  }

  async function openAdminMenu() {
    updateAdminMenu();
    adminModal.hidden = false;
    adminCameraMessage.textContent = '';
    adminIdentity.value = identityLevel;
    adminIdentityMessage.textContent = '';
    adminImageSize.value = imageSize;
    adminImageSizeMessage.textContent = '';
    adminDanceCountdown.value = String(danceCountdownSeconds);
    adminDanceMessage.textContent = '';
    adminPhotoCountdown.value = String(photoCountdownSeconds);
    adminPhotoCountdownMessage.textContent = '';
    // Another kiosk may have changed the shared settings.
    refreshSharedSettings();
    // Live framing preview from the selected camera; opening it also unlocks
    // the camera names Safari hides until a stream is open.
    adminPreviewWanted = true;
    if (mediaStream) {
      adminPreviewVideo.play().catch(() => {});
      refreshCameraList(false);
    } else {
      refreshCameraList(false);
      startCamera().finally(() => refreshCameraList(true));
    }
    populateFramingFields();
    const sample = kioskConfig.samples.find((entry) => entry.after);
    adminPreviewSample.hidden = true;
    adminPreviewSample.onload = () => { adminPreviewSample.hidden = false; };
    adminPreviewSample.onerror = () => { adminPreviewSample.hidden = true; };
    if (sample) adminPreviewSample.src = sample.after;
    else adminPreviewSample.removeAttribute('src');
    updateFramingPreview();
    adminFramingMessage.textContent = '';
    adminCredits.value = '';
    adminCreditsMessage.textContent = 'Loading remaining generations...';
    try {
      adminCredits.value = String(await readCredits());
      adminCreditsMessage.textContent = '';
    } catch (err) {
      adminCreditsMessage.textContent = err.message || 'Could not check remaining generations.';
    }
  }

  function populateFramingFields() {
    const zoom = getPhotoZoom();
    adminPhotoScale.value = String(zoom.scale);
    adminPhotoOffset.value = String(zoom.marginTop);
  }

  function updateFramingPreview() {
    const zoom = photoFraming.validate({ scale: adminPhotoScale.valueAsNumber, marginTop: adminPhotoOffset.valueAsNumber });
    if (!zoom) {
      adminPreviewStatus.textContent = 'Enter valid framing values to preview.';
      return;
    }
    const placement = photoFraming.placement(zoom, frameOpening);
    adminPreviewPhoto.style.left = `${placement.left * 100}%`;
    adminPreviewPhoto.style.top = `${placement.top * 100}%`;
    adminPreviewPhoto.style.width = `${placement.scale * 100}%`;
    adminPreviewPhoto.style.height = `${placement.scale * 100}%`;
    const saved = getPhotoZoom();
    adminPreviewStatus.textContent = zoom.scale === saved.scale && zoom.marginTop === saved.marginTop
      ? 'Saved framing preview.' : 'Draft preview — not saved.';
  }

  adminFraming.addEventListener('input', updateFramingPreview);

  async function saveFraming(photoZoom) {
    if (!operatorPin || adminModal.hidden || !currentSessionCode || btnFramingSave.disabled) return;
    const sessionCode = currentSessionCode;
    btnFramingSave.disabled = true;
    btnFramingReset.disabled = true;
    adminFramingMessage.textContent = 'Updating framing…';
    try {
      const res = await fetch('/api/operator/framing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Code': sessionCode },
        body: JSON.stringify({ pin: operatorPin, photoZoom }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not update framing.');
      if (sessionCode !== currentSessionCode) return;
      kioskConfig.photoZoom = photoFraming.validate(data.photoZoom);
      applyPhotoZoom();
      populateFramingFields();
      updateFramingPreview();
      adminFramingMessage.textContent = photoZoom ? 'Framing saved.' : 'Framing reset to session defaults.';
    } catch (err) {
      if (sessionCode === currentSessionCode) adminFramingMessage.textContent = err.message || 'Could not update framing.';
    } finally {
      btnFramingSave.disabled = false;
      btnFramingReset.disabled = false;
    }
  }

  adminFraming.addEventListener('submit', (event) => {
    event.preventDefault();
    const zoom = photoFraming.validate({ scale: adminPhotoScale.valueAsNumber, marginTop: adminPhotoOffset.valueAsNumber });
    if (zoom) saveFraming(zoom);
  });
  btnFramingReset.addEventListener('click', () => saveFraming(null));

  btnAdminCredits.addEventListener('click', async () => {
    const value = adminCredits.value;
    if (!/^\d+$/.test(value) || Number(value) > 1000000) {
      adminCreditsMessage.textContent = 'Enter a whole number between 0 and 1000000.';
      return;
    }
    btnAdminCredits.disabled = true;
    try {
      const res = await fetch('/api/operator/credits', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Code': currentSessionCode },
        body: JSON.stringify({ pin: operatorPin, remaining: Number(value) }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not update remaining generations.');
      adminCredits.value = String(data.remaining);
      adminCreditsMessage.textContent = 'Remaining generations updated.';
      attractCreditError.hidden = true;
    } catch (err) {
      adminCreditsMessage.textContent = err.message || 'Could not update remaining generations.';
    } finally {
      btnAdminCredits.disabled = false;
    }
  });

  btnAdminChangeSession.addEventListener('click', () => {
    clearAttendeeState();
    writeSetting(STORAGE_KEYS.sessionCode, null);
    showSessionLogin();
  });
  btnAdminFullscreen.addEventListener('click', () => {
    const shell = window.kioskShell;
    if (!shell) return;
    (shell.isFullscreen() ? shell.exitFullscreen() : shell.enterFullscreen()).then(updateAdminMenu);
  });
  btnAdminSound.addEventListener('click', () => {
    muted = !muted;
    if (!muted) {
      unlockAudio();
      playBeep();
    }
    updateAdminMenu();
    pushSharedSettings({ muted }, null, '');
  });
  btnAdminClose.addEventListener('click', closeOperatorDialogs);

  btnTakePhoto.addEventListener('click', startCountdown);
  btnRetake.addEventListener('click', () => showScreen('camera'));
  btnGenerate.addEventListener('click', generate);
  btnStartOver.addEventListener('click', requestStartOver);
  document.getElementById('btn-start-over-keep').addEventListener('click', () => finishStartOver(true));
  document.getElementById('btn-start-over-fresh').addEventListener('click', () => finishStartOver(false));
  document.getElementById('btn-start-over-cancel').addEventListener('click', () => {
    startOverModal.hidden = true;
    pendingStartOverGif = null;
  });
  btnDanceYes.addEventListener('click', () => {
    unlockAudio();
    answerDance(true);
  });
  btnDanceNo.addEventListener('click', () => answerDance(false));
  btnRegenerate.addEventListener('click', backToPromptScreen);
  btnSave.addEventListener('click', saveResult);
  btnErrorBack.addEventListener('click', backToPromptScreen);
  btnErrorStartOver.addEventListener('click', requestStartOver);
  btnSaveModalClose.addEventListener('click', hideSaveModal);
  btnSaveSeeMore.addEventListener('click', () => {
    hideSaveModal();
    showFirstUnseen();
  });
  resultMore.addEventListener('click', showFirstUnseen);
  // pointerdown, not click: the document-level idle listener closes this warning
  // on pointerdown, so a click would never reach the (now hidden) button. The
  // button's own listener runs before the document's bubbling one.
  btnStillSeeMore.addEventListener('pointerdown', showFirstUnseen);
  document.getElementById('btn-still-here').addEventListener('click', resetIdleTimer);

  window.addEventListener('beforeunload', stopCamera);

  // Init
  applyCameraMirror();
  renderPresetChips();
  updatePromptCount();
  restoreSession();
})();
