'use strict';
/**
 * 零依赖二维码编码器（字节模式 / 版本 1–10 / 纠错等级 L·M·Q·H）
 *
 * 用途：把 iLink 扫码登录 URL 渲染成 PNG 或终端字符画，供 wb-push.js --bind 使用。
 * 只依赖 Node 内置 zlib（PNG 压缩），不引入任何 npm 包，离线可用。
 *
 * 编码链路：
 *   字节模式数据 → 位流（模式指示符+字符计数+载荷+终止符+补齐）→ 分块 Reed-Solomon
 *   → 交织 → 矩阵布局（定位/校正/定时/格式/版本图样）→ 8 掩码择优 → 输出模块矩阵
 *
 * 对外接口：
 *   encode(text, opts) -> { size, version, ecLevel, mask, modules }
 *     modules: 二维布尔数组，true=深色模块；不含静区
 *   toPngBuffer(modules, opts) -> Buffer（8 位灰度 PNG）
 *   toTerminal(modules, opts) -> string（ANSI 反白，深色模块为黑）
 *   writePngFile(modules, filePath, opts) -> { filePath, size, bytes }
 *
 * opts: { version, ecLevel: 'L'|'M'|'Q'|'H', mask: 0-7, scale, quiet }
 */

const fs = require('fs');
const zlib = require('zlib');

// ---------- GF(256) 运算（本原多项式 0x11D） ----------
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(function initGaloisField() {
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

function polyMul(a, b) {
  const r = new Array(a.length + b.length - 1).fill(0);
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) r[i + j] ^= gfMul(a[i], b[j]);
  }
  return r;
}

function rsGeneratorPoly(degree) {
  let g = [1];
  for (let i = 0; i < degree; i++) g = polyMul(g, [1, GF_EXP[i]]);
  return g;
}

