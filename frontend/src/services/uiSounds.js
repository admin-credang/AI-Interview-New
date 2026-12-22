import softClick from "../assets/ui-sounds/soft-click.wav";
import buttonPop from "../assets/ui-sounds/button-pop.wav";
import toggleSnap from "../assets/ui-sounds/toggle-snap.wav";
import selectionTick from "../assets/ui-sounds/selection-tick.wav";
import keyThock from "../assets/ui-sounds/key-thock.wav";
import successTap from "../assets/ui-sounds/success-tap.wav";
import swipePop from "../assets/ui-sounds/swipe-pop.wav";
import softPop from "../assets/ui-sounds/soft-pop.wav";
import deleteSound from "../assets/ui-sounds/delete.wav";

const PREFERENCES_KEY = "dashboard_preferences";
const SOUND_ASSETS = {
  "soft-click": softClick,
  "button-pop": buttonPop,
  "toggle-snap": toggleSnap,
  "selection-tick": selectionTick,
  "key-thock": keyThock,
  "success-tap": successTap,
  "swipe-pop": swipePop,
  "soft-pop": softPop,
  delete: deleteSound,
};

const soundBytes = new Map();
const soundBuffers = new Map();
const pendingBuffers = new Map();
let preloadPromise;
let audioContext;
let soundsSuppressed = false;

function areUiSoundsEnabled() {
  try {
    const preferences = JSON.parse(
      localStorage.getItem(PREFERENCES_KEY) || "{}",
    );
    return preferences.uiSounds !== false;
  } catch {
    return true;
  }
}

function isExcludedRoute(pathname) {
  return /^\/interviews\/[^/]+(?:\/sessions\/[^/]+)?\/?$/.test(pathname);
}

function isDisabled(control) {
  return Boolean(
    control.disabled || control.getAttribute("aria-disabled") === "true",
  );
}

