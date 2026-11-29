import { describe, it, expect } from 'vitest';
import {
  normalizeOfferQuantityAndSize,
  revalidateOfferItem
} from '../offerRevalidation';
import {
  classifyOfferReviewTriage,
  summarizeBatchReviewTriage
} from '../reviewTriageClassifier';
import { validateOfferQuantityConsistency } from '../quantityConsistency';
import { detectItemDomainFromTitle } from '../priceAndUnitNormalizer';

describe('Step 3 Automated Triage & Deterministic Normalization', () => {
  describe('normalizeOfferQuantityAndSize', () => {
    it('corrects squared piece count bug (12 PCS -> inner_pack: 1, each: 12 pcs, total: 12 pcs)', () => {
      const input = {
        titleEn: 'Dinner Set 12 PCS',
        titleAr: 'طقم عشاء 12 قطعة',
        inner_pack_count: 12,
        each_size_value: 12,
        each_size_unit: 'pcs',
        total_content_value: 144,
        total_content_unit: 'pcs',
        sale_unit_type: 'piece'
      };

      const normalized = normalizeOfferQuantityAndSize(input);

      expect(normalized.inner_pack_count).toBe(1);
      expect(normalized.each_size_value).toBe(12);
      expect(normalized.each_size_unit).toBe('pcs');
      expect(normalized.total_content_value).toBe(12);
      expect(normalized.sale_unit_type).toBe('pack');
    });

    it('preserves multi-size variant assortments as unsplit assortments without failing unit size', () => {
      const input = {
        titleEn: 'London Dairy Ice Cream Tub 50/60ml',
        titleAr: 'لندن ديري أيس كريم 50/60 مل',
        category: 'grocery',
        promoPrice: 8.95,
        originalPrice: 12.50,
        assortment_status: 'single_sku',
        sizeOrWeight: null,
        unit_price: 149.17
      };

      const normalized = normalizeOfferQuantityAndSize(input);

      expect(normalized.assortment_status).toBe('unsplit_assortment');
      expect(normalized.sizeOrWeight).toBe('50/60ml');
      expect(normalized.titleEn).toContain('— Assorted');
      expect(normalized.titleAr).toContain('— متنوع');
      expect(normalized.unit_price).toBeNull();

      // Now verify revalidateOfferItem does not fail with MISSING_UNIT_SIZE
      const reval = revalidateOfferItem({
        item: normalized
      });

      expect(reval.blockingErrors).not.toContain('Size value and unit (e.g., 400g, 1.5l, or kg) are required.');
      expect(reval.isValid).toBe(true);
      expect(reval.v3RetentionMode).toBe('unsplit_assortment');
    });

    it('extracts count items (e.g. 48 wipes) as count rather than failing for missing weight', () => {
      const input: Record<string, any> = {
        titleEn: 'Huggies Baby Wipes 48 Wipes',
        titleAr: 'هجيز مناديل مبللة للأطفال 48 منديل',
        category: 'household',
        promoPrice: 9.95,
        originalPrice: 15.00,
        each_size_value: null,
        each_size_unit: null
      };

      const normalized = normalizeOfferQuantityAndSize(input);

      expect(normalized.each_size_value).toBe(48);
      expect(normalized.each_size_unit).toBe('pcs');
      expect(normalized.total_content_value).toBe(48);
      expect(normalized.sale_unit_type).toBe('pack');

      const reval = revalidateOfferItem({ item: normalized });
      expect(reval.blockingErrors).not.toContain('Size value and unit (e.g., 400g, 1.5l, or kg) are required.');
    });

    it('reconciles multipack math (12 x 34g) and clears false PROMO_QTY_VS_MFG_PACK_CONFLICT', () => {
      const input = {
        titleEn: 'Oreo Biscuit Marvel Blue 12x34g',
        titleAr: 'أوريو بسكويت مارفل 12x34 جم',
        category: 'grocery',
        promoPrice: 14.50,
        originalPrice: 18.00,
        inner_pack_count: 12,
        each_size_value: 34,
        each_size_unit: 'g',
        total_content_value: 34, // extraction error total was not multiplied
        total_content_unit: 'g',
        conflictCodes: ['PROMO_QTY_VS_MFG_PACK_CONFLICT'],
        quarantineReasons: ['FACT_OR_PROMO_CONFLICT', 'PROMO_QTY_VS_MFG_PACK_CONFLICT']
      };

      const normalized = normalizeOfferQuantityAndSize(input);

      expect(normalized.inner_pack_count).toBe(12);
      expect(normalized.each_size_value).toBe(34);
      expect(normalized.each_size_unit).toBe('g');
      expect(normalized.total_content_value).toBe(408);
      expect(normalized.conflictCodes).not.toContain('PROMO_QTY_VS_MFG_PACK_CONFLICT');
      expect(normalized.quarantineReasons).not.toContain('PROMO_QTY_VS_MFG_PACK_CONFLICT');

      const reval = revalidateOfferItem({ item: normalized });
      expect(reval.conflictCodes).not.toContain('PROMO_QTY_VS_MFG_PACK_CONFLICT');
      expect(reval.isValid).toBe(true);
    });

    it('strictly protects operator modifications and never overrides operator saved fields', () => {
      const operatorItem = {
        titleEn: 'Hide&Seek Black Bourbon Chocolate',
        titleAr: 'بسكويت بوربون شوكولاتة',
        isOperatorModified: true,
        operatorEdited: true,
        inner_pack_count: 6,
        each_size_value: 540,
        each_size_unit: 'g',
        total_content_value: 3240,
        total_content_unit: 'g',
        assortment_status: 'explicit_assortment'
      };

      const normalized = normalizeOfferQuantityAndSize(operatorItem);

      // Must be completely untouched
      expect(normalized).toBe(operatorItem);
      expect(normalized.inner_pack_count).toBe(6);
      expect(normalized.each_size_value).toBe(540);
      expect(normalized.total_content_value).toBe(3240);
    });
  });

  describe('classifyOfferReviewTriage & summarizeBatchReviewTriage', () => {
    it('does not defer non-grocery items with valid prices, allowing them into Ready or Needs Review', () => {
      const offer: any = {
        batchOfferKey: 'test:p1:001',
        sourceOfferId: '001',
        leafletId: 'leaflet-001',
        sourcePage: 1,
        supermarketId: 'c2cc16c2-0001-4444-b000-c00000000001',
        locationScope: 'national',
        offerStartDate: '2026-11-10',
        offerEndDate: '2026-11-20',
        titleEn: 'Samsung Smart TV 55 Inch 4K UHD',
        titleAr: 'سامسونج تلفزيون ذكي 55 بوصة',
        category: 'electronics',
        promoPrice: 1499.00,
        originalPrice: 1999.00,
        status: 'extracted',
        confidence: 'high',
        warnings: [],
        blockingErrors: [],
        conflictCodes: [],
        quarantineReasons: []
      };

      const triage = classifyOfferReviewTriage({
        offer,
        proposal: {
          batchOfferKey: 'test:p1:001',
          decision: 'temporary',
          temporaryId: 'temp_tv',
          matchedProductId: null,
          matchedProduct: null,
          confidence: 'high',
          validationIssues: []
        } as any,
        temporaryProducts: {
          temp_tv: {
            temporaryId: 'temp_tv',
            productNameEn: 'Samsung Smart TV 55 Inch 4K UHD',
            domain: 'electronics',
            saleUnitType: 'piece'
          }
        } as any,
        targetDatabaseContext: 'PRODUCTION_UI'
      });

      expect(triage.category).toBe('ready');
      expect(triage.eligibilityStatus).toBe('ready');
      expect(triage.diagnosticKind).toBe('ready');
      expect(triage.canBulkApprove).toBe(false);
    });

    it('classifies unpriced promotional banners into deferred with diagnostic unpriced_banner_deferred', () => {
      const bannerOffer: any = {
        batchOfferKey: 'test:p1:banner',
        sourceOfferId: 'banner',
        leafletId: 'leaflet-001',
        sourcePage: 1,
        titleEn: 'Special Offers and Discounts This Week',
        titleAr: 'عروض وتخفيضات خاصة هذا الأسبوع',
        category: 'grocery',
        promoPrice: null,
        originalPrice: null,
        status: 'extracted',
        confidence: 'high',
        warnings: [],
        blockingErrors: ['Promotional price must be greater than zero.'],
        conflictCodes: [],
        quarantineReasons: ['INVALID_OR_MISSING_OFFER_PRICE']
      };

      const triage = classifyOfferReviewTriage({
        offer: bannerOffer,
        targetDatabaseContext: 'PRODUCTION_UI'
      });

      expect(triage.category).toBe('deferred');
      expect(triage.diagnosticKind).toBe('unpriced_banner_deferred');
    });

    it('keeps genuine price conflicts (promo > original) in blocked', () => {
      const conflictOffer: any = {
        batchOfferKey: 'test:p1:price_conflict',
        sourceOfferId: 'price_conflict',
        leafletId: 'leaflet-001',
        sourcePage: 1,
        titleEn: 'Almarai Fresh Milk 2L',
        titleAr: 'المراعي حليب طازج 2 لتر',
        category: 'grocery',
        promoPrice: 15.00,
        originalPrice: 10.00, // promo > original is an invalid price inversion
        status: 'extracted',
        confidence: 'high',
        warnings: [],
        blockingErrors: ['Original price must be greater than or equal to promotional price.'],
        conflictCodes: [],
        quarantineReasons: ['ORIGINAL_PRICE_LESS_THAN_OFFER_PRICE']
      };

      const triage = classifyOfferReviewTriage({
        offer: conflictOffer,
        targetDatabaseContext: 'PRODUCTION_UI'
      });

      expect(triage.category).toBe('blocked');
      expect(triage.diagnosticKind).toBe('extraction_conflict');
    });

    it('summarizeBatchReviewTriage accurately aggregates deferred count alongside ready, needs_review, and blocked', () => {
      const offers: any[] = [
        {
          batchOfferKey: 'k1',
          sourceOfferId: '1',
          leafletId: 'l1',
          sourcePage: 1,
          titleEn: 'Fresh Apples 1kg',
          titleAr: 'تفاح طازج 1 كجم',
          category: 'grocery',
          brand: 'Produce',
          promoPrice: 5.95,
          sale_unit_type: 'kg',
          supermarketId: 'lulu_1',
          offerStartDate: '2026-11-20',
          offerEndDate: '2026-11-27',
          locationScope: 'national',
          status: 'extracted',
          confidence: 'high',
          warnings: [],
          blockingErrors: [],
          conflictCodes: [],
          quarantineReasons: []
        },
        {
          batchOfferKey: 'k2',
          sourceOfferId: '2',
          leafletId: 'l1',
          sourcePage: 1,
          titleEn: 'Sony Wireless Headphones',
          category: 'electronics',
          promoPrice: 199.00,
          status: 'extracted',
          confidence: 'high',
          warnings: [],
          blockingErrors: [],
          conflictCodes: [],
          quarantineReasons: []
        },
        {
          batchOfferKey: 'k3',
          sourceOfferId: '3',
          leafletId: 'l1',
          sourcePage: 1,
          titleEn: 'Promotional Banner',
          category: 'grocery',
          promoPrice: 0,
          status: 'extracted',
          confidence: 'high',
          warnings: [],
          blockingErrors: [],
          conflictCodes: [],
          quarantineReasons: []
        }
      ];

      const mockManifest = {
        batchId: 'test_b1',
        matchingDatabaseContext: 'PRODUCTION_UI',
        proposals: {
          k1: {
            batchOfferKey: 'k1',
            decision: 'temporary',
            temporaryId: 'temp_apples',
            matchedProductId: null,
            matchedProduct: null,
            confidence: 'high',
            validationIssues: []
          }
        },
        temporaryProducts: {
          temp_apples: {
            temporaryId: 'temp_apples',
            productNameEn: 'Fresh Apples',
            saleUnitType: 'kg'
          }
        }
      } as any;

      const summary = summarizeBatchReviewTriage({
        offers,
        manifest: mockManifest,
        targetDatabaseContext: 'PRODUCTION_UI'
      });

      expect(summary.total).toBe(3);
      expect(summary.readyCount).toBe(1);
      expect(summary.deferredCount).toBe(1); // 1 unpriced banner (non-grocery is not deferred)
      expect(summary.blockedCount).toBe(0);
      expect(summary.needsReviewCount).toBe(1); // non-grocery without matching proposal needs review
    });
  });

  describe('Quantity Consistency & Preflight Protection', () => {
    it('catches Hide&Seek Bourbon arithmetic contradiction (1 pack x 540g != 3240g total)', () => {
      const inconsistentOffer = {
        titleEn: 'Black Bourbon Chocolate',
        titleAr: 'بلاك بوربون بسكويت الشوكولاتة',
        sizeOrWeight: '6x540g',
        inner_pack_count: 1,
        each_size_value: 540,
        each_size_unit: 'g',
        total_content_value: 3240,
        total_content_unit: 'g',
        quantity_semantics: 'manufacturer_multipack',
        isOperatorModified: true
      };

      const result = validateOfferQuantityConsistency(inconsistentOffer);
      expect(result.isValid).toBe(false);
      expect(result.code).toBe('CONTRADICTORY_QUANTITY_FIELDS');
      expect(result.reason).toContain('inner_pack_count (1) * each_size_value (540g) = 540g, but total_content_value is 3240g');

      // Revalidation must flag this without mutating operator edits
      const reval = revalidateOfferItem({ item: inconsistentOffer });
      expect(reval.isValid).toBe(false);
      expect(reval.blockingErrors.some((e) => e.includes('Contradictory quantity fields'))).toBe(true);
      expect(inconsistentOffer.inner_pack_count).toBe(1); // not overwritten
      expect(inconsistentOffer.total_content_value).toBe(3240); // not overwritten
    });

    it('permits valid explicit assortments with unstated/null total content (Loacker Tortina Mini)', () => {
      const loackerOffer = {
        titleEn: 'Tortina Mini Original — Assorted',
        titleAr: 'تورتينا ميني — متنوع',
        inner_pack_count: 1,
        each_size_value: 90,
        each_size_unit: 'g',
        total_content_value: null,
        total_content_unit: 'g',
        assortment_status: 'explicit_assortment',
        quantity_semantics: 'retail_promo_quantity'
      };

      const result = validateOfferQuantityConsistency(loackerOffer);
      expect(result.isValid).toBe(true);
    });

    it('permits variable-weight goods (sale_unit_type = kg)', () => {
      const kgOffer = {
        titleEn: 'Fresh Beef Cubes per kg',
        titleAr: 'مكعبات لحم بقري طازج بالكيلو',
        sale_unit_type: 'kg',
        inner_pack_count: 1,
        each_size_value: 1,
        each_size_unit: 'kg',
        total_content_value: null
      };

      const result = validateOfferQuantityConsistency(kgOffer);
      expect(result.isValid).toBe(true);
    });

    it('permits consistent manufacturer multipacks (6x540g with pack 6)', () => {
      const validMultipack = {
        titleEn: 'Bourbon Biscuits 6x540g',
        inner_pack_count: 6,
        each_size_value: 540,
        each_size_unit: 'g',
        total_content_value: 3240,
        total_content_unit: 'g',
        quantity_semantics: 'manufacturer_multipack'
      };

      const result = validateOfferQuantityConsistency(validMultipack);
      expect(result.isValid).toBe(true);
    });
  });

  describe('Contextual Domain Classification: Kettle Chips vs Appliances', () => {
    it('classifies Kettle Cooked potato chips as grocery, avoiding false appliance classification', () => {
      const domain = detectItemDomainFromTitle(
        'Kettle Cooked Sea Salt',
        '1 حبة بليس 135 جم او جاست 150 جرام مشكل من اختياراتك'
      );
      expect(domain).toBe('grocery');
    });

    it('classifies electric kitchen water kettles as appliance', () => {
      const domain = detectItemDomainFromTitle(
        'Black+Decker Electric Kettle 1.7L',
        'بلاك اند ديكر غلاية كهربائية'
      );
      expect(domain).toBe('appliance');
    });

    it('classifies Kettle Cooked Jalapeno Chips as grocery', () => {
      const domain = detectItemDomainFromTitle(
        'Kettle Cooked Jalapeno Potato Chips 142g',
        'شيبس بطاطس كيتل كوكد'
      );
      expect(domain).toBe('grocery');
    });

    it('classifies non-food audio soundbar, fishing games, and doll houses correctly without false grocery trigger', () => {
      const soundbarDomain = detectItemDomainFromTitle(
        'Sony 5.1Channel Sarround Sound Bar HT-S20R',
        'سوني مكبر صوت ساوند بار',
        'electronics'
      );
      expect(soundbarDomain).toBe('electronics');

      const dollDomain = detectItemDomainFromTitle(
        'Sweet Doll House — Assorted',
        'بيت دمى حلو — متنوع',
        'other_non_grocery'
      );
      expect(dollDomain).toBe('other_non_grocery');

      const fishGameDomain = detectItemDomainFromTitle(
        'Fishing Game',
        'لعبة صيد السمك',
        'other_non_grocery'
      );
      expect(fishGameDomain).toBe('other_non_grocery');
    });
  });

  describe('Phase 2 Safe Non-Catalog Publication & Workload Reduction', () => {
    it('promotes generic unbranded commodity sold per kg into Ready (Phase B)', () => {
      const potatoOffer: any = {
        batchOfferKey: 'batch-test:leaflet-001:01:potato',
        sourceOfferId: 'potato-001',
        titleEn: 'Potato Saudi',
        titleAr: 'بطاطس سعودي',
        brand: null,
        brandEn: null,
        promoPrice: 1.95,
        originalPrice: 3.50,
        sale_unit_type: 'kg',
        supermarketId: 'lulu',
        locationScope: 'national',
        offerStartDate: '2026-11-20',
        offerEndDate: '2026-11-26',
        category: 'fresh_loose'
      };

      const proposal: any = {
        decision: 'unresolved',
        validationIssues: [{ code: 'UNKNOWN_BRAND', message: 'Brand identity is missing or unknown.' }]
      };

      const triage = classifyOfferReviewTriage({
        offer: potatoOffer,
        proposal,
        targetDatabaseContext: 'DEVELOPMENT_TEST'
      });

      expect(triage.category).toBe('ready');
      expect(triage.assessment.outcome).toBe('approved_non_catalog');
      expect(triage.assessment.isSafeForNonCatalogPublication).toBe(true);
      expect(triage.assessment.comparisonDisabled).toBe(true);
      expect(triage.assessment.perUnitPricing.basisEstablished).toBe(true);
      expect(triage.assessment.perUnitPricing.unitPrice).toBe(1.95);
      expect(triage.assessment.perUnitPricing.unitPriceUnit).toBe('kg');
    });

    it('promotes packaged grocery with valid price per piece but unknown net size into Ready (Phase C)', () => {
      const coffeeOffer: any = {
        batchOfferKey: 'batch-test:leaflet-001:04:nescafe-rtd',
        sourceOfferId: 'nescafe-004',
        titleEn: 'Ready to Drink Coffee — Assorted',
        titleAr: 'قهوة جاهزة للشرب — متنوع',
        brand: 'Nescafe',
        promoPrice: 6.99,
        originalPrice: 8.50,
        sale_unit_type: 'piece',
        sizeOrWeight: null,
        each_size_value: null,
        each_size_unit: null,
        total_content_value: null,
        total_content_unit: null,
        supermarketId: 'lulu',
        locationScope: 'national',
        offerStartDate: '2026-11-20',
        offerEndDate: '2026-11-26',
        category: 'grocery'
      };

      const proposal: any = {
        decision: 'unresolved',
        validationIssues: [{ code: 'MISSING_UNIT_SIZE', message: 'Net unit size/weight is missing.' }]
      };

      const triage = classifyOfferReviewTriage({
        offer: coffeeOffer,
        proposal,
        targetDatabaseContext: 'DEVELOPMENT_TEST'
      });

      expect(triage.category).toBe('ready');
      expect(triage.assessment.outcome).toBe('approved_non_catalog');
      expect(triage.assessment.isSafeForNonCatalogPublication).toBe(true);
      expect(triage.assessment.comparisonDisabled).toBe(true);
      expect(triage.assessment.perUnitPricing.basisEstablished).toBe(false);
      expect(triage.assessment.perUnitPricing.unitPrice).toBeNull();
    });

    it('retains ambiguous marinade in Needs Review without auto-promoting (Phase B guard)', () => {
      const marinatedFishOffer: any = {
        batchOfferKey: 'batch-test:leaflet-001:33:marinated-fish',
        sourceOfferId: 'fish-033',
        titleEn: 'Marinated Fish',
        titleAr: 'سمك متبل',
        brand: null,
        promoPrice: 24.95,
        sale_unit_type: 'piece',
        supermarketId: 'lulu',
        locationScope: 'national',
        offerStartDate: '2026-11-20',
        offerEndDate: '2026-11-26',
        category: 'grocery'
      };

      const proposal: any = {
        decision: 'unresolved',
        validationIssues: [
          { code: 'UNKNOWN_BRAND', message: 'Brand identity is missing or unknown.' },
          { code: 'AMBIGUOUS_UNSPECIFIED_MARINADE_OR_FLAVOR', message: 'Prepared/marinated/flavored product lacks distinguishing recipe.' }
        ]
      };

      const triage = classifyOfferReviewTriage({
        offer: marinatedFishOffer,
        proposal,
        targetDatabaseContext: 'DEVELOPMENT_TEST'
      });

      expect(triage.category).toBe('needs_review');
    });

    it('retains packaging semantics ambiguous in Needs Review (Phase C guard)', () => {
      const ambiguousPackOffer: any = {
        batchOfferKey: 'batch-test:leaflet-001:14:atta',
        sourceOfferId: 'atta-014',
        titleEn: 'Chakki Fresh Atta',
        titleAr: 'دقيق تشاكي طازج',
        brand: 'Finah',
        promoPrice: 8.99,
        sale_unit_type: 'piece',
        supermarketId: 'lulu',
        locationScope: 'national',
        offerStartDate: '2026-11-20',
        offerEndDate: '2026-11-26',
        category: 'grocery'
      };

      const proposal: any = {
        decision: 'unresolved',
        validationIssues: [
          { code: 'PACKAGING_SEMANTICS_AMBIGUOUS', message: 'Pack quantity vs promotional purchase quantity cannot be disambiguated.' }
        ]
      };

      const triage = classifyOfferReviewTriage({
        offer: ambiguousPackOffer,
        proposal,
        targetDatabaseContext: 'DEVELOPMENT_TEST'
      });

      expect(triage.category).toBe('needs_review');
    });

    it('retains slash-separated alternative titles in Needs Review (Phase C guard)', () => {
      const slashTitleOffer: any = {
        batchOfferKey: 'batch-test:leaflet-001:37:cheddar',
        sourceOfferId: 'cheddar-037',
        titleEn: 'Pilgrim Choice English Red /Mild Cheddar Cheese',
        titleAr: 'جبنة شيدر بيلجريم تشويس احمر / معتدل',
        brand: 'Pilgrim Choice',
        promoPrice: 19.95,
        sale_unit_type: 'piece',
        supermarketId: 'lulu',
        locationScope: 'national',
        offerStartDate: '2026-11-20',
        offerEndDate: '2026-11-26',
        category: 'grocery'
      };

      const proposal: any = {
        decision: 'unresolved',
        validationIssues: [
          { code: 'MULTI_OPTION_SLASH_TITLE', message: 'Slash-separated alternatives combine multiple distinct products.' }
        ]
      };

      const triage = classifyOfferReviewTriage({
        offer: slashTitleOffer,
        proposal,
        targetDatabaseContext: 'DEVELOPMENT_TEST'
      });

      expect(triage.category).toBe('needs_review');
    });

    it('strictly keeps contradictory quantity arithmetic blocked (Hide&Seek guard)', () => {
      const contradictoryOffer: any = {
        batchOfferKey: 'batch-test:leaflet-001:14:bourbon',
        sourceOfferId: 'bourbon-014',
        titleEn: 'Black Bourbon Chocolate',
        titleAr: 'بسكويت شوكولاتة بوربون',
        brand: 'Hide&Seek',
        promoPrice: 12.99,
        sale_unit_type: 'pack',
        sizeOrWeight: '6x540g',
        inner_pack_count: 1,
        each_size_value: 540,
        each_size_unit: 'g',
        total_content_value: 3240,
        total_content_unit: 'g',
        supermarketId: 'lulu',
        locationScope: 'national',
        offerStartDate: '2026-11-20',
        offerEndDate: '2026-11-26',
        category: 'grocery'
      };

      const triage = classifyOfferReviewTriage({
        offer: contradictoryOffer,
        targetDatabaseContext: 'DEVELOPMENT_TEST'
      });

      expect(triage.category).toBe('blocked');
      expect(triage.blockingReasons.some((r) => r.includes('Quantity conflict detected'))).toBe(true);
    });
  });
});
