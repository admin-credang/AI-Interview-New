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

api.interceptors.request.use(
  (config) => {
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
  if (!cfg || cfg.__dbRetried || error?.response?.status !== 503 || error?.response?.data?.code !== "db_reconnect") return null;
  cfg.__dbRetried = true;
  return new Promise((resolve) => setTimeout(resolve, 800)).then(() => client(cfg));
}

api.interceptors.response.use(
  (response) => response,
  (error) => {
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
