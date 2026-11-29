import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';
import fs from 'fs';

async function main() {
  const draft = JSON.parse(fs.readFileSync('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json', 'utf8'));
  const dItem = draft.items.find((i: any) => i.id === 'leaflet-001_p083_001');
  console.log('staged-draft.json item:', dItem.titleEn);

  const svc = new BatchOrchestrationService();
  const offers = await svc.getUnifiedBatchOffers('batch-2026-11-19T23-26-10-ff5585');
  const o = offers.find(x => x.sourceOfferId === 'leaflet-001_p083_001');
  console.log('getUnifiedBatchOffers item:', o?.titleEn);
}

main().catch(console.error);
