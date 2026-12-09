'use strict';

const assert = require('assert/strict');
const zlib = require('node:zlib');
const png = require('../lib/png-rgba');

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Independent bitwise CRC, also used to verify every chunk written by encode().
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(name, bytes = Buffer.alloc(0)) {
  const out = Buffer.alloc(bytes.length + 12);
  out.writeUInt32BE(bytes.length);
  out.write(name, 4, 'ascii');
  bytes.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

function header(width, height, depth, type, interlace = 0) {
  const bytes = Buffer.alloc(13);
  bytes.writeUInt32BE(width);
  bytes.writeUInt32BE(height, 4);
  bytes[8] = depth;
  bytes[9] = type;
  bytes[12] = interlace;
  return bytes;
}

// Fixture packing and filtering are independent of the implementation under test.
function pack(values, depth) {
  const bytes = Buffer.alloc(Math.ceil(values.length * depth / 8));
  values.forEach((value, i) => {
    if (depth === 16) bytes.writeUInt16BE(value, i * 2);
    else if (depth === 8) bytes[i] = value;
    else bytes[Math.floor(i * depth / 8)] |= value << (8 - depth - (i * depth % 8));
  });
  return bytes;
}

function filterRow(row, previous, filter, bpp) {
  const out = Buffer.alloc(row.length + 1);
  out[0] = filter;
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = previous ? previous[i] : 0;
    const c = previous && i >= bpp ? previous[i - bpp] : 0;
    let predictor = 0;
    if (filter === 1) predictor = a;
    if (filter === 2) predictor = b;
    if (filter === 3) predictor = Math.floor((a + b) / 2);
    if (filter === 4) {
      const distances = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
      predictor = [a, b, c][distances.indexOf(Math.min(...distances))];
    }
    out[i + 1] = (row[i] - predictor + 256) % 256;
  }
  return out;
}

function fixture({ width, height, depth = 8, type = 6, pixel, palette, trns, interlace = 0, filter = 0, before = [], raw, split = false }) {
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  const rows = [];
  if (!raw) {
    const passes = interlace ? [
      [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
      [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]
    ] : [[0, 0, 1, 1]];
    for (const [sx, sy, dx, dy] of passes) {
      let previous = null;
      if (sx >= width) continue;
      for (let y = sy; y < height; y += dy) {
        const samples = [];
        for (let x = sx; x < width; x += dx) samples.push(...pixel(x, y));
        const row = pack(samples, depth);
        const mode = typeof filter === 'function' ? filter(rows.length) : filter;
        rows.push(filterRow(row, previous, mode, Math.max(1, Math.ceil(channels * depth / 8))));
        previous = row;
      }
    }
    raw = Buffer.concat(rows);
  }
  const compressed = zlib.deflateSync(raw);
  const cut = Math.floor(compressed.length / 2);
  return Buffer.concat([
    SIGNATURE, chunk('IHDR', header(width, height, depth, type, interlace)), ...before,
    ...(palette ? [chunk('PLTE', Buffer.from(palette.flat()))] : []),
    ...(trns ? [chunk('tRNS', Buffer.from(trns))] : []),
    ...(split ? [chunk('IDAT', compressed.subarray(0, cut)), chunk('IDAT'), chunk('IDAT', compressed.subarray(cut))]
      : [chunk('IDAT', compressed)]), chunk('IEND')
  ]);
}

function expected(width, height, pixel) {
  return { width, height, data: Uint8Array.from(Array.from({ length: width * height }, (_, i) => pixel(i % width, Math.floor(i / width))).flat()) };
}

function verifyEncoded(bytes, image) {
  assert.ok(bytes.subarray(0, 8).equals(SIGNATURE));
  const names = [];
  for (let offset = 8; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const name = bytes.toString('ascii', offset + 4, offset + 8);
    names.push(name);
    assert.equal(bytes.readUInt32BE(offset + length + 8), crc32(bytes.subarray(offset + 4, offset + length + 8)), `${name} CRC`);
    if (name === 'IHDR') {
      assert.equal(bytes.readUInt32BE(offset + 8), image.width);
      assert.equal(bytes.readUInt32BE(offset + 12), image.height);
      assert.deepEqual([...bytes.subarray(offset + 16, offset + 21)], [8, 6, 0, 0, 0]);
    }
    offset += length + 12;
  }
  assert.deepEqual(names, ['IHDR', 'IDAT', 'IEND']);
}

assert.deepEqual(Object.keys(png).sort(), ['alphaBounds', 'crop', 'decode', 'encode', 'isOpaque', 'pad']);
assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);

