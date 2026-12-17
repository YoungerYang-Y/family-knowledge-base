import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  }
  return output;
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(byteLength = 20): string {
  return base32Encode(randomBytes(byteLength));
}

/** 基于 node:crypto 原生实现的 RFC 6238 TOTP（SHA-1、30 秒步长、6 位动态码）。 */
export function generateTotpCode(secretBase32: string, timestampMs = Date.now(), stepSec = 30): string {
  const counter = Math.floor(timestampMs / 1000 / stepSec);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const key = base32Decode(secretBase32);
  const hmac = createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const code =
    (((hmac[offset]! & 0x7f) << 24) |
      ((hmac[offset + 1]! & 0xff) << 16) |
      ((hmac[offset + 2]! & 0xff) << 8) |
      (hmac[offset + 3]! & 0xff)) %
    1_000_000;
  return String(code).padStart(6, '0');
}

export function matchTotpCodeStep(
  secretBase32: string,
  candidate: string,
  timestampMs = Date.now(),
  windowSteps = 1,
): number | null {
  const clean = candidate.trim();
  if (!/^\d{6}$/.test(clean)) return null;
  const candidateBuf = Buffer.from(clean, 'utf8');
  const baseStep = Math.floor(timestampMs / 30_000);

  let matchedStep: number | null = null;
  for (let delta = -windowSteps; delta <= windowSteps; delta++) {
    const step = baseStep + delta;
    const expected = generateTotpCode(secretBase32, step * 30_000);
    if (timingSafeEqual(candidateBuf, Buffer.from(expected, 'utf8')) && matchedStep === null) {
      matchedStep = step;
    }
  }
  return matchedStep;
}

export function verifyTotpCode(
  secretBase32: string,
  candidate: string,
  timestampMs = Date.now(),
  windowSteps = 1,
): boolean {
  return matchTotpCodeStep(secretBase32, candidate, timestampMs, windowSteps) !== null;
}
