import fs from 'fs';

const data = JSON.parse(fs.readFileSync('benchmark_results/lulu_49_needs_review_analysis.json', 'utf8'));
const items = data.slashAssortment || [];

console.log('=== Offers with MULTI_OPTION_SLASH_TITLE ===');
let count = 0;
for (const item of items) {
  const hasSlashIssue = (item.proposalValidationIssues || []).some((i: any) => i.code === 'MULTI_OPTION_SLASH_TITLE');
  if (hasSlashIssue) {
    count++;
    console.log(`[${count}] ${item.offerId} (Page ${item.pageNumber}) | Category: ${item.category}`);
    console.log(`     EN: "${item.titleEn}"`);
    console.log(`     AR: "${item.titleAr}"`);
    console.log(`     All Codes: ${(item.proposalValidationIssues || []).map((i: any) => i.code).join(', ')}`);
  }
}
