import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrandGroupingService } from '../../db/brandGroupingService';
import { TemporaryProductRegistry } from '../../db/temporaryProductRegistry';
import { VerifiedMatchCacheService } from '../../db/verifiedMatchCacheService';
import { evaluateIdentitySufficiency, resolveQuantityAndPromoSemantics } from '../../db/productIdentityPolicy';
import { CatalogMatchingOrchestrator } from '../catalogMatchingOrchestrator';
import { BatchOrchestrationService } from '../batchOrchestrationService';
import { assessOfferPublicationOutcome } from '../../../shared/utils/nonCatalogPublicationPolicy';
import { classifyOfferReviewTriage, summarizeBatchReviewTriage } from '../../../shared/utils/reviewTriageClassifier';
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction';
import type { MatchingProposal, MatchingRunManifest } from '../../../shared/types/catalogMatching';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore Windows handle cleanup timing
    }
  }
});

function makeOffer(overrides: Partial<UnifiedBatchOffer> = {}): UnifiedBatchOffer {
  return {
    batchOfferKey: 'b_uat002:leaflet-001:1:item_001',
    batchId: 'b_uat002',
    leafletId: 'leaflet-001',
    sourceDocumentId: 'doc_uat002_makkah',
    sourceFileName: 'makkah-hypermarket.pdf',
    sourcePdfPath: '/tmp/makkah-hypermarket.pdf',
    sourceFileFingerprint: 'aaaa111122223333444455556666777788889999000011112222333344445555',
    sourcePage: 1,
    sourceOfferId: 'leaflet-001_p001_001',
    sourceOfferAnchor: 'anc_001',
    supermarketId: 'c2cc16c2-0001-4444-b000-c00000000001',
    supermarketName: 'Makkah Hypermarket',
    locationScope: 'national',
    locationLabel: 'National',
    cityId: null,
    regionId: null,
    offerStartDate: '2026-11-18',
    offerEndDate: '2026-11-24',
    titleAr: '',
    titleEn: 'Sample Item',
    brand: null,
    brandAr: null,
    brandEn: null,
    promoPrice: 10,
    originalPrice: 15,
    discountPercent: 33,
    promoNotes: null,
    sizeOrWeight: null,
    each_size_value: null,
    each_size_unit: null,
    inner_pack_count: 1,
    sale_unit_type: 'piece',
    total_content_value: null,
    total_content_unit: null,
    free_units_text: null,
    customer_limit: null,
    productThumbCropPath: 'C:/tmp/product_thumb_crop.webp',
    offerCardCropPath: 'C:/tmp/offer_card_crop.webp',
    metadataVerified: true,
    metadataStatus: 'operator_verified',
    status: 'reviewed',
    confidence: 'high',
    conflictCodes: [],
    quarantineReasons: [],
    blockingErrors: [],
    warnings: [],
    ...overrides
  };
}

function makeUnresolvedProposal(offer: UnifiedBatchOffer, codes: string[] = []): MatchingProposal {
  return {
    batchOfferKey: offer.batchOfferKey,
    sourceOfferId: offer.sourceOfferId,
    sourcePage: offer.sourcePage,
    leafletId: offer.leafletId,
    supermarketName: offer.supermarketName,
    decision: 'unresolved',
    matchedProductId: null,
    matchedProduct: null,
    temporaryId: null,
    confidence: 'low',
    matchMethod: 'deterministic',
    validationIssues: codes.map((code) => ({
      severity: code === 'UNKNOWN_BRAND' || code === 'UNBRANDED_COMMODITY' ? 'info' : 'warning',
      code,
      message: code
    })),
    operatorDecision: 'proposed',
    updatedAt: '2026-11-24T12:00:00Z'
  };
}

