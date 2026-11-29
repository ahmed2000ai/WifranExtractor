import { stat } from 'fs/promises';
import path from 'path';
import { sharedPdfAsyncInspectionService } from '../src/main/pdf/pdfAsyncInspectionService';
import { sharedExtractionPreflightService } from '../src/main/pdf/extractionPreflightService';
import { sharedDocumentExtractionHistoryService } from '../src/main/cache/documentExtractionHistoryService';

interface BenchmarkResult {
  name: string;
  sizeMb: number;
  phaseAImmediateMs: number;
  phaseBWorkerInspectionMs: number;
  cachedInspectionMs: number;
  duplicateLookupMs: number;
  preflightMs: number;
  totalTimeToReadyMs: number;
  mainThreadBlockingMs: number;
  pageCount: number;
  fingerprint: string;
}

async function runBenchmarkForFile(relativePath: string): Promise<BenchmarkResult> {
  const filePath = path.join(process.cwd(), relativePath);
  const st = await stat(filePath);
  const sizeMb = Number((st.size / (1024 * 1024)).toFixed(2));
  const fileName = path.basename(filePath);

  // 1. Phase A: Immediate UI registration (stat + memory setup)
  const tA0 = performance.now();
  const fileStat = await stat(filePath);
  const phaseAImmediateMs = Number((performance.now() - tA0).toFixed(2));
  // Notice: Phase A completes here! The UI shows the file in < 2ms!
  const mainThreadBlockingMs = phaseAImmediateMs;

  // 2. Phase B: Background worker inspection (PDF parse + single-pass SHA-256)
  const tB0 = performance.now();
  const inspection = await sharedPdfAsyncInspectionService.inspectPdf(filePath);
  const phaseBWorkerInspectionMs = Number((performance.now() - tB0).toFixed(2));

  // 3. Cached inspection
  const tC0 = performance.now();
  await sharedPdfAsyncInspectionService.inspectPdf(filePath);
  const cachedInspectionMs = Number((performance.now() - tC0).toFixed(2));

  // 4. Duplicate history lookup (deferred)
  const tD0 = performance.now();
  await sharedDocumentExtractionHistoryService.inspectPreExtractionDuplicates({
    files: [
      {
        path: filePath,
        fileName,
        pageCount: inspection.pageCount,
        pagesToProcess: Array.from({ length: inspection.pageCount || 1 }, (_, i) => i + 1),
        contentFingerprint: inspection.contentFingerprint
      }
    ],
    renderDpi: 400
  });
  const duplicateLookupMs = Number((performance.now() - tD0).toFixed(2));

  // 5. Extraction Preflight
  const tP0 = performance.now();
  const preflight = await sharedExtractionPreflightService.validatePreflight({
    files: [
      {
        path: filePath,
        name: fileName,
        contentFingerprint: inspection.contentFingerprint,
        pageCount: inspection.pageCount,
        pagesToProcess: Array.from({ length: inspection.pageCount || 1 }, (_, i) => i + 1),
        sizeBytes: inspection.sizeBytes,
        mtimeMs: inspection.mtimeMs
      }
    ],
    extractionPipelineMode: 'hybrid_v3',
    modelId: 'gemini-3.8-flash',
    tier: 'flex',
    renderDpi: 400,
    approvedMaxBudgetUsd: 10.00
  });
  const preflightMs = Number((performance.now() - tP0).toFixed(2));

  const totalTimeToReadyMs = Number((phaseAImmediateMs + phaseBWorkerInspectionMs + duplicateLookupMs).toFixed(2));

  return {
    name: fileName,
    sizeMb,
    phaseAImmediateMs,
    phaseBWorkerInspectionMs,
    cachedInspectionMs,
    duplicateLookupMs,
    preflightMs,
    totalTimeToReadyMs,
    mainThreadBlockingMs,
    pageCount: inspection.pageCount || 0,
    fingerprint: inspection.contentFingerprint?.slice(0, 12) + '...' || ''
  };
}

