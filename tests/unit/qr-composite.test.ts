import { describe, expect, it } from "vitest";

/**
 * Minimal real ISO/IEC 18004 QR Code Version 1-L (21x21, byte mode, up to 17 bytes)
 * generator & decoder for REV-006 composite QR decodability verification.
 * Uses synthetic non-payment strings only; zero external dependencies.
 */
const QR_SIZE = 21;
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[(GF_LOG[a]! + GF_LOG[b]!) % 255]!;
}

// Generator polynomial for 7 ECC codewords (Version 1-L: 19 data + 7 ECC = 26 codewords)
function computeRsEcc7(data: Uint8Array): Uint8Array {
  let gen = [1];
  for (let i = 0; i < 7; i += 1) {
    const next = new Array<number>(gen.length + 1).fill(0);
    const root = GF_EXP[i]!;
    for (let j = 0; j < gen.length; j += 1) {
      next[j] = (next[j] ?? 0) ^ gen[j]!;
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(gen[j]!, root);
    }
    gen = next;
  }
  const rem = new Uint8Array(7);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    for (let i = 0; i < 6; i += 1) {
      rem[i] = rem[i + 1]! ^ gfMul(gen[i + 1]!, factor);
    }
    rem[6] = gfMul(gen[7]!, factor);
  }
  return rem;
}

function isFunctionModule(r: number, c: number): boolean {
  if (r <= 8 && c <= 8) return true; // top-left finder + separator + format
  if (r <= 8 && c >= QR_SIZE - 8) return true; // top-right finder + separator + format
  if (r >= QR_SIZE - 8 && c <= 8) return true; // bottom-left finder + separator + format
  if (r === 6 || c === 6) return true; // timing patterns
  return false;
}

function encodeQrV1L(text: string): Uint8Array {
  const payload = new TextEncoder().encode(text);
  if (payload.length > 17) throw new Error("V1-L byte mode supports at most 17 bytes");

  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4); // byte mode
  pushBits(payload.length, 8);
  for (const b of payload) pushBits(b, 8);
  pushBits(0, Math.min(4, 19 * 8 - bits.length)); // terminator
  while (bits.length % 8 !== 0) bits.push(0);
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (bits.length < 19 * 8) {
    pushBits(padBytes[padIdx % 2]!, 8);
    padIdx += 1;
  }

  const data = new Uint8Array(19);
  for (let i = 0; i < 19; i += 1) {
    let v = 0;
    for (let b = 0; b < 8; b += 1) v = (v << 1) | bits[i * 8 + b]!;
    data[i] = v;
  }
  const ecc = computeRsEcc7(data);
  const codewords = new Uint8Array(26);
  codewords.set(data, 0);
  codewords.set(ecc, 19);

  const grid = new Uint8Array(QR_SIZE * QR_SIZE);
  const setMod = (r: number, c: number, dark: boolean) => {
    grid[r * QR_SIZE + c] = dark ? 1 : 0;
  };
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= QR_SIZE || c < 0 || c >= QR_SIZE) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const isCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setMod(r, c, inOuter && (isBorder || isCore));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, QR_SIZE - 7);
  drawFinder(QR_SIZE - 7, 0);

  for (let i = 8; i < QR_SIZE - 8; i += 1) {
    setMod(6, i, i % 2 === 0);
    setMod(i, 6, i % 2 === 0);
  }
  setMod(QR_SIZE - 8, 8, true); // dark module

  // Mask 0 ((r + c) % 2 === 0), EC level L (01) -> format bits 111011111000100 (0x77c4)
  const formatBits = 0x77c4;
  const fCoords1: Array<[number, number]> = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  const fCoords2: Array<[number, number]> = [
    [20, 8], [19, 8], [18, 8], [17, 8], [16, 8], [15, 8], [14, 8],
    [8, 13], [8, 14], [8, 15], [8, 16], [8, 17], [8, 18], [8, 19], [8, 20],
  ];
  for (let i = 0; i < 15; i += 1) {
    const bit = ((formatBits >> (14 - i)) & 1) === 1;
    const [r1, c1] = fCoords1[i]!;
    const [r2, c2] = fCoords2[i]!;
    setMod(r1, c1, bit);
    setMod(r2, c2, bit);
  }

  let bitIdx = 0;
  for (let col = QR_SIZE - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    const upward = ((QR_SIZE - 1 - col) >> 1) % 2 === 0;
    for (let step = 0; step < QR_SIZE; step += 1) {
      const r = upward ? QR_SIZE - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = col - dc;
        if (isFunctionModule(r, c)) continue;
        const cw = codewords[bitIdx >> 3] ?? 0;
        const rawBit = (cw >> (7 - (bitIdx & 7))) & 1;
        const masked = rawBit ^ ((r + c) % 2 === 0 ? 1 : 0);
        setMod(r, c, masked === 1);
        bitIdx += 1;
      }
    }
  }
  return grid;
}

