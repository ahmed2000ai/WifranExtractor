import fs from 'fs';
import path from 'path';
import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';
import { CatalogMatchingOrchestrator } from '../src/main/batch/catalogMatchingOrchestrator';
import { summarizeBatchReviewTriage, classifyOfferReviewTriage } from '../src/shared/utils/reviewTriageClassifier';
import { revalidateOfferItem } from '../src/shared/utils/offerRevalidation';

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
  const baselineTriage = summarizeBatchReviewTriage({ offers, manifest: manifest! });

  console.log('Baseline Step 3 (current disk state):');
  console.log(`  Ready:        ${baselineTriage.readyToPublishCount}`);
  console.log(`  Auto-Deferred:${baselineTriage.deferredCount}`);
  console.log(`  Needs Review: ${baselineTriage.needsReviewCount}`);
  console.log(`  Blocked:      ${baselineTriage.blockedCount}`);

  // Simulate applying confirmConflictResolution on the 23 AI-verified and 8 deterministically verified offers
  const cp = JSON.parse(fs.readFileSync('benchmark_results/lulu_recovery_checkpoint.json', 'utf8'));
  const recMap = new Map<string, any>();
  cp.recoveredOffersList.forEach((r: any) => recMap.set(r.offerId, r));

  const simulatedOffers = offers.map(off => {
    const cloned = { ...off };
    const offerId = off.sourceOfferId;
    if (recMap.has(offerId)) {
      const rec = recMap.get(offerId);
      // Revalidate with confirmConflictResolution: true
      const reval = revalidateOfferItem({
        item: {
          ...cloned,
          priceAfter: cloned.promoPrice,
          priceBefore: cloned.originalPrice,
          brand: cloned.brandEn || cloned.brand || cloned.brandAr,
          conflictCodes: cloned.conflictCodes,
          productThumbLocalPath: cloned.productThumbLocalPath
        },
        leafletMetadata: {
          supermarketId: cloned.supermarketId,
          locationScope: cloned.locationScope,
          cityId: cloned.cityId,
          regionId: cloned.regionId,
          offerStartDate: cloned.offerStartDate,
          offerEndDate: cloned.offerEndDate,
          metadataStatus: 'operator_verified'
        },
        confirmConflictResolution: true
      });

      cloned.conflictCodes = reval.conflictCodes;
      cloned.quarantineReasons = reval.quarantineReasons;
      cloned.blockingErrors = reval.blockingErrors;
      cloned.warnings = reval.warnings;
    }
    return cloned;
  });

  const simTriage = summarizeBatchReviewTriage({ offers: simulatedOffers, manifest: manifest! });

  console.log('\nSimulated Step 3 with Verified Confirmations Applied:');
  console.log(`  Ready to Publish: ${simTriage.readyToPublishCount} (+${simTriage.readyToPublishCount - baselineTriage.readyToPublishCount})`);
  console.log(`  Auto-Deferred:    ${simTriage.deferredCount}`);
  console.log(`  Needs Review:     ${simTriage.needsReviewCount} (+${simTriage.needsReviewCount - baselineTriage.needsReviewCount})`);
  console.log(`  Blocked:          ${simTriage.blockedCount} (${simTriage.blockedCount - baselineTriage.blockedCount})`);

  console.log('\nRemaining Blocked Offers in Simulation:');
  for (const [key, res] of Object.entries(simTriage.byOfferKey)) {
    if (res.category === 'blocked') {
      const off = simulatedOffers.find(o => o.batchOfferKey === key);
      console.log(`  [${off?.sourceOfferId}] "${off?.titleEn}": ${res.blockingReasons.join(' | ')}`);
    }
  }
}

main().catch(console.error);
