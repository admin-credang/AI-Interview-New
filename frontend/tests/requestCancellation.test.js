import assert from "node:assert/strict";
import { test } from "node:test";
import { isRequestCancellation } from "../src/services/requestCancellation.js";

test("intentional Axios and fetch aborts are recognized as cancellations", () => {
  assert.equal(
    isRequestCancellation({ name: "CanceledError", code: "ERR_CANCELED" }),
    true,
  );
  assert.equal(
    isRequestCancellation({ name: "AbortError", code: "ABORT_ERR" }),
    true,
  );
});

test("timeouts and network failures are not suppressed as cancellations", () => {
  assert.equal(
    isRequestCancellation({ name: "Error", code: "ECONNABORTED" }),
    false,
  );
  assert.equal(
    isRequestCancellation({ name: "AxiosError", code: "ERR_NETWORK" }),
    false,
  );
});
