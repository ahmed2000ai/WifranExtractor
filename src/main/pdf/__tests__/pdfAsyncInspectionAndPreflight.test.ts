import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { sharedPdfAsyncInspectionService } from '../pdfAsyncInspectionService';
import { sharedExtractionPreflightService } from '../extractionPreflightService';
import { sharedBatchOrchestrationService } from '../../batch/batchOrchestrationService';
import { PDFDocument } from 'pdf-lib';

describe('PDF Async Inspection Service & Mandatory Preflight Tests', () => {
  const tmpRoot = path.join(process.cwd(), 'workspaces_uat', 'test_preflight_' + Date.now());
  const batchesDir = path.join(tmpRoot, 'batches');
  let testPdfPath: string;
  let testPdfBytes: Uint8Array;
  let originalUatEnv: string | undefined;

  beforeEach(async () => {
    originalUatEnv = process.env.WIFRAN_OFFLINE_UAT;
    process.env.WIFRAN_OFFLINE_UAT = '1';
    fs.mkdirSync(batchesDir, { recursive: true });
    sharedBatchOrchestrationService.setBatchesBaseDir(batchesDir);

    // Create a real 3-page PDF document for offline testing
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]);
    doc.addPage([595, 842]);
    doc.addPage([595, 842]);
    testPdfBytes = await doc.save();
    testPdfPath = path.join(tmpRoot, 'test-leaflet-jeddah.pdf');
    fs.writeFileSync(testPdfPath, testPdfBytes);
  });

  afterEach(() => {
    process.env.WIFRAN_OFFLINE_UAT = originalUatEnv;
    sharedBatchOrchestrationService.setBatchesBaseDir(
      path.join(process.cwd(), 'workspaces_uat', 'batches')
    );
    try {
      if (fs.existsSync(tmpRoot)) {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    } catch {
      // Non-fatal
    }
  });

  describe('1. Asynchronous PDF Inspection & In-Memory Caching', () => {
    it('inspects a PDF successfully and produces metadata, pageCount, and SHA-256 fingerprint', async () => {
      const res = await sharedPdfAsyncInspectionService.inspectPdf(testPdfPath);
      expect(res.ok).toBe(true);
      expect(res.pageCount).toBe(3);
      expect(res.contentFingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(res.sizeBytes).toBe(testPdfBytes.length);
      expect(res.fileName).toBe('test-leaflet-jeddah.pdf');
      expect(res.status).toBe('checking_history');
    });

    it('reuses in-memory cached inspection when file size and mtime are unchanged', async () => {
      const first = await sharedPdfAsyncInspectionService.inspectPdf(testPdfPath);
      const second = await sharedPdfAsyncInspectionService.inspectPdf(testPdfPath);

      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(first.contentFingerprint).toBe(second.contentFingerprint);
      expect(first.mtimeMs).toBe(second.mtimeMs);
    });

    it('returns error when file does not exist', async () => {
      const res = await sharedPdfAsyncInspectionService.inspectPdf(path.join(tmpRoot, 'missing.pdf'));
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe('PDF_FILE_NOT_FOUND');
    });
  });

  describe('2. Mandatory Extraction Preflight Verification', () => {
    it('passes preflight for valid source PDF and page selection', async () => {
      const inspection = await sharedPdfAsyncInspectionService.inspectPdf(testPdfPath);
      expect(inspection.ok).toBe(true);

      const preflight = await sharedExtractionPreflightService.validatePreflight({
        files: [
          {
            path: testPdfPath,
            name: inspection.fileName,
            contentFingerprint: inspection.contentFingerprint,
            pageCount: inspection.pageCount,
            pagesToProcess: [1, 2, 3],
            sizeBytes: inspection.sizeBytes,
            mtimeMs: inspection.mtimeMs
          }
        ],
        extractionPipelineMode: 'hybrid_v3',
        modelId: 'gemini-3.8-flash',
        tier: 'flex',
        renderDpi: 400,
        approvedMaxBudgetUsd: 1.00
      });

      expect(preflight.ok).toBe(true);
      expect(preflight.canExecute).toBe(true);
      expect(preflight.totalSelectedPages).toBe(3);
      expect(preflight.totalPayablePages).toBe(3);
      expect(preflight.renderDpi).toBe(400);
      expect(preflight.requiresOperatorReauthorization).toBe(false);
    });

    it('fails preflight when source PDF on disk has been modified (mtime or size mismatch)', async () => {
      const inspection = await sharedPdfAsyncInspectionService.inspectPdf(testPdfPath);

      const preflight = await sharedExtractionPreflightService.validatePreflight({
        files: [
          {
            path: testPdfPath,
            name: inspection.fileName,
            contentFingerprint: inspection.contentFingerprint,
            pageCount: inspection.pageCount,
            pagesToProcess: [1, 2],
            sizeBytes: inspection.sizeBytes! + 100, // Tampered / mismatched size
            mtimeMs: inspection.mtimeMs
          }
        ],
        approvedMaxBudgetUsd: 1.00
      });

      expect(preflight.ok).toBe(false);
      expect(preflight.canExecute).toBe(false);
      expect(preflight.error?.code).toBe('PREFLIGHT_SOURCE_CHANGED');
    });

    it('fails preflight when selected pages exceed the page count or are invalid', async () => {
      const inspection = await sharedPdfAsyncInspectionService.inspectPdf(testPdfPath);

      const preflight = await sharedExtractionPreflightService.validatePreflight({
        files: [
          {
            path: testPdfPath,
            name: inspection.fileName,
            contentFingerprint: inspection.contentFingerprint,
            pageCount: inspection.pageCount,
            pagesToProcess: [1, 4], // Page 4 does not exist in 3-page PDF
            sizeBytes: inspection.sizeBytes,
            mtimeMs: inspection.mtimeMs
          }
        ],
        approvedMaxBudgetUsd: 1.00
      });

      expect(preflight.ok).toBe(false);
      expect(preflight.canExecute).toBe(false);
      expect(preflight.error?.code).toBe('PREFLIGHT_INVALID_PAGE_RANGE');
    });

    it('flags operator reauthorization required when budget cap is below estimated cost', async () => {
      const inspection = await sharedPdfAsyncInspectionService.inspectPdf(testPdfPath);

      const preflight = await sharedExtractionPreflightService.validatePreflight({
        files: [
          {
            path: testPdfPath,
            name: inspection.fileName,
            contentFingerprint: inspection.contentFingerprint,
            pageCount: inspection.pageCount,
            pagesToProcess: [1, 2, 3],
            sizeBytes: inspection.sizeBytes,
            mtimeMs: inspection.mtimeMs
          }
        ],
        extractionPipelineMode: 'hybrid_v3',
        modelId: 'gemini-3.8-flash',
        tier: 'flex',
        renderDpi: 400,
        approvedMaxBudgetUsd: 0.001 // Cap is extremely low ($0.001 < ~$0.11)
      });

      expect(preflight.ok).toBe(true);
      expect(preflight.canExecute).toBe(false);
      expect(preflight.requiresOperatorReauthorization).toBe(true);
      expect(preflight.reauthorizationReason).toContain('below minimum expected payable cost');
    });
  });

  describe('3. Batch Orchestration Preflight Enforcement', () => {
    it('blocks batch creation when preflight validation fails', async () => {
      await expect(
        sharedBatchOrchestrationService.createBatch({
          files: [
            {
              path: path.join(tmpRoot, 'non-existent.pdf'),
              name: 'non-existent.pdf',
              pageCount: 3,
              pagesToProcess: [1, 2]
            }
          ],
          requireStrictPreflight: true
        })
      ).rejects.toThrow(/PREFLIGHT_ERROR/);
    });

    it('creates batch successfully with preflightSummary persisted in manifest when preflight succeeds', async () => {
      const inspection = await sharedPdfAsyncInspectionService.inspectPdf(testPdfPath);
      const batch = await sharedBatchOrchestrationService.createBatch({
        files: [
          {
            path: testPdfPath,
            name: inspection.fileName,
            contentFingerprint: inspection.contentFingerprint,
            pageCount: 3,
            pagesToProcess: [1, 2]
          }
        ],
        renderDpi: 400,
        approvedMaxBudgetUsd: 5.00
      });

      expect(batch.batchId).toBeDefined();
      expect(batch.preflightVerified).toBe(true);
      expect(batch.preflightSummary).toBeDefined();
      expect(batch.preflightSummary?.ok).toBe(true);
      expect(batch.renderDpi).toBe(400);
    });
  });
});
