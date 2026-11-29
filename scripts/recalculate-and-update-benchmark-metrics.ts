import fs from 'fs';
import path from 'path';
import { calculateGeminiCost, type GeminiTokenUsageInput } from '../src/shared/utils/geminiPricingAndCostEstimator';

const benchmarkDir = path.resolve('benchmarks/prime-three-page-resolution-20261122');
const rawDir = path.join(benchmarkDir, 'raw_responses');
const metricsPath = path.join(benchmarkDir, 'benchmark_metrics.json');

const metrics = JSON.parse(fs.readFileSync(metricsPath, 'utf8'));

console.log('================================================================');
console.log(' RECALCULATING BENCHMARK METRICS WITH EXACT CALL-LEVEL BILLING');
console.log('================================================================\n');

let totalSpendUsd = 0;
const armSpendMap = new Map<string, number>();

// Update detailedCallResults
metrics.detailedCallResults.forEach((call: any) => {
  const rawFileName = path.basename(call.rawJsonPath);
  const rawFilePath = path.join(rawDir, rawFileName);
  const raw = JSON.parse(fs.readFileSync(rawFilePath, 'utf8'));
  const meta = raw.usageMetadata;

  const actualTier = (meta?.serviceTier === 'standard' || meta?.serviceTier === 'flex')
    ? meta.serviceTier
    : (call.armId.startsWith('ARM_A') || call.armId.startsWith('ARM_B')) ? 'standard' : 'flex';

  const usageInput: GeminiTokenUsageInput = {
    promptTokenCount: meta?.promptTokenCount ?? 0,
    candidatesTokenCount: meta?.candidatesTokenCount ?? 0,
    thoughtsTokenCount: meta?.thoughtsTokenCount ?? 0,
    cachedContentTokenCount: meta?.cachedContentTokenCount ?? (raw.tokens?.cached || 0),
    totalTokenCount: meta?.totalTokenCount ?? 0
  };

  const costResult = calculateGeminiCost(usageInput, call.model, actualTier as 'standard' | 'flex');
  call.costUsd = costResult.totalCostUsd;
  call.actualServiceTier = actualTier;
  call.tokens = {
    prompt: usageInput.promptTokenCount,
    candidates: usageInput.candidatesTokenCount,
    thoughts: usageInput.thoughtsTokenCount,
    cached: usageInput.cachedContentTokenCount,
    total: usageInput.totalTokenCount
  };

  totalSpendUsd += costResult.totalCostUsd;
  armSpendMap.set(call.armId, (armSpendMap.get(call.armId) || 0) + costResult.totalCostUsd);

  console.log(`Call: ${call.armId} P${call.pageNumber} (${call.model}, ${actualTier})`);
  console.log(`  Tokens: in=${usageInput.promptTokenCount}, cached=${usageInput.cachedContentTokenCount}, out=${usageInput.candidatesTokenCount}, thoughts=${usageInput.thoughtsTokenCount}`);
  console.log(`  Recalculated Cost: $${costResult.totalCostUsd.toFixed(6)} USD`);
});

// Update arm summaries
metrics.arms.forEach((arm: any) => {
  const armSpend = armSpendMap.get(arm.armId) || 0;
  arm.totalCostUsd = Number(armSpend.toFixed(6));
  arm.avgCostPerCallUsd = Number((armSpend / (arm.completedCalls || 1)).toFixed(6));
  arm.actualServiceTier = (arm.armId === 'ARM_A' || arm.armId === 'ARM_B') ? 'standard' : 'flex';
});

metrics.actualTotalSpendUsd = Number(totalSpendUsd.toFixed(6));
metrics.costAccountingRevisionNote = 'Recalculated 2026-11-22 using exact provider usage tokens and published November 2026 Developer API rates. Flash calls recorded under actual standard tier; Hydrogen calls recorded under actual flex tier.';

fs.writeFileSync(metricsPath, JSON.stringify(metrics, null, 2), 'utf8');

console.log('\n--- UPDATED BENCHMARK METRICS SUMMARY ---');
console.log(`Actual Total Benchmark Spend: $${metrics.actualTotalSpendUsd.toFixed(6)} USD`);
metrics.arms.forEach((arm: any) => {
  console.log(`Arm ${arm.armId} (${arm.label}, actualTier: ${arm.actualServiceTier}): Total Cost = $${arm.totalCostUsd.toFixed(6)} USD (Avg: $${arm.avgCostPerCallUsd.toFixed(6)})`);
});
