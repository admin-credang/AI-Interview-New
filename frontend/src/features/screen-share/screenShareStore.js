// v105: ONE screen-share stream for the whole app.
// The lobby asks for the ENTIRE screen; the interview page re-uses the same
// stream (React Router navigation keeps it alive), so the candidate shares
// only once. After a page refresh the interview page asks again.

let current = null; // MediaStream
const listeners = new Set();

function notify() {
  listeners.forEach((fn) => {
    try {
      fn(current);
    } catch {
      /* ignore */
    }
  });
}

export function screenShareSupported() {
  return Boolean(
    typeof navigator !== "undefined" &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getDisplayMedia === "function",
  );
}

export function isLive(stream = current) {
  const track = stream?.getVideoTracks?.()[0];
  return Boolean(track && track.readyState === "live");
}

export function getScreenStream() {
  return isLive() ? current : null;
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export class ScreenShareError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // "unsupported" | "not_entire" | "denied" | "failed"
  }
}

/** Ask the browser for the ENTIRE screen. Throws ScreenShareError. */
export async function requestEntireScreen() {
  if (isLive()) return current;
  if (!screenShareSupported()) {
    throw new ScreenShareError(
      "unsupported",
      "This browser cannot share the screen. Please open the interview on a desktop computer in Google Chrome or Microsoft Edge.",
    );
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: "monitor", frameRate: { ideal: 2, max: 5 } },
      audio: false,
      monitorTypeSurfaces: "include",
      selfBrowserSurface: "include",
      surfaceSwitching: "exclude",
    });
  } catch (err) {
    const denied = err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError";
    throw new ScreenShareError(
      denied ? "denied" : "failed",
      denied
        ? 'Screen sharing was cancelled. This interview needs your entire screen - click the button and choose "Entire screen".'
        : "Screen sharing could not start. Close other screen-recording apps and try again.",
    );
  }
  const track = stream.getVideoTracks()[0];
  const surface = track?.getSettings?.().displaySurface;
  if (surface && surface !== "monitor") {
    stream.getTracks().forEach((t) => t.stop());
    const e = new ScreenShareError(
      "not_entire",
      'Please choose "Entire screen" (not a window or a tab) and click Share.',
    );
    e.surface = surface;
    throw e;
  }
  current = stream;
  track.addEventListener("ended", () => {
    if (current === stream) {
      current = null;
      notify();
    }
  });
  notify();
  return stream;
}

export function stopScreenShare() {
  const stream = current;
  current = null;
  if (stream) {
    stream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {
        /* already stopped */
      }
    });
  }
  notify();
}
