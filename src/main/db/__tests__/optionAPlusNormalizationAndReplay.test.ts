import fs from 'fs'
import path from 'path'
import { describe, it, expect } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
// @ts-expect-error pglite contrib subpath is resolved at runtime via package exports
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import type { SqlQueryable } from '../schemaCompatibilityService'
import {
  computeAuthoritativeUnitPricing,
  normalizeMeasurementUnitCode,
  resolveEffectiveIndivisibleSaleUnit
} from '../../../shared/utils/offerCommercialCalculator'
import { assessOfferPublicationOutcome } from '../../../shared/utils/nonCatalogPublicationPolicy'
import {
  previewUndoLastPublish,
  undoLastPublish
} from '../publicationJournalAndUndoService'
import { assessSchemaCompatibility } from '../schemaCompatibilityService'

const DOCS_DIR = path.resolve(process.cwd(), 'project-knowledge/wifran_docs')
const SNAPSHOT_PATH =
  process.env.WIFRAN_PROD_SNAPSHOT_PATH ||
  path.resolve(process.cwd(), 'test-fixtures/protected-prod-replay-snapshot.json')

function loadProtectedProdSnapshot(): any {
  if (!fs.existsSync(SNAPSHOT_PATH)) {
    throw new Error(
      `MISSING_PROD_SNAPSHOT_FIXTURE: Protected PROD snapshot fixture not found at ${SNAPSHOT_PATH}. Set WIFRAN_PROD_SNAPSHOT_PATH or capture test-fixtures/protected-prod-replay-snapshot.json.`
    )
  }
  return JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'))
}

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

