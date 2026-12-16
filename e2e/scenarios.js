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

      t.check('dance GIF toggle shown (off for this run)', /off$/.test(await page.$eval('#btn-admin-dance', (b) => b.textContent.trim())));
      await page.click('#btn-admin-dance');
      await page.waitForFunction(() => /Applies to every kiosk/.test(document.getElementById('admin-dance-message').textContent), { timeout: 5000 }).catch(() => {});
      t.check('dance countdown defaults to 3 seconds', (await page.$eval('#admin-dance-countdown', (s) => s.value)) === '3');
      await page.select('#admin-dance-countdown', '10');
      await page.waitForFunction(() => /countdown set to 10 seconds\. Applies to every kiosk/.test(document.getElementById('admin-dance-message').textContent), { timeout: 5000 }).catch(() => {});
      t.check('photo countdown defaults to 3 seconds', (await page.$eval('#admin-photo-countdown', (s) => s.value)) === '3');
      await page.select('#admin-photo-countdown', '5');
      await page.waitForFunction(() => /Photo countdown set to 5 seconds\. Applies to every kiosk/.test(document.getElementById('admin-photo-countdown-message').textContent), { timeout: 5000 }).catch(() => {});
      const shared = (await t.api('GET', '/api/kiosk-settings')).body.settings;
      t.check('menu changes are stored on the server', shared.identityCheck === 'strict' && shared.imageSize === '1K' &&
        shared.mirror === false && shared.danceGif === true && shared.danceCountdown === 10 && shared.photoCountdown === 5 && !('camera' in shared), json(shared));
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

      // The photo countdown is its own setting (5s here, dance stays at 10s).
      await t.setCredits(1);
      await page.click('#screen-attract');
      await page.waitForSelector('#screen-camera.active');
      await page.waitForFunction(() => document.getElementById('video').videoWidth > 0, { timeout: 15000 });
      const started = Date.now();
      await page.click('#btn-take-photo');
      await page.waitForFunction(() => document.getElementById('countdown-number').textContent !== '', { timeout: 5000 });
      const first = await page.$eval('#countdown-number', (el) => el.textContent);
      await page.waitForSelector('#screen-prompt.active', { timeout: 20000 });
      const waited = Date.now() - started;
      t.check('photo countdown uses the operator setting (5s)', first === '5' && waited >= 4500 && waited < 9000, json({ first, waited }));
    },
  },

  {
    name: 'shared-settings',
    description: 'settings are per session on the server: a second kiosk loads them and gets changes live',
    async run(t) {
      const { page } = t;
      await t.setSettings({ identityCheck: 'lenient', imageSize: '1K' });
      // A second iPad: its own browser profile, so nothing is shared locally.
      const otherContext = await t.browser.createBrowserContext();
      try {
        await otherContext.overridePermissions(t.baseUrl, ['camera', 'microphone']);
        const other = await otherContext.newPage();
        await other.setViewport({ width: 820, height: 1180 });
        await t.openKiosk(other);
        await t.openOperatorMenu(other);
        const loaded = await other.evaluate(() => ({
          identity: document.getElementById('admin-identity').value,
          size: document.getElementById('admin-image-size').value,
        }));
        t.check('a new kiosk loads the session settings', loaded.identity === 'lenient' && loaded.size === '1K', json(loaded));

        // Change settings on the first kiosk while the second has its menu open.
        await t.openKiosk();
        await t.openOperatorMenu();
        await page.select('#admin-identity', 'strict');
        await page.click('#btn-admin-mirror');
        await page.waitForFunction(() => /Applies to every kiosk/.test(document.getElementById('admin-camera-message').textContent), { timeout: 5000 }).catch(() => {});
        await other.waitForFunction(() => document.getElementById('admin-identity').value === 'strict' &&
          /off$/.test(document.getElementById('btn-admin-mirror').textContent.trim()), { timeout: 5000 }).catch(() => {});
        const live = await other.evaluate(() => ({
          identity: document.getElementById('admin-identity').value,
          mirror: document.getElementById('btn-admin-mirror').textContent.trim(),
          videoMirrored: document.getElementById('video').classList.contains('is-mirrored'),
        }));
        t.check('changes reach the other kiosk live', live.identity === 'strict' && /off$/.test(live.mirror) && !live.videoMirrored, json(live));
        await t.closeOperatorMenu(); 

        // A kiosk that was offline catches up when it reloads.
        await t.setSettings({ imageSize: '2K' });
        await other.reload();
        await other.waitForSelector('#screen-attract.active');
        await t.openOperatorMenu(other);
        t.check('a reloaded kiosk picks up changes', (await other.$eval('#admin-image-size', (s) => s.value)) === '2K');
        await t.screenshot('first-kiosk');
      } finally {
        await otherContext.close().catch(() => {});
      }
    },
  },

  {
    name: 'dance-gif',
    description: 'loading screen films a dance; the boomerang GIF is offered, saved and shown in portal + wall',
    env: { E2E_GEN_DELAYS: '1000,2000', E2E_SCORES: '9,9' },
    settings: { danceGif: true, danceCountdown: 5 },
    async run(t) {
      const { page } = t;
      await t.setCredits(1);
      await t.openKiosk();
      await t.takePhoto();
      await page.$eval('#prompt-input', (el) => { el.value = ''; });
      await page.type('#prompt-input', 'make me a disco star');
      const started = Date.now();
      await page.click('#btn-generate');
      await page.waitForSelector('#screen-loading.active');
      await page.waitForSelector('#dance-ask:not([hidden])', { timeout: 3000 }).catch(() => {});
      const ask = await page.evaluate(() => ({
        question: document.getElementById('dance-ask').textContent.replace(/\s+/g, ' ').trim(),
        counting: document.getElementById('dance-count').textContent,
        rec: !document.getElementById('dance-rec').hidden,
      }));
      t.check('asks first whether they want a dance video (nothing recording yet)',
        /boomerang dance video/i.test(ask.question) && /Yes/.test(ask.question) && /No thanks/.test(ask.question) && ask.counting === '' && !ask.rec, json(ask));
      await t.screenshot('ask');
      // Answer late on purpose: the photos (1s) are already ready (last call).
      await page.waitForFunction(() => /photo is ready/i.test(document.getElementById('dance-status').textContent), { timeout: 8000 }).catch(() => {});
      t.check('a late Yes is still accepted after the photos are ready', !(await page.$eval('#dance-ask', (el) => el.hidden)));
      await page.click('#btn-dance-yes');
      const answered = Date.now();
      await page.waitForFunction(() => !document.getElementById('dance').hidden && /\d/.test(document.getElementById('dance-count').textContent), { timeout: 3000 }).catch(() => {});
      const loading = await page.evaluate(() => ({
        dance: !document.getElementById('dance').hidden,
        title: document.querySelector('.dance-title').textContent,
        sub: document.querySelector('.dance-sub').textContent,
        label: document.querySelector('.dance-count-label').textContent,
        badge: document.querySelector('.dance-badge').textContent,
        count: document.getElementById('dance-count').textContent,
      }));
      t.check('screen says it is a dance video, not another photo',
        loading.dance && /DANCE VIDEO/.test(loading.title) && /not another photo/i.test(loading.sub) && /VIDEO/.test(loading.badge), json(loading));
      t.check('countdown uses the operator setting (5s)', /Dance video starts in/i.test(loading.label) && loading.count === '5', json(loading));
      await sleep(2200);
      const statusAfterYes = await page.$eval('#dance-status', (el) => el.textContent);
      t.check('after a late Yes the last-call countdown is gone', !/photo is ready|Showing it in/i.test(statusAfterYes), statusAfterYes);
      await t.screenshot('countdown');
      await page.waitForSelector('#dance-rec:not([hidden])', { timeout: 8000 }).catch(() => {});
      await sleep(1500);
      const rec = await page.evaluate(() => ({
        rec: document.getElementById('dance-rec').textContent,
        ring: document.getElementById('dance-stage').classList.contains('is-recording'),
        countdownHidden: document.getElementById('dance-countdown').hidden,
        progress: !document.getElementById('dance-progress').hidden && parseFloat(document.getElementById('dance-progress-bar').style.width) > 0,
        timer: !document.getElementById('dance-timer').hidden ? document.getElementById('dance-timer').textContent.replace(/\s+/g, ' ').trim() : null,
      }));
      t.check('recording is unmistakable (REC DANCE VIDEO, red ring, progress)', /DANCE VIDEO/.test(rec.rec) && rec.ring && rec.countdownHidden && rec.progress, json(rec));
      t.check('recording shows the seconds left', /^[1-4] seconds ?left$/.test(rec.timer || ''), json(rec));
      await t.screenshot('recording');
      await page.waitForSelector('#dance-done:not([hidden])', { timeout: 8000 }).catch(() => {});
      const done = await page.evaluate(() => ({
        done: !document.getElementById('dance-done').hidden ? document.getElementById('dance-done').textContent.replace(/\s+/g, ' ').trim() : null,
        timerHidden: document.getElementById('dance-timer').hidden,
        recHidden: document.getElementById('dance-rec').hidden,
      }));
      t.check('the end of the video is announced (DONE, stop dancing)', /DONE/.test(done.done || '') && /stop dancing/i.test(done.done) && done.timerHidden && done.recHidden, json(done));
      await t.screenshot('done');
      await page.waitForSelector('#screen-result.active', { timeout: 30000 });
      const waited = Date.now() - answered;
      t.check('result waits for the dance to finish', waited >= 9500, `${waited}ms (since Yes; ${Date.now() - started}ms total)`);
      t.check('server told about the dance', (t.requests.generate[0] || {}).danceGif === true, json(t.requests.generate[0]));

      await page.waitForSelector('#variant-picker button.variant-option.is-gif', { timeout: 20000 }).catch(() => {});
      const options = await page.$$eval('#variant-picker button.variant-option', (els) => els.map((b) => ({
        gif: b.classList.contains('is-gif'),
        label: b.getAttribute('aria-label'),
      })));
      t.check('two AI photos plus the dance GIF, GIF last', options.length === 3 && options[2].gif && !options[0].gif && !options[1].gif, json(options));
      t.check('picker selection stays on the first photo', await page.$eval('#variant-picker button.variant-option', (b) => b.classList.contains('is-selected')));

      await page.click('#variant-picker button.variant-option.is-gif');
      const gif = await page.evaluate(() => {
        const img = document.getElementById('result-photo');
        const bytes = atob(img.src.split(',')[1] || '');
        return {
          isGif: img.src.startsWith('data:image/gif;base64,R0lGOD'),
          kb: Math.round(bytes.length / 1024),
          frames: (bytes.match(/\x21\xf9\x04/g) || []).length,
          // Frame delay (centiseconds) from the first graphic control block.
          delayCs: (() => {
            const i = bytes.indexOf('\x21\xf9\x04');
            return i < 0 ? 0 : bytes.charCodeAt(i + 4) + bytes.charCodeAt(i + 5) * 256;
          })(),
          staged: document.getElementById('result-stage').classList.contains('is-gif'),
          compare: !document.getElementById('compare-handle').hidden,
        };
      });
      t.check('GIF shown full size with no compare slider', gif.isGif && gif.staged && !gif.compare, json(gif));
      t.check('GIF is a boomerang under 9 MB', gif.frames >= 40 && gif.kb > 0 && gif.kb < 9 * 1024, json(gif));
      t.check('boomerang plays 2.5x fast (4cs per 10fps frame)', gif.delayCs === 4 || gif.delayCs === 8, json(gif));
      await t.screenshot('gif-selected');

      const gifError = await t.save();
      t.check('GIF saves', gifError === '', gifError);
      await page.click('#btn-save-modal-close');
      await page.click('#variant-picker button.variant-option:nth-child(1)');
      const photoError = await t.save();
      t.check('an AI photo still saves after the GIF', photoError === '', photoError);
      await page.click('#btn-save-modal-close');

      const photos = (await t.api('GET', '/api/photos')).body;
      const list = Array.isArray(photos) ? photos : (photos && (photos.photos || photos.items)) || [];
      const types = [];
      for (const p of list) {
        const res = await fetch(`${t.baseUrl}/${p.id}/image`);
        types.push(res.headers.get('content-type'));
      }
      t.check('server stored the GIF and the photo', types.length === 2 && types.some((ct) => /image\/gif/.test(ct)), json(types));

      await page.goto(`${t.baseUrl}/portal.html`);
      await page.waitForSelector('#session-code-input', { visible: true });
      await page.type('#session-code-input', t.sessionCode);
      await page.click('#btn-session-code-submit');
      await page.waitForFunction(() => document.querySelectorAll('#gallery-grid img').length >= 2, { timeout: 10000 }).catch(() => {});
      t.check('portal lists the GIF and the photo', (await page.$$eval('#gallery-grid img', (imgs) => imgs.filter((i) => i.naturalWidth > 0).length)) === 2);
      await page.click('#btn-wall');
      await page.waitForFunction(() => {
        const img = document.getElementById('wall-photo');
        return img && img.getAttribute('src') && img.complete && img.naturalWidth > 0;
      }, { timeout: 10000 }).catch(() => {});
      t.check('wall mode shows a photo', await page.$eval('#wall-photo', (img) => img.naturalWidth > 0));
    },
  },
  {
    name: 'dance-gif-cancel',
    description: 'a failed generation stops the dance; "Back to Edit" leaves no recording running',
    env: { E2E_GEN_FAIL: '1', E2E_GEN_DELAYS: '200,200' },
    settings: { danceGif: true },
    async run(t) {
      const { page } = t;
      await t.setCredits(5);
      await t.openKiosk();
      await t.takePhoto();
      await t.generate('make me a knight', { expectScreen: 'error' });
      const state = await page.evaluate(() => ({
        hidden: document.getElementById('dance').hidden,
        rec: !document.getElementById('dance-rec').hidden,
      }));
      t.check('dance stopped on failure', state.hidden && !state.rec, json(state));
      await page.click('#btn-error-back');
      await page.waitForSelector('#screen-prompt.active');
      await sleep(1500);
      t.check('no countdown continues on the prompt screen', (await page.$eval('#dance-count', (el) => el.textContent)) === '');
    },
  },
  {
    name: 'dance-kept-on-failure',
    description: 'a generation that fails mid-dance keeps the dance GIF; the retry offers it with the new photos',
    env: { E2E_GEN_FAIL_CALLS: '2', E2E_GEN_DELAYS: '3000,3000' },
    settings: { danceGif: true, danceCountdown: 3 },
    async run(t) {
      const { page } = t;
      await t.setCredits(5);
      await t.openKiosk();
      await t.takePhoto();
      await page.$eval('#prompt-input', (el) => { el.value = ''; });
      await page.type('#prompt-input', 'make me a rock star');
      await page.click('#btn-generate');
      await page.waitForSelector('#dance-ask:not([hidden])', { timeout: 3000 });
      await page.click('#btn-dance-yes');
      const started = Date.now();
      await page.waitForSelector('#screen-error.active', { timeout: 30000 });
      const waited = Date.now() - started;
      t.check('the failure waits for the dance to finish (not cut short)', waited >= 7500, json({ waited }));
      const kept = await page.$eval('#error-dance-kept', (el) => (el.hidden ? '' : el.textContent));
      t.check('error screen says the dance video is kept', /dance video is safe/i.test(kept), kept);
      await t.screenshot('error');
      await page.click('#btn-error-back');
      await page.waitForSelector('#screen-prompt.active');
      await page.click('#btn-generate');
      await page.waitForSelector('#screen-loading.active');
      await sleep(500);
      const asked = await page.$eval('#dance', (el) => !el.hidden);
      t.check('the retry does not ask to dance again', !asked);
      await page.waitForSelector('#screen-result.active', { timeout: 20000 });
      await page.waitForSelector('#variant-picker button.variant-option.is-gif', { timeout: 5000 }).catch(() => {});
      const gif = await page.$('#variant-picker button.variant-option.is-gif');
      t.check('the kept dance GIF is offered with the new photos', Boolean(gif));
      if (gif) {
        await page.click('#variant-picker button.variant-option.is-gif');
        const error = await t.save();
        t.check('the kept dance GIF can be saved', !error, error);
      }
    },
  },
  {
    name: 'start-over-keep-dance',
    description: '"Start over" with a dance GIF asks to keep it; kept = next turn skips the dance and shows it while loading; fresh = asks again',
    env: { E2E_GEN_DELAYS: '2500,2500' },
    settings: { danceGif: true, danceCountdown: 3 },
    async run(t) {
      const { page } = t;
      const shoot = async () => {
        await page.waitForSelector('#screen-camera.active', { timeout: 5000 });
        await page.waitForFunction(() => document.getElementById('video').readyState >= 2, { timeout: 15000 });
        await page.click('#btn-take-photo');
        await page.waitForSelector('#screen-prompt.active', { timeout: 15000 });
        await page.$eval('#prompt-input', (el) => { el.value = ''; });
        await page.type('#prompt-input', 'make me a rock star');
        await page.click('#btn-generate');
        await page.waitForSelector('#screen-loading.active');
      };
      const gifOffered = async () => {
        await page.waitForSelector('#screen-result.active', { timeout: 30000 });
        return Boolean(await page.waitForSelector('#variant-picker button.variant-option.is-gif', { timeout: 15000 }).catch(() => null));
      };
      await t.setCredits(9);
      await t.openKiosk();
      await t.takePhoto();
      await page.$eval('#prompt-input', (el) => { el.value = ''; });
      await page.type('#prompt-input', 'make me a rock star');
      await page.click('#btn-generate');
      await page.waitForSelector('#dance-ask:not([hidden])', { timeout: 3000 });
      await page.click('#btn-dance-yes');
      t.check('first turn: dance GIF in the results', await gifOffered());

      await page.click('#btn-start-over');
      await page.waitForSelector('#start-over-modal:not([hidden])', { timeout: 2000 });
      await t.screenshot('ask');
      await page.click('#btn-start-over-cancel');
      const cancelled = await page.evaluate(() => document.getElementById('start-over-modal').hidden && document.getElementById('screen-result').classList.contains('active'));
      t.check('Cancel stays on the results', cancelled);

      await page.click('#btn-start-over');
      await page.waitForSelector('#start-over-modal:not([hidden])', { timeout: 2000 });
      await page.click('#btn-start-over-keep');
      await shoot();
      await sleep(700);
      const loading = await page.evaluate(() => ({
        dance: !document.getElementById('dance').hidden,
        kept: document.getElementById('magic-kept').hidden ? '' : document.getElementById('magic-kept').textContent,
        gif: document.getElementById('screen-loading').classList.contains('is-kept-gif'),
        src: document.getElementById('magic-photo').src.slice(0, 14),
      }));
      t.check('kept: no dance question, the kept dance video plays with a notice', !loading.dance && /dance video is kept/i.test(loading.kept) && loading.gif && loading.src === 'data:image/gif', json(loading));
      await t.screenshot('kept-loading');
      t.check('kept: the dance GIF is offered again', await gifOffered());
      await page.click('#variant-picker button.variant-option.is-gif');
      const error = await t.save();
      t.check('kept: the dance GIF can be saved', !error, error);
      await page.click('#btn-save-modal-close');
      await page.waitForSelector('#save-modal', { hidden: true, timeout: 3000 }).catch(() => {});

      await page.click('#btn-start-over');
      await page.waitForSelector('#start-over-modal:not([hidden])', { timeout: 2000 });
      await page.click('#btn-start-over-fresh');
      await shoot();
      const asked = await page.waitForSelector('#dance-ask:not([hidden])', { timeout: 3000 }).then(() => true, () => false);
      t.check('fresh: asks to dance again', asked);
    },
  },
  {
    name: 'result-nudge',
    description: 'unopened second photo / dance GIF: the save dialog mentions them, and after a while the result screen nudges',
    env: { E2E_GEN_DELAYS: '500,1500', E2E_SCORES: '9,9' },
    async run(t) {
      const { page } = t;
      const ready = () => page.waitForSelector('#variant-picker button.variant-option:nth-child(2):not(.is-pending)', { timeout: 10000 });
      const state = () => page.evaluate(() => ({
        banner: document.getElementById('result-more').hidden ? '' : document.getElementById('result-more').textContent,
        nudged: [...document.querySelectorAll('#variant-picker button.variant-option')].map((b) => b.classList.contains('is-nudge')),
        selected: [...document.querySelectorAll('#variant-picker button.variant-option')].findIndex((b) => b.classList.contains('is-selected')),
      }));
      await t.setCredits(3);
      await t.openKiosk();
      await t.takePhoto();
      await t.generate('make me a cowboy');
      await ready();
      t.check('no nudge straight away', !(await state()).banner, json(await state()));
      const error = await t.save();
      t.check('first photo saved', !error, error);
      const more = await page.evaluate(() => ({
        text: document.getElementById('save-more').hidden ? '' : document.getElementById('save-more').textContent,
        button: !document.getElementById('btn-save-see-more').hidden,
      }));
      t.check('save dialog mentions the unopened photo', /1 more photo/.test(more.text) && more.button, json(more));
      await page.click('#btn-save-see-more');
      await page.waitForSelector('#save-modal', { hidden: true });
      t.check('"See my other photos" opens the second photo', (await state()).selected === 1, json(await state()));

      await page.click('#btn-regenerate');
      await page.waitForSelector('#screen-prompt.active');
      await t.generate('make me a pirate');
      await ready();
      await sleep(10500);
      const nudge = await state();
      t.check('after a while the unseen photo is nudged', /You also have 1 more photo/.test(nudge.banner) && nudge.nudged[1] && !nudge.nudged[0], json(nudge));
      await t.screenshot('nudge');
      await page.setViewport({ width: 820, height: 1050 });
      await sleep(400);
      const fit = await page.evaluate(() => ({ vh: innerHeight, save: Math.round(document.getElementById('btn-save').getBoundingClientRect().bottom), hint: document.getElementById('result-extras-hint').hidden }));
      t.check('with the banner, Save still fits on an iPad Safari screen', fit.save <= fit.vh && fit.hint, json(fit));
      await page.setViewport({ width: 820, height: 1180 });
      await sleep(300);
      await page.click('#result-more');
      const after = await state();
      t.check('tapping the banner shows it and the nudge stops', after.selected === 1 && !after.banner && !after.nudged.some(Boolean), json(after));
    },
  },
  {
    name: 'still-there-see-more',
    description: '"Show me" on the Still there? warning opens the unopened photo',
    env: { E2E_GEN_DELAYS: '300,600', E2E_SCORES: '9,9' },
    async run(t) {
      const { page } = t;
      await t.setCredits(2);
      await t.openKiosk();
      await t.takePhoto();
      await t.generate('make me a cowboy');
      await page.waitForSelector('#variant-picker button.variant-option:nth-child(2):not(.is-pending)', { timeout: 10000 });
      // Same as the 75 s idle warning, without waiting for it.
      await page.evaluate(() => {
        document.getElementById('still-there-more').hidden = false;
        document.getElementById('btn-still-see-more').hidden = false;
        document.getElementById('still-there-modal').hidden = false;
      });
      await page.click('#btn-still-see-more');
      await sleep(300);
      const st = await page.evaluate(() => ({
        modal: !document.getElementById('still-there-modal').hidden,
        selected: [...document.querySelectorAll('#variant-picker button.variant-option')].findIndex((b) => b.classList.contains('is-selected')),
      }));
      t.check('"Show me" closes the warning and opens the second photo', !st.modal && st.selected === 1, json(st));
    },
  },
  {
    name: 'dance-choice',
    description: '"No thanks" shows the transforming-photo loading screen; no answer in time just shows the photos',
    env: { E2E_GEN_DELAYS: '2500,3000' },
    settings: { danceGif: true },
    async run(t) {
      const { page } = t;
      await t.setCredits(5);
      await t.openKiosk();
      await t.takePhoto();
      await page.$eval('#prompt-input', (el) => { el.value = ''; });
      await page.type('#prompt-input', 'make me a pilot');
      await page.click('#btn-generate');
      await page.waitForSelector('#dance-ask:not([hidden])', { timeout: 3000 });
      await page.click('#btn-dance-no');
      await sleep(300);
      const declined = await page.evaluate(() => ({
        loading: document.getElementById('screen-loading').classList.contains('active'),
        dance: !document.getElementById('dance').hidden,
        dancing: document.getElementById('screen-loading').classList.contains('is-dancing'),
        magic: getComputedStyle(document.getElementById('magic')).display !== 'none',
      }));
      t.check('"No thanks" switches to the loading screen with their photo transforming', declined.loading && !declined.dance && !declined.dancing && declined.magic, json(declined));
      await t.screenshot('declined');
      await page.waitForSelector('#screen-result.active', { timeout: 15000 });
      await sleep(500);
      const noGif = await page.$$eval('#variant-picker button.variant-option', (els) => els.map((b) => b.className));
      t.check('no dance GIF offered after "No thanks"', !noGif.some((c) => /is-gif/.test(c)), json(noGif));
      t.check('server still told the dance was offered', (t.requests.generate[0] || {}).danceGif === true, json(t.requests.generate[0]));

      // Second round: nobody answers.
      await page.click('#btn-regenerate');
      await page.waitForSelector('#screen-prompt.active');
      const started = Date.now();
      await page.click('#btn-generate');
      await page.waitForSelector('#dance-ask:not([hidden])', { timeout: 3000 });
      await page.waitForFunction(() => /photo is ready/i.test(document.getElementById('dance-status').textContent), { timeout: 8000 }).catch(() => {});
      const lastCall = await page.evaluate(() => ({
        status: document.getElementById('dance-status').textContent,
        asking: !document.getElementById('dance-ask').hidden,
      }));
      t.check('photos ready: the question stays up with a countdown', lastCall.asking && /Showing it in [1-5]/.test(lastCall.status), json(lastCall));
      await t.screenshot('last-call');
      await page.waitForSelector('#screen-result.active', { timeout: 15000 });
      const waited = Date.now() - started;
      await sleep(500);
      const unanswered = await page.evaluate(() => ({
        dance: !document.getElementById('dance').hidden,
        gif: [...document.querySelectorAll('#variant-picker button.variant-option')].some((b) => b.classList.contains('is-gif')),
        count: document.getElementById('dance-count').textContent,
      }));
      t.check('no answer: photos show after a short last call', waited >= 7000 && waited < 11000 && !unanswered.dance && !unanswered.gif && unanswered.count === '', json({ waited, ...unanswered }));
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
      await page.waitForSelector('#screen-camera.active', { timeout: 5000 }).catch(() => {});
      const next = await page.evaluate(() => ({
        camera: document.getElementById('screen-camera').classList.contains('active'),
        attract: document.getElementById('screen-attract').classList.contains('active'),
        prompt: document.getElementById('prompt-input').value,
        captured: document.getElementById('captured-photo').getAttribute('src') || '',
      }));
      t.check('"Start over" goes straight to the camera for the next photo', next.camera && !next.attract, json(next));
      t.check('"Start over" clears the previous attendee', next.prompt === '' && !next.captured.startsWith('data:'), json(next));
      await page.waitForFunction(() => document.getElementById('video').videoWidth > 0, { timeout: 15000 }).catch(() => {});
      await sleep(1000);
      t.check('camera is live and stays on the camera screen', await page.evaluate(() =>
        document.getElementById('screen-camera').classList.contains('active') && document.getElementById('video').videoWidth > 0));
    },
  },
  {
    name: 'save-spinner',
    description: 'Save shows a spinner while the photo uploads, then goes back to "Save"',
    async run(t) {
      const { page } = t;
      await t.setCredits(1);
      await t.openKiosk();
      await t.takePhoto();
      await t.generate('make me an astronaut');
      // Make the upload slow enough to see the busy state.
      await page.evaluate(() => {
        const realFetch = window.fetch;
        window.fetch = async (url, options) => {
          if (url === '/api/photos' && options && options.method === 'POST') await new Promise((r) => setTimeout(r, 2000));
          return realFetch(url, options);
        };
      });
      const button = () => page.$eval('#btn-save', (b) => ({
        text: b.textContent.trim(),
        spinner: Boolean(b.querySelector('.btn-spinner')),
        saving: b.classList.contains('is-saving'),
        disabled: b.disabled,
        opacity: getComputedStyle(b).opacity,
      }));
      await page.click('#btn-save');
      await sleep(500);
      const busy = await button();
      t.check('Save shows a spinner and "Saving…" while uploading', busy.spinner && busy.saving && busy.disabled && busy.text === 'Saving…' && busy.opacity === '1', json(busy));
      await t.screenshot('saving');
      await page.waitForSelector('#save-qr svg, #save-qr img', { timeout: 15000 });
      const done = await button();
      t.check('button goes back to "Save" when the save finishes', !done.spinner && !done.saving && !done.disabled && done.text === 'Save', json(done));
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
      await page.waitForSelector('#screen-camera.active', { timeout: 5000 }).catch(() => {});
      t.check('"Start over" from the error screen goes to the camera', await page.$eval('#screen-camera', (el) => el.classList.contains('active')));
    },
  },
  {
    name: 'wall-spotlight',
    description: 'a just-saved photo stays on the wall until the kiosk starts over, then the rotation resumes',
    async run(t) {
      const { page } = t;
      const photoIds = async () => {
        const body = (await t.api('GET', '/api/photos')).body || {};
        return (body.photos || []).map((p) => p.id);
      };
      const wallId = (wall) => wall.$eval('#wall-photo', (img) => img.getAttribute('src') || '');
      await t.setCredits(2);
      await t.openKiosk();
      await t.takePhoto();
      await t.generate('make me an astronaut');
      t.check('first photo saves', (await t.save()) === '');
      await page.click('#btn-save-modal-close');
      const [firstId] = await photoIds();

      const wallContext = await t.browser.createBrowserContext();
      try {
        const wall = await wallContext.newPage();
        await wall.setViewport({ width: 1280, height: 720 });
        await wall.goto(`${t.baseUrl}/portal.html`);
        await wall.waitForSelector('#session-code-input', { visible: true });
        await wall.type('#session-code-input', t.sessionCode);
        await wall.click('#btn-session-code-submit');
        await wall.waitForSelector('#gallery-grid img', { timeout: 10000 });
        await wall.click('#btn-wall');
        await wall.waitForFunction((id) => (document.getElementById('wall-photo').getAttribute('src') || '').includes(id), { timeout: 10000 }, firstId).catch(() => {});
        t.check('wall opens on the photo the attendee is still looking at', (await wallId(wall)).includes(firstId), await wallId(wall));

        await page.waitForFunction(() => document.querySelectorAll('#variant-picker button.variant-option:not(.is-pending)').length >= 2, { timeout: 20000 });
        await page.click('#variant-picker button.variant-option:nth-child(2)');
        t.check('second photo saves', (await t.save()) === '');
        await page.click('#btn-save-modal-close');
        const secondId = (await photoIds()).find((id) => id !== firstId);
        await wall.waitForFunction((id) => (document.getElementById('wall-photo').getAttribute('src') || '').includes(id), { timeout: 8000 }, secondId).catch(() => {});
        const shown = { src: await wallId(wall), badge: await wall.$eval('#wall-badge', (b) => !b.hidden) };
        t.check('the newly saved photo jumps onto the wall with the badge', shown.src.includes(secondId) && shown.badge, json(shown));
        await t.screenshot('wall-kiosk');
        await wall.screenshot({ path: require('path').join(__dirname, 'output', 'wall-spotlight-wall.png') });

        await sleep(15000);
        t.check('it stays up while the attendee is on the result screen (15s)', (await wallId(wall)).includes(secondId), await wallId(wall));

        await page.click('#btn-start-over');
        const released = Date.now();
        await wall.waitForFunction((id) => !(document.getElementById('wall-photo').getAttribute('src') || '').includes(id), { timeout: 15000 }, secondId).catch(() => {});
        const after = Date.now() - released;
        t.check('after Start over the wall goes back to the rotation', !(await wallId(wall)).includes(secondId) && after < 12000, `${after}ms`);
      } finally {
        await wallContext.close();
      }
    },
  },
  {
    name: 'kiosk-fit',
    description: 'prompt screen fits iPad Safari without scrolling; loading shows the photo "transforming"; preview names the live camera',
    env: { E2E_GEN_DELAYS: '9000,9000' },
    async run(t) {
      const { page } = t;
      await t.setCredits(1);
      await t.openKiosk();
      await t.takePhoto();
      const fits = async (label) => {
        const m = await page.evaluate(() => {
          const box = (id) => document.getElementById(id).getBoundingClientRect();
          const root = document.scrollingElement || document.documentElement;
          return { vh: innerHeight, scrollH: root.scrollHeight, presetsTop: Math.round(box('preset-section').top), generateBottom: Math.round(box('btn-generate').bottom), photo: Math.round(box('captured-photo').height) };
        });
        t.check(`${label}: styles and Continue visible without scrolling`, m.scrollH <= m.vh + 1 && m.generateBottom <= m.vh && m.presetsTop < m.vh && m.photo >= 160, json(m));
      };
      for (const [label, width, height] of [['portrait Safari', 820, 1050], ['landscape Safari', 1180, 700]]) {
        await page.setViewport({ width, height });
        await sleep(400);
        await fits(label);
      }
      await t.screenshot('prompt-landscape');
      await page.setViewport({ width: 820, height: 1050 });
      await sleep(300);

      await page.type('#prompt-input', 'make me a wizard');
      await page.click('#btn-generate');
      await page.waitForSelector('#screen-loading.active');
      await sleep(300);
      const magic = await page.evaluate(() => {
        const box = document.getElementById('magic').getBoundingClientRect();
        return {
          on: document.getElementById('screen-loading').classList.contains('is-magic'),
          visible: box.width > 100 && box.bottom <= innerHeight,
          photo: document.getElementById('magic-photo').src.startsWith('data:image/'),
          status: document.getElementById('magic-status').textContent,
        };
      });
      t.check('loading shows their own photo with the AI-magic effect', magic.on && magic.visible && magic.photo && /…$/.test(magic.status), json(magic));
      await t.screenshot('loading-magic');
      await sleep(3700);
      const next = await page.$eval('#magic-status', (el) => el.textContent);
      t.check('status line moves on while waiting', next && next !== magic.status, json({ first: magic.status, next }));
      await page.waitForSelector('#screen-result.active', { timeout: 20000 });
      const off = await page.$eval('#screen-loading', (el) => el.classList.contains('is-magic'));
      t.check('effect stops once the result shows', !off);

      await page.setViewport({ width: 820, height: 1180 });
      await t.openOperatorMenu();
      const live = await page.waitForFunction(() => /^Live camera: ./.test(document.getElementById('admin-preview-live').textContent), { timeout: 10000 }).then(() => true).catch(() => false);
      t.check('operator preview names the camera that is actually live', live, await page.$eval('#admin-preview-live', (el) => el.textContent));
    },
  },
];
