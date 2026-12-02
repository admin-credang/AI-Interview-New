/*
 * Records the candidate's whole spoken answer as audio so the server can
 * transcribe it word for word. The browser's live speech recognition is
 * only used for the on-screen preview; the saved answer comes from here.
 */
import api from "../api";
import { voiceStats } from "./voiceAnalyzer";

const MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/mp4",
];

export function canRecordAudio() {
  return (
    typeof window !== "undefined" &&
    typeof window.MediaRecorder !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia
  );
}

function pickMimeType() {
  for (const type of MIME_CANDIDATES) {
    try {
      if (window.MediaRecorder.isTypeSupported(type)) {
        return type;
      }
    } catch {
      /* ignore */
    }
  }
  return "";
}

export function createAnswerRecorder() {
  let stream = null;
  let recorder = null;
  let chunks = [];
  let mimeType = "";
  let starting = null;
  let audioContext = null;
  let analyser = null;
  let activityTimer = null;

  const releaseStream = () => {
    voiceStats.detach();
    if (activityTimer) {
      clearInterval(activityTimer);
      activityTimer = null;
    }
    if (audioContext && audioContext.state !== "closed") {
      void audioContext.close();
    }
    audioContext = null;
    analyser = null;

    if (stream) {
      stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          /* ignore */
        }
      });
      stream = null;
    }
  };

  const isActive = () => !!recorder && recorder.state !== "inactive";

  const startVoiceActivityDetection = (onVoiceActivity) => {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext || typeof onVoiceActivity !== "function") {
      return false;
    }

    try {
      audioContext = new AudioContext();
      analyser = audioContext.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0;
      audioContext.createMediaStreamSource(stream).connect(analyser);
      if (audioContext.state === "suspended") {
        void audioContext.resume().catch((error) => {
          console.warn("Voice activity audio context could not resume:", error);
        });
      }

      const samples = new Uint8Array(analyser.fftSize);
      let activeFrames = 0;
      let lastActivityAt = 0;

      activityTimer = setInterval(() => {
        if (!analyser || audioContext?.state !== "running") {
          return;
        }

        analyser.getByteTimeDomainData(samples);
        let energy = 0;
        for (const sample of samples) {
          const amplitude = (sample - 128) / 128;
          energy += amplitude * amplitude;
        }

        const rms = Math.sqrt(energy / samples.length);
        activeFrames = rms >= 0.018 ? activeFrames + 1 : 0;

        const now = Date.now();
        if (activeFrames >= 2 && now - lastActivityAt >= 250) {
          lastActivityAt = now;
          onVoiceActivity();
        }
      }, 100);

      return true;
    } catch (error) {
      console.warn("Voice activity detection could not start:", error);
      if (audioContext && audioContext.state !== "closed") {
        void audioContext.close();
      }
      audioContext = null;
      analyser = null;
      return false;
    }
  };

  const start = async ({
    onVoiceActivity,
    onRecordingInterruption,
  } = {}) => {
    if (isActive()) {
      return true;
    }
    if (starting) {
      return starting;
    }

    starting = (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });

        mimeType = pickMimeType();
        chunks = [];

        recorder = new window.MediaRecorder(
          stream,
          mimeType
            ? { mimeType, audioBitsPerSecond: 32000 }
            : { audioBitsPerSecond: 32000 }
        );

        recorder.ondataavailable = (event) => {
          if (event.data && event.data.size > 0) {
            chunks.push(event.data);
          }
        };
        recorder.onstop = () => {
          onRecordingInterruption?.();
        };
        recorder.onerror = () => {
          onRecordingInterruption?.();
        };

        startVoiceActivityDetection(onVoiceActivity);

        // Human or AI flag: measure the voice (totals only, no audio kept)
        voiceStats.attach(stream);

        // 1 s slices: nothing is lost if the tab closes mid-answer
        recorder.start(1000);
        return true;
      } catch (error) {
        console.warn("Answer recording could not start:", error);
        releaseStream();
        recorder = null;
        return false;
      } finally {
        starting = null;
      }
    })();

    return starting;
  };

  /** Stops recording and returns the audio Blob (or null). */
  const stop = () =>
    new Promise((resolve) => {
      if (!recorder) {
        releaseStream();
        resolve(null);
        return;
      }

      const current = recorder;

      const finish = () => {
        const type = mimeType || current.mimeType || "audio/webm";
        const blob = chunks.length ? new Blob(chunks, { type }) : null;
        chunks = [];
        recorder = null;
        releaseStream();
        resolve(blob);
      };

      if (current.state === "inactive") {
        finish();
        return;
      }

      current.onstop = finish;

      try {
        // flush the last partial slice so the final words are included
        current.requestData();
      } catch {
        /* ignore */
      }

      try {
        current.stop();
      } catch {
        finish();
      }
    });

  const cancel = () => {
    try {
      if (recorder && recorder.state !== "inactive") {
        recorder.onstop = null;
        recorder.stop();
      }
    } catch {
      /* ignore */
    }
    chunks = [];
    recorder = null;
    releaseStream();
  };

  const hasRecording = () => isActive() || chunks.length > 0;

  /** copy of the recording so far (recording keeps running) */
  const snapshot = () => {
    if (!isActive() || chunks.length < 2) {
      return null;
    }
    const type = mimeType || recorder?.mimeType || "audio/webm";
    return { blob: new Blob([...chunks], { type }), count: chunks.length };
  };

  return { start, stop, cancel, isActive, hasRecording, snapshot };
}

