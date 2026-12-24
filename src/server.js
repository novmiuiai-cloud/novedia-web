const express = require("express");
const multer = require("multer");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const net = require("net");
const { probeVideo, enhanceVideo, checkEngineAssets } = require("./engine");
const { generateCaption, PRESETS } = require("./captioner");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const IS_PROD = process.env.NODE_ENV === "production";
const ROOT = path.resolve(__dirname, "..");
const TMP_DIR = path.join(ROOT, "tmp");
const PUBLIC_DIR = path.join(ROOT, "public");
const QUOTA_FILE = path.join(TMP_DIR, "quota.json");
const VISITORS_FILE = path.join(TMP_DIR, "visitors.json");
const UNLIMITED_FILE = path.join(ROOT, ".unlimited");
const ZERNIO_BASE = (process.env.ZERNIO_BASE || "https://zernio.com/api/v1").replace(/\/+$/, "");

const MAX_MB = 100;
const MAX_BYTES = MAX_MB * 1024 * 1024;
const MAX_DURATION_SEC = 90;
const DAILY_QUOTA = 3;
const MAX_QUEUE = 15;
const OUTPUT_TTL_MS = 15 * 60 * 1000;
const ZERNIO_RATE_PER_MIN = 30;
const ZERNIO_TIMEOUT_MS = 20_000;
const ZERNIO_UPLOAD_TIMEOUT_MS = 180_000;
const MAX_DAILY_SEEN_HASHES = 50_000;

fs.mkdirSync(TMP_DIR, { recursive: true });
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

try {
  checkEngineAssets();
} catch (err) {
  console.warn("ENGINE_ASSET_WARNING:", err.message);
}

function wibDateKey() {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

function nowTimeWib() {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(11, 19);
}

function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch {
    try { fs.unlinkSync(tmpPath); } catch {}
  }
}

function safeTimingEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length || ab.length === 0) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== "string") return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function ensureSession(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  let sid = cookies.nv_sid;
  if (!sid || !/^[a-f0-9]{32}$/.test(sid)) {
    sid = crypto.randomBytes(16).toString("hex");
    const attrs = ["Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=2592000"];
    if (req.secure) attrs.push("Secure");
    res.setHeader("Set-Cookie", `nv_sid=${sid}; ${attrs.join("; ")}`);
  }
  return sid;
}

function getIp(req) {
  // Rely on Express req.ip (respecting app.set("trust proxy", 1)) to prevent X-Forwarded-For spoofing.
  const raw = req.ip || req.socket?.remoteAddress || "127.0.0.1";
  return String(raw).trim().replace(/^::ffff:/, "");
}

/* ---------- Quota State (3/day per IP, reset 00:00 WIB) ---------- */
function loadQuota() {
  try {
    const raw = JSON.parse(fs.readFileSync(QUOTA_FILE, "utf8"));
    if (raw && raw.date === wibDateKey() && raw.counts && typeof raw.counts === "object") {
      return raw;
    }
  } catch {}
  return { date: wibDateKey(), counts: {} };
}

let quotaState = loadQuota();
const pendingReservations = new Map();
let activeUploads = 0;

function saveQuota() {
  writeJsonAtomic(QUOTA_FILE, quotaState);
}

function ensureQuotaDate() {
  const today = wibDateKey();
  if (quotaState.date !== today) {
    quotaState = { date: today, counts: {} };
    saveQuota();
  }
}

function isUnlimitedEnabled() {
  // Hard-disabled in production regardless of any leftover file on disk.
  if (IS_PROD) return false;
  return fs.existsSync(UNLIMITED_FILE);
}

function getPendingCount(ip) {
  return Number(pendingReservations.get(ip) || 0);
}

function reserveQuota(ip) {
  if (isUnlimitedEnabled()) return true;
  ensureQuotaDate();
  const used = Number(quotaState.counts[ip] || 0);
  const pending = getPendingCount(ip);
  if (used + pending >= DAILY_QUOTA) return false;
  pendingReservations.set(ip, pending + 1);
  return true;
}

