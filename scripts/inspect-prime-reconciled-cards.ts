import fs from 'fs';
import path from 'path';

const p2 = JSON.parse(fs.readFileSync('Extracts/prime-supermarket-471805961-jeddah/hybrid_v3_results/page_2.v3.json', 'utf8'));
const p4 = JSON.parse(fs.readFileSync('Extracts/prime-supermarket-471805961-jeddah/hybrid_v3_results/page_4.v3.json', 'utf8'));

console.log('=== PAGE 2 RECONCILED CARDS ===');
console.log('Total:', p2.pageResult.reconciledCards?.length);
p2.pageResult.reconciledCards?.forEach((c: any, i: number) => {
  const brand = c.canonical?.product?.brand || c.brand;
  const name = c.canonical?.product?.product_name_en || c.titleEn;
  const price = c.canonical?.pricing?.promotional_price || c.price;
  const size = c.canonical?.product?.variant_or_flavor || c.sizeOrWeight;
  console.log(`P2 [${i+1}] ID: ${c.sourceOfferId} | Brand: "${brand}" | Name: "${name}" | Size: "${size}" | Price: ${price} | Status: ${c.status || c.assortment_status}`);
});

console.log('\n=== PAGE 4 RECONCILED CARDS ===');
console.log('Total:', p4.pageResult.reconciledCards?.length);
p4.pageResult.reconciledCards?.forEach((c: any, i: number) => {
  const brand = c.canonical?.product?.brand || c.brand;
  const name = c.canonical?.product?.product_name_en || c.titleEn;
  const price = c.canonical?.pricing?.promotional_price || c.price;
  const size = c.canonical?.product?.variant_or_flavor || c.sizeOrWeight;
  console.log(`P4 [${i+1}] ID: ${c.sourceOfferId} | Brand: "${brand}" | Name: "${name}" | Size: "${size}" | Price: ${price} | Status: ${c.status || c.assortment_status}`);
});
