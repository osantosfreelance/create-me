'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { encode, boomerangOrder } = require('../public/gif-encoder');

// Minimal independent GIF decoder (global palette, full-size frames,
// transparency, disposal "keep") used to check the encoder's output.
function decode(bytes) {
  let pos = 0;
  const u8 = () => bytes[pos++];
  const u16 = () => { const v = bytes[pos] | (bytes[pos + 1] << 8); pos += 2; return v; };
  const sig = String.fromCharCode(...bytes.slice(0, 6));
  assert.equal(sig, 'GIF89a');
  pos = 6;
  const width = u16();
  const height = u16();
  const packed = u8();
  pos += 2;
  const palette = bytes.slice(pos, pos + 3 * (1 << ((packed & 7) + 1)));
  pos += palette.length;
  const canvas = new Uint8Array(width * height * 3);
  const frames = [];
  let transparent = -1;
  let delay = 0;
  let loops = false;
  for (;;) {
    const kind = u8();
    if (kind === 0x3b) break;
    if (kind === 0x21) {
      const label = u8();
      const blocks = [];
      for (let len = u8(); len; len = u8()) { blocks.push(bytes.slice(pos, pos + len)); pos += len; }
      if (label === 0xf9) {
        const b = blocks[0];
        transparent = b[0] & 1 ? b[3] : -1;
        delay = b[1] | (b[2] << 8);
      }
      if (label === 0xff && String.fromCharCode(...blocks[0]) === 'NETSCAPE2.0') loops = true;
      continue;
    }
    assert.equal(kind, 0x2c);
    pos += 8;
    u8();
    const minCode = u8();
    const data = [];
    for (let len = u8(); len; len = u8()) { data.push(...bytes.slice(pos, pos + len)); pos += len; }
    const indices = lzwDecode(data, minCode, width * height);
    indices.forEach((idx, p) => {
      if (idx === transparent) return;
      canvas[p * 3] = palette[idx * 3];
      canvas[p * 3 + 1] = palette[idx * 3 + 1];
      canvas[p * 3 + 2] = palette[idx * 3 + 2];
    });
    frames.push({ rgb: canvas.slice(), delay });
  }
  return { width, height, frames, loops };
}

function lzwDecode(data, minCode, count) {
  const clear = 1 << minCode;
  const eoi = clear + 1;
  let size = minCode + 1;
  let dict = [];
  const reset = () => {
    dict = [];
    for (let i = 0; i < clear; i += 1) dict[i] = [i];
    dict[clear] = [];
    dict[eoi] = null;
    size = minCode + 1;
  };
  reset();
  const out = [];
  let bit = 0;
  let prev = null;
  while (out.length < count) {
    let code = 0;
    for (let i = 0; i < size; i += 1, bit += 1) code |= ((data[bit >> 3] >> (bit & 7)) & 1) << i;
    if (code === clear) { reset(); prev = null; continue; }
    if (code === eoi) break;
    let entry;
    if (code < dict.length && dict[code]) entry = dict[code];
    else if (prev) entry = [...prev, prev[0]];
    else throw new Error(`bad code ${code}`);
    out.push(...entry);
    if (prev) dict.push([...prev, entry[0]]);
    prev = entry;
    if (dict.length === (1 << size) && size < 12) size += 1;
  }
  return out;
}

function frame(width, height, fn) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = fn(x, y);
      const q = (y * width + x) * 4;
      rgba[q] = r; rgba[q + 1] = g; rgba[q + 2] = b; rgba[q + 3] = 255;
    }
  }
  return rgba;
}

test('round-trips frames through a decoder, looping, with the given delay', () => {
  const w = 64;
  const h = 48;
  // A noisy gradient forces many dictionary resets (codes past 4095).
  const frames = [0, 1, 2].map((t) => frame(w, h, (x, y) => [
    (x * 4 + t * 40) & 255, (y * 5 + ((x * 7919 + y * 104729) % 23)) & 255, (t * 90) & 255,
  ]));
  const gif = decode(encode({ width: w, height: h, frames, delayCs: 7 }));
  assert.equal(gif.width, w);
  assert.equal(gif.height, h);
  assert.equal(gif.loops, true);
  assert.equal(gif.frames.length, 3);
  gif.frames.forEach((f, n) => {
    assert.equal(f.delay, 7);
    let maxErr = 0;
    for (let p = 0; p < w * h; p += 1) {
      for (let k = 0; k < 3; k += 1) maxErr = Math.max(maxErr, Math.abs(f.rgb[p * 3 + k] - frames[n][p * 4 + k]));
    }
    // 255 colours for a busy image: small quantisation error is expected.
    assert.ok(maxErr <= 48, `frame ${n} max error ${maxErr}`);
  });
});

test('unchanged pixels are stored as transparent, so still frames are tiny', () => {
  const w = 120;
  const h = 120;
  const still = frame(w, h, (x, y) => [x * 2, y * 2, 128]);
  const one = encode({ width: w, height: h, frames: [still], delayCs: 10 }).length;
  const many = encode({ width: w, height: h, frames: Array(10).fill(still), delayCs: 10 }).length;
  const perFrame = (many - one) / 9;
  assert.ok(perFrame < one / 10, `an identical frame costs ${perFrame} bytes vs ${one} for the first`);
});

test('boomerang plays forward then back without repeating the ends', () => {
  assert.deepEqual(boomerangOrder(4), [0, 1, 2, 3, 2, 1]);
  assert.deepEqual(boomerangOrder(1), [0]);
});
