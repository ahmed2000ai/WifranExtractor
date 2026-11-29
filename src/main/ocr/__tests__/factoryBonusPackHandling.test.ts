import { describe, it, expect } from 'vitest';
import {
  decomposeV3OfferCard,
  normalizeV3OfferCard,
  evaluateFactoryBonusPackConsistency
} from '../offerV3DecompositionEngine';
import { adaptV3DecompositionToOfflineMatching } from '../../db/v3MatchingInputAdapter';
import type { OfferContractV3Record } from '../../../shared/types/extractorContractV3';

function createMockCard(overrides: Partial<OfferContractV3Record> = {}): OfferContractV3Record {
  return {
    schema_version: 'wifran.extractor.card/3.0',
    source_card: {
      leaflet_id: 'test_leaflet_001',
      page_number: 1,
      source_offer_id: 'test_card_001',
      source_evidence_ref_internal: null,
      retailer_id: 'retailer_001',
      retailer_name: 'Supermarket Test',
      offer_start_date: '2026-11-20',
      offer_end_date: '2026-11-26',
      location_scope: 'national',
      city_id: null,
      region_id: null,
      raw_text: {
        title_en: 'Test Product 5+1 Free',
        title_ar: 'منتج تجريبي ٥ + ١ مجانا',
        size_text: '100g 5+1 Free',
        price_text_candidates: ['25.00'],
        promo_badge_text: '5+1 Free'
      }
    },
    pricing: {
      promo_price: 25.0,
      original_price: 30.0,
      currency: 'SAR',
      currency_evidence: 'printed_sar',
      price_basis: 'per_pack',
      price_role_confidence: 'high',
      promo_conditions: null,
      price_conflict_flags: []
    },
    quantity_and_promo: {
      sale_basis: 'factory_bonus_pack',
      each_size_value: 100,
      each_size_unit: 'g',
      manufacturer_pack_count: 6,
      retailer_checkout_multibuy_qty: null,
      factory_bonus_paid_qty: 5,
      factory_bonus_free_qty: 1,
      customer_limit_pcs: null,
      shared_promotional_price: null,
      quantity_price_tiers: [],
      is_per_weight_pricing: false,
      loyalty_required: false,
      loyalty_program_name: null
    },
    assortment: {
      status: 'confirmed_single_sku',
      visible_variant_count: 1,
      identifiable_sub_item_count: 1,
      assortment_evidence: ['multi_pack_image'],
      is_enumerated_list_complete: true,
      all_options_linkable: true
    },
    sub_items: [
      {
        sub_item_ref: '1',
        brand_en: 'TestBrand',
        brand_ar: 'علامة تجارية',
        product_name_en: 'Soap',
        product_name_ar: 'صابون',
        variant_or_flavor: null,
        product_form: 'bar',
        each_size_value: 100,
        each_size_unit: 'g',
        manufacturer_pack_count: 6,
        retailer_checkout_multibuy_qty: null,
        printed_retailer_sku_code: null,
        is_retailer_sku_only_not_gtin: true,
        independent_promo_price: null,
        independent_original_price: null,
        evidence_refs: ['ev_size_01'],
        unknown_attributes: [],
        conflict_attributes: [],
        safe_for_catalog_matching: true
      }
    ],
    evidence_ledger: [
      {
        evidence_id: 'ev_size_01',
        target_field: 'quantity_and_promo.each_size_value',
        evidence_type: 'printed_leaflet_text',
        extracted_value: '100g 5+1 Free',
        original_source_evidence: '100g 5+1 Free',
        normalized_value: 100,
        confidence: 'high',
        source_ref_internal: null,
        operator_correction: null
      }
    ],
    category_evidence: {
      category_hint: 'personal_care',
      commodity_tag: 'soap'
    },
    evidence_conflicts: [],
    printed_retailer_sku_codes: [],
    non_grocery_specs: {
      domain: 'personal_care',
      excluded_from_default_grocery_feed: false
    },
    compound_card_context: {
      compound_group_id: null,
      card_shared_caption_en: null,
      card_shared_caption_ar: null,
      has_multiple_price_badges_in_card: false,
      has_different_packaging_across_entries: false,
      inherited_caption_attributes_requiring_override: []
    },
    extraction_confidence: 'high',
    ...overrides
  };
}

