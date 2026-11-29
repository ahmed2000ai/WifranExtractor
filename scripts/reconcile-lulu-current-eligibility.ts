import fs from 'fs';
import path from 'path';
import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';
import { CatalogMatchingOrchestrator } from '../src/main/batch/catalogMatchingOrchestrator';
import { summarizeBatchReviewTriage, classifyOfferReviewTriage } from '../src/shared/utils/reviewTriageClassifier';

async function main() {
  console.log('========================================================================');
  console.log('  WIFRAN — LULU RECOVERY RECONCILIATION & ELIGIBILITY AUDIT             ');
  console.log('========================================================================\n');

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
  if (!manifest) {
    throw new Error('Manifest not found for batch ' + batchId);
  }

  console.log(`Loaded ${offers.length} unified batch offers.`);
  console.log(`Loaded manifest with ${Object.keys(manifest.proposals || {}).length} proposals.`);

  const triage = summarizeBatchReviewTriage({ offers, manifest });

  console.log('\n--- Authoritative Step 3 Dynamic Triage Summary ---');
  console.log(`Total Offers:         ${triage.total}`);
  console.log(`Ready to Publish:     ${triage.readyToPublishCount} (Ready: ${triage.readyCount})`);
  console.log(`Auto-Deferred:        ${triage.deferredCount}`);
  console.log(`Needs Review:         ${triage.needsReviewCount}`);
  console.log(`Blocked:              ${triage.blockedCount}`);
  console.log(`Already Published:    ${triage.publishedCount}`);

  // Load checkpoint
  const checkpoint = JSON.parse(fs.readFileSync('benchmark_results/lulu_recovery_checkpoint.json', 'utf8'));
  const recoveredList: any[] = checkpoint.recoveredOffersList || [];
  const unresolvedList: any[] = checkpoint.unresolvedAiOffersList || [];

  console.log(`\nCheckpoint Data: ${recoveredList.length} recovered records, ${unresolvedList.length} unresolved AI records.`);

  // Analyze disposition of the 48 recovered records
  const recoveredDispositions: Record<string, number> = {};
  const recoveredDetails: any[] = [];
  for (const r of recoveredList) {
    const offer = offers.find(o => o.batchOfferKey.includes(r.offerId));
    if (offer) {
      const tr = triage.byOfferKey[offer.batchOfferKey];
      const cat = tr ? tr.category : 'not_found';
      recoveredDispositions[cat] = (recoveredDispositions[cat] || 0) + 1;
      recoveredDetails.push({
        offerId: r.offerId,
        title: r.title,
        price: r.price,
        method: r.method,
        triageCategory: cat,
        diagnosticKind: tr?.diagnosticKind,
        reasons: tr?.reasons
      });
    }
  }

  console.log('\nDisposition of the 48 Recovered Offers in Current Step 3:');
  console.table(Object.entries(recoveredDispositions).map(([cat, count]) => ({ category: cat, count })));

  // Analyze the 34 unresolved AI offers (including apparel on pages 62-67)
  const unresolvedDetails: any[] = [];
  const unresolvedDispositions: Record<string, number> = {};
  for (const u of unresolvedList) {
    const offer = offers.find(o => o.batchOfferKey.includes(u.offerId));
    if (offer) {
      const tr = triage.byOfferKey[offer.batchOfferKey];
      const cat = tr ? tr.category : 'not_found';
      unresolvedDispositions[cat] = (unresolvedDispositions[cat] || 0) + 1;
      unresolvedDetails.push({
        offerId: u.offerId,
        pageNumber: u.pageNumber,
        titleEn: offer.titleEn,
        titleAr: offer.titleAr,
        promoPrice: offer.promoPrice,
        originalPrice: offer.originalPrice,
        brand: offer.brand,
        category: (offer as any).category || (offer as any).canonical?.product?.item_domain,
        triageCategory: cat,
        diagnosticKind: tr?.diagnosticKind,
        blockingReasons: tr?.blockingReasons,
        reviewReasons: tr?.reviewReasons
      });
    }
  }

  console.log('\nDisposition of the 34 AI-Unresolved Offers in Current Step 3:');
  console.table(Object.entries(unresolvedDispositions).map(([cat, count]) => ({ category: cat, count })));

  // Detailed breakdown of apparel offers on pages 62-67
  const apparelOffers = unresolvedDetails.filter(u => u.pageNumber >= 62 && u.pageNumber <= 67);
  console.log(`\nApparel / Garment Offers (Pages 62-67) Count: ${apparelOffers.length}`);
  console.log('Apparel Sample (first 5):', JSON.stringify(apparelOffers.slice(0, 5), null, 2));

  // Check the in-flight cancelled call: leaflet-001_p069_006
  const inFlightOffer = offers.find(o => o.batchOfferKey.includes('leaflet-001_p069_006'));
  console.log('\nIn-Flight Cancelled Offer (leaflet-001_p069_006):', {
    offerKey: inFlightOffer?.batchOfferKey,
    titleEn: inFlightOffer?.titleEn,
    promoPrice: inFlightOffer?.promoPrice,
    triageCategory: inFlightOffer ? triage.byOfferKey[inFlightOffer.batchOfferKey]?.category : null,
    reasons: inFlightOffer ? triage.byOfferKey[inFlightOffer.batchOfferKey]?.reasons : null
  });

  // Save full reconciliation details to file
  const outPath = path.resolve('benchmark_results/lulu_authoritative_reconciliation.json');
  fs.writeFileSync(outPath, JSON.stringify({
    timestamp: new Date().toISOString(),
    batchId,
    triageSummary: {
      total: triage.total,
      readyToPublish: triage.readyToPublishCount,
      autoDeferred: triage.deferredCount,
      needsReview: triage.needsReviewCount,
      blocked: triage.blockedCount
    },
    recoveredOffersAnalysis: {
      totalRecovered: recoveredList.length,
      dispositions: recoveredDispositions,
      details: recoveredDetails
    },
    unresolvedAiOffersAnalysis: {
      totalUnresolved: unresolvedList.length,
      dispositions: unresolvedDispositions,
      apparelCount: apparelOffers.length,
      details: unresolvedDetails
    },
    inFlightCancelledOffer: {
      offerId: 'leaflet-001_p069_006',
      titleEn: inFlightOffer?.titleEn,
      promoPrice: inFlightOffer?.promoPrice,
      status: 'UNKNOWN_IN_FLIGHT_CANCELLED',
      triage: inFlightOffer ? triage.byOfferKey[inFlightOffer.batchOfferKey] : null
    }
  }, null, 2), 'utf8');

  console.log(`\nReconciliation data written to: ${outPath}`);
}

main().catch(err => {
  console.error('Reconciliation error:', err);
  process.exit(1);
});