function decodeQrV1LFromGrid(grid: Uint8Array): string {
  // Verify all 3 finder patterns (7x7 outer ring + 3x3 dark core)
  const checkFinder = (top: number, left: number) => {
    for (let dr = 0; dr < 7; dr += 1) {
      for (let dc = 0; dc < 7; dc += 1) {
        const expected =
          dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
            ? 1
            : 0;
        if (grid[(top + dr) * QR_SIZE + (left + dc)] !== expected) {
          throw new Error(`Finder pattern corrupted at (${top},${left})`);
        }
      }
    }
  };
  checkFinder(0, 0);
  checkFinder(0, QR_SIZE - 7);
  checkFinder(QR_SIZE - 7, 0);

  const bits: number[] = [];
  for (let col = QR_SIZE - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    const upward = ((QR_SIZE - 1 - col) >> 1) % 2 === 0;
    for (let step = 0; step < QR_SIZE; step += 1) {
      const r = upward ? QR_SIZE - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = col - dc;
        if (isFunctionModule(r, c)) continue;
        const mod = grid[r * QR_SIZE + c]!;
        bits.push(mod ^ ((r + c) % 2 === 0 ? 1 : 0));
      }
    }
  }
  const codewords = new Uint8Array(26);
  for (let i = 0; i < 26; i += 1) {
    let v = 0;
    for (let b = 0; b < 8; b += 1) v = (v << 1) | bits[i * 8 + b]!;
    codewords[i] = v;
  }
  const expectedEcc = computeRsEcc7(codewords.slice(0, 19));
  for (let i = 0; i < 7; i += 1) {
    if (codewords[19 + i] !== expectedEcc[i]) {
      throw new Error("Reed-Solomon ECC verification failed");
    }
  }
  const mode = (codewords[0]! >> 4) & 0xf;
  expect(mode).toBe(0b0100);
  const len = ((codewords[0]! & 0xf) << 4) | ((codewords[1]! >> 4) & 0xf);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = ((codewords[1 + i]! & 0xf) << 4) | ((codewords[2 + i]! >> 4) & 0xf);
  }
  return new TextDecoder().decode(out);
}

interface GrayImage {
  width: number;
  height: number;
  pixels: Uint8Array; // 0 = black, 255 = white
}

function renderQrToImage(grid: Uint8Array, quietModules = 4, modulePx = 10): GrayImage {
  const totalMods = QR_SIZE + quietModules * 2;
  const size = totalMods * modulePx;
  const pixels = new Uint8Array(size * size).fill(255);
  for (let r = 0; r < QR_SIZE; r += 1) {
    for (let c = 0; c < QR_SIZE; c += 1) {
      if (grid[r * QR_SIZE + c] === 1) {
        const y0 = (r + quietModules) * modulePx;
        const x0 = (c + quietModules) * modulePx;
        for (let dy = 0; dy < modulePx; dy += 1) {
          for (let dx = 0; dx < modulePx; dx += 1) {
            pixels[(y0 + dy) * size + (x0 + dx)] = 0;
          }
        }
      }
    }
  }
  return { width: size, height: size, pixels };
}

/**
 * Exact pixel-level reproduction of NotificationsView.vue:624-638 composite layout:
 * columns = Math.min(2, images.length), cell = 640, padding = 48, white background,
 * nearest-neighbor scaling (imageSmoothingEnabled = false).
 */
function composeQrImagesLikeUi(images: GrayImage[]): GrayImage {
  const columns = Math.min(2, images.length);
  const cell = 640;
  const width = columns * cell;
  const height = Math.ceil(images.length / columns) * cell;
  const pixels = new Uint8Array(width * height).fill(255);

  images.forEach((img, index) => {
    const scale = Math.min((cell - 48) / img.width, (cell - 48) / img.height);
    const w = Math.round(img.width * scale);
    const h = Math.round(img.height * scale);
    const ox = (index % columns) * cell + Math.floor((cell - w) / 2);
    const oy = Math.floor(index / columns) * cell + Math.floor((cell - h) / 2);
    for (let y = 0; y < h; y += 1) {
      const sy = Math.min(img.height - 1, Math.floor((y * img.height) / h));
      for (let x = 0; x < w; x += 1) {
        const sx = Math.min(img.width - 1, Math.floor((x * img.width) / w));
        pixels[(oy + y) * width + (ox + x)] = img.pixels[sy * img.width + sx]!;
      }
    }
  });
  return { width, height, pixels };
}

