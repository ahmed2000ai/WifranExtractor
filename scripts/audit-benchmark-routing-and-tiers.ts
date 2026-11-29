import fs from 'fs';
import path from 'path';

const rawDir = path.resolve('benchmarks/prime-three-page-resolution-20261122/raw_responses');
const files = fs.readdirSync(rawDir).filter(f => f.endsWith('.raw.json'));

console.log('================================================================');
console.log(' SECTION 2: AUDIT MODEL ROUTING AND SERVICE TIERS (12 CALLS)');
console.log('================================================================\n');

for (const f of files) {
  const p = path.join(rawDir, f);
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  console.log(`File: ${f}`);
  console.log(`  Arm: ${data.arm} | Label: ${data.label}`);
  console.log(`  Model: ${data.model} | Thinking: ${data.thinkingLevel} | DPI: ${data.dpi} | Page: ${data.pageNumber}`);
  console.log(`  DurationMs: ${data.durationMs}`);
  console.log(`  Tokens: prompt=${data.tokens?.prompt}, candidates=${data.tokens?.candidates}, thoughts=${data.tokens?.thoughts}, cached=${data.tokens?.cached}, total=${data.tokens?.total}`);
  console.log(`  Provider Metadata:`);
  console.log(`    serviceTier: ${data.usageMetadata?.serviceTier}`);
  console.log(`    promptTokenCount: ${data.usageMetadata?.promptTokenCount}`);
  console.log(`    candidatesTokenCount: ${data.usageMetadata?.candidatesTokenCount}`);
  console.log(`    totalTokenCount: ${data.usageMetadata?.totalTokenCount}`);
  console.log(`    thoughtsTokenCount: ${data.usageMetadata?.thoughtsTokenCount}`);
  console.log(`    promptTokensDetails: ${JSON.stringify(data.usageMetadata?.promptTokensDetails)}`);
  console.log(`    candidatesTokensDetails: ${JSON.stringify(data.usageMetadata?.candidatesTokensDetails)}`);
  console.log('----------------------------------------------------------------');
}
