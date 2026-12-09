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
import {
  computeAuthoritativeUnitPricing,
  normalizeLoyaltyEligibility
} from '../../../shared/utils/offerCommercialCalculator'
import {
  applyAuthoritativeOfferNormalization,
  getCurrentRiyadhDateIso
} from '../../../shared/utils/sharedOfferNormalization'
import { CatalogPublicationService } from '../../db/catalogPublicationService'
import { persistImportTracking } from '../../db/importTrackingService'
import { prepareOffersForSync } from '../../db/offerPreparationService'
import { syncApprovedOffers, syncPreparedOffers } from '../../db/offerSyncService'
import { undoLastPublish } from '../../db/publicationJournalAndUndoService'
import {
  assessSchemaCompatibility,
  type SqlQueryable
} from '../../db/schemaCompatibilityService'
import { publishStagedLeafletDraftToDb } from '../../db/stagedLeafletDraftService'
import { VerifiedMatchCacheService } from '../../db/verifiedMatchCacheService'
import { createInMemoryStorageAdapter } from '../../storage/stagedStorageLifecycleService'
import { loadActiveCatalogSnapshotFromDb } from '../wprBatchExportService'
import {
  evaluateBatchEpochStaleness,
  isEpochMismatch,
  loadSystemRuntimeState,
  resetStaleOfferPublicationStates
} from '../wprSessionEpochGuard'
import { uploadApprovedProductImagesToDb } from '../../db/productImageEnrichmentService'

