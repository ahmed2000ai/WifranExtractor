import { describe, it, expect, beforeEach } from 'vitest';
import {
  getAutomaticB1ModelKey,
  getAutomaticB1ModelOption,
  resolveB1ModelConfig,
  B1_MODEL_OPTIONS
} from '../../../shared/utils/b1ModelSelection';
import { GlobalGeminiApiQueue } from '../globalGeminiApiQueue';
import { getGeminiClient, isVertexAiConfigured } from '../geminiClient';

describe('B1 Model Selection & Asia/Riyadh Schedule', () => {
  it('exposes the 4 supported model options', () => {
    const keys = Object.keys(B1_MODEL_OPTIONS);
    expect(keys.length).toBe(4);
    expect(keys).toEqual([
      'gemini-3.8-flash:MEDIUM',
      'gemini-3.8-flash:HIGH',
      'gemini-4-hydrogen:MEDIUM',
      'gemini-4-hydrogen:HIGH'
    ]);
  });

  it('selects Gemini 3.8 Flash Medium prior to 2027-01-01 in Asia/Riyadh', () => {
    // 2026-11-22 12:00:00 UTC
    const date2026 = new Date('2026-11-22T12:00:00Z');
    expect(getAutomaticB1ModelKey(date2026)).toBe('gemini-3.8-flash:MEDIUM');

    const opt = getAutomaticB1ModelOption(date2026);
    expect(opt.model).toBe('gemini-3.8-flash');
    expect(opt.thinkingLevel).toBe('MEDIUM');
    expect(opt.tier).toBe('flex');
    expect(opt.provider).toBe('vertex_ai');
    expect(opt.fallbackProvider).toBeUndefined();
  });

  it('selects Gemini 4 Hydrogen Medium on or after 2027-01-01 in Asia/Riyadh', () => {
    // 2027-01-01 00:01:00 in Riyadh (2026-12-31 21:01:00 UTC)
    const date2027 = new Date('2026-12-31T21:05:00Z');
    expect(getAutomaticB1ModelKey(date2027)).toBe('gemini-4-hydrogen:MEDIUM');

    const opt = getAutomaticB1ModelOption(date2027);
    expect(opt.model).toBe('gemini-4-hydrogen');
    expect(opt.thinkingLevel).toBe('MEDIUM');
    expect(opt.tier).toBe('flex');
    expect(opt.provider).toBe('vertex_ai');
    expect(opt.fallbackProvider).toBeUndefined();
  });

  it('honors explicit user selection regardless of the date', () => {
    const date2026 = new Date('2026-11-22T12:00:00Z');
    const resolvedHydrogen = resolveB1ModelConfig('gemini-4-hydrogen:HIGH', date2026);
    expect(resolvedHydrogen.key).toBe('gemini-4-hydrogen:HIGH');
    expect(resolvedHydrogen.model).toBe('gemini-4-hydrogen');
    expect(resolvedHydrogen.thinkingLevel).toBe('HIGH');

    const date2027 = new Date('2027-05-01T12:00:00Z');
    const resolvedFlash = resolveB1ModelConfig('gemini-3.8-flash:HIGH', date2027);
    expect(resolvedFlash.key).toBe('gemini-3.8-flash:HIGH');
    expect(resolvedFlash.model).toBe('gemini-3.8-flash');
  });
});

describe('Global Gemini API Sequential Queue (Concurrency = 1)', () => {
  let queue: GlobalGeminiApiQueue;

  beforeEach(() => {
    queue = new GlobalGeminiApiQueue();
  });

  it('strictly enforces at most 1 active concurrent call and processes FIFO', async () => {
    let activeCalls = 0;
    let maxConcurrent = 0;
    const executionOrder: string[] = [];

    const createTask = (name: string, durationMs: number) => {
      return () =>
        queue.enqueue(name, async () => {
          activeCalls++;
          maxConcurrent = Math.max(maxConcurrent, activeCalls);
          await new Promise((resolve) => setTimeout(resolve, durationMs));
          executionOrder.push(name);
          activeCalls--;
          return name;
        });
    };

    const p1 = createTask('task1', 40)();
    const p2 = createTask('task2', 20)();
    const p3 = createTask('task3', 10)();

    const results = await Promise.all([p1, p2, p3]);

    expect(results).toEqual(['task1', 'task2', 'task3']);
    expect(executionOrder).toEqual(['task1', 'task2', 'task3']);
    expect(maxConcurrent).toBe(1);
    expect(queue.getTelemetry().totalExecutedCalls).toBe(3);
  });

  it('rejects queued task cleanly when abortSignal is triggered', async () => {
    const controller = new AbortController();

    // Start a blocking task
    const p1 = queue.enqueue('blocking_task', async () => {
      await new Promise((r) => setTimeout(r, 50));
      return 'done';
    });

    // Enqueue a task that will be aborted while waiting
    const p2 = queue.enqueue(
      'aborted_task',
      async () => {
        return 'should_not_run';
      },
      controller.signal
    );

    // Abort p2 while p1 is running
    controller.abort();

    await expect(p2).rejects.toThrow('GEMINI_QUEUE_ABORTED');
    const res1 = await p1;
    expect(res1).toBe('done');
  });
});

describe('Dual-Provider Resolution & Vertex AI Verification', () => {
  it('verifies Vertex AI configuration helper returns boolean', () => {
    expect(typeof isVertexAiConfigured()).toBe('boolean');
  });

  it('resolves Vertex AI client or throws descriptive error when credentials missing', () => {
    if (isVertexAiConfigured()) {
      const client = getGeminiClient('vertex_ai');
      expect(client).toBeDefined();
    } else {
      expect(() => getGeminiClient('vertex_ai')).toThrow(/VERTEX_AI_NOT_CONFIGURED/);
    }
  });
});
