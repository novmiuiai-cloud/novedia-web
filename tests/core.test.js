const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

const { patchOQM, SILENT_TAIL } = require("../src/oqm");
const { computeAdaptiveBitrate, parseBitrateBps } = require("../src/engine");
const { generateCaption, PRESETS } = require("../src/captioner");

const ROOT = path.resolve(__dirname, "..");

function makeBox(type, payload) {
  const buf = Buffer.alloc(8 + payload.length);
  buf.writeUInt32BE(buf.length, 0);
  buf.write(type, 4, 4, "ascii");
  payload.copy(buf, 8);
  return buf;
}

function makeLargeMdatBox(payload) {
  const buf = Buffer.alloc(16 + payload.length);
  buf.writeUInt32BE(1, 0);
  buf.write("mdat", 4, 4, "ascii");
  buf.writeBigUInt64BE(BigInt(buf.length), 8);
  payload.copy(buf, 16);
  return buf;
}

function makeFullBox(type, version, flags, payload) {
  const hdr = Buffer.alloc(4);
  hdr.writeUInt32BE(((version & 0xff) << 24) | (flags & 0xffffff), 0);
  return makeBox(type, Buffer.concat([hdr, payload]));
}

function makeMvhd(timescale, duration, nextTrackId) {
  const p = Buffer.alloc(96);
  p.writeUInt32BE(timescale, 8);
  p.writeUInt32BE(duration, 12);
  p.writeUInt32BE(0x00010000, 16); // rate 1.0
  p.writeUInt16BE(0x0100, 20); // volume 1.0
  p.writeUInt32BE(nextTrackId, 92);
  return makeFullBox("mvhd", 0, 0, p);
}

function makeTkhd(trackId, duration) {
  const p = Buffer.alloc(80);
  p.writeUInt32BE(trackId, 8);
  p.writeUInt32BE(duration, 16);
  return makeFullBox("tkhd", 0, 3, p);
}

function makeMdhd(timescale, duration) {
  const p = Buffer.alloc(20);
  p.writeUInt32BE(timescale, 8);
  p.writeUInt32BE(duration, 12);
  return makeFullBox("mdhd", 0, 0, p);
}

function makeHdlr(handler) {
  const p = Buffer.alloc(21);
  p.write(handler, 4, 4, "ascii");
  return makeFullBox("hdlr", 0, 0, p);
}

function makeDinf() {
  const url = makeFullBox("url ", 0, 1, Buffer.alloc(0));
  const count = Buffer.alloc(4);
  count.writeUInt32BE(1, 0);
  return makeBox("dinf", makeFullBox("dref", 0, 0, Buffer.concat([count, url])));
}

function makeStts(entries) {
  const b = Buffer.alloc(4 + entries.length * 8);
  b.writeUInt32BE(entries.length, 0);
  entries.forEach(([c, d], i) => {
    b.writeUInt32BE(c, 4 + i * 8);
    b.writeUInt32BE(d, 8 + i * 8);
  });
  return makeFullBox("stts", 0, 0, b);
}

function makeStsz(sizes) {
  const b = Buffer.alloc(8 + sizes.length * 4);
  b.writeUInt32BE(0, 0);
  b.writeUInt32BE(sizes.length, 4);
  sizes.forEach((s, i) => b.writeUInt32BE(s, 8 + i * 4));
  return makeFullBox("stsz", 0, 0, b);
}

function makeStsc(entries) {
  const b = Buffer.alloc(4 + entries.length * 12);
  b.writeUInt32BE(entries.length, 0);
  entries.forEach(([fc, spc, desc], i) => {
    b.writeUInt32BE(fc, 4 + i * 12);
    b.writeUInt32BE(spc, 8 + i * 12);
    b.writeUInt32BE(desc, 12 + i * 12);
  });
  return makeFullBox("stsc", 0, 0, b);
}

function makeStco(offsets) {
  const b = Buffer.alloc(4 + offsets.length * 4);
  b.writeUInt32BE(offsets.length, 0);
  offsets.forEach((o, i) => b.writeUInt32BE(o, 4 + i * 4));
  return makeFullBox("stco", 0, 0, b);
}

