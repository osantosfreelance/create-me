'use strict';

// Camera choice for the kiosk: "auto" (front camera first) or one specific
// device picked in the operator menu, e.g. a USB HDMI capture card.
const cameraSelect = (() => {
  function listCameras(devices) {
    return (devices || [])
      .filter((d) => d && d.kind === 'videoinput' && d.deviceId)
      .map((d, i) => ({ deviceId: d.deviceId, label: (d.label || '').trim() || `Camera ${i + 1}` }));
  }

  // A label-only choice ({ deviceId: '', label }) comes from another kiosk via
  // the shared settings: device ids differ per iPad, so it is matched by label.
  function parseSaved(value) {
    try {
      const saved = JSON.parse(value);
      const deviceId = saved && typeof saved.deviceId === 'string' ? saved.deviceId : '';
      const label = saved && typeof saved.label === 'string' ? saved.label : '';
      if (deviceId || label) return { deviceId, label };
    } catch {
      // Corrupt setting: treat as "auto".
    }
    return null;
  }

  // Device ids are usually stable per origin, but Safari can rotate them, so
  // fall back to the label ("Front Camera", "USB3.0 Capture", ...).
  function resolveSelection(saved, cameras) {
    if (!saved) return null;
    return (saved.deviceId && cameras.find((c) => c.deviceId === saved.deviceId)) ||
      (saved.label && cameras.find((c) => c.label === saved.label)) ||
      null;
  }

  function constraintCandidates(deviceId, resolution) {
    if (deviceId) {
      return [
        { video: { deviceId: { exact: deviceId }, ...resolution }, audio: false },
        { video: { deviceId: { exact: deviceId } }, audio: false },
      ];
    }
    // On iPad Safari a plain `facingMode: 'user'` is only a hint, and the tall
    // resolution hint outranks it — the back camera supports those modes
    // better, so the kiosk ended up showing whatever the iPad was pointed at.
    // Try increasingly permissive constraints, front camera first, and only
    // fall back to "any camera" once a front-facing one has been ruled out.
    return [
      { video: { facingMode: { exact: 'user' }, ...resolution }, audio: false },
      { video: { facingMode: { exact: 'user' } }, audio: false },
      { video: { facingMode: 'user', ...resolution }, audio: false },
      { video: { facingMode: 'user' }, audio: false },
      { video: resolution, audio: false },
      { video: true, audio: false },
    ];
  }

  return { listCameras, parseSaved, resolveSelection, constraintCandidates };
})();

if (typeof module !== 'undefined') module.exports = cameraSelect;