// 系统化纠错码字：输入数据码字，输出 degree 个纠错码字
function rsEncode(dataCodewords, degree) {
  const gen = rsGeneratorPoly(degree);
  const rem = new Array(degree).fill(0);
  for (const byte of dataCodewords) {
    const factor = byte ^ rem[0];
    rem.shift();
    rem.push(0);
    if (factor !== 0) {
      for (let i = 0; i < degree; i++) rem[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return rem;
}

// ---------- 版本/纠错容量表（版本 1–10） ----------
// 每项：[纠错码字数/块, 组1块数, 组2块数]；组2 每块比组1 多 1 个数据码字。
const EC_TABLE = {
  1: { total: 26, L: [7, 1, 0], M: [10, 1, 0], Q: [13, 1, 0], H: [17, 1, 0] },
  2: { total: 44, L: [10, 1, 0], M: [16, 1, 0], Q: [22, 1, 0], H: [28, 1, 0] },
  3: { total: 70, L: [15, 1, 0], M: [26, 1, 0], Q: [18, 2, 0], H: [22, 2, 0] },
  4: { total: 100, L: [20, 1, 0], M: [18, 2, 0], Q: [26, 2, 0], H: [16, 4, 0] },
  5: { total: 134, L: [26, 1, 0], M: [24, 2, 0], Q: [18, 2, 2], H: [22, 2, 2] },
  6: { total: 172, L: [18, 2, 0], M: [16, 4, 0], Q: [24, 4, 0], H: [28, 4, 0] },
  7: { total: 196, L: [20, 2, 0], M: [18, 4, 0], Q: [18, 2, 4], H: [26, 4, 1] },
  8: { total: 242, L: [24, 2, 0], M: [22, 2, 2], Q: [22, 4, 2], H: [26, 4, 2] },
  9: { total: 292, L: [30, 2, 0], M: [22, 3, 2], Q: [20, 4, 4], H: [24, 4, 4] },
  10: { total: 346, L: [18, 2, 2], M: [26, 4, 1], Q: [24, 6, 2], H: [28, 6, 2] }
};

const MIN_VERSION = 1;
const MAX_VERSION = 10;

// 校正图样中心坐标（版本 1 无校正图样）
const ALIGN_POSITIONS = {
  1: [],
  2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34],
  7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50]
};

const EC_FORMAT_BITS = { L: 1, M: 0, Q: 3, H: 2 }; // 格式信息中的纠错等级编码

function versionSize(version) {
  return version * 4 + 17;
}

// 该版本该等级下的数据码字总数
function dataCodewordCount(version, ecLevel) {
  const spec = EC_TABLE[version][ecLevel];
  const blocks = spec[1] + spec[2];
  return EC_TABLE[version].total - spec[0] * blocks;
}

// 字节模式在该版本该等级下可容纳的字节数
function byteCapacity(version, ecLevel) {
  const countBits = version < 10 ? 8 : 16;
  const bits = dataCodewordCount(version, ecLevel) * 8;
  return Math.floor((bits - 4 - countBits) / 8);
}

// ---------- 位流 ----------
function buildCodewords(text, version, ecLevel) {
  const bytes = Buffer.from(text, 'utf8');
  const capacity = byteCapacity(version, ecLevel);
  if (bytes.length > capacity) {
    throw new Error(
      '内容过长：' + bytes.length + ' 字节，版本 ' + version + '（等级 ' + ecLevel +
      '）上限为 ' + capacity + ' 字节'
    );
  }
  const bits = [];
  const pushBits = (value, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  pushBits(0b0100, 4);                       // 字节模式指示符
  pushBits(bytes.length, version < 10 ? 8 : 16); // 字符计数指示符
  for (const b of bytes) pushBits(b, 8);

  const totalBits = dataCodewordCount(version, ecLevel) * 8;
  // 终止符：最多 4 个 0，且不超过容量
  for (let i = 0; i < 4 && bits.length < totalBits; i++) bits.push(0);
  // 补齐到字节边界
  while (bits.length % 8 !== 0) bits.push(0);
  // 填充字节
  const padBytes = [0xec, 0x11];
  let padIndex = 0;
  while (bits.length < totalBits) {
    pushBits(padBytes[padIndex++ % 2], 8);
  }

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    codewords.push(b);
  }
  return codewords;
}

// 分块 + 纠错 + 交织
function interleaveWithEc(dataCodewords, version, ecLevel) {
  const spec = EC_TABLE[version][ecLevel];
  const ecPerBlock = spec[0];
  const blocks = [];
  // 组1 块比组2 块少 1 个数据码字
  const totalBlocks = spec[1] + spec[2];
  const totalData = dataCodewords.length;
  const group1Len = spec[2] > 0 ? (totalData - spec[2]) / totalBlocks : totalData / spec[1];

  let offset = 0;
  for (let i = 0; i < totalBlocks; i++) {
    const len = i < spec[1] ? group1Len : group1Len + 1;
    const data = dataCodewords.slice(offset, offset + len);
    offset += len;
    blocks.push({ data, ec: rsEncode(data, ecPerBlock) });
  }

  const result = [];
  const maxData = Math.max(...blocks.map((b) => b.data.length));
  for (let i = 0; i < maxData; i++) {
    for (const b of blocks) if (i < b.data.length) result.push(b.data[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const b of blocks) result.push(b.ec[i]);
  }
  return result;
}

// ---------- 矩阵布局 ----------
function createMatrix(size) {
  const modules = [];
  const isFunction = [];
  for (let y = 0; y < size; y++) {
    modules.push(new Array(size).fill(false));
    isFunction.push(new Array(size).fill(false));
  }
  return { modules, isFunction };
}

function setFunction(modules, isFunction, col, row, dark) {
  modules[row][col] = dark;
  isFunction[row][col] = true;
}

function drawFinderPattern(modules, isFunction, centerX, centerY, size) {
  for (let dy = -4; dy <= 4; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      const x = centerX + dx;
      const y = centerY + dy;
      if (x >= 0 && x < size && y >= 0 && y < size) {
        // dist==4 是分隔带（浅色）；dist==2 是内圈白边
        setFunction(modules, isFunction, x, y, dist !== 2 && dist !== 4);
      }
    }
  }
}

function drawAlignmentPattern(modules, isFunction, centerX, centerY) {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      setFunction(modules, isFunction, centerX + dx, centerY + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
}

function drawFunctionPatterns(modules, isFunction, version) {
  const size = versionSize(version);

  // 定时图样
  for (let i = 0; i < size; i++) {
    setFunction(modules, isFunction, 6, i, i % 2 === 0);
    setFunction(modules, isFunction, i, 6, i % 2 === 0);
  }

  // 三个定位图样（含分隔带）
  drawFinderPattern(modules, isFunction, 3, 3, size);
  drawFinderPattern(modules, isFunction, size - 4, 3, size);
  drawFinderPattern(modules, isFunction, 3, size - 4, size);

  // 校正图样（跳过与定位图样重叠的三个角）
  const positions = ALIGN_POSITIONS[version];
  const n = positions.length;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const cornerTopLeft = i === 0 && j === 0;
      const cornerTopRight = i === 0 && j === n - 1;
      const cornerBottomLeft = i === n - 1 && j === 0;
      if (!cornerTopLeft && !cornerTopRight && !cornerBottomLeft) {
        drawAlignmentPattern(modules, isFunction, positions[i], positions[j]);
      }
    }
  }

  // 预留格式信息区（稍后写入），并把固定深色模块置位
  for (let i = 0; i <= 8; i++) {
    if (!isFunction[i][8]) setFunction(modules, isFunction, 8, i, false);
    if (!isFunction[8][i]) setFunction(modules, isFunction, i, 8, false);
  }
  for (let i = size - 8; i < size; i++) {
    if (!isFunction[i][8]) setFunction(modules, isFunction, 8, i, false);
    if (!isFunction[8][i]) setFunction(modules, isFunction, i, 8, false);
  }
  // 固定深色模块
  setFunction(modules, isFunction, 8, size - 8, true);

  // 版本信息区（版本 ≥ 7）
  if (version >= 7) {
    const bits = versionInfoBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunction(modules, isFunction, a, b, bit);
      setFunction(modules, isFunction, b, a, bit);
    }
  }
}

