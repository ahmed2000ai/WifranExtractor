/**
 * WIFRAN GLOBAL GEMINI API QUEUE & ADAPTIVE CONCURRENCY GOVERNOR
 *
 * Coordinates across all Gemini subsystems:
 * - B1 Full-Page Extraction
 * - Catalog AI Matching
 * - Targeted Metadata Vision
 * - Exception Recovery
 *
 * Defaults to strict sequential concurrency = 1 unless configured via
 * `setMaxConcurrency(n)` / `WIFRAN_GEMINI_CONCURRENCY` (bounded to supported
 * levels 1..10). Automatically backs down effective concurrency on transient
 * rate-limit / capacity / timeout errors (429 / 503 / 504 / DEADLINE_EXCEEDED)
 * and recovers gradually after sustained clean completions.
 */

export const DEFAULT_GEMINI_CONCURRENCY = 1;
export const ALLOWED_GEMINI_CONCURRENCY_LEVELS = [1, 3, 5, 8, 10] as const;

export interface QueueTelemetry {
  activeTask: string | null;
  activeStartTimeMs: number | null;
  activeTasksCount: number;
  activeTaskNames: string[];
  maxConcurrency: number;
  effectiveConcurrency: number;
  peakActiveCount: number;
  backdownEventsCount: number;
  consecutiveCleanCount: number;
  currentQueueLength: number;
  totalExecutedCalls: number;
  totalFailedCalls: number;
  totalWaitTimeMs: number;
}

interface QueuedItem<T> {
  id: string;
  taskName: string;
  enqueuedAt: number;
  executeFn: () => Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: any) => void;
  abortSignal?: AbortSignal;
}

export function normalizeGeminiConcurrency(value: unknown, fallback = DEFAULT_GEMINI_CONCURRENCY): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num < 1) return fallback;
  return Math.min(10, Math.max(1, Math.trunc(num)));
}

export function isTransientThrottleError(errOrMessage: unknown): boolean {
  const msg =
    typeof errOrMessage === 'string'
      ? errOrMessage
      : String((errOrMessage as any)?.message || errOrMessage || '');
  return /\b429\b|\b503\b|\b504\b|RESOURCE_EXHAUSTED|RATE_LIMIT|CAPACITY_UNAVAILABLE|UNAVAILABLE|DEADLINE_EXCEEDED|ETIMEDOUT|TIMEOUT|ECONNRESET/i.test(
    msg
  );
}

export class GlobalGeminiApiQueue {
  private queue: QueuedItem<any>[] = [];
  private activeTasks = new Map<string, { taskName: string; startedAt: number }>();
  private maxConcurrency: number;
  private effectiveConcurrency: number;
  private peakActiveCount = 0;
  private backdownEventsCount = 0;
  private consecutiveCleanCount = 0;
  private lastThrottleAtMs = 0;
  private throttleCooldownMs = 15_000;
  private totalExecutedCalls = 0;
  private totalFailedCalls = 0;
  private totalWaitTimeMs = 0;
  private callCounter = 0;

  constructor(options?: { maxConcurrency?: number; throttleCooldownMs?: number }) {
    const envVal = process.env.WIFRAN_GEMINI_CONCURRENCY;
    const initial = normalizeGeminiConcurrency(
      options?.maxConcurrency ?? (envVal ? Number(envVal) : DEFAULT_GEMINI_CONCURRENCY),
      DEFAULT_GEMINI_CONCURRENCY
    );
    this.maxConcurrency = initial;
    this.effectiveConcurrency = initial;
    if (typeof options?.throttleCooldownMs === 'number' && options.throttleCooldownMs >= 0) {
      this.throttleCooldownMs = options.throttleCooldownMs;
    }
  }

  public setMaxConcurrency(limit: number): number {
    const normalized = normalizeGeminiConcurrency(limit, DEFAULT_GEMINI_CONCURRENCY);
    this.maxConcurrency = normalized;
    this.effectiveConcurrency = Math.min(this.effectiveConcurrency, normalized);
    if (this.effectiveConcurrency < normalized && this.backdownEventsCount === 0) {
      this.effectiveConcurrency = normalized;
    }
    this.pumpQueue();
    return this.effectiveConcurrency;
  }

  public setThrottleCooldownMs(ms: number): void {
    this.throttleCooldownMs = Math.max(0, ms);
  }

  public getConcurrencyConfig(): { maxConcurrency: number; effectiveConcurrency: number } {
    return {
      maxConcurrency: this.maxConcurrency,
      effectiveConcurrency: this.effectiveConcurrency
    };
  }

  /**
   * Explicitly records an API outcome from providers returning structured error objects
   * (without throwing) so adaptive backdown/recovery stays accurate.
   */
  public reportOutcome(params: { ok: boolean; errorMessage?: string | null; retryAfterMs?: number | null }): void {
    if (params.ok) {
      this.consecutiveCleanCount++;
      const now = Date.now();
      const threshold = Math.max(3, this.effectiveConcurrency * 2);
      if (
        this.effectiveConcurrency < this.maxConcurrency &&
        this.consecutiveCleanCount >= threshold &&
        now - this.lastThrottleAtMs >= this.throttleCooldownMs
      ) {
        this.effectiveConcurrency = Math.min(this.maxConcurrency, this.effectiveConcurrency + 1);
        this.consecutiveCleanCount = 0;
        this.pumpQueue();
      }
      return;
    }
    if (params.errorMessage && isTransientThrottleError(params.errorMessage)) {
      this.triggerBackdown(params.retryAfterMs);
    }
  }

