import fs from 'fs';
import path from 'path';

const page2Path = path.resolve('Extracts/prime-supermarket-471805961-jeddah/hybrid_v3_results/page_2.v3.json');
const page4Path = path.resolve('Extracts/prime-supermarket-471805961-jeddah/hybrid_v3_results/page_4.v3.json');

const p2 = JSON.parse(fs.readFileSync(page2Path, 'utf8'));
const p4 = JSON.parse(fs.readFileSync(page4Path, 'utf8'));

console.log('p2.pageResult keys:', Object.keys(p2.pageResult));
console.log('p4.pageResult keys:', Object.keys(p4.pageResult));

const p2Offers = p2.pageResult.offers || p2.pageResult.rawOffers || [];
console.log(`Page 2 offers (${p2Offers.length}):`);
p2Offers.forEach((o: any, i: number) => {
  console.log(`  [${i+1}] ID: ${o.offer_number || o.id} | Brand: "${o.brand}" | En: "${o.english_title || o.titleEn}" | Price: ${o.promo_price || o.price}`);
});

const p4Offers = p4.pageResult.offers || p4.pageResult.rawOffers || [];
console.log(`\nPage 4 offers (${p4Offers.length}):`);
p4Offers.forEach((o: any, i: number) => {
  console.log(`  [${i+1}] ID: ${o.offer_number || o.id} | Brand: "${o.brand}" | En: "${o.english_title || o.titleEn}" | Price: ${o.promo_price || o.price}`);
});
