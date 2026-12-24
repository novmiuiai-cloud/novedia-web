const fs = require("fs");
const crypto = require("crypto");

// Ported faithfully from Open Quality Method (OQM) SilentTailPatcher (MIT).
// Builds: ftyp (isom/512) -> moov (dual mp4a stsd + cloned second soun track + indexed silent tail) -> single DTS-interleaved mdat + silent AAC frames.

const SILENT_TAIL = Buffer.from([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]);
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf"]);
const ALLOWED_AUDIO_STBL = new Set([
  "stsd", "stsz", "stsc", "stts", "stco", "co64",
  "sbgp", "sgpd", "subs", "free", "skip", "ctts",
  "stss", "stps", "sdtp", "stdp"
]);
const CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_UINT32 = 0xffffffffn;
const MAX_MOOV_BYTES = 32 * 1024 * 1024;

class MP4Box {
  constructor(type, payload = Buffer.alloc(0), children = null) {
    this.type = type;
    this.payload = payload;
    this.children = children;
  }

  deepCopy() {
    if (this.children) {
      return new MP4Box(this.type, Buffer.alloc(0), this.children.map(c => c.deepCopy()));
    }
    return new MP4Box(this.type, Buffer.from(this.payload), null);
  }

  find(...pathParts) {
    let cur = this;
    for (const part of pathParts) {
      if (!cur || !cur.children) return null;
      cur = cur.children.find(c => c.type === part) || null;
    }
    return cur;
  }

  findAll(type) {
    return (this.children || []).filter(c => c.type === type);
  }

  bodyData() {
    if (!this.children) return this.payload;
    return Buffer.concat(this.children.map(c => c.serialize()));
  }

  serialize() {
    const body = this.bodyData();
    const total = BigInt(body.length) + 8n;
    const typeBuf = fourccBuf(this.type);
    if (total > MAX_UINT32) {
      const hdr = Buffer.alloc(16);
      hdr.writeUInt32BE(1, 0);
      typeBuf.copy(hdr, 4);
      hdr.writeBigUInt64BE(total + 8n, 8);
      return Buffer.concat([hdr, body]);
    }
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(Number(total), 0);
    typeBuf.copy(hdr, 4);
    return Buffer.concat([hdr, body]);
  }
}

function fourccBuf(value) {
  const raw = Buffer.from(String(value || "").padEnd(4, " ").slice(0, 4), "latin1");
  return raw;
}

function readFourCC(buf, offset) {
  if (offset < 0 || offset + 4 > buf.length) throw new Error("Truncated FourCC header.");
  return buf.toString("latin1", offset, offset + 4);
}

function readU32(buf, offset) {
  if (offset < 0 || offset + 4 > buf.length) throw new Error("Truncated 32-bit header.");
  return buf.readUInt32BE(offset);
}

function readIntBig(buf, offset, width) {
  if (offset < 0 || offset + width > buf.length) throw new Error("Truncated integer header.");
  if (width === 8) return buf.readBigUInt64BE(offset);
  return BigInt(buf.readUInt32BE(offset));
}

function packU32(val) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(Number(BigInt(val) & 0xffffffffn), 0);
  return b;
}

function packU64(val) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(val), 0);
  return b;
}

function packU32s(values) {
  const b = Buffer.alloc(values.length * 4);
  for (let i = 0; i < values.length; i++) {
    b.writeUInt32BE(Number(BigInt(values[i]) & 0xffffffffn), i * 4);
  }
  return b;
}

function writeIntBig(buf, offset, width, value) {
  if (offset < 0 || offset + width > buf.length) throw new Error("Write offset out of bounds.");
  const big = BigInt(value);
  if (width === 4) {
    if (big < 0n || big > MAX_UINT32) throw new Error("32-bit header value overflow.");
    buf.writeUInt32BE(Number(big), offset);
  } else {
    buf.writeBigUInt64BE(big, offset);
  }
}

function readTopLevel(fd, fileSizeBig) {
  const boxes = [];
  const head = Buffer.alloc(16);
  let pos = 0n;
  while (pos + 8n <= fileSizeBig) {
    const toRead = Number(fileSizeBig - pos < 16n ? fileSizeBig - pos : 16n);
    const n = fs.readSync(fd, head, 0, toRead, Number(pos));
    if (n < 8) break;
    const rawSize = head.readUInt32BE(0);
    const type = readFourCC(head, 4);
    let header = 8n;
    let size = BigInt(rawSize);
    if (rawSize === 1) {
      if (n < 16) throw new Error("Truncated 64-bit header.");
      size = head.readBigUInt64BE(8);
      header = 16n;
    } else if (rawSize === 0) {
      size = fileSizeBig - pos;
    }
    if (size < header || pos + size > fileSizeBig) {
      throw new Error(`Invalid box size for ${type}.`);
    }
    boxes.push({ type, start: pos, size, header });
    pos += size;
    if (boxes.length >= 10000) throw new Error("Top-level box count exceeded limit.");
  }
  return boxes;
}