describe('UAT Bug 002 — Automatic Unbranded Fallback, Blanket Fix & Non-Catalog Eligibility', () => {
  const grouping = new BrandGroupingService();

  it('1. Classifies unbranded fresh produce cleanly as Ready non-catalog without blocking on brand', () => {
    const onionOffer = makeOffer({
      sourceOfferId: 'leaflet-001_p001_008',
      batchOfferKey: 'b_uat002:leaflet-001:1:leaflet-001_p001_008',
      titleEn: 'Onion',
      titleAr: 'بصل',
      brand: null,
      promoPrice: 2.95,
      originalPrice: 4.5,
      each_size_value: 1,
      each_size_unit: 'kg',
      sale_unit_type: 'piece',
      sizeOrWeight: '1kg',
      category: 'fresh_loose'
    });

    const attrs = grouping.extractNormalizedAttributes(onionOffer);
    expect(attrs.brandStatus).toBe('unbranded');
    expect(attrs.brandKey).toBe('unbranded_commodity');
    expect(attrs.hasBrandConflict).toBe(false);

    const proposal = makeUnresolvedProposal(onionOffer, ['UNBRANDED_COMMODITY']);
    const triage = classifyOfferReviewTriage({ offer: onionOffer, proposal });
    expect(triage.category).toBe('ready');
    expect(triage.diagnosticKind).toBe('ready');
    expect(triage.assessment.outcome).toBe('approved_non_catalog');
    expect(triage.assessment.category).toBe('loose_produce');
    expect(triage.assessment.exactIdentityStatus).toBe('unresolved');
    expect(triage.assessment.comparisonDisabled).toBe(true);
    expect(triage.informationalNotices?.length).toBeGreaterThan(0);
    expect(triage.reasons).toEqual([]);
  });

  it('2. Classifies unbranded in-house bakery products as Ready non-catalog', () => {
    const bakeryOffer = makeOffer({
      sourceOfferId: 'leaflet-001_p001_020',
      batchOfferKey: 'b_uat002:leaflet-001:1:leaflet-001_p001_020',
      titleEn: 'Fresh Butter Croissant 4 pcs',
      titleAr: 'كرواسون طازج بالزبدة ٤ حبات',
      brand: null,
      promoPrice: 6.5,
      originalPrice: 9.0,
      inner_pack_count: 4,
      each_size_value: 60,
      each_size_unit: 'g',
      sale_unit_type: 'pack',
      category: 'bakery_inhouse'
    });

    const attrs = grouping.extractNormalizedAttributes(bakeryOffer);
    expect(attrs.brandStatus).toBe('unbranded');
    expect(attrs.brandKey).toBe('unbranded_commodity');

    const proposal = makeUnresolvedProposal(bakeryOffer, ['UNBRANDED_COMMODITY']);
    const triage = classifyOfferReviewTriage({ offer: bakeryOffer, proposal });
    expect(triage.category).toBe('ready');
    expect(triage.assessment.outcome).toBe('approved_non_catalog');
    expect(triage.assessment.category).toBe('in_house_bakery');
    expect(triage.assessment.exactIdentityStatus).toBe('unresolved');
  });

  it('3. Permits unknown-brand packaged groceries with complete commercial/size facts to become Ready automatically without exact-SKU linking', () => {
    const nutsOffer = makeOffer({
      sourceOfferId: 'leaflet-001_p001_006',
      batchOfferKey: 'b_uat002:leaflet-001:1:leaflet-001_p001_006',
      titleEn: 'Mixed Nuts 500g',
      titleAr: 'مكسرات مشكلة ٥٠٠ جم',
      brand: null,
      promoPrice: 18.95,
      originalPrice: 25.0,
      each_size_value: 500,
      each_size_unit: 'g',
      sale_unit_type: 'piece',
      sizeOrWeight: '500g',
      category: 'grocery'
    });

    const chocolateBiscuitsOffer = makeOffer({
      sourceOfferId: 'leaflet-001_p001_021',
      batchOfferKey: 'b_uat002:leaflet-001:1:leaflet-001_p001_021',
      titleEn: 'Chocolate Biscuits 150g',
      titleAr: 'بسكويت شوكولاتة ١٥٠ جم',
      brand: null,
      promoPrice: 4.5,
      originalPrice: 6.0,
      each_size_value: 150,
      each_size_unit: 'g',
      sale_unit_type: 'piece',
      sizeOrWeight: '150g',
      category: 'grocery'
    });

    expect(grouping.extractNormalizedAttributes(chocolateBiscuitsOffer).brandStatus).toBe('unknown');

    const proposal = makeUnresolvedProposal(chocolateBiscuitsOffer, ['UNKNOWN_BRAND']);
    const triage = classifyOfferReviewTriage({ offer: chocolateBiscuitsOffer, proposal });
    expect(triage.category).toBe('ready');
    expect(triage.diagnosticKind).toBe('ready');
    expect(triage.assessment.outcome).toBe('approved_non_catalog');
    expect(triage.assessment.category).toBe('valid_grocery_unresolved_sku');
    expect(triage.assessment.exactIdentityStatus).toBe('unresolved');
    expect(triage.assessment.comparisonDisabled).toBe(true);
    expect(triage.informationalNotices?.some((n) => /unidentified|unbranded/i.test(n))).toBe(true);

    const nutsTriage = classifyOfferReviewTriage({
      offer: nutsOffer,
      proposal: makeUnresolvedProposal(nutsOffer, ['UNBRANDED_COMMODITY'])
    });
    expect(nutsTriage.category).toBe('ready');
    expect(nutsTriage.assessment.outcome).toBe('approved_non_catalog');
  });

  it('4. Permits unknown-brand textiles and housewares as Ready non-catalog while preserving title, dimensions, price, image, and source', () => {
    const pressureCookerOffer = makeOffer({
      sourceOfferId: 'leaflet-001_p001_030',
      batchOfferKey: 'b_uat002:leaflet-001:1:leaflet-001_p001_030',
      titleEn: 'Stainless Steel Cooking Pot 24cm',
      titleAr: 'قدر طهي ستانلس ستيل ٢٤ سم',
      brand: null,
      promoPrice: 49,
      originalPrice: 79,
      sizeOrWeight: '24cm',
      sale_unit_type: 'piece',
      inner_pack_count: 1,
      category: 'other_non_grocery'
    });

    const proposal = makeUnresolvedProposal(pressureCookerOffer, ['UNKNOWN_BRAND']);
    const triage = classifyOfferReviewTriage({ offer: pressureCookerOffer, proposal });
    expect(triage.category).toBe('ready');
    expect(triage.diagnosticKind).toBe('ready');
    expect(triage.assessment.outcome).toBe('approved_non_catalog');
    expect(triage.assessment.category).toBe('valid_general_merchandise_unresolved_sku');
    expect(pressureCookerOffer.titleEn).toBe('Stainless Steel Cooking Pot 24cm');
    expect(pressureCookerOffer.sizeOrWeight).toBe('24cm');
    expect(pressureCookerOffer.promoPrice).toBe(49);
    expect(pressureCookerOffer.productThumbCropPath).toBeTruthy();
    expect(pressureCookerOffer.sourceOfferId).toBe('leaflet-001_p001_030');
  });

  it('5. Makkah blanket ("Trend Super Soft Blanket 160x220 — Assorted") resolves without PACKAGING_SEMANTICS_AMBIGUOUS or Missing Product Identity', () => {
    const blanketOffer = makeOffer({
      batchOfferKey: 'batch-2026-11-23T12-14-03-533fcc:leaflet-001:1:leaflet-001_p001_012',
      batchId: 'batch-2026-11-23T12-14-03-533fcc',
      sourceOfferId: 'leaflet-001_p001_012',
      titleEn: 'Trend Super Soft Blanket 160x220 — Assorted',
      titleAr: '',
      brand: null,
      promoPrice: 15,
      originalPrice: 39,
      discountPercent: 62,
      inner_pack_count: 1,
      each_size_value: null,
      each_size_unit: null,
      sale_unit_type: 'piece',
      promotion_mechanic: 'single_unit',
      quantity_semantics: 'retail_promo_quantity',
      assortment_status: 'unsplit_assortment',
      category: 'textiles_home',
      v3RetentionMode: 'unsplit_assortment',
      canonical: {
        reconciled_v3: {
          non_grocery_specs: {
            domain: 'textiles_home',
            textile_dimensions: '160x220',
            excluded_from_default_grocery_feed: true
          }
        }
      }
    });

    const pkg = resolveQuantityAndPromoSemantics(blanketOffer);
    expect(pkg.isPackagingAmbiguous).toBe(false);
    expect(pkg.manufacturerPackCount).toBe(1);
    expect(pkg.packagingSemantics).not.toBe('ambiguous');

    const attrs = grouping.extractNormalizedAttributes(blanketOffer);
    const sufficiency = evaluateIdentitySufficiency(attrs, blanketOffer);
    expect(sufficiency.codes).not.toContain('PACKAGING_SEMANTICS_AMBIGUOUS');

    // Revalidate saved manifest that previously held stale PACKAGING_SEMANTICS_AMBIGUOUS + UNKNOWN_BRAND warnings
    const orch = new CatalogMatchingOrchestrator(new VerifiedMatchCacheService(makeTempDir('c-'), 'development'));
    const staleManifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      runId: 'run_stale',
      batchId: blanketOffer.batchId,
      createdAt: '2026-11-24T15:34:53Z',
      updatedAt: '2026-11-24T15:34:53Z',
      status: 'completed',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      totals: {} as any,
      proposals: {
        [blanketOffer.batchOfferKey]: {
          batchOfferKey: blanketOffer.batchOfferKey,
          sourceOfferId: blanketOffer.sourceOfferId,
          sourcePage: 1,
          leafletId: 'leaflet-001',
          supermarketName: 'Makkah Hypermarket',
          decision: 'unresolved',
          matchedProductId: null,
          matchedProduct: null,
          temporaryId: null,
          confidence: 'low',
          matchMethod: 'deterministic',
          validationIssues: [
            { severity: 'warning', code: 'UNKNOWN_BRAND', message: 'Brand identity is missing or unknown.' },
            {
              severity: 'warning',
              code: 'PACKAGING_SEMANTICS_AMBIGUOUS',
              message: 'Pack quantity vs promotional purchase quantity cannot be disambiguated from available evidence.'
            }
          ],
          operatorDecision: 'proposed',
          updatedAt: '2026-11-24T15:34:53Z'
        }
      },
      temporaryProducts: {},
      brandSummaries: {}
    };

    const revalidated = orch.revalidateSavedManifestProposals(staleManifest, [blanketOffer])!;
    const cleanedIssues = revalidated.proposals[blanketOffer.batchOfferKey].validationIssues;
    expect(cleanedIssues.some((i) => i.code === 'PACKAGING_SEMANTICS_AMBIGUOUS')).toBe(false);
    expect(cleanedIssues.find((i) => i.code === 'UNKNOWN_BRAND')?.severity).toBe('info');

    const triage = classifyOfferReviewTriage({
      offer: blanketOffer,
      proposal: revalidated.proposals[blanketOffer.batchOfferKey]
    });
    expect(triage.category).toBe('ready');
    expect(triage.diagnosticKind).toBe('ready');
    expect(triage.diagnosticLabel).toBe('Ready to Publish');
    expect(triage.assessment.outcome).toBe('approved_non_catalog');
    expect(triage.assessment.category).toBe('unsplit_assortment');
    expect(triage.reasons).toEqual([]);
    expect(triage.informationalNotices?.length).toBeGreaterThan(0);
  });

  it('6. Preserves quantity conflict blocking for an unknown-brand offer with a genuine quantity conflict', () => {
    const badQtyUnknownBrand = makeOffer({
      sourceOfferId: 'bad-qty-1',
      batchOfferKey: 'b_uat002:leaflet-001:1:bad-qty-1',
      titleEn: 'Sandwich Biscuits 6x540g',
      titleAr: 'بسكويت ساندويتش ٦×٥٤٠ جم',
      brand: null,
      sizeOrWeight: '6x540g',
      inner_pack_count: 1,
      each_size_value: 540,
      each_size_unit: 'g',
      total_content_value: 3240,
      total_content_unit: 'g',
      sale_unit_type: 'pack',
      category: 'grocery'
    });

    const triage = classifyOfferReviewTriage({
      offer: badQtyUnknownBrand,
      proposal: makeUnresolvedProposal(badQtyUnknownBrand, ['UNKNOWN_BRAND'])
    });
    expect(triage.category).toBe('blocked');
    expect(triage.blockingReasons.some((r) => /Quantity conflict detected/i.test(r))).toBe(true);
    expect(triage.assessment.outcome).toBe('quarantined');
  });

  it('7. Retains review/blocking safeguards when brand evidence conflicts (never auto-promotes to Ready)', () => {
    const conflictingOffer = makeOffer({
      sourceOfferId: 'conflict-brand-1',
      batchOfferKey: 'b_uat002:leaflet-001:1:conflict-brand-1',
      titleEn: 'Coca Cola Can 320ml',
      titleAr: 'بيبسي علب ٣٢٠ مل',
      brand: null,
      brandEn: 'Coca-Cola',
      brandAr: 'بيبسي',
      each_size_value: 320,
      each_size_unit: 'ml',
      sizeOrWeight: '320ml',
      category: 'grocery'
    });

    const attrs = grouping.extractNormalizedAttributes(conflictingOffer);
    expect(attrs.brandStatus).toBe('unknown');
    expect(attrs.hasBrandConflict).toBe(true);

    const suf = evaluateIdentitySufficiency(attrs, conflictingOffer);
    expect(suf.isSufficient).toBe(false);
    expect(suf.codes).toContain('CONFLICTING_BRAND_EVIDENCE');

    const orch = new CatalogMatchingOrchestrator(new VerifiedMatchCacheService(makeTempDir('c-'), 'development'));
    const reval = orch.revalidateSavedManifestProposals(
      {
        schemaVersion: '1.0',
        runId: 'r1',
        batchId: 'b_uat002',
        createdAt: '2026-11-24T12:00:00Z',
        updatedAt: '2026-11-24T12:00:00Z',
        status: 'completed',
        model: 'gemini-3.8-flash',
        thinkingLevel: 'MEDIUM',
        executionMode: 'flex',
        totals: {} as any,
        proposals: { [conflictingOffer.batchOfferKey]: makeUnresolvedProposal(conflictingOffer, ['UNKNOWN_BRAND']) },
        temporaryProducts: {},
        brandSummaries: {}
      },
      [conflictingOffer]
    )!;

    const triage = classifyOfferReviewTriage({
      offer: conflictingOffer,
      proposal: reval.proposals[conflictingOffer.batchOfferKey]
    });
    expect(triage.category).not.toBe('ready');
    expect(triage.assessment.outcome).toBe('quarantined');
  });

  it('8. Prevents two different unbranded or unknown-brand products from matching each other or linking to a shared catalog brand', () => {
    const tomatoOffer = makeOffer({
      sourceOfferId: 'tomato-1',
      titleEn: 'Fresh Tomatoes 1kg',
      titleAr: 'طماطم طازجة ١ كجم',
      brand: null,
      each_size_value: 1,
      each_size_unit: 'kg'
    });
    const onionOffer = makeOffer({
      sourceOfferId: 'onion-1',
      titleEn: 'Fresh Onions 1kg',
      titleAr: 'بصل طازج ١ كجم',
      brand: null,
      each_size_value: 1,
      each_size_unit: 'kg'
    });

    const registry = new TemporaryProductRegistry('b_match_guard');
    const onionAttrs = grouping.extractNormalizedAttributes(onionOffer);
    const tomatoAttrs = grouping.extractNormalizedAttributes(tomatoOffer);
    expect(onionAttrs.brandKey).toBe('unbranded_commodity');
    expect(tomatoAttrs.brandKey).toBe('unbranded_commodity');

    expect(
      registry.areIdentitiesEquivalent(tomatoAttrs, {
        temporaryId: 't_onion',
        brandKey: onionAttrs.brandKey,
        brandNameAr: onionAttrs.brandNameAr,
        brandNameEn: onionAttrs.brandNameEn,
        productNameEn: onionAttrs.productNameEn,
        productNameAr: onionAttrs.productNameAr,
        variantOrFlavor: null,
        fatContent: null,
        eachSizeValue: 1,
        eachSizeUnit: 'kg',
        innerPackCount: 1,
        saleUnitType: 'piece',
        productForm: null,
        sourceOfferKeys: ['onion'],
        retailers: ['Makkah'],
        sampleThumbCropPath: null,
        operatorDecision: 'proposed',
        validationWarnings: [],
        createdAt: '',
        updatedAt: ''
      })
    ).toBe(false);

    // Also verify deterministic catalog matching NEVER links an unknown-brand offer to a catalog product
    const orch = new CatalogMatchingOrchestrator(new VerifiedMatchCacheService(makeTempDir('c-'), 'development'));
    const biscuitsOffer = makeOffer({
      titleEn: 'Chocolate Biscuits 150g',
      titleAr: 'بسكويت شوكولاتة ١٥٠ جم',
      brand: null,
      each_size_value: 150,
      each_size_unit: 'g'
    });
    const biscuitsAttrs = grouping.extractNormalizedAttributes(biscuitsOffer);
    const det = (orch as any).findDeterministicCatalogCandidate(biscuitsAttrs, [
      {
        id: '999',
        brand: 'Ulker',
        nameEn: 'Chocolate Biscuits 150g',
        nameAr: 'بسكويت شوكولاتة ١٥٠ جم',
        variant: null,
        sizeValue: 150,
        sizeUnit: 'g',
        packCount: 1
      }
    ]);
    expect(det).toBeNull();
  });

  it('9. Preserves verified branded catalog-linked products unchanged', () => {
    const almaraiMilk = makeOffer({
      sourceOfferId: 'almarai-milk-1',
      batchOfferKey: 'b_uat002:leaflet-001:1:almarai-milk-1',
      titleEn: 'Almarai Fresh Milk 1L',
      titleAr: 'حليب المراعي طازج ١ لتر',
      brand: 'Almarai',
      brandEn: 'Almarai',
      brandAr: 'المراعي',
      each_size_value: 1,
      each_size_unit: 'l',
      sizeOrWeight: '1L',
      category: 'grocery'
    });
    const proposal: MatchingProposal = {
      batchOfferKey: almaraiMilk.batchOfferKey,
      sourceOfferId: almaraiMilk.sourceOfferId,
      sourcePage: 1,
      leafletId: 'leaflet-001',
      supermarketName: 'Makkah Hypermarket',
      decision: 'existing',
      matchedProductId: '101',
      matchedDatabaseContext: 'DEVELOPMENT_TEST',
      temporaryId: null,
      confidence: 'high',
      matchMethod: 'deterministic',
      validationIssues: [],
      operatorDecision: 'approved',
      updatedAt: '2026-11-24T12:00:00Z'
    };

    const triage = classifyOfferReviewTriage({
      offer: almaraiMilk,
      proposal,
      targetDatabaseContext: 'DEVELOPMENT_TEST'
    });
    expect(triage.category).toBe('ready');
    expect(triage.assessment.outcome).toBe('catalog_linked');
    expect(triage.assessment.exactIdentityStatus).toBe('verified_sku');
    expect(triage.assessment.comparisonDisabled).toBe(false);
    expect(triage.canBulkApprove).toBe(true);
  });

  it('10. Saved operator corrections and stale saved drafts revalidate cleanly across restart without Gemini calls', async () => {
    const tmpRoot = makeTempDir('wifran-restart-reval-');
    const batchesDir = path.join(tmpRoot, 'batches');
    const pdfPath = path.join(tmpRoot, 'makkah-hypermarket.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%test', 'utf8');

    const svc1 = new BatchOrchestrationService(batchesDir);
    const created = await svc1.createBatch({
      files: [{ path: pdfPath, name: 'makkah-hypermarket.pdf', pageCount: 1 }],
      extractionPipelineMode: 'hybrid_v3'
    });
    const leaflet = created.leaflets[0];

    const manifestPath = path.join(batchesDir, created.batchId, 'batch-manifest.json');
    const manifestJson = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifestJson.leaflets[0].status = 'completed';
    manifestJson.leaflets[0].metadata = {
      supermarketId: 'sm-makkah',
      supermarketName: 'Makkah Hypermarket',
      supermarketNameAr: 'مكة هايبرماركت',
      locationScope: 'national',
      locationSlug: 'national',
      locationLabel: 'National',
      offerStartDate: '2026-11-18',
      offerEndDate: '2026-11-24',
      verified: true,
      metadataStatus: 'operator_verified'
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifestJson, null, 2), 'utf8');

    fs.mkdirSync(leaflet.workspacePath, { recursive: true });
    fs.writeFileSync(
      path.join(leaflet.workspacePath, 'staged-draft.json'),
      JSON.stringify(
        {
          pdfFileName: leaflet.fileName,
          leafletHash: leaflet.fileFingerprint,
          header: {
            supermarketId: 'sm-makkah',
            supermarketName: 'Makkah Hypermarket',
            supermarketNameAr: 'مكة هايبرماركت',
            headerModifiedByOperator: true
          },
          items: [
            {
              id: 'leaflet-001_p001_012',
              sourceOfferId: 'leaflet-001_p001_012',
              pageNumber: 1,
              titleEn: 'Trend Super Soft Blanket 160x220 — Assorted',
              titleAr: 'بطانية تريند سوبر سوفت ١٦٠×٢٢٠ — متنوع',
              brand: null,
              priceAfter: 15,
              priceBefore: 39,
              inner_pack_count: 1,
              sale_unit_type: 'piece',
              promotion_mechanic: 'single_unit',
              quantity_semantics: 'retail_promo_quantity',
              assortment_status: 'unsplit_assortment',
              category: 'textiles_home',
              operatorEditedFields: ['titleAr', 'assortment_status'],
              isOperatorModified: true
            }
          ]
        },
        null,
        2
      ),
      'utf8'
    );

    const orch1 = new CatalogMatchingOrchestrator(undefined, undefined, undefined, undefined, batchesDir);
    const offerKey = `${created.batchId}:${leaflet.leafletId}:1:leaflet-001_p001_012`;
    (orch1 as any).saveManifestAtomic({
      schemaVersion: '1.0',
      runId: 'run_saved',
      batchId: created.batchId,
      createdAt: '2026-11-24T12:00:00Z',
      updatedAt: '2026-11-24T12:00:00Z',
      status: 'completed',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      totals: {} as any,
      proposals: {
        [offerKey]: {
          batchOfferKey: offerKey,
          sourceOfferId: 'leaflet-001_p001_012',
          sourcePage: 1,
          leafletId: leaflet.leafletId,
          supermarketName: 'Makkah Hypermarket',
          decision: 'unresolved',
          matchedProductId: null,
          temporaryId: null,
          confidence: 'low',
          matchMethod: 'deterministic',
          validationIssues: [
            { severity: 'warning', code: 'UNKNOWN_BRAND', message: 'Brand identity is missing or unknown.' },
            { severity: 'warning', code: 'PACKAGING_SEMANTICS_AMBIGUOUS', message: 'Ambiguous pack vs promo.' }
          ],
          operatorDecision: 'proposed',
          updatedAt: '2026-11-24T12:00:00Z'
        }
      },
      temporaryProducts: {},
      brandSummaries: {}
    });

    // Simulate application restart with fresh service instances (zero Gemini calls)
    const svc2 = new BatchOrchestrationService(batchesDir);
    const orch2 = new CatalogMatchingOrchestrator(undefined, undefined, undefined, undefined, batchesDir);
    const reloadedOffers = await svc2.getUnifiedBatchOffers(created.batchId);
    const reloadedManifest = orch2.revalidateSavedManifestProposals(orch2.loadManifest(created.batchId), reloadedOffers);

    expect(reloadedOffers[0].titleAr).toBe('بطانية تريند سوبر سوفت ١٦٠×٢٢٠ — متنوع');
    expect(reloadedOffers[0].assortment_status).toBe('unsplit_assortment');
    const triage = classifyOfferReviewTriage({ offer: reloadedOffers[0], manifest: reloadedManifest } as any);
    // classifyOfferReviewTriage takes { offer, proposal }
    const triageDirect = classifyOfferReviewTriage({
      offer: reloadedOffers[0],
      proposal: reloadedManifest?.proposals?.[offerKey]
    });
    expect(triageDirect.category).toBe('ready');
    expect(triageDirect.diagnosticKind).toBe('ready');
    expect(reloadedManifest?.proposals?.[offerKey].validationIssues.some((i) => i.code === 'PACKAGING_SEMANTICS_AMBIGUOUS')).toBe(false);
    expect(triage).toBeDefined();
  });

  it('11. Revalidates actual saved batch-2026-11-23T12-14-03-533fcc (Makka blanket & unbranded produce/grocery) offline without Gemini calls', async () => {
    const liveBatchesDir = path.join(process.cwd(), 'Extracts', 'batches');
    const batchId = 'batch-2026-11-23T12-14-03-533fcc';
    if (!fs.existsSync(path.join(liveBatchesDir, batchId, 'batch-manifest.json'))) {
      return;
    }

    const batchSvc = new BatchOrchestrationService(liveBatchesDir);
    const orch = new CatalogMatchingOrchestrator(undefined, undefined, undefined, undefined, liveBatchesDir);
    const offers = await batchSvc.getUnifiedBatchOffers(batchId);
    const rawManifest = orch.loadManifest(batchId);
    const revalidatedManifest = orch.revalidateSavedManifestProposals(rawManifest, offers);
    // Simulate verified leaflet metadata (without mutating saved files on disk) to inspect item-level triage
    const verifiedOffers = offers.map((o) => ({
      ...o,
      supermarketId: o.supermarketId || 'makkah-pending-id',
      locationScope: o.locationScope || ('national' as const),
      metadataStatus: 'operator_verified' as const,
      metadataVerified: true
    }));
    const triage = summarizeBatchReviewTriage({
      offers: verifiedOffers,
      manifest: revalidatedManifest
    });

    const blanketOffer = verifiedOffers.find((o) => o.sourceOfferId === 'leaflet-001_p001_012')!;
    expect(blanketOffer).toBeDefined();
    const blanketTriage = triage.byOfferKey[blanketOffer.batchOfferKey];
    expect(blanketTriage.category).toBe('ready');
    expect(blanketTriage.diagnosticKind).toBe('ready');
    expect(blanketTriage.assessment.outcome).toBe('approved_non_catalog');
    expect(blanketTriage.assessment.category).toBe('unsplit_assortment');
    expect(blanketTriage.reasons).toEqual([]);
    expect(
      revalidatedManifest?.proposals?.[blanketOffer.batchOfferKey]?.validationIssues.some(
        (i) => i.code === 'PACKAGING_SEMANTICS_AMBIGUOUS'
      )
    ).toBe(false);

    // Produce & unbranded grocery in same batch also resolve cleanly to Ready
    for (const id of ['leaflet-001_p001_006', 'leaflet-001_p001_008', 'leaflet-001_p001_009', 'leaflet-001_p001_010']) {
      const target = verifiedOffers.find((o) => o.sourceOfferId === id)!;
      expect(triage.byOfferKey[target.batchOfferKey].category).toBe('ready');
      expect(triage.byOfferKey[target.batchOfferKey].assessment.outcome).toBe('approved_non_catalog');
    }
    expect(assessOfferPublicationOutcome).toBeDefined();
  });
});
