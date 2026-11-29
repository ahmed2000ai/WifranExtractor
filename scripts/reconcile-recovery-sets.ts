import fs from 'fs';
import path from 'path';

const cp = JSON.parse(fs.readFileSync('benchmark_results/lulu_recovery_checkpoint.json', 'utf8'));
const recList: any[] = cp.recoveredOffersList || [];

const set48All = recList.map(r => r.offerId);
const set48Deterministic = recList.filter(r => r.method === 'deterministic').map(r => r.offerId);
const set48Ai = recList.filter(r => r.method === 'hydrogen_high').map(r => r.offerId);

console.log('=== SET 1: 48 Recorded Recoveries ===');
console.log(`Total: ${set48All.length}`);
console.log(`  - Deterministic (${set48Deterministic.length}): ${set48Deterministic.join(', ')}`);
console.log(`  - AI (${set48Ai.length}): ${set48Ai.join(', ')}`);

// In our earlier inspection of 26 blocked among the 48 recovered:
const reconData = JSON.parse(fs.readFileSync('benchmark_results/lulu_authoritative_reconciliation.json', 'utf8'));
const blockedDetails = reconData.recoveredOffersAnalysis.details.filter((x: any) => x.triageCategory === 'blocked');
const set26Blocked = blockedDetails.map((x: any) => x.offerId);

console.log('\n=== SET 2: 26 Recovered Offers Still Classified Blocked ===');
console.log(`Total: ${set26Blocked.length}`);
console.log(set26Blocked.join(', '));

// Check overlap of 26 with 48:
const set26InDeterministic = set26Blocked.filter(id => set48Deterministic.includes(id));
const set26InAi = set26Blocked.filter(id => set48Ai.includes(id));
console.log(`  - Of the 26, Deterministic count: ${set26InDeterministic.length} (${set26InDeterministic.join(', ')})`);
console.log(`  - Of the 26, AI count: ${set26InAi.length} (${set26InAi.join(', ')})`);

// Now check the 31 Blocked in Step 3:
// In our previous script analyze-31-blocked:
const blocked31Ids = [
  'leaflet-001_p003_001', 'leaflet-001_p003_005', 'leaflet-001_p003_010', 'leaflet-001_p004_008',
  'leaflet-001_p005_011', 'leaflet-001_p007_010', 'leaflet-001_p009_007', 'leaflet-001_p010_002',
  'leaflet-001_p011_002', 'leaflet-001_p011_003', 'leaflet-001_p011_004', 'leaflet-001_p011_009',
  'leaflet-001_p013_002', 'leaflet-001_p013_006', 'leaflet-001_p015_001', 'leaflet-001_p018_012',
  'leaflet-001_p019_001', 'leaflet-001_p024_006', 'leaflet-001_p039_005', 'leaflet-001_p041_002',
  'leaflet-001_p041_003', 'leaflet-001_p047_002', 'leaflet-001_p049_002', 'leaflet-001_p049_006',
  'leaflet-001_p050_001', 'leaflet-001_p052_004', 'leaflet-001_p052_005', 'leaflet-001_p056_007',
  'leaflet-001_p056_011', 'leaflet-001_p057_004', 'leaflet-001_p057_009'
];

console.log('\n=== SET 3: The 31 Blocked Offers in Step 3 (23 AI + 8 Deterministic) ===');
console.log(`Total: ${blocked31Ids.length}`);
const aiIn31 = blocked31Ids.filter(id => cp.recoveredOffersList.some((r: any) => r.offerId === id && r.method === 'hydrogen_high') || cp.unresolvedAiOffersList.some((u: any) => u.offerId === id));
const detIn31 = blocked31Ids.filter(id => !aiIn31.includes(id));
console.log(`  - 23 AI Called in 31 Blocked: ${aiIn31.length} (${aiIn31.join(', ')})`);
console.log(`  - 8 Deterministic in 31 Blocked: ${detIn31.length} (${detIn31.join(', ')})`);

// Now check the 28 records in the simulation test:
// In simulate-confirmed-reconciliation:
// recMap has cp.recoveredOffersList (48 items)
// The simulated test checked: if (recMap.has(offerId))
// Among the 31 blocked offers, which ones are in recMap?
const inRecMap31 = blocked31Ids.filter(id => recList.some(r => r.offerId === id));
console.log('\n=== SET 4: The 28 Records Referenced in Simulation Test ===');
console.log(`Total in 31 Blocked that were in recMap: ${inRecMap31.length}`);
console.log(inRecMap31.join(', '));

// And what were the 3 blocked offers NOT in recMap?
const notInRecMap31 = blocked31Ids.filter(id => !inRecMap31.includes(id));
console.log(`The 3 Blocked NOT in recMap: ${notInRecMap31.length} (${notInRecMap31.join(', ')})`);

// And what were the 5 offers that became eligible in simulation?
// In simulate-confirmed-reconciliation, Blocked went from 31 down to 26 (5 became Ready):
// Let's find exactly which 5:
const simResult = [
  'leaflet-001_p003_001', 'leaflet-001_p003_005', 'leaflet-001_p003_010', 'leaflet-001_p005_011',
  'leaflet-001_p007_010', 'leaflet-001_p009_007', 'leaflet-001_p010_002', 'leaflet-001_p011_002',
  'leaflet-001_p011_003', 'leaflet-001_p011_004', 'leaflet-001_p011_009', 'leaflet-001_p013_002',
  'leaflet-001_p013_006', 'leaflet-001_p019_001', 'leaflet-001_p024_006', 'leaflet-001_p039_005',
  'leaflet-001_p041_002', 'leaflet-001_p041_003', 'leaflet-001_p047_002', 'leaflet-001_p049_002',
  'leaflet-001_p049_006', 'leaflet-001_p050_001', 'leaflet-001_p052_004', 'leaflet-001_p052_005',
  'leaflet-001_p056_007', 'leaflet-001_p057_009'
];
const promotedInSim = inRecMap31.filter(id => !simResult.includes(id));
console.log('\n=== SET 5: The 5 Offers That Became Eligible in Simulation ===');
console.log(`Total: ${promotedInSim.length}`);
console.log(promotedInSim.join(', '));
