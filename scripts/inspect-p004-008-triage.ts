import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';
import { CatalogMatchingOrchestrator } from '../src/main/batch/catalogMatchingOrchestrator';
import { classifyOfferReviewTriage } from '../src/shared/utils/reviewTriageClassifier';
import { assessOfferPublicationOutcome } from '../src/shared/utils/nonCatalogPublicationPolicy';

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
  const off = offers.find(o => o.sourceOfferId === 'leaflet-001_p004_008')!;
  const prop = manifest?.proposals?.[off.batchOfferKey];
  
  const assessment = assessOfferPublicationOutcome({
    offer: off,
    proposal: prop,
    temporaryProducts: manifest?.temporaryProducts
  });

  const triage = classifyOfferReviewTriage({
    offer: off,
    proposal: prop,
    temporaryProducts: manifest?.temporaryProducts
  });

  console.log('offer.quarantineReasons:', off.quarantineReasons);
  console.log('offer.conflictCodes:', off.conflictCodes);
  console.log('offer.v3RetentionMode:', (off as any).v3RetentionMode);
  console.log('assessment.quarantineReasons:', assessment.quarantineReasons);
  console.log('assessment.outcome:', assessment.outcome);
  console.log('assessment.isSafeForNonCatalogPublication:', assessment.isSafeForNonCatalogPublication);
  console.log('triage.category:', triage.category);
  console.log('triage.blockingReasons:', triage.blockingReasons);
  console.log('triage.technicalReasons:', triage.technicalReasons);
}

main().catch(console.error);
