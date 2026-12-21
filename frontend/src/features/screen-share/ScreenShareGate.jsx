// v104: full-page overlay that keeps the AI interview waiting until the
// candidate shares the ENTIRE screen (and again if they stop sharing).
import { createPortal } from "react-dom";

export default function ScreenShareGate({ share, show }) {
  if (!show || !share?.required || share.active) {
    return null;
  }
  if (typeof document === "undefined") {
    return null;
  }

  const again = share.everShared;

  return createPortal(
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-slate-900/80 backdrop-blur-sm p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="screen-share-title"
    >
      <div className="max-w-md w-full rounded-2xl bg-white p-7 text-center shadow-2xl space-y-4">
        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-violet-50 text-3xl" aria-hidden="true">
          🖥️
        </div>
        <h2 id="screen-share-title" className="text-xl font-bold text-slate-900">
          {again ? "Share your screen again" : "Share your entire screen"}
        </h2>
        <p className="text-sm leading-relaxed text-slate-600">
          This interview requires screen sharing for the whole session. Your
          screen is checked automatically and the results go to the
          interviewer. Close ChatGPT, search pages, notes and chat apps before
          you continue.
        </p>
        <ol className="list-none text-left text-sm text-slate-700 space-y-1 bg-slate-50 rounded-xl p-4">
          <li>1. Click the button below.</li>
          <li>
            2. Choose <b>Entire screen</b> (not a window or a tab).
          </li>
          <li>
            3. Click <b>Share</b>. Do not stop sharing until the interview ends.
          </li>
        </ol>

        {share.error && (
          <p className="text-sm text-rose-700 bg-rose-50 border border-rose-200 rounded-xl p-3" role="alert">
            {share.error}
          </p>
        )}

        {share.supported ? (
          <button
            type="button"
            onClick={() => void share.start()}
            disabled={share.starting}
            data-no-ui-sound
            className="w-full py-3 rounded-2xl font-bold text-white bg-violet-700 hover:bg-violet-600 transition disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {share.starting ? "Waiting for your choice..." : again ? "Share entire screen again" : "Share entire screen"}
          </button>
        ) : (
          <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3">
            Screen sharing is not available in this browser. Please open this
            interview link on a desktop or laptop computer in Google Chrome or
            Microsoft Edge.
          </p>
        )}
      </div>
    </div>,
    document.body,
  );
}
