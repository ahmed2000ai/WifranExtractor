import fs from 'fs';
import path from 'path';

const draftPath = path.resolve('Extracts/prime-supermarket-471805961-jeddah/staged-draft.json');
const page2Path = path.resolve('Extracts/prime-supermarket-471805961-jeddah/hybrid_v3_results/page_2.v3.json');
const page4Path = path.resolve('Extracts/prime-supermarket-471805961-jeddah/hybrid_v3_results/page_4.v3.json');

const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
const p2 = JSON.parse(fs.readFileSync(page2Path, 'utf8'));
const p4 = JSON.parse(fs.readFileSync(page4Path, 'utf8'));

console.log('================================================================');
console.log(' DETERMINISTIC AUDIT: ALL 26 DRAFT ITEMS VS SOURCE EXTRACTION');
console.log('================================================================\n');

const b1Cards = new Map<string, any>();
[...(p2.pageResult.reconciledCards || []), ...(p4.pageResult.reconciledCards || [])].forEach((c: any) => {
  b1Cards.set(c.sourceOfferId, c.reconciledCard);
});

let mismatchCount = 0;

draft.items.forEach((item: any, idx: number) => {
  const parentId = item.parentSourceOfferId || item.id;
  const b1 = b1Cards.get(parentId);
  
  if (!b1) {
    console.log(`[MISMATCH] Item #${idx+1} (${item.id}): No parent B1 card found!`);
    mismatchCount++;
    return;
  }

  const rawText = b1.source_card?.raw_text || {};
  const isDecomposed = item.id.includes('::');
  
  console.log(`[#${idx+1}] ID: ${item.id}`);
  console.log(`     Brand: "${item.brand}" (B1: "${b1.sub_items?.[0]?.brand_en}")`);
  console.log(`     Title: "${item.titleEn}"`);
  console.log(`     PriceAfter: ${item.priceAfter} | CanonicalPrice: ${item.canonical?.pricing?.promotional_price}`);
  console.log(`     Size: "${item.sizeOrWeight}" | each: ${item.each_size_value}${item.each_size_unit}`);
  console.log(`     Status: ${item.status} | Mode: ${item.v3RetentionMode}`);
  
  // Verify price against B1 or decomposition rules
  if (isDecomposed) {
    // For decomposed items, check sub_items in B1
    const subRef = item.id.split('::')[1];
    const sub = b1.sub_items?.find((s: any) => s.sub_item_ref === subRef);
    if (sub) {
      console.log(`     Sub-item ref ${subRef} in B1: IndPromoPrice=${sub.independent_promo_price}, size=${sub.each_size_value}${sub.each_size_unit}`);
      if (sub.independent_promo_price !== null && sub.independent_promo_price !== item.canonical?.pricing?.promotional_price) {
        console.log(`     >>> PRICE MISMATCH vs B1 sub-item! B1=${sub.independent_promo_price}, Draft=${item.canonical?.pricing?.promotional_price}`);
        mismatchCount++;
      }
    }
  } else {
    const b1Price = b1.pricing?.promo_price;
    console.log(`     B1 promo_price: ${b1Price}`);
    if (b1Price !== null && b1Price !== undefined && b1Price !== item.priceAfter) {
      console.log(`     >>> PRICE MISMATCH vs B1! B1=${b1Price}, Draft=${item.priceAfter}`);
      mismatchCount++;
    }
  }
  console.log('----------------------------------------------------------------');
});

console.log(`\nAudit finished. Total price/identity mismatches found: ${mismatchCount}`);
