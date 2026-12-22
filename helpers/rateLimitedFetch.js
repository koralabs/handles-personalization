// Shared HTTP rate-limit gate. Every rate-limit signal a response carries
// (Retry-After seconds/date; X-RateLimit-Reset[-After] / RateLimit-Reset unless
// the matching *-Remaining header shows quota left; on error responses, a
// Discord `retry_after` or Google RetryInfo `retryDelay` body field) sets a process-wide
// "blocked until" time. No caller sends a request before that time. If the
// wait is longer than `maxWaitMs`, the call fails with the wait instead of
// sleeping or retrying early.

const blockedUntilByKey = new Map();

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const parseSeconds = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
};

// Reset headers are either delta-seconds or an epoch-seconds timestamp.
const parseReset = (value, nowMs) => {
  const ms = parseSeconds(value);
  if (ms === null) return null;
  return ms > 1e12 ? Math.max(0, ms - nowMs) : ms;
};

const parseRetryAfter = (value, nowMs) => {
  if (!value) return null;
  const seconds = parseSeconds(value);
  if (seconds !== null) return seconds;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - nowMs) : null;
};

// Google APIs: error.details[] holds google.rpc.RetryInfo with
// retryDelay "<seconds>s" (fractional allowed). Some return the error
// object wrapped in a one-element array.
const parseGoogleDelay = (value) => {
  const match = /^(\d+(?:\.\d+)?)s$/.exec(String(value ?? ""));
  return match ? Number(match[1]) * 1000 : null;
};

const bodyWaits = async (response) => {
  let body;
  try {
    body = await response.clone().json();
  } catch {
    return [];
  }
  const waits = [parseSeconds(body?.retry_after)]; // Discord
  for (const item of Array.isArray(body) ? body : [body]) {
    for (const detail of item?.error?.details ?? []) {
      if (String(detail?.["@type"] ?? "").endsWith("google.rpc.RetryInfo")) {
        waits.push(parseGoogleDelay(detail.retryDelay));
      }
    }
  }
  return waits;
};

// A reset header is a wait unless the same family reports quota left.
const resetWait = (h, resetName, remainingName, nowMs, relative) => {
  const remaining = h.get(remainingName);
  if (remaining !== null && Number(remaining) > 0) return null;
  return relative ? parseSeconds(h.get(resetName)) : parseReset(h.get(resetName), nowMs);
};

// Returns the wait (ms) the response demands, or null when it sets no limit.
export const rateLimitWaitMs = async (response, nowMs) => {
  const h = response.headers;
  const waits = [
    parseRetryAfter(h.get("retry-after"), nowMs),
    resetWait(h, "x-ratelimit-reset-after", "x-ratelimit-remaining", nowMs, true),
    resetWait(h, "x-ratelimit-reset", "x-ratelimit-remaining", nowMs, false),
    resetWait(h, "ratelimit-reset", "ratelimit-remaining", nowMs, false),
  ];
  if (!response.ok) waits.push(...(await bodyWaits(response)));
  const generalWait = waits[0] !== null || waits.slice(4).some((wait) => wait !== null);
  if (!generalWait && h.get("x-ratelimit-remaining") === "0" && waits[1] === null && waits[2] === null) waits.push(Infinity);
  if (!generalWait && h.get("ratelimit-remaining") === "0" && waits[3] === null) waits.push(Infinity);
  const known = waits.filter((w) => w !== null);
  if (known.length) return Math.max(...known);
  // A 429 with no stated wait still means "stop"; never hammer it.
  return response.status === 429 ? Infinity : null;
};

export class RateLimitError extends Error {
  constructor(label, waitMs) {
    super(
      Number.isFinite(waitMs)
        ? `${label}: rate limited; wait ${Math.ceil(waitMs / 1000)}s before calling again`
        : `${label}: rate limited with no stated wait; stop and retry later`
    );
    this.name = "RateLimitError";
    this.waitMs = waitMs;
  }
}

// `key` scopes the shared wait (one per API host). `label` is the only text
// that reaches error messages, so it must never contain a URL with secrets
// or an API key.
export const createRateLimitedFetch = ({
  key,
  label = key,
  fetchFn = fetch,
  now = Date.now,
  sleep = realSleep,
  maxWaitMs = 60_000,
  maxAttempts = 3,
  state = blockedUntilByKey,
}) => async (url, init) => {
  for (let attempt = 1; ; attempt += 1) {
    // Recheck after every sleep: another caller may have pushed the shared
    // deadline out while this one was waiting.
    for (let wait = (state.get(key) ?? 0) - now(); wait > 0; wait = (state.get(key) ?? 0) - now()) {
      if (wait > maxWaitMs) throw new RateLimitError(label, wait);
      await sleep(wait);
    }

    const response = await fetchFn(url, init);
    const demanded = await rateLimitWaitMs(response, now());
    if (demanded !== null) {
      const until = now() + demanded;
      state.set(key, Math.max(state.get(key) ?? 0, until));
    }
    if (response.status !== 429) return response;
    if (attempt >= maxAttempts || demanded > maxWaitMs) throw new RateLimitError(label, demanded);
  }
};
