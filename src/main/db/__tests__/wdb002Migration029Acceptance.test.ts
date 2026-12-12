import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
// @ts-expect-error pglite contrib subpath
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { CatalogPublicationService } from '../catalogPublicationService'
import { undoLastPublish } from '../publicationJournalAndUndoService'
import type { SqlQueryable } from '../schemaCompatibilityService'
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

async function createDb028(): Promise<PGlite> {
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
    CREATE TABLE IF NOT EXISTS storage.objects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      bucket_id text, name text, metadata jsonb DEFAULT '{}'::jsonb,
      created_at timestamptz DEFAULT now()
    );
  `)
  for (const file of MIGRATIONS_001_028) {
    const sql = adaptSql(fs.readFileSync(path.join(DOCS_DIR, file), 'utf8'))
    await db.exec(sql)
  }
  return db
}

describe('WDB-002 Migration 029 Acceptance & Rehearsal', () => {
  it('rehearses 028 -> 029 -> 028 rollback -> 029 cleanly and enforces eligibility, search, pagination, and tier consistency', async () => {
    const db = await createDb028()
    const sql029 = fs.readFileSync(path.join(DOCS_DIR, '029_wdb002_consumer_query_optimization.sql'), 'utf8')
    const sqlRollback = fs.readFileSync(path.join(DOCS_DIR, '029_wdb002_consumer_query_optimization_rollback.sql'), 'utf8')

    // 1. Apply 029 -> Rollback to 028 -> Re-apply 029
    await db.exec(sql029)
    const r029a = (await db.query<{ r: any }>(`SELECT public.check_wifran_schema_readiness() AS r`)).rows[0].r
    expect(r029a.schema_era).toBe('wpr_007f_normalized_028')
    expect(r029a.has_consumer_views_and_rpc).toBe(true)

    await db.exec(sqlRollback)
    const r028 = (await db.query<{ r: any }>(`SELECT public.check_wifran_schema_readiness() AS r`)).rows[0].r
    expect(r028.schema_era).toBe('wpr_007f_normalized_028')
    expect(r028.has_consumer_views_and_rpc).toBe(true)
    const idxRestored = await db.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM pg_indexes WHERE schemaname='public' AND indexname IN ('idx_offers_offer_source_id','uq_offer_display_images_active','idx_offer_sources_source_doc_id','idx_products_canonical_key')`
    )
    expect(Number(idxRestored.rows[0].c)).toBe(4)

    await db.exec(sql029)
    const r029b = (await db.query<{ r: any }>(`SELECT public.check_wifran_schema_readiness() AS r`)).rows[0].r
    expect(r029b.has_consumer_views_and_rpc).toBe(true)

    // 2. Seed test catalog (active, expired, future, draft, assortment, provisional, geo-scoped, loyalty)
    const catRows = (await db.query<{ id: string; slug: string }>(`SELECT id::text, slug FROM public.categories WHERE parent_id IS NOT NULL ORDER BY sort_order LIMIT 2`)).rows
    const catA = catRows[0]
    const catB = catRows[1] || catRows[0]
    const cityRows = (await db.query<{ id: string; region_id: string }>(`SELECT id, region_id FROM public.cities ORDER BY id LIMIT 2`)).rows
    const city1 = cityRows[0]
    const city2 = cityRows[1] || cityRows[0]
    const smRows = (await db.query<{ id: string; slug: string }>(`SELECT id, slug FROM public.supermarkets ORDER BY id LIMIT 2`)).rows
    const sm1 = smRows[0]

    const todayRes = (await db.query<{ d: string }>(`SELECT ((now() AT TIME ZONE 'Asia/Riyadh')::date)::text AS d`)).rows[0].d
    const today = new Date(`${todayRes}T00:00:00Z`)
    const iso = (deltaDays: number) => new Date(today.getTime() + deltaDays * 86400_000).toISOString().slice(0, 10)

    await db.exec(`
      INSERT INTO public.brands (id, name_ar, name_en, slug, normalized_key, is_active) VALUES
        ('00000000-0000-4000-b000-000000000011', 'المراعي', 'Almarai', 'almarai', 'almarai', true)
      ON CONFLICT DO NOTHING;

      INSERT INTO public.offer_sources (id, source_type, supermarket_id, source_document_id, pdf_sha256, file_name, offer_start_date, offer_end_date, location_scope, city_id, region_id, default_loyalty_requirement) VALUES
        ('00000000-0000-4000-c000-000000000011', 'leaflet_pdf', '${sm1.id}', 'doc-active', 'sha-a', 'a.pdf', '${iso(-1)}', '${iso(5)}', 'national', NULL, NULL, 'not_required'),
        ('00000000-0000-4000-c000-000000000012', 'leaflet_pdf', '${sm1.id}', 'doc-exp', 'sha-e', 'e.pdf', '${iso(-10)}', '${iso(-2)}', 'national', NULL, NULL, 'not_required'),
        ('00000000-0000-4000-c000-000000000013', 'leaflet_pdf', '${sm1.id}', 'doc-fut', 'sha-f', 'f.pdf', '${iso(2)}', '${iso(7)}', 'national', NULL, NULL, 'not_required'),
        ('00000000-0000-4000-c000-000000000014', 'leaflet_pdf', '${sm1.id}', 'doc-city2', 'sha-c2', 'c2.pdf', '${iso(-1)}', '${iso(5)}', 'city', '${city2.id}', NULL, 'required')
      ON CONFLICT DO NOTHING;

      INSERT INTO public.products (id, category_id, brand_id, name_en, name_ar, each_size_value, each_size_unit, inner_pack_count, sale_unit_type, identity_type, identity_quality, moderation_status, is_active)
      OVERRIDING SYSTEM VALUE VALUES
        (101, '${catA.id}'::uuid, '00000000-0000-4000-b000-000000000011'::uuid, 'Almarai Fresh Milk 1L', 'حليب المراعي طازج ١ لتر', 1000, 'ml', 1, 'pack', 'packaged_product', 'supported', 'clear', true),
        (102, '${catB.id}'::uuid, '00000000-0000-4000-b000-000000000011'::uuid, 'Almarai Laban Drink 1L', 'لبن المراعي ١ لتر', 1000, 'ml', 1, 'pack', 'packaged_product', 'provisional', 'clear', true),
        (103, '${catB.id}'::uuid, NULL, 'Hidden Member Biscuit', 'بسكويت عضو مخفي', 200, 'g', 1, 'pack', 'packaged_product', 'supported', 'clear', true)
      ON CONFLICT DO NOTHING;

      INSERT INTO public.offers (id, source_id, source_offer_id, title_en, title_ar, offer_price, original_price, original_price_basis, retailer_checkout_multibuy_qty, status, item_domain, assortment_status, resolution_scope, resolution_coverage, exception_category_id, sale_unit_type, each_size_value, each_size_unit, inner_pack_count, price_basis, promo_mechanic) VALUES
        ('00000000-0000-4000-d000-000000000101', '00000000-0000-4000-c000-000000000011', 'o-active', 'Almarai Fresh Milk 100% Pure', 'حليب المراعي ١٠٠٪', 9.00, 10.00, 'checkout_total', NULL, 'published', 'grocery', 'single_sku', 'single', 'complete', NULL, 'pack', 1000, 'ml', 1, 'each', 'standard_price'),
        ('00000000-0000-4000-d000-000000000102', '00000000-0000-4000-c000-000000000011', 'o-assort', 'Assorted Dairy Pack', 'تشكيلة ألبان', 15.00, 20.00, 'checkout_total', NULL, 'published', 'grocery', 'multiple_variants', 'assortment', 'partial', '${catB.id}'::uuid, 'pack', 1000, 'ml', 1, 'each', 'standard_price'),
        ('00000000-0000-4000-d000-000000000103', '00000000-0000-4000-c000-000000000011', 'o-draft', 'Draft Milk', 'حليب مسودة', 5.00, 8.00, 'checkout_total', NULL, 'draft', 'grocery', 'single_sku', 'single', 'complete', NULL, 'pack', 1000, 'ml', 1, 'each', 'standard_price'),
        ('00000000-0000-4000-d000-000000000104', '00000000-0000-4000-c000-000000000012', 'o-expired', 'Expired Milk', 'حليب منتهي', 4.00, 8.00, 'checkout_total', NULL, 'published', 'grocery', 'single_sku', 'single', 'complete', NULL, 'pack', 1000, 'ml', 1, 'each', 'standard_price'),
        ('00000000-0000-4000-d000-000000000105', '00000000-0000-4000-c000-000000000013', 'o-future', 'Future Milk', 'حليب مستقبلي', 6.00, 8.00, 'checkout_total', NULL, 'published', 'grocery', 'single_sku', 'single', 'complete', NULL, 'pack', 1000, 'ml', 1, 'each', 'standard_price'),
        ('00000000-0000-4000-d000-000000000106', '00000000-0000-4000-c000-000000000014', 'o-city2', 'City2 Loyalty Milk', 'حليب ولاء مدينة', 9.00, 12.00, 'checkout_total', NULL, 'published', 'grocery', 'single_sku', 'single', 'complete', NULL, 'pack', 1000, 'ml', 1, 'each', 'standard_price')
      ON CONFLICT DO NOTHING;

      INSERT INTO public.offer_product_associations (offer_id, product_id, member_order, is_primary, association_quality, exact_identity_candidate) VALUES
        ('00000000-0000-4000-d000-000000000101', 101, 1, true, 'supported', true),
        ('00000000-0000-4000-d000-000000000102', 102, 1, true, 'likely', false),
        ('00000000-0000-4000-d000-000000000102', 103, 2, false, 'likely', false),
        ('00000000-0000-4000-d000-000000000103', 101, 1, true, 'supported', true),
        ('00000000-0000-4000-d000-000000000104', 101, 1, true, 'supported', true),
        ('00000000-0000-4000-d000-000000000105', 101, 1, true, 'supported', true),
        ('00000000-0000-4000-d000-000000000106', 101, 1, true, 'supported', true)
      ON CONFLICT DO NOTHING;

      INSERT INTO public.offer_display_images (offer_id, storage_bucket, storage_object_path, public_url, mime_type, byte_size, content_sha256, source_kind, visual_subject_key, approval_status, rights_basis, reviewed_by) VALUES
        ('00000000-0000-4000-d000-000000000101', 'offer-display-images', 'crops/101.webp', 'https://swratbmclahjyekouned.supabase.co/storage/v1/object/public/offer-display-images/crops/101.webp', 'image/webp', 12000, 'sha-101', 'promotional_leaflet_crop', 's101', 'approved', 'operator_manual_verified', 'op'),
        ('00000000-0000-4000-d000-000000000103', 'offer-display-images', 'crops/103.webp', 'https://swratbmclahjyekouned.supabase.co/storage/v1/object/public/offer-display-images/crops/103.webp', 'image/webp', 12000, 'sha-103', 'promotional_leaflet_crop', 's103', 'approved', 'operator_manual_verified', 'op'),
        ('00000000-0000-4000-d000-000000000104', 'offer-display-images', 'crops/104.webp', 'https://swratbmclahjyekouned.supabase.co/storage/v1/object/public/offer-display-images/crops/104.webp', 'image/webp', 12000, 'sha-104', 'promotional_leaflet_crop', 's104', 'approved', 'operator_manual_verified', 'op'),
        ('00000000-0000-4000-d000-000000000105', 'offer-display-images', 'crops/105.webp', 'https://swratbmclahjyekouned.supabase.co/storage/v1/object/public/offer-display-images/crops/105.webp', 'image/webp', 12000, 'sha-105', 'promotional_leaflet_crop', 's105', 'approved', 'operator_manual_verified', 'op')
      ON CONFLICT DO NOTHING;
    `)

    await db.exec(`BEGIN READ ONLY; SET LOCAL ROLE anon;`)

    // 3. Direct anon RPC image target eligibility checks
    expect((await db.query(`SELECT * FROM public.get_offer_display_image_target('00000000-0000-4000-d000-000000000101')`)).rows).toHaveLength(1)
    expect((await db.query(`SELECT * FROM public.get_offer_display_image_target('00000000-0000-4000-d000-000000000103')`)).rows).toHaveLength(0) // draft
    expect((await db.query(`SELECT * FROM public.get_offer_display_image_target('00000000-0000-4000-d000-000000000104')`)).rows).toHaveLength(0) // expired
    expect((await db.query(`SELECT * FROM public.get_offer_display_image_target('00000000-0000-4000-d000-000000000105')`)).rows).toHaveLength(0) // future

    // 4. Search completeness (including associated member 103!), geo scope, future & historical dates
    const activeCity1 = (await db.query<{ id: string; comparison_tier: string; unit_price: string }>(
      `SELECT id::text, comparison_tier, unit_price::text FROM public.search_consumer_offers($1::date, $2, NULL, NULL, NULL, false, NULL, NULL, NULL, false, 'active_in_riyadh', 'offer_price_asc', 48, 0)`,
      [todayRes, city1.id]
    )).rows
    expect(activeCity1.map((r) => r.id)).toEqual([
      '00000000-0000-4000-d000-000000000101',
      '00000000-0000-4000-d000-000000000102'
    ])
    expect(activeCity1[0].comparison_tier).toBe('confirmed_exact')
    expect(activeCity1[1].comparison_tier).toBe('comparable_alternatives')
    expect(Number(activeCity1[0].unit_price)).toBeCloseTo(9.0, 2)

    // Associated member search ('Biscuit' / 'بسكويت' on product 103, member 2 of offer 102) + equivalent category counts
    const assocSearchEn = (await db.query<{ id: string }>(
      `SELECT id::text FROM public.search_consumer_offers($1::date, $2, NULL, NULL, NULL, false, 'Biscuit', NULL, NULL, false, 'active_in_riyadh', 'default', 48, 0)`,
      [todayRes, city1.id]
    )).rows
    expect(assocSearchEn.map((r) => r.id)).toEqual(['00000000-0000-4000-d000-000000000102'])
    const assocCatCountsEn = (await db.query<{ category_slug: string; offer_count: string }>(
      `SELECT category_slug, offer_count::text FROM public.get_consumer_category_counts($1::date, $2, NULL, NULL, 'Biscuit')`,
      [todayRes, city1.id]
    )).rows
    expect(assocCatCountsEn.find((c) => c.category_slug === catB.slug)?.offer_count).toBe('1')

    const assocSearchAr = (await db.query<{ id: string }>(
      `SELECT id::text FROM public.search_consumer_offers($1::date, $2, NULL, NULL, NULL, false, 'بسكويت', NULL, NULL, false, 'active_in_riyadh', 'default', 48, 0)`,
      [todayRes, city1.id]
    )).rows
    expect(assocSearchAr.map((r) => r.id)).toEqual(['00000000-0000-4000-d000-000000000102'])

    // Literal SQL LIKE wildcard escaping: '100%' matches ONLY 101, not 102
    const pctSearch = (await db.query<{ id: string }>(
      `SELECT id::text FROM public.search_consumer_offers($1::date, $2, NULL, NULL, NULL, false, '100%', NULL, NULL, false, 'active_in_riyadh', 'default', 48, 0)`,
      [todayRes, city1.id]
    )).rows
    expect(pctSearch.map((r) => r.id)).toEqual(['00000000-0000-4000-d000-000000000101'])
    const pctCounts = (await db.query<{ category_slug: string; offer_count: string }>(
      `SELECT category_slug, offer_count::text FROM public.get_consumer_category_counts($1::date, $2, NULL, NULL, '100%')`,
      [todayRes, city1.id]
    )).rows
    expect(pctCounts.find((c) => c.category_slug === catA.slug)?.offer_count).toBe('1')
    expect(pctCounts.find((c) => c.category_slug === catB.slug)).toBeUndefined()

    // Discount sorting across original_price_basis: 102 (buy 2 for 15 vs 10/unit => 25% off) ranks ahead of 101 (9 vs 10 => 10% off)
    const discOrder = (await db.query<{ id: string }>(
      `SELECT id::text FROM public.search_consumer_offers($1::date, $2, NULL, NULL, NULL, false, NULL, NULL, NULL, false, 'active_in_riyadh', 'discount_desc', 48, 0)`,
      [todayRes, city1.id]
    )).rows
    expect(discOrder.map((r) => r.id)).toEqual([
      '00000000-0000-4000-d000-000000000102',
      '00000000-0000-4000-d000-000000000101'
    ])

    // City2 sees loyalty offer 106; historical & future shopping dates work
    const city2Rows = (await db.query<{ id: string; is_loyalty_required: boolean }>(
      `SELECT id::text, is_loyalty_required FROM public.search_consumer_offers($1::date, $2, NULL, NULL, NULL, false, NULL, NULL, NULL, false, 'active_in_riyadh', 'default', 48, 0)`,
      [todayRes, city2.id]
    )).rows
    expect(city2Rows.some((r) => r.id === '00000000-0000-4000-d000-000000000106' && r.is_loyalty_required === true)).toBe(true)

    const futureRows = (await db.query<{ id: string }>(
      `SELECT id::text FROM public.search_consumer_offers($1::date, $2, NULL, NULL, NULL, false, NULL, NULL, NULL, false, 'active_in_riyadh', 'default', 48, 0)`,
      [iso(3), city1.id]
    )).rows
    expect(futureRows.some((r) => r.id === '00000000-0000-4000-d000-000000000105')).toBe(true)

    const expiredRows = (await db.query<{ id: string }>(
      `SELECT id::text FROM public.search_consumer_offers($1::date, $2, NULL, NULL, NULL, false, NULL, NULL, NULL, false, 'expired_in_riyadh', 'default', 48, 0)`,
      [todayRes, city1.id]
    )).rows
    expect(expiredRows.some((r) => r.id === '00000000-0000-4000-d000-000000000104')).toBe(true)

    // Deterministic limit=1 pagination
    const p1 = (await db.query<{ id: string }>(`SELECT id::text FROM public.search_consumer_offers($1::date, $2, NULL, NULL, NULL, false, NULL, NULL, NULL, false, 'active_in_riyadh', 'offer_price_asc', 1, 0)`, [todayRes, city1.id])).rows
    const p2 = (await db.query<{ id: string }>(`SELECT id::text FROM public.search_consumer_offers($1::date, $2, NULL, NULL, NULL, false, NULL, NULL, NULL, false, 'active_in_riyadh', 'offer_price_asc', 1, 1)`, [todayRes, city1.id])).rows
    expect(p1).toHaveLength(2) // limit+1
    expect(p2).toHaveLength(1)
    expect(p1[1].id).toBe(p2[0].id)

    // Category counts & association view consistency
    const catCounts = (await db.query<{ category_slug: string; offer_count: string }>(`SELECT category_slug, offer_count::text FROM public.get_consumer_category_counts($1::date, $2, NULL, NULL, NULL)`, [todayRes, city1.id])).rows
    expect(catCounts.find((c) => c.category_slug === catA.slug)?.offer_count).toBe('1')

    const assocRows = (await db.query<{ offer_id: string; comparison_tier: string }>(
      `SELECT offer_id::text, comparison_tier FROM public.v_consumer_offer_product_associations WHERE offer_id IN ('00000000-0000-4000-d000-000000000101','00000000-0000-4000-d000-000000000102') ORDER BY member_order`
    )).rows
    expect(assocRows.filter((a) => a.offer_id.endsWith('101'))[0].comparison_tier).toBe('confirmed_exact')
    expect(assocRows.filter((a) => a.offer_id.endsWith('102')).every((a) => a.comparison_tier === 'comparable_alternatives')).toBe(true)

    await db.exec(`ROLLBACK;`)
    await db.close()
  }, 60_000)

  it('publishes and executes Undo Last Publish cleanly against Migration 029', async () => {
    const db = await createDb028()
    const sql029 = fs.readFileSync(path.join(DOCS_DIR, '029_wdb002_consumer_query_optimization.sql'), 'utf8')
    await db.exec(sql029)

    const client: SqlQueryable = {
      query: async <T = any>(sql: string, params?: any[]) => {
        const res = await db.query<T>(sql, params)
        return { rows: res.rows, rowCount: res.rows.length }
      }
    }

    const rt = (await db.query<{ reset_generation: number; catalog_epoch_id: string }>(`SELECT reset_generation, catalog_epoch_id::text FROM public.system_runtime_state WHERE id = true`)).rows[0]
    const smId = (await db.query<{ id: string }>(`SELECT id FROM public.supermarkets ORDER BY id LIMIT 1`)).rows[0].id
    const tax = getApprovedTaxonomyData().categories.find((c) => Boolean(c.parent_category_unique_id))!
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-029-pub-'))

    try {
      const pdfPath = path.join(tmpDir, 'test.pdf')
      fs.writeFileSync(pdfPath, '%PDF-1.4\n%029pub\n')
      const cropPath = path.join(tmpDir, 'crop_1.webp')
      await sharp({ create: { width: 80, height: 80, channels: 3, background: { r: 220, g: 230, b: 240 } } }).webp().toFile(cropPath)

      const todayRes = (await db.query<{ d: string }>(`SELECT ((now() AT TIME ZONE 'Asia/Riyadh')::date)::text AS d`)).rows[0].d
      const today = new Date(`${todayRes}T00:00:00Z`)
      const endIso = new Date(today.getTime() + 5 * 86400_000).toISOString().slice(0, 10)

      const offerKey = 'batch-029:leaflet-001:1:offer-029-1'
      const tempProdId = 'NEW-029-001'
      const pubService = new CatalogPublicationService()
      const storageStore = new Map<string, Buffer>()
      const storageAdapter = {
        async uploadObject(bucket: string, key: string, buf: Buffer) {
          storageStore.set(`${bucket}/${key}`, buf)
          return {
            path: key,
            publicUrl: `https://gykrbpykjhpyrdrinkuk.supabase.co/storage/v1/object/public/${bucket}/${key}`
          }
        },
        async objectExists(bucket: string, key: string) {
          return storageStore.has(`${bucket}/${key}`)
        },
        async deleteObject(bucket: string, key: string) {
          storageStore.delete(`${bucket}/${key}`)
          return { error: null }
        },
        async deleteObjects(bucket: string, keys: string[]) {
          for (const k of keys) storageStore.delete(`${bucket}/${k}`)
          return { error: null }
        },
        getPublicUrl(bucket: string, key: string) {
          return `https://gykrbpykjhpyrdrinkuk.supabase.co/storage/v1/object/public/${bucket}/${key}`
        },
        async bucketExists() { return true }
      } as any

      const pubRes = await pubService.publishApprovedCatalogBatch({
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        storageAdapter,
        enableImageUpload: true,
        operatorId: 'wdb002-029-tester',
        allowIsolatedTestDb: true,
        attemptJournalPath: path.join(tmpDir, 'attempt.json'),
        leafletMetadataById: {
          'leaflet-001': {
            leafletId: 'leaflet-001',
            sourceDocumentId: 'doc_029_pub',
            pdfSha256: 'fp_029_pub_sha256_000000000000000000000000000000000000000000000000',
            fileName: 'test.pdf',
            supermarketId: smId,
            offerStartDate: todayRes,
            offerEndDate: endIso,
            locationScope: 'national'
          }
        },
        offers: [
          {
            batchOfferKey: offerKey,
            batchId: 'batch-029',
            leafletId: 'leaflet-001',
            sourceFileName: 'test.pdf',
            sourcePdfPath: pdfPath,
            sourceOfferId: 'offer-029-1',
            sourceDocumentId: 'doc_029_pub',
            sourcePage: 1,
            supermarketId: smId,
            supermarketName: 'Panda',
            locationScope: 'national',
            offerStartDate: todayRes,
            offerEndDate: endIso,
            titleEn: 'Pub029 Fresh Milk 1L',
            titleAr: 'حليب نشر ٠٢٩ ١ لتر',
            brand: 'Brand029',
            brandEn: 'Brand029',
            brandAr: 'براند ٠٢٩',
            promoPrice: 11.5,
            originalPrice: 15.0,
            originalPriceBasis: 'checkout_total',
            priceBasis: 'each',
            saleUnitType: 'pack',
            each_size_value: 1000,
            each_size_unit: 'ml',
            inner_pack_count: 1,
            category: 'grocery',
            assortment_status: 'single_sku',
            approvedTaxonomyId: tax.category_unique_id,
            offerCardCropPath: cropPath,
            croppedEvidenceLocalPath: cropPath,
            sourceOfferAnchor: 'anc_029_1',
            status: 'ready',
            canonical: {
              reconciled_v3: {
                non_grocery_specs: { domain: 'grocery' }
              }
            }
          } as any
        ],
        manifest: {
          batchId: 'batch-029',
          runId: 'run-029',
          matchingDatabaseContext: 'DEVELOPMENT_TEST',
          wprSessionId: 'wpr-029',
          wprResetGeneration: rt.reset_generation,
          wprCatalogEpochId: rt.catalog_epoch_id,
          temporaryProducts: {
            [tempProdId]: {
              temporaryId: tempProdId,
              productNameEn: 'Pub029 Fresh Milk 1L',
              productNameAr: 'حليب نشر ٠٢٩ ١ لتر',
              brandNameEn: 'Brand029',
              brandNameAr: 'براند ٠٢٩',
              approvedTaxonomyId: tax.category_unique_id,
              eachSizeValue: 1000,
              eachSizeUnit: 'ml',
              innerPackCount: 1,
              saleUnitType: 'pack',
              wprIdentityType: 'packaged_product',
              wprIdentityQuality: 'supported',
              exactIdentityCandidate: true
            }
          },
          proposals: {
            [offerKey]: {
              batchOfferKey: offerKey,
              sourceOfferId: 'offer-029-1',
              sourcePage: 1,
              leafletId: 'leaflet-001',
              decision: 'temporary',
              temporaryId: tempProdId,
              confidenceScore: 0.99,
              matchMethod: 'wpr_v2',
              wprResolution: {
                resBatchId: 'batch-029_wpr_b01',
                status: 'mapped',
                scope: 'single',
                coverage: 'complete',
                associationQuality: 'supported',
                exactComparisonAllowed: true,
                exactIdentityCandidate: true,
                approvedTaxonomyId: tax.category_unique_id,
                memberLinks: [
                  {
                    targetKind: 'new',
                    reconciledTemporaryKey: tempProdId,
                    quality: 'supported',
                    scope: 'single'
                  }
                ]
              }
            }
          }
        } as any
      })

      expect(pubRes.success).toBe(true)
      expect(pubRes.publishedOffersCount).toBe(1)

      // Verify search_consumer_offers returns the published offer under ROLE anon
      await db.exec(`BEGIN READ ONLY; SET LOCAL ROLE anon;`)
      const found = (await db.query<{ id: string; comparison_tier: string }>(
        `SELECT id::text, comparison_tier FROM public.search_consumer_offers($1::date, NULL, NULL, NULL, NULL, false, 'Pub029', NULL, NULL, false, 'active_in_riyadh', 'default', 48, 0)`,
        [todayRes]
      )).rows
      expect(found).toHaveLength(1)
      expect(found[0].comparison_tier).toBe('confirmed_exact')
      await db.exec(`ROLLBACK;`)

      // Undo Last Publish against Migration 029
      const undoRes = await undoLastPublish({
        client,
        operatorId: 'wdb002-029-tester',
        reason: 'Verify undo on Migration 029',
        publishOperationId: pubRes.publishOperationId,
        storageAdapter
      })
      expect(undoRes.success).toBe(true)
      expect((await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.offers`)).rows[0].c).toBe(0)
      expect((await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.products`)).rows[0].c).toBe(0)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
      await db.close()
    }
  }, 60_000)
})
