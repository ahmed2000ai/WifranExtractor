import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createIsolatedWifranPostgres } from './isolatedPostgresHarness008'
import { createInMemoryStorageAdapter } from '../../storage/stagedStorageLifecycleService'
import { CatalogPublicationService } from '../catalogPublicationService'
import { VerifiedMatchCacheService } from '../verifiedMatchCacheService'
import { computeOfferFieldDiffs } from '../prePublicationDuplicateReconciler'
import { formatCalendarDateOnly } from '../../../shared/utils/sharedOfferNormalization'
import * as dbResolver from '../databaseEnvironmentResolver'
import * as schemaCompat from '../schemaCompatibilityService'
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction'
import type { MatchingRunManifest } from '../../../shared/types/catalogMatching'

function buildOffer(overrides: Partial<UnifiedBatchOffer> = {}): UnifiedBatchOffer {
  return {
    batchOfferKey: 'b-tz:leaflet-001:1:o1',
    batchId: 'b-tz',
    leafletId: 'leaflet-001',
    sourceFileName: 'othaim-markets-72810911-jeddah.pdf',
    sourcePdfPath: 'othaim.pdf',
    sourceFileFingerprint: '74ea78e25c31884bf634a7eab3c37b3dfa44d1509a4830ee43d256aea34af9aa',
    sourceDocumentId: 'doc_74ea78e25c31884b',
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
    metadataStatus: 'auto_accepted',
    titleAr: 'تفاح',
    titleEn: 'Royal Gala Apples 1kg',
    brand: null,
    brandAr: null,
    brandEn: null,
    variantOrFlavor: null,
    promoPrice: 4.95,
    originalPrice: 9.95,
    discountPercent: 50,
    promoNotes: null,
    sizeOrWeight: '1 kg',
    each_size_value: 1,
    each_size_unit: 'kg',
    inner_pack_count: 1,
    sale_unit_type: 'kg',
    total_content_value: 1,
    total_content_unit: 'kg',
    free_units_text: null,
    customer_limit: null,
    productThumbCropPath: null,
    offerCardCropPath: null,
    originalPageImagePath: null,
    status: 'ready_for_publication',
    confidence: 'high',
    ...overrides
  } as UnifiedBatchOffer
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('WPR-006B-R5 Parent Leaflet Timezone Date & Preflight Parity', () => {
  it('formats local-midnight Date objects returned by node-postgres without UTC-offset day shift', () => {
    const localStart = new Date(2026, 11, 2, 0, 0, 0, 0)
    const localEnd = new Date(2026, 11, 8, 0, 0, 0, 0)
    expect(formatCalendarDateOnly(localStart)).toBe('2026-12-02')
    expect(formatCalendarDateOnly(localEnd)).toBe('2026-12-08')
    expect(formatCalendarDateOnly('2026-12-02')).toBe('2026-12-02')

    const diffs = computeOfferFieldDiffs(
      {
        supermarket_id: 'c2cc16c2-0002-4444-b000-c00000000002',
        city_id: null,
        region_id: null,
        location_scope: 'national',
        product_id: 1,
        title_ar: 'تفاح',
        title_en: 'Royal Gala Apples 1kg',
        offer_start_date: localStart,
        offer_end_date: localEnd,
        offer_price: 4.95,
        original_price: 9.95,
        unit_price: 4.95,
        unit_price_unit: 'SAR/kg',
        catalog_match_status: 'verified_product_match',
        sale_unit_type: 'kg',
        inner_pack_count: 1,
        each_size_value: 1,
        each_size_unit: 'kg',
        promo_mechanic: 'price_cut'
      },
      {
        batchOfferKey: 'b-tz:leaflet-001:1:o1',
        sourceOfferId: 'o1',
        sourcePage: 1,
        supermarketId: 'c2cc16c2-0002-4444-b000-c00000000002',
        cityId: null,
        regionId: null,
        locationScope: 'national',
        sourceDocumentId: 'doc_74ea78e25c31884b',
        sourceOfferAnchor: null,
        sourceBboxNorm: null,
        productId: 1,
        titleAr: 'تفاح',
        titleEn: 'Royal Gala Apples 1kg',
        variantOrFlavor: null,
        offerStartDate: '2026-12-02',
        offerEndDate: '2026-12-08',
        offerPrice: 4.95,
        originalPrice: 9.95,
        unitPrice: 4.95,
        unitPriceUnit: 'SAR/kg',
        catalogMatchStatus: 'verified_product_match',
        saleUnitType: 'kg',
        innerPackCount: 1,
        eachSizeValue: 1,
        eachSizeUnit: 'kg',
        isLoyaltyRequired: false,
        promoMechanic: 'price_cut',
        quantityLimitValue: null
      }
    )

    expect(diffs).toEqual([])
  })

  it('allows matching local-midnight PGlite dates in both preflight and TX, while blocking genuine offer_sources date conflicts in read-only preflight even without explicit pgClient', async () => {
    const iso = await createIsolatedWifranPostgres()
    try {
      const client = iso.client
      await iso.db.exec(`
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS source_document_id TEXT;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS pdf_sha256 TEXT;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS file_name TEXT;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS leaflet_title TEXT;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS offer_start_date DATE;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS offer_end_date DATE;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS location_scope TEXT;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS city_id UUID;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS region_id UUID;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();
        CREATE UNIQUE INDEX IF NOT EXISTS uq_offer_sources_source_doc_id ON public.offer_sources (source_document_id);
      `)
      await client.query(
        `INSERT INTO public.supermarkets (id, name_en, name_ar, slug)
         VALUES ($1, 'Othaim Markets', 'أسواق العثيم', 'othaim')
         ON CONFLICT (id) DO NOTHING`,
        ['c2cc16c2-0002-4444-b000-c00000000002']
      )
      await client.query(
        `INSERT INTO public.categories (id, name_en, name_ar, slug)
         VALUES ('00000000-0000-4000-8000-000000000001', 'Produce', 'خضار', 'produce')
         ON CONFLICT (id) DO NOTHING`
      )
      await client.query(
        `INSERT INTO public.offer_sources (
           source_type, supermarket_id, source_document_id, pdf_sha256, file_name,
           leaflet_title, offer_start_date, offer_end_date, location_scope
         ) VALUES (
           'leaflet_pdf', $1, 'doc_74ea78e25c31884b',
           '74ea78e25c31884bf634a7eab3c37b3dfa44d1509a4830ee43d256aea34af9aa',
           'othaim-markets-72810911-jeddah.pdf',
           'موسم العثيم', '2026-12-02', '2026-12-08', 'national'
         )`,
        ['c2cc16c2-0002-4444-b000-c00000000002']
      )

      const offer = buildOffer()
      const manifest = {
        schemaVersion: '1.0',
        batchId: 'b-tz',
        runId: 'run-tz',
        status: 'completed',
        model: 'product_resolver_v2.0',
        matchingDatabaseContext: 'DEVELOPMENT_TEST',
        createdAt: '2026-12-02T10:00:00Z',
        updatedAt: '2026-12-02T10:00:00Z',
        proposals: {
          [offer.batchOfferKey]: {
            batchOfferKey: offer.batchOfferKey,
            sourceOfferId: offer.sourceOfferId,
            leafletId: offer.leafletId,
            sourcePage: 1,
            decision: 'temporary',
            matchedProductId: null,
            temporaryId: 'TMP-GEN-1',
            confidence: 'high',
            validationWarnings: [],
            requiresConfirmation: false,
            operatorDecision: 'approved',
            updatedAt: '2026-12-02T10:00:00Z'
          }
        },
        temporaryProducts: {
          'TMP-GEN-1': {
            temporaryId: 'TMP-GEN-1',
            brandKey: 'generic',
            brandNameEn: null,
            brandNameAr: null,
            productNameEn: 'Royal Gala Apples',
            productNameAr: 'تفاح رويال جالا',
            wprIdentityType: 'generic',
            wprIdentityQuality: 'supported',
            wprApprovedTaxonomyId: 'produce',
            wprCategoryId: '00000000-0000-4000-8000-000000000001',
            saleUnitType: 'kg',
            innerPackCount: 1,
            operatorDecision: 'proposed',
            validationWarnings: []
          } as any
        },
        brandSummaries: {},
        totals: {
          totalExtractedOffers: 1,
          uniqueIdentitiesCount: 1,
          cacheMatchesCount: 0,
          deterministicMatchesCount: 0,
          geminiEvaluatedCount: 0,
          proposedExistingCount: 0,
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
      } as unknown as MatchingRunManifest

      const cache = new VerifiedMatchCacheService()
      const svc = new CatalogPublicationService(cache)

      // 1. Matching dates (2026-12-02..2026-12-08) must pass preflight & TX cleanly
      const preOk = await svc.assessPublicationPreflight({
        manifest,
        offers: [offer],
        context: 'DEVELOPMENT_TEST',
        referenceDateIso: '2026-12-08',
        pgClient: client,
        allowIsolatedTestDb: true
      })
      expect(preOk.ready).toBe(true)
      expect(preOk.blockingReasons).toEqual([])

      // 2. Genuine date conflict (DB 2026-12-02..2026-12-08 vs session 2026-12-02..2026-12-09)
      // MUST fail read-only preflight EVEN WHEN params.pgClient is omitted (UI IPC guarded client path!)
      const wrappedClient = {
        connect: async () => undefined,
        end: async () => undefined,
        query: (sql: string, queryParams?: any[]) => client.query(sql, queryParams)
      }
      vi.spyOn(dbResolver, 'createGuardedPgClient').mockImplementation(() => wrappedClient as any)
      vi.spyOn(dbResolver, 'resolveDatabaseConfig').mockReturnValue({
        context: 'DEVELOPMENT_TEST',
        projectRef: 'gykrbpykjhpyrdrinkuk',
        url: 'https://gykrbpykjhpyrdrinkuk.supabase.co',
        cleanUrl: 'https://gykrbpykjhpyrdrinkuk.supabase.co',
        serviceRoleKey: 'test-key',
        dbHost: 'db.gykrbpykjhpyrdrinkuk.supabase.co',
        dbPort: 5432,
        dbUser: 'postgres',
        database: 'postgres',
        storageBucket: 'offer-images',
        isValidated: true
      })

      const conflictingOffer = buildOffer({ offerEndDate: '2026-12-09' })
      const preConflictNoPgParam = await svc.assessPublicationPreflight({
        manifest,
        offers: [conflictingOffer],
        context: 'DEVELOPMENT_TEST',
        referenceDateIso: '2026-12-08',
        allowIsolatedTestDb: false,
        runDatabaseReconciliation: true,
        bucketChecker: async () => true
      })

      expect(preConflictNoPgParam.ready).toBe(false)
      expect(
        preConflictNoPgParam.blockingReasons.some(
          (r) =>
            r.includes('PARENT_SOURCE_DATES_CONFLICT') &&
            r.includes('othaim-markets-72810911-jeddah.pdf') &&
            r.includes('2026-12-02..2026-12-09') &&
            r.includes('2026-12-02..2026-12-08')
        )
      ).toBe(true)

      // 3. Matching dates succeed cleanly inside real transaction as well
      const pubOk = await svc.publishApprovedCatalogBatch({
        manifest,
        offers: [offer],
        context: 'DEVELOPMENT_TEST',
        operatorId: 'qa',
        referenceDateIso: '2026-12-08',
        pgClient: client,
        storageAdapter: createInMemoryStorageAdapter(),
        allowIsolatedTestDb: true
      })
      expect(pubOk.success).toBe(true)
    } finally {
      await iso.db.close()
    }
  }, 30000)

  it('enforces WPR image policy: retains full offer crops in offer-images only, blocks legacy product/display crops, and preserves existing approved product_images', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-wpr-img-pol-'))
    const iso = await createIsolatedWifranPostgres()
    try {
      const client = iso.client
      await iso.db.exec(`
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS source_document_id TEXT;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS pdf_sha256 TEXT;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS file_name TEXT;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS leaflet_title TEXT;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS offer_start_date DATE;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS offer_end_date DATE;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS location_scope TEXT;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS city_id UUID;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS region_id UUID;
        ALTER TABLE public.offer_sources ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();
        CREATE UNIQUE INDEX IF NOT EXISTS uq_offer_sources_source_doc_id ON public.offer_sources (source_document_id);
      `)
      await client.query(
        `INSERT INTO public.supermarkets (id, name_en, name_ar, slug)
         VALUES ($1, 'Othaim Markets', 'أسواق العثيم', 'othaim') ON CONFLICT (id) DO NOTHING`,
        ['c2cc16c2-0002-4444-b000-c00000000002']
      )
      await client.query(
        `INSERT INTO public.categories (id, name_en, name_ar, slug)
         VALUES ('00000000-0000-4000-8000-000000000001', 'Produce', 'خضار', 'produce') ON CONFLICT (id) DO NOTHING`
      )

      const existingProdRes = await client.query<{ id: string }>(
        `INSERT INTO public.products (
           name_en, name_ar, brand_name, category_id,
           each_size_value, each_size_unit, inner_pack_count, sale_unit_type, is_active, verification_status
         ) VALUES (
           'Almarai Milk 1L', 'حليب المراعي 1 لتر', 'Almarai',
           '00000000-0000-4000-8000-000000000001', 1000, 'ml', 1, 'piece', true, 'verified'
         ) RETURNING id`
      )
      const existingProdId = String(existingProdRes.rows[0].id)
      const existingProd2Res = await client.query<{ id: string }>(
        `INSERT INTO public.products (
           name_en, name_ar, brand_name, category_id,
           each_size_value, each_size_unit, inner_pack_count, sale_unit_type, is_active, verification_status
         ) VALUES (
           'Nadec Laban 1L', 'لبن نادك 1 لتر', 'Nadec',
           '00000000-0000-4000-8000-000000000001', 1000, 'ml', 1, 'piece', true, 'verified'
         ) RETURNING id`
      )
      const existingProd2Id = String(existingProd2Res.rows[0].id)
      await client.query(
        `INSERT INTO public.product_images (
           product_id, role, storage_bucket, storage_object_path, public_url,
           source_url, normalized_source_url,
           mime_type, byte_size, content_sha256, approval_status, rights_basis, reviewed_by
         ) VALUES (
           $1, 'primary', 'product-images', 'products/existing-approved.webp',
           'https://cdn.example.com/product-images/products/existing-approved.webp',
           'https://cdn.example.com/product-images/products/existing-approved.webp',
           'https://cdn.example.com/product-images/products/existing-approved.webp',
           'image/webp', 2048, 'sha-existing-approved', 'approved', 'rights_cleared_brand_asset', 'qa'
         )`,
        [Number(existingProdId)]
      )

      const cardCropPath = path.join(tmpDir, 'offer_card_crop.png')
      const thumbCropPath = path.join(tmpDir, 'product_thumb_crop.png')
      const legacyDisplayPath = path.join(tmpDir, 'legacy_display.png')
      const clearedProductPath = path.join(tmpDir, 'cleared_consumer_prod.png')
      await sharp({ create: { width: 10, height: 10, channels: 3, background: { r: 220, g: 30, b: 30 } } }).png().toFile(cardCropPath)
      await sharp({ create: { width: 10, height: 10, channels: 3, background: { r: 30, g: 220, b: 30 } } }).png().toFile(thumbCropPath)
      await sharp({ create: { width: 10, height: 10, channels: 3, background: { r: 30, g: 30, b: 220 } } }).png().toFile(legacyDisplayPath)
      await sharp({ create: { width: 10, height: 10, channels: 3, background: { r: 200, g: 200, b: 20 } } }).png().toFile(clearedProductPath)

      const o1Key = 'b-img:leaflet-001:1:o1'
      const o2Key = 'b-img:leaflet-001:1:o2'
      const o1 = buildOffer({
        batchId: 'b-img',
        batchOfferKey: o1Key,
        sourceOfferId: 'o1',
        titleEn: 'Almarai Milk 1L',
        titleAr: 'حليب المراعي 1 لتر',
        brand: 'Almarai',
        brandEn: 'Almarai',
        brandAr: 'المراعي',
        each_size_value: 1000,
        each_size_unit: 'ml',
        inner_pack_count: 1,
        sale_unit_type: 'piece',
        total_content_value: 1000,
        total_content_unit: 'ml',
        offerCardCropPath: cardCropPath,
        productThumbCropPath: thumbCropPath,
        consumerProductImagePath: thumbCropPath,
        consumerDisplayImagePath: legacyDisplayPath,
        approvedConsumerImageRightsBasis: 'generated_product_crop',
        consumerImageApprovalStatus: 'approved_generated_crop',
        imageSubjectScope: 'product_package'
      })
      const o2 = buildOffer({
        batchId: 'b-img',
        batchOfferKey: o2Key,
        sourceOfferId: 'o2',
        sourcePage: 2,
        titleEn: 'Nadec Laban 1L',
        titleAr: 'لبن نادك 1 لتر',
        brand: 'Nadec',
        brandEn: 'Nadec',
        brandAr: 'نادك',
        each_size_value: 1000,
        each_size_unit: 'ml',
        inner_pack_count: 1,
        sale_unit_type: 'piece',
        total_content_value: 1000,
        total_content_unit: 'ml',
        offerCardCropPath: cardCropPath,
        productThumbCropPath: thumbCropPath,
        consumerProductImagePath: clearedProductPath,
        approvedConsumerImageRightsBasis: 'operator_manual_verified',
        consumerImageApprovalStatus: 'approved_generated_crop',
        imageSubjectScope: 'product_package'
      })

      const manifest = {
        schemaVersion: '1.0',
        batchId: 'b-img',
        wprSessionId: 'wpr-img-pol',
        runId: 'run-img-pol',
        status: 'completed',
        model: 'product_resolver_v2.0',
        matchingDatabaseContext: 'DEVELOPMENT_TEST',
        createdAt: '2026-12-08T08:00:00Z',
        updatedAt: '2026-12-08T08:00:00Z',
        proposals: {
          [o1Key]: {
            batchOfferKey: o1Key,
            sourceOfferId: 'o1',
            leafletId: 'leaflet-001',
            sourcePage: 1,
            decision: 'existing',
            matchedProductId: existingProdId,
            temporaryId: null,
            confidence: 'high',
            validationWarnings: [],
            requiresConfirmation: false,
            operatorDecision: 'approved',
            updatedAt: '2026-12-08T08:00:00Z'
          },
          [o2Key]: {
            batchOfferKey: o2Key,
            sourceOfferId: 'o2',
            leafletId: 'leaflet-001',
            sourcePage: 2,
            decision: 'existing',
            matchedProductId: existingProd2Id,
            temporaryId: null,
            confidence: 'high',
            validationWarnings: [],
            requiresConfirmation: false,
            operatorDecision: 'approved',
            updatedAt: '2026-12-08T08:00:00Z'
          }
        },
        temporaryProducts: {},
        brandSummaries: {},
        totals: {
          totalExtractedOffers: 2,
          uniqueIdentitiesCount: 1,
          cacheMatchesCount: 0,
          deterministicMatchesCount: 0,
          geminiEvaluatedCount: 0,
          proposedExistingCount: 2,
          proposedTemporaryCount: 0,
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
      } as unknown as MatchingRunManifest

      const storage = createInMemoryStorageAdapter()
      const svc = new CatalogPublicationService(new VerifiedMatchCacheService())
      const pubRes = await svc.publishApprovedCatalogBatch({
        manifest,
        offers: [o1, o2],
        context: 'DEVELOPMENT_TEST',
        operatorId: 'qa',
        referenceDateIso: '2026-12-08',
        pgClient: client,
        storageAdapter: storage,
        allowIsolatedTestDb: true
      })

      expect(pubRes.errors || []).toEqual([])
      expect(pubRes.success).toBe(true)
      const uploadedBuckets = Array.from(storage.storedObjects.keys())
      // Full offer crops staged under offer-images/offers/ AND published to offer-display-images
      // as promotional_leaflet_crop / operator_verified_display_image (WPR-010B);
      // zero legacy product thumbs in offer-images/products/, and product-images contains ONLY clearedProductPath.
      expect(uploadedBuckets.some((x) => x.startsWith('offer-images/offers/') || x.startsWith('offer-images:offers/'))).toBe(true)
      expect(uploadedBuckets.some((x) => x.includes('offer-images/products/') || x.includes('offer-images:products/'))).toBe(false)
      expect(uploadedBuckets.some((x) => x.includes('offer-display-images'))).toBe(true)
      expect(uploadedBuckets.filter((x) => x.includes('product-images'))).toHaveLength(1)
      const odiCheck = await client.query<{ source_kind: string; rights_basis: string; storage_object_path: string }>(
        `SELECT source_kind, rights_basis, storage_object_path FROM public.offer_display_images ORDER BY created_at`
      )
      expect(odiCheck.rows.length).toBeGreaterThan(0)
      expect(odiCheck.rows.every((r) => r.source_kind === 'promotional_leaflet_crop' && r.rights_basis === 'operator_verified_display_image')).toBe(true)

      // Existing approved rights-cleared product_images row preserved untouched
      const piRows = await client.query<{ storage_object_path: string; approval_status: string }>(
        `SELECT storage_object_path, approval_status FROM public.product_images WHERE product_id = $1`,
        [Number(existingProdId)]
      )
      expect(piRows.rows).toEqual([
        { storage_object_path: 'products/existing-approved.webp', approval_status: 'approved' }
      ])
    } finally {
      await iso.db.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 30000)

  it('fails closed in operational PRODUCTION_UI preflight when public.offer_sources connection or query fails', async () => {
    vi.spyOn(dbResolver, 'resolveDatabaseConfig').mockReturnValue({
      context: 'PRODUCTION_UI',
      projectRef: 'swratbmclahjyekouned',
      url: 'https://swratbmclahjyekouned.supabase.co',
      cleanUrl: 'https://swratbmclahjyekouned.supabase.co',
      serviceRoleKey: 'prod-key',
      dbHost: 'db.swratbmclahjyekouned.supabase.co',
      dbPort: 5432,
      dbUser: 'postgres',
      database: 'postgres',
      storageBucket: 'offer-images',
      isValidated: true
    })
    vi.spyOn(schemaCompat, 'assessSchemaCompatibility').mockResolvedValue({
      context: 'PRODUCTION_UI',
      projectRef: 'swratbmclahjyekouned',
      compatible: true,
      hasMigration009: true,
      hasMigration010: true,
      hasMigration011: true,
      hasMigration012: true,
      hasSourceOfferUniqueIndex: true,
      hasConsumerView: true,
      hasRequiredColumns: true,
      missingDependencies: [],
      diagnostics: []
    } as any)

    const offer = buildOffer()
    const manifest = {
      schemaVersion: '1.0',
      batchId: 'b-tz',
      wprSessionId: 'wpr-fail-closed',
      runId: 'run-fail-closed',
      status: 'completed',
      model: 'product_resolver_v2.0',
      matchingDatabaseContext: 'PRODUCTION_UI',
      createdAt: '2026-12-08T08:00:00Z',
      updatedAt: '2026-12-08T08:00:00Z',
      proposals: {
        [offer.batchOfferKey]: {
          batchOfferKey: offer.batchOfferKey,
          sourceOfferId: offer.sourceOfferId,
          leafletId: offer.leafletId,
          sourcePage: 1,
          decision: 'temporary',
          matchedProductId: null,
          temporaryId: 'TMP-GEN-1',
          confidence: 'high',
          validationWarnings: [],
          requiresConfirmation: false,
          operatorDecision: 'approved',
          updatedAt: '2026-12-08T08:00:00Z'
        }
      },
      temporaryProducts: {
        'TMP-GEN-1': {
          temporaryId: 'TMP-GEN-1',
          brandKey: 'generic',
          brandNameEn: null,
          brandNameAr: null,
          productNameEn: 'Royal Gala Apples',
          productNameAr: 'تفاح رويال جالا',
          wprIdentityType: 'generic',
          wprIdentityQuality: 'supported',
          wprApprovedTaxonomyId: 'produce',
          saleUnitType: 'kg',
          innerPackCount: 1,
          operatorDecision: 'proposed',
          validationWarnings: []
        } as any
      },
      brandSummaries: {},
      totals: {
        totalExtractedOffers: 1,
        uniqueIdentitiesCount: 1,
        cacheMatchesCount: 0,
        deterministicMatchesCount: 0,
        geminiEvaluatedCount: 0,
        proposedExistingCount: 0,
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
    } as unknown as MatchingRunManifest

    // Case A: connection failure during offer_sources preflight
    vi.spyOn(dbResolver, 'createGuardedPgClient').mockImplementation(() => ({
      connect: async () => {
        throw new Error('ECONNREFUSED simulated DB outage')
      },
      query: async () => ({ rows: [] }),
      end: async () => undefined
    }) as any)

    const svc = new CatalogPublicationService(new VerifiedMatchCacheService())
    const preConnErr = await svc.assessPublicationPreflight({
      manifest,
      offers: [offer],
      context: 'PRODUCTION_UI',
      referenceDateIso: '2026-12-08',
      allowIsolatedTestDb: false,
      runDatabaseReconciliation: true,
      readOnlyInspection: true,
      bucketChecker: async () => true
    })
    expect(preConnErr.ready).toBe(false)
    expect(preConnErr.blockingReasons.some((r) => r.includes('PARENT_SOURCE_PREFLIGHT_UNAVAILABLE'))).toBe(true)

    // Case B: query failure on SELECT * FROM public.offer_sources
    vi.spyOn(dbResolver, 'createGuardedPgClient').mockImplementation(() => ({
      connect: async () => undefined,
      query: async (sql: string) => {
        if (sql.includes('FROM public.offer_sources')) {
          throw new Error('statement timeout on offer_sources')
        }
        if (sql.includes("to_regclass('public.offer_sources')")) {
          return { rows: [{ reg: 'public.offer_sources' }] }
        }
        return { rows: [] }
      },
      end: async () => undefined
    }) as any)

    const preQueryErr = await svc.assessPublicationPreflight({
      manifest,
      offers: [offer],
      context: 'PRODUCTION_UI',
      referenceDateIso: '2026-12-08',
      allowIsolatedTestDb: false,
      runDatabaseReconciliation: true,
      readOnlyInspection: true,
      bucketChecker: async () => true
    })
    expect(preQueryErr.ready).toBe(false)
    expect(preQueryErr.blockingReasons.some((r) => r.includes('PARENT_SOURCE_PREFLIGHT_QUERY_FAILED'))).toBe(true)
  })
})
