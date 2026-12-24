const fs = require("fs");
const SILENT_TAIL = Buffer.from([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]);

function patchOQM(filePath) {
  const fd = fs.openSync(filePath, "r+");
  try {
    const fileSize = fs.fstatSync(fd).size;
    const hdrBuf = Buffer.alloc(16);
    const boxes = [];
    let off = 0;
    while (off + 8 <= fileSize) {
      const n = fs.readSync(fd, hdrBuf, 0, Math.min(16, fileSize - off), off);
      if (n < 8) break;
      let size = hdrBuf.readUInt32BE(0);
      const type = hdrBuf.toString("ascii", 4, 8);
      let hdr = 8;
      if (size === 1 && n >= 16) {
        size = Number(hdrBuf.readBigUInt64BE(8));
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
    const newSize = mdat.size + SILENT_TAIL.length;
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
      brand: brandBuf.toString("ascii"),
      faststart: true,
      singleMdat: true,
      tailBytes: SILENT_TAIL.length,
      order: boxes.map(b => b.type).join(">")
    };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { patchOQM };
