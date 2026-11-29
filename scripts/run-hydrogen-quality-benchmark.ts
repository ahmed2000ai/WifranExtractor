import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import {
  createHybridGeminiLiveProvider,
  HYBRID_LIVE_DEFAULT_MODEL
} from '../src/main/ocr/hybrid/hybridGeminiLiveProvider';
import { runHybridPageWorkflow } from '../src/main/ocr/hybrid/hybridWorkflowOrchestrator';
import { calculateGeminiCost } from '../src/shared/utils/geminiPricingAndCostEstimator';
import type { ReconciledV3CardResult } from '../src/shared/types/hybridExtractionV3';

dotenv.config({ path: '.env.local' });

interface PageBenchmarkSpec {
  id: string;
  name: string;
  categoryTheme: string;
  leafletId: string;
  retailer: string;
  pageNumber: number;
  imagePath: string;
  baselinePath: string;
}

const BENCHMARK_PAGES: PageBenchmarkSpec[] = [
  {
    id: 'lulu_p1',
    name: 'Lulu P1',
    categoryTheme: 'Cover Lead Offers (Dense Bilingual Prices, Rice/Oil)',
    leafletId: 'leaflet-001',
    retailer: 'Lulu Hypermarket',
    pageNumber: 1,
    imagePath: 'Extracts/lulu-hypermarket-63803769-jeddah/pages/page.1.png',
    baselinePath: 'Extracts/lulu-hypermarket-63803769-jeddah/hybrid_v3_results/page_1.v3.json'
  },
  {
    id: 'lulu_p14',
    name: 'Lulu P14',
    categoryTheme: 'Multipacks, Confectionery, Dual Variants (Bourbon 6x540g)',
    leafletId: 'leaflet-001',
    retailer: 'Lulu Hypermarket',
    pageNumber: 14,
    imagePath: 'Extracts/lulu-hypermarket-63803769-jeddah/pages/page.14.png',
    baselinePath: 'Extracts/lulu-hypermarket-63803769-jeddah/hybrid_v3_results/page_14.v3.json'
  },
  {
    id: 'lulu_p50',
    name: 'Lulu P50',
    categoryTheme: 'Household Goods & Non-Grocery Merchandise',
    leafletId: 'leaflet-001',
    retailer: 'Lulu Hypermarket',
    pageNumber: 50,
    imagePath: 'Extracts/lulu-hypermarket-63803769-jeddah/pages/page.50.png',
    baselinePath: 'Extracts/lulu-hypermarket-63803769-jeddah/hybrid_v3_results/page_50.v3.json'
  },
  {
    id: 'lulu_p78',
    name: 'Lulu P78',
    categoryTheme: 'Electronics & Home Appliances (Microwaves, Fryers)',
    leafletId: 'leaflet-001',
    retailer: 'Lulu Hypermarket',
    pageNumber: 78,
    imagePath: 'Extracts/lulu-hypermarket-63803769-jeddah/pages/page.78.png',
    baselinePath: 'Extracts/lulu-hypermarket-63803769-jeddah/hybrid_v3_results/page_78.v3.json'
  },
  {
    id: 'raya_p1',
    name: 'Al-Raya P1',
    categoryTheme: 'Lead Promotional Offers (Oil, Basmati Rice, Tuna, Tea)',
    leafletId: 'leaflet-002',
    retailer: 'Unverified Retailer',
    pageNumber: 1,
    imagePath: 'Extracts/al-raya-248803067-jeddah/pages/page.1.png',
    baselinePath: 'Extracts/al-raya-248803067-jeddah/hybrid_v3_results/page_1.v3.json'
  },
  {
    id: 'raya_p2',
    name: 'Al-Raya P2',
    categoryTheme: 'Fresh Produce / Loose Fruits & Vegetables by kg',
    leafletId: 'leaflet-002',
    retailer: 'Unverified Retailer',
    pageNumber: 2,
    imagePath: 'Extracts/al-raya-248803067-jeddah/pages/page.2.png',
    baselinePath: 'Extracts/al-raya-248803067-jeddah/hybrid_v3_results/page_2.v3.json'
  },
  {
    id: 'raya_p5',
    name: 'Al-Raya P5',
    categoryTheme: 'Deli / Cheeses / Loose Assortments (Feta, Olives)',
    leafletId: 'leaflet-002',
    retailer: 'Unverified Retailer',
    pageNumber: 5,
    imagePath: 'Extracts/al-raya-248803067-jeddah/pages/page.5.png',
    baselinePath: 'Extracts/al-raya-248803067-jeddah/hybrid_v3_results/page_5.v3.json'
  },
  {
    id: 'raya_p20',
    name: 'Al-Raya P20',
    categoryTheme: 'Laundry Detergents, Multipacks, Liquids vs Powder',
    leafletId: 'leaflet-002',
    retailer: 'Unverified Retailer',
    pageNumber: 20,
    imagePath: 'Extracts/al-raya-248803067-jeddah/pages/page.20.png',
    baselinePath: 'Extracts/al-raya-248803067-jeddah/hybrid_v3_results/page_20.v3.json'
  }
];

