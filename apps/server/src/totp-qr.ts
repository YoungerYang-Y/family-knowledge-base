/**
 * 纯 TypeScript 实现的 ISO/IEC 18004 二维码 SVG 生成器（Byte 模式、ECC-L 容错、Version 1–10）。
 * 零外部依赖、零外链请求，用于本地离线渲染 TOTP 绑定二维码。
 */

interface QrVersionSpec {
  version: number;
  totalCodewords: number;
  dataCodewords: number;
  ecPerBlock: number;
  blockDataLengths: readonly number[];
  alignmentCenters: readonly number[];
}

const QR_SPECS_L: readonly QrVersionSpec[] = [
  { version: 1, totalCodewords: 26, dataCodewords: 19, ecPerBlock: 7, blockDataLengths: [19], alignmentCenters: [] },
  { version: 2, totalCodewords: 44, dataCodewords: 34, ecPerBlock: 10, blockDataLengths: [34], alignmentCenters: [6, 18] },
  { version: 3, totalCodewords: 70, dataCodewords: 55, ecPerBlock: 15, blockDataLengths: [55], alignmentCenters: [6, 22] },
  { version: 4, totalCodewords: 100, dataCodewords: 80, ecPerBlock: 20, blockDataLengths: [80], alignmentCenters: [6, 26] },
  { version: 5, totalCodewords: 134, dataCodewords: 108, ecPerBlock: 26, blockDataLengths: [108], alignmentCenters: [6, 30] },
  { version: 6, totalCodewords: 172, dataCodewords: 136, ecPerBlock: 18, blockDataLengths: [68, 68], alignmentCenters: [6, 34] },
  { version: 7, totalCodewords: 196, dataCodewords: 156, ecPerBlock: 20, blockDataLengths: [78, 78], alignmentCenters: [6, 22, 38] },
  { version: 8, totalCodewords: 242, dataCodewords: 194, ecPerBlock: 24, blockDataLengths: [97, 97], alignmentCenters: [6, 24, 42] },
  { version: 9, totalCodewords: 292, dataCodewords: 232, ecPerBlock: 30, blockDataLengths: [116, 116], alignmentCenters: [6, 26, 46] },
  { version: 10, totalCodewords: 346, dataCodewords: 274, ecPerBlock: 18, blockDataLengths: [68, 68, 69, 69], alignmentCenters: [6, 28, 50] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly: number[] = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return Uint8Array.from(poly);
}

function rsComputeRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    for (let i = 0; i < ecCount - 1; i++) {
      rem[i] = rem[i + 1]!;
    }
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let i = 0; i < ecCount; i++) {
        rem[i] = rem[i]! ^ gfMul(gen[i + 1]!, factor);
      }
    }
  }
  return rem;
}

function chooseVersion(byteLen: number): QrVersionSpec {
  for (const spec of QR_SPECS_L) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const capacityBytes = Math.floor((spec.dataCodewords * 8 - 4 - countBits) / 8);
    if (byteLen <= capacityBytes) return spec;
  }
  throw new Error('QR payload exceeds supported Version 10 ECC-L capacity');
}

function buildFinalCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  // Byte 模式指示符 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const maxDataBits = spec.dataCodewords * 8;
  const terminatorLen = Math.min(4, maxDataBits - bits.length);
  for (let i = 0; i < terminatorLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(spec.dataCodewords);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j]!;
    data[byteIdx++] = v;
  }
  let padToggle = false;
  while (byteIdx < spec.dataCodewords) {
    data[byteIdx++] = padToggle ? 0x11 : 0xec;
    padToggle = !padToggle;
  }

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (const len of spec.blockDataLengths) {
    const block = data.slice(offset, offset + len);
    offset += len;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeRemainder(block, spec.ecPerBlock));
  }

  const out = new Uint8Array(spec.totalCodewords);
  let outIdx = 0;
  const maxBlockLen = Math.max(...spec.blockDataLengths);
  for (let i = 0; i < maxBlockLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) out[outIdx++] = block[i]!;
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      out[outIdx++] = ec[i]!;
    }
  }
  return out;
}

