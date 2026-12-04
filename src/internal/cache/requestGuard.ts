export type RequestPriority = "foreground" | "background";

export interface RequestGuardOptions {
  maxConcurrent?: number;
  maxBackgroundConcurrent?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
}

interface QueuedTask {
  priority: RequestPriority;
  run: () => void;
}

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_MAX_BACKGROUND_CONCURRENT = 2;
const DEFAULT_BASE_BACKOFF_MS = 5_000;
const DEFAULT_MAX_BACKOFF_MS = 120_000;

export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : null;
  }

  const targetMs = Date.parse(trimmed);
  if (Number.isNaN(targetMs)) return null;
  return Math.max(0, targetMs - nowMs);
}

/**
 * Coordinates aggregate API traffic across the data source:
 * - In-flight promise deduplication by key
 * - Global and background-only concurrency limits (foreground jumps ahead of background)
 * - Shared 429 / 503 circuit-breaker cooldown with Retry-After + exponential backoff
 */
export class RequestGuard {
  private maxConcurrent: number;
  private maxBackgroundConcurrent: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly now: () => number;

  private activeTotal = 0;
  private activeBackground = 0;
  private readonly queue: QueuedTask[] = [];
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private rateLimitedUntilMs = 0;
  private consecutiveRateLimits = 0;

  constructor(options: RequestGuardOptions = {}) {
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.maxBackgroundConcurrent = Math.max(
      1,
      Math.min(this.maxConcurrent, options.maxBackgroundConcurrent ?? DEFAULT_MAX_BACKGROUND_CONCURRENT),
    );
    this.baseBackoffMs = Math.max(500, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.now = options.now ?? (() => Date.now());
  }

  setLimits(maxConcurrent: number, maxBackgroundConcurrent: number): void {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.maxBackgroundConcurrent = Math.max(1, Math.min(this.maxConcurrent, maxBackgroundConcurrent));
    this.drainQueue();
  }

  setLowPowerMode(enabled: boolean): void {
    if (enabled) {
      this.setLimits(2, 1);
    } else {
      this.setLimits(DEFAULT_MAX_CONCURRENT, DEFAULT_MAX_BACKGROUND_CONCURRENT);
    }
  }

  isRateLimited(): boolean {
    return this.getRateLimitRemainingMs() > 0;
  }

  getRateLimitRemainingMs(): number {
    return Math.max(0, this.rateLimitedUntilMs - this.now());
  }

  recordRateLimit(retryAfterHeaderOrMs?: string | number | null): number {
    const nowMs = this.now();
    this.consecutiveRateLimits += 1;

    let delayMs: number | null = null;
    if (typeof retryAfterHeaderOrMs === "number" && Number.isFinite(retryAfterHeaderOrMs) && retryAfterHeaderOrMs >= 0) {
      delayMs = retryAfterHeaderOrMs;
    } else if (typeof retryAfterHeaderOrMs === "string") {
      delayMs = parseRetryAfterMs(retryAfterHeaderOrMs, nowMs);
    }

    if (delayMs === null) {
      const exponent = Math.min(6, this.consecutiveRateLimits - 1);
      delayMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * (3 ** exponent));
    } else {
      delayMs = Math.min(this.maxBackoffMs, Math.max(this.baseBackoffMs, delayMs));
    }

    this.rateLimitedUntilMs = Math.max(this.rateLimitedUntilMs, nowMs + delayMs);
    return this.rateLimitedUntilMs - nowMs;
  }

  recordSuccess(): void {
    this.consecutiveRateLimits = 0;
    this.rateLimitedUntilMs = 0;
  }

  getInFlightCount(): number {
    return this.inFlight.size;
  }

  getActiveCounts(): { total: number; background: number; queued: number } {
    return {
      total: this.activeTotal,
      background: this.activeBackground,
      queued: this.queue.length,
    };
  }

  /**
   * Deduplicates concurrent callers for `dedupeKey` without consuming a transport concurrency
   * slot. Use this around multi-request logical operations (e.g. paginated playlist loads or
   * library syncs) while individual network dispatches acquire transport slots via `schedule`.
   */
  dedupe<T>(dedupeKey: string, task: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(dedupeKey) as Promise<T> | undefined;
    if (existing) {
      return existing;
    }

    let promise: Promise<T>;
    try {
      promise = Promise.resolve(task());
    } catch (error) {
      promise = Promise.reject(error);
    }
    const tracked = promise.finally(() => {
      this.inFlight.delete(dedupeKey);
    });
    this.inFlight.set(dedupeKey, tracked);
    return tracked;
  }

  /**
   * Acquires a foreground/background concurrency slot at the network-dispatch boundary without
   * key deduplication (for individual HTTP fetches, retries, and continuation pages).
   */
  schedule<T>(task: () => Promise<T>, options: { priority?: RequestPriority } = {}): Promise<T> {
    const priority: RequestPriority = options.priority ?? "foreground";
    return this.enqueue(priority, task);
  }

  /**
   * Deduplicates concurrent callers for `dedupeKey` and schedules execution under the
   * foreground/background concurrency caps.
   */
  run<T>(
    dedupeKey: string,
    task: () => Promise<T>,
    options: { priority?: RequestPriority } = {},
  ): Promise<T> {
    return this.dedupe(dedupeKey, () => this.schedule(task, options));
  }

  reset(): void {
    this.rateLimitedUntilMs = 0;
    this.consecutiveRateLimits = 0;
  }

  private enqueue<T>(priority: RequestPriority, task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const execute = () => {
        this.activeTotal += 1;
        if (priority === "background") {
          this.activeBackground += 1;
        }
        const release = () => {
          this.activeTotal -= 1;
          if (priority === "background") {
            this.activeBackground -= 1;
          }
          this.drainQueue();
        };

        let taskPromise: Promise<T>;
        try {
          taskPromise = Promise.resolve(task());
        } catch (error) {
          taskPromise = Promise.reject(error);
        }

        taskPromise.then(
          (value) => {
            release();
            resolve(value);
          },
          (error) => {
            release();
            reject(error);
          },
        );
      };

      if (this.canStart(priority)) {
        execute();
        return;
      }

      const queued: QueuedTask = { priority, run: execute };
      if (priority === "foreground") {
        // Keep foreground interactions ahead of queued background SWR refreshes.
        const firstBackgroundIdx = this.queue.findIndex((item) => item.priority === "background");
        if (firstBackgroundIdx === -1) {
          this.queue.push(queued);
        } else {
          this.queue.splice(firstBackgroundIdx, 0, queued);
        }
      } else {
        this.queue.push(queued);
      }
    });
  }

  private canStart(priority: RequestPriority): boolean {
    if (this.activeTotal >= this.maxConcurrent) return false;
    if (priority === "background" && this.activeBackground >= this.maxBackgroundConcurrent) {
      return false;
    }
    return true;
  }

  private drainQueue(): void {
    let idx = 0;
    while (idx < this.queue.length && this.activeTotal < this.maxConcurrent) {
      const candidate = this.queue[idx];
      if (!this.canStart(candidate.priority)) {
        idx += 1;
        continue;
      }
      this.queue.splice(idx, 1);
      candidate.run();
    }
  }
}

export const youtubeRequestGuard = new RequestGuard();