function getControlLabel(control) {
  return [
    control.getAttribute("aria-label"),
    control.getAttribute("title"),
    control.textContent,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function getAudioContext() {
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  if (!AudioContext) {
    throw new Error("Web Audio is not supported in this browser.");
  }
  audioContext = audioContext || new AudioContext();
  return audioContext;
}

function loadSoundBuffer(profileName, context) {
  if (soundBuffers.has(profileName)) {
    return Promise.resolve(soundBuffers.get(profileName));
  }
  if (pendingBuffers.has(profileName)) {
    return pendingBuffers.get(profileName);
  }

  const bytesPromise = soundBytes.has(profileName)
    ? Promise.resolve(soundBytes.get(profileName))
    : fetch(SOUND_ASSETS[profileName]).then((response) => {
        if (!response.ok) {
          throw new Error(`Could not load UI sound: ${profileName}`);
        }
        return response.arrayBuffer();
      });

  const bufferPromise = bytesPromise
    .then((bytes) => context.decodeAudioData(bytes.slice(0)))
    .then((buffer) => {
      soundBuffers.set(profileName, buffer);
      return buffer;
    })
    .finally(() => pendingBuffers.delete(profileName));

  pendingBuffers.set(profileName, bufferPromise);
  return bufferPromise;
}

export function preloadUiSounds() {
  if (typeof window === "undefined" || preloadPromise) {
    return preloadPromise || Promise.resolve();
  }

  preloadPromise = Promise.all(
    Object.entries(SOUND_ASSETS).map(async ([profileName, assetUrl]) => {
      const response = await fetch(assetUrl);
      if (!response.ok) {
        throw new Error(`Could not preload UI sound: ${profileName}`);
      }
      soundBytes.set(profileName, await response.arrayBuffer());
    }),
  ).catch((error) => {
    preloadPromise = undefined;
    console.warn("UI sound assets could not be preloaded.", error);
  });

  return preloadPromise;
}

export function playUiSound(profileName = "soft-click") {
  const pathname =
    typeof window === "undefined" ? "" : window.location.pathname;
  if (
    !SOUND_ASSETS[profileName] ||
    soundsSuppressed ||
    !areUiSoundsEnabled() ||
    !pathname ||
    isExcludedRoute(pathname)
  ) {
    return;
  }

  try {
    const context = getAudioContext();
    const resume =
      context.state === "suspended" ? context.resume() : Promise.resolve();

    resume
      .then(() => loadSoundBuffer(profileName, context))
      .then((buffer) => {
        if (
          soundsSuppressed ||
          !areUiSoundsEnabled() ||
          isExcludedRoute(window.location.pathname)
        ) {
          return;
        }

        const source = context.createBufferSource();
        const gain = context.createGain();
        source.buffer = buffer;
        gain.gain.value = 0.7; // v93: was 0.18 - the clicks were too quiet to hear on laptop speakers
        source.connect(gain);
        gain.connect(context.destination);
        source.start();
      })
      .catch((error) => {
        console.warn(`UI sound "${profileName}" could not be played.`, error);
      });
  } catch (error) {
    console.warn(`UI sound "${profileName}" could not be played.`, error);
  }
}

export function playUiInteraction(
  control,
  pathname = window.location.pathname,
  routeChanged = false,
) {
  if (
    !control ||
    isDisabled(control) ||
    control.matches('input[type="checkbox"], input[type="radio"], select') ||
    control.hasAttribute("data-no-ui-sound") ||
    isExcludedRoute(pathname)
  ) {
    return;
  }

  const requestedProfile = control.dataset.uiSound;
  if (requestedProfile === "success" || requestedProfile === "delete-success") {
    return;
  }
  if (requestedProfile && SOUND_ASSETS[requestedProfile]) {
    playUiSound(requestedProfile);
    return;
  }

  const label = getControlLabel(control);
  if (/\b(camera|microphone|mic|speaker|audio|video|preview)\b/.test(label)) {
    return;
  }

  const role = control.getAttribute("role");
  if (/\b(delete|remove|discard)\b/.test(label)) {
    playUiSound("delete");
  } else if (role === "switch" || role === "checkbox") {
    playUiSound("toggle-snap");
  } else if (
    role === "radio" ||
    role === "option" ||
    role === "menuitemradio"
  ) {
    playUiSound("selection-tick");
  } else if (
    /\b(open|close|toggle) (menu|dialog|popover|modal)\b/.test(label) ||
    (control.hasAttribute("aria-haspopup") &&
      control.getAttribute("aria-haspopup") !== "false") ||
    control.hasAttribute("aria-expanded") ||
    (control.closest('[role="dialog"], [aria-modal="true"], dialog[open]') &&
      /\b(close|cancel|dismiss)\b|[×✕]/.test(label))
  ) {
    playUiSound("soft-pop");
  } else if (
    /\b(create|new interview|save|submit|continue|send|invite|approve|update|finish|confirm|generate)\b/.test(
      label,
    )
  ) {
    playUiSound("button-pop");
  } else if (
    routeChanged ||
    role === "tab" ||
    control.hasAttribute("aria-selected") ||
    /\b(previous|next|page)\b/.test(label) ||
    control.matches("a[href]")
  ) {
    playUiSound("swipe-pop");
  } else {
    playUiSound("soft-click");
  }
}

export function playUiSelection(control, pathname = window.location.pathname) {
  if (
    !control ||
    isDisabled(control) ||
    isExcludedRoute(pathname) ||
    control.hasAttribute("data-no-ui-sound")
  ) {
    return;
  }
  if (control.matches('input[type="checkbox"]') || control.getAttribute("role") === "checkbox") {
    playUiSound("toggle-snap");
  } else if (
    control.matches("select, input[type=\"radio\"]") ||
    ["radio", "option", "menuitemradio"].includes(control.getAttribute("role"))
  ) {
    playUiSound("selection-tick");
  }
}

export function setUiSoundsSuppressed(suppressed) {
  soundsSuppressed = suppressed;
}

export function confirmUiAction(message) {
  const confirmed = window.confirm(message);
  playUiSound("soft-pop");
  return confirmed;
}
