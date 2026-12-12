import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
// @ts-expect-error pglite contrib subpath
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import type { BatchManifest, UnifiedBatchOffer } from '../../../shared/types/batchExtraction'
import type { MatchingRunManifest, TemporaryProductGroup } from '../../../shared/types/catalogMatching'
import { WOR_OUTPUT_SCHEMA_VERSION, type WorOutputPayload } from '../../../shared/types/offerRecoveryV1'
import { resolveIntraBatchSameProductPriceOverlaps } from '../../../shared/utils/intraBatchOverlapPolicy'
import { assessOfferPublicationOutcome, assessOfferQuantitySemanticsConflict, computeStableSourceOfferId } from '../../../shared/utils/nonCatalogPublicationPolicy'
import { detectEnArUnitVolumeConflict } from '../../../shared/utils/offerRevalidation'
import { expandSharedTrailingUnitLists } from '../../../shared/utils/priceAndUnitNormalizer'
import { summarizeBatchReviewTriage } from '../../../shared/utils/reviewTriageClassifier'
import { CatalogPublicationService } from '../../db/catalogPublicationService'
import {
  buildCandidateSnapshotFromUnifiedOffer,
  reconcileOffersAgainstDatabase
} from '../../db/prePublicationDuplicateReconciler'
import { undoLastPublish } from '../../db/publicationJournalAndUndoService'
import type { SqlQueryable } from '../../db/schemaCompatibilityService'
import { createInMemoryStorageAdapter } from '../../storage/stagedStorageLifecycleService'
import { getApprovedTaxonomyData } from '../taxonomyV1Registry'
import { WorBatchExportService } from '../worBatchExportService'
import {
  WorRecoveryImportService,
  applyWorRecoveryOverlayToOffers,
  mergeWorRecoveryIntoManifest
} from '../worRecoveryImportService'
import { loadActiveCatalogSnapshotFromDb, sharedWprBatchExportService } from '../wprBatchExportService'
import type { WprResolutionSessionState } from '../../../shared/types/productResolutionV2'
import { loadSystemRuntimeState } from '../wprSessionEpochGuard'
import { readZipBuffer } from '../wprZipArchive'

