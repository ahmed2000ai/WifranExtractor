import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
// @ts-expect-error pglite contrib subpath
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction'
import {
  WPR_INPUT_SCHEMA_VERSION,
  WPR_OUTPUT_SCHEMA_VERSION,
  WPR_TAXONOMY_SHA256,
  WPR_TAXONOMY_VERSION,
  type WprInputOfferRecord,
  type WprOutputV2Payload
} from '../../../shared/types/productResolutionV2'
import { computeAuthoritativeUnitPricing, resolveDuplicateDiscreteCountSemantics } from '../../../shared/utils/offerCommercialCalculator'
import { assessOfferPublicationOutcome } from '../../../shared/utils/nonCatalogPublicationPolicy'
import { classifyOfferReviewTriage } from '../../../shared/utils/reviewTriageClassifier'
import { CatalogPublicationService } from '../../db/catalogPublicationService'
import { undoLastPublish } from '../../db/publicationJournalAndUndoService'
import { VerifiedMatchCacheService } from '../../db/verifiedMatchCacheService'
import type { SqlQueryable } from '../../db/schemaCompatibilityService'
import { createInMemoryStorageAdapter } from '../../storage/stagedStorageLifecycleService'
import { serializePythonCompatibleJson } from '../pythonCompatibleSerializer'
import {
  getApprovedTaxonomyData,
  getExpectedPrecedenceTaxonomyId,
  isApprovedTaxonomyId,
  taxonomyIdToDeterministicUuid
} from '../taxonomyV1Registry'
import {
  WprBatchExportService,
  loadActiveCatalogSnapshotFromDb,
  type WprCatalogSnapshotData
} from '../wprBatchExportService'
import { parseAndValidateWprOutputJson } from '../wprOutputValidator'
import { WprReconciliationService } from '../wprReconciliationService'

const DOCS_DIR = path.resolve(process.cwd(), 'project-knowledge/wifran_docs')
const HANDOFF_SCRIPTS_DIR = path.resolve(
  process.cwd(),
  'WPR-006A-Handoff/WPR-006A/reference/wifran-product-resolver/scripts'
)
const PREPARE_BATCH_PY = path.join(HANDOFF_SCRIPTS_DIR, 'prepare_batch.py')
const RESOLVE_PY = path.join(HANDOFF_SCRIPTS_DIR, 'resolve.py')
const C2_INPUT_ZIP = path.resolve(process.cwd(), 'WPR-006A-Handoff/WPR-006A/fixtures/C2/input.zip')
const C2_RESOLUTION_JSON = path.resolve(process.cwd(), 'WPR-006A-Handoff/WPR-006A/fixtures/C2/resolution.json')
const D3_INPUT_ZIP = path.resolve(process.cwd(), 'WPR-006A-Handoff/WPR-006A/fixtures/D3/input.zip')
const D3_RESOLUTION_JSON = path.resolve(process.cwd(), 'WPR-006A-Handoff/WPR-006A/fixtures/D3/resolution.json')

