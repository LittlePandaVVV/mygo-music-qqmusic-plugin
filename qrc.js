// QQ cloud QRC decoder, adapted from Lilt / mygo-cloudmusic internal/qqmusic/
// qrc_decrypt.go (AGPL-3.0). DES tables derive from Go crypto/des (BSD-3-Clause).
// Uses 32-bit SP-box and byte-indexed IP/FP lookup tables (zero BigInt) for fast
// execution inside non-JIT JS engines such as MoeJS.
import { inflate } from 'pako';

const MAX_QRC_BYTES = 4 << 20;

// Table positions count from the least significant bit (0 = LSB, 63 = MSB).
const qrcIP = [
  6, 14, 22, 30, 38, 46, 54, 62,
  4, 12, 20, 28, 36, 44, 52, 60,
  2, 10, 18, 26, 34, 42, 50, 58,
  0, 8, 16, 24, 32, 40, 48, 56,
  7, 15, 23, 31, 39, 47, 55, 63,
  5, 13, 21, 29, 37, 45, 53, 61,
  3, 11, 19, 27, 35, 43, 51, 59,
  1, 9, 17, 25, 33, 41, 49, 57,
];

const qrcFP = [
  24, 56, 16, 48, 8, 40, 0, 32,
  25, 57, 17, 49, 9, 41, 1, 33,
  26, 58, 18, 50, 10, 42, 2, 34,
  27, 59, 19, 51, 11, 43, 3, 35,
  28, 60, 20, 52, 12, 44, 4, 36,
  29, 61, 21, 53, 13, 45, 5, 37,
  30, 62, 22, 54, 14, 46, 6, 38,
  31, 63, 23, 55, 15, 47, 7, 39,
];

const qrcP = [
  16, 25, 12, 11, 3, 20, 4, 15,
  31, 17, 9, 6, 27, 14, 1, 22,
  30, 24, 8, 18, 0, 5, 29, 23,
  13, 19, 2, 26, 10, 21, 28, 7,
];

const qrcPC1 = [
  7, 15, 23, 31, 39, 47, 55, 63,
  6, 14, 22, 30, 38, 46, 54, 62,
  5, 13, 21, 29, 37, 45, 53, 61,
  4, 12, 20, 28, 1, 9, 17, 25,
  33, 41, 49, 57, 2, 10, 18, 26,
  34, 42, 50, 58, 3, 11, 19, 27,
  35, 43, 51, 59, 36, 44, 52, 60,
];

const qrcPC2 = [
  42, 39, 45, 32, 55, 51, 53, 28,
  41, 50, 35, 46, 33, 37, 44, 52,
  30, 48, 40, 49, 29, 36, 43, 54,
  15, 4, 25, 19, 9, 1, 26, 16,
  5, 11, 23, 8, 12, 7, 17, 0,
  22, 3, 10, 14, 6, 20, 27, 24,
];

