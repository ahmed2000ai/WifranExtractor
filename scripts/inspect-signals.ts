import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';

async function main() {
  const batchId = 'batch-2026-11-19T23-26-10-ff5585';
  const batchSvc = new BatchOrchestrationService();
  const offers = await batchSvc.getUnifiedBatchOffers(batchId);
  const off = offers.find(o => o.sourceOfferId === 'leaflet-001_p004_008')!;
  
  console.log('blockingErrors:', off.blockingErrors);
  console.log('warnings:', off.warnings);
  console.log('quality reason_codes:', (off.canonical as any)?.quality?.reason_codes);
}

main().catch(console.error);
