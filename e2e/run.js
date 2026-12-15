'use strict';

// End-to-end regression suite for the kiosk. For every scenario it boots a
// fresh server (e2e/mock-server.js: real server, fake AI) with its own data
// dir, drives the kiosk in a headless Chromium browser (Edge or Chrome) with
// a fake camera, and checks the UI. See "Regression tests" in README.md.
//
//   npm run test:e2e                      # all scenarios
//   npm run test:e2e -- --only progressive  # scenarios whose name matches
//   npm run test:e2e -- --headed          # watch it run
//
// Set E2E_BROWSER to a Chrome/Edge/Chromium executable if none is found.
// Screenshots land in e2e/output/ (git-ignored).
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const scenarios = require('./scenarios');

const OUTPUT_DIR = path.join(__dirname, 'output');
const SESSION_CODE = 'demo';
const PIN = '1234';

const BROWSER_CANDIDATES = [
  process.env.E2E_BROWSER,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/microsoft-edge',
].filter(Boolean);

function parseArgs(argv) {
  const args = { only: null, headed: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--only') args.only = argv[(i += 1)];
    else if (argv[i] === '--headed') args.headed = true;
  }
  return args;
}

function findBrowser() {
  const found = BROWSER_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error('No Chrome/Edge/Chromium found. Set E2E_BROWSER to its executable path.');
  }
  return found;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startServer(env) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'create-me-e2e-'));
  const logs = [];
  const child = spawn(process.execPath, [path.join(__dirname, 'mock-server.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      SESSION_CODES: `${SESSION_CODE}:1`,
      SESSION_CODE: '',
      OPERATOR_PIN: PIN,
      CREDITS_BUCKET: '',
      NODE_ENV: 'test',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let buffered = '';
  const onData = (data) => {
    buffered += data.toString();
    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop();
    logs.push(...lines);
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  const baseUrl = `http://127.0.0.1:${port}`;

  const stop = async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  };

  for (let i = 0; i < 100; i += 1) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return { baseUrl, logs, stop };
    } catch {
      // not listening yet
    }
    await sleep(100);
  }
  await stop();
  throw new Error(`Server did not start:\n${logs.join('\n')}`);
}

// Mock calls logged by e2e/mock-server.js ("MOCK <name> <json>").
function mockCalls(logs, name) {
  const prefix = `MOCK ${name} `;
  return logs.filter((line) => line.startsWith(prefix)).map((line) => JSON.parse(line.slice(prefix.length)));
}

