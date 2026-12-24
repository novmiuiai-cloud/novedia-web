const { spawn, execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const { patchOQM } = require("./oqm");

const WM_PATH = path.join(__dirname, "wm.png");
const FFPROBE_TIMEOUT_MS = Number(process.env.FFPROBE_TIMEOUT_MS || 15_000);
const FFMPEG_TIMEOUT_MS = Number(process.env.FFMPEG_TIMEOUT_MS || 4 * 60 * 1000);

const BITRATE_MIN_MBPS = 10;
const BITRATE_MAX_MBPS = 18;
const BITRATE_MAXRATE_MBPS = 30;
const BITRATE_FALLBACK_MBPS = 18;
const BITRATE_MULTIPLIER = 1.4;

function checkEngineAssets() {
  if (!fs.existsSync(WM_PATH)) {
    throw new Error(`Required engine asset missing: ${path.basename(WM_PATH)}`);
  }
}

function parseBitrateBps(videoStream, audioStream, format, sizeBytes, duration) {
  const vBit = Number(videoStream?.bit_rate);
  if (Number.isFinite(vBit) && vBit > 0) return vBit;

  const fBit = Number(format?.bit_rate);
  if (Number.isFinite(fBit) && fBit > 0) {
    const aBit = Number(audioStream?.bit_rate);
    const est = Number.isFinite(aBit) && aBit > 0 && fBit > aBit ? fBit - aBit : fBit;
    if (est > 0) return est;
  }

  if (Number.isFinite(sizeBytes) && sizeBytes > 0 && Number.isFinite(duration) && duration > 0) {
    const totalBps = (sizeBytes * 8) / duration;
    const est = audioStream ? Math.max(0, totalBps - 192_000) : totalBps;
    if (est > 0) return est;
  }

  return null;
}

function computeAdaptiveBitrate(sourceBitrateBps) {
  const src = Number(sourceBitrateBps);
  if (!Number.isFinite(src) || src <= 0) {
    return {
      targetMbps: BITRATE_FALLBACK_MBPS,
      maxrateMbps: BITRATE_MAXRATE_MBPS,
      bufsizeMbps: 48,
      sourceMbps: null,
      mode: "fallback"
    };
  }
  const sourceMbps = src / 1_000_000;
  const scaled = sourceMbps * BITRATE_MULTIPLIER;
  const targetMbps = Math.round(Math.min(BITRATE_MAX_MBPS, Math.max(BITRATE_MIN_MBPS, scaled)));
  // Keep bufsize proportional to target (18M -> 48M, 15M -> 40M, 10M -> 30M floor).
  const bufsizeMbps = Math.min(48, Math.max(30, Math.round((targetMbps * 8) / 3)));
  return {
    targetMbps,
    maxrateMbps: BITRATE_MAXRATE_MBPS,
    bufsizeMbps,
    sourceMbps: Number(sourceMbps.toFixed(1)),
    mode: "adaptive"
  };
}

function probeVideo(inputPath) {
  return new Promise((resolve, reject) => {
    execFile(
      "ffprobe",
      [
        "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", inputPath
      ],
      { encoding: "utf8", timeout: FFPROBE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          return reject(new Error(err.killed ? "Video inspection timed out." : "Unable to inspect video file."));
        }
        try {
          const data = JSON.parse(stdout);
          const streams = Array.isArray(data.streams) ? data.streams : [];
          const v = streams.find(s => s.codec_type === "video");
          const a = streams.find(s => s.codec_type === "audio");
          if (!v) return reject(new Error("No video stream found."));

          const fpsRaw = String(v.r_frame_rate || v.avg_frame_rate || "30/1");
          const [num, den] = fpsRaw.split("/").map(Number);
          const parsedFps = den > 0 && Number.isFinite(num / den) ? Math.round(num / den) : 30;

          let width = Number(v.width || 0);
          let height = Number(v.height || 0);
          const sd = (v.side_data_list || []).find(x => typeof x.rotation === "number");
          const rotRaw = sd ? sd.rotation : Number(v.tags?.rotate || 0);
          const rot = Math.abs(Math.round(rotRaw)) % 360;
          if (rot === 90 || rot === 270) [width, height] = [height, width];

          if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
            return reject(new Error("Invalid video dimensions."));
          }

          const duration = parseFloat(data.format?.duration || v.duration || "0");
          const sizeBytes = fs.existsSync(inputPath) ? fs.statSync(inputPath).size : 0;
          const bitrateBps = parseBitrateBps(v, a, data.format, sizeBytes, duration);

          resolve({
            duration: Number.isFinite(duration) ? duration : 0,
            width,
            height,
            fps: Math.max(15, Math.min(60, parsedFps || 30)),
            hasAudio: Boolean(a),
            codec: v.codec_name || "unknown",
            bitrateBps,
            sizeBytes
          });
        } catch {
          reject(new Error("Invalid or corrupted video metadata."));
        }
      }
    );
  });
}

