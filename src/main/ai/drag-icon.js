'use strict';

const zlib = require('node:zlib');
const { nativeImage } = require('electron');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Buffer(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeAscii, dataBuf) {
  const typeBuf = Buffer.from(typeAscii, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcInput = Buffer.concat([typeBuf, dataBuf]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32Buffer(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

let cachedDragPngBuffer = null;

function buildValidPdfDragIconBuffer() {
  if (cachedDragPngBuffer) return cachedDragPngBuffer;
  const width = 24;
  const height = 24;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(height * stride, 0);

  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowOffset + 1 + x * 4;
      const insideCard = x >= 3 && x <= 20 && y >= 2 && y <= 21;
      if (!insideCard) continue;
      const isBorder = x === 3 || x === 20 || y === 2 || y === 21;
      const isFold = x >= 15 && y <= 7;
      const isTextLine = (y === 11 || y === 14 || y === 17) && x >= 6 && x <= (y === 17 ? 14 : 17);
      if (isBorder) {
        raw[px] = 37;
        raw[px + 1] = 99;
        raw[px + 2] = 235;
        raw[px + 3] = 255;
      } else if (isFold || isTextLine) {
        raw[px] = 255;
        raw[px + 1] = 255;
        raw[px + 2] = 255;
        raw[px + 3] = 255;
      } else {
        raw[px] = 59;
        raw[px + 1] = 130;
        raw[px + 2] = 246;
        raw[px + 3] = 242;
      }
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const compressed = zlib.deflateSync(raw);
  cachedDragPngBuffer = Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
  return cachedDragPngBuffer;
}

function getPdfDragIcon() {
  return nativeImage.createFromBuffer(buildValidPdfDragIconBuffer());
}

module.exports = { buildValidPdfDragIconBuffer, getPdfDragIcon };