// RGBA roundtrips preserve RGB even for fully transparent pixels and never mutate input.
for (const [width, height] of [[1, 1], [1, 7], [11, 1], [13, 9]]) {
  const image = expected(width, height, (x, y) => [x * 17 % 256, y * 29 % 256, (x * 71 + y * 53) % 256, [0, 8, 128, 250, 255][(x + y) % 5]]);
  const original = new Uint8Array(image.data);
  const bytes = png.encode(image);
  assert.ok(Buffer.isBuffer(bytes));
  verifyEncoded(bytes, image);
  const decoded = png.decode(bytes);
  assert.deepEqual(decoded, image);
  assert.equal(decoded.data.constructor, Uint8Array);
  assert.notEqual(decoded.data.buffer, image.data.buffer);
  assert.deepEqual(image.data, original);
}
const bufferImage = { width: 1, height: 1, data: Buffer.from([10, 20, 30, 128]) };
assert.deepEqual([...png.decode(png.encode(bufferImage)).data], [10, 20, 30, 128]);

// Explicit colour-key and 16-bit fixtures compare full samples before truncating to high bytes.
assert.deepEqual(png.decode(fixture({ width: 2, height: 1, type: 2, pixel: (x) => [10, 20, 30 + x], trns: [0, 10, 0, 20, 0, 30], split: true })),
  expected(2, 1, (x) => [10, 20, 30 + x, x ? 255 : 0]));
assert.deepEqual(png.decode(fixture({ width: 3, height: 1, type: 0, depth: 16, pixel: (x) => [[0x1234, 0x12ff, 0xabcd][x]], trns: [0x12, 0x34] })),
  expected(3, 1, (x) => [[0x12, 0x12, 0xab][x], [0x12, 0x12, 0xab][x], [0x12, 0x12, 0xab][x], x ? 255 : 0]));
assert.deepEqual(png.decode(fixture({ width: 2, height: 1, type: 2, depth: 16, pixel: (x) => [0x1234, 0x5678, 0x9abc + x], trns: [0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc] })),
  expected(2, 1, (x) => [0x12, 0x56, 0x9a, x ? 255 : 0]));
assert.deepEqual(png.decode(fixture({ width: 2, height: 1, type: 4, pixel: (x) => [127, x * 128] })), expected(2, 1, (x) => [127, 127, 127, x * 128]));
assert.deepEqual(png.decode(fixture({ width: 1, height: 1, type: 4, depth: 16, pixel: () => [0x81ff, 0x407f] })), expected(1, 1, () => [129, 129, 129, 64]));
assert.deepEqual(png.decode(fixture({ width: 1, height: 1, depth: 16, pixel: () => [0x12ff, 0x347f, 0x5600, 0x789a] })), expected(1, 1, () => [18, 52, 86, 120]));

// Packed grayscale and palette rows include non-byte-aligned row endings.
for (const depth of [1, 2, 4, 8]) {
  const max = 2 ** depth - 1;
  const palette = [[10, 20, 30], [200, 100, 50]];
  for (const interlace of [0, 1]) {
    const options = { width: 9, height: 9, depth, interlace, filter: (row) => row % 5, split: true };
    assert.deepEqual(png.decode(fixture({ ...options, type: 0, pixel: (x, y) => [(x + y) % (max + 1)], trns: [0, max] })),
      expected(9, 9, (x, y) => {
        const value = (x + y) % (max + 1);
        const gray = value * 255 / max;
        return [gray, gray, gray, value === max ? 0 : 255];
      }));
    assert.deepEqual(png.decode(fixture({ ...options, type: 3, palette, trns: [0, 128], pixel: (x, y) => [(x + y) % 2] })),
      expected(9, 9, (x, y) => [...palette[(x + y) % 2], (x + y) % 2 ? 128 : 0]));
  }
}
const palette = [[3, 4, 5], [6, 7, 8], [9, 10, 11]];
for (const trns of [undefined, [0]]) {
  assert.deepEqual(png.decode(fixture({ width: 3, height: 1, type: 3, palette, trns, pixel: (x) => [x] })),
    expected(3, 1, (x) => [...palette[x], trns && x === 0 ? 0 : 255]));
}