function writeCompletedWprSessionForR3Test(params: {
  batchDir: string
  batchId: string
  offers: UnifiedBatchOffer[]
  resetGeneration: number
  catalogEpochId: string
}): void {
  const nowIso = '2026-12-10T00:01:00Z'
  const session: WprResolutionSessionState = {
    schemaVersion: 'wifran.wpr_session/2.0',
    batchId: params.batchId,
    extractionSessionId: `ext_${params.batchId}`,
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
  for (const file of MIGRATIONS_001_028.slice(0, 23)) {
    const raw = fs.readFileSync(path.join(DOCS_DIR, file), 'utf8')
    await db.exec(adaptSql(raw))
  }
  await db.exec(`
    TRUNCATE public.offer_product_associations, public.offers, public.offer_sources, public.products, public.brands RESTART IDENTITY CASCADE;
    SELECT setval('public.products_id_seq', 1071, true);
  `)
  for (const file of MIGRATIONS_001_028.slice(23)) {
    const raw = fs.readFileSync(path.join(DOCS_DIR, file), 'utf8')
    await db.exec(adaptSql(raw))
  }
  return { db, client: makeQueryable(db) }
}

function makeOffer(opts: {
  batchId: string
  leafletId: string
  page: number
  sourceOfferId: string
  supermarketId: string
  cityId: string
  regionId: string
  titleEn: string
  titleAr: string
  brand?: string | null
  promoPrice: number | null
  originalPrice?: number | null
  variantOrFlavor?: string | null
  eachSizeValue?: number | null
  eachSizeUnit?: string | null
  innerPackCount?: number | null
  totalContentValue?: number | null
  totalContentUnit?: string | null
  saleUnitType?: string | null
  priceBasis?: any
  promoMechanic?: string | null
  loyaltyRequirement?: any
  offerStartDate?: string
  offerEndDate?: string
  offerCardCropPath: string
  originalPageImagePath: string
  warnings?: string[]
  conflictCodes?: string[]
  quarantineReasons?: string[]
  blockingErrors?: string[]
  recoveryOverlayAction?: UnifiedBatchOffer['recoveryOverlayAction']
  canonical?: Record<string, any>
  category?: string
}): UnifiedBatchOffer {
  const key = `${opts.batchId}:${opts.leafletId}:${opts.page}:${opts.sourceOfferId}`
  return {
    batchOfferKey: key,
    batchId: opts.batchId,
    leafletId: opts.leafletId,
    sourceDocumentId: `doc_${opts.leafletId}`,
    sourceFileName: 'panda-r3-test.pdf',
    sourcePdfPath: 'C:/tmp/panda-r3-test.pdf',
    sourceFileFingerprint: `fp_${opts.leafletId}`,
    sourcePage: opts.page,
    sourceOfferId: opts.sourceOfferId,
    sourceOfferAnchor: `anc_${opts.sourceOfferId}`,
    canonicalSourceId: opts.sourceOfferId,
    supermarketId: opts.supermarketId,
    supermarketName: 'Panda',
    supermarketNameAr: 'بنده',
    locationScope: 'city',
    locationLabel: 'Jeddah',
    cityId: opts.cityId,
    regionId: opts.regionId,
    offerStartDate: opts.offerStartDate ?? '2026-12-09',
    offerEndDate: opts.offerEndDate ?? '2026-12-15',
    currency: 'SAR',
    leafletTitle: 'Panda Weekly R3',
    metadataVerified: true,
    metadataStatus: 'auto_accepted',
    titleEn: opts.titleEn,
    titleAr: opts.titleAr,
    brand: opts.brand ?? null,
    brandAr: opts.brand ?? null,
    brandEn: opts.brand ?? null,
    variantOrFlavor: opts.variantOrFlavor ?? null,
    promoPrice: opts.promoPrice,
    originalPrice: opts.originalPrice !== undefined ? opts.originalPrice : (opts.promoPrice != null ? opts.promoPrice + 5 : null),
    discountPercent: null,
    promoNotes: null,
    sizeOrWeight:
      opts.eachSizeValue && opts.eachSizeUnit ? `${opts.eachSizeValue} ${opts.eachSizeUnit}` : null,
    each_size_value: opts.eachSizeValue ?? null,
    each_size_unit: opts.eachSizeUnit ?? null,
    inner_pack_count: opts.innerPackCount ?? 1,
    sale_unit_type: opts.saleUnitType ?? 'piece',
    total_content_value: opts.totalContentValue ?? null,
    total_content_unit: opts.totalContentUnit ?? null,
    free_units_text: null,
    bundle_quantity: null,
    customer_limit: null,
    price_basis: opts.priceBasis ?? 'each',
    promotion_mechanic: opts.promoMechanic ?? 'direct_price',
    loyaltyRequirement: opts.loyaltyRequirement ?? null,
    offerCardCropPath: opts.offerCardCropPath,
    productThumbCropPath: null,
    originalPageImagePath: opts.originalPageImagePath,
    warnings: opts.warnings ?? [],
    conflictCodes: opts.conflictCodes ?? [],
    quarantineReasons: opts.quarantineReasons ?? [],
    blockingErrors: opts.blockingErrors ?? [],
    recoveryOverlayAction: opts.recoveryOverlayAction ?? null,
    status: 'extracted',
    confidence: 'medium',
    category: opts.category ?? 'grocery',
    canonical: opts.canonical ?? { source: { source_item_number: opts.sourceOfferId } }
  }
}

describe('WPR-009E-R3 Recovery, Overlap, Promotion-Only & Closeout Suite', () => {
  let tmpDir: string
  let db: PGlite
  let client: SqlQueryable
  let dbSmId: string
  let dbCityId: string
  let dbRegionId: string
  let leafFoodCat: string
  let leafNonGroceryCat: string
  const exporter = new WorBatchExportService()
  const importer = new WorRecoveryImportService()

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wpr009e-r3-test-'))
    const created = await createIsolated028Db()
    db = created.db
    client = created.client

    const smRes = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM public.supermarkets WHERE lower(name_en) LIKE '%panda%' LIMIT 1`
    )
    const cityRes = await client.query<{ id: string; region_id: string }>(
      `SELECT id::text AS id, region_id::text AS region_id FROM public.cities LIMIT 1`
    )
    dbSmId = smRes.rows[0].id
    dbCityId = cityRes.rows[0].id
    dbRegionId = cityRes.rows[0].region_id

    const tax = getApprovedTaxonomyData()
    const parents = new Set(
      tax.categories.map((c) => c.parent_category_unique_id).filter((x): x is string => Boolean(x))
    )
    const leaves = tax.categories.filter((c) => !parents.has(c.category_unique_id))
    leafFoodCat = leaves[0].category_unique_id
    leafNonGroceryCat = leaves[leaves.length - 1].category_unique_id
  }, 60000)

  afterAll(async () => {
    if (db) await db.close().catch(() => {})
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('1. Parses shared trailing measurement units across + (Pyrex 2.9 L + 1.6 L vs ٢٫٩ + ١٫٦ لتر) without regressing mismatches or bonuses', () => {
    expect(expandSharedTrailingUnitLists('طقم صواني بايركس ٢٫٩ + ١٫٦ لتر')).toContain('2.9 لتر 1.6 لتر')
    // Valid shared trailing unit passes without EN_AR_WEIGHT_VOLUME_CONFLICT
    expect(
      detectEnArUnitVolumeConflict({
        titleEn: 'Pyrex Rectangular Casserole Set 2.9 L + 1.6 L',
        titleAr: 'طقم صواني زجاجية مستطيلة بايركس ٢٫٩ + ١٫٦ لتر',
        eachSizeValue: 2.9,
        eachSizeUnit: 'l',
        innerPackCount: 1,
        saleUnitType: 'piece'
      })
    ).toBeNull()

    // Genuine contradiction still detected by bilingual measure consistency
    expect(
      assessOfferQuantitySemanticsConflict({
        titleEn: 'Pyrex Rectangular Casserole Set 2.9 L + 1.6 L',
        titleAr: 'طقم صواني زجاجية مستطيلة بايركس ٢٫٩ + ٣٫٥ لتر',
        each_size_value: 2.9,
        each_size_unit: 'l',
        inner_pack_count: 1,
        sale_unit_type: 'piece'
      }).hasConflict
    ).toBe(true)
    expect(
      assessOfferQuantitySemanticsConflict({
        titleEn: 'Pyrex Rectangular Casserole Set 2.9 L + 1.6 L',
        titleAr: 'طقم صواني زجاجية مستطيلة بايركس ٢٫٩ + ١٫٦ لتر',
        each_size_value: 2.9,
        each_size_unit: 'l',
        inner_pack_count: 1,
        sale_unit_type: 'piece'
      }).hasConflict
    ).toBe(false)

    // Mixed standard & extended Arabic-Indic numerals (۱۲ × ۲٥ جرام) must normalize cleanly
    expect(
      detectEnArUnitVolumeConflict({
        titleEn: '7 Days Cake Bar Filling (12 x 25g)',
        titleAr: 'كيك بار بحشوة سفن دايز (۱۲ × ۲٥ جرام)',
        eachSizeValue: 25,
        eachSizeUnit: 'g',
        innerPackCount: 12,
        saleUnitType: 'pack'
      })
    ).toBeNull()

    // Factory bonus piece expressions remain intact and do not expand non-weight tokens
    expect(expandSharedTrailingUnitLists('Gillette Blue 3 Razors 9+3 Free')).toBe('Gillette Blue 3 Razors 9+3 Free')
  })

  it('2. Clears stale extraction conflict warnings on WOR correct/split while retaining genuinely active conflicts', async () => {
    const batchId = 'batch-r3-stale-vs-active'
    const batchDir = path.join(tmpDir, batchId)
    fs.mkdirSync(batchDir, { recursive: true })
    const dummyImg = path.join(tmpDir, 'crop_stale.webp')
    fs.writeFileSync(dummyImg, Buffer.from('img'))
    const runtimeEpoch = await loadSystemRuntimeState(client)

    // Offer A: stale PRICE_ROLE_AMBIGUOUS warning + canonical low price_role_confidence, WOR 'correct' resolves it
    const grandFlask = makeOffer({
      batchId,
      leafletId: 'leaflet-002',
      page: 6,
      sourceOfferId: 'leaflet-002_p006_007',
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      titleEn: 'Grandi Vacuum Flask 1 L (Buy 1 Get 1)',
      titleAr: 'ترمس جراندي ١ لتر (١+١)',
      brand: 'Grandi',
      promoPrice: 39.99,
      originalPrice: 79.98,
      eachSizeValue: 1,
      eachSizeUnit: 'l',
      offerCardCropPath: dummyImg,
      originalPageImagePath: dummyImg,
      warnings: ['PRICE_ROLE_AMBIGUOUS'],
      conflictCodes: ['PRICE_ROLE_AMBIGUOUS'],
      quarantineReasons: ['FACT_OR_PROMO_CONFLICT'],
      blockingErrors: [],
      category: 'non_grocery',
      canonical: {
        source: { source_item_number: 'leaflet-002_p006_007' },
        quality: { reason_codes: ['PRICE_ROLE_AMBIGUOUS'] },
        price_terms: { price_role_confidence: 'low', price_basis: 'unknown' }
      }
    })

    // Offer B: Split parent with Pyrex 2.9 + 1.6 L child AND stale warning
    const pyrexParent = makeOffer({
      batchId,
      leafletId: 'leaflet-002',
      page: 107,
      sourceOfferId: 'leaflet-002_p107_006',
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      titleEn: 'Pyrex Set',
      titleAr: 'طقم بايركس',
      brand: 'Pyrex',
      promoPrice: 56,
      offerCardCropPath: dummyImg,
      originalPageImagePath: dummyImg,
      warnings: ['PRICE_ROLE_AMBIGUOUS'],
      conflictCodes: ['UNSPLIT_MULTI_PRICE_COMPOUND_OFFER'],
      canonical: {
        source: { source_item_number: 'leaflet-002_p107_006' },
        reconciled_v3: {
          sub_items: [
            { sub_item_ref: 'sub_1', name_en: 'Pyrex Jug 0.5 L', independent_promo_price: 56 },
            { sub_item_ref: 'sub_2', name_en: 'Pyrex Casserole Set 2.9 L + 1.6 L', independent_promo_price: 99 }
          ]
        }
      },
      category: 'non_grocery'
    })

    // Offer C: WOR 'keep' where underlying facts STILL contain genuine price inversion -> MUST remain blocked!
    const genuinelyBroken = makeOffer({
      batchId,
      leafletId: 'leaflet-002',
      page: 99,
      sourceOfferId: 'leaflet-002_p099_001',
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      titleEn: 'Bad Inverted Price Item',
      titleAr: 'صنف بسعر غير منطقي',
      brand: 'TestBrand',
      promoPrice: 50,
      originalPrice: 30,
      offerCardCropPath: dummyImg,
      originalPageImagePath: dummyImg,
      warnings: ['ORIGINAL_PRICE_LESS_THAN_OFFER_PRICE']
    })

    const offers = [grandFlask, pyrexParent, genuinelyBroken]
    const matchingManifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      runId: 'run-r3-1',
      batchId,
      status: 'completed',
      model: 'product_resolver_v2.0',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      brandSummaries: {},
      matchingDatabaseContext: 'DEVELOPMENT_TEST',
      totals: {
        totalExtractedOffers: 3,
        uniqueIdentitiesCount: 3,
        cacheMatchesCount: 0,
        deterministicMatchesCount: 0,
        geminiEvaluatedCount: 0,
        proposedExistingCount: 0,
        proposedTemporaryCount: 3,
        unresolvedCount: 0,
        validationWarningsCount: 0,
        actualCostUsd: 0,
        estimatedCostUsd: 0,
        geminiRequestsCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0
      },
      proposals: {
        [grandFlask.batchOfferKey]: {
          batchOfferKey: grandFlask.batchOfferKey,
          sourceOfferId: grandFlask.sourceOfferId,
          sourcePage: 6,
          leafletId: 'leaflet-002',
          supermarketName: 'Panda',
          decision: 'temporary',
          matchedProductId: null,
          temporaryId: 'TEMP_FLASK',
          confidence: 'medium',
          matchMethod: 'deterministic',
          validationIssues: [],
          operatorDecision: 'approved',
          updatedAt: new Date().toISOString()
        },
        [pyrexParent.batchOfferKey]: {
          batchOfferKey: pyrexParent.batchOfferKey,
          sourceOfferId: pyrexParent.sourceOfferId,
          sourcePage: 107,
          leafletId: 'leaflet-002',
          supermarketName: 'Panda',
          decision: 'unresolved',
          matchedProductId: null,
          temporaryId: null,
          confidence: 'low',
          matchMethod: 'deterministic',
          validationIssues: [],
          operatorDecision: 'proposed',
          updatedAt: new Date().toISOString()
        },
        [genuinelyBroken.batchOfferKey]: {
          batchOfferKey: genuinelyBroken.batchOfferKey,
          sourceOfferId: genuinelyBroken.sourceOfferId,
          sourcePage: 99,
          leafletId: 'leaflet-002',
          supermarketName: 'Panda',
          decision: 'temporary',
          matchedProductId: null,
          temporaryId: 'TEMP_BROKEN',
          confidence: 'medium',
          matchMethod: 'deterministic',
          validationIssues: [],
          operatorDecision: 'approved',
          updatedAt: new Date().toISOString()
        }
      },
      temporaryProducts: {
        TEMP_FLASK: {
          temporaryId: 'TEMP_FLASK',
          brandKey: 'grandi',
          brandNameAr: 'جراندي',
          brandNameEn: 'Grandi',
          productNameAr: 'ترمس جراندي ١ لتر',
          productNameEn: 'Grandi Vacuum Flask 1 L',
          variantOrFlavor: null,
          fatContent: null,
          eachSizeValue: 1,
          eachSizeUnit: 'l',
          innerPackCount: 1,
          saleUnitType: 'piece',
          productForm: 'flask',
          sourceOfferKeys: [grandFlask.batchOfferKey],
          retailers: ['Panda'],
          sampleThumbCropPath: null,
          operatorDecision: 'approved',
          validationWarnings: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          wprIdentityType: 'non_grocery_product',
          wprIdentityQuality: 'provisional',
          categoryTaxonomyId: leafNonGroceryCat
        } as any,
        TEMP_BROKEN: {
          temporaryId: 'TEMP_BROKEN',
          brandKey: 'testbrand',
          brandNameAr: 'تست',
          brandNameEn: 'TestBrand',
          productNameAr: 'صنف',
          productNameEn: 'Bad Item',
          variantOrFlavor: null,
          fatContent: null,
          eachSizeValue: 1,
          eachSizeUnit: 'pcs',
          innerPackCount: 1,
          saleUnitType: 'piece',
          productForm: null,
          sourceOfferKeys: [genuinelyBroken.batchOfferKey],
          retailers: ['Panda'],
          sampleThumbCropPath: null,
          operatorDecision: 'approved',
          validationWarnings: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          wprIdentityType: 'non_grocery_product',
          wprIdentityQuality: 'provisional',
          categoryTaxonomyId: leafNonGroceryCat
        } as any
      },
      requests: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
    ;(matchingManifest as any).wprResetGeneration = runtimeEpoch.resetGeneration
    ;(matchingManifest as any).wprCatalogEpochId = runtimeEpoch.catalogEpochId
    const batchManifest: BatchManifest = {
      batchId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: 'completed',
      executionMode: 'parallel_multi_leaflet',
      leaflets: [
        {
          leafletId: 'leaflet-002',
          fileName: 'panda-r3-test.pdf',
          filePath: 'C:/tmp/panda-r3-test.pdf',
          workspacePath: batchDir,
          pageCount: 120,
          pagesToProcess: [6, 99, 107],
          status: 'completed',
          pagesProcessed: 3,
          offersCount: 3,
          metadata: {
            supermarketId: dbSmId,
            supermarketName: 'Panda',
            locationScope: 'city',
            cityId: dbCityId,
            regionId: dbRegionId,
            offerStartDate: '2026-12-09',
            offerEndDate: '2026-12-15',
            metadataStatus: 'auto_accepted'
          }
        }
      ],
      totals: {
        totalPdfs: 1,
        completedPdfs: 1,
        failedPdfs: 0,
        cancelledPdfs: 0,
        totalPagesSelected: 3,
        totalPagesProcessed: 3,
        totalOffers: 3,
        estimatedCostUsd: 0
      }
    } as any

    const snapshot = await loadActiveCatalogSnapshotFromDb(client)
    const ep585 = await loadSystemRuntimeState(client)
    writeCompletedWprSessionForR3Test({
      batchDir,
      batchId,
      offers,
      resetGeneration: ep585.resetGeneration,
      catalogEpochId: ep585.catalogEpochId
    })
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

    const candFlask = exp.candidates!.find((c) => c.source_offer_id === 'leaflet-002_p006_007')!
    const candPyrex = exp.candidates!.find((c) => c.source_offer_id === 'leaflet-002_p107_006')!
    const candBroken = exp.candidates!.find((c) => c.source_offer_id === 'leaflet-002_p099_001')!
    const getCropPath = (c: any) => c.images.find((im: any) => im.kind === 'offer_crop')?.path
    const getPartIds = (c: any) => (c.parts?.length ? c.parts.map((p: any) => p.id) : ['whole'])

    const outPayload: WorOutputPayload = {
      schema_version: WOR_OUTPUT_SCHEMA_VERSION,
      batch_id: batchId,
      recovery_id: exp.exportRecord!.recoveryId,
      input_archive_sha256: exp.exportRecord!.inputArchiveSha256,
      snapshot: exp.exportRecord!.snapshot,
      job_status: 'complete',
      new_products: [
        {
          ref: 'R:wor_new_jug',
          name_en: 'Pyrex Measuring Jug 0.5 L',
          name_ar: 'إبريق قياس بايركس ٠٫٥ لتر',
          category: leafNonGroceryCat,
          identity_type: 'non_grocery_product',
          quality: 'provisional',
          brand_en: 'Pyrex',
          brand_ar: 'بايركس',
          variant_en: null,
          variant_ar: null,
          package_form: 'jug',
          model: null,
          unbranded: false,
          size_value: 0.5,
          size_unit: 'liter',
          pack_count: 1,
          packaging: 'piece',
          sale_unit_type: 'piece',
          attributes: {}
        },
        {
          ref: 'R:wor_new_pyrex',
          name_en: 'Pyrex Rectangular Casserole Set 2.9 L + 1.6 L',
          name_ar: 'طقم صواني زجاجية مستطيلة بايركس ٢٫٩ + ١٫٦ لتر',
          category: leafNonGroceryCat,
          identity_type: 'non_grocery_product',
          quality: 'provisional',
          brand_en: 'Pyrex',
          brand_ar: 'بايركس',
          variant_en: '2.9 L + 1.6 L',
          variant_ar: '٢٫٩ + ١٫٦ لتر',
          package_form: 'set',
          model: null,
          unbranded: false,
          size_value: 2.9,
          size_unit: 'liter',
          pack_count: 1,
          packaging: 'set',
          sale_unit_type: 'piece',
          attributes: {}
        }
      ],
      decisions: [
        {
          id: candFlask.id,
          revision_sha256: candFlask.revision_sha256,
          action: 'correct',
          reason: 'Resolved 1+1 checkout flask offer.',
          evidence: [{ path: getCropPath(candFlask), observation: '2 flasks 39.99', supports: ['price', 'identity'] }],
          review_question: null,
          offers: [
            {
              source_parts: getPartIds(candFlask),
              commercial: {
                title_en: 'Grandi Vacuum Flask 1 L (Buy 1 Get 1 Free)',
                title_ar: 'ترمس جراندي ١ لتر (١+١ مجاناً)',
                offer_price: 39.99,
                original_price: 79.98,
                price_basis: 'buy_x_get_y_checkout',
                sale_unit_type: 'piece',
                promo_mechanic: 'bogo',
                inner_pack_count: 1,
                each_size_value: 1,
                each_size_unit: 'liter',
                total_content_value: 1,
                total_content_unit: 'liter',
                retailer_checkout_multibuy_qty: 2,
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
                category: leafNonGroceryCat,
                members: [{ ref: 'S:TEMP_FLASK', quality: 'supported', source_parts: getPartIds(candFlask) }]
              }
            }
          ]
        },
        {
          id: candPyrex.id,
          revision_sha256: candPyrex.revision_sha256,
          action: 'split',
          reason: 'Split Pyrex Jug 0.5 L and 2.9L+1.6L casserole set.',
          evidence: [{ path: getCropPath(candPyrex), observation: 'Jug 56 SAR + Casserole Set 2.9 + 1.6 L for 99 SAR', supports: ['price', 'quantity', 'identity'] }],
          review_question: null,
          offers: [
            {
              source_parts: [getPartIds(candPyrex)[0]],
              commercial: {
                title_en: 'Pyrex Measuring Jug 0.5 L',
                title_ar: 'إبريق قياس بايركس ٠٫٥ لتر',
                offer_price: 56,
                original_price: 81,
                price_basis: 'each',
                sale_unit_type: 'piece',
                promo_mechanic: 'standard_price',
                inner_pack_count: 1,
                each_size_value: 0.5,
                each_size_unit: 'liter',
                total_content_value: 0.5,
                total_content_unit: 'liter',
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
                category: leafNonGroceryCat,
                members: [{ ref: 'R:wor_new_jug', quality: 'supported', source_parts: [getPartIds(candPyrex)[0]] }]
              }
            },
            {
              source_parts: [getPartIds(candPyrex)[1]],
              commercial: {
                title_en: 'Pyrex Rectangular Casserole Set 2.9 L + 1.6 L',
                title_ar: 'طقم صواني زجاجية مستطيلة بايركس ٢٫٩ + ١٫٦ لتر',
                offer_price: 99,
                original_price: 119,
                price_basis: 'per_pack',
                sale_unit_type: 'piece',
                promo_mechanic: 'standard_price',
                inner_pack_count: 1,
                each_size_value: 2.9,
                each_size_unit: 'liter',
                total_content_value: 2.9,
                total_content_unit: 'liter',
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
                category: leafNonGroceryCat,
                members: [{ ref: 'R:wor_new_pyrex', quality: 'supported', source_parts: [getPartIds(candPyrex)[1]] }]
              }
            }
          ]
        },
        {
          id: candBroken.id,
          revision_sha256: candBroken.revision_sha256,
          action: 'keep',
          reason: 'Invalid price inversion keep test',
          evidence: [{ path: getCropPath(candBroken), observation: 'price check', supports: ['price'] }],
          review_question: null,
          offers: []
        }
      ]
    }

    // Rejected import proves keep cannot bypass genuine price inversion (orig < promo)
    const impRejected = await importer.importRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify(outPayload),
      offers,
      batchManifest,
      catalogSnapshot: snapshot,
      pgClient: client,
      allowIsolatedTestDb: true
    })
    expect(impRejected.outcome).toBe('rejected')
    expect(impRejected.errors.some((e) => e.includes('ORIGINAL_PRICE_LESS_THAN_OFFER_PRICE'))).toBe(true)

    // Remove the genuinely broken decision from test & confirm flask + pyrex import cleanly and pass assessment
    outPayload.decisions[2].action = 'review'
    outPayload.decisions[2].review_question = 'Verify inverted price on crop'
    const impValid = await importer.importRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify(outPayload),
      offers,
      batchManifest,
      catalogSnapshot: snapshot,
      pgClient: client,
      allowIsolatedTestDb: true
    })
    expect(impValid.errors).toEqual([])
    expect(impValid.outcome).toBe('accepted')

    const effOffers = applyWorRecoveryOverlayToOffers({ batchDir, offers, manifest: batchManifest, matchingManifest })
    const effManifest = mergeWorRecoveryIntoManifest(batchDir, matchingManifest)!
    const effFlask = effOffers.find((o) => o.sourceOfferId === 'leaflet-002_p006_007')!
    const effPyrexChild = effOffers.find(
      (o) =>
        o.recoveryParentBatchOfferKey === pyrexParent.batchOfferKey &&
        o.titleEn.includes('2.9 L + 1.6 L')
    )!
    const effPyrexParent = effOffers.find((o) => o.batchOfferKey === pyrexParent.batchOfferKey)!

    // Stale warnings cleared on effective overlay, raw canonical provenance intact
    expect(effFlask.warnings).toEqual([])
    expect((effFlask.canonical as any).quality?.reason_codes).toEqual(['PRICE_ROLE_AMBIGUOUS'])
    expect(
      assessOfferPublicationOutcome({
        offer: effFlask,
        proposal: effManifest.proposals[effFlask.batchOfferKey],
        temporaryProducts: effManifest.temporaryProducts
      }).outcome
    ).toBe('catalog_linked')
    expect(
      assessOfferPublicationOutcome({
        offer: effPyrexChild,
        proposal: effManifest.proposals[effPyrexChild.batchOfferKey],
        temporaryProducts: effManifest.temporaryProducts
      }).outcome
    ).toBe('catalog_linked')

    // Split parent is superseded & excluded from preflight eligibility (parent-child duplicate prevention)
    expect(effPyrexParent.supersededByRecoverySplit).toBe(true)
    const pf = await new CatalogPublicationService().assessPublicationPreflight({
      manifest: effManifest,
      offers: effOffers,
      context: 'DEVELOPMENT_TEST',
      pgClient: client,
      allowIsolatedTestDb: true,
      enforceMetadataVerification: true,
      referenceDateIso: '2026-12-10'
    })
    expect(pf.eligibleOfferKeys).toContain(effFlask.batchOfferKey)
    expect(pf.eligibleOfferKeys).toContain(effPyrexChild.batchOfferKey)
    expect(pf.eligibleOfferKeys).not.toContain(effPyrexParent.batchOfferKey)
  }, 60000)

  it('3. Distinguishes provisional products with identical generic captions, resolves same-product lowest-price overlap, applies Promotion Only vs genuine missing price, and completes PGlite publish & undo', async () => {
    const batchId = 'batch-r3-overlap-luggage-promo'
    const batchDir = path.join(tmpDir, batchId)
    fs.mkdirSync(batchDir, { recursive: true })
    const dummyImg = path.join(tmpDir, 'crop_r3.webp')
    fs.writeFileSync(dummyImg, Buffer.from('img'))

    // Pair 1: Distinct provisional luggage sets with generic captions & differing visual design variants
    const luggageChevron = makeOffer({
      batchId,
      leafletId: 'leaflet-002',
      page: 105,
      sourceOfferId: 'leaflet-002_p105_007',
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      titleEn: 'Track Hard Trolley (Set Of 3 Pcs, Chevron Shell)',
      titleAr: 'طقم حقائب صلبة تراك (٣ قطع — تصميم شيفرون)',
      brand: 'TRACK',
      variantOrFlavor: 'Chevron Pattern Hard Shell',
      promoPrice: 419.99,
      originalPrice: 499.99,
      saleUnitType: 'pack',
      innerPackCount: 1,
      eachSizeValue: 3,
      eachSizeUnit: 'pcs',
      totalContentValue: 3,
      totalContentUnit: 'pcs',
      offerCardCropPath: dummyImg,
      originalPageImagePath: dummyImg,
      category: 'non_grocery'
    })
    const luggageRibbed = makeOffer({
      batchId,
      leafletId: 'leaflet-002',
      page: 105,
      sourceOfferId: 'leaflet-002_p105_008',
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      titleEn: 'Track Hard Trolley (Set Of 3 Pcs, Ribbed Shell)',
      titleAr: 'طقم حقائب صلبة تراك (٣ قطع — تصميم مضلع)',
      brand: 'TRACK',
      variantOrFlavor: 'Ribbed Hard Shell',
      promoPrice: 479.99,
      originalPrice: 560,
      saleUnitType: 'pack',
      innerPackCount: 1,
      eachSizeValue: 3,
      eachSizeUnit: 'pcs',
      totalContentValue: 3,
      totalContentUnit: 'pcs',
      offerCardCropPath: dummyImg,
      originalPageImagePath: dummyImg,
      category: 'non_grocery'
    })

    // Pair 2: Generic unlinked titles without variants (no tempId, no productId) must not collapse automatically
    const unlinkedGenericA = makeOffer({
      batchId,
      leafletId: 'leaflet-002',
      page: 105,
      sourceOfferId: 'leaflet-002_p105_generic_a',
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      titleEn: 'Track Fabric Trolley',
      titleAr: 'حقائب بعجلات تراك فابريك',
      brand: 'TRACK',
      promoPrice: 129.99,
      eachSizeValue: 20,
      eachSizeUnit: 'inch',
      offerCardCropPath: dummyImg,
      originalPageImagePath: dummyImg,
      category: 'non_grocery'
    })
    const unlinkedGenericB = makeOffer({
      batchId,
      leafletId: 'leaflet-002',
      page: 105,
      sourceOfferId: 'leaflet-002_p105_generic_b',
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      titleEn: 'Track Fabric Trolley',
      titleAr: 'حقائب بعجلات تراك فابريك',
      brand: 'TRACK',
      promoPrice: 169.99,
      eachSizeValue: 20,
      eachSizeUnit: 'inch',
      offerCardCropPath: dummyImg,
      originalPageImagePath: dummyImg,
      category: 'non_grocery'
    })

    // Pair 3: Same-product overlap (Tanmiah Chicken Breast Fillet 450g: 15.50 loyalty vs 16.99 general)
    // Put HIGHER price on earlier page (page 2) to prove lowest-price ALWAYS wins regardless of page order!
    const chickenHigherFirst = makeOffer({
      batchId,
      leafletId: 'leaflet-002',
      page: 2,
      sourceOfferId: 'leaflet-002_p002_high',
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      titleEn: 'Chicken Breast Fillet',
      titleAr: 'فيليه صدور دجاج',
      brand: 'Tanmiah',
      promoPrice: 16.99,
      originalPrice: 23.99,
      eachSizeValue: 450,
      eachSizeUnit: 'g',
      loyaltyRequirement: 'not_required',
      offerCardCropPath: dummyImg,
      originalPageImagePath: dummyImg
    })
    const chickenLowerSecond = makeOffer({
      batchId,
      leafletId: 'leaflet-002',
      page: 11,
      sourceOfferId: 'leaflet-002_p011_low',
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      titleEn: 'Chicken Breast Fillet',
      titleAr: 'فيليه صدور دجاج',
      brand: 'Tanmiah',
      promoPrice: 15.5,
      originalPrice: 23.99,
      eachSizeValue: 450,
      eachSizeUnit: 'g',
      loyaltyRequirement: 'required',
      offerCardCropPath: dummyImg,
      originalPageImagePath: dummyImg
    })

    // Non-overlapping validity dates on SAME product (different week leaflet) must NOT collapse
    const chickenNextWeek = makeOffer({
      batchId,
      leafletId: 'leaflet-003',
      page: 12,
      sourceOfferId: 'leaflet-003_p012_nextweek',
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      titleEn: 'Chicken Breast Fillet',
      titleAr: 'فيليه صدور دجاج',
      brand: 'Tanmiah',
      promoPrice: 18.0,
      originalPrice: 23.99,
      eachSizeValue: 450,
      eachSizeUnit: 'g',
      offerStartDate: '2026-12-20',
      offerEndDate: '2026-12-26',
      offerCardCropPath: dummyImg,
      originalPageImagePath: dummyImg
    })

    // Pair 4: Promotion-Only vs Genuine Missing Price
    const promoOnlyPct = makeOffer({
      batchId,
      leafletId: 'leaflet-002',
      page: 64,
      sourceOfferId: 'leaflet-002_p064_001',
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      titleEn: 'Al Mehbaj Lentils 800g — 20% Off',
      titleAr: 'عدس المهباج ٨٠٠ جرام — خصم ٢٠٪',
      brand: 'Al Mehbaj',
      promoPrice: null,
      originalPrice: null,
      eachSizeValue: 800,
      eachSizeUnit: 'g',
      recoveryOverlayAction: 'review',
      offerCardCropPath: dummyImg,
      originalPageImagePath: dummyImg
    })
    const promoOnlyBasket = makeOffer({
      batchId,
      leafletId: 'leaflet-002',
      page: 75,
      sourceOfferId: 'leaflet-002_p075_001',
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      titleEn: '',
      titleAr: '',
      promoPrice: 100,
      originalPrice: null,
      recoveryOverlayAction: 'review',
      offerCardCropPath: dummyImg,
      originalPageImagePath: dummyImg
    })
    const genuineMissingPriceFailure = makeOffer({
      batchId,
      leafletId: 'leaflet-002',
      page: 88,
      sourceOfferId: 'leaflet-002_p088_001',
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      titleEn: 'Nescafe Gold 200g',
      titleAr: 'نسكافيه جولد ٢٠٠ جرام',
      brand: 'Nescafe',
      promoPrice: null,
      originalPrice: null,
      eachSizeValue: 200,
      eachSizeUnit: 'g',
      recoveryOverlayAction: 'review',
      offerCardCropPath: dummyImg,
      originalPageImagePath: dummyImg
    })

    const wprNonItem = makeOffer({
      batchId,
      leafletId: 'leaflet-002',
      page: 103,
      sourceOfferId: 'leaflet-002_p103_001',
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      titleEn: 'Win 1 Million Loyalty Points',
      titleAr: 'اربح مليون نقطة',
      promoPrice: null,
      originalPrice: null,
      offerCardCropPath: dummyImg,
      originalPageImagePath: dummyImg
    })

    const offersRaw = [
      luggageChevron,
      luggageRibbed,
      chickenHigherFirst,
      chickenLowerSecond,
      chickenNextWeek,
      promoOnlyPct,
      promoOnlyBasket,
      genuineMissingPriceFailure,
      wprNonItem
    ]

    const tp = (
      id: string,
      brand: string,
      nameEn: string,
      nameAr: string,
      variant: string | null,
      eachVal: number | null,
      eachUnit: string | null,
      saleUnitType: string,
      taxId: string,
      type: 'packaged_product' | 'non_grocery_product'
    ): TemporaryProductGroup =>
      ({
        temporaryId: id,
        brandKey: brand.toLowerCase(),
        brandNameEn: brand,
        brandNameAr: brand,
        productNameEn: nameEn,
        productNameAr: nameAr,
        variantOrFlavor: variant,
        fatContent: null,
        eachSizeValue: eachVal,
        eachSizeUnit: eachUnit,
        innerPackCount: 1,
        saleUnitType,
        productForm: null,
        sourceOfferKeys: [],
        retailers: ['Panda'],
        sampleThumbCropPath: null,
        operatorDecision: 'approved',
        validationWarnings: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        wprIdentityType: type,
        wprIdentityQuality: 'provisional',
        categoryTaxonomyId: taxId
      }) as any

    const runtimeEpoch = await loadSystemRuntimeState(client)
    const manifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      runId: 'run-r3-2',
      batchId,
      status: 'completed',
      model: 'product_resolver_v2.0',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      brandSummaries: {},
      matchingDatabaseContext: 'DEVELOPMENT_TEST',
      totals: {
        totalExtractedOffers: offersRaw.length,
        uniqueIdentitiesCount: 5,
        cacheMatchesCount: 0,
        deterministicMatchesCount: 0,
        geminiEvaluatedCount: 0,
        proposedExistingCount: 0,
        proposedTemporaryCount: 3,
        unresolvedCount: 4,
        validationWarningsCount: 0,
        actualCostUsd: 0,
        estimatedCostUsd: 0,
        geminiRequestsCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0
      },
      temporaryProducts: {
        TEMP_LUGGAGE_CHEVRON: tp(
          'TEMP_LUGGAGE_CHEVRON',
          'TRACK',
          'Track Hard Trolley Set Of 3 Pcs — Chevron',
          'طقم تراك ٣ قطع — شيفرون',
          'Chevron Pattern Hard Shell',
          3,
          'pcs',
          'pack',
          leafNonGroceryCat,
          'non_grocery_product'
        ),
        TEMP_LUGGAGE_RIBBED: tp(
          'TEMP_LUGGAGE_RIBBED',
          'TRACK',
          'Track Hard Trolley Set Of 3 Pcs — Ribbed',
          'طقم تراك ٣ قطع — مضلع',
          'Ribbed Hard Shell',
          3,
          'pcs',
          'pack',
          leafNonGroceryCat,
          'non_grocery_product'
        ),
        TEMP_CHICKEN: tp(
          'TEMP_CHICKEN',
          'Tanmiah',
          'Tanmiah Chicken Breast Fillet 450g',
          'فيليه صدور دجاج التنمية ٤٥٠ جم',
          null,
          450,
          'g',
          'piece',
          leafFoodCat,
          'packaged_product'
        )
      },
      proposals: {
        [luggageChevron.batchOfferKey]: {
          batchOfferKey: luggageChevron.batchOfferKey,
          sourceOfferId: luggageChevron.sourceOfferId,
          sourcePage: 105,
          leafletId: 'leaflet-002',
          supermarketName: 'Panda',
          decision: 'temporary',
          matchedProductId: null,
          temporaryId: 'TEMP_LUGGAGE_CHEVRON',
          confidence: 'medium',
          matchMethod: 'deterministic',
          validationIssues: [],
          operatorDecision: 'approved',
          updatedAt: new Date().toISOString()
        },
        [luggageRibbed.batchOfferKey]: {
          batchOfferKey: luggageRibbed.batchOfferKey,
          sourceOfferId: luggageRibbed.sourceOfferId,
          sourcePage: 105,
          leafletId: 'leaflet-002',
          supermarketName: 'Panda',
          decision: 'temporary',
          matchedProductId: null,
          temporaryId: 'TEMP_LUGGAGE_RIBBED',
          confidence: 'medium',
          matchMethod: 'deterministic',
          validationIssues: [],
          operatorDecision: 'approved',
          updatedAt: new Date().toISOString()
        },
        [chickenHigherFirst.batchOfferKey]: {
          batchOfferKey: chickenHigherFirst.batchOfferKey,
          sourceOfferId: chickenHigherFirst.sourceOfferId,
          sourcePage: 2,
          leafletId: 'leaflet-002',
          supermarketName: 'Panda',
          decision: 'temporary',
          matchedProductId: null,
          temporaryId: 'TEMP_CHICKEN',
          confidence: 'high',
          matchMethod: 'deterministic',
          validationIssues: [],
          operatorDecision: 'approved',
          updatedAt: new Date().toISOString()
        },
        [chickenLowerSecond.batchOfferKey]: {
          batchOfferKey: chickenLowerSecond.batchOfferKey,
          sourceOfferId: chickenLowerSecond.sourceOfferId,
          sourcePage: 11,
          leafletId: 'leaflet-002',
          supermarketName: 'Panda',
          decision: 'temporary',
          matchedProductId: null,
          temporaryId: 'TEMP_CHICKEN',
          confidence: 'high',
          matchMethod: 'deterministic',
          validationIssues: [],
          operatorDecision: 'approved',
          updatedAt: new Date().toISOString()
        },
        [chickenNextWeek.batchOfferKey]: {
          batchOfferKey: chickenNextWeek.batchOfferKey,
          sourceOfferId: chickenNextWeek.sourceOfferId,
          sourcePage: 12,
          leafletId: 'leaflet-003',
          supermarketName: 'Panda',
          decision: 'temporary',
          matchedProductId: null,
          temporaryId: 'TEMP_CHICKEN',
          confidence: 'high',
          matchMethod: 'deterministic',
          validationIssues: [],
          operatorDecision: 'approved',
          updatedAt: new Date().toISOString()
        },
        [wprNonItem.batchOfferKey]: {
          batchOfferKey: wprNonItem.batchOfferKey,
          sourceOfferId: wprNonItem.sourceOfferId,
          sourcePage: 103,
          leafletId: 'leaflet-002',
          supermarketName: 'Panda',
          decision: 'unresolved',
          matchedProductId: null,
          temporaryId: null,
          confidence: 'low',
          matchMethod: 'deterministic',
          validationIssues: [],
          operatorDecision: 'pending',
          updatedAt: new Date().toISOString(),
          wprResolution: { status: 'non_item', autoExcludedNonItem: true }
        } as any
      },
      requests: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
    ;(manifest as any).wprResetGeneration = runtimeEpoch.resetGeneration
    ;(manifest as any).wprCatalogEpochId = runtimeEpoch.catalogEpochId

    // Save traceable local closeout overlay classifying ONLY the 2 promotion-only records
    exporter.saveLocalCloseoutOverlayAtomic(batchDir, {
      schemaVersion: 'wifran.offer_recovery.local_closeout/1.0',
      batchId,
      recoveryId: 'rec_r3_test',
      updatedAt: new Date().toISOString(),
      promotionOnlyDispositions: {
        [promoOnlyPct.batchOfferKey]: {
          batchOfferKey: promoOnlyPct.batchOfferKey,
          sourceOfferId: promoOnlyPct.sourceOfferId,
          kind: 'percentage_only_promotion',
          reason: '20% off only; no absolute price advertised.',
          evidenceSummary: '20% off badge',
          classifiedBy: 'test-suite',
          classifiedAt: new Date().toISOString()
        },
        [promoOnlyBasket.batchOfferKey]: {
          batchOfferKey: promoOnlyBasket.batchOfferKey,
          sourceOfferId: promoOnlyBasket.sourceOfferId,
          kind: 'undefined_basket_promotion',
          reason: 'SAR 100 basket without item list or SKU quantities.',
          evidenceSummary: 'SAR 100 basket illustration',
          classifiedBy: 'test-suite',
          classifiedAt: new Date().toISOString()
        }
      },
      offerAmendments: {}
    })

    // 3a. Verify generic unlinked captions without variants do not collapse inside reconciler
    const unlinkedRecon = await reconcileOffersAgainstDatabase({
      client,
      candidates: [
        buildCandidateSnapshotFromUnifiedOffer(unlinkedGenericA, null, { unitPrice: null, unitPriceUnit: null }, 'unresolved'),
        buildCandidateSnapshotFromUnifiedOffer(unlinkedGenericB, null, { unitPrice: null, unitPriceUnit: null }, 'unresolved')
      ]
    })
    expect(unlinkedRecon.duplicateConflictCount).toBe(0)
    expect(unlinkedRecon.newCount).toBe(2)

    // 3b. Verify overlay application + intra-batch overlap + Promotion Only + triage accounting
    const effOffers = applyWorRecoveryOverlayToOffers({ batchDir, offers: offersRaw, matchingManifest: manifest })
    const overlaps = resolveIntraBatchSameProductPriceOverlaps({ offers: effOffers, manifest })
    expect(overlaps.supersededByBatchOfferKey[chickenHigherFirst.batchOfferKey]?.retainedPrice).toBe(15.5)
    expect(overlaps.supersededByBatchOfferKey[chickenHigherFirst.batchOfferKey]?.supersededPrice).toBe(16.99)
    expect(overlaps.supersededByBatchOfferKey[chickenLowerSecond.batchOfferKey]).toBeUndefined()
    expect(overlaps.supersededByBatchOfferKey[chickenNextWeek.batchOfferKey]).toBeUndefined()

    const triage = summarizeBatchReviewTriage({
      offers: effOffers,
      manifest,
      targetDatabaseContext: 'DEVELOPMENT_TEST'
    })
    expect(triage.resultingOffersCount).toBe(9)
    expect(triage.readyCount).toBe(4) // 2 distinct luggage sets + 15.50 chicken + next-week chicken
    expect(triage.promotionOnlyCount).toBe(2)
    expect(triage.supersededDuplicateCount).toBe(1)
    expect(triage.excludedNonItemCount).toBe(1)
    expect(triage.excludedCount).toBe(2) // 1 non_item + 1 superseded duplicate
    expect(triage.needsReviewCount).toBe(1) // genuine missing-price failure remains in needs_review
    expect(triage.postponedDeferredCount).toBe(0)
    expect(
      triage.readyCount +
        triage.promotionOnlyCount +
        triage.excludedCount +
        triage.needsReviewCount +
        triage.blockedCount +
        triage.postponedDeferredCount
    ).toBe(triage.resultingOffersCount)

    // 3c. Verify read-only preflight, zero DB duplicate_conflict, transactional publication & undo
    const pubSvc = new CatalogPublicationService()
    const storage = createInMemoryStorageAdapter()
    const pf = await pubSvc.assessPublicationPreflight({
      manifest,
      offers: effOffers,
      context: 'DEVELOPMENT_TEST',
      pgClient: client,
      allowIsolatedTestDb: true,
      enforceMetadataVerification: true,
      referenceDateIso: '2026-12-10',
      bucketChecker: storage.bucketExists,
      runDatabaseReconciliation: true
    })
    expect(pf.blockingReasons).toEqual([])
    expect(pf.ready).toBe(true)
    expect(pf.readyOffersToPublishCount).toBe(4)
    expect(pf.reconciliationSummary?.duplicateConflictCount).toBe(0)
    expect(pf.eligibleOfferKeys).toContain(chickenLowerSecond.batchOfferKey)
    expect(pf.eligibleOfferKeys).not.toContain(chickenHigherFirst.batchOfferKey)

    const pub = await pubSvc.publishApprovedCatalogBatch({
      manifest,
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
    expect(pub.insertedOffersCount).toBe(4)
    expect(pub.conflictsCount).toBe(0)

    const stableHigherSourceId = computeStableSourceOfferId(chickenHigherFirst)
    const stableLowerSourceId = computeStableSourceOfferId(chickenLowerSecond)
    const skipRows = await client.query<{ classification: string; source_offer_id: string }>(
      `SELECT classification, source_offer_id FROM public.publication_duplicate_skips WHERE publish_operation_id = $1`,
      [pub.publishOperationId]
    )
    expect(skipRows.rows.some((r) => r.classification === 'skipped_policy' && r.source_offer_id === stableHigherSourceId)).toBe(true)

    const publishedPrices = await client.query<{ source_offer_id: string; offer_price: string }>(
      `SELECT source_offer_id, offer_price::text FROM public.offers ORDER BY source_offer_id`
    )
    expect(publishedPrices.rows.find((r) => r.source_offer_id === stableLowerSourceId)?.offer_price).toBe('15.50')
    expect(publishedPrices.rows.find((r) => r.source_offer_id === stableHigherSourceId)).toBeUndefined()

    const undoRes = await undoLastPublish({
      client,
      publishOperationId: pub.publishOperationId!,
      operatorId: 'test-operator',
      reason: 'Verify R3 clean undo',
      storageAdapter: storage
    })
    expect(undoRes.success).toBe(true)
    const remainingOffers = await client.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public.offers`)
    expect(Number(remainingOffers.rows[0].cnt)).toBe(0)
  }, 60000)

  it('4. Rejects WOR import when export archive is missing or stale after offer edits', async () => {
    const batchId = 'batch-r3-stale-snapshot'
    const batchDir = path.join(tmpDir, batchId)
    fs.mkdirSync(batchDir, { recursive: true })
    const dummyImg = path.join(tmpDir, 'crop_snap.webp')
    fs.writeFileSync(dummyImg, Buffer.from('img'))
    const runtimeEpoch = await loadSystemRuntimeState(client)

    const item = makeOffer({
      batchId,
      leafletId: 'leaflet-001',
      page: 1,
      sourceOfferId: 'leaflet-001_p001_001',
      supermarketId: dbSmId,
      cityId: dbCityId,
      regionId: dbRegionId,
      titleEn: 'Test Milk 1 L',
      titleAr: 'حليب ١ لتر',
      brand: 'TestDairy',
      promoPrice: null,
      originalPrice: null,
      offerCardCropPath: dummyImg,
      originalPageImagePath: dummyImg,
      warnings: ['INVALID_OR_MISSING_OFFER_PRICE']
    })
    const matchingManifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      runId: 'run-r3-stale',
      batchId,
      status: 'completed',
      model: 'product_resolver_v2.0',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      brandSummaries: {},
      matchingDatabaseContext: 'DEVELOPMENT_TEST',
      totals: {
        totalExtractedOffers: 1,
        uniqueIdentitiesCount: 1,
        cacheMatchesCount: 0,
        deterministicMatchesCount: 0,
        geminiEvaluatedCount: 0,
        proposedExistingCount: 0,
        proposedTemporaryCount: 0,
        unresolvedCount: 1,
        validationWarningsCount: 0,
        actualCostUsd: 0,
        estimatedCostUsd: 0,
        geminiRequestsCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0
      },
      proposals: {
        [item.batchOfferKey]: {
          batchOfferKey: item.batchOfferKey,
          sourceOfferId: item.sourceOfferId,
          sourcePage: 1,
          leafletId: 'leaflet-001',
          supermarketName: 'Panda',
          decision: 'unresolved',
          matchedProductId: null,
          temporaryId: null,
          confidence: 'low',
          matchMethod: 'deterministic',
          validationIssues: [],
          operatorDecision: 'proposed',
          updatedAt: new Date().toISOString()
        }
      },
      temporaryProducts: {},
      requests: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
    ;(matchingManifest as any).wprResetGeneration = runtimeEpoch.resetGeneration
    ;(matchingManifest as any).wprCatalogEpochId = runtimeEpoch.catalogEpochId

    const batchManifest: BatchManifest = {
      batchId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: 'completed',
      executionMode: 'parallel_multi_leaflet',
      leaflets: [
        {
          leafletId: 'leaflet-001',
          fileName: 'test.pdf',
          filePath: 'C:/tmp/test.pdf',
          workspacePath: batchDir,
          pageCount: 1,
          pagesToProcess: [1],
          status: 'completed',
          pagesProcessed: 1,
          offersCount: 1,
          metadata: {
            supermarketId: dbSmId,
            supermarketName: 'Panda',
            locationScope: 'city',
            cityId: dbCityId,
            regionId: dbRegionId,
            offerStartDate: '2026-12-09',
            offerEndDate: '2026-12-15',
            metadataStatus: 'auto_accepted'
          }
        }
      ],
      totals: {
        totalPdfs: 1,
        completedPdfs: 1,
        failedPdfs: 0,
        cancelledPdfs: 0,
        totalPagesSelected: 1,
        totalPagesProcessed: 1,
        totalOffers: 1,
        estimatedCostUsd: 0
      }
    } as any

    const snapshot = await loadActiveCatalogSnapshotFromDb(client)
    const ep1550 = await loadSystemRuntimeState(client)
    writeCompletedWprSessionForR3Test({
      batchDir,
      batchId,
      offers: [item],
      resetGeneration: ep1550.resetGeneration,
      catalogEpochId: ep1550.catalogEpochId
    })
    const exp = await exporter.exportRecoveryPackage({
      batchId,
      batchDir,
      offers: [item],
      batchManifest,
      matchingManifest,
      databaseContext: 'DEVELOPMENT_TEST',
      catalogSnapshot: snapshot,
      pgClient: client
    })
    const cand = exp.candidates![0]
    const getCrop = (c: any) => c.images.find((im: any) => im.kind === 'offer_crop')?.path
    const zipEntries = readZipBuffer(fs.readFileSync(exp.exportRecord!.zipPath))
    expect(zipEntries.has('manifest.json')).toBe(true)

    const worOut: WorOutputPayload = {
      schema_version: WOR_OUTPUT_SCHEMA_VERSION,
      batch_id: batchId,
      recovery_id: exp.exportRecord!.recoveryId,
      input_archive_sha256: exp.exportRecord!.inputArchiveSha256,
      snapshot: exp.exportRecord!.snapshot,
      job_status: 'complete',
      new_products: [],
      decisions: [
        {
          id: cand.id,
          revision_sha256: cand.revision_sha256,
          action: 'review',
          reason: 'Price missing on crop.',
          evidence: [{ path: getCrop(cand), observation: 'Price missing', supports: [] }],
          offers: [],
          review_question: 'Enter price'
        }
      ]
    }

    // Mutate item after export -> live source state drift must reject stale WOR snapshot
    const mutatedItem = { ...item, titleEn: 'Mutated Title After Export' }
    const staleRes = await importer.previewRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify(worOut),
      offers: [mutatedItem],
      batchManifest,
      catalogSnapshot: snapshot,
      pgClient: client,
      allowIsolatedTestDb: true
    })
    expect(staleRes.valid).toBe(false)
    expect(staleRes.outcome).toBe('rejected')

    // Missing exported archive on disk must also fail closed safely
    fs.unlinkSync(exp.exportRecord!.zipPath)
    const missingZipRes = await importer.previewRecoveryJson({
      batchDir,
      rawJsonText: JSON.stringify(worOut),
      offers: [item],
      batchManifest,
      catalogSnapshot: snapshot,
      pgClient: client,
      allowIsolatedTestDb: true
    })
    expect(missingZipRes.valid).toBe(false)
    expect(missingZipRes.outcome).toBe('rejected')
  }, 60000)
})
