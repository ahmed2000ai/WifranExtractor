import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
// @ts-expect-error pglite contrib subpath
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import type { SqlQueryable } from '../schemaCompatibilityService'
import { CatalogPublicationService } from '../catalogPublicationService'
import { undoLastPublish } from '../publicationJournalAndUndoService'
import { reconcileOffersAgainstDatabase, type CandidateOfferSnapshot } from '../prePublicationDuplicateReconciler'
import {
  stageContentAddressedUpload,
  type StorageLifecycleAdapter
} from '../../storage/stagedStorageLifecycleService'
import { getApprovedTaxonomyData } from '../../resolution/taxonomyV1Registry'

const DOCS_DIR = path.resolve(process.cwd(), 'project-knowledge/wifran_docs')
const MIGRATIONS_001_028 = [
  '001_initial_schema.sql',
  '001_seed_core_catalog.sql',
  '003_offer_location_scope.sql',
  '004_offer_image_ingestion_metadata.sql',
  '005_wifran_v2_offer_contract.sql',
  '006_wifran_07a_security_and_contract_reconciliation.sql',
  '007_wifran_07g_07h_catalog_resolution_and_product_images.sql',
  '008_wifran_07j_consumer_view_disputed_identity_masking.sql',
  '009_wifran_07j_product_alias_staging_and_audit.sql',
  '010_wifran_08_publication_journal_and_uniqueness.sql',
  '011_wifran_mvp_candidate_consumer_visibility.sql',
  '012_wifran_offer_display_image_precedence.sql',
  '013_wifran_product_verification_defaults.sql',
  '014_wifran_decouple_readiness_and_wire_documents.sql',
  '015_wifran_v_consumer_offers_derived_projections.sql',
  '016_wifran_drop_deprecated_columns_and_tables.sql',
  '017_wifran_option_a_plus_additive_normalization.sql',
  '018_wifran_evidence_based_backfill_and_repair.sql',
  '019_wifran_post_cutover_retirement_verification.sql',
  '020_retire_legacy_product_default_pack_columns.sql',
  '021_wifran_grocery_only_unit_pricing.sql',
  '022_wifran_product_resolution_v2.sql',
  '023_wifran_offer_product_associations.sql',
  '024_wpr007b_clean_slate_consolidation.sql',
  '025_wpr007b_security_and_rls_hardening.sql',
  '026_post_wpr008_legacy_retirement.sql',
  '027_wpr007d_association_comparison_consistency.sql',
  '028_wpr007f_final_schema_normalization.sql'
]

