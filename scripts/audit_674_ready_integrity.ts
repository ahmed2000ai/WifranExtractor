import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';
import { CatalogMatchingOrchestrator } from '../src/main/batch/catalogMatchingOrchestrator';
import { summarizeBatchReviewTriage } from '../src/shared/utils/reviewTriageClassifier';
import fs from 'fs';
import path from 'path';

async function main() {
  const batchId = 'batch-2026-11-19T23-26-10-ff5585';
  const batchSvc = new BatchOrchestrationService();
  const offers = await batchSvc.getUnifiedBatchOffers(batchId);
  const matchingOrchestrator = new CatalogMatchingOrchestrator(
    undefined, undefined, undefined, undefined, batchSvc.getBatchesBaseDir()
  );
  const manifest = matchingOrchestrator.loadManifest(batchId);
  const triage = summarizeBatchReviewTriage({ offers, manifest: manifest! });

  const bakPath = path.resolve('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json.bak');
  const bak = JSON.parse(fs.readFileSync(bakPath, 'utf8'));
  const bakMap = new Map<string, any>();
  bak.items.forEach((it: any) => bakMap.set(it.id, it));

  console.log(`Auditing ${triage.readyCount} Ready offers for integrity...`);

  let invalidPrices = 0;
  let identityMismatches = 0;
  let conflictIssues = 0;
  let missingTitles = 0;
  let sampleReady: any[] = [];

  for (const [key, res] of Object.entries(triage.byOfferKey)) {
    if (res.category === 'ready') {
      const offer = offers.find(o => o.batchOfferKey === key);
      if (!offer) continue;

      // 1. Price check
      if (offer.promoPrice == null || isNaN(offer.promoPrice) || offer.promoPrice <= 0) {
        invalidPrices++;
        console.log(`INVALID PRICE: [${offer.sourceOfferId}] price=${offer.promoPrice}`);
      }

      // 2. Title check
      if (!offer.titleEn && !offer.titleAr) {
        missingTitles++;
        console.log(`MISSING TITLE: [${offer.sourceOfferId}]`);
      }

      // 3. Backup identity check
      const b = bakMap.get(offer.sourceOfferId);
      if (b) {
        if (b.titleEn !== offer.titleEn || b.titleAr !== offer.titleAr || b.brand !== offer.brand) {
          identityMismatches++;
          console.log(`IDENTITY MISMATCH: [${offer.sourceOfferId}] current="${offer.titleEn}" vs bak="${b.titleEn}"`);
        }
      }

      // 4. Conflicts check
      if ((offer.conflictCodes && offer.conflictCodes.length > 0) || (offer.quarantineReasons && offer.quarantineReasons.length > 0)) {
        conflictIssues++;
        console.log(`UNRESOLVED CONFLICTS: [${offer.sourceOfferId}] codes=${offer.conflictCodes} quar=${offer.quarantineReasons}`);
      }

      if (sampleReady.length < 5) {
        sampleReady.push({
          id: offer.sourceOfferId,
          titleEn: offer.titleEn,
          brand: offer.brand,
          promoPrice: offer.promoPrice,
          originalPrice: offer.originalPrice
        });
      }
    }
  }

  console.log(`\nAudit Results for 674 Ready Offers:`);
  console.log(`  Invalid Prices:       ${invalidPrices}`);
  console.log(`  Missing Titles:       ${missingTitles}`);
  console.log(`  Identity Mismatches:  ${identityMismatches}`);
  console.log(`  Unresolved Conflicts: ${conflictIssues}`);
  console.log(`\nFirst 5 Sample Ready Offers:`);
  console.log(JSON.stringify(sampleReady, null, 2));
}

main().catch(console.error);
