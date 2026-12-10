import { describe, expect, it, vi } from 'vitest'
import {
  ensureCoreCatalogSeeded,
  loadReferenceDataBundle
} from '../referenceDataService'
import { assessSchemaCompatibility } from '../schemaCompatibilityService'
import { revalidateOfferItem } from '../../../shared/utils/offerRevalidation'
import { validateOfferQuantityConsistency } from '../../../shared/utils/quantityConsistency'
import { assessOfferPublicationOutcome } from '../../../shared/utils/nonCatalogPublicationPolicy'
import { classifyOfferReviewTriage } from '../../../shared/utils/reviewTriageClassifier'
import { BatchOrchestrationService } from '../../batch/batchOrchestrationService'
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction'
import type { MatchingProposal } from '../../../shared/types/catalogMatching'

function makeUnifiedOffer(overrides: Partial<UnifiedBatchOffer> & Record<string, any> = {}): UnifiedBatchOffer {
  return {
    batchOfferKey: 'batch-wpr009d:leaflet-002:1:leaflet-002_p001_001',
    leafletId: 'leaflet-002',
    sourcePage: 1,
    sourceOfferId: 'leaflet-002_p001_001',
    sourceFileName: 'hyper-panda.pdf',
    supermarketId: 'c2cc16c2-0001-4444-b000-c00000000001',
    supermarketName: 'Panda',
    locationScope: 'national',
    locationLabel: 'National — Saudi Arabia',
    cityId: null,
    regionId: null,
    offerStartDate: '2026-12-09',
    offerEndDate: '2026-12-15',
    metadataVerified: true,
    metadataStatus: 'operator_verified',
    titleEn: 'Sample Grocery Item',
    titleAr: 'منتج غذائي تجريبي',
    brandEn: 'TestBrand',
    brandAr: 'تست براند',
    brand: 'TestBrand',
    variantOrFlavor: null,
    sizeOrWeight: '500g',
    promoPrice: 15.99,
    originalPrice: 20.99,
    currency: 'SAR',
    promoNotes: null,
    inner_pack_count: 1,
    each_size_value: 500,
    each_size_unit: 'g',
    total_content_value: 500,
    total_content_unit: 'g',
    sale_unit_type: 'pack',
    assortment_status: 'confirmed_single_sku',
    conflictCodes: [],
    quarantineReasons: [],
    blockingErrors: [],
    warnings: [],
    status: 'extracted',
    confidence: 'high',
    category: 'grocery',
    publicationState: null,
    canonical: {},
    ...overrides
  } as UnifiedBatchOffer
}

function makeFakeSupabase(tableResponses: Record<string, { data: any; error: any }>) {
  return {
    from(table: string) {
      const resp = tableResponses[table] || { data: [], error: null }
      const chain: any = {
        select: () => chain,
        eq: () => chain,
        not: () => chain,
        order: () => chain,
        limit: () => Promise.resolve(resp),
        then: (resolve: any, reject: any) => Promise.resolve(resp).then(resolve, reject)
      }
      return chain
    }
  } as any
}

