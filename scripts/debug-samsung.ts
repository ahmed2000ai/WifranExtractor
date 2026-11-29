import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';
import { evaluateIdentitySufficiency } from '../src/main/db/productIdentityPolicy';
import { BrandGroupingService } from '../src/main/db/brandGroupingService';

async function main() {
  const batchId = 'batch-2026-11-19T23-26-10-ff5585';
  const batchSvc = new BatchOrchestrationService();
  const offers = await batchSvc.getUnifiedBatchOffers(batchId);
  const samsung = offers.find(o => o.sourceOfferId === 'leaflet-001_p083_001')!;
  const grouping = new BrandGroupingService();
  const attrs = grouping.extractNormalizedAttributes(samsung);
  
  console.log('samsung.matchingEvidence:', samsung.matchingEvidence);
  console.log('samsung.assortment_status:', samsung.assortment_status);
  console.log('attrs:', attrs);
  const suf = evaluateIdentitySufficiency(attrs, samsung, samsung.matchingEvidence);
  console.log('suf:', suf);
}

main().catch(console.error);