// Helpers shared by scenarios; `t` is bound to one scenario run.
function createContext({ page, browser, baseUrl, logs, name, results }) {
  const t = {
    page,
    browser,
    baseUrl,
    sessionCode: SESSION_CODE,
    pin: PIN,
    requests: { generate: [], status: 0 },
    mockCalls: (callName) => mockCalls(logs, callName),
    check(label, ok, detail = '') {
      results.push({ scenario: name, label, ok: Boolean(ok), detail });
      console.log(`  ${ok ? 'PASS' : 'FAIL'} ${label}${detail && !ok ? ` — ${detail}` : ''}`);
    },
    async screenshot(label) {
      fs.mkdirSync(OUTPUT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(OUTPUT_DIR, `${name}-${label}.png`) });
    },
    async api(method, url, body) {
      const res = await fetch(`${baseUrl}${url}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Session-Code': SESSION_CODE },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    async setCredits(remaining) {
      const res = await t.api('POST', '/api/operator/credits', { pin: PIN, remaining });
      if (res.status !== 200) throw new Error(`Setting credits failed: ${res.status}`);
    },
    // Shared operator settings for the session (what the operator menu saves).
    async setSettings(settings) {
      const res = await t.api('POST', '/api/operator/settings', { pin: PIN, settings });
      if (res.status !== 200) throw new Error(`Setting kiosk settings failed: ${res.status}`);
      return res.body.settings;
    },
    // Opens the kiosk and enters the session code; ends on the attract screen.
    async openKiosk(target = page) {
      await target.goto(baseUrl);
      await target.waitForSelector('#session-code-input', { visible: true });
      await target.type('#session-code-input', SESSION_CODE);
      await target.click('#btn-session-code-submit');
      await target.waitForSelector('#screen-attract.active');
    },
    async openOperatorMenu(target = page) {
      for (let i = 0; i < 5; i += 1) await target.click('#operator-hotspot');
      await target.waitForSelector('#pin-modal:not([hidden])');
      for (const key of PIN) await target.click(`.pin-key[data-key="${key}"]`);
      await target.click('.pin-key[data-key="ok"]');
      await target.waitForSelector('#admin-modal:not([hidden])');
    },
    async closeOperatorMenu() {
      await page.click('#btn-admin-close');
      await page.waitForSelector('#admin-modal', { hidden: true });
    },
    // Attract → camera → take photo; ends on the prompt screen.
    async takePhoto() {
      await page.click('#screen-attract');
      await page.waitForSelector('#screen-camera.active');
      await page.waitForFunction(() => {
        const video = document.getElementById('video');
        return video && video.readyState >= 2 && video.videoWidth > 0;
      }, { timeout: 15000 });
      await page.click('#btn-take-photo');
      await page.waitForSelector('#screen-prompt.active', { timeout: 15000 });
    },
    // Types a prompt and taps Generate; resolves with ms until the result screen.
    async generate(prompt = 'make me a cowboy', { expectScreen = 'result', timeout = 20000 } = {}) {
      await page.$eval('#prompt-input', (el) => { el.value = ''; });
      await page.type('#prompt-input', prompt);
      const started = Date.now();
      await page.click('#btn-generate');
      await page.waitForSelector(`#screen-${expectScreen}.active`, { timeout });
      return Date.now() - started;
    },
    resultState() {
      return page.evaluate(() => {
        const options = [...document.querySelectorAll('#variant-picker button.variant-option')];
        return {
          options: options.length,
          pending: document.querySelectorAll('#variant-picker .variant-option.is-pending').length,
          flagged: options.map((b) => b.classList.contains('is-flagged')),
          selected: options.map((b) => b.classList.contains('is-selected')),
          checking: !document.getElementById('result-identity-checking').hidden,
          warning: !document.getElementById('result-identity-warning').hidden,
        };
      });
    },
    // Taps Save and waits for the QR (or an error). Returns the error text, '' on success.
    async save() {
      await page.click('#btn-save');
      await page.waitForFunction(
        () => document.querySelector('#save-qr svg, #save-qr img') || !document.getElementById('save-error').hidden,
        { timeout: 15000 },
      );
      const error = await page.$eval('#save-error', (el) => (el.hidden ? '' : el.textContent.trim()));
      return error;
    },
  };
  return t;
}

async function runScenario(browser, scenario, results) {
  console.log(`\n▶ ${scenario.name} — ${scenario.description}`);
  const server = await startServer(scenario.env || {});
  const context = await browser.createBrowserContext();
  await context.overridePermissions(server.baseUrl, ['camera', 'microphone']);
  const page = await context.newPage();
  await page.setViewport({ width: 820, height: 1180 });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  const consoleLines = [];
  page.on('console', (msg) => consoleLines.push(`[console.${msg.type()}] ${msg.text()}`));
  const t = createContext({ page, browser, baseUrl: server.baseUrl, logs: server.logs, name: scenario.name, results });
  page.on('request', (req) => {
    if (req.url().endsWith('/api/generate')) t.requests.generate.push(JSON.parse(req.postData() || '{}'));
    if (req.url().endsWith('/api/generate/status')) t.requests.status += 1;
  });
  try {
    // The dance GIF adds ~8s before every result, so scenarios that aren't
    // about it turn it off (scenario.settings can override).
    await t.setSettings({ danceGif: false, ...(scenario.settings || {}) });
    await scenario.run(t);
    t.check('no page errors', pageErrors.length === 0, pageErrors.join(' | '));
  } catch (err) {
    t.check('scenario completed', false, err.stack || String(err));
    await t.screenshot('failure').catch(() => {});
    console.log([...consoleLines.slice(-10), ...server.logs.slice(-30)].map((line) => `    | ${line}`).join('\n'));
  } finally {
    await context.close().catch(() => {});
    await server.stop();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const selected = scenarios.filter((s) => !args.only || s.name.includes(args.only));
  if (!selected.length) throw new Error(`No scenario matches "${args.only}".`);

  const puppeteer = require('puppeteer-core');
  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: !args.headed,
    // --disable-gpu: on some Windows machines Edge's video capture service    // crashes with the fake camera when GPU acceleration is on.    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--disable-gpu', '--window-size=820,1180'],
  });
  const results = [];
  try {
    for (const scenario of selected) await runScenario(browser, scenario, results);
  } finally {
    await browser.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed across ${selected.length} scenario(s).`);
  for (const r of failed) console.log(`  ✗ [${r.scenario}] ${r.label}${r.detail ? `\n      ${r.detail.split('\n').join('\n      ')}` : ''}`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
