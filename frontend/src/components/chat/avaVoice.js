// ============================================================
// Ava's voice - browser SpeechSynthesis, used by ContactChatbot.jsx
//
// Handles the things that made the greeting silent:
//  * getVoices() is [] until the browser fires "voiceschanged" -> wait for it (with a timeout)
//  * Chrome drops an utterance spoken in the same tick as cancel() -> short pause after cancel()
//  * Chrome can garbage-collect a pending utterance -> keep a reference until it ends
//  * browsers block speech until the visitor has interacted with the page ("not-allowed")
//    -> report "blocked" so the chat can offer a "tap to hear Ava" button
//  * only one utterance at a time: a newer speak() call replaces an older one (no overlap)
//  * voice is ON by default; it is OFF only when the visitor taps the mute button
// ============================================================

const VOICE_OFF_KEY = "ava_voice_off";

const synth = () => (typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis : null);

export const voiceSupported = () => Boolean(synth() && typeof window.SpeechSynthesisUtterance === "function");

export function isVoiceOn() {
  try {
    return localStorage.getItem(VOICE_OFF_KEY) !== "1";
  } catch {
    return true;
  }
}

export function setVoiceOn(on) {
  try {
    if (on) localStorage.removeItem(VOICE_OFF_KEY);
    else localStorage.setItem(VOICE_OFF_KEY, "1");
  } catch {
    /* storage blocked - the choice lasts for this page only */
  }
  if (!on) stopVoice();
}

// true once the visitor has clicked / tapped / typed on this page (browsers allow speech only then)
export function hasUserActivation() {
  const ua = typeof navigator !== "undefined" ? navigator.userActivation : null;
  return ua ? ua.hasBeenActive : true; // older browsers: unknown -> just try
}

// ---------------------------------------------------------------- voices
let voicesPromise = null;

export function loadVoices(timeoutMs = 2000) {
  const s = synth();
  if (!s) return Promise.resolve([]);
  const now = s.getVoices();
  if (now.length) return Promise.resolve(now);
  if (!voicesPromise) {
    voicesPromise = new Promise((resolve) => {
      const done = () => {
        s.removeEventListener?.("voiceschanged", onChange);
        clearTimeout(timer);
        voicesPromise = null;
        resolve(s.getVoices());
      };
      const onChange = () => {
        if (s.getVoices().length) done();
      };
      const timer = setTimeout(done, timeoutMs); // no voices list -> speak with the browser default
      if (s.addEventListener) s.addEventListener("voiceschanged", onChange);
      else s.onvoiceschanged = onChange;
    });
  }
  return voicesPromise;
}

const lang = (v) => String(v.lang || "").replace("_", "-").toLowerCase();

// A warm English voice: Indian English female first, then well-known natural English voices, then any English.
export function pickVoice(voices) {
  const en = voices.filter((v) => lang(v).startsWith("en"));
  return (
    en.find((v) => lang(v) === "en-in" && /neerja|heera|veena|female|google/i.test(v.name)) ||
    en.find((v) => lang(v) === "en-in") ||
    en.find((v) => /google uk english female|google us english|samantha|zira|aria|jenny|libby|sonia|natasha/i.test(v.name)) ||
    en.find((v) => lang(v) === "en-gb" || lang(v) === "en-us") ||
    en[0] ||
    null
  );
}

// ---------------------------------------------------------------- speak
let current = null; // keeps the utterance alive (Chrome GC bug) until it ends
let token = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Speak a line. Resolves with what happened:
 * "started" | "blocked" (needs a user tap) | "off" (muted) | "unsupported" | "replaced" | "failed"
 */
export async function speakLine(text) {
  const s = synth();
  if (!voiceSupported()) return "unsupported";
  if (!isVoiceOn()) return "off";
  const my = ++token;
  const voices = await loadVoices();
  if (my !== token) return "replaced"; // a newer line was requested meanwhile
  if (s.speaking || s.pending) {
    s.cancel();
    await sleep(80); // Chrome drops an utterance spoken in the same tick as cancel()
    if (my !== token) return "replaced";
  }
  if (s.paused) s.resume();

  const u = new window.SpeechSynthesisUtterance(text);
  const voice = pickVoice(voices);
  if (voice) u.voice = voice;
  u.lang = voice?.lang || "en-IN";
  u.rate = 1;
  u.pitch = 1.1;
  current = u;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    u.onstart = () => finish("started");
    u.onend = () => {
      if (current === u) current = null;
      finish("started");
    };
    u.onerror = (e) => {
      if (current === u) current = null;
      const err = e?.error;
      if (err === "not-allowed") finish("blocked");
      else if (err === "interrupted" || err === "canceled") finish("replaced");
      else {
        console.warn(`Ava voice: speech failed (${err || "unknown error"})`);
        finish("failed");
      }
    };
    s.speak(u);
    // speech without a user gesture can be queued silently instead of rejected
    setTimeout(() => finish(hasUserActivation() ? "failed" : "blocked"), 6000);
  });
}

export function stopVoice() {
  token++;
  const s = synth();
  if (s && (s.speaking || s.pending)) s.cancel();
  current = null;
}
