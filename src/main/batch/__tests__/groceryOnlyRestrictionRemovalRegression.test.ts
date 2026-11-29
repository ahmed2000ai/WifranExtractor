import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { assessOfferPublicationOutcome } from '../../../shared/utils/nonCatalogPublicationPolicy';
import { evaluateIdentitySufficiency } from '../../db/productIdentityPolicy';
import { classifyOfferReviewTriage } from '../../../shared/utils/reviewTriageClassifier';
import { revalidateOfferItem } from '../../../shared/utils/offerRevalidation';
import { BatchOrchestrationService } from '../batchOrchestrationService';
import { MASTER_CATEGORIES } from '../../db/referenceDataService';
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction';
import type { MatchingProposal } from '../../../shared/types/catalogMatching';

function makeBaseOffer(overrides: Partial<UnifiedBatchOffer> = {}): UnifiedBatchOffer {
  const offer = {
    batchOfferKey: 'b_test:leaflet-001:1:o1',
    batchId: 'b_test',
    leafletId: 'leaflet-001',
    sourceDocumentId: 'doc_test_123',
    sourceFileName: 'test.pdf',
    sourcePdfPath: '/path/to/test.pdf',
    sourceFileFingerprint: 'fp123',
    sourcePage: 1,
    sourceOfferId: 'o1',
    sourceOfferAnchor: null,
    sourceBboxNorm: null,
    canonicalSourceId: 'src_1',
    supermarketId: 'c2cc16c2-0003-4444-b000-c00000000003',
    supermarketName: 'LuLu Hypermarket',
    locationScope: 'national',
    locationLabel: 'National',
    cityId: null,
    regionId: null,
    offerStartDate: '2026-11-18',
    offerEndDate: '2026-11-24',
    currency: 'SAR',
    leafletTitle: 'Test Leaflet',
    metadataVerified: true,
    metadataStatus: 'operator_verified',
    scopeSource: 'operator_override',
    titleAr: 'منتج تجريبي',
    titleEn: 'Test Product',
    brand: 'TestBrand',
    brandAr: 'تيست براند',
    brandEn: 'TestBrand',
    brandConfidence: 'high',
    variantOrFlavor: null,
    sizeOrWeight: null,
    each_size_value: null,
    each_size_unit: null,
    inner_pack_count: 1,
    total_content_value: null,
    total_content_unit: null,
    sale_unit_type: 'piece',
    promoNotes: null,
    promoPrice: 50,
    originalPrice: 75,
    discountPercent: 33,
    productThumbCropPath: '/path/to/thumb.webp',
    offerCardCropPath: '/path/to/crop.webp',
    originalPageImagePath: '/path/to/page.png',
    imageSubjectScope: 'product_package',
    conflictCodes: [],
    quarantineReasons: [],
    v3RetentionMode: 'single_product',
    v3CropStatus: 'cropped',
    parentSourceOfferId: null,
    decomposedChildIndex: null,
    decomposedChildrenCount: null,
    operatorEdited: false,
    operatorEditedAt: null,
    originalOcrSnapshot: null,
    lastValidatedAt: null,
    validationOrigin: null,
    publicationState: null,
    status: 'extracted',
    confidence: 'high',
    category: null,
    warnings: [],
    blockingErrors: [],
    ...overrides
  };
  return offer as unknown as UnifiedBatchOffer;
}

function makeUnresolvedProposal(batchOfferKey: string): MatchingProposal {
  return {
    batchOfferKey,
    sourceOfferId: batchOfferKey.split(':').pop() || 'o1',
    sourcePage: 1,
    leafletId: 'leaflet-001',
    supermarketName: 'LuLu Hypermarket',
    decision: 'unresolved',
    matchedProductId: null,
    matchedProduct: null,
    temporaryId: null,
    confidence: 'low',
    matchMethod: 'deterministic',
    validationIssues: [],
    operatorDecision: 'proposed',
    updatedAt: '2026-11-21T00:00:00Z'
  };
}

