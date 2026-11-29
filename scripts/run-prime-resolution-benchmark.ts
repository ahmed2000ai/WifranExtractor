/**
 * WIFRAN-EXTRACTOR — PHASE 7 THREE-PAGE RESOLUTION & MODEL BENCHMARK
 *
 * Evaluates 4 benchmark arms across Pages 1, 3, 5 of Prime Supermarket Leaflet:
 * - Arm A: Flash High @ 200 DPI (gemini-3.8-flash, HIGH thinking, Developer API Flex)
 * - Arm B: Flash High @ 400 DPI (gemini-3.8-flash, HIGH thinking, Developer API Flex)
 * - Arm C: Hydrogen Med @ 200 DPI (gemini-4-hydrogen, MEDIUM thinking, Developer API Flex)
 * - Arm D: Hydrogen Med @ 400 DPI (gemini-4-hydrogen, MEDIUM thinking, Developer API Flex)
 *
 * Strict Concurrency = 1 via globalGeminiApiQueue
 * Strict Spend Cap = $1.00 USD
 * Saves raw JSON, metrics, and representative crops for visual quality comparison.
 */

import path from 'path';
import fs from 'fs';
import sharp from 'sharp';
import { getGeminiClient } from '../src/main/ocr/geminiClient';
import { globalGeminiApiQueue } from '../src/main/ocr/globalGeminiApiQueue';
import { calculateGeminiCost } from '../src/shared/utils/geminiPricingAndCostEstimator';
import {
  buildV3PageExtractionSystemPrompt,
  buildV3PilotUserPrompt,
  getV3PromptAndSchemaFingerprints
} from '../src/main/ocr/geminiV3PromptBuilder';
import {
  decodeV3PageExtractionToOfferCards,
  getV3LeafletPageGenAiSchema
} from '../src/shared/schemas/leafletPageExtractionV3Schema';
import { cropItemImage } from '../src/main/image/itemImageCropper';
import { normalizedBoxToPixelBox } from '../src/main/ocr/hybrid/hybridCropGenerator';

// Authoritative Human-Verified Ground Truth
export const GROUND_TRUTH = {
  1: {
    pageNumber: 1,
    expectedCount: 12,
    offers: [
      { id: 'p1_01', title: 'TOP 1 Vanilla Whipped Cream Powder 72gm', price: 3.50, unit: 'EACH' },
      { id: 'p1_02', title: 'TOP 1 Basbousa Powder 500gm / Vanilla Whipped Cream Powder 144gm', price: 5.95, unit: 'EACH' },
      { id: 'p1_03', title: 'TOP 1 Choco Drink Powder 80gm', price: 2.50, unit: 'EACH' },
      { id: 'p1_04', title: 'TOP 1 Cooking Coca Powder 100gm', price: 4.50, unit: 'EACH' },
      { id: 'p1_05', title: 'BAKELAND Cake English Chocolate 400gm', price: 3.95, unit: 'EACH' },
      { id: 'p1_06', title: 'BAKELAND Cake English Vanilla 400gm', price: 3.95, unit: 'EACH' },
      { id: 'p1_07', title: 'BAKELAND Muffin Choco 400gm', price: 5.95, unit: 'EACH' },
      { id: 'p1_08', title: 'BAKELAND Lava Cake 400gm', price: 6.95, unit: 'EACH' },
      { id: 'p1_09', title: 'Sliced Brown Bread Round (Fuchsia)', price: 4.25, unit: 'EACH' },
      { id: 'p1_10', title: 'Fuchsia Sliced Milked Bread 670gm', price: 4.75, unit: 'EACH' },
      { id: 'p1_11', title: 'Fuchsia Sliced White Bread Square 670gm', price: 3.95, unit: 'EACH' },
      { id: 'p1_12', title: 'OATEO White Oats 400gm', price: 2.95, unit: 'EACH' }
    ]
  },
  3: {
    pageNumber: 3,
    expectedCount: 11,
    offers: [
      { id: 'p3_01', title: 'RAFA Mineral Water Shrink 20x330ml', price: 4.25, unit: 'PACK' },
      { id: 'p3_02', title: 'RAFA Mineral Water 40x250ml', price: 8.95, unit: 'CTN' },
      { id: 'p3_03', title: 'BERAIN Water 24 x 200ml', price: 6.95, unit: 'CTN' },
      { id: 'p3_04', title: 'PURE AQUA Water 12x330ml', price: 3.99, unit: 'PACK' },
      { id: 'p3_05', title: 'JUCINA Drinks 18x200ml', price: 8.99, unit: 'CTN' },
      { id: 'p3_06', title: 'WAW Citrus/Orange/Cola 185ml 4 PCS', price: 3.75, unit: '4 PCS' },
      { id: 'p3_07', title: 'ROSE WATER 450ml (Al-Rahiq)', price: 1.95, unit: 'EACH' },
      { id: 'p3_08', title: 'PRIME Yellow Peach Halves in Light Syrup 425gm', price: 2.95, unit: 'EACH' },
      { id: 'p3_09', title: 'SAFA Hummus Tahina 400gm', price: 2.95, unit: 'EACH' },
      { id: 'p3_10', title: 'UNIVERSAL Fava Beans Premium Quality 400gm', price: 1.75, unit: 'EACH' },
      { id: 'p3_11', title: 'UNIVERSAL Redy Kidney Beans 400gm', price: 2.50, unit: 'EACH' }
    ]
  },
  5: {
    pageNumber: 5,
    expectedCount: 9,
    offers: [
      { id: 'p5_01', title: 'MED Lemon All Purpose Cleaner Disinfectant 3 Liter', price: 9.95, unit: 'PACK' },
      { id: 'p5_02', title: 'VASELINE Hair Tonic 200ml', price: 9.99, unit: 'EACH' },
      { id: 'p5_03', title: 'LIFEBOUY Handwash 200ml', price: 7.99, unit: 'EACH' },
      { id: 'p5_04', title: 'CLOSEUP Toothpaste 120ml', price: 4.50, unit: 'EACH' },
      { id: 'p5_05', title: 'SIGNAL Cavity Fighter Toothpaste 120ml', price: 4.50, unit: 'EACH' },
      { id: 'p5_06', title: 'AL ALALAI Cake Mix 500gm', price: 8.75, unit: 'EACH' },
      { id: 'p5_07', title: 'AL ALALAI White Oats 400gm', price: 6.95, unit: 'EACH' },
      { id: 'p5_08', title: 'JUHAYNA Full Cream Cow Milk 1.5 Ltr', price: 5.95, unit: 'EACH' },
      { id: 'p5_09', title: 'JUHAYNA Pure Juice 1 Ltr', price: 5.95, unit: 'EACH' }
    ]
  }
};