function releaseReservation(ip) {
  const pending = getPendingCount(ip);
  if (pending <= 1) pendingReservations.delete(ip);
  else pendingReservations.set(ip, pending - 1);
}

function finalizeReservation(ip) {
  if (isUnlimitedEnabled()) return getQuotaInfo(ip);
  ensureQuotaDate();
  releaseReservation(ip);
  quotaState.counts[ip] = Number(quotaState.counts[ip] || 0) + 1;
  saveQuota();
  return getQuotaInfo(ip);
}

function getQuotaInfo(ip) {
  ensureQuotaDate();
  if (isUnlimitedEnabled()) {
    return {
      used: 0,
      limit: DAILY_QUOTA,
      remaining: DAILY_QUOTA,
      unlimited: true,
      dateWib: quotaState.date,
      resetAt: "00:00 WIB"
    };
  }
  const used = Number(quotaState.counts[ip] || 0);
  return {
    used,
    limit: DAILY_QUOTA,
    remaining: Math.max(0, DAILY_QUOTA - used),
    unlimited: false,
    dateWib: quotaState.date,
    resetAt: "00:00 WIB"
  };
}

/* ---------- Lightweight Visitor Counter (No DB, Hashed Daily Unique) ---------- */
function loadVisitors() {
  const today = wibDateKey();
  try {
    const raw = JSON.parse(fs.readFileSync(VISITORS_FILE, "utf8"));
    if (raw && typeof raw.total === "number" && Number.isFinite(raw.total)) {
      if (raw.todayDate === today && Array.isArray(raw.seenToday)) {
        return {
          total: Math.max(0, Math.floor(raw.total)),
          todayDate: today,
          today: Math.max(0, Math.floor(Number(raw.today || raw.seenToday.length))),
          seenToday: raw.seenToday.slice(-MAX_DAILY_SEEN_HASHES)
        };
      }
      return { total: Math.max(0, Math.floor(raw.total)), todayDate: today, today: 0, seenToday: [] };
    }
  } catch {}
  return { total: 0, todayDate: today, today: 0, seenToday: [] };
}

let visitorState = loadVisitors();
let visitorSet = new Set(visitorState.seenToday);
let visitorDirty = false;

function ensureVisitorDate() {
  const today = wibDateKey();
  if (visitorState.todayDate !== today) {
    visitorState.todayDate = today;
    visitorState.today = 0;
    visitorState.seenToday = [];
    visitorSet = new Set();
    visitorDirty = true;
  }
}

function flushVisitors() {
  if (!visitorDirty) return;
  visitorDirty = false;
  writeJsonAtomic(VISITORS_FILE, visitorState);
}

function recordVisit(req) {
  ensureVisitorDate();
  const ip = getIp(req);
  const ua = String(req.headers["user-agent"] || "").slice(0, 80);
  const hash = crypto
    .createHash("sha256")
    .update(`${visitorState.todayDate}|${ip}|${ua}`)
    .digest("hex")
    .slice(0, 16);

  if (!visitorSet.has(hash)) {
    visitorSet.add(hash);
    visitorState.total += 1;
    visitorState.today += 1;
    if (visitorState.seenToday.length < MAX_DAILY_SEEN_HASHES) {
      visitorState.seenToday.push(hash);
    }
    visitorDirty = true;
    flushVisitors();
  }
  return getVisitorSummary();
}

function getVisitorSummary() {
  ensureVisitorDate();
  return {
    total: visitorState.total,
    today: visitorState.today,
    dateWib: visitorState.todayDate
  };
}

setInterval(flushVisitors, 30_000).unref();

/* ---------- Rate Limiter (Zernio Proxy) ---------- */
const zernioHits = new Map();

function checkZernioRate(ip) {
  const now = Date.now();
  const arr = (zernioHits.get(ip) || []).filter(t => now - t < 60_000);
  if (arr.length >= ZERNIO_RATE_PER_MIN) {
    zernioHits.set(ip, arr);
    return false;
  }
  arr.push(now);
  zernioHits.set(ip, arr);
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, arr] of zernioHits.entries()) {
    const kept = arr.filter(t => now - t < 60_000);
    if (kept.length === 0) zernioHits.delete(ip);
    else zernioHits.set(ip, kept);
  }
}, 5 * 60 * 1000).unref();

