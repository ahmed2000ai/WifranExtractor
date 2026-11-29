import { stat, readFile } from 'fs/promises';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { PDFDocument } from 'pdf-lib';
import { validatePdfFile } from '../src/main/pdf/pdfValidator';
import { inspectPdfFile } from '../src/main/ipc/fileDialogIpc';
import { sharedBatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';
import { DocumentExtractionHistoryService } from '../src/main/cache/documentExtractionHistoryService';

interface TimingBreakdown {
  file: string;
  sizeBytes: number;
  sizeMb: number;
  statMs: number;
  validateReadFileMs: number;
  validatePdfLibLoadMs: number;
  validateTotalMs: number;
  inspectSecondReadFileMs: number;
  inspectSha256HashMs: number;
  inspectMetadataLookupMs: number;
  inspectPdfFileTotalMs: number;
  streamingSha256Ms: number;
}

async function measureFile(filePath: string): Promise<TimingBreakdown> {
  const fileName = path.basename(filePath);
  const fileStats = await stat(filePath);
  const sizeMb = fileStats.size / (1024 * 1024);

  // 1. stat
  const t0 = performance.now();
  await stat(filePath);
  const statMs = performance.now() - t0;

  // 2. validate: readFile
  const t1 = performance.now();
  const fileBuffer = await readFile(filePath);
  const validateReadFileMs = performance.now() - t1;

  // 3. validate: PDFDocument.load
  const t2 = performance.now();
  const pdfDoc = await PDFDocument.load(fileBuffer, { ignoreEncryption: true });
  const pageCount = pdfDoc.getPageCount();
  const validatePdfLibLoadMs = performance.now() - t2;
  const validateTotalMs = validateReadFileMs + validatePdfLibLoadMs;

  // 4. inspect: second readFile
  const t3 = performance.now();
  const pdfBytes = await readFile(filePath);
  const inspectSecondReadFileMs = performance.now() - t3;

  // 5. inspect: SHA-256 hash
  const t4 = performance.now();
  const contentFingerprint = crypto.createHash('sha256').update(pdfBytes).digest('hex');
  const inspectSha256HashMs = performance.now() - t4;

  // 6. Streaming SHA-256 (alternative without buffering entire file in JS memory)
  const t5 = performance.now();
  const streamingSha = await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (d) => hash.update(d));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
  const streamingSha256Ms = performance.now() - t5;

  // 7. Full inspectPdfFile call
  const t6 = performance.now();
  const inspected = await inspectPdfFile(filePath);
  const inspectPdfFileTotalMs = performance.now() - t6;
  const inspectMetadataLookupMs = Math.max(0, inspectPdfFileTotalMs - validateTotalMs - inspectSecondReadFileMs - inspectSha256HashMs);

  return {
    file: fileName,
    sizeBytes: fileStats.size,
    sizeMb: Number(sizeMb.toFixed(2)),
    statMs: Number(statMs.toFixed(2)),
    validateReadFileMs: Number(validateReadFileMs.toFixed(2)),
    validatePdfLibLoadMs: Number(validatePdfLibLoadMs.toFixed(2)),
    validateTotalMs: Number(validateTotalMs.toFixed(2)),
    inspectSecondReadFileMs: Number(inspectSecondReadFileMs.toFixed(2)),
    inspectSha256HashMs: Number(inspectSha256HashMs.toFixed(2)),
    inspectMetadataLookupMs: Number(inspectMetadataLookupMs.toFixed(2)),
    inspectPdfFileTotalMs: Number(inspectPdfFileTotalMs.toFixed(2)),
    streamingSha256Ms: Number(streamingSha256Ms.toFixed(2))
  };
}

async function measureDuplicateCheck(files: Array<{ path: string; name: string; pageCount: number; fingerprint: string }>) {
  console.log('\n--- MEASURING DUPLICATE INSPECTION (sharedBatchOrchestrationService.inspectPreExtractionDuplicates) ---');

  const historySvc = new DocumentExtractionHistoryService({
    indexFilePath: path.resolve(process.cwd(), 'Extracts/document-history-index.json'),
    autoBackfill: true
  });

  // Measure initial ensureBackfilled
  const t0 = performance.now();
  const backfillResult = historySvc.backfillHistoricalExtractions({
    extractsDir: path.resolve(process.cwd(), 'Extracts'),
    pdfSearchDirs: [path.resolve(process.cwd(), 'Leaflets')]
  });
  const backfillMs = performance.now() - t0;
  console.log(`Backfill Historical Extractions took: ${backfillMs.toFixed(2)} ms`);
  console.log(`  Scanned Batches: ${backfillResult.scannedBatchesCount}`);
  console.log(`  Scanned Leaflets: ${backfillResult.scannedLeafletsCount}`);
  console.log(`  Indexed Pages: ${backfillResult.indexedPagesCount}`);

  // Measure duplicate check with backfilled cache
  const t1 = performance.now();
  const checkResult = historySvc.inspectPreExtractionDuplicates({
    files: files.map(f => ({
      path: f.path,
      name: f.name,
      contentFingerprint: f.fingerprint,
      pageCount: f.pageCount,
      pagesToProcess: Array.from({ length: f.pageCount }, (_, i) => i + 1)
    })),
    extractionPipelineMode: 'hybrid_v3'
  });
  const dupCheckMs = performance.now() - t1;
  console.log(`inspectPreExtractionDuplicates (after backfill) took: ${dupCheckMs.toFixed(2)} ms`);
  console.log(`  Duplicates/Overlaps detected: ${checkResult.hasDuplicatesOrOverlaps}`);
  console.log(`  Reusable pages: ${checkResult.totalReusablePages}`);
  console.log(`  Payable pages: ${checkResult.totalPayablePages}`);

  return { backfillMs, dupCheckMs };
}

async function main() {
  console.log('=== WIFRAN PDF IMPORT TIMINGS & BOTTLENECK DIAGNOSIS ===\n');

  const testFiles = [
    path.resolve(process.cwd(), 'Leaflets/prime-supermarket-471805961-jeddah.pdf'),
    path.resolve(process.cwd(), 'Leaflets/kabayan-hypermarket-647804134-jeddah.pdf'),
    path.resolve(process.cwd(), 'Leaflets/danube-74803991-jeddah.pdf')
  ];

  const results: TimingBreakdown[] = [];
  const inspectedFilesForDup: Array<{ path: string; name: string; pageCount: number; fingerprint: string }> = [];

  for (const fp of testFiles) {
    if (!fs.existsSync(fp)) {
      console.warn(`File not found: ${fp}`);
      continue;
    }
    console.log(`Measuring: ${path.basename(fp)}...`);
    const r = await measureFile(fp);
    results.push(r);
    const inspected = await inspectPdfFile(fp);
    inspectedFilesForDup.push({
      path: fp,
      name: inspected.name,
      pageCount: inspected.pageCount || 1,
      fingerprint: inspected.contentFingerprint || ''
    });
  }

  console.log('\n--- RESULTS SUMMARY (in milliseconds) ---');
  console.table(results);

  await measureDuplicateCheck(inspectedFilesForDup);
}

main().catch(console.error);
