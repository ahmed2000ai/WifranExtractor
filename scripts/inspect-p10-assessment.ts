import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';
import { assessOfferPublicationOutcome } from '../src/shared/utils/nonCatalogPublicationPolicy';

async function checkP10Assessment() {
  const batchOrch = new BatchOrchestrationService();
  const offers = await batchOrch.getUnifiedBatchOffers('batch-2026-11-21T23-57-41-3492ce');
  const p10 = offers.find(o => o.sourceOfferId === 'leaflet-001_p002_010');
  
  const assessment = assessOfferPublicationOutcome({ offer: p10! });
  console.log('Assessment result:', {
    outcome: assessment.outcome,
    quarantineReasons: assessment.quarantineReasons,
    correctionReasons: assessment.correctionReasons,
    isSafe: assessment.isSafeForNonCatalogPublication,
    isEligible: assessment.isEligibleForNonCatalogPublication
  });
  console.log('P10 raw item:', {
    titleEn: p10?.titleEn,
    titleAr: p10?.titleAr,
    sizeOrWeight: p10?.sizeOrWeight,
    each_size_value: p10?.each_size_value,
    each_size_unit: p10?.each_size_unit,
    inner_pack_count: p10?.inner_pack_count,
    canonical_quality: (p10?.canonical as any)?.quality
  });
}

checkP10Assessment().catch(console.error);
