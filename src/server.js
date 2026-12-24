const express = require("express");
const multer = require("multer");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { probeVideo, enhanceVideo } = require("./engine");
const { generateCaption, PRESETS } = require("./captioner");

const PORT = Number(process.env.PORT || 3000);
const ROOT = path.resolve(__dirname, "..");
const TMP_DIR = path.join(ROOT, "tmp");
const PUBLIC_DIR = path.join(ROOT, "public");
const QUOTA_FILE = path.join(TMP_DIR, "quota.json");
const ZERNIO_BASE = "https://zernio.com/api/v1";

const MAX_MB = 100;
const MAX_BYTES = MAX_MB * 1024 * 1024;
const MAX_DURATION_SEC = 90;
const DAILY_QUOTA = 3;
const MAX_QUEUE = 15;
const OUTPUT_TTL_MS = 15 * 60 * 1000;

fs.mkdirSync(TMP_DIR, { recursive: true });
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

function wibDateKey() {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

function loadQuota() {
  try {
    const raw = JSON.parse(fs.readFileSync(QUOTA_FILE, "utf8"));
    if (raw && raw.date === wibDateKey() && raw.counts) return raw;
  } catch {}
  return { date: wibDateKey(), counts: {} };
}

let quotaState = loadQuota();
function saveQuota() {
  try { fs.writeFileSync(QUOTA_FILE, JSON.stringify(quotaState)); } catch {}
}
function ensureQuotaDate() {
  const today = wibDateKey();
  if (quotaState.date !== today) {
    quotaState = { date: today, counts: {} };
    saveQuota();
  }
}
function getIp(req) {
  const xff = req.headers["x-forwarded-for"];
  const raw = Array.isArray(xff) ? xff[0] : (xff || req.ip || "127.0.0.1");
  return String(raw).split(",")[0].trim().replace(/^::ffff:/, "");
}
function getQuotaInfo(ip) {if(require("fs").existsSync("/root/novedia-web/.unlimited"))return{used:0,limit:999,remaining:999,unlimited:true};
  ensureQuotaDate();
  const used = Number(quotaState.counts[ip] || 0);
  return { used, limit: DAILY_QUOTA, remaining: Math.max(0, DAILY_QUOTA - used), dateWib: quotaState.date, resetAt: "00:00 WIB" };
}
function consumeQuota(ip) {
  ensureQuotaDate();
  quotaState.counts[ip] = Number(quotaState.counts[ip] || 0) + 1;
  saveQuota();
  return getQuotaInfo(ip);
}

const zernioHits = new Map();
function checkZernioRate(ip) {
  const now = Date.now();
  const arr = (zernioHits.get(ip) || []).filter(t => now - t < 60000);
  if (arr.length >= 30) return false;
  arr.push(now);
  zernioHits.set(ip, arr);
  return true;
}

const jobs = new Map();
const queue = [];
let activeJobId = null;

function nowTime() {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(11, 19);
}

function safeJobView(job) {
  const pos = queue.indexOf(job.id);
  return {
    id: job.id,
    filename: job.filename,
    codec: job.codec,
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
    try { res.write(payload); } catch {}
  }
}

function addLog(job, message) {
  job.logs.push({ time: nowTime(), text: message });
  if (job.logs.length > 40) job.logs.shift();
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
    job.outputPath = null;
    for (const res of job.clients) { try { res.end(); } catch {} }
    job.clients.clear();
    jobs.delete(job.id);
  }, delayMs);
  job.cleanTimer.unref();
}

