import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { getGeminiClient, getGeminiApiKey } from '../src/main/ocr/geminiClient';
import { createHybridGeminiLiveProvider } from '../src/main/ocr/hybrid/hybridGeminiLiveProvider';
import { executeHydrogenHighRecovery } from '../src/main/ocr/exceptionRecoveryService';
import { calculateGeminiCost } from '../src/shared/utils/geminiPricingAndCostEstimator';

// Securely load environment
dotenv.config({ path: '.env.local' });

interface CanaryResult {
  route: string;
  model: string;
  thinkingLevel: string;
  tier: string;
  apiProvider: string;
  success: boolean;
  httpStatus?: number;
  serviceTierHeader?: string;
  durationMs: number;
  tokens: {
    promptTokens: number;
    candidatesTokens: number;
    thoughtsTokens: number;
    totalTokens: number;
  };
  costUsd: number;
  sampleEvidence: Record<string, any>;
  error?: string;
}

async function runCanary() {
  console.log('===============================================================');
  console.log('  WIFRAN — HYDROGEN FLEX UI ROUTING MINIMAL LIVE CANARY        ');
  console.log('  Budget Limit: $0.25 USD Maximum                              ');
  console.log('===============================================================\n');

  // Verify Developer API Key presence without logging value
  const apiKey = getGeminiApiKey();
  if (!apiKey || apiKey.includes('your_actual_gemini_api_key_here')) {
    console.error('FAIL-CLOSED: GEMINI_DEVELOPER_API_KEY is missing or invalid.');
    process.exit(1);
  }
  console.log('✓ GEMINI_DEVELOPER_API_KEY detected and verified present.');

  const canaryResults: CanaryResult[] = [];
  let totalCanarySpendUsd = 0;

  // --------------------------------------------------------------------------
  // CANARY 1: B1 Full-Page Extraction (gemini-4-hydrogen, MEDIUM, FLEX)
  // --------------------------------------------------------------------------
  console.log('\n--- Route 1: Primary B1 Full-Page Extraction (Hydrogen MEDIUM Flex) ---');
  const samplePagePath = path.resolve('test-fixtures/page1_small.png');
  if (!fs.existsSync(samplePagePath)) {
    throw new Error(`Sample page fixture not found at ${samplePagePath}`);
  }

  const liveProvider = createHybridGeminiLiveProvider({
    executionContext: 'isolated_hybrid_workflow',
    featureEnabled: true,
    explicitLiveAuthorization: true
  });

  const b1Start = Date.now();
  let b1Response: any;
  try {
    b1Response = await liveProvider.extractPage({
      pageNumber: 1,
      imagePath: samplePagePath,
      cacheKey: `canary_b1_${Date.now()}`,
      retailer: 'Canary Retailer'
    });
  } catch (err: any) {
    console.error('B1 Extraction failed:', err.message);
    b1Response = { ok: false, errorMessage: err.message };
  }
  const b1Duration = Date.now() - b1Start;

  const b1Tokens = {
    promptTokens: b1Response.usage?.promptTokenCount ?? 0,
    candidatesTokens: b1Response.usage?.candidatesTokenCount ?? 0,
    thoughtsTokens: b1Response.usage?.thoughtsTokenCount ?? 0,
    totalTokens: b1Response.usage?.totalTokenCount ?? 0
  };

  const b1Cost = b1Response.costUsdOverride ?? calculateGeminiCost(
    b1Tokens,
    'gemini-4-hydrogen',
    'flex'
  ).totalCostUsd;

  totalCanarySpendUsd += b1Cost;

  const b1Result: CanaryResult = {
    route: 'B1 Primary Full-Page Extraction',
    model: b1Response.model || 'gemini-4-hydrogen',
    thinkingLevel: b1Response.thinkingLevel || 'MEDIUM',
    tier: b1Response.actualTier || b1Response.tier || 'flex',
    apiProvider: b1Response.apiProvider || 'gemini_developer',
    success: Boolean(b1Response.ok),
    serviceTierHeader: b1Response.actualTier,
    durationMs: b1Duration,
    tokens: b1Tokens,
    costUsd: b1Cost,
    sampleEvidence: {
      offersDetected: Array.isArray(b1Response.cards) ? b1Response.cards.length : 0,
      finishReason: b1Response.finishReason,
      usageReported: b1Response.usageReported
    },
    error: b1Response.errorMessage
  };
  canaryResults.push(b1Result);

  console.log(`B1 Success: ${b1Result.success}`);
  console.log(`B1 Model: ${b1Result.model} | Tier: ${b1Result.tier} | Thinking: ${b1Result.thinkingLevel}`);
  console.log(`B1 Latency: ${b1Duration}ms`);
  console.log(`B1 Tokens: prompt=${b1Tokens.promptTokens}, candidates=${b1Tokens.candidatesTokens}, thoughts=${b1Tokens.thoughtsTokens}, total=${b1Tokens.totalTokens}`);
  console.log(`B1 Cost: $${b1Cost.toFixed(6)} USD`);

  // --------------------------------------------------------------------------
  // CANARY 2: Targeted Exception Recovery (gemini-4-hydrogen, HIGH, FLEX)
  // --------------------------------------------------------------------------
  console.log('\n--- Route 2: Exception Recovery (Hydrogen HIGH Flex) ---');
  const cropPath = path.resolve('Extracts/lulu-hypermarket-63803769-jeddah/crops/page_14/leaflet-001_p014_009/offer_card_crop.webp');
  if (!fs.existsSync(cropPath)) {
    throw new Error(`Canary crop fixture not found at ${cropPath}`);
  }

  const sampleProblemOffer = {
    sourceOfferId: 'canary_p014_009',
    titleEn: 'Parle Hide & Seek Bourbon Biscuit 6x540g',
    titleAr: 'بسكويت بوربون بارلي ٦ × ٥٤٠ جم',
    priceAfter: 12.95,
    sizeOrWeight: '6x540g',
    conflictCodes: ['EN_AR_WEIGHT_VOLUME_CONFLICT']
  };

  const recovStart = Date.now();
  let recovResponse: any;
  try {
    recovResponse = await executeHydrogenHighRecovery(
      sampleProblemOffer,
      cropPath,
      ['EN_AR_WEIGHT_VOLUME_CONFLICT']
    );
  } catch (err: any) {
    console.error('Exception Recovery failed:', err.message);
    recovResponse = { resolved: false, error: err.message };
  }
  const recovDuration = Date.now() - recovStart;

  const recovTokens = {
    promptTokens: recovResponse.tokens?.promptTokens ?? 0,
    candidatesTokens: recovResponse.tokens?.candidatesTokens ?? 0,
    thoughtsTokens: recovResponse.tokens?.thoughtsTokens ?? 0,
    totalTokens: recovResponse.tokens?.totalTokens ?? 0
  };

  const recovCost = recovResponse.costUsd ?? calculateGeminiCost(
    recovTokens,
    'gemini-4-hydrogen',
    'flex'
  ).totalCostUsd;

  totalCanarySpendUsd += recovCost;

  const recovResult: CanaryResult = {
    route: 'Automatic Exception Recovery',
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'HIGH',
    tier: 'flex',
    apiProvider: 'gemini_developer',
    success: Boolean(recovResponse.resolved),
    durationMs: recovDuration,
    tokens: recovTokens,
    costUsd: recovCost,
    sampleEvidence: {
      brandEn: recovResponse.evidence?.brand_en,
      brandAr: recovResponse.evidence?.brand_ar,
      totalBoxNetWeight: recovResponse.evidence?.packaging?.total_box_net_weight,
      innerPackCount: recovResponse.evidence?.packaging?.inner_pack_count,
      confidence: recovResponse.evidence?.confidence
    },
    error: recovResponse.error
  };
  canaryResults.push(recovResult);

  console.log(`Recovery Resolved: ${recovResult.success}`);
  console.log(`Recovery Model: ${recovResult.model} | Tier: ${recovResult.tier} | Thinking: ${recovResult.thinkingLevel}`);
  console.log(`Recovery Latency: ${recovDuration}ms`);
  console.log(`Recovery Tokens: prompt=${recovTokens.promptTokens}, candidates=${recovTokens.candidatesTokens}, thoughts=${recovTokens.thoughtsTokens}, total=${recovTokens.totalTokens}`);
  console.log(`Recovery Cost: $${recovCost.toFixed(6)} USD`);
  console.log(`Recovered Evidence: brand=${recovResult.sampleEvidence.brandEn}, totalWeight=${recovResult.sampleEvidence.totalBoxNetWeight}g, innerPacks=${recovResult.sampleEvidence.innerPackCount}`);

  // --------------------------------------------------------------------------
  // SUMMARY & BUDGET CHECK
  // --------------------------------------------------------------------------
  console.log('\n===============================================================');
  console.log(`  CANARY SUMMARY: Total Spend = $${totalCanarySpendUsd.toFixed(6)} USD (Budget: $0.25)`);
  console.log(`  Budget Compliance: ${totalCanarySpendUsd <= 0.25 ? 'PASS (Well below ceiling)' : 'FAIL'}`);
  console.log(`  B1 Route Status: ${b1Result.success ? 'PASS' : 'FAIL'}`);
  console.log(`  Exception Recovery Route Status: ${recovResult.success ? 'PASS' : 'FAIL'}`);
  console.log('===============================================================\n');

  const summary = {
    timestamp: new Date().toISOString(),
    totalCanarySpendUsd,
    budgetCeilingUsd: 0.25,
    budgetCompliant: totalCanarySpendUsd <= 0.25,
    routes: canaryResults
  };

  const resultsFile = path.resolve('scripts/hydrogen-flex-canary-results.json');
  fs.writeFileSync(resultsFile, JSON.stringify(summary, null, 2), 'utf8');
  console.log(`Canary results saved to ${resultsFile}`);

  if (totalCanarySpendUsd > 0.25) {
    throw new Error(`Canary spend exceeded $0.25 budget ceiling: $${totalCanarySpendUsd}`);
  }
}

runCanary().catch((err) => {
  console.error('Fatal Canary execution error:', err);
  process.exit(1);
});
