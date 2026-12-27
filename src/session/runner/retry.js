// Adapted from OpenCode's model-retry.ts and session/runner/retry.ts.
const MAX_RETRY_AFTER = 15 * 60_000
const UNREACHABLE_WINDOW = 60 * 60_000
const UNREACHABLE_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"])
const CERTIFICATE_FAILURE = /ERR_(?:TLS_)?CERT_|SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|CERT_SIGNATURE_FAILURE|CERT_REVOKED|HOSTNAME_MISMATCH|UNKNOWN_CA|certificate verify failed|self[ -]signed certificate/i

export function makeRetry({ baseMs = 2000, maxMs = 10_000, maxAttempts = 10, random = Math.random, now = Date.now } = {}) {
  let attempt = 1
  let retries = 0
  let timeouts = 0
  let unreachableRetries = 0
  let unreachableSince
  return {
    next(error) {
      if (error && !error.retryable) return { retry: false, attempt }
      if (error?.reason === "Network" && CERTIFICATE_FAILURE.test(`${error.code ?? ""} ${error.message ?? ""}`)) {
        return { retry: false, attempt }
      }
      if (error?.reason === "Timeout" && ++timeouts > 3) return { retry: false, attempt }
      const unreachable = error?.reason === "Network" && UNREACHABLE_CODES.has(error.code)
      let delay
      if (unreachable) {
        const time = now()
        unreachableSince ??= time
        if (time - unreachableSince >= UNREACHABLE_WINDOW) return { retry: false, attempt }
        delay = Math.min(baseMs * 2 ** unreachableRetries++, 30_000)
      } else {
        if (retries >= maxAttempts) return { retry: false, attempt }
        delay = Math.min(baseMs * 2 ** retries++, maxMs)
      }
      const jittered = (delay * (4 + 2 * random())) / 5
      const requested = Number.isFinite(error?.retryAfterMs) ? Math.min(error.retryAfterMs, MAX_RETRY_AFTER) : 0
      const delayMs = Math.ceil(unreachable ? Math.min(jittered, 30_000) : Math.max(jittered, requested))
      return { retry: true, attempt: ++attempt, delayMs }
    },
  }
}

export function waitForRetry(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener("abort", done, { once: true })
  })
}