interface BenchmarkArmConfig {
  armId: 'ARM_A' | 'ARM_B' | 'ARM_C' | 'ARM_D';
  label: string;
  model: 'gemini-3.8-flash' | 'gemini-4-hydrogen';
  thinkingLevel: 'MEDIUM' | 'HIGH';
  dpi: 200 | 400;
  tier: 'flex';
}

const BENCHMARK_ARMS: BenchmarkArmConfig[] = [
  {
    armId: 'ARM_C',
    label: 'Hydrogen Medium @ 200 DPI',
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'MEDIUM',
    dpi: 200,
    tier: 'flex'
  },
  {
    armId: 'ARM_D',
    label: 'Hydrogen Medium @ 400 DPI',
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'MEDIUM',
    dpi: 400,
    tier: 'flex'
  },
  {
    armId: 'ARM_A',
    label: 'Flash High @ 200 DPI',
    model: 'gemini-3.8-flash',
    thinkingLevel: 'HIGH',
    dpi: 200,
    tier: 'flex'
  },
  {
    armId: 'ARM_B',
    label: 'Flash High @ 400 DPI',
    model: 'gemini-3.8-flash',
    thinkingLevel: 'HIGH',
    dpi: 400,
    tier: 'flex'
  }
];

export interface PageCallResult {
  armId: string;
  pageNumber: number;
  model: string;
  thinkingLevel: string;
  dpi: number;
  imageDimensions: { width: number; height: number };
  imageSizeBytes: number;
  tokens: {
    prompt: number;
    candidates: number;
    thoughts: number;
    cached: number;
    total: number;
  };
  durationMs: number;
  costUsd: number;
  parseOk: boolean;
  offersExtractedCount: number;
  groundTruthExpectedCount: number;
  rawJsonPath: string;
  parsedSummary: Array<{
    sourceOfferId: string;
    titleEn: string;
    titleAr: string;
    brand: string | null;
    price: number | null;
    originalPrice: number | null;
    box: [number, number, number, number] | null;
  }>;
}

