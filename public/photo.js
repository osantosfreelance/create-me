'use strict';

// Viewer page for a saved photo (the QR-code target). The raw image lives at
// /<uuid>/image; this page adds an obvious "Download photo" button because
// many attendees didn't know to long-press the bare image.
(function () {
  const id = window.location.pathname.replace(/^\/+|\/+$/g, '');
  const imageUrl = `/${encodeURIComponent(id)}/image`;
  const downloadUrl = `${imageUrl}?download=1`;

  const img = document.getElementById('photo');
  const btn = document.getElementById('save-btn');
  const status = document.getElementById('status');

  img.src = imageUrl;
  img.addEventListener('error', () => {
    img.hidden = true;
    btn.hidden = true;
    document.getElementById('hint').hidden = true;
    status.textContent = 'Sorry, this photo is no longer available.';
  });

  function fallbackDownload() {
    const a = document.createElement('a');
    a.href = downloadUrl;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // Phones: the share sheet offers "Save Image" (iOS Photos / Android
  // gallery), which is what people expect. Desktop browsers and anything
  // without file sharing get a regular file download instead.
  const isTouchDevice = window.matchMedia('(pointer: coarse)').matches;

  btn.addEventListener('click', async () => {
    status.textContent = '';
    if (!isTouchDevice || !navigator.canShare) {
      fallbackDownload();
      return;
    }
    btn.disabled = true;
    try {
      const res = await fetch(imageUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const ext = (blob.type.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
      const file = new File([blob], `create-me-${id.slice(0, 8)}.${ext}`, { type: blob.type });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file] });
      } else {
        fallbackDownload();
      }
    } catch (err) {
      // AbortError = the user closed the share sheet; nothing to do.
      if (err && err.name !== 'AbortError') fallbackDownload();
    } finally {
      btn.disabled = false;
    }
  });
})();