/* ---------- SSRF Guard & Safe Fetch ---------- */
function isPrivateIp(host) {
  const clean = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (clean === "localhost" || clean.endsWith(".localhost") || clean.endsWith(".local")) return true;
  if (clean === "::1" || clean === "::" || clean.startsWith("fc") || clean.startsWith("fd") || clean.startsWith("fe80:")) return true;
  const family = net.isIP(clean);
  if (family === 4) {
    const p = clean.split(".").map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
  }
  return false;
}

function assertSafeUploadUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error("Invalid media upload URL.");
  }
  if (u.protocol !== "https:") {
    throw new Error("Media upload URL must use HTTPS.");
  }
  if (u.username || u.password) {
    throw new Error("Invalid media upload URL credentials.");
  }
  if (isPrivateIp(u.hostname)) {
    throw new Error("Blocked unsafe media upload destination.");
  }
  return u.toString();
}

function fetchWithTimeout(url, options = {}, timeoutMs = ZERNIO_TIMEOUT_MS) {
  const signal = AbortSignal.timeout(timeoutMs);
  return fetch(url, { ...options, signal });
}

/* ---------- 1-by-1 Render Queue ---------- */
const jobs = new Map();
const queue = [];
let activeJobId = null;
let activeChild = null;
let shuttingDown = false;

function safeJobView(job) {
  const pos = queue.indexOf(job.id);
  return {
    id: job.id,
    filename: job.filename,
    status: job.status,
    position: pos >= 0 ? pos + 1 : 0,
    progress: job.progress,
    etaSec: job.etaSec,
    stages: job.stages,
    logs: job.logs,
    inputInfo: job.inputInfo,
    outputInfo: job.outputInfo,
    oqm: job.oqm,
    caption: job.caption,
    upload: job.upload,
    error: job.error,
    expiresAt: job.expiresAt
  };
}

function broadcast(job, event = "state") {
  const payload = `event: ${event}\ndata: ${JSON.stringify(safeJobView(job))}\n\n`;
  for (const res of job.clients) {
    if (res.writableEnded || res.destroyed) {
      job.clients.delete(res);
      continue;
    }
    try { res.write(payload); } catch { job.clients.delete(res); }
  }
}

function addLog(job, message) {
  job.logs.push({ time: nowTimeWib(), text: message });
  if (job.logs.length > 50) job.logs.shift();
  broadcast(job);
}

function unlinkSafe(p) {
  if (p) fs.unlink(p, () => {});
}

function scheduleCleanup(job, delayMs = OUTPUT_TTL_MS) {
  if (job.cleanTimer) clearTimeout(job.cleanTimer);
  job.expiresAt = Date.now() + delayMs;
  job.cleanTimer = setTimeout(() => {
    unlinkSafe(job.inputPath);
    unlinkSafe(job.outputPath);
    job.inputPath = null;
    job.outputPath = null;
    for (const res of job.clients) {
      try { res.end(); } catch {}
    }
    job.clients.clear();
    jobs.delete(job.id);
  }, delayMs);
  job.cleanTimer.unref();
}

function canAccessJob(req, job) {
  if (!job) return false;
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.nv_sid && safeTimingEqual(cookies.nv_sid, job.ownerSid)) return true;
  const hdr = String(req.headers["x-job-token"] || "");
  if (hdr && safeTimingEqual(hdr, job.ownerSid)) return true;
  return false;
}