// All filters and channel strides, with and without Adam7. Small images exercise empty passes.
for (const type of [0, 2, 4, 6]) {
  for (const depth of [8, 16]) {
    for (const interlace of [0, 1]) {
      for (const [width, height] of [[1, 1], [1, 9], [9, 1], [9, 9]]) {
        const rgba = (x, y) => [(x * 97 + y * 31) % 256, (x * 41 + y * 117) % 256, (x * 17 + y * 79) % 256, (x * 133 + y * 83) % 256];
        const pixel = (x, y) => {
          const [r, g, b, a] = rgba(x, y);
          const values = type === 0 ? [r] : type === 2 ? [r, g, b] : type === 4 ? [r, a] : [r, g, b, a];
          return depth === 16 ? values.map((v) => v * 256 + 253) : values;
        };
        const image = expected(width, height, (x, y) => {
          const [r, g, b, a] = rgba(x, y);
          return type === 0 ? [r, r, r, 255] : type === 2 ? [r, g, b, 255] : type === 4 ? [r, r, r, a] : [r, g, b, a];
        });
        assert.deepEqual(png.decode(fixture({ width, height, type, depth, interlace, pixel, filter: (row) => row % 5 })), image,
          `type=${type}, depth=${depth}, interlace=${interlace}, ${width}x${height}`);
      }
    }
  }
}
// Exercise each filter on the first row, where the preceding row is entirely zero.
for (let filter = 0; filter < 5; filter++) {
  const image = expected(7, 5, (x, y) => [255 - x * 30, y * 50, (x * y * 93) % 256, 17 + x * 31]);
  assert.deepEqual(png.decode(fixture({ width: 7, height: 5, pixel: (x, y) => [...image.data.subarray((y * 7 + x) * 4, (y * 7 + x + 1) * 4)], filter })), image);
}

// Pixel helpers: threshold boundaries, clipped searches, edge intersections and independent copies.
const image = expected(5, 4, (x, y) => [x, y, 20, x === 1 && y === 1 ? 9 : x === 3 && y === 2 ? 255 : x === 4 && y === 0 ? 8 : 0]);
assert.deepEqual(png.alphaBounds(image), { x: 1, y: 1, w: 3, h: 2 });
assert.deepEqual(png.alphaBounds(image, { threshold: 7 }), { x: 1, y: 0, w: 4, h: 3 });
assert.deepEqual(png.alphaBounds(image, { threshold: 9 }), { x: 3, y: 2, w: 1, h: 1 });
assert.deepEqual(png.alphaBounds(image, { clip: { x: 0, y: 0, w: 3, h: 4 } }), { x: 1, y: 1, w: 1, h: 1 });
assert.deepEqual(png.alphaBounds(image, { clip: { x: 3, y: 2, w: 10, h: 10 } }), { x: 3, y: 2, w: 1, h: 1 });
assert.equal(png.alphaBounds(image, { clip: { x: -2, y: -2, w: 3, h: 3 } }), null);
assert.equal(png.alphaBounds(image, { clip: { x: 10, y: 0, w: 2, h: 4 } }), null);
assert.equal(png.alphaBounds(image, { threshold: 255 }), null);
assert.equal(png.alphaBounds(expected(2, 2, () => [1, 2, 3, 0])), null);
assert.equal(png.alphaBounds(image, { clip: { x: 1, y: 1, w: 0, h: 0 } }), null);
assert.deepEqual(png.pad({ x: 1, y: 1, w: 3, h: 2 }, image, 2), { x: 0, y: 0, w: 5, h: 4 });
assert.deepEqual(png.pad({ x: 2, y: 2, w: 1, h: 1 }, image, 1), { x: 1, y: 1, w: 3, h: 3 });
assert.deepEqual(png.pad({ x: 4, y: 3, w: 1, h: 1 }, image, 0), { x: 4, y: 3, w: 1, h: 1 });
const cropped = png.crop(image, { x: 3, y: 2, w: 4, h: 4 });
assert.deepEqual(cropped, expected(2, 2, (x, y) => [x + 3, y + 2, 20, x === 0 && y === 0 ? 255 : 0]));
cropped.data.fill(99);
assert.deepEqual([...image.data.subarray((2 * 5 + 3) * 4, (2 * 5 + 4) * 4)], [3, 2, 20, 255]);
assert.deepEqual(png.crop(image, { x: -2, y: -1, w: 4, h: 3 }), expected(2, 2, (x, y) => [x, y, 20, x === 1 && y === 1 ? 9 : 0]));
assert.deepEqual(png.crop(image, { x: 10, y: 10, w: 2, h: 2 }), { width: 0, height: 0, data: new Uint8Array(0) });
assert.deepEqual(png.crop(image, { x: 1.9, y: 1.1, w: 1.8, h: 1.2 }), expected(1, 1, () => [1, 1, 20, 9]));
assert.equal(png.isOpaque(image), false);
assert.equal(png.isOpaque(expected(2, 2, () => [0, 0, 0, 250])), true);
assert.equal(png.isOpaque(expected(2, 2, () => [0, 0, 0, 249])), false);
assert.equal(png.isOpaque(expected(2, 2, () => [0, 0, 0, 128]), 128), true);
assert.equal(png.isOpaque(expected(2, 2, () => [0, 0, 0, 255]), 255), true);

