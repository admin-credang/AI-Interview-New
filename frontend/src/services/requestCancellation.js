export const SUPPRESS_CANCELLED_REQUEST_LOGS = true;

export function isRequestCancellation(error) {
  return (
    error?.code === "ERR_CANCELED" ||
    error?.code === "ABORT_ERR" ||
    error?.name === "CanceledError" ||
    error?.name === "AbortError"
  );
}