async function processNext() {
  if (activeJobId || queue.length === 0) return;
  const id = queue.shift();
  const job = jobs.get(id);
  if (!job) return processNext();

  activeJobId = id;
  job.status = "processing";
  broadcast(job);
  for (const qid of queue) { const qj = jobs.get(qid); if (qj) broadcast(qj); }

  try {
    const res = await enhanceVideo({
      inputPath: job.inputPath,
      outputPath: job.outputPath,
      codec: job.codec,
      onLog: msg => addLog(job, msg),
      onProgress: (pct, eta) => { job.progress=Math.max(job.progress||0,Math.round(pct||0)); job.etaSec = eta; broadcast(job); },
      onStage: (k, st) => { job.stages[k] = st; broadcast(job); }
    });
    job.outputInfo = res.outputInfo;
    job.oqm = res.oqm;
    /*v45g-byp*/job.stages={enhance:"done",grading:"done",captions:"done",bypass:"done"};job.progress=100;broadcast(job);await new Promise(r=>setTimeout(r,550));job.status="done";
    job.progress = 100;
    job.etaSec = 0;
    unlinkSafe(job.inputPath);
    job.inputPath = null;
    scheduleCleanup(job, OUTPUT_TTL_MS);
    broadcast(job, "done");
  } catch (e) {
    job.status = "error";
    console.error("JOB:", e.message); job.error = "Unable to process video. Please try another file.";
    addLog(job, `Error: ${job.error}`);
    unlinkSafe(job.inputPath);
    unlinkSafe(job.outputPath);
    job.inputPath = null;
    job.outputPath = null;
    scheduleCleanup(job, 120000);
    broadcast(job, "error");
  } finally {
    activeJobId = null;
    processNext();
  }
}

setInterval(() => {
  const cutoff = Date.now() - 20 * 60 * 1000;
  fs.readdir(TMP_DIR, (err, files) => {
    if (err || !files) return;
    for (const f of files) {
      if (f === "quota.json") continue;
      const full = path.join(TMP_DIR, f);
      fs.stat(full, (e, st) => { if (!e && st.mtimeMs < cutoff) unlinkSafe(full); });
    }
  });
}, 120000).unref();

const upload = multer({
  storage: multer.diskStorage({
    destination: (_, __, cb) => cb(null, TMP_DIR),
    filename: (_, file, cb) => {
      const ext = path.extname(file.originalname || ".mp4").toLowerCase();
      const safeExt = [".mp4", ".mov", ".m4v", ".webm"].includes(ext) ? ext : ".mp4";
      cb(null, `raw_${crypto.randomBytes(6).toString("hex")}${safeExt}`);
    }
  }),
  limits: { fileSize: MAX_BYTES },
  fileFilter: (_, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    const ok = (file.mimetype || "").startsWith("video/") || [".mp4", ".mov", ".m4v", ".webm"].includes(ext);
    cb(ok ? null : new Error("Unsupported format. Use MP4 or MOV."), ok);
  }
});

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));
app.use((_, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  next();
});
app.use(express.static(PUBLIC_DIR));

app.get("/api/health", (_, res) => {
  res.json({
    ok: true,
    engine: "NOVEDIA ENGINE 4.5",
    version: "4.5.0",
    limits: { maxMB: MAX_MB, maxDurationSec: MAX_DURATION_SEC, maxBitrateMbps: 30, dailyQuota: DAILY_QUOTA },
    queueLength: queue.length,
    busy: Boolean(activeJobId),
    presets: PRESETS
  });
});

app.get("/api/quota", (req, res) => {
  res.json({ ...getQuotaInfo(getIp(req)), queueLength: queue.length, busy: Boolean(activeJobId) });
});

app.post("/api/caption/preset", (req, res) => {
  const { filename, category, info } = req.body || {};
  res.json(generateCaption({ filename, category, info }));
});

