import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
// @ts-expect-error pglite contrib subpath
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction'
import type { MatchingRunManifest } from '../../../shared/types/catalogMatching'
import { computeStableSourceOfferId } from '../../../shared/utils/nonCatalogPublicationPolicy'
import { computeAuthoritativeUnitPricing } from '../../../shared/utils/offerCommercialCalculator'
import { CatalogPublicationService } from '../../db/catalogPublicationService'
import { matchEntitiesForRows } from '../../db/entityMatchingService'
import { syncApprovedOffers, syncPreparedOffers } from '../../db/offerSyncService'
import { approveCatalogProductCandidates } from '../../db/productCatalogResolutionService'
import { matchOrCreateProduct } from '../../db/productMatchingService'
import { undoLastPublish } from '../../db/publicationJournalAndUndoService'
import { assessSchemaCompatibility, type SqlQueryable } from '../../db/schemaCompatibilityService'
import { publishStagedLeafletDraftToDb } from '../../db/stagedLeafletDraftService'
import { VerifiedMatchCacheService } from '../../db/verifiedMatchCacheService'
import { createInMemoryStorageAdapter } from '../../storage/stagedStorageLifecycleService'
import { loadActiveCatalogSnapshotFromDb } from '../wprBatchExportService'
import { evaluateBatchEpochStaleness, loadSystemRuntimeState } from '../wprSessionEpochGuard'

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

async function createIsolatedPost027Db(apply028 = true): Promise<{ db: PGlite; client: SqlQueryable }> {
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
  const stopIdx = apply028 ? 28 : 27
  for (const fname of MIGRATIONS_001_028.slice(23, stopIdx)) {
    await db.exec(adaptSql(fs.readFileSync(path.join(DOCS_DIR, fname), 'utf8')))
  }
  return { db, client: makeQueryable(db) }
}

