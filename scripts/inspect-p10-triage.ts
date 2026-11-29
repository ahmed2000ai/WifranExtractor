import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';
import { classifyOfferReviewTriage } from '../src/shared/utils/reviewTriageClassifier';

async function checkP10() {
  const batchOrch = new BatchOrchestrationService();
  const offers = await batchOrch.getUnifiedBatchOffers('batch-2026-11-21T23-57-41-3492ce');
  const p10 = offers.find(o => o.sourceOfferId === 'leaflet-001_p002_010');
  console.log('P10 in unifiedOffers:', {
    sourceOfferId: p10?.sourceOfferId,
    conflictCodes: p10?.conflictCodes,
    quarantineReasons: p10?.quarantineReasons,
    blockingErrors: p10?.blockingErrors,
    v3RetentionMode: p10?.v3RetentionMode,
    status: p10?.status
  });

  const triage = classifyOfferReviewTriage({ offer: p10! });
  console.log('P10 triage:', {
    category: triage.category,
    diagnosticKind: triage.diagnosticKind,
    blockingReasons: triage.blockingReasons,
    reviewReasons: triage.reviewReasons,
    assessmentQuarantines: triage.assessment.quarantineReasons
  });
}

checkP10().catch(console.error);