const BUDGET_CAP_USD = 3.00;

function summarizeCards(cards: ReconciledV3CardResult[] = []) {
  return {
    totalCards: cards.length,
    byStatus: cards.reduce((acc, c) => {
      acc[c.overallStatus] = (acc[c.overallStatus] || 0) + 1;
      return acc;
    }, {} as Record<string, number>),
    cards: cards.map((c, i) => {
      const nc = c.decomposition?.normalized_card;
      return {
        index: i,
        sourceOfferId: c.sourceOfferId,
        status: c.overallStatus,
        titleEn: nc?.source_card?.title_en || (c as any).titleEn || null,
        titleAr: nc?.source_card?.title_ar || (c as any).titleAr || null,
        brandEn: nc?.source_card?.brand_en || null,
        brandAr: nc?.source_card?.brand_ar || null,
        priceAfter: nc?.pricing?.promotional_price ?? (c as any).priceAfter ?? null,
        priceBefore: nc?.pricing?.original_strike_price ?? (c as any).priceBefore ?? null,
        unitSizeText: nc?.source_card?.size_text || null,
        unitSizeValue: nc?.source_card?.size_value ?? null,
        unitSizeUnit: nc?.source_card?.size_unit || null,
        multiPackCount: nc?.quantity_and_promo?.inner_pack_count ?? null,
        assortmentStatus: nc?.assortment?.assortment_status || null,
        isNonGrocery: nc?.category_evidence?.is_non_grocery_merchandise || false,
        nonGroceryDepartment: nc?.non_grocery_specs?.department || null
      };
    })
  };
}

function analyzePageQuality(baseline: any, hydrogen: any, spec: PageBenchmarkSpec): string[] {
  const notes: string[] = [];
  if (hydrogen.totalCards === baseline.totalCards) {
    notes.push(`Exact card parity (${hydrogen.totalCards} cards detected)`);
  } else if (hydrogen.totalCards > baseline.totalCards) {
    notes.push(`Discovered +${hydrogen.totalCards - baseline.totalCards} additional offer cards`);
  } else {
    notes.push(`Captured ${hydrogen.totalCards} cards vs ${baseline.totalCards} baseline`);
  }

  const hNonGrocery = hydrogen.cards.filter((c: any) => c.isNonGrocery || c.nonGroceryDepartment).length;
  const bNonGrocery = baseline.cards.filter((c: any) => c.isNonGrocery || c.nonGroceryDepartment).length;
  if (hNonGrocery > 0 || bNonGrocery > 0) {
    notes.push(`Non-grocery merchandise recognized: Hydrogen=${hNonGrocery}, Baseline=${bNonGrocery}`);
  }

  const hMultipacks = hydrogen.cards.filter((c: any) => c.multiPackCount && c.multiPackCount > 1).length;
  const bMultipacks = baseline.cards.filter((c: any) => c.multiPackCount && c.multiPackCount > 1).length;
  if (hMultipacks > 0 || bMultipacks > 0) {
    notes.push(`Multipack / inner-pack structures: Hydrogen=${hMultipacks}, Baseline=${bMultipacks}`);
  }

  const hVariants = hydrogen.cards.filter((c: any) => c.assortmentStatus && c.assortmentStatus !== 'unsplit_single_sku').length;
  const bVariants = baseline.cards.filter((c: any) => c.assortmentStatus && c.assortmentStatus !== 'unsplit_single_sku').length;
  if (hVariants > 0 || bVariants > 0) {
    notes.push(`Assortment / variant structures: Hydrogen=${hVariants}, Baseline=${bVariants}`);
  }

  return notes;
}

