import fs from 'fs';
import path from 'path';

const rawDir = path.resolve('benchmarks/prime-three-page-resolution-20261122/raw_responses');
const files = [
  'arm_a_gemini-3.8-flash_200dpi_p1.raw.json',
  'arm_a_gemini-3.8-flash_200dpi_p3.raw.json',
  'arm_a_gemini-3.8-flash_200dpi_p5.raw.json',
  'arm_b_gemini-3.8-flash_400dpi_p1.raw.json',
  'arm_b_gemini-3.8-flash_400dpi_p3.raw.json',
  'arm_b_gemini-3.8-flash_400dpi_p5.raw.json',
  'arm_c_gemini-4-hydrogen_200dpi_p1.raw.json',
  'arm_c_gemini-4-hydrogen_200dpi_p3.raw.json',
  'arm_c_gemini-4-hydrogen_200dpi_p5.raw.json',
  'arm_d_gemini-4-hydrogen_400dpi_p1.raw.json',
  'arm_d_gemini-4-hydrogen_400dpi_p3.raw.json',
  'arm_d_gemini-4-hydrogen_400dpi_p5.raw.json'
];

interface CallCostDetail {
  file: string;
  arm: string;
  model: string;
  page: number;
  actualTier: string;
  requestedTier: string;
  promptTokens: number;
  cachedTokens: number;
  nonCachedPromptTokens: number;
  candidatesTokens: number;
  thoughtsTokens: number;
  totalBilledOutputTokens: number;
  // Cost under actual tier
  actualCostUsd: number;
  // Cost if all Flex
  flexCostUsd: number;
}

// Pricing rates per 1,000,000 tokens (November 2026)
const RATES = {
  'gemini-3.8-flash': {
    standard: {
      input: 0.75,
      cachedInput: 0.075,
      output: 3.75 // visible + thoughts
    },
    flex: {
      input: 0.375,
      cachedInput: 0.0375,
      output: 1.875 // visible + thoughts
    }
  },
  'gemini-4-hydrogen': {
    standard: {
      input: 1.50,
      cachedInput: 0.375,
      output: 7.50
    },
    flex: {
      input: 0.75,
      cachedInput: 0.1875,
      output: 3.75
    }
  }
};

const results: CallCostDetail[] = [];

for (const f of files) {
  const p = path.join(rawDir, f);
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  const meta = data.usageMetadata;
  const actualTier = meta.serviceTier || 'standard';
  const model = data.model as 'gemini-3.8-flash' | 'gemini-4-hydrogen';
  const requestedTier = 'flex';

  const promptTokens = meta.promptTokenCount || 0;
  // In Developer API, cached content tokens may be in promptTokensDetails or cachedContentTokenCount
  const cachedTokens = meta.cachedContentTokenCount || (data.tokens?.cached || 0);
  const nonCachedPromptTokens = Math.max(0, promptTokens - cachedTokens);
  const candidatesTokens = meta.candidatesTokenCount || 0;
  const thoughtsTokens = meta.thoughtsTokenCount || 0;
  // Thinking tokens are billed as output
  const totalBilledOutputTokens = candidatesTokens + thoughtsTokens;

  // Actual cost calculation
  const modelRates = RATES[model];
  const actualRateSet = actualTier === 'flex' ? modelRates.flex : modelRates.standard;
  const actualInputCost = (nonCachedPromptTokens / 1_000_000) * actualRateSet.input;
  const actualCachedCost = (cachedTokens / 1_000_000) * actualRateSet.cachedInput;
  const actualOutputCost = (totalBilledOutputTokens / 1_000_000) * actualRateSet.output;
  const actualCostUsd = actualInputCost + actualCachedCost + actualOutputCost;

  // Flex cost calculation (hypothetical if flex succeeded)
  const flexRateSet = modelRates.flex;
  const flexInputCost = (nonCachedPromptTokens / 1_000_000) * flexRateSet.input;
  const flexCachedCost = (cachedTokens / 1_000_000) * flexRateSet.cachedInput;
  const flexOutputCost = (totalBilledOutputTokens / 1_000_000) * flexRateSet.output;
  const flexCostUsd = flexInputCost + flexCachedCost + flexOutputCost;

  results.push({
    file: f,
    arm: data.arm,
    model,
    page: data.pageNumber,
    actualTier,
    requestedTier,
    promptTokens,
    cachedTokens,
    nonCachedPromptTokens,
    candidatesTokens,
    thoughtsTokens,
    totalBilledOutputTokens,
    actualCostUsd,
    flexCostUsd
  });
}

console.log('================================================================');
console.log(' INDEPENDENT BENCHMARK COST RECALCULATION (12 CALLS)');
console.log('================================================================\n');

console.table(results.map(r => ({
  arm: r.arm,
  model: r.model,
  p: r.page,
  tier: r.actualTier,
  inTok: r.nonCachedPromptTokens,
  cachedTok: r.cachedTokens,
  outTok: r.candidatesTokens,
  thoughtTok: r.thoughtsTokens,
  totalOutBilled: r.totalBilledOutputTokens,
  actualCostUsd: `$${r.actualCostUsd.toFixed(6)}`,
  ifFlexCostUsd: `$${r.flexCostUsd.toFixed(6)}`
})));

const armSummary = ['ARM_A', 'ARM_B', 'ARM_C', 'ARM_D'].map(armId => {
  const calls = results.filter(r => r.arm === armId);
  const actualSpend = calls.reduce((s, c) => s + c.actualCostUsd, 0);
  const flexSpend = calls.reduce((s, c) => s + c.flexCostUsd, 0);
  const totalPrompt = calls.reduce((s, c) => s + c.promptTokens, 0);
  const totalOutput = calls.reduce((s, c) => s + c.totalBilledOutputTokens, 0);
  return {
    armId,
    model: calls[0].model,
    tier: calls[0].actualTier,
    calls: calls.length,
    totalPrompt,
    totalOutput,
    actualSpendUsd: Number(actualSpend.toFixed(6)),
    ifFlexSpendUsd: Number(flexSpend.toFixed(6))
  };
});

console.log('\n--- ARM LEVEL SUMMARY ---');
console.table(armSummary);

const grandTotalActual = results.reduce((s, c) => s + c.actualCostUsd, 0);
const grandTotalFlex = results.reduce((s, c) => s + c.flexCostUsd, 0);

console.log(`\nGrand Total Actual Spend (Actual Tiers): $${grandTotalActual.toFixed(6)} USD`);
console.log(`Grand Total Pure Flex Spend (If Flash Flex Succeeded): $${grandTotalFlex.toFixed(6)} USD`);
console.log(`Previous Report Claim: ~$0.186 USD`);
console.log(`Report Discrepancy: $${(grandTotalActual - 0.186).toFixed(6)} USD`);
console.log(`benchmark_metrics.json recorded spend: $0.000000 USD (due to usage.promptTokenCount key mismatch)`);
