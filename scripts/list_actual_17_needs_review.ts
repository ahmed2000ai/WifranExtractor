import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';
import { CatalogMatchingOrchestrator } from '../src/main/batch/catalogMatchingOrchestrator';
import { summarizeBatchReviewTriage } from '../src/shared/utils/reviewTriageClassifier';

async function main() {
  const batchId = 'batch-2026-11-19T23-26-10-ff5585';
  const batchSvc = new BatchOrchestrationService();
  const offers = await batchSvc.getUnifiedBatchOffers(batchId);
  const matchingOrchestrator = new CatalogMatchingOrchestrator(
    undefined, undefined, undefined, undefined, batchSvc.getBatchesBaseDir()
  );
  const manifest = matchingOrchestrator.loadManifest(batchId);
  const triage = summarizeBatchReviewTriage({ offers, manifest: manifest! });

  console.log(`Step 3 Triage: Total=${triage.total}, Ready=${triage.readyCount}, NeedsReview=${triage.needsReviewCount}, Deferred=${triage.deferredCount}, Blocked=${triage.blockedCount}`);

  console.log(`\n=== ALL ${triage.needsReviewCount} OFFERS IN NEEDS REVIEW ===`);
  let idx = 1;
  for (const [key, res] of Object.entries(triage.byOfferKey)) {
    if (res.category === 'needs_review') {
      const off = offers.find(o => o.batchOfferKey === key);
      console.log(`${idx++}. [${off?.sourceOfferId}] "${off?.titleEn}" | Brand: "${off?.brand}" | Price: ${off?.promoPrice} | Reasons: ${res.reviewReasons.join(' | ')}`);
    }
  }

  console.log(`\n=== CHECKING IF p019_009 IS IN READY OR REVIEW ===`);
  const loackerKey = offers.find(o => o.sourceOfferId === 'leaflet-001_p019_009')?.batchOfferKey;
  if (loackerKey) {
    const loackerTriage = triage.byOfferKey[loackerKey];
    console.log(`p019_009 triage category: ${loackerTriage.category}`);
  }
}

main().catch(console.error);