function downscaleAndBlur(img: GrayImage, factor = 2): GrayImage {
  const width = Math.floor(img.width / factor);
  const height = Math.floor(img.height / factor);
  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      let cnt = 0;
      for (let dy = 0; dy < factor; dy += 1) {
        for (let dx = 0; dx < factor; dx += 1) {
          sum += img.pixels[(y * factor + dy) * img.width + (x * factor + dx)]!;
          cnt += 1;
        }
      }
      pixels[y * width + x] = Math.round(sum / cnt);
    }
  }
  return { width, height, pixels };
}

function sampleQrFromCell(img: GrayImage, cellIndex: number, columns: number): Uint8Array {
  const cellW = Math.floor(img.width / columns);
  const cellH = cellW;
  const ox = (cellIndex % columns) * cellW;
  const oy = Math.floor(cellIndex / columns) * cellH;

  // Locate bounding box of dark pixels inside this cell (verifying quiet zone exists around it)
  let minX = cellW;
  let maxX = -1;
  let minY = cellH;
  let maxY = -1;
  for (let y = 0; y < cellH; y += 1) {
    for (let x = 0; x < cellW; x += 1) {
      if (img.pixels[(oy + y) * img.width + (ox + x)]! < 128) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  // Quiet zone must remain intact on all 4 sides
  expect(minX).toBeGreaterThan(8);
  expect(minY).toBeGreaterThan(8);
  expect(cellW - 1 - maxX).toBeGreaterThan(8);
  expect(cellH - 1 - maxY).toBeGreaterThan(8);

  const qrSpanX = maxX - minX + 1;
  const qrSpanY = maxY - minY + 1;
  const grid = new Uint8Array(QR_SIZE * QR_SIZE);
  for (let r = 0; r < QR_SIZE; r += 1) {
    const py = oy + minY + Math.floor(((r + 0.5) * qrSpanY) / QR_SIZE);
    for (let c = 0; c < QR_SIZE; c += 1) {
      const px = ox + minX + Math.floor(((c + 0.5) * qrSpanX) / QR_SIZE);
      grid[r * QR_SIZE + c] = img.pixels[py * img.width + px]! < 128 ? 1 : 0;
    }
  }
  return grid;
}

describe("REV-006: Composite QR layout decodability and downscale resilience", () => {
  it("decodes all QR codes cleanly from the 2-column composite and survives 50% downscale + box filter", () => {
    const payloads = ["NEXSUB-QR-ALPHA", "NEXSUB-QR-BETA", "NEXSUB-QR-GAMMA"];
    const sourceImages = payloads.map((text) => renderQrToImage(encodeQrV1L(text)));

    // 1) 2-QR composite (1280x640)
    const composite2 = composeQrImagesLikeUi(sourceImages.slice(0, 2));
    expect(composite2.width).toBe(1280);
    expect(composite2.height).toBe(640);
    expect(decodeQrV1LFromGrid(sampleQrFromCell(composite2, 0, 2))).toBe("NEXSUB-QR-ALPHA");
    expect(decodeQrV1LFromGrid(sampleQrFromCell(composite2, 1, 2))).toBe("NEXSUB-QR-BETA");

    // 2) Downscaled 50% with box averaging (simulating Telegram/mobile resize)
    const resized2 = downscaleAndBlur(composite2, 2);
    expect(resized2.width).toBe(640);
    expect(resized2.height).toBe(320);
    expect(decodeQrV1LFromGrid(sampleQrFromCell(resized2, 0, 2))).toBe("NEXSUB-QR-ALPHA");
    expect(decodeQrV1LFromGrid(sampleQrFromCell(resized2, 1, 2))).toBe("NEXSUB-QR-BETA");

    // 3) 3-QR composite (1280x1280) also decodes all 3 cleanly after resize
    const composite3 = composeQrImagesLikeUi(sourceImages);
    const resized3 = downscaleAndBlur(composite3, 2);
    expect(decodeQrV1LFromGrid(sampleQrFromCell(resized3, 0, 2))).toBe("NEXSUB-QR-ALPHA");
    expect(decodeQrV1LFromGrid(sampleQrFromCell(resized3, 1, 2))).toBe("NEXSUB-QR-BETA");
    expect(decodeQrV1LFromGrid(sampleQrFromCell(resized3, 2, 2))).toBe("NEXSUB-QR-GAMMA");
  });
});
