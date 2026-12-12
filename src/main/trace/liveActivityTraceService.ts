import fs from 'fs';
import path from 'path';
import { BrowserWindow } from 'electron';
import { resolveOperationalRootDir, assertSafeOperationalWritePath } from '../config/operationalPaths';

export type TraceCategory =
  | 'workflow'
  | 'render'
  | 'queue'
  | 'api'
  | 'crop'
  | 'recovery'
  | 'matching'
  | 'cache'
  | 'error';

export type TraceStatus = 'info' | 'running' | 'success' | 'warning' | 'error';

export interface LiveTraceEvent {
  id: string;
  timestamp: string;
  batchId: string;
  leafletId?: string;
  pageNumber?: number | null;
  category: TraceCategory;
  eventType: string;
  status: TraceStatus;
  durationMs?: number;
  message: string;
  details?: Record<string, any>;
}

export interface RecordLiveTraceEventInput {
  batchId: string;
  leafletId?: string;
  pageNumber?: number | null;
  category: TraceCategory;
  eventType: string;
  status?: TraceStatus;
  durationMs?: number;
  message: string;
  details?: Record<string, any>;
}

const MAX_IN_MEMORY_EVENTS = 2000;
const SENSITIVE_KEY_REGEX = /(key|secret|token|auth|password|credential|bearer)/i;
const BINARY_KEY_REGEX = /(data|base64|inlinedata|bytes|buffer)/i;

/**
 * Explicit allowlist of legitimate numerical token-usage & output-limit fields
 * that must never be redacted as credentials.
 */
const NUMERICAL_TOKEN_ALLOWLIST = new Set([
  'prompttokens',
  'outputtokens',
  'responsetokens',
  'thinkingtokens',
  'cachedtokens',
  'cachedinputtokens',
  'totaltokens',
  'prompttokencount',
  'candidatestokencount',
  'responsetokencount',
  'thoughtstokencount',
  'thinkingtokencount',
  'cachedcontenttokencount',
  'totaltokencount',
  'tokencount',
  'maxoutputtokens',
  'requestedmaxoutputtokens',
  'effectivemaxoutputtokens',
  'knownmaxoutputtokens',
  'attemptmaxoutputtokens',
  'totalinputtokens',
  'totaloutputtokens',
  'totalthinkingtokens',
  'totalcachedinputtokens'
]);

const TOKEN_DETAIL_ARRAY_ALLOWLIST = new Set([
  'prompttokensdetails',
  'candidatestokensdetails',
  'cachetokensdetails'
]);

/**
 * Strips sensitive keys (API credentials, bearer tokens) and bulky base64 data
 * while preserving allowlisted numerical token statistics so trace records remain
 * accurate, lightweight, leak-free, and safe for operator display.
 */
export function sanitizeTraceDetails(obj: any, depth = 0): any {
  if (depth > 5 || obj == null) return obj;
  if (typeof obj === 'string') {
    if (obj.startsWith('data:image') || (obj.length > 512 && /^[A-Za-z0-9+/=]+$/.test(obj.slice(0, 100)))) {
      return `[BASE64_DATA: ${obj.length} bytes]`;
    }
    return obj.length > 1000 ? `${obj.slice(0, 1000)}... [truncated]` : obj;
  }
  if (typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    return obj.slice(0, 20).map((item) => sanitizeTraceDetails(item, depth + 1));
  }

  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    const keyLower = k.toLowerCase();
    if (NUMERICAL_TOKEN_ALLOWLIST.has(keyLower) && (typeof v === 'number' || v == null)) {
      clean[k] = v;
    } else if (TOKEN_DETAIL_ARRAY_ALLOWLIST.has(keyLower) && Array.isArray(v)) {
      clean[k] = sanitizeTraceDetails(v, depth + 1);
    } else if (SENSITIVE_KEY_REGEX.test(k)) {
      clean[k] = '[REDACTED_CREDENTIAL]';
    } else if (BINARY_KEY_REGEX.test(k) && typeof v === 'string' && v.length > 100) {
      clean[k] = `[BINARY_PAYLOAD: ${v.length} bytes]`;
    } else {
      clean[k] = sanitizeTraceDetails(v, depth + 1);
    }
  }
  return clean;
}

export class LiveActivityTraceService {
  private inMemoryEvents = new Map<string, LiveTraceEvent[]>();
  private seqCounter = 0;
  private batchesBaseDir: string;

  constructor(customBatchesBaseDir?: string) {
    if (customBatchesBaseDir) {
      assertSafeOperationalWritePath(customBatchesBaseDir, 'trace-batches-dir');
    }
    this.batchesBaseDir =
      customBatchesBaseDir ||
      resolveOperationalRootDir('batches');
  }

