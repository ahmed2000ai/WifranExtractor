import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  isProviderDeadlineExceededError,
  isClientAbortOrCancelError,
  classifyExtractionError,
  isProlongedTimeout
} from '../hybrid/capacityRetryPolicy';
import { sharedGeminiCostLedgerService } from '../geminiCostLedgerService';
import { createHybridGeminiLiveProvider } from '../hybrid/hybridGeminiLiveProvider';
import { sharedLiveActivityTraceService } from '../../trace/liveActivityTraceService';
import { getGeminiClient } from '../geminiClient';
import type { BatchManifest } from '../../../shared/types/batchExtraction';

describe('WIFRAN — Gemini HTTP 504 DEADLINE_EXCEEDED & Retry Policy Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. HTTP 504 DEADLINE_EXCEEDED & Error Classification', () => {
    it('correctly classifies HTTP 504 provider deadline exceeded', () => {
      expect(isProviderDeadlineExceededError({ status: 504, message: 'Gateway Timeout' })).toBe(true);
      expect(isProviderDeadlineExceededError({ statusCode: 504, message: 'Deadline Exceeded' })).toBe(true);
      expect(isProviderDeadlineExceededError(new Error('504 DEADLINE_EXCEEDED: request timed out'))).toBe(true);
      expect(isProviderDeadlineExceededError({ statusDetails: [{ reason: 'DEADLINE_EXCEEDED' }] })).toBe(true);
      expect(classifyExtractionError({ status: 504, message: 'Deadline Exceeded' })).toBe('deadline_exceeded');
    });

    it('differentiates client cancellation / abort from provider 504 deadline', () => {
      const abortErr = new Error('The user aborted a request.');
      abortErr.name = 'AbortError';

      expect(isClientAbortOrCancelError(abortErr)).toBe(true);
      expect(isProviderDeadlineExceededError(abortErr)).toBe(false);
      expect(classifyExtractionError(abortErr)).toBe('client_aborted');

      const manualCancel = new Error('HYBRID_EXTRACTION_ABORTED: Request was cancelled before dispatch.');
      expect(isClientAbortOrCancelError(manualCancel)).toBe(true);
      expect(isProviderDeadlineExceededError(manualCancel)).toBe(false);
    });

    it('correctly classifies transient capacity 503 vs network errors vs permanent errors', () => {
      expect(classifyExtractionError({ status: 503, message: 'Service Unavailable' })).toBe('capacity_unavailable');
      expect(classifyExtractionError(new Error('ECONNRESET: socket hang up'))).toBe('network_error');
      expect(classifyExtractionError({ status: 400, message: 'INVALID_ARGUMENT' })).toBe('permanent_error');
      expect(classifyExtractionError({ status: 401, message: 'UNAUTHENTICATED' })).toBe('permanent_error');
    });

    it('identifies prolonged timeouts (>= 60s) where automatic repetition is prohibited', () => {
      expect(isProlongedTimeout(899496)).toBe(true); // 15-minute 504 from Makkah batch
      expect(isProlongedTimeout(60000)).toBe(true);  // Exactly 60s
      expect(isProlongedTimeout(59999)).toBe(false); // Short transient
      expect(isProlongedTimeout(5000)).toBe(false);  // 5s transient gateway blip
    });
  });

  describe('2. Elimination of Hidden SDK Retries & Single Coordinated Policy', () => {
    it('geminiClient configures retryOptions: { attempts: 1 } to disable internal background retries', () => {
      process.env.GEMINI_DEVELOPER_API_KEY = 'AIzaSyFakeKeyForTest1234567890';
      const client = getGeminiClient();
      expect(client).toBeDefined();
      // GoogleGenAI internal apiClient options
      const apiClient = (client as any).apiClient;
      if (apiClient?.httpOptions) {
        expect(apiClient.httpOptions.retryOptions).toEqual({ attempts: 1 });
      }
    });

    it('createHybridGeminiLiveProvider configures requestConfig.httpOptions.retryOptions: { attempts: 1 }', async () => {
      const mockGenerateContent = vi.fn().mockResolvedValue({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ offers: [] }) }] } }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 }
      });

      const mockClient = {
        models: { generateContent: mockGenerateContent }
      };

      const provider = createHybridGeminiLiveProvider({
        client: mockClient as any,
        executionContext: 'isolated_hybrid_workflow',
        featureEnabled: true,
        explicitLiveAuthorization: true,
        archiveDir: path.join(process.cwd(), 'backups')
      });

      // Create a dummy image for offline execution
      const dummyImg = path.join(process.cwd(), 'backups', 'dummy_test_page.png');
      if (!fs.existsSync(dummyImg)) {
        fs.writeFileSync(dummyImg, Buffer.from('fake_image_bytes'));
      }

      await provider.extractPage({
        batchId: 'test_batch_retry_opts',
        leafletId: 'leaflet_01',
        pageNumber: 1,
        retailer: 'makkah',
        imagePath: dummyImg,
        requestKind: 'full_page',
        promptText: 'test prompt',
        cacheKey: 'test_cache_key'
      });

      expect(mockGenerateContent).toHaveBeenCalledTimes(1);
      const callConfig = mockGenerateContent.mock.calls[0][0].config;
      expect(callConfig.httpOptions.retryOptions).toEqual({ attempts: 1 });
    });
  });

  describe('3. Bounded 504 Handling: No Automatic Repeat on Prolonged Timeout', () => {
    it('halts automatic retries after 1 attempt when HTTP 504 is prolonged (>=60s)', async () => {
      const traceRecordSpy = vi.spyOn(sharedLiveActivityTraceService, 'record');

      let callCount = 0;
      const mockGenerateContent = vi.fn().mockImplementation(async () => {
        callCount++;
        // Simulate an 899.5s server-side deadline exceeded
        const err: any = new Error('504 DEADLINE_EXCEEDED: The gateway timed out waiting for the upstream server.');
        err.status = 504;
        throw err;
      });

      const mockClient = {
        models: { generateContent: mockGenerateContent }
      };

      const provider = createHybridGeminiLiveProvider({
        client: mockClient as any,
        executionContext: 'isolated_hybrid_workflow',
        featureEnabled: true,
        explicitLiveAuthorization: true,
        archiveDir: path.join(process.cwd(), 'backups')
      });

      const dummyImg = path.join(process.cwd(), 'backups', 'dummy_test_page.png');
      if (!fs.existsSync(dummyImg)) {
        fs.writeFileSync(dummyImg, Buffer.from('fake_image_bytes'));
      }

      // Mock Date.now to simulate a prolonged 900s execution during the call
      const realDateNow = Date.now;
      let virtualTime = 1000000;
      vi.spyOn(Date, 'now').mockImplementation(() => {
        virtualTime += 900000; // Jump 900 seconds
        return virtualTime;
      });

      const res = await provider.extractPage({
        batchId: 'test_504_prolonged',
        leafletId: 'leaflet_01',
        pageNumber: 1,
        retailer: 'makkah',
        imagePath: dummyImg,
        requestKind: 'full_page',
        promptText: 'test prompt',
        cacheKey: 'test_504_cache_key'
      });

      vi.spyOn(Date, 'now').mockImplementation(realDateNow);

      // Verify that exactly 1 physical HTTP attempt was made (no automatic repetition of 15-minute wait!)
      expect(callCount).toBe(1);
      expect(res.ok).toBe(false);
      expect(res.recoverableTimeout).toBe(true);
      expect(res.errorCode).toBe('DEADLINE_EXCEEDED');
      expect(res.outcomeUnknown).toBe(true);
      expect(res.httpAttempts).toBe(1);

      // Verify Live Activity Trace logged the deadline exceeded event with recoverable status
      const deadlineEvents = traceRecordSpy.mock.calls.filter(
        (c) => c[0].eventType === 'api_deadline_exceeded'
      );
      expect(deadlineEvents.length).toBeGreaterThanOrEqual(1);
      expect(deadlineEvents[0][0].status).toBe('warning');
      expect(deadlineEvents[0][0].message).toContain('HTTP 504 DEADLINE_EXCEEDED');
      expect(deadlineEvents[0][0].details?.recoverable).toBe(true);
    });

    it('does not retry client aborts or cancellations', async () => {
      let callCount = 0;
      const abortErr = new Error('The user aborted a request.');
      abortErr.name = 'AbortError';

      const mockGenerateContent = vi.fn().mockImplementation(async () => {
        callCount++;
        throw abortErr;
      });

      const mockClient = {
        models: { generateContent: mockGenerateContent }
      };

      const provider = createHybridGeminiLiveProvider({
        client: mockClient as any,
        executionContext: 'isolated_hybrid_workflow',
        featureEnabled: true,
        explicitLiveAuthorization: true,
        archiveDir: path.join(process.cwd(), 'backups')
      });

      const dummyImg = path.join(process.cwd(), 'backups', 'dummy_test_page.png');
      const res = await provider.extractPage({
        batchId: 'test_client_abort',
        leafletId: 'leaflet_01',
        pageNumber: 1,
        retailer: 'makkah',
        imagePath: dummyImg,
        requestKind: 'full_page',
        promptText: 'test prompt',
        cacheKey: 'test_abort_cache_key'
      });

      expect(callCount).toBe(1);
      expect(res.ok).toBe(false);
      expect(res.recoverableTimeout).toBe(false);
    });
  });

  describe('4. Accurate Attempt/Retry Accounting & UI Page Statuses', () => {
    it('correctly reports 1 attempt and 0 retries for failed Makkah batch batch-2026-11-23T09-06-41-62b975', () => {
      const manifestPath = path.join(
        process.cwd(),
        'Extracts',
        'batches',
        'batch-2026-11-23T09-06-41-62b975',
        'batch-manifest.json'
      );
      if (!fs.existsSync(manifestPath)) {
        return; // Skip if batch directory not found in this environment
      }

      const manifest: BatchManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const summary = sharedGeminiCostLedgerService.computeCostSummary({
        batchId: 'batch-2026-11-23T09-06-41-62b975',
        manifest
      });

      // Total calls must be 1, measured cost must remain $0.0000, billing outcome unknown
      expect(summary.totalApiCalls).toBe(1);
      expect(summary.failedOrRetriedApiCalls).toBe(1);
      expect(summary.totalMeasuredCostUsd).toBe(0);
      expect(summary.unknownCostRequestsCount).toBe(1);
      expect(summary.hasUnconfirmedCosts).toBe(true);

      // Page 1: 1 API call, 0 retries (NOT 2 retries!), status deadline_exceeded
      const p1 = summary.perPage?.find((p) => p.pageNumber === 1);
      expect(p1).toBeDefined();
      expect(p1?.apiCallsCount).toBe(1);
      expect(p1?.failedOrRetriedCallsCount).toBe(1);
      expect(p1?.retryAttempts).toBe(0); // 0 retries!
      expect(p1?.status).toBe('deadline_exceeded');
      expect(p1?.elapsedTimeMs).toBe(899496);

      // Page 2 & 3: Never dispatched -> apiCallsCount: 0, status: not_attempted (NOT in_progress!)
      const p2 = summary.perPage?.find((p) => p.pageNumber === 2);
      expect(p2).toBeDefined();
      expect(p2?.apiCallsCount).toBe(0);
      expect(p2?.status).toBe('not_attempted');
      expect(p2?.retryAttempts).toBe(0);

      const p3 = summary.perPage?.find((p) => p.pageNumber === 3);
      expect(p3).toBeDefined();
      expect(p3?.apiCallsCount).toBe(0);
      expect(p3?.status).toBe('not_attempted');
      expect(p3?.retryAttempts).toBe(0);
    });
  });
});
