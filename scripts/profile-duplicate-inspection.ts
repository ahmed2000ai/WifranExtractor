import path from 'path';
import fs from 'fs';
import { DocumentExtractionHistoryService } from '../src/main/cache/documentExtractionHistoryService';

async function profile() {
  console.log('=== PROFILING inspectPreExtractionDuplicates ===');

  const historySvc = new DocumentExtractionHistoryService({
    indexFilePath: path.resolve(process.cwd(), 'Extracts/document-history-index.json'),
    autoBackfill: false // test without auto backfill first
  });

  const files = [
    {
      path: path.resolve(process.cwd(), 'Leaflets/kabayan-hypermarket-647804134-jeddah.pdf'),
      name: 'kabayan-hypermarket-647804134-jeddah.pdf',
      contentFingerprint: '9fbe46db01455c3e52bc0e9e3f36ad5983bb044c0a5ed48231f21456a4ee159f',
      pageCount: 24,
      pagesToProcess: [1, 4, 11]
    }
  ];

  console.log('Test 1: Running inspectPreExtractionDuplicates without backfill...');
  const t0 = performance.now();
  const res1 = historySvc.inspectPreExtractionDuplicates({
    files,
    extractionPipelineMode: 'hybrid_v3'
  });
  console.log(`Test 1 took: ${(performance.now() - t0).toFixed(2)} ms`);

  // Now inspect what backfillHistoricalExtractions does line by line
  console.log('\nTest 2: Profiling backfillHistoricalExtractions...');
  const extractsDir = path.resolve(process.cwd(), 'Extracts');
  const pdfSearchDirs = [path.resolve(process.cwd(), 'Leaflets')];

  const tIndexLoad = performance.now();
  const index = (historySvc as any).loadIndex();
  console.log(`loadIndex: ${(performance.now() - tIndexLoad).toFixed(2)} ms (pages in index: ${Object.keys(index.pages || {}).length})`);

  const tPrune = performance.now();
  let prunedCount = 0;
  for (const [key, rec] of Object.entries(index.pages as Record<string, any>)) {
    const missingResult = !rec.resultJsonPath || !fs.existsSync(rec.resultJsonPath);
    const missingDraft = !rec.stagedDraftPath || !fs.existsSync(rec.stagedDraftPath);
    const missingCrop = Array.isArray(rec.cropPaths) && rec.cropPaths.some((cp: string) => {
      try {
        return !cp || !fs.existsSync(cp) || fs.statSync(cp).size <= 0;
      } catch {
        return true;
      }
    });
    if (missingResult || missingDraft || missingCrop) {
      prunedCount++;
    }
  }
  console.log(`Pruning check: ${(performance.now() - tPrune).toFixed(2)} ms (pruned: ${prunedCount})`);

  // Test scanning batches
  const tBatches = performance.now();
  const batchesDir = path.join(extractsDir, 'batches');
  const batchEntries = fs.readdirSync(batchesDir, { withFileTypes: true }).filter(e => e.isDirectory());
  console.log(`Read ${batchEntries.length} batch directories: ${(performance.now() - tBatches).toFixed(2)} ms`);

  // Test lookupPdfPathBySha
  console.log('\nTest 3: Profiling lookupPdfPathBySha (directory scan of Leaflets/)...');
  const tShaScan = performance.now();
  for (const dir of pdfSearchDirs) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isFile() && /\.pdf$/i.test(ent.name)) {
        const fullPath = path.join(dir, ent.name);
        const tFileSha = performance.now();
        const sha = DocumentExtractionHistoryService.computePdfSha256(fullPath);
        const fSize = fs.statSync(fullPath).size / (1024 * 1024);
        console.log(`  - Hashing ${ent.name} (${fSize.toFixed(1)} MB): ${(performance.now() - tFileSha).toFixed(2)} ms`);
      }
    }
  }
  console.log(`Total PDF directory SHA scan: ${(performance.now() - tShaScan).toFixed(2)} ms`);

  // Test why inspectPreExtractionDuplicates took 8060ms in test
  console.log('\nTest 4: Running full backfillHistoricalExtractions...');
  const tBackfill = performance.now();
  historySvc.backfillHistoricalExtractions({ extractsDir, pdfSearchDirs });
  console.log(`backfillHistoricalExtractions: ${(performance.now() - tBackfill).toFixed(2)} ms`);

  console.log('\nTest 5: inspectPreExtractionDuplicates with 3 files...');
  const testFiles3 = [
    {
      path: path.resolve(process.cwd(), 'Leaflets/prime-supermarket-471805961-jeddah.pdf'),
      name: 'prime-supermarket-471805961-jeddah.pdf',
      pageCount: 4,
      pagesToProcess: [1, 2, 3, 4]
    },
    {
      path: path.resolve(process.cwd(), 'Leaflets/kabayan-hypermarket-647804134-jeddah.pdf'),
      name: 'kabayan-hypermarket-647804134-jeddah.pdf',
      pageCount: 24,
      pagesToProcess: [1, 4, 11]
    },
    {
      path: path.resolve(process.cwd(), 'Leaflets/danube-74803991-jeddah.pdf'),
      name: 'danube-74803991-jeddah.pdf',
      pageCount: 52,
      pagesToProcess: [1, 2, 3]
    }
  ];
  const tDup3 = performance.now();
  const res3 = historySvc.inspectPreExtractionDuplicates({
    files: testFiles3,
    extractionPipelineMode: 'hybrid_v3'
  });
  console.log(`inspectPreExtractionDuplicates (without pre-calculated fingerprint): ${(performance.now() - tDup3).toFixed(2)} ms`);
}

profile().catch(console.error);