const unsupported = (bytes) => assert.throws(() => png.decode(bytes), { code: 'PNG_UNSUPPORTED' });
const tiny = fixture({ width: 1, height: 1, pixel: () => [1, 2, 3, 4] });
for (const invalid of [null, undefined, 'PNG', new Uint8Array(tiny), Buffer.alloc(0), Buffer.from('not a PNG')]) unsupported(invalid);
for (let end = 0; end < tiny.length; end++) unsupported(tiny.subarray(0, end));
const withHeader = (ihdr, rest = [chunk('IDAT', zlib.deflateSync(Buffer.from([0, 1, 2, 3, 4])))]) =>
  Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), ...rest, chunk('IEND')]);
for (const ihdr of [header(0, 1, 8, 6), header(1, 0, 8, 6), header(1, 1, 4, 6), header(1, 1, 16, 3), header(1, 1, 8, 1), header(1, 1, 8, 6, 2)]) unsupported(withHeader(ihdr));
for (const method of [10, 11]) {
  const ihdr = header(1, 1, 8, 6);
  ihdr[method] = 1;
  unsupported(withHeader(ihdr));
}
assert.throws(() => png.decode(withHeader(header(10_000, 8_001, 8, 6))), { code: 'PNG_TOO_LARGE' });
assert.throws(() => png.encode({ width: 10_000, height: 8_001, data: new Uint8Array(0) }), { code: 'PNG_TOO_LARGE' });
for (const invalid of [{ width: 0, height: 1, data: new Uint8Array(0) }, { width: 1.5, height: 1, data: new Uint8Array(4) }, { width: 1, height: 1, data: [1, 2, 3, 4] }, { width: 1, height: 1, data: new Uint8Array(3) }]) {
  assert.throws(() => png.encode(invalid), { code: 'PNG_UNSUPPORTED' });
}
unsupported(withHeader(header(1, 1, 8, 6), []));
unsupported(withHeader(header(1, 1, 8, 6), [chunk('IDAT', Buffer.from('broken zlib'))]));
unsupported(fixture({ width: 1, height: 1, raw: Buffer.from([5, 1, 2, 3, 4]) }));
unsupported(fixture({ width: 1, height: 1, raw: Buffer.from([0, 1, 2, 3]) }));
unsupported(fixture({ width: 1, height: 1, raw: Buffer.alloc(1000) }));
unsupported(fixture({ width: 1, height: 1, type: 3, pixel: () => [0] }));
unsupported(fixture({ width: 1, height: 1, type: 3, palette: [[1, 2, 3]], pixel: () => [1] }));
unsupported(fixture({ width: 1, height: 1, type: 3, palette: [[1, 2, 3]], trns: [0, 128], pixel: () => [0] }));
unsupported(fixture({ width: 1, height: 1, type: 0, pixel: () => [1], trns: [0] }));
unsupported(fixture({ width: 1, height: 1, pixel: () => [1, 2, 3, 4], trns: [0] }));
unsupported(fixture({ width: 1, height: 1, pixel: () => [1, 2, 3, 4], before: [chunk('ABCD')] }));
const oversizedChunk = Buffer.from(tiny);
oversizedChunk.writeUInt32BE(0x7fffffff, 33);
unsupported(oversizedChunk);
unsupported(Buffer.concat([tiny, Buffer.from([0])]));
const encodedIDAT = chunk('IDAT', zlib.deflateSync(Buffer.from([0, 1, 2, 3, 4])));
unsupported(withHeader(header(1, 1, 8, 6), [encodedIDAT, chunk('tEXt'), encodedIDAT]));
unsupported(withHeader(header(1, 1, 8, 6), [chunk('IHDR', header(1, 1, 8, 6)), encodedIDAT]));
assert.deepEqual(png.decode(fixture({ width: 1, height: 1, pixel: () => [1, 2, 3, 4], before: [chunk('tEXt', Buffer.from('key\0value'))] })), expected(1, 1, () => [1, 2, 3, 4]));
const ignoredCRC = Buffer.from(tiny);
ignoredCRC[29] ^= 255;
assert.deepEqual(png.decode(ignoredCRC), expected(1, 1, () => [1, 2, 3, 4]));

console.log('test-png-rgba.js: ok');