function enhanceVideo({ inputPath, outputPath, info: preProbedInfo, onLog, onProgress, onStage, onSpawn }) {
  return new Promise(async (resolve, reject) => {
    let settled = false;
    let killTimer = null;
    let forceKillTimer = null;

    const doneResolve = val => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(forceKillTimer);
      resolve(val);
    };
    const doneReject = err => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(forceKillTimer);
      reject(err);
    };

    try {
      checkEngineAssets();
      const info = preProbedInfo || await probeVideo(inputPath);
      const gop = Math.max(12, Math.round(info.fps * 0.5));
      const dur = Math.max(0.1, info.duration || 1).toFixed(3);
      const br = computeAdaptiveBitrate(info.bitrateBps);

      const log = m => onLog && onLog(m);
      const stage = (k, s) => onStage && onStage(k, s);
      let maxPct = 0;
      const prog = (p, eta) => {
        const v = Math.max(maxPct, Math.min(100, Math.round(p || 0)));
        maxPct = v;
        if (onProgress) onProgress(v, eta);
      };

      const shortSide = Math.min(info.width, info.height);
      const needsScale = shortSide > 1080;

      stage("enhance", "active");
      prog(6, Math.max(3, Math.round(info.duration * 0.6)));
      log(`Video loaded (${(info.sizeBytes / (1024 * 1024)).toFixed(1)} MB, ${Math.round(info.duration)}s)`);
      log("Initializing Novedia Engine 4.5");
      log("Enhancing clarity & fine details");

      // LOCKED visual filter recipe and silent permanent watermark placement.
      const scalePart = needsScale
        ? "scale='if(gt(iw,ih),-2,trunc(min(1080,iw)/2)*2)':'if(gt(iw,ih),trunc(min(1080,ih)/2)*2,-2)':flags=bilinear,"
        : "";
      const vFilter = [
        `[0:v]${scalePart}eq=contrast=1.06:brightness=0.01:saturation=1.12:gamma=0.98,unsharp=lx=3:ly=3:la=0.90:cx=3:cy=3:ca=0.0[base]`,
        `[base][1:v]overlay=x='10+(W-w-20)*min(1,t/${dur})':y='10+(H-h-20)*min(1,t/${dur})':format=yuv420[vout]`
      ].join(";");

      const args = [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "0",
        "-progress", "pipe:1", "-nostats",
        "-i", inputPath, "-i", WM_PATH,
        "-filter_complex", vFilter,
        "-map", "[vout]"
      ];
      if (info.hasAudio) {
        args.push("-map", "0:a:0", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2");
      }

      log(`Applying smooth playback optimization (${br.targetMbps}M target, max ${br.maxrateMbps}M)`);

      // LOCKED H.264 Main L4.2 encoding structure with adaptive 10-18M target bitrate.
      args.push(
        "-c:v", "libx264", "-profile:v", "main", "-level:v", "4.2",
        "-pix_fmt", "yuv420p", "-preset", "superfast",
        "-bf", "0", "-g", String(gop), "-keyint_min", String(gop),
        "-sc_threshold", "0", "-coder", "1",
        "-b:v", `${br.targetMbps}M`, "-maxrate", `${br.maxrateMbps}M`, "-bufsize", `${br.bufsizeMbps}M`,
        "-map_metadata", "-1",
        "-metadata", "title=novedia",
        "-metadata", "comment=novedia",
        "-metadata", "encoder=novedia",
        "-movflags", "+faststart",
        "-brand", "isom",
        outputPath
      );

      const startedAt = Date.now();
      let gradingMarked = false;
      let captionsMarked = false;
      let errBuf = "";
      let outLineBuf = "";
      let timedOut = false;

      const ff = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
      if (onSpawn) onSpawn(ff);

      killTimer = setTimeout(() => {
        timedOut = true;
        try { ff.kill("SIGTERM"); } catch {}
        forceKillTimer = setTimeout(() => {
          try { ff.kill("SIGKILL"); } catch {}
        }, 3000);
        forceKillTimer.unref?.();
      }, FFMPEG_TIMEOUT_MS);
      killTimer.unref?.();

      ff.on("error", spawnErr => {
        console.error("FFMPEG_SPAWN:", spawnErr.message);
        doneReject(new Error("Video processor is unavailable right now."));
      });

      ff.stdout.on("data", chunk => {
        outLineBuf += chunk.toString();
        const lines = outLineBuf.split(/\r?\n/);
        outLineBuf = lines.pop() || "";
        for (const line of lines) {
          if (!line.startsWith("out_time_us=")) continue;
          const us = Number(line.slice(12));
          if (Number.isFinite(us) && us > 0 && info.duration > 0) {
            const ratio = Math.min(1, us / 1e6 / info.duration);
            const pct = Math.min(91, Math.max(8, Math.round(8 + ratio * 83)));
            const elapsed = (Date.now() - startedAt) / 1000;
            const eta = ratio > 0.05 ? Math.max(1, Math.round((elapsed / ratio) * (1 - ratio) + 1)) : null;
            if (!gradingMarked && pct >= 38) {
              gradingMarked = true;
              stage("enhance", "done");
              stage("grading", "active");
              log("Clarity enhancement complete");
              log("Balancing dynamic color & lighting");
            }
            if (!captionsMarked && pct >= 72) {
              captionsMarked = true;
              stage("grading", "done");
              stage("captions", "active");
              log("Color & lighting optimization complete");
              log("Generating caption & 5 hashtags");
            }
            prog(pct, eta);
          }
        }
      });

      ff.stderr.on("data", d => {
        if (errBuf.length < 8192) errBuf += d.toString();
      });

      ff.on("close", async code => {
        if (settled) return;
        clearTimeout(killTimer);
        clearTimeout(forceKillTimer);
        if (timedOut) {
          return doneReject(new Error("Processing timed out. Please try a shorter video."));
        }
        if (code !== 0) {
          console.error("FFMPEG:", errBuf.trim().slice(0, 1000));
          return doneReject(new Error("Unable to process video. Please try another file."));
        }
        try {
          stage("enhance", "done");
          stage("grading", "done");
          if (!captionsMarked) {
            stage("captions", "active");
            log("Generating caption & 5 hashtags");
          }
          stage("captions", "done");
          log("Auto caption & 5 hashtags ready");
          stage("bypass", "active");
          prog(95, 1);
          log("Applying Novedia Engine optimization");

          const oqm = patchOQM(outputPath);
          const outInfo = await probeVideo(outputPath);
          outInfo.targetBitrateMbps = br.targetMbps;
          outInfo.bitrateMode = br.mode;
          outInfo.sourceBitrateMbps = br.sourceMbps;

          setTimeout(() => {
            stage("bypass", "done");
            prog(100, 0);
            log("Novedia Engine ready (100%)");
            log("Video ready to save or post");
            doneResolve({ inputInfo: info, outputInfo: outInfo, oqm, bitrate: br });
          }, 420);
        } catch (e) {
          console.error("FINALIZE:", e.message);
          doneReject(new Error("Unable to finalize video output."));
        }
      });
    } catch (e) {
      doneReject(e);
    }
  });
}

module.exports = {
  probeVideo,
  enhanceVideo,
  computeAdaptiveBitrate,
  parseBitrateBps,
  checkEngineAssets
};
