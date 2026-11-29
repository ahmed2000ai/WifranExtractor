import fs from 'fs';
import path from 'path';

const draftPath = 'Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json';
const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));

const ids26 = [
  'leaflet-001_p003_001', 'leaflet-001_p003_005', 'leaflet-001_p003_010', 'leaflet-001_p004_008',
  'leaflet-001_p007_010', 'leaflet-001_p009_007', 'leaflet-001_p010_002', 'leaflet-001_p011_002',
  'leaflet-001_p011_003', 'leaflet-001_p011_004', 'leaflet-001_p011_009', 'leaflet-001_p013_002',
  'leaflet-001_p013_006', 'leaflet-001_p015_001', 'leaflet-001_p018_012', 'leaflet-001_p019_001',
  'leaflet-001_p024_006', 'leaflet-001_p041_003', 'leaflet-001_p047_002', 'leaflet-001_p049_006',
  'leaflet-001_p050_001', 'leaflet-001_p052_004', 'leaflet-001_p052_005', 'leaflet-001_p056_007',
  'leaflet-001_p056_011', 'leaflet-001_p057_004'
];

const results: any[] = [];
for (const id of ids26) {
  const item = draft.items.find((x: any) => x.sourceOfferId === id);
  if (item) {
    results.push({
      id,
      titleEn: item.titleEn,
      titleAr: item.titleAr,
      priceAfter: item.priceAfter,
      priceBefore: item.priceBefore,
      sizeOrWeight: item.sizeOrWeight,
      inner_pack_count: item.inner_pack_count,
      each_size_value: item.each_size_value,
      each_size_unit: item.each_size_unit,
      total_content_value: item.total_content_value,
      total_content_unit: item.total_content_unit,
      sale_unit_type: item.sale_unit_type,
      conflictCodes: item.conflictCodes,
      quarantineReasons: item.quarantineReasons,
      auditTrail: item.auditTrail
    });
  }
}

fs.writeFileSync('benchmark_results/forensic_26_blocked_details.json', JSON.stringify(results, null, 2));
console.log(`Saved details for ${results.length} offers to benchmark_results/forensic_26_blocked_details.json`);
