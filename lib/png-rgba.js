'use strict';

// PNG to RGBA and back without a dependency (zlib of Node): decode reads every PNG of the spec (grey, RGB, palette, with alpha or a
// colour key, 1 to 16 bit, Adam7) into 8-bit RGBA, encode writes 8-bit RGBA. alphaBounds, pad and crop cut a layer of "Split into
// layers" (lib/tools/images-assets.js) to what it shows. CRCs are not checked when reading.

const zlib = require('node:zlib');

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_PIXELS = 80_000_000;
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const ADAM7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
  [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]
];
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let bit = 0; bit < 8; bit++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function unsupported(message) {
  return Object.assign(new Error(message), { code: 'PNG_UNSUPPORTED' });
}

function dimensions(width, height, allowEmpty = false) {
  const min = allowEmpty ? 0 : 1;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < min || height < min) {
    throw unsupported('Invalid image dimensions');
  }
  if (width * height > MAX_PIXELS) {
    throw Object.assign(new Error('PNG exceeds 80 million pixels'), { code: 'PNG_TOO_LARGE' });
  }
  if (width > 0x7fffffff || height > 0x7fffffff) throw unsupported('Invalid PNG dimensions');
}

function validateImage(image, allowEmpty = true) {
  if (!image) throw unsupported('Expected an RGBA image');
  dimensions(image.width, image.height, allowEmpty);
  if (!(image.data instanceof Uint8Array) || image.data.length !== image.width * image.height * 4) {
    throw unsupported('Expected width * height * 4 RGBA bytes');
  }
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function sample(row, index, depth) {
  if (depth === 8) return row[index];
  if (depth === 16) return row.readUInt16BE(index * 2);
  const bit = index * depth;
  return (row[bit >>> 3] >>> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
}

function passSize(size, start, step) {
  return Math.max(0, Math.ceil((size - start) / step));
}

function decode(buffer) {
  try {
    return decodePNG(buffer);
  } catch (error) {
    if (error.code === 'PNG_UNSUPPORTED' || error.code === 'PNG_TOO_LARGE') throw error;
    throw unsupported(`Invalid PNG: ${error.message}`);
  }
}

function decodePNG(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8 || !buffer.subarray(0, 8).equals(SIGNATURE)) {
    throw unsupported('Expected a PNG buffer');
  }
  let width, height, depth, type, interlace;
  let palette = null;
  let transparency = null;
  let ended = false;
  let idatEnded = false;
  const idat = [];
  let offset = 8;
  while (offset < buffer.length) {
    if (buffer.length - offset < 12) throw unsupported('Truncated PNG chunk');
    const length = buffer.readUInt32BE(offset);
    const name = buffer.toString('latin1', offset + 4, offset + 8);
    if (length > 0x7fffffff || length > buffer.length - offset - 12) throw unsupported('Invalid PNG chunk length');
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(name)) throw unsupported('Invalid PNG chunk type');
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    offset += length + 12; // CRCs are deliberately not checked on input.
    if (width === undefined && name !== 'IHDR') throw unsupported('IHDR must be first');
    if (idat.length && name !== 'IDAT') idatEnded = true;

    if (name === 'IHDR') {
      if (width !== undefined || length !== 13) throw unsupported('Invalid IHDR');
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      dimensions(width, height);
      depth = body[8];
      type = body[9];
      interlace = body[12];
      const validDepths = type === 3 ? [1, 2, 4, 8] : type === 0 ? [1, 2, 4, 8, 16] : [8, 16];
      if (!CHANNELS[type] || !validDepths.includes(depth) || body[10] !== 0 || body[11] !== 0 || interlace > 1) {
        throw unsupported('Unsupported PNG header');
      }
    } else if (name === 'PLTE') {
      if (palette || transparency || idat.length || type === 0 || type === 4 || !length || length % 3 || length > 768) {
        throw unsupported('Invalid palette');
      }
      if (type === 3 && length / 3 > 2 ** depth) throw unsupported('Palette exceeds bit depth');
      palette = body;
    } else if (name === 'tRNS') {
      if (transparency || idat.length) throw unsupported('Invalid tRNS order');
      if (type === 3) {
        if (!palette || !length || length > palette.length / 3) throw unsupported('Invalid palette transparency');
      } else if (type === 0 || type === 2) {
        if (length !== CHANNELS[type] * 2) throw unsupported('Invalid colour key');
        for (let i = 0; i < length; i += 2) {
          if (body.readUInt16BE(i) >= 2 ** depth) throw unsupported('Colour key exceeds bit depth');
        }
      } else {
        throw unsupported('Unexpected tRNS for an alpha image');
      }
      transparency = body;
    } else if (name === 'IDAT') {
      if (idatEnded || (type === 3 && !palette)) throw unsupported('Invalid IDAT order');
      idat.push(body);
    } else if (name === 'IEND') {
      if (length || !idat.length || offset !== buffer.length) throw unsupported('Invalid IEND');
      ended = true;
      break;
    } else if (!(name.charCodeAt(0) & 32)) {
      throw unsupported(`Unsupported critical chunk: ${name}`);
    }
  }
  if (!ended) throw unsupported('Missing IEND');

  const channels = CHANNELS[type];
  const bitsPerPixel = channels * depth;
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const passes = (interlace ? ADAM7 : [[0, 0, 1, 1]]).map(([x, y, dx, dy]) => {
    const w = passSize(width, x, dx);
    const h = passSize(height, y, dy);
    return { x, y, dx, dy, w, h, bytes: Math.ceil(w * bitsPerPixel / 8) };
  }).filter((pass) => pass.w && pass.h);
  const expected = passes.reduce((sum, pass) => sum + (pass.bytes + 1) * pass.h, 0);
  // Bound inflation to the exact scanline size, including Adam7 padding and filters.
  const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
  if (raw.length !== expected) throw unsupported('Invalid PNG scanline length');
  const data = new Uint8Array(width * height * 4);
  const key = transparency && type !== 3
    ? Array.from({ length: channels }, (_, i) => transparency.readUInt16BE(i * 2)) : null;
  const toByte = depth === 16 ? (value) => value >>> 8 : depth === 8 ? (value) => value : (value) => value * 255 / ((1 << depth) - 1);
  offset = 0;
  for (const pass of passes) {
    let previous = Buffer.alloc(pass.bytes);
    for (let y = 0; y < pass.h; y++) {
      const filter = raw[offset++];
      if (filter > 4) throw unsupported('Invalid PNG filter');
      const row = Buffer.from(raw.subarray(offset, offset + pass.bytes));
      offset += pass.bytes;
      for (let i = 0; i < row.length; i++) {
        const left = i >= bpp ? row[i - bpp] : 0;
        const up = previous[i];
        const upperLeft = i >= bpp ? previous[i - bpp] : 0;
        const predictor = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up
          : filter === 3 ? Math.floor((left + up) / 2) : paeth(left, up, upperLeft);
        row[i] = (row[i] + predictor) & 255;
      }
      for (let x = 0; x < pass.w; x++) {
        const dest = ((pass.y + y * pass.dy) * width + pass.x + x * pass.dx) * 4;
        const index = x * channels;
        const first = sample(row, index, depth);
        let r, g, b, a = 255;
        if (type === 3) {
          if (first * 3 >= palette.length) throw unsupported('Palette index out of range');
          r = palette[first * 3];
          g = palette[first * 3 + 1];
          b = palette[first * 3 + 2];
          a = transparency && first < transparency.length ? transparency[first] : 255;
        } else if (type === 0 || type === 4) {
          r = g = b = toByte(first);
          a = type === 4 ? toByte(sample(row, index + 1, depth)) : key && first === key[0] ? 0 : 255;
        } else {
          const green = sample(row, index + 1, depth);
          const blue = sample(row, index + 2, depth);
          r = toByte(first);
          g = toByte(green);
          b = toByte(blue);
          a = type === 6 ? toByte(sample(row, index + 3, depth))
            : key && first === key[0] && green === key[1] && blue === key[2] ? 0 : 255;
        }
        data[dest] = r;
        data[dest + 1] = g;
        data[dest + 2] = b;
        data[dest + 3] = a;
      }
      previous = row;
    }
  }
  return { width, height, data };
}

