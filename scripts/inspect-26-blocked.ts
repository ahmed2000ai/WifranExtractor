import fs from 'fs';
import path from 'path';
import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';
import { CatalogMatchingOrchestrator } from '../src/main/batch/catalogMatchingOrchestrator';
import { summarizeBatchReviewTriage } from '../src/shared/utils/reviewTriageClassifier';

async function main() {
  const batchId = 'batch-2026-11-19T23-26-10-ff5585';
  const batchSvc = new BatchOrchestrationService();
  const offers = await batchSvc.getUnifiedBatchOffers(batchId);
  const matchingOrchestrator = new CatalogMatchingOrchestrator(
    undefined,
    undefined,
    undefined,
    undefined,
    batchSvc.getBatchesBaseDir()
  );
  const manifest = matchingOrchestrator.loadManifest(batchId);
  const triage = summarizeBatchReviewTriage({ offers, manifest: manifest! });

  const cp = JSON.parse(fs.readFileSync('benchmark_results/lulu_recovery_checkpoint.json', 'utf8'));
  const recList = cp.recoveredOffersList;

  const blockedRecovered: any[] = [];
  for (const r of recList) {
    const off = offers.find(o => o.batchOfferKey.includes(r.offerId));
    if (off) {
      const tr = triage.byOfferKey[off.batchOfferKey];
      if (tr && tr.category === 'blocked') {
        blockedRecovered.push({
          offerId: r.offerId,
          method: r.method,
          titleEn: off.titleEn,
          titleAr: off.titleAr,
          promoPrice: off.promoPrice,
          originalPrice: off.originalPrice,
          inner_pack_count: off.inner_pack_count,
          each_size_value: off.each_size_value,
          each_size_unit: off.each_size_unit,
          total_content_value: off.total_content_value,
          total_content_unit: off.total_content_unit,
          conflictCodes: off.conflictCodes,
          quarantineReasons: off.quarantineReasons,
          blockingReasons: tr.blockingReasons,
          technicalReasons: tr.technicalReasons
        });
      }
    }
  }

  console.log(`Blocked Recovered Offers Count: ${blockedRecovered.length}`);
  console.log(JSON.stringify(blockedRecovered, null, 2));

  // Count conflict codes across these 26
  const conflictFreq: Record<string, number> = {};
  blockedRecovered.forEach(b => {
    (b.conflictCodes || []).forEach((c: string) => {
      conflictFreq[c] = (conflictFreq[c] || 0) + 1;
    });
  });
  console.log('\nConflict codes frequency across the 26 blocked recovered offers:');
  console.table(Object.entries(conflictFreq).map(([code, count]) => ({ code, count })));
}

main().catch(console.error);