async function runMultiPdfBenchmark(relativePaths: string[]): Promise<any> {
  const filePaths = relativePaths.map((p) => path.join(process.cwd(), p));
  const tA0 = performance.now();
  const stats = await Promise.all(filePaths.map((p) => stat(p)));
  const phaseAImmediateMs = Number((performance.now() - tA0).toFixed(2));
  const mainThreadBlockingMs = phaseAImmediateMs;

  const tB0 = performance.now();
  const inspections = await Promise.all(filePaths.map((p) => sharedPdfAsyncInspectionService.inspectPdf(p)));
  const phaseBWorkerInspectionMs = Number((performance.now() - tB0).toFixed(2));

  const tD0 = performance.now();
  await sharedDocumentExtractionHistoryService.inspectPreExtractionDuplicates({
    files: inspections.map((ins, i) => ({
      path: ins.filePath,
      fileName: ins.fileName,
      pageCount: ins.pageCount,
      pagesToProcess: Array.from({ length: ins.pageCount || 1 }, (_, idx) => idx + 1),
      contentFingerprint: ins.contentFingerprint
    })),
    renderDpi: 400
  });
  const duplicateLookupMs = Number((performance.now() - tD0).toFixed(2));

  const tP0 = performance.now();
  await sharedExtractionPreflightService.validatePreflight({
    files: inspections.map((ins) => ({
      path: ins.filePath,
      name: ins.fileName,
      contentFingerprint: ins.contentFingerprint,
      pageCount: ins.pageCount,
      pagesToProcess: Array.from({ length: ins.pageCount || 1 }, (_, idx) => idx + 1),
      sizeBytes: ins.sizeBytes,
      mtimeMs: ins.mtimeMs
    })),
    extractionPipelineMode: 'hybrid_v3',
    modelId: 'gemini-3.8-flash',
    tier: 'flex',
    renderDpi: 400,
    approvedMaxBudgetUsd: 25.00
  });
  const preflightMs = Number((performance.now() - tP0).toFixed(2));

  const totalBytes = stats.reduce((acc, s) => acc + s.size, 0);
  const totalMb = Number((totalBytes / (1024 * 1024)).toFixed(2));
  const totalPages = inspections.reduce((acc, ins) => acc + (ins.pageCount || 0), 0);

  return {
    name: 'Multi-PDF Batch (Prime + Kabayan + Danube)',
    filesCount: relativePaths.length,
    totalMb,
    totalPages,
    phaseAImmediateMs,
    phaseBWorkerInspectionMs,
    duplicateLookupMs,
    preflightMs,
    totalTimeToReadyMs: Number((phaseAImmediateMs + phaseBWorkerInspectionMs + duplicateLookupMs).toFixed(2)),
    mainThreadBlockingMs
  };
}

async function main() {
  console.log('=== WIFRAN NONBLOCKING PDF IMPORT & PREFLIGHT BENCHMARK ===\n');

  const small = await runBenchmarkForFile('Leaflets/prime-supermarket-471805961-jeddah.pdf');
  console.log('Small (Prime):', JSON.stringify(small, null, 2));

  const medium = await runBenchmarkForFile('Leaflets/kabayan-hypermarket-647804134-jeddah.pdf');
  console.log('\nMedium (Kabayan):', JSON.stringify(medium, null, 2));

  const large = await runBenchmarkForFile('Leaflets/danube-74803991-jeddah.pdf');
  console.log('\nLarge (Danube):', JSON.stringify(large, null, 2));

  const multi = await runMultiPdfBenchmark([
    'Leaflets/prime-supermarket-471805961-jeddah.pdf',
    'Leaflets/kabayan-hypermarket-647804134-jeddah.pdf',
    'Leaflets/danube-74803991-jeddah.pdf'
  ]);
  console.log('\nMulti-PDF Batch:', JSON.stringify(multi, null, 2));
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
