/**
 * WIFRAN — Centralized Bounded Capacity & Deadline Retry Policy
 *
 * Implements bounded exponential backoff with jitter for HTTP 503 (Service Unavailable / High Demand),
 * transient HTTP 429, and bounded handling for HTTP 504 (Gateway Timeout / DEADLINE_EXCEEDED).
 *
 * Distinguishes temporary provider capacity/deadline exhaustion from client aborts and permanent errors.
 * Never retries 400 (Bad Request), 401 (Unauthenticated), 403 (Permission Denied), 404 (Not Found),
 * client-initiated aborts, or JSON/schema validation failures.
 *
 * For HTTP 504 DEADLINE_EXCEEDED:
 * A prolonged 504 request (elapsed time >= 60 seconds, e.g. 15 minutes) is NEVER automatically repeated.
 * Repeating a prolonged timeout wastes extensive operator time and risks unconfirmed billing.
 * Such failures transition into a clean, recoverable state for operator-authorized resumption.
 */

export interface CapacityRetryPolicyOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterFraction?: number;
  maxDeadlineAttempts?: number;
  prolongedTimeoutThresholdMs?: number;
}

export const DEFAULT_CAPACITY_RETRY_OPTIONS: Required<CapacityRetryPolicyOptions> = {
  maxAttempts: 4,
  baseDelayMs: 5000, // 5s initial base
  maxDelayMs: 45000, // 45s maximum single delay
  jitterFraction: 0.2, // ±20% jitter
  maxDeadlineAttempts: 2, // Maximum 1 retry for transient short 504s (<60s)
  prolongedTimeoutThresholdMs: 60_000 // 60s threshold: any 504 taking >=60s is prolonged
};

export type ExtractionErrorCategory =
  | 'client_aborted'
  | 'deadline_exceeded'
  | 'capacity_unavailable'
  | 'network_error'
  | 'permanent_error';

/**
 * Determines whether an error is a client-side cancellation or abort (e.g. AbortController).
 */
export function isClientAbortOrCancelError(err: unknown): boolean {
  if (!err) return false;
  const name = typeof err === 'object' && err !== null && 'name' in err ? String((err as any).name) : '';
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as any).code) : '';
  const message = String((err as any)?.message || err).toLowerCase();

  if (name === 'AbortError' || code === 'ABORT_ERR') return true;
  if (
    message.includes('aborterror') ||
    message.includes('user aborted') ||
    message.includes('aborted') ||
    message.includes('cancelled before dispatch') ||
    message.includes('client cancelled')
  ) {
    return true;
  }
  return false;
}

/**
 * Determines whether an error is a provider-side deadline exhaustion (HTTP 504 / DEADLINE_EXCEEDED).
 * Differentiates server-side gateway timeouts from client-initiated socket cancellations.
 */
export function isProviderDeadlineExceededError(err: unknown): boolean {
  if (!err) return false;
  if (isClientAbortOrCancelError(err)) return false;

  const status = typeof err === 'object' && err !== null && 'status' in err
    ? (err as any).status
    : typeof err === 'object' && err !== null && 'statusCode' in err
      ? (err as any).statusCode
      : undefined;

  if (status === 504) return true;

  const message = String((err as any)?.message || err).toLowerCase();
  const statusDetails = typeof err === 'object' && err !== null && 'statusDetails' in err
    ? JSON.stringify((err as any).statusDetails).toLowerCase()
    : '';

  return (
    message.includes('504') ||
    message.includes('deadline_exceeded') ||
    message.includes('deadline exceeded') ||
    message.includes('gateway timeout') ||
    statusDetails.includes('deadline_exceeded') ||
    statusDetails.includes('504')
  );
}

/**
 * Returns true if the request elapsed time meets or exceeds the prolonged timeout threshold (default >= 60s).
 * Prolonged timeouts must not be automatically retried in an automated loop.
 */
export function isProlongedTimeout(
  durationMs: number,
  thresholdMs: number = DEFAULT_CAPACITY_RETRY_OPTIONS.prolongedTimeoutThresholdMs
): boolean {
  return Number.isFinite(durationMs) && durationMs >= thresholdMs;
}

/**
 * Classifies an error into a distinct Wifran operational category.
 */
export function classifyExtractionError(err: unknown): ExtractionErrorCategory {
  if (isClientAbortOrCancelError(err)) return 'client_aborted';
  if (isProviderDeadlineExceededError(err)) return 'deadline_exceeded';
  if (isTransientCapacityError(err)) return 'capacity_unavailable';

  const message = String((err as any)?.message || err).toLowerCase();
  if (
    message.includes('econnreset') ||
    message.includes('econnrefused') ||
    message.includes('etimedout') ||
    message.includes('socket hang up') ||
    message.includes('network error')
  ) {
    return 'network_error';
  }

  return 'permanent_error';
}