function parseStrict(buf, depth = 0) {
  if (depth >= 16) throw new Error("Box nesting depth exceeded.");
  const result = [];
  let pos = 0;
  while (pos < buf.length) {
    if (pos + 8 > buf.length) throw new Error("Truncated child box.");
    const size = readU32(buf, pos);
    const type = readFourCC(buf, pos + 4);
    if (size < 8 || pos + size > buf.length) throw new Error(`Invalid child box size for ${type}.`);
    const payload = Buffer.from(buf.subarray(pos + 8, pos + size));
    if (CONTAINERS.has(type)) {
      result.push(new MP4Box(type, Buffer.alloc(0), parseStrict(payload, depth + 1)));
    } else {
      result.push(new MP4Box(type, payload, null));
    }
    pos += size;
  }
  return result;
}

function need(box, ...pathParts) {
  const b = box.find(...pathParts);
  if (!b) throw new Error(`Missing MP4 atom: ${pathParts.join("/")}.`);
  return b;
}

function tableCount(box, stride) {
  const b = box.payload;
  if (b.length < 8 || readU32(b, 0) !== 0) throw new Error(`Invalid ${box.type} header.`);
  const n = readU32(b, 4);
  if (n > 5_000_000 || b.length !== 8 + n * stride) throw new Error(`Invalid ${box.type} table length.`);
  return n;
}

function headerFields(box) {
  const b = box.payload;
  if (b.length === 0 || (b[0] !== 0 && b[0] !== 1)) {
    throw new Error(`Unsupported ${box.type} version.`);
  }
  const v1 = b[0] === 1;
  const width = v1 ? 8 : 4;
  const isTkhd = box.type === "tkhd";
  const offset = isTkhd ? (v1 ? 28 : 20) : (v1 ? 24 : 16);
  const duration = readIntBig(b, offset, width);
  const scale = isTkhd ? 0n : BigInt(readU32(b, offset - 4));
  return { offset, width, duration, scale };
}

function readDesc(buf, start, limit = buf.length) {
  if (start < 0 || start >= limit) throw new Error("Missing AAC esds descriptor.");
  const tag = buf[start];
  let pos = start + 1;
  let len = 0;
  for (let i = 0; i < 4; i++) {
    if (pos >= limit) throw new Error("Truncated AAC esds descriptor.");
    const v = buf[pos++];
    len = len * 128 + (v & 0x7f);
    if ((v & 0x80) === 0) {
      if (pos + len > limit) throw new Error("Invalid AAC descriptor length.");
      return { tag, start: pos, end: pos + len };
    }
  }
  throw new Error("Invalid AAC descriptor format.");
}

function packDesc(tag, payload) {
  const l = payload.length;
  const hdr = Buffer.from([
    tag,
    0x80 | ((l >> 21) & 0x7f),
    0x80 | ((l >> 14) & 0x7f),
    0x80 | ((l >> 7) & 0x7f),
    l & 0x7f
  ]);
  return Buffer.concat([hdr, payload]);
}

function patchAudioDescription(stsd) {
  const data = stsd.payload;
  if (data.length < 44 || readU32(data, 0) !== 0 || readU32(data, 4) !== 1) {
    throw new Error("Unsupported audio stsd description.");
  }
  const sample = Buffer.from(data.subarray(8));
  if (
    readFourCC(sample, 4) !== "mp4a" ||
    readU32(sample, 0) !== sample.length ||
    sample.length < 36 ||
    sample[16] !== 0 || sample[17] !== 0 ||
    sample[24] !== 0 || sample[25] !== 2
  ) {
    throw new Error("Audio must be unencrypted stereo AAC.");
  }
  const entries = parseStrict(Buffer.from(sample.subarray(36)));
  const esds = entries.find(e => e.type === "esds");
  if (!esds || entries.some(e => e.type === "sinf" || e.type === "wave")) {
    throw new Error("Unsupported AAC esds box.");
  }
  const e = esds.payload;
  if (e.length < 4 || readU32(e, 0) !== 0) throw new Error("Unsupported esds flags.");
  const dec = readDesc(e, 4);
  if (dec.tag !== 3 || dec.end - dec.start < 3 || e[dec.start + 2] !== 0) {
    throw new Error("Unsupported ES descriptor.");
  }

  let rateIdx = -1;
  const rebuiltParts = [];
  let pos = dec.start + 3;
  while (pos < dec.end) {
    const item = readDesc(e, pos, dec.end);
    if (item.tag !== 4) {
      rebuiltParts.push(e.subarray(pos, item.end));
    } else {
      if (item.end - item.start < 13 || e[item.start] !== 64) {
        throw new Error("Audio codec must be AAC.");
      }
      const nestedParts = [];
      let at = item.start + 13;
      while (at < item.end) {
        const sub = readDesc(e, at, item.end);
        if (sub.tag !== 5) {
          nestedParts.push(e.subarray(at, sub.end));
        } else {
          const cfg = e.subarray(sub.start, sub.end);
          if (rateIdx >= 0 || cfg.length < 2 || (cfg[0] >> 3) !== 2 || (cfg[1] & 127) !== 16) {
            throw new Error("Audio must be stereo AAC-LC.");
          }
          rateIdx = ((cfg[0] & 7) << 1) | (cfg[1] >> 7);
          if (rateIdx >= AAC_RATES.length) throw new Error("Unrecognized AAC sample rate.");

          // Verify trailing AudioSpecificConfig bits match standard stereo AAC-LC (or SBR sync extension).
          const extraBits = Array.from(cfg.subarray(2), b => b.toString(2).padStart(8, "0")).join("");
          const validExtra =
            !extraBits.includes("1") ||
            (extraBits.startsWith("0101011011100101") && /^0*$/.test(extraBits.slice(16)));
          if (!validExtra) throw new Error("Unsupported AAC configuration.");

          const rBin = rateIdx.toString(2).padStart(4, "0");
          let bits = "00010" + rBin + "0000000000001" + rBin + "00000001000000000000000010000";
          if (bits.length % 8 !== 0) bits += "0".repeat(8 - (bits.length % 8));
          bits += "00000000";
          const cfgBytes = Buffer.alloc(bits.length / 8);
          for (let i = 0; i < cfgBytes.length; i++) {
            cfgBytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
          }
          nestedParts.push(packDesc(5, cfgBytes));
        }
        at = sub.end;
      }
      const dcd = Buffer.concat([e.subarray(item.start, item.start + 13), ...nestedParts]);
      rebuiltParts.push(packDesc(4, dcd));
    }
    pos = item.end;
  }

  if (rateIdx < 0) throw new Error("Missing AAC AudioSpecificConfig.");
  const esBody = Buffer.concat([e.subarray(dec.start, dec.start + 3), ...rebuiltParts]);
  esds.payload = Buffer.concat([e.subarray(0, 4), packDesc(3, esBody), e.subarray(dec.end)]);

  const rep = Buffer.concat([sample.subarray(8, 36), ...entries.map(ent => ent.serialize())]);
  const outStsd = Buffer.concat([packU32s([0, 2]), sample, new MP4Box("mp4a", rep).serialize()]);
  return { sampleRate: AAC_RATES[rateIdx], patchedStsd: outStsd };
}

