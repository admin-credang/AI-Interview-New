import axios from "axios";
import API_BASE_URL from "./apiBaseUrl";
import { getAccessToken } from "./authStorage";

console.log("API BASE URL:", API_BASE_URL);

const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    "Content-Type": "application/json",
  },
  timeout: 30000,
});

export async function postStreaming(path, data, { signal, headers = {} } = {}) {
  const token = getAccessToken();
  const requestHeaders = {
    "Content-Type": "application/json",
    ...headers,
  };
  if (token) {
    requestHeaders.Authorization = `Bearer ${token}`;
  }

  const baseUrl = API_BASE_URL.replace(/\/+$/, "");
  const route = String(path).replace(/^\/+/, "");
  return fetch(`${baseUrl}/${route}`, {
    method: "POST",
    headers: requestHeaders,
    body: JSON.stringify(data),
    signal,
  });
}

// v114: while the database is reconnecting, the frequent MONITORING checks
// wait a few seconds, so the important calls (saving the answer, the next
// question, video upload) get the free database connections first.
let dbCooldownUntil = 0;
const LOW_PRIORITY = /\/(object-check|liveness|gaze-summary|screen-check|recording\/status)(\?|$)|\/control(\?|$)/;
const DB_DOWN_CODES = new Set(["db_reconnect", "db_offline", "db_busy"]);

function noteDbTrouble(error) {
  const code = error?.response?.data?.code;
  if (error?.response?.status === 503 && DB_DOWN_CODES.has(code)) {
    dbCooldownUntil = Date.now() + (code === "db_offline" ? 8000 : 4000);
  }
}

api.interceptors.request.use(
  (config) => {
    if (Date.now() < dbCooldownUntil && LOW_PRIORITY.test(config.url || "")) {
      const skip = new Error("skipped while the database reconnects");
      skip.__dbSkip = true;
      skip.config = config;
      return Promise.reject(skip);
    }
    const token = getAccessToken();

    if (token) {
      config.headers = config.headers || {};
      config.headers.Authorization = `Bearer ${token}`;
    }

    return config;
  },
  (error) => Promise.reject(error),
);

// v96: the backend answers 503 "db_reconnect" when the database dropped its connection;
// the request never ran, so it is sent once more after a short pause.
function retryAfterDbReconnect(client, error) {
  const cfg = error?.config;
  const code = error?.response?.data?.code;
  if (!cfg || cfg.__dbRetried || error?.response?.status !== 503 || !["db_reconnect", "db_busy"].includes(code)) return null;
  // monitoring checks are not retried (the next one comes in a few seconds anyway)
  if (LOW_PRIORITY.test(cfg.url || "")) return null;
  cfg.__dbRetried = true;
  const wait = 800 + Math.round(Math.random() * 1200); // spread the retries
  return new Promise((resolve) => setTimeout(resolve, wait)).then(() => client(cfg));
}

api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error?.__dbSkip) return Promise.reject(error);
    noteDbTrouble(error);
    const again = retryAfterDbReconnect(api, error);
    if (again) return again;
    if (error.response) {
      console.error("API Error:", error.response.status, error.response.data);

      if (error.response.status === 401) {
        console.warn("Authentication required.");
      }
    } else if (error.request) {
      console.error("No response received from backend.");
      console.error("Backend URL:", API_BASE_URL);
    } else {
      console.error("Request Error:", error.message);
    }

    return Promise.reject(error);
  },
);

export default api;
