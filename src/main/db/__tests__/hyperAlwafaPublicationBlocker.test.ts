import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CatalogPublicationService } from '../catalogPublicationService';
import { evaluateIdentitySufficiency } from '../productIdentityPolicy';
import { BatchOrchestrationService } from '../../batch/batchOrchestrationService';
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction';
import type { MatchingRunManifest } from '../../../shared/types/catalogMatching';

const HYPER_ALWAFA_BATCH_ID = 'batch-2026-11-28T21-01-23-c01887';
const REPO_ALWAFA_DIR = path.join(process.cwd(), 'Extracts', 'batches', HYPER_ALWAFA_BATCH_ID);

describe('WIFRAN — MVP Non-Grocery Identity Sufficiency & Hyper Alwafa Publication Blocker', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-hyper-alwafa-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup locks
    }
  });

  it('1. Domain-aware evaluateIdentitySufficiency does not require grocery weight/volume for non-grocery items', () => {
    const watch = evaluateIdentitySufficiency(
      {
        brandKey: 'bwin_sport',
        brandNameEn: 'Bwin Sport',
        brandNameAr: 'Bwin Sport',
        brandStatus: 'known',
        productNameEn: 'Gents Strap Watch',
        productNameAr: 'ساعة للرجال بسوار',
        eachSizeValue: 1,
        eachSizeUnit: 'pcs',
        innerPackCount: 1,
        saleUnitType: 'piece',
        category: 'other_non_grocery'
      },
      null
    );
    expect(watch.isSufficient).toBe(true);
    expect(watch.codes).toEqual([]);

    const watercolor = evaluateIdentitySufficiency(
      {
        brandKey: 'avoaky',
        brandNameEn: 'AVOAKY',
        brandNameAr: 'أفوكي',
        brandStatus: 'known',
        productNameEn: 'Avoaky Water Color 24Pc',
        productNameAr: 'أفوكي ألوان مائية ٢٤ لون',
        eachSizeValue: 24,
        eachSizeUnit: 'pcs',
        innerPackCount: 1,
        saleUnitType: 'piece'
      },
      null
    );
    expect(watercolor.isSufficient).toBe(true);
    expect(watercolor.codes).toEqual([]);

    const clothesDryer = evaluateIdentitySufficiency(
      {
        brandKey: 'super_dine',
        brandNameEn: 'SUPER DINE',
        brandNameAr: 'سوبر داين',
        brandStatus: 'known',
        productNameEn: 'Super Dine Cloth Dryer',
        productNameAr: 'سوبر داين مبشر ملابس',
        eachSizeValue: 1,
        eachSizeUnit: 'pcs',
        innerPackCount: 1,
        saleUnitType: 'piece'
      },
      null
    );
    expect(clothesDryer.isSufficient).toBe(true);
    expect(clothesDryer.codes).toEqual([]);
  });

  it('2. Protected copy of Hyper Alwafa batch passes PRODUCTION_UI preflight cleanly with 91 Ready and 5 Deferred offers', async () => {
    if (!fs.existsSync(REPO_ALWAFA_DIR)) return;

    const batchesDir = path.join(tmpRoot, 'batches');
    const copyBatchDir = path.join(batchesDir, HYPER_ALWAFA_BATCH_ID);
    const wsName = 'leaflet-001_hyper-al-wafa-3041807092-jeddah';
    const copyWsDir = path.join(copyBatchDir, 'workspaces', wsName);
    fs.mkdirSync(path.join(copyBatchDir, 'catalog-matching'), { recursive: true });
    fs.mkdirSync(copyWsDir, { recursive: true });

    const srcManifest = JSON.parse(fs.readFileSync(path.join(REPO_ALWAFA_DIR, 'batch-manifest.json'), 'utf8'));
    srcManifest.workspaceDir = copyBatchDir;
    srcManifest.leaflets[0].workspacePath = copyWsDir;
    fs.writeFileSync(path.join(copyBatchDir, 'batch-manifest.json'), JSON.stringify(srcManifest, null, 2));

    fs.copyFileSync(
      path.join(REPO_ALWAFA_DIR, 'catalog-matching', 'matching-proposals.json'),
      path.join(copyBatchDir, 'catalog-matching', 'matching-proposals.json')
    );
    fs.copyFileSync(
      path.join(REPO_ALWAFA_DIR, 'workspaces', wsName, 'staged-draft.json'),
      path.join(copyWsDir, 'staged-draft.json')
    );

    const batchSvc = new BatchOrchestrationService(batchesDir);
    const matchingManifest = JSON.parse(
      fs.readFileSync(path.join(copyBatchDir, 'catalog-matching', 'matching-proposals.json'), 'utf8')
    ) as MatchingRunManifest;
    const offers = await batchSvc.getUnifiedBatchOffers(HYPER_ALWAFA_BATCH_ID);
    expect(offers).toHaveLength(96);

    const leafletMetadataById = Object.fromEntries(
      srcManifest.leaflets.map((l: any) => [
        l.leafletId,
        {
          leafletId: l.leafletId,
          sourceDocumentId: l.documentId,
          pdfSha256: l.fileFingerprint,
          fileName: l.fileName,
          supermarketId: l.metadata?.supermarketId ?? null,
          leafletTitle: l.metadata?.leafletTitle ?? null,
          offerStartDate: l.metadata?.offerStartDate ?? null,
          offerEndDate: l.metadata?.offerEndDate ?? null,
          locationScope: l.metadata?.locationScope ?? null,
          cityId: l.metadata?.cityId ?? null,
          regionId: l.metadata?.regionId ?? null,
          metadataVerified: true
        }
      ])
    );

    const pubSvc = new CatalogPublicationService();
    const preflight = await pubSvc.assessPublicationPreflight({
      manifest: matchingManifest,
      offers,
      context: 'PRODUCTION_UI',
      readOnlyInspection: true,
      runDatabaseReconciliation: false,
      referenceDateIso: '2026-11-29',
      leafletMetadataById
    });

    expect(preflight.ready).toBe(true);
    expect(preflight.blockingReasons).toEqual([]);
    expect(preflight.eligibleOfferKeys).toHaveLength(91);
    expect(preflight.deferredOfferKeys).toHaveLength(5);

    const eligibleSet = new Set(preflight.eligibleOfferKeys);
    for (const tempId of ['t_batch2026112_016', 't_batch2026112_036', 't_batch2026112_040']) {
      const grp = matchingManifest.temporaryProducts[tempId];
      expect(grp).toBeDefined();
      for (const k of grp.sourceOfferKeys) {
        expect(eligibleSet.has(k)).toBe(true);
      }
    }
  });

  it('3. Insufficient temporary catalog identity falls back to non-catalog publication automatically without blocking valid batch', async () => {
    const validOffer: UnifiedBatchOffer = {
      batchOfferKey: 'b-mixed:leaflet-001:1:offer_1',
      sourceOfferId: 'offer_1',
      leafletId: 'leaflet-001',
      sourcePage: 1,
      supermarketName: 'Hyper Alwafa',
      supermarketId: 'c2cc16c2-0008-4444-b000-c00000000008',
      brand: 'Almarai',
      titleEn: 'Almarai Fresh Milk 1L',
      titleAr: 'حليب المراعي ١ لتر',
      category: 'dairy',
      promoPrice: 6.5,
      originalPrice: 8.0,
      sale_unit_type: 'bottle',
      each_size_value: 1,
      each_size_unit: 'l',
      inner_pack_count: 1,
      offerStartDate: '2026-11-25',
      offerEndDate: '2026-12-01',
      locationScope: 'national',
      quarantineReasons: []
    } as unknown as UnifiedBatchOffer;
    const insufficientGroceryOffer: UnifiedBatchOffer = {
      batchOfferKey: 'b-mixed:leaflet-001:1:offer_2',
      sourceOfferId: 'offer_2',
      leafletId: 'leaflet-001',
      sourcePage: 1,
      supermarketName: 'Hyper Alwafa',
      supermarketId: 'c2cc16c2-0008-4444-b000-c00000000008',
      brand: 'Suntop',
      titleEn: 'Suntop Juice Drink',
      titleAr: 'عصير سن توب',
      category: 'beverages',
      promoPrice: 4.5,
      originalPrice: 6.0,
      sale_unit_type: 'piece',
      each_size_value: null,
      each_size_unit: null,
      inner_pack_count: null,
      offerStartDate: '2026-11-25',
      offerEndDate: '2026-12-01',
      locationScope: 'national',
      quarantineReasons: []
    } as unknown as UnifiedBatchOffer;

    const matchingManifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      batchId: 'b-mixed',
      runId: 'r-mixed',
      matchingDatabaseContext: 'DEVELOPMENT_TEST',
      createdAt: '2026-11-28T00:00:00Z',
      updatedAt: '2026-11-28T00:00:00Z',
      status: 'completed',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      totals: {
        totalExtractedOffers: 2,
        uniqueIdentitiesCount: 2,
        cacheMatchesCount: 0,
        deterministicMatchesCount: 0,
        geminiEvaluatedCount: 0,
        proposedExistingCount: 0,
        proposedTemporaryCount: 2,
        unresolvedCount: 0,
        validationWarningsCount: 0,
        actualCostUsd: 0,
        estimatedCostUsd: 0,
        geminiRequestsCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0
      },
      proposals: {
        [validOffer.batchOfferKey]: {
          batchOfferKey: validOffer.batchOfferKey,
          sourceOfferId: validOffer.sourceOfferId,
          decision: 'temporary',
          temporaryId: 't_valid',
          confidence: 'high',
          matchMethod: 'deterministic',
          operatorDecision: 'proposed'
        } as any,
        [insufficientGroceryOffer.batchOfferKey]: {
          batchOfferKey: insufficientGroceryOffer.batchOfferKey,
          sourceOfferId: insufficientGroceryOffer.sourceOfferId,
          decision: 'temporary',
          temporaryId: 't_insufficient',
          confidence: 'high',
          matchMethod: 'deterministic',
          operatorDecision: 'proposed'
        } as any
      },
      temporaryProducts: {
        t_valid: {
          temporaryId: 't_valid',
          brandKey: 'almarai',
          brandNameEn: 'Almarai',
          brandNameAr: 'المراعي',
          productNameEn: 'Almarai Fresh Milk 1L',
          productNameAr: 'حليب المراعي ١ لتر',
          eachSizeValue: 1,
          eachSizeUnit: 'l',
          innerPackCount: 1,
          saleUnitType: 'bottle',
          operatorDecision: 'proposed',
          sourceOfferKeys: [validOffer.batchOfferKey],
          retailers: ['Hyper Alwafa']
        } as any,
        t_insufficient: {
          temporaryId: 't_insufficient',
          brandKey: 'suntop',
          brandNameEn: 'Suntop',
          brandNameAr: 'سن توب',
          productNameEn: 'Suntop Juice Drink',
          productNameAr: 'عصير سن توب',
          eachSizeValue: null,
          eachSizeUnit: null,
          innerPackCount: null,
          saleUnitType: 'piece',
          operatorDecision: 'proposed',
          sourceOfferKeys: [insufficientGroceryOffer.batchOfferKey],
          retailers: ['Hyper Alwafa']
        } as any
      },
      brandSummaries: {}
    };

    const pubSvc = new CatalogPublicationService();
    const preflight = await pubSvc.assessPublicationPreflight({
      manifest: matchingManifest,
      offers: [validOffer, insufficientGroceryOffer],
      context: 'DEVELOPMENT_TEST',
      readOnlyInspection: true,
      runDatabaseReconciliation: false,
      referenceDateIso: '2026-11-29'
    });

    expect(preflight.ready).toBe(true);
    expect(preflight.blockingReasons).toEqual([]);
    expect(preflight.eligibleOfferKeys).toEqual([validOffer.batchOfferKey, insufficientGroceryOffer.batchOfferKey]);
    expect(preflight.newProductsToCreateCount).toBe(1);
    expect(preflight.approvedNonCatalogCount).toBe(1);
    expect(preflight.nonCatalogAssessmentByOffer?.[insufficientGroceryOffer.batchOfferKey]?.outcome).toBe(
      'approved_non_catalog'
    );
    expect(preflight.nonCatalogAssessmentByOffer?.[insufficientGroceryOffer.batchOfferKey]?.correctionReasons).toContain(
      'AUTO_NON_CATALOG_INSUFFICIENT_IDENTITY'
    );
  });
});
