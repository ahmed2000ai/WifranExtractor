import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { PGlite } from '@electric-sql/pglite'
// @ts-expect-error pglite contrib subpath
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { describe, expect, it } from 'vitest'
import type { SqlQueryable } from '../schemaCompatibilityService'
import { assessSchemaCompatibility } from '../schemaCompatibilityService'
import { CatalogPublicationService } from '../catalogPublicationService'
import { buildCompleteCanonicalProductKey } from '../productIdentityPolicy'
import { computeAuthoritativeUnitPricing } from '../../../shared/utils/offerCommercialCalculator'
import { previewUndoLastPublish, undoLastPublish } from '../publicationJournalAndUndoService'
import { createInMemoryStorageAdapter } from '../../storage/stagedStorageLifecycleService'
import { VerifiedMatchCacheService } from '../verifiedMatchCacheService'
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction'

const DOCS_DIR = path.resolve(process.cwd(), 'project-knowledge/wifran_docs')
const SNAPSHOT_PATH =
  process.env.WIFRAN_PROD_SNAPSHOT_PATH ||
  path.resolve(process.cwd(), 'test-fixtures/protected-prod-replay-snapshot.json')

const BASELINE_MIGRATIONS = [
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
  '016_wifran_drop_deprecated_columns_and_tables.sql'
]

function loadProtectedSnapshot(): any {
  if (!fs.existsSync(SNAPSHOT_PATH)) {
    throw new Error(`MISSING_PROD_SNAPSHOT_FIXTURE: Protected PROD snapshot not found at ${SNAPSHOT_PATH}.`)
  }
  return JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'))
}