async function runBenchmark() {
  console.log('================================================================');
  console.log(' WIFRAN-EXTRACTOR — PHASE 7 THREE-PAGE BENCHMARK EXECUTION');
  console.log(' Pages: 1, 3, 5 | Leaflet: Prime Supermarket Jeddah');
  console.log(' Concurrency: 1 (Global Queue) | Spend Cap: $1.00 USD');
  console.log('================================================================\n');

  const benchmarkBaseDir = path.resolve('benchmarks/prime-three-page-resolution-20261122');
  const rawDir = path.join(benchmarkBaseDir, 'raw_responses');
  const cropsDir = path.join(benchmarkBaseDir, 'crops');
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(cropsDir, { recursive: true });

  const aiClient = getGeminiClient();
  const pages = [1, 3, 5];
  let accumulatedSpendUsd = 0;
  const SPEND_LIMIT_USD = 1.00;

  const results: PageCallResult[] = [];

  for (const arm of BENCHMARK_ARMS) {
    console.log(`\n>>> STARTING ${arm.armId}: ${arm.label} (${arm.model}, ${arm.thinkingLevel}, ${arm.dpi} DPI)`);

    for (const pageNum of pages) {
      if (accumulatedSpendUsd >= SPEND_LIMIT_USD) {
        console.warn(`[BUDGET GUARD] Spend cap ($${SPEND_LIMIT_USD}) reached! Halting.`);
        break;
      }

      const imgSubdir = arm.dpi === 200 ? 'rendered_200dpi' : 'rendered_400dpi';
      const imagePath = path.join(benchmarkBaseDir, imgSubdir, `page.${pageNum}.png`);

      if (!fs.existsSync(imagePath)) {
        throw new Error(`Benchmark image missing: ${imagePath}`);
      }

      const imageMeta = await sharp(imagePath).metadata();
      const imageSizeBytes = fs.statSync(imagePath).size;
      const base64Data = fs.readFileSync(imagePath).toString('base64');

      console.log(`  Executing Page ${pageNum} (${imageMeta.width}x${imageMeta.height}, ${(imageSizeBytes / 1024).toFixed(1)} KB)...`);

      const sysInstruction = buildV3PageExtractionSystemPrompt();
      const userPrompt = buildV3PilotUserPrompt(pageNum);
      const responseSchema = getV3LeafletPageGenAiSchema();

      const requestConfig: Record<string, any> = {
        thinkingConfig: { thinkingLevel: arm.thinkingLevel },
        maxOutputTokens: 65536,
        responseMimeType: 'application/json',
        responseSchema,
        systemInstruction: sysInstruction,
        ...(arm.tier === 'flex' ? { serviceTier: 'flex' } : {})
      };

      const rawFileName = `${arm.armId.toLowerCase()}_${arm.model}_${arm.dpi}dpi_p${pageNum}.raw.json`;
      const rawFilePath = path.join(rawDir, rawFileName);

      let rawResponse: any = null;
      let rawText = '';
      let meta: any = null;
      let durationMs = 0;
      let costCalc: any = null;
      let tokens: any = null;
      let loadedFromCheckpoint = false;

      if (fs.existsSync(rawFilePath)) {
        try {
          const cachedRaw = JSON.parse(fs.readFileSync(rawFilePath, 'utf8'));
          if (cachedRaw?.rawResponseText && cachedRaw.tokens) {
            console.log(`  [RESUMING CHECKPOINT] Reusing existing raw extraction for ${arm.armId} Page ${pageNum}...`);
            rawText = cachedRaw.rawResponseText;
            tokens = cachedRaw.tokens;
            meta = cachedRaw.usageMetadata;
            durationMs = cachedRaw.durationMs || 0;
            costCalc = { totalCostUsd: cachedRaw.costUsd || 0 };
            accumulatedSpendUsd += costCalc.totalCostUsd;
            loadedFromCheckpoint = true;
          }
        } catch {
          // re-extract if file was partial
        }
      }

      if (!loadedFromCheckpoint) {
        const startMs = Date.now();
        const maxAttempts = 6;

        // Sequential execution strictly via globalGeminiApiQueue with transient 503/429 backoff
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            rawResponse = await globalGeminiApiQueue.enqueue(
              `BENCHMARK:${arm.armId}:p${pageNum}:att${attempt}`,
              () =>
                aiClient.models.generateContent({
                  model: arm.model,
                  contents: [
                    {
                      role: 'user',
                      parts: [
                        {
                          inlineData: {
                            mimeType: 'image/png',
                            data: base64Data
                          }
                        },
                        { text: userPrompt }
                      ]
                    }
                  ],
                  config: requestConfig
                })
            );
            break;
          } catch (err: any) {
            const msg = String(err?.message || '');
            const isTransient =
              err.status === 503 ||
              err.status === 429 ||
              msg.includes('503') ||
              msg.includes('429') ||
              msg.includes('high demand') ||
              msg.includes('UNAVAILABLE') ||
              msg.includes('RESOURCE_EXHAUSTED');

            if (isTransient && attempt < maxAttempts) {
              const delaySec = attempt * 6;
              console.warn(`    [503/429 Transient Demand] Attempt ${attempt} hit: "${msg.slice(0, 90)}...". Retrying in ${delaySec}s...`);
              await new Promise((r) => setTimeout(r, delaySec * 1000));
              continue;
            }
            throw err;
          }
        }

        durationMs = Date.now() - startMs;
        meta = rawResponse?.usageMetadata;

        const reportedTier = meta?.serviceTier || meta?.trafficType;
        if (arm.tier === 'flex' && reportedTier && reportedTier.toLowerCase() !== 'flex') {
          throw new Error(
            `PROVIDER_TIER_MISMATCH: Arm ${arm.armId} explicitly requested tier 'flex' for model '${arm.model}', but provider responded with tier '${reportedTier}'. Silent fallback is prohibited.`
          );
        }

        const usageInput: import('../src/shared/utils/geminiPricingAndCostEstimator').GeminiTokenUsageInput = {
          promptTokenCount: meta?.promptTokenCount ?? 0,
          candidatesTokenCount: meta?.candidatesTokenCount ?? 0,
          thoughtsTokenCount: meta?.thoughtsTokenCount ?? 0,
          cachedContentTokenCount: meta?.cachedContentTokenCount ?? 0,
          totalTokenCount: meta?.totalTokenCount ?? 0
        };

        tokens = {
          prompt: usageInput.promptTokenCount,
          candidates: usageInput.candidatesTokenCount,
          thoughts: usageInput.thoughtsTokenCount || 0,
          cached: usageInput.cachedContentTokenCount || 0,
          total: usageInput.totalTokenCount || 0
        };

        const effectiveTier = (reportedTier === 'standard' || reportedTier === 'flex')
          ? reportedTier
          : arm.tier;

        costCalc = calculateGeminiCost(usageInput, arm.model, effectiveTier);
        accumulatedSpendUsd += costCalc.totalCostUsd;

        rawText = rawResponse?.text || rawResponse?.candidates?.[0]?.content?.parts?.[0]?.text || '';

        // Save raw response archive immediately
        fs.writeFileSync(
          rawFilePath,
          JSON.stringify(
            {
              arm: arm.armId,
              label: arm.label,
              model: arm.model,
              thinkingLevel: arm.thinkingLevel,
              dpi: arm.dpi,
              pageNumber: pageNum,
              durationMs,
              tokens,
              costUsd: costCalc.totalCostUsd,
              usageMetadata: meta,
              rawResponseText: rawText
            },
            null,
            2
          ),
          'utf8'
        );
      }

      let cleanJson = rawText.trim();
      if (cleanJson.startsWith('```json')) cleanJson = cleanJson.slice(7);
      if (cleanJson.startsWith('```')) cleanJson = cleanJson.slice(3);
      if (cleanJson.endsWith('```')) cleanJson = cleanJson.slice(0, -3);
      cleanJson = cleanJson.trim();

      let parsedOffers: any[] = [];
      let parseOk = false;
      try {
        const parsedObj = JSON.parse(cleanJson);
        if (Array.isArray(parsedObj?.offers)) {
          parsedOffers = parsedObj.offers;
          parseOk = true;
        }
      } catch (err: any) {
        console.error(`    JSON Parse error on ${arm.armId} p${pageNum}:`, err.message);
      }

      console.log(
        `    -> Completed in ${(durationMs / 1000).toFixed(1)}s | Tokens: in=${tokens.prompt}, out=${tokens.candidates}, thoughts=${tokens.thoughts} | Cost: $${costCalc.totalCostUsd.toFixed(6)} | Offers: ${parsedOffers.length}/${GROUND_TRUTH[pageNum as 1 | 3 | 5].expectedCount}`
      );

      const parsedSummary = parsedOffers.map((o: any, idx: number) => ({
        sourceOfferId: o.source_item_number || `item_${idx + 1}`,
        titleEn: o.product?.product_name_en || '',
        titleAr: o.product?.product_name_ar || '',
        brand: o.product?.brand || null,
        price: o.pricing?.promotional_price ?? null,
        originalPrice: o.pricing?.original_price ?? null,
        box: o.visual_boundary?.box_2d || null
      }));

      // Generate representative crop for Visual Quality Audit
      // Pick first item with valid box
      const firstValidBoxItem = parsedOffers.find((o) => o.visual_boundary?.box_2d && Array.isArray(o.visual_boundary.box_2d));
      if (firstValidBoxItem) {
        const cropFileName = `crop_${arm.armId.toLowerCase()}_p${pageNum}_${arm.dpi}dpi.webp`;
        const cropOutPath = path.join(cropsDir, cropFileName);
        try {
          const pixelBox = normalizedBoxToPixelBox(
            firstValidBoxItem.visual_boundary.box_2d,
            imageMeta.width!,
            imageMeta.height!
          );
          await cropItemImage({
            pageImagePath: imagePath,
            outputPath: cropOutPath,
            cropBox: pixelBox,
            outputFormat: 'webp',
            outputQuality: 92
          });
        } catch (cropErr: any) {
          console.warn(`    Crop generation warning: ${cropErr.message}`);
        }
      }

      results.push({
        armId: arm.armId,
        pageNumber: pageNum,
        model: arm.model,
        thinkingLevel: arm.thinkingLevel,
        dpi: arm.dpi,
        imageDimensions: { width: imageMeta.width!, height: imageMeta.height! },
        imageSizeBytes,
        tokens,
        durationMs,
        costUsd: costCalc.totalCostUsd,
        parseOk,
        offersExtractedCount: parsedOffers.length,
        groundTruthExpectedCount: GROUND_TRUTH[pageNum as 1 | 3 | 5].expectedCount,
        rawJsonPath: rawFilePath,
        parsedSummary
      });
    }
  }

  // Calculate comprehensive metrics
  console.log('\n================================================================');
  console.log(' BENCHMARK SUMMARY & AGGREGATE METRICS');
  console.log('================================================================');

  const armSummaries = BENCHMARK_ARMS.map((arm) => {
    const armCalls = results.filter((r) => r.armId === arm.armId);
    const totalDurationMs = armCalls.reduce((sum, c) => sum + c.durationMs, 0);
    const totalCostUsd = armCalls.reduce((sum, c) => sum + c.costUsd, 0);
    const totalPromptTokens = armCalls.reduce((sum, c) => sum + c.tokens.prompt, 0);
    const totalOutputTokens = armCalls.reduce((sum, c) => sum + c.tokens.candidates, 0);
    const totalThinkingTokens = armCalls.reduce((sum, c) => sum + c.tokens.thoughts, 0);
    const totalExtractedOffers = armCalls.reduce((sum, c) => sum + c.offersExtractedCount, 0);
    const totalExpectedOffers = armCalls.reduce((sum, c) => sum + c.groundTruthExpectedCount, 0);
    const parseSuccessRate = (armCalls.filter((c) => c.parseOk).length / (armCalls.length || 1)) * 100;
    const recallPercent = (totalExtractedOffers / (totalExpectedOffers || 1)) * 100;

    return {
      armId: arm.armId,
      label: arm.label,
      model: arm.model,
      thinkingLevel: arm.thinkingLevel,
      dpi: arm.dpi,
      completedCalls: armCalls.length,
      totalDurationMs,
      avgLatencyPerCallSec: Number((totalDurationMs / (armCalls.length || 1) / 1000).toFixed(2)),
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
      avgCostPerCallUsd: Number((totalCostUsd / (armCalls.length || 1)).toFixed(6)),
      totalPromptTokens,
      totalOutputTokens,
      totalThinkingTokens,
      totalExtractedOffers,
      totalExpectedOffers,
      recallPercent: Number(recallPercent.toFixed(1)),
      parseSuccessRate
    };
  });

  console.table(armSummaries);
  console.log(`\nTotal Benchmark Spend: $${accumulatedSpendUsd.toFixed(6)} USD (Spend Limit: $${SPEND_LIMIT_USD})`);

  const metricsFile = path.join(benchmarkBaseDir, 'benchmark_metrics.json');
  fs.writeFileSync(
    metricsFile,
    JSON.stringify(
      {
        benchmarkName: 'PRIME_THREE_PAGE_RESOLUTION_AND_MODEL_BENCHMARK',
        executedAt: new Date().toISOString(),
        spendCapUsd: SPEND_LIMIT_USD,
        actualTotalSpendUsd: Number(accumulatedSpendUsd.toFixed(6)),
        arms: armSummaries,
        detailedCallResults: results
      },
      null,
      2
    ),
    'utf8'
  );
  console.log(`Saved benchmark metrics to: ${metricsFile}`);
}

runBenchmark().catch((err) => {
  console.error('Fatal Benchmark Error:', err);
  process.exit(1);
});
