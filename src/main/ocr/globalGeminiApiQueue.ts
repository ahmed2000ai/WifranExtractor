/**
 * WIFRAN GLOBAL GEMINI API QUEUE & EXECUTION GOVERNOR
 *
 * Strictly enforces that across all Extractor subsystems:
 * - B1 Full-Page Extraction
 * - Catalog AI Matching
 * - Targeted Metadata Vision
 * - Exception Recovery
 *
 * At most ONE (1) Gemini API request is active at any given time.
 * If a call is in flight, subsequent requests wait in a strictly ordered FIFO queue.
 * Supports cancellation, monotonic latency tracking, and queue telemetry.
 */

export interface QueueTelemetry {
  activeTask: string | null;
  activeStartTimeMs: number | null;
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

export class GlobalGeminiApiQueue {
  private queue: QueuedItem<any>[] = [];
  private isProcessing = false;
  private currentActiveTask: string | null = null;
  private currentActiveStartTimeMs: number | null = null;
  private totalExecutedCalls = 0;
  private totalFailedCalls = 0;
  private totalWaitTimeMs = 0;
  private callCounter = 0;

  /**
   * Enqueues an asynchronous Gemini API operation to be executed sequentially.
   * Concurrency is strictly bounded to 1.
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
      this.processNext();
    });
  }

  private async processNext(): Promise<void> {
    if (this.isProcessing) {
      return;
    }
    if (this.queue.length === 0) {
      this.currentActiveTask = null;
      this.currentActiveStartTimeMs = null;
      return;
    }

    this.isProcessing = true;
    const item = this.queue.shift()!;

    // Check if aborted while in queue
    if (item.abortSignal?.aborted) {
      const err: any = new Error(
        `GEMINI_QUEUE_ABORTED: Task "${item.taskName}" was cancelled before execution started.`
      );
      err.name = 'AbortError';
      item.reject(err);
      this.isProcessing = false;
      this.processNext();
      return;
    }

    const waitDurationMs = Date.now() - item.enqueuedAt;
    this.totalWaitTimeMs += waitDurationMs;
    this.currentActiveTask = item.taskName;
    this.currentActiveStartTimeMs = Date.now();

    try {
      const result = await item.executeFn();
      this.totalExecutedCalls++;
      item.resolve(result);
    } catch (err) {
      this.totalFailedCalls++;
      item.reject(err);
    } finally {
      this.currentActiveTask = null;
      this.currentActiveStartTimeMs = null;
      this.isProcessing = false;
      this.processNext();
    }
  }

  /**
   * Telemetry snapshot of queue state.
   */
  public getTelemetry(): QueueTelemetry {
    return {
      activeTask: this.currentActiveTask,
      activeStartTimeMs: this.currentActiveStartTimeMs,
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
    return this.isProcessing || this.queue.length > 0;
  }

  /**
   * Clears pending queue (e.g. on emergency operator shutdown / test reset).
   */
  public resetQueue(reason = 'QUEUE_RESET'): void {
    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      const err: any = new Error(`GEMINI_QUEUE_CANCELLED: ${reason}`);
      err.name = 'AbortError';
      item.reject(err);
    }
    this.isProcessing = false;
    this.currentActiveTask = null;
    this.currentActiveStartTimeMs = null;
  }
}

export const globalGeminiApiQueue = new GlobalGeminiApiQueue();
