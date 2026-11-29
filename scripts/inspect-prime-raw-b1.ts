import fs from 'fs';

const p2 = JSON.parse(fs.readFileSync('Extracts/prime-supermarket-471805961-jeddah/hybrid_v3_results/page_2.v3.json', 'utf8'));
const p4 = JSON.parse(fs.readFileSync('Extracts/prime-supermarket-471805961-jeddah/hybrid_v3_results/page_4.v3.json', 'utf8'));

console.log('=== PAGE 2 RAW B1 EXTRACTIONS (11 CARDS) ===');
p2.pageResult.reconciledCards?.forEach((entry: any, i: number) => {
  const c = entry.reconciledCard;
  console.log(`P2 [${i+1}] ID: ${entry.sourceOfferId} | Brand: "${c.brand}" | TitleEn: "${c.english_title}" | TitleAr: "${c.arabic_title}" | Price: ${c.promo_price} | Size: "${c.size_text}" | Status: ${c.assortment_status}`);
});

console.log('\n=== PAGE 4 RAW B1 EXTRACTIONS (11 CARDS) ===');
p4.pageResult.reconciledCards?.forEach((entry: any, i: number) => {
  const c = entry.reconciledCard;
  console.log(`P4 [${i+1}] ID: ${entry.sourceOfferId} | Brand: "${c.brand}" | TitleEn: "${c.english_title}" | TitleAr: "${c.arabic_title}" | Price: ${c.promo_price} | Size: "${c.size_text}" | Status: ${c.assortment_status}`);
});
