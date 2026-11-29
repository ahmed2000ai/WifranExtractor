import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  isTransientCapacityError,
  calculateCapacityRetryDelayMs,
  extractProviderRetryAfterMs
} from '../hybrid/capacityRetryPolicy';
import {
  HybridCostLatencyGovernor
} from '../hybrid/hybridCostLatencyGovernor';
import {
  isArtifactProfileCompatible,
  CURRENT_HYBRID_COMPATIBILITY_PROFILE
} from '../../../shared/utils/sourceIdentityAndDuplicateUtils';
import { sharedGeminiCostLedgerService } from '../geminiCostLedgerService';
import { globalGeminiApiQueue } from '../globalGeminiApiQueue';
import { BatchOrchestrationService } from '../../batch/batchOrchestrationService';
import type { BatchManifest } from '../../../shared/types/batchExtraction';

describe('WIFRAN — Capacity Retry, Cost Accounting & 200 DPI Comparison Regression Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. HTTP 503 & Transient Capacity Error Classification', () => {
    it('correctly identifies HTTP 503 and high-demand capacity errors as transient', () => {
      expect(isTransientCapacityError({ status: 503, message: 'This model is currently experiencing high demand' })).toBe(true);
      expect(isTransientCapacityError({ statusCode: 503, message: 'Service Unavailable' })).toBe(true);
      expect(isTransientCapacityError(new Error('503 Service Unavailable: UNAVAILABLE'))).toBe(true);
      expect(isTransientCapacityError(new Error('RESOURCE_EXHAUSTED: temporarily unavailable'))).toBe(true);
      expect(isTransientCapacityError(new Error('rate limit exceeded, please retry'))).toBe(true);
    });

    it('correctly identifies HTTP 429 rate limit errors as transient capacity errors', () => {
      expect(isTransientCapacityError({ status: 429, message: 'Rate limit exceeded' })).toBe(true);
      expect(isTransientCapacityError({ statusCode: 429, message: 'Too Many Requests' })).toBe(true);
    });

    it('does NOT retry permanent errors (400, 401, 403, 404, schema invalid)', () => {
      expect(isTransientCapacityError({ status: 400, message: 'INVALID_ARGUMENT: Bad Request' })).toBe(false);
      expect(isTransientCapacityError({ status: 401, message: 'UNAUTHENTICATED: API key not valid' })).toBe(false);
      expect(isTransientCapacityError({ status: 403, message: 'PERMISSION_DENIED: Access denied' })).toBe(false);
      expect(isTransientCapacityError({ status: 404, message: 'NOT_FOUND: Model not found' })).toBe(false);
      expect(isTransientCapacityError(new Error('HYBRID_SCHEMA_INVALID: Missing offers array'))).toBe(false);
      expect(isTransientCapacityError(new Error('JSON parse error: Unexpected token'))).toBe(false);
      expect(isTransientCapacityError({ status: 429, message: 'Quota exceeded for quota metric and limit daily' })).toBe(false);
      expect(isTransientCapacityError({ status: 429, message: 'Billing not enabled for project' })).toBe(false);
    });
  });

  describe('2. Bounded Exponential Backoff with Jitter & Provider Guidance', () => {
    it('respects provider-supplied Retry-After header when present', () => {
      const errWithHeader = {
        status: 503,
        response: {
          headers: {
            'retry-after': '15'
          }
        }
      };
      expect(extractProviderRetryAfterMs(errWithHeader)).toBe(15000);
      expect(calculateCapacityRetryDelayMs(1, errWithHeader)).toBe(15000);
    });

    it('calculates jittered exponential backoff across attempts within bounded range', () => {
      // Base: 5000ms, jitter fraction: 0.2 (±20%)
      // Attempt 1: 5000ms -> [4000, 6000]
      const delay1 = calculateCapacityRetryDelayMs(1, null, { baseDelayMs: 5000, jitterFraction: 0.2 });
      expect(delay1).toBeGreaterThanOrEqual(4000);
      expect(delay1).toBeLessThanOrEqual(6000);

      // Attempt 2: 10000ms -> [8000, 12000]
      const delay2 = calculateCapacityRetryDelayMs(2, null, { baseDelayMs: 5000, jitterFraction: 0.2 });
      expect(delay2).toBeGreaterThanOrEqual(8000);
      expect(delay2).toBeLessThanOrEqual(12000);

      // Attempt 3: 20000ms -> [16000, 24000]
      const delay3 = calculateCapacityRetryDelayMs(3, null, { baseDelayMs: 5000, jitterFraction: 0.2 });
      expect(delay3).toBeGreaterThanOrEqual(16000);
      expect(delay3).toBeLessThanOrEqual(24000);

      // Attempt 4: 40000ms -> [32000, 48000], clamped to maxDelayMs (45000)
      const delay4 = calculateCapacityRetryDelayMs(4, null, { baseDelayMs: 5000, maxDelayMs: 45000, jitterFraction: 0.2 });
      expect(delay4).toBeGreaterThanOrEqual(32000);
      expect(delay4).toBeLessThanOrEqual(45000);
    });
  });

  describe('3. Elimination of $0.021159 Synthetic Cost & Budget Reserve Enforcement', () => {
    it('records strictly $0.00000000 measured spend when a request fails with 503 (no usage metadata)', () => {
      const gov = new HybridCostLatencyGovernor({
        model: 'gemini-3.8-flash',
        tier: 'flex'
      });

      // Page 1 succeeds with real usage: 3363 input, 7823 visible output, 11738 thinking
      const page1Cost = gov.recordExecution({
        kind: 'full_page',
        ok: true,
        durationMs: 174700,
        usage: {
          promptTokenCount: 3363,
          candidatesTokenCount: 7823,
          thoughtsTokenCount: 11738,
          totalTokenCount: 22924
        }
      });
      expect(page1Cost).toBeCloseTo(0.03793801, 6);

      // Page 2 fails with 503 UNAVAILABLE (usage missing)
      const page2Cost = gov.recordExecution({
        kind: 'full_page',
        ok: false,
        outcomeUnknown: true,
        durationMs: 149600,
        usage: undefined,
        costUsdOverride: undefined
      });

      // CRITICAL INVARIANT: Measured cost MUST be strictly 0, NEVER $0.021159!
      expect(page2Cost).toBe(0);

      const telemetry = gov.getTelemetry();
      expect(telemetry.pageRequests).toBe(2);
      expect(telemetry.failedRequests).toBe(1);
      expect(telemetry.outcomeUnknownRequests).toBe(1);
      // Total measured spend equals Page 1 spend only
      expect(telemetry.totalEstimatedCostUsd).toBe(page1Cost);
      expect(telemetry.pageCostUsd).toBe(page1Cost);
    });

    it('enforces conservative budget reserve for unconfirmed requests without inflating measured spend', () => {
      const gov = new HybridCostLatencyGovernor({
        policy: {
          maxSpendUsdPerJob: 0.05 // tight budget cap of $0.05
        },
        model: 'gemini-3.8-flash',
        tier: 'flex'
      });

      // Record a successful call of $0.035
      gov.recordExecution({
        kind: 'full_page',
        ok: true,
        durationMs: 5000,
        costUsdOverride: 0.035
      });

      // Now record an unknown-outcome failed request (cost 0, but outcomeUnknown = true)
      gov.recordExecution({
        kind: 'full_page',
        ok: false,
        outcomeUnknown: true,
        durationMs: 5000,
        costUsdOverride: undefined
      });

      // Measured spend is still strictly 0.035
      expect(gov.getTelemetry().totalEstimatedCostUsd).toBe(0.035);

      // But canDispatchCrop checks the conservative reserve ($0.035 + reserve $0.021159 > $0.05 cap)
      const check = gov.canDispatchCrop({
        priority: 'P0',
        remainingPendingP0Count: 1
      });

      // Conservative budget enforcement stops subsequent spend safely
      expect(check.allowed).toBe(false);
      expect(check.reason).toContain('JOB_SPEND_CAP_REACHED');
    });
  });

  describe('4. Page-Level Completion, Offer Counters & Consistency in computeCostSummary', () => {
    it('accurately distinguishes completed Page 1 (16 offers) from failed Page 2 (0 offers) from manifest checkpoints', () => {
      const testDir = path.resolve('Extracts/test-makkah-summary-batch');
      const wsDir = path.join(testDir, 'workspaces', 'leaflet-001_makkah');
      const checkDir = path.join(wsDir, 'hybrid_v3_checkpoints');
      const resultsDir = path.join(wsDir, 'results');

      fs.mkdirSync(checkDir, { recursive: true });
      fs.mkdirSync(resultsDir, { recursive: true });

      // Write mock staged-draft.json with 16 offers for page 1
      const mockItems = Array.from({ length: 16 }, (_, i) => ({
        sourceOfferId: `leaflet-001_p001_${String(i + 1).padStart(3, '0')}`,
        pageNumber: 1,
        titleEn: `Product ${i + 1}`,
        price: 9.95
      }));
      fs.writeFileSync(
        path.join(wsDir, 'staged-draft.json'),
        JSON.stringify({ schemaVersion: 'wifran.staged.draft/1.0', items: mockItems }),
        'utf8'
      );

      // Write leaflet_v3_progress.json: Page 1 completed, Page 2 failed with 503
      fs.writeFileSync(
        path.join(checkDir, 'leaflet_v3_progress.json'),
        JSON.stringify({
          schemaVersion: 'wifran.hybrid_v3.leaflet_progress/1.0',
          completedPages: [1],
          failedPages: {
            2: {
              attempts: 5,
              category: 'capacity_unavailable',
              lastError: 'HTTP 503 UNAVAILABLE: This model is currently experiencing high demand',
              updatedAt: new Date().toISOString()
            }
          },
          totalCostUsd: 0.037938
        }),
        'utf8'
      );

      // Write result json for page 1
      fs.writeFileSync(
        path.join(resultsDir, 'page_1.v3.json'),
        JSON.stringify({ ok: true, pageResult: { pageNumber: 1, totalSourceCards: 16 } }),
        'utf8'
      );

      const mockManifest: BatchManifest = {
        schemaVersion: '1.0',
        batchId: 'test-makkah-summary-batch',
        workspaceDir: testDir,
        status: 'completed_with_errors',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        renderDpi: 400,
        model: 'gemini-3.8-flash',
        executionMode: 'flex',
        leaflets: [
          {
            leafletId: 'leaflet-001_makkah',
            fileName: 'makkah-hypermarket-796804069-jeddah.pdf',
            filePath: 'Leaflets/makkah.pdf',
            fileSizeBytes: 1024,
            fileFingerprint: 'mock_fp_makkah',
            provenance: 'fresh',
            workspacePath: wsDir,
            pageCount: 3,
            pagesToProcess: [1, 2, 3],
            status: 'failed',
            extractionStatus: 'partially_extracted',
            pagesProcessed: 1,
            offersCount: 16,
            estimatedCostUsd: 0.037938,
            renderDpi: 400,
            metadata: { supermarketName: 'Makkah Hypermarket', verified: true }
          }
        ],
        totals: {
          totalPdfs: 1,
          completedPdfs: 0,
          failedPdfs: 1,
          cancelledPdfs: 0,
          totalPages: 3,
          pagesProcessed: 1,
          totalOffers: 16,
          totalCostUsd: 0.037938
        }
      };

      // Mock ledger entries: Page 1 measured $0.03793801, Page 2 unknown $0.00
      const summary = sharedGeminiCostLedgerService.computeCostSummary({
        batchId: mockManifest.batchId,
        manifest: mockManifest,
        entries: [
          {
            requestId: 'req_p1',
            batchId: mockManifest.batchId,
            runId: 'run_1',
            leafletId: 'leaflet-001_makkah',
            pageNumber: 1,
            stageCategory: 'b1_full_page',
            requestPurpose: 'page_1_extraction',
            modelId: 'gemini-3.8-flash',
            apiProvider: 'gemini_developer',
            requestedTier: 'flex',
            startedAt: '2026-11-22T21:23:32.000Z',
            completedAt: '2026-11-22T21:26:27.000Z',
            durationMs: 174700,
            outcome: 'success',
            promptTokens: 3363,
            responseTokens: 7823,
            thinkingTokens: 11738,
            cachedInputTokens: 0,
            totalTokens: 22924,
            pricingEffectiveDate: '2026-11-22',
            ratesApplied: null,
            usageStatus: 'measured',
            measuredCostUsd: 0.03793801,
            cacheHit: false
          },
          {
            requestId: 'req_p2_att5',
            batchId: mockManifest.batchId,
            runId: 'run_1',
            leafletId: 'leaflet-001_makkah',
            pageNumber: 2,
            stageCategory: 'b1_full_page',
            requestPurpose: 'page_2_extraction',
            modelId: 'gemini-3.8-flash',
            apiProvider: 'gemini_developer',
            requestedTier: 'flex',
            startedAt: '2026-11-22T21:26:31.000Z',
            completedAt: '2026-11-22T21:29:00.000Z',
            durationMs: 149600,
            outcome: 'failed',
            promptTokens: 0,
            responseTokens: 0,
            thinkingTokens: 0,
            cachedInputTokens: 0,
            totalTokens: 0,
            pricingEffectiveDate: '2026-11-22',
            ratesApplied: null,
            usageStatus: 'unavailable_unknown',
            measuredCostUsd: null,
            cacheHit: false,
            errorMessage: 'HTTP 503 UNAVAILABLE: This model is currently experiencing high demand'
          }
        ]
      });

      // Verify page breakdown in cost summary
      expect(summary.perPage).toBeDefined();
      expect(summary.perPage.length).toBeGreaterThanOrEqual(2);

      const p1 = summary.perPage.find((p) => p.pageNumber === 1);
      expect(p1).toBeDefined();
      expect(p1?.completed).toBe(true);
      expect(p1?.offersExtracted).toBe(16);
      expect(p1?.status).toBe('completed');
      expect(p1?.b1CostUsd).toBeCloseTo(0.037938, 5);
      expect(p1?.measuredCostUsd).toBeCloseTo(0.037938, 5);

      const p2 = summary.perPage.find((p) => p.pageNumber === 2);
      expect(p2).toBeDefined();
      expect(p2?.completed).toBe(false);
      expect(p2?.offersExtracted).toBe(0);
      expect(p2?.status).toBe('capacity_unavailable');
      expect(p2?.measuredCostUsd).toBe(0);
      expect(p2?.unknownCostCallsCount).toBe(1);

      // Verify total measured cost is strictly $0.03793801
      expect(summary.totalMeasuredCostUsd).toBeCloseTo(0.03793801, 6);
      expect(summary.unknownCostRequestsCount).toBe(1);

      // Cleanup
      if (fs.existsSync(testDir)) {
        fs.rmSync(testDir, { recursive: true, force: true });
      }
    });
  });

  describe('5. 200 DPI vs 400 DPI Cache Incompatibility', () => {
    it('rejects artifact reuse when render DPI differs (400 DPI != 200 DPI)', () => {
      const recorded400Dpi = {
        ...CURRENT_HYBRID_COMPATIBILITY_PROFILE,
        renderDpi: 400
      };
      const requested200Dpi = {
        ...CURRENT_HYBRID_COMPATIBILITY_PROFILE,
        renderDpi: 200
      };

      const compat = isArtifactProfileCompatible(recorded400Dpi, requested200Dpi);
      expect(compat.compatible).toBe(false);
      expect(compat.reasons.some((r) => r.includes('Render resolution changed (400 DPI != 200 DPI)'))).toBe(true);
    });

    it('accepts artifact reuse when render DPI matches exactly (200 DPI == 200 DPI)', () => {
      const recorded200Dpi = {
        ...CURRENT_HYBRID_COMPATIBILITY_PROFILE,
        renderDpi: 200
      };
      const requested200Dpi = {
        ...CURRENT_HYBRID_COMPATIBILITY_PROFILE,
        renderDpi: 200
      };

      const compat = isArtifactProfileCompatible(recorded200Dpi, requested200Dpi);
      expect(compat.compatible).toBe(true);
      expect(compat.reasons).toHaveLength(0);
    });
  });

  describe('6. Fresh Batch Isolation for the Same PDF', () => {
    it('creates completely isolated batch workspaces and starts with zero cost for the same PDF', async () => {
      const svc = new BatchOrchestrationService();

      // Create first batch (400 DPI)
      const batch1 = await svc.createBatch({
        files: [
          {
            path: 'F:\\Leaflets\\makkah-hypermarket-796804069-jeddah.pdf',
            name: 'makkah-hypermarket-796804069-jeddah.pdf',
            sizeBytes: 1024,
            pageCount: 3,
            pageSelectionMode: 'specific',
            pagesToProcess: [1, 2, 3]
          }
        ],
        model: 'gemini-3.8-flash',
        executionMode: 'flex',
        renderDpi: 400
      });

      // Create second batch (200 DPI) for the EXACT SAME PDF
      const batch2 = await svc.createBatch({
        files: [
          {
            path: 'F:\\Leaflets\\makkah-hypermarket-796804069-jeddah.pdf',
            name: 'makkah-hypermarket-796804069-jeddah.pdf',
            sizeBytes: 1024,
            pageCount: 3,
            pageSelectionMode: 'specific',
            pagesToProcess: [1, 2, 3]
          }
        ],
        model: 'gemini-3.8-flash',
        executionMode: 'flex',
        renderDpi: 200
      });

      // Assertions
      expect(batch1.batchId).not.toBe(batch2.batchId);
      expect(batch1.renderDpi).toBe(400);
      expect(batch2.renderDpi).toBe(200);

      const ws1 = batch1.leaflets[0].workspacePath;
      const ws2 = batch2.leaflets[0].workspacePath;
      expect(ws1).not.toBe(ws2);
      expect(ws2).toContain(batch2.batchId);

      // Clean starting cost
      expect(batch2.totals.totalCostUsd).toBe(0);
      expect(batch2.totals.pagesProcessed).toBe(0);
      expect(batch2.totals.totalOffers).toBe(0);

      // Cleanup
      const b1Dir = (svc as any).getBatchDir(batch1.batchId);
      const b2Dir = (svc as any).getBatchDir(batch2.batchId);
      if (fs.existsSync(b1Dir)) fs.rmSync(b1Dir, { recursive: true, force: true });
      if (fs.existsSync(b2Dir)) fs.rmSync(b2Dir, { recursive: true, force: true });
    });
  });

  describe('7. Global Gemini API Concurrency of One', () => {
    it('executes queued API requests strictly sequentially', async () => {
      let activeCalls = 0;
      let maxActiveCalls = 0;

      const runJob = async (id: number) => {
        return globalGeminiApiQueue.enqueue(`TEST_JOB_${id}`, async () => {
          activeCalls++;
          maxActiveCalls = Math.max(maxActiveCalls, activeCalls);
          await new Promise((r) => setTimeout(r, 20));
          activeCalls--;
          return id;
        });
      };

      const results = await Promise.all([runJob(1), runJob(2), runJob(3), runJob(4)]);
      expect(results).toEqual([1, 2, 3, 4]);
      expect(maxActiveCalls).toBe(1);
    });
  });
});