async function processNext() {
  if (shuttingDown || activeJobId || queue.length === 0) return;
  const id = queue.shift();
  const job = jobs.get(id);
  if (!job) return processNext();

  activeJobId = id;
  job.status = "processing";
  broadcast(job);
  for (const qid of queue) {
    const qj = jobs.get(qid);
    if (qj) broadcast(qj);
  }

  try {
    const res = await enhanceVideo({
      inputPath: job.inputPath,
      outputPath: job.outputPath,
      info: job.inputInfo,
      onSpawn: child => { activeChild = child; },
      onLog: msg => addLog(job, msg),
      onProgress: (pct, eta) => {
        job.progress = Math.max(job.progress || 0, Math.min(100, Math.round(pct || 0)));
        job.etaSec = eta;
        broadcast(job);
      },
      onStage: (k, st) => {
        job.stages[k] = st;
        broadcast(job);
      }
    });

    job.outputInfo = res.outputInfo;
    job.oqm = res.oqm;
    job.stages = { enhance: "done", grading: "done", captions: "done", bypass: "done" };
    job.progress = 100;
    job.etaSec = 0;
    broadcast(job);

    await new Promise(r => setTimeout(r, 450));
    job.status = "done";
    unlinkSafe(job.inputPath);
    job.inputPath = null;
    scheduleCleanup(job, OUTPUT_TTL_MS);
    broadcast(job, "done");
  } catch (e) {
    job.status = "error";
    console.error("JOB:", e.message);
    job.error = e.message || "Unable to process video. Please try another file.";
    addLog(job, `Error: ${job.error}`);
    unlinkSafe(job.inputPath);
    unlinkSafe(job.outputPath);
    job.inputPath = null;
    job.outputPath = null;
    scheduleCleanup(job, 120_000);
    broadcast(job, "job_error");
  } finally {
    activeChild = null;
    activeJobId = null;
    processNext();
  }
}

// Orphan temp file sweeper (preserves quota.json and visitors.json).
setInterval(() => {
  const cutoff = Date.now() - 20 * 60 * 1000;
  fs.readdir(TMP_DIR, (err, files) => {
    if (err || !files) return;
    for (const f of files) {
      if (f === "quota.json" || f === "visitors.json") continue;
      const full = path.join(TMP_DIR, f);
      fs.stat(full, (e, st) => {
        if (!e && st.mtimeMs < cutoff) unlinkSafe(full);
      });
    }
  });
}, 120_000).unref();

/* ---------- Multer Upload Configuration ---------- */
const ALLOWED_EXTS = new Set([".mp4", ".mov", ".m4v", ".webm"]);
const upload = multer({
  storage: multer.diskStorage({
    destination: (_, __, cb) => cb(null, TMP_DIR),
    filename: (_, file, cb) => {
      const ext = path.extname(String(file.originalname || "")).toLowerCase();
      const safeExt = ALLOWED_EXTS.has(ext) ? ext : ".mp4";
      cb(null, `raw_${crypto.randomBytes(8).toString("hex")}${safeExt}`);
    }
  }),
  limits: { fileSize: MAX_BYTES, files: 1, fields: 8 },
  fileFilter: (_, file, cb) => {
    const ext = path.extname(String(file.originalname || "")).toLowerCase();
    const mime = String(file.mimetype || "").toLowerCase();
    const ok = mime.startsWith("video/") || ALLOWED_EXTS.has(ext);
    cb(ok ? null : new Error("Unsupported format. Use MP4 or MOV."), ok);
  }
});

/* ---------- Express App & Security Headers ---------- */
const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(express.json({ limit: "128kb" }));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data: https:",
      "media-src 'self' blob:",
      "connect-src 'self'",
      "font-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'"
    ].join("; ")
  );
  next();
});
app.use(express.static(PUBLIC_DIR, { maxAge: "1h", index: "index.html" }));

/* ---------- Public Status & Visitor Endpoints ---------- */
app.get("/api/health", (_, res) => {
  res.json({
    ok: true,
    engine: "NOVEDIA ENGINE 4.5",
    version: "4.6.0",
    limits: {
      maxMB: MAX_MB,
      maxDurationSec: MAX_DURATION_SEC,
      bitrateRange: "18 Mbps (Max 30M)",
      dailyQuota: DAILY_QUOTA
    },
    queueLength: queue.length,
    busy: Boolean(activeJobId),
    visitors: getVisitorSummary(),
    presets: PRESETS
  });
});