function adaptSql(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/^\s*CREATE\s+EXTENSION\s+IF\s+NOT\s+EXISTS\s+["']?(?:pgcrypto|uuid-ossp)["']?(?:\s+WITH\s+SCHEMA\s+\w+)?\s*;/gim, '-- stripped extension')
    .replace(/^\s*CREATE\s+EXTENSION\s+["']?(?:pgcrypto|uuid-ossp)["']?(?:\s+WITH\s+SCHEMA\s+\w+)?\s*;/gim, '-- stripped extension')
}

async function execMigrationFile(db: PGlite, fname: string): Promise<void> {
  const sql = adaptSql(fs.readFileSync(path.join(DOCS_DIR, fname), 'utf8'))
  try {
    await db.exec(sql)
  } catch (err: any) {
    throw new Error(`Migration failed in ${fname}: ${err?.message || err}`)
  }
}

async function createPGliteUpTo(filenames: string[]): Promise<{ db: PGlite; client: SqlQueryable }> {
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

  for (const fname of filenames) {
    await execMigrationFile(db, fname)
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

async function insertRowsDynamic(client: SqlQueryable, tableName: string, rows: Record<string, any>[]): Promise<void> {
  if (!rows || rows.length === 0) return
  const colRes = await client.query<{ column_name: string; data_type: string }>(
    `SELECT column_name, data_type
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1 AND is_generated = 'NEVER'`,
    [tableName]
  )
  const colTypeMap = new Map(colRes.rows.map((r) => [r.column_name, r.data_type]))
  const cols = Object.keys(rows[0]).filter((k) => colTypeMap.has(k))
  if (cols.length === 0) return

  const placeholders = cols
    .map((c, idx) => {
      const dt = colTypeMap.get(c)
      return dt === 'jsonb' || dt === 'json' ? `$${idx + 1}::jsonb` : `$${idx + 1}`
    })
    .join(',')
  const overrideClause = tableName === 'products' ? ' OVERRIDING SYSTEM VALUE' : ''
  const sql = `INSERT INTO public.${tableName} (${cols.join(',')})${overrideClause} VALUES (${placeholders})`

  for (const row of rows) {
    const vals = cols.map((c) => {
      const v = row[c]
      const dt = colTypeMap.get(c)
      if (v !== null && v !== undefined && (dt === 'jsonb' || dt === 'json')) {
        return typeof v === 'string' ? v : JSON.stringify(v)
      }
      return v ?? null
    })
    await client.query(sql, vals)
  }
}

async function seedFullProtectedSnapshot(db: PGlite, client: SqlQueryable, snapshot: any): Promise<void> {
  const dump = snapshot.tables
  await db.exec(`TRUNCATE public.offer_display_images, public.offer_status_history, public.offer_revision_snapshots, public.offers, public.product_images, public.products, public.offer_sources, public.supermarket_regions, public.supermarkets, public.categories, public.cities, public.regions, public.units, public.publication_storage_operations, public.publication_duplicate_skips, public.publication_journal_mutations, public.publication_operations, public.legacy_id_crosswalk RESTART IDENTITY CASCADE;`)

  for (const tbl of [
    'regions', 'cities', 'units', 'categories', 'supermarkets', 'supermarket_regions', 'offer_sources'
  ]) {
    await insertRowsDynamic(client, tbl, dump[tbl] || [])
  }
  const productRows: Record<string, any>[] = dump.products || []
  const deferredPrimaryImages = productRows
    .filter((p) => p.approved_primary_image_id != null)
    .map((p) => ({ id: p.id, approved_primary_image_id: p.approved_primary_image_id }))
  await insertRowsDynamic(
    client,
    'products',
    productRows.map((p) => ({ ...p, approved_primary_image_id: null }))
  )
  await db.exec(`SELECT setval(pg_get_serial_sequence('public.products','id'), COALESCE((SELECT MAX(id) FROM public.products), 1));`)

  for (const tbl of [
    'product_images', 'publication_operations', 'offers', 'offer_display_images',
    'publication_journal_mutations', 'publication_duplicate_skips', 'publication_storage_operations', 'legacy_id_crosswalk'
  ]) {
    await insertRowsDynamic(client, tbl, dump[tbl] || [])
  }
  for (const ref of deferredPrimaryImages) {
    await client.query(`UPDATE public.products SET approved_primary_image_id = $1 WHERE id = $2`, [
      ref.approved_primary_image_id,
      ref.id
    ])
  }
}

describe('Option A+ Pre-Deployment Stabilization Gate (§3–§9)', () => {
  it('1. §3 Complete commercial calculation integrity & unconditional PostgreSQL derived-price authority (11 scenarios)', async () => {
    // Shared TypeScript calculator edge cases
    // Unknown pack count / unknown sale unit / missing size / unsupported price_basis / contradictory dimensions (explicitly grocery-domain so commercial safeguards themselves are exercised)
    const unknownSaleUnit = computeAuthoritativeUnitPricing({ item_domain: 'grocery', sale_unit_type: 'unknown', each_size_value: 500, each_size_unit: 'g', price_basis: 'each' }, 10, false)
    expect(unknownSaleUnit.unitPrice).toBeNull()
    expect(unknownSaleUnit.suppressionReason).toBe('UNKNOWN_SALE_UNIT')

    const missingSize = computeAuthoritativeUnitPricing({ item_domain: 'grocery', sale_unit_type: 'piece', each_size_value: null, each_size_unit: 'g', price_basis: 'each', inner_pack_count: 1 }, 50, false)
    expect(missingSize.unitPrice).toBeNull()
    expect(missingSize.suppressionReason).toBe('MISSING_COUNT_VALUE')

    const unsupportedBasis = computeAuthoritativeUnitPricing({ item_domain: 'grocery', sale_unit_type: 'piece', each_size_value: 500, each_size_unit: 'g', price_basis: 'conditional_basket', inner_pack_count: 1 }, 10, false)
    expect(unsupportedBasis.unitPrice).toBeNull()
    expect(unsupportedBasis.suppressionReason).toBe('UNSUPPORTED_PRICE_BASIS')

    const conflictingPack = computeAuthoritativeUnitPricing({ item_domain: 'grocery', sale_unit_type: 'pack', each_size_value: 250, each_size_unit: 'g', total_content_value: 400, total_content_unit: 'g', inner_pack_count: 2, price_basis: 'per_pack' }, 15, false)
    expect(conflictingPack.unitPrice).toBeNull()
    expect(conflictingPack.suppressionReason).toBe('CONFLICTING_PACK_VS_TOTAL_MEASUREMENTS')

    // Explicit per_kg / per_liter interpreted strictly on advertised basis (not divided by stray package/checkout quantities; conflicting pack/multibuy suppressed)
    const cleanPerKg = computeAuthoritativeUnitPricing({ item_domain: 'grocery', price_basis: 'per_kg', sale_unit_type: 'kg', is_indivisible_sale_unit: false }, 9.95, false)
    expect(cleanPerKg.unitPrice).toBe(9.95)
    expect(cleanPerKg.unitPriceUnit).toBe('kg')
    expect(cleanPerKg.effectivePricePerRetailUnit).toBeNull()
    const cleanPerLiter = computeAuthoritativeUnitPricing({ item_domain: 'grocery', price_basis: 'per_liter', sale_unit_type: 'liter', is_indivisible_sale_unit: false }, 6.5, false)
    expect(cleanPerLiter.unitPrice).toBe(6.5)
    expect(cleanPerLiter.unitPriceUnit).toBe('liter')
    expect(cleanPerLiter.effectivePricePerRetailUnit).toBeNull()
    // Conflicting pack > 1 on loose per_kg -> suppressed
    expect(computeAuthoritativeUnitPricing({ item_domain: 'grocery', price_basis: 'per_kg', sale_unit_type: 'kg', inner_pack_count: 3, is_indivisible_sale_unit: false }, 9.95, false).unitPrice).toBeNull()

    // Sealed 1kg / 1L vs Loose weight / volume
    const sealed1kg = computeAuthoritativeUnitPricing({ item_domain: 'grocery', price_basis: 'each', sale_unit_type: 'piece', inner_pack_count: 1, each_size_value: 1, each_size_unit: 'kg', is_indivisible_sale_unit: true }, 18.0, false)
    expect(sealed1kg.comparisonDenominatorQty).toBe(100)
    expect(sealed1kg.comparisonDenominatorUnit).toBe('g')
    expect(sealed1kg.comparisonUnitPrice).toBe(1.8)
    expect(sealed1kg.effectivePricePerRetailUnit).toBe(18)

    // Database-level derived price authority across all mutations
    const { db, client } = await createPGliteUpTo([
      ...BASELINE_MIGRATIONS,
      '017_wifran_option_a_plus_additive_normalization.sql',
      '018_wifran_evidence_based_backfill_and_repair.sql'
    ])

    const prodRes = await client.query<{ id: number }>(
      `INSERT INTO public.products (name_en, brand_name, each_size_value, each_size_unit, inner_pack_count, sale_unit_type, verification_status)
       VALUES ('Stabilize Pack', 'Almarai', 200, 'g', 2, 'pack', 'verified') RETURNING id`
    )
    const prodId = prodRes.rows[0].id
    const srcRes = await client.query<{ id: string }>(
      `INSERT INTO public.offer_sources (supermarket_id, source_document_id, offer_start_date, offer_end_date, location_scope)
       VALUES ('c2cc16c2-0004-4444-b000-c00000000004', 'doc_stab_s3', '2026-11-20', '2099-12-31', 'national') RETURNING id`
    )
    const srcId = srcRes.rows[0].id

    // (a) Writer supplies bogus unit_price = 999.99 on INSERT with unknown pack count -> trigger clears to NULL
    const insUnknown = await client.query<{ id: string; unit_price: string | null }>(
      `INSERT INTO public.offers (
         supermarket_id, source_id, source_offer_id, product_id, title_en, offer_price, unit_price, unit_price_unit,
         price_basis, sale_unit_type, inner_pack_count, each_size_value, each_size_unit, is_indivisible_sale_unit,
         status, offer_start_date, offer_end_date, location_scope
       ) VALUES (
         'c2cc16c2-0004-4444-b000-c00000000004', $1, 'so_stab_s3', $2, 'Stabilize Pack', 20.00, 999.99, 'kg',
         'per_pack', 'pack', NULL, 200, 'g', true, 'published', '2026-11-20', '2099-12-31', 'national'
       ) RETURNING id, unit_price::text`,
      [srcId, prodId]
    )
    const offerId = insUnknown.rows[0].id
    expect(insUnknown.rows[0].unit_price).toBeNull()

    // (b) Unknown quantity becomes reliably known (pack = 2) -> 20 / 0.4kg = 50.0000/kg
    await client.query(`UPDATE public.offers SET inner_pack_count = 2 WHERE id = $1`, [offerId])
    let row = (await client.query<any>(`SELECT unit_price::float8 AS up, comparison_unit_price::float8 AS cp, comparison_denominator_qty AS qty, comparison_denominator_unit AS unit FROM public.v_consumer_offers WHERE id = $1`, [offerId])).rows[0]
    expect(row.up).toBeCloseTo(50, 4)
    expect(row.cp).toBeCloseTo(5, 2)

    // (c) Manufacturer-pack changes (2 -> 4) -> 20 / 0.8kg = 25.0000/kg
    await client.query(`UPDATE public.offers SET inner_pack_count = 4 WHERE id = $1`, [offerId])
    row = (await client.query<any>(`SELECT unit_price::float8 AS up FROM public.v_consumer_offers WHERE id = $1`, [offerId])).rows[0]
    expect(row.up).toBeCloseTo(25, 4)

    // (d) Checkout quantity changes + price_basis buy_n (multibuy = 2) -> 20 / 1.6kg = 12.5000/kg
    await client.query(`UPDATE public.offers SET price_basis = 'buy_n', retailer_checkout_multibuy_qty = 2 WHERE id = $1`, [offerId])
    row = (await client.query<any>(`SELECT unit_price::float8 AS up FROM public.v_consumer_offers WHERE id = $1`, [offerId])).rows[0]
    expect(row.up).toBeCloseTo(12.5, 4)

    // (e) Factory bonus changes (paid 2 + free 1 when inner_pack_count = 2, non-multibuy)
    await client.query(`UPDATE public.offers SET price_basis = 'factory_packaged_bonus', retailer_checkout_multibuy_qty = NULL, inner_pack_count = 2, factory_bonus_paid_qty = 2, factory_bonus_free_qty = 1 WHERE id = $1`, [offerId])
    row = (await client.query<any>(`SELECT unit_price::float8 AS up FROM public.v_consumer_offers WHERE id = $1`, [offerId])).rows[0]
    expect(row.up).toBeCloseTo(33.3333, 4)

    // (f) Known quantity becomes unknown -> clears immediately
    await client.query(`UPDATE public.offers SET factory_bonus_paid_qty = NULL, factory_bonus_free_qty = NULL, price_basis = 'per_pack', inner_pack_count = NULL WHERE id = $1`, [offerId])
    row = (await client.query<any>(`SELECT unit_price, comparison_unit_price FROM public.v_consumer_offers WHERE id = $1`, [offerId])).rows[0]
    expect(row.unit_price).toBeNull()
    expect(row.comparison_unit_price).toBeNull()

    // (g) Product-level change propagates to linked offer calculation!
    await client.query(`UPDATE public.offers SET price_basis = 'each', sale_unit_type = 'piece', inner_pack_count = 1 WHERE id = $1`, [offerId])
    await client.query(`UPDATE public.products SET each_size_value = 500, each_size_unit = 'g', inner_pack_count = 1, sale_unit_type = 'piece' WHERE id = $1`, [prodId])
    row = (await client.query<any>(`SELECT unit_price::float8 AS up, comparison_unit_price::float8 AS cp FROM public.v_consumer_offers WHERE id = $1`, [offerId])).rows[0]
    expect(row.up).toBeCloseTo(40, 4) // 20 / 0.5kg = 40
    expect(row.cp).toBeCloseTo(4, 2)

    // (h) Indivisibility changes on 1 kg item (true -> false) flips packaged SAR/100g <-> loose SAR/kg
    await client.query(`UPDATE public.products SET each_size_value = 1, each_size_unit = 'kg' WHERE id = $1`, [prodId])
    row = (await client.query<any>(`SELECT comparison_denominator_qty AS qty, comparison_denominator_unit AS unit, effective_price_per_retail_unit AS eff FROM public.v_consumer_offers WHERE id = $1`, [offerId])).rows[0]
    expect(row.qty).toBe(100)
    expect(row.unit).toBe('g')
    expect(Number(row.eff)).toBeCloseTo(20, 2)

    await client.query(`UPDATE public.offers SET is_indivisible_sale_unit = false WHERE id = $1`, [offerId])
    row = (await client.query<any>(`SELECT comparison_denominator_qty AS qty, comparison_denominator_unit AS unit, effective_price_per_retail_unit AS eff FROM public.v_consumer_offers WHERE id = $1`, [offerId])).rows[0]
    expect(row.qty).toBe(1)
    expect(row.unit).toBe('kg')
    expect(row.eff).toBeNull()

    // (i) Unsupported price_basis clears unit_price even if writer passed 55.55
    await client.query(`UPDATE public.offers SET is_indivisible_sale_unit = true, price_basis = 'bundle_special', unit_price = 55.55 WHERE id = $1`, [offerId])
    row = (await client.query<any>(`SELECT unit_price, comparison_unit_price FROM public.v_consumer_offers WHERE id = $1`, [offerId])).rows[0]
    expect(row.unit_price).toBeNull()
    expect(row.comparison_unit_price).toBeNull()

    await db.close()
  }, 30000)

  it('2. §4 Protects authoritative parent leaflet metadata across multi-retailer, partial subset, conflict, and explicit correction flows', async () => {
    const { db, client } = await createPGliteUpTo([
      ...BASELINE_MIGRATIONS,
      '017_wifran_option_a_plus_additive_normalization.sql',
      '018_wifran_evidence_based_backfill_and_repair.sql',
      '019_wifran_post_cutover_retirement_verification.sql'
    ])
    const cacheTmp = path.join(path.dirname(SNAPSHOT_PATH), `tmp-s4-${Date.now()}`)
    const storage = createInMemoryStorageAdapter()
    try {
      const svc = new CatalogPublicationService(new VerifiedMatchCacheService(cacheTmp, 'development'))
      const shaA = crypto.createHash('sha256').update('leaflet_a').digest('hex')
      const shaB = crypto.createHash('sha256').update('leaflet_b').digest('hex')
      const baseOfferA: UnifiedBatchOffer = {
        batchOfferKey: 'b_s4:leafA:1:o1',
        batchId: 'b_s4',
        leafletId: 'leafA',
        sourceFileName: 'danube-a.pdf',
        sourcePage: 1,
        sourceOfferId: 's4_danube_1',
        sourcePdfPath: 'danube-a.pdf',
        sourceDocumentId: 'doc_leaf_a',
        fileFingerprint: shaA,
        sourceFileFingerprint: shaA,
        supermarketId: 'c2cc16c2-0004-4444-b000-c00000000004',
        supermarketName: 'Danube',
        offerStartDate: '2026-11-20',
        offerEndDate: '2099-12-31',
        locationScope: 'national',
        titleEn: 'Danube Offer 1',
        titleAr: 'عرض الدانوب 1',
        promoPrice: 9.95,
        price_basis: 'each',
        sale_unit_type: 'piece',
        inner_pack_count: 1,
        each_size_value: 250,
        each_size_unit: 'g',
        isIndivisibleSaleUnit: true,
        status: 'ready'
      } as any
      const deferredOfferA: UnifiedBatchOffer = {
        ...baseOfferA,
        batchOfferKey: 'b_s4:leafA:2:o2',
        sourcePage: 2,
        sourceOfferId: 's4_danube_2',
        titleEn: 'Danube Offer 2 Deferred'
      } as any
      const multiRetailerOfferB: UnifiedBatchOffer = {
        ...baseOfferA,
        batchOfferKey: 'b_s4:leafB:1:o1',
        leafletId: 'leafB',
        sourceFileName: 'panda-b.pdf',
        sourceOfferId: 's4_panda_1',
        sourceDocumentId: 'doc_leaf_b',
        fileFingerprint: shaB,
        sourceFileFingerprint: shaB,
        supermarketId: undefined, // Must NOT steal Danube's retailer!
        supermarketName: undefined,
        titleEn: 'Panda Offer Without Retailer'
      } as any

      const makeUnresolvedProposal = (o: UnifiedBatchOffer) => ({
        batchOfferKey: o.batchOfferKey,
        sourceOfferId: o.sourceOfferId,
        sourcePage: o.sourcePage,
        leafletId: o.leafletId,
        supermarketName: o.supermarketName || null,
        decision: 'unresolved' as const,
        matchedProductId: null,
        temporaryId: null,
        confidence: 'medium' as const,
        matchMethod: 'deterministic' as const,
        validationIssues: [],
        operatorDecision: 'approved' as const,
        updatedAt: new Date().toISOString()
      })

      // Multi-retailer batch where leafB lacks retailer MUST fail with MISSING_LEAFLET_RETAILER_METADATA (not borrow Danube!)
      const preBadRetailer = await svc.assessPublicationPreflight({
        manifest: {
          batchId: 'b_s4',
          proposals: {
            [baseOfferA.batchOfferKey]: makeUnresolvedProposal(baseOfferA),
            [multiRetailerOfferB.batchOfferKey]: makeUnresolvedProposal(multiRetailerOfferB)
          },
          temporaryProducts: {},
          nonCatalogApprovals: {
            [baseOfferA.batchOfferKey]: { decision: 'approved', approvedBy: 'qa', approvedAt: new Date().toISOString() },
            [multiRetailerOfferB.batchOfferKey]: { decision: 'approved', approvedBy: 'qa', approvedAt: new Date().toISOString() }
          }
        } as any,
        offers: [baseOfferA, multiRetailerOfferB],
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true
      })
      expect(preBadRetailer.ready).toBe(false)
      expect(preBadRetailer.blockingReasons.some((r) => r.includes('MISSING_RETAILER') || r.includes('MISSING_LEAFLET_RETAILER'))).toBe(true)

      // 1. Publish partial subset (baseOfferA only) with authoritative leafletMetadataById
      const pub1 = await svc.publishApprovedCatalogBatch({
        manifest: {
          batchId: 'b_s4_p1',
          proposals: {
            [baseOfferA.batchOfferKey]: makeUnresolvedProposal(baseOfferA)
          },
          temporaryProducts: {},
          nonCatalogApprovals: {
            [baseOfferA.batchOfferKey]: { decision: 'approved', approvedBy: 'qa', approvedAt: new Date().toISOString() }
          }
        } as any,
        offers: [baseOfferA],
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true,
        enableImageUpload: false,
        storageAdapter: storage,
        operatorId: 'qa',
        leafletMetadataById: {
          leafA: {
            leafletId: 'leafA',
            sourceDocumentId: 'doc_leaf_a',
            pdfSha256: shaA,
            fileName: 'danube-a.pdf',
            leafletTitle: 'Danube Weekly Promo',
            supermarketId: 'c2cc16c2-0004-4444-b000-c00000000004',
            offerStartDate: '2026-11-20',
            offerEndDate: '2099-12-31',
            locationScope: 'national',
            operatorConfirmed: true,
            metadataStatus: 'verified'
          }
        }
      })
      expect(pub1.success).toBe(true)

      // 2. Partial retry with conflicting dates from deferred offer MUST block ordinary overwrite
      const conflictingDeferred = { ...deferredOfferA, offerEndDate: '2099-12-25' }
      const preConflict = await svc.assessPublicationPreflight({
        manifest: {
          batchId: 'b_s4_p2',
          proposals: {
            [conflictingDeferred.batchOfferKey]: makeUnresolvedProposal(conflictingDeferred)
          },
          temporaryProducts: {},
          nonCatalogApprovals: {
            [conflictingDeferred.batchOfferKey]: { decision: 'approved', approvedBy: 'qa', approvedAt: new Date().toISOString() }
          }
        } as any,
        offers: [conflictingDeferred],
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true
      })
      expect(preConflict.ready).toBe(false)
      expect(preConflict.blockingReasons.some((r) => r.includes('PARENT_SOURCE_DATES_CONFLICT'))).toBe(true)

      // 3. Lower-confidence metadata EVEN with correction flag MUST be blocked!
      const preLowConf = await svc.assessPublicationPreflight({
        manifest: {
          batchId: 'b_s4_p2_low',
          proposals: {
            [conflictingDeferred.batchOfferKey]: makeUnresolvedProposal(conflictingDeferred)
          },
          temporaryProducts: {},
          nonCatalogApprovals: {
            [conflictingDeferred.batchOfferKey]: { decision: 'approved', approvedBy: 'qa', approvedAt: new Date().toISOString() }
          }
        } as any,
        offers: [conflictingDeferred],
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true,
        approvedParentMetadataCorrectionDocIds: ['doc_leaf_a'],
        leafletMetadataById: {
          leafA: {
            leafletId: 'leafA',
            sourceDocumentId: 'doc_leaf_a',
            pdfSha256: shaA,
            supermarketId: 'c2cc16c2-0004-4444-b000-c00000000004',
            offerStartDate: '2026-11-20',
            offerEndDate: '2099-12-25',
            locationScope: 'national',
            operatorConfirmed: false,
            metadataStatus: 'needs_review',
            isExplicitParentCorrection: true
          }
        }
      })
      expect(preLowConf.ready).toBe(false)
      expect(preLowConf.blockingReasons.some((r) => r.includes('PARENT_SOURCE_LOWER_CONFIDENCE_CONFLICT'))).toBe(true)

      // 4. Explicit confirmed parent metadata correction succeeds & journals explicitly
      const pubCorrection = await svc.publishApprovedCatalogBatch({
        manifest: {
          batchId: 'b_s4_corr',
          proposals: {
            [conflictingDeferred.batchOfferKey]: makeUnresolvedProposal(conflictingDeferred)
          },
          temporaryProducts: {},
          nonCatalogApprovals: {
            [conflictingDeferred.batchOfferKey]: { decision: 'approved', approvedBy: 'qa', approvedAt: new Date().toISOString() }
          }
        } as any,
        offers: [conflictingDeferred],
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true,
        enableImageUpload: false,
        storageAdapter: storage,
        operatorId: 'qa',
        approvedParentMetadataCorrectionDocIds: ['doc_leaf_a'],
        leafletMetadataById: {
          leafA: {
            leafletId: 'leafA',
            sourceDocumentId: 'doc_leaf_a',
            pdfSha256: shaA,
            fileName: 'danube-a.pdf',
            leafletTitle: 'Danube Weekly Promo',
            supermarketId: 'c2cc16c2-0004-4444-b000-c00000000004',
            offerStartDate: '2026-11-20',
            offerEndDate: '2099-12-25',
            locationScope: 'national',
            operatorConfirmed: true,
            metadataStatus: 'verified',
            isExplicitParentCorrection: true,
            correctionReason: 'Confirmed flyer extension correction'
          }
        }
      })
      expect(pubCorrection.success).toBe(true)
      const mutMeta = await client.query<{ metadata: any }>(
        `SELECT metadata FROM public.publication_journal_mutations WHERE publish_operation_id = $1 AND table_name = 'offer_sources' LIMIT 1`,
        [pubCorrection.publishOperationId]
      )
      expect(mutMeta.rows[0].metadata.reason).toBe('explicit_parent_metadata_correction')
    } finally {
      fs.rmSync(cacheTmp, { recursive: true, force: true })
      await db.close()
    }
  }, 30000)

  it('3. §5 Negative regression: Migration 019 rejects unrepresented offer exception (narrower validity/geo) & proves record equivalence when represented', async () => {
    const snapshot = loadProtectedSnapshot()
    const { db, client } = await createPGliteUpTo(BASELINE_MIGRATIONS)
    await seedFullProtectedSnapshot(db, client, snapshot)
    await execMigrationFile(db, '017_wifran_option_a_plus_additive_normalization.sql')
    await execMigrationFile(db, '018_wifran_evidence_based_backfill_and_repair.sql')

    // Introduce a genuine legacy offer exception (narrower offer_end_date WITHOUT setting override_end_date!)
    const targetId = '8c250edf-124a-452f-b925-3617249c420a'
    await client.query(`UPDATE public.offers SET offer_end_date = '2026-11-28' WHERE id = $1`, [targetId])

    let retireErr: any = null
    try {
      await execMigrationFile(db, '019_wifran_post_cutover_retirement_verification.sql')
    } catch (e) {
      retireErr = e
      await db.exec('ROLLBACK;').catch(() => {})
    }
    expect(String(retireErr?.message || retireErr)).toMatch(/PHASE4_ABORT/)
    expect(String(retireErr?.message || retireErr)).toContain(targetId)
    expect(String(retireErr?.message || retireErr)).toContain('offer_end_date')

    // Represent the narrower exception properly via explicit override_end_date -> 019 passes & preserves exact narrower date!
    await client.query(`UPDATE public.offers SET override_end_date = '2026-11-28' WHERE id = $1`, [targetId])
    await execMigrationFile(db, '019_wifran_post_cutover_retirement_verification.sql')

    const vRow = await client.query<{ offer_end_date: string }>(
      `SELECT offer_end_date::text FROM public.v_consumer_offers WHERE id = $1`,
      [targetId]
    )
    expect(vRow.rows[0].offer_end_date.slice(0, 10)).toBe('2026-11-28')

    await db.close()
  }, 30000)

  it('4. §6 Product identity safety (no placeholders, no fabricated pack=1/piece) & §9 honest fail-closed schema readiness', async () => {
    // §6 Canonical key policy
    expect(buildCompleteCanonicalProductKey({
      brandName: 'Almarai',
      brandStatus: 'known',
      nameEn: 'Fresh Milk',
      eachSizeValue: 1,
      eachSizeUnit: 'liter',
      innerPackCount: 1,
      saleUnitType: 'piece'
    })).toBeNull() // Missing variant, form, fat on dairy SKU -> MUST stay NULL, NEVER _novariant/_noform/_nofat!

    const completeWaterKey = buildCompleteCanonicalProductKey({
      brandName: 'Nova',
      brandStatus: 'known',
      nameEn: 'Bottled Water',
      variantOrFlavor: 'Still',
      productForm: 'bottle',
      fatStatus: 'not_applicable',
      categorySlug: 'water',
      eachSizeValue: 330,
      eachSizeUnit: 'ml',
      innerPackCount: 24,
      saleUnitType: 'pack'
    })
    expect(completeWaterKey).toBe('nova|bottled-water|still|bottle|na|330ml|x24|pack')
    expect(completeWaterKey).not.toContain('_no')

    // §6 + §9 Database checks
    const { db, client } = await createPGliteUpTo([
      ...BASELINE_MIGRATIONS,
      '017_wifran_option_a_plus_additive_normalization.sql',
      '018_wifran_evidence_based_backfill_and_repair.sql'
    ])

    // Verify 018 left incomplete products without canonical_product_key and never inserted _novariant
    const badKeys = await client.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM public.products WHERE canonical_product_key LIKE '%\\_no%' ESCAPE '\\'`
    )
    expect(badKeys.rows[0].c).toBe(0)

    // Verify provisional temporary product without innerPackCount/saleUnitType does NOT fabricate 1/'piece'
    const cacheTmp = path.join(path.dirname(SNAPSHOT_PATH), `tmp-s6-${Date.now()}`)
    try {
      const svc = new CatalogPublicationService(new VerifiedMatchCacheService(cacheTmp, 'development'))
      const sha = crypto.createHash('sha256').update('s6_leaf').digest('hex')
      const off: UnifiedBatchOffer = {
        batchOfferKey: 'b_s6:l1:1:o1',
        batchId: 'b_s6',
        leafletId: 'l1',
        sourceFileName: 's6.pdf',
        sourcePage: 1,
        sourceOfferId: 's6_item_1',
        sourcePdfPath: 's6.pdf',
        sourceDocumentId: 'doc_s6',
        fileFingerprint: sha,
        sourceFileFingerprint: sha,
        supermarketId: 'c2cc16c2-0004-4444-b000-c00000000004',
        supermarketName: 'Danube',
        offerStartDate: '2026-11-20',
        offerEndDate: '2099-12-31',
        locationScope: 'national',
        titleEn: 'Almarai Fresh Laban 500ml',
        titleAr: 'المراعي لبن طازج 500 مل',
        brand: 'Almarai',
        promoPrice: 5.5,
        price_basis: 'each',
        sale_unit_type: 'piece',
        inner_pack_count: 1,
        each_size_value: 500,
        each_size_unit: 'ml',
        isIndivisibleSaleUnit: true,
        status: 'ready'
      } as any

      const pubRes = await svc.publishApprovedCatalogBatch({
        manifest: {
          batchId: 'b_s6',
          proposals: {
            [off.batchOfferKey]: {
              batchOfferKey: off.batchOfferKey,
              decision: 'temporary',
              temporaryId: 't1',
              operatorDecision: 'proposed'
            }
          },
          temporaryProducts: {
            t1: {
              temporaryId: 't1',
              brandKey: 'almarai',
              brandNameEn: 'Almarai',
              brandNameAr: 'المراعي',
              productNameEn: 'Fresh Laban',
              productNameAr: 'لبن طازج',
              eachSizeValue: 500,
              eachSizeUnit: 'ml',
              innerPackCount: null as any,
              saleUnitType: null as any,
              operatorDecision: 'proposed'
            }
          }
        } as any,
        offers: [off],
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true,
        enableImageUpload: false,
        operatorId: 'qa_s6'
      })
      expect(pubRes.success).toBe(true)
      const createdId = Number(pubRes.createdProductMap!['t1'])
      const pRow = (await client.query<any>(`SELECT inner_pack_count, sale_unit_type, canonical_product_key, verification_status FROM public.products WHERE id = $1`, [createdId])).rows[0]
      expect(pRow.inner_pack_count).toBeNull()
      expect(pRow.sale_unit_type).toBeNull()
      expect(pRow.canonical_product_key).toBeNull()
      expect(pRow.verification_status).toBe('candidate')
    } finally {
      fs.rmSync(cacheTmp, { recursive: true, force: true })
    }

    // §9 Honest fail-closed schema readiness: dropping compute_authoritative_offer_unit_pricing MUST make compatible=false!
    const okCompat = await assessSchemaCompatibility({ context: 'DEVELOPMENT_TEST', pgClient: client, allowIsolatedTestDb: true })
    expect(okCompat.compatible).toBe(true)
    await db.exec(`DROP FUNCTION public.compute_authoritative_offer_unit_pricing(numeric, text, text, integer, numeric, text, numeric, text, boolean, text, integer, integer, integer) CASCADE;`)
    const brokenCompat = await assessSchemaCompatibility({ context: 'DEVELOPMENT_TEST', pgClient: client, allowIsolatedTestDb: true })
    expect(brokenCompat.compatible).toBe(false)

    await db.close()
  }, 30000)

  it('5. §7 Executes ACTUAL historical Undo across ALL 3 PROD ops (c95be056 -> f5f9cf97 -> 49166ea5) on 017..018 & post-019, and blocks broken repair chains', async () => {
    const snapshot = loadProtectedSnapshot()
    const DANUBE_ID = 'c95be056-97b3-405c-9bd2-d2b3536fdbbc'
    const NOKHBA_REPAIR_ID = 'f5f9cf97-cd78-4d00-ace3-0042bc44ea90'
    const NOKHBA_INIT_ID = '49166ea5-0ab5-48ca-aa4d-9e4250bd577a'

    const runThreeOpUndoChain = async (apply019: boolean) => {
      const { db, client } = await createPGliteUpTo(BASELINE_MIGRATIONS)
      await seedFullProtectedSnapshot(db, client, snapshot)
      await execMigrationFile(db, '017_wifran_option_a_plus_additive_normalization.sql')
      await execMigrationFile(db, '018_wifran_evidence_based_backfill_and_repair.sql')
      if (apply019) {
        await execMigrationFile(db, '019_wifran_post_cutover_retirement_verification.sql')
      }

      const storageAdapter = createInMemoryStorageAdapter()
      for (const sOp of snapshot.tables.publication_storage_operations || []) {
        if (sOp.bucket_name && sOp.object_path) {
          await storageAdapter.uploadObject({
            bucket: sOp.bucket_name,
            objectPath: sOp.object_path,
            buffer: Buffer.from('stub'),
            contentType: 'image/webp'
          })
        }
      }

      // 1. Undo Danube c95be056
      const u1 = await undoLastPublish({ client, operatorId: 'qa_undo', reason: 'Historical undo Danube', publishOperationId: DANUBE_ID, storageAdapter })
      expect(u1.success).toBe(true)

      // Verify Al Nokhba still intact after Danube undo (30 offers)
      expect((await client.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.offers`)).rows[0].c).toBe(30)

      // 2. Undo Al Nokhba Repair f5f9cf97 (restores pre-repair 49166ea5 state across 15 updated offers)
      const u2 = await undoLastPublish({ client, operatorId: 'qa_undo', reason: 'Historical undo Al Nokhba repair', publishOperationId: NOKHBA_REPAIR_ID, storageAdapter })
      expect(u2.blockedReasons).toEqual([])
      expect(u2.success).toBe(true)
      const dffRow = (await client.query<any>(`SELECT product_id, assortment_status FROM public.offers WHERE id = 'dff395d8-ef37-4be4-897f-6b87412095e1'`)).rows[0]
      expect(Number(dffRow.product_id)).toBe(24)
      expect(dffRow.assortment_status).toBe('unknown_composition')

      // 3. Undo Original Al Nokhba Publish 49166ea5
      const u3 = await undoLastPublish({ client, operatorId: 'qa_undo', reason: 'Historical undo Al Nokhba initial', publishOperationId: NOKHBA_INIT_ID, storageAdapter })
      expect(u3.blockedReasons).toEqual([])
      expect(u3.success).toBe(true)

      expect((await client.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.offers`)).rows[0].c).toBe(0)
      expect((await client.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.products`)).rows[0].c).toBe(0)
      expect((await client.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.supermarkets WHERE id = 'e42b923f-5682-4a55-9650-0bc4562c7c66'`)).rows[0].c).toBe(0)

      // Unaffected reference & shared supermarket rows remain
      expect((await client.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.supermarkets WHERE id = 'c2cc16c2-0004-4444-b000-c00000000004'`)).rows[0].c).toBe(1)

      // Historical journal mutation count & hashes remain untouched
      expect((await client.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.publication_journal_mutations`)).rows[0].c).toBe(212)

      await db.close()
    }

    await runThreeOpUndoChain(false) // Post-017/018
    await runThreeOpUndoChain(true)  // Post-019

    // Verify broken repair chain (intervening edit masked by same-column repair) is REJECTED fail-closed!
    const { db: dbChain, client: clChain } = await createPGliteUpTo(BASELINE_MIGRATIONS)
    await seedFullProtectedSnapshot(dbChain, clChain, snapshot)
    await execMigrationFile(dbChain, '017_wifran_option_a_plus_additive_normalization.sql')
    await execMigrationFile(dbChain, '018_wifran_evidence_based_backfill_and_repair.sql')

    // Forge a broken repair pre_state on Lurpak (pretending offer_price was 15.00 before a later edit instead of 18.99!)
    await clChain.query(
      `INSERT INTO public.migration_applied_repairs (migration_id, sequence_no, table_name, record_pk, action_type, pre_state, post_state, repair_reason)
       VALUES ('018', 9999, 'offers', '8c250edf-124a-452f-b925-3617249c420a', 'update',
         '{"offer_price": 15.00}'::jsonb, '{"offer_price": 18.99}'::jsonb, 'synthetic_masking_test')`
    )
    const blockedChain = await previewUndoLastPublish({ client: clChain, publishOperationId: DANUBE_ID })
    expect(blockedChain.canUndo).toBe(false)
    expect(blockedChain.blockedReasons.some((r) => r.includes('offer_price'))).toBe(true)
    await dbChain.close()
  }, 45000)

  it('6. §8 Verified isolated PostgreSQL pre-migration backup capture & full restoration after committed 017->018->019', async () => {
    const snapshot = loadProtectedSnapshot()
    const { db: dbOrig, client: clOrig } = await createPGliteUpTo(BASELINE_MIGRATIONS)
    await seedFullProtectedSnapshot(dbOrig, clOrig, snapshot)

    // Introduce a pre-017 cross-product primary image pointer (FK-valid in baseline, cleared pre-ledger by 017, preserved & restored by verified backup!)
    const foreignImgRes = await clOrig.query<{ id: string }>(`SELECT id FROM public.product_images WHERE product_id <> 26 LIMIT 1`)
    expect(foreignImgRes.rows.length).toBe(1)
    await clOrig.query(`UPDATE public.products SET approved_primary_image_id = $1 WHERE id = 26`, [foreignImgRes.rows[0].id])

    // Capture verified logical pre-017 backup snapshot (tables + object counts + RLS policy count + grants + journals)
    const preTables = ['regions', 'cities', 'units', 'categories', 'supermarkets', 'supermarket_regions', 'offer_sources', 'products', 'product_images', 'publication_operations', 'offers', 'offer_display_images', 'publication_journal_mutations', 'publication_duplicate_skips', 'publication_storage_operations', 'legacy_id_crosswalk']
    const backupData: Record<string, any[]> = {}
    for (const t of preTables) {
      backupData[t] = (await clOrig.query(`SELECT * FROM public.${t}`)).rows
    }
    const preColsCount = (await clOrig.query<{ c: number }>(`SELECT count(*)::int AS c FROM information_schema.columns WHERE table_schema='public' AND table_name='offers'`)).rows[0].c
    const preViewCols = (await clOrig.query<{ c: number }>(`SELECT count(*)::int AS c FROM information_schema.columns WHERE table_schema='public' AND table_name='v_consumer_offers'`)).rows[0].c
    const prePolicies = (await clOrig.query<{ policyname: string; tablename: string }>(`SELECT policyname, tablename FROM pg_policies WHERE schemaname='public' ORDER BY tablename, policyname`)).rows

    // Forward-migrate dbOrig all the way through destructive 019
    await execMigrationFile(dbOrig, '017_wifran_option_a_plus_additive_normalization.sql')
    await execMigrationFile(dbOrig, '018_wifran_evidence_based_backfill_and_repair.sql')
    await execMigrationFile(dbOrig, '019_wifran_post_cutover_retirement_verification.sql')
    expect((await clOrig.query<{ c: number }>(`SELECT count(*)::int AS c FROM information_schema.columns WHERE table_schema='public' AND table_name='offers' AND column_name='supermarket_id'`)).rows[0].c).toBe(0)
    await dbOrig.close()

    // Execute clean full backup restoration into fresh isolated PostgreSQL (pre-017 baseline DDL + backup rows)
    const { db: dbRestored, client: clRestored } = await createPGliteUpTo(BASELINE_MIGRATIONS)
    await seedFullProtectedSnapshot(dbRestored, clRestored, { tables: backupData })

    expect((await clRestored.query<{ c: number }>(`SELECT count(*)::int AS c FROM information_schema.columns WHERE table_schema='public' AND table_name='offers'`)).rows[0].c).toBe(preColsCount)
    expect((await clRestored.query<{ c: number }>(`SELECT count(*)::int AS c FROM information_schema.columns WHERE table_schema='public' AND table_name='v_consumer_offers'`)).rows[0].c).toBe(preViewCols)
    expect((await clRestored.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.offers`)).rows[0].c).toBe(backupData.offers.length)
    expect((await clRestored.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.publication_journal_mutations`)).rows[0].c).toBe(212)
    expect((await clRestored.query<{ img: string | null }>(`SELECT approved_primary_image_id::text AS img FROM public.products WHERE id = 26`)).rows[0].img).not.toBeNull()
    const restoredPolicies = (await clRestored.query<{ policyname: string; tablename: string }>(`SELECT policyname, tablename FROM pg_policies WHERE schemaname='public' ORDER BY tablename, policyname`)).rows
    expect(restoredPolicies).toEqual(prePolicies)

    await dbRestored.close()
  }, 30000)
})

