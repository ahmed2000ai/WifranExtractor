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

  console.log('=== REMAINING 14 BLOCKED OFFERS ===');
  for (const [key, res] of Object.entries(triage.byOfferKey)) {
    if (res.category === 'blocked') {
      const off = offers.find(o => o.batchOfferKey === key);
      console.log(`- ${off?.sourceOfferId}: [${res.blockingReasons.join('; ')}] | "${off?.titleEn}"`);
    }
  }

  console.log('\n=== REMAINING 19 NEEDS REVIEW OFFERS ===');
  for (const [key, res] of Object.entries(triage.byOfferKey)) {
    if (res.category === 'needs_review') {
      const off = offers.find(o => o.batchOfferKey === key);
      console.log(`- ${off?.sourceOfferId}: [${res.reviewReasons.join('; ')}] | "${off?.titleEn}"`);
    }
  }
}

main().catch(console.error);
