// Pure-JS QR Code SVG generator (Byte mode, EC Level L, Versions 1-8).
// Zero external dependencies; supports encoded invite URLs for custom room names.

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
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecLen) {
  let poly = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    for (let j = 0; j < ecLen - 1; j++) res[j] = res[j + 1];
    res[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        res[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return res;
}

// Version specs for EC Level L: [version, totalCodewords, dataCodewords, ecPerBlock, numBlocks, alignPos[]]
const VERSIONS = [
  [1, 26, 19, 7, 1, []],
  [2, 44, 34, 10, 1, [6, 18]],
  [3, 70, 55, 15, 1, [6, 22]],
  [4, 100, 80, 20, 1, [6, 26]],
  [5, 134, 108, 26, 1, [6, 30]],
  [6, 172, 136, 18, 2, [6, 34]],
  [7, 196, 156, 20, 2, [6, 22, 38]],
  [8, 242, 194, 24, 2, [6, 24, 42]],
];

function encodeData(bytes) {
  const spec = VERSIONS.find((v) => bytes.length + 2 <= v[2]);
  if (!spec) throw new Error("QR text too long");
  const [ver, , dataCap, ecPerBlock, numBlocks] = spec;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8); // Char count (versions 1-9)
  for (const b of bytes) pushBits(b, 8);
  // Terminator
  const maxBits = dataCap * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    codewords.push(b);
  }
  const padBytes = [0xec, 0x11];
  let pi = 0;
  while (codewords.length < dataCap) {
    codewords.push(padBytes[pi++ & 1]);
  }

  // Split into blocks & compute EC
  const blockLen = Math.floor(dataCap / numBlocks);
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let b = 0; b < numBlocks; b++) {
    const slice = codewords.slice(offset, offset + blockLen);
    offset += blockLen;
    dataBlocks.push(slice);
    ecBlocks.push(Array.from(rsEncode(slice, ecPerBlock)));
  }

  const final = [];
  for (let i = 0; i < blockLen; i++) {
    for (let b = 0; b < numBlocks; b++) final.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (let b = 0; b < numBlocks; b++) final.push(ecBlocks[b][i]);
  }
  return { spec, codewords: final };
}

function buildMatrix(spec, codewords) {
  const [ver, , , , , alignPos] = spec;
  const size = ver * 4 + 17;
  const grid = Array.from({ length: size }, () => new Int8Array(size)); // 0=empty, 1=black, -1=white
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setMod = (r, c, dark, fn = false) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    grid[r][c] = dark ? 1 : -1;
    if (fn) isFunc[r][c] = 1;
  };

  const drawFinder = (tr, tc) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const onBorder = r === 0 || r === 6 || c === 0 || c === 6;
        const inCore = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        setMod(tr + r, tc + c, inOuter && (onBorder || inCore), true);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setMod(6, i, i % 2 === 0, true);
    setMod(i, 6, i % 2 === 0, true);
  }

  // Alignment patterns
  for (const r of alignPos) {
    for (const c of alignPos) {
      const last = alignPos[alignPos.length - 1];
      const corner = (r === 6 && c === 6) || (r === 6 && c === last) || (r === last && c === 6);
      if (corner) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setMod(r + dr, c + dc, dark, true);
        }
      }
    }
  }

  // Version information (versions 7 and above)
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const versionBits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = ((versionBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setMod(b, a, bit, true);
      setMod(a, b, bit, true);
    }
  }

  // Dark module & reserve format info
  setMod(size - 8, 8, true, true);
  for (let i = 0; i < 9; i++) {
    if (!isFunc[8][i]) isFunc[8][i] = 1;
    if (!isFunc[i][8]) isFunc[i][8] = 1;
  }
  for (let i = 0; i < 8; i++) {
    isFunc[8][size - 1 - i] = 1;
    isFunc[size - 1 - i][8] = 1;
  }

  // Place data bits (mask 0: (r + c) % 2 === 0)
  const bits = [];
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i--) bits.push((cw >>> i) & 1);
  }
  let bi = 0;
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < size; i++) {
      const r = upward ? size - 1 - i : i;
      for (let dx = 0; dx < 2; dx++) {
        const c = col - dx;
        if (!isFunc[r][c]) {
          const bit = bi < bits.length ? bits[bi++] : 0;
          const masked = ((r + c) % 2 === 0) ? bit ^ 1 : bit;
          grid[r][c] = masked ? 1 : -1;
        }
      }
    }
    upward = !upward;
  }

  // Format info for EC Level L (01) + Mask 0 (000) -> 15-bit BCH + XOR 0x5412 = 0x77c4 (111011111000100)
  const fmt = 0x77c4;
  for (let i = 0; i < 15; i++) {
    const bit = ((fmt >>> (14 - i)) & 1) === 1;
    // Around top-left
    if (i < 6) setMod(8, i, bit, true);
    else if (i === 6) setMod(8, 7, bit, true);
    else if (i === 7) setMod(8, 8, bit, true);
    else if (i === 8) setMod(7, 8, bit, true);
    else setMod(14 - i, 8, bit, true);

    // Split top-right and bottom-left
    if (i < 8) setMod(size - 1 - i, 8, bit, true);
    else setMod(8, size - 15 + i, bit, true);
  }

  return { size, grid };
}

export function renderQrSvg(text) {
  const bytes = new TextEncoder().encode(text);
  const { spec, codewords } = encodeData(bytes);
  const { size, grid } = buildMatrix(spec, codewords);
  const quiet = 2;
  const full = size + quiet * 2;
  let path = "";
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (grid[r][c] === 1) {
        path += `M${c + quiet},${r + quiet}h1v1h-1z`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges"><rect width="${full}" height="${full}" fill="#ffffff"/><path d="${path}" fill="#111111"/></svg>`;
}