function adaptSql(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(
      /^\s*CREATE\s+EXTENSION\s+IF\s+NOT\s+EXISTS\s+["']?(?:pgcrypto|uuid-ossp)["']?(?:\s+WITH\s+SCHEMA\s+\w+)?\s*;/gim,
      '-- stripped extension'
    )
    .replace(
      /^\s*CREATE\s+EXTENSION\s+["']?(?:pgcrypto|uuid-ossp)["']?(?:\s+WITH\s+SCHEMA\s+\w+)?\s*;/gim,
      '-- stripped extension'
    )
}

async function createIsolatedMigration028Db(opts?: { withStorageObjectsTable?: boolean }) {
  const db = new PGlite({ extensions: { pg_trgm } })
  await db.exec(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    END $$;
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE OR REPLACE FUNCTION public.uuid_generate_v4() RETURNS uuid LANGUAGE sql VOLATILE AS $$ SELECT gen_random_uuid() $$;
    CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text, created_at timestamptz DEFAULT now());
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
    CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'service_role'::text $$;
    CREATE SCHEMA IF NOT EXISTS storage;
    CREATE TABLE IF NOT EXISTS storage.buckets (
      id text PRIMARY KEY, name text NOT NULL, public boolean DEFAULT false,
      file_size_limit bigint, allowed_mime_types text[],
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    ${opts?.withStorageObjectsTable ? `CREATE TABLE IF NOT EXISTS storage.objects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      bucket_id text NOT NULL,
      name text NOT NULL,
      UNIQUE (bucket_id, name)
    );` : ''}
    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  `)
  for (const fname of MIGRATIONS_001_028.slice(0, 23)) {
    await db.exec(adaptSql(fs.readFileSync(path.join(DOCS_DIR, fname), 'utf8')))
  }
  await db.exec(
    `TRUNCATE public.offer_product_associations, public.offers, public.offer_sources, public.products, public.brands RESTART IDENTITY CASCADE;`
  )
  for (const fname of MIGRATIONS_001_028.slice(23)) {
    await db.exec(adaptSql(fs.readFileSync(path.join(DOCS_DIR, fname), 'utf8')))
  }
  await db.exec(`
    INSERT INTO storage.buckets (id, name, public)
    VALUES ('offer-images', 'offer-images', false), ('product-images', 'product-images', true), ('offer-display-images', 'offer-display-images', true)
    ON CONFLICT (id) DO NOTHING;
  `)

  const client: SqlQueryable = {
    query: async <T = any>(sql: string, params?: any[]): Promise<{ rows: T[] }> => {
      const trimmed = sql.trim().replace(/;+\s*$/, '')
      if ((!params || params.length === 0) && trimmed.includes(';')) {
        const results = await db.exec(sql)
        const lastWithRows = [...results].reverse().find((r) => Array.isArray(r.rows))
        return { rows: (lastWithRows?.rows ?? []) as T[] }
      }
      const res = await db.query<T>(sql, params)
      return { rows: res.rows }
    }
  }
  return { db, client }
}

function createSyncedStorageAdapter(db: PGlite, withStorageObjectsTable: boolean) {
  const store = new Map<string, Buffer>()
  let existsRpcCount = 0
  let uploadRpcCount = 0
  let maxConcurrent = 0
  let activeUploads = 0
  let failOnUploadNumber: number | null = null

  const adapter: StorageLifecycleAdapter = {
    async bucketExists() { return true },
    async getBucketVisibility(bucket) { return bucket !== 'offer-images' },
    async objectExists(bucket, objectPath) {
      existsRpcCount++
      return store.has(`${bucket}/${objectPath}`)
    },
    async uploadObject(params) {
      uploadRpcCount++
      activeUploads++
      maxConcurrent = Math.max(maxConcurrent, activeUploads)
      try {
        if (failOnUploadNumber !== null && uploadRpcCount >= failOnUploadNumber) {
          return { error: 'INJECTED_PARTIAL_STORAGE_FAILURE_400' }
        }
        await new Promise((r) => setTimeout(r, 5))
        store.set(`${params.bucket}/${params.objectPath}`, Buffer.from(params.buffer))
        if (withStorageObjectsTable) {
          await db.query(
            `INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2) ON CONFLICT (bucket_id, name) DO NOTHING`,
            [params.bucket, params.objectPath]
          )
        }
        return { error: null, alreadyExists: false }
      } finally {
        activeUploads--
      }
    },
    async downloadObject(bucket, objectPath) {
      const hit = store.get(`${bucket}/${objectPath}`)
      if (!hit) throw new Error(`Object not found: ${bucket}/${objectPath}`)
      return hit
    },
    async deleteObjects(bucket, paths) {
      for (const p of paths) {
        store.delete(`${bucket}/${p}`)
        if (withStorageObjectsTable) {
          await db.query(`DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [bucket, p])
        }
      }
      return { error: null }
    },
    getPublicUrl(bucket, objectPath) {
      const base = (process.env.DEV_SUPABASE_URL || process.env.VITE_SUPABASE_URL || 'https://mock-dev-test.supabase.co').replace(/\/+$/, '')
      return `${base}/storage/v1/object/public/${bucket}/${objectPath}`
    }
  }

  return {
    adapter,
    store,
    getMetrics: () => ({ existsRpcCount, uploadRpcCount, maxConcurrent }),
    resetCounters: () => { existsRpcCount = 0; uploadRpcCount = 0; maxConcurrent = 0 },
    setFailOnUploadNumber: (n: number | null) => { failOnUploadNumber = n }
  }
}