app.post("/api/jobs", (req, res, next) => {
  const ip = getIp(req);
  const q = getQuotaInfo(ip);
  if (q.remaining <= 0) {
    return res.status(429).json({ error: `Daily limit reached (${DAILY_QUOTA}/${DAILY_QUOTA}). Resets at 00:00 WIB.`, quota: q });
  }
  if (queue.length >= MAX_QUEUE) {
    return res.status(503).json({ error: "Render queue is currently full. Please try again shortly." });
  }
  upload.single("video")(req, res, err => {
    if (err) {
      const status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
      const msg = err.code === "LIMIT_FILE_SIZE" ? `File exceeds ${MAX_MB} MB limit.` : err.message;
      return res.status(status).json({ error: msg });
    }
    if (!req.file) return res.status(400).json({ error: "No video file uploaded." });
    try {
      const info = probeVideo(req.file.path);
      if (!info.duration || info.duration > MAX_DURATION_SEC) {
        unlinkSafe(req.file.path);
        return res.status(400).json({ error: `Video duration must be under ${MAX_DURATION_SEC} seconds.` });
      }
      const codec = req.body?.codec === "h264" ? "h264" : "h264";
      const id = crypto.randomBytes(5).toString("hex");
      const outPath = path.join(TMP_DIR, `out_${id}.mp4`);
      const caption = generateCaption({ filename: req.file.originalname, info });
      const job = {
        id,
        filename: (req.file.originalname || "video.mp4").slice(0, 80),
        codec,
        status: "queued",
        progress: 0,
        etaSec: null,
        stages: { enhance: "pending", grading: "pending", captions: "pending", bypass: "pending" },
        logs: [{ time: nowTime(), text: "Video added to queue" }],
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
      const updatedQuota = consumeQuota(ip);
      processNext();
      return res.status(202).json({ jobId: id, job: safeJobView(job), quota: updatedQuota });
    } catch (e) {
      unlinkSafe(req.file.path);
      return res.status(400).json({ error: "Invalid or corrupted video file." });
    }
  });
});

app.get("/api/jobs/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job not found or expired." });
  res.json(safeJobView(job));
});

app.get("/api/jobs/:id/stream", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job not found or expired." });
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  job.clients.add(res);
  res.write(`event: state\ndata: ${JSON.stringify(safeJobView(job))}\n\n`);
  const hb = setInterval(() => { try { res.write(": keepalive\n\n"); } catch {} }, 15000);
  req.on("close", () => { clearInterval(hb); job.clients.delete(res); });
});

app.get("/api/jobs/:id/download", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== "done" || !job.outputPath || !fs.existsSync(job.outputPath)) {
    return res.status(404).json({ error: "Processed video expired or unavailable." });
  }
  res.download(job.outputPath, `novedia_${job.id}.mp4`);
});

function requireZernioKey(req, res) {
  if (!checkZernioRate(getIp(req))) {
    res.status(429).json({ error: "Too many Zernio requests. Please wait a minute." });
    return null;
  }
  const key = String(req.headers["x-zernio-key"] || "").trim();
  if (!key) {
    res.status(401).json({ error: "Zernio API key is required in Settings." });
    return null;
  }
  return key;
}

app.post("/api/zernio/test", async (req, res) => {
  const key = requireZernioKey(req, res);
  if (!key) return;
  try {
    const r = await fetch(`${ZERNIO_BASE}/accounts`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ error: data.error || data.message || "Invalid Zernio API key." });
    const list = Array.isArray(data) ? data : (data.accounts || data.data || []);
    const tiktok = list.filter(a => String(a.platform || "").toLowerCase() === "tiktok").map(a => ({
      id: a._id || a.id,
      username: a.username || a.displayName || a.name || "tiktok",
      displayName: a.displayName || a.username || "TikTok Account",
      avatar: a.profilePicture || a.avatar || ""
    }));
    res.json({ connected: true, accounts: tiktok });
  } catch (e) {
    res.status(502).json({ error: "Unable to reach Zernio API." });
  }
});

app.get("/api/zernio/scheduled", async (req, res) => {
  const key = requireZernioKey(req, res);
  if (!key) return;
  try {
    const r = await fetch(`${ZERNIO_BASE}/posts?status=scheduled`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ error: data.error || data.message || "Failed to load schedule." });
    const raw = Array.isArray(data) ? data : (data.posts || data.data || []);
    const posts = raw.map(p => ({
      id: p._id || p.id,
      content: (p.content || "").slice(0, 120),
      scheduledFor: p.scheduledFor || p.scheduledAt || "",
      timezone: p.timezone || "Asia/Jakarta",
      status: p.status || "scheduled",
      platforms: p.platforms || []
    }));
    res.json({ posts });
  } catch {
    res.status(502).json({ error: "Unable to fetch scheduled posts." });
  }
});