function chunk(name, body) {
  const result = Buffer.alloc(body.length + 12);
  result.writeUInt32BE(body.length, 0);
  result.write(name, 4, 4, 'ascii');
  body.copy(result, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < result.length - 4; i++) crc = CRC_TABLE[(crc ^ result[i]) & 255] ^ (crc >>> 8);
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
  return result;
}

function encode(image) {
  validateImage(image, false);
  const { width, height, data } = image;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  // Paeth is deterministic, inexpensive and works well for both flat graphics and photos.
  for (let y = 0; y < height; y++) {
    const source = y * stride;
    const dest = y * (stride + 1);
    raw[dest] = 4;
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? data[source + x - 4] : 0;
      const up = y ? data[source + x - stride] : 0;
      const upperLeft = y && x >= 4 ? data[source + x - stride - 4] : 0;
      raw[dest + 1 + x] = (data[source + x] - paeth(left, up, upperLeft)) & 255;
    }
  }
  return Buffer.concat([
    SIGNATURE, chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))
  ]);
}

// Rectangles use integer pixel coordinates; fractional components truncate towards zero.
function integerRect(rect) {
  if (!rect || !['x', 'y', 'w', 'h'].every((key) => Number.isFinite(rect[key]))) {
    throw new TypeError('Expected a finite pixel rectangle');
  }
  return { x: Math.trunc(rect.x), y: Math.trunc(rect.y), w: Math.max(0, Math.trunc(rect.w)), h: Math.max(0, Math.trunc(rect.h)) };
}

