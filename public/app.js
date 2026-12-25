(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const KEY_ZERNIO = "nv_zk";
  const KEY_ACCTS = "nv_za";
  const KEY_VISIT_SENT = "nv_visited_day";

  const esc = s => String(s ?? "").replace(/[&<>"']/g, m => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[m]));

  const safeJsonParse = (raw, fallback) => {
    try {
      const parsed = JSON.parse(raw);
      return parsed ?? fallback;
    } catch {
      return fallback;
    }
  };

  const safeUrl = raw => {
    try {
      const u = new URL(String(raw || ""), location.origin);
      return u.protocol === "https:" || u.protocol === "http:" ? u.href : "";
    } catch {
      return "";
    }
  };

  const formatMiB = bytes => `${(Number(bytes || 0) / (1024 * 1024)).toFixed(1)} MB`;

  const formatRes = info => {
    if (!info || !info.width || !info.height) return "HD";
    const longSide = Math.max(info.width, info.height);
    const fps = info.fps || 30;
    if (longSide >= 3800) return `4K ${fps}fps`;
    if (longSide >= 1900) return `1080p ${fps}fps`;
    if (longSide >= 1200) return `720p ${fps}fps`;
    return `${info.width}×${info.height} ${fps}fps`;
  };

  const formatLocalDateTime = value => {
    if (!value) return "";
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    return new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    }).format(d);
  };

  const toLocalDateTimeInput = date => {
    const z = n => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${z(date.getMonth() + 1)}-${z(date.getDate())}T${z(date.getHours())}:${z(date.getMinutes())}`;
  };

  const toIsoWithOffset = localStr => {
    const d = new Date(localStr);
    if (Number.isNaN(d.getTime())) return "";
    const offMin = -d.getTimezoneOffset();
    const sign = offMin >= 0 ? "+" : "-";
    const abs = Math.abs(offMin);
    const z = n => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}:00${sign}${z(Math.floor(abs / 60))}:${z(abs % 60)}`;
  };

  const nowLocalTime = () => new Date().toTimeString().slice(0, 8);

  const state = {
    sub: "view-home",
    file: null,
    fileDuration: 0,
    job: null,
    es: null,
    pollTimer: null,
    doneTimer: null,
    presets: [],
    quotaRemaining: 3,
    quotaLimit: 3,
    quotaUsed: 0,
    maxMB: 100,
    maxDurationSec: 90,
    bitrateLabel: "18 Mbps (Max 30M)",
    visitors: { today: null, total: null },
    runId: 0,
    publishRunId: 0,
    activeJobId: "",
    renderDone: false,
    publishing: false,
    uploadMaxPct: 0,
    preLogs: [],
    postMode: "now",
    zk: localStorage.getItem(KEY_ZERNIO) || "",
    accts: safeJsonParse(localStorage.getItem(KEY_ACCTS) || "[]", []),
    aid: "",
    activePreset: "auto"
  };

  if (!Array.isArray(state.accts)) state.accts = [];
  if (state.accts.length) state.aid = state.accts[0].id || "";

  let toastTimer = null;
  function toast(message, onClick = null) {
    const el = $("toast");
    $("toastText").textContent = message;
    el.classList.toggle("clickable", typeof onClick === "function");
    el.onclick = typeof onClick === "function" ? onClick : null;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.remove("show");
      el.classList.remove("clickable");
      el.onclick = null;
    }, onClick ? 5000 : 3200);
  }

  function show(viewId) {
    document.querySelectorAll(".view").forEach(v => v.classList.remove("active"));
    const target = $(viewId);
    if (target) target.classList.add("active");

    if (viewId !== "view-schedule" && viewId !== "view-settings") {
      state.sub = viewId;
    }

    document.querySelectorAll(".dock-btn").forEach(btn => {
      const tab = btn.dataset.tab;
      const active =
        (viewId === "view-schedule" && tab === "schedule") ||
        (viewId === "view-settings" && tab === "settings") ||
        (viewId !== "view-schedule" && viewId !== "view-settings" && tab === "home");
      btn.classList.toggle("active", active);
    });

    const ws = $("workspace");
    if (ws) ws.scrollTop = 0;
  }

  function stopWatchers() {
    if (state.es) {
      state.es.close();
      state.es = null;
    }
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    if (state.doneTimer) {
      clearTimeout(state.doneTimer);
      state.doneTimer = null;
    }
  }

  /* ---------- Logs (deduplicated & clean per run) ---------- */
  function renderLogs(container, entries) {
    if (!container) return;
    const html = (entries || [])
      .map(l => `<div class="log-line"><span class="log-time">${esc(l.time)}</span><span class="log-mark">✓</span><span class="log-text">${esc(l.text)}</span></div>`)
      .join("");
    container.innerHTML = html;
    container.scrollTop = container.scrollHeight;
  }

  function pushPreLog(text) {
    state.preLogs.push({ time: nowLocalTime(), text });
    renderLogs($("procLogs"), state.preLogs);
  }

  function mergeRunLogs(serverLogs) {
    const out = [];
    const seen = new Set();
    for (const entry of [...state.preLogs, ...(serverLogs || [])]) {
      const key = `${entry.time}|${entry.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(entry);
    }
    return out;
  }

  /* ---------- Quota & Visitors Sync ---------- */
  function paintVisitors(v) {
    if (!v || typeof v.total !== "number") return;
    state.visitors = v;
    const fmt = n => Number(n || 0).toLocaleString();
    $("visToday").textContent = fmt(v.today);
    $("visTotal").textContent = fmt(v.total);
    $("setVisToday").textContent = fmt(v.today);
    $("setVisTotal").textContent = fmt(v.total);
  }

  function paintQuota(q) {
    if (!q) return;
    if (typeof q.limit === "number") state.quotaLimit = q.limit;
    if (typeof q.remaining === "number") state.quotaRemaining = q.remaining;
    if (typeof q.used === "number") state.quotaUsed = q.used;

    const pill = $("quotaPill");
    if (q.unlimited) {
      pill.textContent = "DEV ∞";
      pill.className = "badge badge-quota";
      $("setQuota").textContent = "Unlimited (dev)";
    } else {
      pill.textContent = `${state.quotaRemaining}/${state.quotaLimit} left`;
      pill.className = `badge ${state.quotaRemaining > 0 ? "badge-quota" : "badge-warn"}`;
      $("setQuota").textContent = `${state.quotaUsed} / ${state.quotaLimit} used`;
    }
    if (q.visitors) paintVisitors(q.visitors);
  }

  async function syncHealth() {
    try {
      const res = await fetch("/api/health");
      if (!res.ok) return;
      const h = await res.json();
      state.presets = Array.isArray(h.presets) ? h.presets : [];
      if (h.limits) {
        if (h.limits.maxMB) state.maxMB = h.limits.maxMB;
        if (h.limits.maxDurationSec) state.maxDurationSec = h.limits.maxDurationSec;
        if (h.limits.bitrateRange) state.bitrateLabel = h.limits.bitrateRange;
        if (h.limits.dailyQuota) state.quotaLimit = h.limits.dailyQuota;
        $("dzHint").textContent = `MP4 or MOV · Up to ${state.maxMB} MB · ${state.maxDurationSec}s max`;
        $("specQuota").textContent = `${state.quotaLimit} / day · 00:00 WIB`;
        $("specSize").textContent = `${state.maxMB} MB (MP4/MOV)`;
        $("specDur").textContent = `${state.maxDurationSec} seconds`;
        $("specBitrate").textContent = state.bitrateLabel;
        $("setBitrate").textContent = state.bitrateLabel;
      }
      if (h.visitors) paintVisitors(h.visitors);
      renderPresetChips(state.activePreset);
    } catch {}
  }

  async function syncQuota() {
    try {
      const res = await fetch("/api/quota");
      if (!res.ok) return;
      paintQuota(await res.json());
    } catch {}
  }

  async function registerVisit() {
    try {
      const todayKey = new Date().toISOString().slice(0, 10);
      const already = sessionStorage.getItem(KEY_VISIT_SENT) === todayKey;
      const res = already
        ? await fetch("/api/stats")
        : await fetch("/api/visit", { method: "POST" });
      if (!res.ok) return;
      const data = await res.json();
      if (!already) sessionStorage.setItem(KEY_VISIT_SENT, todayKey);
      paintVisitors(data.visitors || data);
    } catch {}
  }

  /* ---------- Progress Helpers (Strictly Monotonic 0 -> 100%) ---------- */
  function setProcProgress(rawPct) {
    const clamped = Math.max(state.uploadMaxPct, Math.min(100, Math.round(rawPct || 0)));
    state.uploadMaxPct = clamped;
    $("procPct").textContent = `${clamped}%`;
    $("procBar").style.width = `${clamped}%`;
    $("procTrack").setAttribute("aria-valuenow", String(clamped));
  }

  function setStepState(id, status) {
    const el = $(id);
    if (!el) return;
    el.className = "step";
    if (status === "active") el.classList.add("active");
    else if (status === "done") el.classList.add("done");
  }

  function applyUploadState(job) {
    const u = job.upload;
    if (!u) return;
    setStepState("up-connect", u.phase === "connect" ? "active" : "done");
    setStepState("up-transfer", u.phase === "transfer" ? "active" : (u.phase === "verify" || u.phase === "done") ? "done" : "");
    setStepState("up-verify", u.phase === "verify" ? "active" : u.phase === "done" ? "done" : "");

    const pct = Math.max(5, Math.min(100, Math.round(u.percent || 0)));
    $("upPct").textContent = `${pct}%`;
    $("upBar").style.width = `${pct}%`;
    $("upSpeed").textContent = `${Number(u.speedMBs || 0).toFixed(1)} MB/s`;
    $("upBytes").textContent = `${formatMiB(u.bytesSent)} / ${formatMiB(u.totalBytes)}`;
    $("upEta").textContent =
      u.phase === "connect" ? "Connecting..." :
      u.phase === "verify" ? "Finalizing post..." :
      u.phase === "done" ? "Complete" :
      "Uploading...";
  }

  function applyJob(job) {
    if (!job) return;
    if (state.activeJobId && job.id && job.id !== state.activeJobId) return;
    state.job = job;

    if (job.status === "queued" || job.status === "processing") {
      // Never pull the user back to view-process after render finished or upload started.
      if (state.renderDone || state.publishing || state.sub !== "view-process") return;

      const isQueued = job.status === "queued";
      $("procTitle").textContent = isQueued ? `Queued (#${job.position || 1})` : "Optimizing Video";
      $("procBadge").innerHTML = `<span class="live-dot"></span>${isQueued ? `Queue #${job.position || 1}` : "Live"}`;
      $("procSub").textContent = `${job.filename} · ${formatMiB(job.inputInfo?.sizeBytes)}`;
      $("procPhase").textContent = isQueued ? "Waiting in queue" : "Novedia Engine";
      $("procEta").textContent = isQueued
        ? "1-by-1 queue active"
        : (job.etaSec ? `About ${job.etaSec}s left` : "Processing...");

      // Map render 0-100% into 14-100% so handoff from upload (0-14%) never goes backward.
      const mapped = isQueued ? Math.max(state.uploadMaxPct, 14) : 14 + (job.progress || 0) * 0.86;
      setProcProgress(mapped);

      let completed = 0;
      [["enhance", "st-enhance"], ["grading", "st-grading"], ["captions", "st-captions"], ["bypass", "st-bypass"]].forEach(([key, elId]) => {
        const st = job.stages?.[key] || "pending";
        setStepState(elId, st === "done" ? "done" : st === "active" ? "active" : "");
        if (st === "done") completed += 1;
      });
      $("procStepPill").textContent = `Stage ${Math.min(4, completed + 1)} / 4`;
      renderLogs($("procLogs"), mergeRunLogs(job.logs));
      return;
    }

    if (job.status === "done") {
      if (state.publishing) {
        if (job.upload && job.upload.phase && job.upload.phase !== "error") {
          applyUploadState(job);
        }
        return;
      }

      if (state.renderDone || state.sub !== "view-process") return;

      state.renderDone = true;
      if (state.es) {
        state.es.close();
        state.es = null;
      }
      if (state.pollTimer) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
      }

      setProcProgress(100);
      ["st-enhance", "st-grading", "st-captions", "st-bypass"].forEach(id => setStepState(id, "done"));
      $("procPhase").textContent = "Complete";
      $("procEta").textContent = "Done";
      $("procStepPill").textContent = "Stage 4 / 4";
      renderLogs($("procLogs"), mergeRunLogs(job.logs));

      $("doneSub").textContent = `${job.filename} · Ready to save or post`;
      $("doneRes").textContent = formatRes(job.outputInfo);
      $("doneRate").textContent = job.outputInfo?.targetBitrateMbps
        ? `${job.outputInfo.targetBitrateMbps}M target`
        : "18M target";
      $("doneSize").textContent = formatMiB(job.outputInfo?.sizeBytes);
      renderLogs($("doneLogs"), mergeRunLogs(job.logs));

      if (!state.doneTimer) {
        state.doneTimer = setTimeout(() => {
          state.doneTimer = null;
          if (state.sub === "view-process") {
            show("view-done");
            syncQuota();
          }
        }, 680);
      }
      return;
    }

    if (job.status === "error") {
      if (state.renderDone || state.publishing) return;
      stopWatchers();
      toast(job.error || "Unable to process video.");
      $("btnProcess").disabled = !state.file;
      show("view-home");
    }
  }

  function watchJob(jobId) {
    stopWatchers();
    const expectedId = jobId;
    try {
      const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/stream`);
      const handleMessage = ev => {
        if (!ev.data || state.activeJobId !== expectedId || state.renderDone || state.publishing) return;
        const parsed = safeJsonParse(ev.data, null);
        if (parsed) applyJob(parsed);
      };
      es.addEventListener("state", handleMessage);
      es.addEventListener("done", handleMessage);
      es.addEventListener("job_error", handleMessage);
      // Native SSE connection errors have no data; let browser retry + polling cover gaps.
      es.onerror = () => {};
      state.es = es;
    } catch {}

    state.pollTimer = setInterval(async () => {
      if (state.activeJobId !== expectedId || state.renderDone || state.publishing) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
        return;
      }
      try {
        const r = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
        if (!r.ok || state.activeJobId !== expectedId || state.renderDone || state.publishing) return;
        applyJob(await r.json());
      } catch {}
    }, 1800);
  }

  function watchUploadProgress(jobId, runToken) {
    stopWatchers();
    try {
      const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/stream`);
      const handleUpload = ev => {
        if (!ev.data || !state.publishing || state.publishRunId !== runToken) return;
        const parsed = safeJsonParse(ev.data, null);
        if (parsed && parsed.upload && parsed.upload.phase !== "error") {
          applyUploadState(parsed);
        }
      };
      es.addEventListener("state", handleUpload);
      es.addEventListener("done", handleUpload);
      es.onerror = () => {};
      state.es = es;
    } catch {}
  }

  /* ---------- File Selection & Thumbnail Preview ---------- */
  function capturePreview(file) {
    const img = $("videoThumb");
    const fallback = $("thumbFallback");
    img.classList.add("hidden");
    fallback.classList.remove("hidden");

    const objUrl = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      URL.revokeObjectURL(objUrl);
      video.src = "";
    };

    video.onloadedmetadata = () => {
      const dur = Math.round(video.duration || 0);
      state.fileDuration = dur;
      $("thumbDur").textContent = `${dur}s`;

      const info = { width: video.videoWidth, height: video.videoHeight, fps: 30 };
      const chips = [formatMiB(file.size)];
      if (info.width && info.height) {
        const longSide = Math.max(info.width, info.height);
        chips.push(longSide >= 3800 ? "4K" : longSide >= 1900 ? "1080p" : longSide >= 1200 ? "720p" : `${info.width}×${info.height}`);
      }
      chips.push(`${dur}s`);
      $("dzMetaChips").innerHTML = chips.map(c => `<span class="fchip">${esc(c)}</span>`).join("");

      if (dur > state.maxDurationSec) {
        toast(`Video exceeds the ${state.maxDurationSec}s limit.`);
        $("btnProcess").disabled = true;
        cleanup();
        return;
      }

      if (video.videoWidth > 0 && video.videoHeight > 0) {
        try {
          video.currentTime = Math.min(0.15, Math.max(0, (video.duration || 0) * 0.05));
        } catch {
          cleanup();
        }
      } else {
        cleanup();
      }
    };

    video.onseeked = () => {
      try {
        const canvas = document.createElement("canvas");
        const scale = Math.min(1, 220 / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          img.src = canvas.toDataURL("image/jpeg", 0.72);
          img.classList.remove("hidden");
          fallback.classList.add("hidden");
        }
      } catch {}
      cleanup();
    };

    video.onerror = cleanup;
    video.src = objUrl;
  }

  function triggerPicker() {
    $("fileInput").click();
  }

  $("dropzone").addEventListener("click", triggerPicker);
  $("dropzone").addEventListener("keydown", e => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      triggerPicker();
    }
  });

  $("fileInput").addEventListener("change", e => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > state.maxMB * 1024 * 1024) {
      toast(`File exceeds the ${state.maxMB} MB limit.`);
      e.target.value = "";
      return;
    }

    state.file = file;
    state.fileDuration = 0;
    $("dropzone").classList.add("selected");
    $("dropEmpty").classList.add("hidden");
    $("dropSelected").classList.remove("hidden");
    $("dzTitle").textContent = file.name;
    $("thumbDur").textContent = "…";
    $("dzMetaChips").innerHTML = `<span class="fchip">${esc(formatMiB(file.size))}</span><span class="fchip">Ready</span>`;
    $("btnProcess").disabled = false;

    capturePreview(file);
  });

  /* ---------- Start Upload & Optimization ---------- */
  $("btnProcess").addEventListener("click", () => {
    if (!state.file) return;
    if (state.quotaRemaining <= 0) {
      toast(`Daily limit reached (0/${state.quotaLimit}). Resets at 00:00 WIB.`);
      return;
    }

    stopWatchers();
    state.runId += 1;
    state.activeJobId = "";
    state.renderDone = false;
    state.publishing = false;
    state.preLogs = [];
    state.uploadMaxPct = 0;
    $("btnProcess").disabled = true;
    $("btnPublishSubmit").disabled = false;
    $("doneLogDetails").open = false;

    show("view-process");
    $("procTitle").textContent = "Uploading Source";
    $("procBadge").innerHTML = `<span class="live-dot"></span>Upload`;
    $("procSub").textContent = `${state.file.name} · ${formatMiB(state.file.size)}`;
    $("procPhase").textContent = "Uploading";
    $("procEta").textContent = "Sending to server...";
    $("procStepPill").textContent = "Stage 1 / 4";
    $("procLogs").innerHTML = "";
    ["st-enhance", "st-grading", "st-captions", "st-bypass"].forEach(id => setStepState(id, ""));
    setProcProgress(0);

    pushPreLog(`Selected: ${state.file.name} (${formatMiB(state.file.size)})`);
    pushPreLog("Uploading video to server...");

    const currentRun = state.runId;
    const formData = new FormData();
    formData.append("video", state.file);

    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/jobs");

    let lastMilestone = 0;
    xhr.upload.addEventListener("progress", ev => {
      if (state.runId !== currentRun || !ev.lengthComputable) return;
      const pct = Math.round((ev.loaded / ev.total) * 100);
      setProcProgress(Math.round((pct / 100) * 14));
      $("procEta").textContent = pct < 100 ? `Uploading ${pct}%` : "Validating video...";
      if (pct >= lastMilestone + 25 && pct < 100) {
        lastMilestone = Math.floor(pct / 25) * 25;
        pushPreLog(`Upload progress (${lastMilestone}%)`);
      }
    });

    xhr.upload.addEventListener("load", () => {
      if (state.runId !== currentRun) return;
      setProcProgress(14);
      pushPreLog("Upload complete (100%)");
    });

    xhr.addEventListener("load", () => {
      if (state.runId !== currentRun) return;
      const data = safeJsonParse(xhr.responseText, {});
      if (data.quota) paintQuota(data.quota);
      else syncQuota();

      if (xhr.status >= 200 && xhr.status < 300 && data.jobId && data.job) {
        state.activeJobId = data.jobId;
        applyJob(data.job);
        watchJob(data.jobId);
      } else {
        toast(data.error || "Upload failed. Please try again.");
        $("btnProcess").disabled = false;
        show("view-home");
      }
    });

    xhr.addEventListener("error", () => {
      if (state.runId !== currentRun) return;
      syncQuota().then(() => {
        toast(state.quotaRemaining <= 0
          ? `Daily limit reached (0/${state.quotaLimit}). Resets at 00:00 WIB.`
          : "Network error during upload.");
      });
      $("btnProcess").disabled = false;
      show("view-home");
    });

    xhr.send(formData);
  });

  /* ---------- Reset & Download ---------- */
  function resetStudio() {
    stopWatchers();
    state.runId += 1;
    state.publishRunId += 1;
    state.activeJobId = "";
    state.renderDone = false;
    state.publishing = false;
    state.file = null;
    state.job = null;
    state.preLogs = [];
    state.uploadMaxPct = 0;
    state.postMode = "now";
    $("fileInput").value = "";
    $("dropzone").classList.remove("selected");
    $("dropEmpty").classList.remove("hidden");
    $("dropSelected").classList.add("hidden");
    $("videoThumb").classList.add("hidden");
    $("videoThumb").removeAttribute("src");
    $("thumbFallback").classList.remove("hidden");
    $("btnProcess").disabled = true;
    $("btnPublishSubmit").disabled = false;
    show("view-home");
  }

  $("btnSave").addEventListener("click", () => {
    if (!state.job?.id) return;
    location.href = `/api/jobs/${encodeURIComponent(state.job.id)}/download`;
  });

  $("btnReset").addEventListener("click", resetStudio);
  $("btnBackHome").addEventListener("click", resetStudio);
  $("btnBackDone").addEventListener("click", () => show("view-done"));

  /* ---------- Caption Presets (ALL 9 scrollable) ---------- */
  function updateCaptionCount() {
    $("capCount").textContent = `${$("captionInput").value.length}/2200`;
  }

  function renderPresetChips(activeId) {
    state.activePreset = activeId || "auto";
    const host = $("presetChips");
    host.innerHTML = "";
    state.presets.forEach(p => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `chip ${p.id === state.activePreset ? "active" : ""}`;
      btn.textContent = p.label;
      btn.addEventListener("click", async () => {
        try {
          const r = await fetch("/api/caption/preset", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              filename: state.job?.filename || "",
              category: p.id,
              info: state.job?.outputInfo || {}
            })
          });
          if (!r.ok) return;
          const data = await r.json();
          $("captionInput").value = data.text || "";
          updateCaptionCount();
          renderPresetChips(p.id);
        } catch {
          toast("Could not load preset.");
        }
      });
      host.appendChild(btn);
    });
  }

  $("captionInput").addEventListener("input", updateCaptionCount);

  $("btnCopyCap").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("captionInput").value);
      toast("Caption copied.");
    } catch {
      toast("Select text to copy manually.");
    }
  });

  /* ---------- Post Composer & Publish ---------- */
  function renderAvatarHtml(acct) {
    const src = safeUrl(acct?.avatar);
    if (src) return `<img src="${esc(src)}" alt="">`;
    const initial = (acct?.username || "T").slice(0, 1).toUpperCase();
    return esc(initial);
  }

  function renderPostAccount() {
    const box = $("postAcctBox");
    if (!state.accts.length) {
      box.innerHTML = `
        <div class="acct-row">
          <div class="acct-left">
            <div class="avatar">!</div>
            <div>
              <div class="acct-name">No TikTok Account</div>
              <div class="acct-sub">Add your Zernio API key in Settings</div>
            </div>
          </div>
          <button class="mini-btn" id="btnQuickSetup" type="button">Setup</button>
        </div>`;
      $("btnQuickSetup").addEventListener("click", () => {
        drawSettings();
        show("view-settings");
      });
      return;
    }

    const sel = state.accts.find(a => a.id === state.aid) || state.accts[0];
    state.aid = sel.id;

    let html = `
      <div class="acct-row">
        <div class="acct-left">
          <div class="avatar">${renderAvatarHtml(sel)}</div>
          <div>
            <div class="acct-name">@${esc(sel.username)}</div>
            <div class="acct-sub">Connected via Zernio</div>
          </div>
        </div>
        <span class="badge badge-ok">Ready</span>
      </div>`;

    if (state.accts.length > 1) {
      html += `<select id="acctSelect" aria-label="Choose TikTok account">${state.accts
        .map(a => `<option value="${esc(a.id)}" ${a.id === sel.id ? "selected" : ""}>@${esc(a.username)}</option>`)
        .join("")}</select>`;
    }

    box.innerHTML = html;
    const selectEl = $("acctSelect");
    if (selectEl) {
      selectEl.addEventListener("change", () => {
        state.aid = selectEl.value;
        renderPostAccount();
      });
    }
  }

  function updateSchedulePreview() {
    const val = $("schedDateTime").value;
    if (!val) {
      $("schedPreview").textContent = "Select a future date and time in your local timezone.";
      return;
    }
    const iso = toIsoWithOffset(val);
    $("schedPreview").textContent = iso
      ? `Publishes on ${formatLocalDateTime(iso)}`
      : "Select a valid date and time.";
  }

  function setPostMode(mode) {
    state.postMode = mode === "schedule" ? "schedule" : "now";
    const isSched = state.postMode === "schedule";
    $("modeNow").classList.toggle("active", !isSched);
    $("modeNow").setAttribute("aria-selected", String(!isSched));
    $("modeSched").classList.toggle("active", isSched);
    $("modeSched").setAttribute("aria-selected", String(isSched));
    $("schedDrawer").classList.toggle("hidden", !isSched);
    $("btnPublishSubmit").textContent = isSched ? "Schedule Post" : "Post Now";
    if (isSched) updateSchedulePreview();
  }

  $("modeNow").addEventListener("click", () => setPostMode("now"));
  $("modeSched").addEventListener("click", () => setPostMode("schedule"));
  $("schedDateTime").addEventListener("input", updateSchedulePreview);

  $("btnGoPost").addEventListener("click", () => {
    if (!state.job) return;
    renderPostAccount();
    $("captionInput").value = state.job.caption?.text || "#novedia #fyp";
    updateCaptionCount();
    renderPresetChips(state.job.caption?.category || "auto");
    $("postQual").textContent = `${formatRes(state.job.outputInfo)} · Novedia Engine`;

    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Jakarta";
    $("tzLabel").textContent = tz;
    const defaultDate = new Date(Date.now() + 60 * 60 * 1000);
    $("schedDateTime").value = toLocalDateTimeInput(defaultDate);
    $("schedDateTime").min = toLocalDateTimeInput(new Date(Date.now() + 5 * 60 * 1000));
    setPostMode("now");
    if (!state.publishing) $("btnPublishSubmit").disabled = false;
    show("view-post");
  });

  const btnLeaveUpload = $("btnLeaveUpload");
  if (btnLeaveUpload) {
    btnLeaveUpload.addEventListener("click", () => {
      resetStudio();
      toast("Publishing continues in the background.");
    });
  }

  $("btnPublishSubmit").addEventListener("click", async () => {
    if (state.publishing) return;
    if (!state.zk || !state.aid) {
      toast("Connect your Zernio API key in Settings.");
      drawSettings();
      return show("view-settings");
    }
    if (!state.job?.id) {
      toast("Video session expired.");
      return show("view-home");
    }

    const mode = state.postMode;
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Jakarta";
    let scheduledForIso;

    if (mode === "schedule") {
      const raw = $("schedDateTime").value;
      if (!raw) return toast("Select a schedule date and time.");
      scheduledForIso = toIsoWithOffset(raw);
      const parsed = Date.parse(scheduledForIso);
      if (!Number.isFinite(parsed) || parsed < Date.now() + 60_000) {
        return toast("Choose a time at least 1 minute ahead.");
      }
    }

    const jobSnapshot = state.job;
    const sel = state.accts.find(a => a.id === state.aid) || state.accts[0];
    state.publishing = true;
    state.publishRunId += 1;
    const runToken = state.publishRunId;
    $("btnPublishSubmit").disabled = true;

    $("upTitle").textContent = mode === "schedule" ? "Scheduling Post" : "Uploading to TikTok";
    $("upSub").textContent = "Safe to close this page — publishing continues in the background.";
    $("upAcct").textContent = `@${sel.username}`;
    $("upPct").textContent = "5%";
    $("upBar").style.width = "5%";
    $("upEta").textContent = "Connecting...";
    $("upSpeed").textContent = "0.0 MB/s";
    $("upBytes").textContent = `0.0 MB / ${formatMiB(jobSnapshot.outputInfo?.sizeBytes)}`;
    setStepState("up-connect", "active");
    setStepState("up-transfer", "");
    setStepState("up-verify", "");
    show("view-uploading");
    watchUploadProgress(jobSnapshot.id, runToken);

    try {
      const payload = {
        jobId: jobSnapshot.id,
        accountId: sel.id,
        profileId: sel.profileId || undefined,
        caption: $("captionInput").value,
        mode
      };
      if (mode === "schedule") {
        payload.scheduledFor = scheduledForIso;
        payload.timezone = tz;
      }

      const r = await fetch("/api/zernio/publish", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Zernio-Key": state.zk
        },
        body: JSON.stringify(payload)
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || "Publish failed.");

      const stillOnUploadScreen = state.publishRunId === runToken && state.sub === "view-uploading";
      if (state.publishRunId === runToken) {
        state.publishing = false;
        $("btnPublishSubmit").disabled = false;
        stopWatchers();
      }

      if (!stillOnUploadScreen) {
        toast(mode === "schedule" ? "Post scheduled on TikTok." : "Published to TikTok.");
        return;
      }

      $("okTitle").textContent = mode === "schedule" ? "Post Scheduled" : "Published to TikTok";
      $("okDesc").textContent = mode === "schedule"
        ? "Queued for automatic publishing via Zernio."
        : "Delivered through Novedia Engine.";
      $("okAcct").textContent = `@${sel.username}`;
      $("okStatus").textContent = mode === "schedule" ? "Scheduled" : "Published";
      $("okQual").textContent = `${formatRes(jobSnapshot.outputInfo)} · Novedia Engine`;
      $("okTime").textContent = mode === "schedule"
        ? formatLocalDateTime(scheduledForIso)
        : formatLocalDateTime(new Date().toISOString());
      $("okId").textContent = data.postId || "-";

      const viewLink = $("btnViewTT");
      const safePostUrl = safeUrl(data.postUrl);
      if (safePostUrl) {
        viewLink.href = safePostUrl;
        viewLink.classList.remove("hidden");
      } else {
        viewLink.classList.add("hidden");
      }

      show("view-success");
    } catch (err) {
      if (state.publishRunId === runToken) {
        state.publishing = false;
        $("btnPublishSubmit").disabled = false;
        stopWatchers();
        toast(err.message || "Upload to TikTok failed.");
        if (state.sub === "view-uploading") show("view-post");
      } else {
        toast(err.message || "Background TikTok publish failed.");
      }
    }
  });

  /* ---------- Schedule View (ALL posts, device-local time) ---------- */
  function statusBadgeClass(status) {
    const s = String(status || "").toLowerCase();
    if (s.includes("fail") || s.includes("err")) return "badge-err";
    if (s.includes("pend") || s.includes("queue")) return "badge-warn";
    return "badge-ok";
  }

  async function loadSchedule() {
    const now = new Date();
    const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Local time";

    $("schedMonth").textContent = `Zernio Queue · ${now.toLocaleString(undefined, { month: "long", year: "numeric" })}`;
    $("schedTzHint").textContent = tz;
    $("weekStrip").innerHTML = [-2, -1, 0, 1, 2, 3, 4].map(offset => {
      const d = new Date(now);
      d.setDate(now.getDate() + offset);
      return `<div class="day-cell ${offset === 0 ? "today" : ""}"><span class="day-name">${dayNames[d.getDay()]}</span><span class="day-num">${d.getDate()}</span></div>`;
    }).join("");

    const list = $("schedList");
    if (!state.zk) {
      $("schedCount").textContent = "0 Queued";
      list.innerHTML = `<div class="panel"><div class="muted small">Connect your Zernio API key in Settings to view scheduled TikTok posts.</div></div>`;
      return;
    }

    list.innerHTML = `<div class="panel"><div class="muted small">Loading scheduled posts...</div></div>`;
    try {
      const r = await fetch("/api/zernio/scheduled", {
        headers: { "X-Zernio-Key": state.zk }
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || "Unable to load schedule.");

      const posts = Array.isArray(data.posts) ? data.posts : [];
      $("schedCount").textContent = `${posts.length} Queued`;

      if (!posts.length) {
        list.innerHTML = `<div class="panel"><div class="muted small">No scheduled uploads right now.</div></div>`;
        return;
      }

      list.innerHTML = posts.map(p => {
        const title = (p.content || "Scheduled Video").trim().slice(0, 88);
        const st = String(p.status || "scheduled");
        const label = st.charAt(0).toUpperCase() + st.slice(1);
        return `
          <div class="sched-card">
            <div class="sched-top">
              <div class="sched-title">${esc(title)}</div>
              <span class="badge ${statusBadgeClass(st)}">${esc(label)}</span>
            </div>
            <div class="sched-time">${esc(formatLocalDateTime(p.scheduledFor))}</div>
          </div>`;
      }).join("");
    } catch (err) {
      list.innerHTML = `<div class="panel"><div class="muted small">${esc(err.message)}</div></div>`;
    }
  }

  $("btnRefreshSched").addEventListener("click", loadSchedule);
  $("btnAddNew").addEventListener("click", () => show(state.sub));

  /* ---------- Settings ---------- */
  function drawSettings() {
    $("zernioKeyInput").value = state.zk;
    const connected = Boolean(state.zk && state.accts.length);
    $("zernioStatusPill").className = `badge ${connected ? "badge-ok" : ""}`;
    $("zernioStatusPill").textContent = connected ? "Connected" : "Offline";
    $("btnClearKey").classList.toggle("hidden", !state.zk);

    const list = $("settingsAcctList");
    if (!state.accts.length) {
      list.textContent = "No TikTok account synced.";
    } else {
      list.innerHTML = state.accts.map(a => `
        <div class="acct-row">
          <div class="acct-left">
            <div class="avatar">${renderAvatarHtml(a)}</div>
            <div>
              <div class="acct-name">@${esc(a.username)}</div>
              <div class="acct-sub">${esc(a.displayName || "TikTok Account")}</div>
            </div>
          </div>
          <span class="badge badge-ok">Active</span>
        </div>`).join("");
    }
  }

  $("btnEye").addEventListener("click", () => {
    const input = $("zernioKeyInput");
    input.type = input.type === "password" ? "text" : "password";
  });

  $("btnClearKey").addEventListener("click", () => {
    localStorage.removeItem(KEY_ZERNIO);
    localStorage.removeItem(KEY_ACCTS);
    state.zk = "";
    state.accts = [];
    state.aid = "";
    drawSettings();
    toast("Zernio API key cleared.");
  });

  $("btnTestKey").addEventListener("click", async () => {
    const key = $("zernioKeyInput").value.trim();
    if (!key) {
      localStorage.removeItem(KEY_ZERNIO);
      localStorage.removeItem(KEY_ACCTS);
      state.zk = "";
      state.accts = [];
      state.aid = "";
      drawSettings();
      return toast("Zernio API key cleared.");
    }

    const btn = $("btnTestKey");
    btn.disabled = true;
    btn.textContent = "Testing...";
    try {
      const r = await fetch("/api/zernio/test", {
        method: "POST",
        headers: { "X-Zernio-Key": key }
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || "Invalid API key.");

      state.zk = key;
      state.accts = Array.isArray(data.accounts) ? data.accounts : [];
      state.aid = state.accts[0]?.id || "";
      localStorage.setItem(KEY_ZERNIO, key);
      localStorage.setItem(KEY_ACCTS, JSON.stringify(state.accts));
      drawSettings();
      toast(`Connected (${state.accts.length} TikTok account${state.accts.length === 1 ? "" : "s"}).`);
    } catch (err) {
      toast(err.message || "Connection failed.");
    } finally {
      btn.disabled = false;
      btn.textContent = "Save & Test";
    }
  });

  /* ---------- Dock Navigation ---------- */
  document.querySelectorAll(".dock-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      if (tab === "home") show(state.sub);
      else if (tab === "schedule") {
        show("view-schedule");
        loadSchedule();
      } else {
        drawSettings();
        syncQuota();
        show("view-settings");
      }
    });
  });

  /* ---------- Service Worker with Update Prompt ---------- */
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").then(reg => {
      reg.addEventListener("updatefound", () => {
        const worker = reg.installing;
        if (!worker) return;
        worker.addEventListener("statechange", () => {
          if (worker.state === "installed" && navigator.serviceWorker.controller) {
            toast("Update available — tap to reload", () => location.reload());
          }
        });
      });
    }).catch(() => {});
  }

  /* ---------- Bootstrap ---------- */
  drawSettings();
  syncHealth();
  syncQuota();
  registerVisit();
})();