function updateOptionalTables(children, samples, tailFrames) {
  for (const item of children) {
    let p = item.payload;
    if (item.type === "sbgp") {
      if (p.length === 0 || (p[0] !== 0 && p[0] !== 1)) throw new Error("Unsupported sbgp version.");
      const h = p[0] === 1 ? 12 : 8;
      if (p.length < h + 4) throw new Error("Truncated sbgp header.");
      const groups = readU32(p, h);
      if (p.length !== h + 4 + groups * 8) throw new Error("Invalid sbgp table.");
      let cov = 0;
      for (let g = 0; g < groups; g++) cov += readU32(p, h + 4 + g * 8);
      if (cov > samples) throw new Error("sbgp sample coverage out of range.");
      const extra = samples - cov + tailFrames;
      if (groups > 0 && readU32(p, p.length - 4) === 0) {
        const prev = readU32(p, p.length - 8);
        p = Buffer.from(p);
        writeIntBig(p, p.length - 8, 4, BigInt(prev) + BigInt(extra));
        item.payload = p;
      } else {
        item.payload = Buffer.concat([
          p.subarray(0, h),
          packU32(groups + 1),
          p.subarray(h + 4),
          packU32s([extra, 0])
        ]);
      }
    } else if (item.type === "ctts") {
      const n = tableCount(item, 8);
      let cov = 0;
      for (let i = 0; i < n; i++) {
        cov += readU32(p, 8 + i * 8);
        if (readU32(p, 12 + i * 8) !== 0) throw new Error("Unsupported non-zero audio ctts offset.");
      }
      if (cov !== samples) throw new Error("Incomplete audio ctts table.");
      item.payload = Buffer.concat([packU32s([0, n + 1]), p.subarray(8), packU32s([tailFrames, 0])]);
    } else if (item.type === "stss" || item.type === "stps") {
      const n = tableCount(item, 4);
      let prev = 0;
      for (let i = 0; i < n; i++) {
        const v = readU32(p, 8 + i * 4);
        if (v <= prev || v > samples) throw new Error("Invalid audio sync table.");
        prev = v;
      }
      const extras = [];
      for (let i = 0; i < tailFrames; i++) extras.push(samples + i + 1);
      item.payload = Buffer.concat([packU32s([0, n + tailFrames]), p.subarray(8), packU32s(extras)]);
    } else if (item.type === "sdtp" || item.type === "stdp") {
      const stride = item.type === "sdtp" ? 1 : 2;
      if (p.length !== 4 + stride * samples) throw new Error("Invalid audio dependency table.");
      item.payload = Buffer.concat([p, Buffer.alloc(stride * tailFrames)]);
    }
  }
}

