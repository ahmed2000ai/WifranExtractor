import fs from 'fs';
import path from 'path';

const p2 = JSON.parse(fs.readFileSync('Extracts/prime-supermarket-471805961-jeddah/hybrid_v3_results/page_2.v3.json', 'utf8'));
const p4 = JSON.parse(fs.readFileSync('Extracts/prime-supermarket-471805961-jeddah/hybrid_v3_results/page_4.v3.json', 'utf8'));
const draft = JSON.parse(fs.readFileSync('Extracts/prime-supermarket-471805961-jeddah/staged-draft.json', 'utf8'));

console.log('================================================================');
console.log(' PRIME BATCH FULL BEFORE/AFTER & ANCHOR INTEGRITY AUDIT');
console.log('================================================================\n');

// 1. Build map of original B1 records
interface B1Record {
  id: string;
  page: number;
  brand: string;
  titleEn: string;
  titleAr: string;
  sizeText: string;
  price: number | null;
  status: string;
  subItems: any[];
}

const originalB1Map = new Map<string, B1Record>();

const processCards = (cards: any[], page: number) => {
  cards.forEach((entry: any) => {
    const rc = entry.reconciledCard;
    const raw = rc.source_card?.raw_text || {};
    const firstSub = rc.sub_items?.[0] || {};
    originalB1Map.set(entry.sourceOfferId, {
      id: entry.sourceOfferId,
      page,
      brand: firstSub.brand_en || 'N/A',
      titleEn: raw.title_en || firstSub.product_name_en || 'N/A',
      titleAr: raw.title_ar || firstSub.product_name_ar || 'N/A',
      sizeText: raw.size_text || `${firstSub.each_size_value || ''}${firstSub.each_size_unit || ''}`,
      price: rc.pricing?.promo_price ?? null,
      status: rc.assortment?.status || 'N/A',
      subItems: rc.sub_items || []
    });
  });
};

processCards(p2.pageResult.reconciledCards || [], 2);
processCards(p4.pageResult.reconciledCards || [], 4);

console.log(`Original B1 Records count: ${originalB1Map.size}`);

// Print all original B1 records
for (const [id, rec] of originalB1Map.entries()) {
  console.log(`B1: ${id} | Page ${rec.page} | Brand: "${rec.brand}" | Price: ${rec.price} | Size: "${rec.sizeText}" | TitleEn: "${rec.titleEn.slice(0, 40)}" | Status: ${rec.status}`);
}

console.log('\n================================================================');
console.log(' CURRENT STAGED DRAFT ITEMS (ACTIVE + ARCHIVAL PARENTS)');
console.log('================================================================\n');

const currentItems = draft.items || [];
console.log(`Current active items: ${currentItems.length}`);
console.log(`Archival parents: ${draft.archivalParents?.length || 0}`);

const anchorCounts = new Map<string, number>();

currentItems.forEach((item: any, i: number) => {
  const anchor = item.sourceOfferAnchor || item.sourceOfferId || item.id;
  anchorCounts.set(anchor, (anchorCounts.get(anchor) || 0) + 1);
  const origB1 = originalB1Map.get(item.parentSourceOfferId || item.id);
  const identityMatch = origB1 ? (item.brand?.toLowerCase() === origB1.brand?.toLowerCase() || origB1.titleEn.toLowerCase().includes(item.titleEn?.toLowerCase()?.slice(0, 10))) : 'NO_ORIG_B1';
  console.log(`Item #${i+1}: ID: ${item.id} | Parent: ${item.parentSourceOfferId || 'none'} | Brand: "${item.brand}" | TitleEn: "${item.titleEn?.slice(0, 35)}" | Price: ${item.price ?? item.priceAfter ?? item.canonical?.pricing?.promotional_price} | Status: ${item.status} | v3Mode: ${item.v3RetentionMode} | MatchOrig: ${identityMatch} | Crop: ${path.basename(item.croppedEvidenceLocalPath || 'none')}`);
});

console.log('\n--- ARCHIVAL PARENTS ---');
(draft.archivalParents || []).forEach((p: any) => {
  console.log(`Archived Parent: ${p.id} | Brand: "${p.brand}" | TitleEn: "${p.titleEn}" | Price: ${p.price}`);
});

console.log('\n--- ANCHOR UNIQUENESS CHECK ---');
let duplicates = 0;
for (const [anchor, count] of anchorCounts.entries()) {
  if (count > 1) {
    console.log(`Multi-item anchor (decomposed children sharing source card): "${anchor}" has ${count} items`);
    duplicates++;
  }
}
console.log(`Total shared anchors from decomposition: ${duplicates}`);