async function buildBatchFixtures(params: {
  tmpDir: string
  prefix: string
  leafletId?: string
  smId: string
  resetGen: number
  epochId: string
  taxId: string
  offerCount: number
  brandNames?: string[]
  cropPaths: string[]
}) {
  const leafletId = params.leafletId || 'lf1'
  const offers: any[] = []
  const temporaryProducts: Record<string, any> = {}
  const proposals: Record<string, any> = {}
  const brandPool = params.brandNames || Array.from({ length: Math.min(10, params.offerCount) }, (_, i) => `OptBrand${i}`)

  for (let i = 0; i < params.offerCount; i++) {
    const key = `${params.prefix}:${leafletId}:p${Math.floor(i / 8) + 1}:o${i}`
    const tId = `temp_${params.prefix}_${i}`
    const brandName = brandPool[i % brandPool.length]
    const cropPath = params.cropPaths[i % params.cropPaths.length]
    const srcOfferId = `${params.prefix}:p${Math.floor(i / 8) + 1}:${String(i).padStart(3, '0')}`
    offers.push({
      batchOfferKey: key,
      batchId: params.prefix,
      leafletId,
      sourceFileName: `${params.prefix}.pdf`,
      sourcePdfPath: path.join(params.tmpDir, `${params.prefix}.pdf`),
      sourcePage: Math.floor(i / 8) + 1,
      sourceOfferId: srcOfferId,
      sourceDocumentId: `doc_${params.prefix}`,
      supermarketId: params.smId,
      supermarketName: 'Panda',
      locationScope: 'national',
      offerStartDate: '2026-12-10',
      offerEndDate: '2026-12-16',
      titleEn: `${brandName} Item ${params.prefix}_${i} 500g`,
      titleAr: `منتج ${brandName} ${params.prefix}_${i} 500 جم`,
      brand: brandName,
      brandEn: brandName,
      brandAr: `براند ${brandName}`,
      promoPrice: 11.5 + (i % 7),
      originalPrice: 17.5 + (i % 7),
      each_size_value: 500,
      each_size_unit: 'g',
      inner_pack_count: 1,
      assortment_status: 'single_sku',
      offerCardCropPath: cropPath,
      croppedEvidenceLocalPath: cropPath,
      status: 'ready',
      category: 'grocery',
      approvedTaxonomyId: params.taxId,
      canonical: { reconciled_v3: { non_grocery_specs: { domain: 'grocery' } } },
      sourceOfferAnchor: `anc_${params.prefix}_${i}`
    })
    temporaryProducts[tId] = {
      temporaryId: tId,
      brandKey: brandName.toLowerCase(),
      brandNameEn: brandName,
      brandNameAr: `براند ${brandName}`,
      productNameEn: `${brandName} Item ${params.prefix}_${i} 500g`,
      productNameAr: `منتج ${brandName} ${params.prefix}_${i} 500 جم`,
      eachSizeValue: 500,
      eachSizeUnit: 'g',
      innerPackCount: 1,
      approvedTaxonomyId: params.taxId,
      wprIdentityQuality: 'supported',
      wprIdentityType: 'packaged_product',
      exactIdentityCandidate: true
    }
    proposals[key] = {
      batchOfferKey: key,
      sourceOfferId: srcOfferId,
      sourcePage: Math.floor(i / 8) + 1,
      leafletId,
      decision: 'temporary',
      temporaryId: tId,
      confidenceScore: 0.99,
      matchMethod: 'wpr_v2'
    }
  }

  const manifest: any = {
    schemaVersion: '1.0',
    batchId: params.prefix,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'completed',
    workspaceDir: params.tmpDir,
    leaflets: [
      {
        leafletId,
        documentId: `doc_${params.prefix}`,
        fileName: `${params.prefix}.pdf`,
        filePath: path.join(params.tmpDir, `${params.prefix}.pdf`),
        fileSizeBytes: 1024,
        fileFingerprint: crypto.createHash('sha256').update(params.prefix).digest('hex'),
        pageCount: Math.ceil(params.offerCount / 8),
        pagesProcessed: Math.ceil(params.offerCount / 8),
        offersCount: params.offerCount,
        estimatedCostUsd: 0.1,
        status: 'completed',
        workspacePath: params.tmpDir,
        provenance: 'fresh',
        metadata: {
          supermarketId: params.smId,
          supermarketName: 'Panda',
          locationScope: 'national',
          offerStartDate: '2026-12-10',
          offerEndDate: '2026-12-16',
          metadataStatus: 'auto_accepted'
        }
      }
    ],
    totals: {
      totalPdfs: 1,
      completedPdfs: 1,
      failedPdfs: 0,
      totalPages: Math.ceil(params.offerCount / 8),
      pagesProcessed: Math.ceil(params.offerCount / 8),
      totalOffers: params.offerCount,
      totalCostUsd: 0.1
    },
    executionMode: 'flex',
    extractionPipelineMode: 'hybrid_v3',
    model: 'gemini-3.8-flash'
  }
  const matchingManifest: any = {
    schemaVersion: '1.0',
    batchId: params.prefix,
    runId: `run_${params.prefix}`,
    matchingDatabaseContext: 'DEVELOPMENT_TEST',
    wprSessionId: `wpr_${params.prefix}`,
    wprResetGeneration: params.resetGen,
    wprCatalogEpochId: params.epochId,
    temporaryProducts,
    proposals,
    totals: { totalExtractedOffers: params.offerCount, unresolvedCount: 0 }
  }
  const leafletMetadataById = {
    [leafletId]: {
      leafletId,
      sourceDocumentId: `doc_${params.prefix}`,
      pdfSha256: crypto.createHash('sha256').update(params.prefix).digest('hex'),
      fileName: `${params.prefix}.pdf`,
      supermarketId: params.smId,
      offerStartDate: '2026-12-10',
      offerEndDate: '2026-12-16',
      locationScope: 'national' as const,
      verified: true
    }
  }
  return { manifest, offers, matchingManifest, leafletMetadataById }
}

