import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
// @ts-expect-error pglite contrib subpath
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import type { BatchManifest, UnifiedBatchOffer } from '../../../shared/types/batchExtraction'
import type { MatchingRunManifest } from '../../../shared/types/catalogMatching'
import {
  WOR_INPUT_SCHEMA_VERSION,
  WOR_INPUT_SCHEMA_VERSION_1_0,
  WOR_LEGACY_PROMOTION_ONLY_REVIEW_QUESTION,
  WOR_OUTPUT_SCHEMA_VERSION,
  WOR_OUTPUT_SCHEMA_VERSION_1_0,
  type WorOutputPayload
} from '../../../shared/types/offerRecoveryV1'
import {
  WPR_OUTPUT_SCHEMA_VERSION,
  WPR_TAXONOMY_VERSION
} from '../../../shared/types/productResolutionV2'
import { computeBatchWorkflowState } from '../../../shared/utils/batchWorkflowState'
import { resolveIntraBatchSameProductPriceOverlaps } from '../../../shared/utils/intraBatchOverlapPolicy'
import { assessOfferPublicationOutcome } from '../../../shared/utils/nonCatalogPublicationPolicy'
import { summarizeBatchReviewTriage } from '../../../shared/utils/reviewTriageClassifier'
import { CatalogPublicationService } from '../../db/catalogPublicationService'
import { undoLastPublish } from '../../db/publicationJournalAndUndoService'
import type { SqlQueryable } from '../../db/schemaCompatibilityService'
import {
  assessWpr010bProductionRepair,
  executeWpr010bProductionRepair
} from '../../db/wpr010bProductionRepairService'
import {
  createInMemoryStorageAdapter,
  stageContentAddressedUpload
} from '../../storage/stagedStorageLifecycleService'
import { getApprovedTaxonomyData, taxonomyIdToDeterministicUuid } from '../taxonomyV1Registry'
import { WorBatchExportService, selectRecoveryCandidates } from '../worBatchExportService'
import {
  WorRecoveryImportService,
  applyWorRecoveryOverlayToOffers
} from '../worRecoveryImportService'
import {
  WprBatchExportService,
  loadActiveCatalogSnapshotFromDb,
  sharedWprBatchExportService
} from '../wprBatchExportService'
import { WprReconciliationService } from '../wprReconciliationService'
import { loadSystemRuntimeState } from '../wprSessionEpochGuard'
import { readZipBuffer } from '../wprZipArchive'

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

function makeQueryable(db: PGlite): SqlQueryable {
  return {
    query: async <T = any>(sql: string, params?: any[]): Promise<{ rows: T[] }> => {
      const trimmed = sql.trim().replace(/;+\s*$/, '')
      if ((!params || params.length === 0) && trimmed.includes(';')) {
        const results = await db.exec(sql)
        const lastWithRows = [...results].reverse().find((r) => Array.isArray(r.rows))
        return { rows: (lastWithRows?.rows ?? []) as T[] }
      }
      const res = await db.query<T>(sql, params)
      return { rows: res.rows as T[] }
    }
  }
}

