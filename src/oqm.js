const fs = require("fs");

const SILENT_TAIL = Buffer.from([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]);
const MAX_UINT32 = 0xffffffff;

function patchOQM(filePath) {
  const fd = fs.openSync(filePath, "r+");
  try {
    const fileSize = fs.fstatSync(fd).size;
    if (fileSize < 24) throw new Error("OQM structure invalid: file too small");

    const hdrBuf = Buffer.alloc(16);
    const boxes = [];
    let off = 0;
    while (off + 8 <= fileSize) {
      const n = fs.readSync(fd, hdrBuf, 0, Math.min(16, fileSize - off), off);
      if (n < 8) break;
      let size = hdrBuf.readUInt32BE(0);
      const type = hdrBuf.toString("ascii", 4, 8);
      let hdr = 8;
      if (size === 1) {
        if (n < 16) break;
        const bigSize = hdrBuf.readBigUInt64BE(8);
        if (bigSize > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error("MP4 box size exceeds safe integer range");
        }
        size = Number(bigSize);
        hdr = 16;
      } else if (size === 0) {
        size = fileSize - off;
      }
      if (size < hdr || off + size > fileSize) break;
      boxes.push({ type, off, size, hdr });
      off += size;
    }

    const ftyp = boxes.find(b => b.type === "ftyp");
    const moov = boxes.find(b => b.type === "moov");
    const mdats = boxes.filter(b => b.type === "mdat");
    if (!ftyp || !moov || mdats.length !== 1) throw new Error("OQM structure invalid");
    const mdat = mdats[0];
    if (moov.off >= mdat.off) throw new Error("moov must precede mdat");
    if (mdat.off + mdat.size !== fileSize) throw new Error("mdat must be final box");

    const brandBuf = Buffer.alloc(4);
    fs.readSync(fd, brandBuf, 0, 4, ftyp.off + 8);
    const brand = brandBuf.toString("ascii");
    const order = boxes.map(b => b.type).join(">");

    // Idempotency guard: avoid appending duplicate Silent-Tail bytes if already patched.
    if (mdat.size - mdat.hdr >= SILENT_TAIL.length) {
      const tailCheck = Buffer.alloc(SILENT_TAIL.length);
      fs.readSync(fd, tailCheck, 0, SILENT_TAIL.length, fileSize - SILENT_TAIL.length);
      if (tailCheck.equals(SILENT_TAIL)) {
        return {
          brand,
          faststart: true,
          singleMdat: true,
          tailBytes: SILENT_TAIL.length,
          alreadyPatched: true,
          order
        };
      }
    }

    const newSize = mdat.size + SILENT_TAIL.length;
    if (mdat.hdr === 8 && newSize > MAX_UINT32) {
      throw new Error("MP4 32-bit mdat size overflow");
    }

    fs.writeSync(fd, SILENT_TAIL, 0, SILENT_TAIL.length, fileSize);
    if (mdat.hdr === 8) {
      const sz = Buffer.alloc(4);
      sz.writeUInt32BE(newSize, 0);
      fs.writeSync(fd, sz, 0, 4, mdat.off);
    } else {
      const sz = Buffer.alloc(8);
      sz.writeBigUInt64BE(BigInt(newSize), 0);
      fs.writeSync(fd, sz, 0, 8, mdat.off + 8);
    }

    return {
      brand,
      faststart: true,
      singleMdat: true,
      tailBytes: SILENT_TAIL.length,
      alreadyPatched: false,
      order
    };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { patchOQM, SILENT_TAIL };