describe('Factory Bonus Pack Consistency & Downstream Handling', () => {
  describe('Homogeneous Factory Bonus Packs', () => {
    it('accepts valid homogeneous bonus pack where paid + free === mfgPack', () => {
      const card = createMockCard();
      const consistency = evaluateFactoryBonusPackConsistency(card, 6, '5+1 Free 100g');
      expect(consistency.isValid).toBe(true);
      expect(consistency.isHeterogeneous).toBe(false);

      const norm = normalizeV3OfferCard(card);
      expect(norm.conflictCodes).not.toContain('PROMO_QTY_VS_MFG_PACK_CONFLICT');

      const decomp = decomposeV3OfferCard(card);
      expect(decomp.decomposed).toBe(false);
      expect(decomp.parent_offer_retention_mode).toBe('unsplit_single_sku');
      expect(decomp.children).toHaveLength(0);
    });

    it('rejects homogeneous bonus pack arithmetic mismatch (e.g. 5+1 with mfgPack=5)', () => {
      const card = createMockCard({
        quantity_and_promo: {
          ...createMockCard().quantity_and_promo,
          manufacturer_pack_count: 5,
          factory_bonus_paid_qty: 5,
          factory_bonus_free_qty: 1
        }
      });
      const consistency = evaluateFactoryBonusPackConsistency(card, 5, '5+1 Free 100g');
      expect(consistency.isValid).toBe(false);
      expect(consistency.isHeterogeneous).toBe(false);

      const norm = normalizeV3OfferCard(card);
      expect(norm.conflictCodes).toContain('PROMO_QTY_VS_MFG_PACK_CONFLICT');

      const decomp = decomposeV3OfferCard(card);
      expect(decomp.parent_offer_retention_mode).toBe('quarantined_do_not_publish');
    });

    it('rejects bonus pack claim without bonus pack packaging or text evidence', () => {
      const card = createMockCard({
        source_card: {
          ...createMockCard().source_card,
          raw_text: {
            title_en: 'Standard Soap Pack',
            title_ar: 'صابون',
            size_text: '6x100g',
            price_text_candidates: ['25.00'],
            promo_badge_text: null
          }
        },
        evidence_ledger: [
          {
            evidence_id: 'ev_size_01',
            target_field: 'quantity_and_promo.each_size_value',
            evidence_type: 'printed_leaflet_text',
            extracted_value: '6x100g',
            original_source_evidence: '6x100g',
            normalized_value: 100,
            confidence: 'high',
            source_ref_internal: null,
            operator_correction: null
          }
        ]
      });
      const consistency = evaluateFactoryBonusPackConsistency(card, 6, 'Standard Soap Pack 6x100g');
      expect(consistency.isValid).toBe(false);
      expect(consistency.notes[0]).toContain('requires non-checkout source packaging evidence');
    });
  });

  describe('Heterogeneous Factory Bonus Packs (Lulu L07 Pattern)', () => {
    function createHeterogeneousL07Card(): OfferContractV3Record {
      return createMockCard({
        source_card: {
          ...createMockCard().source_card,
          raw_text: {
            title_en: 'Afia Corn Oil 1.5L 2s + Tuna 90g',
            title_ar: 'عافية زيت الذرة ١,٥ لتر × ٢ + تونا ٩٠ جرام',
            size_text: '1.5L 2s + Tuna 90g',
            price_text_candidates: ['44.99'],
            promo_badge_text: null
          }
        },
        pricing: {
          promo_price: 44.99,
          original_price: null,
          currency: 'SAR',
          currency_evidence: 'printed_sar',
          price_basis: 'per_pack',
          price_role_confidence: 'high',
          promo_conditions: null,
          price_conflict_flags: []
        },
        quantity_and_promo: {
          sale_basis: 'factory_bonus_pack',
          each_size_value: 1.5,
          each_size_unit: 'l',
          manufacturer_pack_count: 2,
          retailer_checkout_multibuy_qty: null,
          factory_bonus_paid_qty: 2,
          factory_bonus_free_qty: 1,
          customer_limit_pcs: null,
          shared_promotional_price: null,
          quantity_price_tiers: [],
          is_per_weight_pricing: false,
          loyalty_required: false,
          loyalty_program_name: null
        },
        sub_items: [
          {
            sub_item_ref: '1',
            brand_en: 'Afia',
            brand_ar: 'عافية',
            product_name_en: 'Corn Oil',
            product_name_ar: 'زيت الذرة',
            variant_or_flavor: null,
            product_form: null,
            each_size_value: 1.5,
            each_size_unit: 'l',
            manufacturer_pack_count: 2,
            retailer_checkout_multibuy_qty: null,
            printed_retailer_sku_code: null,
            is_retailer_sku_only_not_gtin: true,
            independent_promo_price: null,
            independent_original_price: null,
            evidence_refs: ['ev_size_01'],
            unknown_attributes: [],
            conflict_attributes: [],
            safe_for_catalog_matching: true
          },
          {
            sub_item_ref: '2',
            brand_en: 'Afia',
            brand_ar: 'عافية',
            product_name_en: 'Tuna',
            product_name_ar: 'تونا',
            variant_or_flavor: null,
            product_form: null,
            each_size_value: 90,
            each_size_unit: 'g',
            manufacturer_pack_count: 1,
            retailer_checkout_multibuy_qty: null,
            printed_retailer_sku_code: null,
            is_retailer_sku_only_not_gtin: true,
            independent_promo_price: null,
            independent_original_price: null,
            evidence_refs: ['ev_size_01'],
            unknown_attributes: [],
            conflict_attributes: [],
            safe_for_catalog_matching: true
          }
        ],
        evidence_ledger: [
          {
            evidence_id: 'ev_size_01',
            target_field: 'quantity_and_promo.each_size_value',
            evidence_type: 'printed_leaflet_text',
            extracted_value: '1.5L 2s + Tuna 90g',
            original_source_evidence: '1.5L 2s + Tuna 90g',
            normalized_value: 1.5,
            confidence: 'high',
            source_ref_internal: null,
            operator_correction: null
          }
        ],
        category_evidence: {
          category_hint: 'food_pantry',
          commodity_tag: 'cooking_oil'
        },
        non_grocery_specs: {
          domain: 'grocery',
          excluded_from_default_grocery_feed: false
        }
      });
    }

    it('correctly validates heterogeneous bonus pack without raising PROMO_QTY_VS_MFG_PACK_CONFLICT', () => {
      const card = createHeterogeneousL07Card();
      const consistency = evaluateFactoryBonusPackConsistency(
        card,
        2,
        'Afia Corn Oil 1.5L 2s + Tuna 90g'
      );
      expect(consistency.isValid).toBe(true);
      expect(consistency.isHeterogeneous).toBe(true);

      const norm = normalizeV3OfferCard(card);
      expect(norm.conflictCodes).not.toContain('PROMO_QTY_VS_MFG_PACK_CONFLICT');
    });

    it('preserves combined offer as unsplit_single_sku without fabricating child offers', () => {
      const card = createHeterogeneousL07Card();
      const decomp = decomposeV3OfferCard(card);
      expect(decomp.decomposed).toBe(false);
      expect(decomp.parent_offer_retention_mode).toBe('unsplit_single_sku');
      expect(decomp.children).toHaveLength(0);
      expect(decomp.conflict_codes).toHaveLength(0);
    });

    it('suppresses per-unit price and disables comparison for mixed-product bundles', () => {
      const card = createHeterogeneousL07Card();
      const decomp = decomposeV3OfferCard(card);
      // Test without approval: eligible for non-catalog publication but pending operator review
      const pendingAdapted = adaptV3DecompositionToOfflineMatching(decomp, {
        batchId: 'test_batch',
        publicationReferenceDateIso: '2026-11-22'
      });
      expect(pendingAdapted.parentPublicationAssessment.outcome).toBe('quarantined');
      expect(pendingAdapted.parentPublicationAssessment.isEligibleForNonCatalogPublication).toBe(true);
      expect(pendingAdapted.parentPublicationAssessment.quarantineReasons).toHaveLength(0);
      expect(pendingAdapted.parentPublicationAssessment.correctionReasons).toContain('OPERATOR_NON_CATALOG_APPROVAL_REQUIRED');

      // Test with operator approval: cleanly approved with null unit price and comparison disabled
      const approvedAdapted = adaptV3DecompositionToOfflineMatching(decomp, {
        batchId: 'test_batch',
        publicationReferenceDateIso: '2026-11-22',
        nonCatalogApproval: {
          batchOfferKey: 'test_batch:test_leaflet_001:p1:test_card_001',
          decision: 'approved',
          category: 'valid_grocery_unresolved_sku',
          updatedAt: '2026-11-22T00:00:00Z'
        }
      });
      expect(approvedAdapted.parentPublicationAssessment.outcome).toBe('approved_non_catalog');
      expect(approvedAdapted.parentPublicationAssessment.isEligibleForNonCatalogPublication).toBe(true);
      expect(approvedAdapted.parentPublicationAssessment.quarantineReasons).toHaveLength(0);
      // Unit price must be null to prevent misleading 15.00 SAR/L calculation
      expect(approvedAdapted.parentPublicationAssessment.perUnitPricing.unitPrice).toBeNull();
      expect(approvedAdapted.parentPublicationAssessment.perUnitPricing.basisEstablished).toBe(false);
      expect(approvedAdapted.parentPublicationAssessment.comparisonDisabled).toBe(true);
    });

    it('rejects heterogeneous bundle where primary product pack does not match paid quantity', () => {
      const card = createHeterogeneousL07Card();
      card.sub_items[0].manufacturer_pack_count = 3; // primary item has 3, but paid is 2
      const consistency = evaluateFactoryBonusPackConsistency(
        card,
        2,
        'Afia Corn Oil 1.5L 2s + Tuna 90g'
      );
      expect(consistency.isValid).toBe(false);
      expect(consistency.isHeterogeneous).toBe(true);
      expect(consistency.notes[0]).toContain('primary pack count');

      const norm = normalizeV3OfferCard(card);
      expect(norm.conflictCodes).toContain('PROMO_QTY_VS_MFG_PACK_CONFLICT');
    });

    it('rejects heterogeneous bundle where bonus sub-items count does not match free quantity', () => {
      const card = createHeterogeneousL07Card();
      card.sub_items[1].manufacturer_pack_count = 2; // bonus tuna has 2, but free is 1
      const consistency = evaluateFactoryBonusPackConsistency(
        card,
        2,
        'Afia Corn Oil 1.5L 2s + Tuna 90g'
      );
      expect(consistency.isValid).toBe(false);
      expect(consistency.isHeterogeneous).toBe(true);
      expect(consistency.notes[0]).toContain('bonus items count');

      const norm = normalizeV3OfferCard(card);
      expect(norm.conflictCodes).toContain('PROMO_QTY_VS_MFG_PACK_CONFLICT');
    });

    it('rejects heterogeneous bundle if sub-items carry independent prices', () => {
      const card = createHeterogeneousL07Card();
      card.sub_items[1].independent_promo_price = 5.0; // tuna given independent price
      const consistency = evaluateFactoryBonusPackConsistency(
        card,
        2,
        'Afia Corn Oil 1.5L 2s + Tuna 90g'
      );
      expect(consistency.isValid).toBe(false);
      expect(consistency.isHeterogeneous).toBe(true);
      expect(consistency.notes[0]).toContain('contains independent prices');
    });

    it('retains quarantine if an unrelated factual conflict (e.g. EN/AR weight conflict) is present', () => {
      const card = createHeterogeneousL07Card();
      card.source_card.raw_text.title_en = 'Afia Corn Oil 1.5L 2s + Tuna 90g';
      card.source_card.raw_text.title_ar = 'عافية زيت الذرة ٥ لتر × ٢ + تونا ٩٠ جرام'; // Conflicting 5L vs 1.5L

      const decomp = decomposeV3OfferCard(card);
      expect(decomp.conflict_codes).toContain('EN_AR_WEIGHT_VOLUME_CONFLICT');

      const adapted = adaptV3DecompositionToOfflineMatching(decomp, {
        batchId: 'test_batch',
        publicationReferenceDateIso: '2026-11-22'
      });
      // Invariant must enforce quarantine due to factual conflict
      expect(adapted.parentPublicationAssessment.outcome).toBe('quarantined');
      expect(adapted.parentPublicationAssessment.isEligibleForNonCatalogPublication).toBe(false);
      expect(adapted.parentPublicationAssessment.quarantineReasons).toContain('EN_AR_WEIGHT_VOLUME_CONFLICT');
    });
  });
});