/**
 * Determines whether an error is a transient capacity/overload error suitable for retrying.
 */
export function isTransientCapacityError(err: unknown): boolean {
  if (!err) return false;
  if (isClientAbortOrCancelError(err)) return false;

  const status = typeof err === 'object' && err !== null && 'status' in err
    ? (err as any).status
    : typeof err === 'object' && err !== null && 'statusCode' in err
      ? (err as any).statusCode
      : undefined;

  // HTTP 503 is always a capacity / service unavailable error
  if (status === 503) return true;

  // HTTP 429 is transient rate/capacity UNLESS it's a permanent billing/hard quota disablement
  if (status === 429) {
    const msg = String((err as any)?.message || '').toLowerCase();
    if (msg.includes('quota exceeded for quota metric') && msg.includes('daily')) {
      // Hard daily limit reached; retrying in a few seconds will not succeed
      return false;
    }
    if (msg.includes('billing not enabled') || msg.includes('project disabled')) {
      return false;
    }
    return true;
  }

  // Non-retriable HTTP status codes
  if (status === 400 || status === 401 || status === 403 || status === 404) {
    return false;
  }

  const message = String((err as any)?.message || err).toLowerCase();

  // Explicit non-retriable permanent error signatures
  if (
    message.includes('invalid_argument') ||
    message.includes('unauthenticated') ||
    message.includes('permission_denied') ||
    message.includes('api key not valid') ||
    message.includes('not_found') ||
    message.includes('schema_invalid') ||
    message.includes('json parse error')
  ) {
    return false;
  }

  // Transient capacity failure indicators
  return (
    message.includes('503') ||
    message.includes('high demand') ||
    message.includes('unavailable') ||
    message.includes('resource_exhausted') ||
    message.includes('temporarily unavailable') ||
    message.includes('service overloaded') ||
    message.includes('rate limit exceeded')
  );
}

/**
 * Extracts provider-suggested retry duration if provided in headers or error details.
 */
export function extractProviderRetryAfterMs(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;

  // Check headers: retry-after (seconds or HTTP date)
  const headers = (err as any).response?.headers || (err as any).headers;
  if (headers) {
    const rawHeader = typeof headers.get === 'function' ? headers.get('retry-after') : headers['retry-after'];
    if (rawHeader) {
      const parsedSec = Number.parseInt(String(rawHeader), 10);
      if (Number.isFinite(parsedSec) && parsedSec > 0) {
        return Math.min(60000, parsedSec * 1000);
      }
    }
  }

  // Check statusDetails or errorDetails for RetryInfo
  const details = (err as any).statusDetails || (err as any).errorDetails || (err as any).details;
  if (Array.isArray(details)) {
    for (const item of details) {
      if (item?.retryDelay) {
        const sec = Number.parseInt(String(item.retryDelay).replace('s', ''), 10);
        if (Number.isFinite(sec) && sec > 0) {
          return Math.min(60000, sec * 1000);
        }
      }
    }
  }

  return null;
}

/**
 * Calculates jittered exponential backoff delay for a given attempt.
 *
 * Formula: delay = baseDelay * 2^(attempt - 1)
 * Jitter: ±jitterFraction (e.g. ±20%)
 */
export function calculateCapacityRetryDelayMs(
  attempt: number,
  err?: unknown,
  options: CapacityRetryPolicyOptions = {}
): number {
  const providerSuggestedMs = extractProviderRetryAfterMs(err);
  if (providerSuggestedMs != null) {
    return providerSuggestedMs;
  }

  const base = options.baseDelayMs ?? DEFAULT_CAPACITY_RETRY_OPTIONS.baseDelayMs;
  const max = options.maxDelayMs ?? DEFAULT_CAPACITY_RETRY_OPTIONS.maxDelayMs;
  const jitterFrac = options.jitterFraction ?? DEFAULT_CAPACITY_RETRY_OPTIONS.jitterFraction;

  // Exponential backoff: attempt 1 -> base, attempt 2 -> base * 2, attempt 3 -> base * 4...
  const exponential = base * Math.pow(2, Math.max(0, attempt - 1));
  const capped = Math.min(max, exponential);

  // Apply deterministic-friendly random jitter within [1 - jitterFrac, 1 + jitterFrac]
  const jitterFactor = (1 - jitterFrac) + Math.random() * (jitterFrac * 2);
  const jittered = Math.round(capped * jitterFactor);

  return Math.max(1000, Math.min(max, jittered));
}
