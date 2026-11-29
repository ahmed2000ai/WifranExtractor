import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { PGlite } from '@electric-sql/pglite'
// @ts-expect-error pglite contrib subpath
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { describe, expect, it, vi } from 'vitest'
import type { SqlQueryable } from '../schemaCompatibilityService'
import { assessSchemaCompatibility } from '../schemaCompatibilityService'
import { CatalogPublicationService } from '../catalogPublicationService'
import { previewUndoLastPublish, undoLastPublish } from '../publicationJournalAndUndoService'
import { createInMemoryStorageAdapter } from '../../storage/stagedStorageLifecycleService'
import { VerifiedMatchCacheService } from '../verifiedMatchCacheService'
import { BrandGroupingService } from '../brandGroupingService'
import { retrieveBroadCandidates } from '../twoStageCandidateRetrievalService'
import { analyzeOfferCatalogCandidates } from '../productCatalogResolutionService'
import { buildAliasOfferEvidenceForCompatibility, proposeProductAlias } from '../productAliasStagingService'
import * as supabaseAdminModule from '../supabaseAdminClient'

const ALL_MIGRATIONS = [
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
  '020_retire_legacy_product_default_pack_columns.sql'
]

function adaptSqlForPGlite(sql: string): string {
  return sql
    .replace(/^\s*CREATE\s+EXTENSION\s+IF\s+NOT\s+EXISTS\s+["']?(?:pgcrypto|uuid-ossp)["']?(?:\s+WITH\s+SCHEMA\s+\w+)?\s*;/gim, '-- stripped extension')
    .replace(/^\s*CREATE\s+EXTENSION\s+["']?(?:pgcrypto|uuid-ossp)["']?(?:\s+WITH\s+SCHEMA\s+\w+)?\s*;/gim, '-- stripped extension')
}

async function createCleanPost020PGlite(): Promise<{ db: PGlite; client: SqlQueryable }> {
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

  for (const fname of ALL_MIGRATIONS) {
    const fullPath = path.resolve(process.cwd(), 'project-knowledge/wifran_docs', fname)
    const sql = adaptSqlForPGlite(fs.readFileSync(fullPath, 'utf8'))
    try {
      await db.exec(sql)
    } catch (err: any) {
      throw new Error(`Migration failed in ${fname}: ${err?.message || err}`)
    }
  }

  // Clean 001 seed sample commercial offers if any; keep reference tables intact (simulating clean pre-launch DB)
  await db.exec(`
    DELETE FROM public.offers;
    DELETE FROM public.offer_sources;
    DELETE FROM public.products;
    DELETE FROM public.brands;
  `)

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

function makeDummyPng(dir: string, name: string): string {
  const filePath = path.join(dir, name)
  // Minimal valid 1x1 transparent PNG
  const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
  fs.writeFileSync(filePath, Buffer.from(pngB64, 'base64'))
  return filePath
}

describe('Final Schema Freeze (Migration 020), Clean-DB Lifecycle & Catalog Matching Integrity', () => {
  it('1. Migration 020 retires legacy product default cols, completes original_price_basis view projection, and passes compatibility check', async () => {
    const { db, client } = await createCleanPost020PGlite()
    try {
      const colCountsRes = await client.query<{ table_name: string; col_count: number }>(`
        SELECT table_name, COUNT(*)::int AS col_count
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name IN ('offers', 'products', 'offer_sources')
        GROUP BY table_name
      `)
      const counts = Object.fromEntries(colCountsRes.rows.map((r) => [r.table_name, r.col_count]))
      expect(counts.offers).toBe(48)
      expect(counts.products).toBe(29)
      expect(counts.offer_sources).toBe(18)
      expect(counts.offers + counts.products + counts.offer_sources).toBe(95)

      const retiredCols = await client.query<{ column_name: string }>(`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'products'
          AND column_name IN ('default_pack_size_value', 'default_pack_size_unit', 'default_unit_type')
      `)
      expect(retiredCols.rows).toEqual([])

      const viewCols = await client.query<{ column_name: string }>(`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
      `)
      expect(viewCols.rows.length).toBe(111)
      expect(viewCols.rows.some((r) => r.column_name === 'original_price_basis')).toBe(true)

      const compat = await assessSchemaCompatibility({ pgClient: client, context: 'DEVELOPMENT_TEST', allowIsolatedTestDb: true })
      expect(compat.compatible).toBe(true)
      expect(compat.details['era:option_a_plus_final_020']).toBe(true)
      expect(compat.details['products:legacy_default_pack_cols_retired']).toBe(true)
      expect(compat.details['view:v_consumer_offers_original_price_basis']).toBe(true)
    } finally {
      await db.close()
    }
  }, 45000)

  it('2. Clean-DB full pre-launch lifecycle: empty catalog -> provisional/verified brands -> multibuy/bonus original_price_basis -> 9-NULL -> non-catalog -> replay/selective -> Undo', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-clean-020-'))
    const { db, client } = await createCleanPost020PGlite()
    try {
      const dummyImg = makeDummyPng(tmpDir, 'crop.png')
      const pubSvc = new CatalogPublicationService(new VerifiedMatchCacheService(path.join(tmpDir, 'cache.json')))
      const storage = createInMemoryStorageAdapter()

      const smRes = await client.query<{ id: string; slug: string }>(`SELECT id, slug FROM public.supermarkets ORDER BY slug`)
      const smDanube = smRes.rows.find((r) => /danube/i.test(r.slug))?.id || smRes.rows[0].id
      const smTamimi = smRes.rows.find((r) => /tamimi/i.test(r.slug))?.id || smRes.rows[1].id
      const regRes = await client.query<{ id: string }>(`SELECT id FROM public.regions LIMIT 1`)
      const regionId = regRes.rows[0].id

      const shaLeaflet1 = crypto.createHash('sha256').update('clean-danube-leaflet-1').digest('hex')
      const offersBatch1: any[] = [
        {
          batchOfferKey: 'b1:l1:1:o1',
          batchId: 'b_clean_1',
          leafletId: 'l_danube_1',
          sourceFileName: 'danube-1.pdf',
          sourcePage: 1,
          sourceOfferId: 'clean_o1_almarai_milk',
          sourcePdfPath: 'danube-1.pdf',
          sourceDocumentId: 'doc_clean_danube_1',
          sourceFileFingerprint: shaLeaflet1,
          supermarketId: smDanube,
          supermarketName: 'Danube',
          offerStartDate: '2026-12-01',
          offerEndDate: '2099-12-31',
          locationScope: 'region',
          regionId,
          titleEn: 'Almarai Fresh Milk Full Cream 1L',
          titleAr: 'حليب المراعي طازج كامل الدسم 1 لتر',
          brand: 'Almarai',
          brandEn: 'Almarai',
          brandAr: 'المراعي',
          promoPrice: 6.5,
          originalPrice: 8.5,
          price_basis: 'each',
          sale_unit_type: 'piece',
          each_size_value: 1,
          each_size_unit: 'liter',
          inner_pack_count: 1,
          isIndivisibleSaleUnit: true,
          status: 'ready',
          croppedEvidenceLocalPath: dummyImg
        },
        {
          batchOfferKey: 'b1:l1:1:o2',
          batchId: 'b_clean_1',
          leafletId: 'l_danube_1',
          sourceFileName: 'danube-1.pdf',
          sourcePage: 1,
          sourceOfferId: 'clean_o2_lurpak_multibuy_unknown_orig',
          sourcePdfPath: 'danube-1.pdf',
          sourceDocumentId: 'doc_clean_danube_1',
          sourceFileFingerprint: shaLeaflet1,
          supermarketId: smDanube,
          supermarketName: 'Danube',
          offerStartDate: '2026-12-01',
          offerEndDate: '2099-12-31',
          locationScope: 'region',
          regionId,
          titleEn: 'Lurpak Butter 100g 3x Checkout Multibuy',
          titleAr: 'زبدة لورباك 100 جم 3 حبات',
          brand: 'Lurpak',
          brandEn: 'Lurpak',
          promoPrice: 18.99,
          originalPrice: 24.95, // printed original without explicit checkout_total basis -> suppressed via 'unknown'
          price_basis: 'buy_n',
          promotion_mechanic: 'multibuy',
          sale_unit_type: 'piece',
          each_size_value: 100,
          each_size_unit: 'g',
          inner_pack_count: 1,
          retailer_checkout_multibuy_qty: 3,
          isIndivisibleSaleUnit: true,
          status: 'ready',
          croppedEvidenceLocalPath: dummyImg
        },
        {
          batchOfferKey: 'b1:l1:1:o3',
          batchId: 'b_clean_1',
          leafletId: 'l_danube_1',
          sourceFileName: 'danube-1.pdf',
          sourcePage: 1,
          sourceOfferId: 'clean_o3_puck_multibuy_explicit_checkout',
          sourcePdfPath: 'danube-1.pdf',
          sourceDocumentId: 'doc_clean_danube_1',
          sourceFileFingerprint: shaLeaflet1,
          supermarketId: smDanube,
          supermarketName: 'Danube',
          offerStartDate: '2026-12-01',
          offerEndDate: '2099-12-31',
          locationScope: 'region',
          regionId,
          titleEn: 'Puck Spread 108g 3x Explicitly Comparable',
          titleAr: 'جبنة بوك 108 جم 3 حبات',
          brand: 'Puck',
          brandEn: 'Puck',
          promoPrice: 14.99,
          originalPrice: 29.85,
          original_price_basis: 'checkout_total',
          price_basis: 'buy_n',
          promotion_mechanic: 'multibuy',
          sale_unit_type: 'piece',
          each_size_value: 108,
          each_size_unit: 'g',
          inner_pack_count: 1,
          retailer_checkout_multibuy_qty: 3,
          isIndivisibleSaleUnit: true,
          status: 'ready',
          croppedEvidenceLocalPath: dummyImg
        },
        {
          batchOfferKey: 'b1:l1:1:o4',
          batchId: 'b_clean_1',
          leafletId: 'l_danube_1',
          sourceFileName: 'danube-1.pdf',
          sourcePage: 1,
          sourceOfferId: 'clean_o4_bonus_pack',
          sourcePdfPath: 'danube-1.pdf',
          sourceDocumentId: 'doc_clean_danube_1',
          sourceFileFingerprint: shaLeaflet1,
          supermarketId: smDanube,
          supermarketName: 'Danube',
          offerStartDate: '2026-12-01',
          offerEndDate: '2099-12-31',
          locationScope: 'region',
          regionId,
          titleEn: 'Sunbullah Puff Pastry 3x500g 2+1 Free',
          titleAr: 'عجينة السنبلة 3×500 جم 2+1 مجانا',
          brand: 'Sunbulah',
          brandEn: 'Sunbulah',
          promoPrice: 30,
          originalPrice: null,
          price_basis: 'factory_packaged_bonus',
          sale_unit_type: 'pack',
          each_size_value: 500,
          each_size_unit: 'g',
          total_content_value: 1500,
          total_content_unit: 'g',
          inner_pack_count: 3, // Total 3 packs (bonus already included) -> 1.5kg -> 20 SAR/kg, never double-counted
          bonus_already_included_in_inner_count: true,
          factory_bonus_paid_qty: 2,
          factory_bonus_free_qty: 1,
          isIndivisibleSaleUnit: true,
          status: 'ready',
          croppedEvidenceLocalPath: dummyImg
        },
        {
          batchOfferKey: 'b1:l1:1:o4b',
          batchId: 'b_clean_1',
          leafletId: 'l_danube_1',
          sourceFileName: 'danube-1.pdf',
          sourcePage: 1,
          sourceOfferId: 'clean_o4b_bonus_missing_total',
          sourcePdfPath: 'danube-1.pdf',
          sourceDocumentId: 'doc_clean_danube_1',
          sourceFileFingerprint: shaLeaflet1,
          supermarketId: smDanube,
          supermarketName: 'Danube',
          offerStartDate: '2026-12-01',
          offerEndDate: '2099-12-31',
          locationScope: 'region',
          regionId,
          titleEn: 'Sunbullah Crispy Strip Bonus Pack 500g 2+1 Free',
          titleAr: 'سبرنج رول السنبلة 500 جم 2+1 مجانا',
          brand: 'Sunbulah',
          brandEn: 'Sunbulah',
          promoPrice: 30,
          originalPrice: null,
          price_basis: 'factory_packaged_bonus',
          sale_unit_type: 'pack',
          each_size_value: 500,
          each_size_unit: 'g',
          inner_pack_count: null, // Missing total purchased pack/weight content -> unit_price must be suppressed
          factory_bonus_paid_qty: 2,
          factory_bonus_free_qty: 1,
          isIndivisibleSaleUnit: true,
          status: 'ready',
          croppedEvidenceLocalPath: dummyImg
        },
        {
          batchOfferKey: 'b1:l1:1:o5',
          batchId: 'b_clean_1',
          leafletId: 'l_danube_1',
          sourceFileName: 'danube-1.pdf',
          sourcePage: 1,
          sourceOfferId: 'clean_o5_all_nullable_null',
          sourcePdfPath: 'danube-1.pdf',
          sourceDocumentId: 'doc_clean_danube_1',
          sourceFileFingerprint: shaLeaflet1,
          supermarketId: smDanube,
          supermarketName: 'Danube',
          offerStartDate: '2026-12-01',
          offerEndDate: '2099-12-31',
          locationScope: 'region',
          regionId,
          titleEn: 'Fresh Carrots Unbranded Loose 1kg',
          titleAr: 'جزر طازج سائب 1 كجم',
          brandStatus: 'unknown',
          promoPrice: 4.5,
          originalPrice: null,
          price_basis: 'per_kg',
          sale_unit_type: 'kg',
          each_size_value: 1,
          each_size_unit: 'kg',
          inner_pack_count: null,
          isIndivisibleSaleUnit: false,
          status: 'ready',
          croppedEvidenceLocalPath: dummyImg
        },
        {
          batchOfferKey: 'b1:l1:1:o6',
          batchId: 'b_clean_1',
          leafletId: 'l_danube_1',
          sourceFileName: 'danube-1.pdf',
          sourcePage: 1,
          sourceOfferId: 'clean_o6_deferred_item',
          sourcePdfPath: 'danube-1.pdf',
          sourceDocumentId: 'doc_clean_danube_1',
          sourceFileFingerprint: shaLeaflet1,
          supermarketId: smDanube,
          supermarketName: 'Danube',
          offerStartDate: '2026-12-01',
          offerEndDate: '2099-12-31',
          locationScope: 'region',
          regionId,
          titleEn: 'Deferred Olive Oil 500ml',
          titleAr: 'زيت زيتون مؤجل 500 مل',
          brand: 'Rahma',
          brandEn: 'Rahma',
          promoPrice: 19.95,
          originalPrice: null,
          price_basis: 'each',
          sale_unit_type: 'piece',
          each_size_value: 500,
          each_size_unit: 'ml',
          inner_pack_count: 1,
          isIndivisibleSaleUnit: true,
          status: 'ready',
          croppedEvidenceLocalPath: dummyImg
        }
      ]

      const manifest1 = {
        batchId: 'b_clean_1',
        schemaVersion: '1.0',
        status: 'completed',
        proposals: {
          'b1:l1:1:o1': { batchOfferKey: 'b1:l1:1:o1', decision: 'temporary', temporaryId: 'tmp_almarai_1l', operatorDecision: 'approved' },
          'b1:l1:1:o2': { batchOfferKey: 'b1:l1:1:o2', decision: 'temporary', temporaryId: 'tmp_lurpak_100g', operatorDecision: 'approved' },
          'b1:l1:1:o3': { batchOfferKey: 'b1:l1:1:o3', decision: 'temporary', temporaryId: 'tmp_puck_108g', operatorDecision: 'proposed' },
          'b1:l1:1:o4': { batchOfferKey: 'b1:l1:1:o4', decision: 'temporary', temporaryId: 'tmp_sunbulah_500g', operatorDecision: 'approved' },
          'b1:l1:1:o4b': { batchOfferKey: 'b1:l1:1:o4b', decision: 'unresolved', operatorDecision: 'pending' },
          'b1:l1:1:o5': { batchOfferKey: 'b1:l1:1:o5', decision: 'unresolved', operatorDecision: 'pending' },
          'b1:l1:1:o6': { batchOfferKey: 'b1:l1:1:o6', decision: 'temporary', temporaryId: 'tmp_rahma_500ml', operatorDecision: 'approved' }
        },
        temporaryProducts: {
          tmp_almarai_1l: {
            temporaryId: 'tmp_almarai_1l', brandKey: 'almarai', brandNameEn: 'Almarai', brandNameAr: 'المراعي',
            productNameEn: 'Almarai Fresh Milk Full Cream 1L', productNameAr: 'حليب المراعي طازج كامل الدسم 1 لتر',
            eachSizeValue: 1, eachSizeUnit: 'liter', innerPackCount: 1, saleUnitType: 'piece',
            operatorDecision: 'approved', sourceOfferKeys: ['b1:l1:1:o1']
          },
          tmp_lurpak_100g: {
            temporaryId: 'tmp_lurpak_100g', brandKey: 'lurpak', brandNameEn: 'Lurpak', brandNameAr: null,
            productNameEn: 'Lurpak Butter 100g', productNameAr: 'زبدة لورباك 100 جم',
            eachSizeValue: 100, eachSizeUnit: 'g', innerPackCount: 1, saleUnitType: 'piece',
            operatorDecision: 'approved', sourceOfferKeys: ['b1:l1:1:o2']
          },
          tmp_puck_108g: {
            temporaryId: 'tmp_puck_108g', brandKey: 'puck', brandNameEn: 'Puck', brandNameAr: null,
            productNameEn: 'Puck Spread 108g', productNameAr: 'جبنة بوك 108 جم',
            eachSizeValue: 108, eachSizeUnit: 'g', innerPackCount: 1, saleUnitType: 'piece',
            operatorDecision: 'proposed', sourceOfferKeys: ['b1:l1:1:o3']
          },
          tmp_sunbulah_500g: {
            temporaryId: 'tmp_sunbulah_500g', brandKey: 'sunbulah', brandNameEn: 'Sunbulah', brandNameAr: null,
            productNameEn: 'Sunbullah Puff Pastry 500g', productNameAr: 'عجينة السنبلة 500 جم',
            eachSizeValue: 500, eachSizeUnit: 'g', innerPackCount: 3, saleUnitType: 'pack',
            operatorDecision: 'approved', sourceOfferKeys: ['b1:l1:1:o4']
          },
          tmp_rahma_500ml: {
            temporaryId: 'tmp_rahma_500ml', brandKey: 'rahma', brandNameEn: 'Rahma', brandNameAr: null,
            productNameEn: 'Deferred Olive Oil 500ml', productNameAr: 'زيت زيتون مؤجل 500 مل',
            eachSizeValue: 500, eachSizeUnit: 'ml', innerPackCount: 1, saleUnitType: 'piece',
            operatorDecision: 'approved', sourceOfferKeys: ['b1:l1:1:o6']
          }
        },
        nonCatalogApprovals: {
          'b1:l1:1:o4b': { decision: 'approved', category: 'valid_grocery_unresolved_sku', approvedBy: 'qa_020', approvedAt: new Date().toISOString() },
          'b1:l1:1:o5': { decision: 'approved', category: 'loose_produce', approvedBy: 'qa_020', approvedAt: new Date().toISOString() }
        },
        leaflets: []
      } as any

      // Selective publication: publish first 6 offers, leave o6 deferred!
      const pub1 = await pubSvc.publishApprovedCatalogBatch({
        manifest: manifest1,
        offers: offersBatch1,
        selectedOfferKeys: ['b1:l1:1:o1', 'b1:l1:1:o2', 'b1:l1:1:o3', 'b1:l1:1:o4', 'b1:l1:1:o4b', 'b1:l1:1:o5'],
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true,
        enableImageUpload: false,
        storageAdapter: storage,
        operatorId: 'qa_020'
      })
      expect(pub1.success).toBe(true)
      expect(pub1.insertedOffersCount).toBe(6)
      expect(pub1.createdProductsCount).toBe(4)

      // Check authoritative brand association on products + consumer view projections!
      const brandsCount = await client.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM public.brands`)
      expect(brandsCount.rows[0].cnt).toBe(4)

      const prodsWithBrands = await client.query<{ id: number; brand_name: string; brand_id: string | null }>(
        `SELECT id, brand_name, brand_id::text FROM public.products ORDER BY id`
      )
      expect(prodsWithBrands.rows.every((r) => Boolean(r.brand_id))).toBe(true)

      const viewRows = await client.query<Record<string, any>>(
        `SELECT o.source_item_number, v.source_offer_id, v.product_id, v.exact_identity_status, v.brand_id::text, v.original_price_basis,
                v.source_reported_original_price::float8 AS orig_p, v.discount_amount::float8 AS disc_a,
                v.discount_percentage::float8 AS disc_pct, v.unit_price::float8 AS unit_p, v.unit_price_unit
         FROM public.v_consumer_offers v
         JOIN public.offers o ON o.id = v.id
         ORDER BY o.source_item_number`
      )
      const bySrc = Object.fromEntries(viewRows.rows.map((r) => [r.source_item_number, r]))

      // o1: ordinary comparable discount + approved SKU -> exact_identity_status='verified_sku' & discount computed
      expect(bySrc.clean_o1_almarai_milk.original_price_basis).toBe('per_retail_unit')
      expect(bySrc.clean_o1_almarai_milk.disc_a).toBe(2)
      expect(bySrc.clean_o1_almarai_milk.unit_p).toBe(6.5)
      expect(bySrc.clean_o1_almarai_milk.unit_price_unit).toBe('liter')

      // o2: multibuy with unsupported original_price_basis -> original_price_basis='unknown', discount suppressed
      expect(bySrc.clean_o2_lurpak_multibuy_unknown_orig.original_price_basis).toBe('unknown')
      expect(bySrc.clean_o2_lurpak_multibuy_unknown_orig.orig_p).toBe(24.95)
      expect(bySrc.clean_o2_lurpak_multibuy_unknown_orig.disc_a).toBeNull()
      expect(bySrc.clean_o2_lurpak_multibuy_unknown_orig.disc_pct).toBeNull()
      expect(bySrc.clean_o2_lurpak_multibuy_unknown_orig.unit_p).toBe(63.3)

      // o3: provisional temporary product + explicit multibuy checkout_total -> provisional unresolved SKU + discount computed!
      expect(bySrc.clean_o3_puck_multibuy_explicit_checkout.original_price_basis).toBe('checkout_total')
      expect(bySrc.clean_o3_puck_multibuy_explicit_checkout.exact_identity_status).toBe('unresolved')
      expect(bySrc.clean_o3_puck_multibuy_explicit_checkout.disc_a).toBe(14.86)

      // o4: factory bonus 2+1 * 500g = 1.5kg -> 30 / 1.5 = 20 SAR/kg (no double-counting)
      expect(bySrc.clean_o4_bonus_pack.unit_p).toBe(20)
      expect(bySrc.clean_o4_bonus_pack.unit_price_unit).toBe('kg')
      expect(bySrc.clean_o4_bonus_pack.original_price_basis).toBeNull()

      // o4b: factory bonus pack missing total purchased content -> unit_price suppressed cleanly
      expect(bySrc.clean_o4b_bonus_missing_total.unit_p).toBeNull()
      expect(bySrc.clean_o4b_bonus_missing_total.unit_price_unit).toBeNull()

      // o5: non-catalog 9-nullable NULLs succeed cleanly
      expect(bySrc.clean_o5_all_nullable_null.product_id).toBeNull()
      expect(bySrc.clean_o5_all_nullable_null.unit_p).toBe(4.5)

      // Second retailer (Tamimi) reusing existing Almarai 1L product + publishing remaining deferred o6 cleanly!
      const almaraiId = String(prodsWithBrands.rows.find((r) => r.brand_name === 'Almarai')!.id)
      const shaTamimi = crypto.createHash('sha256').update('clean-tamimi-leaflet-1').digest('hex')
      const pub2 = await pubSvc.publishApprovedCatalogBatch({
        manifest: {
          batchId: 'b_clean_2',
          schemaVersion: '1.0',
          status: 'completed',
          proposals: {
            'b2:l2:1:t1': { batchOfferKey: 'b2:l2:1:t1', decision: 'existing', matchedProductId: almaraiId, operatorDecision: 'approved' }
          },
          temporaryProducts: {},
          nonCatalogApprovals: {},
          leaflets: []
        } as any,
        offers: [
          {
            batchOfferKey: 'b2:l2:1:t1',
            batchId: 'b_clean_2',
            leafletId: 'l_tamimi_1',
            sourceFileName: 'tamimi-1.pdf',
            sourcePage: 1,
            sourceOfferId: 'clean_tamimi_almarai_milk',
            sourcePdfPath: 'tamimi-1.pdf',
            sourceDocumentId: 'doc_clean_tamimi_1',
            sourceFileFingerprint: shaTamimi,
            supermarketId: smTamimi,
            supermarketName: 'Tamimi',
            offerStartDate: '2026-12-01',
            offerEndDate: '2099-12-31',
            locationScope: 'national',
            titleEn: 'Almarai Fresh Milk Full Cream 1L',
            titleAr: 'حليب المراعي 1 لتر',
            brand: 'Almarai',
            promoPrice: 6.25,
            price_basis: 'each',
            sale_unit_type: 'piece',
            each_size_value: 1,
            each_size_unit: 'liter',
            inner_pack_count: 1,
            isIndivisibleSaleUnit: true,
            status: 'ready',
            croppedEvidenceLocalPath: dummyImg
          } as any
        ],
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true,
        enableImageUpload: false,
        storageAdapter: storage,
        operatorId: 'qa_020'
      })
      expect(pub2.success).toBe(true)
      expect(pub2.insertedOffersCount).toBe(1)
      expect(pub2.createdProductsCount).toBe(0)

      // Duplicate prevention replay on Tamimi batch creates 0 new offers
      const pub2Replay = await pubSvc.publishApprovedCatalogBatch({
        manifest: {
          batchId: 'b_clean_2',
          schemaVersion: '1.0',
          status: 'completed',
          proposals: {
            'b2:l2:1:t1': { batchOfferKey: 'b2:l2:1:t1', decision: 'existing', matchedProductId: almaraiId, operatorDecision: 'approved' }
          },
          temporaryProducts: {},
          nonCatalogApprovals: {},
          leaflets: []
        } as any,
        offers: [
          {
            batchOfferKey: 'b2:l2:1:t1',
            batchId: 'b_clean_2',
            leafletId: 'l_tamimi_1',
            sourceFileName: 'tamimi-1.pdf',
            sourcePage: 1,
            sourceOfferId: 'clean_tamimi_almarai_milk',
            sourcePdfPath: 'tamimi-1.pdf',
            sourceDocumentId: 'doc_clean_tamimi_1',
            sourceFileFingerprint: shaTamimi,
            supermarketId: smTamimi,
            supermarketName: 'Tamimi',
            offerStartDate: '2026-12-01',
            offerEndDate: '2099-12-31',
            locationScope: 'national',
            titleEn: 'Almarai Fresh Milk Full Cream 1L',
            titleAr: 'حليب المراعي 1 لتر',
            brand: 'Almarai',
            promoPrice: 6.25,
            price_basis: 'each',
            sale_unit_type: 'piece',
            each_size_value: 1,
            each_size_unit: 'liter',
            inner_pack_count: 1,
            isIndivisibleSaleUnit: true,
            status: 'ready',
            croppedEvidenceLocalPath: dummyImg
          } as any
        ],
        idempotencyKey: 'manual_replay_diff_key',
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true,
        enableImageUpload: false,
        storageAdapter: storage,
        operatorId: 'qa_020'
      })
      expect(pub2Replay.insertedOffersCount).toBe(0)
      expect(pub2Replay.unchangedNoopCount).toBe(1)

      // Remaining deferred offer o6 can still be published in follow-up batch!
      const pub1Deferred = await pubSvc.publishApprovedCatalogBatch({
        manifest: manifest1,
        offers: offersBatch1,
        selectedOfferKeys: ['b1:l1:1:o6'],
        idempotencyKey: 'clean_batch1_deferred_o6',
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true,
        enableImageUpload: false,
        storageAdapter: storage,
        operatorId: 'qa_020'
      })
      expect(pub1Deferred.success).toBe(true)
      expect(pub1Deferred.insertedOffersCount).toBe(1)

      // Post-020 Undo succeeds cleanly on latest operation!
      const undoPrev = await previewUndoLastPublish({ client, publishOperationId: pub1Deferred.publishOperationId })
      expect(undoPrev.canUndo).toBe(true)
      const undoExec = await undoLastPublish({
        client,
        operatorId: 'qa_020',
        publishOperationId: pub1Deferred.publishOperationId,
        reason: 'QA clean-DB post-020 Undo verification'
      })
      expect(undoExec.blockedReasons).toEqual([])
      expect(undoExec.success).toBe(true)
      const remO6 = await client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.offers WHERE source_item_number = 'clean_o6_deferred_item'`
      )
      expect(remO6.rows[0].cnt).toBe(0)
    } finally {
      await db.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 60000)

  it('3. §6.1–6.4 Catalog Matching Integrity: null inner_pack_count preserved, query errors/null counts fail closed, deterministic primary image selection, and analyzeOfferCatalogCandidates parent join', async () => {
    const svc = new BrandGroupingService()

    const mockIdentity: any = {
      identityKey: 'nadec|milk|1liter_xunknown',
      normalizedAttrs: {
        brandKey: 'nadec',
        brandNameEn: 'Nadec',
        brandNameAr: 'نادك',
        brandStatus: 'known',
        productNameEn: 'Nadec Fresh Milk 1L',
        productNameAr: 'حليب نادك طازج 1 لتر',
        eachSizeValue: 1,
        eachSizeUnit: 'liter',
        innerPackCount: null,
        saleUnitType: 'piece'
      },
      memberOffers: []
    }
    const mockGroup: any = {
      brandKey: 'nadec',
      brandNameEn: 'Nadec',
      brandNameAr: 'نادك',
      brandStatus: 'known',
      uniqueIdentities: [mockIdentity],
      candidates: [],
      totalBrandProducts: 0
    }

    // §6.1 Do NOT coerce missing inner_pack_count to 1 in mapRowToCandidate or rankCandidatesForIdentities
    const mappedMissingPack = (svc as any).mapRowToCandidate(
      {
        id: 501,
        name_en: 'Nadec Fresh Milk 1L',
        name_ar: 'حليب نادك 1 لتر',
        brand_name: 'Nadec',
        variant_or_flavor: null,
        each_size_value: 1,
        each_size_unit: 'liter',
        inner_pack_count: null,
        approved_primary_image_id: 'img-pref-1'
      },
      mockGroup
    )
    expect(mappedMissingPack.packCount).toBeNull()
    expect(mappedMissingPack.approvedPrimaryImageId).toBe('img-pref-1')

    // Candidate with known packCount=1 and higher text match shouldn't tie with null pack via fake +15 bonus
    const ranked = svc.rankCandidatesForIdentities(
      [
        {
          id: 'cand-null-pack',
          brand: 'Nadec',
          nameAr: 'حليب نادك 1 لتر',
          nameEn: 'Nadec Milk 1L',
          variant: null,
          sizeValue: 1,
          sizeUnit: 'liter',
          packCount: null
        },
        {
          id: 'cand-explicit-1pack',
          brand: 'Nadec',
          nameAr: 'حليب نادك طازج',
          nameEn: 'Nadec Fresh',
          variant: null,
          sizeValue: 1,
          sizeUnit: 'liter',
          packCount: 1
        }
      ],
      [
        {
          ...mockIdentity,
          normalizedAttrs: { ...mockIdentity.normalizedAttrs, innerPackCount: 1 }
        }
      ]
    )
    expect(ranked[0].id).toBe('cand-explicit-1pack')

    // §6.2 Fail closed when Supabase count is null/unavailable or error occurs (retrieveBrandCandidates & verifyAbsenceInBrandCatalog)
    const mkQueryBuilder = (handler: (table: string, state: any) => any) => {
      const state: any = { filters: [], head: false, selectCols: '' }
      const b: any = {
        select: (cols: string, opts?: any) => {
          state.selectCols = cols
          state.head = Boolean(opts?.head)
          return b
        },
        or: (f: string) => { state.filters.push({ op: 'or', f }); return b },
        in: (c: string, v: any[]) => { state.filters.push({ op: 'in', c, v }); return b },
        eq: (c: string, v: any) => { state.filters.push({ op: 'eq', c, v }); return b },
        ilike: (c: string, v: any) => { state.filters.push({ op: 'ilike', c, v }); return b },
        limit: (n: number) => { state.limit = n; return b },
        then: (resolve: any, reject: any) => Promise.resolve(handler(state._table, state)).then(resolve, reject)
      }
      return (table: string) => { state._table = table; return b }
    }

    const sbNullCount: any = {
      from: mkQueryBuilder((_t, st) => (st.head ? { count: null, error: null } : { data: [], error: null }))
    }
    const retNullCount = await svc.retrieveBrandCandidates(sbNullCount, mockGroup)
    expect(retNullCount.retrievalCompleteness).toBe('insufficient')

    const sbSizeErr: any = {
      from: mkQueryBuilder((_t, st) => {
        if (st.head) return { count: null, error: { message: 'timeout' } }
        return { data: [], error: null }
      })
    }
    const absNullSize = await svc.verifyAbsenceInBrandCatalog(sbSizeErr, mockGroup, mockIdentity)
    expect(absNullSize.isExhaustivelyAbsent).toBe(false)
    expect(absNullSize.coverage).toBe('inconclusive')

    // §6.3 Deterministic approved image selection preferring products.approved_primary_image_id over role='primary'
    const candsForImg = [mappedMissingPack]
    const sbImages: any = {
      from: mkQueryBuilder((table) => {
        if (table === 'product_images') {
          return {
            error: null,
            data: [
              { id: 'img-other-primary', product_id: 501, public_url: 'https://cdn.example/other.webp', role: 'primary', approval_status: 'approved', created_at: '2026-11-25T12:00:00Z' },
              { id: 'img-pref-1', product_id: 501, public_url: 'https://cdn.example/approved-primary.webp', role: 'front', approval_status: 'approved', created_at: '2026-11-20T12:00:00Z' },
              { id: 'img-unapproved', product_id: 501, public_url: 'https://cdn.example/bad.webp', role: 'primary', approval_status: 'rejected', created_at: '2026-11-26T12:00:00Z' }
            ]
          }
        }
        return { data: [], error: null }
      })
    }
    await (svc as any).enrichCandidatesWithProductImages(sbImages, candsForImg)
    expect(candsForImg[0].imageUrl).toBe('https://cdn.example/approved-primary.webp')

    // §6.2 twoStageCandidateRetrievalService propagates item_name_complete lookup failure (does not silently drop non-schema errors)
    const sbTwoStageErr: any = {
      from: mkQueryBuilder((_t, st) => {
        if (st.filters.some((f: any) => /milk/i.test(JSON.stringify(f)))) {
          return { data: null, count: null, error: { message: 'connection reset by peer' } }
        }
        return { data: [], count: 0, error: null }
      })
    }
    const twoStageRes = await retrieveBroadCandidates(
      {
        titleEn: 'Milk',
        titleAr: null,
        eachSizeValue: 1,
        eachSizeUnit: 'liter',
        innerPackCount: 1,
        brandId: null,
        brandName: null
      },
      { supabaseClient: sbTwoStageErr }
    )
    expect(twoStageRes.hasLookupFailure).toBe(true)

    // §6.4 analyzeOfferCatalogCandidates queries offer_sources!inner(supermarket_id) cleanly instead of retired offers.supermarket_id
    const seenSelects: string[] = []
    const seenEqs: Array<[string, any]> = []
    const mockAdminClient: any = {
      from: (table: string) => {
        const b: any = {
          select: (cols: string) => {
            if (table === 'offers') seenSelects.push(cols)
            return b
          },
          eq: (col: string, val: any) => {
            if (table === 'offers') seenEqs.push([col, val])
            return b
          },
          in: () => b,
          then: (resolve: any) => Promise.resolve({ data: [], error: null }).then(resolve)
        }
        return b
      }
    }
    const spy = vi.spyOn(supabaseAdminModule, 'getSupabaseAdminClient').mockReturnValue(mockAdminClient)
    try {
      const resAnalysis = await analyzeOfferCatalogCandidates({ supermarketId: 'sup-uuid-1' })
      expect(resAnalysis.totalOffers).toBe(0)
      const topLevelSelect = seenSelects[0].replace(/\([^)]*\)/g, '')
      expect(seenSelects[0]).toContain('offer_sources!inner')
      expect(topLevelSelect).not.toMatch(/\bsupermarket_id\b/)
      expect(seenEqs).toContainEqual(['offer_sources.supermarket_id', 'sup-uuid-1'])
      expect(seenEqs).not.toContainEqual(['supermarket_id', 'sup-uuid-1'])
    } finally {
      spy.mockRestore()
    }
  })

  it('4. Bounded Alias Compatibility Fixture: Al Safi 12x1L derives pack evidence without copying target SKU and rejects 6x1L, single 1L, unknown packaging & different variants', async () => {
    const alSafi12x1L = {
      id: 101,
      name_en: 'Al Safi Long Life Full Cream Milk',
      name_ar: 'حليب الصافي طويل الأجل كامل الدسم',
      item_name_complete: 'Al Safi Long Life Full Cream Milk 12x1L',
      canonical_product_key: 'al-safi:al-safi-long-life-full-cream-milk:full-cream:1:l:12:pack',
      brand_name: 'Al Safi',
      brand_name_en: 'Al Safi',
      brand_name_ar: 'الصافي',
      variant_or_flavor: 'Full Cream',
      each_size_value: 1,
      each_size_unit: 'l',
      inner_pack_count: 12,
      sale_unit_type: 'pack',
      verification_status: 'verified',
      verified: true
    }

    // 1. Source evidence derives sale_unit_type='pack' cleanly (matches verified 12x1L SKU)
    const derived12x1L = buildAliasOfferEvidenceForCompatibility('Al Safi Full Cream Milk 12x1L', {
      brandEn: 'Al Safi',
      sizeValue: 1,
      sizeUnit: 'l',
      packCount: 12,
      variantEn: 'Full Cream'
    })
    expect(derived12x1L.sale_unit_type).toBe('pack')

    const match12x1L = await proposeProductAlias(
      {
        aliasText: 'Al-Safi UHT Full Cream Milk 12x1000ml',
        proposedProductId: '101',
        language: 'en',
        proposingOperatorId: 'qa_alias',
        sourceEvidence: {
          brandEn: 'Al Safi',
          sizeValue: 1000,
          sizeUnit: 'ml',
          packCount: 12,
          variantEn: 'Full Cream'
        }
      },
      { catalogProducts: [alSafi12x1L], inMemoryProposals: [] }
    )
    expect(match12x1L.success).toBe(true)
    expect(match12x1L.proposal?.status).toBe('pending_review')
    expect(match12x1L.proposal?.compatibilityResult.isCompatible).toBe(true)

    // 2. Preserves unknown packaging as 'unknown' and refuses to blindly copy target 12x1L packaging
    const ambiguousSource = buildAliasOfferEvidenceForCompatibility('Al Safi Milk Carton', {
      brandEn: 'Al Safi'
    })
    expect(ambiguousSource.sale_unit_type).toBe('unknown')
    expect(ambiguousSource.each_size_value).toBeUndefined()
    expect(ambiguousSource.inner_pack_count).toBeUndefined()

    const noCopyReject = await proposeProductAlias(
      {
        aliasText: 'Al Safi Milk Carton',
        proposedProductId: '101',
        proposingOperatorId: 'qa_alias',
        sourceEvidence: { brandEn: 'Al Safi' }
      },
      { catalogProducts: [alSafi12x1L], inMemoryProposals: [] }
    )
    expect(noCopyReject.success).toBe(true)
    expect(noCopyReject.proposal?.compatibilityResult.isCompatible).toBe(false)
    expect(noCopyReject.proposal?.status).toBe('conflict_needs_review')

    // 3. Rejects 6x1L, single 1L, and Low Fat variant against 12x1L Full Cream Milk
    for (const badCase of [
      {
        aliasText: 'Al Safi Full Cream Milk 6x1L',
        sourceEvidence: { brandEn: 'Al Safi', sizeValue: 1, sizeUnit: 'l', packCount: 6, variantEn: 'Full Cream' }
      },
      {
        aliasText: 'Al Safi Full Cream Milk 1L Bottle',
        sourceEvidence: { brandEn: 'Al Safi', sizeValue: 1, sizeUnit: 'l', packCount: 1, variantEn: 'Full Cream' }
      },
      {
        aliasText: 'Al Safi Low Fat Milk 12x1L',
        sourceEvidence: { brandEn: 'Al Safi', sizeValue: 1, sizeUnit: 'l', packCount: 12, variantEn: 'Low Fat' }
      }
    ]) {
      const rej = await proposeProductAlias(
        {
          ...badCase,
          proposedProductId: '101',
          proposingOperatorId: 'qa_alias'
        },
        { catalogProducts: [alSafi12x1L], inMemoryProposals: [] }
      )
      expect(rej.success).toBe(true)
      expect(rej.proposal?.compatibilityResult.isCompatible).toBe(false)
      expect(rej.proposal?.status).toBe('conflict_needs_review')
    }
  })
})
