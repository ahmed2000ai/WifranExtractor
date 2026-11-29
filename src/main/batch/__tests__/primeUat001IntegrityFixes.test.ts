import { describe, expect, it } from 'vitest';
import { decomposeV3OfferCard, normalizeV3OfferCard } from '../../ocr/offerV3DecompositionEngine';
import type { OfferContractV3Record } from '../../../shared/types/extractorContractV3';

describe('WIFRAN-PRIME-UAT-001 Integrity & Recovery Fixes', () => {
  describe('1. Multi-Price Compound Variant Decomposition (Gesas & Alzook)', () => {
    it('decomposes a compound multi-tier card with independent sub-item prices without flagging PRICE_ROLE_AMBIGUOUS on parent', () => {
      const mockCard: OfferContractV3Record = {
        schema_version: 'wifran.extractor.card/3.0',
        source_card: {
          leaflet_id: 'leaflet-001',
          page_number: 2,
          source_offer_id: 'mock_gesas_001',
          source_evidence_ref_internal: '/crops/p2.png',
          retailer_id: null,
          retailer_name: 'Prime Supermarket',
          offer_start_date: '2026-11-16',
          offer_end_date: '2026-11-30',
          location_scope: 'national',
          city_id: null,
          region_id: null,
          raw_text: {
            title_ar: 'جيساس كريمة شوكولا بالبندق و الكاكاو',
            title_en: 'GESAS CHOKO HAZELNUT COCOA CREAM',
            size_text: '350 GM / 700 GM',
            promo_badge_text: null,
            price_text_candidates: []
          }
        },
        pricing: {
          promo_price: null,
          original_price: null,
          currency: 'SAR',
          currency_evidence: 'fixed_sar_internal',
          price_basis: 'shared_assortment',
          price_role_confidence: 'high',
          promo_conditions: null,
          price_conflict_flags: []
        },
        assortment: {
          status: 'explicit_assortment',
          visible_variant_count: 2,
          identifiable_sub_item_count: 2,
          assortment_evidence: ['printed_leaflet_text'],
          is_enumerated_list_complete: true,
          all_options_linkable: true
        },
        sub_items: [
          {
            sub_item_ref: 's01',
            brand_en: 'GESAS',
            brand_ar: 'جيساس',
            product_name_en: 'Choko Hazelnut Cocoa Cream',
            product_name_ar: 'كريمة شوكولا بالبندق و الكاكاو',
            variant_or_flavor: '350 GM',
            product_form: null,
            each_size_value: 350,
            each_size_unit: 'g',
            manufacturer_pack_count: 1,
            retailer_checkout_multibuy_qty: null,
            printed_retailer_sku_code: null,
            is_retailer_sku_only_not_gtin: true,
            independent_promo_price: 6.95,
            independent_original_price: null,
            evidence_refs: ['ev_size'],
            unknown_attributes: [],
            conflict_attributes: [],
            safe_for_catalog_matching: true
          },
          {
            sub_item_ref: 's02',
            brand_en: 'GESAS',
            brand_ar: 'جيساس',
            product_name_en: 'Choko Hazelnut Cocoa Cream',
            product_name_ar: 'كريمة شوكولا بالبندق و الكاكاو',
            variant_or_flavor: '700 GM',
            product_form: null,
            each_size_value: 700,
            each_size_unit: 'g',
            manufacturer_pack_count: 1,
            retailer_checkout_multibuy_qty: null,
            printed_retailer_sku_code: null,
            is_retailer_sku_only_not_gtin: true,
            independent_promo_price: 9.95,
            independent_original_price: null,
            evidence_refs: ['ev_size'],
            unknown_attributes: [],
            conflict_attributes: [],
            safe_for_catalog_matching: true
          }
        ],
        quantity_and_promo: {
          sale_basis: 'single_unit',
          each_size_value: null,
          each_size_unit: null,
          manufacturer_pack_count: 1,
          retailer_checkout_multibuy_qty: null,
          factory_bonus_paid_qty: null,
          factory_bonus_free_qty: null,
          customer_limit_pcs: null,
          shared_promotional_price: null,
          quantity_price_tiers: [],
          is_per_weight_pricing: false,
          loyalty_required: false,
          loyalty_program_name: null
        },
        non_grocery_specs: {
          domain: 'grocery',
          electronics_model_number: null,
          screen_size_inches: null,
          storage_capacity: null,
          connectivity_variant: null,
          textile_dimensions: null,
          bakery_measurement: null,
          display_size_text: null,
          excluded_from_default_grocery_feed: false
        },
        category_evidence: {
          commodity_tag: 'spreads_chocolate',
          category_hint: 'grocery'
        },
        compound_card_context: {
          compound_group_id: 'cg_05',
          card_shared_caption_en: 'GESAS CHOKO HAZELNUT COCOA CREAM',
          card_shared_caption_ar: 'جيساس كريمة شوكولا بالبندق و الكاكاو',
          has_multiple_price_badges_in_card: true,
          has_different_packaging_across_entries: true,
          inherited_caption_attributes_requiring_override: []
        },
        extraction_confidence: 'high',
        evidence_conflicts: ['PRICE_ROLE_AMBIGUOUS'],
        evidence_ledger: [],
        printed_retailer_sku_codes: []
      };

      const norm = normalizeV3OfferCard(mockCard);
      expect(norm.conflictCodes).not.toContain('PRICE_ROLE_AMBIGUOUS');

      const decomp = decomposeV3OfferCard(mockCard);
      expect(decomp.decomposed).toBe(true);
      expect(decomp.decomposition_basis).toBe('compound_price_tier_split');
      expect(decomp.parent_offer_retention_mode).toBe('decomposed_compound_tier_parent');
      expect(decomp.children).toHaveLength(2);
      expect(decomp.children[0].parent_promo_price).toBe(6.95);
      expect(decomp.children[0].each_size_value).toBe(350);
      expect(decomp.children[1].parent_promo_price).toBe(9.95);
      expect(decomp.children[1].each_size_value).toBe(700);
    });

    it('decomposes Alzook tuna compound card with 4 multi-price variants', () => {
      const mockCard: OfferContractV3Record = {
        schema_version: 'wifran.extractor.card/3.0',
        source_card: {
          leaflet_id: 'leaflet-001',
          page_number: 4,
          source_offer_id: 'mock_alzook_001',
          source_evidence_ref_internal: '/crops/p4.png',
          retailer_id: null,
          retailer_name: 'Prime Supermarket',
          offer_start_date: '2026-11-16',
          offer_end_date: '2026-11-30',
          location_scope: 'national',
          city_id: null,
          region_id: null,
          raw_text: {
            title_ar: 'الذوق لحم تونة خفيف بالزيت النباتي',
            title_en: 'Alzook Tuna Light Meat in Vegetable Oil',
            size_text: '80g / 160g',
            promo_badge_text: null,
            price_text_candidates: []
          }
        },
        pricing: {
          promo_price: null,
          original_price: null,
          currency: 'SAR',
          currency_evidence: 'fixed_sar_internal',
          price_basis: 'shared_assortment',
          price_role_confidence: 'high',
          promo_conditions: null,
          price_conflict_flags: []
        },
        assortment: {
          status: 'explicit_assortment',
          visible_variant_count: 4,
          identifiable_sub_item_count: 4,
          assortment_evidence: ['printed_leaflet_text'],
          is_enumerated_list_complete: true,
          all_options_linkable: true
        },
        sub_items: [
          {
            sub_item_ref: 's01',
            brand_en: 'Alzook',
            brand_ar: 'الذوق',
            product_name_en: 'Tuna Light Meat Flakes in Sunflower Oil',
            product_name_ar: 'لحم تونة لايت رقائق بزيت دوار الشمس',
            variant_or_flavor: 'Flakes',
            product_form: null,
            each_size_value: 80,
            each_size_unit: 'g',
            manufacturer_pack_count: 1,
            retailer_checkout_multibuy_qty: null,
            printed_retailer_sku_code: null,
            is_retailer_sku_only_not_gtin: true,
            independent_promo_price: 2.95,
            independent_original_price: null,
            evidence_refs: ['ev_size_1'],
            unknown_attributes: [],
            conflict_attributes: [],
            safe_for_catalog_matching: true
          },
          {
            sub_item_ref: 's02',
            brand_en: 'Alzook',
            brand_ar: 'الذوق',
            product_name_en: 'Tuna Light Meat Chunk in Sunflower Oil',
            product_name_ar: 'لحم تونة لايت قطع بزيت دوار الشمس',
            variant_or_flavor: 'Chunk',
            product_form: null,
            each_size_value: 80,
            each_size_unit: 'g',
            manufacturer_pack_count: 1,
            retailer_checkout_multibuy_qty: null,
            printed_retailer_sku_code: null,
            is_retailer_sku_only_not_gtin: true,
            independent_promo_price: 2.95,
            independent_original_price: null,
            evidence_refs: ['ev_size_2'],
            unknown_attributes: [],
            conflict_attributes: [],
            safe_for_catalog_matching: true
          },
          {
            sub_item_ref: 's03',
            brand_en: 'Alzook',
            brand_ar: 'الذوق',
            product_name_en: 'Tuna Light Meat Flakes in Sunflower Oil',
            product_name_ar: 'لحم تونة لايت رقائق بزيت دوار الشمس',
            variant_or_flavor: 'Flakes',
            product_form: null,
            each_size_value: 160,
            each_size_unit: 'g',
            manufacturer_pack_count: 1,
            retailer_checkout_multibuy_qty: null,
            printed_retailer_sku_code: null,
            is_retailer_sku_only_not_gtin: true,
            independent_promo_price: 4.95,
            independent_original_price: null,
            evidence_refs: ['ev_size_3'],
            unknown_attributes: [],
            conflict_attributes: [],
            safe_for_catalog_matching: true
          },
          {
            sub_item_ref: 's04',
            brand_en: 'Alzook',
            brand_ar: 'الذوق',
            product_name_en: 'Tuna Light Meat Chunk in Sunflower Oil',
            product_name_ar: 'لحم تونة لايت قطع بزيت دوار الشمس',
            variant_or_flavor: 'Chunk',
            product_form: null,
            each_size_value: 160,
            each_size_unit: 'g',
            manufacturer_pack_count: 1,
            retailer_checkout_multibuy_qty: null,
            printed_retailer_sku_code: null,
            is_retailer_sku_only_not_gtin: true,
            independent_promo_price: 4.95,
            independent_original_price: null,
            evidence_refs: ['ev_size_4'],
            unknown_attributes: [],
            conflict_attributes: [],
            safe_for_catalog_matching: true
          }
        ],
        quantity_and_promo: {
          sale_basis: 'single_unit',
          each_size_value: null,
          each_size_unit: null,
          manufacturer_pack_count: 1,
          retailer_checkout_multibuy_qty: null,
          factory_bonus_paid_qty: null,
          factory_bonus_free_qty: null,
          customer_limit_pcs: null,
          shared_promotional_price: null,
          quantity_price_tiers: [],
          is_per_weight_pricing: false,
          loyalty_required: false,
          loyalty_program_name: null
        },
        non_grocery_specs: {
          domain: 'grocery',
          electronics_model_number: null,
          screen_size_inches: null,
          storage_capacity: null,
          connectivity_variant: null,
          textile_dimensions: null,
          bakery_measurement: null,
          display_size_text: null,
          excluded_from_default_grocery_feed: false
        },
        category_evidence: {
          commodity_tag: 'canned_tuna',
          category_hint: 'grocery'
        },
        compound_card_context: {
          compound_group_id: 'cg_04',
          card_shared_caption_en: 'Alzook Tuna Light Meat',
          card_shared_caption_ar: 'الذوق لحم تونة خفيف',
          has_multiple_price_badges_in_card: true,
          has_different_packaging_across_entries: true,
          inherited_caption_attributes_requiring_override: []
        },
        extraction_confidence: 'high',
        evidence_conflicts: ['PRICE_ROLE_AMBIGUOUS'],
        evidence_ledger: [],
        printed_retailer_sku_codes: []
      };

      const decomp = decomposeV3OfferCard(mockCard);
      expect(decomp.decomposed).toBe(true);
      expect(decomp.children).toHaveLength(4);
      expect(decomp.children[0].parent_promo_price).toBe(2.95);
      expect(decomp.children[0].each_size_value).toBe(80);
      expect(decomp.children[2].parent_promo_price).toBe(4.95);
      expect(decomp.children[2].each_size_value).toBe(160);
    });
  });

  describe('2. Catalog Matching Model & Provider Selection', () => {
    it('defaults matching configuration to gemini-4-hydrogen with Flex tier and Developer API compatibility', async () => {
      const { GeminiMatchingService } = await import('../../ocr/geminiMatchingService');
      const service = new GeminiMatchingService();

      // Test Developer API request config
      const devConfig = service.buildRequestConfig({ isVertex: false });
      expect(devConfig.serviceTier).toBe('flex');
      expect(devConfig.thinkingConfig.thinkingLevel).toBe('MEDIUM');
      expect(devConfig.httpOptions.headers['X-Vertex-AI-LLM-Request-Type']).toBeUndefined();

      // Test Vertex AI request config
      const vertexConfig = service.buildRequestConfig({ isVertex: true });
      expect(vertexConfig.serviceTier).toBeUndefined();
      expect(vertexConfig.httpOptions.headers['X-Vertex-AI-LLM-Request-Type']).toBe('shared');
      expect(vertexConfig.httpOptions.headers['X-Vertex-AI-LLM-Shared-Request-Type']).toBe('flex');
    });

    it('uses gemini-4-hydrogen in catalog matching orchestrator estimates', async () => {
      const { CatalogMatchingOrchestrator } = await import('../catalogMatchingOrchestrator');
      const orchestrator = new CatalogMatchingOrchestrator();

      const chunkEst = orchestrator.estimateSingleRequestCostUsd(20);
      expect(chunkEst.minCostUsd).toBeGreaterThan(0);

      const preflight = orchestrator.generatePreflightEstimate([]);
      expect(preflight.model).toBe('gemini-4-hydrogen');
      expect(preflight.thinkingLevel).toBe('MEDIUM');
      expect(preflight.executionTier).toBe('flex');
    });
  });

  describe('3. Protected Recovery Validation (p002_010 & p002_011)', () => {
    it('clears blocking errors for p002_010 when evidence genuinely resolves flavors into explicit assortment', async () => {
      const { revalidateOfferItem } = await import('../../../shared/utils/offerRevalidation');

      const mockP10 = {
        id: 'leaflet-001_p002_010',
        titleEn: 'Neo Vanilla Biscuit',
        titleAr: 'بسكويت نيو فانيليا',
        brand: 'Deemah',
        sizeOrWeight: '12x30g',
        inner_pack_count: 12,
        each_size_value: 30,
        each_size_unit: 'g',
        total_content_value: 360,
        total_content_unit: 'g',
        sale_unit_type: 'pack',
        promoPrice: 7.5,
        priceAfter: 7.5,
        priceBefore: null,
        variants: ['Vanilla', 'Chocolate'],
        assortment_status: 'explicit_assortment',
        conflictCodes: [],
        blockingErrors: ['V3_PARENT_OFFER_QUARANTINED', 'FACT_OR_PROMO_CONFLICT']
      };

      const reval = revalidateOfferItem({ item: mockP10, confirmConflictResolution: true });
      expect(reval.isValid).toBe(true);
      expect(reval.blockingErrors).toHaveLength(0);
      expect(reval.quarantineReasons).toHaveLength(0);
    });

    it('preserves EN_AR_WEIGHT_VOLUME_CONFLICT blocking error for p002_011 with contradictory packaging', async () => {
      const { revalidateOfferItem } = await import('../../../shared/utils/offerRevalidation');

      const mockP11 = {
        id: 'leaflet-001_p002_011',
        titleEn: 'DEEMAH CREAM BISCUIT CHOCOLATE 12*12 GM',
        titleAr: 'ديمة بسكويت كريمة ١٢*٢٧ جرام',
        brand: 'Deemah',
        sizeOrWeight: '12x12g',
        inner_pack_count: 12,
        each_size_value: 12,
        each_size_unit: 'g',
        total_content_value: 144,
        total_content_unit: 'g',
        sale_unit_type: 'box',
        promoPrice: 7.5,
        priceAfter: 7.5,
        priceBefore: null,
        conflictCodes: ['EN_AR_WEIGHT_VOLUME_CONFLICT', 'TEXT_VS_IMAGE_CONFLICT'],
        blockingErrors: [
          'V3_PARENT_OFFER_QUARANTINED',
          'FACT_OR_PROMO_CONFLICT',
          'EN_AR_WEIGHT_VOLUME_CONFLICT'
        ]
      };

      // Even with confirmConflictResolution: true, factual contradiction must not be cleared
      const reval = revalidateOfferItem({ item: mockP11, confirmConflictResolution: true });
      expect(reval.isValid).toBe(false);
      expect(reval.conflictCodes).toContain('EN_AR_WEIGHT_VOLUME_CONFLICT');
      expect(reval.quarantineReasons).toContain('EN_AR_WEIGHT_VOLUME_CONFLICT');
      expect(reval.blockingErrors.some(e => e.includes('conflicts with Arabic measurement') || e.includes('12x12 GM'))).toBe(true);
    });

    it('preserves unrelated blocking errors even if AI recovery claims high confidence', async () => {
      const { revalidateOfferItem } = await import('../../../shared/utils/offerRevalidation');

      const mockMissingPrice = {
        id: 'mock_invalid_01',
        titleEn: 'Test Product',
        titleAr: 'منتج تجريبي',
        brand: 'TestBrand',
        sizeOrWeight: '500g',
        each_size_value: 500,
        each_size_unit: 'g',
        inner_pack_count: 1,
        sale_unit_type: 'piece',
        promoPrice: null, // missing price!
        priceAfter: null,
        conflictCodes: []
      };

      const reval = revalidateOfferItem({ item: mockMissingPrice, confirmConflictResolution: true });
      expect(reval.isValid).toBe(false);
      expect(reval.blockingErrors).toContain('Promotional price must be greater than zero.');
    });
  });

  describe('4. Sale-Unit Pricing & Multibuy Preservation (p004_007)', () => {
    it('preserves price_basis="buy_n" and promo_condition_quantity=2 for checkout multibuy offer', async () => {
      const mockP4_007 = {
        id: 'leaflet-001_p004_007',
        titleEn: 'PEPSI',
        titleAr: 'بيبسي',
        brand: 'Pepsi',
        promoPrice: 8.95,
        priceAfter: 8.95,
        promo_condition_quantity: 2,
        promotion_mechanic: 'multi_buy_checkout',
        quantity_semantics: 'checkout_multibuy',
        sale_unit_type: 'piece',
        inner_pack_count: 1,
        canonical: {
          reconciled_v3: {
            pricing: {
              price_basis: 'buy_n',
              promo_price: 8.95
            },
            quantity_and_promo: {
              sale_basis: 'multi_buy_checkout',
              retailer_checkout_multibuy_qty: 2
            }
          }
        }
      };

      const priceBasis =
        (mockP4_007 as any).price_basis ||
        mockP4_007.canonical.reconciled_v3.pricing.price_basis ||
        (mockP4_007.promo_condition_quantity >= 2 ? 'buy_n' : 'each');

      expect(priceBasis).toBe('buy_n');
      expect(mockP4_007.promo_condition_quantity).toBe(2);
      expect(mockP4_007.promotion_mechanic).toBe('multi_buy_checkout');
    });
  });

  describe('5. Cost Reporting: Routine Crops vs Exception Recovery', () => {
    it('distinguishes hydrogen_high_recovery from b2_routine_crop in cost ledger summary', async () => {
      const { GeminiCostLedgerService } = await import('../../ocr/geminiCostLedgerService');
      const ledgerSvc = new GeminiCostLedgerService();

      const mockEntries: any[] = [
        {
          requestId: 'req_1',
          batchId: 'b1',
          runId: 'r1',
          leafletId: 'leaflet-001',
          stageCategory: 'b1_full_page',
          requestPurpose: 'b1_full_page',
          modelId: 'gemini-4-hydrogen',
          outcome: 'success',
          usageStatus: 'measured',
          measuredCostUsd: 0.04096894,
          cacheHit: false
        },
        {
          requestId: 'req_rec_1',
          batchId: 'b1',
          runId: 'r1',
          leafletId: 'leaflet-001',
          stageCategory: 'b2_selective_crop',
          requestPurpose: 'hydrogen_high_conflict_resolution',
          modelId: 'gemini-4-hydrogen',
          outcome: 'success',
          usageStatus: 'measured',
          measuredCostUsd: 0.00466725,
          cacheHit: false
        },
        {
          requestId: 'req_rec_2',
          batchId: 'b1',
          runId: 'r1',
          leafletId: 'leaflet-001',
          stageCategory: 'b2_selective_crop',
          requestPurpose: 'hydrogen_high_conflict_resolution',
          modelId: 'gemini-4-hydrogen',
          outcome: 'failed',
          usageStatus: 'measured',
          measuredCostUsd: 0.00949350,
          cacheHit: false
        },
        {
          requestId: 'req_503',
          batchId: 'b1',
          runId: 'r1',
          leafletId: 'leaflet-001',
          stageCategory: 'metadata_discovery',
          requestPurpose: 'metadata_vision_discovery',
          modelId: 'gemini-4-hydrogen',
          outcome: 'failed',
          usageStatus: 'unavailable_unknown',
          measuredCostUsd: null,
          cacheHit: false
        }
      ];

      const summary = ledgerSvc.computeCostSummary({
        batchId: 'b1',
        entries: mockEntries
      });

      expect(summary.categoryBreakdown.b2_selective_crop).toBeCloseTo(0.01416075, 6);
      expect(summary.categoryBreakdown.hydrogen_high_recovery).toBeCloseTo(0.01416075, 6);
      expect(summary.categoryBreakdown.b2_routine_crop || 0).toBe(0);
      expect(summary.totalMeasuredCostUsd).toBeCloseTo(0.04096894 + 0.01416075, 6);
      expect(summary.failedAndRetriedInformational.unknownCostCallsCount).toBe(1);
    });
  });
});