// QQ modified S-boxes (S2[23] = 15, S4[53] = 10).
const qrcSBoxes = [
  [
    [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7],
    [0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8],
    [4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0],
    [15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  ],
  [
    [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10],
    [3, 13, 4, 7, 15, 2, 8, 15, 12, 0, 1, 10, 6, 9, 11, 5],
    [0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15],
    [13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  ],
  [
    [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8],
    [13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1],
    [13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7],
    [1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  ],
  [
    [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15],
    [13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9],
    [10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4],
    [3, 15, 0, 6, 10, 10, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  ],
  [
    [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9],
    [14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6],
    [4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14],
    [11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  ],
  [
    [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11],
    [10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8],
    [9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6],
    [4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  ],
  [
    [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1],
    [13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6],
    [1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2],
    [6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  ],
  [
    [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7],
    [1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2],
    [7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8],
    [2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
  ],
];

const qrcRotations = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];

// Precompute 8 fused S+P tables: sp[box][6-bit-value] -> 32-bit P-permuted output.
function buildSPTables() {
  const tables = Array.from({ length: 8 }, () => new Uint32Array(64));
  for (let box = 0; box < 8; box++) {
    const sbox = qrcSBoxes[box];
    const table = tables[box];
    for (let input = 0; input < 64; input++) {
      const row = ((input & 32) >>> 4) | (input & 1);
      const col = (input >>> 1) & 15;
      const nibble = sbox[row][col];
      // Place 4-bit nibble into bit position (28 - 4*box) of the 32-bit S output, then apply qrcP.
      const s32 = nibble << (28 - 4 * box);
      let p32 = 0;
      for (let outBit = 0; outBit < 32; outBit++) {
        if ((s32 >>> qrcP[outBit]) & 1) p32 |= 1 << (31 - outBit);
      }
      table[input] = p32 >>> 0;
    }
  }
  return tables;
}

// Precompute byte-indexed 64-bit permutation tables for IP and FP.
// For an 8-byte block arranged as (hi, lo) big-endian uint32s:
// byte 0 is bits 63..56 (hi >>> 24), ..., byte 7 is bits 7..0 (lo & 0xff).
function buildPerm64Tables(positions) {
  const hiTables = Array.from({ length: 8 }, () => new Uint32Array(256));
  const loTables = Array.from({ length: 8 }, () => new Uint32Array(256));
  for (let outBit = 0; outBit < 64; outBit++) {
    const srcBit = positions[outBit]; // 0..63 from LSB
    const byteIdx = 7 - (srcBit >>> 3);
    const bitInByte = srcBit & 7;
    const isHi = outBit < 32;
    const targetMask = (1 << (isHi ? 31 - outBit : 63 - outBit)) >>> 0;
    const table = isHi ? hiTables[byteIdx] : loTables[byteIdx];
    const bitVal = 1 << bitInByte;
    for (let v = 0; v < 256; v++) {
      if (v & bitVal) table[v] = (table[v] | targetMask) >>> 0;
    }
  }
  return { hi: hiTables, lo: loTables };
}

function swap32(v) {
  return (((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | ((v >>> 24) & 0xff)) >>> 0;
}

// Build 16 rounds * 8 six-bit subkey slices (Uint8Array[128]) in either encrypt or decrypt order.
function buildSubkeys(text, decrypt) {
  const rawHi = ((text.charCodeAt(0) << 24) | (text.charCodeAt(1) << 16) | (text.charCodeAt(2) << 8) | text.charCodeAt(3)) >>> 0;
  const rawLo = ((text.charCodeAt(4) << 24) | (text.charCodeAt(5) << 16) | (text.charCodeAt(6) << 8) | text.charCodeAt(7)) >>> 0;
  const keyHi = swap32(rawHi);
  const keyLo = swap32(rawLo);

  // Apply qrcPC1 (56 bits) -> two 28-bit halves: left (bits 55..28) and right (bits 27..0).
  let left = 0;
  let right = 0;
  for (let i = 0; i < 56; i++) {
    const pos = qrcPC1[i];
    const bit = pos >= 32 ? (keyHi >>> (pos - 32)) & 1 : (keyLo >>> pos) & 1;
    if (i < 28) left = ((left << 1) | bit) >>> 0;
    else right = ((right << 1) | bit) >>> 0;
  }

  const rounds = [];
  for (let r = 0; r < 16; r++) {
    const shift = qrcRotations[r];
    left = ((left << shift) | (left >>> (28 - shift))) & 0x0fffffff;
    right = ((right << shift) | (right >>> (28 - shift))) & 0x0fffffff;
    const boxes = new Uint8Array(8);
    for (let box = 0; box < 8; box++) {
      let k6 = 0;
      for (let b = 0; b < 6; b++) {
        const j = box * 6 + b;
        const pos = qrcPC2[j];
        const bit = j < 24 ? (left >>> (pos - 28)) & 1 : pos > 0 ? (right >>> (pos - 1)) & 1 : 0;
        k6 = (k6 << 1) | bit;
      }
      boxes[box] = k6;
    }
    rounds.push(boxes);
  }

  const flat = new Uint8Array(128);
  for (let r = 0; r < 16; r++) {
    const src = rounds[decrypt ? 15 - r : r];
    flat.set(src, r * 8);
  }
  return flat;
}

const [sp0, sp1, sp2, sp3, sp4, sp5, sp6, sp7] = buildSPTables();
const ipTable = buildPerm64Tables(qrcIP);
const fpTable = buildPerm64Tables(qrcFP);
const [ipH0, ipH1, ipH2, ipH3, ipH4, ipH5, ipH6, ipH7] = ipTable.hi;
const [ipL0, ipL1, ipL2, ipL3, ipL4, ipL5, ipL6, ipL7] = ipTable.lo;
const [fpH0, fpH1, fpH2, fpH3, fpH4, fpH5, fpH6, fpH7] = fpTable.hi;
const [fpL0, fpL1, fpL2, fpL3, fpL4, fpL5, fpL6, fpL7] = fpTable.lo;

// Stage order for QRC decryption: decrypt(K2) -> encrypt(K1) -> decrypt(K0).
const qrcKey2Dec = buildSubkeys('!@#)(NHL', true);
const qrcKey1Enc = buildSubkeys('123ZXC!@', false);
const qrcKey0Dec = buildSubkeys('!@#)(*$%', true);

function desRounds(left, right, rk) {
  for (let o = 0; o < 128; o += 8) {
    const f =
      sp0[(((right & 1) << 5) | (right >>> 27)) ^ rk[o]] |
      sp1[((right >>> 23) & 63) ^ rk[o + 1]] |
      sp2[((right >>> 19) & 63) ^ rk[o + 2]] |
      sp3[((right >>> 15) & 63) ^ rk[o + 3]] |
      sp4[((right >>> 11) & 63) ^ rk[o + 4]] |
      sp5[((right >>> 7) & 63) ^ rk[o + 5]] |
      sp6[((right >>> 3) & 63) ^ rk[o + 6]] |
      sp7[(((right & 31) << 1) | (right >>> 31)) ^ rk[o + 7]];
    const next = (left ^ f) >>> 0;
    left = right;
    right = next;
  }
  return [right, left];
}

// Fast hex lookup table (-1 for invalid hex char).
const hexLut = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) hexLut[48 + i] = i;
for (let i = 0; i < 6; i++) {
  hexLut[65 + i] = 10 + i;
  hexLut[97 + i] = 10 + i;
}

export function decodeQRC(input) {
  if (input === '') return '';
  if (typeof input !== 'string' || input.length === 0 || (input.length & 15) !== 0) {
    throw new Error('Malformed QRC ciphertext');
  }
  const byteLen = input.length >>> 1;
  const bytes = new Uint8Array(byteLen);
  for (let i = 0, p = 0; i < byteLen; i++, p += 2) {
    const c1 = input.charCodeAt(p);
    const c2 = input.charCodeAt(p + 1);
    const hi = c1 < 128 ? hexLut[c1] : -1;
    const lo = c2 < 128 ? hexLut[c2] : -1;
    if (hi < 0 || lo < 0) throw new Error('Malformed QRC ciphertext');
    bytes[i] = (hi << 4) | lo;
  }

  for (let i = 0; i < byteLen; i += 8) {
    // QQ reverses bytes within each 32-bit half before IP.
    // Swapped bytes: [b3, b2, b1, b0, b7, b6, b5, b4].
    const b0 = bytes[i + 3];
    const b1 = bytes[i + 2];
    const b2 = bytes[i + 1];
    const b3 = bytes[i];
    const b4 = bytes[i + 7];
    const b5 = bytes[i + 6];
    const b6 = bytes[i + 5];
    const b7 = bytes[i + 4];

    // IP once; FP after stage 1 cancels IP before stage 2, and FP after stage 2 cancels IP before stage 3.
    let left = (ipH0[b0] | ipH1[b1] | ipH2[b2] | ipH3[b3] | ipH4[b4] | ipH5[b5] | ipH6[b6] | ipH7[b7]) >>> 0;
    let right = (ipL0[b0] | ipL1[b1] | ipL2[b2] | ipL3[b3] | ipL4[b4] | ipL5[b5] | ipL6[b6] | ipL7[b7]) >>> 0;

    [left, right] = desRounds(left, right, qrcKey2Dec);
    [left, right] = desRounds(left, right, qrcKey1Enc);
    [left, right] = desRounds(left, right, qrcKey0Dec);

    const o0 = left >>> 24;
    const o1 = (left >>> 16) & 0xff;
    const o2 = (left >>> 8) & 0xff;
    const o3 = left & 0xff;
    const o4 = right >>> 24;
    const o5 = (right >>> 16) & 0xff;
    const o6 = (right >>> 8) & 0xff;
    const o7 = right & 0xff;

    const outHi = (fpH0[o0] | fpH1[o1] | fpH2[o2] | fpH3[o3] | fpH4[o4] | fpH5[o5] | fpH6[o6] | fpH7[o7]) >>> 0;
    const outLo = (fpL0[o0] | fpL1[o1] | fpL2[o2] | fpL3[o3] | fpL4[o4] | fpL5[o5] | fpL6[o6] | fpL7[o7]) >>> 0;

    // Reverse each 32-bit word on output (swapWords).
    bytes[i] = outHi & 0xff;
    bytes[i + 1] = (outHi >>> 8) & 0xff;
    bytes[i + 2] = (outHi >>> 16) & 0xff;
    bytes[i + 3] = outHi >>> 24;
    bytes[i + 4] = outLo & 0xff;
    bytes[i + 5] = (outLo >>> 8) & 0xff;
    bytes[i + 6] = (outLo >>> 16) & 0xff;
    bytes[i + 7] = outLo >>> 24;
  }

  let inflated;
  try {
    inflated = inflate(bytes);
  } catch {
    throw new Error('Invalid QRC compression');
  }
  if (!(inflated instanceof Uint8Array) || inflated.byteLength > MAX_QRC_BYTES) {
    throw new Error('Invalid QRC compression');
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(inflated);
}

export function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
  return String(text || '').replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (whole, entity) => {
    if (entity[0] !== '#') return named[entity.toLowerCase()] || whole;
    const value = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? String.fromCodePoint(value) : whole;
  });
}

export function parseQRC(input) {
  const wrapped = /\bLyricContent="([\s\S]*?)"\s*(?=\/>|\w+=")/.exec(input) || /\bLyricContent="([\s\S]*?)"/.exec(input);
  const content = wrapped ? decodeEntities(wrapped[1]) : input;
  const lines = [];
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[(\d+),(\d+)\]/.exec(line);
    if (!header) continue;
    const start = Number(header[1]);
    let end = start + Number(header[2]);
    const body = line.slice(header[0].length);
    const words = [];
    const tags = /\((\d+),(\d+)\)/g;
    let match;
    let at = 0;
    while ((match = tags.exec(body))) {
      const text = body.slice(at, match.index);
      at = tags.lastIndex;
      if (!text) continue;
      const wordStart = Number(match[1]);
      const wordEnd = wordStart + Number(match[2]);
      words.push({ start: wordStart, end: wordEnd, text });
      end = Math.max(end, wordEnd);
    }
    const text = words.map(word => word.text).join('').trim();
    if (text && !body.slice(at).trim()) lines.push({ start, end, text, words });
  }
  return lines.sort((a, b) => a.start - b.start);
}

export function attachLyricTranslations(lines, translation) {
  for (const raw of translation.split(/\r?\n/)) {
    const matches = [...raw.matchAll(/\[(\d+):(\d+)(?:[.:](\d+))?\]/g)];
    if (!matches.length) continue;
    const last = matches[matches.length - 1];
    const text = decodeEntities(raw.slice(last.index + last[0].length)).trim();
    if (!text || text === '//') continue;
    for (const match of matches) {
      const time = Number(match[1]) * 60000 + Number(match[2]) * 1000 + Number(`0.${match[3] || 0}`) * 1000;
      let best;
      let gap = 1500;
      for (const line of lines) {
        const distance = Math.abs(line.start - time);
        if (distance < gap) { best = line; gap = distance; }
      }
      if (best && !best.translation) best.translation = text;
    }
  }
}

export function decodeBase64UTF8(value) {
  if (!value) return '';
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}
