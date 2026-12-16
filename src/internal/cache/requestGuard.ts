export type RequestPriority = "foreground" | "background";

export class RateLimitCooldownError extends Error {
  readonly remainingMs: number;

  constructor(remainingMs: number) {
    super(`YouTube request guard is rate-limited for ${remainingMs}ms.`);
    this.name = "RateLimitCooldownError";
    this.remainingMs = remainingMs;
  }
}

export interface RequestGuardOptions {
  maxConcurrent?: number;
  maxBackgroundConcurrent?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface QueuedTask {
  priority: RequestPriority;
  run: () => void;
  reject: (reason?: unknown) => void;
  signal?: AbortSignal;
  abortListener?: () => void;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
}

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_MAX_BACKGROUND_CONCURRENT = 2;
const DEFAULT_BASE_BACKOFF_MS = 5_000;
const DEFAULT_MAX_BACKOFF_MS = 120_000;
/** WebView/Node `setTimeout` uses a signed 32-bit int; larger delays overflow and fire at 0ms. */
export const MAX_TIMEOUT_CHUNK_MS = 0x7fff_ffff;
const MAX_RETRY_AFTER_MS = 365 * 24 * 60 * 60 * 1_000;

export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    const ms = seconds * 1_000;
    if (!Number.isFinite(seconds) || !Number.isFinite(ms) || ms < 0) {
      return null;
    }
    return Math.min(ms, MAX_RETRY_AFTER_MS);
  }

  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return null;
  return Math.min(Math.max(0, targetMs - nowMs), MAX_RETRY_AFTER_MS);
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
  private readonly setTimer: (callback: () => void, delayMs: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  private activeTotal = 0;
  private activeBackground = 0;
  private activeBackgroundOps = 0;
  private readonly queue: QueuedTask[] = [];
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private rateLimitedUntilMs = 0;
  private consecutiveRateLimits = 0;
  private cooldownTimer: unknown | null = null;
  private readonly rateLimitListeners = new Set<() => void>();

  constructor(options: RequestGuardOptions = {}) {
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.maxBackgroundConcurrent = Math.max(
      1,
      Math.min(this.maxConcurrent, options.maxBackgroundConcurrent ?? DEFAULT_MAX_BACKGROUND_CONCURRENT),
    );
    this.baseBackoffMs = Math.max(500, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? ((cb, ms) => globalThis.setTimeout(cb, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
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

  subscribeRateLimit(listener: () => void): () => void {
    this.rateLimitListeners.add(listener);
    const remaining = this.getRateLimitRemainingMs();
    if (remaining > 0 && this.cooldownTimer === null) {
      this.scheduleCooldownDrain(remaining);
    }
    return () => {
      this.rateLimitListeners.delete(listener);
      if (this.rateLimitListeners.size === 0 && this.queue.length === 0) {
        this.clearCooldownTimer();
      }
    };
  }

  private notifyRateLimitListeners(): void {
    for (const listener of [...this.rateLimitListeners]) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors.
      }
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

    if (delayMs === null || !Number.isFinite(delayMs) || delayMs < 0) {
      const exponent = Math.min(6, this.consecutiveRateLimits - 1);
      delayMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * (3 ** exponent));
    } else {
      // Honor server-directed Retry-After (bounded against numeric overflow) even past maxBackoffMs.
      delayMs = Math.min(MAX_RETRY_AFTER_MS, Math.max(this.baseBackoffMs, delayMs));
    }

    this.rateLimitedUntilMs = Math.max(this.rateLimitedUntilMs, nowMs + delayMs);
    const remainingMs = this.rateLimitedUntilMs - nowMs;

    // Drop any queued background refreshes immediately instead of holding stale bursts in memory.
    for (let idx = this.queue.length - 1; idx >= 0; idx -= 1) {
      if (this.queue[idx].priority === "background") {
        const [dropped] = this.queue.splice(idx, 1);
        if (dropped.signal && dropped.abortListener) {
          dropped.signal.removeEventListener("abort", dropped.abortListener);
        }
        dropped.reject(new RateLimitCooldownError(remainingMs));
      }
    }

    this.scheduleCooldownDrain(remainingMs);
    this.notifyRateLimitListeners();
    return remainingMs;
  }

  recordSuccess(): void {
    // An older in-flight request finishing after a peer received 429/503 must not lift cooldown.
    if (this.isRateLimited()) {
      return;
    }
    const hadRateLimit = this.consecutiveRateLimits > 0 || this.rateLimitedUntilMs > 0;
    this.consecutiveRateLimits = 0;
    this.rateLimitedUntilMs = 0;
    this.clearCooldownTimer();
    this.drainQueue();
    if (hadRateLimit) {
      this.notifyRateLimitListeners();
    }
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
   * Deduplicates and limits concurrent multi-request background SWR refreshes without occupying
   * a transport slot (avoiding nested deadlock when inner `tauriFetch` calls `schedule`).
   * Returns `null` immediately when rate-limited or at background capacity.
   */
  runBackgroundRefresh<T>(
    dedupeKey: string,
    task: () => Promise<T>,
  ): Promise<T | null> {
    const existing = this.inFlight.get(dedupeKey) as Promise<T | null> | undefined;
    if (existing) {
      return existing;
    }
    if (this.isRateLimited() || this.activeBackgroundOps >= this.maxBackgroundConcurrent) {
      return Promise.resolve(null);
    }

    this.activeBackgroundOps += 1;
    return this.dedupe(dedupeKey, () => task()).finally(() => {
      this.activeBackgroundOps -= 1;
    });
  }

  /**
   * Acquires a foreground/background concurrency slot at the network-dispatch boundary without
   * key deduplication (for individual HTTP fetches, retries, and continuation pages).
   */
  schedule<T>(
    task: () => Promise<T>,
    options: { priority?: RequestPriority; waitOnRateLimit?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (options.signal?.aborted) {
      return Promise.reject(abortReason(options.signal));
    }
    const priority: RequestPriority = options.priority ?? "foreground";
    const remainingMs = this.getRateLimitRemainingMs();
    if (remainingMs > 0) {
      if (priority === "background" || options.waitOnRateLimit === false) {
        return Promise.reject(new RateLimitCooldownError(remainingMs));
      }
    }
    return this.enqueue(priority, task, options.signal);
  }

  /**
   * Deduplicates concurrent callers for `dedupeKey` and schedules execution under the
   * foreground/background concurrency caps.
   */
  run<T>(
    dedupeKey: string,
    task: () => Promise<T>,
    options: { priority?: RequestPriority; waitOnRateLimit?: boolean } = {},
  ): Promise<T> {
    return this.dedupe(dedupeKey, () => this.schedule(task, options));
  }

  reset(): void {
    const hadRateLimit = this.consecutiveRateLimits > 0 || this.rateLimitedUntilMs > 0;
    this.rateLimitedUntilMs = 0;
    this.consecutiveRateLimits = 0;
    this.clearCooldownTimer();
    this.drainQueue();
    if (hadRateLimit) {
      this.notifyRateLimitListeners();
    }
  }

  /** Exposed so deterministic clock tests can flush deferred tasks after advancing `now()`. */
  flushCooldownIfReady(): void {
    if (!this.isRateLimited()) {
      const hadRateLimit = this.consecutiveRateLimits > 0 || this.rateLimitedUntilMs > 0;
      this.rateLimitedUntilMs = 0;
      this.clearCooldownTimer();
      this.drainQueue();
      if (hadRateLimit) {
        this.notifyRateLimitListeners();
      }
    }
  }

  private enqueue<T>(priority: RequestPriority, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortReason(signal));
        return;
      }

      let queuedTask: QueuedTask | null = null;
      const execute = () => {
        if (queuedTask?.abortListener) {
          signal?.removeEventListener("abort", queuedTask.abortListener);
        }
        if (signal?.aborted) {
          reject(abortReason(signal));
          return;
        }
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

      const queued: QueuedTask = { priority, run: execute, reject, signal };
      queuedTask = queued;
      if (signal) {
        queued.abortListener = () => {
          const queuedIndex = this.queue.indexOf(queued);
          if (queuedIndex === -1) return;
          this.queue.splice(queuedIndex, 1);
          signal.removeEventListener("abort", queued.abortListener!);
          reject(abortReason(signal));
          if (this.queue.length === 0 && this.rateLimitListeners.size === 0) {
            this.clearCooldownTimer();
          }
        };
        signal.addEventListener("abort", queued.abortListener, { once: true });
      }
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

      const remainingMs = this.getRateLimitRemainingMs();
      if (remainingMs > 0) {
        this.scheduleCooldownDrain(remainingMs);
      }
    });
  }

  private canStart(priority: RequestPriority): boolean {
    if (this.isRateLimited()) return false;
    if (this.activeTotal >= this.maxConcurrent) return false;
    if (priority === "background" && this.activeBackground >= this.maxBackgroundConcurrent) {
      return false;
    }
    return true;
  }

  private scheduleCooldownDrain(delayMs: number): void {
    this.clearCooldownTimer();
    if (
      (this.queue.length === 0 && this.rateLimitListeners.size === 0)
      || !Number.isFinite(delayMs)
      || delayMs <= 0
    ) {
      return;
    }
    const chunkMs = Math.min(Math.max(1, Math.ceil(delayMs)), MAX_TIMEOUT_CHUNK_MS);
    this.cooldownTimer = this.setTimer(() => {
      this.cooldownTimer = null;
      const remaining = this.getRateLimitRemainingMs();
      if (remaining > 0) {
        this.scheduleCooldownDrain(remaining);
        return;
      }
      this.drainQueue();
      this.notifyRateLimitListeners();
    }, chunkMs);
  }

  private clearCooldownTimer(): void {
    if (this.cooldownTimer !== null) {
      this.clearTimer(this.cooldownTimer);
      this.cooldownTimer = null;
    }
  }

  private drainQueue(): void {
    if (this.isRateLimited()) return;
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
    if (this.queue.length === 0) {
      this.clearCooldownTimer();
    }
  }
}

export const youtubeRequestGuard = new RequestGuard();
