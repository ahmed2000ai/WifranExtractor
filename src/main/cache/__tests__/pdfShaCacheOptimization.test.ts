import { describe, it, expect } from 'vitest';
import path from 'path';
import fs from 'fs';
import { DocumentExtractionHistoryService } from '../documentExtractionHistoryService';
import { validatePdfFile } from '../../pdf/pdfValidator';

describe('WIFRAN — Main Process PDF Inspection & SHA-256 Cache Optimization', () => {
  const primePdf = path.resolve(process.cwd(), 'Leaflets/prime-supermarket-471805961-jeddah.pdf');

  it('validatePdfFile produces valid pageCount, contentFingerprint, and fileSizeBytes in a single read pass', async () => {
    if (!fs.existsSync(primePdf)) return;

    const res = await validatePdfFile(primePdf);
    expect(res.isValid).toBe(true);
    expect(res.pageCount).toBe(5);
    expect(res.contentFingerprint).toBeDefined();
    expect(res.contentFingerprint).toMatch(/^[a-f0-9]{64}$/i);
    expect(res.fileSizeBytes).toBe(13545193);
  });

  it('DocumentExtractionHistoryService.computePdfSha256 caches SHA-256 by file path + mtime + size', () => {
    if (!fs.existsSync(primePdf)) return;

    const t0 = performance.now();
    const sha1 = DocumentExtractionHistoryService.computePdfSha256(primePdf);
    const pass1Ms = performance.now() - t0;

    const t1 = performance.now();
    const sha2 = DocumentExtractionHistoryService.computePdfSha256(primePdf);
    const pass2Ms = performance.now() - t1;

    expect(sha1).toBeDefined();
    expect(sha1).toBe(sha2);
    // Cached pass must be significantly faster and under 5ms
    expect(pass2Ms).toBeLessThanOrEqual(pass1Ms);
    expect(pass2Ms).toBeLessThan(5);
  });

  it('inspectPreExtractionDuplicates utilizes existing contentFingerprint and avoids duplicate reading', () => {
    const historySvc = new DocumentExtractionHistoryService({
      indexFilePath: path.resolve(process.cwd(), 'Extracts/test-doc-history.json'),
      autoBackfill: false
    });

    const mockFingerprint = '746a75f68169999966b0e79b3f05ac9a9b6e75be200a1cd2578c903a23a3c7cc';
    const result = historySvc.inspectPreExtractionDuplicates({
      files: [
        {
          path: primePdf,
          name: 'prime-supermarket-471805961-jeddah.pdf',
          contentFingerprint: mockFingerprint,
          pageCount: 4,
          pagesToProcess: [1, 2, 3, 4]
        }
      ],
      extractionPipelineMode: 'hybrid_v3'
    });

    expect(result.totalSelectedFiles).toBe(1);
    expect(result.totalSelectedPages).toBe(4);
    expect(result.perFile[0].fileFingerprint).toBe(mockFingerprint);
  });
});
