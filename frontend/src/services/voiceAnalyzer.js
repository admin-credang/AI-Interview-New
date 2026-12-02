/*
 * ============================================================
 * VOICE CHECK  (Human or AI flag, interviewer-only)
 * ============================================================
 * While the candidate answers, the microphone stream that is already
 * recorded is also measured here, in the browser. Only totals are sent
 * to the server (with the liveness data), never audio.
 *
 * What it measures (whole interview):
 *   speech_ms        voiced speech time
 *   pitch_std        pitch variation in semitones (very flat = robotic)
 *   loudness_std     loudness variation in dB of voiced speech
 *                    (text-to-speech is unnaturally even)
 *   pauses           short pauses (breathing / thinking) during speech
 *   silence_frames   frames between words
 *   digital_silence  of those, frames that are PERFECT digital silence -
 *                    a real microphone always picks up some room noise;
 *                    audio fed from software (TTS, voice cloning) is 0
 *   hf_ratio         share of voice energy above 7 kHz (x10000) -
 *                    many synthetic voices are generated at 16-24 kHz
 *                    and have nothing up there
 *   pitch_hist       pitch histogram (1 semitone bins from 50 Hz) - two
 *                    separate pitch groups = two different voices
 *   typing_bursts    bursts of keyboard-like clicks while answering
 *                    (4+ sharp clicks within 2.5 s, no voice in them)
 *   mic_label        microphone name
 *   virtual_mic      virtual cable / voice changer (VB-Cable, Voicemod,
 *                    VoiceMeeter, BlackHole ...)
 *   narrowband_mic   Bluetooth / hands-free mic (no high frequencies by
 *                    design, so hf_ratio is ignored)
 */

const VIRTUAL_MIC =
  /cable|vb-audio|voicemeeter|blackhole|soundflower|loopback|virtual|voicemod|clownfish|morphvox|voice ?changer|voice ?ai|elevenlabs|rvc|so-vits|altvoice|supertone|voidol|vstack|stereo mix|what u hear/i;

// noise-removal apps that are fine to use
const ALLOWED_MIC = /krisp|nvidia broadcast|rtx voice/i;

const NARROWBAND_MIC = /hands-?free|headset|bluetooth|airpods|buds|hfp/i;

export function isVirtualMic(label) {
  const text = String(label || "");
  return Boolean(text && VIRTUAL_MIC.test(text) && !ALLOWED_MIC.test(text));
}

const FRAME_MS = 50;
const VOICE_RMS = 0.012; // speech threshold (float samples)
const DIGITAL_ZERO_RMS = 0.00002; // no real microphone is this quiet
const PAUSE_MIN_MS = 250;
const PAUSE_MAX_MS = 2000;
// keyboard clicks: very short, sharp sounds without a voice pitch
const CLICK_MIN_PEAK = 0.04;
const CLICK_CREST = 6; // peak / rms
const TYPING_WINDOW_MS = 2500;
const TYPING_MIN_CLICKS = 4;
const TYPING_GAP_MS = 10000; // one burst per 10 s at most

// pitch histogram: bin 0 = 50 Hz, 1 semitone per bin, 50 Hz .. ~800 Hz
const HIST_BINS = 48;
const HIST_BASE_HZ = 50;

export function detectPitch(buf, sampleRate) {
  // autocorrelation, 70-400 Hz
  const minLag = Math.floor(sampleRate / 400);
  const maxLag = Math.min(Math.floor(sampleRate / 70), buf.length - 1);
  const n = buf.length - maxLag;
  if (n <= 0) return 0;

  let energy = 0;
  for (let i = 0; i < n; i += 1) energy += buf[i] * buf[i];
  if (energy <= 0) return 0;

  const corr = new Float32Array(maxLag + 1);
  let best = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 2) sum += buf[i] * buf[i + lag];
    corr[lag] = sum;
    if (sum > best) best = sum;
  }

  // the FIRST strong peak is the real pitch (later peaks are multiples)
  let bestLag = 0;
  for (let lag = minLag + 1; lag < maxLag; lag += 1) {
    if (
      corr[lag] >= 0.9 * best &&
      corr[lag] >= corr[lag - 1] &&
      corr[lag] >= corr[lag + 1]
    ) {
      bestLag = lag;
      break;
    }
  }
  best = bestLag ? corr[bestLag] : 0;

  // clear periodicity only
  return best / (energy / 2) > 0.45 && bestLag ? sampleRate / bestLag : 0;
}