function formatBitsEccL(mask: number): number {
  const data = (0b01 << 3) | (mask & 0b111);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function maskCondition(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function applyFormatAndVersion(modules: boolean[][], size: number, version: number, mask: number): void {
  const f = formatBitsEccL(mask);
  const fBit = (i: number): boolean => Boolean((f >>> i) & 1);
  // 左上格式信息副本
  for (let i = 0; i <= 5; i++) modules[8]![i] = fBit(14 - i);
  modules[8]![7] = fBit(8);
  modules[8]![8] = fBit(7);
  modules[7]![8] = fBit(6);
  for (let i = 0; i <= 5; i++) modules[5 - i]![8] = fBit(5 - i);
  // 左下与右上格式信息副本
  for (let i = 0; i <= 6; i++) modules[size - 1 - i]![8] = fBit(14 - i);
  for (let i = 0; i <= 7; i++) modules[8]![size - 8 + i] = fBit(7 - i);

  if (version >= 7) {
    const v = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((v >>> i) & 1);
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      modules[a]![b] = bit;
      modules[b]![a] = bit;
    }
  }
}

function penaltyScore(modules: boolean[][], size: number): number {
  let score = 0;
  // 规则 1：同色连续 5 模块及以上惩罚
  for (let r = 0; r < size; r++) {
    let run = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r]![c] === modules[r]![c - 1]) {
        run++;
      } else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let c = 0; c < size; c++) {
    let run = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r]![c] === modules[r - 1]![c]) {
        run++;
      } else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  // 规则 2：2x2 同色块惩罚
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r]![c];
      if (v === modules[r]![c + 1] && v === modules[r + 1]![c] && v === modules[r + 1]![c + 1]) {
        score += 3;
      }
    }
  }
  // 规则 4：深浅模块占比失衡惩罚
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r]![c]) dark++;
    }
  }
  const pct = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

/** 将 UTF-8 字符串编码为标准 ISO/IEC 18004 二维码布尔矩阵。 */
export function encodeQrMatrix(text: string): { version: number; size: number; modules: boolean[][] } {
  const bytes = Buffer.from(text, 'utf8');
  const spec = chooseVersion(bytes.length);
  const size = 17 + 4 * spec.version;
  const codewords = buildFinalCodewords(bytes, spec);

  const isFunction = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const baseModules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));

  const setFn = (r: number, c: number, dark: boolean): void => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    isFunction[r]![c] = true;
    baseModules[r]![c] = dark;
  };

  // 定位符与分隔白边
  const drawFinder = (top: number, left: number): void => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFn(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // 时序图样
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // 对齐图样
  for (const rCenter of spec.alignmentCenters) {
    for (const cCenter of spec.alignmentCenters) {
      if (
        (rCenter <= 8 && cCenter <= 8) ||
        (rCenter <= 8 && cCenter >= size - 9) ||
        (rCenter >= size - 9 && cCenter <= 8)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFn(rCenter + dr, cCenter + dc, dist !== 1);
        }
      }
    }
  }

  // 固定黑模块及格式/版本信息保留区
  setFn(size - 8, 8, true);
  for (let i = 0; i <= 8; i++) {
    if (!isFunction[8]![i]) setFn(8, i, false);
    if (!isFunction[i]![8]) setFn(i, 8, false);
  }
  for (let i = size - 8; i < size; i++) {
    if (!isFunction[8]![i]) setFn(8, i, false);
    if (!isFunction[i]![8]) setFn(i, 8, false);
  }
  if (spec.version >= 7) {
    for (let r = 0; r < 6; r++) {
      for (let c = size - 11; c < size - 8; c++) {
        setFn(r, c, false);
        setFn(c, r, false);
      }
    }
  }

  // 按双列上下蛇形路径填充数据与纠错比特
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = rightCol - dx;
        if (isFunction[r]![c]) continue;
        let bit = false;
        if (bitIndex < totalBits) {
          bit = Boolean((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1);
          bitIndex++;
        }
        baseModules[r]![c] = bit;
      }
    }
    upward = !upward;
  }

  // 评估全部 8 种掩码并选取惩罚分最低的方案
  let bestModules = baseModules;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = baseModules.map((row, r) =>
      row.map((val, c) => (isFunction[r]![c] ? val : maskCondition(mask, r, c) ? !val : val)),
    );
    applyFormatAndVersion(candidate, size, spec.version, mask);
    const p = penaltyScore(candidate, size);
    if (p < bestPenalty) {
      bestPenalty = p;
      bestModules = candidate;
    }
  }

  return { version: spec.version, size, modules: bestModules };
}

/** 构造供验证器应用扫码的标准 RFC 6238 otpauth:// URI。 */
export function buildOtpAuthUri(opts: {
  userId: string;
  secretBase32: string;
  issuer?: string;
}): string {
  const issuer = opts.issuer ?? 'FKB';
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(opts.userId)}`;
  return `otpauth://totp/${label}?secret=${encodeURIComponent(opts.secretBase32)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

/** 本地渲染带 4 模块静区的内联 SVG 二维码，不在属性中泄露明文密钥。 */
export function renderQrSvg(text: string, pixelSize = 200): string {
  const { size, modules } = encodeQrMatrix(text);
  const quiet = 4;
  const viewSize = size + quiet * 2;
  const pathParts: string[] = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r]![c]) {
        pathParts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${pixelSize}" height="${pixelSize}" viewBox="0 0 ${viewSize} ${viewSize}" role="img" aria-label="TOTP 二维码" shape-rendering="crispEdges"><rect width="${viewSize}" height="${viewSize}" fill="#ffffff"/><path d="${pathParts.join('')}" fill="#0f172a"/></svg>`;
}