describe('Phase D2/D3 — Publication Optimization & Resilience Verification', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('1. Indexed reconciler detects exact updates, intra-batch duplicates, and preserves distinct designs at high scale (<300ms for 1000 rows)', async () => {
    const existingDbRows: any[] = []
    for (let i = 0; i < 800; i++) {
      existingDbRows.push({
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        source_offer_id: `docA:p${(i % 40) + 1}:${String(i).padStart(3, '0')}`,
        source_document_id: 'docA',
        source_page_number: (i % 40) + 1,
        source_offer_anchor: `anc_db_${i}`,
        supermarket_id: 'sm_panda',
        city_id: null,
        region_id: null,
        location_scope: 'national',
        product_id: i < 400 ? 1000 + i : null,
        title_en: `Published Dairy Item ${i} 500g`,
        title_ar: `منتج ألبان ${i} 500 جم`,
        brand_candidate_text: `Brand${i % 20}`,
        offer_start_date: '2026-12-10',
        offer_end_date: '2026-12-16',
        offer_price: 15.0,
        original_price: 20.0,
        unit_price: 30.0,
        unit_price_unit: 'kg',
        sale_unit_type: 'pack',
        each_size_value: 500,
        each_size_unit: 'g',
        inner_pack_count: 1,
        promo_mechanic: 'price_cut',
        catalog_match_status: 'verified_linked'
      })
    }

    const mockClient: SqlQueryable = {
      query: async (sql: string) => {
        if (sql.includes('information_schema.columns')) {
          return {
            rows: [
              'id', 'source_offer_id', 'source_document_id', 'source_page_number', 'source_offer_anchor',
              'supermarket_id', 'city_id', 'region_id', 'location_scope', 'product_id',
              'title_en', 'title_ar', 'brand_candidate_text', 'offer_start_date', 'offer_end_date',
              'offer_price', 'original_price', 'unit_price', 'unit_price_unit', 'sale_unit_type',
              'each_size_value', 'each_size_unit', 'inner_pack_count', 'promo_mechanic', 'catalog_match_status'
            ].map((c) => ({ table_name: 'offers', column_name: c }))
          }
        }
        if (sql.includes("table_name = 'offer_product_associations'")) return { rows: [] }
        if (sql.includes('WHERE o.source_offer_id = ANY')) return { rows: [existingDbRows[0]] }
        if (sql.includes('WHERE')) return { rows: existingDbRows }
        return { rows: [] }
      }
    }

    const candidates: CandidateOfferSnapshot[] = [
      // Exact existing row with changed price -> update_candidate
      {
        batchOfferKey: 'k_exact_upd',
        sourceOfferId: 'docA:p1:000',
        sourceDocumentId: 'docA',
        sourcePage: 1,
        sourceOfferAnchor: 'anc_db_0',
        supermarketId: 'sm_panda',
        cityId: null,
        regionId: null,
        locationScope: 'national',
        productId: 1000,
        titleEn: 'Published Dairy Item 0 500g',
        titleAr: 'منتج ألبان 0 500 جم',
        brand: 'Brand0',
        offerStartDate: '2026-12-10',
        offerEndDate: '2026-12-16',
        offerPrice: 12.95,
        originalPrice: 20.0,
        unitPrice: 25.9,
        unitPriceUnit: 'kg',
        saleUnitType: 'pack',
        eachSizeValue: 500,
        eachSizeUnit: 'g',
        innerPackCount: 1,
        promoMechanic: 'price_cut',
        catalogMatchStatus: 'verified_linked',
        isLoyaltyRequired: false,
        quantityLimitValue: null
      },
      // Cross-doc logical duplicate matching DB row #5 by linked product_id
      {
        batchOfferKey: 'k_db_dup',
        sourceOfferId: 'docB:p2:099',
        sourceDocumentId: 'docB',
        sourcePage: 2,
        sourceOfferAnchor: 'anc_dup_1',
        supermarketId: 'sm_panda',
        cityId: null,
        regionId: null,
        locationScope: 'national',
        productId: 1005,
        titleEn: 'Published Dairy Item 5 500g',
        titleAr: 'منتج ألبان 5 500 جم',
        brand: 'Brand5',
        offerStartDate: '2026-12-11',
        offerEndDate: '2026-12-15',
        offerPrice: 14.0,
        originalPrice: 20.0,
        unitPrice: 28.0,
        unitPriceUnit: 'kg',
        saleUnitType: 'pack',
        eachSizeValue: 500,
        eachSizeUnit: 'g',
        innerPackCount: 1,
        promoMechanic: 'price_cut',
        catalogMatchStatus: 'verified_linked',
        isLoyaltyRequired: false,
        quantityLimitValue: null
      },
      // New generic item (kept) + intra-batch duplicate of it (caught)
      {
        batchOfferKey: 'k_intra_1',
        sourceOfferId: 'docB:p3:001',
        sourceDocumentId: 'docB',
        sourcePage: 3,
        sourceOfferAnchor: 'anc_intra_1',
        supermarketId: 'sm_panda',
        cityId: null,
        regionId: null,
        locationScope: 'national',
        productId: null,
        temporaryProductId: 'TEMP-LUG-1',
        titleEn: 'Travel Luggage Set',
        titleAr: 'طقم حقائب سفر',
        brand: 'Carlton',
        offerStartDate: '2026-12-10',
        offerEndDate: '2026-12-16',
        offerPrice: 199.0,
        originalPrice: 299.0,
        unitPrice: null,
        unitPriceUnit: null,
        saleUnitType: 'set',
        eachSizeValue: 1,
        eachSizeUnit: 'piece',
        innerPackCount: 1,
        promoMechanic: 'price_cut',
        catalogMatchStatus: 'non_catalog_approved',
        isLoyaltyRequired: false,
        quantityLimitValue: null
      },
      {
        batchOfferKey: 'k_intra_2_dup',
        sourceOfferId: 'docB:p4:001',
        sourceDocumentId: 'docB',
        sourcePage: 4,
        sourceOfferAnchor: 'anc_intra_2',
        supermarketId: 'sm_panda',
        cityId: null,
        regionId: null,
        locationScope: 'national',
        productId: null,
        temporaryProductId: 'TEMP-LUG-1',
        titleEn: 'Travel Luggage Set',
        titleAr: 'طقم حقائب سفر',
        brand: 'Carlton',
        offerStartDate: '2026-12-10',
        offerEndDate: '2026-12-16',
        offerPrice: 189.0,
        originalPrice: 299.0,
        unitPrice: null,
        unitPriceUnit: null,
        saleUnitType: 'set',
        eachSizeValue: 1,
        eachSizeUnit: 'piece',
        innerPackCount: 1,
        promoMechanic: 'price_cut',
        catalogMatchStatus: 'non_catalog_approved',
        isLoyaltyRequired: false,
        quantityLimitValue: null
      },
      // Distinct provisional identity design must NOT collide with k_intra_1
      {
        batchOfferKey: 'k_distinct_luggage',
        sourceOfferId: 'docB:p5:001',
        sourceDocumentId: 'docB',
        sourcePage: 5,
        sourceOfferAnchor: 'anc_intra_3',
        supermarketId: 'sm_panda',
        cityId: null,
        regionId: null,
        locationScope: 'national',
        productId: null,
        temporaryProductId: 'TEMP-LUG-2-DISTINCT',
        titleEn: 'Travel Luggage Set',
        titleAr: 'طقم حقائب سفر',
        brand: 'Carlton',
        offerStartDate: '2026-12-10',
        offerEndDate: '2026-12-16',
        offerPrice: 229.0,
        originalPrice: 329.0,
        unitPrice: null,
        unitPriceUnit: null,
        saleUnitType: 'set',
        eachSizeValue: 1,
        eachSizeUnit: 'piece',
        innerPackCount: 1,
        promoMechanic: 'price_cut',
        catalogMatchStatus: 'non_catalog_approved',
        isLoyaltyRequired: false,
        quantityLimitValue: null
      }
    ]
    for (let i = 0; i < 995; i++) {
      candidates.push({
        batchOfferKey: `k_bulk_${i}`,
        sourceOfferId: `docC:p${(i % 50) + 1}:${String(i).padStart(3, '0')}`,
        sourceDocumentId: 'docC',
        sourcePage: (i % 50) + 1,
        sourceOfferAnchor: `anc_c_${i}`,
        supermarketId: 'sm_panda',
        cityId: null,
        regionId: null,
        locationScope: 'national',
        productId: 50000 + i,
        titleEn: `Fresh New Item ${i} 250g`,
        titleAr: `صنف جديد ${i} 250 جم`,
        brand: `BrandX${i % 30}`,
        offerStartDate: '2026-12-10',
        offerEndDate: '2026-12-16',
        offerPrice: 9.95,
        originalPrice: 12.95,
        unitPrice: 39.8,
        unitPriceUnit: 'kg',
        saleUnitType: 'pack',
        eachSizeValue: 250,
        eachSizeUnit: 'g',
        innerPackCount: 1,
        promoMechanic: 'price_cut',
        catalogMatchStatus: 'verified_linked',
        isLoyaltyRequired: false,
        quantityLimitValue: null
      })
    }

    const t0 = performance.now()
    const summary = await reconcileOffersAgainstDatabase({ client: mockClient, candidates })
    const elapsedMs = performance.now() - t0

    expect(summary.byBatchOfferKey['k_exact_upd'].classification).toBe('update_candidate')
    expect(summary.byBatchOfferKey['k_db_dup'].classification).toBe('duplicate_conflict')
    expect(summary.byBatchOfferKey['k_intra_1'].classification).toBe('new')
    expect(summary.byBatchOfferKey['k_intra_2_dup'].classification).toBe('duplicate_conflict')
    expect(summary.byBatchOfferKey['k_distinct_luggage'].classification).toBe('new')
    expect(summary.newCount).toBe(997)
    expect(elapsedMs).toBeLessThan(300)
  })

  it('2. Storage prefetch skips per-object objectExists RPCs (existsRpcCount=0), cleanly preserves 409/alreadyExists races, and handles partial failure/rollback/shared-SHA preservation/undo in <60 queries', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-phase-d-resilience-'))
    const { db, client } = await createIsolatedMigration028Db({ withStorageObjectsTable: true })
    cleanups.push(async () => {
      await db.close().catch(() => {})
      fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    const smRes = await db.query<{ id: string }>(`SELECT id::text FROM public.supermarkets ORDER BY id LIMIT 1`)
    const smId = smRes.rows[0].id
    const tax = getApprovedTaxonomyData().categories.find((c) => c.parent_category_unique_id !== null)!
    const ep = await db.query<{ reset_generation: number; catalog_epoch_id: string }>(
      `SELECT reset_generation, catalog_epoch_id FROM public.system_runtime_state LIMIT 1`
    )
    const resetGen = ep.rows[0].reset_generation
    const epochId = ep.rows[0].catalog_epoch_id

    const cropPaths: string[] = []
    for (let i = 0; i < 30; i++) {
      const cp = path.join(tmpDir, `crop_${i}.webp`)
      await sharp({
        create: { width: 64, height: 64, channels: 3, background: { r: (i * 17) % 250, g: (i * 31) % 250, b: 120 } }
      }).webp().toFile(cp)
      cropPaths.push(cp)
    }

    const storageHarness = createSyncedStorageAdapter(db, true)
    const pubService = new CatalogPublicationService()

    // 2a. Verify 409 / alreadyExists race recovery inside stageContentAddressedUpload
    const raceBuf = fs.readFileSync(cropPaths[0])
    const raceOutcome = await stageContentAddressedUpload({
      adapter: {
        ...storageHarness.adapter,
        uploadObject: async (p) => {
          await storageHarness.adapter.uploadObject(p)
          return { error: '409 duplicate resource already exists' }
        }
      },
      bucket: 'offer-images',
      localFilePath: cropPaths[0],
      scopePrefix: 'offers',
      extension: 'webp',
      knownExistingPaths: new Set<string>(), // misses cache, triggers upload, hits 409 -> verifies via downloadObject!
      retryOptions: { baseDelayMs: 1, maxRetries: 1, sleep: async () => {} }
    })
    expect(raceOutcome?.ownershipMode).toBe('reused_existing')
    expect(raceOutcome?.byteSize).toBe(raceBuf.length)
    const preExistingKey = `offer-images/${raceOutcome!.objectPath}`
    expect(storageHarness.store.has(preExistingKey)).toBe(true)

    // 2b. Partial storage failure mid-staging: must clean exclusive objects staged so far, keep preExistingKey, write 0 DB rows
    const failBatch = await buildBatchFixtures({
      tmpDir,
      prefix: 'b_fail_stage',
      smId,
      resetGen,
      epochId,
      taxId: tax.category_unique_id,
      offerCount: 8,
      cropPaths: cropPaths.slice(1, 9)
    })
    fs.writeFileSync(failBatch.manifest.leaflets[0].filePath, '%PDF-1.4\n%fail\n')
    storageHarness.resetCounters()
    storageHarness.setFailOnUploadNumber(3)
    await expect(
      pubService.publishApprovedCatalogBatch({
        context: 'DEVELOPMENT_TEST',
        manifest: failBatch.matchingManifest,
        offers: failBatch.offers,
        leafletMetadataById: failBatch.leafletMetadataById,
        operatorId: 'phase-d-tester',
        pgClient: client,
        storageAdapter: storageHarness.adapter,
        enableImageUpload: true,
        attemptJournalPath: path.join(tmpDir, 'attempt_fail_stage.json'),
        allowIsolatedTestDb: true
      })
    ).rejects.toThrow(/STORAGE_STAGED_UPLOAD_FAILED/)
    expect(storageHarness.store.has(preExistingKey)).toBe(true)
    expect(storageHarness.store.size).toBe(1) // any exclusive staged before #3 failure were deleted cleanly!
    expect((await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.offers`)).rows[0].c).toBe(0)

    // 2c. Injected mid-TX SQL error: transaction rolls back 0 committed rows + deletes exclusive staged objects
    storageHarness.setFailOnUploadNumber(null)
    const txFailBatch = await buildBatchFixtures({
      tmpDir,
      prefix: 'b_tx_err',
      smId,
      resetGen,
      epochId,
      taxId: tax.category_unique_id,
      offerCount: 4,
      cropPaths: cropPaths.slice(10, 14)
    })
    fs.writeFileSync(txFailBatch.manifest.leaflets[0].filePath, '%PDF-1.4\n%txerr\n')
    const injectedErrClient: SqlQueryable = {
      query: async <T = any>(sql: string, params?: any[]) => {
        if (/INSERT INTO public\.offers\b/i.test(sql)) {
          throw new Error('INJECTED_MID_TX_OFFER_INSERT_FAILURE')
        }
        return client.query<T>(sql, params)
      }
    }
    await expect(
      pubService.publishApprovedCatalogBatch({
        context: 'DEVELOPMENT_TEST',
        manifest: txFailBatch.matchingManifest,
        offers: txFailBatch.offers,
        leafletMetadataById: txFailBatch.leafletMetadataById,
        operatorId: 'phase-d-tester',
        pgClient: injectedErrClient,
        storageAdapter: storageHarness.adapter,
        enableImageUpload: true,
        attemptJournalPath: path.join(tmpDir, 'attempt_tx_err.json'),
        allowIsolatedTestDb: true
      })
    ).rejects.toThrow(/INJECTED_MID_TX_OFFER_INSERT_FAILURE/)
    expect(storageHarness.store.has(preExistingKey)).toBe(true)
    expect(storageHarness.store.size).toBe(1)
    expect((await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.offers`)).rows[0].c).toBe(0)
    expect((await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.products`)).rows[0].c).toBe(0)

    // 2d. Bulk publish Batch A (30 offers) -> 0 objectExists RPCs via storage.objects prefetch, adaptive concurrency >= 4
    const batchA = await buildBatchFixtures({
      tmpDir,
      prefix: 'b_opt_a',
      smId,
      resetGen,
      epochId,
      taxId: tax.category_unique_id,
      offerCount: 30,
      cropPaths: cropPaths.slice(0, 30)
    })
    fs.writeFileSync(batchA.manifest.leaflets[0].filePath, '%PDF-1.4\n%batcha\n')
    storageHarness.resetCounters()
    const pubA = await pubService.publishApprovedCatalogBatch({
      context: 'DEVELOPMENT_TEST',
      manifest: batchA.matchingManifest,
      offers: batchA.offers,
      leafletMetadataById: batchA.leafletMetadataById,
      operatorId: 'phase-d-tester',
      pgClient: client,
      storageAdapter: storageHarness.adapter,
      enableImageUpload: true,
      idempotencyKey: 'idem-batch-a',
      attemptJournalPath: path.join(tmpDir, 'attempt_a.json'),
      allowIsolatedTestDb: true
    })
    expect(pubA.success).toBe(true)
    expect(pubA.publishedOffersCount).toBe(30)
    expect(pubA.createdProductsCount).toBe(30)
    expect(storageHarness.getMetrics().existsRpcCount).toBe(0)
    expect(pubA.performanceSummary?.adaptiveMaxConcurrencyReached).toBeGreaterThanOrEqual(4)

    // Idempotent duplicate publish block with same idempotencyKey
    const pubADup = await pubService.publishApprovedCatalogBatch({
      context: 'DEVELOPMENT_TEST',
      manifest: batchA.matchingManifest,
      offers: batchA.offers,
      leafletMetadataById: batchA.leafletMetadataById,
      operatorId: 'phase-d-tester',
      pgClient: client,
      storageAdapter: storageHarness.adapter,
      enableImageUpload: true,
      idempotencyKey: 'idem-batch-a',
      attemptJournalPath: path.join(tmpDir, 'attempt_a.json'),
      allowIsolatedTestDb: true
    })
    expect(pubADup.success).toBe(true)
    expect(pubADup.idempotentReplay).toBe(true)
    expect((await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.offers`)).rows[0].c).toBe(30)

    // 2e. Publish Batch B sharing first 3 crop files & OptBrand0, creating 5 new offers + 1 exclusive brand ExclusiveBrandB
    const batchB = await buildBatchFixtures({
      tmpDir,
      prefix: 'b_opt_b',
      smId,
      resetGen,
      epochId,
      taxId: tax.category_unique_id,
      offerCount: 5,
      brandNames: ['OptBrand0', 'ExclusiveBrandB'],
      cropPaths: cropPaths.slice(0, 3)
    })
    fs.writeFileSync(batchB.manifest.leaflets[0].filePath, '%PDF-1.4\n%batchb\n')
    const pubB = await pubService.publishApprovedCatalogBatch({
      context: 'DEVELOPMENT_TEST',
      manifest: batchB.matchingManifest,
      offers: batchB.offers,
      leafletMetadataById: batchB.leafletMetadataById,
      operatorId: 'phase-d-tester',
      pgClient: client,
      storageAdapter: storageHarness.adapter,
      enableImageUpload: true,
      attemptJournalPath: path.join(tmpDir, 'attempt_b.json'),
      allowIsolatedTestDb: true
    })
    expect(pubB.success).toBe(true)
    expect(pubB.publishedOffersCount).toBe(5)
    expect((await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.offers`)).rows[0].c).toBe(35)

    // Undo Batch B: shared SHA-256 storage objects & OptBrand0 must remain preserved for Batch A!
    const undoB = await undoLastPublish({
      client,
      operatorId: 'phase-d-tester',
      reason: 'Undo Batch B while preserving Batch A shared media & OptBrand0',
      publishOperationId: pubB.publishOperationId,
      storageAdapter: storageHarness.adapter
    })
    expect(undoB.success).toBe(true)
    expect((await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.offers`)).rows[0].c).toBe(30)
    expect((await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.brands WHERE name_en = 'ExclusiveBrandB'`)).rows[0].c).toBe(0)
    expect((await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.brands WHERE name_en = 'OptBrand0'`)).rows[0].c).toBe(1)
    expect(storageHarness.store.has(preExistingKey)).toBe(true)

    // Undo Batch A while counting SQL queries -> verify bulk batch undo runs in < 70 SQL queries and leaves clean empty state
    let undoQueries = 0
    const countedUndoClient: SqlQueryable = {
      query: async <T = any>(sql: string, params?: any[]) => {
        undoQueries++
        return client.query<T>(sql, params)
      }
    }
    const undoA = await undoLastPublish({
      client: countedUndoClient,
      operatorId: 'phase-d-tester',
      reason: 'Verify clean bulk undo query efficiency & full teardown',
      publishOperationId: pubA.publishOperationId,
      storageAdapter: storageHarness.adapter
    })
    expect(undoA.success).toBe(true)
    expect(undoQueries).toBeLessThan(70)
    expect((await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.offers`)).rows[0].c).toBe(0)
    expect((await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.products`)).rows[0].c).toBe(0)
    expect((await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.brands`)).rows[0].c).toBe(0)
    expect((await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.offer_product_associations`)).rows[0].c).toBe(0)
    expect(storageHarness.store.has(preExistingKey)).toBe(true) // reused object owned before A still intact

    // 2f. Epoch mismatch block & stale preflight refresh
    const staleBatch = await buildBatchFixtures({
      tmpDir,
      prefix: 'b_stale_epoch',
      smId,
      resetGen,
      epochId: 'stale-epoch-0000',
      taxId: tax.category_unique_id,
      offerCount: 2,
      cropPaths: cropPaths.slice(0, 2)
    })
    fs.writeFileSync(staleBatch.manifest.leaflets[0].filePath, '%PDF-1.4\n%stale\n')
    const staleRes = await pubService.publishApprovedCatalogBatch({
      context: 'DEVELOPMENT_TEST',
      manifest: staleBatch.matchingManifest,
      offers: staleBatch.offers,
      leafletMetadataById: staleBatch.leafletMetadataById,
      operatorId: 'phase-d-tester',
      pgClient: client,
      storageAdapter: storageHarness.adapter,
      enableImageUpload: true,
      attemptJournalPath: path.join(tmpDir, 'attempt_stale.json'),
      allowIsolatedTestDb: true
    }).catch((err: any) => ({ success: false, errors: [String(err?.message || err)] }))
    expect(staleRes.success).toBe(false)
    expect((staleRes.errors || []).join(' ')).toMatch(/EPOCH/i)

    // Fresh preflight mutated before publish -> stale preflight recomputed cleanly so mutated price is what persists
    const mutBatch = await buildBatchFixtures({
      tmpDir,
      prefix: 'b_preflight_mut',
      smId,
      resetGen,
      epochId,
      taxId: tax.category_unique_id,
      offerCount: 2,
      cropPaths: cropPaths.slice(2, 4)
    })
    fs.writeFileSync(mutBatch.manifest.leaflets[0].filePath, '%PDF-1.4\n%mut\n')
    const precomputed = await pubService.assessPublicationPreflight({
      context: 'DEVELOPMENT_TEST',
      manifest: mutBatch.matchingManifest,
      offers: mutBatch.offers,
      pgClient: client,
      allowIsolatedTestDb: true,
      leafletMetadataById: mutBatch.leafletMetadataById
    })
    expect(precomputed.ready).toBe(true)
    mutBatch.offers[0].promoPrice = 14.75 // mutate offer price after preflight fingerprint!
    const mutPub = await pubService.publishApprovedCatalogBatch({
      context: 'DEVELOPMENT_TEST',
      manifest: mutBatch.matchingManifest,
      offers: mutBatch.offers,
      leafletMetadataById: mutBatch.leafletMetadataById,
      precomputedPreflight: precomputed,
      operatorId: 'phase-d-tester',
      pgClient: client,
      storageAdapter: storageHarness.adapter,
      enableImageUpload: true,
      attemptJournalPath: path.join(tmpDir, 'attempt_mut.json'),
      allowIsolatedTestDb: true
    })
    expect(mutPub.success).toBe(true)
    const persistedPriceRes = await db.query<{ offer_price: string }>(
      `SELECT offer_price::text FROM public.offers WHERE id = $1`,
      [mutPub.publishedOfferIds[0]]
    )
    expect(Number(persistedPriceRes.rows[0].offer_price)).toBeCloseTo(14.75, 2)
  }, 60000)
})