function createVoiceStats() {
  const s = {
    speechMs: 0,
    pitchN: 0,
    pitchSum: 0,
    pitchSq: 0,
    loudN: 0,
    loudSum: 0,
    loudSq: 0,
    pauses: 0,
    silenceFrames: 0,
    digitalSilence: 0,
    hfSum: 0,
    hfN: 0,
    micLabel: "",
    hist: new Array(HIST_BINS).fill(0),
    typingBursts: 0,
  };
  let clicks = [];
  let lastBurstAt = 0;
  let onTyping = null;

  let ctx = null;
  let analyser = null;
  let timer = null;
  let timeBuf = null;
  let freqBuf = null;
  let silentRun = 0;
  let spoke = false;
  let lastVoicedAt = 0;
  let lastLevel = 0; // dB of the latest frame (lip-sync)

  const frame = () => {
    if (!analyser || ctx?.state !== "running") return;

    analyser.getFloatTimeDomainData(timeBuf);

    let energy = 0;
    for (let i = 0; i < timeBuf.length; i += 1) energy += timeBuf[i] * timeBuf[i];
    const rms = Math.sqrt(energy / timeBuf.length);
    lastLevel = 20 * Math.log10(rms + 1e-4);

    // ---- keyboard-like click? (sharp, short, no voice pitch) ----
    let peak = 0;
    for (let i = 0; i < timeBuf.length; i += 1) {
      const v = Math.abs(timeBuf[i]);
      if (v > peak) peak = v;
    }
    if (
      peak >= CLICK_MIN_PEAK &&
      peak / (rms + 1e-6) >= CLICK_CREST &&
      !detectPitch(timeBuf, ctx.sampleRate)
    ) {
      const now = performance.now();
      clicks.push(now);
      clicks = clicks.filter((t) => now - t <= TYPING_WINDOW_MS);
      if (clicks.length >= TYPING_MIN_CLICKS && now - lastBurstAt > TYPING_GAP_MS) {
        lastBurstAt = now;
        s.typingBursts += 1;
        try {
          onTyping?.(clicks.length);
        } catch {
          /* listener problem must not stop the analysis */
        }
        clicks = [];
      }
      return;
    }

    if (rms < VOICE_RMS) {
      // between words
      if (spoke) {
        s.silenceFrames += 1;
        if (rms < DIGITAL_ZERO_RMS) s.digitalSilence += 1;
      }
      silentRun += FRAME_MS;
      return;
    }

    // a short silence that ended = a natural pause
    if (spoke && silentRun >= PAUSE_MIN_MS && silentRun <= PAUSE_MAX_MS) {
      s.pauses += 1;
    }
    silentRun = 0;

    const pitch = detectPitch(timeBuf, ctx.sampleRate);
    if (!pitch) return;

    lastVoicedAt = performance.now();
    spoke = true;
    s.speechMs += FRAME_MS;

    const bin = Math.round(12 * Math.log2(pitch / HIST_BASE_HZ));
    if (bin >= 0 && bin < HIST_BINS) s.hist[bin] += 1;

    const semis = 12 * Math.log2(pitch / 100);
    s.pitchN += 1;
    s.pitchSum += semis;
    s.pitchSq += semis * semis;

    const db = 20 * Math.log10(rms);
    s.loudN += 1;
    s.loudSum += db;
    s.loudSq += db * db;

    // energy above 7 kHz
    if (ctx.sampleRate >= 32000) {
      analyser.getFloatFrequencyData(freqBuf);
      const binHz = ctx.sampleRate / 2 / freqBuf.length;
      const cut = Math.floor(7000 / binHz);
      let hi = 0;
      let all = 0;
      for (let i = 2; i < freqBuf.length; i += 1) {
        const p = 10 ** (freqBuf[i] / 10);
        all += p;
        if (i >= cut) hi += p;
      }
      if (all > 0) {
        s.hfSum += hi / all;
        s.hfN += 1;
      }
    }
  };

  const std = (n, sum, sq) =>
    n > 1 ? Math.sqrt(Math.max(0, sq / n - (sum / n) ** 2)) : 0;

  return {
    attach(stream) {
      this.detach();
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      const track = stream?.getAudioTracks?.()[0];
      if (!AudioContext || !track) return;

      s.micLabel = String(track.label || "").slice(0, 120);

      try {
        ctx = new AudioContext();
        analyser = ctx.createAnalyser();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0;
        ctx.createMediaStreamSource(stream).connect(analyser);
        timeBuf = new Float32Array(analyser.fftSize);
        freqBuf = new Float32Array(analyser.frequencyBinCount);
        if (ctx.state === "suspended") void ctx.resume().catch(() => {});
        silentRun = 0;
        spoke = false;
        timer = setInterval(frame, FRAME_MS);
      } catch {
        this.detach();
      }
    },

    /** called with the click count when a typing burst is heard */
    setTypingListener(fn) {
      onTyping = typeof fn === "function" ? fn : null;
    },

    /** true while an answer is being recorded and measured */
    isRecording() {
      return Boolean(timer);
    },

    /** loudness of the latest audio frame in dB (lip-sync) */
    level() {
      return timer ? lastLevel : -80;
    },

    /** true while the candidate's voice is heard right now (lip-sync) */
    isSpeaking() {
      return Boolean(timer) && performance.now() - lastVoicedAt < 160;
    },

    detach() {
      lastVoicedAt = 0;
      lastLevel = -80;
      if (timer) clearInterval(timer);
      timer = null;
      if (ctx && ctx.state !== "closed") void ctx.close().catch(() => {});
      ctx = null;
      analyser = null;
    },

    snapshot() {
      return {
        speech_ms: Math.round(s.speechMs),
        pitch_std: Math.round(std(s.pitchN, s.pitchSum, s.pitchSq) * 100) / 100,
        loudness_std: Math.round(std(s.loudN, s.loudSum, s.loudSq) * 100) / 100,
        pauses: s.pauses,
        silence_frames: s.silenceFrames,
        digital_silence: s.digitalSilence,
        hf_ratio: s.hfN ? Math.round((s.hfSum / s.hfN) * 10000) : null,
        pitch_hist: s.hist.slice(),
        typing_bursts: s.typingBursts,
        mic_label: s.micLabel || null,
        virtual_mic: isVirtualMic(s.micLabel),
        narrowband_mic: NARROWBAND_MIC.test(s.micLabel),
      };
    },
  };
}

// one set of totals for the whole interview (all answers)
export const voiceStats = createVoiceStats();
