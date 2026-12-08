import { deflateSync } from 'node:zlib';

const QR_VERSION = 10;
const QR_SIZE = 57;
const QR_DATA_CODEWORDS = 274;
const QR_BLOCK_LENGTHS = [68, 68, 69, 69];
const QR_ECC_CODEWORDS_PER_BLOCK = 18;

function multiply(left, right) {
  let result = 0;
  for (let bit = 7; bit >= 0; bit -= 1) {
    result = (result << 1) ^ ((result >>> 7) * 0x11d);
    result ^= ((right >>> bit) & 1) * left;
  }
  return result;
}

function reedSolomonGenerator(degree) {
  let polynomial = [1];
  let root = 1;
  for (let index = 0; index < degree; index += 1) {
    const next = new Array(polynomial.length + 1).fill(0);
    for (let position = 0; position < polynomial.length; position += 1) {
      next[position] ^= polynomial[position];
      next[position + 1] ^= multiply(polynomial[position], root);
    }
    polynomial = next;
    root = multiply(root, 2);
  }
  return polynomial;
}

function reedSolomonRemainder(data, degree) {
  const generator = reedSolomonGenerator(degree);
  const remainder = new Array(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder.shift();
    remainder.push(0);
    for (let index = 0; index < degree; index += 1) {
      remainder[index] ^= multiply(generator[index + 1], factor);
    }
  }
  return remainder;
}

function appendBits(bits, value, length) {
  for (let shift = length - 1; shift >= 0; shift -= 1) bits.push((value >>> shift) & 1);
}