function makeNormalized028PgClient(rpcBehavior: 'bad_taxonomy' | 'throws') {
  const offerCols = [
    { column_name: 'source_id', is_nullable: 'NO' },
    { column_name: 'source_offer_id', is_nullable: 'NO' },
    { column_name: 'source_offer_anchor', is_nullable: 'NO' },
    { column_name: 'last_publish_operation_id', is_nullable: 'YES' },
    { column_name: 'price_basis', is_nullable: 'NO' },
    { column_name: 'sale_unit_type', is_nullable: 'NO' },
    { column_name: 'inner_pack_count', is_nullable: 'YES' },
    { column_name: 'each_size_value', is_nullable: 'YES' },
    { column_name: 'each_size_unit', is_nullable: 'YES' },
    { column_name: 'is_indivisible_sale_unit', is_nullable: 'NO' },
    { column_name: 'assortment_status', is_nullable: 'NO' },
    { column_name: 'loyalty_requirement', is_nullable: 'YES' },
    { column_name: 'factory_bonus_extra_value', is_nullable: 'YES' },
    { column_name: 'is_uniform_size_across_variants', is_nullable: 'YES' },
    { column_name: 'exception_category_id', is_nullable: 'YES' },
    { column_name: 'exception_brand_id', is_nullable: 'YES' },
    { column_name: 'original_price_basis', is_nullable: 'YES' }
  ]
  const srcCols = [
    { column_name: 'source_document_id', is_nullable: 'NO' },
    { column_name: 'pdf_sha256', is_nullable: 'YES' },
    { column_name: 'supermarket_id', is_nullable: 'NO' }
  ]
  const viewCols = [
    'id',
    'source_offer_id',
    'supermarket_id',
    'offer_price',
    'price_basis',
    'exact_identity_status',
    'scoped_assessments',
    'offer_start_date',
    'offer_end_date',
    'source_id',
    'retailer_checkout_multibuy_qty',
    'factory_bonus_paid_qty',
    'factory_bonus_free_qty',
    'effective_price_per_retail_unit',
    'comparison_unit_price',
    'comparison_denominator_qty',
    'comparison_denominator_unit',
    'comparison_denominator_basis',
    'approved_primary_image_id',
    'original_price_basis'
  ].map((column_name) => ({ column_name }))

  return {
    async query(sql: string) {
      if (sql.includes('FROM information_schema.tables')) {
        return {
          rows: [
            'supermarkets',
            'products',
            'offers',
            'product_images',
            'offer_display_images',
            'offer_sources',
            'publication_operations',
            'publication_journal_mutations',
            'publication_duplicate_skips',
            'publication_storage_operations'
          ].map((table_name) => ({ table_name }))
        }
      }
      if (sql.includes("FROM information_schema.columns") && sql.includes("table_name = 'offers'")) {
        return { rows: offerCols }
      }
      if (sql.includes("FROM information_schema.columns") && sql.includes("table_name = 'offer_sources'")) {
        return { rows: srcCols }
      }
      if (sql.includes("FROM information_schema.columns") && sql.includes("table_name = 'products'")) {
        return { rows: [] }
      }
      if (sql.includes("FROM information_schema.columns") && sql.includes("table_name = 'v_consumer_offers'")) {
        return { rows: viewCols }
      }
      if (sql.includes('FROM pg_indexes')) {
        return { rows: [{ indexname: 'offers_source_offer_id_key', indexdef: 'CREATE UNIQUE INDEX ... (source_offer_id)' }] }
      }
      if (sql.includes('FROM information_schema.views')) {
        return { rows: [{ table_name: 'v_consumer_offers' }] }
      }
      if (sql.includes('FROM information_schema.routines')) {
        return { rows: [{ routine_name: 'check_wifran_schema_readiness' }] }
      }
      if (sql.includes('SELECT public.check_wifran_schema_readiness()')) {
        if (rpcBehavior === 'throws') {
          throw new Error('permission denied for function check_wifran_schema_readiness')
        }
        return {
          rows: [
            {
              out: {
                schema_era: 'wpr_007f_normalized_028',
                has_clean_taxonomy_v1: false,
                has_parent_offer_sources: true,
                has_system_runtime_state: true,
                has_consumer_views_and_rpc: true,
                has_offers_source_unique_idx: true,
                has_publication_journal_tables: true,
                has_nullable_loyalty_inheritance: true,
                has_positive_image_rights_policy: true,
                anon_revoked_from_internal_tables: true,
                has_derived_authoritative_pricing: true,
                legacy_tables_and_columns_retired: true,
                has_single_source_of_truth_catalog: true
              }
            }
          ]
        }
      }
      return { rows: [] }
    }
  } as any
}

