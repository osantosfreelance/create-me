'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cameraSelect = require('../public/camera-select');

test('lists only video inputs and names unlabeled cameras', () => {
  const cameras = cameraSelect.listCameras([
    { kind: 'audioinput', deviceId: 'mic', label: 'Mic' },
    { kind: 'videoinput', deviceId: 'front', label: 'Front Camera' },
    { kind: 'videoinput', deviceId: 'usb', label: '' },
    { kind: 'videoinput', deviceId: '', label: '' },
  ]);
  assert.deepEqual(cameras, [
    { deviceId: 'front', label: 'Front Camera', named: true },
    { deviceId: 'usb', label: 'Camera 2', named: false },
  ]);
});

test('resolves a saved camera by id, then by label, otherwise auto', () => {
  const cameras = [
    { deviceId: 'a', label: 'Front Camera' },
    { deviceId: 'b', label: 'USB3.0 Capture' },
  ];
  assert.equal(cameraSelect.resolveSelection({ deviceId: 'b', label: 'x' }, cameras), cameras[1]);
  assert.equal(cameraSelect.resolveSelection({ deviceId: 'rotated', label: 'USB3.0 Capture' }, cameras), cameras[1]);
  assert.equal(cameraSelect.resolveSelection({ deviceId: 'gone', label: 'Unplugged' }, cameras), null);
  assert.equal(cameraSelect.resolveSelection(null, cameras), null);
});

test('parses saved settings defensively', () => {
  assert.deepEqual(cameraSelect.parseSaved('{"deviceId":"b","label":"USB"}'), { deviceId: 'b', label: 'USB' });
  assert.equal(cameraSelect.parseSaved('not json'), null);
  assert.equal(cameraSelect.parseSaved(null), null);
  assert.deepEqual(cameraSelect.parseSaved('{"label":"USB"}'), { deviceId: '', label: 'USB' });
  assert.equal(cameraSelect.parseSaved('{}'), null);
});

test('a label-only choice from another kiosk matches by label', () => {
  const cameras = [{ deviceId: 'a', label: 'Front Camera' }, { deviceId: 'b', label: 'USB Capture' }];
  assert.deepEqual(cameraSelect.resolveSelection({ deviceId: '', label: 'USB Capture' }, cameras), cameras[1]);
  assert.equal(cameraSelect.resolveSelection({ deviceId: '', label: 'Elsewhere' }, cameras), null);
});

test('a chosen camera is requested by exact id, never by facing mode', () => {
  const resolution = { width: { ideal: 1920 } };
  const chosen = cameraSelect.constraintCandidates('usb', resolution);
  assert.ok(chosen.every((c) => c.video.deviceId.exact === 'usb' && !c.video.facingMode));
  const auto = cameraSelect.constraintCandidates(null, resolution);
  assert.deepEqual(auto[0].video.facingMode, { exact: 'user' });
  assert.deepEqual(auto.at(-1), { video: true, audio: false });
});