describe('WIFRAN — Policy Correction: Remove Grocery-Only Publication Restrictions', () => {
  // Criterion 1: Grocery offers remain eligible
  it('Criterion 1: Grocery offers remain eligible and safe for publication', () => {
    const milkOffer = makeBaseOffer({
      titleEn: 'Almarai Fresh Milk Full Fat 2L',
      titleAr: 'المراعي حليب طازج كامل الدسم ٢ لتر',
      brand: 'Almarai',
      brandEn: 'Almarai',
      brandAr: 'المراعي',
      promoPrice: 11,
      originalPrice: 13,
      sale_unit_type: 'piece',
      each_size_value: 2,
      each_size_unit: 'l'
    });
    const assessment = assessOfferPublicationOutcome({ offer: milkOffer });
    expect(assessment.itemDomain).toBe('grocery');
    expect(assessment.isEligibleForNonCatalogPublication).toBe(true);
    expect(assessment.isSafeForNonCatalogPublication).toBe(true);
    expect(assessment.category).toBe('valid_grocery_unresolved_sku');
    expect(assessment.quarantineReasons).toEqual([]);

    const triage = classifyOfferReviewTriage({
      offer: milkOffer,
      proposal: makeUnresolvedProposal(milkOffer.batchOfferKey)
    });
    expect(triage.category).toBe('ready');
  });

  // Criterion 2: Electronics and appliances with valid prices are eligible
  it('Criterion 2: Electronics and appliances with valid prices are eligible', () => {
    const tvOffer = makeBaseOffer({
      batchOfferKey: 'b_test:leaflet-001:1:tv',
      titleEn: 'Samsung 65 Inch 4K Smart QLED TV',
      titleAr: 'تلفزيون سامسونج سمارت 65 بوصة 4K',
      brand: 'Samsung',
      brandEn: 'Samsung',
      brandAr: 'سامسونج',
      promoPrice: 2499,
      originalPrice: 3299,
      sale_unit_type: 'piece',
      each_size_value: 65,
      each_size_unit: 'inch'
    });
    const assessment = assessOfferPublicationOutcome({ offer: tvOffer });
    expect(assessment.itemDomain).toBe('electronics');
    expect(assessment.isEligibleForNonCatalogPublication).toBe(true);
    expect(assessment.isSafeForNonCatalogPublication).toBe(true);
    expect(assessment.category).toBe('valid_general_merchandise_unresolved_sku');
    expect(assessment.quarantineReasons).toEqual([]);

    const triage = classifyOfferReviewTriage({
      offer: tvOffer,
      proposal: makeUnresolvedProposal(tvOffer.batchOfferKey)
    });
    expect(triage.category).toBe('ready');
    expect(triage.diagnosticKind).toBe('ready');

    const foodProcessor = makeBaseOffer({
      batchOfferKey: 'b_test:leaflet-001:1:fp',
      titleEn: 'Moulinex Food Processor 800W FP247127',
      titleAr: 'مولينكس محضر طعام 800 واط',
      brand: 'Moulinex',
      category: 'appliance',
      promoPrice: 189,
      originalPrice: 379,
      sale_unit_type: 'piece',
      each_size_value: null,
      each_size_unit: null
    });
    const fpAssessment = assessOfferPublicationOutcome({ offer: foodProcessor });
    expect(fpAssessment.itemDomain).toBe('appliance');
    expect(fpAssessment.isEligibleForNonCatalogPublication).toBe(true);
    expect(fpAssessment.quarantineReasons).toEqual([]);
    const fpTriage = classifyOfferReviewTriage({
      offer: foodProcessor,
      proposal: makeUnresolvedProposal(foodProcessor.batchOfferKey)
    });
    expect(fpTriage.category).toBe('ready');
  });

  // Criterion 3: Clothing and household items with valid prices are eligible
  it('Criterion 3: Clothing and household items with valid prices are eligible', () => {
    const tableCover = makeBaseOffer({
      batchOfferKey: 'b_test:leaflet-001:1:cover',
      titleEn: 'Gold Silky Table Cover',
      titleAr: 'مفرش طاولة ذهبي حريري',
      promoPrice: 15.99,
      originalPrice: 21.95,
      sale_unit_type: 'piece',
      each_size_value: null,
      each_size_unit: null
    });
    const assessment = assessOfferPublicationOutcome({ offer: tableCover });
    expect(assessment.isEligibleForNonCatalogPublication).toBe(true);
    expect(assessment.quarantineReasons).toEqual([]);
    const triage = classifyOfferReviewTriage({
      offer: tableCover,
      proposal: makeUnresolvedProposal(tableCover.batchOfferKey)
    });
    expect(triage.category).toBe('ready');

    const shirtOffer = makeBaseOffer({
      batchOfferKey: 'b_test:leaflet-001:1:shirt',
      titleEn: 'Men Cotton Polo T-Shirt XL',
      titleAr: 'قميص بولو رجالي قطن مقاس XL',
      brand: 'Louis Philippe',
      promoPrice: 49,
      originalPrice: 89,
      sale_unit_type: 'piece',
      each_size_value: null,
      each_size_unit: null
    });
    const shirtAssessment = assessOfferPublicationOutcome({ offer: shirtOffer });
    expect(shirtAssessment.isEligibleForNonCatalogPublication).toBe(true);
    const shirtTriage = classifyOfferReviewTriage({
      offer: shirtOffer,
      proposal: makeUnresolvedProposal(shirtOffer.batchOfferKey)
    });
    expect(shirtTriage.category).toBe('ready');
  });

  // Criterion 4: Missing grocery-style weight/size does not block unrelated merchandise
  it('Criterion 4: Missing grocery-style weight/size does not automatically block unrelated merchandise', () => {
    const microwaveOffer = makeBaseOffer({
      titleEn: 'LG Microwave Oven 20L',
      titleAr: 'مايكرويف ال جي ٢٠ لتر',
      brand: 'LG',
      promoPrice: 299,
      originalPrice: 450,
      sale_unit_type: 'piece',
      each_size_value: null,
      each_size_unit: null
    });
    const sufficiency = evaluateIdentitySufficiency(
      {
        brandKey: 'lg',
        brandNameEn: 'LG',
        brandStatus: 'known',
        productNameEn: 'LG Microwave Oven 20L',
        eachSizeValue: null,
        eachSizeUnit: null,
        saleUnitType: 'piece'
      },
      microwaveOffer
    );
    expect(sufficiency.isSufficient).toBe(true);
    expect(sufficiency.codes).not.toContain('MISSING_UNIT_SIZE');
    expect(sufficiency.codes).not.toContain('NON_GROCERY_OUT_OF_DEFAULT_CONSUMER_SCOPE');

    const reval = revalidateOfferItem({ item: microwaveOffer });
    expect(reval.isValid).toBe(true);
    expect(reval.quarantineReasons).not.toContain('MISSING_UNIT_SIZE');
    expect(reval.quarantineReasons).not.toContain('NON_GROCERY_OUT_OF_DEFAULT_CONSUMER_SCOPE');

    const assessment = assessOfferPublicationOutcome({ offer: microwaveOffer });
    expect(assessment.isEligibleForNonCatalogPublication).toBe(true);
    expect(assessment.perUnitPricing.unitPrice).toBeNull();
    expect(assessment.perUnitPricing.basisEstablished).toBe(false);
  });

  // Criterion 5: Non-offer banners remain excluded
  it('Criterion 5: Non-offer promotional banners remain excluded as deferred', () => {
    const unpricedBanner = makeBaseOffer({
      titleEn: 'Ray-Ban Sunglasses Big Sale',
      titleAr: 'نظارات ريبان تخفيضات كبرى',
      promoPrice: null,
      originalPrice: null
    });
    const assessment = assessOfferPublicationOutcome({ offer: unpricedBanner });
    expect(assessment.quarantineReasons).toContain('INVALID_OR_MISSING_OFFER_PRICE');

    const triage = classifyOfferReviewTriage({
      offer: unpricedBanner,
      proposal: makeUnresolvedProposal(unpricedBanner.batchOfferKey)
    });
    expect(triage.category).toBe('deferred');
    expect(triage.diagnosticKind).toBe('unpriced_banner_deferred');
  });

  // Criterion 6: Contradictory price/quantity records remain protected
  it('Criterion 6: Contradictory price/quantity records remain protected and blocked', () => {
    const invertedPriceOffer = makeBaseOffer({
      titleEn: 'Philips Air Fryer XL',
      titleAr: 'قلاية فيليبس هوائية',
      promoPrice: 450,
      originalPrice: 299 // Inverted! promo > original
    });
    const assessment = assessOfferPublicationOutcome({ offer: invertedPriceOffer });
    expect(assessment.quarantineReasons).toContain('ORIGINAL_PRICE_LESS_THAN_OFFER_PRICE');
    const triage = classifyOfferReviewTriage({
      offer: invertedPriceOffer,
      proposal: makeUnresolvedProposal(invertedPriceOffer.batchOfferKey)
    });
    expect(triage.category).toBe('blocked');
    expect(triage.diagnosticKind).toBe('extraction_conflict');

    const invertedDatesOffer = makeBaseOffer({
      offerStartDate: '2026-11-25',
      offerEndDate: '2026-11-20'
    });
    const dateReval = revalidateOfferItem({
      item: invertedDatesOffer,
      leafletMetadata: {
        offerStartDate: '2026-11-25',
        offerEndDate: '2026-11-20'
      } as any
    });
    expect(dateReval.isValid).toBe(false);
    expect(dateReval.quarantineReasons).toContain('INVALID_OFFER_DATE_RANGE');
  });

  // Criterion 7: Provisional candidates retain disabled exact-SKU comparison
  it('Criterion 7: Provisional candidates retain disabled exact-SKU comparison', () => {
    const tvOffer = makeBaseOffer({
      titleEn: 'Haier 50 Inch 4K Google TV',
      titleAr: 'تلفزيون هاير ٥٠ بوصة فور كي',
      promoPrice: 1099,
      originalPrice: 1599,
      sale_unit_type: 'piece'
    });
    const assessment = assessOfferPublicationOutcome({
      offer: tvOffer,
      proposal: {
        batchOfferKey: tvOffer.batchOfferKey,
        decision: 'temporary',
        temporaryId: 't_haier_001',
        matchedProductId: null,
        matchedProduct: null,
        confidence: 'medium',
        matchMethod: 'deterministic',
        validationIssues: [],
        operatorDecision: 'proposed',
        updatedAt: '2026-11-21T00:00:00Z'
      } as any,
      temporaryProducts: {
        t_haier_001: {
          temporaryId: 't_haier_001',
          productNameEn: 'Haier 50 Inch 4K Google TV',
          productNameAr: 'تلفزيون هاير ٥٠ بوصة فور كي',
          brand: 'Haier',
          operatorDecision: 'proposed',
          sourceOfferKeys: [tvOffer.batchOfferKey],
          retailers: ['LuLu'],
          validationWarnings: []
        } as any
      }
    });
    expect(assessment.comparisonDisabled).toBe(true);
    expect(assessment.exactIdentityStatus).toBe('unresolved');
    expect(assessment.catalogMatchStatus).toBe('candidate_pending_review');
  });

  // Criterion 8: Step 3 and Step 4 publication eligibility remain consistent
  it('Criterion 8: Step 3 and Step 4 publication eligibility remain consistent', () => {
    const cleanMerchandise = makeBaseOffer({
      titleEn: 'Prestige Non-Stick Cookware Set 7 Pcs',
      titleAr: 'طقم أواني طهي بريستيج غير لاصق ٧ قطع',
      brand: 'Prestige',
      promoPrice: 199,
      originalPrice: 349,
      sale_unit_type: 'piece'
    });
    const assessment = assessOfferPublicationOutcome({ offer: cleanMerchandise });
    const triage = classifyOfferReviewTriage({
      offer: cleanMerchandise,
      proposal: makeUnresolvedProposal(cleanMerchandise.batchOfferKey)
    });
    expect(triage.category).toBe('ready');
    expect(assessment.isEligibleForNonCatalogPublication).toBe(true);
    expect(assessment.isSafeForNonCatalogPublication).toBe(true);
  });

  // Criterion 9: Existing manually corrected offers remain unchanged
  it('Criterion 9: Existing manually corrected offers in Lulu batch remain unchanged', async () => {
    const batchId = 'batch-2026-11-19T23-26-10-ff5585';
    const batchSvc = new BatchOrchestrationService();
    const offers = await batchSvc.getUnifiedBatchOffers(batchId);
    const bourbon = offers.find(o => o.batchOfferKey.includes('leaflet-001_p014_009'));
    const tortina = offers.find(o => o.batchOfferKey.includes('leaflet-001_p019_009'));

    expect(bourbon).toBeDefined();
    expect(bourbon?.operatorEdited).toBe(true);
    expect(bourbon?.titleEn).toBe('Black Bourbon Chocolate');
    expect(bourbon?.titleAr).toBe('بلاك بوربون بسكويت الشوكولاتة');

    expect(tortina).toBeDefined();
    expect(tortina?.operatorEdited).toBe(true);
    expect(tortina?.titleEn).toBe('Tortina Mini Original — Assorted');
    expect(tortina?.titleAr).toBe('تورتينا ميني — متنوع');
  });

  // Criterion 10: Consumer discovery does not silently exclude newly supported categories
  it('Criterion 10: Consumer discovery includes non-grocery taxonomy and categories', () => {
    // 1. Verify Extractor master categories include non-grocery
    const nonGroceryMaster = MASTER_CATEGORIES.find((c: any) => c.slug === 'non-grocery');
    expect(nonGroceryMaster).toBeDefined();
    expect(nonGroceryMaster!.name_ar).toBe('غير غذائية');
    expect(nonGroceryMaster!.name_en).toBe('Non-Grocery');
    expect(nonGroceryMaster!.is_active).toBe(true);

    // 2. Verify Consumer App category registry includes non-grocery
    const consumerFilterRegistryPath = path.resolve(process.cwd(), '../Wifran/consumer-app/src/lib/consumer-offers/filter-registries.ts');
    expect(fs.existsSync(consumerFilterRegistryPath)).toBe(true);
    const consumerRegistryContent = fs.readFileSync(consumerFilterRegistryPath, 'utf8');
    expect(consumerRegistryContent).toContain('"non-grocery": { nameAr: "غير غذائية", nameEn: "Non-Grocery" }');
  });
});
