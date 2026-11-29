import fs from 'fs';
import path from 'path';

const draftPath = path.resolve('Extracts/prime-supermarket-471805961-jeddah/staged-draft.json');
const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));

console.log('--- ARCHIVAL PARENTS ---');
if (draft.archivalParents) {
  console.log('Count:', draft.archivalParents.length);
  draft.archivalParents.forEach((p: any) => {
    console.log(`Parent ID: ${p.id} | Brand: "${p.brand}" | TitleEn: "${p.titleEn}" | Price: ${p.price}`);
  });
} else {
  console.log('None found');
}

console.log('\n--- HYBRID V3 RESULTS (RAW EXTRACTIONS) ---');
const page2Path = path.resolve('Extracts/prime-supermarket-471805961-jeddah/hybrid_v3_results/page_2.v3.json');
const page4Path = path.resolve('Extracts/prime-supermarket-471805961-jeddah/hybrid_v3_results/page_4.v3.json');

const p2 = JSON.parse(fs.readFileSync(page2Path, 'utf8'));
const p4 = JSON.parse(fs.readFileSync(page4Path, 'utf8'));

console.log(`Page 2 V3 items: ${p2.rawOffers?.length || p2.offers?.length || p2.items?.length || Object.keys(p2)}`);
console.log(`Page 4 V3 items: ${p4.rawOffers?.length || p4.offers?.length || p4.items?.length || Object.keys(p4)}`);

const p2Offers = p2.rawOffers || p2.offers || p2.items || [];
p2Offers.forEach((o: any, i: number) => {
  console.log(`P2 [${i+1}] ${o.id || o.sourceOfferId} | Brand: "${o.brand}" | En: "${o.titleEn || o.english_title}" | Price: ${o.price || o.promo_price}`);
});

const p4Offers = p4.rawOffers || p4.offers || p4.items || [];
p4Offers.forEach((o: any, i: number) => {
  console.log(`P4 [${i+1}] ${o.id || o.sourceOfferId} | Brand: "${o.brand}" | En: "${o.titleEn || o.english_title}" | Price: ${o.price || o.promo_price}`);
});
