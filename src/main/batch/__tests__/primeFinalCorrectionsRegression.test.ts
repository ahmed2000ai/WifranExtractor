import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { BatchOrchestrationService } from '../batchOrchestrationService';
import {
  getAutomaticB1ModelKey,
  B1_MODEL_OPTIONS
} from '../../../shared/utils/b1ModelSelection';
import { calculateGeminiCost, type GeminiTokenUsageInput } from '../../../shared/utils/geminiPricingAndCostEstimator';
import { summarizeBatchReviewTriage } from '../../../shared/utils/reviewTriageClassifier';

describe('Prime Final Corrections & Flex Routing Regression Suite', () => {
  const primeDraftPath = path.resolve('Extracts/prime-supermarket-471805961-jeddah/staged-draft.json');
  const draft = JSON.parse(fs.readFileSync(primeDraftPath, 'utf8'));

  describe('1. Alzook Tuna Price Decomposition & Identities', () => {
    it('contains all 4 Alzook Tuna children with exact verified leaflet prices', () => {
      const s01 = draft.items.find((i: any) => i.id === 'leaflet-001_p004_004::s01');
      const s02 = draft.items.find((i: any) => i.id === 'leaflet-001_p004_004::s02');
      const s03 = draft.items.find((i: any) => i.id === 'leaflet-001_p004_004::s03');
      const s04 = draft.items.find((i: any) => i.id === 'leaflet-001_p004_004::s04');

      expect(s01).toBeDefined();
      expect(s02).toBeDefined();
      expect(s03).toBeDefined();
      expect(s04).toBeDefined();

      // Flakes 80g @ 2.95 SAR
      expect(s01.priceAfter).toBe(2.95);
      expect(s01.canonical?.pricing?.promotional_price).toBe(2.95);
      expect(s01.each_size_value).toBe(80);
      expect(s01.brand).toBe('Alzook');

      // Chunk 80g @ 2.95 SAR (verifying NOT 3.95)
      expect(s02.priceAfter).toBe(2.95);
      expect(s02.canonical?.pricing?.promotional_price).toBe(2.95);
      expect(s02.each_size_value).toBe(80);
      expect(s02.brand).toBe('Alzook');

      // Flakes 160g @ 4.95 SAR
      expect(s03.priceAfter).toBe(4.95);
      expect(s03.canonical?.pricing?.promotional_price).toBe(4.95);
      expect(s03.each_size_value).toBe(160);
      expect(s03.brand).toBe('Alzook');

      // Chunk 160g @ 4.95 SAR (verifying NOT 5.95)
      expect(s04.priceAfter).toBe(4.95);
      expect(s04.canonical?.pricing?.promotional_price).toBe(4.95);
      expect(s04.each_size_value).toBe(160);
      expect(s04.brand).toBe('Alzook');
    });

    it('preserves GESAS Molasses/Chocolate spread children with exact prices', () => {
      const g01 = draft.items.find((i: any) => i.id === 'leaflet-001_p002_005::s01');
      const g02 = draft.items.find((i: any) => i.id === 'leaflet-001_p002_005::s02');

      expect(g01).toBeDefined();
      expect(g02).toBeDefined();

      expect(g01.priceAfter).toBe(6.95);
      expect(g01.each_size_value).toBe(350);

      expect(g02.priceAfter).toBe(9.95);
      expect(g02.each_size_value).toBe(700);
    });
  });

  describe('2. Source Identity & Duplicate Prevention', () => {
    it('maintains exactly 26 active items and 2 archival parents', () => {
      expect(draft.items.length).toBe(26);
      expect(draft.archivalParents?.length).toBe(2);

      const archivedIds = draft.archivalParents.map((p: any) => p.id);
      expect(archivedIds).toContain('leaflet-001_p002_005');
      expect(archivedIds).toContain('leaflet-001_p004_004');

      // Ensure archival parents are NOT present in active items
      const activeIds = draft.items.map((i: any) => i.id);
      expect(activeIds).not.toContain('leaflet-001_p002_005');
      expect(activeIds).not.toContain('leaflet-001_p004_004');
    });

    it('ensures children correctly reference parentSourceOfferId', () => {
      const alzookChildren = draft.items.filter((i: any) => i.parentSourceOfferId === 'leaflet-001_p004_004');
      expect(alzookChildren.length).toBe(4);

      const gesasChildren = draft.items.filter((i: any) => i.parentSourceOfferId === 'leaflet-001_p002_005');
      expect(gesasChildren.length).toBe(2);
    });
  });

  describe('3. Flash Medium/High Flex Routing & Automatic Schedule Boundary', () => {
    it('defines Flash High with tier flex on Vertex AI primary + Developer API fallback', () => {
      const cfg = B1_MODEL_OPTIONS['gemini-3.8-flash:HIGH'];
      expect(cfg.tier).toBe('flex');
      expect(cfg.provider).toBe('vertex_ai');
      expect(cfg.fallbackProvider).toBe('gemini_developer');
      expect(cfg.model).toBe('gemini-3.8-flash');
      expect(cfg.thinkingLevel).toBe('HIGH');
    });

    it('enforces automatic schedule boundary at 2027-01-01 in Asia/Riyadh', () => {
      // 2026-12-31 20:59:59 UTC = 2026-12-31 23:59:59 in Riyadh (UTC+3)
      const eve = new Date('2026-12-31T20:59:59Z');
      expect(getAutomaticB1ModelKey(eve)).toBe('gemini-3.8-flash:MEDIUM');

      // 2026-12-31 21:00:00 UTC = 2027-01-01 00:00:00 in Riyadh (UTC+3)
      const newYear = new Date('2026-12-31T21:00:00Z');
      expect(getAutomaticB1ModelKey(newYear)).toBe('gemini-4-hydrogen:MEDIUM');
    });
  });

  describe('4. Cost & Token Billing Calculations', () => {
    it('calculates Gemini 3.8 Flash Standard vs Flex with separate cached and thinking rates', () => {
      const usage: GeminiTokenUsageInput = {
        promptTokenCount: 3428,
        cachedContentTokenCount: 2223,
        candidatesTokenCount: 6696,
        thoughtsTokenCount: 7689,
        totalTokenCount: 17813
      };

      // Standard rates (Nov 2026): in=0.75/M, cached=0.075/M, out/thought=3.75/M
      const stdCost = calculateGeminiCost(usage, 'gemini-3.8-flash', 'standard');
      // nonCached = 3428 - 2223 = 1205 tokens -> (1205/1M)*0.75 = $0.00090375
      // cached = 2223 tokens -> (2223/1M)*0.075 = $0.00016673
      // out = 6696 + 7689 = 14385 tokens -> (14385/1M)*3.75 = $0.05394375
      // total = 0.00090375 + 0.00016673 + 0.05394375 = $0.05501423
      expect(stdCost.totalCostUsd).toBeCloseTo(0.055014, 5);

      // Flex rates (Nov 2026): in=0.375/M, cached=0.0375/M, out/thought=1.875/M
      const flexCost = calculateGeminiCost(usage, 'gemini-3.8-flash', 'flex');
      expect(flexCost.totalCostUsd).toBeCloseTo(0.027507, 5);
    });

    it('calculates Gemini 4 Hydrogen Flex correctly', () => {
      const usage: GeminiTokenUsageInput = {
        promptTokenCount: 5802,
        cachedContentTokenCount: 0,
        candidatesTokenCount: 6485,
        thoughtsTokenCount: 2236,
        totalTokenCount: 14523
      };

      // Flex rates (Nov 2026): in=0.75/M, out/thought=3.75/M
      // prompt = (5802/1M)*0.75 = $0.0043515
      // output = ((6485+2236)/1M)*3.75 = $0.03270375
      // total = $0.03705525
      const hydroCost = calculateGeminiCost(usage, 'gemini-4-hydrogen', 'flex');
      expect(hydroCost.totalCostUsd).toBeCloseTo(0.037055, 5);
    });
  });

  describe('5. Review Triage Compatibility', () => {
    it('summarizes Prime batch triage without regressions', async () => {
      const batchOrch = new BatchOrchestrationService();
      const offers = await batchOrch.getUnifiedBatchOffers('batch-2026-11-21T23-57-41-3492ce');
      expect(offers).toHaveLength(26);

      const triage = summarizeBatchReviewTriage({
        offers,
        manifest: null
      });

      expect(triage.total).toBe(26);
      expect(triage.readyCount).toBe(0); // none auto-promoted without catalog confirmation
      expect(triage.blockedCount).toBe(1); // p002_011 quarantined
      expect(triage.needsReviewCount).toBe(25);
      expect(triage.deferredCount).toBe(0);
    });
  });
});