function makeDataCodewords(text) {
  const data = Buffer.from(text, 'utf8');
  if (data.length > 271) throw new RangeError('QR link is too long to encode.');
  const bits = [];
  appendBits(bits, 0b0100, 4);
  appendBits(bits, data.length, 16);
  for (const byte of data) appendBits(bits, byte, 8);
  appendBits(bits, 0, Math.min(4, QR_DATA_CODEWORDS * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const codewords = [];
  for (let offset = 0; offset < bits.length; offset += 8) {
    codewords.push(bits.slice(offset, offset + 8).reduce((value, bit) => (value << 1) | bit, 0));
  }
  for (let pad = 0; codewords.length < QR_DATA_CODEWORDS; pad += 1) {
    codewords.push(pad % 2 ? 0x11 : 0xec);
  }
  return codewords;
}

function encodeCodewords(data) {
  let offset = 0;
  const blocks = QR_BLOCK_LENGTHS.map((length) => {
    const chunk = data.slice(offset, offset + length);
    offset += length;
    return { data: chunk, ecc: reedSolomonRemainder(chunk, QR_ECC_CODEWORDS_PER_BLOCK) };
  });
  const result = [];
  for (let index = 0; index < Math.max(...QR_BLOCK_LENGTHS); index += 1) {
    for (const block of blocks) if (index < block.data.length) result.push(block.data[index]);
  }
  for (let index = 0; index < QR_ECC_CODEWORDS_PER_BLOCK; index += 1) {
    for (const block of blocks) result.push(block.ecc[index]);
  }
  return result;
}

function bchRemainder(value, polynomial, degree) {
  let remainder = value << degree;
  const polynomialDegree = 31 - Math.clz32(polynomial);
  while (remainder && 31 - Math.clz32(remainder) >= polynomialDegree) {
    remainder ^= polynomial << (31 - Math.clz32(remainder) - polynomialDegree);
  }
  return remainder;
}

function reserve(matrix, x, y, value = false) {
  if (x >= 0 && x < QR_SIZE && y >= 0 && y < QR_SIZE) matrix[y][x] = value;
}

function drawFinder(matrix, centerX, centerY) {
  for (let dy = -4; dy <= 4; dy += 1) {
    for (let dx = -4; dx <= 4; dx += 1) {
      const distance = Math.max(Math.abs(dx), Math.abs(dy));
      reserve(matrix, centerX + dx, centerY + dy, distance !== 2 && distance !== 4);
    }
  }
}

function drawAlignment(matrix, centerX, centerY) {
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      reserve(matrix, centerX + dx, centerY + dy,
        Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
}

function drawVersion(matrix) {
  const bits = (QR_VERSION << 12) | bchRemainder(QR_VERSION, 0x1f25, 12);
  for (let index = 0; index < 18; index += 1) {
    const bit = ((bits >>> index) & 1) !== 0;
    const a = QR_SIZE - 11 + (index % 3);
    const b = Math.floor(index / 3);
    reserve(matrix, a, b, bit);
    reserve(matrix, b, a, bit);
  }
}

function drawFormat(matrix, mask) {
  const data = (0b01 << 3) | mask;
  const bits = ((data << 10) | bchRemainder(data, 0x537, 10)) ^ 0x5412;
  for (let index = 0; index <= 5; index += 1) reserve(matrix, 8, index, ((bits >>> index) & 1) !== 0);
  reserve(matrix, 8, 7, ((bits >>> 6) & 1) !== 0);
  reserve(matrix, 8, 8, ((bits >>> 7) & 1) !== 0);
  reserve(matrix, 7, 8, ((bits >>> 8) & 1) !== 0);
  for (let index = 9; index < 15; index += 1) reserve(matrix, 14 - index, 8, ((bits >>> index) & 1) !== 0);
  for (let index = 0; index < 8; index += 1) reserve(matrix, QR_SIZE - 1 - index, 8, ((bits >>> index) & 1) !== 0);
  for (let index = 8; index < 15; index += 1) reserve(matrix, 8, QR_SIZE - 15 + index, ((bits >>> index) & 1) !== 0);
  reserve(matrix, 8, QR_SIZE - 8, true);
}

function encodeMatrix(text) {
  const matrix = Array.from({ length: QR_SIZE }, () => new Array(QR_SIZE).fill(null));
  drawFinder(matrix, 3, 3);
  drawFinder(matrix, QR_SIZE - 4, 3);
  drawFinder(matrix, 3, QR_SIZE - 4);
  for (let index = 8; index < QR_SIZE - 8; index += 1) {
    reserve(matrix, index, 6, index % 2 === 0);
    reserve(matrix, 6, index, index % 2 === 0);
  }
  const alignmentPositions = [6, 28, 50];
  for (const centerY of alignmentPositions) {
    for (const centerX of alignmentPositions) {
      if ((centerX === 6 && centerY === 6)
        || (centerX === QR_SIZE - 7 && centerY === 6)
        || (centerX === 6 && centerY === QR_SIZE - 7)) continue;
      drawAlignment(matrix, centerX, centerY);
    }
  }
  drawFormat(matrix, 0);
  drawVersion(matrix);

  const bits = encodeCodewords(makeDataCodewords(text)).flatMap((byte) => {
    const output = [];
    appendBits(output, byte, 8);
    return output;
  });
  let bitIndex = 0;
  let upward = true;
  for (let right = QR_SIZE - 1; right >= 1; right -= 2) {
    if (right === 6) right -= 1;
    for (let step = 0; step < QR_SIZE; step += 1) {
      const y = upward ? QR_SIZE - 1 - step : step;
      for (let column = 0; column < 2; column += 1) {
        const x = right - column;
        if (matrix[y][x] !== null) continue;
        const value = bitIndex < bits.length ? bits[bitIndex++] !== 0 : false;
        matrix[y][x] = value !== ((x + y) % 2 === 0);
      }
    }
    upward = !upward;
  }
  drawFormat(matrix, 0);
  return matrix;
}

function pngChunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const body = Buffer.concat([name, data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

const crcTable = Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc >>> 0;
});

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

function qrGeometry(matrix, scale, quietZone) {
  const logicalSize = matrix.length + quietZone * 2;
  const size = logicalSize * scale;
  const paths = [];
  matrix.forEach((row, y) => row.forEach((dark, x) => {
    if (dark) paths.push(`M${x + quietZone} ${y + quietZone}h1v1h-1z`);
  }));
  return { logicalSize, size, path: paths.join('') };
}

export function createQrSvg(text, { scale = 6, quietZone = 4 } = {}) {
  const matrix = encodeMatrix(String(text));
  const { logicalSize, size, path } = qrGeometry(matrix, scale, quietZone);
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${logicalSize} ${logicalSize}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${path}" fill="#000"/></svg>`);
}

export function createQrPng(text, { scale = 6, quietZone = 4 } = {}) {
  const matrix = encodeMatrix(String(text));
  const { logicalSize, size } = qrGeometry(matrix, scale, quietZone);
  const rowLength = size * 4 + 1;
  const pixels = Buffer.alloc(rowLength * size, 255);
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * rowLength;
    pixels[rowStart] = 0;
    const qrY = Math.floor(y / scale) - quietZone;
    for (let x = 0; x < size; x += 1) {
      const qrX = Math.floor(x / scale) - quietZone;
      const dark = qrX >= 0 && qrX < QR_SIZE && qrY >= 0 && qrY < QR_SIZE && matrix[qrY][qrX];
      if (dark) {
        const pixel = rowStart + 1 + x * 4;
        pixels[pixel] = 0;
        pixels[pixel + 1] = 0;
        pixels[pixel + 2] = 0;
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  const compressed = deflateSync(pixels);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}
