import fs from 'fs';
import path from 'path';

const manifestPath = 'Extracts/batches/batch-2026-11-19T23-26-10-ff5585/catalog-matching/matching-proposals.json';
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const proposals = manifest.proposals || {};

console.log('Total proposals:', Object.keys(proposals).length);

const commodityIssues: any[] = [];
for (const [key, p] of Object.entries(proposals)) {
  const issues = (p as any).validationIssues || [];
  const codes = issues.map((i: any) => i.code);
  if (codes.includes('UNBRANDED_PACKAGED_ITEM') || codes.includes('UNKNOWN_BRAND') || codes.includes('COMMODITY_PRODUCE_IDENTITY')) {
    commodityIssues.push({
      key,
      decision: (p as any).decision,
      codes,
      matchedProductId: (p as any).matchedProductId,
      confidence: (p as any).confidence
    });
  }
}

console.log(`Proposals with UNBRANDED/UNKNOWN_BRAND: ${commodityIssues.length}`);
console.log('Sample (first 5):', JSON.stringify(commodityIssues.slice(0, 5), null, 2));

// Check decisions breakdown
const decBreakdown: Record<string, number> = {};
commodityIssues.forEach(c => {
  decBreakdown[c.decision] = (decBreakdown[c.decision] || 0) + 1;
});
console.log('Decisions breakdown for unbranded items:', decBreakdown);
