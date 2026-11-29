import { describe, it } from 'vitest';
import { BatchOrchestrationService } from '../batchOrchestrationService';
import { CatalogMatchingOrchestrator } from '../catalogMatchingOrchestrator';
import { summarizeBatchReviewTriage } from '../../../shared/utils/reviewTriageClassifier';

describe('Lulu Batch Reevaluation Audit', () => {
  it('inspects the 20 non-grocery offers that transitioned to Needs Review', async () => {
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
    const triage = summarizeBatchReviewTriage({ offers, manifest });

    const needsReviewList: any[] = [];
    for (const [key, res] of Object.entries(triage.byOfferKey)) {
      if (res.category === 'needs_review') {
        const offer = offers.find(o => o.batchOfferKey === key);
        needsReviewList.push({
          key,
          titleEn: offer?.titleEn,
          titleAr: offer?.titleAr,
          brand: offer?.brand,
          promoPrice: offer?.promoPrice,
          reviewReasons: res.reviewReasons,
          diagnosticKind: res.diagnosticKind
        });
      }
    }

    console.log(`Total Needs Review: ${needsReviewList.length}`);
    console.log('Sample Needs Review offers (first 5):', JSON.stringify(needsReviewList.slice(0, 5), null, 2));
    
    // Group by review reason
    const reasonCounts: Record<string, number> = {};
    for (const item of needsReviewList) {
      for (const r of item.reviewReasons) {
        reasonCounts[r] = (reasonCounts[r] || 0) + 1;
      }
    }
    console.log('Needs Review reasons frequency:', JSON.stringify(reasonCounts, null, 2));
  }, 60000);
});
