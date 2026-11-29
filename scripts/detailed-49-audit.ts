import fs from 'fs';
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

  const needsReviewOffers: any[] = [];
  for (const [key, res] of Object.entries(triage.byOfferKey)) {
    if (res.category === 'needs_review') {
      const off = offers.find(o => o.batchOfferKey === key);
      const prop = manifest?.proposals?.[key];
      needsReviewOffers.push({
        key,
        offerId: off?.sourceOfferId,
        titleEn: off?.titleEn,
        titleAr: off?.titleAr,
        brand: off?.brand,
        promoPrice: off?.promoPrice,
        originalPrice: off?.originalPrice,
        sale_unit_type: off?.sale_unit_type,
        category: (off as any).category || (off as any).canonical?.product?.item_domain,
        assortment_status: off?.assortment_status || (off as any).canonical?.assortment?.status,
        v3RetentionMode: (off as any).v3RetentionMode || (off as any).canonical?.parent_offer_retention_mode,
        conflictCodes: off?.conflictCodes,
        quarantineReasons: off?.quarantineReasons,
        reviewReasons: res.reviewReasons,
        proposalDecision: prop?.decision,
        proposalValidationCodes: prop?.validationIssues?.map((i: any) => i.code) || []
      });
    }
  }

  console.log(`Total Needs Review: ${needsReviewOffers.length}`);
  fs.writeFileSync('benchmark_results/detailed_49_needs_review.json', JSON.stringify(needsReviewOffers, null, 2));
}

main().catch(console.error);