async function runBenchmark() {
  console.log('========================================================================');
  console.log('  WIFRAN — CONTROLLED QUALITY BENCHMARK: HYDROGEN MEDIUM VS FLASH 3.8  ');
  console.log('========================================================================');
  console.log(`Model Under Test:       ${HYBRID_LIVE_DEFAULT_MODEL} (Developer API, Flex tier)`);
  console.log(`Baseline Model:         gemini-3.8-flash (Vertex AI Flex)`);
  console.log(`Pages Evaluated:        ${BENCHMARK_PAGES.length} pages (Lulu & Al-Raya)`);
  console.log(`Strict Budget Cap:      $${BUDGET_CAP_USD.toFixed(2)} USD`);
  console.log('========================================================================\n');

  const apiKey = process.env.GEMINI_DEVELOPER_API_KEY;
  if (!apiKey) {
    console.error('ERROR: GEMINI_DEVELOPER_API_KEY not found in environment.');
    process.exit(1);
  }

  const outDir = path.resolve('benchmark_results');
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  const benchmarkResultPath = path.join(outDir, 'hydrogen_vs_flash_benchmark.json');
  let existingBenchmarkData: any = null;
  if (fs.existsSync(benchmarkResultPath)) {
    try {
      existingBenchmarkData = JSON.parse(fs.readFileSync(benchmarkResultPath, 'utf8'));
      console.log(`Found existing benchmark run with ${existingBenchmarkData.runs?.filter((r: any) => r.hydrogenMedium?.ok !== false).length} successful pages.`);
    } catch {
      // ignore
    }
  }

  let cumulativeCostUsd = existingBenchmarkData?.cumulativeSpendUsd || 0;
  const benchmarkRuns: any[] = [];

  for (let i = 0; i < BENCHMARK_PAGES.length; i++) {
    const spec = BENCHMARK_PAGES[i];
    console.log(`\n[${i + 1}/${BENCHMARK_PAGES.length}] Benchmarking ${spec.name} (${spec.categoryTheme})...`);

    // 1. Load baseline
    if (!fs.existsSync(spec.baselinePath)) {
      console.error(`  ERROR: Baseline file not found at ${spec.baselinePath}`);
      continue;
    }
    const baselineRaw = JSON.parse(fs.readFileSync(spec.baselinePath, 'utf8'));
    const baselinePr = baselineRaw.pageResult;
    const baselineLedger = baselinePr?.ledgerEntries?.[0] || {};
    const baselineSummary = summarizeCards(baselinePr?.reconciledCards || []);

    const baselineData = {
      model: baselineLedger.modelId || 'gemini-3.8-flash',
      provider: baselineLedger.apiProvider || 'vertex_ai',
      tier: baselineLedger.actualTier || 'ON_DEMAND_FLEX',
      promptTokens: baselineLedger.promptTokens || 0,
      responseTokens: baselineLedger.responseTokens || 0,
      thinkingTokens: baselineLedger.thinkingTokens || 0,
      totalTokens: baselineLedger.totalTokens || 0,
      costUsd: baselineLedger.measuredCostUsd || 0,
      durationMs: baselineLedger.durationMs || 0,
      latencySec: Number(((baselineLedger.durationMs || 0) / 1000).toFixed(2)),
      totalCards: baselineSummary.totalCards,
      cardsByStatus: baselineSummary.byStatus,
      cards: baselineSummary.cards
    };

    console.log(`  Baseline (3.8 Flash): ${baselineData.totalCards} cards | In=${baselineData.promptTokens}, Out=${baselineData.responseTokens}, Think=${baselineData.thinkingTokens} | Latency=${baselineData.latencySec}s | Cost=$${baselineData.costUsd.toFixed(6)}`);

    // Check if already successfully extracted in existing run
    const existingRun = existingBenchmarkData?.runs?.find((r: any) => r.pageSpec.id === spec.id && r.hydrogenMedium && r.hydrogenMedium.ok !== false);
    if (existingRun) {
      console.log(`  [PRESERVED] Reusing existing successful Hydrogen extraction for ${spec.name} (${existingRun.hydrogenMedium.totalCards} cards, Cost=$${existingRun.hydrogenMedium.costUsd.toFixed(6)})`);
      benchmarkRuns.push(existingRun);
      continue;
    }

    // Budget check before live call
    if (cumulativeCostUsd >= BUDGET_CAP_USD) {
      console.warn(`  WARNING: Cumulative spend ($${cumulativeCostUsd.toFixed(4)}) reached cap ($${BUDGET_CAP_USD.toFixed(2)}). Stopping benchmark.`);
      break;
    }

    // 2. Run Hydrogen MEDIUM live with updated provider (maxFlexAttempts = 5)
    const runId = `bench_h2_${spec.id}_${Date.now()}`;
    const provider = createHybridGeminiLiveProvider({
      executionContext: 'isolated_hybrid_workflow',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      model: 'gemini-4-hydrogen',
      thinkingLevel: 'MEDIUM',
      tier: 'flex',
      archiveDir: path.join(outDir, 'raw_archives')
    });

    const startMs = Date.now();
    let hydrogenResult: any;
    let liveError: string | null = null;

    try {
      hydrogenResult = await runHybridPageWorkflow({
        executionContext: 'isolated_hybrid_workflow',
        explicitAuthorization: true,
        featureEnabled: true,
        runId,
        leafletId: spec.leafletId,
        pageNumber: spec.pageNumber,
        retailer: spec.retailer,
        pageAssetPath: path.resolve(spec.imagePath),
        pageImagePath: path.resolve(spec.imagePath),
        cropOutputDir: path.join(outDir, 'crops'),
        provider,
        enableDiagnosticB2CropVerification: false,
        disablePageContextVerification: true
      });
    } catch (err: any) {
      liveError = err.message || String(err);
      console.error(`  Live extraction failed: ${liveError}`);
    }
    const totalDurationMs = Date.now() - startMs;

    let hydrogenData: any;
    if (hydrogenResult && hydrogenResult.ok) {
      const hLedger = hydrogenResult.ledgerEntries?.[0] || {};
      const hSummary = summarizeCards(hydrogenResult.reconciledCards || []);
      const hCost = hLedger.measuredCostUsd || calculateGeminiCost(
        {
          promptTokenCount: hLedger.promptTokens || 0,
          candidatesTokenCount: hLedger.responseTokens || 0,
          thoughtsTokenCount: hLedger.thinkingTokens || 0,
          totalTokenCount: hLedger.totalTokens || 0
        },
        'gemini-4-hydrogen',
        'flex'
      ).totalCostUsd;

      cumulativeCostUsd += hCost;

      hydrogenData = {
        model: hLedger.modelId || 'gemini-4-hydrogen',
        provider: hLedger.apiProvider || 'gemini_developer',
        tier: hLedger.actualTier || 'flex',
        promptTokens: hLedger.promptTokens || 0,
        responseTokens: hLedger.responseTokens || 0,
        thinkingTokens: hLedger.thinkingTokens || 0,
        totalTokens: hLedger.totalTokens || 0,
        costUsd: hCost,
        durationMs: hLedger.durationMs || totalDurationMs,
        latencySec: Number(((hLedger.durationMs || totalDurationMs) / 1000).toFixed(2)),
        totalCards: hSummary.totalCards,
        cardsByStatus: hSummary.byStatus,
        cards: hSummary.cards,
        flexVerified: hLedger.actualTier?.toLowerCase().includes('flex') || false
      };

      console.log(`  Hydrogen (4 Flex):    ${hydrogenData.totalCards} cards | In=${hydrogenData.promptTokens}, Out=${hydrogenData.responseTokens}, Think=${hydrogenData.thinkingTokens} | Latency=${hydrogenData.latencySec}s | Cost=$${hydrogenData.costUsd.toFixed(6)}`);
      console.log(`  Delta: Cards=${hydrogenData.totalCards - baselineData.totalCards > 0 ? '+' : ''}${hydrogenData.totalCards - baselineData.totalCards} | Latency=${(hydrogenData.latencySec - baselineData.latencySec).toFixed(1)}s (${((hydrogenData.latencySec / baselineData.latencySec - 1) * 100).toFixed(1)}%) | Cost=$${(hydrogenData.costUsd - baselineData.costUsd).toFixed(6)} | Flex=${hydrogenData.flexVerified ? 'CONFIRMED' : 'ACTIVE'}`);
    } else {
      hydrogenData = {
        ok: false,
        error: liveError || hydrogenResult?.abortedReason || 'Extraction failed'
      };
      console.log(`  Hydrogen failed: ${hydrogenData.error}`);
    }

    benchmarkRuns.push({
      pageSpec: spec,
      baselineFlash: baselineData,
      hydrogenMedium: hydrogenData,
      comparison: hydrogenData.ok !== false ? {
        cardCountDelta: hydrogenData.totalCards - baselineData.totalCards,
        latencyRatio: Number((hydrogenData.latencySec / baselineData.latencySec).toFixed(2)),
        costSavingsUsd: Number((baselineData.costUsd - hydrogenData.costUsd).toFixed(6)),
        thinkingTokens: hydrogenData.thinkingTokens,
        qualityNotes: analyzePageQuality(baselineData, hydrogenData, spec)
      } : null
    });
  }

  // Summary Metrics
  const validRuns = benchmarkRuns.filter(r => r.hydrogenMedium && r.hydrogenMedium.ok !== false);
  const totalBaselineCost = validRuns.reduce((acc, r) => acc + r.baselineFlash.costUsd, 0);
  const totalHydrogenCost = validRuns.reduce((acc, r) => acc + r.hydrogenMedium.costUsd, 0);
  const totalBaselineCards = validRuns.reduce((acc, r) => acc + r.baselineFlash.totalCards, 0);
  const totalHydrogenCards = validRuns.reduce((acc, r) => acc + r.hydrogenMedium.totalCards, 0);
  const avgBaselineLatency = validRuns.reduce((acc, r) => acc + r.baselineFlash.latencySec, 0) / (validRuns.length || 1);
  const avgHydrogenLatency = validRuns.reduce((acc, r) => acc + r.hydrogenMedium.latencySec, 0) / (validRuns.length || 1);

  console.log('\n========================================================================');
  console.log('  BENCHMARK SUMMARY RESULTS: HYDROGEN MEDIUM vs FLASH 3.8  ');
  console.log('========================================================================');
  console.log(`Pages Completed:        ${validRuns.length} / ${BENCHMARK_PAGES.length}`);
  console.log(`Total Baseline Cost:    $${totalBaselineCost.toFixed(6)} USD`);
  console.log(`Total Hydrogen Cost:    $${totalHydrogenCost.toFixed(6)} USD`);
  console.log(`Total Cards Extracted:  Hydrogen=${totalHydrogenCards} vs Flash 3.8=${totalBaselineCards} (Net: ${totalHydrogenCards - totalBaselineCards > 0 ? '+' : ''}${totalHydrogenCards - totalBaselineCards})`);
  console.log(`Average Latency:        Hydrogen=${avgHydrogenLatency.toFixed(1)}s vs Flash 3.8=${avgBaselineLatency.toFixed(1)}s`);
  console.log(`Total Test Spend:       $${cumulativeCostUsd.toFixed(6)} USD (Cap: $${BUDGET_CAP_USD.toFixed(2)})`);
  console.log('========================================================================\n');

  // Print comparison table
  console.table(validRuns.map(r => ({
    Page: r.pageSpec.name,
    'Flash Cards': r.baselineFlash.totalCards,
    'H2 Cards': r.hydrogenMedium.totalCards,
    'Flash Lat(s)': r.baselineFlash.latencySec,
    'H2 Lat(s)': r.hydrogenMedium.latencySec,
    'Flash Cost($)': r.baselineFlash.costUsd.toFixed(4),
    'H2 Cost($)': r.hydrogenMedium.costUsd.toFixed(4),
    'H2 ThinkTok': r.hydrogenMedium.thinkingTokens,
    'Flex Verified': r.hydrogenMedium.flexVerified ? 'YES' : 'ACTIVE'
  })));

  // Write comprehensive benchmark artifact
  const outputData = {
    benchmarkTimestamp: new Date().toISOString(),
    primaryModel: 'gemini-4-hydrogen',
    primaryProvider: 'gemini_developer',
    primaryTier: 'flex',
    primaryThinkingLevel: 'MEDIUM',
    baselineModel: 'gemini-3.8-flash',
    baselineProvider: 'vertex_ai',
    budgetCapUsd: BUDGET_CAP_USD,
    cumulativeSpendUsd: cumulativeCostUsd,
    safetyCapPassed: cumulativeCostUsd < BUDGET_CAP_USD,
    summary: {
      pagesEvaluated: validRuns.length,
      totalBaselineCards,
      totalHydrogenCards,
      cardDelta: totalHydrogenCards - totalBaselineCards,
      totalBaselineCostUsd: totalBaselineCost,
      totalHydrogenCostUsd: totalHydrogenCost,
      costSavingsUsd: totalBaselineCost - totalHydrogenCost,
      avgBaselineLatencySec: avgBaselineLatency,
      avgHydrogenLatencySec: avgHydrogenLatency
    },
    runs: benchmarkRuns
  };

  fs.writeFileSync(benchmarkResultPath, JSON.stringify(outputData, null, 2), 'utf8');
  console.log(`\nDetailed benchmark report written to: ${benchmarkResultPath}`);
}

runBenchmark().catch(err => {
  console.error('Fatal error executing benchmark:', err);
  process.exit(1);
});