describe('WPR-009D — Reference Integrity, Readiness, Eligibility & Year Safeguards', () => {
  describe('1. Live reference-data loading and no runtime seeding', () => {
    it('loads authoritative live reference tables without calling ensureCoreCatalogSeeded or returning legacy null-taxonomy rows', async () => {
      const upsertSpy = vi.fn()
      const liveRows = {
        supermarkets: {
          data: [
            { id: 'sm-1', name_en: 'Panda', name_ar: 'بنده', slug: 'panda', is_active: true }
          ],
          error: null
        },
        cities: {
          data: [
            { id: 'c-1', name_en: 'Jeddah', name_ar: 'جدة', slug: 'jeddah', region_id: 'r-1', is_active: true }
          ],
          error: null
        },
        regions: {
          data: [
            { id: 'r-1', name_en: 'Western Region', name_ar: 'المنطقة الغربية', slug: 'western', is_active: true }
          ],
          error: null
        },
        supermarket_regions: {
          data: [{ supermarket_id: 'sm-1', region_id: 'r-1' }],
          error: null
        },
        categories: {
          data: [
            {
              id: 'tax-1',
              taxonomy_id: 'CAT-0001-001',
              name_en: 'Eggs',
              name_ar: 'بيض',
              slug: 'eggs',
              parent_id: null,
              is_active: true
            },
            {
              id: 'legacy-1',
              taxonomy_id: null,
              name_en: 'Legacy Root',
              name_ar: 'قديم',
              slug: 'legacy',
              parent_id: null,
              is_active: true
            }
          ],
          error: null
        },
        units: {
          data: [{ id: 'u-1', name: 'g', symbol: 'g' }],
          error: null
        },
        brands: { data: [], error: null }
      }

      const supabase = {
        from(table: string) {
          const resp = (liveRows as any)[table] || { data: [], error: null }
          const chain: any = {
            upsert: upsertSpy,
            insert: upsertSpy,
            select: () => chain,
            eq: () => chain,
            not: (_col: string, _op: string, _val: any) => {
              if (table === 'categories') {
                return {
                  ...chain,
                  order: () =>
                    Promise.resolve({
                      data: resp.data.filter((c: any) => c.taxonomy_id !== null),
                      error: null
                    })
                }
              }
              return chain
            },
            order: () => Promise.resolve(resp)
          }
          return chain
        }
      } as any

      const seedResult = await ensureCoreCatalogSeeded(supabase)
      expect(seedResult.seeded).toBe(false)
      expect(upsertSpy).not.toHaveBeenCalled()

      const b1 = await loadReferenceDataBundle(supabase)
      const b2 = await loadReferenceDataBundle(supabase)
      expect(b1.categories).toHaveLength(1)
      expect((b1.categories[0] as any).taxonomy_id).toBe('CAT-0001-001')
      expect(b2.categories).toEqual(b1.categories)
      expect(upsertSpy).not.toHaveBeenCalled()
    })

    it('fails closed when a required live reference-data read fails instead of substituting hardcoded MASTER_* fixtures', async () => {
      const failingSupabase = makeFakeSupabase({
        supermarkets: { data: null, error: { message: 'connection refused' } },
        cities: { data: [], error: null },
        regions: { data: [], error: null },
        supermarket_regions: { data: [], error: null },
        categories: { data: [], error: null },
        units: { data: [], error: null },
        brands: { data: [], error: null }
      })
      await expect(loadReferenceDataBundle(failingSupabase)).rejects.toThrow(/REFERENCE_LOAD_FAILED/i)
    })
  })

  describe('2. Schema readiness fail-closed & clean remediation messages', () => {
    it('fails closed with specific check remediation without misleading Migrations 009 & 010 messages', async () => {
      const report = await assessSchemaCompatibility({
        context: 'PRODUCTION_UI',
        pgClient: makeNormalized028PgClient('bad_taxonomy'),
        allowIsolatedTestDb: false
      })
      expect(report.compatible).toBe(false)
      expect(report.blockingReasons.some((r) => /has_clean_taxonomy_v1=false/.test(r))).toBe(true)
      expect(report.blockingReasons.join('\n')).not.toMatch(/Migrations 009\s*&\s*010/i)
    })

    it('fails closed when check_wifran_schema_readiness RPC query throws in Migration 028 era', async () => {
      const report = await assessSchemaCompatibility({
        context: 'PRODUCTION_UI',
        pgClient: makeNormalized028PgClient('throws'),
        allowIsolatedTestDb: false
      })
      expect(report.compatible).toBe(false)
      expect(report.blockingReasons.join('\n')).toMatch(/Schema readiness RPC check_wifran_schema_readiness\(\) failed/i)
    })
  })

  describe('3. Publication eligibility: incomplete assortments, multi-price compound guard, false conflicts & loyalty', () => {
    it('unblocks shared-price assortment offers flagged solely with INCOMPLETE_VISIBLE_ASSORTMENT while preserving partial coverage', () => {
      const item = makeUnifiedOffer({
        sourceOfferId: 'leaflet-002_p030_005',
        titleEn: 'Noor Mayonnaise — Assorted',
        titleAr: 'مايونيز نور — متنوع',
        assortment_status: 'explicit_assortment',
        v3RetentionMode: 'unsplit_non_catalog_candidate',
        conflictCodes: ['INCOMPLETE_VISIBLE_ASSORTMENT'],
        quarantineReasons: ['INCOMPLETE_VISIBLE_ASSORTMENT', 'V3_PARENT_OFFER_QUARANTINED', 'EXPLICIT_BLOCKING_ERRORS'],
        blockingErrors: [
          'Extraction conflict INCOMPLETE_VISIBLE_ASSORTMENT requires operator inspection and confirmation after correcting fields.'
        ]
      })

      const reval = revalidateOfferItem({ item })
      expect(reval.isValid).toBe(true)
      expect(reval.quarantineReasons).toEqual([])
      expect(reval.blockingErrors).toEqual([])

      const proposal: MatchingProposal = {
        batchOfferKey: item.batchOfferKey,
        decision: 'temporary',
        temporaryId: 'TEMP_ASSORT_1',
        confidence: 'medium',
        wprResolution: {
          status: 'mapped',
          scope: 'assortment',
          coverage: 'partial',
          associationQuality: 'likely',
          exactComparisonAllowed: false,
          requiresExceptionalReview: false,
          approvedTaxonomyId: 'CAT-0007-001',
          memberLinks: [
            { targetKind: 'new', reconciledTemporaryKey: 'TEMP_ASSORT_1', quality: 'likely', sub: '1' }
          ]
        }
      } as any

      const triage = classifyOfferReviewTriage({
        offer: {
          ...item,
          conflictCodes: reval.conflictCodes,
          quarantineReasons: reval.quarantineReasons,
          blockingErrors: reval.blockingErrors,
          v3RetentionMode: reval.v3RetentionMode
        },
        proposal,
        temporaryProducts: {
          TEMP_ASSORT_1: {
            temporaryId: 'TEMP_ASSORT_1',
            productNameEn: 'Noor Mayonnaise Classic',
            productNameAr: 'مايونيز نور كلاسيك',
            saleUnitType: 'pack',
            eachSizeValue: 500,
            eachSizeUnit: 'g',
            sourceOfferKeys: [item.batchOfferKey],
            operatorDecision: 'pending'
          } as any
        }
      })
      expect(triage.category).toBe('ready')
      expect(triage.assessment.comparisonDisabled).toBe(true)
    })

    it('blocks unsplit multi-price compound offers (p014_010 & p014_003) while allowing price-matched single-SKU carton offers (p029_005)', () => {
      const alOumara = makeUnifiedOffer({
        sourceOfferId: 'leaflet-002_p014_010',
        titleEn: 'Al Oumara White Sliced Bread',
        titleAr: 'خبز توست أبيض الأمراء',
        promoPrice: 3.99,
        assortment_status: 'explicit_assortment',
        v3RetentionMode: 'unsplit_non_catalog_candidate',
        canonical: {
          reconciled_v3: {
            assortment: { status: 'explicit_assortment' },
            sub_items: [
              { sub_item_ref: '1', name_en: 'Al Oumara White Sliced Bread', independent_promo_price: 4.99 },
              { sub_item_ref: '2', name_en: 'Al Oumara Submarine Roll', independent_promo_price: 3.99 }
            ]
          }
        }
      })
      const revalBread = revalidateOfferItem({ item: alOumara })
      expect(revalBread.isValid).toBe(false)
      expect(revalBread.quarantineReasons).toContain('UNSPLIT_MULTI_PRICE_COMPOUND_OFFER')

      const dariLabneh = makeUnifiedOffer({
        sourceOfferId: 'leaflet-002_p014_003',
        titleEn: 'Dari Turkish Labneh Tub',
        titleAr: 'لبنة تركية داري',
        promoPrice: 22.99,
        each_size_value: 2.75,
        each_size_unit: 'kg',
        assortment_status: 'confirmed_single_sku',
        v3RetentionMode: 'reconciled_single_sku',
        canonical: {
          reconciled_v3: {
            sub_items: [
              { sub_item_ref: '1', name_en: 'Dari Turkish Labneh Tub', size_value: 2.75, independent_promo_price: 60.99 },
              { sub_item_ref: '2', name_en: 'Dari Turkish Labneh Per Kg', size_value: 1, independent_promo_price: 22.99 }
            ]
          }
        }
      })
      const dariOutcome = assessOfferPublicationOutcome({
        offer: dariLabneh,
        proposal: {
          batchOfferKey: dariLabneh.batchOfferKey,
          decision: 'temporary',
          temporaryId: 'TEMP_DARI',
          wprResolution: {
            status: 'mapped',
            scope: 'single',
            memberLinks: [{ sub: '1', targetKind: 'new', reconciledTemporaryKey: 'TEMP_DARI', quality: 'supported' }]
          }
        } as any
      })
      expect(dariOutcome.outcome).toBe('quarantined')
      expect(dariOutcome.quarantineReasons).toContain('UNSPLIT_MULTI_PRICE_COMPOUND_OFFER')

      const douxCarton = makeUnifiedOffer({
        sourceOfferId: 'leaflet-002_p029_005',
        titleEn: 'Chicken (Carton)',
        titleAr: 'دجاج (كرتون)',
        sizeOrWeight: '10x1000g',
        sale_unit_type: 'box',
        promoPrice: 169.99,
        originalPrice: 200,
        inner_pack_count: 10,
        each_size_value: 1000,
        each_size_unit: 'g',
        total_content_value: 10000,
        total_content_unit: 'g',
        assortment_status: 'confirmed_single_sku',
        v3RetentionMode: 'reconciled_single_sku',
        canonical: {
          reconciled_v3: {
            sub_items: [
              { sub_item_ref: '1', name_en: 'Chicken (Carton)', independent_promo_price: 169.99 },
              { sub_item_ref: '2', name_en: 'Chicken (Single)', independent_promo_price: 17.99 }
            ]
          }
        }
      })
      const douxOutcome = assessOfferPublicationOutcome({
        offer: douxCarton,
        proposal: {
          batchOfferKey: douxCarton.batchOfferKey,
          decision: 'temporary',
          temporaryId: 'TEMP_DOUX',
          wprResolution: {
            status: 'mapped',
            scope: 'single',
            memberLinks: [{ sub: '1', targetKind: 'new', reconciledTemporaryKey: 'TEMP_DOUX', quality: 'supported' }]
          }
        } as any,
        temporaryProducts: {
          TEMP_DOUX: {
            temporaryId: 'TEMP_DOUX',
            productNameEn: 'Doux Frozen Whole Chicken Carton 10x1000g',
            productNameAr: 'دجاج مجمد دوكس كرتون',
            saleUnitType: 'box',
            eachSizeValue: 1000,
            eachSizeUnit: 'g',
            sourceOfferKeys: [douxCarton.batchOfferKey]
          } as any
        }
      })
      expect(douxOutcome.outcome).toBe('catalog_linked')
      expect(douxOutcome.quarantineReasons).toEqual([])
    })

    it('clears false EN/AR & cookware quantity conflicts (p027_001, p057_003, p050_003, p107_002) while preserving Blemil 200g vs 1200g', () => {
      // 1. p027_001: 672g vs 672g with each=56g & total=672g
      const radwa = makeUnifiedOffer({
        sourceOfferId: 'leaflet-002_p027_001',
        titleEn: "Radwa Breaded Chicken Burger 12's (672g)",
        titleAr: 'برجر دجاج بالبقسماط رضوى ١٢ قطعة (٦٧٢ جرام)',
        sizeOrWeight: '12x56g',
        inner_pack_count: 12,
        each_size_value: 56,
        each_size_unit: 'g',
        total_content_value: 672,
        total_content_unit: 'g',
        assortment_status: 'explicit_assortment',
        conflictCodes: ['EN_AR_WEIGHT_VOLUME_CONFLICT', 'INCOMPLETE_VISIBLE_ASSORTMENT']
      })
      expect(revalidateOfferItem({ item: radwa }).isValid).toBe(true)

      // 2. p057_003: Perfetto pasta 500g / 450g / 400g / 250g
      const perfetto = makeUnifiedOffer({
        sourceOfferId: 'leaflet-002_p057_003',
        titleEn: 'Perfetto Pasta (500g / 450g / 400g / 250g) — Assorted',
        titleAr: 'مكرونة بيرفيتو (٥٠٠ / ٤٥٠ / ٤٠٠ / ٢٥٠ جرام) — متنوع',
        sizeOrWeight: '500g / 450g / 400g / 250g',
        each_size_value: null,
        each_size_unit: null,
        total_content_value: null,
        total_content_unit: null,
        assortment_status: 'visual_multiple_variants',
        conflictCodes: ['EN_AR_WEIGHT_VOLUME_CONFLICT']
      })
      const rPerfetto = revalidateOfferItem({ item: perfetto })
      expect(rPerfetto.isValid).toBe(true)
      expect((perfetto as any).unit_price).toBeNull()

      // 3. p050_003: Reversed slash weights (30/32/36.5g vs ٣٦,٥/٣٢/٣٠ جرام)
      const chocolates = makeUnifiedOffer({
        sourceOfferId: 'leaflet-002_p050_003',
        titleEn: 'Galaxy / Nestle Lion / KitKat (30/32/36.5g)',
        titleAr: 'شوكولاته جالكسي / ليون / كيت كات (٣٦,٥/٣٢/٣٠ جرام)',
        sizeOrWeight: '30/32/36.5g',
        each_size_value: null,
        each_size_unit: null,
        total_content_value: null,
        total_content_unit: null,
        assortment_status: 'explicit_assortment',
        conflictCodes: ['EN_AR_WEIGHT_VOLUME_CONFLICT', 'INCOMPLETE_VISIBLE_ASSORTMENT']
      })
      const rChoc = revalidateOfferItem({ item: chocolates })
      expect(rChoc.isValid).toBe(true)
      expect((chocolates as any).unit_price).toBeNull()

      // 4. p107_002: Tefal Frypan Set 20cm + 26cm (total 46cm) — non-grocery dimensional set
      const tefal = makeUnifiedOffer({
        sourceOfferId: 'leaflet-002_p107_002',
        titleEn: 'Tefal Super Cook Frypan Set',
        titleAr: 'طقم مقلاة طبخ تيفال سوبر',
        sizeOrWeight: '20cm + 26cm',
        inner_pack_count: 1,
        each_size_value: 20,
        each_size_unit: 'cm',
        total_content_value: 46,
        total_content_unit: 'cm',
        sale_unit_type: 'pack',
        category: 'non-grocery',
        conflictCodes: ['CONTRADICTORY_QUANTITY_FIELDS']
      })
      expect(validateOfferQuantityConsistency(tefal).isValid).toBe(true)
      expect(revalidateOfferItem({ item: tefal }).isValid).toBe(true)
      expect((tefal as any).unit_price).toBeNull()

      // 5. Genuine unresolved contradiction: Blemil 200g vs 1200g must remain blocked
      const blemil = makeUnifiedOffer({
        sourceOfferId: 'leaflet-002_p077_004',
        titleEn: 'Blemil Plus 3 Optimum Pro Tech Milk',
        titleAr: 'حليب للأطفال بروتك بليميل ٣ بلس',
        each_size_value: 1200,
        each_size_unit: 'g',
        total_content_value: 1200,
        total_content_unit: 'g',
        assortment_status: 'confirmed_single_sku',
        conflictCodes: ['EN_AR_WEIGHT_VOLUME_CONFLICT'],
        canonical: {
          reconciled_v3: {
            source_card: {
              raw_text: {
                title_en: 'Blemil Plus 3 Optimum Pro Tech Milk (200g)',
                title_ar: 'حليب للأطفال بروتك بليميل ٣ بلس (١٢٠٠ جرام)'
              }
            }
          }
        }
      })
      const rBlemil = revalidateOfferItem({ item: blemil })
      expect(rBlemil.isValid).toBe(false)
      expect(rBlemil.quarantineReasons).toContain('EN_AR_WEIGHT_VOLUME_CONFLICT')
    })

    it('treats loyalty-flagged offers as unconditional under inactive MVP loyalty policy', () => {
      const loyaltyOffer = makeUnifiedOffer({
        titleEn: 'Nadec Fresh Milk 1.75L',
        promoPrice: 9.95,
        promoNotes: 'Exclusive for Loyalty Card',
        canonical: {
          price_terms: {
            loyalty_required: true,
            loyalty_program_name: null,
            is_conditional_price: true
          }
        }
      })
      const assessment = assessOfferPublicationOutcome({
        offer: loyaltyOffer,
        requireUnconditionalPriceForPublication: true
      })
      expect(assessment.quarantineReasons).not.toContain('CONDITIONAL_PRICE_NOT_UNCONDITIONAL')
      expect(assessment.quarantineReasons).not.toContain('UNREPRESENTED_CONDITIONAL_PRICE')
      expect(assessment.outcome).toBe('approved_non_catalog')
    })
  })

  describe('4. Anomalous extracted year safeguard', () => {
    it('flags unverified anomalous years (e.g. 2020) as needs_review while allowing current or operator-verified historical dates', () => {
      const batchSvc = new BatchOrchestrationService()
      const evalFn = (batchSvc as any).evaluateMetadataAcceptanceStatus.bind(batchSvc)

      const staleYear = evalFn({
        supermarketId: 'sm-1',
        supermarketName: 'Panda',
        offerStartDate: '2020-12-09',
        offerEndDate: '2020-12-15',
        locationScope: 'national',
        discoverySource: 'package_discovery',
        verified: false
      })
      expect(staleYear.status).toBe('needs_review')
      expect(staleYear.reasons.join(' ')).toMatch(/Anomalous extracted year/i)

      const validCurrentYear = evalFn({
        supermarketId: 'sm-1',
        supermarketName: 'Panda',
        offerStartDate: '2026-12-09',
        offerEndDate: '2026-12-15',
        locationScope: 'national',
        discoverySource: 'package_discovery',
        verified: false
      })
      expect(validCurrentYear.status).toBe('auto_accepted')

      const verifiedHistorical = evalFn({
        supermarketId: 'sm-1',
        supermarketName: 'Panda',
        offerStartDate: '2020-12-09',
        offerEndDate: '2020-12-15',
        locationScope: 'national',
        discoverySource: 'operator_verified',
        verified: true
      })
      expect(verifiedHistorical.status).toBe('operator_verified')
    })
  })
})
