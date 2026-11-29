import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { BatchOrchestrationService } from '../batchOrchestrationService';
import { sharedGeminiCostLedgerService } from '../../ocr/geminiCostLedgerService';
import type { BatchManifest } from '../../../shared/types/batchExtraction';

describe('400 DPI Batch Rendering & Cost Reporting Integration Suite', () => {
  const testWorkspaceDir = path.resolve('Extracts/test-400dpi-batch');

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    if (fs.existsSync(testWorkspaceDir)) {
      try {
        fs.rmSync(testWorkspaceDir, { recursive: true, force: true });
      } catch {
        // Non-fatal
      }
    }
  });

  describe('1. Batch Creation & DPI Defaults', () => {
    it('defaults new batches to 400 DPI when renderDpi is omitted', async () => {
      const svc = new BatchOrchestrationService();
      // Mock getBatchesBaseDir to write to test workspace
      const manifest = await svc.createBatch({
        files: [
          {
            path: 'F:\\Leaflets\\test-leaflet-1.pdf',
            name: 'test-leaflet-1.pdf',
            sizeBytes: 1024,
            pageCount: 4,
            pageSelectionMode: 'specific',
            pagesToProcess: [2, 4]
          }
        ],
        model: 'gemini-3.8-flash',
        executionMode: 'flex'
      });

      expect(manifest.renderDpi).toBe(400);
      expect(manifest.leaflets[0].renderDpi).toBe(400);

      // Clean up created batch folder
      const batchDir = (svc as any).getBatchDir(manifest.batchId);
      if (fs.existsSync(batchDir)) {
        fs.rmSync(batchDir, { recursive: true, force: true });
      }
    });

    it('respects explicit 200 DPI selection when specified', async () => {
      const svc = new BatchOrchestrationService();
      const manifest = await svc.createBatch({
        files: [
          {
            path: 'F:\\Leaflets\\test-leaflet-2.pdf',
            name: 'test-leaflet-2.pdf',
            sizeBytes: 1024,
            pageCount: 2,
            pageSelectionMode: 'all'
          }
        ],
        model: 'gemini-4-hydrogen',
        executionMode: 'flex',
        renderDpi: 200
      });

      expect(manifest.renderDpi).toBe(200);
      expect(manifest.leaflets[0].renderDpi).toBe(200);

      const batchDir = (svc as any).getBatchDir(manifest.batchId);
      if (fs.existsSync(batchDir)) {
        fs.rmSync(batchDir, { recursive: true, force: true });
      }
    });
  });

  describe('2. Split Batch & Lineage Preservation', () => {
    it('propagates renderDpi and transmitted dimensions to split child batches', async () => {
      const svc = new BatchOrchestrationService();
      const manifest = await svc.createBatch({
        files: [
          {
            path: 'F:\\Leaflets\\leaflet-a.pdf',
            name: 'leaflet-a.pdf',
            pageCount: 2,
            pagesToProcess: [1]
          },
          {
            path: 'F:\\Leaflets\\leaflet-b.pdf',
            name: 'leaflet-b.pdf',
            pageCount: 2,
            pagesToProcess: [1]
          }
        ],
        renderDpi: 400
      });

      // Simulate dimension capture on original manifest
      manifest.transmittedImageDimensions = { width: 3307, height: 4677 };
      await (svc as any).saveBatchManifestAtomic(manifest);

      const splitRes = await svc.splitBatch({
        sourceBatchId: manifest.batchId,
        selectedLeafletIds: [manifest.leaflets[0].leafletId]
      });

      expect(splitRes.success).toBe(true);
      expect(splitRes.newBatchManifest?.renderDpi).toBe(400);
      expect(splitRes.newBatchManifest?.transmittedImageDimensions).toEqual({
        width: 3307,
        height: 4677
      });

      // Clean up
      const origDir = (svc as any).getBatchDir(manifest.batchId);
      if (fs.existsSync(origDir)) fs.rmSync(origDir, { recursive: true, force: true });
      if (splitRes.newBatchId) {
        const newDir = (svc as any).getBatchDir(splitRes.newBatchId);
        if (fs.existsSync(newDir)) fs.rmSync(newDir, { recursive: true, force: true });
      }
    });
  });

  describe('3. Cost Ledger & Per-Page Tier-Specific Reporting', () => {
    it('computes cost summary with B1 model, actual tier, 400 DPI, transmitted dimensions, and per-page B1 costs', () => {
      const mockManifest: BatchManifest = {
        schemaVersion: '1.0',
        batchId: 'batch-test-cost-400',
        createdAt: '2026-11-22T10:00:00.000Z',
        updatedAt: '2026-11-22T10:05:00.000Z',
        status: 'completed',
        workspaceDir: 'F:\\Work\\test',
        executionMode: 'flex',
        extractionPipelineMode: 'hybrid_v3',
        model: 'gemini-4-hydrogen',
        b1ModelSelection: {
          key: 'gemini-4-hydrogen:MEDIUM',
          model: 'gemini-4-hydrogen',
          thinkingLevel: 'MEDIUM',
          tier: 'flex',
          provider: 'gemini_developer',
          label: 'Gemini 4 Hydrogen — Medium',
          description: 'Production B1'
        },
        renderDpi: 400,
        transmittedImageDimensions: { width: 3306, height: 4676 },
        totals: {
          totalPdfs: 1,
          completedPdfs: 1,
          failedPdfs: 0,
          cancelledPdfs: 0,
          totalPages: 2,
          pagesProcessed: 2,
          totalOffers: 22,
          totalCostUsd: 0.0875
        },
        leaflets: [
          {
            leafletId: 'lf-001',
            fileName: 'prime-supermarket.pdf',
            filePath: 'F:\\Leaflets\\prime.pdf',
            fileSizeBytes: 2048,
            fileFingerprint: 'fp-001',
            workspacePath: 'F:\\Extracts\\prime',
            pageCount: 4,
            pagesToProcess: [2, 4],
            pagesProcessed: 2,
            offersCount: 22,
            estimatedCostUsd: 0.0875,
            status: 'completed',
            provenance: 'fresh',
            renderDpi: 400,
            renderedPageDimensions: { width: 3306, height: 4676, dpi: 400 },
            metadata: {}
          }
        ]
      };

      const mockEntries = [
        {
          requestId: 'req-b1-p2',
          batchId: 'batch-test-cost-400',
          runId: 'run-1',
          leafletId: 'lf-001',
          pageNumber: 2,
          stageCategory: 'b1_full_page' as const,
          requestPurpose: 'v3_page_extraction',
          modelId: 'gemini-4-hydrogen',
          apiProvider: 'gemini_developer' as const,
          requestedTier: 'flex' as const,
          actualTier: 'flex',
          startedAt: '2026-11-22T10:01:00.000Z',
          completedAt: '2026-11-22T10:01:15.000Z',
          durationMs: 15000,
          outcome: 'success' as const,
          promptTokens: 1845,
          responseTokens: 2650,
          thinkingTokens: 1400,
          cachedInputTokens: 0,
          totalTokens: 5895,
          pricingEffectiveDate: '2026-11-22',
          ratesApplied: {
            inputPerMillion: 0.8,
            outputPerMillion: 3.2,
            thinkingPerMillion: 3.2,
            cachedInputPerMillion: 0.2
          },
          usageStatus: 'measured' as const,
          measuredCostUsd: 0.0410,
          cacheHit: false
        },
        {
          requestId: 'req-b1-p4',
          batchId: 'batch-test-cost-400',
          runId: 'run-1',
          leafletId: 'lf-001',
          pageNumber: 4,
          stageCategory: 'b1_full_page' as const,
          requestPurpose: 'v3_page_extraction',
          modelId: 'gemini-4-hydrogen',
          apiProvider: 'gemini_developer' as const,
          requestedTier: 'flex' as const,
          actualTier: 'flex',
          startedAt: '2026-11-22T10:01:20.000Z',
          completedAt: '2026-11-22T10:01:38.000Z',
          durationMs: 18000,
          outcome: 'success' as const,
          promptTokens: 1920,
          responseTokens: 2980,
          thinkingTokens: 1600,
          cachedInputTokens: 0,
          totalTokens: 6500,
          pricingEffectiveDate: '2026-11-22',
          ratesApplied: {
            inputPerMillion: 0.8,
            outputPerMillion: 3.2,
            thinkingPerMillion: 3.2,
            cachedInputPerMillion: 0.2
          },
          usageStatus: 'measured' as const,
          measuredCostUsd: 0.0465,
          cacheHit: false
        }
      ];

      const summary = sharedGeminiCostLedgerService.computeCostSummary({
        batchId: 'batch-test-cost-400',
        manifest: mockManifest,
        entries: mockEntries as any
      });

      // Verify B1 model, tier, DPI, and dimensions are populated
      expect(summary.b1Model).toBe('gemini-4-hydrogen');
      expect(summary.thinkingLevel).toBe('MEDIUM');
      expect(summary.actualTier).toBe('flex');
      expect(summary.renderDpi).toBe(400);
      expect(summary.transmittedImageDimensions).toEqual({ width: 3306, height: 4676 });

      // Verify token counts
      expect(summary.totalInputTokens).toBe(1845 + 1920);
      expect(summary.totalOutputTokens).toBe(2650 + 2980);
      expect(summary.totalThinkingTokens).toBe(1400 + 1600);

      // Verify total measured cost & average per completed page
      expect(summary.totalMeasuredCostUsd).toBeCloseTo(0.0875, 4);
      expect(summary.avgCostPerCompletedPageUsd).toBeCloseTo(0.04375, 4);

      // Verify per-page breakdown
      expect(summary.perPage).toHaveLength(2);
      expect(summary.perPage[0].pageNumber).toBe(2);
      expect(summary.perPage[0].b1CostUsd).toBeCloseTo(0.0410, 4);
      expect(summary.perPage[1].pageNumber).toBe(4);
      expect(summary.perPage[1].b1CostUsd).toBeCloseTo(0.0465, 4);
    });
  });
});
