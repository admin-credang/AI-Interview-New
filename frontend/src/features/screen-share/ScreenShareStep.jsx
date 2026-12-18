// v105: LOBBY step - the candidate must share the ENTIRE screen before the
// interview can start. The stream stays alive and the interview page uses it.
import { useEffect, useState } from "react";
import {
  getScreenStream,
  requestEntireScreen,
  screenShareSupported,
  subscribe,
} from "./screenShareStore";

export default function ScreenShareStep({ required, onChange }) {
  const [shared, setShared] = useState(() => Boolean(getScreenStream()));
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const supported = screenShareSupported();

  useEffect(
    () =>
      subscribe((stream) => {
        setShared(Boolean(stream));
        if (!stream) setError("Screen sharing stopped. Share your entire screen again to start the interview.");
      }),
    [],
  );

  useEffect(() => {
    onChange?.(!required || shared);
  }, [required, shared, onChange]);

  if (!required) return null;

  const share = async () => {
    setError("");
    setStarting(true);
    try {
      await requestEntireScreen();
      setShared(true);
    } catch (err) {
      setError(err?.message || "Screen sharing could not start.");
    } finally {
      setStarting(false);
    }
  };

  return (
    <div
      className={`p-6 rounded-3xl border space-y-4 ${
        shared ? "bg-emerald-50 border-emerald-200" : "bg-white border-violet-300 shadow-md"
      }`}
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
            🖥️ Screen sharing <span className="text-[10px] font-bold uppercase tracking-wider text-rose-600">Required</span>
          </h3>
          <p className="text-xs text-slate-600 mt-1 leading-relaxed">
            This interview needs your <b>entire screen</b> shared for the whole session. The screen is
            checked automatically and the results go to the interviewer. Close ChatGPT, search pages,
            notes and chat apps before you share.
          </p>
        </div>
        <span
          className={`shrink-0 px-3 py-1 rounded-xl text-xs font-bold ${
            shared ? "bg-emerald-500/20 text-emerald-700 border border-emerald-500/40" : "bg-slate-100 text-slate-600 border border-slate-300"
          }`}
        >
          {shared ? "✓ Screen shared" : "Not shared"}
        </span>
      </div>

      {!shared && (
        <ol className="list-none text-xs text-slate-700 space-y-1 bg-slate-50 rounded-2xl p-4 border border-slate-200">
          <li>1. Click <b>Share entire screen</b>.</li>
          <li>2. In the browser window choose <b>Entire screen</b> (not a window or a tab).</li>
          <li>3. Click <b>Share</b>. Keep sharing until the interview ends.</li>
        </ol>
      )}

      {error && !shared && (
        <p className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-xl p-3" role="alert">
          {error}
        </p>
      )}

      {shared ? (
        <p className="text-xs font-semibold text-emerald-800">
          Your entire screen is shared. Do not click "Stop sharing" - the interview needs it until the end.
        </p>
      ) : supported ? (
        <button
          type="button"
          onClick={() => void share()}
          disabled={starting}
          data-no-ui-sound
          className="w-full py-3 rounded-2xl font-bold text-sm text-white bg-violet-700 hover:bg-violet-600 transition disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {starting ? "Waiting for your choice..." : "Share entire screen"}
        </button>
      ) : (
        <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3">
          Screen sharing is not available in this browser. Please open this interview link on a desktop
          or laptop computer in Google Chrome or Microsoft Edge.
        </p>
      )}
    </div>
  );
}