function extendEditList(audio, audioDur, ah, mh, th, rate, movieTail) {
  let extra = movieTail;
  const edts = audio.find("edts");
  if (!edts) {
    const exp = BigInt(Math.round((Number(audioDur) * Number(mh.scale)) / Number(ah.scale)));
    const diff = th.duration >= exp ? th.duration - exp : exp - th.duration;
    if (diff > 1n) throw new Error("Inconsistent untrimmed audio duration.");
    return extra;
  }
  const elst = need(edts, "elst");
  const p = Buffer.from(elst.payload);
  if (p.length === 0 || (p[0] !== 0 && p[0] !== 1)) throw new Error("Unsupported elst version.");
  const w = p[0] === 1 ? 8 : 4;
  const count = readU32(p, 4);
  const stride = 2 * w + 4;
  if ((count !== 1 && count !== 2) || p.length !== 8 + count * stride) {
    throw new Error("Unsupported audio edit list structure.");
  }
  const at = 8 + (count - 1) * stride;
  const seg = readIntBig(p, at, w);
  const mTime = readIntBig(p, at + w, w);
  if (readU32(p, at + 2 * w) !== 65536) throw new Error("Audio edit list rate is not 1.0.");

  let emptySeg = 0n;
  if (count === 2) {
    let allFF = true;
    for (let i = 0; i < w; i++) {
      if (p[8 + w + i] !== 0xff) {
        allFF = false;
        break;
      }
    }
    if (!allFF || readU32(p, 8 + 2 * w) !== 65536) {
      throw new Error("Unsupported empty edit in elst.");
    }
    emptySeg = readIntBig(p, 8, w);
  }

  const expDur = seg + emptySeg;
  const durDiff = th.duration >= expDur ? th.duration - expDur : expDur - th.duration;
  if (durDiff > 1n || audioDur < mTime) throw new Error("Audio elst does not match tkhd duration.");

  const diff = (audioDur - mTime) * mh.scale - seg * ah.scale;
  const absDiff = diff < 0n ? -diff : diff;
  const maxDiff = BigInt(Math.ceil((2048.0 * Number(ah.scale)) / rate)) * mh.scale;
  if (absDiff > maxDiff) throw new Error("Audio priming trim exceeds limit.");

  if (diff > 0n) extra += (diff + ah.scale - 1n) / ah.scale;
  writeIntBig(p, at, w, seg + extra);
  elst.payload = p;
  return extra;
}

function streamCopy(rFd, wFd, offsetBig, lengthBig, copyBuf) {
  let rem = lengthBig;
  let off = Number(offsetBig);
  while (rem > 0n) {
    const chunk = Number(rem < BigInt(copyBuf.length) ? rem : BigInt(copyBuf.length));
    const n = fs.readSync(rFd, copyBuf, 0, chunk, off);
    if (n <= 0) throw new Error("Unexpected EOF while streaming mdat.");
    let written = 0;
    while (written < n) {
      written += fs.writeSync(wFd, copyBuf, written, n - written);
    }
    off += n;
    rem -= BigInt(n);
  }
}

function writeAll(fd, buf) {
  let written = 0;
  while (written < buf.length) {
    written += fs.writeSync(fd, buf, written, buf.length - written);
  }
}