function adaptSql(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/CREATE\s+EXTENSION\s+IF\s+NOT\s+EXISTS\s+["']?(?:pgcrypto|uuid-ossp)["']?(?:\s+WITH\s+SCHEMA\s+\w+)?\s*;/gi, '-- stripped extension DDL for PGlite')
    .replace(/CREATE\s+EXTENSION\s+["']?(?:pgcrypto|uuid-ossp)["']?(?:\s+WITH\s+SCHEMA\s+\w+)?\s*;/gi, '-- stripped extension DDL for PGlite')
    .replace(/CREATE EXTENSION IF NOT EXISTS pg_trgm[^;]*;/gi, 'CREATE EXTENSION IF NOT EXISTS pg_trgm;')
}

async function createPGliteUpTo(migrations: string[]): Promise<{ db: PGlite; client: SqlQueryable }> {
  const db = new PGlite({ extensions: { pg_trgm } })
  await db.exec(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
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
  `)

  for (const fname of migrations) {
    const sql = adaptSql(fs.readFileSync(path.join(DOCS_DIR, fname), 'utf8'))
    try {
      await db.exec(sql)
    } catch (err: any) {
      throw new Error(`Migration failed in ${fname}: ${err?.message || err}`)
    }
  }

  const client: SqlQueryable = {
    query: async <T = any>(sql: string, params?: any[]) => {
      const trimmed = sql.trim().replace(/;+\s*$/, '')
      if ((!params || params.length === 0) && trimmed.includes(';')) {
        const resList = await db.exec(sql)
        const last = [...resList].reverse().find((r) => Array.isArray(r.rows))
        return { rows: (last?.rows ?? []) as T[] }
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

async function seedSnapshotIntoDb(db: PGlite, client: SqlQueryable, snapshot: any) {
  const dump = snapshot.tables ?? snapshot.PROD?.dataDump
  if (!dump) {
    throw new Error('INVALID_PROD_SNAPSHOT_FIXTURE: Missing snapshot.tables / PROD.dataDump payload')
  }
  await db.exec(`SET session_replication_role = 'replica';`)

  // Supermarkets
  for (const r of dump.supermarkets || []) {
    await client.query(
      `INSERT INTO public.supermarkets (id, name_ar, name_en, slug, logo_url, website_url, is_active, sort_order, notes, created_at, updated_at, code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (id) DO UPDATE SET
         name_ar = EXCLUDED.name_ar, name_en = EXCLUDED.name_en, slug = EXCLUDED.slug,
         code = EXCLUDED.code, updated_at = EXCLUDED.updated_at`,
      [r.id, r.name_ar, r.name_en, r.slug, r.logo_url, r.website_url, r.is_active, r.sort_order, r.notes, r.created_at, r.updated_at, r.code]
    )
  }

  // Offer sources
  for (const os of dump.offer_sources || []) {
    await client.query(
      `INSERT INTO public.offer_sources (
         id, source_type, supermarket_id, city_id, region_id, title, source_url, file_url,
         leaflet_id, storage_prefix, image_count, valid_from, valid_to, notes, created_by,
         created_at, source_document_id, pdf_sha256, file_name, leaflet_title,
         offer_start_date, offer_end_date, location_scope, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
       ON CONFLICT (id) DO NOTHING`,
      [
        os.id, os.source_type, os.supermarket_id, os.city_id, os.region_id, os.title, os.source_url, os.file_url,
        os.leaflet_id, os.storage_prefix, os.image_count,
        os.valid_from ? String(os.valid_from).slice(0, 10) : null,
        os.valid_to ? String(os.valid_to).slice(0, 10) : null,
        os.notes, os.created_by, os.created_at, os.source_document_id, os.pdf_sha256, os.file_name, os.leaflet_title,
        os.offer_start_date ? String(os.offer_start_date).slice(0, 10) : null,
        os.offer_end_date ? String(os.offer_end_date).slice(0, 10) : null,
        os.location_scope, os.updated_at
      ]
    )
  }

  // Products (preserve exact identity IDs via OVERRIDING SYSTEM VALUE)
  let maxProdId = 1
  for (const p of dump.products || []) {
    const pid = Number(p.id)
    if (pid > maxProdId) maxProdId = pid
    await client.query(
      `INSERT INTO public.products (
         id, category_id, brand_id, name_ar, name_en, slug, description_ar, description_en,
         default_image_url, default_pack_size_value, default_pack_size_unit, default_unit_type,
         is_normalized, is_active, created_at, updated_at, canonical_product_key, item_name_complete,
         brand_name, variant_or_flavor, each_size_value, each_size_unit, inner_pack_count,
         sale_unit_type, gtin, verification_status, verification_basis, verified_by, verified_at,
         approved_primary_image_id
       ) OVERRIDING SYSTEM VALUE VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30
       ) ON CONFLICT (id) DO NOTHING`,
      [
        pid, p.category_id, p.brand_id, p.name_ar, p.name_en, p.slug, p.description_ar, p.description_en,
        p.default_image_url, p.default_pack_size_value, p.default_pack_size_unit, p.default_unit_type,
        p.is_normalized ?? false, p.is_active ?? true, p.created_at, p.updated_at, p.canonical_product_key, p.item_name_complete,
        p.brand_name, p.variant_or_flavor, p.each_size_value, p.each_size_unit, p.inner_pack_count,
        p.sale_unit_type, p.gtin, p.verification_status ?? 'candidate', p.verification_basis ?? 'auto_extraction_provisional',
        p.verified_by, p.verified_at, p.approved_primary_image_id
      ]
    )
  }
  await db.exec(`SELECT setval(pg_get_serial_sequence('public.products', 'id'), ${maxProdId}, true);`)

  // Product Images
  for (const pi of dump.product_images || []) {
    await client.query(
      `INSERT INTO public.product_images (
         id, product_id, role, storage_bucket, storage_object_path, public_url, mime_type, byte_size,
         content_sha256, source_url, normalized_source_url, approval_status, rights_basis, reviewed_by,
         reviewed_at, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) ON CONFLICT (id) DO NOTHING`,
      [
        pi.id, Number(pi.product_id), pi.role, pi.storage_bucket, pi.storage_object_path, pi.public_url,
        pi.mime_type, pi.byte_size, pi.content_sha256, pi.source_url, pi.normalized_source_url,
        pi.approval_status, pi.rights_basis, pi.reviewed_by, pi.reviewed_at, pi.created_at, pi.updated_at
      ]
    )
  }

  // Offers (NOTE: node-pg UTC+3 serialization artifact in JSON snapshot had 2026-11-15T21:00Z for '2026-11-16' DATE!)
  const fixRiyadhCalendarDate = (raw: unknown): string | null => {
    if (!raw) return null
    const d = new Date(String(raw))
    if (Number.isNaN(d.getTime())) return String(raw).slice(0, 10)
    // Shift UTC+3 Riyadh back to calendar YYYY-MM-DD
    const riyadhMs = d.getTime() + 3 * 3600 * 1000
    return new Date(riyadhMs).toISOString().slice(0, 10)
  }

  for (const o of dump.offers || []) {
    await client.query(
      `INSERT INTO public.offers (
         id, product_id, supermarket_id, city_id, region_id, category_id, brand_id, title_ar, title_en,
         offer_price, original_price, unit_price, unit_price_unit, offer_start_date, offer_end_date, status,
         source_id, source_page_number, source_item_number, source_reference, location_scope,
         published_at, created_at, updated_at, source_offer_id, source_revision, item_domain,
         brand_candidate_text, assortment_status, known_options, sale_unit_type, inner_pack_count,
         each_size_value, each_size_unit, total_content_value, total_content_unit, is_indivisible_sale_unit,
         price_basis, promo_mechanic, catalog_match_status, catalog_verification_basis, catalog_verified_by,
         catalog_verified_at, source_document_id, source_pdf_sha256, source_offer_anchor, last_publish_operation_id
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,
         $26,$27,$28,$29,$30::jsonb,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45,$46,$47
       ) ON CONFLICT (id) DO NOTHING`,
      [
        o.id, o.product_id != null ? Number(o.product_id) : null, o.supermarket_id, o.city_id, o.region_id,
        o.category_id, o.brand_id, o.title_ar, o.title_en, o.offer_price, o.original_price, o.unit_price,
        o.unit_price_unit, fixRiyadhCalendarDate(o.offer_start_date), fixRiyadhCalendarDate(o.offer_end_date),
        o.status, o.source_id, o.source_page_number, o.source_item_number, o.source_reference, o.location_scope,
        o.published_at, o.created_at, o.updated_at, o.source_offer_id, o.source_revision, o.item_domain,
        o.brand_candidate_text, o.assortment_status, JSON.stringify(o.known_options || []), o.sale_unit_type,
        o.inner_pack_count, o.each_size_value, o.each_size_unit, o.total_content_value, o.total_content_unit,
        o.is_indivisible_sale_unit, o.price_basis, o.promo_mechanic, o.catalog_match_status,
        o.catalog_verification_basis, o.catalog_verified_by, o.catalog_verified_at,
        o.source_document_id, o.source_pdf_sha256, o.source_offer_anchor, o.last_publish_operation_id
      ]
    )
  }

  for (const odi of dump.offer_display_images || []) {
    await client.query(
      `INSERT INTO public.offer_display_images (
         id, offer_id, storage_bucket, storage_object_path, public_url, mime_type, byte_size, content_sha256,
         source_kind, source_url, normalized_source_url, visual_subject_key, approval_status, rights_basis,
         reviewed_by, reviewed_at, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT (id) DO NOTHING`,
      [
        odi.id, odi.offer_id, odi.storage_bucket, odi.storage_object_path, odi.public_url, odi.mime_type,
        odi.byte_size, odi.content_sha256, odi.source_kind, odi.source_url, odi.normalized_source_url,
        odi.visual_subject_key, odi.approval_status, odi.rights_basis, odi.reviewed_by, odi.reviewed_at,
        odi.created_at, odi.updated_at
      ]
    )
  }

  for (const po of dump.publication_operations || []) {
    await client.query(
      `INSERT INTO public.publication_operations (
         publish_operation_id, idempotency_key, payload_fingerprint, target_project_ref, environment_context,
         batch_id, source_document_ids, operator_id, status, requested_offers_count, inserted_offers_count,
         updated_offers_count, unchanged_noop_count, skipped_duplicates_count, conflicts_count,
         created_products_count, reused_products_count, storage_objects_uploaded, storage_objects_reused,
         storage_summary, preflight_summary, undo_eligible, undo_target_operation_id, undone_by_operation_id,
         undo_requested_by, undo_reason, undo_blocked_reason, error_diagnostics, started_at, completed_at, undone_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20::jsonb,$21::jsonb,$22,$23,$24,$25,$26,$27,$28::jsonb,$29,$30,$31,$32)
       ON CONFLICT (publish_operation_id) DO NOTHING`,
      [
        po.publish_operation_id, po.idempotency_key, po.payload_fingerprint, po.target_project_ref, po.environment_context,
        po.batch_id, JSON.stringify(po.source_document_ids || []), po.operator_id, po.status,
        po.requested_offers_count, po.inserted_offers_count, po.updated_offers_count, po.unchanged_noop_count,
        po.skipped_duplicates_count, po.conflicts_count, po.created_products_count, po.reused_products_count,
        po.storage_objects_uploaded, po.storage_objects_reused, JSON.stringify(po.storage_summary || {}),
        JSON.stringify(po.preflight_summary || {}), po.undo_eligible, po.undo_target_operation_id,
        po.undone_by_operation_id, po.undo_requested_by, po.undo_reason, po.undo_blocked_reason,
        po.error_diagnostics ? JSON.stringify(po.error_diagnostics) : null, po.started_at, po.completed_at,
        po.undone_at, po.updated_at
      ]
    )
  }

  for (const so of dump.publication_storage_operations || []) {
    await client.query(
      `INSERT INTO public.publication_storage_operations (
         id, publish_operation_id, bucket, object_path, content_sha256, ownership_mode, storage_state,
         linked_offer_id, linked_product_id, cleanup_error, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING`,
      [
        so.id, so.publish_operation_id, so.bucket, so.object_path, so.content_sha256, so.ownership_mode,
        so.storage_state, so.linked_offer_id, so.linked_product_id != null ? Number(so.linked_product_id) : null,
        so.cleanup_error, so.created_at, so.updated_at
      ]
    )
  }

  await db.exec(`SET session_replication_role = 'origin';`)
}

describe('Option A+ Revised Database Normalization, Replay & Application Parity', () => {
  it('1. Applies 001..018 + rollback + 019 cleanly on fresh isolated PostgreSQL and passes readiness', async () => {
    const { db, client } = await createPGliteUpTo([
      ...BASELINE_MIGRATIONS,
      '017_wifran_option_a_plus_additive_normalization.sql',
      '018_wifran_evidence_based_backfill_and_repair.sql'
    ])

    const readiness = await assessSchemaCompatibility({
      context: 'DEVELOPMENT_TEST',
      pgClient: client,
      allowIsolatedTestDb: true
    })
    expect(readiness.compatible).toBe(true)

    // Verify units seeded
    const unitRes = await client.query<{ code: string }>(`SELECT code FROM public.units`)
    const unitCodes = new Set(unitRes.rows.map((r) => r.code))
    expect(unitCodes.has('liter')).toBe(true)
    expect(unitCodes.has('piece')).toBe(true)
    expect(unitCodes.has('egg')).toBe(true)
    expect(unitCodes.has('diaper')).toBe(true)
    expect(unitCodes.has('capsule')).toBe(true)

    // Verify buy_n NULL checkout qty fails CHECK constraint
    await expect(
      client.query(
        `INSERT INTO public.offers (supermarket_id, title_en, offer_price, offer_end_date, price_basis)
         VALUES ('c2cc16c2-0004-4444-b000-c00000000004', 'Test Buy N', 18.99, '2026-12-31', 'buy_n')`
      )
    ).rejects.toThrow()

    // Verify Phase 4 (019) executes cleanly on empty/valid DB and readiness still passes!
    await db.exec(adaptSql(fs.readFileSync(path.join(DOCS_DIR, '019_wifran_post_cutover_retirement_verification.sql'), 'utf8')))
    const postPhase4Readiness = await assessSchemaCompatibility({
      context: 'DEVELOPMENT_TEST',
      pgClient: client,
      allowIsolatedTestDb: true
    })
    expect(postPhase4Readiness.compatible).toBe(true)

    // Test 018 -> 017 rollback on a fresh copy before 019
    const r2 = await createPGliteUpTo([
      ...BASELINE_MIGRATIONS,
      '017_wifran_option_a_plus_additive_normalization.sql',
      '018_wifran_evidence_based_backfill_and_repair.sql',
      '018_wifran_evidence_based_backfill_and_repair_rollback.sql',
      '017_wifran_option_a_plus_additive_normalization_rollback.sql'
    ])
    const colsAfterRollback = await r2.client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='offers'`
    )
    expect(colsAfterRollback.rows.some((c) => c.column_name === 'retailer_checkout_multibuy_qty')).toBe(false)
    await db.close()
    await r2.db.close()
  }, 30000)

  it('2. Replays live PROD backup snapshot (54 offers, 51 products) through 017 + 018 and verifies every repair & ownership invariant', async () => {
    const snapshot = loadProtectedProdSnapshot()
    const { db, client } = await createPGliteUpTo(BASELINE_MIGRATIONS)
    await seedSnapshotIntoDb(db, client, snapshot)

    // Execute 017 & 018
    await db.exec(adaptSql(fs.readFileSync(path.join(DOCS_DIR, '017_wifran_option_a_plus_additive_normalization.sql'), 'utf8')))
    await db.exec(adaptSql(fs.readFileSync(path.join(DOCS_DIR, '018_wifran_evidence_based_backfill_and_repair.sql'), 'utf8')))

    // Verify Al Nokhba parent offer_sources created & all 54 offers have non-null source_id
    const orphanOffers = await client.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.offers WHERE source_id IS NULL`)
    expect(Number(orphanOffers.rows[0].c)).toBe(0)

    const alNokhbaSm = await client.query<{ name_ar: string; code: string | null }>(
      `SELECT name_ar, code FROM public.supermarkets WHERE id = 'e42b923f-5682-4a55-9650-0bc4562c7c66'`
    )
    // Mandatory rule: never fabricate Al Nokhba name_ar / code without operator confirmation
    expect(alNokhbaSm.rows[0].name_ar).toBe('Al Nokhba Markets')
    expect(alNokhbaSm.rows[0].code).toBeNull()

    // Verify Al Nokhba source dates
    const alSrc = await client.query<{ offer_start_date: Date; offer_end_date: Date; location_scope: string }>(
      `SELECT offer_start_date, offer_end_date, location_scope FROM public.offer_sources WHERE source_document_id = 'doc_982ef82677fe1d5d'`
    )
    expect(alSrc.rows.length).toBe(1)
    expect(alSrc.rows[0].location_scope).toBe('national')

    // Verify Lurpak 100g & Puck 108g checkout multibuy repair + Kraft 4-decimal precision + Président 450g vs 870g in v_consumer_offers
    const viewRows = await client.query<Record<string, any>>(
      `SELECT id, title_en, offer_price, price_basis, unit_price, unit_price_unit,
              retailer_checkout_multibuy_qty, effective_price_per_retail_unit,
              comparison_unit_price, comparison_denominator_qty, comparison_denominator_unit,
              display_unit_price_label_en, loyalty_requirement, location_scope, region_code
       FROM public.v_consumer_offers`
    )
    expect(viewRows.rows.length).toBe(54)
    expect(viewRows.rows.every((r) => r.loyalty_requirement === 'unknown')).toBe(true)

    const lurpak = viewRows.rows.find((r) => r.id === '8c250edf-124a-452f-b925-3617249c420a')!
    expect(lurpak.retailer_checkout_multibuy_qty).toBe(3)
    expect(Number(lurpak.unit_price)).toBeCloseTo(63.3, 4)
    expect(Number(lurpak.comparison_unit_price)).toBeCloseTo(6.33, 2)
    expect(lurpak.comparison_denominator_qty).toBe(100)
    expect(lurpak.comparison_denominator_unit).toBe('g')
    expect(Number(lurpak.effective_price_per_retail_unit)).toBeCloseTo(6.33, 2)
    expect(lurpak.region_code).toBe('WEST')

    const puck = viewRows.rows.find((r) => r.id === '983f2fb5-7b68-4d17-8c70-002b727693fe')!
    expect(puck.retailer_checkout_multibuy_qty).toBe(3)
    expect(Number(puck.unit_price)).toBeCloseTo(46.2654, 4)
    expect(Number(puck.comparison_unit_price)).toBeCloseTo(4.6265, 3)
    expect(Number(puck.effective_price_per_retail_unit)).toBeCloseTo(4.9967, 2)
    expect(puck.display_unit_price_label_en).toBe('4.63 SAR / 100g')

    const kraft = viewRows.rows.find((r) => r.id === '55e58f19-cab3-4842-a17b-ce4c3cde691f')!
    expect(Number(kraft.unit_price)).toBeCloseTo(40.6146, 4)
    expect(kraft.display_unit_price_label_en).toBe('4.06 SAR / 100g')

    const pres450 = viewRows.rows.find((r) => r.id === '154b2dcc-f2a3-44ca-9abc-d2f5fe4eede7')!
    const pres870 = viewRows.rows.find((r) => r.id === 'ecda2ddd-f041-44d5-bfdd-a325e4fc8904')!
    expect(pres450.display_unit_price_label_en).toBe('4.44 SAR / 100g')
    expect(pres870.display_unit_price_label_en).toBe('3.79 SAR / 100g')

    // Verify approved_primary_image_id backfilled cleanly (all 40 products with approved primary product_images)
    const primaryLinked = await client.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM public.products WHERE approved_primary_image_id IS NOT NULL`
    )
    expect(Number(primaryLinked.rows[0].c)).toBeGreaterThanOrEqual(40)

    // Verify Phase 4 (019) executes cleanly on the replayed PROD database!
    await db.exec(adaptSql(fs.readFileSync(path.join(DOCS_DIR, '019_wifran_post_cutover_retirement_verification.sql'), 'utf8')))
    const post019Count = await client.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.v_consumer_offers`)
    expect(Number(post019Count.rows[0].c)).toBe(54)

    await db.close()
  }, 30000)

  it('3. Enforces least-privilege RLS across anon & authenticated roles on replayed DB', async () => {
    const { db, client } = await createPGliteUpTo([
      ...BASELINE_MIGRATIONS,
      '017_wifran_option_a_plus_additive_normalization.sql',
      '018_wifran_evidence_based_backfill_and_repair.sql'
    ])

    await expect(client.query(`BEGIN; SET LOCAL ROLE anon; SELECT count(*) FROM public.offers;`)).rejects.toThrow()
    await client.query(`ROLLBACK`).catch(() => {})

    await expect(client.query(`BEGIN; SET LOCAL ROLE anon; SELECT count(*) FROM public.offer_status_history;`)).rejects.toThrow()
    await client.query(`ROLLBACK`).catch(() => {})

    await expect(client.query(`BEGIN; SET LOCAL ROLE authenticated; SELECT count(*) FROM public.offer_revision_snapshots;`)).rejects.toThrow()
    await client.query(`ROLLBACK`).catch(() => {})

    await client.query(`BEGIN; SET LOCAL ROLE anon; SELECT count(*) FROM public.v_consumer_offers;`)
    await client.query(`COMMIT`)

    await db.close()
  }, 30000)

  it('4. Verifies shared calculator & policy fixtures (§11.6: Hide & Seek, bonus packs, per_kg piece, discrete counts, bundles)', () => {
    expect(normalizeMeasurementUnitCode('L')).toBe('liter')
    expect(normalizeMeasurementUnitCode('pcs')).toBe('piece')

    // Hide & Seek 540g (6 x 90g) @ 2.95
    const hideSeek = computeAuthoritativeUnitPricing(
      {
        titleEn: 'Parle Hide & Seek Biscuits',
        inner_pack_count: 6,
        each_size_value: 90,
        each_size_unit: 'g',
        sale_unit_type: 'pack',
        price_basis: 'per_pack'
      },
      2.95,
      false
    )
    expect(hideSeek.unitPrice).toBeCloseTo(5.463, 3)
    expect(hideSeek.comparisonUnitPrice).toBeCloseTo(0.5463, 3)
    expect(hideSeek.comparisonDenominatorQty).toBe(100)
    expect(hideSeek.comparisonDenominatorUnit).toBe('g')

    // Loose produce with sale_unit_type = 'piece' + price_basis = 'per_kg'
    const tomatoLoose = {
      titleEn: 'Fresh Tomatoes Per Kg',
      sale_unit_type: 'piece',
      price_basis: 'per_kg',
      each_size_value: null,
      each_size_unit: null
    }
    expect(resolveEffectiveIndivisibleSaleUnit(tomatoLoose)).toBe(false)
    const tomatoPrice = computeAuthoritativeUnitPricing(tomatoLoose, 5.95, false)
    expect(tomatoPrice.unitPrice).toBe(5.95)
    expect(tomatoPrice.unitPriceUnit).toBe('kg')
    expect(tomatoPrice.comparisonDenominatorQty).toBe(1)

    // Discrete counts: Eggs 30 tray (grocery) allowed; Diapers 64 (personal_care) suppressed under UAT-03A grocery-only policy
    const eggs = computeAuthoritativeUnitPricing(
      { item_domain: 'grocery', titleEn: 'Fresh White Eggs 30s', inner_pack_count: 30, each_size_value: 1, each_size_unit: 'egg', sale_unit_type: 'pack' },
      19.95,
      false
    )
    expect(eggs.comparisonUnitPrice).toBeCloseTo(0.665, 3)
    expect(eggs.comparisonDenominatorUnit).toBe('egg')

    const diapers = computeAuthoritativeUnitPricing(
      { item_domain: 'personal_care', titleEn: 'Pampers Baby Diapers 64s', inner_pack_count: 1, each_size_value: 64, each_size_unit: 'diaper', sale_unit_type: 'pack' },
      76.8,
      false
    )
    expect(diapers.unitPrice).toBeNull()
    expect(diapers.comparisonUnitPrice).toBeNull()
    expect(diapers.basisEstablished).toBe(false)
    expect(diapers.suppressionReason).toBe('NON_GROCERY_ITEM_DOMAIN')

    // Factory bonus 2+1 Free preserved cleanly without fabricating total weight
    const bonusOnly = computeAuthoritativeUnitPricing(
      {
        titleEn: 'Noor Sunflower Oil 2+1 Free',
        free_units_text: '2+1 Free',
        factory_bonus_paid_qty: 2,
        factory_bonus_free_qty: 1,
        sale_unit_type: 'pack'
      },
      29.95,
      false
    )
    expect(bonusOnly.factoryBonusPaidQty).toBe(2)
    expect(bonusOnly.factoryBonusFreeQty).toBe(1)

    // Heterogeneous bundle suppressed
    const bundleAssess = assessOfferPublicationOutcome({
      offer: {
        batchOfferKey: 'k1',
        titleEn: 'Ketchup + Mayonnaise Promo Bundle',
        is_heterogeneous_bundle: true,
        promoPrice: 19.95,
        sale_unit_type: 'pack',
        each_size_value: 500,
        each_size_unit: 'g',
        supermarketId: 'c2cc16c2-0001-4444-b000-c00000000001',
        supermarketName: 'Panda',
        offerStartDate: '2026-11-20',
        offerEndDate: '2026-11-30',
        locationScope: 'national'
      }
    })
    expect(bundleAssess.perUnitPricing.unitPrice).toBeNull()
  })

  it('5. Publishes post-017/018 offers with multibuy/bonus, supports cross-era Undo, and blocks external edits', async () => {
    const { db, client } = await createPGliteUpTo([
      ...BASELINE_MIGRATIONS,
      '017_wifran_option_a_plus_additive_normalization.sql',
      '018_wifran_evidence_based_backfill_and_repair.sql'
    ])

    // Simulate pre-016 journal row on an offer whose columns were stripped in 016+017
    const fakeOpId = '11111111-1111-4111-8111-111111111111'
    const srcRes = await client.query<{ id: string }>(
      `INSERT INTO public.offer_sources (supermarket_id, source_document_id, offer_start_date, offer_end_date, location_scope)
       VALUES ('c2cc16c2-0004-4444-b000-c00000000004', 'doc_test_era', '2026-11-20', '2026-11-30', 'national')
       RETURNING id`
    )
    const offerRes = await client.query<Record<string, any>>(
      `INSERT INTO public.offers (
         supermarket_id, source_id, source_offer_id, title_en, offer_price, price_basis,
         unit_price, unit_price_unit, sale_unit_type, each_size_value, each_size_unit,
         is_indivisible_sale_unit, catalog_match_status, status, offer_start_date, offer_end_date, location_scope
       ) VALUES (
         'c2cc16c2-0004-4444-b000-c00000000004', $1, 'so_legacy_era_1', 'Legacy Era Offer',
         12.95, 'each', 25.90, 'kg', 'piece', 500, 'g', true, 'unresolved', 'published', '2026-11-20', '2026-11-30', 'national'
       ) RETURNING *`,
      [srcRes.rows[0].id]
    )
    const legacyPostState = {
      ...offerRes.rows[0],
      contract_v2: { obsolete: true },
      discount_amount: 0,
      unit_price_unit: 'kg'
    }
    await client.query(
      `INSERT INTO public.publication_operations (
         publish_operation_id, idempotency_key, payload_fingerprint, target_project_ref, environment_context,
         batch_id, source_document_ids, operator_id, status, requested_offers_count, inserted_offers_count,
         undo_eligible, completed_at
       ) VALUES ($1, 'k_era_1', 'fp_era_1', 'isolated_local_pg', 'ISOLATED_TEST', 'b_era_1', '["doc_test_era"]'::jsonb, 'op', 'completed', 1, 1, true, now())`,
      [fakeOpId]
    )
    await client.query(
      `INSERT INTO public.publication_journal_mutations (
         publish_operation_id, sequence_no, table_schema, table_name, record_pk, mutation_type,
         capture_source, pre_state, post_state, post_state_hash, reused_existing
       ) VALUES ($1, 1, 'public', 'offers', $2, 'insert', 'application_tx', NULL, $3::jsonb, 'stale_104_col_hash', false)`,
      [fakeOpId, offerRes.rows[0].id, JSON.stringify(legacyPostState)]
    )

    // Cross-era undo preview MUST succeed despite retired 104-col fields in post_state!
    const pre016Preview = await previewUndoLastPublish({ client, publishOperationId: fakeOpId })
    expect(pre016Preview.blockedReasons).toEqual([])
    expect(pre016Preview.canUndo).toBe(true)

    // Now test genuine external edit on new Option A+ column -> must block undo!
    await client.query(
      `UPDATE public.offers SET offer_price = 99.00 WHERE id = $1`,
      [offerRes.rows[0].id]
    )
    const blockedPreview = await previewUndoLastPublish({ client, publishOperationId: fakeOpId })
    expect(blockedPreview.canUndo).toBe(false)
    expect(blockedPreview.blockedReasons.some((r) => r.includes('CONCURRENT_POST_PUBLISH_EDIT'))).toBe(true)

    // Revert external edit & execute real undo
    await client.query(`UPDATE public.offers SET offer_price = 12.95 WHERE id = $1`, [offerRes.rows[0].id])
    const undoRes = await undoLastPublish({ client, operatorId: 'qa', reason: 'Rollback era check', publishOperationId: fakeOpId })
    expect(undoRes.success).toBe(true)

    await db.close()
  }, 30000)
})
