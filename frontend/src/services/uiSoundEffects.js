// Premium UI sound effects - wires services/uiSounds.js into the whole app (v92).
// - every click on a button / link / tab / switch plays its matching sound (soft click, pop, tick, swipe, delete)
// - checkbox / radio / select changes play the toggle / selection sound
// - a save / submit that SUCCEEDS on the server plays "success-tap" (once per click), a failed one plays nothing
// - Settings -> "UI sound effects" switches everything off (dashboard_preferences.uiSounds = false)
// - never on the candidate's interview page (excluded route in uiSounds.js) and never for camera / mic buttons
import { playUiInteraction, playUiSelection, playUiSound, preloadUiSounds } from "./uiSounds";

const CONTROL =
  'button, a[href], [role="button"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="option"], [role="menuitem"], [role="menuitemradio"], summary, input[type="submit"], input[type="button"]';

let lastClickAt = 0;
let successPlayedFor = 0;
let installed = false;

const MUTATING = new Set(["post", "put", "patch", "delete"]);
const SUCCESS_WINDOW_MS = 4000;

// axios: call from a response interceptor
export function uiSoundAfterResponse(response) {
  try {
    const method = String(response?.config?.method || "get").toLowerCase();
    if (!MUTATING.has(method) || response?.config?.uiSound === false) return;
    if (!lastClickAt || Date.now() - lastClickAt > SUCCESS_WINDOW_MS || successPlayedFor === lastClickAt) return;
    successPlayedFor = lastClickAt; // once per click (background requests never sound)
    playUiSound(method === "delete" ? "soft-pop" : "success-tap");
  } catch {
    /* sounds never break a request */
  }
}

export function installUiSoundEffects() {
  if (installed || typeof document === "undefined") return;
  installed = true;

  // audio may only start after a user gesture: load the sounds on the first one
  const warm = () => {
    preloadUiSounds();
    document.removeEventListener("pointerdown", warm, true);
    document.removeEventListener("keydown", warm, true);
  };
  document.addEventListener("pointerdown", warm, true);
  document.addEventListener("keydown", warm, true);

  let pathBefore = window.location.pathname;
  document.addEventListener(
    "click",
    (e) => {
      const control = e.target?.closest?.(CONTROL);
      if (!control) return;
      lastClickAt = Date.now();
      // a link that changes the page = "swipe"; decide after the router has moved
      const before = pathBefore;
      setTimeout(() => {
        const now = window.location.pathname;
        pathBefore = now;
        playUiInteraction(control, now, now !== before);
      }, 0);
    },
    true,
  );

  document.addEventListener(
    "change",
    (e) => {
      const el = e.target;
      if (el?.matches?.('input[type="checkbox"], input[type="radio"], select')) playUiSelection(el);
    },
    true,
  );

  // any component can ask for a sound: window.dispatchEvent(new CustomEvent("ui-sound", { detail: "success-tap" }))
  window.addEventListener("ui-sound", (e) => playUiSound(e?.detail || "soft-click"));
}