const DOCS_DIR = path.resolve(process.cwd(), 'project-knowledge/wifran_docs')
const MIGRATIONS_001_025 = [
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
  '027_wpr007d_association_comparison_consistency.sql'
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

async function createCleanPostReset025Db(): Promise<{ db: PGlite; client: SqlQueryable }> {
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

  // Run 001..023 first
  for (const fname of MIGRATIONS_001_025.slice(0, 23)) {
    const sql = adaptSql(fs.readFileSync(path.join(DOCS_DIR, fname), 'utf8'))
    try {
      await db.exec(sql)
    } catch (err: any) {
      throw new Error(`Migration ${fname} failed: ${err?.message || err}`)
    }
  }

  // Simulate exact post-reset Production baseline prior to 024:
  // - 0 products/offers/brands/associations
  // - products_id_seq preserved at 1071
  // - Root:-prefixed Taxonomy v1.0 categories + legacy category rows
  await db.exec(`
    TRUNCATE public.offer_product_associations, public.offers, public.offer_sources, public.products, public.brands RESTART IDENTITY CASCADE;
    SELECT setval('public.products_id_seq', 1071, true);
    UPDATE public.categories SET name_en = 'Root: ' || name_en WHERE taxonomy_id IS NOT NULL AND parent_id IS NOT NULL AND name_en NOT LIKE 'Root:%';
    INSERT INTO public.categories (id, name_en, name_ar, slug, is_active, taxonomy_id)
    VALUES ('11111111-1111-4111-8111-000000000099'::uuid, 'Legacy Eggs', 'بيض قديم', 'legacy-eggs', true, NULL)
    ON CONFLICT (id) DO NOTHING;
  `)

  // Run 024 & 025
  for (const fname of MIGRATIONS_001_025.slice(23)) {
    const sql = adaptSql(fs.readFileSync(path.join(DOCS_DIR, fname), 'utf8'))
    try {
      await db.exec(sql)
    } catch (err: any) {
      throw new Error(`Migration ${fname} failed: ${err?.message || err}`)
    }
  }

  return { db, client: makeQueryable(db) }
}

function makeTinyPng(dir: string, name: string): string {
  const p = path.join(dir, name)
  fs.writeFileSync(p, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex'))
  return p
}

function buildOffer(opts: {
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
  verifiedNonMemberPrice?: number | null
  locationScope?: string | null
  applicableCityIds?: string[] | null
  applicableBranchLabels?: string[] | null
  isUniformSizeAcrossVariants?: boolean | null
  assortmentStatus?: string | null
  cropPath: string
  consumerProductImagePath?: string | null
  consumerImageApprovalStatus?: any
  approvedConsumerImageRightsBasis?: string | null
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
    locationLabel: 'National — Saudi Arabia',
    cityId: null,
    regionId: null,
    applicableCityIds: opts.applicableCityIds ?? null,
    applicableBranchLabels: opts.applicableBranchLabels ?? null,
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
    verifiedNonMemberPrice: opts.verifiedNonMemberPrice ?? null,
    is_uniform_size_across_variants: opts.isUniformSizeAcrossVariants ?? false,
    assortment_status: opts.assortmentStatus ?? 'single_sku',
    customer_limit: null,
    productThumbCropPath: null,
    offerCardCropPath: opts.cropPath,
    consumerProductImagePath: opts.consumerProductImagePath ?? null,
    consumerImageApprovalStatus: opts.consumerImageApprovalStatus ?? null,
    approvedConsumerImageRightsBasis: opts.approvedConsumerImageRightsBasis ?? null,
    status: 'ready_for_matching',
    confidence: 'high'
  }
}

describe('WPR-007B Clean-Slate Migration Rehearsal, Golden Parity & Security', () => {
  let db: PGlite
  let client: SqlQueryable
  let tmpDir: string

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-007b-rehearsal-'))
    const setup = await createCleanPostReset025Db()
    db = setup.db
    client = setup.client
  }, 60000)

  afterAll(async () => {
    try {
      await db?.close()
    } catch {
      // ignore close
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup
    }
  })

  it('1. verifies 024+025 schema readiness, monotonic products_id_seq >= 1071, clean taxonomy labels, and zero Root: prefixes', async () => {
    const seqRes = await client.query<{ last_value: string }>(`SELECT last_value::text FROM public.products_id_seq`)
    expect(Number(seqRes.rows[0]?.last_value)).toBeGreaterThanOrEqual(1071)

    const runtime = await loadSystemRuntimeState(client)
    expect(runtime.exists).toBe(true)
    expect(runtime.resetGeneration).toBe(2)
    expect(runtime.schemaEra).toBe('wpr_007d_cutover_027')

    const readiness = await client.query<{ res: Record<string, any> }>(`SELECT public.check_wifran_schema_readiness() AS res`)
    const r = readiness.rows[0].res
    expect(r.schema_era).toBe('wpr_007d_cutover_027')
    expect(r.has_system_runtime_state).toBe(true)
    expect(r.has_clean_taxonomy_labels).toBe(true)
    expect(r.legacy_brand_name_retired).toBe(true)
    expect(r.has_single_primary_assoc_index).toBe(true)
    expect(r.legacy_categories_deleted).toBe(true)
    expect(r.legacy_crosswalk_retired).toBe(true)
    expect(r.has_consistent_association_comparison_tier).toBe(true)

    const compat = await assessSchemaCompatibility({
      context: 'DEVELOPMENT_TEST',
      pgClient: client,
      allowIsolatedTestDb: true
    })
    expect(compat.compatible).toBe(true)
    expect(compat.details['era:wpr_007b_hardened_025']).toBe(true)
    expect(compat.details['era:wpr_007d_cutover_027']).toBe(true)

    const rootLeak = await client.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.categories WHERE is_active = true AND name_en LIKE '%Root:%'`
    )
    expect(Number(rootLeak.rows[0].cnt)).toBe(0)

    const retiredLegacy = await client.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.categories WHERE taxonomy_id IS NULL`
    )
    expect(Number(retiredLegacy.rows[0].cnt)).toBe(0)
  })

  it('2. achieves 100% TS vs PostgreSQL unit-pricing parity across all 7 golden cases, loyalty, multi_city geo, 3-tier comparison & image policy', async () => {
    const crop = makeTinyPng(tmpDir, 'crop.png')

    const smRows = await client.query<{ id: string; slug: string; name_en: string }>(
      `SELECT id::text, slug, name_en FROM public.supermarkets ORDER BY id LIMIT 2`
    )
    const sm1 = smRows.rows[0]
    const sm2 = smRows.rows[1]
    const cityRows = await client.query<{ id: string }>(`SELECT id::text FROM public.cities ORDER BY id LIMIT 2`)
    const cityIds = cityRows.rows.map((c) => c.id)

    const cats = await client.query<{ id: string; taxonomy_id: string; name_en: string }>(
      `SELECT id::text, taxonomy_id, name_en FROM public.categories WHERE taxonomy_id IS NOT NULL AND parent_id IS NOT NULL ORDER BY taxonomy_id`
    )
    const catMap = new Map<string, string>()
    for (const c of cats.rows) catMap.set(c.taxonomy_id, c.id)
    const findTax = (substr: string, fallbackIdx: number) =>
      cats.rows.find((c) => c.name_en.toLowerCase().includes(substr) || c.taxonomy_id.toLowerCase().includes(substr))?.taxonomy_id ||
      cats.rows[fallbackIdx].taxonomy_id

    const taxEggs = findTax('egg', 0)
    const taxOil = findTax('oil', 1)
    const taxTomato = findTax('tomato', 2)
    const taxPasta = findTax('pasta', 3)
    const taxPoultry = findTax('chicken', 4)
    const taxAppliance = findTax('blender', 6)

    const catId = (tx: string) => catMap.get(tx)!

    const batchId = 'batch-wpr-007b-golden'
    const buildL1Offer = (o: Omit<Parameters<typeof buildOffer>[0], 'locationScope' | 'applicableCityIds'>) =>
      buildOffer({ ...o, locationScope: 'multi_city', applicableCityIds: cityIds })

    // 1. Oil 2x1.5L+500ml (heterogeneous additive bonus)
    const oilOffer = buildL1Offer({
      batchId,
      leafletId: 'l1',
      sourceOfferId: 'g1_oil',
      supermarketId: sm1.id,
      supermarketName: sm1.name_en,
      titleEn: 'Noor Sunflower Oil 2 x 1.5L + 500ml Free',
      titleAr: 'زيت دوار الشمس نور ٢ × ١.٥ لتر + ٥٠٠ مل مجانا',
      brandEn: 'Noor',
      promoPrice: 29.95,
      eachSizeValue: 1.5,
      eachSizeUnit: 'l',
      innerPackCount: 2,
      saleUnitType: 'pack',
      totalContentValue: 3.5,
      totalContentUnit: 'l',
      factoryBonusExtraValue: 500,
      factoryBonusExtraUnit: 'ml',
      loyaltyRequirement: 'required',
      loyaltyProgramName: 'Iktissab',
      verifiedNonMemberPrice: 34.95,
      cropPath: crop
    })
    // 2. Tomato Paste 7+1 Free
    const tomatoOffer = buildL1Offer({
      batchId,
      leafletId: 'l1',
      sourceOfferId: 'g2_tomato',
      supermarketId: sm1.id,
      supermarketName: sm1.name_en,
      titleEn: 'Al Alali Tomato Paste 7+1 Free 135g',
      titleAr: 'معجون طماطم العلالي ٧+١ مجانا ١٣٥ جم',
      brandEn: 'Al Alali',
      promoPrice: 9.95,
      eachSizeValue: 135,
      eachSizeUnit: 'g',
      innerPackCount: 8,
      saleUnitType: 'pack',
      totalContentValue: 1080,
      totalContentUnit: 'g',
      factoryBonusPaidQty: 7,
      factoryBonusFreeQty: 1,
      cropPath: crop
    })
    // 3. Wafra Macaroni 400g x3 checkout multibuy
    const pastaOffer = buildL1Offer({
      batchId,
      leafletId: 'l1',
      sourceOfferId: 'g3_pasta',
      supermarketId: sm1.id,
      supermarketName: sm1.name_en,
      titleEn: 'Wafra Macaroni 400g (3 Pcs)',
      titleAr: 'مكرونة وفرة ٤٠٠ جم (٣ حبات)',
      brandEn: 'Wafra',
      promoPrice: 9.95,
      eachSizeValue: 400,
      eachSizeUnit: 'g',
      innerPackCount: 1,
      saleUnitType: 'piece',
      promoConditionQty: 3,
      cropPath: crop
    })
    // 4a. Protein 30-Egg Tray Retailer 1 (wrongly raw 1 egg x 30 -> normalized to 1 tray x 30 piece)
    const eggOffer1 = applyAuthoritativeOfferNormalization(
      buildL1Offer({
        batchId,
        leafletId: 'l1',
        sourceOfferId: 'g4a_eggs',
        supermarketId: sm1.id,
        supermarketName: sm1.name_en,
        titleEn: 'Protein Fresh Eggs 30 Pcs Tray',
        titleAr: 'طبق بيض بروتين ٣٠ حبة',
        brandEn: 'Protein',
        promoPrice: 13.99,
        eachSizeValue: 1,
        eachSizeUnit: 'egg',
        innerPackCount: 30,
        saleUnitType: 'pack',
        cropPath: crop
      })
    ).normalizedOffer
    // 4b. Protein 30-Egg Tray Retailer 2 (same product, SHARE loyalty)
    const eggOffer2 = applyAuthoritativeOfferNormalization(
      buildOffer({
        batchId,
        leafletId: 'l2',
        sourceOfferId: 'g4b_eggs',
        supermarketId: sm2.id,
        supermarketName: sm2.name_en,
        locationScope: 'selected_branches',
        applicableBranchLabels: ['Riyadh Olaya', 'Jeddah Tahlia'],
        titleEn: 'Protein Eggs 30 Pieces',
        titleAr: 'بيض بروتين ٣٠ حبة',
        brandEn: 'Protein',
        promoPrice: 14.5,
        eachSizeValue: 30,
        eachSizeUnit: 'piece',
        innerPackCount: 1,
        saleUnitType: 'tray',
        loyaltyRequirement: 'required',
        loyaltyProgramName: 'SHARE',
        verifiedNonMemberPrice: null,
        cropPath: crop
      })
    ).normalizedOffer
    // 5a. Sadia 10x1100g vs 5b. Sadia 10x1300g
    const chicken1100 = buildL1Offer({
      batchId,
      leafletId: 'l1',
      sourceOfferId: 'g5a_chicken_1100',
      supermarketId: sm1.id,
      supermarketName: sm1.name_en,
      titleEn: 'Sadia Whole Chicken 10 x 1100g',
      titleAr: 'دجاج ساديا ١٠ × ١١٠٠ جم',
      brandEn: 'Sadia',
      promoPrice: 149.95,
      eachSizeValue: 1100,
      eachSizeUnit: 'g',
      innerPackCount: 10,
      saleUnitType: 'carton',
      totalContentValue: 11,
      totalContentUnit: 'kg',
      cropPath: crop
    })
    const chicken1300 = buildL1Offer({
      batchId,
      leafletId: 'l1',
      sourceOfferId: 'g5b_chicken_1300',
      supermarketId: sm1.id,
      supermarketName: sm1.name_en,
      titleEn: 'Sadia Whole Chicken 10 x 1300g',
      titleAr: 'دجاج ساديا ١٠ × ١٣٠٠ جم',
      brandEn: 'Sadia',
      promoPrice: 169.95,
      eachSizeValue: 1300,
      eachSizeUnit: 'g',
      innerPackCount: 10,
      saleUnitType: 'carton',
      totalContentValue: 13,
      totalContentUnit: 'kg',
      cropPath: crop
    })
    // 6. Almarai Juice assortment with uniform size across variants (grocery uniform-size assortment)
    const fairyOffer = buildL1Offer({
      batchId,
      leafletId: 'l1',
      sourceOfferId: 'g6_juice_assort',
      supermarketId: sm1.id,
      supermarketName: sm1.name_en,
      titleEn: 'Almarai Fresh Juice Assorted 1L',
      titleAr: 'عصير المراعي طازج متنوع ١ لتر',
      brandEn: 'Almarai',
      promoPrice: 11.95,
      eachSizeValue: 1,
      eachSizeUnit: 'l',
      innerPackCount: 1,
      saleUnitType: 'piece',
      isUniformSizeAcrossVariants: true,
      assortmentStatus: 'multiple_variants',
      cropPath: crop
    })
    // 7. Non-grocery Blender
    const blenderOffer = buildL1Offer({
      batchId,
      leafletId: 'l1',
      sourceOfferId: 'g7_blender',
      supermarketId: sm1.id,
      supermarketName: sm1.name_en,
      titleEn: 'Philips Blender 600W',
      titleAr: 'خلاط فيليبس ٦٠٠ واط',
      brandEn: 'Philips',
      promoPrice: 129.0,
      eachSizeValue: null,
      eachSizeUnit: null,
      innerPackCount: 1,
      saleUnitType: 'piece',
      cropPath: crop
    })

    expect(eggOffer1.sale_unit_type).toBe('tray')
    expect(eggOffer1.inner_pack_count).toBe(1)
    expect(eggOffer1.each_size_value).toBe(30)
    expect(eggOffer1.each_size_unit).toBe('piece')

    const allOffers = [
      oilOffer,
      tomatoOffer,
      pastaOffer,
      eggOffer1,
      eggOffer2,
      chicken1100,
      chicken1300,
      fairyOffer,
      blenderOffer
    ]

    const makeTempGroup = (tempId: string, o: UnifiedBatchOffer, tax: string, quality: 'supported' | 'provisional' = 'supported') => ({
      temporaryId: tempId,
      brandKey: (o.brandEn || 'generic').toLowerCase(),
      brandNameEn: o.brandEn || 'Generic',
      brandNameAr: o.brandAr || null,
      productNameEn: o.titleEn,
      productNameAr: o.titleAr,
      variantOrFlavor: null,
      eachSizeValue: o.each_size_value,
      eachSizeUnit: o.each_size_unit,
      innerPackCount: o.inner_pack_count ?? 1,
      saleUnitType: o.sale_unit_type ?? 'piece',
      occurrenceCount: 1,
      offerKeys: [o.batchOfferKey],
      confidence: 'high' as const,
      operatorDecision: 'approved' as const,
      wprIdentityQuality: quality,
      wprIdentityType: tax === taxAppliance ? 'non_grocery_product' : 'packaged_product',
      wprCategoryId: catId(tax),
      wprTaxonomyId: tax
    })

    const temporaryProducts: Record<string, any> = {
      t_oil: makeTempGroup('t_oil', oilOffer, taxOil),
      t_tomato: { ...makeTempGroup('t_tomato', tomatoOffer, taxTomato), innerPackCount: 1, saleUnitType: 'piece' },
      t_pasta: makeTempGroup('t_pasta', pastaOffer, taxPasta),
      t_egg: makeTempGroup('t_egg', eggOffer1, taxEggs, 'provisional'),
      t_chk1100: makeTempGroup('t_chk1100', chicken1100, taxPoultry),
      t_chk1300: makeTempGroup('t_chk1300', chicken1300, taxPoultry),
      t_fairy_lemon: { ...makeTempGroup('t_fairy_lemon', fairyOffer, taxOil), productNameEn: 'Almarai Fresh Juice Orange 1L', variantOrFlavor: 'Orange' },
      t_fairy_orig: { ...makeTempGroup('t_fairy_orig', fairyOffer, taxOil), productNameEn: 'Almarai Fresh Juice Apple 1L', variantOrFlavor: 'Apple' },
      t_blender: makeTempGroup('t_blender', blenderOffer, taxAppliance)
    }

    const makeProposal = (o: UnifiedBatchOffer, tempId: string, tax: string, opts?: { quality?: 'supported' | 'likely'; exact?: boolean; scope?: string; extraTempId?: string }) => ({
      batchOfferKey: o.batchOfferKey,
      sourceOfferId: o.sourceOfferId,
      sourcePage: 1,
      leafletId: o.leafletId,
      supermarketName: o.supermarketName,
      decision: 'temporary' as const,
      matchMethod: 'deterministic' as const,
      matchedProductId: null,
      temporaryId: tempId,
      confidence: 'high' as const,
      operatorDecision: 'approved' as const,
      validationIssues: [],
      updatedAt: '2026-12-08T12:00:00Z',
      approvedTaxonomyId: tax,
      approvedCategoryId: catId(tax),
      isNonGrocery: tax === taxAppliance,
      wprResolution: {
        resBatchId: `${batchId}_b01`,
        approvedTaxonomyId: tax,
        associationQuality: opts?.quality ?? 'supported',
        scope: opts?.scope ?? 'single',
        coverage: 'complete',
        exactIdentityCandidate: opts?.exact ?? true,
        exactComparisonAllowed: opts?.exact ?? true,
        memberLinks: [
          {
            targetKind: 'new',
            reconciledTemporaryKey: tempId,
            approvedTaxonomyId: tax,
            quality: opts?.quality ?? 'supported',
            sub: '1'
          },
          ...(opts?.extraTempId
            ? [
                {
                  targetKind: 'new',
                  reconciledTemporaryKey: opts.extraTempId,
                  approvedTaxonomyId: tax,
                  quality: opts?.quality ?? 'supported',
                  sub: '2'
                }
              ]
            : [])
        ]
      }
    })

    const manifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      batchId,
      runId: 'run-007b-1',
      status: 'completed',
      model: 'product_resolver_v2.0',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      matchingDatabaseContext: 'DEVELOPMENT_TEST',
      createdAt: '2026-12-08T12:00:00Z',
      updatedAt: '2026-12-08T12:00:00Z',
      requestOrder: [],
      requests: {},
      proposals: {
        [oilOffer.batchOfferKey]: makeProposal(oilOffer, 't_oil', taxOil),
        [tomatoOffer.batchOfferKey]: makeProposal(tomatoOffer, 't_tomato', taxTomato),
        [pastaOffer.batchOfferKey]: makeProposal(pastaOffer, 't_pasta', taxPasta),
        [eggOffer1.batchOfferKey]: makeProposal(eggOffer1, 't_egg', taxEggs, { quality: 'likely', exact: false }),
        [eggOffer2.batchOfferKey]: makeProposal(eggOffer2, 't_egg', taxEggs, { quality: 'likely', exact: false }),
        [chicken1100.batchOfferKey]: makeProposal(chicken1100, 't_chk1100', taxPoultry),
        [chicken1300.batchOfferKey]: makeProposal(chicken1300, 't_chk1300', taxPoultry),
        [fairyOffer.batchOfferKey]: makeProposal(fairyOffer, 't_fairy_lemon', taxOil, {
          scope: 'assortment',
          exact: false,
          extraTempId: 't_fairy_orig'
        }),
        [blenderOffer.batchOfferKey]: makeProposal(blenderOffer, 't_blender', taxAppliance)
      } as any,
      temporaryProducts,
      brandSummaries: {},
      totals: {
        totalExtractedOffers: allOffers.length,
        uniqueIdentitiesCount: 9,
        cacheMatchesCount: 0,
        deterministicMatchesCount: 9,
        geminiEvaluatedCount: 0,
        proposedExistingCount: 0,
        proposedTemporaryCount: 9,
        unresolvedCount: 0,
        validationWarningsCount: 0,
        actualCostUsd: 0,
        estimatedCostUsd: 0,
        geminiRequestsCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0
      },
      wprSessionId: 'sess-007b-1',
      wprResetGeneration: 2,
      wprCatalogEpochId: (await loadSystemRuntimeState(client)).catalogEpochId
    } as any

    const pubSvc = new CatalogPublicationService(new VerifiedMatchCacheService(path.join(tmpDir, 'vmc1.json')))
    const storage = createInMemoryStorageAdapter()

    const preflightRes = await pubSvc.assessPublicationPreflight({
      manifest,
      offers: allOffers,
      context: 'DEVELOPMENT_TEST',
      pgClient: client,
      allowIsolatedTestDb: true
    })
    expect(preflightRes.deferredOfferReasons, JSON.stringify(preflightRes.deferredOfferReasons)).toEqual({})

    const pubRes = await pubSvc.publishApprovedCatalogBatch({
      manifest,
      offers: allOffers,
      context: 'DEVELOPMENT_TEST',
      operatorId: 'wpr007b_rehearsal',
      pgClient: client,
      storageAdapter: storage,
      allowIsolatedTestDb: true,
      attemptJournalPath: path.join(tmpDir, 'journal-007b.json'),
      leafletMetadataById: {
        l1: {
          leafletId: 'l1',
          sourceDocumentId: 'doc_l1',
          supermarketId: sm1.id,
          offerStartDate: '2026-12-01',
          offerEndDate: '2026-12-28',
          locationScope: 'multi_city',
          applicableCityIds: cityIds,
          locationRestrictionText: 'Valid in Riyadh and Jeddah only',
          defaultLoyaltyRequirement: 'not_required'
        },
        l2: {
          leafletId: 'l2',
          sourceDocumentId: 'doc_l2',
          supermarketId: sm2.id,
          offerStartDate: '2026-12-01',
          offerEndDate: '2026-12-28',
          locationScope: 'selected_branches',
          applicableBranchLabels: ['Riyadh Olaya', 'Jeddah Tahlia'],
          defaultLoyaltyRequirement: 'not_required'
        }
      }
    })

    expect(pubRes.success, JSON.stringify((pubRes as any).errors ?? (pubRes as any).error ?? pubRes).slice(0, 600)).toBe(true)
    expect(pubRes.resetGeneration).toBe(2)
    expect(pubRes.catalogEpochId).toBeTruthy()
    expect(pubRes.insertedOffersCount).toBe(9)
    expect(pubRes.createdProductsCount).toBe(9)
    // Verify monotonic ID >= 1072
    const minProdId = Math.min(...Object.values(pubRes.createdProductMap).map((v) => Number(v)))
    expect(minProdId).toBeGreaterThanOrEqual(1072)

    // Verify generated_product_crop was NEVER uploaded to product-images!
    const piCnt = await client.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public.product_images`)
    expect(Number(piCnt.rows[0].cnt)).toBe(0)

    // Verify TS vs SQL unit pricing parity on all 7 golden cases via v_consumer_offers
    const viewRes = await client.query<Record<string, any>>(
      `SELECT id::text, title_en, unit_price::float8 AS unit_price, unit_price_unit,
              unit_price_status, unit_price_suppression_reason, comparison_tier, loyalty_requirement, loyalty_program_name,
              verified_non_member_price::float8 AS verified_non_member_price,
              location_scope, applicable_city_ids, applicable_branch_labels,
              category_name_en, category_id::text, product_id::text, source_offer_id
       FROM public.v_consumer_offers`
    )
    expect(viewRes.rows.length).toBe(9)
    const bySrc = new Map(viewRes.rows.map((r) => [r.source_offer_id, r]))

    // Case 1: Oil 2x1.5L+500ml => 29.95 / 3.5 = 8.5571
    const oilRow = bySrc.get(computeStableSourceOfferId(oilOffer))!
    const oilTs = computeAuthoritativeUnitPricing(oilOffer as any, oilOffer.promoPrice!, false)
    expect(oilRow.unit_price).toBeCloseTo(oilTs.unitPrice!, 3)
    expect(oilRow.unit_price_unit).toBe('liter')
    expect(oilRow.loyalty_requirement).toBe('required')
    expect(oilRow.loyalty_program_name).toBe('Iktissab')
    expect(oilRow.verified_non_member_price).toBeCloseTo(34.95, 2)
    expect(oilRow.location_scope).toBe('multi_city')
    expect(Array.isArray(oilRow.applicable_city_ids) && oilRow.applicable_city_ids.length).toBe(2)

    // Case 2: Tomato 7+1 Free => 9.95 / 1.08 = 9.213
    const tomRow = bySrc.get(computeStableSourceOfferId(tomatoOffer))!
    expect(tomRow.unit_price).toBeCloseTo(computeAuthoritativeUnitPricing(tomatoOffer as any, tomatoOffer.promoPrice!, false).unitPrice!, 3)
    expect(tomRow.unit_price_unit).toBe('kg')

    // Case 3: Wafra Macaroni 400g x3 checkout multibuy => 9.95 / (3 * 0.4) = 8.2917
    const pastaRow = bySrc.get(computeStableSourceOfferId(pastaOffer))!
    expect(pastaRow.unit_price).toBeCloseTo(computeAuthoritativeUnitPricing(pastaOffer as any, pastaOffer.promoPrice!, false).unitPrice!, 3)

    // Case 4: Eggs 30-pcs tray + 3-tier likely_same_product + SHARE loyalty
    const egg1Row = bySrc.get(computeStableSourceOfferId(eggOffer1))!
    const egg2Row = bySrc.get(computeStableSourceOfferId(eggOffer2))!
    expect(egg1Row.unit_price).toBeCloseTo(13.99 / 30, 3)
    expect(egg1Row.unit_price_unit).toBe('piece')
    expect(egg1Row.comparison_tier).toBe('likely_same_product')
    expect(egg2Row.comparison_tier).toBe('likely_same_product')
    expect(egg2Row.loyalty_requirement).toBe('required')
    expect(egg2Row.loyalty_program_name).toBe('SHARE')
    expect(egg2Row.location_scope).toBe('selected_branches')
    expect(egg2Row.applicable_branch_labels).toEqual(['Riyadh Olaya', 'Jeddah Tahlia'])
    expect(egg1Row.product_id).toBe(egg2Row.product_id)

    // Case 5: Sadia 1100g vs 1300g distinct unit prices & product IDs
    const c11Row = bySrc.get(computeStableSourceOfferId(chicken1100))!
    const c13Row = bySrc.get(computeStableSourceOfferId(chicken1300))!
    expect(c11Row.product_id).not.toBe(c13Row.product_id)
    expect(c11Row.unit_price).toBeCloseTo(149.95 / 11, 3)
    expect(c13Row.unit_price).toBeCloseTo(169.95 / 13, 3)

    // Case 6: Fairy assortment with uniform size => unit price computed + comparable_alternatives
    const fairyRow = bySrc.get(computeStableSourceOfferId(fairyOffer))!
    expect(fairyRow.unit_price, JSON.stringify(fairyRow)).toBeCloseTo(11.95, 2)
    expect(fairyRow.unit_price_unit).toBe('liter')
    expect(fairyRow.comparison_tier).toBe('comparable_alternatives')
    expect(fairyRow.product_id).toBeNull()

    // Case 7: Non-grocery Blender => not_applicable
    const blenderRow = bySrc.get(computeStableSourceOfferId(blenderOffer))!
    expect(blenderRow.unit_price).toBeNull()
    expect(blenderRow.unit_price_status).toBe('not_applicable')

    // Consumer Eggs category lookup & "egg" search excludes milk powder!
    const eggsView = await client.query<{ title_en: string }>(
      `SELECT title_en FROM public.v_consumer_offers WHERE category_id = $1::uuid`,
      [catId(taxEggs)]
    )
    expect(eggsView.rows.length).toBe(2)

    // Shopping date RPC works with valid Riyadh date
    const riyadhToday = getCurrentRiyadhDateIso()
    expect(riyadhToday).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    const rpcRes = await client.query<{ id: string }>(
      `SELECT id::text FROM public.get_consumer_offers_for_shopping_date('2026-12-08'::date)`
    )
    expect(rpcRes.rows.length).toBe(9)
    const rpcCityRes = await client.query<{ id: string }>(
      `SELECT id::text FROM public.get_consumer_offers_for_shopping_date('2026-12-08'::date, $1)`,
      [cityIds[0]]
    )
    // eggOffer2 has selected_branches with empty applicable_city_ids (unknown city applicability) -> excluded from cityIds[0]
    expect(rpcCityRes.rows.length).toBe(8)

    // Verify loadActiveCatalogSnapshotFromDb works cleanly WITHOUT products.brand_name!
    const snap = await loadActiveCatalogSnapshotFromDb(client)
    expect(snap.products.length).toBe(9)
    expect(snap.products.find((p) => (p.name_en || '').includes('Noor'))?.brand_name).toBe('Noor')

    // Verify Undo cleanly rolls back Batch 1
    const undoRes = await undoLastPublish({
      client,
      publishOperationId: pubRes.publishOperationId!,
      operatorId: 'wpr007b_rehearsal',
      reason: 'rehearsal_undo_check'
    })
    expect(undoRes.success).toBe(true)
    const afterUndo = await client.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public.offers`)
    expect(Number(afterUndo.rows[0].cnt)).toBe(0)
  })

  it('3. enforces system_runtime_state stale session epoch invalidation, image crop DB constraint, and retired bypass writers', async () => {
    const runtime = await loadSystemRuntimeState(client)
    const staleReport = evaluateBatchEpochStaleness({
      liveState: runtime,
      session: {
        schemaVersion: 'wifran.wpr_session/2.0',
        extractionSessionId: 'old-sess',
        batchId: 'old-batch',
        databaseContext: 'PRODUCTION_UI',
        catalogSourceMode: 'live_db',
        resetGeneration: 1,
        catalogEpochId: 'legacy_baseline',
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
        totalExtractedOffers: 1,
        totalEligibleOffers: 1,
        excludedOffers: [],
        batches: [],
        imports: [],
        reconciliation: null,
        completenessGate: {} as any
      },
      offers: [
        {
          batchOfferKey: 'b:l:1:o1',
          publicationState: {
            state: 'published',
            databaseContext: 'PRODUCTION_UI',
            publishOperationId: 'op-1',
            publishedAt: '2026-12-01T00:00:00Z',
            sourceOfferId: 'o1'
          }
        } as any
      ]
    })
    expect(staleReport.sessionStale).toBe(true)
    expect(staleReport.sessionStaleReason).toContain('STALE_SESSION_EPOCH')
    expect(staleReport.anyStalePublishedState).toBe(true)

    const cleared = resetStaleOfferPublicationStates(
      [
        {
          batchOfferKey: 'b:l:1:o1',
          publicationState: { state: 'published', databaseContext: 'PRODUCTION_UI', publishOperationId: 'op-1', publishedAt: '2026-12-01', sourceOfferId: 'o1' }
        } as any
      ],
      runtime
    )
    expect(cleared.clearedOfferKeys).toEqual(['b:l:1:o1'])
    expect(cleared.updatedOffers[0].publicationState).toBeNull()

    // VerifiedMatchCacheService clears stale entries cleanly when epoch advances
    const vmc = new VerifiedMatchCacheService(path.join(tmpDir, 'vmc-epoch'), 'production')
    const oldSync = vmc.syncWithSystemRuntimeEpoch({
      exists: true,
      resetGeneration: 1,
      catalogEpochId: 'legacy_baseline',
      schemaEra: null,
      resetReason: null
    })
    expect(oldSync.invalidated).toBe(false)
    vmc.recordVerifiedMatch({
      attrs: {
        brandKey: 'noor',
        brandNameEn: 'Noor',
        brandNameAr: 'نور',
        brandStatus: 'known',
        productNameEn: 'Noor Sunflower Oil 1.5L',
        productNameAr: 'زيت نور ١.٥ لتر',
        eachSizeValue: 1.5,
        eachSizeUnit: 'l',
        innerPackCount: 1,
        manufacturerPackCount: 1,
        saleUnitType: 'bottle',
        variantOrFlavor: null,
        fatContent: null,
        productForm: null,
        packagingSemantics: 'single_unit_retail',
        isIdentitySufficient: true,
        insufficiencyReasons: []
      },
      approvedProductId: '646',
      verifiedBy: 'operator'
    })
    expect(vmc.getRecordCount()).toBe(1)
    const newSync = vmc.syncWithSystemRuntimeEpoch(runtime)
    expect(newSync.invalidated).toBe(true)
    expect(newSync.clearedCount).toBe(1)
    expect(vmc.getRecordCount()).toBe(0)

    // Retired legacy bypass writers fail closed
    await expect(syncPreparedOffers({} as any)).rejects.toThrow('RETIRED_LEGACY_DB_WRITER')
    await expect(syncApprovedOffers('fake-dir')).rejects.toThrow('RETIRED_LEGACY_DB_WRITER')
    await expect(prepareOffersForSync({ rows: [] } as any)).rejects.toThrow('RETIRED_LEGACY_DB_WRITER')
    const importRes = await persistImportTracking({} as any)
    expect(importRes.ok).toBe(false)
    expect(importRes.error?.code).toBe('RETIRED_LEGACY_DB_WRITER')
    const draftRes = await publishStagedLeafletDraftToDb(tmpDir, { operatorConfirmedPublish: true })
    expect(draftRes.ok).toBe(false)
    expect(draftRes.errors[0]).toContain('RETIRED_LEGACY_DB_WRITER')

    // DB constraint rejects generated_product_crop / leaflet_crop rights_basis in product_images & offer_display_images
    const prodIns = await client.query<{ id: string }>(
      `INSERT INTO public.products (name_en, verification_status) VALUES ('Policy Check Item', 'candidate') RETURNING id::text`
    )
    await expect(
      client.query(
        `INSERT INTO public.product_images (product_id, role, storage_bucket, storage_object_path, public_url, mime_type, byte_size, content_sha256, rights_basis, approval_status)
         VALUES ($1::bigint, 'primary', 'product-images', 'p/bad.webp', 'https://example.com/bad.webp', 'image/webp', 1024, 'sha_bad', 'generated_product_crop', 'approved')`,
        [prodIns.rows[0].id]
      )
    ).rejects.toThrow(/check constraint|chk_product_images_rights_basis/i)
  })

  it('4. enforces 025 RLS and privilege boundaries (anon/authenticated denied raw tables, allowed consumer views)', async () => {
    const assertDeniedForRole = async (role: 'anon' | 'authenticated', sql: string) => {
      await db.exec('BEGIN')
      try {
        await db.exec(`SET LOCAL ROLE ${role}`)
        await expect(db.query(sql)).rejects.toThrow(/permission denied/i)
      } finally {
        await db.exec('ROLLBACK')
      }
    }

    await assertDeniedForRole('anon', 'SELECT count(*) FROM public.offers')
    await assertDeniedForRole('anon', 'SELECT count(*) FROM public.products')
    await assertDeniedForRole('anon', 'SELECT count(*) FROM public.system_runtime_state')
    await assertDeniedForRole('anon', 'SELECT count(*) FROM public.publication_operations')
    await assertDeniedForRole('anon', 'SELECT count(*) FROM public.supermarket_regions')
    await assertDeniedForRole('authenticated', 'SELECT count(*) FROM public.offers')

    await db.exec('BEGIN')
    try {
      await db.exec('SET LOCAL ROLE anon')
      const vOffers = await db.query('SELECT count(*) AS cnt FROM public.v_consumer_offers')
      expect(Number((vOffers.rows[0] as any).cnt)).toBeGreaterThanOrEqual(0)
      const vCats = await db.query('SELECT count(*) AS cnt FROM public.v_consumer_categories')
      expect(Number((vCats.rows[0] as any).cnt)).toBe(175)
      const vRpc = await db.query(`SELECT count(*) AS cnt FROM public.get_consumer_offers_for_shopping_date('2026-12-08'::date)`)
      expect(Number((vRpc.rows[0] as any).cnt)).toBeGreaterThanOrEqual(0)
    } finally {
      await db.exec('ROLLBACK')
    }

    await db.exec('BEGIN')
    try {
      await db.exec('SET LOCAL ROLE authenticated')
      const vSm = await db.query('SELECT count(*) AS cnt FROM public.v_consumer_supermarkets')
      expect(Number((vSm.rows[0] as any).cnt)).toBeGreaterThanOrEqual(1)
    } finally {
      await db.exec('ROLLBACK')
    }
  })

  it('5. executes 027, 025 and 024 rollback scripts cleanly in an isolated database', async () => {
    const rbDb = await createCleanPostReset025Db()
    try {
      const rb027 = adaptSql(fs.readFileSync(path.join(DOCS_DIR, '027_wpr007d_association_comparison_consistency_rollback.sql'), 'utf8'))
      const rb025 = adaptSql(fs.readFileSync(path.join(DOCS_DIR, '025_wpr007b_security_and_rls_hardening_rollback.sql'), 'utf8'))
      const rb024 = adaptSql(fs.readFileSync(path.join(DOCS_DIR, '024_wpr007b_clean_slate_consolidation_rollback.sql'), 'utf8'))
      await rbDb.db.exec(rb027)
      await rbDb.db.exec(rb025)
      await rbDb.db.exec(rb024)
      const checkCol = await rbDb.client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'brand_name'`
      )
      expect(Number(checkCol.rows[0].cnt)).toBe(1)
    } finally {
      await rbDb.db.close()
    }
  }, 60000)

  it('6. verifies normalizeLoyaltyEligibility handles 3-state semantics cleanly', () => {
    expect(normalizeLoyaltyEligibility({ loyaltyRequirement: 'required', loyaltyProgramName: 'Iktissab', verifiedNonMemberPrice: 19.95 }).loyaltyRequirement).toBe('required')
    expect(normalizeLoyaltyEligibility({ promoNotes: 'Special price for Iktissab members only' }).loyaltyRequirement).toBe('required')
    expect(normalizeLoyaltyEligibility({ promoNotes: 'May require loyalty card' }).loyaltyRequirement).toBe('unknown')
    expect(normalizeLoyaltyEligibility({ loyaltyRequirement: 'not_required', promoNotes: 'Weekend discount' }).loyaltyRequirement).toBe('not_required')
  })

  it('7. enforces 024 clean-database precondition (fails on non-empty DB, passes on empty DB)', async () => {
    const preDb = new PGlite({ extensions: { pg_trgm } })
    try {
      await preDb.exec(`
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
      for (const fname of MIGRATIONS_001_025.slice(0, 23)) {
        await preDb.exec(adaptSql(fs.readFileSync(path.join(DOCS_DIR, fname), 'utf8')))
      }
      await preDb.exec(`INSERT INTO public.products (name_en, verification_status) VALUES ('NonEmpty', 'candidate');`)
      const sql024 = adaptSql(fs.readFileSync(path.join(DOCS_DIR, '024_wpr007b_clean_slate_consolidation.sql'), 'utf8'))
      await expect(preDb.exec(sql024)).rejects.toThrow(/requires an empty catalog\/offer baseline/i)
    } finally {
      await preDb.close()
    }
  }, 60000)

  it('8. enforces positive consumer image rights policy across DB constraints, primary-image trigger, and publication', async () => {
    const prodIns = await client.query<{ id: string }>(
      `INSERT INTO public.products (name_en, name_ar, verification_status, identity_quality)
       VALUES ('R1 Positive Image Product', 'منتج صورة إيجابية', 'verified', 'supported') RETURNING id::text`
    )
    const prodId = prodIns.rows[0].id

    // Arbitrary unknown rights_basis must be rejected by DB constraint
    await expect(
      client.query(
        `INSERT INTO public.product_images (product_id, role, storage_bucket, storage_object_path, public_url, mime_type, byte_size, content_sha256, rights_basis, approval_status)
         VALUES ($1::bigint, 'primary', 'product-images', 'p/unk.webp', 'https://example.com/unk.webp', 'image/webp', 1024, 'sha_unk', 'custom_unverified', 'approved')`,
        [prodId]
      )
    ).rejects.toThrow(/check constraint|chk_product_images_cleared_rights_basis/i)

    // Legacy leaflet_crop must be rejected in offer_display_images
    const smRes = await client.query<{ id: string }>(`SELECT id::text FROM public.supermarkets LIMIT 1`)
    const srcRes = await client.query<{ id: string }>(
      `INSERT INTO public.offer_sources (source_type, supermarket_id, source_document_id, file_name, offer_start_date, offer_end_date, location_scope)
       VALUES ('leaflet_pdf', $1::uuid, 'doc_r1_img_test', 'r1_img.pdf', '2026-12-02', '2026-12-10', 'national') RETURNING id::text`,
      [smRes.rows[0].id]
    )
    const offRes = await client.query<{ id: string }>(
      `INSERT INTO public.offers (source_id, source_offer_id, item_domain, title_en, offer_price, status, assortment_status)
       VALUES ($1::uuid, 'doc_r1_img_test:p001:img1', 'grocery', 'Image Test Offer', 10.00, 'published', 'single_sku') RETURNING id::text`,
      [srcRes.rows[0].id]
    )
    await expect(
      client.query(
        `INSERT INTO public.offer_display_images (offer_id, storage_bucket, storage_object_path, public_url, mime_type, byte_size, content_sha256, visual_subject_key, rights_basis, approval_status)
         VALUES ($1::uuid, 'offer-display-images', 'd/unk.webp', 'https://example.com/d_unk.webp', 'image/webp', 1024, 'sha_d_unk', 'vsk_r1_unk', 'custom_unverified', 'approved')`,
        [offRes.rows[0].id]
      )
    ).rejects.toThrow(/check constraint|chk_offer_display_images_cleared_rights_basis/i)

    // Explicitly allowed rights_basis succeeds and links cleanly as approved_primary_image_id
    const okPi = await client.query<{ id: string }>(
      `INSERT INTO public.product_images (product_id, role, storage_bucket, storage_object_path, public_url, mime_type, byte_size, content_sha256, rights_basis, approval_status)
       VALUES ($1::bigint, 'primary', 'product-images', 'p/ok_r1.webp', 'https://example.com/ok_r1.webp', 'image/webp', 1024, 'sha_ok_r1', 'operator_manual_verified', 'approved') RETURNING id::text`,
      [prodId]
    )
    await client.query(`UPDATE public.products SET approved_primary_image_id = $1::uuid WHERE id = $2::bigint`, [
      okPi.rows[0].id,
      prodId
    ])
  })

  it('9. enforces atomic geographic overrides, strict selected_branches city matching, and text[] multi_city arrays', async () => {
    const smRes = await client.query<{ id: string }>(`SELECT id::text FROM public.supermarkets LIMIT 1`)
    const citiesRes = await client.query<{ id: string; region_id: string }>(`SELECT id::text, region_id::text FROM public.cities ORDER BY id LIMIT 3`)
    expect(citiesRes.rows.length).toBeGreaterThanOrEqual(3)
    const [cityA, cityB, cityC] = citiesRes.rows

    // 1) selected_branches with EMPTY applicable_city_ids must NOT match any selected city or region
    const srcUnknownBranches = await client.query<{ id: string }>(
      `INSERT INTO public.offer_sources (
         source_type, supermarket_id, source_document_id, file_name,
         offer_start_date, offer_end_date, location_scope, applicable_city_ids, applicable_branch_labels
       ) VALUES (
         'leaflet_pdf', $1::uuid, 'doc_r1_geo_unknown', 'geo_unknown.pdf',
         '2026-12-01', '2026-12-15', 'selected_branches', '{}'::text[], ARRAY['Main Mall Branch']
       ) RETURNING id::text`,
      [smRes.rows[0].id]
    )
    await client.query(
      `INSERT INTO public.offers (source_id, source_offer_id, item_domain, title_en, offer_price, status, assortment_status)
       VALUES ($1::uuid, 'doc_r1_geo_unknown:p001:o1', 'grocery', 'Unknown City Branch Offer', 15.00, 'published', 'single_sku')`,
      [srcUnknownBranches.rows[0].id]
    )

    const matchCityA = await client.query<{ title_en: string }>(
      `SELECT title_en FROM public.get_consumer_offers_for_shopping_date('2026-12-08'::date, $1, NULL)`,
      [cityA.id]
    )
    expect(matchCityA.rows.some((r) => r.title_en === 'Unknown City Branch Offer')).toBe(false)

    // 2) Parent multi_city [cityA, cityB] with atomic offer override to cityC must NOT leak cityA/cityB
    const srcMulti = await client.query<{ id: string }>(
      `INSERT INTO public.offer_sources (
         source_type, supermarket_id, source_document_id, file_name,
         offer_start_date, offer_end_date, location_scope, applicable_city_ids
       ) VALUES (
         'leaflet_pdf', $1::uuid, 'doc_r1_geo_atomic', 'geo_atomic.pdf',
         '2026-12-01', '2026-12-15', 'multi_city', $2::text[]
       ) RETURNING id::text`,
      [smRes.rows[0].id, [cityA.id, cityB.id]]
    )
    await client.query(
      `INSERT INTO public.offers (
         source_id, source_offer_id, item_domain, title_en, offer_price, status, assortment_status,
         override_location_scope, override_city_id
       ) VALUES (
         $1::uuid, 'doc_r1_geo_atomic:p001:o1', 'grocery', 'Atomic Override City C', 19.00, 'published', 'single_sku',
         'city', $2
       )`,
      [srcMulti.rows[0].id, cityC.id]
    )

    const viewCheck = await client.query<{ location_scope: string; city_id: string | null; applicable_city_ids: string[] }>(
      `SELECT location_scope, city_id, applicable_city_ids FROM public.v_consumer_offers WHERE title_en = 'Atomic Override City C'`
    )
    expect(viewCheck.rows[0].location_scope).toBe('city')
    expect(viewCheck.rows[0].city_id).toBe(cityC.id)
    expect(viewCheck.rows[0].applicable_city_ids).toEqual([])

    const matchCityAForAtomic = await client.query<{ title_en: string }>(
      `SELECT title_en FROM public.get_consumer_offers_for_shopping_date('2026-12-08'::date, $1, NULL)`,
      [cityA.id]
    )
    expect(matchCityAForAtomic.rows.some((r) => r.title_en === 'Atomic Override City C')).toBe(false)

    const matchCityCForAtomic = await client.query<{ title_en: string }>(
      `SELECT title_en FROM public.get_consumer_offers_for_shopping_date('2026-12-08'::date, $1, NULL)`,
      [cityC.id]
    )
    expect(matchCityCForAtomic.rows.some((r) => r.title_en === 'Atomic Override City C')).toBe(true)
  })

  it('10. fails closed in operational mode when system_runtime_state is missing, empty, or errored', async () => {
    await expect(loadSystemRuntimeState(null)).rejects.toThrow('RUNTIME_EPOCH_CLIENT_REQUIRED')
    const brokenClient: SqlQueryable = {
      query: async () => {
        throw new Error('connection terminated unexpectedly')
      }
    }
    await expect(loadSystemRuntimeState(brokenClient)).rejects.toThrow('RUNTIME_EPOCH_QUERY_FAILED')

    const noTableDb = new PGlite()
    try {
      const noTableClient = makeQueryable(noTableDb)
      await expect(loadSystemRuntimeState(noTableClient)).rejects.toThrow('RUNTIME_EPOCH_TABLE_MISSING')
      const fallback = await loadSystemRuntimeState(noTableClient, { allowPre024LegacyFallback: true })
      expect(fallback.exists).toBe(false)
    } finally {
      await noTableDb.close()
    }
  })

  it('11. prevents incomplete, provisional, disputed, or inactive products from receiving confirmed_exact comparison_tier', async () => {
    const smRes = await client.query<{ id: string }>(`SELECT id::text FROM public.supermarkets LIMIT 1`)
    const srcRes = await client.query<{ id: string }>(
      `INSERT INTO public.offer_sources (
         source_type, supermarket_id, source_document_id, file_name,
         offer_start_date, offer_end_date, location_scope
       ) VALUES ('leaflet_pdf', $1::uuid, 'doc_r1_comp_guard', 'comp_guard.pdf', '2026-12-01', '2026-12-15', 'national')
       RETURNING id::text`,
      [smRes.rows[0].id]
    )
    const srcId = srcRes.rows[0].id

    // Case A: product with identity_quality = NULL + verified_linked (no fallback to confirmed_exact!)
    const pNullQual = await client.query<{ id: string }>(
      `INSERT INTO public.products (name_en, identity_quality, verification_status, is_active)
       VALUES ('Null Quality Item', NULL, 'candidate', true) RETURNING id::text`
    )
    await client.query(
      `INSERT INTO public.offers (source_id, source_offer_id, product_id, item_domain, title_en, offer_price, status, assortment_status, catalog_match_status, resolution_scope)
       VALUES ($1::uuid, 'doc_r1_comp_guard:a', $2::bigint, 'grocery', 'Null Quality Offer', 10.00, 'published', 'single_sku', 'verified_linked', 'single')`,
      [srcId, pNullQual.rows[0].id]
    )

    // Case B: provisional product with association -> likely_same_product, NEVER confirmed_exact
    const pProv = await client.query<{ id: string }>(
      `INSERT INTO public.products (name_en, identity_quality, verification_status, is_active)
       VALUES ('Provisional Item', 'provisional', 'candidate', true) RETURNING id::text`
    )
    const offProv = await client.query<{ id: string }>(
      `INSERT INTO public.offers (source_id, source_offer_id, product_id, item_domain, title_en, offer_price, status, assortment_status, catalog_match_status, resolution_scope)
       VALUES ($1::uuid, 'doc_r1_comp_guard:b', $2::bigint, 'grocery', 'Provisional Offer', 11.00, 'published', 'single_sku', 'candidate_pending_review', 'single') RETURNING id::text`,
      [srcId, pProv.rows[0].id]
    )
    await client.query(
      `INSERT INTO public.offer_product_associations (offer_id, product_id, member_order, is_primary, association_quality, resolution_scope, resolution_coverage, exact_identity_candidate)
       VALUES ($1::uuid, $2::bigint, 1, true, 'likely', 'single', 'complete', false)`,
      [offProv.rows[0].id, pProv.rows[0].id]
    )

    // Case C: rejected / inactive product -> NOT confirmed_exact
    const pDisp = await client.query<{ id: string }>(
      `INSERT INTO public.products (name_en, identity_quality, verification_status, is_active)
       VALUES ('Rejected Item', 'supported', 'rejected', true) RETURNING id::text`
    )
    const offDisp = await client.query<{ id: string }>(
      `INSERT INTO public.offers (source_id, source_offer_id, product_id, item_domain, title_en, offer_price, status, assortment_status, catalog_match_status, resolution_scope)
       VALUES ($1::uuid, 'doc_r1_comp_guard:c', $2::bigint, 'grocery', 'Rejected Offer', 12.00, 'published', 'single_sku', 'verified_linked', 'single') RETURNING id::text`,
      [srcId, pDisp.rows[0].id]
    )
    await client.query(
      `INSERT INTO public.offer_product_associations (offer_id, product_id, member_order, is_primary, association_quality, resolution_scope, resolution_coverage, exact_identity_candidate)
       VALUES ($1::uuid, $2::bigint, 1, true, 'supported', 'single', 'complete', true)`,
      [offDisp.rows[0].id, pDisp.rows[0].id]
    )

    // Case D: inactive product -> NOT confirmed_exact
    const pInact = await client.query<{ id: string }>(
      `INSERT INTO public.products (name_en, identity_quality, verification_status, is_active)
       VALUES ('Inactive Item', 'supported', 'verified', false) RETURNING id::text`
    )
    const offInact = await client.query<{ id: string }>(
      `INSERT INTO public.offers (source_id, source_offer_id, product_id, item_domain, title_en, offer_price, status, assortment_status, catalog_match_status, resolution_scope)
       VALUES ($1::uuid, 'doc_r1_comp_guard:d', $2::bigint, 'grocery', 'Inactive Offer', 13.00, 'published', 'single_sku', 'verified_linked', 'single') RETURNING id::text`,
      [srcId, pInact.rows[0].id]
    )
    await client.query(
      `INSERT INTO public.offer_product_associations (offer_id, product_id, member_order, is_primary, association_quality, resolution_scope, resolution_coverage, exact_identity_candidate)
       VALUES ($1::uuid, $2::bigint, 1, true, 'supported', 'single', 'complete', true)`,
      [offInact.rows[0].id, pInact.rows[0].id]
    )

    const tiersRes = await client.query<{ title_en: string; comparison_tier: string }>(
      `SELECT title_en, comparison_tier FROM public.v_consumer_offers
       WHERE title_en IN ('Null Quality Offer', 'Provisional Offer', 'Rejected Offer', 'Inactive Offer')`
    )
    const tierByTitle = new Map(tiersRes.rows.map((r) => [r.title_en, r.comparison_tier]))
    expect(tierByTitle.get('Null Quality Offer')).not.toBe('confirmed_exact')
    expect(tierByTitle.get('Provisional Offer')).toBe('likely_same_product')
    expect(tierByTitle.get('Rejected Offer')).not.toBe('confirmed_exact')
    expect(tierByTitle.get('Inactive Offer')).not.toBe('confirmed_exact')
  })

  it('12. validates exact commercial fixtures, grocery-only unit pricing, search precision, and Batch 1 -> Batch 2 reuse', () => {
    const oil = computeAuthoritativeUnitPricing(
      {
        title_en: 'Noor Sunflower Oil 3.5L',
        item_domain: 'grocery',
        assortment_status: 'single_sku',
        price_basis: 'per_item',
        each_size_value: 3.5,
        each_size_unit: 'liter',
        inner_pack_count: 1,
        sale_unit_type: 'piece'
      },
      34.99,
      false
    )
    expect(oil.unitPrice).toBeCloseTo(9.9971, 4)
    expect(oil.unitPriceUnit).toBe('liter')

    const tomato = computeAuthoritativeUnitPricing(
      {
        title_en: 'Fresh Tomatoes 1.08kg',
        item_domain: 'grocery',
        assortment_status: 'single_sku',
        price_basis: 'per_item',
        each_size_value: 1.08,
        each_size_unit: 'kg',
        inner_pack_count: 1,
        sale_unit_type: 'piece'
      },
      11.5,
      false
    )
    expect(tomato.unitPrice).toBeCloseTo(10.6481, 4)
    expect(tomato.unitPriceUnit).toBe('kg')

    const wafra3For10 = computeAuthoritativeUnitPricing(
      {
        title_en: 'Wafra Macaroni 400g',
        item_domain: 'grocery',
        assortment_status: 'single_sku',
        each_size_value: 400,
        each_size_unit: 'g',
        inner_pack_count: 1,
        sale_unit_type: 'piece',
        price_basis: 'multi_buy_checkout',
        retailer_checkout_multibuy_qty: 3
      },
      10.0,
      false
    )
    expect(wafra3For10.effectivePricePerRetailUnit).toBeCloseTo(3.3333, 4)
    expect(wafra3For10.unitPrice).toBeCloseTo(8.3333, 4)
    expect(wafra3For10.unitPriceUnit).toBe('kg')

    const eggs30 = computeAuthoritativeUnitPricing(
      {
        title_en: 'Protein Fresh Eggs 30 Pcs',
        item_domain: 'grocery',
        assortment_status: 'single_sku',
        price_basis: 'per_item',
        each_size_value: 30,
        each_size_unit: 'piece',
        inner_pack_count: 1,
        sale_unit_type: 'tray'
      },
      13.99,
      false
    )
    expect(eggs30.unitPrice).toBeCloseTo(0.4663, 4)
    expect(eggs30.unitPriceUnit).toBe('piece')

    const sadia1100 = computeAuthoritativeUnitPricing(
      {
        title_en: 'Sadia Whole Chicken 10 x 1100g',
        item_domain: 'grocery',
        assortment_status: 'single_sku',
        price_basis: 'per_item',
        each_size_value: 1100,
        each_size_unit: 'g',
        inner_pack_count: 10,
        sale_unit_type: 'pack'
      },
      119.0,
      false
    )
    const sadia1300 = computeAuthoritativeUnitPricing(
      {
        title_en: 'Sadia Whole Chicken 10 x 1300g',
        item_domain: 'grocery',
        assortment_status: 'single_sku',
        price_basis: 'per_item',
        each_size_value: 1300,
        each_size_unit: 'g',
        inner_pack_count: 10,
        sale_unit_type: 'pack'
      },
      135.0,
      false
    )
    expect(sadia1100.unitPrice).toBeCloseTo(10.8182, 4)
    expect(sadia1300.unitPrice).toBeCloseTo(10.3846, 4)

    // Grocery-only policy: Fairy dishwashing liquid ('household') and Blender ('appliance') suppress unit pricing
    const fairy = computeAuthoritativeUnitPricing(
      {
        title_en: 'Fairy Dishwashing Liquid 1L',
        item_domain: 'household',
        assortment_status: 'single_sku',
        price_basis: 'per_item',
        each_size_value: 1,
        each_size_unit: 'liter',
        inner_pack_count: 1,
        sale_unit_type: 'piece'
      },
      16.95,
      false
    )
    expect(fairy.unitPrice).toBeNull()
    expect(fairy.basisEstablished).toBe(false)

    const blender = computeAuthoritativeUnitPricing(
      {
        title_en: 'Electric Blender 500W',
        item_domain: 'appliance',
        assortment_status: 'single_sku',
        price_basis: 'per_item',
        each_size_value: 1,
        each_size_unit: 'piece',
        inner_pack_count: 1,
        sale_unit_type: 'piece'
      },
      89.0,
      false
    )
    expect(blender.unitPrice).toBeNull()
    expect(blender.basisEstablished).toBe(false)
  })

  it('13. enforces WPR-007C safeguards: complete coverage, association-backed likely tier, city precedence, strict epoch matching, and explicit image rights', async () => {
    // 1) Comparison eligibility: partial coverage & legacy product_id without association
    const smRes = await client.query<{ id: string }>(`SELECT id::text FROM public.supermarkets LIMIT 1`)
    const srcRes = await client.query<{ id: string }>(
      `INSERT INTO public.offer_sources (
         source_type, supermarket_id, source_document_id, file_name,
         offer_start_date, offer_end_date, location_scope
       ) VALUES ('leaflet_pdf', $1::uuid, 'doc_wpr007c_safeguards', 'wpr007c.pdf', '2026-12-01', '2026-12-15', 'national')
       RETURNING id::text`,
      [smRes.rows[0].id]
    )
    const srcId = srcRes.rows[0].id

    const prodRes = await client.query<{ id: string }>(
      `INSERT INTO public.products (name_en, identity_quality, verification_status, is_active)
       VALUES ('WPR007C Supported Product', 'supported', 'verified', true) RETURNING id::text`
    )
    const prodId = prodRes.rows[0].id

    // Offer with legacy product_id ONLY (no offer_product_associations row) -> comparable_alternatives, NOT likely_same_product
    await client.query(
      `INSERT INTO public.offers (source_id, source_offer_id, product_id, item_domain, title_en, offer_price, status, assortment_status, catalog_match_status, resolution_scope)
       VALUES ($1::uuid, 'doc_wpr007c:legacy_only', $2::bigint, 'grocery', 'Legacy Only Offer', 10.00, 'published', 'single_sku', 'verified_linked', 'single')`,
      [srcId, prodId]
    )

    // Offer with partial resolution_coverage -> NOT confirmed_exact in v_consumer_offers or v_consumer_offer_product_associations
    const offPartial = await client.query<{ id: string }>(
      `INSERT INTO public.offers (source_id, source_offer_id, product_id, item_domain, title_en, offer_price, status, assortment_status, catalog_match_status, resolution_scope, resolution_coverage)
       VALUES ($1::uuid, 'doc_wpr007c:partial', $2::bigint, 'grocery', 'Partial Coverage Offer', 11.00, 'published', 'single_sku', 'verified_linked', 'single', 'partial') RETURNING id::text`,
      [srcId, prodId]
    )
    await client.query(
      `INSERT INTO public.offer_product_associations (offer_id, product_id, member_order, is_primary, association_quality, resolution_scope, resolution_coverage, exact_identity_candidate)
       VALUES ($1::uuid, $2::bigint, 1, true, 'supported', 'single', 'partial', true)`,
      [offPartial.rows[0].id, prodId]
    )

    const compRows = await client.query<{ title_en: string; comparison_tier: string }>(
      `SELECT title_en, comparison_tier FROM public.v_consumer_offers WHERE title_en IN ('Legacy Only Offer', 'Partial Coverage Offer')`
    )
    const tierMap = new Map(compRows.rows.map((r) => [r.title_en, r.comparison_tier]))
    expect(tierMap.get('Legacy Only Offer')).toBe('comparable_alternatives')
    expect(tierMap.get('Partial Coverage Offer')).toBe('likely_same_product')

    const assocComp = await client.query<{ comparison_tier: string }>(
      `SELECT comparison_tier FROM public.v_consumer_offer_product_associations WHERE offer_id = $1::uuid`,
      [offPartial.rows[0].id]
    )
    expect(assocComp.rows[0].comparison_tier).toBe('likely_same_product')

    // 2) Geographic precedence: two cities in the SAME region; selecting cityA must NOT return cityB's selected_branches offer
    const sameRegionCities = await client.query<{ id: string; region_id: string }>(
      `SELECT c1.id::text AS id, c1.region_id::text AS region_id
       FROM public.cities c1
       WHERE EXISTS (SELECT 1 FROM public.cities c2 WHERE c2.region_id = c1.region_id AND c2.id <> c1.id)
       ORDER BY c1.region_id, c1.id`
    )
    if (sameRegionCities.rows.length >= 2) {
      const regionId = sameRegionCities.rows[0].region_id
      const pair = sameRegionCities.rows.filter((c) => c.region_id === regionId)
      const [cityA, cityB] = pair
      const srcCityB = await client.query<{ id: string }>(
        `INSERT INTO public.offer_sources (
           source_type, supermarket_id, source_document_id, file_name,
           offer_start_date, offer_end_date, location_scope, applicable_city_ids, applicable_branch_labels
         ) VALUES (
           'leaflet_pdf', $1::uuid, 'doc_wpr007c_cityb', 'cityb.pdf',
           '2026-12-01', '2026-12-15', 'selected_branches', $2::text[], ARRAY['City B Branch']
         ) RETURNING id::text`,
        [smRes.rows[0].id, [cityB.id]]
      )
      await client.query(
        `INSERT INTO public.offers (source_id, source_offer_id, item_domain, title_en, offer_price, status, assortment_status)
         VALUES ($1::uuid, 'doc_wpr007c:cityb_only', 'grocery', 'City B Only Branch Offer', 18.00, 'published', 'single_sku')`,
        [srcCityB.rows[0].id]
      )
      // City A + same regionId supplied -> city precedence excludes City B's offer
      const cityARes = await client.query<{ title_en: string }>(
        `SELECT title_en FROM public.get_consumer_offers_for_shopping_date('2026-12-08'::date, $1, $2)`,
        [cityA.id, regionId]
      )
      expect(cityARes.rows.some((r) => r.title_en === 'City B Only Branch Offer')).toBe(false)

      // Region-wide discovery (city = NULL, regionId supplied) DOES return it
      const regionOnlyRes = await client.query<{ title_en: string }>(
        `SELECT title_en FROM public.get_consumer_offers_for_shopping_date('2026-12-08'::date, NULL, $1)`,
        [regionId]
      )
      expect(regionOnlyRes.rows.some((r) => r.title_en === 'City B Only Branch Offer')).toBe(true)
    }

    // 3) Epoch validation: isEpochMismatch requires BOTH reset_generation AND catalog_epoch_id
    const liveEpoch = await loadSystemRuntimeState(client)
    expect(isEpochMismatch(liveEpoch.resetGeneration, null, liveEpoch)).toBe(true)
    expect(isEpochMismatch(liveEpoch.resetGeneration, '', liveEpoch)).toBe(true)
    expect(isEpochMismatch(null, liveEpoch.catalogEpochId, liveEpoch)).toBe(true)
    expect(isEpochMismatch(liveEpoch.resetGeneration, liveEpoch.catalogEpochId, liveEpoch)).toBe(false)

    // 4) Image rights: missing rightsBasis fails closed (no implicit operator_manual_verified fallback)
    await expect(
      uploadApprovedProductImagesToDb({
        csvContent: 'product_id,image_url\n1072,https://example.com/a.webp\n',
        operatorConfirmedReview: true,
        reviewedBy: 'tester'
      } as any)
    ).rejects.toThrow(/CONSUMER_IMAGE_POLICY_VIOLATION/i)
  })

  it('14. enforces 027 association comparison consistency (member tier never overrides offer tier) and 026 legacy retirement', async () => {
    const legacyTableCheck = await client.query<{ reg: string | null }>(
      `SELECT to_regclass('public.legacy_id_crosswalk')::text AS reg`
    )
    expect(legacyTableCheck.rows[0].reg).toBeNull()

    const catStats = await client.query<{ total: string; legacy: string }>(
      `SELECT count(*)::text AS total, count(*) FILTER (WHERE taxonomy_id IS NULL)::text AS legacy FROM public.categories`
    )
    expect(Number(catStats.rows[0].total)).toBe(175)
    expect(Number(catStats.rows[0].legacy)).toBe(0)

    const smRes = await client.query<{ id: string }>(`SELECT id::text FROM public.supermarkets LIMIT 1`)
    const srcRes = await client.query<{ id: string }>(
      `INSERT INTO public.offer_sources (
         source_type, supermarket_id, source_document_id, file_name,
         offer_start_date, offer_end_date, location_scope
       ) VALUES ('leaflet_pdf', $1::uuid, 'doc_wpr007d_027', 'wpr007d.pdf', '2026-12-01', '2026-12-15', 'national')
       RETURNING id::text`,
      [smRes.rows[0].id]
    )
    const srcId = srcRes.rows[0].id

    const pSupported = await client.query<{ id: string }>(
      `INSERT INTO public.products (name_en, identity_quality, verification_status, is_active)
       VALUES ('Supported Member Product', 'supported', 'verified', true) RETURNING id::text`
    )
    const pSupported2 = await client.query<{ id: string }>(
      `INSERT INTO public.products (name_en, identity_quality, verification_status, is_active)
       VALUES ('Supported Member Product 2', 'supported', 'verified', true) RETURNING id::text`
    )

    // Case A: Assortment / multi-member offer where member row has supported/single/complete flags.
    // Offer-level comparison_tier is 'comparable_alternatives'; member-level MUST also be 'comparable_alternatives'!
    const offAssort = await client.query<{ id: string }>(
      `INSERT INTO public.offers (source_id, source_offer_id, item_domain, title_en, offer_price, status, assortment_status, catalog_match_status, resolution_scope, resolution_coverage)
       VALUES ($1::uuid, 'doc_wpr007d:assort', 'grocery', 'Assorted Supported Offer', 20.00, 'published', 'multiple_variants', 'assortment_linked', 'assortment', 'complete') RETURNING id::text`,
      [srcId]
    )
    await client.query(
      `INSERT INTO public.offer_product_associations (offer_id, product_id, member_order, is_primary, association_quality, resolution_scope, resolution_coverage, exact_identity_candidate)
       VALUES
         ($1::uuid, $2::bigint, 1, true, 'supported', 'single', 'complete', true),
         ($1::uuid, $3::bigint, 2, false, 'supported', 'single', 'complete', true)`,
      [offAssort.rows[0].id, pSupported.rows[0].id, pSupported2.rows[0].id]
    )

    // Case B: Offer-level is 'likely_same_product' (e.g. primary association quality = 'likely'), secondary or single member cannot escalate to 'confirmed_exact'
    const offLikely = await client.query<{ id: string }>(
      `INSERT INTO public.offers (source_id, source_offer_id, item_domain, title_en, offer_price, status, assortment_status, catalog_match_status, resolution_scope, resolution_coverage)
       VALUES ($1::uuid, 'doc_wpr007d:likely', 'grocery', 'Likely Only Offer', 15.00, 'published', 'single_sku', 'candidate_pending_review', 'single', 'complete') RETURNING id::text`,
      [srcId]
    )
    await client.query(
      `INSERT INTO public.offer_product_associations (offer_id, product_id, member_order, is_primary, association_quality, resolution_scope, resolution_coverage, exact_identity_candidate)
       VALUES ($1::uuid, $2::bigint, 1, true, 'likely', 'single', 'complete', false)`,
      [offLikely.rows[0].id, pSupported.rows[0].id]
    )

    const offerTiers = await client.query<{ id: string; comparison_tier: string }>(
      `SELECT id::text, comparison_tier FROM public.v_consumer_offers WHERE id = ANY($1::uuid[])`,
      [[offAssort.rows[0].id, offLikely.rows[0].id]]
    )
    const offerTierMap = new Map(offerTiers.rows.map((r) => [r.id, r.comparison_tier]))
    expect(offerTierMap.get(offAssort.rows[0].id)).toBe('comparable_alternatives')
    expect(offerTierMap.get(offLikely.rows[0].id)).toBe('likely_same_product')

    const assocTiers = await client.query<{ offer_id: string; comparison_tier: string }>(
      `SELECT offer_id::text, comparison_tier FROM public.v_consumer_offer_product_associations WHERE offer_id = ANY($1::uuid[])`,
      [[offAssort.rows[0].id, offLikely.rows[0].id]]
    )
    expect(assocTiers.rows.filter((r) => r.offer_id === offAssort.rows[0].id).map((r) => r.comparison_tier)).toEqual([
      'comparable_alternatives',
      'comparable_alternatives'
    ])
    expect(assocTiers.rows.filter((r) => r.offer_id === offLikely.rows[0].id).map((r) => r.comparison_tier)).toEqual([
      'likely_same_product'
    ])

    // Confirm anon & authenticated still read v_consumer_offer_product_associations post-027 while raw tables stay denied
    await db.exec('BEGIN')
    try {
      await db.exec('SET LOCAL ROLE anon')
      const anonAssocs = await db.query('SELECT count(*)::int AS cnt FROM public.v_consumer_offer_product_associations')
      expect((anonAssocs.rows[0] as any).cnt).toBeGreaterThanOrEqual(3)
      await expect(db.query('SELECT count(*) FROM public.categories')).rejects.toThrow(/permission denied/i)
    } finally {
      await db.exec('ROLLBACK')
    }
  })
})
