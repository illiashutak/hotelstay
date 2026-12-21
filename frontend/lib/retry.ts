/**
 * Repeats an operation whose result is not known: exponential backoff with full jitter, a pause
 * not shorter than Retry-After, and a limit on the number of attempts and on the whole wait.
 */

export interface RetryPolicy {
  attempts: number;
  baseMs: number;
  maxDelayMs: number;
  /** The whole time the user may wait, with the attempts themselves. */
  totalMs: number;
  attemptTimeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  now: () => number;
}

export const DEFAULT_POLICY: RetryPolicy = {
  attempts: 5,
  baseMs: 500,
  maxDelayMs: 8000,
  totalMs: 30_000,
  attemptTimeoutMs: 10_000,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: Math.random,
  now: Date.now,
};

/** The pause before attempt `next` (2, 3, ...). */
export function backoffMs(next: number, retryAfterMs: number, policy: RetryPolicy): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseMs * 2 ** (next - 2));
  return Math.max(retryAfterMs, policy.random() * ceiling);
}

/**
 * `retryAfterMs` answers, for a failure, the shortest pause before a repeat, or undefined when
 * a repeat makes no sense. The last failure is thrown when the limits are reached; `gaveUp`
 * turns it into the error to report.
 */
export async function withRetries<T>(
  attempt: (signal: AbortSignal) => Promise<T>,
  retryAfterMs: (error: unknown) => number | undefined,
  gaveUp: (error: unknown) => Error,
  policy: RetryPolicy = DEFAULT_POLICY,
): Promise<T> {
  const deadline = policy.now() + policy.totalMs;
  for (let number = 1; ; number += 1) {
    const left = Math.max(1, deadline - policy.now());
    try {
      return await attempt(AbortSignal.timeout(Math.min(policy.attemptTimeoutMs, left)));
    } catch (error) {
      const minimum = retryAfterMs(error);
      if (minimum === undefined) {
        throw error;
      }
      const pause = backoffMs(number + 1, minimum, policy);
      if (number >= policy.attempts || policy.now() + pause >= deadline) {
        throw gaveUp(error);
      }
      await policy.sleep(pause);
    }
  }
}
