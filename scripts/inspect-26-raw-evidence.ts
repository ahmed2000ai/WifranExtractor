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

for (const id of ids26) {
  const item = draft.items.find((x: any) => x.sourceOfferId === id);
  if (item) {
    const rawCard = item.canonical?.reconciled_v3?.source_card || {};
    const rawText = rawCard.raw_text || {};
    console.log(`\n============================================================`);
    console.log(`[${id}] ${item.titleEn} | ${item.titleAr}`);
    console.log(`Price: ${item.priceAfter} SAR (was ${item.priceBefore || 'N/A'})`);
    console.log(`Raw Size Text: "${rawText.size_text || ''}" | Staged size: "${item.sizeOrWeight || ''}"`);
    console.log(`Raw Title EN: "${rawText.title_en || ''}" | AR: "${rawText.title_ar || ''}"`);
    console.log(`Raw Badge: "${rawText.promo_badge_text || ''}"`);
    console.log(`Current Fields: inner_pack=${item.inner_pack_count}, each=${item.each_size_value}${item.each_size_unit}, total=${item.total_content_value}${item.total_content_unit}, sale_unit=${item.sale_unit_type}`);
    console.log(`Current Conflicts: ${(item.conflictCodes || []).join(', ')}`);
  }
}