function makeElst(segDur, mediaTime) {
  const b = Buffer.alloc(16);
  b.writeUInt32BE(1, 0);
  b.writeUInt32BE(segDur, 4);
  b.writeUInt32BE(mediaTime, 8);
  b.writeUInt32BE(0x00010000, 12);
  return makeBox("edts", makeFullBox("elst", 0, 0, b));
}

function makeDesc(tag, payload) {
  return Buffer.concat([Buffer.from([tag, payload.length]), payload]);
}

function makeAudioStsd(ascBytes) {
  const asc = makeDesc(5, Buffer.from(ascBytes));
  const dcdHeader = Buffer.alloc(13);
  dcdHeader[0] = 64; // MPEG-4 audio
  const dcd = makeDesc(4, Buffer.concat([dcdHeader, asc]));
  const esHeader = Buffer.from([0x00, 0x02, 0x00]); // ES_ID + flags=0
  const es = makeDesc(3, Buffer.concat([esHeader, dcd]));
  const esds = makeFullBox("esds", 0, 0, es);

  const mp4aHeader = Buffer.alloc(28);
  mp4aHeader.writeUInt16BE(2, 16); // stereo
  const mp4a = makeBox("mp4a", Buffer.concat([mp4aHeader, esds]));
  const cnt = Buffer.alloc(4);
  cnt.writeUInt32BE(1, 0);
  return makeFullBox("stsd", 0, 0, Buffer.concat([cnt, mp4a]));
}

function makeAvc1Stsd() {
  const entry = Buffer.alloc(78);
  const avc1 = makeBox("avc1", entry);
  const cnt = Buffer.alloc(4);
  cnt.writeUInt32BE(1, 0);
  return makeFullBox("stsd", 0, 0, Buffer.concat([cnt, avc1]));
}

function buildRealisticMp4(sampleRate = 48000, ascBytes = [0x11, 0x90], includeElst = true) {
  const videoChunk1 = Buffer.alloc(40, 0xaa);
  const videoChunk2 = Buffer.alloc(36, 0xab);
  const audioChunk1 = Buffer.alloc(24, 0xcc);
  const audioChunk2 = Buffer.alloc(24, 0xcd);
  const mdatPayload = Buffer.concat([videoChunk1, audioChunk1, videoChunk2, audioChunk2]);
  const mdat = makeBox("mdat", mdatPayload);
  const ftyp = makeBox("ftyp", Buffer.from("isom\x00\x00\x02\x00isomiso2avc1mp41", "binary"));

  const movieScale = 1000;
  const audioSamples = 4;
  const audioDur = audioSamples * 1024;
  const movieDur = Math.round((audioDur * movieScale) / sampleRate);

  const buildMoov = (vOffs, aOffs) => {
    const vStbl = makeBox("stbl", Buffer.concat([
      makeAvc1Stsd(),
      makeStts([[2, 500]]),
      makeStsz([40, 36]),
      makeStsc([[1, 1, 1]]),
      makeStco(vOffs)
    ]));
    const vTrak = makeBox("trak", Buffer.concat([
      makeTkhd(1, 1000),
      makeBox("mdia", Buffer.concat([
        makeMdhd(15000, 15000),
        makeHdlr("vide"),
        makeBox("minf", Buffer.concat([makeDinf(), vStbl]))
      ]))
    ]));

    const aStbl = makeBox("stbl", Buffer.concat([
      makeAudioStsd(ascBytes),
      makeStts([[audioSamples, 1024]]),
      makeStsz([12, 12, 12, 12]),
      makeStsc([[1, 2, 1]]),
      makeStco(aOffs),
      makeFullBox("sbgp", 0, 0, Buffer.concat([Buffer.from("roll"), Buffer.from([0, 0, 0, 1, 0, 0, 0, audioSamples, 0, 0, 0, 1])]))
    ]));
    const aChildren = [makeTkhd(2, movieDur)];
    if (includeElst) aChildren.push(makeElst(movieDur, 0));
    aChildren.push(makeBox("mdia", Buffer.concat([
      makeMdhd(sampleRate, audioDur),
      makeHdlr("soun"),
      makeBox("minf", Buffer.concat([makeDinf(), aStbl]))
    ])));
    const aTrak = makeBox("trak", Buffer.concat(aChildren));
    return makeBox("moov", Buffer.concat([makeMvhd(movieScale, 1000, 3), vTrak, aTrak]));
  };

  // Compute exact offsets for ftyp -> moov -> mdat layout.
  const dummyMoov = buildMoov([0, 0], [0, 0]);
  const mdatStart = ftyp.length + dummyMoov.length + 8;
  const realMoov = buildMoov(
    [mdatStart, mdatStart + 40 + 24],
    [mdatStart + 40, mdatStart + 40 + 24 + 36]
  );
  assert.equal(realMoov.length, dummyMoov.length);
  return Buffer.concat([ftyp, realMoov, mdat]);
}

