import fs from 'fs';
import path from 'path';

const draftPath = path.resolve('Extracts/prime-supermarket-471805961-jeddah/staged-draft.json');
const page4Path = path.resolve('Extracts/prime-supermarket-471805961-jeddah/hybrid_v3_results/page_4.v3.json');

const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
const p4 = JSON.parse(fs.readFileSync(page4Path, 'utf8'));

console.log('================================================================');
console.log(' SECTION 1: ALZOOK TUNA EVIDENCE & CURRENT DRAFT AUDIT');
console.log('================================================================\n');

// 1. Inspect original B1 extraction in page_4.v3.json
const alzookCard = p4.pageResult?.reconciledCards?.find((c: any) => c.sourceOfferId === 'leaflet-001_p004_004');
console.log('1. RAW B1 RECONCILED CARD FOR leaflet-001_p004_004:');
if (alzookCard) {
  const rc = alzookCard.reconciledCard;
  console.log('Raw text:', JSON.stringify(rc.source_card?.raw_text, null, 2));
  console.log('Pricing:', JSON.stringify(rc.pricing, null, 2));
  console.log('Quantity and promo:', JSON.stringify(rc.quantity_and_promo, null, 2));
  console.log('Sub-items in raw card:');
  rc.sub_items?.forEach((s: any, idx: number) => {
    console.log(`  Sub #${idx+1} (${s.sub_item_ref}): "${s.product_name_en}" | Size: ${s.each_size_value}${s.each_size_unit} | IndPromoPrice: ${s.independent_promo_price}`);
  });
} else {
  console.log('Card not found in page_4.v3.json!');
}

// 2. Inspect current staged-draft.json items
console.log('\n2. CURRENT STAGED DRAFT ITEMS FOR ALZOOK:');
const alzookDraftItems = draft.items.filter((i: any) => i.id?.startsWith('leaflet-001_p004_004') || i.parentSourceOfferId === 'leaflet-001_p004_004');
alzookDraftItems.forEach((item: any) => {
  console.log(`ID: ${item.id}`);
  console.log(`  TitleEn: "${item.titleEn}"`);
  console.log(`  TitleAr: "${item.titleAr}"`);
  console.log(`  SizeOrWeight: "${item.sizeOrWeight}" | each_size: ${item.each_size_value}${item.each_size_unit}`);
  console.log(`  Price (priceAfter): ${item.priceAfter}`);
  console.log(`  Price (price): ${item.price}`);
  console.log(`  Canonical promo price: ${item.canonical?.pricing?.promotional_price}`);
  console.log(`  Status: ${item.status} | Mode: ${item.v3RetentionMode}`);
});

// 3. Check archival parent
const alzookParent = draft.archivalParents?.find((p: any) => p.id === 'leaflet-001_p004_004');
console.log('\n3. ARCHIVAL PARENT:');
console.log(alzookParent ? JSON.stringify(alzookParent, null, 2) : 'No archival parent found');
