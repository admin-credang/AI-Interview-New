// v110: FULL INTERVIEW VIDEO RECORDING for Live Interview Guard
// (same feature as the AI interview recording).
//
// Records the shared meeting picture (the tab / window the interviewer shares
// with the guard) + the interviewer's microphone + the meeting audio as ONE
// video, from Start to End. The interviewer can Pause / Resume.
//
// Where the video goes:
//  * opened from the AI Interview dashboard (logged in): every 10 s a part is
//    uploaded to private storage on the server -> "Download video (MP4)"
//    after the interview, safe even if this tab crashes later;
//  * opened on its own (no login): kept in this tab and downloaded as a
//    .webm file at the end (nothing leaves the computer).
(function (root) {
  "use strict";

  const CHUNK_MS = 10000;
  const LOCAL_LIMIT = 900 * 1024 * 1024; // keep at most ~900 MB in this tab

  // ---------------------------------------------------------------- server access
  function server() {
    // 1) inside the dashboard: the app's logged-in API client
    const d = root.__lgApi;
    if (d && typeof d.post === "function") return d;
    // 2) linked page (?pi=... with the access token): plain fetch
    const a = root.__lgAuth;
    if (a && a.api && a.token) {
      const h = (extra) => ({ Authorization: "Bearer " + a.token, ...(extra || {}) });
      const ok = async (r) => {
        if (!r.ok) {
          let msg = "HTTP " + r.status;
          try { msg = (await r.json()).detail || msg; } catch (e) { /* not JSON */ }
          const err = new Error(msg); err.status = r.status; throw err;
        }
        return r;
      };
      return {
        post: async (url, body, opts = {}) => {
          const raw = body instanceof Blob;
          const r = await ok(await fetch(a.api + url, {
            method: "POST",
            headers: h(raw ? { "Content-Type": "application/octet-stream" } : { "Content-Type": "application/json" }),
            body: raw ? body : JSON.stringify(body || {}),
          }));
          return r.json();
        },
        getBlob: async (url) => {
          const r = await ok(await fetch(a.api + url, { headers: h() }));
          return { data: await r.blob(), type: r.headers.get("content-type") || "" };
        },
        get: async (url) => (await ok(await fetch(a.api + url, { headers: h() }))).json(),
      };
    }
    return null;
  }

  function pickMime(withAudio) {
    if (typeof MediaRecorder === "undefined") return "";
    const list = withAudio
      ? ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/webm", "video/mp4"]
      : ["video/webm;codecs=vp8", "video/webm", "video/mp4"];
    return list.find((m) => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) || "";
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fmt = (s) => {
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60, p = (n) => String(n).padStart(2, "0");
    return h ? `${p(h)}:${p(m)}:${p(x)}` : `${p(m)}:${p(x)}`;
  };

  // ---------------------------------------------------------------- recorder
  const R = {
    state: "off", // off | starting | recording | paused | finishing | done | error
    error: "",
    seconds: 0,
    serverId: null,
    mode: "", // "server" | "local"
    uploaded: 0,
    failedParts: 0,
    pauses: 0,
    timeline: [],
    localParts: [],
    localBytes: 0,
    mime: "",
    audio: false,
    candidate: "",
    _rec: null, _tracks: [], _ctx: null, _seq: 0, _queue: [], _pumping: false, _tick: null, _onChange: null, _t0: 0,
  };

  function changed() { try { R._onChange && R._onChange(R); } catch (e) { /* ignore */ } }
  function mark(action) {
    R.timeline.push({ action, at: new Date().toISOString(), s: R.seconds });
    const api = R.mode === "server" && server();
    // the server writes "started" / "finished" itself; it is told about pauses only
    if (api && R.serverId && (action === "paused" || action === "resumed")) {
      Promise.resolve(api.post(`/live-guard/recordings/${R.serverId}/mark`, { action })).catch(() => {});
    }
  }

  async function pump() {
    if (R._pumping) return;
    R._pumping = true;
    try {
      const api = server();
      while (R._queue.length && api) {
        const item = R._queue[0];
        let ok = false;
        for (let attempt = 0; attempt < 3 && !ok; attempt++) {
          try {
            await api.post(`/live-guard/recordings/${R.serverId}/chunk?seq=${item.seq}`, item.blob, { timeout: 60000 });
            ok = true;
          } catch (e) {
            if (e && (e.status === 413 || e.status === 422 || e?.response?.status === 413)) { ok = true; R.failedParts++; }
            else await sleep(1500 * (attempt + 1));
          }
        }
        if (!ok) break; // network down: keep it, retry later
        R._queue.shift();
        R.uploaded++;
        changed();
      }
    } finally {
      R._pumping = false;
    }
  }

  /**
   * start({ video: MediaStreamTrack, audio: [MediaStreamTrack], candidate, interviewId, onChange })
   */
  R.start = async function (o) {
    if (R._rec || R.state === "starting") return R;
    R._onChange = o.onChange || null;
    R.error = ""; R.seconds = 0; R.serverId = null; R.uploaded = 0; R.failedParts = 0; R.pauses = 0;
    R.timeline = []; R.localParts = []; R.localBytes = 0; R._seq = 0; R._queue = [];
    R.candidate = o.candidate || "";
    if (typeof MediaRecorder === "undefined" || !o.video || o.video.readyState !== "live") {
      R.state = "error"; R.error = !o.video ? "No shared meeting picture to record." : "This browser cannot record video.";
      changed(); return R;
    }
    R.state = "starting"; changed();
    try {
      const video = o.video.clone();
      const tracks = [video];
      // mix every live audio source (interviewer mic + meeting audio) into ONE track
      const live = (o.audio || []).filter((t) => t && t.readyState === "live");
      let withAudio = false;
      if (live.length) {
        try {
          const ctx = new AudioContext(); ctx.resume && ctx.resume();
          const dest = ctx.createMediaStreamDestination();
          live.forEach((t) => ctx.createMediaStreamSource(new MediaStream([t])).connect(dest));
          const a = dest.stream.getAudioTracks()[0];
          if (a) { tracks.push(a); withAudio = true; R._ctx = ctx; }
        } catch (e) { /* video only */ }
      }
      R._tracks = tracks;
      R.audio = withAudio;
      const mime = pickMime(withAudio);
      R.mime = mime || "video/webm";

      // server first (dashboard / linked page), else this tab only
      const api = server();
      if (api) {
        try {
          const rec = await api.post("/live-guard/recordings", {
            candidate: R.candidate, interview_id: o.interviewId || null, audio: withAudio, mime: R.mime,
          });
          R.serverId = rec && rec.id; R.mode = R.serverId ? "server" : "local";
        } catch (e) { R.mode = "local"; R.error = "Server not reachable - the video is kept in this tab."; }
      } else {
        R.mode = "local";
      }

      const rec = new MediaRecorder(new MediaStream(tracks), {
        ...(mime ? { mimeType: mime } : {}), videoBitsPerSecond: 900000, audioBitsPerSecond: 64000,
      });
      rec.ondataavailable = (e) => {
        if (!e.data || !e.data.size) return;
        if (R.mode === "server") {
          R._queue.push({ seq: R._seq, blob: e.data });
          R._seq++;
          pump();
        } else if (R.localBytes + e.data.size <= LOCAL_LIMIT) {
          R.localParts.push(e.data); R.localBytes += e.data.size; R._seq++;
        } else {
          R.failedParts++;
        }
        changed();
      };
      video.addEventListener("ended", () => { if (R.state === "recording") { R.error = "The shared meeting picture stopped - the video stops here."; changed(); } });
      R._rec = rec;
      rec.start(CHUNK_MS);
      R._t0 = Date.now();
      R.state = "recording";
      mark("started");
      clearInterval(R._tick);
      R._tick = setInterval(() => { if (R.state === "recording") { R.seconds++; changed(); } }, 1000);
      // network back: send what is waiting
      R._retry = setInterval(() => { if (R._queue.length) pump(); }, CHUNK_MS);
    } catch (e) {
      R._tracks.forEach((t) => { try { t.stop(); } catch (x) { /* ignore */ } });
      R._tracks = [];
      R.state = "error"; R.error = "Recording could not start: " + (e.message || e);
    }
    changed();
    return R;
  };

  R.pause = function () {
    if (!R._rec || R._rec.state !== "recording") return;
    try { R._rec.requestData && R._rec.requestData(); R._rec.pause(); R.state = "paused"; R.pauses++; mark("paused"); } catch (e) { /* ignore */ }
    changed();
  };
  R.resume = function () {
    if (!R._rec || R._rec.state !== "paused") return;
    try { R._rec.resume(); R.state = "recording"; mark("resumed"); } catch (e) { /* ignore */ }
    changed();
  };

  /** stop -> { mode, serverId, blob (local), status, missing } */
  R.stop = async function () {
    const rec = R._rec;
    if (!rec) return { mode: R.mode, state: R.state };
    R._rec = null;
    R.state = "finishing"; changed();
    clearInterval(R._tick); clearInterval(R._retry);
    await new Promise((resolve) => {
      rec.addEventListener("stop", () => resolve(), { once: true });
      try { rec.stop(); } catch (e) { resolve(); }
      setTimeout(resolve, 4000);
    });
    R._tracks.forEach((t) => { try { t.stop(); } catch (e) { /* ignore */ } });
    R._tracks = [];
    try { R._ctx && R._ctx.close(); } catch (e) { /* ignore */ }
    R._ctx = null;
    mark("finished");
    const out = { mode: R.mode, serverId: R.serverId };
    if (R.mode === "server") {
      const until = Date.now() + 30000;
      while (R._queue.length && Date.now() < until) { await pump(); if (R._queue.length) await sleep(1000); }
      out.waiting = R._queue.length;
      try {
        const api = server();
        const info = await api.post(`/live-guard/recordings/${R.serverId}/finish`, { last_seq: R._seq - 1 });
        out.status = info.status; out.missing = (info.missing_chunks || []).length;
        out.approxSeconds = info.approx_seconds; out.bytes = info.bytes;
      } catch (e) { out.status = "interrupted"; }
    } else {
      out.blob = R.localParts.length ? new Blob(R.localParts, { type: (R.mime || "video/webm").split(";")[0] }) : null;
      out.status = out.blob ? "complete" : "none";
      out.bytes = out.blob ? out.blob.size : 0;
    }
    R.result = out;
    R.state = "done"; changed();
    return out;
  };

  /** the PDF line about the video */
  R.summary = function () {
    const r = R.result || {};
    return {
      enabled: R.state !== "off",
      state: R.state,
      error: R.error,
      mode: R.mode,
      status: r.status || (R.state === "error" ? "failed" : R.state),
      seconds: R.seconds,
      clock: fmt(R.seconds),
      mb: Math.round(((r.bytes || R.localBytes || 0) / 1024 / 1024) * 10) / 10,
      audio: R.audio,
      pauses: R.pauses,
      missing: r.missing || 0,
      timeline: R.timeline.slice(),
    };
  };

  /** "Download video" button: MP4 from the server when it can, else WebM */
  R.download = async function (baseName) {
    const r = R.result || {};
    const name = (baseName || "Live_Interview_Video").replace(/[^A-Za-z0-9_-]+/g, "_");
    let blob = null, ext = "webm";
    if (r.mode === "server" && r.serverId) {
      const api = server();
      if (!api || !api.getBlob) throw new Error("Log in to the dashboard to download the video.");
      let mp4 = true;
      try { const info = api.get ? await api.get(`/live-guard/recordings/${r.serverId}`) : null; mp4 = !info || info.mp4_available !== false; } catch (e) { /* try MP4 */ }
      const file = await api.getBlob(`/live-guard/recordings/${r.serverId}/download?format=${mp4 ? "mp4" : "webm"}`);
      const type = file.type || (mp4 ? "video/mp4" : "video/webm");
      blob = file.data instanceof Blob ? file.data : new Blob([file.data], { type });
      ext = type.includes("mp4") ? "mp4" : "webm";
    } else if (r.blob) {
      blob = r.blob;
    }
    if (!blob || !blob.size) throw new Error("No video was recorded.");
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = `${name}.${ext}`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
    return `${name}.${ext}`;
  };

  R.fmt = fmt;
  root.LGRecorder = R;
})(typeof window !== "undefined" ? window : globalThis);