  public setBatchesBaseDir(dir: string): void {
    assertSafeOperationalWritePath(dir, 'trace-batches-dir');
    this.batchesBaseDir = dir;
  }

  public getBatchesBaseDir(): string {
    return this.batchesBaseDir;
  }

  private getTraceFilePath(batchId: string): string {
    return path.join(this.batchesBaseDir, batchId, 'live-activity-trace.jsonl');
  }

  /**
   * Records a new live activity trace event, persists it to disk, stores it in the
   * bounded in-memory buffer, and broadcasts it to all active Electron renderer windows.
   */
  public record(input: RecordLiveTraceEventInput): LiveTraceEvent {
    const timestamp = new Date().toISOString();
    const id = `trace_${Date.now()}_${++this.seqCounter}`;
    const sanitizedDetails = input.details ? sanitizeTraceDetails(input.details) : undefined;

    const event: LiveTraceEvent = {
      id,
      timestamp,
      batchId: input.batchId,
      ...(input.leafletId ? { leafletId: input.leafletId } : {}),
      ...(input.pageNumber !== undefined ? { pageNumber: input.pageNumber } : {}),
      category: input.category,
      eventType: input.eventType,
      status: input.status || 'info',
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      message: input.message,
      ...(sanitizedDetails ? { details: sanitizedDetails } : {})
    };

    // 1. Maintain in-memory ring buffer
    let list = this.inMemoryEvents.get(input.batchId);
    if (!list) {
      list = [];
      this.inMemoryEvents.set(input.batchId, list);
    }
    list.push(event);
    if (list.length > MAX_IN_MEMORY_EVENTS) {
      list.splice(0, list.length - MAX_IN_MEMORY_EVENTS);
    }

    // 2. Persist append-only to live-activity-trace.jsonl on disk
    try {
      const traceFile = this.getTraceFilePath(input.batchId);
      const traceDir = path.dirname(traceFile);
      if (fs.existsSync(traceDir)) {
        fs.appendFileSync(traceFile, JSON.stringify(event) + '\n', 'utf8');
      }
    } catch {
      // Non-fatal logging safeguard
    }

    // 3. Broadcast to all open BrowserWindow webContents
    try {
      const windows = BrowserWindow.getAllWindows();
      for (const win of windows) {
        if (!win.isDestroyed()) {
          win.webContents.send('batch:trace-event', event);
        }
      }
    } catch {
      // Safe fallback if called outside Electron browser context (e.g. CLI or tests)
    }

    return event;
  }

  /**
   * Retrieves events for a batch, combining disk records with in-memory buffer.
   */
  public getEvents(batchId: string, limit?: number): LiveTraceEvent[] {
    const traceFile = this.getTraceFilePath(batchId);
    if (fs.existsSync(traceFile)) {
      try {
        const lines = fs
          .readFileSync(traceFile, 'utf8')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        const parsed: LiveTraceEvent[] = [];
        for (const line of lines) {
          try {
            parsed.push(JSON.parse(line));
          } catch {
            // Skip corrupted line
          }
        }
        const memList = this.inMemoryEvents.get(batchId) || [];
        if (memList.length > 0) {
          const seenIds = new Set(parsed.map((e) => e.id));
          for (const m of memList) {
            if (!seenIds.has(m.id)) {
              parsed.push(m);
            }
          }
        }
        this.inMemoryEvents.set(batchId, parsed.slice(-MAX_IN_MEMORY_EVENTS));
        const max = limit || MAX_IN_MEMORY_EVENTS;
        return parsed.slice(-max);
      } catch {
        // Fallback cleanly to in-memory buffer
      }
    }

    const memList = this.inMemoryEvents.get(batchId);
    if (memList && memList.length > 0) {
      const max = limit || MAX_IN_MEMORY_EVENTS;
      return memList.slice(-max);
    }

    return [];
  }

  /**
   * Exports batch trace events formatted as JSON or JSONL string.
   */
  public exportTrace(batchId: string, format: 'json' | 'jsonl' = 'jsonl'): string {
    const events = this.getEvents(batchId, 10000);
    if (format === 'json') {
      return JSON.stringify(events, null, 2);
    }
    return events.map((e) => JSON.stringify(e)).join('\n');
  }

  /**
   * Clears in-memory buffer (primarily for test resets).
   */
  public clearMemory(batchId?: string): void {
    if (batchId) {
      this.inMemoryEvents.delete(batchId);
    } else {
      this.inMemoryEvents.clear();
    }
  }
}

