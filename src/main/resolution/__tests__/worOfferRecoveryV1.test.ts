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
  WOR_OUTPUT_SCHEMA_VERSION
} from '../../../shared/types/offerRecoveryV1'
import { summarizeBatchReviewTriage } from '../../../shared/utils/reviewTriageClassifier'
import { CatalogPublicationService } from '../../db/catalogPublicationService'
import { undoLastPublish } from '../../db/publicationJournalAndUndoService'
import type { SqlQueryable } from '../../db/schemaCompatibilityService'
import { createInMemoryStorageAdapter } from '../../storage/stagedStorageLifecycleService'
import { getApprovedTaxonomyData } from '../taxonomyV1Registry'
import { WorBatchExportService, selectRecoveryCandidates } from '../worBatchExportService'
import {
  WorRecoveryImportService,
  applyWorRecoveryOverlayToOffers,
  mergeWorRecoveryIntoManifest
} from '../worRecoveryImportService'
import { loadActiveCatalogSnapshotFromDb, sharedWprBatchExportService } from '../wprBatchExportService'
import type { WprResolutionSessionState } from '../../../shared/types/productResolutionV2'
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
    SELECT setval('public.products_id_seq', 1071, true);
  `)
  for (const fname of MIGRATIONS_001_028.slice(23)) {
    await db.exec(adaptSql(fs.readFileSync(path.join(DOCS_DIR, fname), 'utf8')))
  }
  return { db, client: makeQueryable(db) }
}

function writeCompletedWprSessionForTest(params: {
  batchDir: string
  batchId: string
  offers: UnifiedBatchOffer[]
  resetGeneration: number
  catalogEpochId: string
  extractionSessionId?: string
}): void {
  const nowIso = '2026-12-10T00:01:00Z'
  const session: WprResolutionSessionState = {
    schemaVersion: 'wifran.wpr_session/2.0',
    batchId: params.batchId,
    extractionSessionId: params.extractionSessionId || `ext_${params.batchId}`,
    databaseContext: 'DEVELOPMENT_TEST',
    resetGeneration: params.resetGeneration,
    catalogEpochId: params.catalogEpochId,
    totalExtractedOffers: params.offers.length,
    totalEligibleOffers: params.offers.length,
    excludedOffers: [],
    batches: [
      {
        resBatchId: `${params.batchId}_wpr_b01`,
        batchVersion: 1,
        status: 'reconciled',
        offerCount: params.offers.length,
        expectedOfferIds: params.offers.map((o) => o.batchOfferKey),
        offerKeyByUniqueId: Object.fromEntries(params.offers.map((o) => [o.batchOfferKey, o.batchOfferKey])),
        uniqueIdByOfferKey: Object.fromEntries(params.offers.map((o) => [o.batchOfferKey, o.batchOfferKey])),
        sourceLeaflets: [],
        inputArchiveSha256: 'test_wpr_in_sha',
        importedResultSha256: 'test_wpr_res_sha',
        zipPath: '',
        exportedAt: nowIso,
        importedAt: nowIso,
        validationResult: {
          validatedOfferIds: params.offers.map((o) => o.batchOfferKey),
          productBearingCount: params.offers.length,
          nonItemPromotionsCount: 0,
          unidentifiedCount: 0,
          publicationReadyCount: params.offers.length,
          exceptionalReviewCount: 0,
          newProductsProposedCount: 0,
          warnings: []
        } as any
      } as any
    ],
    reconciliation: {
      reconciledAt: nowIso,
      totalReconciledOffers: params.offers.length,
      newProductsMergedAcrossBatchesCount: 0,
      newProductsDeduplicatedAgainstDbCount: 0,
      supportedNewProductsCount: 0,
      provisionalNewProductsCount: 0,
      reusedBrandsCount: 0,
      newBrandsStagedCount: 0,
      categoryAssignmentsCount: 0,
      publicationReadyOffersCount: params.offers.length,
      exceptionalReviewOffersCount: 0,
      decisionsByOfferKey: Object.fromEntries(
        params.offers.map((o) => [o.batchOfferKey, { status: 'mapped', scope: 'single', coverage: 'complete' }])
      )
    } as any,
    completenessGate: {} as any,
    imports: [],
    createdAt: nowIso,
    updatedAt: nowIso
  }
  sharedWprBatchExportService.saveSessionAtomic(params.batchDir, session)
}

function makeTinyPng(dir: string, name: string): string {
  const p = path.join(dir, name)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(
    p,
    Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex')
  )
  return p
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
  offerCardCropPath: string
  productThumbCropPath?: string | null
  originalPageImagePath: string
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
    sourceFileName: 'panda-test.pdf',
    sourcePdfPath: 'C:/secret-user-dir/panda-test.pdf',
    sourceFileFingerprint: `fp_${opts.leafletId}`,
    sourcePage: opts.page,
    sourceOfferId: opts.sourceOfferId,
    sourceOfferAnchor: `anchor_${opts.sourceOfferId}`,
    canonicalSourceId: opts.sourceOfferId,
    supermarketId: 'SM_PLACEHOLDER',
    supermarketName: 'Panda',
    supermarketNameAr: 'بنده',
    locationScope: 'city',
    locationLabel: 'Jeddah',
    cityId: 'CITY_PLACEHOLDER',
    regionId: 'REGION_PLACEHOLDER',
    offerStartDate: '2026-12-09',
    offerEndDate: '2026-12-15',
    currency: 'SAR',
    leafletTitle: 'Panda Weekly Test',
    metadataVerified: true,
    metadataStatus: 'auto_accepted',
    titleAr: opts.titleAr,
    titleEn: opts.titleEn,
    brand: opts.brand ?? null,
    brandAr: opts.brand ?? null,
    brandEn: opts.brand ?? null,
    promoPrice: opts.promoPrice,
    originalPrice: opts.promoPrice != null ? opts.promoPrice + 2 : null,
    discountPercent: null,
    promoNotes: null,
    sizeOrWeight:
      opts.eachSizeValue && opts.eachSizeUnit ? `${opts.eachSizeValue} ${opts.eachSizeUnit}` : null,
    each_size_value: opts.eachSizeValue ?? null,
    each_size_unit: opts.eachSizeUnit ?? null,
    inner_pack_count: opts.innerPackCount ?? null,
    sale_unit_type: opts.saleUnitType ?? 'piece',
    total_content_value: null,
    total_content_unit: null,
    free_units_text: null,
    bundle_quantity: null,
    customer_limit: null,
    price_basis: 'each',
    promotion_mechanic: 'direct_price',
    offerCardCropPath: opts.offerCardCropPath,
    productThumbCropPath: opts.productThumbCropPath ?? null,
    originalPageImagePath: opts.originalPageImagePath,
    conflictCodes: opts.conflictCodes ?? [],
    quarantineReasons: opts.quarantineReasons ?? [],
    blockingErrors: opts.blockingErrors ?? [],
    status: 'extracted',
    confidence: 'medium',
    category: 'grocery',
    canonical: opts.canonical ?? { source: { source_item_number: opts.sourceOfferId } }
  }
}

describe('WOR v1.0 (WPR-009E) Exporter, Importer, Overlay, Publication & Undo Suite', () => {
  let tmpDir: string
  let db: PGlite
  let client: SqlQueryable
  let existingProductId: string
  let dbSmId: string
  let dbCityId: string
  let dbRegionId: string
  let leafCatMilk: string
  let leafCatFormula: string
  let leafCatLaban: string
  let parentCatId: string
  const exporter = new WorBatchExportService()
  const importer = new WorRecoveryImportService()

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wor-v1-test-'))
    const created = await createIsolated028Db()
    db = created.db
    client = created.client

    const tax = getApprovedTaxonomyData()
    const parents = new Set(
      tax.categories.map((c) => c.parent_category_unique_id).filter((x): x is string => Boolean(x))
    )
    const leaves = tax.categories.filter((c) => !parents.has(c.category_unique_id))
    leafCatMilk =
      leaves.find((c) => /milk/i.test(c.category_name))?.category_unique_id ?? leaves[0].category_unique_id
    leafCatLaban =
      leaves.find((c) => /laban|yogurt/i.test(c.category_name))?.category_unique_id ?? leaves[1].category_unique_id
    leafCatFormula =
      leaves.find((c) => /formula|baby/i.test(c.category_name))?.category_unique_id ?? leaves[2].category_unique_id
    parentCatId = Array.from(parents)[0]

    // Seed 1 existing brand + active catalog product P:... for reuse assertions
    const bRes = await client.query<{ id: string }>(
      `INSERT INTO public.brands (name_en, name_ar, slug, normalized_key, is_active)
       VALUES ('Almarai', 'المراعي', 'almarai', 'almarai', true)
       RETURNING id`
    )
    const brandId = bRes.rows[0].id
    const catRes = await client.query<{ id: string }>(
      `SELECT id FROM public.categories WHERE taxonomy_id = $1 LIMIT 1`,
      [leafCatMilk]
    )
    const smRow = await client.query<{ id: string }>(
      `SELECT id::text FROM public.supermarkets WHERE is_active = true ORDER BY name_en ASC LIMIT 1`
    )
    dbSmId = smRow.rows[0].id
    const cityRow = await client.query<{ id: string; region_id: string }>(
      `SELECT id::text, region_id::text FROM public.cities LIMIT 1`
    )
    dbCityId = cityRow.rows[0].id
    dbRegionId = cityRow.rows[0].region_id

    const prodRes = await client.query<{ id: string }>(
      `INSERT INTO public.products (
        category_id, brand_id, name_en, name_ar, slug,
        identity_type, identity_quality, moderation_status, each_size_value, each_size_unit, inner_pack_count,
        sale_unit_type, is_active
      ) VALUES (
        $1, $2, 'Almarai Fresh Full Fat Milk 1L', 'حليب المراعي طازج كامل الدسم 1 لتر',
        'almarai-fresh-milk-1l', 'packaged_product', 'supported', 'clear', 1000, 'ml', 1, 'bottle', true
      ) RETURNING id`,
      [catRes.rows[0].id, brandId]
    )
    existingProductId = String(prodRes.rows[0].id)
  }, 60000)

  afterAll(async () => {
    await db?.close().catch(() => {})
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('auto-skips export cleanly when 0 recovery candidates remain (ready + confirmed WPR non_item only)', async () => {
    const batchDir = path.join(tmpDir, 'batch-skip')
    const crop = makeTinyPng(batchDir, 'crops/ready.png')
    const prodCrop = makeTinyPng(batchDir, 'crops/product_only.png')
    const page = makeTinyPng(batchDir, 'pages/p1.png')

    const readyOffer = makeBaseOffer({
      batchId: 'batch-skip',
      leafletId: 'l1',
      sourceOfferId: 'p001_001',
      page: 1,
      titleEn: 'Almarai Fresh Milk 1L',
      titleAr: 'حليب المراعي 1 لتر',
      brand: 'Almarai',
      promoPrice: 6.5,
      originalPrice: 8.5,
      eachSizeValue: 1,
      eachSizeUnit: 'L',
      innerPackCount: 1,
      offerCardCropPath: crop,
      productThumbCropPath: prodCrop,
      originalPageImagePath: page
    })
    const nonItemOffer = makeBaseOffer({
      batchId: 'batch-skip',
      leafletId: 'l1',
      sourceOfferId: 'p001_002',
      page: 1,
      titleEn: 'Weekend Savings Banner',
      titleAr: 'عروض نهاية الأسبوع',
      promoPrice: null,
      offerCardCropPath: crop,
      originalPageImagePath: page
    })

    const matchingManifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      runId: 'run-skip',
      batchId: 'batch-skip',
      matchingDatabaseContext: 'DEVELOPMENT_TEST',
      status: 'completed',
      model: 'product_resolver_v2.0',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      brandSummaries: {},
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:01:00Z',
      totals: {} as any,
      temporaryProducts: {},
      proposals: {
        [readyOffer.batchOfferKey]: {
          batchOfferKey: readyOffer.batchOfferKey,
          sourceOfferId: readyOffer.sourceOfferId,
          sourcePage: 1,
          leafletId: 'l1',
          supermarketName: 'Panda',
          decision: 'existing',
          matchedProductId: existingProductId,
          temporaryId: null,
          confidence: 'high',
          matchMethod: 'deterministic',
          operatorDecision: 'approved',
          validationIssues: [],
          updatedAt: '2026-12-10T00:01:00Z',
          wprResolution: { status: 'mapped', scope: 'single', coverage: 'complete' }
        } as any,
        [nonItemOffer.batchOfferKey]: {
          batchOfferKey: nonItemOffer.batchOfferKey,
          sourceOfferId: nonItemOffer.sourceOfferId,
          sourcePage: 1,
          leafletId: 'l1',
          supermarketName: 'Panda',
          decision: 'unresolved',
          matchedProductId: null,
          temporaryId: null,
          confidence: 'high',
          matchMethod: 'deterministic',
          operatorDecision: 'proposed',
          validationIssues: [],
          updatedAt: '2026-12-10T00:01:00Z',
          wprResolution: { status: 'non_item', autoExcludedNonItem: true }
        } as any
      }
    }

    const selection = selectRecoveryCandidates({
      offers: [readyOffer, nonItemOffer],
      matchingManifest
    })
    expect(selection.candidates).toHaveLength(0)
    expect(selection.alreadyReadyOffers).toHaveLength(1)
    expect(selection.confirmedNonItemOffers).toHaveLength(1)

    const epSkip = await loadSystemRuntimeState(client)
    writeCompletedWprSessionForTest({
      batchDir,
      batchId: 'batch-skip',
      offers: [readyOffer, nonItemOffer],
      resetGeneration: epSkip.resetGeneration,
      catalogEpochId: epSkip.catalogEpochId
    })

    const snapshot = await loadActiveCatalogSnapshotFromDb(client)
    const exp = await exporter.exportRecoveryPackage({
      batchId: 'batch-skip',
      batchDir,
      offers: [readyOffer, nonItemOffer],
      matchingManifest,
      databaseContext: 'DEVELOPMENT_TEST',
      catalogSnapshot: snapshot,
      pgClient: client
    })
    expect(exp.exported).toBe(false)
    expect(exp.skippedNoCandidates).toBe(true)
    expect(exp.session.candidateSelectionCount).toBe(0)
    expect(exp.session.skippedNoCandidates).toBe(true)
  })

  it('exports deterministic ZIP (deduped pages, full offer crops, zero paths), enforces fail-closed import validation, reconciles keep/correct/split/exclude/review + operator actions, publishes to Migration 028 PGlite without duplicating parent+child, and cleanly undoes', async () => {
    const batchId = 'batch-wor-e2e'
    const batchDir = path.join(tmpDir, batchId)
    const cropA = makeTinyPng(batchDir, 'leaflets/l1/crops/p10_001_offer.png')
    const prodThumbA = makeTinyPng(batchDir, 'leaflets/l1/crops/p10_001_product_thumb.png')
    const cropB = makeTinyPng(batchDir, 'leaflets/l1/crops/p10_002_compound.png')
    const cropC = makeTinyPng(batchDir, 'leaflets/l1/crops/p12_001_banner.png')
    const cropD = makeTinyPng(batchDir, 'leaflets/l1/crops/p12_002_ambig.png')
    const page10 = makeTinyPng(batchDir, 'leaflets/l1/pages/page.10.png')
    const page12 = makeTinyPng(batchDir, 'leaflets/l1/pages/page.12.png')

    const offerReady = makeBaseOffer({
      batchId,
      leafletId: 'l1',
      sourceOfferId: 'p001_ready',
      page: 1,
      titleEn: 'Almarai Fresh Milk 1L',
      titleAr: 'حليب المراعي 1 لتر',
      brand: 'Almarai',
      promoPrice: 6.95,
      originalPrice: 8.5,
      eachSizeValue: 1,
      eachSizeUnit: 'L',
      innerPackCount: 1,
      offerCardCropPath: cropA,
      originalPageImagePath: page10
    })

    // Candidate 1 (correct + suppress unit price + new R: provisional product)
    const candCorrect = makeBaseOffer({
      batchId,
      leafletId: 'l1',
      sourceOfferId: 'p010_001',
      page: 10,
      titleEn: 'Blemil Plus Milk 200g / 1200g?',
      titleAr: 'بليميل بلس حليب',
      brand: 'Blemil',
      promoPrice: 69.95,
      originalPrice: 85.0,
      eachSizeValue: 200,
      eachSizeUnit: 'g',
      offerCardCropPath: cropA,
      productThumbCropPath: prodThumbA,
      originalPageImagePath: page10,
      quarantineReasons: ['CONTRADICTORY_QUANTITY_FIELDS']
    })

    // Candidate 2 (compound split: p010_002 on same page 10 -> tests deduplicated page image!)
    const candSplit = makeBaseOffer({
      batchId,
      leafletId: 'l1',
      sourceOfferId: 'p010_002',
      page: 10,
      titleEn: 'Almarai Milk 1L + Sadafco Laban 2L Combo Card',
      titleAr: 'عرض حليب المراعي + لبن صدفكو',
      promoPrice: null,
      offerCardCropPath: cropB,
      originalPageImagePath: page10,
      canonical: {
        source: { source_item_number: 'p010_002' },
        reconciled_v3: {
          sub_items: [
            { sub_item_id: 'sub_1', title_en: 'Almarai Fresh Milk 1L', independent_promo_price: 6.5 },
            { sub_item_id: 'sub_2', title_en: 'Sadafco Laban 2L', independent_promo_price: 9.5 }
          ]
        }
      }
    })

    // Candidate 3 (non-item advertisement missed earlier -> exclude)
    const candExclude = makeBaseOffer({
      batchId,
      leafletId: 'l1',
      sourceOfferId: 'p012_001',
      page: 12,
      titleEn: 'Win a Car Raffle Banner',
      titleAr: 'اربح سيارة',
      promoPrice: null,
      offerCardCropPath: cropC,
      originalPageImagePath: page12
    })

    // Candidate 4 (genuine ambiguity -> review -> later resolved by operator action)
    const candReview = makeBaseOffer({
      batchId,
      leafletId: 'l1',
      sourceOfferId: 'p012_002',
      page: 12,
      titleEn: 'Olive Oil Bottle (Unclear 500ml vs 750ml)',
      titleAr: 'زيت زيتون',
      brand: 'Rahma',
      promoPrice: 24.95,
      originalPrice: 34.95,
      eachSizeValue: 500,
      eachSizeUnit: 'ml',
      offerCardCropPath: cropD,
      originalPageImagePath: page12,
      quarantineReasons: ['EN_AR_WEIGHT_VOLUME_CONFLICT']
    })

    const offers = [offerReady, candCorrect, candSplit, candExclude, candReview].map((o) => ({
      ...o,
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      assortment_status: 'multiple_variants'
    }))

    const batchManifest: BatchManifest = {
      schemaVersion: '1.0',
      batchId,
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z',
      status: 'completed',
      extractionStatus: 'completed',
      reviewStatus: 'needs_review',
      publicationStatus: 'not_published',
      workspaceDir: batchDir,
      executionMode: 'flex',
      model: 'gemini-3.8-flash-medium',
      totals: {
        totalPdfs: 1,
        completedPdfs: 1,
        failedPdfs: 0,
        cancelledPdfs: 0,
        totalPages: 12,
        pagesProcessed: 12,
        totalOffers: 5,
        totalCostUsd: 0.12
      },
      leaflets: [
        {
          leafletId: 'l1',
          documentId: 'doc_l1',
          fileName: 'panda-test.pdf',
          filePath: 'C:/secret-user-dir/panda-test.pdf',
          fileSizeBytes: 1000,
          fileFingerprint: 'fp_l1',
          pageCount: 12,
          pagesProcessed: 12,
          offersCount: 5,
          estimatedCostUsd: 0.12,
          provenance: 'fresh',
          status: 'completed',
          workspacePath: path.join(batchDir, 'leaflets/l1'),
          metadata: {
            supermarketId: dbSmId,
            supermarketName: 'Panda',
            supermarketNameAr: 'بنده',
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

    const matchingManifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      runId: 'run-e2e',
      batchId,
      matchingDatabaseContext: 'DEVELOPMENT_TEST',
      status: 'completed',
      model: 'product_resolver_v2.0',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      brandSummaries: {},
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:01:00Z',
      totals: {
        totalExtractedOffers: 5,
        proposedExistingCount: 1,
        proposedTemporaryCount: 1,
        actualCostUsd: 0,
        geminiRequestsCount: 0
      } as any,
      temporaryProducts: {
        t_staged_laban: {
          temporaryId: 't_staged_laban',
          brandKey: 'sadafco',
          brandNameEn: 'Sadafco',
          brandNameAr: 'صدفكو',
          productNameEn: 'Sadafco Fresh Laban 2L',
          productNameAr: 'لبن صدفكو طازج 2 لتر',
          eachSizeValue: 2,
          eachSizeUnit: 'L',
          innerPackCount: 1,
          saleUnitType: 'bottle',
          categoryId: leafCatLaban,
          approvedTaxonomyId: leafCatLaban,
          wprIdentityType: 'packaged_product',
          wprIdentityQuality: 'supported',
          domain: 'grocery',
          sourceOfferKeys: [],
          confidence: 'high',
          createdAt: '2026-12-10T00:01:00Z',
          operatorDecision: 'proposed'
        } as any
      },
      proposals: {
        [offerReady.batchOfferKey]: {
          batchOfferKey: offerReady.batchOfferKey,
          sourceOfferId: offerReady.sourceOfferId,
          sourcePage: 1,
          leafletId: 'l1',
          supermarketName: 'Panda',
          decision: 'existing',
          matchedProductId: existingProductId,
          temporaryId: null,
          confidence: 'high',
          matchMethod: 'deterministic',
          operatorDecision: 'approved',
          validationIssues: [],
          updatedAt: '2026-12-10T00:01:00Z',
          wprResolution: {
            status: 'mapped',
            scope: 'single',
            coverage: 'complete',
            associationQuality: 'supported',
            exactComparisonAllowed: true,
            approvedTaxonomyId: leafCatMilk,
            memberLinks: [
              {
                targetKind: 'existing',
                existingProductId: Number(existingProductId),
                quality: 'supported',
                approvedTaxonomyId: leafCatMilk
              }
            ],
            singleMember: true
          }
        } as any
      }
    }

    // 1. Export WOR package and verify ZIP structure & security invariants
    const runtimeEpoch = await loadSystemRuntimeState(client)
    ;(matchingManifest as any).wprResetGeneration = runtimeEpoch.resetGeneration
    ;(matchingManifest as any).wprCatalogEpochId = runtimeEpoch.catalogEpochId
    writeCompletedWprSessionForTest({
      batchDir,
      batchId,
      offers,
      resetGeneration: runtimeEpoch.resetGeneration,
      catalogEpochId: runtimeEpoch.catalogEpochId
    })
    const snapshot = await loadActiveCatalogSnapshotFromDb(client)
    const exp = await exporter.exportRecoveryPackage({
      batchId,
      batchDir,
      offers,
      batchManifest,
      matchingManifest,
      databaseContext: 'DEVELOPMENT_TEST',
      catalogSnapshot: snapshot,
      pgClient: client
    })

    expect(exp.exported).toBe(true)
    expect(exp.exportRecord!.candidateCount).toBe(4)

    const zipEntries = readZipBuffer(fs.readFileSync(exp.exportRecord!.zipPath))
    const manifestJson = JSON.parse(zipEntries.get('manifest.json')!.toString('utf8'))
    const candidatesJson = JSON.parse(zipEntries.get('candidates.json')!.toString('utf8'))
    const catalogJson = JSON.parse(zipEntries.get('catalog.json')!.toString('utf8'))
    const taxonomyJson = JSON.parse(zipEntries.get('taxonomy.json')!.toString('utf8'))

    expect(manifestJson.schema_version).toBe(WOR_INPUT_SCHEMA_VERSION)
    expect(candidatesJson).toHaveLength(4)
    expect(taxonomyJson).toHaveLength(175)
    // Both P: and S: catalog entries exported
    expect(catalogJson.some((e: any) => e.ref === `P:${existingProductId}`)).toBe(true)
    expect(catalogJson.some((e: any) => e.ref === 'S:t_staged_laban')).toBe(true)
    // Deduplicated page 10 image across candCorrect + candSplit
    const cByKey = new Map<string, any>(candidatesJson.map((c: any) => [c.id, c]))
    const cCorrect = cByKey.get(candCorrect.batchOfferKey)!
    const cSplit = cByKey.get(candSplit.batchOfferKey)!
    const cExclude = cByKey.get(candExclude.batchOfferKey)!
    const cReview = cByKey.get(candReview.batchOfferKey)!
    const getCropPath = (c: any) => c.images.find((im: any) => im.kind === 'offer_crop')?.path
    const getPagePath = (c: any) => c.images.find((im: any) => im.kind === 'page')?.path
    expect(getPagePath(cSplit)).toBe(getPagePath(cCorrect))
    // Full offer crops only (never product_thumb)
    for (const c of candidatesJson) {
      expect(getCropPath(c)).not.toContain('product_thumb')
      expect(zipEntries.has(getCropPath(c))).toBe(true)
      expect(zipEntries.has(getPagePath(c))).toBe(true)
    }
    // Zero absolute paths leaked inside serialized JSONs
    const rawCombined =
      zipEntries.get('manifest.json')!.toString('utf8') +
      zipEntries.get('candidates.json')!.toString('utf8')
    expect(rawCombined).not.toContain('C:/secret-user-dir')
    expect(rawCombined).not.toContain(tmpDir.replace(/\\/g, '/'))

    // Valid WOR output JSON
    const validWorOutput = {
      schema_version: WOR_OUTPUT_SCHEMA_VERSION,
      batch_id: batchId,
      recovery_id: exp.exportRecord!.recoveryId,
      input_archive_sha256: exp.exportRecord!.inputArchiveSha256,
      snapshot: manifestJson.snapshot,
      job_status: 'complete',
      new_products: [
        {
          ref: 'R:blemil_infant',
          name_en: 'Blemil Plus Follow-on Formula',
          name_ar: 'بليميل بلس حليب أطفال',
          category: leafCatFormula,
          identity_type: 'packaged_product',
          quality: 'provisional',
          brand_en: 'Blemil',
          brand_ar: 'بليميل',
          variant_en: null,
          variant_ar: null,
          package_form: 'tin',
          model: null,
          unbranded: false,
          size_value: null,
          size_unit: null,
          pack_count: 1,
          packaging: 'individual',
          sale_unit_type: 'piece',
          attributes: {}
        }
      ],
      decisions: [
        {
          id: cCorrect.id,
          revision_sha256: cCorrect.revision_sha256,
          action: 'correct',
          reason: 'Conflicting tin weight requires unit price suppression; price and brand confirmed.',
          evidence: [
            { path: getCropPath(cCorrect), observation: 'Badge clearly shows 69.95 SAR.', supports: ['price', 'identity'] }
          ],
          review_question: null,
          offers: [
            {
              source_parts: cCorrect.parts.length > 0 ? cCorrect.parts.map((p: any) => p.id) : ['whole'],
              commercial: {
                title_en: 'Blemil Plus Follow-on Formula',
                title_ar: 'بليميل بلس حليب أطفال',
                offer_price: 69.95,
                original_price: 85.0,
                price_basis: 'each',
                sale_unit_type: 'piece',
                promo_mechanic: 'price_cut',
                inner_pack_count: 1,
                each_size_value: null,
                each_size_unit: null,
                total_content_value: null,
                total_content_unit: null,
                retailer_checkout_multibuy_qty: null,
                factory_bonus_paid_qty: null,
                factory_bonus_free_qty: null,
                factory_bonus_extra_value: null,
                factory_bonus_extra_unit: null,
                is_indivisible_sale_unit: null,
                is_uniform_size_across_variants: null,
                unit_price_policy: 'suppress'
              },
              identity: {
                scope: 'single',
                coverage: 'complete',
                category: leafCatFormula,
                members: [{ ref: 'R:blemil_infant', quality: 'likely', source_parts: cCorrect.parts.length > 0 ? [cCorrect.parts[0].id] : ['whole'] }]
              }
            }
          ]
        },
        {
          id: cSplit.id,
          revision_sha256: cSplit.revision_sha256,
          action: 'split',
          reason: 'Compound card contains two independent prices for Almarai Milk 1L and Sadafco Laban 2L.',
          evidence: [
            { path: getCropPath(cSplit), observation: 'Two separate price badges 6.50 and 9.50 SAR visible.', supports: ['price', 'quantity', 'identity'] }
          ],
          review_question: null,
          offers: [
            {
              source_parts: ['sub_1'],
              commercial: {
                title_en: 'Almarai Fresh Milk 1L',
                title_ar: 'حليب المراعي طازج 1 لتر',
                offer_price: 6.5,
                original_price: null,
                price_basis: 'each',
                sale_unit_type: 'piece',
                promo_mechanic: 'standard_price',
                inner_pack_count: 1,
                each_size_value: 1,
                each_size_unit: 'liter',
                total_content_value: 1,
                total_content_unit: 'liter',
                retailer_checkout_multibuy_qty: null,
                factory_bonus_paid_qty: null,
                factory_bonus_free_qty: null,
                factory_bonus_extra_value: null,
                factory_bonus_extra_unit: null,
                is_indivisible_sale_unit: null,
                is_uniform_size_across_variants: null,
                unit_price_policy: 'derive'
              },
              identity: {
                scope: 'single',
                coverage: 'complete',
                category: leafCatMilk,
                members: [{ ref: `P:${existingProductId}`, quality: 'supported', source_parts: ['sub_1'] }]
              }
            },
            {
              source_parts: ['sub_2'],
              commercial: {
                title_en: 'Sadafco Fresh Laban 2L',
                title_ar: 'لبن صدفكو طازج 2 لتر',
                offer_price: 9.5,
                original_price: null,
                price_basis: 'each',
                sale_unit_type: 'piece',
                promo_mechanic: 'standard_price',
                inner_pack_count: 1,
                each_size_value: 2,
                each_size_unit: 'liter',
                total_content_value: 2,
                total_content_unit: 'liter',
                retailer_checkout_multibuy_qty: null,
                factory_bonus_paid_qty: null,
                factory_bonus_free_qty: null,
                factory_bonus_extra_value: null,
                factory_bonus_extra_unit: null,
                is_indivisible_sale_unit: null,
                is_uniform_size_across_variants: null,
                unit_price_policy: 'derive'
              },
              identity: {
                scope: 'single',
                coverage: 'complete',
                category: leafCatLaban,
                members: [{ ref: 'S:t_staged_laban', quality: 'likely', source_parts: ['sub_2'] }]
              }
            }
          ]
        },
        {
          id: cExclude.id,
          revision_sha256: cExclude.revision_sha256,
          action: 'exclude',
          reason: 'Promotional raffle banner with no product or retail price.',
          evidence: [
            { path: getCropPath(cExclude), observation: 'Raffle banner text only.', supports: ['disposition'] }
          ],
          review_question: null,
          offers: []
        },
        {
          id: cReview.id,
          revision_sha256: cReview.revision_sha256,
          action: 'review',
          reason: 'Bottle label volume text is partially cropped between 500ml and 750ml.',
          evidence: [
            { path: getCropPath(cReview), observation: '24.95 SAR badge clear; bottle label blurry.', supports: ['price'] }
          ],
          review_question: 'Confirm actual bottle volume (500ml vs 750ml) from high-res crop.',
          offers: []
        }
      ]
    }

    // 2. Reject checkpoints, stale snapshot, missing decisions, and bad split partition
    const checkpointPrev = await importer.previewRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify({ ...validWorOutput, job_status: 'checkpoint' }),
      offers,
      catalogSnapshot: snapshot,
      pgClient: client
    })
    expect(checkpointPrev.valid).toBe(false)
    expect(checkpointPrev.errors.some((e) => e.includes('INCOMPLETE_JOB_STATUS'))).toBe(true)

    const stalePrev = await importer.previewRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify({
        ...validWorOutput,
        snapshot: { ...manifestJson.snapshot, catalog_epoch_id: 'stale-epoch-xyz' }
      }),
      offers,
      catalogSnapshot: snapshot,
      pgClient: client
    })
    expect(stalePrev.valid).toBe(false)
    expect(stalePrev.errors.some((e) => e.includes('STALE_SNAPSHOT_EPOCH'))).toBe(true)

    const incompletePrev = await importer.previewRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify({
        ...validWorOutput,
        decisions: validWorOutput.decisions.slice(0, 3)
      }),
      offers,
      catalogSnapshot: snapshot,
      pgClient: client
    })
    expect(incompletePrev.valid).toBe(false)
    expect(incompletePrev.errors.some((e) => e.includes('INCOMPLETE_RECOVERY_OUTPUT'))).toBe(true)

    const badParentCatPrev = await importer.previewRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify({
        ...validWorOutput,
        new_products: [{ ...validWorOutput.new_products[0], category: parentCatId }]
      }),
      offers,
      catalogSnapshot: snapshot,
      pgClient: client
    })
    expect(badParentCatPrev.valid).toBe(false)

    // 3. Valid preview + atomic import + idempotent replay
    const okPrev = await importer.previewRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify(validWorOutput),
      offers,
      catalogSnapshot: snapshot,
      pgClient: client
    })
    expect(okPrev.errors).toEqual([])
    expect(okPrev.valid).toBe(true)
    expect(okPrev.counts.splitParentsCount).toBe(1)
    expect(okPrev.counts.splitChildrenCreatedCount).toBe(2)

    const imp1 = await importer.importRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify(validWorOutput),
      fileName: 'wor_out.json',
      offers,
      catalogSnapshot: snapshot,
      pgClient: client
    })
    expect(imp1.outcome).toBe('accepted')

    const impReplay = await importer.importRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify(validWorOutput),
      fileName: 'wor_out.json',
      offers,
      catalogSnapshot: snapshot,
      pgClient: client
    })
    expect(impReplay.outcome).toBe('idempotent_replay')

    // 4. Overlay projection & triage accounting before and after operator review action
    let effectiveOffers = applyWorRecoveryOverlayToOffers({ batchDir, offers, manifest: batchManifest })
    let effectiveManifest = mergeWorRecoveryIntoManifest(batchDir, matchingManifest)!
    let triage = summarizeBatchReviewTriage({
      offers: effectiveOffers,
      manifest: effectiveManifest,
      targetDatabaseContext: 'DEVELOPMENT_TEST'
    })

    // Original 5 extracted records -> split parent superseded into 2 children => 6 resulting active offers:
    // Ready: offerReady + candCorrect + split_1 + split_2 = 4; Needs Review: candReview = 1; Excluded: candExclude = 1
    expect(triage.totalExtractedRecordsCount).toBe(5)
    expect(triage.resultingOffersCount).toBe(6)
    expect(triage.readyCount).toBe(4)
    expect(triage.needsReviewCount).toBe(1)
    expect(triage.recoveryPendingCount).toBe(0)
    expect(triage.excludedCount).toBe(1)

    // Operator approves/corrects the remaining review exception (candReview -> 500 ml)
    importer.applyOperatorExceptionAction({
      batchDir,
      offer: effectiveOffers.find((o) => o.batchOfferKey === candReview.batchOfferKey)!,
      action: 'correct',
      patch: {
        titleEn: 'Rahma Olive Oil 500ml',
        promoPrice: 24.95,
        each_size_value: 500,
        each_size_unit: 'ml',
        unit_price_policy: 'derive'
      }
    })
    effectiveOffers = applyWorRecoveryOverlayToOffers({ batchDir, offers, manifest: batchManifest })
    triage = summarizeBatchReviewTriage({
      offers: effectiveOffers,
      manifest: effectiveManifest,
      targetDatabaseContext: 'DEVELOPMENT_TEST'
    })
    expect(triage.needsReviewCount).toBe(0)
    expect(triage.readyCount).toBe(5)

    // 5. Preflight + Publish into Migration-028 PGlite DB & Undo cleanly
    const pubSvc = new CatalogPublicationService()
    const storage = createInMemoryStorageAdapter()
    const preflight = await pubSvc.assessPublicationPreflight({
      manifest: effectiveManifest,
      offers: effectiveOffers,
      context: 'DEVELOPMENT_TEST',
      pgClient: client,
      allowIsolatedTestDb: true,
      enforceMetadataVerification: true,
      referenceDateIso: '2026-12-10',
      bucketChecker: storage.bucketExists,
      runDatabaseReconciliation: true
    })

    expect(preflight.ready).toBe(true)
    expect(preflight.blockingReasons).toEqual([])
    // Must publish ONLY the 5 Ready offers (offerReady, candCorrect, split_1, split_2, candReview), NEVER the superseded parent or excluded item
    expect(preflight.eligibleOfferKeys).toHaveLength(5)
    expect(preflight.eligibleOfferKeys).not.toContain(candSplit.batchOfferKey)
    expect(preflight.eligibleOfferKeys).not.toContain(candExclude.batchOfferKey)

    const pubRes = await pubSvc.publishApprovedCatalogBatch({
      manifest: effectiveManifest,
      offers: effectiveOffers,
      context: 'DEVELOPMENT_TEST',
      pgClient: client,
      allowIsolatedTestDb: true,
      storageAdapter: storage,
      enforceMetadataVerification: true,
      referenceDateIso: '2026-12-10',
      selectedOfferKeys: preflight.eligibleOfferKeys,
      operatorId: 'test-operator'
    })
    expect(pubRes.success).toBe(true)
    expect(pubRes.transactionOutcome).toBe('confirmed_commit')
    expect(pubRes.insertedOffersCount).toBe(5)

    const offersInDb = await client.query<{ source_offer_id: string }>(`SELECT source_offer_id FROM public.offers`)
    expect(offersInDb.rows).toHaveLength(5)
    // Superseded parent source_offer_id must NOT be inserted; split children use durable child anchors
    expect(offersInDb.rows.some((r) => /:ip010_002:s\d+$/.test(r.source_offer_id))).toBe(false)
    expect(offersInDb.rows.filter((r) => /p010_002[:_]+wor_/.test(r.source_offer_id))).toHaveLength(2)

    // Verify consumer comparison tiers: recovery results NEVER authorize confirmed_exact comparisons
    const consumerSplitRes = await client.query<{
      source_offer_id: string
      comparison_tier: string
      offer_price: number
    }>(
      `SELECT source_offer_id, comparison_tier, offer_price::float8 AS offer_price
       FROM public.v_consumer_offers
       WHERE source_offer_id LIKE '%p010_002%wor_%'
       ORDER BY offer_price::float8`
    )
    expect(consumerSplitRes.rows).toHaveLength(2)
    expect(consumerSplitRes.rows[0].comparison_tier).toBe('likely_same_product')
    expect(consumerSplitRes.rows[1].comparison_tier).toBe('likely_same_product')

    const assocRes = await client.query<{ exact_identity_candidate: boolean }>(
      `SELECT opa.exact_identity_candidate
       FROM public.offer_product_associations opa
       JOIN public.offers o ON o.id = opa.offer_id
       WHERE o.source_offer_id LIKE '%p010_002%wor_%'`
    )
    expect(assocRes.rows).toHaveLength(2)
    expect(assocRes.rows.every((r) => r.exact_identity_candidate === false)).toBe(true)

    // Undo restores DB cleanly (leaves pre-existing seeded catalog product untouched, deletes 5 published offers + R:/S: created products)
    const undoRes = await undoLastPublish({
      client,
      publishOperationId: pubRes.publishOperationId!,
      operatorId: 'test-operator',
      reason: 'WOR v1.0 undo verification',
      storageAdapter: storage
    })
    expect(undoRes.success, JSON.stringify(undoRes)).toBe(true)
    const afterUndoOffers = await client.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.offers`)
    expect(afterUndoOffers.rows[0].c).toBe('0')
    const afterUndoProds = await client.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.products`)
    expect(afterUndoProds.rows[0].c).toBe('1')
  }, 60000)

  it('WPR-009E-R1: accepts visual-evidence keep for Sadia Chicken Liver & Prestige Nylon Tool Set, rejects keep on genuine unresolved conflicts, preserves compound blocks under unit_price suppression, and rejects live source-state drift', async () => {
    const batchId = 'batch-wor-r1-keep'
    const batchDir = path.join(tmpDir, batchId)
    const crop1 = makeTinyPng(batchDir, 'leaflets/l1/crops/p008_010.png')
    const crop2 = makeTinyPng(batchDir, 'leaflets/l2/crops/p107_004.png')
    const crop3 = makeTinyPng(batchDir, 'leaflets/l2/crops/p050_001.png')
    const page1 = makeTinyPng(batchDir, 'leaflets/l1/pages/page.8.png')
    const page2 = makeTinyPng(batchDir, 'leaflets/l2/pages/page.107.png')

    const sadiaLiver = {
      ...makeBaseOffer({
        batchId,
        leafletId: 'leaflet-001',
        sourceOfferId: 'leaflet-001_p008_010',
        page: 8,
        titleEn: 'Chicken Liver',
        titleAr: 'أكباد دجاج',
        brand: 'Sadia',
        promoPrice: 4.99,
        originalPrice: 6.95,
        eachSizeValue: 450,
        eachSizeUnit: 'g',
        innerPackCount: 1,
        saleUnitType: 'pack',
        offerCardCropPath: crop1,
        originalPageImagePath: page1,
        conflictCodes: ['TEXT_VS_IMAGE_CONFLICT'],
        quarantineReasons: ['TEXT_VS_IMAGE_CONFLICT'],
        blockingErrors: [
          'Extraction conflict TEXT_VS_IMAGE_CONFLICT requires operator inspection and confirmation after correcting fields.'
        ],
        canonical: {
          source: { source_item_number: 'leaflet-001_p008_010' },
          quality: { reason_codes: ['TEXT_VS_IMAGE_CONFLICT'] }
        }
      }),
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      warnings: ['TEXT_VS_IMAGE_CONFLICT']
    }

    const prestigeSet = {
      ...makeBaseOffer({
        batchId,
        leafletId: 'leaflet-002',
        sourceOfferId: 'leaflet-002_p107_004',
        page: 107,
        titleEn: 'Nylon Tool',
        titleAr: 'طقم أدوات نايلون',
        brand: 'Prestige',
        promoPrice: 36,
        originalPrice: 44.99,
        eachSizeValue: null,
        eachSizeUnit: null,
        innerPackCount: 5,
        saleUnitType: 'piece',
        offerCardCropPath: crop2,
        originalPageImagePath: page2,
        conflictCodes: ['PROMO_QTY_VS_MFG_PACK_CONFLICT'],
        quarantineReasons: ['FACT_OR_PROMO_CONFLICT', 'PROMO_QTY_VS_MFG_PACK_CONFLICT'],
        blockingErrors: [
          'Original extraction flagged promo vs manufacturer pack quantity conflict; confirm pack count resolution.'
        ],
        canonical: {
          source: { source_item_number: 'leaflet-002_p107_004' },
          quality: { reason_codes: ['PROMO_QTY_VS_MFG_PACK_CONFLICT'] }
        }
      }),
      price_basis: 'per_pack' as const,
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      category: 'non_grocery'
    }

    // Genuine unresolved compound multi-price card (must NEVER clear via keep OR unit_price_policy='suppress')
    const genuineCompound = {
      ...makeBaseOffer({
        batchId,
        leafletId: 'leaflet-002',
        sourceOfferId: 'leaflet-002_p050_001',
        page: 50,
        titleEn: 'Assorted Tea 100g & 200g',
        titleAr: 'شاي متنوع 100 جم و 200 جم',
        brand: 'Lipton',
        promoPrice: 12.99,
        originalPrice: 19.99,
        eachSizeValue: 100,
        eachSizeUnit: 'g',
        offerCardCropPath: crop3,
        originalPageImagePath: page2,
        quarantineReasons: ['UNSPLIT_MULTI_PRICE_COMPOUND_OFFER'],
        blockingErrors: ['Unsplit compound offer has 2 distinct independent prices (12.99, 27.99 SAR).'],
        canonical: {
          source: { source_item_number: 'leaflet-002_p050_001' },
          reconciled_v3: {
            sub_items: [
              { sub_item_id: 's1', title_en: 'Tea 100g', independent_promo_price: 12.99 },
              { sub_item_id: 's2', title_en: 'Tea 200g', independent_promo_price: 27.99 }
            ]
          }
        }
      }),
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      assortment_status: 'multiple_variants'
    }

    const offers = [sadiaLiver, prestigeSet, genuineCompound]
    const batchManifest: BatchManifest = {
      schemaVersion: '1.0',
      batchId,
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:00:00Z',
      status: 'completed',
      extractionStatus: 'completed',
      reviewStatus: 'needs_review',
      publicationStatus: 'not_published',
      workspaceDir: batchDir,
      executionMode: 'flex',
      model: 'gemini-3.8-flash-medium',
      totals: {
        totalPdfs: 2,
        completedPdfs: 2,
        failedPdfs: 0,
        cancelledPdfs: 0,
        totalPages: 2,
        pagesProcessed: 2,
        totalOffers: 3,
        totalCostUsd: 0.05
      },
      leaflets: [
        {
          leafletId: 'leaflet-001',
          documentId: 'doc_l1',
          fileName: 'l1.pdf',
          filePath: 'l1.pdf',
          fileSizeBytes: 100,
          fileFingerprint: 'fp1',
          pageCount: 10,
          pagesProcessed: 10,
          offersCount: 1,
          estimatedCostUsd: 0.02,
          provenance: 'fresh',
          status: 'completed',
          workspacePath: path.join(batchDir, 'leaflets/l1'),
          metadata: {
            supermarketId: dbSmId,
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
          leafletId: 'leaflet-002',
          documentId: 'doc_l2',
          fileName: 'l2.pdf',
          filePath: 'l2.pdf',
          fileSizeBytes: 100,
          fileFingerprint: 'fp2',
          pageCount: 110,
          pagesProcessed: 110,
          offersCount: 2,
          estimatedCostUsd: 0.03,
          provenance: 'fresh',
          status: 'completed',
          workspacePath: path.join(batchDir, 'leaflets/l2'),
          metadata: {
            supermarketId: dbSmId,
            supermarketName: 'Panda',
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

    const runtimeEpoch = await loadSystemRuntimeState(client)
    const matchingManifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      runId: 'run-r1',
      batchId,
      matchingDatabaseContext: 'DEVELOPMENT_TEST',
      status: 'completed',
      model: 'product_resolver_v2.0',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      brandSummaries: {},
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:01:00Z',
      totals: { totalExtractedOffers: 3, actualCostUsd: 0, geminiRequestsCount: 0 } as any,
      temporaryProducts: {
        t_sadia_liver: {
          temporaryId: 't_sadia_liver',
          brandKey: 'sadia',
          brandNameEn: 'Sadia',
          brandNameAr: 'ساديا',
          productNameEn: 'Sadia Chicken Liver 450g',
          productNameAr: 'ساديا أكباد دجاج 450 جم',
          eachSizeValue: 450,
          eachSizeUnit: 'g',
          innerPackCount: 1,
          saleUnitType: 'pack',
          categoryId: leafCatMilk,
          approvedTaxonomyId: leafCatMilk,
          wprIdentityType: 'packaged_product',
          wprIdentityQuality: 'supported',
          domain: 'grocery',
          sourceOfferKeys: [sadiaLiver.batchOfferKey],
          confidence: 'high',
          createdAt: '2026-12-10T00:01:00Z',
          operatorDecision: 'proposed'
        } as any,
        t_prestige_set: {
          temporaryId: 't_prestige_set',
          brandKey: 'prestige',
          brandNameEn: 'Prestige',
          brandNameAr: 'برستيج',
          productNameEn: 'Prestige Nylon Tool Set 5 Pcs',
          productNameAr: 'طقم أدوات نايلون برستيج 5 قطع',
          eachSizeValue: null,
          eachSizeUnit: null,
          innerPackCount: 5,
          saleUnitType: 'piece',
          categoryId: leafCatFormula,
          approvedTaxonomyId: leafCatFormula,
          wprIdentityType: 'non_grocery_product',
          wprIdentityQuality: 'supported',
          domain: 'other_non_grocery',
          sourceOfferKeys: [prestigeSet.batchOfferKey],
          confidence: 'high',
          createdAt: '2026-12-10T00:01:00Z',
          operatorDecision: 'proposed'
        } as any
      },
      proposals: {
        [sadiaLiver.batchOfferKey]: {
          batchOfferKey: sadiaLiver.batchOfferKey,
          sourceOfferId: sadiaLiver.sourceOfferId,
          sourcePage: 8,
          leafletId: 'leaflet-001',
          supermarketName: 'Panda',
          decision: 'temporary',
          matchedProductId: null,
          temporaryId: 't_sadia_liver',
          confidence: 'high',
          matchMethod: 'deterministic',
          operatorDecision: 'proposed',
          validationIssues: [],
          updatedAt: '2026-12-10T00:01:00Z',
          wprResolution: { status: 'mapped', scope: 'single', coverage: 'complete', associationQuality: 'supported', approvedTaxonomyId: leafCatMilk }
        } as any,
        [prestigeSet.batchOfferKey]: {
          batchOfferKey: prestigeSet.batchOfferKey,
          sourceOfferId: prestigeSet.sourceOfferId,
          sourcePage: 107,
          leafletId: 'leaflet-002',
          supermarketName: 'Panda',
          decision: 'temporary',
          matchedProductId: null,
          temporaryId: 't_prestige_set',
          confidence: 'high',
          matchMethod: 'deterministic',
          operatorDecision: 'proposed',
          validationIssues: [],
          updatedAt: '2026-12-10T00:01:00Z',
          wprResolution: { status: 'mapped', scope: 'single', coverage: 'complete', associationQuality: 'supported', approvedTaxonomyId: leafCatFormula }
        } as any
      }
    }
    ;(matchingManifest as any).wprResetGeneration = runtimeEpoch.resetGeneration
    ;(matchingManifest as any).wprCatalogEpochId = runtimeEpoch.catalogEpochId
    writeCompletedWprSessionForTest({
      batchDir,
      batchId,
      offers,
      resetGeneration: runtimeEpoch.resetGeneration,
      catalogEpochId: runtimeEpoch.catalogEpochId
    })

    const snapshot = await loadActiveCatalogSnapshotFromDb(client)
    const exp = await exporter.exportRecoveryPackage({
      batchId,
      batchDir,
      offers,
      batchManifest,
      matchingManifest,
      databaseContext: 'DEVELOPMENT_TEST',
      catalogSnapshot: snapshot,
      pgClient: client
    })
    expect(exp.exported).toBe(true)

    const entries = readZipBuffer(fs.readFileSync(exp.exportRecord!.zipPath))
    const manifestJson = JSON.parse(entries.get('manifest.json')!.toString('utf8'))
    const cands = JSON.parse(entries.get('candidates.json')!.toString('utf8'))
    const cSadia = cands.find((c: any) => c.source_offer_id === 'leaflet-001_p008_010')
    const cPrestige = cands.find((c: any) => c.source_offer_id === 'leaflet-002_p107_004')
    const cCompound = cands.find((c: any) => c.source_offer_id === 'leaflet-002_p050_001')
    const cropPath = (c: any) => c.images.find((i: any) => i.kind === 'offer_crop').path

    // 1. Both keep decisions (Sadia + Prestige) + review on compound MUST succeed cleanly
    const validKeepOut = {
      schema_version: WOR_OUTPUT_SCHEMA_VERSION,
      batch_id: batchId,
      recovery_id: exp.exportRecord!.recoveryId,
      input_archive_sha256: exp.exportRecord!.inputArchiveSha256,
      snapshot: manifestJson.snapshot,
      job_status: 'complete',
      new_products: [],
      decisions: [
        {
          id: cSadia.id,
          revision_sha256: cSadia.revision_sha256,
          action: 'keep',
          reason: 'Package and English caption confirm Sadia Chicken Liver 450g at 4.99 SAR; Arabic caption saying hearts was an extraction caption mismatch.',
          evidence: [{ path: cropPath(cSadia), observation: 'Pack says Chicken Liver 450g, badge 4.99 SAR.', supports: ['price', 'identity'] }],
          review_question: null,
          offers: []
        },
        {
          id: cPrestige.id,
          revision_sha256: cPrestige.revision_sha256,
          action: 'keep',
          reason: 'One 5-piece Prestige Nylon Tool Set for SAR 36, not a checkout multibuy.',
          evidence: [{ path: cropPath(cPrestige), observation: '5 different utensils + 5 Pcs badge at 36 SAR.', supports: ['price', 'quantity'] }],
          review_question: null,
          offers: []
        },
        {
          id: cCompound.id,
          revision_sha256: cCompound.revision_sha256,
          action: 'review',
          reason: 'Two independent tea prices require split confirmation.',
          evidence: [{ path: cropPath(cCompound), observation: '12.99 and 27.99 badges.', supports: ['price'] }],
          review_question: 'Confirm separate tea prices.',
          offers: []
        }
      ]
    }

    const prevValid = await importer.previewRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify(validKeepOut),
      offers,
      batchManifest,
      catalogSnapshot: snapshot,
      pgClient: client
    })
    expect(prevValid.errors).toEqual([])
    expect(prevValid.valid).toBe(true)
    expect(prevValid.counts.keepCount).toBe(2)

    // 2. Reject keep when candidate STILL has genuine unresolved compound price conflict
    const badKeepOnCompound = {
      ...validKeepOut,
      decisions: [
        validKeepOut.decisions[0],
        validKeepOut.decisions[1],
        {
          id: cCompound.id,
          revision_sha256: cCompound.revision_sha256,
          action: 'keep',
          reason: 'Attempted keep on unsplit compound offer',
          evidence: [{ path: cropPath(cCompound), observation: 'Prices visible.', supports: ['price'] }],
          review_question: null,
          offers: []
        }
      ]
    }
    const prevBadKeep = await importer.previewRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify(badKeepOnCompound),
      offers,
      batchManifest,
      catalogSnapshot: snapshot,
      pgClient: client
    })
    expect(prevBadKeep.valid).toBe(false)
    expect(prevBadKeep.errors.some((e) => e.includes('UNSPLIT_MULTI_PRICE_COMPOUND_OFFER'))).toBe(true)

    // 3. Reject unit_price_policy='suppress' on a 'correct' decision when multi-price compound conflict remains
    const badSuppressOnCompound = {
      ...validKeepOut,
      decisions: [
        validKeepOut.decisions[0],
        validKeepOut.decisions[1],
        {
          id: cCompound.id,
          revision_sha256: cCompound.revision_sha256,
          action: 'correct',
          reason: 'Tried suppressing unit price without splitting compound offer',
          evidence: [{ path: cropPath(cCompound), observation: 'Two prices.', supports: ['price', 'identity'] }],
          review_question: null,
          offers: [
            {
              source_parts: cCompound.parts.map((p: any) => p.id),
              commercial: {
                title_en: 'Assorted Tea 100g & 200g',
                title_ar: 'شاي متنوع 100 جم و 200 جم',
                offer_price: 12.99,
                original_price: 19.99,
                price_basis: 'each',
                sale_unit_type: 'pack',
                promo_mechanic: 'price_cut',
                inner_pack_count: 1,
                each_size_value: 100,
                each_size_unit: 'g',
                total_content_value: null,
                total_content_unit: null,
                retailer_checkout_multibuy_qty: null,
                factory_bonus_paid_qty: null,
                factory_bonus_free_qty: null,
                factory_bonus_extra_value: null,
                factory_bonus_extra_unit: null,
                is_indivisible_sale_unit: null,
                is_uniform_size_across_variants: null,
                unit_price_policy: 'suppress'
              },
              identity: {
                scope: 'single',
                coverage: 'complete',
                category: leafCatMilk,
                members: [{ ref: `P:${existingProductId}`, quality: 'likely', source_parts: [cCompound.parts[0].id] }]
              }
            }
          ]
        }
      ]
    }
    await importer.importRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify(badSuppressOnCompound),
      offers,
      batchManifest,
      catalogSnapshot: snapshot,
      pgClient: client
    })
    const afterSuppressOffers = applyWorRecoveryOverlayToOffers({ batchDir, offers, manifest: batchManifest })
    const compoundAfterSuppress = afterSuppressOffers.find((o) => o.sourceOfferId === 'leaflet-002_p050_001')!
    expect(compoundAfterSuppress.quarantineReasons).toContain('UNSPLIT_MULTI_PRICE_COMPOUND_OFFER')

    // 4. Reject live source-state drift even when JSON echoes old snapshot state_sha256
    const driftedOffers = offers.map((o) =>
      o.sourceOfferId === 'leaflet-001_p008_010' ? { ...o, promoPrice: 9.99 } : o
    )
    const prevDrifted = await importer.previewRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify(validKeepOut),
      offers: driftedOffers,
      batchManifest,
      catalogSnapshot: snapshot,
      pgClient: client
    })
    expect(prevDrifted.valid).toBe(false)
    expect(prevDrifted.errors.some((e) => e.includes('STALE_SOURCE_STATE'))).toBe(true)

    // 5. Import validKeepOut -> verify triage, preflight, Migration 028 publish & provenance preservation!
    const impValid = await importer.importRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify(validKeepOut),
      fileName: 'r1-keep.json',
      offers,
      batchManifest,
      catalogSnapshot: snapshot,
      pgClient: client
    })
    expect(impValid.outcome).toBe('accepted')

    const effOffers = applyWorRecoveryOverlayToOffers({ batchDir, offers, manifest: batchManifest })
    const triage = summarizeBatchReviewTriage({
      offers: effOffers,
      manifest: matchingManifest,
      targetDatabaseContext: 'DEVELOPMENT_TEST'
    })
    expect(triage.readyCount).toBe(2)
    expect(triage.needsReviewCount).toBe(1)

    // Raw provenance preserved untouched
    expect(sadiaLiver.conflictCodes).toEqual(['TEXT_VS_IMAGE_CONFLICT'])
    expect(prestigeSet.conflictCodes).toEqual(['PROMO_QTY_VS_MFG_PACK_CONFLICT'])

    const pubSvc = new CatalogPublicationService()
    const storage = createInMemoryStorageAdapter()
    const pf = await pubSvc.assessPublicationPreflight({
      manifest: matchingManifest,
      offers: effOffers,
      context: 'DEVELOPMENT_TEST',
      pgClient: client,
      allowIsolatedTestDb: true,
      enforceMetadataVerification: true,
      referenceDateIso: '2026-12-10',
      bucketChecker: storage.bucketExists,
      runDatabaseReconciliation: true
    })
    expect(pf.ready).toBe(true)
    expect(pf.eligibleOfferKeys).toHaveLength(2)

    const pub = await pubSvc.publishApprovedCatalogBatch({
      manifest: matchingManifest,
      offers: effOffers,
      context: 'DEVELOPMENT_TEST',
      pgClient: client,
      allowIsolatedTestDb: true,
      storageAdapter: storage,
      enforceMetadataVerification: true,
      referenceDateIso: '2026-12-10',
      selectedOfferKeys: pf.eligibleOfferKeys,
      operatorId: 'test-operator'
    })
    expect(pub.success).toBe(true)
    expect(pub.insertedOffersCount).toBe(2)

    const undoR1 = await undoLastPublish({
      client,
      publishOperationId: pub.publishOperationId!,
      operatorId: 'test-operator',
      reason: 'Cleanup R1 keep verification',
      storageAdapter: storage
    })
    expect(undoR1.success).toBe(true)
  }, 60000)
})
