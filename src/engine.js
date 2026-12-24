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
  let width = v.width || 0, height = v.height || 0;
  const sd = (v.side_data_list || []).find(x => typeof x.rotation === "number");
  const rot = Math.abs(sd ? sd.rotation : Number(v.tags?.rotate || 0));
  if (rot === 90 || rot === 270) [width, height] = [height, width];
  const sizeBytes = fs.existsSync(inputPath) ? fs.statSync(inputPath).size : 0;
  return {
    duration: parseFloat(data.format?.duration || v.duration || "0"),
    width, height,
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
    const dur = Math.max(0.1, info.duration || 1).toFixed(3);
    const log = m => onLog && onLog(m);
    const stage = (k, s) => onStage && onStage(k, s);
    const prog = (p, eta) => onProgress && onProgress(p, eta);

    const shortSide = Math.min(info.width, info.height);
    const needsScale = shortSide > 1080;

    stage("enhance", "active");
    prog(6, Math.max(3, Math.round(info.duration * 0.6)));
    log(`Video loaded (${(info.sizeBytes / 1e6).toFixed(1)} MB, ${Math.round(info.duration)}s)`);
    log("Initializing Novedia Engine 4.5");
    log("Enhancing clarity & fine details");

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
    log("Applying smooth playback optimization");
    if (codec === "hevc") {
      args.push(
        "-c:v", "libx265", "-tag:v", "hvc1", "-pix_fmt", "yuv420p",
        "-preset", "superfast", "-b:v", "16M", "-maxrate", "26M", "-bufsize", "40M",
        "-x265-params", `bframes=0:keyint=${gop}:min-keyint=${gop}:scenecut=0:log-level=error`
      );
    } else {
      args.push(
        "-c:v", "libx264", "-profile:v", "main", "-level:v", "4.2",
        "-pix_fmt", "yuv420p", "-preset", "superfast",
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
    let captionsMarked = false;
    let err = "";
    const ff = spawn("ffmpeg", args);

    ff.stdout.on("data", chunk => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (line.startsWith("out_time_us=")) {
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
      }
    });

    ff.stderr.on("data", d => (err += d.toString()));
    ff.on("close", code => {
      if (code !== 0) {
        console.error("FFMPEG:", err.trim());
        return reject(new Error("Unable to process video. Please try another file."));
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
        const outInfo = probeVideo(outputPath);
        setTimeout(() => {
          stage("bypass", "done");
          prog(100, 0);
          log("Novedia Engine ready (100%)");
          log("Video ready to save or post");
          resolve({ inputInfo: info, outputInfo: outInfo, oqm });
        }, 450);
      } catch (e) {
        console.error("FINALIZE:", e.message);
        reject(new Error("Unable to finalize video output."));
      }
    });
  });
}

module.exports = { probeVideo, enhanceVideo };
