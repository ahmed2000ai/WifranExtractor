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

  const needsReviewOffers: any[] = [];
  for (const [key, res] of Object.entries(triage.byOfferKey)) {
    if (res.category === 'needs_review') {
      const off = offers.find(o => o.batchOfferKey === key);
      needsReviewOffers.push({
        key,
        offerId: off?.sourceOfferId,
        pageNumber: off?.pageNumber,
        titleEn: off?.titleEn,
        titleAr: off?.titleAr,
        brand: off?.brand,
        promoPrice: off?.promoPrice,
        originalPrice: off?.originalPrice,
        sale_unit_type: off?.sale_unit_type,
        category: (off as any).category || (off as any).canonical?.product?.item_domain,
        commodityTag: (off as any).canonical?.commodity_tag,
        reviewReasons: res.reviewReasons,
        proposalDecision: manifest?.proposals?.[key]?.decision,
        proposalValidationIssues: manifest?.proposals?.[key]?.validationIssues
      });
    }
  }

  console.log(`Total Needs Review Offers: ${needsReviewOffers.length}`);

  // Split into 29 produce/deli vs 20 slash/assortment
  const produceDeli = needsReviewOffers.filter(o => 
    o.reviewReasons.some((r: string) => /commodity|produce|loose|fresh|unbranded/i.test(r)) ||
    o.category === 'fresh_produce' || o.category === 'meat' || o.category === 'seafood' || o.category === 'bakery' ||
    o.sale_unit_type === 'kg'
  );

  const slashAssortment = needsReviewOffers.filter(o => !produceDeli.includes(o));

  console.log(`Produce / Deli / Commodity Count: ${produceDeli.length}`);
  console.log(`Slash / Assortment / Multi-Option Count: ${slashAssortment.length}`);

  console.log('\n--- Produce / Deli Sample (first 5) ---');
  console.log(JSON.stringify(produceDeli.slice(0, 5), null, 2));

  console.log('\n--- Slash / Assortment Sample (first 5) ---');
  console.log(JSON.stringify(slashAssortment.slice(0, 5), null, 2));

  // Save full list
  fs.writeFileSync('benchmark_results/lulu_49_needs_review_analysis.json', JSON.stringify({
    total: needsReviewOffers.length,
    produceDeliCount: produceDeli.length,
    slashAssortmentCount: slashAssortment.length,
    produceDeli,
    slashAssortment
  }, null, 2));
}

main().catch(console.error);