app.get("/api/quota", (req, res) => {
  res.json({
    ...getQuotaInfo(getIp(req)),
    queueLength: queue.length,
    busy: Boolean(activeJobId),
    visitors: getVisitorSummary()
  });
});

app.post("/api/visit", (req, res) => {
  ensureSession(req, res);
  res.json(recordVisit(req));
});

app.get("/api/stats", (_, res) => {
  res.json({
    visitors: getVisitorSummary(),
    queueLength: queue.length,
    busy: Boolean(activeJobId)
  });
});

app.post("/api/caption/preset", (req, res) => {
  const { filename, category, info } = req.body || {};
  res.json(generateCaption({
    filename: typeof filename === "string" ? filename.slice(0, 120) : "",
    category: typeof category === "string" ? category : "auto",
    info: info && typeof info === "object" ? info : {}
  }));
});

/* ---------- Video Job Pipeline ---------- */
app.post("/api/jobs", (req, res) => {
  const ip = getIp(req);
  const ownerSid = ensureSession(req, res);

  if (queue.length + activeUploads >= MAX_QUEUE) {
    return res.status(503).json({ error: "Render queue is currently full. Please try again shortly." });
  }
  if (!reserveQuota(ip)) {
    const q = getQuotaInfo(ip);
    return res.status(429).json({
      error: `Daily limit reached (${DAILY_QUOTA}/${DAILY_QUOTA}). Resets at 00:00 WIB.`,
      quota: q
    });
  }

  activeUploads += 1;
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    activeUploads = Math.max(0, activeUploads - 1);
    releaseReservation(ip);
  };

  req.on("aborted", () => {
    if (req.file?.path) unlinkSafe(req.file.path);
    releaseOnce();
  });
  res.on("close", () => {
    if (!req.complete) {
      if (req.file?.path) unlinkSafe(req.file.path);
      releaseOnce();
    }
  });

  upload.single("video")(req, res, async err => {
    if (err) {
      if (req.file?.path) unlinkSafe(req.file.path);
      releaseOnce();
      const status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
      const msg = err.code === "LIMIT_FILE_SIZE" ? `File exceeds ${MAX_MB} MB limit.` : err.message;
      return res.status(status).json({ error: msg });
    }
    if (!req.file) {
      releaseOnce();
      return res.status(400).json({ error: "No video file uploaded." });
    }

    try {
      const info = await probeVideo(req.file.path);
      if (!info.duration || info.duration <= 0 || info.duration > MAX_DURATION_SEC) {
        unlinkSafe(req.file.path);
        releaseOnce();
        return res.status(400).json({ error: `Video duration must be under ${MAX_DURATION_SEC} seconds.` });
      }

      const id = crypto.randomBytes(12).toString("hex");
      const outPath = path.join(TMP_DIR, `out_${id}.mp4`);
      const safeName = path.basename(String(req.file.originalname || "video.mp4")).slice(0, 80);
      const caption = generateCaption({ filename: safeName, info });

      const job = {
        id,
        ownerSid,
        filename: safeName,
        status: "queued",
        progress: 0,
        etaSec: null,
        stages: { enhance: "pending", grading: "pending", captions: "pending", bypass: "pending" },
        logs: [{ time: nowTimeWib(), text: "Video added to queue" }],
        inputInfo: info,
        outputInfo: null,
        oqm: null,
        caption,
        upload: null,
        error: null,
        inputPath: req.file.path,
        outputPath: outPath,
        clients: new Set(),
        expiresAt: null,
        cleanTimer: null
      };

      jobs.set(id, job);
      queue.push(id);

      // Finalize reservation into persistent daily quota count.
      released = true;
      activeUploads = Math.max(0, activeUploads - 1);
      const updatedQuota = finalizeReservation(ip);

      processNext();
      return res.status(202).json({
        jobId: id,
        job: safeJobView(job),
        quota: updatedQuota
      });
    } catch (e) {
      unlinkSafe(req.file.path);
      releaseOnce();
      return res.status(400).json({ error: e.message || "Invalid or corrupted video file." });
    }
  });
});