const ALL_MIGRATIONS_THROUGH_022 = [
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
  '023_wifran_offer_product_associations.sql'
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

async function createPGliteDevSchema(): Promise<{ db: PGlite; client: SqlQueryable }> {
  const db = new PGlite({ extensions: { pg_trgm } })
  await db.exec(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
    END $$;

    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE OR REPLACE FUNCTION public.uuid_generate_v4() RETURNS uuid LANGUAGE sql VOLATILE AS $$ SELECT gen_random_uuid() $$;
    CREATE TABLE IF NOT EXISTS auth.users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email text,
      raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
      created_at timestamptz DEFAULT now()
    );
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT NULLIF(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb->>'sub', '')::uuid
    $$;
    CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
      SELECT COALESCE(
        NULLIF(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb->>'role', ''),
        NULLIF(current_setting('role', true), ''),
        'service_role'
      )
    $$;

    CREATE SCHEMA IF NOT EXISTS storage;
    CREATE TABLE IF NOT EXISTS storage.buckets (
      id text PRIMARY KEY, name text NOT NULL, public boolean DEFAULT false,
      file_size_limit bigint, allowed_mime_types text[],
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
  `)

  for (const fname of ALL_MIGRATIONS_THROUGH_022) {
    const sql = adaptSql(fs.readFileSync(path.join(DOCS_DIR, fname), 'utf8'))
    await db.exec(sql)
  }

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
    },
    end: async () => {
      await db.close()
    }
  }

  return { db, client }
}

// 1x1 valid transparent PNG bytes
const VALID_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
)

function makeSyntheticOffer(params: {
  batchId: string
  leafletId: string
  retailer?: string
  pageNumber: number
  indexInPage: number
  cropPath: string
  thumbPath?: string | null
  titleEn?: string
  titleAr?: string
  promoPrice?: number
  originalPrice?: number
  sizeText?: string
  eachSizeValue?: number | null
  eachSizeUnit?: string | null
  innerPackCount?: number | null
  saleUnitType?: string
}): UnifiedBatchOffer {
  const sourceOfferId = `${params.leafletId}_p${String(params.pageNumber).padStart(3, '0')}_${String(params.indexInPage).padStart(3, '0')}`
  const batchOfferKey = `${params.batchId}:${params.leafletId}:${params.pageNumber}:${sourceOfferId}`
  return {
    batchOfferKey,
    batchId: params.batchId,
    leafletId: params.leafletId,
    sourceFileName: `${params.leafletId}.pdf`,
    sourcePdfPath: path.join(os.tmpdir(), `${params.leafletId}.pdf`),
    sourcePage: params.pageNumber,
    sourceOfferId,
    supermarketId: params.retailer === 'Carrefour' ? 'sm-carrefour' : 'sm-othaim',
    supermarketName: params.retailer || 'Othaim Markets',
    supermarketNameAr: params.retailer === 'Carrefour' ? 'كارفور' : 'أسواق العثيم',
    locationScope: 'national',
    locationLabel: 'National',
    cityId: null,
    regionId: null,
    offerStartDate: '2026-12-01',
    offerEndDate: '2026-12-20',
    metadataVerified: true,
    metadataStatus: 'auto_accepted',
    brand: 'Almarai',
    brandEn: 'Almarai',
    brandAr: 'المراعي',
    variantOrFlavor: 'Full Fat',
    titleAr: params.titleAr ?? `حليب المراعي طويل الأجل ${params.indexInPage}`,
    titleEn: params.titleEn ?? `Almarai UHT Full Fat Milk ${params.indexInPage}`,
    sizeOrWeight: params.sizeText ?? '1 L',
    each_size_value: params.eachSizeValue !== undefined ? params.eachSizeValue : 1000,
    each_size_unit: params.eachSizeUnit !== undefined ? params.eachSizeUnit : 'ml',
    inner_pack_count: params.innerPackCount !== undefined ? params.innerPackCount : 1,
    sale_unit_type: (params.saleUnitType as any) || 'piece',
    total_content_value:
      (params.eachSizeValue !== undefined ? params.eachSizeValue : 1000) ?? 1000,
    total_content_unit:
      (params.eachSizeUnit !== undefined ? params.eachSizeUnit : 'ml') ?? 'g',
    free_units_text: null,
    customer_limit: null,
    promoPrice: params.promoPrice ?? 19.95,
    originalPrice: params.originalPrice ?? 26.95,
    discountPercent: 26,
    promoNotes: null,
    productThumbCropPath: params.thumbPath ?? null,
    offerCardCropPath: params.cropPath,
    originalPageImagePath: params.cropPath,
    status: 'ready_for_publication',
    confidence: 'high'
  }
}

function makeTestProductRow(params: {
  id: string
  category_id: string
  category_unique_id: string
  brand_id: string
  name_en: string
  name_ar: string
  brand_name: string
  each_size_value: number
  each_size_unit: string
  inner_pack_count: number
}): WprCatalogSnapshotData['products'][number] {
  return {
    id: params.id,
    category_id: params.category_id,
    category_unique_id: params.category_unique_id,
    brand_id: params.brand_id,
    name_ar: params.name_ar,
    name_en: params.name_en,
    slug: null,
    description_ar: null,
    description_en: null,
    is_normalized: false,
    is_active: true,
    canonical_product_key: null,
    item_name_complete: null,
    brand_name: params.brand_name,
    variant_or_flavor: null,
    each_size_value: params.each_size_value,
    each_size_unit: params.each_size_unit,
    inner_pack_count: params.inner_pack_count,
    sale_unit_type: 'piece',
    identity_type: null,
    identity_quality: null,
    model_number: null,
    package_form: null,
    packaging_type: null,
    gtin: null,
    verification_status: 'verified',
    verification_basis: null,
    product_form: null,
    fat_content: null,
    category_attributes: {}
  }
}

function makeTestBrandRow(params: {
  id?: string
  name_ar: string | null
  name_en: string | null
  slug: string | null
}): WprCatalogSnapshotData['brands'][number] {
  return {
    id: params.id || '00000000-0000-4000-8000-000000000001',
    name_ar: params.name_ar,
    name_en: params.name_en,
    slug: params.slug,
    is_active: true,
    normalized_key: null
  }
}

function readZipEntriesViaPython(zipPath: string): Record<string, string> {
  const out = execFileSync(
    'python',
    [
      '-c',
      'import sys, zipfile, json; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps({n: z.read(n).decode("utf8") for n in z.namelist() if n.endswith(".json")}))',
      zipPath
    ],
    { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 }
  )
  return JSON.parse(out)
}

function buildValidOutputJsonForBatch(params: {
  batchRecord: any
  offersInBatch: any[]
  newProducts?: any[]
  offerMatchesOverride?: (offer: any, idx: number) => any
  existingCategories?: any[]
  jobStatus?: string
}): WprOutputV2Payload {
  const newProducts = params.newProducts || [
    {
      new_ref: 'NEW-000001',
      name_en: 'Almarai UHT Full Fat Milk',
      name_ar: 'حليب المراعي طويل الأجل كامل الدسم',
      brand_en: 'Almarai',
      brand_ar: 'المراعي',
      variant_en: 'Full Fat',
      variant_ar: 'كامل الدسم',
      package_form: 'carton',
      model: null,
      unbranded: false,
      identity_type: 'packaged_product',
      quality: 'supported',
      category: 'CAT-0003-001',
      size_value: 1000,
      size_unit: 'ml',
      pack_count: 1,
      packaging: 'individual',
      sale_unit_type: 'piece',
      attributes: { fat_content: 'full_fat' },
      brand_id: null,
      identity_fingerprints: []
    }
  ]

  const offer_matches = params.offersInBatch.map((o, idx) => {
    if (params.offerMatchesOverride) {
      return params.offerMatchesOverride(o, idx)
    }
    return {
      id: o.offer_unique_id,
      status: 'mapped',
      scope: 'single',
      coverage: 'complete',
      basis: 'text',
      note: null,
      category: 'CAT-0003-001',
      matches: [
        {
          new_ref: 'NEW-000001',
          category: 'CAT-0003-001',
          quality: 'supported',
          sub: null,
          note: null,
          source_correction: null,
          exact_identity_candidate: true
        }
      ]
    }
  })

  return {
    schema_version: WPR_OUTPUT_SCHEMA_VERSION,
    batch_id: params.batchRecord.resBatchId,
    taxonomy_version: WPR_TAXONOMY_VERSION,
    input_archive_sha256: params.batchRecord.inputArchiveSha256,
    taxonomy_sha256: params.batchRecord.taxonomySha256,
    normalized_offers_sha256: params.batchRecord.normalizedOffersSha256,
    catalog_sha256: params.batchRecord.catalogSha256,
    catalog_snapshot_sha256: params.batchRecord.catalogSnapshotSha256,
    job_status: params.jobStatus || 'complete',
    new_products: newProducts,
    offer_matches,
    existing_product_categories: params.existingCategories || [],
    images_inspected: []
  }
}

describe('WPR-006A End-to-End Integration, Oracle Parity, Validation, Reconciliation & DEV DB Publication', () => {
  const tmpRoots: string[] = []
  let sharedOfferCropPath = ''
  let sharedForbiddenThumbPath = ''

  const makeTmpDir = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    tmpRoots.push(dir)
    return dir
  }

  beforeAll(() => {
    const imgDir = makeTmpDir('wpr006a-imgs-')
    sharedOfferCropPath = path.join(imgDir, 'offer_card.png')
    sharedForbiddenThumbPath = path.join(imgDir, 'product_thumb.png')
    fs.writeFileSync(sharedOfferCropPath, VALID_PNG_BYTES)
    fs.writeFileSync(sharedForbiddenThumbPath, VALID_PNG_BYTES)
  })

  afterAll(() => {
    for (const d of tmpRoots) {
      fs.rmSync(d, { recursive: true, force: true })
    }
  })

  it('Section 13A + Python Oracle Parity: taxonomy v1.0 integrity, partition boundaries (<800, multi-leaflet, 800, 801, 1850), full-crop enforcement & prepare_batch.py/resolve.py hash parity', async () => {
    const taxSnap = getApprovedTaxonomyData()
    expect(taxSnap.taxonomy_version).toBe('1.0')
    expect(taxSnap.categories.length).toBe(175)
    expect(isApprovedTaxonomyId('CAT-0020-008')).toBe(true)
    expect(isApprovedTaxonomyId('legacy_beverages')).toBe(false)

    const exporter = new WprBatchExportService()
    const catalogSnapshot: WprCatalogSnapshotData = {
      brands: [makeTestBrandRow({ id: 'b-almarai', name_ar: 'المراعي', name_en: 'Almarai', slug: 'almarai' })],
      products: []
    }

    // 1. Multi-leaflet combined < 800 offers => 1 batch, never includes product_thumb
    const batchDirMulti = makeTmpDir('wpr-multi-lt800-')
    const multiOffers: UnifiedBatchOffer[] = [
      ...Array.from({ length: 120 }, (_, i) =>
        makeSyntheticOffer({
          batchId: 'batch-multi-01',
          leafletId: 'leaflet-othaim',
          retailer: 'Othaim Markets',
          pageNumber: Math.floor(i / 20) + 1,
          indexInPage: i + 1,
          cropPath: sharedOfferCropPath,
          thumbPath: sharedForbiddenThumbPath
        })
      ),
      ...Array.from({ length: 130 }, (_, i) =>
        makeSyntheticOffer({
          batchId: 'batch-multi-01',
          leafletId: 'leaflet-carrefour',
          retailer: 'Carrefour',
          pageNumber: Math.floor(i / 20) + 1,
          indexInPage: i + 1,
          cropPath: sharedOfferCropPath,
          thumbPath: sharedForbiddenThumbPath
        })
      )
    ]

    const sessionMulti = await exporter.exportResolutionBatches({
      batchId: 'batch-multi-01',
      batchDir: batchDirMulti,
      offers: multiOffers,
      databaseContext: 'DEVELOPMENT_TEST',
      catalogSnapshot,
      allowOfflineEmptyCatalog: true
    })

    expect(sessionMulti.batches.length).toBe(1)
    expect(sessionMulti.batches[0].offerCount).toBe(250)
    expect(sessionMulti.batches[0].sourceLeaflets).toHaveLength(2)
    expect(sessionMulti.batches[0].taxonomySha256).toBe(WPR_TAXONOMY_SHA256)

    // Verify Python prepare_batch.py + resolve.py init accept Extractor ZIP with byte-exact SHA parity!
    const pyWorkParent = makeTmpDir('wpr-py-oracle-')
    const pyWorkDir = path.join(pyWorkParent, 'ws')
    const prepOut = execFileSync('python', [PREPARE_BATCH_PY, sessionMulti.batches[0].zipPath, pyWorkDir], {
      encoding: 'utf8'
    })
    const prepMeta = JSON.parse(prepOut)
    expect(prepMeta.schema_version).toBe(WPR_OUTPUT_SCHEMA_VERSION)
    expect(prepMeta.input_schema_version).toBe(WPR_INPUT_SCHEMA_VERSION)
    expect(prepMeta.taxonomy_origin).toBe('archive_approved')
    expect(prepMeta.offer_count).toBe(250)
    expect(prepMeta.input_archive_sha256).toBe(sessionMulti.batches[0].inputArchiveSha256)
    expect(prepMeta.taxonomy_sha256).toBe(sessionMulti.batches[0].taxonomySha256)
    expect(prepMeta.normalized_offers_sha256).toBe(sessionMulti.batches[0].normalizedOffersSha256)
    expect(prepMeta.catalog_sha256).toBe(sessionMulti.batches[0].catalogSha256)
    expect(prepMeta.catalog_snapshot_sha256).toBe(sessionMulti.batches[0].catalogSnapshotSha256)

    const initOut = execFileSync('python', [RESOLVE_PY, 'init', pyWorkDir], { encoding: 'utf8' })
    const initSummary = JSON.parse(initOut)
    expect(initSummary.input_offers).toBe(250)

    // Verify full crop only (no product_thumb entry exists in ZIP)
    const zipJsonEntries = readZipEntriesViaPython(sessionMulti.batches[0].zipPath)
    const exportedOffersJson = JSON.parse(zipJsonEntries['offers.json'])
    expect(exportedOffersJson.every((o: any) => String(o.image_file).startsWith('offer_images/'))).toBe(true)

    // 2. Partition boundaries: 800 -> [800]; 801 -> [800, 1]; 1850 -> [800, 800, 250]
    const makeCount = (batchId: string, count: number) =>
      Array.from({ length: count }, (_, i) =>
        makeSyntheticOffer({
          batchId,
          leafletId: i < count / 2 ? 'lf-a' : 'lf-b',
          pageNumber: Math.floor(i / 25) + 1,
          indexInPage: i + 1,
          cropPath: sharedOfferCropPath
        })
      )

    const s800 = await exporter.exportResolutionBatches({
      batchId: 'b-800',
      batchDir: makeTmpDir('wpr-800-'),
      offers: makeCount('b-800', 800),
      databaseContext: 'DEVELOPMENT_TEST',
      catalogSnapshot,
      allowOfflineEmptyCatalog: true
    })
    expect(s800.batches.map((b) => b.offerCount)).toEqual([800])

    const s801 = await exporter.exportResolutionBatches({
      batchId: 'b-801',
      batchDir: makeTmpDir('wpr-801-'),
      offers: makeCount('b-801', 801),
      databaseContext: 'DEVELOPMENT_TEST',
      catalogSnapshot,
      allowOfflineEmptyCatalog: true
    })
    expect(s801.batches.map((b) => b.offerCount)).toEqual([800, 1])

    const s1850 = await exporter.exportResolutionBatches({
      batchId: 'b-1850',
      batchDir: makeTmpDir('wpr-1850-'),
      offers: makeCount('b-1850', 1850),
      databaseContext: 'DEVELOPMENT_TEST',
      catalogSnapshot,
      allowOfflineEmptyCatalog: true
    })
    expect(s1850.batches.map((b) => b.offerCount)).toEqual([800, 800, 250])

    // 3. Explicit regeneration creates v2 while preserving v1 as superseded and keeps offer_unique_id map stable
    const sRegen = await exporter.exportResolutionBatches({
      batchId: 'batch-multi-01',
      batchDir: batchDirMulti,
      offers: multiOffers,
      databaseContext: 'DEVELOPMENT_TEST',
      catalogSnapshot,
      allowOfflineEmptyCatalog: true,
      regenerate: true
    })
    expect(sRegen.batches.filter((b) => b.status === 'superseded')).toHaveLength(1)
    expect(sRegen.batches.filter((b) => b.status === 'exported')).toHaveLength(1)
    expect(sRegen.batches[1].batchVersion).toBe(2)
    expect(sRegen.batches[1].expectedOfferIds).toEqual(sRegen.batches[0].expectedOfferIds)

    // 4. Missing crop or thumb-only offer is excluded cleanly with explicit disposition (never falls back to product_thumb)
    const missingCropOffer = makeSyntheticOffer({
      batchId: 'b-excl',
      leafletId: 'lf-excl',
      pageNumber: 1,
      indexInPage: 1,
      cropPath: path.join(os.tmpdir(), 'does-not-exist-crop.png'),
      thumbPath: sharedForbiddenThumbPath
    })
    const validCropOffer = makeSyntheticOffer({
      batchId: 'b-excl',
      leafletId: 'lf-excl',
      pageNumber: 1,
      indexInPage: 2,
      cropPath: sharedOfferCropPath
    })
    const sExcl = await exporter.exportResolutionBatches({
      batchId: 'b-excl',
      batchDir: makeTmpDir('wpr-excl-'),
      offers: [missingCropOffer, validCropOffer],
      databaseContext: 'DEVELOPMENT_TEST',
      catalogSnapshot,
      allowOfflineEmptyCatalog: true
    })
    expect(sExcl.totalExtractedOffers).toBe(2)
    expect(sExcl.totalEligibleOffers).toBe(1)
    expect(sExcl.excludedOffers).toHaveLength(1)
    expect(sExcl.excludedOffers[0].reason).toBe('MISSING_FULL_OFFER_CROP')
  }, 60000)

  it('Section 13B: Import validation, checkpoint/tampering/v1 rejection, fixture C2 (124) & D3 (800) verification, out-of-order import, idempotency & restart recovery', async () => {
    const exporter = new WprBatchExportService()
    const reconciler = new WprReconciliationService()

    // 1. Validate official handoff fixtures C2 (124 offers) and D3 (800 offers) directly via Python validate AND TS validator!
    for (const [label, zipFile, resFile, expectedOffers] of [
      ['C2', C2_INPUT_ZIP, C2_RESOLUTION_JSON, 124],
      ['D3', D3_INPUT_ZIP, D3_RESOLUTION_JSON, 800]
    ] as const) {
      const wsDir = path.join(makeTmpDir(`wpr-fx-${label}-`), 'ws')
      const prepJson = JSON.parse(execFileSync('python', [PREPARE_BATCH_PY, zipFile, wsDir], { encoding: 'utf8' }))
      const initSummary = JSON.parse(execFileSync('python', [RESOLVE_PY, 'init', wsDir], { encoding: 'utf8' }))
      expect(initSummary.input_offers).toBe(expectedOffers)

      const entries = readZipEntriesViaPython(zipFile)
      const fxOffers = JSON.parse(entries['offers.json'])
      const fxCatalog: WprCatalogSnapshotData = JSON.parse(entries['existing_products.json'])
      const rawRes = fs.readFileSync(resFile, 'utf8')
      const sourceOffersById = new Map<string, WprInputOfferRecord>(
        fxOffers.map((o: any) => [String(o.offer_unique_id), o as WprInputOfferRecord])
      )

      const tsVal = parseAndValidateWprOutputJson({
        rawJsonText: rawRes,
        batch: {
          resBatchId: prepJson.batch_id,
          extractionSessionId: `fx-${label}`,
          parentBatchId: label,
          batchIndex: 1,
          totalBatches: 1,
          batchVersion: 1,
          zipFileName: path.basename(zipFile),
          zipPath: zipFile,
          offerCount: prepJson.offer_count,
          expectedOfferIds: fxOffers.map((o: any) => o.offer_unique_id),
          offerKeyByUniqueId: Object.fromEntries(fxOffers.map((o: any) => [o.offer_unique_id, o.offer_unique_id])),
          uniqueIdByOfferKey: Object.fromEntries(fxOffers.map((o: any) => [o.offer_unique_id, o.offer_unique_id])),
          sourceLeaflets: [],
          inputArchiveSha256: prepJson.input_archive_sha256,
          taxonomySha256: prepJson.taxonomy_sha256,
          normalizedOffersSha256: prepJson.normalized_offers_sha256,
          catalogSha256: prepJson.catalog_sha256,
          catalogSnapshotSha256: prepJson.catalog_snapshot_sha256,
          catalogProductIds: (fxCatalog.products || []).map((p: any) => p.id),
          status: 'exported',
          exportedAt: new Date().toISOString(),
          importedAt: null,
          importedOperationId: null,
          importedResultSha256: null,
          importedFileName: null,
          validationResult: null
        },
        sourceOffersById,
        catalogSnapshot: fxCatalog
      })
      expect(tsVal.valid, `${label} validation errors: ${tsVal.errors.join('; ')}`).toBe(true)
      expect(tsVal.recalculatedSummary?.input_offers).toBe(expectedOffers)
      expect(tsVal.recalculatedSummary?.processed_offers).toBe(expectedOffers)
    }

    // 2. Multi-batch import (805 offers -> 2 batches), negative tests, reverse-order import, idempotent replay & restart recovery
    const batchDir = makeTmpDir('wpr-neg-import-')
    const offers = Array.from({ length: 805 }, (_, i) =>
      makeSyntheticOffer({
        batchId: 'batch-neg-01',
        leafletId: i < 400 ? 'lf-1' : 'lf-2',
        pageNumber: Math.floor(i / 25) + 1,
        indexInPage: i + 1,
        cropPath: sharedOfferCropPath
      })
    )
    const catalogSnapshot: WprCatalogSnapshotData = {
      brands: [makeTestBrandRow({ id: 'b-almarai', name_ar: 'المراعي', name_en: 'Almarai', slug: 'almarai' })],
      products: [
        makeTestProductRow({
          id: '101',
          name_en: 'Existing Milk',
          name_ar: 'حليب موجود',
          brand_id: 'b-almarai',
          brand_name: 'Almarai',
          category_id: taxonomyIdToDeterministicUuid('CAT-0003-001'),
          category_unique_id: 'CAT-0003-001',
          each_size_value: 1000,
          each_size_unit: 'ml',
          inner_pack_count: 1
        })
      ]
    }
    const session = await exporter.exportResolutionBatches({
      batchId: 'batch-neg-01',
      batchDir,
      offers,
      databaseContext: 'DEVELOPMENT_TEST',
      catalogSnapshot,
      allowOfflineEmptyCatalog: true
    })
    expect(session.batches).toHaveLength(2)

    const b1 = session.batches[0]
    const b2 = session.batches[1]
    const b1Offers = JSON.parse(readZipEntriesViaPython(b1.zipPath)['offers.json'])
    const b2Offers = JSON.parse(readZipEntriesViaPython(b2.zipPath)['offers.json'])

    const validB1Json = buildValidOutputJsonForBatch({ batchRecord: b1, offersInBatch: b1Offers })
    const validB2Json = buildValidOutputJsonForBatch({ batchRecord: b2, offersInBatch: b2Offers })

    // Negative A: Checkpoint rejected
    const checkpointRes = await reconciler.importResolutionJson({
      batchDir,
      fileName: 'checkpoint.json',
      rawJsonText: JSON.stringify({
        checkpoint_version: 'wpr.catalog_checkpoint/2.0',
        schema_version: 'wpr.catalog_checkpoint/2.0',
        batch_id: b1.resBatchId,
        offer_matches: []
      }),
      offers,
      catalogSnapshot
    })
    expect(checkpointRes.outcome).toBe('rejected')
    expect(checkpointRes.errors.join(' ')).toContain('CHECKPOINT_REJECTED')

    // Negative B: Incomplete job_status rejected
    const incompleteRes = await reconciler.importResolutionJson({
      batchDir,
      fileName: 'incomplete.json',
      rawJsonText: JSON.stringify({ ...validB1Json, job_status: 'in_progress' }),
      offers,
      catalogSnapshot
    })
    expect(incompleteRes.outcome).toBe('rejected')
    expect(incompleteRes.errors.join(' ')).toContain('INCOMPLETE_JOB_STATUS')

    // Negative C: Tampered catalog_snapshot_sha256 rejected
    const tamperedCatalogRes = await reconciler.importResolutionJson({
      batchDir,
      fileName: 'tampered_cat.json',
      rawJsonText: JSON.stringify({ ...validB1Json, catalog_snapshot_sha256: 'deadbeef' }),
      offers,
      catalogSnapshot
    })
    expect(tamperedCatalogRes.outcome).toBe('rejected')
    expect(tamperedCatalogRes.errors.join(' ')).toContain('CATALOG_SNAPSHOT_SHA256_MISMATCH')

    // Negative D: Missing offer rejected
    const missingOfferRes = await reconciler.importResolutionJson({
      batchDir,
      fileName: 'missing_offer.json',
      rawJsonText: JSON.stringify({ ...validB1Json, offer_matches: validB1Json.offer_matches.slice(1) }),
      offers,
      catalogSnapshot
    })
    expect(missingOfferRes.outcome).toBe('rejected')
    expect(missingOfferRes.errors.join(' ')).toContain('MISSING_OFFER_ID')

    // Negative E: Non-v1.0 category rejected
    const badCatJson = JSON.parse(JSON.stringify(validB2Json))
    badCatJson.new_products[0].category = 'non_existent_legacy_cat'
    const badCatRes = await reconciler.importResolutionJson({
      batchDir,
      fileName: 'bad_cat.json',
      rawJsonText: JSON.stringify(badCatJson),
      offers,
      catalogSnapshot
    })
    expect(badCatRes.outcome).toBe('rejected')
    expect(badCatRes.errors.join(' ')).toContain('Approved Taxonomy v1.0')

    // Negative F: Forbidden image_url field in new_products rejected
    const imgUrlJson = JSON.parse(JSON.stringify(validB2Json))
    imgUrlJson.new_products[0].image_url = 'https://cdn.example.com/illegal.png'
    const imgUrlRes = await reconciler.importResolutionJson({
      batchDir,
      fileName: 'img_url.json',
      rawJsonText: JSON.stringify(imgUrlJson),
      offers,
      catalogSnapshot
    })
    expect(imgUrlRes.outcome).toBe('rejected')
    expect(imgUrlRes.errors.join(' ')).toContain('FORBIDDEN_IMAGE_URL')

    // Negative G: Impossible mapped + empty matches rejected
    const emptyMatchesJson = JSON.parse(JSON.stringify(validB2Json))
    emptyMatchesJson.offer_matches[0].matches = []
    const emptyMatchesRes = await reconciler.importResolutionJson({
      batchDir,
      fileName: 'empty_matches.json',
      rawJsonText: JSON.stringify(emptyMatchesJson),
      offers,
      catalogSnapshot
    })
    expect(emptyMatchesRes.outcome).toBe('rejected')
    expect(emptyMatchesRes.errors.join(' ')).toContain('Mapped offer must contain at least one link in matches[]')

    // Positive: Import Batch 2 FIRST with arbitrary filename -> partial gate remains blocked!
    const okB2 = await reconciler.importResolutionJson({
      batchDir,
      fileName: 'completely_arbitrary_name_part_z.json',
      rawJsonText: serializePythonCompatibleJson(validB2Json).toString('utf8'),
      offers,
      catalogSnapshot
    })
    expect(okB2.outcome).toBe('accepted')
    expect(okB2.resBatchId).toBe(b2.resBatchId)

    // Restart simulation before Batch 1 arrives
    const afterRestartPartial = exporter.loadSession(batchDir)!
    expect(afterRestartPartial.completenessGate.validatedOffersCount).toBe(5)
    expect(afterRestartPartial.completenessGate.outstandingOffersCount).toBe(800)
    expect(afterRestartPartial.completenessGate.outstandingBatchesCount).toBe(1)
    expect(afterRestartPartial.completenessGate.canContinueToPublication).toBe(false)

    // Idempotent replay of Batch 2 -> idempotent_replay, no duplication
    const replayB2 = await reconciler.importResolutionJson({
      batchDir,
      fileName: 'completely_arbitrary_name_part_z.json',
      rawJsonText: serializePythonCompatibleJson(validB2Json).toString('utf8'),
      offers,
      catalogSnapshot
    })
    expect(replayB2.outcome).toBe('idempotent_replay')

    // Conflicting replacement of Batch 2 without override -> rejected!
    const modifiedB2 = JSON.parse(JSON.stringify(validB2Json))
    modifiedB2.offer_matches[0].note = 'conflicting edit'
    const conflictBlocked = await reconciler.importResolutionJson({
      batchDir,
      fileName: 'conflict.json',
      rawJsonText: JSON.stringify(modifiedB2),
      offers,
      catalogSnapshot
    })
    expect(conflictBlocked.outcome).toBe('rejected')
    expect(conflictBlocked.errors.join(' ')).toContain('CONFLICTING_BATCH_RESULT')

    // Now import Batch 1 -> completeness gate unlocks upon reconciliation!
    const okB1 = await reconciler.importResolutionJson({
      batchDir,
      fileName: 'arbitrary_first.json',
      rawJsonText: serializePythonCompatibleJson(validB1Json).toString('utf8'),
      offers,
      catalogSnapshot
    })
    expect(okB1.outcome).toBe('accepted')

    const reconciled = await reconciler.reconcileSessionBatches({
      batchDir,
      offers
    })
    expect(reconciled.session.completenessGate.allBatchesValidated).toBe(true)
    expect(reconciled.session.completenessGate.canContinueToPublication).toBe(true)
    expect(reconciled.reconciliation.newProductsMergedAcrossBatchesCount).toBe(1) // Both batches had supported NEW-000001 -> merged!
    expect(reconciled.reconciliation.newProductDefinitionsTotal).toBe(1)
  }, 60000)

  it('Section 13C/D/F: PGlite DEV 022 migration, safeguard regressions (6pc vs 36, per-kg, non_item), sequential catalog growth/reuse, guarded publish, v_consumer_offers, Undo Last Publish & 022 rollback', async () => {
    // 1. Unit pricing duplicate discrete count regression check (6pc + inner_pack_count=6 => 6, NOT 36!)
    const sixPcOffer = {
      titleEn: 'Almarai Cheese Triangles 6 Pieces',
      titleAr: 'جبنة مثلثات المراعي 6 حبات',
      sizeOrWeight: '6 pieces',
      promoPrice: 24.0,
      originalPrice: 30.0,
      each_size_value: 6,
      each_size_unit: 'piece',
      inner_pack_count: 6,
      sale_unit_type: 'pack',
      canonical: null
    } as any
    const unitPricing6 = computeAuthoritativeUnitPricing(sixPcOffer, 24.0, false)
    expect(unitPricing6.basisEstablished).toBe(true)
    expect(unitPricing6.unitPriceUnit).toBe('piece')
    expect(unitPricing6.unitPrice).toBeCloseTo(4.0, 2)

    const nested6x6 = resolveDuplicateDiscreteCountSemantics({
      eachVal: 6,
      eachUnit: 'piece',
      packCount: 6,
      totalVal: 36,
      totalUnit: 'piece',
      rawText: '6x6 pieces promo box'
    })
    expect(nested6x6.mode).toBe('explicit_nested_multipack')
    expect(nested6x6.effectiveUnitsPerRetailPack).toBe(36)

    const { db, client } = await createPGliteDevSchema()
    try {
      // Seed supermarket + seed one existing brand/product BEFORE Run 1
      const smId = crypto.randomUUID()
      const almaraiBrandId = crypto.randomUUID()
      const dairyCatUuid = taxonomyIdToDeterministicUuid('CAT-0003-001')

      await db.query(
        `INSERT INTO public.supermarkets (id, name_ar, name_en, slug, is_active) VALUES ($1, $2, $3, $4, true)`,
        [smId, 'أسواق العثيم', 'Othaim Markets', 'othaim-markets']
      )
      await db.query(
        `INSERT INTO public.brands (id, name_ar, name_en, slug) VALUES ($1, $2, $3, $4)`,
        [almaraiBrandId, 'المراعي', 'Almarai', 'almarai']
      )
      const prodInsertRes = await db.query<{ id: string | number }>(
        `INSERT INTO public.products (category_id, brand_id, name_ar, name_en, slug, brand_name, each_size_value, each_size_unit, inner_pack_count, sale_unit_type, verification_status, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'verified', true)
         RETURNING id`,
        [
          dairyCatUuid,
          almaraiBrandId,
          'حليب المراعي كامل الدسم 1 لتر',
          'Almarai UHT Full Fat Milk 1L',
          'almarai-uht-full-fat-milk-1l',
          'Almarai',
          1000,
          'ml',
          1,
          'piece'
        ]
      )
      const existingMilkId = String(prodInsertRes.rows[0].id)

      // Verify Migration 022 seeded all 175 taxonomy categories cleanly + new tables exist
      const taxCountRes = await db.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c FROM public.categories WHERE taxonomy_version = '1.0' AND taxonomy_id IS NOT NULL`
      )
      expect(Number(taxCountRes.rows[0].c)).toBe(175)

      const exporter = new WprBatchExportService()
      const reconciler = new WprReconciliationService()
      const cacheDir = makeTmpDir('wpr-cache-')
      const storage = createInMemoryStorageAdapter()
      const pubService = new CatalogPublicationService(new VerifiedMatchCacheService(cacheDir, 'development'))

      // === RUN 1: Multi-offer batch testing existing, supported new, provisional new, non-grocery, per-kg & non_item ===
      const batchDir1 = makeTmpDir('wpr-run1-')
      const run1BatchId = 'batch-run1-01'
      const oExisting = makeSyntheticOffer({
        batchId: run1BatchId,
        leafletId: 'lf-r1',
        pageNumber: 1,
        indexInPage: 1,
        cropPath: sharedOfferCropPath,
        promoPrice: 5.5,
        originalPrice: 7.5
      })
      const oSupportedNew = makeSyntheticOffer({
        batchId: run1BatchId,
        leafletId: 'lf-r1',
        pageNumber: 1,
        indexInPage: 2,
        cropPath: sharedOfferCropPath,
        titleEn: 'Nescafe Classic Coffee Jar 190g',
        titleAr: 'قهوة نسكافيه كلاسيك 190 جم',
        eachSizeValue: 190,
        eachSizeUnit: 'g',
        promoPrice: 24.95,
        originalPrice: 34.95
      })
      const oProvisionalNew = makeSyntheticOffer({
        batchId: run1BatchId,
        leafletId: 'lf-r1',
        pageNumber: 1,
        indexInPage: 3,
        cropPath: sharedOfferCropPath,
        titleEn: 'Fresh Lamb Shoulder Per Kg',
        titleAr: 'كتف غنم طازج بالكيلو',
        sizeText: '1 kg',
        eachSizeValue: 1000,
        eachSizeUnit: 'g',
        saleUnitType: 'weight',
        promoPrice: 54.95,
        originalPrice: 69.95
      })
      ;(oProvisionalNew as any).isPerWeightPricing = true
      oProvisionalNew.brand = null
      oProvisionalNew.brandEn = null
      oProvisionalNew.brandAr = null
      oProvisionalNew.variantOrFlavor = null
      const oNonItem = makeSyntheticOffer({
        batchId: run1BatchId,
        leafletId: 'lf-r1',
        pageNumber: 1,
        indexInPage: 4,
        cropPath: sharedOfferCropPath,
        titleEn: 'Shop 200 SAR get 20 SAR Voucher',
        titleAr: 'تسوق بـ 200 واحصل على قسيمة 20 ريال',
        promoPrice: 20,
        originalPrice: 200
      })

      const run1Offers = [oExisting, oSupportedNew, oProvisionalNew, oNonItem]
      for (const o of run1Offers) {
        o.supermarketId = smId
      }
      const snap1: WprCatalogSnapshotData = {
        brands: [makeTestBrandRow({ id: almaraiBrandId, name_ar: 'المراعي', name_en: 'Almarai', slug: 'almarai' })],
        products: [
          makeTestProductRow({
            id: existingMilkId,
            category_id: dairyCatUuid,
            category_unique_id: 'CAT-0003-001',
            brand_id: almaraiBrandId,
            name_en: 'Almarai UHT Full Fat Milk 1L',
            name_ar: 'حليب المراعي كامل الدسم 1 لتر',
            brand_name: 'Almarai',
            each_size_value: 1000,
            each_size_unit: 'ml',
            inner_pack_count: 1
          })
        ]
      }

      const s1 = await exporter.exportResolutionBatches({
        batchId: run1BatchId,
        batchDir: batchDir1,
        offers: run1Offers,
        databaseContext: 'DEVELOPMENT_TEST',
        catalogSnapshot: snap1,
        pgClient: client,
        allowIsolatedTestDb: true
      })
      const b1OffersJson = JSON.parse(readZipEntriesViaPython(s1.batches[0].zipPath)['offers.json'])

      const idForKey1 = (k: string) => s1.batches[0].uniqueIdByOfferKey[k]
      const out1: WprOutputV2Payload = {
        schema_version: WPR_OUTPUT_SCHEMA_VERSION,
        batch_id: s1.batches[0].resBatchId,
        taxonomy_version: WPR_TAXONOMY_VERSION,
        input_archive_sha256: s1.batches[0].inputArchiveSha256,
        taxonomy_sha256: s1.batches[0].taxonomySha256,
        normalized_offers_sha256: s1.batches[0].normalizedOffersSha256,
        catalog_sha256: s1.batches[0].catalogSha256,
        catalog_snapshot_sha256: s1.batches[0].catalogSnapshotSha256,
        job_status: 'complete',
        new_products: [
          {
            new_ref: 'NEW-000001',
            name_en: 'Nescafe Classic Coffee Jar 190g',
            name_ar: 'قهوة نسكافيه كلاسيك 190 جم',
            brand_en: 'Nescafe',
            brand_ar: 'نسكافيه',
            variant_en: 'Classic',
            variant_ar: 'كلاسيك',
            package_form: 'jar',
            model: null,
            unbranded: false,
            identity_type: 'packaged_product',
            quality: 'supported',
            category: 'CAT-0012-003',
            size_value: 190,
            size_unit: 'g',
            pack_count: 1,
            packaging: 'individual',
            sale_unit_type: 'piece',
            attributes: {},
            brand_id: null,
            identity_fingerprints: []
          },
          {
            new_ref: 'NEW-000002',
            name_en: 'Fresh Lamb Shoulder Per Kg',
            name_ar: 'كتف غنم طازج بالكيلو',
            brand_en: null,
            brand_ar: null,
            variant_en: null,
            variant_ar: null,
            package_form: 'loose',
            model: null,
            unbranded: true,
            identity_type: 'generic_product',
            quality: 'provisional',
            category: getExpectedPrecedenceTaxonomyId({ nameEn: 'Fresh Lamb Shoulder Per Kg' }) || 'CAT-0002-002',
            size_value: 1000,
            size_unit: 'g',
            pack_count: null,
            packaging: 'not_applicable',
            sale_unit_type: 'weight',
            attributes: {},
            brand_id: null,
            identity_fingerprints: []
          }
        ],
        offer_matches: [
          {
            id: idForKey1(oExisting.batchOfferKey),
            status: 'mapped',
            scope: 'single',
            coverage: 'complete',
            basis: 'text',
            note: null,
            category: 'CAT-0003-001',
            matches: [
              {
                product_id: existingMilkId,
                category: 'CAT-0003-001',
                quality: 'supported',
                sub: null,
                note: null,
                source_correction: null,
                exact_identity_candidate: true
              }
            ]
          },
          {
            id: idForKey1(oSupportedNew.batchOfferKey),
            status: 'mapped',
            scope: 'single',
            coverage: 'complete',
            basis: 'text',
            note: null,
            category: 'CAT-0012-003',
            matches: [
              {
                new_ref: 'NEW-000001',
                category: 'CAT-0012-003',
                quality: 'supported',
                sub: null,
                note: null,
                source_correction: null,
                exact_identity_candidate: true
              }
            ]
          },
          {
            id: idForKey1(oProvisionalNew.batchOfferKey),
            status: 'mapped',
            scope: 'single',
            coverage: 'complete',
            basis: 'image',
            note: 'loose weight cut priced per kg',
            category: 'CAT-0002-002',
            matches: [
              {
                new_ref: 'NEW-000002',
                category: 'CAT-0002-002',
                quality: 'likely',
                sub: null,
                note: 'loose cut sold by weight',
                source_correction: null,
                exact_identity_candidate: false
              }
            ]
          },
          {
            id: idForKey1(oNonItem.batchOfferKey),
            status: 'non_item',
            scope: 'unknown',
            coverage: 'partial',
            basis: 'image',
            note: 'promotional voucher banner',
            category: null,
            matches: []
          }
        ],
        existing_product_categories: [
          {
            product_id: existingMilkId,
            category: 'CAT-0003-001',
            previous_category: 'CAT-0003-001',
            action: 'confirm'
          }
        ],
        images_inspected: [idForKey1(oProvisionalNew.batchOfferKey), idForKey1(oNonItem.batchOfferKey)]
      }

      expect(b1OffersJson).toHaveLength(4)
      const imp1 = await reconciler.importResolutionJson({
        batchDir: batchDir1,
        fileName: 'run1_res.json',
        rawJsonText: serializePythonCompatibleJson(out1).toString('utf8'),
        offers: run1Offers,
        catalogSnapshot: snap1,
        pgClient: client,
        allowIsolatedTestDb: true
      })
      expect(imp1.outcome, imp1.errors.join(' | ')).toBe('accepted')
      const rec1 = await reconciler.reconcileSessionBatches({
        batchDir: batchDir1,
        offers: run1Offers,
        pgClient: client,
        allowIsolatedTestDb: true
      })

      // Check policy gating: oNonItem is quarantined/blocked from publication; oProvisionalNew is catalog_linked with comparisonDisabled = true!
      const nonItemPolicy = assessOfferPublicationOutcome({
        offer: oNonItem,
        proposal: rec1.matchingManifest.proposals[oNonItem.batchOfferKey],
        temporaryProducts: rec1.matchingManifest.temporaryProducts
      })
      expect(nonItemPolicy.outcome).toBe('quarantined')

      const provPolicy = assessOfferPublicationOutcome({
        offer: oProvisionalNew,
        proposal: rec1.matchingManifest.proposals[oProvisionalNew.batchOfferKey],
        temporaryProducts: rec1.matchingManifest.temporaryProducts
      })
      expect(provPolicy.outcome).toBe('catalog_linked')
      expect(provPolicy.comparisonDisabled).toBe(true)

      const pub1 = await pubService.publishApprovedCatalogBatch({
        manifest: rec1.matchingManifest,
        offers: run1Offers,
        context: 'DEVELOPMENT_TEST',
        operatorId: 'wpr-test-op',
        referenceDateIso: '2026-12-05',
        pgClient: client,
        storageAdapter: storage,
        enableImageUpload: false,
        allowIsolatedTestDb: true,
        leafletMetadataById: {
          'lf-r1': {
            leafletId: 'lf-r1',
            sourceDocumentId: 'doc_lf_r1',
            pdfSha256: crypto.createHash('sha256').update('lf-r1').digest('hex'),
            fileName: 'lf-r1.pdf',
            leafletTitle: 'Othaim Weekly Offers',
            supermarketId: smId,
            offerStartDate: '2026-12-01',
            offerEndDate: '2026-12-20',
            locationScope: 'national',
            operatorConfirmed: true,
            metadataStatus: 'verified'
          }
        }
      })
      expect(pub1.success).toBe(true)
      expect(pub1.publishedOffersCount).toBe(3) // existing + supported new + provisional new (non_item excluded)
      expect(pub1.createdProductsCount).toBe(2)

      // Verify Migration 022 columns persisted & candidate status kept for new WPR products
      const prodRows1 = await db.query<any>(
        `SELECT id, name_en, verification_status, identity_type, identity_quality, resolution_source FROM public.products WHERE id != $1`,
        [existingMilkId]
      )
      expect(prodRows1.rows).toHaveLength(2)
      expect(prodRows1.rows.every((r: any) => r.verification_status === 'candidate')).toBe(true)
      expect(prodRows1.rows.every((r: any) => r.resolution_source === 'wifran_product_resolver_v2')).toBe(true)

      // Verify v_consumer_offers remains queryable and exposes published rows
      const viewRows = await db.query<any>(`SELECT COUNT(*)::text AS c FROM public.v_consumer_offers`)
      expect(Number(viewRows.rows[0].c)).toBeGreaterThanOrEqual(1)

      // === RUN 2: Catalog Growth & Reuse Check ===
      // Export Run 2 AFTER Run 1 published Nescafe -> verify live DB deduplication/reuse works cleanly
      const batchDir2 = makeTmpDir('wpr-run2-')
      const run2BatchId = 'batch-run2-02'
      const oRun2Nescafe = makeSyntheticOffer({
        batchId: run2BatchId,
        leafletId: 'lf-r2',
        retailer: 'Carrefour',
        pageNumber: 1,
        indexInPage: 1,
        cropPath: sharedOfferCropPath,
        titleEn: 'Nescafe Classic Coffee Jar 190g',
        titleAr: 'قهوة نسكافيه كلاسيك 190 جم',
        eachSizeValue: 190,
        eachSizeUnit: 'g',
        promoPrice: 23.5,
        originalPrice: 34.95
      })
      // Reuse or insert Carrefour supermarket first for Run 2 publication
      const crfExisting = await db.query<{ id: string }>(
        `SELECT id::text AS id FROM public.supermarkets WHERE slug = 'carrefour' LIMIT 1`
      )
      const crfSmId =
        crfExisting.rows[0]?.id ||
        (
          await db.query<{ id: string }>(
            `INSERT INTO public.supermarkets (id, name_ar, name_en, slug, is_active) VALUES ($1, $2, $3, $4, true) RETURNING id::text AS id`,
            [crypto.randomUUID(), 'كارفور', 'Carrefour', 'carrefour']
          )
        ).rows[0].id
      oRun2Nescafe.supermarketId = crfSmId

      // Snapshot loaded dynamically from PGlite DB includes Nescafe + Lamb from Run 1!
      const liveSnap2 = await loadActiveCatalogSnapshotFromDb(client)
      expect(liveSnap2.products.length).toBeGreaterThanOrEqual(3)
      const s2 = await exporter.exportResolutionBatches({
        batchId: run2BatchId,
        batchDir: batchDir2,
        offers: [oRun2Nescafe],
        databaseContext: 'DEVELOPMENT_TEST',
        catalogSnapshot: liveSnap2,
        pgClient: client,
        allowIsolatedTestDb: true
      })
      expect(s2.batches).toHaveLength(1)

      // Even if Run 2 resolver proposed Nescafe again as a new product, reconciliation deduplicates against Run 1 live DB!
      const out2: WprOutputV2Payload = {
        schema_version: WPR_OUTPUT_SCHEMA_VERSION,
        batch_id: s2.batches[0].resBatchId,
        taxonomy_version: WPR_TAXONOMY_VERSION,
        input_archive_sha256: s2.batches[0].inputArchiveSha256,
        taxonomy_sha256: s2.batches[0].taxonomySha256,
        normalized_offers_sha256: s2.batches[0].normalizedOffersSha256,
        catalog_sha256: s2.batches[0].catalogSha256,
        catalog_snapshot_sha256: s2.batches[0].catalogSnapshotSha256,
        job_status: 'complete',
        new_products: [
          {
            new_ref: 'NEW-000001',
            name_en: 'Nescafe Classic Coffee Jar 190g',
            name_ar: 'قهوة نسكافيه كلاسيك 190 جم',
            brand_en: 'Nescafe',
            brand_ar: 'نسكافيه',
            variant_en: 'Classic',
            variant_ar: 'كلاسيك',
            package_form: 'jar',
            model: null,
            unbranded: false,
            identity_type: 'packaged_product',
            quality: 'supported',
            category: 'CAT-0012-003',
            size_value: 190,
            size_unit: 'g',
            pack_count: 1,
            packaging: 'individual',
            sale_unit_type: 'piece',
            attributes: {},
            brand_id: null,
            identity_fingerprints: []
          }
        ],
        offer_matches: [
          {
            id: s2.batches[0].uniqueIdByOfferKey[oRun2Nescafe.batchOfferKey],
            status: 'mapped',
            scope: 'single',
            coverage: 'complete',
            basis: 'text',
            note: null,
            category: 'CAT-0012-003',
            matches: [
              {
                new_ref: 'NEW-000001',
                category: 'CAT-0012-003',
                quality: 'supported',
                sub: null,
                note: null,
                source_correction: null,
                exact_identity_candidate: true
              }
            ]
          }
        ],
        existing_product_categories: [],
        images_inspected: []
      }
      const imp2 = await reconciler.importResolutionJson({
        batchDir: batchDir2,
        fileName: 'run2_res.json',
        rawJsonText: serializePythonCompatibleJson(out2).toString('utf8'),
        offers: [oRun2Nescafe],
        catalogSnapshot: liveSnap2,
        pgClient: client,
        allowIsolatedTestDb: true
      })
      expect(imp2.outcome, imp2.errors.join(' | ')).toBe('accepted')
      const rec2 = await reconciler.reconcileSessionBatches({
        batchDir: batchDir2,
        offers: [oRun2Nescafe],
        pgClient: client,
        allowIsolatedTestDb: true
      })
      expect(rec2.reconciliation.newProductsDeduplicatedAgainstDbCount).toBe(1)
      expect(rec2.reconciliation.existingMatchesCount).toBe(1)

      // Undo Run 1 publish & verify journal rollback removes Run 1 offers + orphaned temporary products cleanly
      // while preserving pre-existing `existingMilkId` & `Almarai` brand!
      const undoRes = await undoLastPublish({
        client,
        publishOperationId: pub1.publishOperationId!,
        operatorId: 'wpr-test-op',
        reason: 'WPR-006A undo verification',
        storageAdapter: storage
      })
      expect(undoRes.success).toBe(true)
      expect(undoRes.revertedMutationsCount).toBeGreaterThanOrEqual(3)

      const remainingOrigMilk = await db.query<any>(`SELECT id FROM public.products WHERE id = $1`, [existingMilkId])
      expect(remainingOrigMilk.rows).toHaveLength(1)
      const remainingAlmarai = await db.query<any>(`SELECT id FROM public.brands WHERE id = $1`, [almaraiBrandId])
      expect(remainingAlmarai.rows).toHaveLength(1)

      // Verify Migration 023 & 022 rollback SQL execute cleanly in reverse order without errors
      const rollback023Sql = adaptSql(
        fs.readFileSync(path.join(DOCS_DIR, '023_wifran_offer_product_associations_rollback.sql'), 'utf8')
      )
      await db.exec(rollback023Sql)
      const assocAfterRollback = await db.query<any>(
        `SELECT to_regclass('public.offer_product_associations') AS tbl`
      )
      expect(assocAfterRollback.rows[0].tbl).toBeNull()

      const rollbackSql = adaptSql(fs.readFileSync(path.join(DOCS_DIR, '022_wifran_product_resolution_v2_rollback.sql'), 'utf8'))
      await db.exec(rollbackSql)
      const tblAfterRollback = await db.query<any>(
        `SELECT to_regclass('public.wpr_resolution_batches') AS tbl`
      )
      expect(tblAfterRollback.rows[0].tbl).toBeNull()
    } finally {
      await db.close()
    }
  }, 60000)

  it('WPR-006A-R1 Corrections: live catalog enforcement, <=800 cap, persisted snapshot validation, multi-product assortments/bundles & sub-item prices, strict model/origin/provisional non-merge, auto non_item exclusion & category conflict resolution', async () => {
    const exporter = new WprBatchExportService()
    const reconciler = new WprReconciliationService()

    // 1. Refuse empty catalog substitution without explicit isolated offline flag, and enforce <=800 cap
    const noDbBatchDir = makeTmpDir('wpr-r1-nodb-')
    const sampleOff = makeSyntheticOffer({
      batchId: 'b-r1-guard',
      leafletId: 'lf-g1',
      pageNumber: 1,
      indexInPage: 1,
      cropPath: sharedOfferCropPath
    })
    await expect(
      exporter.exportResolutionBatches({
        batchId: 'b-r1-guard',
        batchDir: noDbBatchDir,
        offers: [sampleOff],
        databaseContext: 'DEVELOPMENT_TEST',
        catalogSnapshot: { brands: [], products: [] },
        pgClient: null
      })
    ).rejects.toThrow(/WPR_LIVE_CATALOG_REQUIRED/)

    await expect(
      exporter.exportResolutionBatches({
        batchId: 'b-r1-guard',
        batchDir: noDbBatchDir,
        offers: [sampleOff],
        databaseContext: 'PRODUCTION_UI',
        catalogSnapshot: { brands: [], products: [] },
        allowOfflineEmptyCatalog: true,
        pgClient: null
      })
    ).rejects.toThrow(/OFFLINE_EMPTY_CATALOG_FORBIDDEN_IN_PRODUCTION|WPR_OFFLINE_TEST_PUBLISH_BLOCKED|WPR_LIVE_CATALOG_REQUIRED/)

    // Explicit offline test export works in DEVELOPMENT_TEST only & carries isolation marker
    const offlineBatchDir = makeTmpDir('wpr-r1-offline-')
    const offlineSession = await exporter.exportResolutionBatches({
      batchId: 'b-r1-offline',
      batchDir: offlineBatchDir,
      offers: [sampleOff],
      databaseContext: 'DEVELOPMENT_TEST',
      catalogSnapshot: { brands: [], products: [] },
      allowOfflineEmptyCatalog: true,
      pgClient: null
    })
    expect(offlineSession.isolatedOfflineTestOnly).toBe(true)
    expect(offlineSession.catalogSourceMode).toBe('explicit_offline_test')

    // Hard 800 cap enforcement in service layer
    await expect(
      exporter.exportResolutionBatches({
        batchId: 'b-r1-cap',
        batchDir: makeTmpDir('wpr-r1-cap-'),
        offers: [sampleOff],
        databaseContext: 'DEVELOPMENT_TEST',
        catalogSnapshot: { brands: [], products: [] },
        allowOfflineEmptyCatalog: true,
        maxOffersPerBatch: 801
      })
    ).rejects.toThrow(/WPR_MAX_OFFERS_PER_BATCH_EXCEEDED/)

    const { db, client } = await createPGliteDevSchema()
    try {
      const smId = crypto.randomUUID()
      const brandAlmaraiId = crypto.randomUUID()
      const brandLgId = crypto.randomUUID()
      const dairyCatUuid = taxonomyIdToDeterministicUuid('CAT-0003-001')
      const elecCatUuid = taxonomyIdToDeterministicUuid('CAT-0018-001')

      await db.query(
        `INSERT INTO public.supermarkets (id, name_ar, name_en, slug, is_active) VALUES ($1, $2, $3, $4, true)`,
        [smId, 'أسواق العثيم', 'Othaim Markets', 'othaim-r1']
      )
      await db.query(
        `INSERT INTO public.brands (id, name_ar, name_en, slug) VALUES ($1, $2, $3, $4), ($5, $6, $7, $8)`,
        [brandAlmaraiId, 'المراعي', 'Almarai', 'almarai-r1', brandLgId, 'إل جي', 'LG', 'lg-r1']
      )

      const pRes1 = await db.query<{ id: number }>(
        `INSERT INTO public.products (category_id, brand_id, name_ar, name_en, slug, brand_name, each_size_value, each_size_unit, inner_pack_count, sale_unit_type, verification_status, is_active, identity_type, identity_quality, model_number, package_form, packaging_type, category_attributes)
         VALUES ($1, $2, 'حليب المراعي 1 لتر', 'Almarai Milk 1L', 'almarai-milk-1l-r1', 'Almarai', 1000, 'ml', 1, 'piece', 'verified', true, 'packaged_product', 'supported', NULL, 'carton', 'individual', '{"origin":"saudi"}'::jsonb)
         RETURNING id`,
        [dairyCatUuid, brandAlmaraiId]
      )
      const prodExist1 = String(pRes1.rows[0].id)

      const pRes2 = await db.query<{ id: number }>(
        `INSERT INTO public.products (category_id, brand_id, name_ar, name_en, slug, brand_name, each_size_value, each_size_unit, inner_pack_count, sale_unit_type, verification_status, is_active, identity_type, identity_quality, model_number, package_form, packaging_type, category_attributes)
         VALUES ($1, $2, 'لبن المراعي 1 لتر', 'Almarai Laban 1L', 'almarai-laban-1l-r1', 'Almarai', 1000, 'ml', 1, 'piece', 'verified', true, 'packaged_product', 'supported', NULL, 'bottle', 'individual', '{"origin":"saudi"}'::jsonb)
         RETURNING id`,
        [taxonomyIdToDeterministicUuid('CAT-0003-004'), brandAlmaraiId]
      )
      const prodExist2 = String(pRes2.rows[0].id)

      const pResLg = await db.query<{ id: number }>(
        `INSERT INTO public.products (category_id, brand_id, name_ar, name_en, slug, brand_name, each_size_value, each_size_unit, inner_pack_count, sale_unit_type, verification_status, is_active, identity_type, identity_quality, model_number, package_form, packaging_type, category_attributes)
         VALUES ($1, $2, 'تلفزيون إل جي 55 بوصة', 'LG Smart TV 55 Inch', 'lg-tv-55-r1', 'LG', 1, 'piece', 1, 'piece', 'verified', true, 'non_grocery_product', 'supported', 'OLED55C3', 'box', 'individual', '{"voltage":"220v"}'::jsonb)
         RETURNING id`,
        [elecCatUuid, brandLgId]
      )
      const prodLgOldModel = String(pResLg.rows[0].id)

      const liveSnapBefore = await loadActiveCatalogSnapshotFromDb(client)
      expect(liveSnapBefore.products.length).toBeGreaterThanOrEqual(3)

      const batchId = 'batch-r1-main'
      const batchDir = makeTmpDir('wpr-r1-main-')

      // Missing bilingual title offer -> excluded & recoverable snapshot preserved!
      const oMissingTitle = makeSyntheticOffer({
        batchId,
        leafletId: 'lf-r1',
        pageNumber: 1,
        indexInPage: 1,
        cropPath: sharedOfferCropPath,
        titleEn: '',
        titleAr: ''
      })
      oMissingTitle.titleEn = ''
      oMissingTitle.titleAr = ''

      // Offer 2: Assortment linking 2 existing products (1 & 2) with sub-item refs & distinct price on item_1 only
      const oAssortment = makeSyntheticOffer({
        batchId,
        leafletId: 'lf-r1',
        pageNumber: 1,
        indexInPage: 2,
        cropPath: sharedOfferCropPath,
        titleEn: 'Almarai Fresh Milk or Laban 1L',
        titleAr: 'حليب أو لبن المراعي 1 لتر',
        promoPrice: 6.5,
        originalPrice: 8.5
      })
      ;(oAssortment as any).sub_items = [
        {
          sub_item_ref: 'milk_variant',
          product_name_en: 'Almarai Milk 1L',
          product_name_ar: 'حليب المراعي 1 لتر',
          each_size_value: 1000,
          each_size_unit: 'ml',
          sub_item_price: 6.5
        },
        {
          sub_item_ref: 'laban_variant',
          product_name_en: 'Almarai Laban 1L',
          product_name_ar: 'لبن المراعي 1 لتر',
          each_size_value: 1000,
          each_size_unit: 'ml'
        }
      ]
      ;(oAssortment as any).assortment_status = 'multiple_variants'
      ;(oAssortment as any).is_enumerated_list_complete = true
      ;(oAssortment as any).visible_variant_count = 2

      // Offer 3: Mixed bundle (1 existing + 2 new NEW- products) + secondary member sub-item price (sub_item_price = 19.5 vs parent 35.0)
      const oMixedBundle = makeSyntheticOffer({
        batchId,
        leafletId: 'lf-r1',
        pageNumber: 1,
        indexInPage: 3,
        cropPath: sharedOfferCropPath,
        titleEn: 'Breakfast Coffee Bundle Milk + Nescafe Jar + Biscuits',
        titleAr: 'باقة الفطور حليب ونسكافيه وبسكويت',
        promoPrice: 35.0,
        originalPrice: 48.0
      })
      ;(oMixedBundle as any).sub_items = [
        {
          sub_item_ref: 'bundle_milk',
          product_name_en: 'Almarai Milk 1L',
          product_name_ar: 'حليب المراعي 1 لتر',
          each_size_value: 1000,
          each_size_unit: 'ml'
        },
        {
          sub_item_ref: 'bundle_coffee',
          product_name_en: 'Nescafe Red Mug Coffee 190g',
          product_name_ar: 'قهوة نسكافيه ريد مج 190 جم',
          each_size_value: 190,
          each_size_unit: 'g',
          sub_item_price: 19.5
        },
        {
          sub_item_ref: 'bundle_biscuits',
          product_name_en: 'Digestive Wheat Biscuits 400g',
          product_name_ar: 'بسكويت دايجستف قمح 400 جم',
          each_size_value: 400,
          each_size_unit: 'g'
        }
      ]
      ;(oMixedBundle as any).is_enumerated_list_complete = true
      ;(oMixedBundle as any).visible_variant_count = 3

      // Offer 4: Strict non-merge model variant (LG TV 55 OLED55G4 != OLED55C3 in DB!)
      const oDistinctModel = makeSyntheticOffer({
        batchId,
        leafletId: 'lf-r1',
        pageNumber: 1,
        indexInPage: 4,
        cropPath: sharedOfferCropPath,
        titleEn: 'LG Smart TV 55 Inch OLED55G4',
        titleAr: 'تلفزيون إل جي 55 بوصة',
        eachSizeValue: 1,
        eachSizeUnit: 'piece',
        promoPrice: 4999,
        originalPrice: 6499
      })
      oDistinctModel.brand = 'LG'
      oDistinctModel.brandEn = 'LG'
      oDistinctModel.brandAr = 'إل جي'
      ;(oDistinctModel as any).itemDomain = 'electronics'

      // Offer 5: Provisional identity (same title/size as existing, provisional quality must NEVER merge!)
      const oProvisional = makeSyntheticOffer({
        batchId,
        leafletId: 'lf-r1',
        pageNumber: 1,
        indexInPage: 5,
        cropPath: sharedOfferCropPath,
        titleEn: 'Fresh Imported Cheese Assorted',
        titleAr: 'جبن طازج مستورد',
        eachSizeValue: 500,
        eachSizeUnit: 'g',
        promoPrice: 18.0,
        originalPrice: 24.0
      })
      oProvisional.brand = null
      oProvisional.brandEn = null
      oProvisional.brandAr = null

      // Offer 6: Auto-excluded non_item promotion (voucher banner)
      const oNonItemR1 = makeSyntheticOffer({
        batchId,
        leafletId: 'lf-r1',
        pageNumber: 1,
        indexInPage: 6,
        cropPath: sharedOfferCropPath,
        titleEn: 'Win 500 SAR Shopping Voucher',
        titleAr: 'اربح قسيمة تسوق 500 ريال',
        promoPrice: 500,
        originalPrice: 1000
      })

      // Offer 7 (lands in Batch 2 with maxOffersPerBatch=4): references prodExist1 with conflicting CAT-0003-004 to test deterministic conflict resolution
      const oCrossBatchConflict = makeSyntheticOffer({
        batchId,
        leafletId: 'lf-r1',
        pageNumber: 1,
        indexInPage: 7,
        cropPath: sharedOfferCropPath,
        titleEn: 'Almarai Milk 1L Promo Pack',
        titleAr: 'عرض حليب المراعي 1 لتر',
        promoPrice: 5.5,
        originalPrice: 7.5
      })

      const offersR1 = [oMissingTitle, oAssortment, oMixedBundle, oDistinctModel, oProvisional, oNonItemR1, oCrossBatchConflict]
      for (const o of offersR1) o.supermarketId = smId

      const sessionR1 = await exporter.exportResolutionBatches({
        batchId,
        batchDir,
        offers: offersR1,
        databaseContext: 'DEVELOPMENT_TEST',
        catalogSnapshot: liveSnapBefore,
        maxOffersPerBatch: 4,
        pgClient: client,
        allowIsolatedTestDb: true
      })
      expect(sessionR1.batches).toHaveLength(2)
      expect(sessionR1.catalogSourceMode).toBe('live_db')
      expect(sessionR1.catalogProductCount).toBe(liveSnapBefore.products.length)
      expect(sessionR1.excludedOffers).toHaveLength(1)
      expect(sessionR1.excludedOffers[0].recoverableForReexport).toBe(true)
      expect(sessionR1.excludedOffers[0].sourceOfferId).toBe(oMissingTitle.sourceOfferId)
      expect(sessionR1.excludedOffers[0].rawSnapshot?.supermarketId).toBe(smId)

      // Add a new product AFTER export to live DB -> import validating against persisted existing_products.json MUST REJECT it!
      const postRes = await db.query<{ id: number }>(
        `INSERT INTO public.products (category_id, brand_id, name_ar, name_en, slug, brand_name, each_size_value, each_size_unit, inner_pack_count, sale_unit_type, verification_status, is_active)
         VALUES ($1, $2, 'منتج بعد التصدير', 'Post Export Product', 'post-export-prod', 'Almarai', 250, 'ml', 1, 'piece', 'verified', true)
         RETURNING id`,
        [dairyCatUuid, brandAlmaraiId]
      )
      const postExportProdId = Number(postRes.rows[0].id)

      const rb = sessionR1.batches[0]
      const rb2 = sessionR1.batches[1]
      const uid = (k: string) => rb.uniqueIdByOfferKey[k] ?? rb2.uniqueIdByOfferKey[k]

      const badPostExportOut: WprOutputV2Payload = {
        schema_version: WPR_OUTPUT_SCHEMA_VERSION,
        batch_id: rb.resBatchId,
        taxonomy_version: WPR_TAXONOMY_VERSION,
        input_archive_sha256: rb.inputArchiveSha256,
        taxonomy_sha256: rb.taxonomySha256,
        normalized_offers_sha256: rb.normalizedOffersSha256,
        catalog_sha256: rb.catalogSha256,
        catalog_snapshot_sha256: rb.catalogSnapshotSha256,
        job_status: 'complete',
        new_products: [],
        offer_matches: [
          {
            id: uid(oAssortment.batchOfferKey),
            status: 'mapped',
            scope: 'single',
            coverage: 'complete',
            basis: 'text',
            note: null,
            category: 'CAT-0003-001',
            matches: [
              {
                product_id: postExportProdId,
                category: 'CAT-0003-001',
                quality: 'supported',
                sub: null,
                note: null,
                source_correction: null,
                exact_identity_candidate: true
              }
            ]
          }
        ],
        existing_product_categories: [],
        images_inspected: []
      }
      const rejectedPostSnap = await reconciler.importResolutionJson({
        batchDir,
        fileName: 'post_export_ref.json',
        rawJsonText: JSON.stringify(badPostExportOut),
        offers: offersR1,
        catalogSnapshot: await loadActiveCatalogSnapshotFromDb(client),
        pgClient: client
      })
      expect(rejectedPostSnap.outcome).toBe('rejected')
      expect(rejectedPostSnap.errors.join(' ')).toContain('INVALID_EXISTING_PRODUCT_ID')

      // Valid comprehensive R1 output payload
      const validOutR1: WprOutputV2Payload = {
        schema_version: WPR_OUTPUT_SCHEMA_VERSION,
        batch_id: rb.resBatchId,
        taxonomy_version: WPR_TAXONOMY_VERSION,
        input_archive_sha256: rb.inputArchiveSha256,
        taxonomy_sha256: rb.taxonomySha256,
        normalized_offers_sha256: rb.normalizedOffersSha256,
        catalog_sha256: rb.catalogSha256,
        catalog_snapshot_sha256: rb.catalogSnapshotSha256,
        job_status: 'complete',
        new_products: [
          {
            new_ref: 'NEW-000001',
            name_en: 'Nescafe Red Mug Coffee 190g',
            name_ar: 'قهوة نسكافيه ريد مج 190 جم',
            brand_en: 'Nescafe',
            brand_ar: 'نسكافيه',
            variant_en: 'Classic',
            variant_ar: 'كلاسيك',
            package_form: 'jar',
            model: null,
            unbranded: false,
            identity_type: 'packaged_product',
            quality: 'supported',
            category: 'CAT-0012-003',
            size_value: 190,
            size_unit: 'g',
            pack_count: 1,
            packaging: 'individual',
            sale_unit_type: 'piece',
            attributes: { origin: 'switzerland' },
            brand_id: null,
            identity_fingerprints: []
          },
          {
            new_ref: 'NEW-000002',
            name_en: 'Digestive Wheat Biscuits 400g',
            name_ar: 'بسكويت دايجستف قمح 400 جم',
            brand_en: 'McVities',
            brand_ar: 'ماكفيتيز',
            variant_en: 'Original',
            variant_ar: 'أصلي',
            package_form: 'roll',
            model: null,
            unbranded: false,
            identity_type: 'packaged_product',
            quality: 'supported',
            category: 'CAT-0009-002',
            size_value: 400,
            size_unit: 'g',
            pack_count: 1,
            packaging: 'individual',
            sale_unit_type: 'piece',
            attributes: {},
            brand_id: null,
            identity_fingerprints: []
          },
          {
            new_ref: 'NEW-000003',
            name_en: 'LG Smart TV 55 Inch',
            name_ar: 'تلفزيون إل جي 55 بوصة',
            brand_en: 'LG',
            brand_ar: 'إل جي',
            variant_en: null,
            variant_ar: null,
            package_form: 'box',
            model: 'OLED55G4',
            unbranded: false,
            identity_type: 'non_grocery_product',
            quality: 'supported',
            category: 'CAT-0018-001',
            size_value: 1,
            size_unit: 'piece',
            pack_count: 1,
            packaging: 'individual',
            sale_unit_type: 'piece',
            attributes: { voltage: '220v' },
            brand_id: null,
            identity_fingerprints: []
          },
          {
            new_ref: 'NEW-000004',
            name_en: 'Fresh Imported Cheese Assorted',
            name_ar: 'جبن طازج مستورد',
            brand_en: null,
            brand_ar: null,
            variant_en: null,
            variant_ar: null,
            package_form: null,
            model: null,
            unbranded: true,
            identity_type: 'generic_product',
            quality: 'provisional',
            category: 'CAT-0003-006',
            size_value: 500,
            size_unit: 'g',
            pack_count: 1,
            packaging: 'individual',
            sale_unit_type: 'piece',
            attributes: { origin: 'france' },
            brand_id: null,
            identity_fingerprints: []
          }
        ],
        offer_matches: [
          {
            id: uid(oAssortment.batchOfferKey),
            status: 'mapped',
            scope: 'assortment',
            coverage: 'complete',
            basis: 'text',
            note: 'Assortment milk or laban',
            category: 'CAT-0003',
            is_enumerated_list_complete: true,
            visible_variant_count: 2,
            matches: [
              {
                product_id: Number(prodExist1),
                category: 'CAT-0003-001',
                quality: 'supported',
                sub: 'milk_variant',
                note: null,
                source_correction: null,
                exact_identity_candidate: false
              },
              {
                product_id: Number(prodExist2),
                category: 'CAT-0003-004',
                quality: 'supported',
                sub: 'laban_variant',
                note: null,
                source_correction: null,
                exact_identity_candidate: false
              }
            ]
          } as any,
          {
            id: uid(oMixedBundle.batchOfferKey),
            status: 'mapped',
            scope: 'bundle',
            coverage: 'complete',
            basis: 'image',
            note: 'Mixed bundle existing milk + 2 new products',
            category: null,
            is_enumerated_list_complete: true,
            visible_variant_count: 3,
            matches: [
              {
                product_id: Number(prodExist1),
                category: 'CAT-0003-001',
                quality: 'supported',
                sub: 'bundle_milk',
                note: null,
                source_correction: null,
                exact_identity_candidate: false
              },
              {
                new_ref: 'NEW-000001',
                category: 'CAT-0012-003',
                quality: 'supported',
                sub: 'bundle_coffee',
                note: null,
                source_correction: null,
                exact_identity_candidate: false
              },
              {
                new_ref: 'NEW-000002',
                category: 'CAT-0009-002',
                quality: 'likely',
                sub: 'bundle_biscuits',
                note: 'Pack size secondary bundle item.',
                source_correction: null,
                exact_identity_candidate: false
              }
            ]
          } as any,
          {
            id: uid(oDistinctModel.batchOfferKey),
            status: 'mapped',
            scope: 'single',
            coverage: 'complete',
            basis: 'text',
            note: null,
            category: 'CAT-0018-001',
            matches: [
              {
                new_ref: 'NEW-000003',
                category: 'CAT-0018-001',
                quality: 'supported',
                sub: null,
                note: null,
                source_correction: null,
                exact_identity_candidate: true
              }
            ]
          },
          {
            id: uid(oProvisional.batchOfferKey),
            status: 'mapped',
            scope: 'single',
            coverage: 'complete',
            basis: 'text',
            note: null,
            category: 'CAT-0003-006',
            matches: [
              {
                new_ref: 'NEW-000004',
                category: 'CAT-0003-006',
                quality: 'likely',
                sub: null,
                note: 'Provisional imported cheese identity; packaging details partial.',
                source_correction: null,
                exact_identity_candidate: false
              }
            ]
          }
        ],
        existing_product_categories: [
          {
            product_id: Number(prodExist1),
            category: 'CAT-0003-001',
            previous_category: 'CAT-0003-001',
            action: 'confirm'
          }
        ],
        images_inspected: [uid(oMixedBundle.batchOfferKey)]
      }

      const validOutR1Batch2: WprOutputV2Payload = {
        schema_version: WPR_OUTPUT_SCHEMA_VERSION,
        batch_id: rb2.resBatchId,
        taxonomy_version: WPR_TAXONOMY_VERSION,
        input_archive_sha256: rb2.inputArchiveSha256,
        taxonomy_sha256: rb2.taxonomySha256,
        normalized_offers_sha256: rb2.normalizedOffersSha256,
        catalog_sha256: rb2.catalogSha256,
        catalog_snapshot_sha256: rb2.catalogSnapshotSha256,
        job_status: 'complete',
        new_products: [],
        offer_matches: [
          {
            id: uid(oNonItemR1.batchOfferKey),
            status: 'non_item',
            scope: 'unknown',
            coverage: 'partial',
            basis: 'text',
            note: 'Voucher banner',
            category: null,
            matches: []
          },
          {
            id: uid(oCrossBatchConflict.batchOfferKey),
            status: 'mapped',
            scope: 'single',
            coverage: 'complete',
            basis: 'text',
            note: 'Cross-batch category vote conflict test',
            category: 'CAT-0003-004',
            matches: [
              {
                product_id: Number(prodExist1),
                category: 'CAT-0003-004',
                quality: 'likely',
                sub: null,
                note: 'Secondary laban category vote conflict check.',
                source_correction: null,
                exact_identity_candidate: false
              }
            ]
          }
        ],
        existing_product_categories: [
          {
            product_id: Number(prodExist1),
            category: 'CAT-0003-004',
            previous_category: 'CAT-0003-001',
            action: 'change_proposed'
          }
        ],
        images_inspected: []
      }

      const impOk = await reconciler.importResolutionJson({
        batchDir,
        fileName: 'valid_r1_b1.json',
        rawJsonText: serializePythonCompatibleJson(validOutR1).toString('utf8'),
        offers: offersR1,
        catalogSnapshot: await loadActiveCatalogSnapshotFromDb(client),
        pgClient: client,
        allowIsolatedTestDb: true
      })
      expect(impOk.outcome, impOk.errors.join(' | ')).toBe('accepted')

      const impOk2 = await reconciler.importResolutionJson({
        batchDir,
        fileName: 'valid_r1_b2.json',
        rawJsonText: serializePythonCompatibleJson(validOutR1Batch2).toString('utf8'),
        offers: offersR1,
        catalogSnapshot: await loadActiveCatalogSnapshotFromDb(client),
        pgClient: client,
        allowIsolatedTestDb: true
      })
      expect(impOk2.outcome, impOk2.errors.join(' | ')).toBe('accepted')

      const recR1 = await reconciler.reconcileSessionBatches({
        batchDir,
        offers: offersR1,
        pgClient: client,
        allowIsolatedTestDb: true
      })
      expect(recR1.session.completenessGate.idSetCoverageVerified).toBe(true)
      expect(recR1.session.completenessGate.canContinueToPublication).toBe(true)
      // Conflicting existing_product_categories resolved deterministically (1 conflict resolved, kept existing CAT-0003-001)
      expect(recR1.reconciliation.categoryConflictsResolvedCount).toBeGreaterThanOrEqual(1)
      // Non-item auto-excluded with zero manual review
      expect(recR1.reconciliation.autoExcludedNonItemCount).toBe(1)
      expect(recR1.reconciliation.nonItemExclusions).toHaveLength(1)
      expect(recR1.reconciliation.decisionsByOfferKey[oNonItemR1.batchOfferKey].requiresExceptionalReview).toBe(false)
      expect(recR1.reconciliation.decisionsByOfferKey[oNonItemR1.batchOfferKey].autoExcludedNonItem).toBe(true)

      // Review triage classifies non_item as deferred and provisional/multi-product as ready without per-item manual review clicks!
      const nonItemTriage = classifyOfferReviewTriage({
        offer: oNonItemR1,
        proposal: recR1.matchingManifest.proposals[oNonItemR1.batchOfferKey],
        temporaryProducts: recR1.matchingManifest.temporaryProducts,
        targetDatabaseContext: 'DEVELOPMENT_TEST'
      })
      expect(nonItemTriage.category).toBe('deferred')

      const bundleTriage = classifyOfferReviewTriage({
        offer: oMixedBundle,
        proposal: recR1.matchingManifest.proposals[oMixedBundle.batchOfferKey],
        temporaryProducts: recR1.matchingManifest.temporaryProducts,
        targetDatabaseContext: 'DEVELOPMENT_TEST'
      })
      expect(bundleTriage.category).toBe('ready')

      const provTriage = classifyOfferReviewTriage({
        offer: oProvisional,
        proposal: recR1.matchingManifest.proposals[oProvisional.batchOfferKey],
        temporaryProducts: recR1.matchingManifest.temporaryProducts,
        targetDatabaseContext: 'DEVELOPMENT_TEST'
      })
      expect(provTriage.category).toBe('ready')

      // Publish via CatalogPublicationService
      const cacheDir = makeTmpDir('wpr-r1-cache-')
      const storage = createInMemoryStorageAdapter()
      const pubService = new CatalogPublicationService(new VerifiedMatchCacheService(cacheDir, 'development'))

      // Verify offline test manifest is blocked from PRODUCTION_UI / remote live publication!
      const offlineManifestBlocked = await pubService.assessPublicationPreflight({
        manifest: { ...recR1.matchingManifest, wprIsolatedOfflineTestOnly: true } as any,
        offers: offersR1,
        context: 'PRODUCTION_UI',
        referenceDateIso: '2026-12-07',
        pgClient: client,
        runDatabaseReconciliation: false
      })
      expect(offlineManifestBlocked.ready).toBe(false)
      expect(offlineManifestBlocked.blockingReasons.join(' ')).toContain('WPR_OFFLINE_TEST_PUBLISH_BLOCKED')

      const readyKeys = [oAssortment.batchOfferKey, oMixedBundle.batchOfferKey, oDistinctModel.batchOfferKey, oProvisional.batchOfferKey]
      const pubRes = await pubService.publishApprovedCatalogBatch({
        manifest: recR1.matchingManifest,
        offers: offersR1,
        context: 'DEVELOPMENT_TEST',
        operatorId: 'wpr-r1-tester',
        referenceDateIso: '2026-12-07',
        enforceMetadataVerification: true,
        selectedOfferKeys: readyKeys,
        pgClient: client,
        storageAdapter: storage,
        enableImageUpload: false,
        allowIsolatedTestDb: true,
        leafletMetadataById: {
          'lf-r1': {
            leafletId: 'lf-r1',
            sourceDocumentId: 'doc_lf_r1_test',
            pdfSha256: crypto.createHash('sha256').update('lf-r1-test').digest('hex'),
            fileName: 'lf-r1.pdf',
            leafletTitle: 'Othaim Weekly Offers R1',
            supermarketId: smId,
            offerStartDate: '2026-12-01',
            offerEndDate: '2026-12-20',
            locationScope: 'national',
            metadataStatus: 'auto_accepted'
          }
        }
      })
      expect(pubRes.success, (pubRes.errors || []).join(' | ')).toBe(true)
      expect(pubRes.publishedOffersCount).toBe(4)

      // LG OLED55G4 must NOT have merged with OLED55C3!
      const lgCountRes = await db.query<{ c: string; model_number: string }>(
        `SELECT COUNT(*)::text AS c FROM public.products WHERE brand_id = $1`,
        [brandLgId]
      )
      expect(Number(lgCountRes.rows[0].c)).toBe(2)
      expect(pubRes.productIdByKey?.[oDistinctModel.batchOfferKey]).not.toBe(prodLgOldModel)

      // Assortment & Mixed Bundle must leave offers.product_id = NULL and persist ALL member rows in offer_product_associations!
      const assortmentOfferId = pubRes.publishedOfferIdByKey![oAssortment.batchOfferKey]
      const bundleOfferId = pubRes.publishedOfferIdByKey![oMixedBundle.batchOfferKey]
      const offerProdCheck = await db.query<{ id: string; product_id: any; catalog_match_status: string }>(
        `SELECT id::text AS id, product_id, catalog_match_status FROM public.offers WHERE id = ANY($1::uuid[])`,
        [[assortmentOfferId, bundleOfferId]]
      )
      for (const row of offerProdCheck.rows) {
        expect(row.product_id).toBeNull()
        expect(row.catalog_match_status).toBe('candidate_pending_review')
      }

      const assocRowsRes = await db.query<{
        offer_id: string
        product_id: string
        sub_item_ref: string | null
        sub_item_price: string | null
        sub_item_title_en: string | null
      }>(
        `SELECT offer_id::text AS offer_id, product_id::text AS product_id, sub_item_ref, sub_item_price::text AS sub_item_price, sub_item_title_en
         FROM public.offer_product_associations
         WHERE offer_id = ANY($1::uuid[])
         ORDER BY offer_id, member_order`,
        [[assortmentOfferId, bundleOfferId]]
      )
      const assortAssocs = assocRowsRes.rows.filter((r) => r.offer_id === assortmentOfferId)
      const bundleAssocs = assocRowsRes.rows.filter((r) => r.offer_id === bundleOfferId)
      expect(assortAssocs).toHaveLength(2)
      expect(bundleAssocs).toHaveLength(3)
      // Verify distinct sub_item_price preserved on coffee without duplicating 35.0 parent offer price onto biscuits/milk!
      const coffeeAssoc = bundleAssocs.find((r) => r.sub_item_ref === 'bundle_coffee')
      const biscuitAssoc = bundleAssocs.find((r) => r.sub_item_ref === 'bundle_biscuits')
      expect(Number(coffeeAssoc?.sub_item_price)).toBeCloseTo(19.5, 2)
      expect(biscuitAssoc?.sub_item_price).toBeNull()

      // Undo Last Publish removes ALL offer_product_associations + newly created products cleanly
      const undoR1 = await undoLastPublish({
        client,
        publishOperationId: pubRes.publishOperationId!,
        operatorId: 'wpr-r1-undo',
        reason: 'Verify multi-product associations rollback',
        storageAdapter: storage
      })
      expect(undoR1.success).toBe(true)
      const assocAfterUndo = await db.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c FROM public.offer_product_associations WHERE offer_id = ANY($1::uuid[])`,
        [[assortmentOfferId, bundleOfferId]]
      )
      expect(Number(assocAfterUndo.rows[0].c)).toBe(0)
    } finally {
      await db.close()
    }
  }, 60000)

  it('WPR-006B-R3: accepts supported loose generic & provisional null-size products, 1-tray vs 30-egg match, already-published enrichment by existingOfferId, existing categories, idempotency & undo', async () => {
    const { db, client } = await createPGliteDevSchema()
    try {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wpr-r3-pglite-'))
      const batchId = 'batch-wpr-r3-pglite'
      const batchDir = path.join(tmpRoot, batchId)
      void batchDir
      const smId = 'c2cc16c2-0002-4444-b000-c00000000002'
      const srcId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      const noopOfferId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

      await db.query(
        `INSERT INTO public.supermarkets (id, name_en, name_ar, slug)
         VALUES ($1::uuid, 'Othaim Markets', 'أسواق العثيم', 'othaim')
         ON CONFLICT (id) DO NOTHING`,
        [smId]
      )
      await db.query(
        `INSERT INTO public.offer_sources (id, source_type, supermarket_id, source_document_id, file_name, leaflet_title, offer_start_date, offer_end_date, location_scope)
         VALUES ($1::uuid, 'leaflet', $2::uuid, 'doc_r3', 'othaim.pdf', 'Othaim', '2026-12-01', '2026-12-20', 'national')`,
        [srcId, smId]
      )
      // Existing 30-egg product WITHOUT category_id (must be enriched)
      const eggProdRes = await db.query<{ id: string }>(
        `INSERT INTO public.products (name_ar, name_en, slug, brand_name, each_size_value, each_size_unit, inner_pack_count, sale_unit_type, verification_status, is_active)
         VALUES ('بيض بروتين ٣٠ حبة', 'Egg 30Pcs', 'protein-egg-30', 'Protein', 30, 'piece', 1, 'piece', 'verified', true)
         RETURNING id::text AS id`
      )
      const eggProdId = eggProdRes.rows[0].id

      // Existing already-published offer with legacy source_offer_id differing from computeStableSourceOfferId(o)
      await db.query(
        `INSERT INTO public.offers (
           id, source_id, source_offer_id, title_ar, title_en, offer_price,
           each_size_value, each_size_unit, inner_pack_count, sale_unit_type,
           assortment_status, catalog_match_status
         ) VALUES (
           $1::uuid, $2::uuid, 'legacy_diff_src_id_r3',
           'بيض بروتين', 'PROTEIN EGGS L', 19.95,
           1, 'piece', 1, 'piece', 'single_product', 'unresolved'
         )`,
        [noopOfferId, srcId]
      )

      const cropDummy = path.join(tmpRoot, 'crop.png')
      fs.mkdirSync(tmpRoot, { recursive: true })
      fs.writeFileSync(cropDummy, 'png')

      const offers: UnifiedBatchOffer[] = [
        // 1. Supported loose generic product (no brand, null size, weight sale)
        {
          ...makeSyntheticOffer({
            batchId,
            leafletId: 'lf-1',
            pageNumber: 1,
            indexInPage: 1,
            cropPath: cropDummy,
            titleAr: 'بصل أحمر',
            titleEn: 'Red Onion',
            eachSizeValue: 1,
            eachSizeUnit: 'kg',
            innerPackCount: 1,
            saleUnitType: 'weight'
          }),
          sourceDocumentId: 'doc_r3',
          supermarketId: smId,
          brand: null,
          brandEn: null,
          brandAr: null
        },
        // 2. Provisional product with null size
        {
          ...makeSyntheticOffer({
            batchId,
            leafletId: 'lf-1',
            pageNumber: 1,
            indexInPage: 2,
            cropPath: cropDummy,
            titleAr: 'بطاطس كيس',
            titleEn: 'Potatoes Approx 1.3kg Bag',
            eachSizeValue: 1.3,
            eachSizeUnit: 'kg',
            innerPackCount: 1,
            saleUnitType: 'pack'
          }),
          sourceDocumentId: 'doc_r3',
          supermarketId: smId,
          brand: null,
          brandEn: null,
          brandAr: null
        },
        // 3. 1-tray offer matching 30-egg product
        {
          ...makeSyntheticOffer({
            batchId,
            leafletId: 'lf-1',
            pageNumber: 1,
            indexInPage: 3,
            cropPath: cropDummy,
            titleAr: 'بروتين بيض كبير',
            titleEn: 'PROTEIN EGGS L',
            promoPrice: 19.95,
            eachSizeValue: 1,
            eachSizeUnit: 'piece',
            innerPackCount: 1,
            saleUnitType: 'piece'
          }),
          sourceDocumentId: 'doc_r3',
          supermarketId: smId,
          brand: 'Protein',
          brandEn: 'Protein'
        }
      ]

      const manifest = {
        schemaVersion: '1.0',
        batchId,
        runId: 'wpr-r3-run',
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
          [offers[0].batchOfferKey]: {
            batchOfferKey: offers[0].batchOfferKey,
            sourceOfferId: offers[0].sourceOfferId,
            leafletId: 'lf-1',
            sourcePage: 1,
            decision: 'temporary',
            matchedProductId: null,
            temporaryId: 'TEMP_GENERIC',
            confidence: 'high',
            validationWarnings: [],
            requiresConfirmation: false,
            operatorDecision: 'approved',
            approvedTaxonomyId: 'CAT-0001-002',
            approvedCategoryId: taxonomyIdToDeterministicUuid('CAT-0001-002'),
            updatedAt: '2026-12-07T08:00:00.000Z',
            wprResolution: {
              resBatchId: `${batchId}_b01`,
              approvedTaxonomyId: 'CAT-0001-002',
              associationQuality: 'supported',
              scope: 'single',
              coverage: 'complete',
              exactIdentityCandidate: false,
              exactComparisonAllowed: false,
              memberLinks: [
                {
                  targetKind: 'new',
                  reconciledTemporaryKey: 'TEMP_GENERIC',
                  approvedTaxonomyId: 'CAT-0001-002',
                  quality: 'supported',
                  scope: 'single'
                }
              ]
            }
          } as any,
          [offers[1].batchOfferKey]: {
            batchOfferKey: offers[1].batchOfferKey,
            sourceOfferId: offers[1].sourceOfferId,
            leafletId: 'lf-1',
            sourcePage: 1,
            decision: 'temporary',
            matchedProductId: null,
            temporaryId: 'TEMP_PROV',
            confidence: 'medium',
            validationWarnings: [],
            requiresConfirmation: false,
            operatorDecision: 'approved',
            approvedTaxonomyId: 'CAT-0001-002',
            approvedCategoryId: taxonomyIdToDeterministicUuid('CAT-0001-002'),
            updatedAt: '2026-12-07T08:00:00.000Z',
            wprResolution: {
              resBatchId: `${batchId}_b01`,
              approvedTaxonomyId: 'CAT-0001-002',
              associationQuality: 'likely',
              scope: 'single',
              coverage: 'complete',
              exactIdentityCandidate: false,
              exactComparisonAllowed: false,
              memberLinks: [
                {
                  targetKind: 'new',
                  reconciledTemporaryKey: 'TEMP_PROV',
                  approvedTaxonomyId: 'CAT-0001-002',
                  quality: 'likely',
                  scope: 'single'
                }
              ]
            }
          } as any,
          [offers[2].batchOfferKey]: {
            batchOfferKey: offers[2].batchOfferKey,
            sourceOfferId: offers[2].sourceOfferId,
            leafletId: 'lf-1',
            sourcePage: 1,
            decision: 'existing',
            matchedProductId: eggProdId,
            temporaryId: null,
            confidence: 'medium',
            validationWarnings: [],
            requiresConfirmation: false,
            operatorDecision: 'approved',
            linkedPermanentProductId: eggProdId,
            approvedTaxonomyId: 'CAT-0003-010',
            approvedCategoryId: taxonomyIdToDeterministicUuid('CAT-0003-010'),
            updatedAt: '2026-12-07T08:00:00.000Z',
            wprResolution: {
              resBatchId: `${batchId}_b01`,
              approvedTaxonomyId: 'CAT-0003-010',
              associationQuality: 'likely',
              scope: 'single',
              coverage: 'complete',
              exactIdentityCandidate: false,
              exactComparisonAllowed: false,
              memberLinks: [
                {
                  targetKind: 'existing',
                  existingProductId: eggProdId,
                  approvedTaxonomyId: 'CAT-0003-010',
                  quality: 'likely',
                  scope: 'single',
                  sub: '1',
                  subItemSizeValue: 30,
                  subItemSizeUnit: 'pcs',
                  subItemPackCount: 1
                }
              ]
            }
          } as any
        },
        temporaryProducts: {
          TEMP_GENERIC: {
            temporaryId: 'TEMP_GENERIC',
            brandKey: 'unknown',
            brandNameAr: null,
            brandNameEn: null,
            productNameAr: 'بصل أحمر',
            productNameEn: 'Red Onion',
            variantOrFlavor: null,
            fatContent: null,
            productForm: null,
            eachSizeValue: null,
            eachSizeUnit: null,
            innerPackCount: 1,
            saleUnitType: 'weight',
            sampleThumbCropPath: null,
            validationWarnings: [],
            sourceOfferKeys: [`${batchId}:lf-1:1:o_generic`],
            retailers: ['Othaim Markets'],
            operatorDecision: 'proposed',
            wprIdentityType: 'generic_product',
            wprIdentityQuality: 'supported',
            wprApprovedTaxonomyId: 'CAT-0001-002',
            wprCategoryId: taxonomyIdToDeterministicUuid('CAT-0001-002'),
            wprResolutionBatchId: `${batchId}_b01`,
            createdAt: '2026-12-07T08:00:00.000Z',
            updatedAt: '2026-12-07T08:00:00.000Z'
          } as any,
          TEMP_PROV: {
            temporaryId: 'TEMP_PROV',
            brandKey: 'unknown',
            brandNameAr: null,
            brandNameEn: null,
            productNameAr: 'بطاطس كيس',
            productNameEn: 'Potatoes (Approx. 1.3 kg Bag)',
            variantOrFlavor: null,
            fatContent: null,
            productForm: null,
            eachSizeValue: null,
            eachSizeUnit: null,
            innerPackCount: 1,
            saleUnitType: 'pack',
            sampleThumbCropPath: null,
            validationWarnings: [],
            sourceOfferKeys: [`${batchId}:lf-1:1:o_prov`],
            retailers: ['Othaim Markets'],
            operatorDecision: 'proposed',
            wprIdentityType: 'generic_product',
            wprIdentityQuality: 'provisional',
            wprApprovedTaxonomyId: 'CAT-0001-002',
            wprCategoryId: taxonomyIdToDeterministicUuid('CAT-0001-002'),
            wprResolutionBatchId: `${batchId}_b01`,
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
          proposedExistingCount: 1,
          proposedTemporaryCount: 2,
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

      const storage = createInMemoryStorageAdapter()
      const pubSvc = new CatalogPublicationService()
      const pf = await pubSvc.assessPublicationPreflight({
        manifest,
        offers,
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true,
        runDatabaseReconciliation: true,
        readOnlyInspection: true,
        enforceMetadataVerification: false
      })
      // Both generic & provisional products accepted (no non_catalog fallback!), and 1-tray vs 30-egg accepted!
      expect(pf.newProductsToCreateCount).toBe(2)
      expect(pf.approvedNonCatalogCount).toBe(0)
      expect(pf.existingProductMatchesCount).toBe(1)

      const pubRes = await pubSvc.publishApprovedCatalogBatch({
        manifest,
        offers,
        context: 'DEVELOPMENT_TEST',
        operatorId: 'wpr-r3-op',
        pgClient: client,
        allowIsolatedTestDb: true,
        enableImageUpload: false,
        enforceMetadataVerification: false,
        storageAdapter: storage,
        approveAllUpdates: true
      })
      expect(pubRes.errors || []).toEqual([])
      expect(pubRes.createdProductsCount).toBe(2)

      // Generic & provisional products created with null unknown sizes & candidate verification_status
      const prodsRes = await db.query<{ name_en: string; each_size_value: string | null; identity_type: string | null; identity_quality: string | null; verification_status: string | null }>(
        `SELECT name_en, each_size_value::text AS each_size_value, identity_type, identity_quality, verification_status
         FROM public.products WHERE id <> $1::bigint ORDER BY id`,
        [eggProdId]
      )
      expect(prodsRes.rows).toHaveLength(2)
      expect(prodsRes.rows[0].each_size_value).toBeNull()
      expect(prodsRes.rows[0].identity_type).toBe('generic_product')
      expect(prodsRes.rows[1].identity_quality).toBe('provisional')
      expect(prodsRes.rows[1].verification_status).toBe('candidate')

      // Existing egg product received missing category_id
      const eggProdAfter = await db.query<{ category_id: string | null }>(
        `SELECT category_id::text AS category_id FROM public.products WHERE id = $1::bigint`,
        [eggProdId]
      )
      expect(eggProdAfter.rows[0].category_id).toBe(taxonomyIdToDeterministicUuid('CAT-0003-010'))

      // Idempotent replay creates 0 duplicate offers/products/associations
      const replayRes = await pubSvc.publishApprovedCatalogBatch({
        manifest,
        offers,
        context: 'DEVELOPMENT_TEST',
        operatorId: 'wpr-r3-op',
        pgClient: client,
        allowIsolatedTestDb: true,
        enableImageUpload: false,
        enforceMetadataVerification: false,
        storageAdapter: storage,
        approveAllUpdates: true
      })
      expect(replayRes.errors || []).toEqual([])
      const prodsCountAfterReplay = await db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM public.products`)
      expect(Number(prodsCountAfterReplay.rows[0].c)).toBe(3)
      const offersCountAfterReplay = await db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM public.offers`)
      expect(Number(offersCountAfterReplay.rows[0].c)).toBe(4)

      // Undo removes newly created products, associations, and restores existing egg category_id to null
      const undoR3 = await undoLastPublish({
        client,
        publishOperationId: pubRes.publishOperationId!,
        operatorId: 'wpr-r3-undo',
        reason: 'Verify WPR-006B-R3 rollback',
        storageAdapter: storage
      })
      expect(undoR3.success).toBe(true)
      const prodsAfterUndo = await db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM public.products`)
      expect(Number(prodsAfterUndo.rows[0].c)).toBe(1)
      const assocsAfterUndo = await db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM public.offer_product_associations`)
      expect(Number(assocsAfterUndo.rows[0].c)).toBe(0)
    } finally {
      await db.close()
    }
  }, 60000)
})
