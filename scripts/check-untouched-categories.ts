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

  const cp = JSON.parse(fs.readFileSync('benchmark_results/lulu_recovery_checkpoint.json', 'utf8'));
  const recIds = new Set(cp.recoveredOffersList.map((x: any) => x.offerId));
  const unresIds = new Set(cp.unresolvedAiOffersList.map((x: any) => x.offerId));

  const bak = JSON.parse(fs.readFileSync('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json.bak', 'utf8'));
  const nonReadyBak = bak.items.filter((x: any) => x.status !== 'ready').map((x: any) => x.sourceOfferId);
  const untouched = nonReadyBak.filter((id: string) => !recIds.has(id) && !unresIds.has(id));

  console.log(`Untouched items count: ${untouched.length}`);

  const untouchedCats: Record<string, number> = {};
  const untouchedDetails: any[] = [];
  for (const id of untouched) {
    const off = offers.find(o => o.batchOfferKey.includes(id));
    if (off) {
      const tr = triage.byOfferKey[off.batchOfferKey];
      const cat = tr ? tr.category : 'unknown';
      untouchedCats[cat] = (untouchedCats[cat] || 0) + 1;
      untouchedDetails.push({
        id,
        titleEn: off.titleEn,
        promoPrice: off.promoPrice,
        cat,
        reasons: tr?.reasons
      });
    }
  }

  console.log('Untouched items Step 3 triage breakdown:');
  console.table(Object.entries(untouchedCats).map(([cat, count]) => ({ category: cat, count })));

  console.log('\nOf the untouched items, how many are Ready:');
  const readyUntouched = untouchedDetails.filter(x => x.cat === 'ready');
  console.log(`Ready untouched: ${readyUntouched.length}`);
  console.log('Sample Ready untouched (first 5):', readyUntouched.slice(0, 5));

  const needsReviewUntouched = untouchedDetails.filter(x => x.cat === 'needs_review');
  console.log(`Needs Review untouched: ${needsReviewUntouched.length}`);

  const blockedUntouched = untouchedDetails.filter(x => x.cat === 'blocked');
  console.log(`Blocked untouched: ${blockedUntouched.length}`);
  console.log('Blocked untouched list:', blockedUntouched);

  const deferredUntouched = untouchedDetails.filter(x => x.cat === 'deferred');
  console.log(`Deferred untouched: ${deferredUntouched.length}`);
}

main().catch(console.error);
