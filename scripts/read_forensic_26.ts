import fs from 'fs';

const items = JSON.parse(fs.readFileSync('benchmark_results/forensic_26_blocked_details.json', 'utf8'));
console.log(`Total items: ${items.length}`);
for (const it of items) {
  console.log(`[${it.id}] titleEn: "${it.titleEn}" | brand: "${it.brand}" | price: ${it.promoPrice}`);
}
