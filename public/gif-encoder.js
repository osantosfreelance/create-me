'use strict';

/**
 * Small animated-GIF encoder for the kiosk's "dance" boomerang, written here
 * because the CSP only allows same-origin scripts and the GIF needs no
 * external library.
 *
 * - One global 255-colour palette (median cut over all frames) plus one
 *   transparent index, so every frame shares the same colours.
 * - Frames after the first only store pixels that changed visibly since the
 *   previous frame; the rest are transparent and keep the old pixel. A booth
 *   shot has a still background and frame artwork, so this shrinks the file
 *   several times over.
 * - Standard variable-width LZW (GIF89a), looping forever.
 *
 * Works in the browser (window.gifEncoder) and in Node (unit tests).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.gifEncoder = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  const TRANSPARENT = 255;
  const PALETTE_SIZE = 255;

  // --- Palette (median cut on a 5-bit-per-channel histogram) ---------------
  function buildPalette(frames, { sampleStep = 2 } = {}) {
    const hist = new Uint32Array(32768);
    for (const rgba of frames) {
      for (let p = 0; p < rgba.length; p += 4 * sampleStep) {
        hist[((rgba[p] >> 3) << 10) | ((rgba[p + 1] >> 3) << 5) | (rgba[p + 2] >> 3)] += 1;
      }
    }
    const used = [];
    for (let i = 0; i < hist.length; i += 1) if (hist[i]) used.push(i);
    const boxes = [makeBox(used, hist)];
    while (boxes.length < PALETTE_SIZE) {
      let pick = -1;
      let best = 0;
      boxes.forEach((box, i) => {
        const score = box.count * box.span;
        if (box.colors.length > 1 && score > best) {
          best = score;
          pick = i;
        }
      });
      if (pick === -1) break;
      const [a, b] = splitBox(boxes[pick], hist);
      boxes.splice(pick, 1, a, b);
    }
    const palette = new Uint8Array(256 * 3);
    boxes.forEach((box, i) => {
      let r = 0;
      let g = 0;
      let bl = 0;
      for (const c of box.colors) {
        const n = hist[c];
        r += ((c >> 10) & 31) * n;
        g += ((c >> 5) & 31) * n;
        bl += (c & 31) * n;
      }
      const total = box.count || 1;
      palette[i * 3] = Math.round(((r / total) * 255) / 31);
      palette[i * 3 + 1] = Math.round(((g / total) * 255) / 31);
      palette[i * 3 + 2] = Math.round(((bl / total) * 255) / 31);
    });
    return { palette, size: Math.max(1, boxes.length) };
  }

  function makeBox(colors, hist) {
    const lo = [31, 31, 31];
    const hi = [0, 0, 0];
    let count = 0;
    for (const c of colors) {
      const ch = [(c >> 10) & 31, (c >> 5) & 31, c & 31];
      for (let k = 0; k < 3; k += 1) {
        if (ch[k] < lo[k]) lo[k] = ch[k];
        if (ch[k] > hi[k]) hi[k] = ch[k];
      }
      count += hist[c];
    }
    const ranges = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
    const axis = ranges.indexOf(Math.max(...ranges));
    return { colors, count, axis, span: ranges[axis] + 1 };
  }

  function splitBox(box, hist) {
    const shift = [10, 5, 0][box.axis];
    const sorted = box.colors.slice().sort((x, y) => ((x >> shift) & 31) - ((y >> shift) & 31));
    let acc = 0;
    let cut = 1;
    for (let i = 0; i < sorted.length - 1; i += 1) {
      acc += hist[sorted[i]];
      cut = i + 1;
      if (acc >= box.count / 2) break;
    }
    return [makeBox(sorted.slice(0, cut), hist), makeBox(sorted.slice(cut), hist)];
  }

  function createMapper({ palette, size }) {
    const cache = new Int16Array(32768).fill(-1);
    return (r, g, b) => {
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      let idx = cache[key];
      if (idx !== -1) return idx;
      let best = Infinity;
      for (let i = 0; i < size; i += 1) {
        const dr = palette[i * 3] - r;
        const dg = palette[i * 3 + 1] - g;
        const db = palette[i * 3 + 2] - b;
        const d = dr * dr * 2 + dg * dg * 4 + db * db * 3;
        if (d < best) {
          best = d;
          idx = i;
        }
      }
      cache[key] = idx;
      return idx;
    };
  }

  // --- Output buffer ------------------------------------------------------
  function createWriter(initial = 1 << 20) {
    let buf = new Uint8Array(initial);
    let len = 0;
    const ensure = (n) => {
      if (len + n <= buf.length) return;
      let size = buf.length * 2;
      while (size < len + n) size *= 2;
      const next = new Uint8Array(size);
      next.set(buf.subarray(0, len));
      buf = next;
    };
    return {
      byte(v) { ensure(1); buf[len++] = v & 255; },
      short(v) { ensure(2); buf[len++] = v & 255; buf[len++] = (v >> 8) & 255; },
      bytes(arr) { ensure(arr.length); buf.set(arr, len); len += arr.length; },
      text(s) { for (let i = 0; i < s.length; i += 1) this.byte(s.charCodeAt(i)); },
      result() { return buf.slice(0, len); },
    };
  }

  // --- LZW (follows the classic "compress"-derived GIF encoder) -----------
  const HSIZE = 5003;
  const MAX_BITS = 12;
  const MAX_MAX_CODE = 1 << MAX_BITS;

  function lzwEncode(indices, out, minCodeSize = 8) {
    const htab = new Int32Array(HSIZE);
    const codetab = new Int32Array(HSIZE);
    const initBits = minCodeSize + 1;
    const clearCode = 1 << minCodeSize;
    const eofCode = clearCode + 1;
    let nBits = initBits;
    let maxCode = (1 << nBits) - 1;
    let freeEnt = clearCode + 2;
    let clearFlag = false;
    let curAccum = 0;
    let curBits = 0;
    const block = new Uint8Array(255);
    let blockLen = 0;

    const flushBlock = () => {
      if (!blockLen) return;
      out.byte(blockLen);
      out.bytes(block.subarray(0, blockLen));
      blockLen = 0;
    };
    const pushByte = (v) => {
      block[blockLen++] = v;
      if (blockLen === 255) flushBlock();
    };
    const output = (code) => {
      curAccum |= code << curBits;
      curBits += nBits;
      while (curBits >= 8) {
        pushByte(curAccum & 255);
        curAccum >>>= 8;
        curBits -= 8;
      }
      if (freeEnt > maxCode || clearFlag) {
        if (clearFlag) {
          nBits = initBits;
          maxCode = (1 << nBits) - 1;
          clearFlag = false;
        } else {
          nBits += 1;
          maxCode = nBits === MAX_BITS ? MAX_MAX_CODE : (1 << nBits) - 1;
        }
      }
      if (code === eofCode) {
        while (curBits > 0) {
          pushByte(curAccum & 255);
          curAccum >>>= 8;
          curBits -= 8;
        }
        flushBlock();
      }
    };
    const clearBlock = () => {
      htab.fill(-1);
      freeEnt = clearCode + 2;
      clearFlag = true;
      output(clearCode);
    };

    out.byte(minCodeSize);
    htab.fill(-1);
    output(clearCode);
    let ent = indices[0];
    for (let i = 1; i < indices.length; i += 1) {
      const c = indices[i];
      const fcode = (c << MAX_BITS) + ent;
      let h = (c << 4) ^ ent;
      if (htab[h] === fcode) {
        ent = codetab[h];
        continue;
      }
      let found = false;
      if (htab[h] >= 0) {
        const disp = h === 0 ? 1 : HSIZE - h;
        do {
          h -= disp;
          if (h < 0) h += HSIZE;
          if (htab[h] === fcode) {
            ent = codetab[h];
            found = true;
            break;
          }
        } while (htab[h] >= 0);
      }
      if (found) continue;
      output(ent);
      ent = c;
      if (freeEnt < MAX_MAX_CODE) {
        codetab[h] = freeEnt++;
        htab[h] = fcode;
      } else {
        clearBlock();
      }
    }
    output(ent);
    output(eofCode);
    out.byte(0);
  }

  // --- GIF ----------------------------------------------------------------
  /**
   * Encodes RGBA frames into a looping GIF, yielding after each frame so the
   * caller can keep the UI responsive. Returns the bytes as the generator's
   * return value.
   * @param {{width:number,height:number,frames:Uint8ClampedArray[],
   *   order?:number[], delayCs:number, threshold?:number}} opts
   *   `order` lists frame indexes to play (e.g. a boomerang); defaults to all.
   */
  function* encodeSteps({ width, height, frames, order, delayCs, threshold = 10 }) {
    const sequence = order || frames.map((_, i) => i);
    const pal = buildPalette(frames);
    const map = createMapper(pal);
    const out = createWriter();
    out.text('GIF89a');
    out.short(width);
    out.short(height);
    out.byte(0xf7); // global colour table, 8 bits per channel, 256 entries
    out.byte(0);
    out.byte(0);
    out.bytes(pal.palette);
    // NETSCAPE2.0: loop forever.
    out.bytes([0x21, 0xff, 0x0b]);
    out.text('NETSCAPE2.0');
    out.bytes([0x03, 0x01, 0x00, 0x00, 0x00]);

    const pixels = width * height;
    const shown = new Uint8Array(pixels * 3);
    const indices = new Uint8Array(pixels);
    yield;
    for (let n = 0; n < sequence.length; n += 1) {
      const rgba = frames[sequence[n]];
      for (let p = 0, q = 0, s = 0; p < pixels; p += 1, q += 4, s += 3) {
        const r = rgba[q];
        const g = rgba[q + 1];
        const b = rgba[q + 2];
        if (n > 0 &&
          Math.abs(r - shown[s]) <= threshold &&
          Math.abs(g - shown[s + 1]) <= threshold &&
          Math.abs(b - shown[s + 2]) <= threshold) {
          indices[p] = TRANSPARENT;
          continue;
        }
        const idx = map(r, g, b);
        indices[p] = idx;
        shown[s] = r;
        shown[s + 1] = g;
        shown[s + 2] = b;
      }
      // Graphic control: keep the previous frame (disposal 1), transparency on.
      out.bytes([0x21, 0xf9, 0x04, 0x05]);
      out.short(Math.max(2, Math.round(delayCs)));
      out.bytes([TRANSPARENT, 0x00]);
      out.byte(0x2c);
      out.short(0);
      out.short(0);
      out.short(width);
      out.short(height);
      out.byte(0);
      lzwEncode(indices, out);
      yield;
    }
    out.byte(0x3b);
    return out.result();
  }

  function encode(opts) {
    const it = encodeSteps(opts);
    for (;;) {
      const step = it.next();
      if (step.done) return step.value;
    }
  }

  async function encodeAsync(opts, { shouldContinue = () => true } = {}) {
    const it = encodeSteps(opts);
    for (;;) {
      const step = it.next();
      if (step.done) return step.value;
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!shouldContinue()) return null;
    }
  }

  // Forward then back again, without repeating the end frames: 0..n-1, n-2..1.
  function boomerangOrder(count) {
    const order = [];
    for (let i = 0; i < count; i += 1) order.push(i);
    for (let i = count - 2; i > 0; i -= 1) order.push(i);
    return order;
  }

  return { encode, encodeAsync, boomerangOrder, buildPalette };
});
