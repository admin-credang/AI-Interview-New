// v112: loads the Monaco editor (the VS Code editor) from the jsDelivr CDN once.
// No npm package is needed. If the CDN cannot be reached, the CodeEditor
// falls back to a plain text area, so the candidate can always write code.
const VERSION = "0.52.2";
const BASE = `https://cdn.jsdelivr.net/npm/monaco-editor@${VERSION}/min`;
let promise = null;

export function loadMonaco(timeoutMs = 15000) {
  if (typeof window === "undefined") return Promise.reject(new Error("no window"));
  if (window.monaco?.editor) return Promise.resolve(window.monaco);
  if (promise) return promise;
  promise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      promise = null;
      reject(new Error("Monaco load timeout"));
    }, timeoutMs);
    const done = () => {
      try {
        window.require.config({ paths: { vs: `${BASE}/vs` } });
        // workers from the CDN (cross-origin) need a small proxy blob
        window.MonacoEnvironment = {
          getWorkerUrl: () =>
            `data:text/javascript;charset=utf-8,${encodeURIComponent(
              `self.MonacoEnvironment={baseUrl:'${BASE}/'};importScripts('${BASE}/vs/base/worker/workerMain.js');`,
            )}`,
        };
        window.require(["vs/editor/editor.main"], () => {
          clearTimeout(timer);
          resolve(window.monaco);
        }, (err) => {
          clearTimeout(timer);
          promise = null;
          reject(err);
        });
      } catch (err) {
        clearTimeout(timer);
        promise = null;
        reject(err);
      }
    };
    if (window.require?.config) {
      done();
      return;
    }
    const script = document.createElement("script");
    script.src = `${BASE}/vs/loader.js`;
    script.async = true;
    script.onload = done;
    script.onerror = () => {
      clearTimeout(timer);
      promise = null;
      reject(new Error("Monaco could not be downloaded"));
    };
    document.head.appendChild(script);
  });
  return promise;
}