function makeTinyPng(dir: string, name: string): string {
  const p = path.join(dir, name)
  fs.writeFileSync(p, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex'))
  return p
}

function buildTestOffer(opts: {
  batchId: string
  leafletId: string
  sourceOfferId: string
  supermarketId: string
  supermarketName: string
  titleEn: string
  titleAr: string
  brandEn?: string | null
  promoPrice: number
  originalPrice?: number | null
  eachSizeValue?: number | null
  eachSizeUnit?: string | null
  innerPackCount?: number | null
  saleUnitType?: string | null
  totalContentValue?: number | null
  totalContentUnit?: string | null
  factoryBonusPaidQty?: number | null
  factoryBonusFreeQty?: number | null
  factoryBonusExtraValue?: number | null
  factoryBonusExtraUnit?: string | null
  promoConditionQty?: number | null
  loyaltyRequirement?: 'required' | 'not_required' | 'unknown' | null
  loyaltyProgramName?: string | null
  locationScope?: string | null
  cityId?: string | null
  isUniformSizeAcrossVariants?: boolean | null
  assortmentStatus?: string | null
  knownOptions?: string[]
  cropPath: string
}): UnifiedBatchOffer {
  return {
    batchOfferKey: `${opts.batchId}:${opts.leafletId}:1:${opts.sourceOfferId}`,
    batchId: opts.batchId,
    leafletId: opts.leafletId,
    sourceDocumentId: `doc_${opts.leafletId}`,
    sourceFileName: `${opts.leafletId}.pdf`,
    sourcePdfPath: `/tmp/${opts.leafletId}.pdf`,
    sourceFileFingerprint: `sha_${opts.leafletId}`,
    sourcePage: 1,
    sourceOfferId: opts.sourceOfferId,
    sourceOfferAnchor: `anc_${opts.sourceOfferId}`,
    supermarketId: opts.supermarketId,
    supermarketName: opts.supermarketName,
    supermarketNameAr: opts.supermarketName,
    locationScope: (opts.locationScope ?? 'national') as any,
    locationLabel: opts.locationScope === 'city' ? 'City' : 'National — Saudi Arabia',
    cityId: opts.cityId ?? null,
    regionId: null,
    applicableCityIds: null,
    applicableBranchLabels: null,
    offerStartDate: '2026-12-01',
    offerEndDate: '2026-12-28',
    metadataVerified: true,
    metadataStatus: 'auto_accepted',
    titleEn: opts.titleEn,
    titleAr: opts.titleAr,
    brand: opts.brandEn ?? null,
    brandEn: opts.brandEn ?? null,
    brandAr: opts.brandEn ?? null,
    promoPrice: opts.promoPrice,
    originalPrice: opts.originalPrice ?? null,
    discountPercent: null,
    promoNotes: null,
    sizeOrWeight: opts.eachSizeValue && opts.eachSizeUnit ? `${opts.eachSizeValue}${opts.eachSizeUnit}` : null,
    each_size_value: opts.eachSizeValue ?? null,
    each_size_unit: opts.eachSizeUnit ?? null,
    inner_pack_count: opts.innerPackCount ?? 1,
    sale_unit_type: opts.saleUnitType ?? 'piece',
    total_content_value: opts.totalContentValue ?? null,
    total_content_unit: opts.totalContentUnit ?? null,
    free_units_text: null,
    factory_bonus_paid_qty: opts.factoryBonusPaidQty ?? null,
    factory_bonus_free_qty: opts.factoryBonusFreeQty ?? null,
    factory_bonus_extra_value: opts.factoryBonusExtraValue ?? null,
    factory_bonus_extra_unit: opts.factoryBonusExtraUnit ?? null,
    promo_condition_quantity: opts.promoConditionQty ?? null,
    retailer_checkout_multibuy_qty: opts.promoConditionQty ?? null,
    loyaltyRequirement: opts.loyaltyRequirement ?? null,
    loyaltyProgramName: opts.loyaltyProgramName ?? null,
    is_uniform_size_across_variants: opts.isUniformSizeAcrossVariants ?? false,
    assortment_status: opts.assortmentStatus ?? 'single_sku',
    known_options: opts.knownOptions ?? [],
    customer_limit: null,
    productThumbCropPath: null,
    offerCardCropPath: opts.cropPath,
    status: 'ready_for_matching',
    confidence: 'high'
  } as UnifiedBatchOffer
}

describe('WPR-007F Migration 028 Normalization Rehearsal & Cutover Verification', () => {
  let db: PGlite
  let client: SqlQueryable
  let tmpDir: string

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-028-rehearsal-'))
    const setup = await createIsolatedPost027Db(true)
    db = setup.db
    client = setup.client
  }, 60000)

  afterAll(async () => {
    try { await db?.close() } catch { /* ignore */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  it('1. enforces clean precondition and verifies exact post-028 schema transformation counts & readiness', async () => {
    const seqRes = await client.query<{ last_value: string }>(`SELECT last_value::text FROM public.products_id_seq`)
    expect(Number(seqRes.rows[0]?.last_value)).toBeGreaterThanOrEqual(1071)

    const countsRes = await client.query<{
      tables: string
      views: string
      table_cols: string
      view_cols: string
      triggers: string
      cat_active: string
      sm_cnt: string
      city_cnt: string
      reg_cnt: string
    }>(`
      SELECT
        (SELECT count(*)::text FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE') AS tables,
        (SELECT count(*)::text FROM information_schema.views WHERE table_schema='public') AS views,
        (SELECT count(*)::text FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema=c.table_schema AND t.table_name=c.table_name WHERE c.table_schema='public' AND t.table_type='BASE TABLE') AS table_cols,
        (SELECT count(*)::text FROM information_schema.columns c JOIN information_schema.views v ON v.table_schema=c.table_schema AND v.table_name=c.table_name WHERE c.table_schema='public') AS view_cols,
        (SELECT count(*)::text FROM pg_trigger t JOIN pg_class cl ON cl.oid=t.tgrelid JOIN pg_namespace n ON n.oid=cl.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal) AS triggers,
        (SELECT count(*)::text FROM public.categories WHERE is_active=true AND taxonomy_id IS NOT NULL) AS cat_active,
        (SELECT count(*)::text FROM public.supermarkets) AS sm_cnt,
        (SELECT count(*)::text FROM public.cities) AS city_cnt,
        (SELECT count(*)::text FROM public.regions) AS reg_cnt
    `)
    const c = countsRes.rows[0]
    // Production has _applied_migrations (+1 table, +2 cols -> 30 tables / 413 table_cols); PGlite without _applied_migrations has 29 tables / 411 table_cols
    expect([29, 30]).toContain(Number(c.tables))
    expect(Number(c.views)).toBe(5)
    expect([409, 411]).toContain(Number(c.table_cols))
    expect(Number(c.view_cols)).toBe(187)
    expect(Number(c.triggers)).toBeGreaterThanOrEqual(22)
    expect(Number(c.cat_active)).toBe(175)
    expect([12, 16]).toContain(Number(c.sm_cnt))
    expect(Number(c.city_cnt)).toBe(25)
    expect(Number(c.reg_cnt)).toBe(5)

    const perTblRes = await client.query<{ table_name: string; col_count: number }>(`
      SELECT table_name, count(*)::int AS col_count
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name IN ('offers', 'products', 'offer_product_associations', 'offer_sources')
      GROUP BY table_name
    `)
    const perTbl = Object.fromEntries(perTblRes.rows.map((r) => [r.table_name, r.col_count]))
    expect(perTbl.offers).toBe(51)
    expect(perTbl.products).toBe(29)
    expect(perTbl.offer_product_associations).toBe(18)
    expect(perTbl.offer_sources).toBe(22)

    const readiness = await client.query<{ res: Record<string, any> }>(`SELECT public.check_wifran_schema_readiness() AS res`)
    const r = readiness.rows[0].res
    expect(r.schema_era).toBe('wpr_007f_normalized_028')
    expect(r.has_single_source_of_truth_catalog).toBe(true)
    expect(r.has_nullable_loyalty_inheritance).toBe(true)
    expect(r.has_derived_authoritative_pricing).toBe(true)
    expect(r.legacy_tables_and_columns_retired).toBe(true)
    expect(r.has_consumer_views_and_rpc).toBe(true)

    const compat = await assessSchemaCompatibility({
      context: 'DEVELOPMENT_TEST',
      pgClient: client,
      allowIsolatedTestDb: true
    })
    expect(compat.compatible, JSON.stringify(compat.missingDependencies)).toBe(true)
    expect(compat.details['era:wpr_007f_normalized_028']).toBe(true)
  })

  it('2. fails closed if Migration 028 is attempted on a non-empty database', async () => {
    const pre027 = await createIsolatedPost027Db(false)
    try {
      const sm = await pre027.client.query<{ id: string }>(`SELECT id::text FROM public.supermarkets LIMIT 1`)
      await pre027.client.query(
        `INSERT INTO public.offer_sources (source_type, supermarket_id, source_document_id, file_name)
         VALUES ('leaflet_pdf', $1::uuid, 'doc_nonempty_028', 'nonempty.pdf')`,
        [sm.rows[0].id]
      )
      const sql028 = adaptSql(fs.readFileSync(path.join(DOCS_DIR, '028_wpr007f_final_schema_normalization.sql'), 'utf8'))
      await expect(pre027.db.exec(sql028)).rejects.toThrow(/MIGRATION_028_PRECONDITION_FAILED/)
    } finally {
      await pre027.db.close()
    }
  })

  it('3. enforces single-product category/brand inheritance, DB exception policy, mixed-assortment NULL fallback, product update propagation, pricing, loyalty & catalog reuse across two consecutive cycles', async () => {
    const smRes = await client.query<{ id: string; name_en: string }>(`SELECT id::text, name_en FROM public.supermarkets ORDER BY sort_order ASC LIMIT 2`)
    const sm1 = smRes.rows[0]
    const sm2 = smRes.rows[1]
    const cityRes = await client.query<{ id: string }>(`SELECT id::text FROM public.cities ORDER BY sort_order ASC LIMIT 1`)
    const cityId = cityRes.rows[0].id
    const catsRes = await client.query<{ id: string; taxonomy_id: string }>(`
      SELECT id::text, taxonomy_id
      FROM public.categories
      WHERE is_active = true AND taxonomy_id IS NOT NULL AND parent_id IS NOT NULL
      ORDER BY taxonomy_id ASC
      LIMIT 10
    `)
    const pickTax = (substr: string, fallbackIdx: number) =>
      catsRes.rows.find((r) => r.taxonomy_id.includes(substr)) ?? catsRes.rows[fallbackIdx]
    const catEggs = catsRes.rows.find((r) => r.taxonomy_id === 'TAX-DAIRY-EGGS-EGGS') ?? catsRes.rows[0]
    const catOils = pickTax('OIL', 1)
    const catPaste = pickTax('TOMATO', 2)
    const catPasta = pickTax('PASTA', 3)
    const catDairyAlt = catsRes.rows.find((r) => r.id !== catEggs.id && r.id !== catOils.id && r.id !== catPaste.id && r.id !== catPasta.id) ?? catsRes.rows[4]
    const catEggsUuid = catEggs.id
    const catOilsUuid = catOils.id
    const catPasteUuid = catPaste.id
    const catPastaUuid = catPasta.id
    const catDairyAltUuid = catDairyAlt.id
    const cropImg = makeTinyPng(tmpDir, 'crop-028.png')

    const runtime = await loadSystemRuntimeState(client)
    expect(runtime.resetGeneration).toBe(3)
    expect(runtime.schemaEra).toBe('wpr_007f_normalized_028')

    // Pre-028 epoch / session MUST be rejected cleanly
    const staleEval = evaluateBatchEpochStaleness({
      liveState: runtime,
      session: {
        resetGeneration: 2,
        catalogEpochId: '00000000-0000-4000-8000-000000000002',
        schemaEra: 'wpr_007d_cutover_027',
        isolatedOfflineTestOnly: false
      } as any,
      offers: []
    })
    expect(staleEval.sessionStale).toBe(true)
    expect(staleEval.sessionStaleReason).toMatch(/STALE_SESSION_EPOCH/)

    // Cycle 1 Offers:
    const oilOffer = buildTestOffer({
      batchId: 'b-028-c1',
      leafletId: 'l-028-c1',
      sourceOfferId: 'oil_sunflower',
      supermarketId: sm1.id,
      supermarketName: sm1.name_en,
      titleEn: 'Noor Sunflower Oil 2x1.5L + 500ml Free',
      titleAr: 'زيت دوار الشمس نور ٢×١.٥ لتر + ٥٠٠ مل مجاناً',
      brandEn: 'Noor',
      promoPrice: 34.99,
      eachSizeValue: 1.5,
      eachSizeUnit: 'liter',
      innerPackCount: 2,
      saleUnitType: 'pack',
      factoryBonusPaidQty: 2,
      factoryBonusFreeQty: 1,
      factoryBonusExtraValue: 500,
      factoryBonusExtraUnit: 'ml',
      loyaltyRequirement: null, // missing -> inherits parent 'not_required'
      knownOptions: ['1.5L'],
      cropPath: cropImg
    })
    const pasteOffer = buildTestOffer({
      batchId: 'b-028-c1',
      leafletId: 'l-028-c1',
      sourceOfferId: 'paste_7plus1',
      supermarketId: sm1.id,
      supermarketName: sm1.name_en,
      titleEn: 'Almarai Tomato Paste 7+1 Free 135g',
      titleAr: 'معجون طماطم المراعي ٧+١ مجاناً ١٣٥ جم',
      brandEn: 'Almarai',
      promoPrice: 11.50,
      eachSizeValue: 135,
      eachSizeUnit: 'g',
      innerPackCount: 7,
      saleUnitType: 'pack',
      factoryBonusPaidQty: 7,
      factoryBonusFreeQty: 1,
      loyaltyRequirement: 'unknown', // explicitly uncertain -> MUST stay 'unknown' despite parent 'not_required'
      cropPath: cropImg
    })
    const wafraOffer = buildTestOffer({
      batchId: 'b-028-c1',
      leafletId: 'l-028-c1',
      sourceOfferId: 'wafra_3pc',
      supermarketId: sm1.id,
      supermarketName: sm1.name_en,
      titleEn: 'Wafra Macaroni 400g x3',
      titleAr: 'مكرونة وفرة ٤٠٠ جم ×٣',
      brandEn: 'Wafra',
      promoPrice: 9.00,
      eachSizeValue: 400,
      eachSizeUnit: 'g',
      innerPackCount: 1,
      saleUnitType: 'piece',
      promoConditionQty: 3,
      loyaltyRequirement: 'required',
      loyaltyProgramName: 'Iktissab',
      cropPath: cropImg
    })
    const eggProvisionalOffer = buildTestOffer({
      batchId: 'b-028-c1',
      leafletId: 'l-028-c1',
      sourceOfferId: 'protein_eggs_30',
      supermarketId: sm1.id,
      supermarketName: sm1.name_en,
      titleEn: 'Protein Eggs L 30pcs',
      titleAr: 'بيض بروتين كبير ٣٠ حبة',
      brandEn: 'Protein',
      promoPrice: 18.00,
      eachSizeValue: 30,
      eachSizeUnit: 'piece',
      innerPackCount: 1,
      saleUnitType: 'tray',
      cropPath: cropImg
    })
    const mixedBundleOffer = buildTestOffer({
      batchId: 'b-028-c1',
      leafletId: 'l-028-c1',
      sourceOfferId: 'breakfast_bundle',
      supermarketId: sm1.id,
      supermarketName: sm1.name_en,
      titleEn: 'Oil & Paste Breakfast Combo Bundle',
      titleAr: 'باقة التوفير زيت ومعجون',
      promoPrice: 42.00,
      eachSizeValue: 1,
      eachSizeUnit: 'pack',
      innerPackCount: 1,
      saleUnitType: 'pack',
      assortmentStatus: 'multiple_variants',
      knownOptions: ['Noor 1.5L', 'Almarai 135g'],
      cropPath: cropImg
    })

    const allC1Offers = [oilOffer, pasteOffer, wafraOffer, eggProvisionalOffer, mixedBundleOffer].map((o) => ({
      ...o,
      locationScope: 'city' as any,
      cityId
    }))

    const manifest1 = {
      batchId: 'b-028-c1',
      matchingDatabaseContext: 'DEVELOPMENT_TEST',
      wprSessionId: 'sess-028-1',
      wprResetGeneration: runtime.resetGeneration,
      wprCatalogEpochId: runtime.catalogEpochId,
      temporaryProducts: {
        'NEW-028-OIL': {
          temporaryId: 'NEW-028-OIL',
          brandKey: 'noor',
          brandNameEn: 'Noor',
          brandNameAr: 'نور',
          productNameEn: 'Noor Sunflower Oil 1.5L',
          productNameAr: 'زيت نور دوار الشمس ١.٥ لتر',
          eachSizeValue: 1500,
          eachSizeUnit: 'ml',
          innerPackCount: 1,
          saleUnitType: 'piece',
          operatorDecision: 'pending',
          wprIdentityType: 'packaged_product',
          wprIdentityQuality: 'supported',
          wprCategoryId: catOilsUuid,
          wprApprovedTaxonomyId: catOils.taxonomy_id
        } as any,
        'NEW-028-PASTE': {
          temporaryId: 'NEW-028-PASTE',
          brandKey: 'almarai',
          brandNameEn: 'Almarai',
          brandNameAr: 'المراعي',
          productNameEn: 'Almarai Tomato Paste 135g',
          productNameAr: 'معجون طماطم المراعي ١٣٥ جم',
          eachSizeValue: 135,
          eachSizeUnit: 'g',
          innerPackCount: 1,
          saleUnitType: 'piece',
          operatorDecision: 'pending',
          wprIdentityType: 'packaged_product',
          wprIdentityQuality: 'supported',
          wprCategoryId: catPasteUuid,
          wprApprovedTaxonomyId: catPaste.taxonomy_id
        } as any,
        'NEW-028-WAFRA': {
          temporaryId: 'NEW-028-WAFRA',
          brandKey: 'wafra',
          brandNameEn: 'Wafra',
          brandNameAr: 'وفرة',
          productNameEn: 'Wafra Macaroni 400g',
          productNameAr: 'مكرونة وفرة ٤٠٠ جم',
          eachSizeValue: 400,
          eachSizeUnit: 'g',
          innerPackCount: 1,
          saleUnitType: 'piece',
          operatorDecision: 'pending',
          wprIdentityType: 'packaged_product',
          wprIdentityQuality: 'supported',
          wprCategoryId: catPastaUuid,
          wprApprovedTaxonomyId: catPasta.taxonomy_id
        } as any,
        'NEW-028-EGGS': {
          temporaryId: 'NEW-028-EGGS',
          brandKey: 'protein',
          brandNameEn: 'Protein',
          brandNameAr: 'بروتين',
          productNameEn: 'Protein White Eggs 30pcs',
          productNameAr: 'بيض بروتين أبيض ٣٠ حبة',
          eachSizeValue: 30,
          eachSizeUnit: 'piece',
          innerPackCount: 1,
          saleUnitType: 'tray',
          operatorDecision: 'pending',
          wprIdentityType: 'packaged_product',
          wprIdentityQuality: 'provisional',
          wprCategoryId: catEggsUuid,
          wprApprovedTaxonomyId: catEggs.taxonomy_id
        } as any
      },
      proposals: {
        [oilOffer.batchOfferKey]: {
          decision: 'temporary',
          temporaryId: 'NEW-028-OIL',
          approvedCategoryId: catOilsUuid,
          approvedTaxonomyId: catOils.taxonomy_id,
          wprResolution: {
            resBatchId: 'wpr-028-b1',
            scope: 'single',
            coverage: 'complete',
            associationQuality: 'supported',
            exactIdentityCandidate: true,
            exactComparisonAllowed: true,
            approvedTaxonomyId: catOils.taxonomy_id,
            memberLinks: [
              {
                targetKind: 'new',
                reconciledTemporaryKey: 'NEW-028-OIL',
                approvedTaxonomyId: catOils.taxonomy_id,
                approvedCategoryId: catOilsUuid,
                quality: 'supported',
                exactIdentityCandidate: true,
                sourceCorrection: 'Printed 1.5L bottle in bonus twin pack'
              }
            ]
          }
        } as any,
        [pasteOffer.batchOfferKey]: {
          decision: 'temporary',
          temporaryId: 'NEW-028-PASTE',
          approvedCategoryId: catPasteUuid,
          approvedTaxonomyId: catPaste.taxonomy_id,
          wprResolution: {
            resBatchId: 'wpr-028-b1',
            scope: 'single',
            coverage: 'complete',
            associationQuality: 'supported',
            exactIdentityCandidate: true,
            exactComparisonAllowed: true,
            approvedTaxonomyId: catPaste.taxonomy_id,
            memberLinks: [
              {
                targetKind: 'new',
                reconciledTemporaryKey: 'NEW-028-PASTE',
                approvedTaxonomyId: catPaste.taxonomy_id,
                approvedCategoryId: catPasteUuid,
                quality: 'supported',
                exactIdentityCandidate: true
              }
            ]
          }
        } as any,
        [wafraOffer.batchOfferKey]: {
          decision: 'temporary',
          temporaryId: 'NEW-028-WAFRA',
          approvedCategoryId: catPastaUuid,
          approvedTaxonomyId: catPasta.taxonomy_id,
          wprResolution: {
            resBatchId: 'wpr-028-b1',
            scope: 'single',
            coverage: 'complete',
            associationQuality: 'supported',
            exactIdentityCandidate: true,
            exactComparisonAllowed: true,
            approvedTaxonomyId: catPasta.taxonomy_id,
            memberLinks: [
              {
                targetKind: 'new',
                reconciledTemporaryKey: 'NEW-028-WAFRA',
                approvedTaxonomyId: catPasta.taxonomy_id,
                approvedCategoryId: catPastaUuid,
                quality: 'supported',
                exactIdentityCandidate: true
              }
            ]
          }
        } as any,
        [eggProvisionalOffer.batchOfferKey]: {
          decision: 'temporary',
          temporaryId: 'NEW-028-EGGS',
          approvedCategoryId: catEggsUuid,
          approvedTaxonomyId: catEggs.taxonomy_id,
          wprResolution: {
            resBatchId: 'wpr-028-b1',
            scope: 'single',
            coverage: 'complete',
            associationQuality: 'likely',
            exactIdentityCandidate: false,
            exactComparisonAllowed: false,
            approvedTaxonomyId: catEggs.taxonomy_id,
            memberLinks: [
              {
                targetKind: 'new',
                reconciledTemporaryKey: 'NEW-028-EGGS',
                approvedTaxonomyId: catEggs.taxonomy_id,
                approvedCategoryId: catEggsUuid,
                quality: 'likely',
                exactIdentityCandidate: false
              }
            ]
          }
        } as any,
        [mixedBundleOffer.batchOfferKey]: {
          decision: 'approved_non_catalog' as any,
          approvedCategoryId: null,
          wprResolution: {
            resBatchId: 'wpr-028-b1',
            scope: 'bundle',
            coverage: 'complete',
            associationQuality: 'supported',
            exactIdentityCandidate: false,
            exactComparisonAllowed: false,
            memberLinks: [
              {
                targetKind: 'new',
                reconciledTemporaryKey: 'NEW-028-OIL',
                approvedTaxonomyId: catOils.taxonomy_id,
                approvedCategoryId: catOilsUuid,
                quality: 'supported',
                sub: 's01'
              },
              {
                targetKind: 'new',
                reconciledTemporaryKey: 'NEW-028-PASTE',
                approvedTaxonomyId: catPaste.taxonomy_id,
                approvedCategoryId: catPasteUuid,
                quality: 'supported',
                sub: 's02'
              }
            ]
          }
        } as any
      },
      summary: {}
    } as unknown as MatchingRunManifest

    const pubSvc = new CatalogPublicationService(new VerifiedMatchCacheService(path.join(tmpDir, 'vmc-028.json')))
    const storage = createInMemoryStorageAdapter()
    const pub1 = await pubSvc.publishApprovedCatalogBatch({
      manifest: manifest1,
      offers: allC1Offers,
      context: 'DEVELOPMENT_TEST',
      operatorId: 'wpr007f_tester',
      pgClient: client,
      storageAdapter: storage,
      allowIsolatedTestDb: true,
      attemptJournalPath: path.join(tmpDir, 'journal-028-c1.json'),
      leafletMetadataById: {
        'l-028-c1': {
          leafletId: 'l-028-c1',
          sourceDocumentId: 'doc_l-028-c1',
          supermarketId: sm1.id,
          offerStartDate: '2026-12-01',
          offerEndDate: '2026-12-28',
          locationScope: 'city',
          cityId,
          defaultLoyaltyRequirement: 'not_required'
        }
      }
    })

    expect(pub1.success, JSON.stringify((pub1 as any).errors ?? pub1).slice(0, 600)).toBe(true)
    expect(pub1.createdProductsCount).toBe(4)
    expect(pub1.insertedOffersCount).toBe(5)

    // Check raw offers table: exception_category_id & exception_brand_id MUST be NULL on single-SKU offers,
    // known_options cleared when completely resolved, and loyalty_requirement NULL vs 'unknown' preserved
    const rawOffersRes = await client.query<Record<string, any>>(
      `SELECT source_offer_id, exception_category_id, exception_brand_id, known_options, loyalty_requirement
       FROM public.offers`
    )
    const rawBySrc = new Map(rawOffersRes.rows.map((r) => [r.source_offer_id, r]))
    const oilRaw = rawBySrc.get(computeStableSourceOfferId(oilOffer))!
    expect(oilRaw.exception_category_id).toBeNull()
    expect(oilRaw.exception_brand_id).toBeNull()
    expect(oilRaw.known_options).toEqual([])
    expect(oilRaw.loyalty_requirement).toBeNull() // missing -> NULL in offers, inherits parent 'not_required'
    expect(rawBySrc.get(computeStableSourceOfferId(pasteOffer))!.loyalty_requirement).toBe('unknown')
    expect(rawBySrc.get(computeStableSourceOfferId(wafraOffer))!.loyalty_requirement).toBe('required')

    // DB Constraint Trigger check: attempting to set exception_category_id on linked single-SKU offer fails!
    await expect(
      client.query(
        `UPDATE public.offers SET exception_category_id = $1::uuid WHERE source_offer_id = $2`,
        [catOilsUuid, computeStableSourceOfferId(oilOffer)]
      )
    ).rejects.toThrow(/OFFER_EXCEPTION_POLICY_VIOLATION/)

    // Check journal metadata & durable source_identity_correction on offer_product_associations
    const assocProv = await client.query<{ source_identity_correction: string | null }>(
      `SELECT source_identity_correction FROM public.offer_product_associations WHERE source_identity_correction IS NOT NULL`
    )
    expect(assocProv.rows[0]?.source_identity_correction).toBe('Printed 1.5L bottle in bonus twin pack')
    const journalAssoc = await client.query<{ metadata: Record<string, any> }>(
      `SELECT metadata FROM public.publication_journal_mutations WHERE table_name = 'offer_product_associations' AND mutation_type = 'insert' LIMIT 1`
    )
    expect(journalAssoc.rows[0]?.metadata?.resolutionBatchId).toBe('wpr-028-b1')

    // Check v_consumer_offers projections
    const viewRes = await client.query<Record<string, any>>(
      `SELECT id::text, source_offer_id, category_id::text, brand_id::text, brand_name_en,
              unit_price::float8 AS unit_price, unit_price_unit, comparison_tier,
              loyalty_requirement, location_scope, city_id, offer_price::float8 AS offer_price
       FROM public.v_consumer_offers`
    )
    const viewBySrc = new Map(viewRes.rows.map((r) => [r.source_offer_id, r]))

    const vOil = viewBySrc.get(computeStableSourceOfferId(oilOffer))!
    expect(vOil.category_id).toBe(catOilsUuid)
    expect(vOil.brand_name_en).toBe('Noor')
    expect(vOil.unit_price).toBeCloseTo(computeAuthoritativeUnitPricing(oilOffer as any, 34.99, false).unitPrice!, 4)
    expect(vOil.loyalty_requirement).toBe('not_required')
    expect(vOil.comparison_tier).toBe('confirmed_exact')

    // Explicitly 'unknown' loyalty stays 'unknown' (NEVER inherits 'not_required')
    const vPaste = viewBySrc.get(computeStableSourceOfferId(pasteOffer))!
    expect(vPaste.loyalty_requirement).toBe('unknown')
    expect(vPaste.unit_price).toBeCloseTo(10.6481, 3)

    // Provisional single product NEVER promoted to confirmed_exact even though moderation_status='clear'
    const vEggs = viewBySrc.get(computeStableSourceOfferId(eggProvisionalOffer))!
    expect(vEggs.comparison_tier).toBe('likely_same_product')

    // Heterogeneous bundle NEVER arbitrarily inherits member #1 category or brand when exception_* is NULL
    const vBundle = viewBySrc.get(computeStableSourceOfferId(mixedBundleOffer))!
    expect(vBundle.category_id).toBeNull()
    expect(vBundle.brand_id).toBeNull()
    expect(vBundle.comparison_tier).toBe('comparable_alternatives')

    // Product category correction automatically propagates to consumer view WITHOUT changing advertised price or unit_price!
    const wafraProdId = pub1.createdProductMap['NEW-028-WAFRA']
    await client.query(`UPDATE public.products SET category_id = $1::uuid WHERE id = $2::bigint`, [catDairyAltUuid, wafraProdId])
    const vWafraAfter = await client.query<{ category_id: string; offer_price: number; unit_price: number }>(
      `SELECT category_id::text, offer_price::float8 AS offer_price, unit_price::float8 AS unit_price
       FROM public.v_consumer_offers WHERE source_offer_id = $1`,
      [computeStableSourceOfferId(wafraOffer)]
    )
    expect(vWafraAfter.rows[0].category_id).toBe(catDairyAltUuid)
    expect(vWafraAfter.rows[0].offer_price).toBe(9)
    expect(vWafraAfter.rows[0].unit_price).toBeCloseTo(7.5, 4)

    // Moderation 'clear' must NOT imply confirmed_exact for provisional/disputed products
    await client.query(`UPDATE public.products SET moderation_status = 'disputed' WHERE id = $1::bigint`, [wafraProdId])
    const vWafraDisputed = await client.query<{ comparison_tier: string }>(
      `SELECT comparison_tier FROM public.v_consumer_offers WHERE source_offer_id = $1`,
      [computeStableSourceOfferId(wafraOffer)]
    )
    expect(vWafraDisputed.rows[0].comparison_tier).toBe('comparable_alternatives')
    await client.query(`UPDATE public.products SET moderation_status = 'clear' WHERE id = $1::bigint`, [wafraProdId])

    // Insert product_aliases and verify wprBatchExportService exports BOTH new products & aliases with zero silent loss
    const oilProdId = pub1.createdProductMap['NEW-028-OIL']
    await client.query(
      `INSERT INTO public.product_aliases (product_id, alias_text, language, source)
       VALUES ($1::bigint, 'Noor Oil Twin Pack', 'en', 'test_seed')`,
      [oilProdId]
    )
    const exportedCatalog = await loadActiveCatalogSnapshotFromDb(client)
    expect(exportedCatalog.products.some((p) => String(p.id) === String(oilProdId))).toBe(true)
    expect(exportedCatalog.aliases?.some((a) => String(a.product_id) === String(oilProdId) && a.alias_text === 'Noor Oil Twin Pack')).toBe(true)

    // Cycle 2: Second retailer reuses permanent Wafra Product ID -> 0 duplicate products created + Undo preserves reused product
    const wafraOffer2 = buildTestOffer({
      batchId: 'b-028-c2',
      leafletId: 'l-028-c2',
      sourceOfferId: 'wafra_sm2',
      supermarketId: sm2.id,
      supermarketName: sm2.name_en,
      titleEn: 'Wafra Macaroni 400g',
      titleAr: 'مكرونة وفرة ٤٠٠ جم',
      brandEn: 'Wafra',
      promoPrice: 3.25,
      eachSizeValue: 400,
      eachSizeUnit: 'g',
      innerPackCount: 1,
      saleUnitType: 'piece',
      cropPath: cropImg
    })
    const manifest2 = {
      batchId: 'b-028-c2',
      matchingDatabaseContext: 'DEVELOPMENT_TEST',
      wprSessionId: 'sess-028-2',
      wprResetGeneration: runtime.resetGeneration,
      wprCatalogEpochId: runtime.catalogEpochId,
      temporaryProducts: {},
      proposals: {
        [wafraOffer2.batchOfferKey]: {
          decision: 'existing',
          matchedProductId: String(wafraProdId),
          approvedCategoryId: catDairyAltUuid,
          approvedTaxonomyId: catDairyAlt.taxonomy_id,
          wprResolution: {
            resBatchId: 'wpr-028-b2',
            scope: 'single',
            coverage: 'complete',
            associationQuality: 'supported',
            exactIdentityCandidate: true,
            exactComparisonAllowed: true,
            approvedTaxonomyId: catDairyAlt.taxonomy_id,
            memberLinks: [
              {
                targetKind: 'existing',
                existingProductId: String(wafraProdId),
                approvedTaxonomyId: catDairyAlt.taxonomy_id,
                approvedCategoryId: catDairyAltUuid,
                quality: 'supported',
                exactIdentityCandidate: true
              }
            ]
          }
        } as any
      },
      summary: {}
    } as unknown as MatchingRunManifest

    const pub2 = await pubSvc.publishApprovedCatalogBatch({
      manifest: manifest2,
      offers: [wafraOffer2],
      context: 'DEVELOPMENT_TEST',
      operatorId: 'wpr007f_tester',
      pgClient: client,
      storageAdapter: storage,
      allowIsolatedTestDb: true,
      attemptJournalPath: path.join(tmpDir, 'journal-028-c2.json'),
      leafletMetadataById: {
        'l-028-c2': {
          leafletId: 'l-028-c2',
          sourceDocumentId: 'doc_l-028-c2',
          supermarketId: sm2.id,
          offerStartDate: '2026-12-01',
          offerEndDate: '2026-12-28',
          locationScope: 'national'
        }
      }
    })
    expect(pub2.success).toBe(true)
    expect(pub2.createdProductsCount).toBe(0)
    expect(pub2.reusedProductsCount).toBe(1)

    // Replay same Cycle 2 batch -> idempotent replay
    const pub2Replay = await pubSvc.publishApprovedCatalogBatch({
      manifest: manifest2,
      offers: [wafraOffer2],
      context: 'DEVELOPMENT_TEST',
      operatorId: 'wpr007f_tester',
      pgClient: client,
      storageAdapter: storage,
      allowIsolatedTestDb: true,
      attemptJournalPath: path.join(tmpDir, 'journal-028-c2.json'),
      leafletMetadataById: {
        'l-028-c2': {
          leafletId: 'l-028-c2',
          sourceDocumentId: 'doc_l-028-c2',
          supermarketId: sm2.id,
          offerStartDate: '2026-12-01',
          offerEndDate: '2026-12-28',
          locationScope: 'national'
        }
      }
    })
    expect(pub2Replay.success).toBe(true)
    expect(pub2Replay.idempotentReplay).toBe(true)

    // Role-based access check: anon & authenticated read consumer views & RPC, denied raw internal tables
    for (const roleName of ['anon', 'authenticated'] as const) {
      await db.exec('BEGIN')
      try {
        await db.exec(`SET LOCAL ROLE ${roleName}`)
        const roleViews = await db.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM public.v_consumer_offers`)
        expect(roleViews.rows[0].cnt).toBe(6)
        const roleCats = await db.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM public.v_consumer_categories`)
        expect(roleCats.rows[0].cnt).toBe(175)
        const roleRpc = await db.query<{ id: string }>(
          `SELECT id::text FROM public.get_consumer_offers_for_shopping_date('2026-12-10'::date, $1, NULL)`,
          [cityId]
        )
        expect(roleRpc.rows.length).toBeGreaterThanOrEqual(5)
        for (const tbl of ['offers', 'products', 'offer_sources', 'offer_product_associations', 'system_runtime_state']) {
          await db.exec('SAVEPOINT sp_denied')
          await expect(db.query(`SELECT count(*) FROM public.${tbl}`)).rejects.toThrow(/permission denied/i)
          await db.exec('ROLLBACK TO SAVEPOINT sp_denied')
        }
      } finally {
        await db.exec('ROLLBACK')
      }
    }

    // Undo Cycle 2 cleanly without deleting Cycle 1's reused Wafra Product
    const undoRes = await undoLastPublish({
      client,
      operatorId: 'wpr-007f-test',
      reason: 'Verify undo preserves reused catalog product',
      publishOperationId: pub2.publishOperationId!,
      storageAdapter: storage
    })
    expect(undoRes.success, JSON.stringify(undoRes)).toBe(true)
    const wafraStillThere = await client.query<{ id: string }>(`SELECT id::text FROM public.products WHERE id = $1::bigint`, [wafraProdId])
    expect(wafraStillThere.rows.length).toBe(1)
  })

  it('4. verifies retired pre-WPR legacy DB writers throw fail-closed and Migration 028 rollback cleanly restores 027', async () => {
    await expect(syncPreparedOffers({ rows: [], options: {} } as any)).rejects.toThrow(/RETIRED_LEGACY_DB_WRITER/)
    await expect(syncApprovedOffers('job')).rejects.toThrow(/RETIRED_LEGACY_DB_WRITER/)
    const draftRes = await publishStagedLeafletDraftToDb(tmpDir, { operatorConfirmedPublish: true })
    expect(draftRes.ok).toBe(false)
    expect(draftRes.errors.join(' ')).toMatch(/RETIRED_LEGACY_DB_WRITER/)
    await expect(approveCatalogProductCandidates({ operatorConfirmedIdentity: true, offerIds: ['o1'] })).rejects.toThrow(/RETIRED_LEGACY_DB_WRITER/)
    await expect(matchEntitiesForRows({ rows: [], options: {} } as any)).rejects.toThrow(/RETIRED_LEGACY_DB_WRITER/)
    await expect(matchOrCreateProduct({ productNameEn: 'Test', productNameAr: null })).rejects.toThrow(/RETIRED_LEGACY_DB_WRITER/)

    const rollbackEnv = await createIsolatedPost027Db(true)
    try {
      const rbSql = adaptSql(
        fs.readFileSync(path.join(DOCS_DIR, '028_wpr007f_final_schema_normalization_rollback.sql'), 'utf8')
      )
      await rollbackEnv.db.exec(rbSql)
      const readiness = await rollbackEnv.client.query<{ res: Record<string, any> }>(
        `SELECT public.check_wifran_schema_readiness() AS res`
      )
      expect(readiness.rows[0].res.schema_era).toBe('wpr_007d_cutover_027')
      expect(readiness.rows[0].res.has_current_quantity_fields).toBe(true)
    } finally {
      await rollbackEnv.db.close()
    }
  })

  it('5. undoes an initial 028 publication cleanly and preserves brands referenced by unaffected products, offers (exception_brand_id), or brand_aliases', async () => {
    const env = await createIsolatedPost027Db(true)
    const testTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wpr-007f-undo-'))
    try {
      const c = env.client
      const runtime = await loadSystemRuntimeState(c)
      const smRes = await c.query<{ id: string; name_en: string }>(
        `SELECT id::text, name_en FROM public.supermarkets ORDER BY name_en LIMIT 1`
      )
      const smId = smRes.rows[0].id
      const catRes = await c.query<{ id: string; taxonomy_id: string }>(
        `SELECT id::text, taxonomy_id FROM public.categories WHERE is_active = true AND taxonomy_id IS NOT NULL ORDER BY (taxonomy_id = 'dairy_milk') DESC LIMIT 1`
      )
      const cat = catRes.rows[0]
      const catId = cat.id
      const cropImg = makeTinyPng(testTmpDir, 'undo-crop.png')

      // Part A: Initial publication creating new brand, product, association, offer & offer_source -> clean undo
      const initOffer = buildTestOffer({
        batchId: 'b-028-undo-init',
        leafletId: 'l-028-undo-init',
        sourceOfferId: 'src-undo-init-1',
        supermarketId: smId,
        supermarketName: smRes.rows[0].name_en,
        titleEn: 'Almarai Fresh Milk 1L',
        titleAr: 'حليب المراعي طازج ١ لتر',
        brandEn: 'Almarai',
        promoPrice: 6.5,
        eachSizeValue: 1,
        eachSizeUnit: 'l',
        innerPackCount: 1,
        saleUnitType: 'piece',
        cropPath: cropImg
      })
      const initManifest = {
        batchId: 'b-028-undo-init',
        matchingDatabaseContext: 'DEVELOPMENT_TEST',
        wprSessionId: 'sess-028-undo-init',
        wprResetGeneration: runtime.resetGeneration,
        wprCatalogEpochId: runtime.catalogEpochId,
        temporaryProducts: {
          'NEW-028-UNDO-MILK': {
            temporaryId: 'NEW-028-UNDO-MILK',
            brandKey: 'almarai',
            brandNameEn: 'Almarai',
            brandNameAr: 'المراعي',
            productNameEn: 'Almarai Fresh Milk 1L',
            productNameAr: 'حليب المراعي طازج ١ لتر',
            eachSizeValue: 1,
            eachSizeUnit: 'l',
            innerPackCount: 1,
            saleUnitType: 'piece',
            operatorDecision: 'pending',
            wprIdentityType: 'packaged_product',
            wprIdentityQuality: 'supported',
            approvedCategoryId: catId,
            approvedTaxonomyId: cat.taxonomy_id,
            canonicalProductName: 'Almarai Fresh Milk 1L',
            normalizedBrand: 'almarai',
            sizeValue: 1,
            sizeUnit: 'l',
            packCount: 1,
            memberOfferKeys: [initOffer.batchOfferKey],
            status: 'approved'
          }
        },
        proposals: {
          [initOffer.batchOfferKey]: {
            decision: 'temporary',
            temporaryId: 'NEW-028-UNDO-MILK',
            approvedCategoryId: catId,
            approvedTaxonomyId: cat.taxonomy_id,
            wprResolution: {
              resBatchId: 'wpr-028-undo-init',
              scope: 'single',
              coverage: 'complete',
              associationQuality: 'supported',
              exactIdentityCandidate: true,
              exactComparisonAllowed: true,
              approvedTaxonomyId: cat.taxonomy_id,
              memberLinks: [
                {
                  targetKind: 'new',
                  reconciledTemporaryKey: 'NEW-028-UNDO-MILK',
                  approvedTaxonomyId: cat.taxonomy_id,
                  approvedCategoryId: catId,
                  quality: 'supported',
                  exactIdentityCandidate: true
                }
              ]
            }
          } as any
        },
        summary: {}
      } as unknown as MatchingRunManifest

      const pubSvc = new CatalogPublicationService(new VerifiedMatchCacheService(path.join(testTmpDir, 'vmc-undo.json')))
      const storage = createInMemoryStorageAdapter()
      const pubInit = await pubSvc.publishApprovedCatalogBatch({
        manifest: initManifest,
        offers: [initOffer],
        context: 'DEVELOPMENT_TEST',
        operatorId: 'wpr007f_undo_tester',
        pgClient: c,
        storageAdapter: storage,
        allowIsolatedTestDb: true,
        attemptJournalPath: path.join(testTmpDir, 'journal-028-undo-init.json'),
        leafletMetadataById: {
          'l-028-undo-init': {
            leafletId: 'l-028-undo-init',
            sourceDocumentId: 'doc_l-028-undo-init',
            supermarketId: smId,
            offerStartDate: '2026-12-01',
            offerEndDate: '2026-12-28',
            locationScope: 'national'
          }
        }
      })
      expect(pubInit.success, JSON.stringify((pubInit as any).errors ?? pubInit)).toBe(true)
      expect(pubInit.createdProductsCount).toBe(1)
      expect(pubInit.insertedOffersCount).toBe(1)

      const preUndoCounts = await c.query<{
        brands: number
        products: number
        assocs: number
        offers: number
        sources: number
      }>(`
        SELECT
          (SELECT count(*)::int FROM public.brands) AS brands,
          (SELECT count(*)::int FROM public.products) AS products,
          (SELECT count(*)::int FROM public.offer_product_associations) AS assocs,
          (SELECT count(*)::int FROM public.offers) AS offers,
          (SELECT count(*)::int FROM public.offer_sources) AS sources
      `)
      expect(preUndoCounts.rows[0]).toEqual({
        brands: 1,
        products: 1,
        assocs: 1,
        offers: 1,
        sources: 1
      })

      const undoInit = await undoLastPublish({
        client: c,
        operatorId: 'wpr-007f-test',
        reason: 'Undo initial Migration 028 publication creating brand, product, association, offer & source',
        publishOperationId: pubInit.publishOperationId!,
        storageAdapter: storage
      })
      expect(undoInit.success, JSON.stringify(undoInit)).toBe(true)

      const postUndoCounts = await c.query<{
        brands: number
        products: number
        assocs: number
        offers: number
        sources: number
      }>(`
        SELECT
          (SELECT count(*)::int FROM public.brands) AS brands,
          (SELECT count(*)::int FROM public.products) AS products,
          (SELECT count(*)::int FROM public.offer_product_associations) AS assocs,
          (SELECT count(*)::int FROM public.offers) AS offers,
          (SELECT count(*)::int FROM public.offer_sources) AS sources
      `)
      expect(postUndoCounts.rows[0]).toEqual({
        brands: 0,
        products: 0,
        assocs: 0,
        offers: 0,
        sources: 0
      })

      // Part B: Verify undo preserves brands referenced by unaffected products, offers (exception_brand_id), or brand_aliases
      const bProd = '11111111-1111-4111-8111-111111111101'
      const bOffer = '11111111-1111-4111-8111-111111111102'
      const bAlias = '11111111-1111-4111-8111-111111111103'
      const bUnref = '11111111-1111-4111-8111-111111111104'

      await c.query(
        `INSERT INTO public.brands (id, name_en, name_ar, slug, normalized_key, is_active) VALUES
          ($1, 'KeepProdBrand', 'علامة منتج', 'keepprodbrand', 'keepprodbrand', true),
          ($2, 'KeepOfferBrand', 'علامة عرض', 'keepofferbrand', 'keepofferbrand', true),
          ($3, 'KeepAliasBrand', 'علامة اسم بديل', 'keepaliasbrand', 'keepaliasbrand', true),
          ($4, 'DeleteUnrefBrand', 'علامة غير مستخدمة', 'deleteunrefbrand', 'deleteunrefbrand', true)`,
        [bProd, bOffer, bAlias, bUnref]
      )

      const op1Id = '44444444-4444-4444-8444-444444444401'
      const src1Id = '22222222-2222-4222-8222-222222222201'
      const offer1Id = '33333333-3333-4333-8333-333333333301'
      await c.query(
        `INSERT INTO public.offer_sources (id, supermarket_id, source_document_id, pdf_sha256, offer_start_date, offer_end_date, location_scope)
         VALUES ($1, $2::uuid, 'doc_op1', 'sha_op1', '2026-12-01', '2026-12-28', 'national')`,
        [src1Id, smId]
      )
      await c.query(
        `INSERT INTO public.offers (id, source_offer_id, source_id, title_en, offer_price, price_basis, exception_category_id, exception_brand_id, assortment_status)
         VALUES ($1, 'src-op1-1', $2::uuid, 'Op1 Offer', 10.00, 'per_item', $3::uuid, $4::uuid, 'single_unresolved')`,
        [offer1Id, src1Id, catId, bUnref]
      )
      await c.query(
        `INSERT INTO public.publication_operations (
          publish_operation_id, idempotency_key, payload_fingerprint, target_project_ref, environment_context,
          batch_id, source_document_ids, operator_id, status, requested_offers_count, inserted_offers_count,
          updated_offers_count, undo_eligible, started_at, completed_at
        ) VALUES ($1::uuid, $1::text, 'fp-1', 'isolated-pglite', 'DEVELOPMENT_TEST', 'b-1', '["doc_op1"]'::jsonb, 'tester', 'completed', 1, 1, 0, true, now() - interval '10 seconds', now() - interval '5 seconds')`,
        [op1Id]
      )
      await c.query(
        `INSERT INTO public.publication_journal_mutations (publish_operation_id, sequence_no, table_name, record_pk, mutation_type, reused_existing)
         VALUES
           ($1, 1, 'brands', $2, 'insert', false),
           ($1, 2, 'brands', $3, 'insert', false),
           ($1, 3, 'brands', $4, 'insert', false),
           ($1, 4, 'brands', $5, 'insert', false),
           ($1, 5, 'offer_sources', $6, 'insert', false),
           ($1, 6, 'offers', $7, 'insert', false)`,
        [op1Id, bProd, bOffer, bAlias, bUnref, src1Id, offer1Id]
      )

      // External unaffected references created outside op1Id:
      await c.query(
        `INSERT INTO public.products (name_en, brand_id, category_id, identity_type, identity_quality, moderation_status)
         VALUES ('Unaffected Prod', $1::uuid, $2::uuid, 'packaged_product', 'supported', 'clear')`,
        [bProd, catId]
      )
      const srcExtId = '22222222-2222-4222-8222-222222222202'
      await c.query(
        `INSERT INTO public.offer_sources (id, supermarket_id, source_document_id, pdf_sha256, offer_start_date, offer_end_date, location_scope)
         VALUES ($1, $2::uuid, 'doc_ext', 'sha_ext', '2026-12-01', '2026-12-28', 'national')`,
        [srcExtId, smId]
      )
      await c.query(
        `INSERT INTO public.offers (id, source_offer_id, source_id, title_en, offer_price, price_basis, exception_category_id, exception_brand_id, assortment_status)
         VALUES ('33333333-3333-4333-8333-333333333302', 'src-ext-1', $1::uuid, 'Unaffected Exception Offer', 15.00, 'per_item', $2::uuid, $3::uuid, 'single_unresolved')`,
        [srcExtId, catId, bOffer]
      )
      await c.query(
        `INSERT INTO public.brand_aliases (brand_id, alias_text, normalized_alias_key, language, source)
         VALUES ($1::uuid, 'Keep Alias Text', 'keep_alias_text', 'en', 'operator')`,
        [bAlias]
      )

      const undoRes = await undoLastPublish({
        client: c,
        operatorId: 'wpr-007f-test',
        reason: 'Verify brand preservation across products, exception_brand_id offers, and brand_aliases',
        publishOperationId: op1Id
      })
      expect(undoRes.success, JSON.stringify(undoRes)).toBe(true)

      const remainingBrands = await c.query<{ id: string }>(`SELECT id::text FROM public.brands ORDER BY name_en`)
      const remainingIds = remainingBrands.rows.map((r) => r.id)
      expect(remainingIds).toContain(bProd)
      expect(remainingIds).toContain(bOffer)
      expect(remainingIds).toContain(bAlias)
      expect(remainingIds).not.toContain(bUnref)
    } finally {
      fs.rmSync(testTmpDir, { recursive: true, force: true })
      await env.db.close()
    }
  })
})
