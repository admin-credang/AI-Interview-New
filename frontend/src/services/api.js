import axios from "axios";
import API_BASE_URL from "../apiBaseUrl";
import { getAccessToken } from "../authStorage";
import {
  isRequestCancellation,
  SUPPRESS_CANCELLED_REQUEST_LOGS,
} from "./requestCancellation";

// AXIOS INSTANCE
const api = axios.create({
  baseURL: API_BASE_URL,
  timeout: 30000,
  headers: {
    "Content-Type": "application/json",
    Accept: "application/json",
  },
});

// REQUEST INTERCEPTOR
api.interceptors.request.use(
  (config) => {
    try {
      const token = getAccessToken();

      if (token) {
        config.headers = config.headers || {};
        config.headers.Authorization = `Bearer ${token}`;
      }

      if (import.meta.env.DEV) {
        console.debug(
          "API REQUEST:",
          config.method?.toUpperCase(),
          `${config.baseURL || ""}${config.url || ""}`,
        );
      }
    } catch (error) {
      console.error("Request interceptor error:", error);
    }

    return config;
  },
  (error) => {
    console.error("Request configuration error:", error);
    return Promise.reject(error);
  },
);

// v96: the backend answers 503 "db_reconnect" when the database dropped its connection;
// the request never ran, so it is sent once more after a short pause (same rule as src/api.js).
function retryAfterDbReconnect(client, error) {
  const cfg = error?.config;
  if (!cfg || cfg.__dbRetried || error?.response?.status !== 503 || error?.response?.data?.code !== "db_reconnect") return null;
  cfg.__dbRetried = true;
  return new Promise((resolve) => setTimeout(resolve, 800)).then(() => client(cfg));
}

// RESPONSE INTERCEPTOR
api.interceptors.response.use(
  (response) => {
    if (import.meta.env.DEV) {
      console.debug("API RESPONSE:", response.status, response.config?.url);
    }

    return response;
  },
  (error) => {
    if (
      SUPPRESS_CANCELLED_REQUEST_LOGS &&
      isRequestCancellation(error)
    ) {
      return Promise.reject(error);
    }

    const again = retryAfterDbReconnect(api, error);
    if (again) return again;

    if (error.response) {
      const { status, data } = error.response;
      console.error("API ERROR:", status, data);
    } else {
      console.error(
        "API CONNECTION ERROR:",
        error.name || "Error",
        error.code || "no_code",
        error.message,
      );
      console.error("API BASE URL:", API_BASE_URL);
      console.error("REQUEST URL:", error.config?.url);
    }

    return Promise.reject(error);
  },
);

export default api;