function parseTopBoxes(buf) {
  const boxes = [];
  let off = 0;
  while (off + 8 <= buf.length) {
    const size = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    boxes.push({ type, off, size });
    off += size;
  }
  return boxes;
}

test("OQM performs full dual-audio Silent-Tail patching (48kHz) and is idempotent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nvd-oqm-"));
  const file = path.join(dir, "sample48.mp4");
  try {
    const initial = buildRealisticMp4(48000, [0x11, 0x90], true);
    fs.writeFileSync(file, initial);

    const first = patchOQM(file);
    assert.equal(first.brand, "isom");
    assert.equal(first.faststart, true);
    assert.equal(first.singleMdat, true);
    assert.equal(first.dualAudioTracks, true);
    assert.equal(first.interleaved, true);
    assert.equal(first.sampleRate, 48000);
    assert.equal(first.tailFrames, 17);
    assert.equal(first.tailBytes, 17 * 6);
    assert.equal(first.alreadyPatched, false);

    const out = fs.readFileSync(file);
    const top = parseTopBoxes(out);
    assert.deepEqual(top.map(b => b.type), ["ftyp", "moov", "mdat"]);

    // Verify ftyp isom minor version 512 + compatible brands.
    assert.equal(out.toString("ascii", 8, 12), "isom");
    assert.equal(out.readUInt32BE(12), 512);
    assert.equal(out.toString("ascii", 16, 32), "isomiso2avc1mp41");

    // Verify all 17 silent AAC frames sit at the tail of mdat.
    const tail = out.subarray(out.length - 17 * 6);
    for (let i = 0; i < 17; i++) {
      assert.ok(tail.subarray(i * 6, (i + 1) * 6).equals(SILENT_TAIL));
    }

    // Verify moov contains 3 tracks (1 vide + 2 soun) and dual mp4a stsd (count = 2).
    const moov = top[1];
    const moovBuf = out.subarray(moov.off + 8, moov.off + moov.size);
    const handlers = [];
    let p = 0;
    while (p + 8 <= moovBuf.length) {
      const sz = moovBuf.readUInt32BE(p);
      const tp = moovBuf.toString("ascii", p + 4, p + 8);
      if (tp === "trak") {
        const idx = moovBuf.subarray(p, p + sz).indexOf(Buffer.from("hdlr"));
        if (idx >= 0) handlers.push(moovBuf.toString("ascii", p + idx + 12, p + idx + 16));
      }
      p += sz;
    }
    assert.deepEqual(handlers, ["vide", "soun", "soun"]);

    // Idempotency: second call detects already-patched file and leaves bytes untouched.
    const second = patchOQM(file);
    assert.equal(second.alreadyPatched, true);
    assert.equal(second.dualAudioTracks, true);
    assert.equal(fs.readFileSync(file).length, out.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OQM handles 44.1kHz stereo AAC-LC cleanly (16 silent frames)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nvd-oqm44-"));
  const file = path.join(dir, "sample44.mp4");
  try {
    fs.writeFileSync(file, buildRealisticMp4(44100, [0x12, 0x10], false));
    const res = patchOQM(file);
    assert.equal(res.sampleRate, 44100);
    assert.equal(res.tailFrames, 16);
    assert.equal(res.dualAudioTracks, true);
    assert.equal(res.alreadyPatched, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OQM rejects fragmented or invalid MP4 layout", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nvd-oqmbad-"));
  const file = path.join(dir, "bad.mp4");
  try {
    const ftyp = makeBox("ftyp", Buffer.from("isom\x00\x00\x02\x00isom", "binary"));
    const moof = makeBox("moof", Buffer.alloc(16));
    const mdat = makeBox("mdat", Buffer.alloc(16));
    fs.writeFileSync(file, Buffer.concat([ftyp, moof, mdat]));
    assert.throws(() => patchOQM(file), /Fragmented MP4/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Bitrate recipe stays locked at 18M target, 30M maxrate, and 48M bufsize", () => {
  for (const sample of [3_000_000, 9_000_000, 20_000_000, null, undefined, 0, -500, NaN]) {
    const br = computeAdaptiveBitrate(sample);
    assert.equal(br.targetMbps, 18);
    assert.equal(br.maxrateMbps, 30);
    assert.equal(br.bufsizeMbps, 48);
    assert.equal(br.mode, "fixed");
  }

  assert.equal(parseBitrateBps({ bit_rate: "8500000" }, null, {}, 0, 0), 8_500_000);
  assert.equal(parseBitrateBps({}, { bit_rate: "192000" }, { bit_rate: "6192000" }, 0, 0), 6_000_000);
  assert.equal(parseBitrateBps({}, null, {}, 10_000_000, 10), 8_000_000);
  assert.equal(parseBitrateBps({}, null, {}, 0, 0), null);
});

test("Captioner exposes all 9 presets and generates 5 hashtags", () => {
  assert.equal(PRESETS.length, 9);
  const c = generateCaption({ filename: "senja_bali_4k.mp4", info: { width: 2160, height: 3840 } });
  assert.equal(c.category, "sunset");
  assert.equal(c.hashtags.length, 5);
  assert.ok(c.hashtags.includes("#novedia"));
  assert.ok(c.hashtags.includes("#fyp"));
  assert.ok(c.hashtags.includes("#4kvideo"));
});

test("DOM IDs, CSP hygiene, locked engine recipe, and SW cache version stay aligned", () => {
  const html = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8");
  const swJs = fs.readFileSync(path.join(ROOT, "public/sw.js"), "utf8");
  const engineJs = fs.readFileSync(path.join(ROOT, "src/engine.js"), "utf8");

  // Cache version sync between index.html and sw.js
  const htmlCssVer = html.match(/\/styles\.css\?v=([a-z0-9]+)/i)?.[1];
  const htmlJsVer = html.match(/\/app\.js\?v=([a-z0-9]+)/i)?.[1];
  const swVer = swJs.match(/CACHE\s*=\s*"novedia-v([a-z0-9]+)"/i)?.[1];
  assert.ok(htmlCssVer && htmlJsVer && swVer, "Cache version tokens must exist");
  assert.equal(htmlCssVer, htmlJsVer);
  assert.equal(htmlJsVer, swVer);

  // Strict CSP: zero inline style= or on*= handlers in HTML
  assert.equal(/\sstyle="/i.test(html), false, "No inline style attributes allowed in index.html");
  assert.equal(/\son[a-z]+="/i.test(html), false, "No inline event handler attributes allowed in index.html");
  assert.equal(/\sstyle="/i.test(appJs), false, "No inline style attributes allowed in app.js templates");

  // All static $("id") lookups must exist in index.html or be created inside app.js
  const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  const jsCreatedIds = new Set([...appJs.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  const jsRefs = [...appJs.matchAll(/\$\("([^"]+)"\)/g)].map(m => m[1]);
  for (const id of jsRefs) {
    assert.ok(htmlIds.has(id) || jsCreatedIds.has(id), `Missing DOM id referenced in app.js: ${id}`);
  }

  // Required spec label & locked exclusions
  assert.ok(html.includes("18 Mbps (Max 30M)"));
  assert.equal(/allow\s*comment|allow\s*duet|allow\s*stitch|save\s*draft/i.test(html), false);
  assert.equal(/watermark/i.test(html), false);
  assert.equal(/watermark/i.test(appJs), false);

  // Locked engine recipe checks
  assert.ok(engineJs.includes("eq=contrast=1.06:brightness=0.01:saturation=1.12:gamma=0.98,unsharp=lx=3:ly=3:la=0.90:cx=3:cy=3:ca=0.0"));
  assert.ok(engineJs.includes("overlay=x='10+(W-w-20)*min(1,t/${dur})':y='10+(H-h-20)*min(1,t/${dur})':format=yuv420"));
  assert.ok(engineJs.includes('"-profile:v", "main", "-level:v", "4.2"'));
  assert.ok(engineJs.includes('"-bf", "0"'));
  assert.ok(engineJs.includes('"-b:v", "18M", "-maxrate", "30M", "-bufsize", "48M"'));
  assert.ok(engineJs.includes('"-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"'));
  assert.ok(engineJs.includes('"-c:a", "aac", "-b:a", "192k", "-ar", "44100", "-ac", "2"'));
  const serverJs = fs.readFileSync(path.join(ROOT, "src/server.js"), "utf8");
  assert.ok(serverJs.includes("tiktokSettings:"));
  assert.ok(serverJs.includes('"Idempotency-Key"'));
  assert.ok(engineJs.includes("title=novedia"));
  assert.ok(engineJs.includes("comment=novedia"));
  assert.ok(engineJs.includes("encoder=novedia"));
  assert.equal(/log\([^)]*watermark/i.test(engineJs), false, "No watermark log lines allowed");
});

function reqJson(port, method, urlPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method, path: urlPath, headers }, res => {
      let data = "";
      res.on("data", c => (data += c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: data, json });
      });
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test("Live server enforces production security, visitor counter, quota, and error codes", async () => {
  const port = 34560 + Math.floor(Math.random() * 400);
  const child = spawn(process.execPath, [path.join(ROOT, "src/server.js")], {
    env: { ...process.env, NODE_ENV: "production", PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"]
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Server failed to start in time")), 5000);
    child.stdout.on("data", d => {
      if (d.toString().includes("listening")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", code => {
      clearTimeout(timer);
      reject(new Error(`Server exited early with code ${code}`));
    });
  });

  try {
    const health = await reqJson(port, "GET", "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.limits.bitrateRange, "18 Mbps (Max 30M)");
    assert.equal(health.json.presets.length, 9);
    assert.ok(health.headers["content-security-policy"]);
    assert.equal(health.headers["x-frame-options"], "DENY");
    assert.equal(health.headers["x-content-type-options"], "nosniff");

    // Visitor counter deduplicates same IP+UA per day
    const v0 = await reqJson(port, "GET", "/api/stats");
    const baseTotal = v0.json.visitors.total;
    const v1 = await reqJson(port, "POST", "/api/visit", { "User-Agent": "TestSuite/1.0" });
    assert.equal(v1.status, 200);
    assert.equal(v1.json.total, baseTotal + 1);
    const v2 = await reqJson(port, "POST", "/api/visit", { "User-Agent": "TestSuite/1.0" });
    assert.equal(v2.json.total, baseTotal + 1);

    // Production quota never reports unlimited
    const q = await reqJson(port, "GET", "/api/quota", { "X-Forwarded-For": "203.0.113.99" });
    assert.equal(q.status, 200);
    assert.equal(q.json.unlimited, false);
    assert.equal(q.json.limit, 3);

    // Malformed JSON returns 400 (not 500)
    const badJson = await reqJson(
      port, "POST", "/api/caption/preset",
      { "Content-Type": "application/json" },
      "{bad"
    );
    assert.equal(badJson.status, 400);

    // Zernio requires key
    const noKey = await reqJson(port, "POST", "/api/zernio/test");
    assert.equal(noKey.status, 401);

    // Unknown/unowned job returns 404
    const missingJob = await reqJson(port, "GET", "/api/jobs/0123456789abcdef01234567");
    assert.equal(missingJob.status, 404);

    // Serve redesigned index.html
    const idx = await reqJson(port, "GET", "/");
    assert.equal(idx.status, 200);
    assert.ok(idx.body.includes("18 Mbps (Max 30M)"));
  } finally {
    child.kill("SIGTERM");
    await new Promise(resolve => child.once("exit", resolve));
    // Clean up any temporary visitors file created during test run.
    const visFile = path.join(ROOT, "tmp/visitors.json");
    try { fs.unlinkSync(visFile); } catch {}
  }
});