async function createIsolated028Db(): Promise<{ db: PGlite; client: SqlQueryable }> {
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
    CREATE TABLE IF NOT EXISTS storage.buckets (id text PRIMARY KEY, name text NOT NULL, public boolean DEFAULT false, file_size_limit bigint, allowed_mime_types text[], created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  `)

  for (const fname of MIGRATIONS_001_028.slice(0, 23)) {
    await db.exec(adaptSql(fs.readFileSync(path.join(DOCS_DIR, fname), 'utf8')))
  }
  await db.exec(`
    TRUNCATE public.offer_product_associations, public.offers, public.offer_sources, public.products, public.brands RESTART IDENTITY CASCADE;
    SELECT setval('public.products_id_seq', 1075, true);
  `)
  for (const fname of MIGRATIONS_001_028.slice(23)) {
    await db.exec(adaptSql(fs.readFileSync(path.join(DOCS_DIR, fname), 'utf8')))
  }
  await db.exec(`
    INSERT INTO storage.buckets (id, name, public)
    VALUES
      ('offer-images', 'offer-images', false),
      ('product-images', 'product-images', true),
      ('offer-display-images', 'offer-display-images', true)
    ON CONFLICT (id) DO NOTHING;
  `)
  return { db, client: makeQueryable(db) }
}

function makeTinyPng(dir: string, name: string, variantSeed = 0): string {
  const p = path.join(dir, name)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const header = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex')
  const tail = Buffer.from([variantSeed & 0xff, (variantSeed >> 8) & 0xff, 0x49, 0x45, 0x4e, 0x44])
  fs.writeFileSync(p, Buffer.concat([header, tail]))
  return p
}

function makeWebpBuffer(seed = 1): Buffer {
  // Valid RIFF....WEBP VP8  minimal header + seed bytes for magic-byte + SHA-256 verification
  const riff = Buffer.from('524946461800000057454250565038200c0000003001009d012a010001000200', 'hex')
  return Buffer.concat([riff, Buffer.from([seed & 0xff, (seed >> 8) & 0xff])])
}

function makeBaseOffer(opts: {
  batchId: string
  leafletId: string
  sourceOfferId: string
  page: number
  titleEn: string
  titleAr: string
  brand?: string | null
  promoPrice: number | null
  originalPrice?: number | null
  eachSizeValue?: number | null
  eachSizeUnit?: string | null
  innerPackCount?: number | null
  saleUnitType?: string | null
  assortmentStatus?: 'single_sku' | 'multiple_variants' | 'unknown_composition' | null
  offerStartDate?: string
  offerEndDate?: string
  supermarketId?: string
  supermarketName?: string
  cityId?: string
  regionId?: string
  offerCardCropPath?: string | null
  originalPageImagePath?: string | null
  quarantineReasons?: string[]
  blockingErrors?: string[]
  conflictCodes?: string[]
  canonical?: any
}): UnifiedBatchOffer {
  const key = `${opts.batchId}:${opts.leafletId}:${opts.page}:${opts.sourceOfferId}`
  return {
    batchOfferKey: key,
    batchId: opts.batchId,
    leafletId: opts.leafletId,
    sourceDocumentId: `doc_${opts.leafletId}`,
    sourceFileName: `${opts.leafletId}.pdf`,
    sourcePdfPath: `C:/leaflets/${opts.leafletId}.pdf`,
    sourceFileFingerprint: `fp_${opts.leafletId}`,
    sourcePage: opts.page,
    sourceOfferId: opts.sourceOfferId,
    sourceOfferAnchor: `anchor_${opts.sourceOfferId}`,
    canonicalSourceId: opts.sourceOfferId,
    supermarketId: opts.supermarketId || 'SM_PLACEHOLDER',
    supermarketName: opts.supermarketName || 'Panda',
    supermarketNameAr: opts.supermarketName === 'Al Raya' ? 'الراية' : 'بنده',
    locationScope: 'city',
    locationLabel: 'Jeddah',
    cityId: opts.cityId || 'CITY_PLACEHOLDER',
    regionId: opts.regionId || 'REGION_PLACEHOLDER',
    offerStartDate: opts.offerStartDate || '2026-12-09',
    offerEndDate: opts.offerEndDate || '2026-12-15',
    currency: 'SAR',
    leafletTitle: 'Weekly Flyer',
    metadataVerified: true,
    metadataStatus: 'auto_accepted',
    titleAr: opts.titleAr,
    titleEn: opts.titleEn,
    brand: opts.brand ?? null,
    brandEn: opts.brand ?? null,
    brandAr: null,
    category: 'Grocery',
    productDomain: 'grocery',
    promoPrice: opts.promoPrice,
    originalPrice: opts.originalPrice ?? null,
    discountPercent: null,
    priceBefore: opts.originalPrice ?? null,
    priceAfter: opts.promoPrice,
    sizeOrWeight:
      opts.eachSizeValue && opts.eachSizeUnit ? `${opts.eachSizeValue} ${opts.eachSizeUnit}` : null,
    each_size_value: opts.eachSizeValue ?? null,
    each_size_unit: opts.eachSizeUnit ?? null,
    inner_pack_count: opts.innerPackCount ?? 1,
    sale_unit_type: opts.saleUnitType ?? 'pack',
    price_basis: 'each',
    promo_mechanic: 'price_cut',
    assortment_status: opts.assortmentStatus ?? 'unknown_composition',
    productCardShape: 'single_item',
    offerCardCropPath: opts.offerCardCropPath ?? null,
    productThumbCropPath: null,
    originalPageImagePath: opts.originalPageImagePath ?? null,
    cropConfidence: 0.96,
    confidence: 'high',
    extractionStatus: 'ok',
    isValid: (opts.blockingErrors?.length ?? 0) === 0 && (opts.quarantineReasons?.length ?? 0) === 0,
    warnings: [],
    blockingErrors: opts.blockingErrors ?? [],
    quarantineReasons: opts.quarantineReasons ?? [],
    conflictCodes: opts.conflictCodes ?? [],
    requiresReview: (opts.quarantineReasons?.length ?? 0) > 0,
    status: 'ready_for_matching',
    canonical: opts.canonical ?? {
      source: { source_item_number: opts.sourceOfferId }
    },
    unitPriceNormalized: null,
    unitPriceNormalizedUnit: null,
    loyaltyRequired: false,
    loyaltyProgramName: null
  } as unknown as UnifiedBatchOffer
}

describe('WPR-010B — Authoritative Product Classification, Offer Display Images, Workflow Gating & WOR v1.1 Suite', () => {
  let db: PGlite
  let client: SqlQueryable
  let dbSmPandaId: string
  let dbSmAlRayaId: string
  let dbCityId: string
  let dbRegionId: string
  let tempRoot: string
  let riceLeafCatId: string
  let snackLeafCatId: string
  let beverageLeafCatId: string

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-wpr010b-'))
    const iso = await createIsolated028Db()
    db = iso.db
    client = iso.client

    // Use seeded supermarkets, region, city & active Taxonomy v1.0 categories from Migrations 001..028
    dbSmPandaId = 'c2cc16c2-0001-4444-b000-c00000000001'
    const rayaUuid = crypto.randomUUID()
    const smRaya = await client.query<{ id: string }>(
      `INSERT INTO public.supermarkets (id, name_en, name_ar, slug, code, is_active)
       VALUES ($1::uuid, 'Al Raya', 'الراية', 'al-raya-010b', 'RAYA10B', true)
       ON CONFLICT (slug) DO UPDATE SET name_en = EXCLUDED.name_en
       RETURNING id::text AS id`,
      [rayaUuid]
    )
    dbSmAlRayaId = smRaya.rows[0].id
    dbRegionId = 'b144b6c8-2222-4444-b000-000000000002'
    dbCityId = 'a6f7b140-0002-4444-a000-000000000002'

    const catRes = await client.query<{ taxonomy_id: string; name_en: string }>(
      `SELECT taxonomy_id, name_en FROM public.categories WHERE is_active = true AND parent_id IS NOT NULL AND taxonomy_id IS NOT NULL ORDER BY taxonomy_id`
    )
    const riceRow = catRes.rows.find((c) => /rice|grains/i.test(c.name_en)) || catRes.rows[0]
    const otherRows = catRes.rows.filter((c) => c.taxonomy_id !== riceRow.taxonomy_id)
    riceLeafCatId = riceRow.taxonomy_id
    snackLeafCatId = otherRows[0].taxonomy_id
    beverageLeafCatId = otherRows[1].taxonomy_id
    void getApprovedTaxonomyData
    void taxonomyIdToDeterministicUuid
  })

  afterAll(async () => {
    await db?.close().catch(() => {})
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('1. classifies supported newly created & split single SKUs as single_sku + confirmed_exact while preserving genuine assortments, bundles & provisional items', async () => {
    const workDir = path.join(tempRoot, 't1_classification')
    fs.mkdirSync(workDir, { recursive: true })
    const cropSingle = makeTinyPng(workDir, 'crop_single.png', 1)
    const cropSplitChild = makeTinyPng(workDir, 'crop_split.png', 2)
    const cropProv = makeTinyPng(workDir, 'crop_prov.png', 3)
    const cropAssort = makeTinyPng(workDir, 'crop_assort.png', 4)

    // Policy check directly: Hybrid V3 confirmed_single_sku + split child inheriting multiple_variants + ambiguous flavor regex
    const singlePolicy = assessOfferPublicationOutcome({
      offer: makeBaseOffer({
        batchId: 'b1',
        leafletId: 'l1',
        sourceOfferId: 's1',
        page: 1,
        titleEn: 'White Swan Calrose Rice',
        titleAr: 'أرز كالروز وايت سوان',
        promoPrice: 28.99,
        eachSizeValue: 4.5,
        eachSizeUnit: 'kg',
        canonical: { reconciled_v3: { assortment_status: 'confirmed_single_sku' } }
      }),
      proposal: {
        batchOfferKey: 'b1:l1:1:s1',
        decision: 'temporary',
        temporaryId: 'NEW-001',
        wprResolution: {
          status: 'mapped',
          scope: 'single',
          coverage: 'complete',
          associationQuality: 'supported',
          exactComparisonAllowed: true,
          singleMember: true,
          memberLinks: [{ targetKind: 'new', tempRef: 'NEW-001', quality: 'supported', approvedTaxonomyId: riceLeafCatId }]
        }
      } as any
    })
    expect(singlePolicy.assortmentStatus).toBe('single_sku')
    expect(singlePolicy.outcome).not.toBe('quarantined')
    expect(singlePolicy.comparisonDisabled).toBe(false)

    const splitChildPolicy = assessOfferPublicationOutcome({
      offer: makeBaseOffer({
        batchId: 'b1',
        leafletId: 'l1',
        sourceOfferId: 's2__split_1',
        page: 2,
        titleEn: 'Almarai Flavored Full Fat Milk Assorted Flavor 1L',
        titleAr: 'حليب المراعي ١ لتر',
        promoPrice: 6.5,
        eachSizeValue: 1,
        eachSizeUnit: 'liter',
        assortmentStatus: 'multiple_variants',
        canonical: { reconciled_v3: { assortment_status: 'multiple_variants' } }
      }),
      proposal: {
        batchOfferKey: 'b1:l1:2:s2__split_1',
        decision: 'temporary',
        temporaryId: 'NEW-002',
        wprResolution: {
          status: 'mapped',
          scope: 'single',
          coverage: 'complete',
          associationQuality: 'supported',
          exactComparisonAllowed: true,
          singleMember: true,
          memberLinks: [{ targetKind: 'new', tempRef: 'NEW-002', quality: 'supported', approvedTaxonomyId: snackLeafCatId }]
        }
      } as any
    })
    expect(splitChildPolicy.assortmentStatus).toBe('single_sku')

    const genuineAssortmentPolicy = assessOfferPublicationOutcome({
      offer: makeBaseOffer({
        batchId: 'b1',
        leafletId: 'l1',
        sourceOfferId: 's3',
        page: 3,
        titleEn: 'Fairy Dishwashing Liquid Assorted Scents 750ml',
        titleAr: 'فيري سائل غسيل الصحون أنواع',
        promoPrice: 12.95,
        eachSizeValue: 750,
        eachSizeUnit: 'ml',
        assortmentStatus: 'multiple_variants',
        canonical: {
          reconciled_v3: { assortment_status: 'multiple_variants', known_options: ['Lemon', 'Original'] }
        }
      }),
      proposal: {
        batchOfferKey: 'b1:l1:3:s3',
        decision: 'temporary',
        temporaryId: 'NEW-003',
        wprResolution: {
          status: 'mapped',
          scope: 'assortment',
          coverage: 'partial',
          associationQuality: 'likely',
          exactComparisonAllowed: false,
          singleMember: false,
          memberLinks: [
            { targetKind: 'new', tempRef: 'NEW-003', quality: 'likely', approvedTaxonomyId: beverageLeafCatId },
            { targetKind: 'new', tempRef: 'NEW-004', quality: 'likely', approvedTaxonomyId: beverageLeafCatId }
          ]
        }
      } as any
    })
    expect(genuineAssortmentPolicy.assortmentStatus).toBe('multiple_variants')

    // End-to-end WPR export -> import (new_ref->new supported + provisional + assortment) -> reconcile -> PGlite publish -> verify views
    const oPanda = makeBaseOffer({
      batchId: 'b-class-1',
      leafletId: 'l-panda',
      sourceOfferId: 'l-panda_p001_001',
      page: 1,
      titleEn: 'White Swan Calrose Rice 4.5 kg',
      titleAr: 'أرز كالروز وايت سوان ٤.٥ كجم',
      brand: 'White Swan',
      promoPrice: 30.99,
      eachSizeValue: 4.5,
      eachSizeUnit: 'kg',
      saleUnitType: 'pack',
      assortmentStatus: 'unknown_composition',
      supermarketId: dbSmPandaId,
      supermarketName: 'Panda',
      cityId: dbCityId,
      regionId: dbRegionId,
      offerCardCropPath: cropSingle,
      canonical: {
        source: { source_item_number: 'l-panda_p001_001' },
        reconciled_v3: { assortment_status: 'confirmed_single_sku' }
      }
    })
    const oRaya = makeBaseOffer({
      batchId: 'b-class-1',
      leafletId: 'l-raya',
      sourceOfferId: 'l-raya_p002_001',
      page: 2,
      titleEn: 'White Swan Calrose Rice 4.5kg Special',
      titleAr: 'أرز وايت سوان ٤.٥ كجم',
      brand: 'White Swan',
      promoPrice: 28.99,
      eachSizeValue: 4.5,
      eachSizeUnit: 'kg',
      saleUnitType: 'pack',
      assortmentStatus: 'multiple_variants',
      supermarketId: dbSmAlRayaId,
      supermarketName: 'Al Raya',
      cityId: dbCityId,
      regionId: dbRegionId,
      offerCardCropPath: cropSplitChild
    })
    const oProv = makeBaseOffer({
      batchId: 'b-class-1',
      leafletId: 'l-panda',
      sourceOfferId: 'l-panda_p001_002',
      page: 1,
      titleEn: 'Local Sesame Halawa 250g',
      titleAr: 'حلاوة طحينية محلية ٢٥٠ جم',
      brand: null,
      promoPrice: 12.0,
      eachSizeValue: 250,
      eachSizeUnit: 'g',
      assortmentStatus: 'unknown_composition',
      supermarketId: dbSmPandaId,
      supermarketName: 'Panda',
      cityId: dbCityId,
      regionId: dbRegionId,
      offerCardCropPath: cropProv
    })
    const oAssort = makeBaseOffer({
      batchId: 'b-class-1',
      leafletId: 'l-panda',
      sourceOfferId: 'l-panda_p001_003',
      page: 1,
      titleEn: 'Mixed Juice Cans Assorted Flavors 250ml',
      titleAr: 'عصير معلب نكهات متنوعة ٢٥٠ مل',
      brand: 'Rani',
      promoPrice: 14.5,
      eachSizeValue: 250,
      eachSizeUnit: 'ml',
      assortmentStatus: 'multiple_variants',
      supermarketId: dbSmPandaId,
      supermarketName: 'Panda',
      cityId: dbCityId,
      regionId: dbRegionId,
      offerCardCropPath: cropAssort
    })
    const offers = [oPanda, oRaya, oProv, oAssort]
    const bManifest: BatchManifest = {
      schemaVersion: '1.0',
      batchId: 'b-class-1',
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z',
      status: 'completed',
      extractionStatus: 'completed',
      reviewStatus: 'in_review',
      publicationStatus: 'not_published',
      workspaceDir: workDir,
      executionMode: 'flex',
      model: 'gemini-3.8-flash-medium',
      totals: {
        totalPdfs: 2,
        completedPdfs: 2,
        failedPdfs: 0,
        cancelledPdfs: 0,
        totalPages: 2,
        pagesProcessed: 2,
        totalOffers: 4,
        totalCostUsd: 0.02
      },
      leaflets: [
        {
          leafletId: 'l-panda',
          documentId: 'doc_panda',
          fileName: 'panda.pdf',
          filePath: 'C:/tmp/panda.pdf',
          fileSizeBytes: 100,
          fileFingerprint: 'fp_panda',
          pageCount: 1,
          pagesProcessed: 1,
          offersCount: 3,
          estimatedCostUsd: 0.01,
          provenance: 'fresh',
          status: 'completed',
          workspacePath: workDir,
          metadata: {
            supermarketId: dbSmPandaId,
            supermarketName: 'Panda',
            locationScope: 'city',
            cityId: dbCityId,
            regionId: dbRegionId,
            offerStartDate: '2026-12-09',
            offerEndDate: '2026-12-15',
            verified: true,
            metadataStatus: 'auto_accepted'
          }
        },
        {
          leafletId: 'l-raya',
          documentId: 'doc_raya',
          fileName: 'raya.pdf',
          filePath: 'C:/tmp/raya.pdf',
          fileSizeBytes: 100,
          fileFingerprint: 'fp_raya',
          pageCount: 1,
          pagesProcessed: 1,
          offersCount: 1,
          estimatedCostUsd: 0.01,
          provenance: 'fresh',
          status: 'completed',
          workspacePath: workDir,
          metadata: {
            supermarketId: dbSmAlRayaId,
            supermarketName: 'Al Raya',
            locationScope: 'city',
            cityId: dbCityId,
            regionId: dbRegionId,
            offerStartDate: '2026-12-09',
            offerEndDate: '2026-12-15',
            verified: true,
            metadataStatus: 'auto_accepted'
          }
        }
      ],
      publishedOffers: {}
    }
    fs.writeFileSync(path.join(workDir, 'batch-manifest.json'), JSON.stringify(bManifest))

    const wprExporter = new WprBatchExportService()
    const snap = await loadActiveCatalogSnapshotFromDb(client)
    const expSess = await wprExporter.exportResolutionBatches({
      batchId: 'b-class-1',
      batchDir: workDir,
      offers,
      batchManifest: bManifest,
      databaseContext: 'DEVELOPMENT_TEST',
      pgClient: client,
      catalogSnapshot: snap
    })
    const batchRec = expSess.batches[0]
    const uid = (k: string) => batchRec.uniqueIdByOfferKey[k]
    const wprJson = {
      schema_version: WPR_OUTPUT_SCHEMA_VERSION,
      batch_id: batchRec.resBatchId,
      taxonomy_version: WPR_TAXONOMY_VERSION,
      input_archive_sha256: batchRec.inputArchiveSha256,
      taxonomy_sha256: batchRec.taxonomySha256,
      normalized_offers_sha256: batchRec.normalizedOffersSha256,
      catalog_sha256: batchRec.catalogSha256,
      catalog_snapshot_sha256: batchRec.catalogSnapshotSha256,
      job_status: 'complete',
      new_products: [
        {
          new_ref: 'NEW-000001',
          name_en: 'White Swan Calrose Rice 4.5 kg',
          name_ar: 'أرز كالروز وايت سوان ٤.٥ كجم',
          brand_en: 'White Swan',
          brand_ar: 'وايت سوان',
          variant_en: 'Calrose Rice',
          variant_ar: 'أرز كالروز',
          package_form: 'bag',
          model: null,
          unbranded: false,
          identity_type: 'packaged_product',
          quality: 'supported',
          category: riceLeafCatId,
          size_value: 4500,
          size_unit: 'g',
          pack_count: 1,
          packaging: 'individual',
          sale_unit_type: 'pack',
          attributes: {},
          brand_id: null,
          identity_fingerprints: []
        },
        {
          new_ref: 'NEW-000002',
          name_en: 'Local Sesame Halawa 250g',
          name_ar: 'حلاوة طحينية محلية ٢٥٠ جم',
          brand_en: null,
          brand_ar: null,
          variant_en: null,
          variant_ar: null,
          package_form: 'tub',
          model: null,
          unbranded: true,
          identity_type: 'packaged_product',
          quality: 'provisional',
          category: snackLeafCatId,
          size_value: 250,
          size_unit: 'g',
          pack_count: 1,
          packaging: 'individual',
          sale_unit_type: 'pack',
          attributes: {},
          brand_id: null,
          identity_fingerprints: []
        },
        {
          new_ref: 'NEW-000003',
          name_en: 'Rani Orange Juice Can 250ml',
          name_ar: 'عصير راني برتقال ٢٥٠ مل',
          brand_en: 'Rani',
          brand_ar: 'راني',
          variant_en: 'Orange',
          variant_ar: 'برتقال',
          package_form: 'can',
          model: null,
          unbranded: false,
          identity_type: 'packaged_product',
          quality: 'supported',
          category: beverageLeafCatId,
          size_value: 250,
          size_unit: 'ml',
          pack_count: 1,
          packaging: 'individual',
          sale_unit_type: 'pack',
          attributes: {},
          brand_id: null,
          identity_fingerprints: []
        },
        {
          new_ref: 'NEW-000004',
          name_en: 'Rani Mango Juice Can 250ml',
          name_ar: 'عصير راني مانجو ٢٥٠ مل',
          brand_en: 'Rani',
          brand_ar: 'راني',
          variant_en: 'Mango',
          variant_ar: 'مانجو',
          package_form: 'can',
          model: null,
          unbranded: false,
          identity_type: 'packaged_product',
          quality: 'supported',
          category: beverageLeafCatId,
          size_value: 250,
          size_unit: 'ml',
          pack_count: 1,
          packaging: 'individual',
          sale_unit_type: 'pack',
          attributes: {},
          brand_id: null,
          identity_fingerprints: []
        }
      ],
      offer_matches: [
        {
          id: uid(oPanda.batchOfferKey),
          status: 'mapped',
          scope: 'single',
          coverage: 'complete',
          basis: 'text',
          note: null,
          category: riceLeafCatId,
          matches: [
            {
              new_ref: 'NEW-000001',
              category: riceLeafCatId,
              quality: 'supported',
              sub: null,
              note: null,
              source_correction: null,
              exact_identity_candidate: true
            }
          ]
        },
        {
          id: uid(oRaya.batchOfferKey),
          status: 'mapped',
          scope: 'single',
          coverage: 'complete',
          basis: 'text',
          note: null,
          category: riceLeafCatId,
          matches: [
            {
              new_ref: 'NEW-000001',
              category: riceLeafCatId,
              quality: 'supported',
              sub: null,
              note: null,
              source_correction: null,
              exact_identity_candidate: true
            }
          ]
        },
        {
          id: uid(oProv.batchOfferKey),
          status: 'mapped',
          scope: 'single',
          coverage: 'complete',
          basis: 'text',
          note: null,
          category: snackLeafCatId,
          matches: [
            {
              new_ref: 'NEW-000002',
              category: snackLeafCatId,
              quality: 'likely',
              sub: null,
              note: 'Provisional unbranded item match',
              source_correction: null,
              exact_identity_candidate: false
            }
          ]
        },
        {
          id: uid(oAssort.batchOfferKey),
          status: 'mapped',
          scope: 'assortment',
          coverage: 'partial',
          basis: 'text',
          note: 'Assortment flavors',
          category: beverageLeafCatId,
          matches: [
            {
              new_ref: 'NEW-000003',
              category: beverageLeafCatId,
              quality: 'supported',
              sub: null,
              note: null,
              source_correction: null,
              exact_identity_candidate: false
            },
            {
              new_ref: 'NEW-000004',
              category: beverageLeafCatId,
              quality: 'supported',
              sub: null,
              note: null,
              source_correction: null,
              exact_identity_candidate: false
            }
          ]
        }
      ],
      existing_product_categories: [],
      images_inspected: []
    }
    const wprSvc = new WprReconciliationService()
    const imp = await wprSvc.importResolutionJson({
      batchDir: workDir,
      rawJsonText: JSON.stringify(wprJson),
      offers,
      catalogSnapshot: snap,
      pgClient: client
    })
    expect(imp.errors).toEqual([])
    expect(imp.outcome).toBe('accepted')

    const rec = await wprSvc.reconcileSessionBatches({
      batchDir: workDir,
      offers,
      pgClient: client,
      liveCatalogSnapshot: snap
    })

    // Key fix verification: supported newly created product MUST allow exactComparisonAllowed=true!
    expect((rec.matchingManifest.proposals[oPanda.batchOfferKey] as any).wprResolution?.exactComparisonAllowed).toBe(true)
    expect((rec.matchingManifest.proposals[oRaya.batchOfferKey] as any).wprResolution?.exactComparisonAllowed).toBe(true)
    // Provisional product & multi-flavor assortment MUST NOT allow confirmed_exact!
    expect((rec.matchingManifest.proposals[oProv.batchOfferKey] as any).wprResolution?.exactComparisonAllowed).toBe(false)
    expect((rec.matchingManifest.proposals[oAssort.batchOfferKey] as any).wprResolution?.exactComparisonAllowed).toBe(false)

    // Publish through CatalogPublicationService -> Migration 028 PGlite + verify views + offer-display-images auto-publish!
    const storage = createInMemoryStorageAdapter()
    const pubSvc = new CatalogPublicationService()
    const pubRes = await pubSvc.publishApprovedCatalogBatch({
      manifest: rec.matchingManifest,
      context: 'DEVELOPMENT_TEST',
      operatorId: 'test_operator',
      pgClient: client,
      storageAdapter: storage,
      allowIsolatedTestDb: true,
      enableImageUpload: true,
      offers
    })
    expect(pubRes.success).toBe(true)
    if (pubRes.publishedOffersCount !== 4) {
      throw new Error(
        `Expected 4 published, got ${pubRes.publishedOffersCount}: ` +
          JSON.stringify({
            published: pubRes.publishedBatchOfferKeys,
            deferred: pubRes.deferredBatchOfferKeys,
            quarantined: pubRes.quarantinedOffersCount,
            errors: pubRes.errors
          })
      )
    }
    expect(pubRes.publishedOffersCount).toBe(4)

    const consumerRows = await client.query<{
      source_item_number: string
      assortment_status: string
      comparison_tier: string
      display_image_url: string | null
    }>(
      `SELECT o.source_item_number, v.assortment_status, v.comparison_tier, v.display_image_url
       FROM public.v_consumer_offers v
       JOIN public.offers o ON o.id = v.id
       WHERE o.source_item_number LIKE 'l-%'
       ORDER BY o.source_item_number`
    )
    const byNum = new Map(consumerRows.rows.map((r) => [r.source_item_number, r]))
    expect(byNum.get('l-panda_p001_001')?.assortment_status).toBe('single_sku')
    expect(byNum.get('l-panda_p001_001')?.comparison_tier).toBe('confirmed_exact')
    expect(byNum.get('l-raya_p002_001')?.assortment_status).toBe('single_sku')
    expect(byNum.get('l-raya_p002_001')?.comparison_tier).toBe('confirmed_exact')
    expect(byNum.get('l-panda_p001_002')?.assortment_status).toBe('single_sku')
    expect(byNum.get('l-panda_p001_002')?.comparison_tier).toBe('likely_same_product')
    expect(byNum.get('l-panda_p001_003')?.assortment_status).toBe('multiple_variants')
    expect(byNum.get('l-panda_p001_003')?.comparison_tier).toBe('comparable_alternatives')
    // Future publication auto-published full-offer crops into offer-display-images while leaving product-images untouched!
    expect(byNum.get('l-panda_p001_001')?.display_image_url).toBeTruthy()
    expect(byNum.get('l-raya_p002_001')?.display_image_url).toBeTruthy()

    const assocRows = await client.query<{
      source_item_number: string
      comparison_tier: string
    }>(
      `SELECT o.source_item_number, v.comparison_tier
       FROM public.v_consumer_offer_product_associations v
       JOIN public.offers o ON o.id = v.offer_id
       WHERE o.source_item_number IN ('l-panda_p001_001', 'l-raya_p002_001', 'l-panda_p001_002', 'l-panda_p001_003')`
    )
    for (const ar of assocRows.rows) {
      if (ar.source_item_number === 'l-panda_p001_001' || ar.source_item_number === 'l-raya_p002_001') {
        expect(ar.comparison_tier).toBe('confirmed_exact')
      } else {
        expect(ar.comparison_tier).not.toBe('confirmed_exact')
      }
    }

    const piCount = await client.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public.product_images`)
    expect(parseInt(piCount.rows[0].cnt, 10)).toBe(0)
    const odiCheck = await client.query<{ source_kind: string; rights_basis: string }>(
      `SELECT DISTINCT source_kind, rights_basis FROM public.offer_display_images`
    )
    expect(odiCheck.rows).toEqual([
      { source_kind: 'promotional_leaflet_crop', rights_basis: 'operator_verified_display_image' }
    ])
  })

  it('2. runs WPR-010B classification repair + SHA-256 deduplicated offer crop backfill in isolated PGlite cleanly, idempotently, and reversibly without touching private offer-images', async () => {
    const iso2 = await createIsolated028Db()
    const db2 = iso2.db
    const c2 = iso2.client
    try {
      const rayaUuid2 = crypto.randomUUID()
      const smRaya2 = await c2.query<{ id: string }>(
        `INSERT INTO public.supermarkets (id, name_en, name_ar, slug, code, is_active)
         VALUES ($1::uuid, 'Al Raya', 'الراية', 'al-raya-010b-t2', 'RAYA10BT2', true)
         RETURNING id::text AS id`,
        [rayaUuid2]
      )
      const t2SmRayaId = smRaya2.rows[0].id
      const t2SmPandaId = dbSmPandaId
      const t2CityId = dbCityId
      const t2RegionId = dbRegionId

      const repairStorage = createInMemoryStorageAdapter()
      const catUuidRes = await c2.query<{ id: string }>(
        `SELECT id::text AS id FROM public.categories WHERE taxonomy_id = $1`,
        [riceLeafCatId]
      )
      const riceCatUuid = catUuidRes.rows[0].id

      const brandIns = await c2.query<{ id: string }>(
        `INSERT INTO public.brands (name_en, name_ar, slug, normalized_key, is_active)
         VALUES ('White Swan', 'وايت سوان', 'white-swan-test', 'whiteswan', true) RETURNING id::text AS id`
      )
      const brWsId = brandIns.rows[0].id
      await c2.query(`
        INSERT INTO public.products (id, name_en, name_ar, brand_id, category_id, each_size_value, each_size_unit, inner_pack_count, identity_type, identity_quality, moderation_status, is_active, created_at)
        OVERRIDING SYSTEM VALUE
        VALUES
          (1079, 'White Swan Calrose Rice 4.5 kg', 'أرز كالروز وايت سوان ٤.٥ كجم', $1::uuid, $2::uuid, 4.5, 'kg', 1, 'packaged_product', 'supported', 'clear', true, now()),
          (2167, 'Sunwhite Calrose Rice 10 kg', 'أرز صنوايت كالروز ١٠ كجم', $1::uuid, $2::uuid, 10, 'kg', 1, 'packaged_product', 'supported', 'clear', true, now()),
          (2901, 'Provisional Rice Sample 1 kg', 'عينة أرز ١ كجم', $1::uuid, $2::uuid, 1, 'kg', 1, 'packaged_product', 'provisional', 'clear', true, now()),
          (2902, 'Flavor A 250ml', 'نكهة أ ٢٥٠ مل', $1::uuid, $2::uuid, 250, 'ml', 1, 'packaged_product', 'supported', 'clear', true, now()),
          (2903, 'Flavor B 250ml', 'نكهة ب ٢٥٠ مل', $1::uuid, $2::uuid, 250, 'ml', 1, 'packaged_product', 'supported', 'clear', true, now())
        ON CONFLICT (id) DO NOTHING
      `, [brWsId, riceCatUuid])

      const src1 = (
        await c2.query<{ id: string }>(
          `INSERT INTO public.offer_sources (supermarket_id, source_type, source_document_id, file_name, offer_start_date, offer_end_date, location_scope, city_id, region_id)
           VALUES ($1::uuid, 'leaflet_pdf', 'doc_raya_u', 'raya-u.pdf', '2026-12-09', '2026-12-15', 'city', $2::uuid, $3::uuid) RETURNING id::text AS id`,
          [t2SmRayaId, t2CityId, t2RegionId]
        )
      ).rows[0].id
      const src2 = (
        await c2.query<{ id: string }>(
          `INSERT INTO public.offer_sources (supermarket_id, source_type, source_document_id, file_name, offer_start_date, offer_end_date, location_scope, city_id, region_id)
           VALUES ($1::uuid, 'leaflet_pdf', 'doc_panda_u', 'panda-u.pdf', '2026-12-09', '2026-12-15', 'city', $2::uuid, $3::uuid) RETURNING id::text AS id`,
          [t2SmPandaId, t2CityId, t2RegionId]
        )
      ).rows[0].id

      const opOrigId = crypto.randomUUID()
      await c2.query(
        `INSERT INTO public.publication_operations (
           publish_operation_id, idempotency_key, payload_fingerprint, target_project_ref, environment_context, batch_id, operator_id, status
         ) VALUES ($1::uuid, 'seed-010b-idemp', 'seed-010b-fp', 'isolated-test', 'DEVELOPMENT_TEST', 'seed-batch', 'test_operator', 'completed')`,
        [opOrigId]
      )

      const bufRaya = makeWebpBuffer(11)
      const bufPanda = makeWebpBuffer(22)
      const bufSplitShared = makeWebpBuffer(33)
      const stRaya = (await stageContentAddressedUpload({
        adapter: repairStorage,
        bucket: 'offer-images',
        buffer: bufRaya,
        scopePrefix: 'offers',
        extension: 'webp',
        contentType: 'image/webp'
      }))!
      const stPanda = (await stageContentAddressedUpload({
        adapter: repairStorage,
        bucket: 'offer-images',
        buffer: bufPanda,
        scopePrefix: 'offers',
        extension: 'webp',
        contentType: 'image/webp'
      }))!
      const stShared = (await stageContentAddressedUpload({
        adapter: repairStorage,
        bucket: 'offer-images',
        buffer: bufSplitShared,
        scopePrefix: 'offers',
        extension: 'webp',
        contentType: 'image/webp'
      }))!

      const oWsRayaId = '8825661a-b925-41c2-8b9d-f0d5adade153'
      const oWsPandaId = '9325e0f9-ad6b-491b-863d-6e786e4dab4e'
      const oSunwhiteId = 'a4b0a22d-bf96-4aca-8c92-141f8fc3457f'
      const oSplitParentSibling = crypto.randomUUID()
      const oSplitChild1 = crypto.randomUUID()
      const oAssortId = crypto.randomUUID()
      const oNoCropId = crypto.randomUUID()

      await c2.query(`
        INSERT INTO public.offers (
          id, source_id, source_page_number, source_item_number, source_offer_id, source_offer_anchor,
          title_en, title_ar, offer_price, original_price, assortment_status, resolution_scope, resolution_coverage,
          status
        ) VALUES
          ($1::uuid, $8::uuid, 1, 'leaflet-001_p001_001', 's_ws_r', 'a_ws_r', 'White Swan Calrose Rice 4.5kg', 'أرز وايت سوان ٤.٥ كجم', 28.99, 34.99, 'unknown_composition', 'single', 'complete', 'published'),
          ($2::uuid, $9::uuid, 1, 'leaflet-002_p001_001', 's_ws_p', 'a_ws_p', 'White Swan Calrose Rice 4.5kg', 'أرز وايت سوان ٤.٥ كجم', 30.99, 36.99, 'multiple_variants', 'single', 'complete', 'published'),
          ($3::uuid, $9::uuid, 2, 'leaflet-002_p002_001', 's_sw_p', 'a_sw_p', 'Sunwhite Calrose Rice 10kg', 'أرز صنوايت ١٠ كجم', 59.95, 72.00, 'unknown_composition', 'single', 'complete', 'published'),
          ($4::uuid, $8::uuid, 3, 'leaflet-001_p003_001::split_1', 's_sp_1', 'a_sp_1', 'Provisional Rice Sample 1kg', 'عينة أرز ١ كجم', 9.95, null, 'multiple_variants', 'single', 'complete', 'published'),
          ($5::uuid, $8::uuid, 3, 'leaflet-001_p003_001::split_2', 's_sp_2', 'a_sp_2', 'Sunwhite 10kg Split Part', 'صنوايت جزء', 54.00, null, 'multiple_variants', 'single', 'complete', 'published'),
          ($6::uuid, $9::uuid, 4, 'leaflet-002_p004_001', 's_as_1', 'a_as_1', 'Assorted Flavors Pack', 'نكهات متعددة', 15.00, null, 'multiple_variants', 'assortment', 'partial', 'published'),
          ($7::uuid, $9::uuid, 5, 'leaflet-002_p005_001', 's_nocrop', 'a_nocrop', 'Unassociated No Crop', 'بدون صورة', 11.00, null, 'unknown_composition', null, null, 'published')
      `, [oWsRayaId, oWsPandaId, oSunwhiteId, oSplitParentSibling, oSplitChild1, oAssortId, oNoCropId, src1, src2])

      await c2.query(`
        INSERT INTO public.offer_product_associations (offer_id, product_id, association_quality, is_primary, exact_identity_candidate)
        VALUES
          ($1::uuid, 1079, 'supported', true, true),
          ($2::uuid, 1079, 'supported', true, true),
          ($3::uuid, 2167, 'supported', true, true),
          ($4::uuid, 2901, 'likely', true, false),
          ($5::uuid, 2167, 'supported', true, true),
          ($6::uuid, 2902, 'likely', true, false),
          ($6::uuid, 2903, 'likely', false, false)
      `, [oWsRayaId, oWsPandaId, oSunwhiteId, oSplitParentSibling, oSplitChild1, oAssortId])

      await c2.query(`
        INSERT INTO public.publication_storage_operations (
          publish_operation_id, bucket, object_path, content_sha256, ownership_mode, storage_state, linked_offer_id
        ) VALUES
          ($1::uuid, 'offer-images', $2, $3, 'exclusive_created', 'committed', $4::uuid),
          ($1::uuid, 'offer-images', $5, $6, 'exclusive_created', 'committed', $7::uuid),
          ($1::uuid, 'offer-images', $8, $9, 'exclusive_created', 'committed', $10::uuid)
      `, [
        opOrigId,
        stRaya.objectPath, stRaya.contentSha256, oWsRayaId,
        stPanda.objectPath, stPanda.contentSha256, oWsPandaId,
        stShared.objectPath, stShared.contentSha256, oSplitParentSibling
      ])

      const dryAssessment = await assessWpr010bProductionRepair({
        pgClient: c2,
        storageAdapter: repairStorage,
        context: 'ISOLATED_TEST',
        targetProjectRef: 'isolated-test'
      })
      expect(dryAssessment.classificationRepair.totalRepairCandidatesCount).toBe(5)
      expect(dryAssessment.classificationRepair.confirmedExactUpgradeCount).toBe(4)
      expect(dryAssessment.classificationRepair.likelySameProductUpgradeCount).toBe(1)
      expect(dryAssessment.classificationRepair.preservedUntouchedCounts.genuineAssortmentsAndBundles).toBe(1)
      expect(dryAssessment.classificationRepair.preservedUntouchedCounts.unassociatedOffers).toBe(1)
      expect(dryAssessment.imageBackfill.eligibleOffersToBackfillCount).toBe(4)
      expect(dryAssessment.imageBackfill.matchedDirectPsoCount).toBe(3)
      expect(dryAssessment.imageBackfill.matchedSplitSiblingPsoCount).toBe(1)
      expect(dryAssessment.imageBackfill.uniqueDisplayObjectsRequired).toBe(3)
      expect(dryAssessment.imageBackfill.evidenceBucketIsPublic).toBe(false)
      expect(dryAssessment.imageBackfill.displayBucketIsPublic).toBe(true)

      const dryExec = await executeWpr010bProductionRepair({
        pgClient: c2,
        storageAdapter: repairStorage,
        context: 'DEVELOPMENT_TEST',
        targetProjectRef: 'isolated-test',
        dryRun: true
      })
      expect(dryExec.dryRun).toBe(true)
      expect(dryExec.classificationUpdatedCount).toBe(5)
      expect(dryExec.imageBackfillStats.insertedDisplayImageRows).toBe(4)
      expect(dryExec.imageBackfillStats.uniqueObjectsCopied).toBe(3)
      expect((await c2.query(`SELECT count(*)::int AS c FROM public.offer_display_images`)).rows[0].c).toBe(0)

      const exec1 = await executeWpr010bProductionRepair({
        pgClient: c2,
        storageAdapter: repairStorage,
        context: 'DEVELOPMENT_TEST',
        targetProjectRef: 'isolated-test',
        dryRun: false
      })
      expect(exec1.dryRun).toBe(false)
      expect(exec1.classificationUpdatedCount).toBe(5)
      expect(exec1.classificationOperationId).toBeTruthy()
      expect(exec1.imageBackfillOperationId).toBeTruthy()
      expect(exec1.imageBackfillStats.insertedDisplayImageRows).toBe(4)
      expect(exec1.imageBackfillStats.uniqueObjectsCopied).toBe(3)
      expect(exec1.imageBackfillStats.storageUploadRequests).toBe(3)

      const viewsAfter = await c2.query<{
        id: string
        assortment_status: string
        comparison_tier: string
        display_image_url: string | null
      }>(
        `SELECT id::text AS id, assortment_status, comparison_tier, display_image_url
         FROM public.v_consumer_offers
         WHERE id::text = ANY($1::text[])`,
        [[oWsRayaId, oWsPandaId, oSunwhiteId, oSplitParentSibling, oSplitChild1, oAssortId, oNoCropId]]
      )
      const viewMap = new Map(viewsAfter.rows.map((r) => [r.id, r]))
      expect(viewMap.get(oWsRayaId)?.assortment_status).toBe('single_sku')
      expect(viewMap.get(oWsRayaId)?.comparison_tier).toBe('confirmed_exact')
      expect(viewMap.get(oWsRayaId)?.display_image_url).toBeTruthy()
      expect(viewMap.get(oWsPandaId)?.assortment_status).toBe('single_sku')
      expect(viewMap.get(oWsPandaId)?.comparison_tier).toBe('confirmed_exact')
      expect(viewMap.get(oWsPandaId)?.display_image_url).toBeTruthy()
      expect(viewMap.get(oSplitParentSibling)?.comparison_tier).toBe('likely_same_product')
      expect(viewMap.get(oSplitParentSibling)?.display_image_url).toBeTruthy()
      expect(viewMap.get(oSplitChild1)?.display_image_url).toBe(viewMap.get(oSplitParentSibling)?.display_image_url)
      expect(viewMap.get(oAssortId)?.assortment_status).toBe('multiple_variants')
      expect(viewMap.get(oAssortId)?.comparison_tier).toBe('comparable_alternatives')

      expect(Array.from(repairStorage.storedObjects.keys()).filter((k) => k.startsWith('offer-images/'))).toHaveLength(3)

      const exec2 = await executeWpr010bProductionRepair({
        pgClient: c2,
        storageAdapter: repairStorage,
        context: 'DEVELOPMENT_TEST',
        targetProjectRef: 'isolated-test',
        dryRun: false
      })
      expect(exec2.classificationUpdatedCount).toBe(0)
      expect(exec2.imageBackfillStats.insertedDisplayImageRows).toBe(0)
      expect(exec2.imageBackfillStats.storageUploadRequests).toBe(0)

      const undoImg = await undoLastPublish({
        publishOperationId: exec1.imageBackfillOperationId!,
        operatorId: 'test_operator',
        reason: 'Test rollback of WPR-010B offer display image backfill',
        client: c2,
        storageAdapter: repairStorage
      })
      if (!undoImg.success) throw new Error('undoImg failed: ' + JSON.stringify(undoImg))
      expect(undoImg.success).toBe(true)
      expect((await c2.query(`SELECT count(*)::int AS c FROM public.offer_display_images`)).rows[0].c).toBe(0)
      expect(Array.from(repairStorage.storedObjects.keys()).filter((k) => k.startsWith('offer-images/'))).toHaveLength(3)
      expect(Array.from(repairStorage.storedObjects.keys()).filter((k) => k.startsWith('offer-display-images/'))).toHaveLength(0)

      const undoClass = await undoLastPublish({
        publishOperationId: exec1.classificationOperationId!,
        operatorId: 'test_operator',
        reason: 'Test rollback of WPR-010B classification repair',
        client: c2,
        storageAdapter: repairStorage
      })
      expect(undoClass.success).toBe(true)
      const wsAfterUndo = await c2.query<{ assortment_status: string }>(
        `SELECT assortment_status FROM public.offers WHERE id::text = $1`,
        [oWsRayaId]
      )
      expect(wsAfterUndo.rows[0].assortment_status).toBe('unknown_composition')
    } finally {
      await db2.close().catch(() => {})
    }
  })

  it('3. enforces end-to-end workflow sequencing, preserved incomplete batch handling, backend fail-closed WPR/WOR gates, and zero-candidate WOR skip', async () => {
    const wfDir = path.join(tempRoot, 't3_workflow')
    fs.mkdirSync(wfDir, { recursive: true })
    const o1 = makeBaseOffer({
      batchId: 'b-wf-1',
      leafletId: 'l1',
      sourceOfferId: 'l1_p001_001',
      page: 1,
      titleEn: 'Good Product',
      titleAr: 'منتج جيد',
      promoPrice: 10.0,
      supermarketId: dbSmPandaId,
      cityId: dbCityId,
      regionId: dbRegionId
    })
    const oMissing = makeBaseOffer({
      batchId: 'b-wf-1',
      leafletId: 'l1',
      sourceOfferId: 'l1_p001_002',
      page: 1,
      titleEn: '',
      titleAr: '',
      promoPrice: 5.0,
      supermarketId: dbSmPandaId,
      cityId: dbCityId,
      regionId: dbRegionId,
      blockingErrors: ['MISSING_BILINGUAL_TITLE']
    })

    // 3a. Running extraction blocks Step 3, WPR export, WOR candidate count, and Step 4
    const runningManifest: any = {
      schemaVersion: '1.0',
      batchId: 'b-wf-1',
      status: 'extracting',
      leaflets: [{ leafletId: 'l1', status: 'running', pagesProcessed: 0, pageCount: 2 }],
      totals: { totalPdfs: 1, completedPdfs: 0, failedPdfs: 0, cancelledPdfs: 0, totalPages: 2, pagesProcessed: 0, totalOffers: 0 }
    }
    const wfRunning = computeBatchWorkflowState({ batchManifest: runningManifest })
    expect(wfRunning.extraction.isRunning).toBe(true)
    expect(wfRunning.extraction.canEnterStep3).toBe(false)
    expect(wfRunning.extraction.canExportWpr).toBe(false)
    expect(wfRunning.wor.canEvaluateCandidates).toBe(false)
    expect(wfRunning.wor.candidateCount).toBeNull()
    expect(wfRunning.wor.stageStatus).toBe('locked_pending_wpr')
    expect(wfRunning.publication.canEnterStep4).toBe(false)

    // Direct WprBatchExportService MUST block export while extraction is running
    const wprExporter = new WprBatchExportService()
    const snap = await loadActiveCatalogSnapshotFromDb(client)
    await expect(
      wprExporter.exportResolutionBatches({
        batchId: 'b-wf-1',
        batchDir: wfDir,
        offers: [o1, oMissing],
        batchManifest: runningManifest,
        databaseContext: 'DEVELOPMENT_TEST',
        pgClient: client,
        catalogSnapshot: snap
      })
    ).rejects.toThrow(/WPR_PREMATURE_EXPORT/)

    // 3b. New batch with failed pages (no WPR batches) blocks Step 3 & direct WPR export
    const failedNewManifest: any = {
      schemaVersion: '1.0',
      batchId: 'b-wf-1',
      status: 'completed_with_errors',
      leaflets: [{ leafletId: 'l1', status: 'completed', extractionStatus: 'completed', pagesProcessed: 1, pageCount: 2, failedPageNumbers: [2] }],
      totals: { totalPdfs: 1, completedPdfs: 1, failedPdfs: 0, cancelledPdfs: 0, totalPages: 2, pagesProcessed: 1, totalOffers: 1 }
    }
    const wfFailedNew = computeBatchWorkflowState({ batchManifest: failedNewManifest })
    expect(wfFailedNew.extraction.canEnterStep3).toBe(false)
    expect(wfFailedNew.extraction.hasFailedOrSkippedPages).toBe(true)
    expect(wfFailedNew.extraction.failedPagesCount).toBe(1)
    expect(wfFailedNew.extraction.canExportWpr).toBe(false)

    await expect(
      wprExporter.exportResolutionBatches({
        batchId: 'b-wf-1',
        batchDir: wfDir,
        offers: [o1, oMissing],
        batchManifest: failedNewManifest,
        databaseContext: 'DEVELOPMENT_TEST',
        pgClient: client,
        catalogSnapshot: snap
      })
    ).rejects.toThrow(/WPR_PREMATURE_EXPORT/)

    // 3c. Preserved pre-010B batch with failed page + existing WPR session remains inspectable in Step 3 with warning, while WOR remains locked pre-WPR!
    const preservedWprSession: any = {
      schemaVersion: 'wifran.product_resolution.session/2.0',
      batchId: 'b-wf-1',
      extractionSessionId: 'ext-preserved',
      databaseContext: 'DEVELOPMENT_TEST',
      batches: [{ resBatchId: 'b-wf-1_wpr_b01', batchVersion: 1, status: 'exported', offerCount: 1, expectedOfferIds: [o1.batchOfferKey], offerKeyByUniqueId: { [o1.batchOfferKey]: o1.batchOfferKey }, uniqueIdByOfferKey: { [o1.batchOfferKey]: o1.batchOfferKey }, sourceLeaflets: [], inputArchiveSha256: 'abc', zipPath: '', exportedAt: '2026-12-10T00:00:00Z' }],
      reconciliation: null,
      completenessGate: {
        allBatchesValidated: false,
        idSetCoverageVerified: false,
        reconciliationComplete: false,
        canContinueToPublication: false,
        outstandingBatchesCount: 1,
        outstandingOffersCount: 1,
        blockingReasons: ['OUTSTANDING_BATCHES:1_OF_1']
      }
    }
    const wfPreserved = computeBatchWorkflowState({
      batchManifest: failedNewManifest,
      wprSession: preservedWprSession
    })
    expect(wfPreserved.extraction.canEnterStep3).toBe(true)
    expect(wfPreserved.extraction.hasIncompleteExtractionWarning).toBe(true)
    expect(wfPreserved.wor.stageStatus).toBe('locked_pending_wpr')
    expect(wfPreserved.wor.candidateCount).toBeNull()
    expect(wfPreserved.wor.statusMessage).toMatch(/Available after failed extraction pages are recovered and product resolution is complete/i)

    // Direct WOR export MUST reject incomplete WPR!
    const worExporter = new WorBatchExportService()
    await expect(
      worExporter.exportRecoveryPackage({
        batchId: 'b-wf-1',
        batchDir: wfDir,
        offers: [o1, oMissing],
        batchManifest: failedNewManifest,
        databaseContext: 'DEVELOPMENT_TEST',
        catalogSnapshot: snap,
        pgClient: client
      })
    ).rejects.toThrow(/WOR_PREMATURE_INCOMPLETE_EXTRACTION|WOR_PREMATURE_WPR_INCOMPLETE/)

    // 3d. Clean completion + complete WPR: excluded recoverable non-exportable offer (`MISSING_BILINGUAL_TITLE`) MUST enter WOR selection post-WPR, whereas 0 candidates auto-skips WOR and unlocks Step 4
    const cleanManifest: any = {
      schemaVersion: '1.0',
      batchId: 'b-wf-1',
      status: 'completed',
      leaflets: [{ leafletId: 'l1', status: 'completed', extractionStatus: 'completed', pagesProcessed: 2, pageCount: 2, failedPageNumbers: [], metadata: { supermarketId: dbSmPandaId, supermarketName: 'Panda', locationScope: 'city', cityId: dbCityId, regionId: dbRegionId, offerStartDate: '2026-12-09', offerEndDate: '2026-12-15', metadataStatus: 'auto_accepted' } }],
      totals: { totalPdfs: 1, completedPdfs: 1, failedPdfs: 0, cancelledPdfs: 0, totalPages: 2, pagesProcessed: 2, totalOffers: 2 }
    }
    const ep = await loadSystemRuntimeState(client)
    const completedWprWithExcluded: any = {
      ...preservedWprSession,
      resetGeneration: ep.resetGeneration,
      catalogEpochId: ep.catalogEpochId,
      totalExtractedOffers: 2,
      totalEligibleOffers: 1,
      eligibleOfferIds: [o1.batchOfferKey],
      excludedOffers: [{ offerUniqueId: oMissing.batchOfferKey, batchOfferKey: oMissing.batchOfferKey, reason: 'MISSING_BILINGUAL_TITLE', recoverableForReexport: true }],
      batches: [{ ...preservedWprSession.batches[0], status: 'reconciled', importedResultSha256: 'res_sha', validationResult: { validatedOfferIds: [o1.batchOfferKey] } }],
      reconciliation: { reconciledAt: '2026-12-10T01:00:00Z', totalReconciledOffers: 1, decisionsByOfferKey: { [o1.batchOfferKey]: { status: 'mapped' } } },
      completenessGate: { allBatchesValidated: true, idSetCoverageVerified: true, reconciliationComplete: true, canContinueToPublication: true, outstandingBatchesCount: 0, outstandingOffersCount: 0, blockingReasons: [] }
    }
    sharedWprBatchExportService.saveSessionAtomic(wfDir, completedWprWithExcluded)

    const tri0 = summarizeBatchReviewTriage({ offers: [o1], manifest: null, targetDatabaseContext: 'DEVELOPMENT_TEST' })
    const wfZeroWor = computeBatchWorkflowState({
      batchManifest: cleanManifest,
      wprSession: completedWprWithExcluded,
      triageSummary: tri0
    })
    expect(wfZeroWor.wpr.isComplete).toBe(true)
    expect(wfZeroWor.wor.stageStatus).toBe('not_required')
    expect(wfZeroWor.publication.canEnterStep4).toBe(true)

    // With oMissing included (which has MISSING_BILINGUAL_TITLE and is excluded in wprSession.excludedOffers), WOR candidate selection MUST capture it!
    const sel = selectRecoveryCandidates({
      offers: [o1, oMissing],
      matchingManifest: null,
      wprSession: completedWprWithExcluded
    })
    expect(sel.candidates.map((c) => c.batchOfferKey)).toContain(oMissing.batchOfferKey)
  })

  it('4. supports WOR v1.1 native promotion_only, strict schema pairing, v1.0 legacy tagged fallback, contradiction rejections, and stale WPR digest invalidation', async () => {
    const worDir = path.join(tempRoot, 't4_wor_1_1')
    fs.mkdirSync(worDir, { recursive: true })
    const cropPct = makeTinyPng(worDir, 'crop_pct.png', 10)
    const pagePct = makeTinyPng(worDir, 'page_pct.png', 11)
    const cropBasket = makeTinyPng(worDir, 'crop_bask.png', 12)
    const cropRealMissing = makeTinyPng(worDir, 'crop_real_missing.png', 13)

    const oPctOnly = makeBaseOffer({
      batchId: 'b-wor-11',
      leafletId: 'l1',
      sourceOfferId: 'p001_pct',
      page: 1,
      titleEn: '20% OFF All Electronics',
      titleAr: 'خصم ٢٠٪ على الإلكترونيات',
      promoPrice: null,
      supermarketId: dbSmPandaId,
      cityId: dbCityId,
      regionId: dbRegionId,
      offerCardCropPath: cropPct,
      originalPageImagePath: pagePct,
      quarantineReasons: ['MISSING_PRICE']
    })
    const oBasket = makeBaseOffer({
      batchId: 'b-wor-11',
      leafletId: 'l1',
      sourceOfferId: 'p001_basket',
      page: 1,
      titleEn: 'Ramadan Grocery Basket',
      titleAr: 'سلة رمضان الغذائية',
      promoPrice: 99.0,
      supermarketId: dbSmPandaId,
      cityId: dbCityId,
      regionId: dbRegionId,
      offerCardCropPath: cropBasket,
      originalPageImagePath: pagePct,
      quarantineReasons: ['UNDEFINED_BASKET']
    })
    const oRealMissing = makeBaseOffer({
      batchId: 'b-wor-11',
      leafletId: 'l1',
      sourceOfferId: 'p002_priced',
      page: 2,
      titleEn: 'Nido Milk Powder 1.8kg',
      titleAr: 'حليب نيدو ١.٨ كجم',
      brand: 'Nido',
      promoPrice: 64.95,
      eachSizeValue: 1.8,
      eachSizeUnit: 'kg',
      supermarketId: dbSmPandaId,
      cityId: dbCityId,
      regionId: dbRegionId,
      offerCardCropPath: cropRealMissing,
      originalPageImagePath: pagePct,
      quarantineReasons: ['EN_AR_WEIGHT_VOLUME_CONFLICT']
    })
    const offers = [oPctOnly, oBasket, oRealMissing]
    const bManifest: BatchManifest = {
      schemaVersion: '1.0',
      batchId: 'b-wor-11',
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z',
      status: 'completed',
      extractionStatus: 'completed',
      reviewStatus: 'needs_review',
      publicationStatus: 'not_published',
      workspaceDir: worDir,
      executionMode: 'flex',
      model: 'gemini-3.8-flash-medium',
      totals: { totalPdfs: 1, completedPdfs: 1, failedPdfs: 0, cancelledPdfs: 0, totalPages: 2, pagesProcessed: 2, totalOffers: 3, totalCostUsd: 0.05 },
      leaflets: [{
        leafletId: 'l1',
        documentId: 'doc_1',
        fileName: 'panda.pdf',
        filePath: 'C:/tmp/panda.pdf',
        fileSizeBytes: 100,
        fileFingerprint: 'fp',
        pageCount: 2,
        pagesProcessed: 2,
        offersCount: 3,
        estimatedCostUsd: 0.05,
        provenance: 'fresh',
        status: 'completed',
        workspacePath: worDir,
        metadata: { supermarketId: dbSmPandaId, supermarketName: 'Panda', locationScope: 'city', cityId: dbCityId, regionId: dbRegionId, offerStartDate: '2026-12-09', offerEndDate: '2026-12-15', verified: true, metadataStatus: 'auto_accepted' }
      }],
      publishedOffers: {}
    }
    fs.writeFileSync(path.join(worDir, 'batch-manifest.json'), JSON.stringify(bManifest))

    const ep = await loadSystemRuntimeState(client)
    sharedWprBatchExportService.saveSessionAtomic(worDir, {
      schemaVersion: 'wifran.wpr_session/2.0',
      batchId: 'b-wor-11',
      extractionSessionId: 'ext-wor11',
      databaseContext: 'DEVELOPMENT_TEST',
      resetGeneration: ep.resetGeneration,
      catalogEpochId: ep.catalogEpochId,
      totalExtractedOffers: 3,
      totalEligibleOffers: 3,
      excludedOffers: [],
      batches: [{
        resBatchId: 'b-wor-11_wpr_b01',
        batchVersion: 1,
        status: 'reconciled',
        offerCount: 3,
        expectedOfferIds: offers.map((o) => o.batchOfferKey),
        offerKeyByUniqueId: Object.fromEntries(offers.map((o) => [o.batchOfferKey, o.batchOfferKey])),
        uniqueIdByOfferKey: Object.fromEntries(offers.map((o) => [o.batchOfferKey, o.batchOfferKey])),
        sourceLeaflets: [],
        inputArchiveSha256: 'insha',
        importedResultSha256: 'ressha',
        zipPath: '',
        exportedAt: '2026-12-10T00:00:00Z',
        importedAt: '2026-12-10T00:00:00Z',
        validationResult: { validatedOfferIds: offers.map((o) => o.batchOfferKey) } as any
      } as any],
      reconciliation: {
        reconciledAt: '2026-12-10T00:01:00Z',
        totalReconciledOffers: 3,
        decisionsByOfferKey: Object.fromEntries(offers.map((o) => [o.batchOfferKey, { status: 'mapped' }]))
      } as any,
      completenessGate: {} as any,
      imports: [],
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:01:00Z'
    })

    const snap = await loadActiveCatalogSnapshotFromDb(client)
    const exporter = new WorBatchExportService()
    const exp11 = await exporter.exportRecoveryPackage({
      batchId: 'b-wor-11',
      batchDir: worDir,
      offers,
      batchManifest: bManifest,
      databaseContext: 'DEVELOPMENT_TEST',
      catalogSnapshot: snap,
      pgClient: client
    })
    expect(exp11.exported).toBe(true)
    expect(exp11.exportRecord!.inputSchemaVersion).toBe(WOR_INPUT_SCHEMA_VERSION)
    expect(exp11.exportRecord!.wprSessionDigest).toBeTruthy()
    const zipEntries = readZipBuffer(fs.readFileSync(exp11.exportRecord!.zipPath))
    const mJson = JSON.parse(zipEntries.get('manifest.json')!.toString('utf8'))
    expect(mJson.schema_version).toBe(WOR_INPUT_SCHEMA_VERSION)
    expect(mJson.snapshot.wpr_session_digest).toBeTruthy()

    const cPct = exp11.candidates!.find((c) => c.id === oPctOnly.batchOfferKey)!
    const cBask = exp11.candidates!.find((c) => c.id === oBasket.batchOfferKey)!
    const cReal = exp11.candidates!.find((c) => c.id === oRealMissing.batchOfferKey)!
    const cropOf = (c: any) => c.images.find((i: any) => i.kind === 'offer_crop').path
    const pageOf = (c: any) => c.images.find((i: any) => i.kind === 'page').path

    const importer = new WorRecoveryImportService()

    // 4a. Reject mismatched schema version (1.0 JSON against 1.1 export)
    const mismatchPrev = await importer.previewRecoveryJson({
      batchDir: worDir,
      rawJsonText: JSON.stringify({
        schema_version: WOR_OUTPUT_SCHEMA_VERSION_1_0,
        batch_id: 'b-wor-11',
        recovery_id: exp11.exportRecord!.recoveryId,
        input_archive_sha256: exp11.exportRecord!.inputArchiveSha256,
        snapshot: mJson.snapshot,
        job_status: 'complete',
        new_products: [],
        decisions: [
          {
            id: cPct.id,
            revision_sha256: cPct.revision_sha256,
            action: 'promotion_only',
            reason: 'PROMOTION_ONLY:DISCOUNT_WITHOUT_PRICE | 20% off only.',
            evidence: [
              { path: cropOf(cPct), observation: 'No price', supports: ['price', 'disposition'] },
              { path: pageOf(cPct), observation: 'Full page', supports: ['disposition'] }
            ],
            offers: [],
            review_question: null
          }
        ]
      }),
      offers,
      batchManifest: bManifest,
      catalogSnapshot: snap,
      pgClient: client
    })
    expect(mismatchPrev.valid).toBe(false)
    expect(mismatchPrev.errors.some((e) => e.includes('SCHEMA_VERSION_MISMATCH'))).toBe(true)

    // 4b. Reject contradiction (DISCOUNT_WITHOUT_PRICE on offer with promoPrice=64.95) & missing page evidence
    const badPromoPrev = await importer.previewRecoveryJson({
      batchDir: worDir,
      rawJsonText: JSON.stringify({
        schema_version: WOR_OUTPUT_SCHEMA_VERSION,
        batch_id: 'b-wor-11',
        recovery_id: exp11.exportRecord!.recoveryId,
        input_archive_sha256: exp11.exportRecord!.inputArchiveSha256,
        snapshot: mJson.snapshot,
        job_status: 'complete',
        new_products: [],
        decisions: [
          {
            id: cPct.id,
            revision_sha256: cPct.revision_sha256,
            action: 'promotion_only',
            reason: 'PROMOTION_ONLY:DISCOUNT_WITHOUT_PRICE | 20% off only.',
            evidence: [{ path: cropOf(cPct), observation: 'No price', supports: ['price', 'disposition'] }], // missing page!
            offers: [],
            review_question: null
          },
          {
            id: cBask.id,
            revision_sha256: cBask.revision_sha256,
            action: 'promotion_only',
            reason: 'PROMOTION_ONLY:UNDEFINED_BASKET | Basket without fixed items.',
            evidence: [
              { path: cropOf(cBask), observation: 'Ramadan basket', supports: ['price', 'disposition'] },
              { path: pageOf(cBask), observation: 'Full page context', supports: ['price', 'disposition'] }
            ],
            offers: [],
            review_question: null
          },
          {
            id: cReal.id,
            revision_sha256: cReal.revision_sha256,
            action: 'promotion_only',
            reason: 'PROMOTION_ONLY:DISCOUNT_WITHOUT_PRICE | Trying to dismiss priced product.',
            evidence: [
              { path: cropOf(cReal), observation: 'Has price', supports: ['price', 'disposition'] },
              { path: pageOf(cReal), observation: 'Page', supports: ['disposition'] }
            ],
            offers: [],
            review_question: null
          }
        ]
      }),
      offers,
      batchManifest: bManifest,
      catalogSnapshot: snap,
      pgClient: client
    })
    expect(badPromoPrev.valid).toBe(false)
    expect(badPromoPrev.errors.some((e) => e.includes('assigned source page'))).toBe(true)
    expect(badPromoPrev.errors.some((e) => e.includes('PROMOTION_ONLY_CONTRADICTION'))).toBe(true)

    // 4c. Valid v1.1 output: 2 promotion_only + 1 real review -> accepted cleanly, reload restores Promotion Only & keeps Step 4 blocked until genuine review resolved
    const valid11Payload: WorOutputPayload = {
      schema_version: WOR_OUTPUT_SCHEMA_VERSION,
      batch_id: 'b-wor-11',
      recovery_id: exp11.exportRecord!.recoveryId,
      input_archive_sha256: exp11.exportRecord!.inputArchiveSha256,
      snapshot: mJson.snapshot,
      job_status: 'complete',
      new_products: [],
      decisions: [
        {
          id: cPct.id,
          revision_sha256: cPct.revision_sha256,
          action: 'promotion_only',
          reason: 'PROMOTION_ONLY:DISCOUNT_WITHOUT_PRICE | Card states 20% off Electronics with zero base or final price.',
          evidence: [
            { path: cropOf(cPct), observation: 'Shows 20% OFF only.', supports: ['price', 'disposition'] },
            { path: pageOf(cPct), observation: 'Page header confirms blanket % discount.', supports: ['price', 'disposition'] }
          ],
          offers: [],
          review_question: null
        },
        {
          id: cBask.id,
          revision_sha256: cBask.revision_sha256,
          action: 'promotion_only',
          reason: 'PROMOTION_ONLY:UNDEFINED_BASKET | 99 SAR Ramadan basket without fixed item list or weights.',
          evidence: [
            { path: cropOf(cBask), observation: 'Shows 99 SAR basket image without fixed contents.', supports: ['price', 'disposition'] },
            { path: pageOf(cBask), observation: 'No item breakdown elsewhere on page.', supports: ['price', 'disposition'] }
          ],
          offers: [],
          review_question: null
        },
        {
          id: cReal.id,
          revision_sha256: cReal.revision_sha256,
          action: 'review',
          reason: 'Unit conflict still needs human check.',
          evidence: [{ path: cropOf(cReal), observation: 'Check EN/AR weight.', supports: ['quantity'] }],
          offers: [],
          review_question: 'Confirm actual Nido tin weight?'
        }
      ]
    }
    const imp11 = await importer.importRecoveryJson({
      batchDir: worDir,
      rawJsonText: JSON.stringify(valid11Payload),
      offers,
      batchManifest: bManifest,
      catalogSnapshot: snap,
      pgClient: client
    })
    expect(imp11.outcome).toBe('accepted')
    expect(imp11.counts.promotionOnlyCount).toBe(2)
    expect(imp11.counts.reviewCount).toBe(1)

    // Reload simulation via applyWorRecoveryOverlayToOffers + triage summary
    const reloadedOffers = applyWorRecoveryOverlayToOffers({
      batchDir: worDir,
      offers,
      manifest: bManifest
    })
    const triAfter = summarizeBatchReviewTriage({ offers: reloadedOffers, manifest: null, targetDatabaseContext: 'DEVELOPMENT_TEST' })
    expect(triAfter.promotionOnlyCount).toBe(2)
    expect(triAfter.needsReviewCount).toBe(1)
    expect(triAfter.readyCount).toBe(0)

    // 4d. Stale WPR digest detection: bump WPR reconciledAt -> computeBatchWorkflowState marks export stale & importer rejects re-import on new recovery job!
    const exp11Second = await exporter.exportRecoveryPackage({
      batchId: 'b-wor-11',
      batchDir: worDir,
      offers: reloadedOffers,
      batchManifest: bManifest,
      databaseContext: 'DEVELOPMENT_TEST',
      catalogSnapshot: snap,
      pgClient: client
    })
    const wprSessMut = sharedWprBatchExportService.loadSession(worDir)!
    wprSessMut.reconciliation!.reconciledAt = '2026-12-10T02:00:00Z'
    sharedWprBatchExportService.saveSessionAtomic(worDir, wprSessMut)

    const worSessReloaded = exporter.loadSession(worDir)!
    const wfAfterMut = computeBatchWorkflowState({
      batchManifest: bManifest,
      wprSession: wprSessMut,
      worSession: worSessReloaded,
      triageSummary: triAfter
    })
    expect(wfAfterMut.wor.hasStaleExport).toBe(true)

    const z2 = readZipBuffer(fs.readFileSync(exp11Second.exportRecord!.zipPath))
    const m2 = JSON.parse(z2.get('manifest.json')!.toString('utf8'))
    const staleImport = await importer.previewRecoveryJson({
      batchDir: worDir,
      rawJsonText: JSON.stringify({
        ...valid11Payload,
        recovery_id: exp11Second.exportRecord!.recoveryId,
        input_archive_sha256: exp11Second.exportRecord!.inputArchiveSha256,
        snapshot: m2.snapshot,
        decisions: exp11Second.candidates!.map((c) => ({
          id: c.id,
          revision_sha256: c.revision_sha256,
          action: 'review',
          reason: 'Need re-export',
          evidence: [{ path: cropOf(c), observation: 'obs', supports: [] }],
          offers: [],
          review_question: 'Question?'
        }))
      }),
      offers: reloadedOffers,
      batchManifest: bManifest,
      catalogSnapshot: snap,
      pgClient: client
    })
    expect(staleImport.valid).toBe(false)
    expect(staleImport.errors.some((e) => e.includes('STALE_WOR_EXPORT_WPR_CHANGED'))).toBe(true)

    // 4e. Legacy v1.0 ZIP + v1.0 JSON recognizes strict tagged review ONLY, never explicit action="promotion_only" and never untagged review
    const v10Dir = path.join(tempRoot, 't4_wor_1_0')
    fs.mkdirSync(v10Dir, { recursive: true })
    fs.writeFileSync(path.join(v10Dir, 'batch-manifest.json'), JSON.stringify({ ...bManifest, batchId: 'b-wor-10' }))
    const oV10Pct = { ...oPctOnly, batchId: 'b-wor-10', batchOfferKey: 'b-wor-10:l1:1:p001_pct' }
    const oV10Untagged = { ...oRealMissing, batchId: 'b-wor-10', batchOfferKey: 'b-wor-10:l1:2:p002_priced' }
    sharedWprBatchExportService.saveSessionAtomic(v10Dir, {
      schemaVersion: 'wifran.wpr_session/2.0',
      batchId: 'b-wor-10',
      extractionSessionId: 'ext-wor10',
      databaseContext: 'DEVELOPMENT_TEST',
      resetGeneration: ep.resetGeneration,
      catalogEpochId: ep.catalogEpochId,
      totalExtractedOffers: 2,
      totalEligibleOffers: 2,
      excludedOffers: [],
      batches: [{
        resBatchId: 'b-wor-10_wpr_b01',
        batchVersion: 1,
        status: 'reconciled',
        offerCount: 2,
        expectedOfferIds: [oV10Pct.batchOfferKey, oV10Untagged.batchOfferKey],
        offerKeyByUniqueId: { [oV10Pct.batchOfferKey]: oV10Pct.batchOfferKey, [oV10Untagged.batchOfferKey]: oV10Untagged.batchOfferKey },
        uniqueIdByOfferKey: { [oV10Pct.batchOfferKey]: oV10Pct.batchOfferKey, [oV10Untagged.batchOfferKey]: oV10Untagged.batchOfferKey },
        sourceLeaflets: [],
        inputArchiveSha256: 'insha',
        importedResultSha256: 'ressha',
        zipPath: '',
        exportedAt: '2026-12-10T00:00:00Z',
        importedAt: '2026-12-10T00:00:00Z',
        validationResult: { validatedOfferIds: [oV10Pct.batchOfferKey, oV10Untagged.batchOfferKey] } as any
      } as any],
      reconciliation: {
        reconciledAt: '2026-12-10T00:01:00Z',
        totalReconciledOffers: 2,
        decisionsByOfferKey: { [oV10Pct.batchOfferKey]: { status: 'mapped' }, [oV10Untagged.batchOfferKey]: { status: 'mapped' } }
      } as any,
      completenessGate: {} as any,
      imports: [],
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:01:00Z'
    })
    const exp10 = await exporter.exportRecoveryPackage({
      batchId: 'b-wor-10',
      batchDir: v10Dir,
      offers: [oV10Pct, oV10Untagged],
      batchManifest: { ...bManifest, batchId: 'b-wor-10' },
      databaseContext: 'DEVELOPMENT_TEST',
      protocolVersion: '1.0',
      catalogSnapshot: snap,
      pgClient: client
    })
    expect(exp10.exportRecord!.inputSchemaVersion).toBe(WOR_INPUT_SCHEMA_VERSION_1_0)
    const c10Pct = exp10.candidates!.find((c) => c.id === oV10Pct.batchOfferKey)!
    const c10Untagged = exp10.candidates!.find((c) => c.id === oV10Untagged.batchOfferKey)!
    const z10 = readZipBuffer(fs.readFileSync(exp10.exportRecord!.zipPath))
    const m10 = JSON.parse(z10.get('manifest.json')!.toString('utf8'))

    const imp10 = await importer.importRecoveryJson({
      batchDir: v10Dir,
      rawJsonText: JSON.stringify({
        schema_version: WOR_OUTPUT_SCHEMA_VERSION_1_0,
        batch_id: 'b-wor-10',
        recovery_id: exp10.exportRecord!.recoveryId,
        input_archive_sha256: exp10.exportRecord!.inputArchiveSha256,
        snapshot: m10.snapshot,
        job_status: 'complete',
        new_products: [],
        decisions: [
          {
            id: c10Pct.id,
            revision_sha256: c10Pct.revision_sha256,
            action: 'review',
            reason: 'PROMOTION_ONLY:DISCOUNT_WITHOUT_PRICE | 20% off with no final price.',
            evidence: [
              { path: cropOf(c10Pct), observation: 'No price', supports: ['price', 'disposition'] },
              { path: pageOf(c10Pct), observation: 'Full page', supports: ['disposition'] }
            ],
            offers: [],
            review_question: WOR_LEGACY_PROMOTION_ONLY_REVIEW_QUESTION
          },
          {
            id: c10Untagged.id,
            revision_sha256: c10Untagged.revision_sha256,
            action: 'review',
            reason: 'Missing price due to crop cut-off.',
            evidence: [{ path: cropOf(c10Untagged), observation: 'Cropped', supports: [] }],
            offers: [],
            review_question: 'Verify missing price on page?'
          }
        ]
      }),
      offers: [oV10Pct, oV10Untagged],
      batchManifest: { ...bManifest, batchId: 'b-wor-10' },
      catalogSnapshot: snap,
      pgClient: client
    })
    expect(imp10.outcome).toBe('accepted')
    expect(imp10.counts.promotionOnlyCount).toBe(1)
    expect(imp10.counts.reviewCount).toBe(1)
  })

  it('5. enforces strict validity-window equivalence & commercially valid winner in duplicate-price overlaps', () => {
    // Partially overlapping validity windows (Dec 9-15 vs Dec 12-18): MUST NOT collapse!
    const w1 = makeBaseOffer({
      batchId: 'b-dup',
      leafletId: 'l1',
      sourceOfferId: 'p001_w1',
      page: 1,
      titleEn: 'Almarai Fresh Milk 1L',
      titleAr: 'حليب المراعي ١ لتر',
      promoPrice: 6.5,
      offerStartDate: '2026-12-09',
      offerEndDate: '2026-12-15',
      supermarketId: dbSmPandaId
    })
    const w2 = makeBaseOffer({
      batchId: 'b-dup',
      leafletId: 'l2',
      sourceOfferId: 'p001_w2',
      page: 1,
      titleEn: 'Almarai Fresh Milk 1L',
      titleAr: 'حليب المراعي ١ لتر',
      promoPrice: 5.95,
      offerStartDate: '2026-12-12',
      offerEndDate: '2026-12-18',
      supermarketId: dbSmPandaId
    })
    const manifestPartial: MatchingRunManifest = {
      schemaVersion: '1.0',
      runId: 'run-dup',
      batchId: 'b-dup',
      matchingDatabaseContext: 'DEVELOPMENT_TEST',
      status: 'completed',
      model: 'product_resolver_v2.0',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      brandSummaries: {},
      createdAt: '',
      updatedAt: '',
      totals: {} as any,
      temporaryProducts: {},
      proposals: {
        [w1.batchOfferKey]: { matchedProductId: '101', decision: 'existing', wprResolution: { status: 'mapped', scope: 'single', coverage: 'complete', memberLinks: [{ targetKind: 'existing', existingProductId: 101 }] } } as any,
        [w2.batchOfferKey]: { matchedProductId: '101', decision: 'existing', wprResolution: { status: 'mapped', scope: 'single', coverage: 'complete', memberLinks: [{ targetKind: 'existing', existingProductId: 101 }] } } as any
      }
    }
    const partialRes = resolveIntraBatchSameProductPriceOverlaps({
      offers: [w1, w2],
      manifest: manifestPartial
    })
    expect(Object.keys(partialRes.supersededByBatchOfferKey)).toHaveLength(0)

    // Invalid lower-priced offer MUST NOT beat or supersede a valid higher-priced offer!
    const validHigh = makeBaseOffer({
      batchId: 'b-dup',
      leafletId: 'l1',
      sourceOfferId: 'p002_valid',
      page: 2,
      titleEn: 'Almarai Fresh Milk 2L',
      titleAr: 'حليب المراعي ٢ لتر',
      promoPrice: 12.95,
      offerStartDate: '2026-12-09',
      offerEndDate: '2026-12-15',
      supermarketId: dbSmPandaId
    })
    const invalidLow = makeBaseOffer({
      batchId: 'b-dup',
      leafletId: 'l1',
      sourceOfferId: 'p003_bad',
      page: 3,
      titleEn: 'Almarai Fresh Milk 2L',
      titleAr: 'حليب المراعي ٢ لتر',
      promoPrice: 9.95,
      offerStartDate: '2026-12-09',
      offerEndDate: '2026-12-15',
      supermarketId: dbSmPandaId,
      blockingErrors: ['TEXT_VS_IMAGE_CONFLICT']
    })
    const manifestInvalidWin: MatchingRunManifest = {
      ...manifestPartial,
      proposals: {
        [validHigh.batchOfferKey]: { matchedProductId: '102', decision: 'existing', wprResolution: { status: 'mapped', scope: 'single', coverage: 'complete', memberLinks: [{ targetKind: 'existing', existingProductId: 102 }] } } as any,
        [invalidLow.batchOfferKey]: { matchedProductId: '102', decision: 'existing', wprResolution: { status: 'mapped', scope: 'single', coverage: 'complete', memberLinks: [{ targetKind: 'existing', existingProductId: 102 }] } } as any
      }
    }
    const invalidWinRes = resolveIntraBatchSameProductPriceOverlaps({
      offers: [validHigh, invalidLow],
      manifest: manifestInvalidWin
    })
    expect(Object.keys(invalidWinRes.supersededByBatchOfferKey)).toHaveLength(0)
  })

  it('6. Phase A safeguards: verifies destination SHA-256 integrity on reuse/alreadyExists, cleans stale interrupted runs without deleting shared objects, enforces capacity check, and supports same_op_hash_verified recovery', async () => {
    const iso6 = await createIsolated028Db()
    const db6 = iso6.db
    const c6 = iso6.client
    try {
      await c6.query(
        `INSERT INTO public.publication_operations (
           publish_operation_id, idempotency_key, payload_fingerprint, target_project_ref,
           environment_context, batch_id, source_document_ids, operator_id, status
         ) VALUES ($1::uuid, $2, $3, 'isolated-test', 'DEVELOPMENT_TEST', 'b-a2', '[]'::jsonb, 'op', 'completed')`,
        ['55555555-5555-4555-8555-555555555551', 'k_base', 'fp_base']
      )
      await c6.query(
        `INSERT INTO public.offer_sources (id, supermarket_id, source_type, source_document_id, file_name, offer_start_date, offer_end_date, location_scope, city_id, region_id)
         VALUES ($1::uuid, $2::uuid, 'leaflet_pdf', 'doc_a2', 'a2.pdf', '2026-12-09', '2026-12-15', 'city', $3::uuid, $4::uuid)`,
        ['55555555-5555-4555-8555-555555555552', dbSmPandaId, dbCityId, dbRegionId]
      )
      const oExistingDisp = '55555555-5555-4555-8555-555555555561'
      const oSameOpRecov = '55555555-5555-4555-8555-555555555562'
      const oNewCopy = '55555555-5555-4555-8555-555555555563'
      await c6.query(
        `INSERT INTO public.offers (id, source_id, source_offer_id, source_item_number, source_offer_anchor, source_page_number, title_ar, title_en, offer_price, status, assortment_status, resolution_scope, resolution_coverage, last_publish_operation_id)
         VALUES
          ($1::uuid, $4::uuid, 'doc_a2:p1:a1:s01', 'item_001', 'anc1', 1, 'عرض 1', 'Offer 1', 10.00, 'published', 'single_sku', 'single', 'complete', $5::uuid),
          ($2::uuid, $4::uuid, 'doc_a2:p1:a2:s01', 'item_002', 'anc2', 1, 'عرض 2', 'Offer 2', 20.00, 'published', 'single_sku', 'single', 'complete', $5::uuid),
          ($3::uuid, $4::uuid, 'doc_a2:p1:a3:s01', 'item_003', 'anc3', 1, 'عرض 3', 'Offer 3', 30.00, 'published', 'single_sku', 'single', 'complete', $5::uuid)`,
        [oExistingDisp, oSameOpRecov, oNewCopy, '55555555-5555-4555-8555-555555555552', '55555555-5555-4555-8555-555555555551']
      )

      const storageA2 = createInMemoryStorageAdapter()
      const sharedBuf = makeWebpBuffer(71)
      const newBuf = makeWebpBuffer(72)
      const sharedSha = crypto.createHash('sha256').update(sharedBuf).digest('hex')
      const newSha = crypto.createHash('sha256').update(newBuf).digest('hex')
      const sharedPath = `offers/sha256/${sharedSha.slice(0, 2)}/${sharedSha}.webp`
      const newPath = `offers/sha256/${newSha.slice(0, 2)}/${newSha}.webp`

      await storageA2.uploadObject({ bucket: 'offer-images', objectPath: sharedPath, buffer: sharedBuf, contentType: 'image/webp' })
      await storageA2.uploadObject({ bucket: 'offer-images', objectPath: newPath, buffer: newBuf, contentType: 'image/webp' })

      await c6.query(
        `INSERT INTO public.publication_storage_operations (publish_operation_id, bucket, object_path, content_sha256, ownership_mode, storage_state, linked_offer_id)
         VALUES
          ($1::uuid, 'offer-images', $2, $3, 'exclusive_created', 'committed', $4::uuid),
          ($1::uuid, 'offer-images', $5, $6, 'exclusive_created', 'committed', $7::uuid)`,
        ['55555555-5555-4555-8555-555555555551', sharedPath, sharedSha, oExistingDisp, newPath, newSha, oNewCopy]
      )

      // stageContentAddressedUpload MUST reject corrupted pre-existing object with mismatched SHA-256
      storageA2.storedObjects.set(`offer-display-images/${sharedPath}`, {
        buffer: Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 corrupted', 'binary'),
        contentType: 'image/webp'
      })
      await expect(
        stageContentAddressedUpload({
          adapter: storageA2,
          bucket: 'offer-display-images',
          buffer: sharedBuf,
          scopePrefix: 'offers',
          extension: 'webp',
          precomputedSha256: sharedSha
        })
      ).rejects.toThrow(/EXISTING_STORAGE_OBJECT_HASH_MISMATCH/)

      // Same-op hash verified local crop recovery + storage capacity cap enforcement
      const localCropIdx = new Map([
        ['item_002', [{ sourceItemNumber: 'item_002', localCropPath: 'local_shared.webp', contentSha256: sharedSha, mimeType: 'image/webp', byteSize: sharedBuf.length }]],
        ['item_003', [{ sourceItemNumber: 'item_003', localCropPath: 'local_new.webp', contentSha256: newSha, mimeType: 'image/webp', byteSize: newBuf.length }]]
      ])
      const assess6 = await assessWpr010bProductionRepair({
        pgClient: c6,
        storageAdapter: storageA2,
        context: 'DEVELOPMENT_TEST',
        targetProjectRef: 'isolated-test',
        localCropEvidenceBySourceItem: localCropIdx,
        maxBackfillBytesLimit: 10
      })
      expect(assess6.imageBackfill.eligibleOffersToBackfillCount).toBe(3)
      expect(assess6.imageBackfill.matchedSameOpHashVerifiedCount).toBe(1)
      expect(assess6.imageBackfill.capacityCheck.passed).toBe(false)

      const capBlocked = await executeWpr010bProductionRepair({
        pgClient: c6,
        storageAdapter: storageA2,
        context: 'DEVELOPMENT_TEST',
        targetProjectRef: 'isolated-test',
        dryRun: false,
        executeClassificationRepair: false,
        localCropEvidenceBySourceItem: localCropIdx,
        maxBackfillBytesLimit: 10
      })
      expect(capBlocked.errors.some((e) => e.includes('ESTIMATED_STORAGE_EXCEEDS_LIMIT'))).toBe(true)

      // Corrupted pre-existing object in offer-display-images fails executeWpr010bProductionRepair and rolls back ONLY newPath without deleting pre-existing sharedPath!
      await expect(
        executeWpr010bProductionRepair({
          pgClient: c6,
          storageAdapter: storageA2,
          context: 'DEVELOPMENT_TEST',
          targetProjectRef: 'isolated-test',
          dryRun: false,
          executeClassificationRepair: false,
          localCropEvidenceBySourceItem: localCropIdx
        })
      ).rejects.toThrow(/BACKFILL_STORAGE_INTEGRITY_FAILED/)
      expect(storageA2.storedObjects.has(`offer-display-images/${sharedPath}`)).toBe(true)
      expect(storageA2.storedObjects.has(`offer-display-images/${newPath}`)).toBe(false)

      // Remove corrupted file -> execute auto-cleans failed/in_progress op and commits all 3 offers cleanly
      storageA2.storedObjects.delete(`offer-display-images/${sharedPath}`)
      const execClean = await executeWpr010bProductionRepair({
        pgClient: c6,
        storageAdapter: storageA2,
        context: 'DEVELOPMENT_TEST',
        targetProjectRef: 'isolated-test',
        dryRun: false,
        executeClassificationRepair: false,
        localCropEvidenceBySourceItem: localCropIdx
      })
      expect(execClean.imageBackfillStats.insertedDisplayImageRows).toBe(3)
      expect(execClean.imageBackfillStats.unavailableOffersCount).toBe(0)
    } finally {
      await db6.close().catch(() => {})
    }
  })
})
