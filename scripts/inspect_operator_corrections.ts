import fs from 'fs';
import path from 'path';
import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';
import { CatalogMatchingOrchestrator } from '../src/main/batch/catalogMatchingOrchestrator';
import { classifyOfferReviewTriage } from '../src/shared/utils/reviewTriageClassifier';
import { assessOfferPublicationOutcome } from '../src/shared/utils/nonCatalogPublicationPolicy';

async function main() {
  const batchId = 'batch-2026-11-19T23-26-10-ff5585';
  const batchSvc = new BatchOrchestrationService();
  const offers = await batchSvc.getUnifiedBatchOffers(batchId);
  const matchingOrchestrator = new CatalogMatchingOrchestrator(
    undefined, undefined, undefined, undefined, batchSvc.getBatchesBaseDir()
  );
  const manifest = matchingOrchestrator.loadManifest(batchId);

  const targetIds = ['leaflet-001_p014_009', 'leaflet-001_p019_009'];

  for (const id of targetIds) {
    const offer = offers.find(o => o.batchOfferKey.includes(id) || o.sourceOfferId === id);
    if (!offer) {
      console.log(`Offer ${id} NOT FOUND!`);
      continue;
    }
    const prop = manifest?.proposals?.[offer.batchOfferKey];
    const app = manifest?.nonCatalogApprovals?.[offer.batchOfferKey];
    const assess = assessOfferPublicationOutcome({ offer, proposal: prop, approval: app });
    const triage = classifyOfferReviewTriage({ offer, proposal: prop, approval: app });

    console.log(`\n======================================================`);
    console.log(`AUDITING ${id}`);
    console.log(`TitleEn:         "${offer.titleEn}"`);
    console.log(`TitleAr:         "${offer.titleAr}"`);
    console.log(`Brand:           "${offer.brand}" (En: "${offer.brandEn}", Ar: "${offer.brandAr}")`);
    console.log(`PromoPrice:      ${offer.promoPrice} | OriginalPrice: ${offer.originalPrice}`);
    console.log(`Packs:           inner=${offer.inner_pack_count}, each=${offer.each_size_value}${offer.each_size_unit}, tot=${offer.total_content_value}${offer.total_content_unit}, sale=${offer.sale_unit_type}`);
    console.log(`v3RetentionMode: ${offer.v3RetentionMode}`);
    console.log(`operatorEdited:  ${offer.operatorEdited}`);
    console.log(`Proposal:        decision=${prop?.decision}, operatorDecision=${prop?.operatorDecision}`);
    console.log(`Approval:        decision=${app?.decision}`);
    console.log(`Assessment:      outcome=${assess.outcome}, isEligible=${assess.isEligibleForNonCatalogPublication}, isSafe=${assess.isSafeForNonCatalogPublication}, category=${assess.category}`);
    console.log(`Quarantines:    `, assess.quarantineReasons);
    console.log(`Triage Category: ${triage.category}`);
    console.log(`DiagnosticKind:  ${triage.diagnosticKind}`);
    console.log(`BlockingReasons: `, triage.blockingReasons);
    console.log(`ReviewReasons:   `, triage.reviewReasons);
    console.log(`ValidationIssues:`, prop?.validationIssues);
  }
}

main().catch(console.error);