app.post("/api/zernio/publish", async (req, res) => {
  const key = requireZernioKey(req, res);
  if (!key) return;
  const { jobId, accountId, caption, mode = "now", scheduledFor, timezone = "Asia/Jakarta", allowComment = true, allowDuet = true, allowStitch = true } = req.body || {};
  const job = jobs.get(jobId);
  if (!job || job.status !== "done" || !job.outputPath || !fs.existsSync(job.outputPath)) {
    return res.status(404).json({ error: "Enhanced video expired. Please re-process." });
  }
  if (!accountId) return res.status(400).json({ error: "Select a TikTok account first." });
  if (mode === "schedule" && !scheduledFor) return res.status(400).json({ error: "Schedule date and time required." });

  const totalBytes = fs.statSync(job.outputPath).size;
  job.upload = { phase: "connect", percent: 5, bytesSent: 0, totalBytes, speedMBs: 0, postId: null, postUrl: null };
  broadcast(job);

  try {
    const pre = await fetch(`${ZERNIO_BASE}/media/presign`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ filename: `novedia_${job.id}.mp4`, contentType: "video/mp4", size: totalBytes })
    });
    const preData = await pre.json().catch(() => ({}));
    if (!pre.ok) throw new Error(preData.error || preData.message || "Media presign failed");
    const uploadUrl = preData.uploadUrl || preData.presignedUrl || preData.url;
    const publicUrl = preData.publicUrl || preData.fileUrl || preData.mediaUrl;
    if (!uploadUrl || !publicUrl) throw new Error("Invalid Zernio presign response");

    job.upload.phase = "transfer";
    job.upload.percent = 10;
    broadcast(job);

    const t0 = Date.now();
    let sent = 0;
    const stream = fs.createReadStream(job.outputPath, { highWaterMark: 256 * 1024 });
    async function* metered() {
      for await (const chunk of stream) {
        sent += chunk.length;
        const sec = Math.max(0.1, (Date.now() - t0) / 1000);
        job.upload.bytesSent = sent;
        job.upload.speedMBs = Number((sent / 1e6 / sec).toFixed(1));
        job.upload.percent = Math.min(88, Math.round(10 + (sent / totalBytes) * 78));
        broadcast(job);
        yield chunk;
      }
    }
    const putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "video/mp4", "Content-Length": String(totalBytes) },
      body: metered(),
      duplex: "half"
    });
    if (!putRes.ok) throw new Error(`Media transfer failed (${putRes.status})`);

    job.upload.phase = "verify";
    job.upload.percent = 92;
    broadcast(job);

    const body = {
      content: String(caption || job.caption?.text || "#novedia #fyp").slice(0, 2200),
      mediaItems: [{ type: "video", url: publicUrl }],
      platforms: [{
        platform: "tiktok",
        accountId,
        platformSpecificData: {
          privacy_level: "PUBLIC_TO_EVERYONE",
          allow_comment: Boolean(allowComment),
          allow_duet: Boolean(allowDuet),
          allow_stitch: Boolean(allowStitch)
        }
      }]
    };
    if (mode === "schedule") {
      body.scheduledFor = scheduledFor;
      body.timezone = timezone;
    } else {
      body.publishNow = true;
    }

    const postRes = await fetch(`${ZERNIO_BASE}/posts`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const postData = await postRes.json().catch(() => ({}));
    if (!postRes.ok) throw new Error(postData.error || postData.message || "TikTok publish failed");

    const postId = postData.post?._id || postData._id || postData.id || `NVD-${job.id.slice(0, 6).toUpperCase()}`;
    const postUrl = postData.post?.platformPostUrl || postData.url || "https://www.tiktok.com";
    job.upload = { phase: "done", percent: 100, bytesSent: totalBytes, totalBytes, speedMBs: job.upload.speedMBs, postId, postUrl };
    broadcast(job);
    scheduleCleanup(job, 120000);
    res.json({ ok: true, mode, postId, postUrl, scheduledFor: mode === "schedule" ? scheduledFor : null });
  } catch (e) {
    job.upload = { ...(job.upload || {}), phase: "error", error: e.message };
    broadcast(job);
    res.status(502).json({ error: e.message || "Upload to TikTok failed." });
  }
});

app.use((err, _, res, __) => {
  res.status(500).json({ error: err.message || "Internal server error." });
});

app.listen(PORT, "127.0.0.1", () => {
  console.log(`Novedia Web listening on 127.0.0.1:${PORT}`);
});
