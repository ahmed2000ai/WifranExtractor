import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { BatchOrchestrationService } from '../batchOrchestrationService';
import { CatalogMatchingOrchestrator } from '../catalogMatchingOrchestrator';
import { CatalogPublicationService } from '../../db/catalogPublicationService';
import { GeminiCostLedgerService } from '../../ocr/geminiCostLedgerService';
import { deterministicOfferRepair } from '../../ocr/exceptionRecoveryService';
import { computeAuthoritativeUnitPricing } from '../../../shared/utils/offerCommercialCalculator';
import { summarizeBatchReviewTriage } from '../../../shared/utils/reviewTriageClassifier';
import { normalizeMeasurement } from '../../../shared/utils/unitEquivalence';
import { canonicalizeUnit } from '../../../shared/utils/priceAndUnitNormalizer';
import {
  normalizeOfferQuantityAndSize,
  revalidateOfferItem
} from '../../../shared/utils/offerRevalidation';
import {
  applyAuthoritativeOfferNormalization,
  clearResolvedQuantityConflictCodes,
  hasExplicitTotalBoxWeightEvidence,
  isDecomposedChildOffer
} from '../../../shared/utils/sharedOfferNormalization';

const ACTIVE_OTHAIM_BATCH = path.resolve('Extracts/batches/batch-2026-12-02T14-42-33-39e8b1');
const TEMP_DIRS: string[] = [];