/** Sends one recorded answer to the server; returns the transcript. */
/**
 * Human / AI flag: the FINAL answer recording is also checked on the
 * server for a read-out voice (flat pitch, even rhythm, no um / uh).
 * Fire and forget - never blocks the interview.
 */
export function analyseAnswerVoice(sessionId, blob, question, text) {
  if (!sessionId || !blob || blob.size < 4000 || !question) {
    return;
  }
  const extension = blob.type.includes("ogg")
    ? "ogg"
    : blob.type.includes("mp4")
    ? "mp4"
    : "webm";
  const form = new FormData();
  form.append("audio", blob, `answer.${extension}`);
  form.append("question", String(question));
  form.append("text", String(text || "").slice(0, 19000));
  api
    .post(`/hiring/sessions/${sessionId}/voice-check`, form, {
      headers: { "Content-Type": "multipart/form-data" },
      timeout: 120000,
    })
    .catch(() => {});
}

export async function transcribeAnswer(interviewId, blob) {
  if (!blob || blob.size < 1200) {
    return "";
  }

  const extension = blob.type.includes("ogg")
    ? "ogg"
    : blob.type.includes("mp4")
    ? "mp4"
    : "webm";

  const form = new FormData();
  form.append("audio", blob, `answer.${extension}`);

  const response = await api.post(
    `/interviews/${interviewId}/transcribe`,
    form,
    {
      headers: { "Content-Type": "multipart/form-data" },
      timeout: 120000,
    }
  );

  return String(response?.data?.text || "").trim();
}

const WORD = /[A-Za-z0-9']+/g;

/** True when a transcript is mostly one repeated word (STT loop). */
export function isLoopingTranscript(text) {
  const words = (String(text || "").toLowerCase().match(WORD)) || [];
  if (words.length < 12) {
    return false;
  }
  const counts = new Map();
  for (const word of words) {
    counts.set(word, (counts.get(word) || 0) + 1);
  }
  return Math.max(...counts.values()) / words.length > 0.6;
}

/** Collapses "the the the ... x1000" to 4 repeats, keeps real stutters. */
export function collapseLoops(text, maxRepeats = 4) {
  const tokens = String(text || "").split(/\s+/).filter(Boolean);
  const norm = tokens.map((t) => (t.match(WORD)?.[0] || "").toLowerCase());
  const out = [];
  let i = 0;
  while (i < tokens.length) {
    let collapsed = false;
    for (let size = 1; size <= 4 && !collapsed; size += 1) {
      if (i + size > tokens.length) break;
      const unit = norm.slice(i, i + size);
      if (unit.some((w) => !w)) continue;
      let reps = 1;
      let j = i + size;
      while (
        j + size <= tokens.length &&
        norm.slice(j, j + size).every((w, k) => w === unit[k])
      ) {
        reps += 1;
        j += size;
      }
      if (reps > maxRepeats) {
        out.push(...tokens.slice(i, i + size * maxRepeats));
        i = j;
        collapsed = true;
      }
    }
    if (!collapsed) {
      out.push(tokens[i]);
      i += 1;
    }
  }
  return out.join(" ");
}

const uniqueWordCount = (text) =>
  new Set((String(text || "").toLowerCase().match(WORD)) || []).size;

/**
 * Chooses the transcript that best captures what the candidate said.
 * - server transcript is normally the most accurate (whole recording),
 * - but if it is a looping/garbage result, or has far fewer distinct
 *   words than the browser's live text, the live text is used instead,
 * - nothing is ever invented: an empty result stays empty.
 */
export function pickBestTranscript(liveText, serverText) {
  const live = collapseLoops(String(liveText || "").trim());
  const server = collapseLoops(String(serverText || "").trim());

  if (!server) return live;
  if (!live) return server;

  if (isLoopingTranscript(serverText)) return live;

  if (uniqueWordCount(server) < uniqueWordCount(live) * 0.5) return live;

  return server;
}