function versionInfoBits(version) {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

function formatInfoBits(ecLevel, mask) {
  const data = (EC_FORMAT_BITS[ecLevel] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function drawFormatBits(modules, isFunction, ecLevel, mask, version) {
  const size = versionSize(version);
  const bits = formatInfoBits(ecLevel, mask);
  const bit = (i) => ((bits >>> i) & 1) === 1;

  // 第一份：左上角周围
  for (let i = 0; i <= 5; i++) setFunction(modules, isFunction, 8, i, bit(i));
  setFunction(modules, isFunction, 8, 7, bit(6));
  setFunction(modules, isFunction, 8, 8, bit(7));
  setFunction(modules, isFunction, 7, 8, bit(8));
  for (let i = 9; i < 15; i++) setFunction(modules, isFunction, 14 - i, 8, bit(i));

  // 第二份：右上 / 左下
  for (let i = 0; i < 8; i++) setFunction(modules, isFunction, size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) setFunction(modules, isFunction, 8, size - 15 + i, bit(i));
  setFunction(modules, isFunction, 8, size - 8, true);
}

// 数据位蛇形填充（自右下角起、跳过第 6 列）
function drawCodewords(modules, isFunction, codewords, version) {
  const size = versionSize(version);
  const totalBits = codewords.length * 8;
  let bitIndex = 0;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunction[y][x] && bitIndex < totalBits) {
          const byte = codewords[bitIndex >>> 3];
          modules[y][x] = ((byte >>> (7 - (bitIndex & 7))) & 1) === 1;
          bitIndex++;
        }
      }
    }
  }
}

function maskCondition(mask, x, y) {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: throw new Error('非法掩码编号: ' + mask);
  }
}

function applyMask(modules, isFunction, mask, size) {
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!isFunction[y][x] && maskCondition(mask, x, y)) modules[y][x] = !modules[y][x];
    }
  }
}

// ---------- 掩码罚分（ISO/IEC 18004 四条规则） ----------
const PENALTY_N1 = 3;
const PENALTY_N2 = 3;
const PENALTY_N3 = 40;
const PENALTY_N4 = 10;

