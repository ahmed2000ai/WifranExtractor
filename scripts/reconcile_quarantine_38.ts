import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';
import { CatalogMatchingOrchestrator } from '../src/main/batch/catalogMatchingOrchestrator';
import { CatalogPublicationService } from '../src/main/db/catalogPublicationService';
import { summarizeBatchReviewTriage, classifyOfferReviewTriage } from '../src/shared/utils/reviewTriageClassifier';
import { assessOfferPublicationOutcome } from '../src/shared/utils/nonCatalogPublicationPolicy';

async function main() {
  const batchId = 'batch-2026-11-19T23-26-10-ff5585';
  const batchSvc = new BatchOrchestrationService();
  const offers = await batchSvc.getUnifiedBatchOffers(batchId);
  const matchingOrchestrator = new CatalogMatchingOrchestrator(
    undefined, undefined, undefined, undefined, batchSvc.getBatchesBaseDir()
  );
  const manifest = matchingOrchestrator.loadManifest(batchId);

  const pubService = new CatalogPublicationService();
  const preflight = await pubService.assessPublicationPreflight({
    manifest: manifest!,
    offers,
    context: 'DEVELOPMENT_TEST'
  });

  console.log(`Preflight Quarantined Count: ${preflight.quarantinedOffersCount}`);
  console.log(`Preflight Deferred Count:    ${preflight.deferredOfferKeys.length}`);
  console.log(`Preflight Eligible Count:    ${preflight.eligibleOfferKeys.length}`);

  // Re-run loop from assessPublicationPreflight to identify each quarantined offer
  const triage = summarizeBatchReviewTriage({ offers, manifest: manifest! });

  const quarantinedOffers: any[] = [];
  for (const offer of offers) {
    const proposal = manifest!.proposals[offer.batchOfferKey];
    const approval = manifest!.nonCatalogApprovals?.[offer.batchOfferKey];
    const tr = triage.byOfferKey[offer.batchOfferKey];
    const assess = assessOfferPublicationOutcome({
      offer,
      proposal,
      temporaryProducts: manifest!.temporaryProducts,
      approval
    });

    const isExplicitlyApprovedByOperator =
      approval?.decision === 'approved' ||
      (proposal?.decision === 'existing' && proposal.operatorDecision === 'approved');

    // In assessPublicationPreflight:
    // Case 1: temporary product rejected or triage.category === 'blocked' -> quarantinedOffersCount++
    // Case 2: existing product rejected or triage !== ready -> quarantinedOffersCount++
    // Case 3: approved_non_catalog but triage !== ready -> quarantinedOffersCount++
    // Case 4: other outcome where assess.outcome === 'quarantined' or tr.category === 'blocked' -> quarantinedOffersCount++
    let isQuarantined = false;
    let reason = '';

    if (assess.outcome === 'approved_non_catalog' || (tr.category === 'ready' && assess.isSafeForNonCatalogPublication)) {
      if (tr.category !== 'ready') {
        isQuarantined = true;
        reason = 'Approved non-catalog but triage not ready';
      }
    } else {
      if (assess.quarantineReasons.length > 0 || tr.category === 'blocked') {
        isQuarantined = true;
        reason = `Quarantined (quarantineReasons: ${assess.quarantineReasons.join(', ') || 'none'}, triage: ${tr.category})`;
      }
    }

    if (isQuarantined) {
      quarantinedOffers.push({
        id: offer.sourceOfferId,
        titleEn: offer.titleEn,
        promoPrice: offer.promoPrice,
        triageCategory: tr.category,
        diagnosticKind: tr.diagnosticKind,
        reason,
        quarantineReasons: assess.quarantineReasons
      });
    }
  }

  console.log(`\nTotal Quarantined Offers Identified: ${quarantinedOffers.length}`);
  console.log(`Breakdown by triage category:`);
  const catCounts: Record<string, number> = {};
  for (const q of quarantinedOffers) {
    catCounts[q.triageCategory] = (catCounts[q.triageCategory] || 0) + 1;
  }
  console.table(catCounts);

  console.log(`\nDetailed Quarantined List:`);
  quarantinedOffers.forEach((q, idx) => {
    console.log(`${idx + 1}. [${q.id}] (${q.triageCategory} / ${q.diagnosticKind}) "${q.titleEn}" price=${q.promoPrice} -> ${q.reason}`);
  });
}

main().catch(console.error);
