import fs from 'fs';
import path from 'path';

interface Item {
  id: string;
  titleEn?: string;
  titleAr?: string;
  brand?: string;
  promoPrice?: number;
  originalPrice?: number;
  inner_pack_count?: number;
  each_size_value?: number;
  each_size_unit?: string;
  total_content_value?: number;
  total_content_unit?: string;
  sale_unit_type?: string;
  v3RetentionMode?: string;
  status?: string;
  productThumbCropPath?: string;
  offerCardCropPath?: string;
  sourcePage?: number;
  operatorEdited?: boolean;
}

const draftPath = path.resolve('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json');
const bakPath = path.resolve('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json.bak');

const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
const bak = fs.existsSync(bakPath) ? JSON.parse(fs.readFileSync(bakPath, 'utf8')) : null;

const testIds = [
  'leaflet-001_p019_001',
  'leaflet-001_p024_006',
  'leaflet-001_p041_003',
  'leaflet-001_p050_001',
  'leaflet-001_p056_007',
  'leaflet-001_p014_009',
  'leaflet-001_p019_009'
];

console.log('=== AUDITING SPECIFIED OFFERS ===');
for (const id of testIds) {
  const dItem: Item = draft.items.find((i: any) => i.id === id);
  const bItem: Item | undefined = bak?.items.find((i: any) => i.id === id);

  console.log(`\n------------------------------------------------------------`);
  console.log(`OFFER ID: ${id}`);
  console.log(`Page: ${dItem?.sourcePage}`);
  console.log(`CURRENT TitleEn:  "${dItem?.titleEn}"`);
  console.log(`BACKUP  TitleEn:  "${bItem?.titleEn}"`);
  console.log(`CURRENT TitleAr:  "${dItem?.titleAr}"`);
  console.log(`BACKUP  TitleAr:  "${bItem?.titleAr}"`);
  console.log(`CURRENT Brand:    "${dItem?.brand}" | Backup: "${bItem?.brand}"`);
  console.log(`CURRENT Price:    ${dItem?.promoPrice} / ${dItem?.originalPrice} | Backup: ${bItem?.promoPrice} / ${bItem?.originalPrice}`);
  console.log(`CURRENT Pack:     inner=${dItem?.inner_pack_count}, each=${dItem?.each_size_value}${dItem?.each_size_unit}, total=${dItem?.total_content_value}${dItem?.total_content_unit}, sale=${dItem?.sale_unit_type}`);
  console.log(`BACKUP  Pack:     inner=${bItem?.inner_pack_count}, each=${bItem?.each_size_value}${bItem?.each_size_unit}, total=${bItem?.total_content_value}${bItem?.total_content_unit}, sale=${bItem?.sale_unit_type}`);
  console.log(`CURRENT Mode:     ${dItem?.v3RetentionMode} | Status: ${dItem?.status}`);
  console.log(`BACKUP  Mode:     ${bItem?.v3RetentionMode} | Status: ${bItem?.status}`);
  console.log(`Operator Edited:  Current=${dItem?.operatorEdited} | Backup=${bItem?.operatorEdited}`);
  console.log(`Crop Thumb:       ${dItem?.productThumbCropPath}`);
  console.log(`Crop Card:        ${dItem?.offerCardCropPath}`);
}