function addRunHistory(runHistory, runLength, size) {
  if (runHistory[0] === 0) runLength += size; // 首段补浅色边框
  runHistory.copyWithin(1, 0, runHistory.length - 1);
  runHistory[0] = runLength;
}

function countFinderPatterns(runHistory) {
  const n = runHistory[1];
  const core = n > 0 && runHistory[2] === n && runHistory[3] === n * 3 &&
    runHistory[4] === n && runHistory[5] === n;
  if (!core) return 0;
  let count = 0;
  if (runHistory[0] >= n * 4 && runHistory[6] >= n) count++;
  if (runHistory[6] >= n * 4 && runHistory[0] >= n) count++;
  return count;
}

function terminateAndCount(currentDark, currentRun, runHistory, size) {
  if (currentDark) {
    addRunHistory(runHistory, currentRun, size);
    currentRun = 0;
  }
  currentRun += size;
  addRunHistory(runHistory, currentRun, size);
  return countFinderPatterns(runHistory);
}

function penaltyScore(modules, size) {
  let result = 0;

  // 行
  for (let y = 0; y < size; y++) {
    let runColor = false;
    let runX = 0;
    const runHistory = new Int32Array(7);
    for (let x = 0; x < size; x++) {
      if (modules[y][x] === runColor) {
        runX++;
        if (runX === 5) result += PENALTY_N1;
        else if (runX > 5) result++;
      } else {
        addRunHistory(runHistory, runX, size);
        if (!runColor) result += countFinderPatterns(runHistory) * PENALTY_N3;
        runColor = modules[y][x];
        runX = 1;
      }
    }
    result += terminateAndCount(runColor, runX, runHistory, size) * PENALTY_N3;
  }

  // 列
  for (let x = 0; x < size; x++) {
    let runColor = false;
    let runY = 0;
    const runHistory = new Int32Array(7);
    for (let y = 0; y < size; y++) {
      if (modules[y][x] === runColor) {
        runY++;
        if (runY === 5) result += PENALTY_N1;
        else if (runY > 5) result++;
      } else {
        addRunHistory(runHistory, runY, size);
        if (!runColor) result += countFinderPatterns(runHistory) * PENALTY_N3;
        runColor = modules[y][x];
        runY = 1;
      }
    }
    result += terminateAndCount(runColor, runY, runHistory, size) * PENALTY_N3;
  }

  // 2×2 同色块
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = modules[y][x];
      if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) {
        result += PENALTY_N2;
      }
    }
  }

  // 深色模块占比失衡
  let dark = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (modules[y][x]) dark++;
  const total = size * size;
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  result += Math.max(k, 0) * PENALTY_N4;

  return result;
}

// ---------- 对外：编码 ----------
function encode(text, opts) {
  const options = opts || {};
  const ecLevel = String(options.ecLevel || 'M').toUpperCase();
  if (!EC_FORMAT_BITS.hasOwnProperty(ecLevel)) throw new Error('非法纠错等级: ' + ecLevel);
  const content = String(text);
  const contentBytes = Buffer.byteLength(content, 'utf8');

  let version = options.version;
  if (!version) {
    version = 0;
    for (let v = MIN_VERSION; v <= MAX_VERSION; v++) {
      if (contentBytes <= byteCapacity(v, ecLevel)) { version = v; break; }
    }
    if (!version) {
      const maxBytes = byteCapacity(MAX_VERSION, ecLevel);
      throw new Error(
        '内容过长：' + contentBytes + ' 字节，本编码器支持到版本 ' + MAX_VERSION +
        '（等级 ' + ecLevel + '，上限 ' + maxBytes + ' 字节）'
      );
    }
  }
  if (version < MIN_VERSION || version > MAX_VERSION) {
    throw new Error('版本超出范围（支持 ' + MIN_VERSION + '–' + MAX_VERSION + '）: ' + version);
  }

  const dataCodewords = buildCodewords(content, version, ecLevel);
  const allCodewords = interleaveWithEc(dataCodewords, version, ecLevel);
  const size = versionSize(version);

  // 先铺功能图样（结果与掩码无关）
  const base = createMatrix(size);
  drawFunctionPatterns(base.modules, base.isFunction, version);
  drawCodewords(base.modules, base.isFunction, allCodewords, version);

  const forcedMask = typeof options.mask === 'number' ? options.mask : null;
  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestModules = null;

  for (let mask = 0; mask < 8; mask++) {
    if (forcedMask !== null && mask !== forcedMask) continue;
    const modules = base.modules.map((row) => row.slice());
    const isFunction = base.isFunction;
    applyMask(modules, isFunction, mask, size);
    drawFormatBits(modules, isFunction, ecLevel, mask, version);
    const penalty = penaltyScore(modules, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = modules;
    }
  }

  return {
    size,
    version,
    ecLevel,
    mask: bestMask,
    modules: bestModules,
    byteLength: contentBytes
  };
}

