import { describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { CatalogPublicationService } from '../../db/catalogPublicationService'
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction'
import type { MatchingRunManifest } from '../../../shared/types/catalogMatching'

async function createMinimalSchema(pg: PGlite) {
  await pg.exec(`
    CREATE TABLE IF NOT EXISTS public.supermarkets (
      id uuid PRIMARY KEY,
      name_en text,
      name_ar text NOT NULL,
      slug text
    );
    CREATE TABLE IF NOT EXISTS public.sources (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      supermarket_id text,
      title text,
      valid_from date,
      valid_to date,
      location_scope text,
      city_id text,
      region_id text,
      source_document_id text,
      source_pdf_sha256 text,
      pdf_sha256 text,
      file_name text,
      leaflet_title text,
      offer_start_date date,
      offer_end_date date
    );
    CREATE TABLE IF NOT EXISTS public.categories (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      taxonomy_id text UNIQUE,
      name_en text,
      name_ar text
    );
    CREATE TABLE IF NOT EXISTS public.brands (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name_en text,
      name_ar text,
      slug text,
      normalized_key text UNIQUE,
      is_active boolean DEFAULT true
    );
    CREATE TABLE IF NOT EXISTS public.products (
      id bigserial PRIMARY KEY,
      name_en text,
      name_ar text,
      brand_name text,
      brand_name_ar text,
      brand_key text,
      variant text,
      variant_or_flavor text,
      fat_content text,
      product_form text,
      manufacturer_pack_count integer,
      brand_id uuid,
      category_id uuid,
      approved_taxonomy_id text,
      size_value numeric,
      size_unit text,
      pack_count integer,
      each_size_value numeric,
      each_size_unit text,
      inner_pack_count integer,
      total_content_value numeric,
      total_content_unit text,
      unit_price_basis text,
      exact_identity_status text,
      scoped_assessments jsonb,
      reason_codes jsonb,
      sale_unit_type text,
      is_indivisible_sale_unit boolean DEFAULT true,
      is_active boolean DEFAULT true,
      product_status text DEFAULT 'provisional',
      verification_status text DEFAULT 'provisional',
      verification_basis text,
      verified_by text,
      verified_at timestamptz,
      normalized_name text,
      status text DEFAULT 'active',
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS public.offers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      supermarket_id text,
      source_id uuid,
      source_offer_id text UNIQUE,
      source_document_id text,
      source_page_number integer,
      source_item_number text,
      source_reference text,
      source_offer_anchor text,
      source_revision integer DEFAULT 1,
      location_scope text,
      city_id text,
      region_id text,
      title_ar text,
      title_en text,
      brand_candidate_text text,
      brand_id uuid,
      category_id uuid,
      promo_price numeric,
      offer_price numeric,
      original_price numeric,
      promo_mechanic text,
      status text,
      price_basis text,
      original_price_basis text,
      retailer_checkout_multibuy_qty integer,
      factory_bonus_paid_qty integer,
      factory_bonus_free_qty integer,
      offer_display_image_url text,
      offer_image_url text,
      product_thumb_image_url text,
      discount_percent numeric,
      unit_price numeric,
      unit_price_unit text,
      quantity_value numeric,
      quantity_unit text,
      pack_count integer,
      each_size_value numeric,
      each_size_unit text,
      inner_pack_count integer,
      total_content_value numeric,
      total_content_unit text,
      unit_price_basis text,
      exact_identity_status text,
      scoped_assessments jsonb,
      reason_codes jsonb,
      is_loyalty_required boolean DEFAULT false,
      quantity_limit integer,
      sale_unit_type text,
      is_indivisible_sale_unit boolean DEFAULT true,
      product_id bigint,
      catalog_match_status text,
      catalog_verification_basis text,
      catalog_verified_by text,
      catalog_verified_at timestamptz,
      assortment_status text,
      known_options jsonb,
      association_quality text,
      resolution_scope text,
      resolution_coverage text,
      exact_identity_candidate boolean,
      resolution_batch_id text,
      approved_taxonomy_id text,
      source_identity_correction text,
      offer_start_date date,
      offer_end_date date,
      last_publish_operation_id uuid,
      item_domain text,
      publication_status text,
      published_at timestamptz DEFAULT now(),
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now(),
      is_active boolean DEFAULT true
    );
    CREATE TABLE IF NOT EXISTS public.offer_product_associations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      offer_id uuid NOT NULL,
      product_id bigint NOT NULL,
      member_order integer NOT NULL DEFAULT 1,
      is_primary boolean NOT NULL DEFAULT false,
      association_quality text NOT NULL,
      resolution_scope text NOT NULL,
      resolution_coverage text NOT NULL,
      exact_identity_candidate boolean NOT NULL DEFAULT false,
      approved_taxonomy_id text,
      category_id uuid,
      sub_item_ref text,
      sub_item_price numeric,
      sub_item_title_en text,
      sub_item_title_ar text,
      sub_item_size_value numeric,
      sub_item_size_unit text,
      sub_item_pack_count integer,
      source_identity_correction text,
      resolution_note text,
      resolution_batch_id text,
      publish_operation_id uuid
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_offer_product_assoc
      ON public.offer_product_associations (offer_id, product_id, COALESCE(sub_item_ref, ''));
    CREATE TABLE IF NOT EXISTS public.offer_sources (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      source_type text,
      supermarket_id text,
      source_document_id text UNIQUE,
      pdf_sha256 text,
      file_name text,
      leaflet_title text,
      offer_start_date date,
      offer_end_date date,
      location_scope text,
      city_id text,
      region_id text,
      offer_id uuid,
      source_id uuid,
      source_page_number integer,
      source_item_number text,
      source_revision integer DEFAULT 1,
      source_priority integer DEFAULT 1,
      is_primary_source boolean DEFAULT true,
      created_at timestamptz DEFAULT now()
    );
  `)
  await pg.query(
    `INSERT INTO public.supermarkets (id, name_en, name_ar, slug) VALUES ('c2cc16c2-0002-4444-b000-c00000000002', 'Othaim Markets', 'أسواق العثيم', 'othaim')`
  )
  await pg.query(
    `INSERT INTO public.categories (taxonomy_id, name_en, name_ar) VALUES ('pantry.pasta', 'Pasta', 'مكرونة')`
  )
  await pg.query(
    `INSERT INTO public.products (id, name_en, name_ar, size_value, size_unit, pack_count, is_active, product_status) VALUES (101, 'Almarai Milk', 'حليب المراعي', 1000, 'ml', 1, true, 'verified')`
  )
}

function makeTestOffer(overrides: Partial<UnifiedBatchOffer>): UnifiedBatchOffer {
  return {
    batchOfferKey: 'b-r2:lf-1:1:o1',
    batchId: 'b-r2',
    leafletId: 'lf-1',
    sourceFileName: 'othaim.pdf',
    sourcePdfPath: 'othaim.pdf',
    sourceDocumentId: 'doc_r2',
    sourceFileFingerprint: 'sha_r2',
    sourcePage: 1,
    sourceOfferId: 'o1',
    supermarketId: 'c2cc16c2-0002-4444-b000-c00000000002',
    supermarketName: 'Othaim Markets',
    supermarketNameAr: 'أسواق العثيم',
    locationScope: 'national',
    locationLabel: 'National',
    cityId: null,
    regionId: null,
    offerStartDate: '2026-12-02',
    offerEndDate: '2026-12-08',
    currency: 'SAR',
    metadataVerified: true,
    metadataStatus: 'operator_verified',
    titleAr: 'منتج',
    titleEn: 'Test Product',
    brand: 'Perfetto',
    brandAr: 'بيرفيتو',
    brandEn: 'Perfetto',
    variantOrFlavor: null,
    promoPrice: 10,
    originalPrice: 15,
    discountPercent: 33,
    promoNotes: null,
    sizeOrWeight: '500 g',
    each_size_value: 500,
    each_size_unit: 'g',
    inner_pack_count: 1,
    sale_unit_type: 'piece',
    total_content_value: 500,
    total_content_unit: 'g',
    free_units_text: null,
    customer_limit: null,
    productThumbCropPath: null,
    offerCardCropPath: null,
    originalPageImagePath: null,
    status: 'ready_for_publication',
    confidence: 'high',
    ...overrides
  }
}

describe('WPR-006B-R2 Final Publication Reconciliation Checks', () => {
  it('counts secondary assortment temporaryProducts, keeps likely/provisional unpromoted, and enriches already_published no-ops without duplicate offers', async () => {
    const pg = new PGlite()
    await createMinimalSchema(pg)
    const svc = new CatalogPublicationService()
    const clientAdapter = {
      query: async <T = any>(sql: string, params?: any[]) => {
        const res = await pg.query(sql, params)
        return { rows: res.rows as T[], rowCount: res.rows.length }
      }
    }

    // Seed an already-published offer matching offer o_noop (published prior to WPR)
    await pg.query(
      `INSERT INTO public.sources (id, supermarket_id, title, valid_from, valid_to, location_scope, source_document_id)
       VALUES ('11111111-1111-4111-8111-111111111111', 'c2cc16c2-0002-4444-b000-c00000000002', 'Othaim', '2026-12-02', '2026-12-08', 'national', 'doc_r2')`
    )
    await pg.query(
      `INSERT INTO public.offers (
        id, supermarket_id, source_id, source_offer_id, title_ar, title_en, promo_price,
        quantity_value, quantity_unit, pack_count, sale_unit_type, location_scope,
        offer_start_date, offer_end_date, assortment_status, catalog_match_status
      ) VALUES (
        '22222222-2222-4222-8222-222222222222',
        'c2cc16c2-0002-4444-b000-c00000000002',
        '11111111-1111-4111-8111-111111111111',
        'doc_r2:p001:io_noop:s01',
        'حليب المراعي',
        'Almarai Milk 1L',
        10,
        1000,
        'ml',
        1,
        'piece',
        'national',
        '2026-12-02',
        '2026-12-08',
        'single_product',
        'unresolved'
      )`
    )

    const offers: UnifiedBatchOffer[] = [
      // 1. Likely existing match (must NOT promote to verified_linked)
      makeTestOffer({
        batchOfferKey: 'b-r2:lf-1:1:o_likely',
        sourceOfferId: 'o_likely',
        titleEn: 'Almarai Milk 1L',
        titleAr: 'حليب المراعي',
        each_size_value: 1000,
        each_size_unit: 'ml',
        total_content_value: 1000,
        total_content_unit: 'ml'
      }),
      // 2. Assortment with primary + secondary temporaryProduct
      makeTestOffer({
        batchOfferKey: 'b-r2:lf-1:1:o_assort',
        sourceOfferId: 'o_assort',
        titleEn: 'Perfetto Pasta Assortment 500g',
        titleAr: 'مكرونة بيرفيتو متنوعة',
        each_size_value: 500,
        each_size_unit: 'g',
        total_content_value: 500,
        total_content_unit: 'g'
      }),
      // 3. Already-published no-op offer missing WPR associations & taxonomy
      makeTestOffer({
        batchOfferKey: 'b-r2:lf-1:1:o_noop',
        sourceOfferId: 'o_noop',
        titleEn: 'Almarai Milk 1L',
        titleAr: 'حليب المراعي',
        each_size_value: 1000,
        each_size_unit: 'ml',
        total_content_value: 1000,
        total_content_unit: 'ml'
      })
    ]

    const manifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      batchId: 'b-r2',
      runId: 'wpr-r2',
      status: 'completed',
      model: 'product_resolver_v2.0',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      matchingDatabaseContext: 'DEVELOPMENT_TEST',
      createdAt: '2026-12-07T08:00:00.000Z',
      updatedAt: '2026-12-07T08:00:00.000Z',
      requestOrder: [],
      requests: {},
      proposals: {
        'b-r2:lf-1:1:o_likely': {
          batchOfferKey: 'b-r2:lf-1:1:o_likely',
          sourceOfferId: 'o_likely',
          leafletId: 'lf-1',
          sourcePage: 1,
          decision: 'existing',
          matchedProductId: '101',
          temporaryId: null,
          confidence: 'medium',
          validationWarnings: [],
          requiresConfirmation: false,
          operatorDecision: 'approved',
          linkedPermanentProductId: '101',
          updatedAt: '2026-12-07T08:00:00.000Z',
          wprResolution: {
            resBatchId: 'b-r2_b01',
            approvedTaxonomyId: 'pantry.pasta',
            associationQuality: 'likely',
            scope: 'single',
            coverage: 'complete',
            exactIdentityCandidate: false,
            exactComparisonAllowed: false,
            memberLinks: [
              {
                targetKind: 'existing',
                existingProductId: '101',
                approvedTaxonomyId: 'pantry.pasta',
                quality: 'likely',
                scope: 'single'
              }
            ]
          }
        } as any,
        'b-r2:lf-1:1:o_assort': {
          batchOfferKey: 'b-r2:lf-1:1:o_assort',
          sourceOfferId: 'o_assort',
          leafletId: 'lf-1',
          sourcePage: 1,
          decision: 'temporary',
          matchedProductId: null,
          temporaryId: 'TEMP_1',
          confidence: 'high',
          validationWarnings: [],
          requiresConfirmation: false,
          operatorDecision: 'approved',
          linkedPermanentProductId: null,
          updatedAt: '2026-12-07T08:00:00.000Z',
          wprResolution: {
            resBatchId: 'b-r2_b01',
            approvedTaxonomyId: 'pantry.pasta',
            associationQuality: 'supported',
            scope: 'assortment',
            coverage: 'complete',
            exactIdentityCandidate: false,
            exactComparisonAllowed: false,
            memberLinks: [
              {
                targetKind: 'new',
                reconciledTemporaryKey: 'TEMP_1',
                approvedTaxonomyId: 'pantry.pasta',
                quality: 'supported',
                scope: 'assortment',
                sub: 's1'
              },
              {
                targetKind: 'new',
                reconciledTemporaryKey: 'TEMP_2_SEC',
                approvedTaxonomyId: 'pantry.pasta',
                quality: 'supported',
                scope: 'assortment',
                sub: 's2'
              }
            ]
          }
        } as any,
        'b-r2:lf-1:1:o_noop': {
          batchOfferKey: 'b-r2:lf-1:1:o_noop',
          sourceOfferId: 'o_noop',
          leafletId: 'lf-1',
          sourcePage: 1,
          decision: 'existing',
          matchedProductId: '101',
          temporaryId: null,
          confidence: 'high',
          validationWarnings: [],
          requiresConfirmation: false,
          operatorDecision: 'approved',
          linkedPermanentProductId: '101',
          updatedAt: '2026-12-07T08:00:00.000Z',
          wprResolution: {
            resBatchId: 'b-r2_b01',
            approvedTaxonomyId: 'pantry.pasta',
            associationQuality: 'supported',
            scope: 'single',
            coverage: 'complete',
            exactIdentityCandidate: true,
            exactComparisonAllowed: true,
            memberLinks: [
              {
                targetKind: 'existing',
                existingProductId: '101',
                approvedTaxonomyId: 'pantry.pasta',
                quality: 'supported',
                scope: 'single'
              }
            ]
          }
        } as any
      },
      temporaryProducts: {
        TEMP_1: {
          temporaryId: 'TEMP_1',
          brandKey: 'perfetto',
          brandNameAr: 'بيرفيتو',
          brandNameEn: 'Perfetto',
          productNameAr: 'سباغيتي',
          productNameEn: 'Spaghetti',
          variantOrFlavor: null,
          fatContent: null,
          productForm: null,
          eachSizeValue: 500,
          eachSizeUnit: 'g',
          innerPackCount: 1,
          saleUnitType: 'piece',
          sampleThumbCropPath: null,
          validationWarnings: [],
          sourceOfferKeys: ['b-r2:lf-1:1:o_assort'],
          retailers: ['Othaim Markets'],
          operatorDecision: 'proposed',
          createdAt: '2026-12-07T08:00:00.000Z',
          updatedAt: '2026-12-07T08:00:00.000Z'
        },
        TEMP_2_SEC: {
          temporaryId: 'TEMP_2_SEC',
          brandKey: 'perfetto',
          brandNameAr: 'بيرفيتو',
          brandNameEn: 'Perfetto',
          productNameAr: 'مكرونة متنوعة',
          productNameEn: 'Assorted Macaroni',
          variantOrFlavor: null,
          fatContent: null,
          productForm: null,
          eachSizeValue: 500,
          each_size_unit: 'g',
          eachSizeUnit: 'g',
          innerPackCount: 1,
          saleUnitType: 'piece',
          sampleThumbCropPath: null,
          validationWarnings: [],
          sourceOfferKeys: ['b-r2:lf-1:1:o_assort'],
          retailers: ['Othaim Markets'],
          operatorDecision: 'proposed',
          createdAt: '2026-12-07T08:00:00.000Z',
          updatedAt: '2026-12-07T08:00:00.000Z'
        } as any
      },
      brandSummaries: {},
      totals: {
        totalExtractedOffers: 3,
        uniqueIdentitiesCount: 3,
        cacheMatchesCount: 0,
        deterministicMatchesCount: 3,
        geminiEvaluatedCount: 0,
        proposedExistingCount: 2,
        proposedTemporaryCount: 1,
        unresolvedCount: 0,
        validationWarningsCount: 0,
        estimatedCostUsd: 0,
        actualCostUsd: 0,
        geminiRequestsCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0
      },
      runHistory: []
    } as any

    const pf = await svc.assessPublicationPreflight({
      manifest,
      offers,
      context: 'DEVELOPMENT_TEST',
      pgClient: clientAdapter,
      allowIsolatedTestDb: true,
      runDatabaseReconciliation: true,
      readOnlyInspection: true,
      enforceMetadataVerification: false
    })

    // 1. Secondary assortment temporary product TEMP_2_SEC is included in planned creations (2, not 1)
    expect(pf.newProductsToCreateCount).toBe(2)

    // 2. Publish and verify o_likely stays candidate_pending_review, TEMP_1+TEMP_2_SEC created, and o_noop gets associations without duplicate offer
    const pubRes = await svc.publishApprovedCatalogBatch({
      manifest,
      offers,
      context: 'DEVELOPMENT_TEST',
      operatorId: 'test_op',
      pgClient: clientAdapter,
      allowIsolatedTestDb: true,
      enableImageUpload: false,
      enforceMetadataVerification: false
    })
    expect(pubRes.errors || []).toEqual([])

    const offersInDb = await pg.query(`SELECT id, source_offer_id, catalog_match_status, approved_taxonomy_id FROM public.offers ORDER BY source_offer_id`)
    // Still only 3 offers (o_noop was NOT duplicated)
    expect(offersInDb.rows.length).toBe(3)
    const likelyRow = offersInDb.rows.find((r: any) => String(r.source_offer_id).includes('o_likely')) as any
    expect(likelyRow.catalog_match_status).toBe('candidate_pending_review')

    const noopRow = offersInDb.rows.find((r: any) => r.id === '22222222-2222-4222-8222-222222222222') as any
    expect(noopRow.approved_taxonomy_id).toBe('pantry.pasta')

    const noopAssocs = await pg.query(`SELECT * FROM public.offer_product_associations WHERE offer_id = '22222222-2222-4222-8222-222222222222'`)
    expect(noopAssocs.rows.length).toBe(1)

    const assortRow = offersInDb.rows.find((r: any) => String(r.source_offer_id).includes('o_assort')) as any
    const assortAssocs = await pg.query(`SELECT * FROM public.offer_product_associations WHERE offer_id = $1`, [assortRow.id])
    expect(assortAssocs.rows.length).toBe(2)

    await pg.close()
  })
})
