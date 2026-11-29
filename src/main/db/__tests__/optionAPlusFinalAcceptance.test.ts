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
import { previewUndoLastPublish, undoLastPublish } from '../publicationJournalAndUndoService'
import { createInMemoryStorageAdapter } from '../../storage/stagedStorageLifecycleService'
import { VerifiedMatchCacheService } from '../verifiedMatchCacheService'
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction'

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
    throw new Error(
      `MISSING_PROD_SNAPSHOT_FIXTURE: Protected PROD snapshot not found at ${SNAPSHOT_PATH}.`
    )
  }
  return JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'))
}

function adaptSqlForPGlite(sql: string): string {
  return sql
    .replace(/^\s*CREATE\s+EXTENSION\s+IF\s+NOT\s+EXISTS\s+["']?(?:pgcrypto|uuid-ossp)["']?(?:\s+WITH\s+SCHEMA\s+\w+)?\s*;/gim, '-- stripped extension')
    .replace(/^\s*CREATE\s+EXTENSION\s+["']?(?:pgcrypto|uuid-ossp)["']?(?:\s+WITH\s+SCHEMA\s+\w+)?\s*;/gim, '-- stripped extension')
}

async function execMigrationFile(db: PGlite, fname: string): Promise<void> {
  const fullPath = path.resolve(process.cwd(), 'project-knowledge/wifran_docs', fname)
  const sql = adaptSqlForPGlite(fs.readFileSync(fullPath, 'utf8'))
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
  if (!dump) throw new Error('Protected snapshot missing `.tables`.')

  await db.exec(`TRUNCATE public.offer_display_images, public.offer_status_history, public.offer_revision_snapshots, public.offers, public.product_images, public.products, public.offer_sources, public.supermarket_regions, public.supermarkets, public.categories, public.cities, public.regions, public.units, public.publication_storage_operations, public.publication_duplicate_skips, public.publication_journal_mutations, public.publication_operations, public.legacy_id_crosswalk RESTART IDENTITY CASCADE;`)

  for (const tbl of [
    'regions',
    'cities',
    'units',
    'categories',
    'supermarkets',
    'supermarket_regions',
    'offer_sources',
    'products'
  ]) {
    await insertRowsDynamic(client, tbl, dump[tbl] || [])
  }
  await db.exec(`SELECT setval(pg_get_serial_sequence('public.products','id'), COALESCE((SELECT MAX(id) FROM public.products), 1));`)

  for (const tbl of [
    'product_images',
    'publication_operations',
    'offers',
    'offer_display_images',
    'publication_journal_mutations',
    'publication_duplicate_skips',
    'publication_storage_operations',
    'legacy_id_crosswalk'
  ]) {
    await insertRowsDynamic(client, tbl, dump[tbl] || [])
  }
}

describe('Option A+ Final Acceptance Gate (Full 212-Mutation Replay, Populated Rollback, Semantic Undo, RLS & 019 Retirement)', () => {
  it('1. Replays ALL 212 journal mutations across 3 PROD operations, proves raw Al Nokhba dates, semantic Undo across 017/018/019, and blocks edits to new Option A+ cols', async () => {
    const snapshot = loadProtectedSnapshot()
    const { db, client } = await createPGliteUpTo(BASELINE_MIGRATIONS)
    await seedFullProtectedSnapshot(db, client, snapshot)

    // Verify exact raw REST Al Nokhba dates BEFORE 017/018
    const preAlNokhba = await client.query<{ d_start: string; d_end: string }>(
      `SELECT offer_start_date::text AS d_start, offer_end_date::text AS d_end
       FROM public.offers
       WHERE supermarket_id = 'e42b923f-5682-4a55-9650-0bc4562c7c66'
       GROUP BY 1, 2`
    )
    expect(preAlNokhba.rows).toEqual([{ d_start: '2026-11-16', d_end: '2026-11-30' }])

    // Execute 017 + 018
    await execMigrationFile(db, '017_wifran_option_a_plus_additive_normalization.sql')
    await execMigrationFile(db, '018_wifran_evidence_based_backfill_and_repair.sql')

    // Verify all 212 journal mutations preserved intact with classification metadata
    const jCountRes = await client.query<{ total: number; v: string }>(
      `SELECT count(*)::int AS total, MIN(journal_schema_version) AS v FROM public.publication_journal_mutations`
    )
    expect(jCountRes.rows[0].total).toBe(212)

    const opEras = await client.query<{ op: string; era: string; muts: number }>(
      `SELECT po.publish_operation_id::text AS op,
              po.migration_compatibility_metadata->>'schemaEra' AS era,
              count(pjm.id)::int AS muts
       FROM public.publication_operations po
       LEFT JOIN public.publication_journal_mutations pjm ON pjm.publish_operation_id = po.publish_operation_id
       GROUP BY 1, 2
       ORDER BY count(pjm.id) DESC`
    )
    expect(opEras.rows.map((r) => ({ era: r.era, muts: r.muts }))).toContainEqual({ era: 'post_016_47col', muts: 93 })
    expect(opEras.rows.map((r) => ({ era: r.era, muts: r.muts }))).toContainEqual({ era: 'pre_016_104col', muts: 92 })
    expect(opEras.rows.map((r) => ({ era: r.era, muts: r.muts }))).toContainEqual({ era: 'pre_016_104col', muts: 27 })

    // Verify Al Nokhba parent offer_sources & non-fabricated supermarkets master data
    const alSrc = await client.query<{ s: string; e: string; sc: string }>(
      `SELECT offer_start_date::text AS s, offer_end_date::text AS e, location_scope AS sc
       FROM public.offer_sources WHERE source_document_id = 'doc_982ef82677fe1d5d'`
    )
    expect(alSrc.rows).toEqual([{ s: '2026-11-16', e: '2026-11-30', sc: 'national' }])
    const alSup = await client.query<{ name_ar: string; code: string | null }>(
      `SELECT name_ar, code FROM public.supermarkets WHERE id = 'e42b923f-5682-4a55-9650-0bc4562c7c66'`
    )
    expect(alSup.rows).toEqual([{ name_ar: 'Al Nokhba Markets', code: null }])

    // GENUINE SEMANTIC UNDO CHECK: Danube c95be056 MUST be Undoable despite 018 repairs!
    const danubeOpRow = await client.query<{ id: string }>(
      `SELECT publish_operation_id::text AS id FROM public.publication_operations WHERE publish_operation_id::text LIKE 'c95be056%' LIMIT 1`
    )
    const danubeOpId = danubeOpRow.rows[0].id
    const c95OkPre019 = await previewUndoLastPublish({ client, publishOperationId: danubeOpId })
    expect(c95OkPre019.blockedReasons).toEqual([])
    expect(c95OkPre019.canUndo).toBe(true)

    // Editing newly added Option A+ columns MUST block Undo cleanly!
    const lurpakId = '8c250edf-124a-452f-b925-3617249c420a'
    await client.query(`UPDATE public.offers SET retailer_checkout_multibuy_qty = 4 WHERE id = $1`, [lurpakId])
    const blockedMultibuy = await previewUndoLastPublish({ client, publishOperationId: danubeOpId })
    expect(blockedMultibuy.canUndo).toBe(false)
    expect(blockedMultibuy.blockedReasons.some((r) => r.includes('retailer_checkout_multibuy_qty'))).toBe(true)
    await client.query(`UPDATE public.offers SET retailer_checkout_multibuy_qty = 3 WHERE id = $1`, [lurpakId])

    await client.query(`UPDATE public.offers SET override_start_date = '2026-11-19' WHERE id = $1`, [lurpakId])
    const blockedOverride = await previewUndoLastPublish({ client, publishOperationId: danubeOpId })
    expect(blockedOverride.canUndo).toBe(false)
    expect(blockedOverride.blockedReasons.some((r) => r.includes('override_start_date'))).toBe(true)
    await client.query(`UPDATE public.offers SET override_start_date = NULL WHERE id = $1`, [lurpakId])

    // Edit on parent offer_sources field propagates/blocks Undo cleanly
    await client.query(
      `UPDATE public.offer_sources SET offer_end_date = '2026-12-02' WHERE id = '98789488-e60f-4992-9c82-e6e284073c76'`
    )
    const blockedParent = await previewUndoLastPublish({ client, publishOperationId: danubeOpId })
    expect(blockedParent.canUndo).toBe(false)
    await client.query(
      `UPDATE public.offer_sources SET offer_end_date = '2026-12-01' WHERE id = '98789488-e60f-4992-9c82-e6e284073c76'`
    )

    // Edit on products.product_form blocks Undo cleanly
    const lurpakProdRes = await client.query<{ product_id: number }>(`SELECT product_id FROM public.offers WHERE id = $1`, [lurpakId])
    await client.query(`UPDATE public.products SET product_form = 'tub' WHERE id = $1`, [lurpakProdRes.rows[0].product_id])
    const blockedForm = await previewUndoLastPublish({ client, publishOperationId: danubeOpId })
    expect(blockedForm.canUndo).toBe(false)
    expect(blockedForm.blockedReasons.some((r) => r.includes('product_form'))).toBe(true)
    await client.query(`UPDATE public.products SET product_form = NULL WHERE id = $1`, [lurpakProdRes.rows[0].product_id])

    // Apply Phase 4 Retirement (019) on the full 54-offer PROD replay
    await execMigrationFile(db, '019_wifran_post_cutover_retirement_verification.sql')

    // Assert ALL EIGHT redundant offers columns are physically dropped!
    const remColsRes = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'offers'
         AND column_name = ANY($1::text[])`,
      [['supermarket_id', 'city_id', 'region_id', 'location_scope', 'offer_start_date', 'offer_end_date', 'source_document_id', 'source_pdf_sha256']]
    )
    expect(remColsRes.rows).toEqual([])

    const viewRows = await client.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM public.v_consumer_offers`)
    expect(viewRows.rows[0].cnt).toBe(54)

    // Danube Undo preview STILL succeeds post-019!
    const c95OkPost019 = await previewUndoLastPublish({ client, publishOperationId: danubeOpId })
    expect(c95OkPost019.blockedReasons).toEqual([])
    expect(c95OkPost019.canUndo).toBe(true)

    // Schema compatibility passes post-019
    const compat = await assessSchemaCompatibility({ pgClient: client, context: 'DEVELOPMENT_TEST', allowIsolatedTestDb: true })
    expect(compat.compatible).toBe(true)
    expect(compat.details['era:option_a_plus_retired_019']).toBe(true)

    await db.close()
  }, 45000)

  it('2. Populated 018 rollback & 017 rollback preserve unrelated pre-existing products/offers and fail loudly on post-018 conflicts', async () => {
    const snapshot = loadProtectedSnapshot()
    const { db, client } = await createPGliteUpTo(BASELINE_MIGRATIONS)
    await seedFullProtectedSnapshot(db, client, snapshot)
    await execMigrationFile(db, '017_wifran_option_a_plus_additive_normalization.sql')

    // Insert pre-existing brand, approved primary image, unrelated product, and unrelated buy_n=3 offer BEFORE 018
    const preBrandId = '22222222-2222-4222-8222-222222222222'
    await client.query(`INSERT INTO public.brands (id, name_en, slug, normalized_key) VALUES ($1, 'PreExistingBrand', 'pre-existing-brand', 'preexistingbrand')`, [preBrandId])
    const preProdRes = await client.query<{ id: number }>(
      `INSERT INTO public.products (name_en, brand_id, brand_name, each_size_value, each_size_unit, inner_pack_count, sale_unit_type, canonical_product_key, verification_status)
       VALUES ('PreExisting Item', $1, 'PreExistingBrand', 250, 'g', 1, 'piece', 'preexisting|250g', 'verified')
       RETURNING id`,
      [preBrandId]
    )
    const preProdId = preProdRes.rows[0].id
    const preImgRes = await client.query<{ id: string }>(
      `INSERT INTO public.product_images (product_id, role, storage_bucket, storage_object_path, public_url, mime_type, byte_size, content_sha256, approval_status)
       VALUES ($1, 'primary', 'product-images', 'products/sha256/pre.webp', 'https://cdn.example/pre.webp', 'image/webp', 1200, 'pre_sha', 'approved')
       RETURNING id`,
      [preProdId]
    )
    await client.query(`UPDATE public.products SET approved_primary_image_id = $1 WHERE id = $2`, [preImgRes.rows[0].id, preProdId])
    const preOfferRes = await client.query<{ id: string }>(
      `INSERT INTO public.offers (supermarket_id, source_offer_id, source_document_id, title_en, offer_price, price_basis, retailer_checkout_multibuy_qty, sale_unit_type, each_size_value, each_size_unit, is_indivisible_sale_unit, status, offer_start_date, offer_end_date, location_scope)
       VALUES ('c2cc16c2-0001-4444-b000-c00000000001', 'pre_buyn_keep', 'doc_pre', 'PreExisting Multibuy', 15.00, 'buy_n', 3, 'piece', 100, 'g', true, 'published', '2026-11-20', '2099-12-31', 'national')
       RETURNING id`
    )
    const preOfferId = preOfferRes.rows[0].id

    // Run 018
    await execMigrationFile(db, '018_wifran_evidence_based_backfill_and_repair.sql')

    // Derived price authority MUST prevent writer from bypassing calculation with stale unit_price = 77.77
    await client.query(`UPDATE public.offers SET unit_price = 77.77 WHERE id = '8c250edf-124a-452f-b925-3617249c420a'`)
    const guardedUnitPrice = await client.query<{ unit_price: string }>(
      `SELECT unit_price::text AS unit_price FROM public.offers WHERE id = '8c250edf-124a-452f-b925-3617249c420a'`
    )
    expect(Number(guardedUnitPrice.rows[0].unit_price)).toBeCloseTo(63.3, 4)

    // Genuine post-018 commercial input edit MUST abort rollback without mutating state
    await client.query(`UPDATE public.offers SET offer_price = 21.00 WHERE id = '8c250edf-124a-452f-b925-3617249c420a'`)
    let conflictErr: any = null
    try {
      await execMigrationFile(db, '018_wifran_evidence_based_backfill_and_repair_rollback.sql')
    } catch (e) {
      conflictErr = e
      await db.exec('ROLLBACK;').catch(() => {})
    }
    expect(String(conflictErr?.message || conflictErr)).toMatch(/ROLLBACK_018_CONFLICT/)
    await client.query(`UPDATE public.offers SET offer_price = 18.99 WHERE id = '8c250edf-124a-452f-b925-3617249c420a'`)

    // Clean 018 rollback
    await execMigrationFile(db, '018_wifran_evidence_based_backfill_and_repair_rollback.sql')

    // Unrelated pre-018 product & offer MUST remain untouched!
    const chkPreProd = await client.query<{ brand_id: string; img: string; key: string }>(
      `SELECT brand_id::text, approved_primary_image_id::text AS img, canonical_product_key AS key FROM public.products WHERE id = $1`,
      [preProdId]
    )
    expect(chkPreProd.rows[0]).toEqual({ brand_id: preBrandId, img: preImgRes.rows[0].id, key: 'preexisting|250g' })
    const chkPreOffer = await client.query<{ qty: number }>(
      `SELECT retailer_checkout_multibuy_qty AS qty FROM public.offers WHERE id = $1`,
      [preOfferId]
    )
    expect(chkPreOffer.rows[0].qty).toBe(3)

    // Remove the synthetic pre-existing test offer referencing buy_n=3 before clean 017 rollback (already reverted 018 repairs)
    await client.query(`DELETE FROM public.offers WHERE id = $1`, [preOfferId])
    await client.query(`UPDATE public.products SET approved_primary_image_id = NULL WHERE id = $1`, [preProdId])
    await client.query(`DELETE FROM public.product_images WHERE id = $1`, [preImgRes.rows[0].id])
    await client.query(`DELETE FROM public.products WHERE id = $1`, [preProdId])

    await execMigrationFile(db, '017_wifran_option_a_plus_additive_normalization_rollback.sql')
    const cols98 = await client.query<{ c: number }>(`SELECT count(*)::int AS c FROM information_schema.columns WHERE table_schema='public' AND table_name='v_consumer_offers'`)
    expect(cols98.rows[0].c).toBe(98)

    await db.close()
  }, 45000)

  it('3. Populated multi-user RLS isolation, privilege escalation block, primary-image & parent-leaflet triggers, and post-019 publish + Undo', async () => {
    const { db, client } = await createPGliteUpTo([
      ...BASELINE_MIGRATIONS,
      '017_wifran_option_a_plus_additive_normalization.sql',
      '018_wifran_evidence_based_backfill_and_repair.sql',
      '019_wifran_post_cutover_retirement_verification.sql'
    ])

    const userA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const userB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const cityRiyadh = 'a6f7b140-0001-4444-a000-000000000001'
    const supDanube = 'c2cc16c2-0004-4444-b000-c00000000004'

    await client.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'a@test.sa'), ($2, 'b@test.sa')`, [userA, userB])
    await client.query(`INSERT INTO public.profiles (id, role, display_name) VALUES ($1, 'user', 'User A'), ($2, 'user', 'User B')`, [userA, userB])

    // Pre-existing shared catalog product + primary image trigger tests
    const prodRes = await client.query<{ id: number }>(
      `INSERT INTO public.products (name_en, brand_name, each_size_value, each_size_unit, inner_pack_count, sale_unit_type, verification_status)
       VALUES ('Shared Product Milk', 'Almarai', 1, 'liter', 1, 'piece', 'verified') RETURNING id`
    )
    const sharedProdId = prodRes.rows[0].id
    const otherProdRes = await client.query<{ id: number }>(
      `INSERT INTO public.products (name_en, brand_name, each_size_value, each_size_unit, inner_pack_count, sale_unit_type, verification_status)
       VALUES ('Other Product', 'Almarai', 500, 'ml', 1, 'piece', 'verified') RETURNING id`
    )
    const imgPendingRes = await client.query<{ id: string }>(
      `INSERT INTO public.product_images (product_id, role, storage_bucket, storage_object_path, public_url, mime_type, byte_size, content_sha256, approval_status)
       VALUES ($1, 'primary', 'product-images', 'products/sha256/p1.webp', 'https://cdn.example/p1.webp', 'image/webp', 500, 'sha_p1', 'pending') RETURNING id`,
      [sharedProdId]
    )
    // Primary image integrity trigger MUST block linking unapproved image
    await expect(
      client.query(`UPDATE public.products SET approved_primary_image_id = $1 WHERE id = $2`, [imgPendingRes.rows[0].id, sharedProdId])
    ).rejects.toThrow()
    // Approve and link, then revoking approval MUST clear stale pointer on product automatically!
    await client.query(`UPDATE public.product_images SET approval_status = 'approved' WHERE id = $1`, [imgPendingRes.rows[0].id])
    await client.query(`UPDATE public.products SET approved_primary_image_id = $1 WHERE id = $2`, [imgPendingRes.rows[0].id, sharedProdId])
    await client.query(`UPDATE public.product_images SET approval_status = 'rejected' WHERE id = $1`, [imgPendingRes.rows[0].id])
    const clearedProd = await client.query<{ img: string | null }>(`SELECT approved_primary_image_id AS img FROM public.products WHERE id = $1`, [sharedProdId])
    expect(clearedProd.rows[0].img).toBeNull()
    // Re-approve and verify cross-product primary image link MUST throw!
    await client.query(`UPDATE public.product_images SET approval_status = 'approved' WHERE id = $1`, [imgPendingRes.rows[0].id])
    await client.query(`UPDATE public.products SET approved_primary_image_id = $1 WHERE id = $2`, [imgPendingRes.rows[0].id, sharedProdId])
    await expect(
      client.query(`UPDATE public.products SET approved_primary_image_id = $1 WHERE id = $2`, [imgPendingRes.rows[0].id, otherProdRes.rows[0].id])
    ).rejects.toThrow()

    // Publish a new post-019 offer batch (2 offers: 1 catalog linked reusing sharedProdId, 1 non-catalog loose Tomato per kg)
    const cacheTmp = path.join(path.dirname(SNAPSHOT_PATH), `tmp-cache-${Date.now()}`)
    const storage = createInMemoryStorageAdapter()
    const dummyImg = path.join(path.dirname(SNAPSHOT_PATH), `dummy-${Date.now()}.webp`)
    fs.writeFileSync(dummyImg, Buffer.from('RIFFxxxxWEBPVP8 '))
    try {
      const pubSvc = new CatalogPublicationService(new VerifiedMatchCacheService(cacheTmp, 'production'))
      const offers: UnifiedBatchOffer[] = [
        {
          batchOfferKey: 'b1:l1:1:o1',
          batchId: 'b_post019',
          leafletId: 'l1',
          sourceFileName: 'danube-post019.pdf',
          sourcePage: 1,
          sourceOfferId: 'post019_milk_1',
          sourcePdfPath: 'danube-post019.pdf',
          sourceDocumentId: 'doc_post019_leaflet',
          fileFingerprint: crypto.createHash('sha256').update('doc_post019_leaflet').digest('hex'),
          supermarketId: supDanube,
          supermarketName: 'Danube',
          offerStartDate: '2026-11-20',
          offerEndDate: '2099-12-31',
          locationScope: 'region',
          regionId: 'b144b6c8-2222-4444-b000-000000000002',
          titleEn: 'Almarai Fresh Milk 1L',
          titleAr: 'حليب المراعي طازج 1 لتر',
          brand: 'Almarai',
          promoPrice: 6.5,
          originalPrice: 8.5,
          price_basis: 'each',
          sale_unit_type: 'piece',
          each_size_value: 1,
          each_size_unit: 'liter',
          inner_pack_count: 1,
          isIndivisibleSaleUnit: true,
          matchedProductId: String(sharedProdId),
          matchDecision: 'existing_product_matched',
          status: 'ready',
          croppedEvidenceLocalPath: dummyImg
        } as any,
        {
          batchOfferKey: 'b1:l1:1:o2',
          batchId: 'b_post019',
          leafletId: 'l1',
          sourceFileName: 'danube-post019.pdf',
          sourcePage: 1,
          sourceOfferId: 'post019_tomato_2',
          sourcePdfPath: 'danube-post019.pdf',
          sourceDocumentId: 'doc_post019_leaflet',
          fileFingerprint: crypto.createHash('sha256').update('doc_post019_leaflet').digest('hex'),
          supermarketId: supDanube,
          supermarketName: 'Danube',
          offerStartDate: '2026-11-20',
          offerEndDate: '2099-12-31',
          locationScope: 'region',
          regionId: 'b144b6c8-2222-4444-b000-000000000002',
          titleEn: 'Fresh Tomatoes per kg',
          titleAr: 'طماطم طازجة للكيلو',
          promoPrice: 5.95,
          price_basis: 'per_kg',
          sale_unit_type: 'kg',
          isIndivisibleSaleUnit: false,
          matchDecision: 'new_product_created',
          status: 'ready',
          croppedEvidenceLocalPath: dummyImg
        } as any
      ]

      const manifest = {
        batchId: 'b_post019',
        schemaVersion: '1.0',
        status: 'completed',
        proposals: {
          'b1:l1:1:o1': {
            batchOfferKey: 'b1:l1:1:o1',
            decision: 'existing',
            matchedProductId: String(sharedProdId),
            operatorDecision: 'approved'
          },
          'b1:l1:1:o2': {
            batchOfferKey: 'b1:l1:1:o2',
            decision: 'unresolved',
            operatorDecision: 'pending'
          }
        },
        temporaryProducts: {},
        nonCatalogApprovals: {
          'b1:l1:1:o2': {
            decision: 'approved',
            approvedBy: 'qa_post019',
            approvedAt: new Date().toISOString()
          }
        },
        leaflets: []
      } as any

      const pubRes = await pubSvc.publishApprovedCatalogBatch({
        manifest,
        offers,
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true,
        enableImageUpload: false,
        storageAdapter: storage,
        operatorId: 'qa_post019'
      })
      expect(pubRes.success).toBe(true)
      expect(pubRes.insertedOffersCount).toBe(2)

      // Post-019 preflight + reconciler must detect exact already_published offers accurately without retired offers cols
      const post019Preflight = await pubSvc.assessPublicationPreflight({
        manifest,
        offers,
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true
      })
      expect(post019Preflight.reconciliationSummary?.alreadyPublishedCount).toBe(2)
      expect(post019Preflight.reconciliationSummary?.entries[0].classification).toBe('already_published')

      // Check post-019 v_consumer_offers projections
      const milkSourceOfferId = pubRes.sourceOfferIdByKey!['b1:l1:1:o1']
      const tomatoSourceOfferId = pubRes.sourceOfferIdByKey!['b1:l1:1:o2']
      const milkView = await client.query<any>(`SELECT * FROM public.v_consumer_offers WHERE source_offer_id = $1`, [milkSourceOfferId])
      expect(milkView.rows).toHaveLength(1)
      expect(Number(milkView.rows[0].comparison_unit_price)).toBeCloseTo(0.65, 2)
      expect(milkView.rows[0].comparison_denominator_qty).toBe(100)
      expect(milkView.rows[0].comparison_denominator_unit).toBe('ml')

      const tomView = await client.query<any>(`SELECT * FROM public.v_consumer_offers WHERE source_offer_id = $1`, [tomatoSourceOfferId])
      expect(tomView.rows).toHaveLength(1)
      expect(tomView.rows[0].effective_price_per_retail_unit).toBeNull()
      expect(tomView.rows[0].comparison_denominator_unit).toBe('kg')

      // Parent-leaflet child window validator rejects invalid override_end_date > parent offer_end_date
      await expect(
        client.query(`UPDATE public.offers SET override_end_date = '2100-01-01' WHERE id = $1`, [milkView.rows[0].id])
      ).rejects.toThrow()

      // Populate multi-user RLS rows referencing the published offer
      const milkOfferId = milkView.rows[0].id
      const listA = '10000000-0000-4000-8000-00000000000a'
      const listB = '10000000-0000-4000-8000-00000000000b'
      await client.query(`INSERT INTO public.saved_offers (user_id, offer_id) VALUES ($1, $3), ($2, $3)`, [userA, userB, milkOfferId])
      await client.query(`INSERT INTO public.shopping_lists (id, user_id, name, city_id) VALUES ($1, $3, 'List A', $5), ($2, $4, 'List B', $5)`, [listA, listB, userA, userB, cityRiyadh])
      await client.query(`INSERT INTO public.shopping_list_items (shopping_list_id, custom_name, offer_id, quantity) VALUES ($1, 'Milk', $3, 1), ($2, 'Milk B', $3, 2)`, [listA, listB, milkOfferId])

      // Verify genuine JWT user isolation as User A
      await db.exec(`
        BEGIN;
        SET LOCAL ROLE authenticated;
        SELECT set_config('request.jwt.claims', '{"sub":"${userA}","role":"authenticated"}', true);
      `)
      const aLists = await client.query<{ id: string }>(`SELECT id FROM public.shopping_lists`)
      expect(aLists.rows.map((r) => r.id)).toEqual([listA])
      const aItems = await client.query<{ shopping_list_id: string }>(`SELECT shopping_list_id FROM public.shopping_list_items`)
      expect(aItems.rows.map((r) => r.shopping_list_id)).toEqual([listA])
      const aSaved = await client.query<{ user_id: string }>(`SELECT user_id FROM public.saved_offers`)
      expect(aSaved.rows.map((r) => r.user_id)).toEqual([userA])

      // User A CANNOT insert into User B's list, escalate profiles.role, or read private/ledger tables; CAN read v_consumer_offers & RPC!
      const assertDenied = async (sqlText: string, params: any[] = []) => {
        await client.query(`SAVEPOINT rls_sp`)
        try {
          await client.query(sqlText, params)
          await client.query(`RELEASE SAVEPOINT rls_sp`)
          throw new Error(`RLS_EXPECTED_DENIAL_BUT_SUCCEEDED: ${sqlText}`)
        } catch (err: any) {
          if (String(err?.message || '').startsWith('RLS_EXPECTED_DENIAL_BUT_SUCCEEDED')) throw err
          await client.query(`ROLLBACK TO SAVEPOINT rls_sp`)
        }
      }

      await assertDenied(`INSERT INTO public.shopping_list_items (shopping_list_id, custom_name) VALUES ($1, 'Hack')`, [listB])
      await assertDenied(`UPDATE public.profiles SET role = 'admin' WHERE id = $1`, [userA])
      await assertDenied(`SELECT id FROM public.offers`)
      await assertDenied(`SELECT publish_operation_id FROM public.publication_operations`)
      await assertDenied(`SELECT id FROM public.offer_status_history`)
      await assertDenied(`SELECT id FROM public.offer_revision_snapshots`)
      await assertDenied(`SELECT id FROM public.migration_applied_repairs`)

      const aView = await client.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM public.v_consumer_offers WHERE id = $1`, [milkOfferId])
      expect(aView.rows[0].cnt).toBe(1)
      const aRpc = await client.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM public.get_consumer_offers_for_shopping_date('2026-11-26', 'a6f7b140-0002-4444-a000-000000000002', NULL) WHERE id = $1`, [milkOfferId])
      expect(aRpc.rows[0].cnt).toBe(1)
      await db.exec(`ROLLBACK;`)

      // Clean up RLS user refs before Undo
      await client.query(`DELETE FROM public.shopping_list_items WHERE offer_id = $1`, [milkOfferId])
      await client.query(`DELETE FROM public.saved_offers WHERE offer_id = $1`, [milkOfferId])

      // Execute Undo cleanly post-019 (removes 2 offers, preserves sharedProdId & pre-existing primary image!)
      const undoRes = await undoLastPublish({
        client,
        operatorId: 'qa_post019',
        reason: 'Post-019 Undo test',
        publishOperationId: pubRes.publishOperationId
      })
      expect(undoRes.success).toBe(true)
      const sharedStillExists = await client.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.products WHERE id = $1`, [sharedProdId])
      expect(sharedStillExists.rows[0].c).toBe(1)
    } finally {
      fs.rmSync(dummyImg, { force: true })
      fs.rmSync(cacheTmp, { recursive: true, force: true })
      await db.close()
    }
  }, 45000)
})