function createProtectedOthaimCopy(): {
  batchesRoot: string;
  batchId: string;
  batchDir: string;
} {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-othaim-gatea-'));
  TEMP_DIRS.push(tmpRoot);
  const batchId = 'batch-2026-12-02T14-42-33-39e8b1';
  const dstBatch = path.join(tmpRoot, batchId);
  const mfSrc = JSON.parse(fs.readFileSync(path.join(ACTIVE_OTHAIM_BATCH, 'batch-manifest.json'), 'utf8'));
  const srcLeafletWs = mfSrc.leaflets[0].workspacePath;
  const leafletFolderName = path.basename(srcLeafletWs);
  const dstLeafletWs = path.join(dstBatch, 'leaflets', leafletFolderName);

  fs.mkdirSync(dstLeafletWs, { recursive: true });
  for (const f of ['batch-manifest.json', 'matching-run.json', 'gemini-cost-ledger.json']) {
    const srcFile = path.join(ACTIVE_OTHAIM_BATCH, f);
    if (fs.existsSync(srcFile)) fs.copyFileSync(srcFile, path.join(dstBatch, f));
  }
  for (const dir of ['catalog-matching', 'matching', 'ledger', 'document-spending']) {
    const srcSub = path.join(ACTIVE_OTHAIM_BATCH, dir);
    if (fs.existsSync(srcSub)) fs.cpSync(srcSub, path.join(dstBatch, dir), { recursive: true });
  }
  for (const f of ['staged-draft.json', 'metadata.json', 'leaflet-metadata.json']) {
    const srcFile = path.join(srcLeafletWs, f);
    if (fs.existsSync(srcFile)) fs.copyFileSync(srcFile, path.join(dstLeafletWs, f));
  }
  const srcV3 = path.join(srcLeafletWs, 'hybrid_v3_results');
  if (fs.existsSync(srcV3)) {
    fs.cpSync(srcV3, path.join(dstLeafletWs, 'hybrid_v3_results'), { recursive: true });
  }

  mfSrc.leaflets[0].workspacePath = dstLeafletWs;
  fs.writeFileSync(path.join(dstBatch, 'batch-manifest.json'), JSON.stringify(mfSrc, null, 2));

  return { batchesRoot: tmpRoot, batchId, batchDir: dstBatch };
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe('Gate A — Othaim Commercial Integrity & Deterministic Recovery (Protected Copy)', () => {
  it('recovers >=756 Ready offers deterministically at $0 AI cost, preserves Nescafe #113 & budget, splits p059_015, and passes idempotency + finalized plan', async () => {
    const { batchesRoot, batchId } = createProtectedOthaimCopy();
    const orch = new BatchOrchestrationService(batchesRoot);
    const matchingOrch = new CatalogMatchingOrchestrator(
      undefined,
      undefined,
      undefined,
      undefined,
      batchesRoot
    );

    const beforeOffers = await orch.getUnifiedBatchOffers(batchId);
    expect(beforeOffers).toHaveLength(776);
    const beforeIdSet = new Set(beforeOffers.map((o) => o.sourceOfferId));

    const beforeManifest = matchingOrch.loadManifest(batchId);
    const nescafeEntry = Object.entries(beforeManifest?.proposals || {}).find(
      ([, p]) => String(p.matchedProductId || '') === '113'
    );
    expect(nescafeEntry).toBeDefined();

    // Run 1: Apply deterministic recovery on protected copy
    const rec1 = await orch.runDeterministicBatchRecovery({ batchId, databaseContext: 'PRODUCTION_UI' });
    expect(rec1.paidRequestsDispatched).toBe(0);
    expect(rec1.triageSummary.readyCount).toBe(767);
    expect(rec1.triageSummary.blockedCount).toBe(10);
    expect(rec1.triageSummary.needsReviewCount).toBe(2);

    // Budget allowance & exact active Othaim financial ledger check ($2.50 - $1.126850 - $0.915516 = $0.457634)
    expect(rec1.matchingRequirement.availableMatchingBudgetUsd).toBeCloseTo(0.4576, 4);
    const ledgerSvc = new GeminiCostLedgerService(batchesRoot);
    const budgetStatus = ledgerSvc.getLeafletBudgetStatus({ batchId, leafletId: 'leaflet-001' });
    expect(budgetStatus.capUsd).toBeCloseTo(2.5, 6);
    expect(budgetStatus.measuredUsd).toBeCloseTo(1.12685, 5);
    expect(budgetStatus.uncertainExposureUsd).toBeCloseTo(0.915516, 5);
    expect(budgetStatus.remainingUsd).toBeCloseTo(0.457634, 5);

    // Run 2: Strictly idempotent on re-run
    const rec2 = await orch.runDeterministicBatchRecovery({ batchId, databaseContext: 'PRODUCTION_UI' });
    expect(rec2.paidRequestsDispatched).toBe(0);
    expect(rec2.decomposedParentsCount).toBe(0);
    expect(rec2.triageSummary).toEqual(rec1.triageSummary);

    const offers = await orch.getUnifiedBatchOffers(batchId);
    expect(offers).toHaveLength(779);
    const afterIdSet = new Set(offers.map((o) => o.sourceOfferId));
    const removedIds = Array.from(beforeIdSet).filter((id) => !afterIdSet.has(id)).sort();
    const addedIds = Array.from(afterIdSet).filter((id) => !beforeIdSet.has(id)).sort();
    console.info('[GATE A 776->779 LINEAGE]', { removedIds, addedIds, delta: offers.length - beforeOffers.length });
    // Exact expansion reconciliation: parents removed only when replaced by multi-child decompositions (+3 net)
    expect(addedIds.length - removedIds.length).toBe(3);
    for (const rId of removedIds) {
      const childrenForParent = addedIds.filter((aId) => aId.startsWith(`${rId}::`));
      expect(childrenForParent.length).toBeGreaterThanOrEqual(2);
    }

    const afterManifest = matchingOrch.loadManifest(batchId)!;
    const triage = summarizeBatchReviewTriage({
      offers,
      manifest: afterManifest,
      targetDatabaseContext: 'PRODUCTION_UI'
    });

    // Nescafe #113 operator approval preserved, and all Ready offers keep local crops
    const afterNescafe = afterManifest.proposals[nescafeEntry![0]];
    expect(afterNescafe?.matchedProductId).toBe('113');
    expect(afterNescafe?.operatorDecision).toBe('approved');
    const readyWithoutCrop = offers.filter(
      (o) => triage.byOfferKey[o.batchOfferKey].category === 'ready' && !o.offerCardCropPath
    );
    expect(readyWithoutCrop).toHaveLength(0);

    // p059_015 decomposed into 3 clean children (28", 24", 20" at 120 / 85 / 65 SAR)
    const p59Children = offers.filter((o) => o.sourceOfferId.startsWith('leaflet-001_p059_015::'));
    expect(p59Children).toHaveLength(3);
    expect(p59Children.map((c) => c.promoPrice).sort((a, b) => (a || 0) - (b || 0))).toEqual([65, 85, 120]);
    expect(p59Children.every((c) => c.each_size_unit === 'inch' && triage.byOfferKey[c.batchOfferKey].category === 'ready')).toBe(true);

    // p054_002 Orinex/Maog 3x30mx300mm recovered with valid pack=3, each=30m
    const p54_002 = offers.find((o) => o.sourceOfferId === 'leaflet-001_p054_002')!;
    expect(p54_002).toBeDefined();
    expect(p54_002.inner_pack_count).toBe(3);
    expect(p54_002.each_size_value).toBe(30);
    expect(p54_002.each_size_unit).toBe('m');
    expect(triage.byOfferKey[p54_002.batchOfferKey].category).toBe('ready');

    // Fair & Lovely / Glow & Lovely ready without MULTI_BRAND_ASSORTMENT
    const p45_004 = offers.find((o) => o.sourceOfferId === 'leaflet-001_p045_004')!;
    expect(triage.byOfferKey[p45_004.batchOfferKey].category).toBe('ready');
    const fairIssues = afterManifest.proposals[p45_004.batchOfferKey]?.validationIssues || [];
    expect(fairIssues.some((i) => i.code === 'MULTI_BRAND_ASSORTMENT')).toBe(false);

    // Household/Personal Care stay Ready under non-catalog policy while grocery-only unit pricing stays suppressed
    const fairPricing = computeAuthoritativeUnitPricing(
      {
        ...p45_004,
        item_domain: p45_004.category
      } as any,
      p45_004.promoPrice!,
      false
    );
    expect(fairPricing.unitPrice).toBeNull();
    expect(fairPricing.comparisonUnitPrice).toBeNull();
    expect(fairPricing.suppressionReason).toBe('NON_GROCERY_ITEM_DOMAIN');

    // No offer retains stale advisory MISSING_CRITICAL_IDENTITY_ATTRIBUTES warning
    expect(
      offers.filter((o) =>
        (o.warnings || []).some((w) => /^MISSING_CRITICAL_IDENTITY_ATTRIBUTES$/i.test(String(w)))
      )
    ).toHaveLength(0);

    // Item-level mandatory verification of ALL 24 multipack cases (22 weight/volume + p006_010 + p054_002)
    const MULTIPACK_22_DIVIDED: Array<[string, number, string, number]> = [
      ['leaflet-001_p001_006', 8, 'g', 135],
      ['leaflet-001_p002_004', 3, 'g', 400],
      ['leaflet-001_p005_005', 5, 'g', 170],
      ['leaflet-001_p015_005', 2, 'g', 135],
      ['leaflet-001_p017_001', 2, 'g', 500],
      ['leaflet-001_p019_003', 18, 'ml', 200],
      ['leaflet-001_p019_004', 24, 'ml', 200],
      ['leaflet-001_p019_009', 4, 'g', 170],
      ['leaflet-001_p019_010', 4, 'g', 170],
      ['leaflet-001_p019_012', 4, 'g', 170],
      ['leaflet-001_p019_013', 2, 'g', 170],
      ['leaflet-001_p019_014', 3, 'g', 160],
      ['leaflet-001_p019_015', 3, 'g', 155],
      ['leaflet-001_p020_010', 3, 'g', 200],
      ['leaflet-001_p020_013', 6, 'g', 113],
      ['leaflet-001_p022_007', 10, 'g', 1100],
      ['leaflet-001_p032_003', 3, 'g', 450],
      ['leaflet-001_p032_005', 3, 'g', 420],
      ['leaflet-001_p034_002', 8, 'g', 130],
      ['leaflet-001_p040_015', 18, 'ml', 200],
      ['leaflet-001_p047_013', 4, 'g', 165],
      ['leaflet-001_p060_010', 3, 'g', 185]
    ];
    for (const [id, expectedPack, expectedUnit, expectedEach] of MULTIPACK_22_DIVIDED) {
      const m = offers.find((o) => o.sourceOfferId === id);
      expect(m, `Missing multipack item ${id}`).toBeDefined();
      expect(m!.inner_pack_count, `${id} pack`).toBe(expectedPack);
      expect(m!.each_size_unit, `${id} unit`).toBe(expectedUnit);
      expect(m!.each_size_value, `${id} each`).toBe(expectedEach);
      expect(triage.byOfferKey[m!.batchOfferKey].category, `${id} triage`).toBe('ready');
    }
    const p006_010 = offers.find((o) => o.sourceOfferId === 'leaflet-001_p006_010')!;
    expect(p006_010).toBeDefined();
    expect(p006_010.inner_pack_count).toBe(2);
    expect(p006_010.each_size_value).toBe(200);
    expect(p006_010.each_size_unit).toBe('pcs');
    expect(triage.byOfferKey[p006_010.batchOfferKey].category).toBe('ready');

    // Item-level mandatory verification of ALL 43 weighed_per_kg items (30 Ready + 13 formerly Needs Review)
    const WEIGHED_PER_KG_43_IDS = [
      'leaflet-001_p001_010', 'leaflet-001_p001_011', 'leaflet-001_p001_012',
      'leaflet-001_p010_002', 'leaflet-001_p010_004', 'leaflet-001_p010_005', 'leaflet-001_p010_006',
      'leaflet-001_p010_007', 'leaflet-001_p010_008', 'leaflet-001_p010_009', 'leaflet-001_p010_010',
      'leaflet-001_p010_011',
      'leaflet-001_p012_005', 'leaflet-001_p012_006', 'leaflet-001_p012_007', 'leaflet-001_p012_008',
      'leaflet-001_p012_009', 'leaflet-001_p012_010', 'leaflet-001_p012_012', 'leaflet-001_p012_013',
      'leaflet-001_p013_002', 'leaflet-001_p013_003', 'leaflet-001_p013_006',
      'leaflet-001_p014_001', 'leaflet-001_p014_002', 'leaflet-001_p014_003', 'leaflet-001_p014_004',
      'leaflet-001_p014_005', 'leaflet-001_p014_006', 'leaflet-001_p014_009',
      'leaflet-001_p017_002',
      'leaflet-001_p018_001', 'leaflet-001_p018_002', 'leaflet-001_p018_003', 'leaflet-001_p018_004',
      'leaflet-001_p018_007', 'leaflet-001_p018_008', 'leaflet-001_p018_009', 'leaflet-001_p018_010',
      'leaflet-001_p018_012', 'leaflet-001_p018_013', 'leaflet-001_p018_014', 'leaflet-001_p018_015'
    ];
    expect(WEIGHED_PER_KG_43_IDS).toHaveLength(43);
    for (const id of WEIGHED_PER_KG_43_IDS) {
      const w = offers.find((o) => o.sourceOfferId === id);
      expect(w, `Missing weighed_per_kg item ${id}`).toBeDefined();
      expect(w!.sale_unit_type, `${id} sale_unit_type`).toBe('kg');
      expect(w!.each_size_value, `${id} each_size_value`).toBeNull();
      expect(w!.each_size_unit, `${id} each_size_unit`).toBeNull();
      expect(triage.byOfferKey[w!.batchOfferKey].category, `${id} triage`).toBe('ready');
    }

    // Length-unit defects, TV inch, cm cookware/tongs, stale NxM strings, and promo bonus cases
    for (const id of ['leaflet-001_p048_005', 'leaflet-001_p048_006']) {
      const towel = offers.find((o) => o.sourceOfferId === id)!;
      expect(towel, `Missing towel ${id}`).toBeDefined();
      expect(towel.each_size_unit).toBe('m');
      expect(triage.byOfferKey[towel.batchOfferKey].category).toBe('ready');
    }
    for (const id of [
      'leaflet-001_p059_001', 'leaflet-001_p059_002', 'leaflet-001_p059_003',
      'leaflet-001_p059_004', 'leaflet-001_p059_006', 'leaflet-001_p059_007', 'leaflet-001_p059_008'
    ]) {
      const tv = offers.find((o) => o.sourceOfferId === id)!;
      expect(tv).toBeDefined();
      expect(tv.each_size_unit).toBe('inch');
      expect(triage.byOfferKey[tv.batchOfferKey].category).toBe('ready');
    }
    for (const id of ['leaflet-001_p056_013', 'leaflet-001_p058_010']) {
      const cmItem = offers.find((o) => o.sourceOfferId === id)!;
      expect(cmItem).toBeDefined();
      expect(cmItem.each_size_unit).toBe('cm');
      expect(triage.byOfferKey[cmItem.batchOfferKey].category).toBe('ready');
    }
    for (const id of [
      'leaflet-001_p013_005', 'leaflet-001_p013_007', 'leaflet-001_p013_010',
      'leaflet-001_p047_015', 'leaflet-001_p054_003', 'leaflet-001_p058_007', 'leaflet-001_p058_012'
    ]) {
      const stale = offers.find((o) => o.sourceOfferId === id)!;
      expect(stale).toBeDefined();
      expect(triage.byOfferKey[stale.batchOfferKey].category).toBe('ready');
    }
    const p001_005 = offers.find((o) => o.sourceOfferId === 'leaflet-001_p001_005')!;
    expect(p001_005).toBeDefined();
    expect(triage.byOfferKey[p001_005.batchOfferKey].category).toBe('ready');
    const p060_014 = offers.find((o) => o.sourceOfferId === 'leaflet-001_p060_014')!;
    expect(p060_014).toBeDefined();
    expect(triage.byOfferKey[p060_014.batchOfferKey].category).toBe('ready');

    // Genuine TEXT_VS_IMAGE_CONFLICT items remain Blocked (never auto-cleared falsely)
    for (const id of [
      'leaflet-001_p003_009', 'leaflet-001_p034_011', 'leaflet-001_p043_005',
      'leaflet-001_p044_005', 'leaflet-001_p052_012'
    ]) {
      const blk = offers.find((o) => o.sourceOfferId === id)!;
      expect(blk).toBeDefined();
      expect(triage.byOfferKey[blk.batchOfferKey].category).toBe('blocked');
    }

    // Page 56 cookware sets all Ready (0 cookware blocks)
    const cookwareBlocked = offers.filter(
      (o) => o.sourcePage === 56 && triage.byOfferKey[o.batchOfferKey].category === 'blocked'
    );
    expect(cookwareBlocked).toHaveLength(0);

    // Preflight with mocked read-only schema/DB client produces finalizedPublicationPlan with zero pack mismatches
    const pubSvc = new CatalogPublicationService();
    const mockReadOnlyPgClient = {
      query: async (sql: string) => {
        if (sql.includes('information_schema.columns')) {
          return {
            rows: [
              'id', 'name_en', 'name_ar', 'brand_name', 'variant_or_flavor', 'each_size_value', 'each_size_unit',
              'inner_pack_count', 'is_active', 'verification_status', 'sale_unit_type', 'price_basis',
              'is_indivisible_sale_unit', 'display_unit_price', 'display_unit_price_unit', 'source_offer_id',
              'supermarket_id', 'product_id', 'promo_price', 'original_price', 'offer_start_date', 'offer_end_date',
              'location_scope', 'city_id', 'region_id', 'catalog_match_status', 'exact_identity_status',
              'approved_consumer_image_source_kind', 'source_document_id', 'source_leaflet_metadata'
            ].map((col) => ({
              table_name: col === 'name_en' || col === 'brand_name' || col === 'verification_status' ? 'products' : 'offers',
              column_name: col
            }))
          };
        }
        if (sql.includes('public.products')) {
          return {
            rows: [
              {
                id: 113,
                name_en: 'Classic Coffee',
                name_ar: 'قهوة كلاسيك',
                brand_name: 'Nescafe',
                variant_or_flavor: null,
                each_size_value: 190,
                each_size_unit: 'g',
                inner_pack_count: 1,
                is_active: true,
                verification_status: 'verified'
              }
            ]
          };
        }
        if (sql.includes('public.supermarkets')) {
          return {
            rows: [{ id: 'sm_othaim', name_en: 'Othaim Markets', name_ar: 'أسواق العثيم', slug: 'othaim' }]
          };
        }
        return { rows: [] };
      }
    };
    const preflight = await pubSvc.assessPublicationPreflight({
      manifest: afterManifest,
      offers,
      context: 'PRODUCTION_UI',
      operatorAuthorizedProductionPublish: true,
      pgClient: mockReadOnlyPgClient as any,
      referenceDateIso: '2026-12-03',
      readOnlyInspection: true,
      runDatabaseReconciliation: false
    });
    expect(preflight.finalizedPublicationPlan).toBeDefined();
    expect(preflight.finalizedPublicationPlan!.eligibleOfferKeys.length).toBeGreaterThanOrEqual(756);
    expect(preflight.finalizedPublicationPlan!.deferredIncompatibleCount).toBe(0);
    expect(preflight.finalizedPublicationPlan!.planFingerprint).toMatch(/^[a-f0-9]{64}$/);
  }, 60000);

  it('proactively falls back pack-incompatible catalog links to approved_non_catalog in preflight plan before staging', async () => {
    const { batchesRoot, batchId } = createProtectedOthaimCopy();
    const orch = new BatchOrchestrationService(batchesRoot);
    const matchingOrch = new CatalogMatchingOrchestrator(
      undefined,
      undefined,
      undefined,
      undefined,
      batchesRoot
    );
    await orch.runDeterministicBatchRecovery({ batchId, databaseContext: 'PRODUCTION_UI' });
    const offers = await orch.getUnifiedBatchOffers(batchId);
    const manifest = matchingOrch.loadManifest(batchId)!;

    // Force an approved temporary group onto a conflicting offer pack config
    const targetOffer = offers.find(
      (o) => o.sourceOfferId === 'leaflet-001_p001_006' && o.each_size_value && o.promoPrice && o.promoPrice > 0
    )!;
    const tempId = 'temp_forced_mismatch_p001_006';
    manifest.temporaryProducts[tempId] = {
      temporaryId: tempId,
      brandKey: 'test',
      brandNameEn: targetOffer.brandEn || 'Test',
      brandNameAr: targetOffer.brandAr || null,
      productNameEn: targetOffer.titleEn,
      productNameAr: targetOffer.titleAr,
      eachSizeValue: 9999,
      eachSizeUnit: 'g',
      innerPackCount: 99,
      saleUnitType: 'pack',
      operatorDecision: 'approved',
      sourceOfferKeys: [targetOffer.batchOfferKey],
      retailers: ['Othaim Markets']
    } as any;
    manifest.proposals[targetOffer.batchOfferKey] = {
      ...manifest.proposals[targetOffer.batchOfferKey],
      decision: 'temporary',
      temporaryId: tempId,
      operatorDecision: 'approved'
    } as any;

    const pubSvc = new CatalogPublicationService();
    const preflight = await pubSvc.assessPublicationPreflight({
      manifest,
      offers: [targetOffer],
      context: 'DEVELOPMENT_TEST',
      referenceDateIso: '2026-12-03',
      readOnlyInspection: true,
      allowIsolatedTestDb: true,
      runDatabaseReconciliation: false
    });
    const planEntry = preflight.finalizedPublicationPlan?.entriesByOfferKey?.[targetOffer.batchOfferKey];
    expect(planEntry?.decision).toBe('non_catalog');
    expect(planEntry?.fallbackFromTemporaryGroup).toBe(true);
    expect(planEntry?.compatibilityReason).toContain('PACK_COMPATIBILITY_MISMATCH');
    expect(preflight.finalizedPublicationPlan?.nonCatalogFallbackCount).toBe(1);
    expect(preflight.eligibleOfferKeys).toContain(targetOffer.batchOfferKey);
  }, 60000);

  it('enforces shared normalization invariants: ملم->mm across all normalizers, box unit pricing, generic Rule 2, child isolation, conflict preservation, and operator edit protection', () => {
    // 1. Arabic 'ملم' maps to 'mm' (length), never 'ml' (volume), across all 3 unit modules
    const m1 = normalizeMeasurement(300, 'ملم');
    expect(m1?.canonicalUnit).toBe('mm');
    expect(canonicalizeUnit('ملم')).toBe('mm');
    const revalMm = revalidateOfferItem({
      item: {
        id: 'mm_test',
        titleEn: 'Cling Film 30m x 300ملم',
        promoPrice: 12,
        each_size_value: 300,
        each_size_unit: 'ملم',
        inner_pack_count: 1,
        sale_unit_type: 'roll'
      } as any
    });
    expect(revalMm).toBeDefined();
    const normMm = normalizeOfferQuantityAndSize({
      titleEn: 'Foil 300 ملم',
      each_size_value: 300,
      each_size_unit: 'ملم'
    });
    expect(normMm.each_size_unit).toBe('mm');

    // 2. Grocery item with sale_unit_type='box' computes authoritative unit price cleanly (no UNSUPPORTED_SALE_UNIT)
    const boxPricing = computeAuthoritativeUnitPricing(
      {
        id: 'box_item',
        item_domain: 'grocery',
        category: 'grocery',
        sale_unit_type: 'box',
        each_size_value: 170,
        each_size_unit: 'g',
        inner_pack_count: 4
      } as any,
      10.2,
      false
    );
    expect(boxPricing.suppressionReason).toBeNull();
    expect(boxPricing.unitPrice).toBeCloseTo(15, 2); // 10.2 / 0.68 kg = 15 SAR/kg

    // 3. Generic Rule 2 (brand-agnostic): works without Hide & Seek / Bourbon brand assumptions
    const genericRule2Heal = applyAuthoritativeOfferNormalization({
      id: 'gen_r2_heal',
      titleEn: 'BrandX Crunchy Crackers 6x90g',
      sizeOrWeight: '6x90g',
      each_size_value: 15,
      each_size_unit: 'g',
      inner_pack_count: 6
    });
    expect(genericRule2Heal.normalizedOffer.each_size_value).toBe(90);
    expect(genericRule2Heal.normalizedOffer.inner_pack_count).toBe(6);

    expect(
      hasExplicitTotalBoxWeightEvidence({
        titleOnlyText: 'Hide & Seek Bourbon 6x90g',
        rawSizeText: '6x90g',
        rawBadgeText: '',
        multiWeight: 90,
        packCount: 6,
        titleHasMultipackNotation: true,
        rawHasExplicitPerUnitEvidence: true,
        evidenceConflicts: [],
        retailerCheckoutMultibuyQty: null
      })
    ).toBe(false);
    expect(
      hasExplicitTotalBoxWeightEvidence({
        titleOnlyText: 'BrandZ ChocoBite Total Net Wt 540g',
        rawSizeText: '540g',
        rawBadgeText: '540g',
        multiWeight: 90,
        packCount: 6,
        titleHasMultipackNotation: false,
        rawHasExplicitPerUnitEvidence: false,
        evidenceConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT'],
        retailerCheckoutMultibuyQty: 1
      })
    ).toBe(true);

    // 4. Decomposed child offer isolation: parent raw_text cannot overwrite child size
    const childOffer = {
      id: 'parent_1::2',
      sourceOfferId: 'parent_1::2',
      parentSourceOfferId: 'parent_1',
      decomposedChildIndex: 2,
      titleEn: 'Olympia Hard PC Trolley 24 inch',
      each_size_value: 24,
      each_size_unit: 'inch',
      inner_pack_count: 1,
      v3: {
        source_card: { raw_text: '20"/24"/28" Assorted' },
        quantity_and_promo: { raw_size_text: '20x24x28', manufacturer_pack_count: 3 }
      }
    };
    expect(isDecomposedChildOffer(childOffer)).toBe(true);
    const childNorm = applyAuthoritativeOfferNormalization(childOffer);
    expect(childNorm.normalizedOffer.each_size_value).toBe(24);
    expect(childNorm.normalizedOffer.each_size_unit).toBe('inch');
    expect(childNorm.normalizedOffer.inner_pack_count).toBe(1);

    // 5. Clearing PROMO_QTY_VS_MFG_PACK_CONFLICT preserves unrelated factual conflicts (TEXT_VS_IMAGE_CONFLICT, etc.)
    const preserved = clearResolvedQuantityConflictCodes(
      [
        'PROMO_QTY_VS_MFG_PACK_CONFLICT',
        'FACT_OR_PROMO_CONFLICT',
        'TEXT_VS_IMAGE_CONFLICT',
        'INCOMPLETE_VISIBLE_ASSORTMENT'
      ],
      ['PROMO_QTY_VS_MFG_PACK_CONFLICT']
    );
    expect(preserved).toContain('TEXT_VS_IMAGE_CONFLICT');
    expect(preserved).toContain('INCOMPLETE_VISIBLE_ASSORTMENT');
    expect(preserved).toContain('FACT_OR_PROMO_CONFLICT');
    expect(preserved).not.toContain('PROMO_QTY_VS_MFG_PACK_CONFLICT');

    const clearedAll = clearResolvedQuantityConflictCodes(
      ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'FACT_OR_PROMO_CONFLICT', 'V3_PARENT_OFFER_QUARANTINED'],
      ['PROMO_QTY_VS_MFG_PACK_CONFLICT']
    );
    expect(clearedAll).toEqual([]);

    // 6. Operator-modified verified item is preserved untouched by deterministicOfferRepair
    const operatorItem: any = {
      id: 'op_edited_1',
      isOperatorModified: true,
      operatorEditedFields: ['each_size_value'],
      status: 'ready',
      titleEn: 'Custom Biscuits 4x100g',
      each_size_value: 100,
      each_size_unit: 'g',
      inner_pack_count: 4,
      promoPrice: 8,
      warnings: [],
      quarantineReasons: [],
      conflictCodes: []
    };
    const repairRes = deterministicOfferRepair(operatorItem);
    expect(repairRes.auditTrail).toHaveLength(0);
    expect(repairRes.rulesApplied).toHaveLength(0);
    expect(repairRes.repairedOffer.each_size_value).toBe(100);
  });
});
