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

function makeValidMp4(largeMdat = false) {
  const ftyp = makeBox("ftyp", Buffer.from("isom\x00\x00\x02\x00isomiso2avc1mp41", "binary"));
  const moov = makeBox("moov", Buffer.alloc(24, 0x11));
  const payload = Buffer.alloc(32, 0x22);
  const mdat = largeMdat ? makeLargeMdatBox(payload) : makeBox("mdat", payload);
  return Buffer.concat([ftyp, moov, mdat]);
}

test("OQM patches valid MP4 with exact 6-byte Silent-Tail and is idempotent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nvd-oqm-"));
  const file = path.join(dir, "sample.mp4");
  try {
    const initial = makeValidMp4(false);
    fs.writeFileSync(file, initial);

    const first = patchOQM(file);
    assert.equal(first.brand, "isom");
    assert.equal(first.faststart, true);
    assert.equal(first.singleMdat, true);
    assert.equal(first.tailBytes, 6);
    assert.equal(first.alreadyPatched, false);

    const afterFirst = fs.readFileSync(file);
    assert.equal(afterFirst.length, initial.length + 6);
    assert.ok(afterFirst.subarray(-6).equals(SILENT_TAIL));

    // Verify mdat box size header was updated accurately.
    const mdatOff = initial.length - (8 + 32);
    assert.equal(afterFirst.readUInt32BE(mdatOff), 8 + 32 + 6);

    // Calling again must be idempotent (no duplicate tail bytes).
    const second = patchOQM(file);
    assert.equal(second.alreadyPatched, true);
    assert.equal(fs.readFileSync(file).length, afterFirst.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OQM supports 64-bit extended mdat size header", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nvd-oqm64-"));
  const file = path.join(dir, "sample64.mp4");
  try {
    const initial = makeValidMp4(true);
    fs.writeFileSync(file, initial);
    const res = patchOQM(file);
    assert.equal(res.alreadyPatched, false);
    const out = fs.readFileSync(file);
    assert.equal(out.length, initial.length + 6);
    const mdatOff = initial.length - (16 + 32);
    assert.equal(out.readBigUInt64BE(mdatOff + 8), BigInt(16 + 32 + 6));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OQM rejects moov after mdat", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nvd-oqmbad-"));
  const file = path.join(dir, "bad.mp4");
  try {
    const ftyp = makeBox("ftyp", Buffer.from("isom\x00\x00\x02\x00isom", "binary"));
    const mdat = makeBox("mdat", Buffer.alloc(16));
    const moov = makeBox("moov", Buffer.alloc(16));
    fs.writeFileSync(file, Buffer.concat([ftyp, mdat, moov]));
    assert.throws(() => patchOQM(file), /moov must precede mdat/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Adaptive bitrate enforces 10M floor, 18M ceiling, 30M maxrate, and 18M fallback", () => {
  const low = computeAdaptiveBitrate(3_000_000);
  assert.equal(low.targetMbps, 10);
  assert.equal(low.maxrateMbps, 30);
  assert.equal(low.bufsizeMbps, 30);
  assert.equal(low.mode, "adaptive");

  const mid = computeAdaptiveBitrate(9_000_000);
  assert.equal(mid.targetMbps, 13);
  assert.equal(mid.maxrateMbps, 30);
  assert.ok(mid.bufsizeMbps >= 30 && mid.bufsizeMbps <= 48);

  const high = computeAdaptiveBitrate(20_000_000);
  assert.equal(high.targetMbps, 18);
  assert.equal(high.maxrateMbps, 30);
  assert.equal(high.bufsizeMbps, 48);

  for (const bad of [null, undefined, 0, -500, NaN]) {
    const fb = computeAdaptiveBitrate(bad);
    assert.equal(fb.targetMbps, 18);
    assert.equal(fb.maxrateMbps, 30);
    assert.equal(fb.bufsizeMbps, 48);
    assert.equal(fb.mode, "fallback");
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
  assert.ok(html.includes("10–18 Mbps (Max 30M)"));
  assert.equal(/allow\s*comment|allow\s*duet|allow\s*stitch|save\s*draft/i.test(html), false);
  assert.equal(/watermark/i.test(html), false);
  assert.equal(/watermark/i.test(appJs), false);

  // Locked engine recipe checks
  assert.ok(engineJs.includes("eq=contrast=1.06:brightness=0.01:saturation=1.12:gamma=0.98,unsharp=lx=3:ly=3:la=0.90:cx=3:cy=3:ca=0.0"));
  assert.ok(engineJs.includes("overlay=x='10+(W-w-20)*min(1,t/${dur})':y='10+(H-h-20)*min(1,t/${dur})':format=yuv420"));
  assert.ok(engineJs.includes('"-profile:v", "main", "-level:v", "4.2"'));
  assert.ok(engineJs.includes('"-bf", "0"'));
  assert.ok(engineJs.includes('"-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"'));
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
    assert.equal(health.json.limits.bitrateRange, "10–18 Mbps (Max 30M)");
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
    assert.ok(idx.body.includes("10–18 Mbps (Max 30M)"));
  } finally {
    child.kill("SIGTERM");
    await new Promise(resolve => child.once("exit", resolve));
    // Clean up any temporary visitors file created during test run.
    const visFile = path.join(ROOT, "tmp/visitors.json");
    try { fs.unlinkSync(visFile); } catch {}
  }
});