app.get("/api/jobs/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || !canAccessJob(req, job)) {
    return res.status(404).json({ error: "Job not found or expired." });
  }
  res.json(safeJobView(job));
});

app.get("/api/jobs/:id/stream", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || !canAccessJob(req, job)) {
    return res.status(404).json({ error: "Job not found or expired." });
  }
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  job.clients.add(res);
  res.write(`event: state\ndata: ${JSON.stringify(safeJobView(job))}\n\n`);

  const hb = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearInterval(hb);
      job.clients.delete(res);
      return;
    }
    try { res.write(": keepalive\n\n"); } catch { clearInterval(hb); job.clients.delete(res); }
  }, 15_000);
  hb.unref?.();

  const cleanup = () => {
    clearInterval(hb);
    job.clients.delete(res);
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
});

app.get("/api/jobs/:id/download", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || !canAccessJob(req, job) || job.status !== "done" || !job.outputPath || !fs.existsSync(job.outputPath)) {
    return res.status(404).json({ error: "Processed video expired or unavailable." });
  }
  const dlName = `novedia_${job.id.slice(0, 8)}.mp4`;
  res.download(job.outputPath, dlName, err => {
    if (err && !res.headersSent) {
      res.status(404).json({ error: "Processed video expired or unavailable." });
    }
  });
});

/* ---------- Stateless Zernio BYOK Proxy ---------- */
function requireZernioKey(req, res) {
  if (!checkZernioRate(getIp(req))) {
    res.status(429).json({ error: "Too many Zernio requests. Please wait a minute." });
    return null;
  }
  const key = String(req.headers["x-zernio-key"] || "").trim();
  if (!key || key.length > 512) {
    res.status(401).json({ error: "Zernio API key is required in Settings." });
    return null;
  }
  return key;
}

app.post("/api/zernio/test", async (req, res) => {
  const key = requireZernioKey(req, res);
  if (!key) return;
  try {
    const r = await fetchWithTimeout(`${ZERNIO_BASE}/accounts`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      return res.status(r.status >= 400 && r.status < 600 ? r.status : 502).json({
        error: data.error || data.message || "Invalid Zernio API key."
      });
    }
    const list = Array.isArray(data) ? data : (data.accounts || data.data || []);
    const tiktok = list
      .filter(a => String(a.platform || "").toLowerCase() === "tiktok")
      .map(a => {
        const pid = typeof a.profileId === "string"
          ? a.profileId
          : (a.profileId && typeof a.profileId === "object" ? String(a.profileId._id || a.profileId.id || "") : "");
        return {
          id: String(a._id || a.id || ""),
          username: String(a.username || a.displayName || a.name || "tiktok"),
          displayName: String(a.displayName || a.username || "TikTok Account"),
          profileId: pid,
          avatar: typeof (a.profilePicture || a.avatar) === "string" ? (a.profilePicture || a.avatar) : ""
        };
      })
      .filter(a => a.id);
    res.json({ connected: true, accounts: tiktok });
  } catch {
    res.status(502).json({ error: "Unable to reach Zernio API." });
  }
});

app.get("/api/zernio/scheduled", async (req, res) => {
  const key = requireZernioKey(req, res);
  if (!key) return;
  try {
    const r = await fetchWithTimeout(`${ZERNIO_BASE}/posts?status=scheduled`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      return res.status(r.status >= 400 && r.status < 600 ? r.status : 502).json({
        error: data.error || data.message || "Failed to load schedule."
      });
    }
    const raw = Array.isArray(data) ? data : (data.posts || data.data || []);
    const posts = raw.map(p => ({
      id: String(p._id || p.id || ""),
      content: String(p.content || "").slice(0, 140),
      scheduledFor: String(p.scheduledFor || p.scheduledAt || ""),
      timezone: String(p.timezone || "Asia/Jakarta"),
      status: String(p.status || "scheduled"),
      platforms: Array.isArray(p.platforms) ? p.platforms : []
    }));
    res.json({ posts });
  } catch {
    res.status(502).json({ error: "Unable to fetch scheduled posts." });
  }
});