function patchOQM(filePath) {
  let inFd = fs.openSync(filePath, "r");
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString("hex")}.oqm.tmp`;
  let outFd = null;
  let renamed = false;

  try {
    const fileSizeNum = fs.fstatSync(inFd).size;
    const fileSize = BigInt(fileSizeNum);
    if (fileSize < 16n) throw new Error("OQM structure invalid: file too small.");

    const top = readTopLevel(inFd, fileSize);
    const lastBox = top[top.length - 1];
    if (!lastBox || lastBox.start + lastBox.size !== fileSize) {
      throw new Error("Unsupported MP4 layout.");
    }
    if (top.some(b => b.type === "moof" || b.type === "sidx" || b.type === "mfra" || b.type === "ssix")) {
      throw new Error("Fragmented MP4 layout is not supported.");
    }

    const moovs = top.filter(b => b.type === "moov");
    const mdats = top.filter(b => b.type === "mdat");
    if (moovs.length !== 1 || mdats.length === 0) throw new Error("Unsupported moov/mdat structure.");
    const moovInfo = moovs[0];
    if (moovInfo.header !== 8n || moovInfo.size > BigInt(MAX_MOOV_BYTES)) {
      throw new Error("Unsupported moov index structure.");
    }

    const moovRaw = Buffer.alloc(Number(moovInfo.size));
    const moovRead = fs.readSync(inFd, moovRaw, 0, moovRaw.length, Number(moovInfo.start));
    if (moovRead !== moovRaw.length) throw new Error("Failed to read moov atom.");
    const parsedMoov = parseStrict(moovRaw);
    const root = parsedMoov[0];
    if (!root || root.type !== "moov") throw new Error("Invalid moov atom.");

    const tracks = root.findAll("trak");
    const handlerOf = trak => readFourCC(need(trak, "mdia", "hdlr").payload, 8);
    const videoTracks = tracks.filter(t => handlerOf(t) === "vide");
    const audioTracks = tracks.filter(t => handlerOf(t) === "soun");
    if (videoTracks.length !== 1) throw new Error("File must contain exactly 1 video track.");

    // Idempotency guard: already patched files contain 2 soun tracks and end with SILENT_TAIL.
    if (audioTracks.length === 2) {
      const tailCheck = Buffer.alloc(SILENT_TAIL.length);
      fs.readSync(inFd, tailCheck, 0, SILENT_TAIL.length, fileSizeNum - SILENT_TAIL.length);
      if (tailCheck.equals(SILENT_TAIL)) {
        return {
          brand: "isom",
          faststart: true,
          singleMdat: mdats.length === 1,
          dualAudioTracks: true,
          alreadyPatched: true,
          order: top.map(b => b.type).join(">")
        };
      }
    }

    if (audioTracks.length !== 1) {
      throw new Error(audioTracks.length === 0 ? "OQM requires 1 stereo AAC-LC audio track." : "File contains more than 1 audio track.");
    }

    const audio = audioTracks[0];
    const media = need(audio, "mdia");
    const minf = need(media, "minf");
    const stbl = need(minf, "stbl");

    const dref = need(minf, "dinf", "dref").payload;
    if (dref.length < 8 || readU32(dref, 0) !== 0) throw new Error("Invalid dref box.");
    const refs = parseStrict(Buffer.from(dref.subarray(8)));
    if (refs.length !== readU32(dref, 4) || refs.length === 0) throw new Error("Invalid dref count.");
    for (const ref of refs) {
      if (ref.type !== "url " || readU32(ref.payload, 0) !== 1) {
        throw new Error("External media references are not supported.");
      }
    }

    const stblChildren = stbl.children || [];
    if (!stblChildren.every(c => ALLOWED_AUDIO_STBL.has(c.type))) {
      throw new Error("Audio stbl table contains unsupported atoms.");
    }

    const stsd = need(stbl, "stsd");
    const { sampleRate, patchedStsd } = patchAudioDescription(stsd);

    const stsz = need(stbl, "stsz");
    const stszData = stsz.payload;
    if (stszData.length < 12 || readU32(stszData, 0) !== 0) throw new Error("Invalid stsz box.");
    const uniform = readU32(stszData, 4);
    const samples = readU32(stszData, 8);
    if (samples === 0 || samples > 5_000_000 || stszData.length !== 12 + (uniform !== 0 ? 0 : samples * 4)) {
      throw new Error("Invalid stsz sample count.");
    }
    const sizeAt = i => (uniform !== 0 ? uniform : readU32(stszData, 12 + 4 * i));

    const stsc = need(stbl, "stsc");
    const runs = tableCount(stsc, 12);
    if (stbl.find("stco") && stbl.find("co64")) throw new Error("Duplicate stco/co64 tables.");
    const offsetsBox = stbl.find("stco") || need(stbl, "co64");
    const oldWidth = offsetsBox.type === "co64" ? 8 : 4;
    const chunks = tableCount(offsetsBox, oldWidth);
    const firstChunk = i => readU32(stsc.payload, 8 + 12 * i);
    if (runs === 0 || chunks === 0 || firstChunk(0) !== 1) throw new Error("Invalid audio chunks.");
    for (let i = 0; i < runs; i++) {
      const fc = firstChunk(i);
      if (i > 0 && fc <= firstChunk(i - 1)) throw new Error("Invalid audio stsc chunk mapping.");
      if (fc > chunks || readU32(stsc.payload, 12 + 12 * i) === 0 || readU32(stsc.payload, 16 + 12 * i) !== 1) {
        throw new Error("Invalid audio stsc chunk mapping.");
      }
    }

    let run = 0;
    let sampled = 0;
    for (let i = 0; i < chunks; i++) {
      if (run + 1 < runs && firstChunk(run + 1) === i + 1) run++;
      const n = readU32(stsc.payload, 12 + 12 * run);
      if (sampled + n > samples) throw new Error("Total sample count exceeds stsz.");
      let bytes = 0n;
      for (let s = 0; s < n; s++) {
        const sz = sizeAt(sampled++);
        if (sz === 0) throw new Error("Empty audio sample detected.");
        bytes += BigInt(sz);
      }
      const at = readIntBig(offsetsBox.payload, 8 + i * oldWidth, oldWidth);
      if (!mdats.some(m => at >= m.start + m.header && at + bytes <= m.start + m.size)) {
        throw new Error("Audio chunk offset outside mdat.");
      }
    }
    if (sampled !== samples) throw new Error("Incomplete audio sample mapping.");

    const stts = need(stbl, "stts");
    const timingCount = tableCount(stts, 8);
    const timing = [];
    let audioDur = 0n;
    let timed = 0;
    for (let i = 0; i < timingCount; i++) {
      const c = readU32(stts.payload, 8 + 8 * i);
      const d = readU32(stts.payload, 12 + 8 * i);
      if (c === 0 || d === 0) throw new Error("Invalid stts timing.");
      timing.push({ count: c, delta: d });
      timed += c;
      audioDur += BigInt(c) * BigInt(d);
    }
    if (timed !== samples) throw new Error("Audio stts/stsz sample count mismatch.");

    const mdhd = need(media, "mdhd");
    const mvhd = need(root, "mvhd");
    const tkhd = need(audio, "tkhd");
    const ah = headerFields(mdhd);
    const mh = headerFields(mvhd);
    const th = headerFields(tkhd);
    const durDiff = ah.duration >= audioDur ? ah.duration - audioDur : audioDur - ah.duration;
    const maxDurDiff = BigInt(Math.ceil((2048.0 * Number(ah.scale)) / sampleRate));
    if (
      ah.scale === 0n || mh.scale === 0n || ah.duration === 0n ||
      durDiff > maxDurDiff ||
      tkhd.payload.length <= 3 || (tkhd.payload[3] & 1) === 0 || th.duration === 0n
    ) {
      throw new Error("Inconsistent audio header duration.");
    }

    const tailFrames = Math.max(10, Math.ceil((0.35 * sampleRate) / 1024.0));
    updateOptionalTables(stblChildren, samples, tailFrames);

    const audioTail = BigInt(Math.floor((tailFrames * 1024.0 * Number(ah.scale)) / sampleRate));
    const movieTail = BigInt(Math.round((Number(audioTail) * Number(mh.scale)) / Number(ah.scale)));
    if (movieTail === 0n) throw new Error("Silent tail duration is zero.");

    const editExtra = extendEditList(audio, audioDur, ah, mh, th, sampleRate, movieTail);
    const tkhdP = Buffer.from(tkhd.payload);
    writeIntBig(tkhdP, th.offset, th.width, th.duration + editExtra);
    tkhd.payload = tkhdP;

    const mdhdP = Buffer.from(mdhd.payload);
    writeIntBig(mdhdP, ah.offset, ah.width, ah.duration + audioTail);
    mdhd.payload = mdhdP;

    for (let i = 0; i < tailFrames; i++) {
      const cur = BigInt(Math.floor(((i + 1) * 1024.0 * Number(ah.scale)) / sampleRate));
      const prev = BigInt(Math.floor((i * 1024.0 * Number(ah.scale)) / sampleRate));
      const d = cur - prev;
      if (d <= 0n || d > MAX_UINT32) throw new Error("Invalid silent tail timing delta.");
      const delta = Number(d);
      if (timing.length > 0 && timing[timing.length - 1].delta === delta) {
        timing[timing.length - 1].count += 1;
      } else {
        timing.push({ count: 1, delta });
      }
    }
    const sttsVals = [0, timing.length];
    for (const t of timing) sttsVals.push(t.count, t.delta);
    stts.payload = packU32s(sttsVals);

    const stszVals = new Array(3 + samples + tailFrames);
    stszVals[0] = 0;
    stszVals[1] = 0;
    stszVals[2] = samples + tailFrames;
    for (let i = 0; i < samples + tailFrames; i++) {
      stszVals[3 + i] = i < samples ? sizeAt(i) : SILENT_TAIL.length;
    }
    stsz.payload = packU32s(stszVals);

    const tailExtra = tailFrames - 8;
    const firstOff = fileSize + 8n;
    const secondOff = firstOff + BigInt(tailExtra * SILENT_TAIL.length);
    const newWidth = oldWidth === 8 || secondOff > MAX_UINT32 ? 8 : 4;
    const newOffParts = [packU32s([0, chunks + 2])];
    for (let i = 0; i < chunks + 2; i++) {
      const val = i < chunks
        ? readIntBig(offsetsBox.payload, 8 + i * oldWidth, oldWidth)
        : (i === chunks ? firstOff : secondOff);
      newOffParts.push(newWidth === 8 ? packU64(val) : packU32(val));
    }
    offsetsBox.type = newWidth === 8 ? "co64" : "stco";
    offsetsBox.payload = Buffer.concat(newOffParts);

    const oldStscTail = Buffer.from(stsc.payload.subarray(8));
    const rebuildStsc = desc => Buffer.concat([
      packU32s([0, runs + 2]),
      oldStscTail,
      packU32s([chunks + 1, tailExtra, 1, chunks + 2, 8, desc])
    ]);
    stsc.payload = rebuildStsc(1);
    const cloned = audio.deepCopy();
    stsc.payload = rebuildStsc(2);
    stsd.payload = patchedStsd;

    const idOff = b => (b.payload[0] === 1 ? 20 : 12);
    const ids = tracks.map(t => {
      const tk = need(t, "tkhd");
      return readU32(tk.payload, idOff(tk));
    });
    if (ids.some(id => id === 0) || new Set(ids).size !== ids.length) {
      throw new Error("Duplicate or zero track ID.");
    }
    const nextID = Math.max(...ids) + 1;
    const cTkhd = need(cloned, "tkhd");
    const cTkhdP = Buffer.from(cTkhd.payload);
    writeIntBig(cTkhdP, idOff(cTkhd), 4, BigInt(nextID));
    cTkhd.payload = cTkhdP;

    const mvhdP = Buffer.from(mvhd.payload);
    const nextOff = mvhdP[0] === 1 ? 108 : 96;
    const oldNext = readU32(mvhdP, nextOff);
    const nextVal = BigInt(Math.max(nextID + 1, oldNext === 0xffffffff ? 0 : oldNext));
    writeIntBig(mvhdP, nextOff, 4, nextVal);
    if (mh.duration > 0n && !(mh.width === 4 && mh.duration === MAX_UINT32)) {
      let longest = mh.duration;
      for (const t of tracks) {
        const f = headerFields(need(t, "tkhd"));
        if (f.duration > 0n && !(f.width === 4 && f.duration === MAX_UINT32) && f.duration > longest) {
          longest = f.duration;
        }
      }
      writeIntBig(mvhdP, mh.offset, mh.width, longest);
    }
    mvhd.payload = mvhdP;

    const idx = root.children.indexOf(audio);
    if (idx < 0) throw new Error("Failed to insert second audio track.");
    root.children.splice(idx + 1, 0, cloned);

    // Build custom ftyp (isom, minor 512, compatible isom/iso2/avc1/mp41) for H.264.
    const prefixBoxes = top.filter(b => b.type === "ftyp");
    const bodyBoxes = top.filter(b => b.start !== moovInfo.start && b.type !== "ftyp");
    const otherBodyBoxes = bodyBoxes.filter(b => b.type !== "mdat" && b.type !== "free" && b.type !== "wide");
    const isHEVC = moovRaw.includes(Buffer.from("hvc1", "ascii")) || moovRaw.includes(Buffer.from("hev1", "ascii"));
    const customFtyp = isHEVC
      ? null
      : new MP4Box("ftyp", Buffer.concat([
          Buffer.from("isom", "ascii"),
          packU32(512),
          Buffer.from("isomiso2avc1mp41", "ascii")
        ])).serialize();

    const prefixSize = customFtyp
      ? BigInt(customFtyp.length)
      : prefixBoxes.reduce((acc, b) => acc + b.size, 0n);
    const otherBodySize = otherBodyBoxes.reduce((acc, b) => acc + b.size, 0n);

    // Collect chunk offsets across all tracks for tight DTS interleaving.
    const trackTables = [];
    const uniqueChunks = [];
    const seenOffsets = new Set();

    for (const trak of root.children) {
      if (trak.type !== "trak") continue;
      const mdiaB = trak.find("mdia");
      const mdhdB = mdiaB?.find("mdhd");
      const minfB = mdiaB?.find("minf");
      const stblB = minfB?.find("stbl");
      const stscB = stblB?.find("stsc");
      const stszB = stblB?.find("stsz");
      const sttsB = stblB?.find("stts");
      const offB = stblB?.find("stco") || stblB?.find("co64");
      if (!mdiaB || !mdhdB || !stblB || !stscB || !stszB || !sttsB || !offB) continue;

      const hdlrB = mdiaB.find("hdlr");
      const isVideoTrack = Boolean(hdlrB && hdlrB.payload.length >= 12 && readFourCC(hdlrB.payload, 8) === "vide");

      const mdhdVer = mdhdB.payload[0];
      const tsOff = mdhdVer === 1 ? 20 : 12;
      const timescale = readU32(mdhdB.payload, tsOff);
      if (timescale === 0) throw new Error("Invalid track timescale.");

      const origWidth = offB.type === "co64" ? 8 : 4;
      const chunkCount = readU32(offB.payload, 4);
      if (offB.payload.length < 8 + chunkCount * origWidth) throw new Error("Truncated chunk offset table.");
      const offsets = new Array(chunkCount);
      for (let i = 0; i < chunkCount; i++) {
        offsets[i] = readIntBig(offB.payload, 8 + i * origWidth, origWidth);
      }
      trackTables.push({ box: offB, origWidth, offsets });

      const fixedSize = readU32(stszB.payload, 4);
      const sCount = readU32(stszB.payload, 8);
      if (fixedSize === 0 && stszB.payload.length < 12 + sCount * 4) throw new Error("Truncated stsz table.");

      const scCount = readU32(stscB.payload, 4);
      if (scCount === 0 || stscB.payload.length < 8 + scCount * 12) throw new Error("Truncated stsc table.");
      const scEntries = [];
      for (let j = 0; j < scCount; j++) {
        scEntries.push({
          firstChunk: readU32(stscB.payload, 8 + j * 12),
          spc: readU32(stscB.payload, 12 + j * 12)
        });
      }

      const tsCount = readU32(sttsB.payload, 4);
      if (tsCount === 0 || sttsB.payload.length < 8 + tsCount * 8) throw new Error("Truncated stts table.");
      const tsEntries = [];
      for (let j = 0; j < tsCount; j++) {
        tsEntries.push({
          count: readU32(sttsB.payload, 8 + j * 8),
          delta: readU32(sttsB.payload, 12 + j * 8)
        });
      }

      let scIdx = 0;
      let sampleIdx = 0;
      let tsIdx = 0;
      let tsRem = tsEntries[0].count;
      let currentDTS = 0n;

      for (let cIdx = 0; cIdx < chunkCount; cIdx++) {
        const chunkNum1 = cIdx + 1;
        while (scIdx + 1 < scEntries.length && scEntries[scIdx + 1].firstChunk <= chunkNum1) {
          scIdx++;
        }
        const spc = scEntries[scIdx].spc;
        const origOff = offsets[cIdx];
        const dtsSec = Number(currentDTS) / timescale;

        let chunkLen = 0n;
        if (fixedSize > 0) {
          chunkLen = BigInt(spc) * BigInt(fixedSize);
        } else {
          if (sampleIdx + spc > sCount) throw new Error("Sample index overflow during interleaving.");
          for (let s = sampleIdx; s < sampleIdx + spc; s++) {
            chunkLen += BigInt(readU32(stszB.payload, 12 + s * 4));
          }
        }
        sampleIdx += spc;

        let rem = spc;
        while (rem > 0 && tsIdx < tsEntries.length) {
          const take = Math.min(rem, tsRem);
          currentDTS += BigInt(take) * BigInt(tsEntries[tsIdx].delta);
          rem -= take;
          tsRem -= take;
          if (tsRem === 0) {
            tsIdx++;
            if (tsIdx < tsEntries.length) tsRem = tsEntries[tsIdx].count;
          }
        }

        if (origOff < fileSize + 8n && !seenOffsets.has(origOff)) {
          seenOffsets.add(origOff);
          uniqueChunks.push({ origOffset: origOff, length: chunkLen, dtsSec, isVideo: isVideoTrack, chunkIndex: cIdx });
        }
      }
    }

    if (trackTables.length === 0 || uniqueChunks.length === 0) {
      throw new Error("No track chunk offset tables found.");
    }

    uniqueChunks.sort((a, b) => {
      if (a.dtsSec !== b.dtsSec) return a.dtsSec - b.dtsSec;
      if (a.isVideo !== b.isVideo) return a.isVideo ? 1 : -1;
      return a.chunkIndex - b.chunkIndex;
    });

    const silentByteLen = BigInt(SILENT_TAIL.length * tailFrames);
    const totalMdatPayload = uniqueChunks.reduce((acc, c) => acc + c.length, 0n) + silentByteLen;
    const mdatHeaderSize = totalMdatPayload + 8n > MAX_UINT32 ? 16n : 8n;

    let moovData = root.serialize();
    let converged = false;
    for (let iter = 0; iter < 4; iter++) {
      const candidateSize = BigInt(moovData.length);
      const mdatPayloadStart = prefixSize + candidateSize + otherBodySize + mdatHeaderSize;
      const offsetMap = new Map();
      let cursor = mdatPayloadStart;
      for (const uc of uniqueChunks) {
        offsetMap.set(uc.origOffset, cursor);
        cursor += uc.length;
      }
      const silentPayloadStart = cursor;

      for (const entry of trackTables) {
        const remapped = new Array(entry.offsets.length);
        let maxVal = 0n;
        for (let i = 0; i < entry.offsets.length; i++) {
          const orig = entry.offsets[i];
          let newVal;
          if (orig >= fileSize + 8n) {
            newVal = silentPayloadStart + (orig - (fileSize + 8n));
          } else if (offsetMap.has(orig)) {
            newVal = offsetMap.get(orig);
          } else {
            throw new Error("Chunk offset not mapped during interleaving.");
          }
          if (newVal > maxVal) maxVal = newVal;
          remapped[i] = newVal;
        }
        const outWidth = entry.origWidth === 8 || maxVal > MAX_UINT32 ? 8 : 4;
        const parts = [packU32s([0, remapped.length])];
        for (const v of remapped) parts.push(outWidth === 8 ? packU64(v) : packU32(v));
        entry.box.type = outWidth === 8 ? "co64" : "stco";
        entry.box.payload = Buffer.concat(parts);
      }

      const nextData = root.serialize();
      if (BigInt(nextData.length) === candidateSize) {
        moovData = nextData;
        converged = true;
        break;
      }
      moovData = nextData;
    }
    if (!converged) throw new Error("Faststart moov size failed to converge.");

    outFd = fs.openSync(tmpPath, "w");
    const copyBuf = Buffer.alloc(CHUNK_BYTES);

    if (customFtyp) {
      writeAll(outFd, customFtyp);
    } else {
      for (const b of prefixBoxes) streamCopy(inFd, outFd, b.start, b.size, copyBuf);
    }
    writeAll(outFd, moovData);
    for (const b of otherBodyBoxes) streamCopy(inFd, outFd, b.start, b.size, copyBuf);

    if (mdatHeaderSize === 8n) {
      writeAll(outFd, Buffer.concat([packU32(totalMdatPayload + 8n), Buffer.from("mdat", "ascii")]));
    } else {
      writeAll(outFd, Buffer.concat([packU32(1), Buffer.from("mdat", "ascii"), packU64(totalMdatPayload + 16n)]));
    }

    for (const uc of uniqueChunks) {
      if (uc.length > 0n) streamCopy(inFd, outFd, uc.origOffset, uc.length, copyBuf);
    }

    const silence = Buffer.alloc(SILENT_TAIL.length * tailFrames);
    for (let i = 0; i < tailFrames; i++) SILENT_TAIL.copy(silence, i * SILENT_TAIL.length);
    writeAll(outFd, silence);

    fs.closeSync(outFd);
    outFd = null;
    fs.closeSync(inFd);
    inFd = null;
    fs.renameSync(tmpPath, filePath);
    renamed = true;

    return {
      brand: isHEVC ? "hevc" : "isom",
      faststart: true,
      singleMdat: true,
      dualAudioTracks: true,
      interleaved: true,
      tailFrames,
      tailDurationSec: Number(((tailFrames * 1024) / sampleRate).toFixed(3)),
      sampleRate,
      tailBytes: SILENT_TAIL.length * tailFrames,
      alreadyPatched: false
    };
  } finally {
    if (outFd !== null) {
      try { fs.closeSync(outFd); } catch {}
    }
    if (inFd !== null) {
      try { fs.closeSync(inFd); } catch {}
    }
    if (!renamed) {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
  }
}

module.exports = { patchOQM, SILENT_TAIL };
