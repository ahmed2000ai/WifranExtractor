import fs from 'fs';

const items = JSON.parse(fs.readFileSync('benchmark_results/detailed_49_needs_review.json', 'utf8'));

console.log('Group analysis:');
for (const item of items) {
  const codes = item.proposalValidationCodes.join(', ');
  console.log(`- ${item.offerId}: [${codes}] | titleEn: "${item.titleEn}" | category: ${item.category} | unit: ${item.sale_unit_type}`);
}
