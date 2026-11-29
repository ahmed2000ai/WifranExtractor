import fs from 'fs';
const p2 = JSON.parse(fs.readFileSync('Extracts/prime-supermarket-471805961-jeddah/hybrid_v3_results/page_2.v3.json', 'utf8'));
console.log('Sample card keys:', Object.keys(p2.pageResult.reconciledCards[0]));
console.log('Sample card content:', JSON.stringify(p2.pageResult.reconciledCards[0], null, 2).slice(0, 500));
