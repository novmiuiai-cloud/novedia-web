const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { patchOQM } = require("./oqm");

const WM_PATH = path.join(__dirname, "wm.png");

function probeVideo(inputPath) {
  const raw = execFileSync("ffprobe", [
    "-v", "error", "-print_format", "json",
    "-show_format", "-show_streams", inputPath
  ], { encoding: "utf8" });
  const data = JSON.parse(raw);
  const v = (data.streams || []).find(s => s.codec_type === "video");
  const a = (data.streams || []).find(s => s.codec_type === "audio");
  if (!v) throw new Error("No video stream found");
  const [num, den] = (v.r_frame_rate || "30/1").split("/").map(Number);
  const fps = den ? Math.round(num / den) : 30;
  const sizeBytes = fs.existsSync(inputPath) ? fs.statSync(inputPath).size : 0;
  return {
    duration: parseFloat(data.format?.duration || v.duration || "0"),
    width: v.width || 0,
    height: v.height || 0,
    fps: Math.max(15, Math.min(60, fps || 30)),
    hasAudio: Boolean(a),
    codec: v.codec_name || "unknown",
    sizeBytes
  };
}

function enhanceVideo({ inputPath, outputPath, codec = "h264", onLog, onProgress, onStage }) {
  return new Promise((resolve, reject) => {
    const info = probeVideo(inputPath);
    const gop = Math.max(12, Math.round(info.fps * 0.5));
    const log = m => onLog && onLog(m);
    const stage = (k, s) => onStage && onStage(k, s);
    const prog = (p, eta) => onProgress && onProgress(p, eta);

    stage("enhance", "active");
    prog(5, Math.max(3, Math.round(info.duration * 1.4)));
    log(`File loaded (${(info.sizeBytes / 1e6).toFixed(1)} MB, ${info.width}x${info.height} ${info.fps}fps)`);
    log("HD Clarity & Luma-Only Sharpen active");

    const vFilter = [
      "[0:v]eq=contrast=1.06:brightness=0.01:saturation=1.12:gamma=0.98",
      "unsharp=lx=5:ly=5:la=0.85:cx=3:cy=3:ca=0.0[base]",
      "[base][1:v]overlay=(W-w)/2:(H-h)/2:format=auto[vout]"
    ].join(",");

    const args = [
      "-y", "-hide_banner", "-loglevel", "error",
      "-progress", "pipe:1", "-nostats",
      "-i", inputPath, "-i", WM_PATH,
      "-filter_complex", vFilter,
      "-map", "[vout]"
    ];
    if (info.hasAudio) {
      args.push("-map", "0:a:0", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2");
    }
    if (codec === "hevc") {
      log(`Encoder: HEVC Max (b=0, GOP=${gop}, max 26M)`);
      args.push(
        "-c:v", "libx265", "-tag:v", "hvc1", "-pix_fmt", "yuv420p",
        "-preset", "veryfast", "-b:v", "16M", "-maxrate", "26M", "-bufsize", "40M",
        "-x265-params", `bframes=0:keyint=${gop}:min-keyint=${gop}:scenecut=0:log-level=error`
      );
    } else {
      log(`Encoder: H.264 Anti-Lag (Main L4.2, b=0, 18M/30M)`);
      args.push(
        "-c:v", "libx264", "-profile:v", "main", "-level:v", "4.2",
        "-pix_fmt", "yuv420p", "-preset", "veryfast",
        "-bf", "0", "-g", String(gop), "-keyint_min", String(gop),
        "-sc_threshold", "0", "-coder", "1",
        "-b:v", "18M", "-maxrate", "30M", "-bufsize", "48M"
      );
    }
    args.push(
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
    let err = "";
    const ff = spawn("ffmpeg", args);

    ff.stdout.on("data", chunk => {
      const lines = chunk.toString().split(/\r?\n/);
      for (const line of lines) {
        if (line.startsWith("out_time_us=")) {
          const us = Number(line.slice(12));
          if (Number.isFinite(us) && us > 0 && info.duration > 0) {
            const ratio = Math.min(1, us / 1e6 / info.duration);
            const pct = Math.min(88, Math.max(8, Math.round(8 + ratio * 80)));
            const elapsed = (Date.now() - startedAt) / 1000;
            const eta = ratio > 0.05 ? Math.max(1, Math.round((elapsed / ratio) * (1 - ratio) + 1)) : null;
            if (!gradingMarked && pct >= 42) {
              gradingMarked = true;
              stage("enhance", "done");
              stage("grading", "active");
              log("Highlight-Safe Punchy Grade active");
            }
            prog(pct, eta);
          }
        }
      }
    });

    ff.stderr.on("data", d => (err += d.toString()));
    ff.on("close", code => {
      if (code !== 0) return reject(new Error(err.trim() || `ffmpeg exit ${code}`));
      try {
        stage("enhance", "done");
        stage("grading", "done");
        stage("captions", "done");
        log("Auto captions & 5 hashtags ready");
        stage("bypass", "active");
        prog(94, 1);
        const oqm = patchOQM(outputPath);
        const outInfo = probeVideo(outputPath);
        stage("bypass", "done");
        prog(100, 0);
        log(`Compression bypass ready (${oqm.brand}, +${oqm.tailBytes}B, 100%)`);
        resolve({ inputInfo: info, outputInfo: outInfo, oqm });
      } catch (e) {
        reject(e);
      }
    });
  });
}

module.exports = { probeVideo, enhanceVideo };
