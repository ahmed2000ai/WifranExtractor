import fs from 'fs';

const data = JSON.parse(fs.readFileSync('benchmark_results/lulu_49_needs_review_analysis.json', 'utf8'));
const reasonCounts: Record<string, number> = {};
const issueCodeCounts: Record<string, number> = {};

const items = data.slashAssortment || [];
for (const item of items) {
  for (const r of item.reviewReasons || []) {
    for (const sub of r.split(' | ')) {
      reasonCounts[sub.trim()] = (reasonCounts[sub.trim()] || 0) + 1;
    }
  }
  for (const iss of item.proposalValidationIssues || []) {
    issueCodeCounts[iss.code] = (issueCodeCounts[iss.code] || 0) + 1;
  }
}

console.log('=== Reason Counts ===');
for (const [k, v] of Object.entries(reasonCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`${v}: ${k}`);
}

console.log('\n=== Issue Codes ===');
for (const [k, v] of Object.entries(issueCodeCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`${v}: ${k}`);
}
