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

  const blockedOffers: any[] = [];
  for (const [key, res] of Object.entries(triage.byOfferKey)) {
    if (res.category === 'blocked') {
      const off = offers.find(o => o.batchOfferKey === key);
      blockedOffers.push({
        key,
        offerId: off?.sourceOfferId,
        pageNumber: off?.pageNumber,
        titleEn: off?.titleEn,
        titleAr: off?.titleAr,
        promoPrice: off?.promoPrice,
        originalPrice: off?.originalPrice,
        conflictCodes: off?.conflictCodes,
        quarantineReasons: off?.quarantineReasons,
        blockingReasons: res.blockingReasons,
        technicalReasons: res.technicalReasons
      });
    }
  }

  console.log(`Total Blocked Offers in Step 3: ${blockedOffers.length}`);
  console.log('\nAll 31 Blocked Offers:');
  blockedOffers.forEach((b, idx) => {
    console.log(`${idx + 1}. [${b.offerId}] (p.${b.pageNumber}) "${b.titleEn}" | Price: ${b.promoPrice} SAR`);
    console.log(`   Conflicts: [${(b.conflictCodes || []).join(', ')}]`);
    console.log(`   Blocking:  ${b.blockingReasons.join(' | ')}`);
  });

  // Group by primary blocking cause
  const causeGroups: Record<string, string[]> = {
    'Pack Quantity / Multi-pack Semantics': [],
    'EN/AR Measurement Discrepancy': [],
    'Price Role / Inversion Conflict': [],
    'Missing Unit Size (Unrecoverable Grocery)': [],
    'Assortment / Swatch Variant Conflict': [],
    'Other / Parent Card Quarantine': []
  };

  blockedOffers.forEach(b => {
    const conflicts = b.conflictCodes || [];
    const reasons = b.blockingReasons.join(' ');
    if (conflicts.includes('PROMO_QTY_VS_MFG_PACK_CONFLICT') || conflicts.includes('EN_AR_PACK_COUNT_CONFLICT') || reasons.includes('pack quantity')) {
      causeGroups['Pack Quantity / Multi-pack Semantics'].push(b.offerId);
    } else if (conflicts.includes('EN_AR_WEIGHT_VOLUME_CONFLICT') || reasons.includes('unit size and')) {
      causeGroups['EN/AR Measurement Discrepancy'].push(b.offerId);
    } else if (conflicts.includes('PRICE_ROLE_AMBIGUOUS') || conflicts.includes('ORIGINAL_PRICE_LESS_THAN_OFFER_PRICE') || reasons.includes('Price conflict')) {
      causeGroups['Price Role / Inversion Conflict'].push(b.offerId);
    } else if (reasons.includes('Size value and unit')) {
      causeGroups['Missing Unit Size (Unrecoverable Grocery)'].push(b.offerId);
    } else if (conflicts.includes('INCOMPLETE_VISIBLE_ASSORTMENT') || conflicts.includes('UNLABELED_SWATCH_OR_BOTTLE_VARIANTS')) {
      causeGroups['Assortment / Swatch Variant Conflict'].push(b.offerId);
    } else {
      causeGroups['Other / Parent Card Quarantine'].push(b.offerId);
    }
  });

  console.log('\n--- Blocked Offers Classification by Resolution Pathway ---');
  for (const [cause, ids] of Object.entries(causeGroups)) {
    console.log(`• ${cause}: ${ids.length} offers (${ids.slice(0, 4).join(', ')}${ids.length > 4 ? '...' : ''})`);
  }
}

main().catch(console.error);