export const sharedLiveActivityTraceService = new LiveActivityTraceService();

/**
 * Shared helper to record consistent API telemetry events directly from a settled
 * `GeminiUsageLedgerEntry` across metadata discovery, exception recovery, and matching.
 */
export function recordApiTraceFromLedgerEntry(params: {
  entry: import('../../shared/types/costAccounting').GeminiUsageLedgerEntry;
  category?: TraceCategory;
  thinkingLevel?: string | null;
  requestedProvider?: string | null;
  requestedMaxOutputTokens?: number | null;
  effectiveMaxOutputTokens?: number | null;
  timeoutMs?: number | null;
  retryReason?: string | null;
  recoveryReason?: string | null;
  fallbackReason?: string | null;
  offersReturned?: number | null;
  validationOutcome?: string | null;
  validationError?: string | null;
  apiCompleted?: boolean;
}): LiveTraceEvent | null {
  const { entry } = params;
  if (!entry.batchId || entry.batchId === 'standalone') return null;
  const apiCompleted = params.apiCompleted ?? (entry.outcome === 'success' || entry.outcome === 'truncated_max_tokens');
  const validationOutcome =
    params.validationOutcome ||
    (entry.outcome === 'success'
      ? 'valid'
      : entry.outcome === 'truncated_max_tokens'
        ? 'rejected_max_tokens'
        : apiCompleted
          ? 'rejected_validation'
          : 'api_error');
  const eventType =
    !apiCompleted && entry.outcome !== 'cache_hit' ? 'api_error' : 'api_response_received';
  const category: TraceCategory =
    params.category || (entry.stageCategory === 'catalog_matching' ? 'matching' : 'api');
  const status: TraceStatus =
    validationOutcome === 'valid' ? 'success' : apiCompleted || entry.outcome === 'outcome_unknown' ? 'warning' : 'error';
  const costLabel = entry.measuredCostUsd != null ? `$${entry.measuredCostUsd.toFixed(4)}` : 'unknown';

  return sharedLiveActivityTraceService.record({
    batchId: entry.batchId,
    leafletId: entry.leafletId,
    pageNumber: entry.pageNumber ?? null,
    category,
    eventType,
    status,
    durationMs: entry.durationMs,
    message: `${entry.fallbackActivated ? 'Fallback ' : ''}${entry.requestPurpose} (${entry.modelId}) from ${entry.apiProvider} in ${entry.durationMs}ms (${costLabel}) [${entry.finishReason || entry.outcome} | ${validationOutcome}]`,
    details: {
      logicalRequestId: entry.logicalOperationId || entry.requestId,
      attemptRequestId: entry.requestId,
      stageCategory: entry.stageCategory,
      requestPurpose: entry.requestPurpose,
      sourceAnchor: entry.sourceAnchor ?? null,
      sourceOfferId: entry.sourceOfferId ?? null,
      httpAttempt: entry.attemptNumber ?? 1,
      recoveryParentRequestId: entry.recoveryParentRequestId ?? null,
      retryOfRequestId: entry.retryOfRequestId ?? null,
      retryReason: params.retryReason ?? null,
      recoveryReason: params.recoveryReason ?? null,
      fallbackReason: params.fallbackReason ?? null,
      model: entry.modelId,
      thinkingLevel: params.thinkingLevel ?? null,
      requestedProvider: params.requestedProvider ?? entry.apiProvider,
      provider: entry.apiProvider,
      requestedTier: entry.requestedTier,
      reportedTier: entry.actualTier ?? null,
      effectiveBillingTier: entry.pricingAssumedTier ?? null,
      requestedMaxOutputTokens: params.requestedMaxOutputTokens ?? null,
      effectiveMaxOutputTokens: params.effectiveMaxOutputTokens ?? params.requestedMaxOutputTokens ?? null,
      knownEffectiveMaxOutputTokens: params.effectiveMaxOutputTokens ?? params.requestedMaxOutputTokens ?? null,
      finishReason: entry.finishReason ?? null,
      durationMs: entry.durationMs,
      timeoutMs: params.timeoutMs ?? null,
      promptTokens: entry.promptTokens,
      thinkingTokens: entry.thinkingTokens,
      outputTokens: entry.responseTokens,
      cachedTokens: entry.cachedInputTokens,
      totalTokens: entry.totalTokens,
      costUsd: entry.measuredCostUsd,
      isFallback: Boolean(entry.fallbackActivated),
      apiCompleted,
      validationOutcome,
      validationError: params.validationError ?? entry.errorMessage ?? null,
      offersReturned: params.offersReturned ?? null
    }
  });
}