function clipRect(rect, image) {
  const { x, y, w, h } = integerRect(rect);
  const left = Math.max(0, Math.min(image.width, x));
  const top = Math.max(0, Math.min(image.height, y));
  const right = Math.max(left, Math.min(image.width, x + w));
  const bottom = Math.max(top, Math.min(image.height, y + h));
  return { x: left, y: top, w: right - left, h: bottom - top };
}

function alphaBounds(image, { threshold = 8, clip } = {}) {
  validateImage(image);
  const area = clipRect(clip || { x: 0, y: 0, w: image.width, h: image.height }, image);
  let left = image.width, top = image.height, right = -1, bottom = -1;
  for (let y = area.y; y < area.y + area.h; y++) {
    for (let x = area.x; x < area.x + area.w; x++) {
      if (image.data[(y * image.width + x) * 4 + 3] > threshold) {
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
      }
    }
  }
  return right < left ? null : { x: left, y: top, w: right - left + 1, h: bottom - top + 1 };
}

function pad(rect, image, margin) {
  validateImage(image);
  if (!Number.isFinite(margin) || margin < 0) throw new TypeError('Expected a non-negative margin');
  const { x, y, w, h } = integerRect(rect);
  margin = Math.trunc(margin);
  return clipRect({ x: x - margin, y: y - margin, w: w + margin * 2, h: h + margin * 2 }, image);
}

function crop(image, rect) {
  validateImage(image);
  const { x, y, w, h } = clipRect(rect, image);
  const data = new Uint8Array(w * h * 4);
  for (let row = 0; row < h; row++) {
    const start = ((y + row) * image.width + x) * 4;
    data.set(image.data.subarray(start, start + w * 4), row * w * 4);
  }
  return { width: w, height: h, data };
}

function isOpaque(image, threshold = 250) {
  validateImage(image);
  for (let i = 3; i < image.data.length; i += 4) {
    if (image.data[i] < threshold) return false;
  }
  return true;
}

module.exports = { decode, encode, alphaBounds, pad, crop, isOpaque };
