'use strict';

// Kiosk regression scenarios run by e2e/run.js. Each scenario gets a fresh
// server (fake AI configured through `env`, see e2e/mock-server.js) and a
// fresh browser profile, so scenarios never share credits, rate limits or
// localStorage. `t` holds the page and helpers (see createContext in run.js).
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (value) => JSON.stringify(value);

const previewState = (page) => page.$eval('#admin-preview-video', (v) => {
  const track = v.srcObject && v.srcObject.getVideoTracks()[0];
  return {
    visible: !v.hidden && v.getBoundingClientRect().width > 0,
    live: Boolean(track && track.readyState === 'live') && v.videoWidth > 0,
    deviceId: track ? track.getSettings().deviceId : null,
    mirrored: v.classList.contains('is-mirrored'),
    source: document.getElementById('admin-preview-source').textContent,
  };
});
const waitForLivePreview = (page) => page.waitForFunction(() => {
  const v = document.getElementById('admin-preview-video');
  return !v.hidden && v.srcObject && v.videoWidth > 0;
}, { timeout: 10000 });

module.exports = [
  {
    name: 'operator-menu',
    description: 'PIN-protected settings: camera, mirror, identity check, photo quality',
    async run(t) {
      const { page } = t;
      await t.openKiosk();
      await t.openOperatorMenu();

      await page.waitForFunction(() => document.querySelectorAll('#admin-camera option').length >= 2, { timeout: 10000 }).catch(() => {});
      const cameras = await page.$$eval('#admin-camera option', (opts) => opts.map((o) => ({ value: o.value, text: o.textContent })));
      t.check('camera list starts with Auto', cameras[0] && cameras[0].value === '' && /Auto/.test(cameras[0].text), json(cameras));
      t.check('camera list includes the fake camera', cameras.length >= 2, json(cameras));
      if (cameras.length >= 2) {
        await waitForLivePreview(page);
        let preview = await previewState(page);
        t.check('framing preview shows the live camera', preview.visible && preview.live && /Live view/.test(preview.source), json(preview));
        t.check('framing preview mirrored like the kiosk', preview.mirrored);
        await t.screenshot('live-preview');
        await page.select('#admin-camera', cameras[1].value);
        await page.waitForFunction((id) => {
          const v = document.getElementById('admin-preview-video');
          const track = v.srcObject && v.srcObject.getVideoTracks()[0];
          return track && track.getSettings().deviceId === id && v.videoWidth > 0;
        }, { timeout: 10000 }, cameras[1].value).catch(() => {});
        preview = await previewState(page);
        t.check('framing preview switches to the chosen camera', preview.live && preview.deviceId === cameras[1].value, json(preview));
        const saved = JSON.parse((await page.evaluate(() => localStorage.getItem('createMe.camera'))) || 'null');
        t.check('chosen camera saved', saved && saved.deviceId === cameras[1].value, json(saved));
        await page.select('#admin-camera', '');
        t.check('Auto clears the saved camera', (await page.evaluate(() => localStorage.getItem('createMe.camera'))) === null);
      }

      t.check('mirror on by default', /on$/.test(await page.$eval('#btn-admin-mirror', (b) => b.textContent.trim())));
      t.check('preview mirrored by default', await page.$eval('#video', (v) => v.classList.contains('is-mirrored')));
      await page.click('#btn-admin-mirror');
      t.check('mirror toggles off', /off$/.test(await page.$eval('#btn-admin-mirror', (b) => b.textContent.trim())));
      t.check('preview no longer mirrored', !(await page.$eval('#video', (v) => v.classList.contains('is-mirrored'))));
      t.check('framing preview no longer mirrored', !(await previewState(page)).mirrored);
      t.check('mirror setting saved', (await page.evaluate(() => localStorage.getItem('createMe.mirror'))) !== null);

      t.check('identity check defaults to balanced', (await page.$eval('#admin-identity', (s) => s.value)) === 'balanced');
      const adminText = await page.$eval('#admin-modal', (m) => m.textContent);
      t.check('identity cost/latency warning shown', /higher cost/i.test(adminText) && /seconds/i.test(adminText));
      await page.select('#admin-identity', 'strict');
      t.check('identity level saved', (await page.evaluate(() => localStorage.getItem('createMe.identityCheck'))) === 'strict');

      t.check('photo quality defaults to 2K', (await page.$eval('#admin-image-size', (s) => s.value)) === '2K');
      await page.select('#admin-image-size', '1K');
      t.check('photo quality saved', (await page.evaluate(() => localStorage.getItem('createMe.imageSize'))) === '1K');
      await t.screenshot('menu');
      await t.closeOperatorMenu();
      t.check('camera released when the menu closes on the attract screen', await page.$eval('#admin-preview-video', (v) => !v.srcObject));

      await page.reload();
      await page.waitForSelector('#screen-attract.active');
      await t.openOperatorMenu();
      const persisted = await page.evaluate(() => ({
        identity: document.getElementById('admin-identity').value,
        size: document.getElementById('admin-image-size').value,
        mirror: document.getElementById('btn-admin-mirror').textContent.trim(),
      }));
      t.check('settings survive a reload', persisted.identity === 'strict' && persisted.size === '1K' && /off$/.test(persisted.mirror), json(persisted));
      await t.closeOperatorMenu();
    },
  },

  {
    name: 'progressive-results',
    description: 'first photo shows early, likeness graded in background, flagged photo warned, both saveable, portal + wall',
    env: { E2E_GEN_DELAYS: '1000,4000', E2E_SCORES: '9,2' },
    async run(t) {
      const { page } = t;
      // One credit: generation uses it, so saving relies on the save receipt.
      await t.setCredits(1);
      await t.openKiosk();
      await t.openOperatorMenu();
      await page.select('#admin-image-size', '1K');
      await t.closeOperatorMenu();
      await t.takePhoto();

      const firstMs = await t.generate();
      t.check('first photo shown before the second is ready', firstMs < 3500, `${firstMs}ms`);
      const sent = t.requests.generate[0] || {};
      t.check('photo quality sent to the server', sent.imageSize === '1K', json(sent));
      t.check('identity level sent to the server', sent.identityCheck === 'balanced', json(sent));
      let s = await t.resultState();
      t.check('one photo plus one loading placeholder', s.options === 1 && s.pending === 1, json(s));
      t.check('likeness check progress shown', s.checking && !s.warning, json(s));
      await t.screenshot('progressive');

      // Saving before the second variant arrives must not block saving it later.
      t.check('first photo saves', (await t.save()) === '');
      await page.click('#btn-save-modal-close');

      await page.waitForFunction(() => document.querySelectorAll('#variant-picker button.variant-option').length === 2, { timeout: 15000 });
      await page.waitForFunction(() => document.getElementById('result-identity-checking').hidden, { timeout: 15000 });
      await page.waitForFunction(() => document.querySelector('#variant-picker .variant-option.is-flagged'), { timeout: 15000 });
      s = await t.resultState();
      t.check('both photos shown, only the second flagged', json(s.flagged) === '[false,true]' && s.pending === 0, json(s));
      t.check('selection stays on the first photo', json(s.selected) === '[true,false]', json(s));
      t.check('no warning for the good photo', !s.warning);
      await page.click('#variant-picker button.variant-option:nth-child(2)');
      t.check('warning shown for the flagged photo', (await t.resultState()).warning);
      await t.screenshot('flagged');
      const lateError = await t.save();
      t.check('late, flagged photo still saves', lateError === '', lateError);
      await page.click('#btn-save-modal-close');

      const verifies = t.mockCalls('verifyIdentity');
      t.check('each variant graded once', verifies.length === 2, json(verifies));
      t.check('server generated at 1K', t.mockCalls('generateImage').every((c) => c.imageSize === '1K'));

      // Saved photos appear in the portal and on the wall.
      await page.goto(`${t.baseUrl}/portal.html`);
      await page.waitForSelector('#session-code-input', { visible: true });
      await page.type('#session-code-input', t.sessionCode);
      await page.click('#btn-session-code-submit');
      await page.waitForSelector('#screen-gallery.active, #screen-gallery:not([hidden])');
      await page.waitForFunction(() => document.querySelectorAll('#gallery-grid img').length >= 2, { timeout: 10000 })
        .catch(() => {});
      const portalCount = await page.$$eval('#gallery-grid img', (imgs) => imgs.length);
      t.check('portal lists both saved photos', portalCount === 2, `found ${portalCount}`);
      await page.click('#btn-wall');
      await page.waitForFunction(() => {
        const img = document.getElementById('wall-photo');
        return img && img.getAttribute('src') && img.complete && img.naturalWidth > 0;
      }, { timeout: 10000 }).catch(() => {});
      t.check('wall mode shows a photo', await page.$eval('#wall-photo', (img) => Boolean(img.getAttribute('src')) && img.naturalWidth > 0));
      await t.screenshot('wall');
    },
  },

  {
    name: 'identity-off',
    description: 'identity check off: no grading calls, no progress bar, no flags',
    env: { E2E_GEN_DELAYS: '500,1000', E2E_SCORES: '2,2' },
    async run(t) {
      const { page } = t;
      await t.setCredits(5);
      await t.openKiosk();
      await t.openOperatorMenu();
      await page.select('#admin-identity', 'off');
      await t.closeOperatorMenu();
      await t.takePhoto();
      await t.generate();
      t.check('identity level "off" sent', (t.requests.generate[0] || {}).identityCheck === 'off', json(t.requests.generate[0]));
      t.check('photo quality defaults to 2K', (t.requests.generate[0] || {}).imageSize === '2K', json(t.requests.generate[0]));
      await page.waitForFunction(() => document.querySelectorAll('#variant-picker button.variant-option').length === 2, { timeout: 10000 });
      await sleep(1000);
      const s = await t.resultState();
      t.check('no progress bar, flags or warning', !s.checking && !s.warning && s.flagged.every((f) => !f), json(s));
      t.check('AI never asked to grade likeness', t.mockCalls('verifyIdentity').length === 0);
    },
  },

  {
    name: 'result-navigation',
    description: '"Change style" keeps the photo, "Start over" resets',
    env: { E2E_GEN_DELAYS: '300,600' },
    async run(t) {
      const { page } = t;
      await t.setCredits(5);
      await t.openKiosk();
      await t.takePhoto();
      await t.generate('make me an astronaut');
      const labels = await page.evaluate(() => ({
        change: document.getElementById('btn-regenerate').textContent.trim(),
        startOver: document.getElementById('btn-start-over').textContent.trim(),
      }));
      t.check('result buttons are clearly labelled', labels.change === 'Change style' && labels.startOver === 'Start over', json(labels));

      await page.click('#btn-regenerate');
      await page.waitForSelector('#screen-prompt.active');
      t.check('"Change style" keeps the captured photo', await page.$eval('#captured-photo', (img) => Boolean(img.getAttribute('src'))));
      await t.generate('make me a pirate');
      t.check('second generation works', t.requests.generate.length === 2);

      await page.click('#btn-start-over');
      await page.waitForSelector('#screen-attract.active');
      t.check('"Start over" returns to the attract screen', true);
    },
  },

  {
    name: 'generation-failure',
    description: 'a failed generation shows the error screen with working buttons',
    env: { E2E_GEN_FAIL: '1', E2E_GEN_DELAYS: '200,200' },
    async run(t) {
      const { page } = t;
      await t.setCredits(5);
      await t.openKiosk();
      await t.takePhoto();
      await t.generate('make me a knight', { expectScreen: 'error' });
      t.check('error screen shown', true);
      await t.screenshot('error');
      await page.click('#btn-error-back');
      await page.waitForSelector('#screen-prompt.active');
      t.check('"Back to Edit" returns to the prompt', true);
      await t.generate('make me a knight', { expectScreen: 'error' });
      await page.click('#btn-error-start-over');
      await page.waitForSelector('#screen-attract.active');
      t.check('"Start over" from the error screen resets', true);
    },
  },
];
