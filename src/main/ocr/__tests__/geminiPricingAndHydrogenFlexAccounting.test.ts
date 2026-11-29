import { describe, it, expect } from 'vitest';
import {
  calculateGeminiCost,
  getModelPricing,
  type GeminiTokenUsageInput
} from '../../../shared/utils/geminiPricingAndCostEstimator';
import {
  buildLedgerEntryFromProviderCall,
  sharedGeminiCostLedgerService
} from '../geminiCostLedgerService';

describe('Wifran Hydrogen Flex Pricing & Token Cost Accounting', () => {
  it('correctly retrieves model pricing for gemini-4-hydrogen in flex and standard tiers', () => {
    const flexRates = getModelPricing('gemini-4-hydrogen', 'flex');
    expect(flexRates.inputPerMillion).toBe(0.75);
    expect(flexRates.outputPerMillion).toBe(3.75);
    expect(flexRates.thinkingPerMillion).toBe(3.75);
    expect(flexRates.cachedInputPerMillion).toBe(0.1875);

    const standardRates = getModelPricing('gemini-4-hydrogen', 'standard');
    expect(standardRates.inputPerMillion).toBe(1.50);
    expect(standardRates.outputPerMillion).toBe(7.50);
    expect(standardRates.thinkingPerMillion).toBe(7.50);
    expect(standardRates.cachedInputPerMillion).toBe(0.375);
  });

  it('calculates exact corrected cost for the Hydrogen Flex verification test suite ($0.00770475 total)', () => {
    // Medium Test 1: 162 input, 133 visible output, 812 thinking tokens
    const mediumUsage: GeminiTokenUsageInput = {
      promptTokenCount: 162,
      candidatesTokenCount: 133,
      thoughtsTokenCount: 812,
      totalTokenCount: 1107
    };
    const mediumCost = calculateGeminiCost(mediumUsage, 'gemini-4-hydrogen', 'flex');
    expect(mediumCost.inputCostUsd).toBe(0.0001215);
    expect(mediumCost.outputCostUsd).toBe(0.00049875);
    expect(mediumCost.thinkingCostUsd).toBe(0.003045);
    expect(mediumCost.totalCostUsd).toBe(0.00366525);

    // High Test 2: 1391 input, 203 visible output, 596 thinking tokens
    const highUsage: GeminiTokenUsageInput = {
      promptTokenCount: 1391,
      candidatesTokenCount: 203,
      thoughtsTokenCount: 596,
      totalTokenCount: 2190
    };
    const highCost = calculateGeminiCost(highUsage, 'gemini-4-hydrogen', 'flex');
    expect(highCost.inputCostUsd).toBe(0.00104325);
    expect(highCost.outputCostUsd).toBe(0.00076125);
    expect(highCost.thinkingCostUsd).toBe(0.002235);
    expect(highCost.totalCostUsd).toBe(0.0040395);

    // Combined total
    const totalVerificationSpend = Number((mediumCost.totalCostUsd + highCost.totalCostUsd).toFixed(8));
    expect(totalVerificationSpend).toBe(0.00770475);
  });

  it('avoids double-counting thinking tokens when candidates count includes thinking tokens', () => {
    // Vertex AI sometimes returns candidatesTokenCount as aggregate of output + thoughts
    // e.g. prompt: 1000, candidates: 2000 (which contains 800 thoughts), total: 3000
    const aggregateUsage: GeminiTokenUsageInput = {
      promptTokenCount: 1000,
      candidatesTokenCount: 2000,
      thoughtsTokenCount: 800,
      totalTokenCount: 3000 // 1000 + 2000 -> candidatesTokenCount contains thoughts!
    };

    const cost = calculateGeminiCost(aggregateUsage, 'gemini-4-hydrogen', 'flex');
    // visibleOutput should be 2000 - 800 = 1200
    // thoughts should be 800
    // total output tokens billed = 1200 + 800 = 2000
    expect(cost.inputCostUsd).toBe(Number(((1000 / 1_000_000) * 0.75).toFixed(8)));
    expect(cost.outputCostUsd).toBe(Number(((1200 / 1_000_000) * 3.75).toFixed(8)));
    expect(cost.thinkingCostUsd).toBe(Number(((800 / 1_000_000) * 3.75).toFixed(8)));
    expect(cost.totalCostUsd).toBe(
      Number(((1000 / 1_000_000) * 0.75 + (2000 / 1_000_000) * 3.75).toFixed(8))
    );
  });

  it('correctly calculates cached input tokens at discounted cache rate', () => {
    const cachedUsage: GeminiTokenUsageInput = {
      promptTokenCount: 10000,
      cachedContentTokenCount: 8000, // 8000 cached, 2000 uncached
      candidatesTokenCount: 500,
      thoughtsTokenCount: 500,
      totalTokenCount: 11000
    };

    const cost = calculateGeminiCost(cachedUsage, 'gemini-4-hydrogen', 'flex');
    // Uncached prompt: 2000 * $0.75 / 1M = 0.0015
    // Cached prompt: 8000 * $0.1875 / 1M = 0.0015
    // Output: 500 * $3.75 / 1M = 0.001875
    // Thinking: 500 * $3.75 / 1M = 0.001875
    expect(cost.inputCostUsd).toBe(0.0015);
    expect(cost.cachedInputCostUsd).toBe(0.0015);
    expect(cost.outputCostUsd).toBe(0.001875);
    expect(cost.thinkingCostUsd).toBe(0.001875);
    expect(cost.totalCostUsd).toBe(0.00675);
  });

  it('records ledger entry with complete token accounting and model metadata', () => {
    const entry = buildLedgerEntryFromProviderCall({
      requestId: 'req_test_001',
      batchId: 'batch_test',
      runId: 'run_test',
      leafletId: 'leaflet-001',
      pageNumber: 14,
      sourceOfferId: 'leaflet-001_p014_009',
      stageCategory: 'other_gemini',
      requestPurpose: 'hydrogen_high_recovery',
      modelId: 'gemini-4-hydrogen',
      apiProvider: 'gemini_developer',
      requestedTier: 'flex',
      actualTier: 'flex',
      startedAt: '2026-11-21T18:00:00.000Z',
      completedAt: '2026-11-21T18:00:15.000Z',
      durationMs: 15000,
      outcome: 'success',
      cacheHit: false,
      usageReported: true,
      usage: {
        promptTokenCount: 1391,
        candidatesTokenCount: 203,
        thoughtsTokenCount: 596,
        totalTokenCount: 2190
      }
    });

    expect(entry.modelId).toBe('gemini-4-hydrogen');
    expect(entry.apiProvider).toBe('gemini_developer');
    expect(entry.requestedTier).toBe('flex');
    expect(entry.actualTier).toBe('flex');
    expect(entry.promptTokens).toBe(1391);
    expect(entry.responseTokens).toBe(203);
    expect(entry.thinkingTokens).toBe(596);
    expect(entry.totalTokens).toBe(2190);
    expect(entry.measuredCostUsd).toBe(0.0040395);
  });

  it('computes batch cost summary with per-leaflet, per-page, and per-offer cost allocations', () => {
    const entry1 = buildLedgerEntryFromProviderCall({
      requestId: 'req_page_14',
      batchId: 'batch_test',
      runId: 'run_test',
      leafletId: 'leaflet-001',
      pageNumber: 14,
      stageCategory: 'b1_full_page',
      requestPurpose: 'b1_full_page',
      modelId: 'gemini-4-hydrogen',
      apiProvider: 'gemini_developer',
      requestedTier: 'flex',
      actualTier: 'flex',
      startedAt: '2026-11-21T18:00:00.000Z',
      completedAt: '2026-11-21T18:00:55.000Z',
      durationMs: 55000,
      outcome: 'success',
      cacheHit: false,
      usageReported: true,
      usage: {
        promptTokenCount: 5000,
        candidatesTokenCount: 3000,
        thoughtsTokenCount: 1000,
        totalTokenCount: 9000
      }
    });

    // Cost for page 14 B1:
    // in: (5000 / 1M) * 0.75 = 0.00375
    // out: (3000 / 1M) * 3.75 = 0.01125
    // think: (1000 / 1M) * 3.75 = 0.00375
    // page 14 total = 0.01875

    const summary = sharedGeminiCostLedgerService.computeCostSummary({
      batchId: 'batch_test',
      entries: [entry1],
      manifest: {
        batchId: 'batch_test',
        schemaVersion: '1.0',
        createdAt: '2026-11-21T18:00:00.000Z',
        updatedAt: '2026-11-21T18:00:00.000Z',
        leaflets: [
          {
            leafletId: 'leaflet-001',
            fileName: 'leaflet-001.pdf',
            pagesProcessed: 1,
            offersCount: 2
          }
        ],
        totals: {
          totalLeaflets: 1,
          totalPages: 1,
          totalOffers: 2,
          totalCrops: 0
        }
      } as any,
      offers: [
        {
          batchOfferKey: 'off_1',
          sourceOfferId: 'offer_1',
          leafletId: 'leaflet-001',
          sourcePage: 14
        },
        {
          batchOfferKey: 'off_2',
          sourceOfferId: 'offer_2',
          leafletId: 'leaflet-001',
          sourcePage: 14
        }
      ] as any
    });

    expect(summary.totalMeasuredCostUsd).toBe(0.01875);
    expect(summary.perLeaflet).toHaveLength(1);
    expect(summary.perLeaflet[0].measuredCostUsd).toBe(0.01875);

    expect(summary.perPage).toHaveLength(1);
    expect(summary.perPage[0].pageNumber).toBe(14);
    expect(summary.perPage[0].measuredCostUsd).toBe(0.01875);

    // 2 offers on page 14: allocated 0.01875 / 2 = 0.009375 each!
    expect(summary.perOfferAllocations).toHaveLength(2);
    expect(summary.perOfferAllocations?.[0]?.allocatedPageCostUsd).toBe(0.009375);
    expect(summary.perOfferAllocations?.[0]?.totalAllocatedCostUsd).toBe(0.009375);
    expect(summary.perOfferAllocations?.[1]?.allocatedPageCostUsd).toBe(0.009375);
  });
});