// ---------- 对外：PNG ----------
const CRC_TABLE = (function buildCrcTable() {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

function toPngBuffer(modules, opts) {
  const options = opts || {};
  const moduleCount = modules.length;
  const scale = Math.max(1, Math.floor(options.scale || 8));
  const quiet = options.quiet === undefined ? 4 : Math.max(0, Math.floor(options.quiet));
  const pixelsPerSide = (moduleCount + quiet * 2) * scale;

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(pixelsPerSide, 0);
  ihdr.writeUInt32BE(pixelsPerSide, 4);
  ihdr[8] = 8;  // 位深
  ihdr[9] = 0;  // 颜色类型：灰度
  ihdr[10] = 0; // 压缩方法
  ihdr[11] = 0; // 滤波方法
  ihdr[12] = 0; // 隔行扫描

  const stride = pixelsPerSide + 1; // 每行前置 1 字节滤波类型
  const raw = Buffer.alloc(stride * pixelsPerSide, 0xff);
  for (let y = 0; y < pixelsPerSide; y++) raw[y * stride] = 0;

  for (let my = 0; my < moduleCount; my++) {
    for (let mx = 0; mx < moduleCount; mx++) {
      if (!modules[my][mx]) continue;
      const baseY = (my + quiet) * scale;
      const baseX = (mx + quiet) * scale;
      for (let dy = 0; dy < scale; dy++) {
        const rowStart = (baseY + dy) * stride + 1 + baseX;
        raw.fill(0x00, rowStart, rowStart + scale);
      }
    }
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function writePngFile(modules, filePath, opts) {
  const buf = toPngBuffer(modules, opts);
  fs.writeFileSync(filePath, buf);
  return { filePath, size: modules.length, bytes: buf.length };
}

// ---------- 对外：终端渲染 ----------
// 深色模块用「黑字白底」表示，避免依赖终端主题（浅色终端下默认前景色会是深色，
// 若不做反白，深色模块会变成浅色，扫码器可能识别失败）。
function toTerminal(modules, opts) {
  const options = opts || {};
  const quiet = options.quiet === undefined ? 2 : Math.max(0, Math.floor(options.quiet));
  const size = modules.length;
  const dark = (x, y) => x >= 0 && x < size && y >= 0 && y < size && modules[y][x];
  const lines = [];
  lines.push('\x1b[30;47m'); // 黑字白底
  for (let i = 0; i < quiet; i++) lines.push('  '.repeat(size + quiet * 2));
  // 两行并作一行：▀ ▄ █ 半块字符
  for (let y = 0; y < size; y += 2) {
    let line = '  '.repeat(quiet);
    for (let x = 0; x < size; x++) {
      const top = dark(x, y);
      const bottom = y + 1 < size ? dark(x, y + 1) : false;
      // 终端字符单元约为 1:2，两行并一行后模块天然接近正方
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    line += '  '.repeat(quiet);
    lines.push(line);
  }
  for (let i = 0; i < quiet; i++) lines.push('  '.repeat(size + quiet * 2));
  lines.push('\x1b[0m');
  return lines.join('\n');
}

module.exports = {
  encode,
  toPngBuffer,
  writePngFile,
  toTerminal,
  // 供自检使用
  _internal: { byteCapacity, dataCodewordCount, versionSize, EC_TABLE }
};