app.post("/api/zernio/publish", async (req, res) => {
  const key = requireZernioKey(req, res);
  if (!key) return;

  const { jobId, accountId, profileId, caption, mode = "now", scheduledFor, timezone = "Asia/Jakarta" } = req.body || {};
  const job = jobs.get(String(jobId || ""));
  if (!job || !canAccessJob(req, job) || job.status !== "done" || !job.outputPath || !fs.existsSync(job.outputPath)) {
    return res.status(404).json({ error: "Enhanced video expired. Please re-process." });
  }
  const safeAccountId = String(accountId || "").trim();
  if (!safeAccountId) return res.status(400).json({ error: "Select a TikTok account first." });

  const publishMode = mode === "schedule" ? "schedule" : "now";
  if (publishMode === "schedule") {
    if (!scheduledFor || typeof scheduledFor !== "string") {
      return res.status(400).json({ error: "Schedule date and time required." });
    }
    const parsedSched = Date.parse(scheduledFor);
    if (!Number.isFinite(parsedSched)) {
      return res.status(400).json({ error: "Invalid schedule date and time." });
    }
    if (parsedSched < Date.now() + 30_000) {
      return res.status(400).json({ error: "Schedule time must be in the future." });
    }
  }

  const totalBytes = fs.statSync(job.outputPath).size;
  if (totalBytes <= 0) {
    return res.status(500).json({ error: "Processed video file is empty." });
  }

  job.upload = {
    phase: "connect",
    percent: 5,
    bytesSent: 0,
    totalBytes,
    speedMBs: 0,
    postId: null,
    postUrl: null,
    error: null
  };
  broadcast(job);

  try {
    const pre = await fetchWithTimeout(`${ZERNIO_BASE}/media/presign`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: `novedia_${job.id.slice(0, 8)}.mp4`,
        contentType: "video/mp4",
        size: totalBytes
      })
    });
    const preData = await pre.json().catch(() => ({}));
    if (!pre.ok) throw new Error(preData.error || preData.message || "Media presign failed");
    const uploadUrlRaw = preData.uploadUrl || preData.presignedUrl || preData.url;
    const publicUrl = preData.publicUrl || preData.fileUrl || preData.mediaUrl;
    if (!uploadUrlRaw || !publicUrl) throw new Error("Invalid Zernio presign response");

    const uploadUrl = assertSafeUploadUrl(uploadUrlRaw);

    job.upload.phase = "transfer";
    job.upload.percent = 10;
    broadcast(job);

    const t0 = Date.now();
    let sent = 0;
    let lastEmit = 0;
    const stream = fs.createReadStream(job.outputPath, { highWaterMark: 256 * 1024 });
    async function* metered() {
      for await (const chunk of stream) {
        sent += chunk.length;
        const now = Date.now();
        if (now - lastEmit > 120 || sent >= totalBytes) {
          lastEmit = now;
          const sec = Math.max(0.1, (now - t0) / 1000);
          job.upload.bytesSent = sent;
          job.upload.speedMBs = Number((sent / (1024 * 1024) / sec).toFixed(1));
          job.upload.percent = Math.min(88, Math.round(10 + (sent / totalBytes) * 78));
          broadcast(job);
        }
        yield chunk;
      }
    }

    const putRes = await fetchWithTimeout(
      uploadUrl,
      {
        method: "PUT",
        headers: { "Content-Type": "video/mp4", "Content-Length": String(totalBytes) },
        body: metered(),
        duplex: "half"
      },
      ZERNIO_UPLOAD_TIMEOUT_MS
    );
    if (!putRes.ok) throw new Error(`Media transfer failed (${putRes.status})`);

    job.upload.phase = "verify";
    job.upload.percent = 92;
    broadcast(job);

    // LOCKED TikTok privacy & settings matching working IPA ZernioUploader (no draft, no client overrides).
    const outFilename = `novedia_${job.id.slice(0, 8)}.mp4`;
    const body = {
      content: String(caption || job.caption?.text || "#novedia #fyp").trim().slice(0, 2200),
      mediaItems: [{
        type: "video",
        url: publicUrl,
        filename: outFilename,
        mimeType: "video/mp4"
      }],
      platforms: [{
        platform: "tiktok",
        accountId: safeAccountId
      }],
      tiktokSettings: {
        privacy_level: "PUBLIC_TO_EVERYONE",
        allow_comment: true,
        allow_duet: true,
        allow_stitch: true,
        commercial_content_type: "none",
        content_preview_confirmed: true,
        express_consent_given: true,
        media_type: "video",
        auto_add_music: false,
        video_made_with_ai: false
      }
    };

    const safeProfileId = typeof profileId === "string" ? profileId.trim() : "";
    if (safeProfileId) body.profileId = safeProfileId;

    if (publishMode === "schedule") {
      body.scheduledFor = scheduledFor;
      body.timezone = String(timezone || "Asia/Jakarta").slice(0, 64);
    } else {
      body.publishNow = true;
    }

    const postRes = await fetchWithTimeout(`${ZERNIO_BASE}/posts`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "Idempotency-Key": crypto.randomUUID()
      },
      body: JSON.stringify(body)
    });
    const postData = await postRes.json().catch(() => ({}));
    if (postRes.status === 207) {
      const pErr = (postData.post?.platforms || []).find(p => p?.errorMessage)?.errorMessage;
      throw new Error(pErr || postData.error || postData.message || "TikTok rejected the publish request (HTTP 207).");
    }
    if (!postRes.ok) throw new Error(postData.error || postData.message || "TikTok publish failed");

    const postObj = postData.post || postData;
    const postId = postObj._id || postObj.id || `NVD-${job.id.slice(0, 6).toUpperCase()}`;
    const firstPlat = Array.isArray(postObj.platforms) ? postObj.platforms[0] : null;
    if (firstPlat?.errorMessage) throw new Error(firstPlat.errorMessage);
    const rawPostUrl = firstPlat?.platformPostUrl || postObj.platformPostUrl || postData.url || "";
    const postUrl = publishMode === "schedule"
      ? (rawPostUrl || null)
      : (rawPostUrl || "https://www.tiktok.com");

    job.upload = {
      phase: "done",
      percent: 100,
      bytesSent: totalBytes,
      totalBytes,
      speedMBs: job.upload.speedMBs,
      postId: String(postId),
      postUrl,
      error: null
    };
    broadcast(job);
    scheduleCleanup(job, 120_000);
    res.json({
      ok: true,
      mode: publishMode,
      postId: String(postId),
      postUrl,
      scheduledFor: publishMode === "schedule" ? scheduledFor : null
    });
  } catch (e) {
    const safeMsg = e.name === "TimeoutError" ? "Zernio request timed out. Please try again." : (e.message || "Upload to TikTok failed.");
    job.upload = { ...(job.upload || {}), phase: "error", error: safeMsg };
    broadcast(job);
    res.status(502).json({ error: safeMsg });
  }
});

/* ---------- Error Handler ---------- */
app.use((err, _, res, __) => {
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Invalid JSON payload." });
  }
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({ error: "Request payload too large." });
  }
  console.error("SERVER_ERROR:", err?.message || err);
  res.status(500).json({ error: "Internal server error." });
});

/* ---------- Startup & Graceful Shutdown ---------- */
const server = app.listen(PORT, HOST, () => {
  console.log(`Novedia Web listening on ${HOST}:${PORT} (${IS_PROD ? "production" : "dev"})`);
});

function gracefulShutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${sig}, shutting down...`);
  flushVisitors();
  if (activeChild) {
    try { activeChild.kill("SIGTERM"); } catch {}
  }
  for (const job of jobs.values()) {
    for (const client of job.clients) {
      try { client.end(); } catch {}
    }
    if (job.status !== "done") {
      unlinkSafe(job.inputPath);
      unlinkSafe(job.outputPath);
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 4000).unref();
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("unhandledRejection", err => console.error("UNHANDLED_REJECTION:", err?.message || err));