  private triggerBackdown(_retryAfterMs?: number | null): void {
    this.lastThrottleAtMs = Date.now();
    this.consecutiveCleanCount = 0;
    if (this.effectiveConcurrency > 1) {
      this.effectiveConcurrency = Math.max(1, Math.floor(this.effectiveConcurrency / 2));
      this.backdownEventsCount++;
    }
  }

  /**
   * Enqueues an asynchronous Gemini API operation subject to bounded adaptive concurrency.
   */
  public enqueue<T>(
    taskName: string,
    executeFn: () => Promise<T>,
    abortSignal?: AbortSignal
  ): Promise<T> {
    if (abortSignal?.aborted) {
      const err: any = new Error(`GEMINI_QUEUE_ABORTED: Task "${taskName}" was cancelled prior to execution.`);
      err.name = 'AbortError';
      return Promise.reject(err);
    }

    return new Promise<T>((resolve, reject) => {
      const id = `gemini_call_${++this.callCounter}_${Date.now()}`;
      const item: QueuedItem<T> = {
        id,
        taskName,
        enqueuedAt: Date.now(),
        executeFn,
        resolve,
        reject,
        abortSignal
      };

      if (abortSignal) {
        const onAbort = () => {
          abortSignal.removeEventListener('abort', onAbort);
          const idx = this.queue.findIndex((q) => q.id === id);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
            const err: any = new Error(`GEMINI_QUEUE_ABORTED: Task "${taskName}" was cancelled while waiting in queue.`);
            err.name = 'AbortError';
            reject(err);
          }
        };
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }

      this.queue.push(item);
      this.pumpQueue();
    });
  }

  private pumpQueue(): void {
    while (this.activeTasks.size < this.effectiveConcurrency && this.queue.length > 0) {
      const item = this.queue.shift()!;
      if (item.abortSignal?.aborted) {
        const err: any = new Error(
          `GEMINI_QUEUE_ABORTED: Task "${item.taskName}" was cancelled before execution started.`
        );
        err.name = 'AbortError';
        item.reject(err);
        continue;
      }

      const startedAt = Date.now();
      this.totalWaitTimeMs += startedAt - item.enqueuedAt;
      this.activeTasks.set(item.id, { taskName: item.taskName, startedAt });
      if (this.activeTasks.size > this.peakActiveCount) {
        this.peakActiveCount = this.activeTasks.size;
      }

      void this.runItem(item);
    }
  }

  private async runItem<T>(item: QueuedItem<T>): Promise<void> {
    try {
      const result = await item.executeFn();
      this.totalExecutedCalls++;
      // Auto-detect structured failure results with ok === false if returned cleanly
      const maybeRes = result as any;
      if (maybeRes && typeof maybeRes === 'object' && maybeRes.ok === false) {
        this.reportOutcome({
          ok: false,
          errorMessage: maybeRes.errorMessage || maybeRes.errorCode || null,
          retryAfterMs: maybeRes.retryAfterMs ?? null
        });
      } else {
        this.reportOutcome({ ok: true });
      }
      item.resolve(result);
    } catch (err) {
      this.totalFailedCalls++;
      this.reportOutcome({
        ok: false,
        errorMessage: (err as any)?.message || String(err),
        retryAfterMs: (err as any)?.retryAfterMs ?? null
      });
      item.reject(err);
    } finally {
      this.activeTasks.delete(item.id);
      this.pumpQueue();
    }
  }

  /**
   * Telemetry snapshot of queue state.
   */
  public getTelemetry(): QueueTelemetry {
    const firstActive = this.activeTasks.values().next().value as
      | { taskName: string; startedAt: number }
      | undefined;
    return {
      activeTask: firstActive?.taskName ?? null,
      activeStartTimeMs: firstActive?.startedAt ?? null,
      activeTasksCount: this.activeTasks.size,
      activeTaskNames: Array.from(this.activeTasks.values()).map((t) => t.taskName),
      maxConcurrency: this.maxConcurrency,
      effectiveConcurrency: this.effectiveConcurrency,
      peakActiveCount: this.peakActiveCount,
      backdownEventsCount: this.backdownEventsCount,
      consecutiveCleanCount: this.consecutiveCleanCount,
      currentQueueLength: this.queue.length,
      totalExecutedCalls: this.totalExecutedCalls,
      totalFailedCalls: this.totalFailedCalls,
      totalWaitTimeMs: this.totalWaitTimeMs
    };
  }

  /**
   * Checks whether any Gemini call is currently executing or queued.
   */
  public isBusy(): boolean {
    return this.activeTasks.size > 0 || this.queue.length > 0;
  }

  /**
   * Clears pending queue and resets adaptive state (e.g. on emergency operator shutdown / test reset).
   */
  public resetQueue(reason = 'QUEUE_RESET', options?: { maxConcurrency?: number }): void {
    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      const err: any = new Error(`GEMINI_QUEUE_CANCELLED: ${reason}`);
      err.name = 'AbortError';
      item.reject(err);
    }
    this.activeTasks.clear();
    if (options?.maxConcurrency !== undefined) {
      this.maxConcurrency = normalizeGeminiConcurrency(options.maxConcurrency, DEFAULT_GEMINI_CONCURRENCY);
    }
    this.effectiveConcurrency = this.maxConcurrency;
    this.consecutiveCleanCount = 0;
    this.backdownEventsCount = 0;
    this.peakActiveCount = 0;
    this.lastThrottleAtMs = 0;
  }
}

export const globalGeminiApiQueue = new GlobalGeminiApiQueue();
