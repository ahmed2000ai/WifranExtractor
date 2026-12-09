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
import { BatchOrchestrationService } from '../../batch/batchOrchestrationService'
import { CatalogPublicationService } from '../../db/catalogPublicationService'
import { undoLastPublish } from '../../db/publicationJournalAndUndoService'
import type { SqlQueryable } from '../../db/schemaCompatibilityService'
import { VerifiedMatchCacheService } from '../../db/verifiedMatchCacheService'
import {
  executeWprPublicationRepair,
  previewWprPublicationRepair
} from '../../db/wprPublicationRepairService'
import { createInMemoryStorageAdapter } from '../../storage/stagedStorageLifecycleService'
import { taxonomyIdToDeterministicUuid } from '../taxonomyV1Registry'
import { loadActiveCatalogSnapshotFromDb } from '../wprBatchExportService'

const DOCS_DIR = path.resolve(process.cwd(), 'project-knowledge/wifran_docs')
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

async function createIsolated023Db(): Promise<{ db: PGlite; client: SqlQueryable }> {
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
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
    CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'service_role'::text $$;

    CREATE SCHEMA IF NOT EXISTS storage;
    CREATE TABLE IF NOT EXISTS storage.buckets (
      id text PRIMARY KEY, name text NOT NULL, public boolean DEFAULT false,
      file_size_limit bigint, allowed_mime_types text[],
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
  `)
  for (const f of ALL_MIGRATIONS) {
    await db.exec(adaptSql(fs.readFileSync(path.join(DOCS_DIR, f), 'utf8')))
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

const VALID_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
)

const OTHAIM_ID = 'c2cc16c2-0002-4444-b000-c00000000002'

describe('WPR-006B-R7 Publication Integrity Closeout & Isolated Repair', () => {
  let tmpDir: string

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wpr-r7-test-'))
  })

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function writeCrop(name: string): string {
    const p = path.join(tmpDir, `${name}.png`)
    fs.writeFileSync(p, VALID_PNG_BYTES)
    return p
  }

  function makeOffer(opts: {
    batchId: string
    sourceOfferId: string
    titleEn: string
    titleAr: string
    promoPrice: number
    eachSizeValue: number | null
    eachSizeUnit: string | null
    innerPackCount: number | null
    saleUnitType: string
    assortmentStatus?: string
    cropPath: string
    fingerprint?: string
  }): UnifiedBatchOffer {
    return {
      batchOfferKey: `${opts.batchId}:leaflet-001:1:${opts.sourceOfferId}`,
      batchId: opts.batchId,
      leafletId: 'leaflet-001',
      sourceFileName: 'othaim.pdf',
      sourcePdfPath: path.join(tmpDir, 'othaim.pdf'),
      sourceFileFingerprint: opts.fingerprint || 'fp-othaim-r7-1',
      sourceDocumentId: 'doc_othaim_r7_1',
      sourcePage: 1,
      sourceOfferId: opts.sourceOfferId,
      sourceOfferAnchor: `anc_${opts.sourceOfferId.replace(/[^a-z0-9]/gi, '')}`,
      supermarketId: OTHAIM_ID,
      supermarketName: 'Othaim Markets',
      supermarketNameAr: 'أسواق العثيم',
      locationScope: 'national',
      locationLabel: 'National',
      cityId: null,
      regionId: null,
      offerStartDate: '2026-12-02',
      offerEndDate: '2026-12-28',
      metadataVerified: true,
      metadataStatus: 'auto_accepted',
      brand: 'Wafra',
      brandEn: 'Wafra',
      brandAr: 'وفرة',
      titleEn: opts.titleEn,
      titleAr: opts.titleAr,
      sizeOrWeight: opts.eachSizeValue ? `${opts.eachSizeValue}${opts.eachSizeUnit}` : '1kg',
      each_size_value: opts.eachSizeValue,
      each_size_unit: opts.eachSizeUnit,
      inner_pack_count: opts.innerPackCount,
      sale_unit_type: opts.saleUnitType as any,
      assortment_status: opts.assortmentStatus || 'single_sku',
      promoPrice: opts.promoPrice,
      originalPrice: opts.promoPrice + 5,
      discountPercent: null,
      promoNotes: null,
      total_content_value: opts.eachSizeValue,
      total_content_unit: opts.eachSizeUnit,
      free_units_text: null,
      customer_limit: null,
      price_basis: 'per_item',
      category: 'groceries',
      productThumbCropPath: null,
      offerCardCropPath: opts.cropPath,
      status: 'ready_for_publication',
      confidence: 'high',
      warnings: [],
      blockingErrors: []
    }
  }

  it('persists ALL accepted associations for already_published enrichment-only & source_correction offers, avoids double skip count, and marks all offers published', async () => {
    const { client } = await createIsolated023Db()
    try {
      const batchId = 'batch-r7-publish-fix'
      const crop1 = writeCrop('c1')
      const crop2 = writeCrop('c2')
      const crop3 = writeCrop('c3')

      // Seed Othaim + pre-existing published offers & products before WPR publication
      await client.query(
        `INSERT INTO public.supermarkets (id, name_en, name_ar, slug)
         VALUES ($1, 'Othaim Markets', 'أسواق العثيم', 'othaim-markets')
         ON CONFLICT (id) DO NOTHING`,
        [OTHAIM_ID]
      )
      const srcIns = await client.query<{ id: string }>(
        `INSERT INTO public.offer_sources (
           source_type, supermarket_id, source_document_id, file_name,
           offer_start_date, offer_end_date, location_scope
         ) VALUES ('leaflet_pdf', $1, 'doc_othaim_r7_1', 'othaim.pdf', '2026-12-02', '2026-12-28', 'national')
         RETURNING id`,
        [OTHAIM_ID]
      )
      const sourceId = srcIns.rows[0].id
      const existingProdRes = await client.query<{ id: string }>(
        `INSERT INTO public.products (
           name_en, name_ar, brand_name, each_size_value, each_size_unit,
           inner_pack_count, sale_unit_type, verification_status, verification_basis
         ) VALUES ('Egg 30Pcs', 'بيض بروتين ٣٠ حبة', 'Protein', 30, 'piece', 1, 'piece', 'candidate', 'auto_extraction_provisional')
         RETURNING id`
      )
      const existingProdId = String(existingProdRes.rows[0].id)

      // Offer 1: already_published single existing product (no category/associations yet)
      const off1 = makeOffer({
        batchId,
        sourceOfferId: 'leaflet-001_p001_001',
        titleEn: 'Egg 30Pcs',
        titleAr: 'بيض بروتين ٣٠ حبة',
        promoPrice: 13.99,
        eachSizeValue: 30,
        eachSizeUnit: 'piece',
        innerPackCount: 1,
        saleUnitType: 'tray',
        cropPath: crop1
      })
      // Offer 2: already_published multi-member assortment (2 new products, product_id NULL on offers)
      const off2 = makeOffer({
        batchId,
        sourceOfferId: 'leaflet-001_p001_002',
        titleEn: 'Perfetto Macaroni — Assorted',
        titleAr: 'مكرونة بيرفيتو — متنوع',
        promoPrice: 12.99,
        eachSizeValue: 500,
        eachSizeUnit: 'g',
        innerPackCount: 1,
        saleUnitType: 'piece',
        assortmentStatus: 'multiple_variants',
        cropPath: crop2
      })
      // Offer 3: already_published offer whose extractor pack_count=3 was corrected by WPR NEW-000013 (pack_count=1)
      const off3 = makeOffer({
        batchId,
        sourceOfferId: 'leaflet-001_p002_004',
        titleEn: 'Macaroni — Assorted',
        titleAr: 'مكرونة وفرة — متنوع',
        promoPrice: 3.99,
        eachSizeValue: 400,
        eachSizeUnit: 'g',
        innerPackCount: 3,
        saleUnitType: 'box',
        assortmentStatus: 'multiple_variants',
        cropPath: crop3
      })

      const insertPreExistingOffer = async (o: UnifiedBatchOffer, prodId: string | null) => {
        const stableId = computeStableSourceOfferId(o)
        const ins = await client.query<{ id: string }>(
          `INSERT INTO public.offers (
             source_id, source_offer_id, source_page_number, source_item_number,
             product_id, item_domain, title_ar, title_en,
             offer_price, original_price, price_basis, original_price_basis,
             sale_unit_type, inner_pack_count, each_size_value, each_size_unit,
             total_content_value, total_content_unit, is_indivisible_sale_unit,
             assortment_status, promo_mechanic, catalog_match_status, status
           ) VALUES (
             $1, $2, 1, $3,
             $4, 'grocery', $5, $6,
             $7, $8, 'per_item', 'per_retail_unit',
             $9, $10, $11, $12,
             $11, $12, true,
             $13, 'price_cut', 'candidate_pending_review', 'published'
           ) RETURNING id`,
          [
            sourceId,
            stableId,
            o.sourceOfferId,
            prodId ? Number(prodId) : null,
            o.titleAr,
            o.titleEn,
            o.promoPrice,
            o.originalPrice,
            o.sale_unit_type,
            o.inner_pack_count,
            o.each_size_value,
            o.each_size_unit,
            o.assortment_status
          ]
        )
        return ins.rows[0].id
      }

      const dbOff1Id = await insertPreExistingOffer(off1, existingProdId)
      const dbOff2Id = await insertPreExistingOffer(off2, null)
      const dbOff3Id = await insertPreExistingOffer(off3, null)

      const taxEggs = 'CAT-0003-010'
      const taxPasta = 'CAT-0005-002'
      const tempA = 'TEMP_r7_NEW-000003'
      const tempB = 'TEMP_r7_NEW-000004'
      const temp13 = 'TEMP_r7_NEW-000013'

      const manifest: MatchingRunManifest = {
        schemaVersion: '1.0',
        batchId,
        runId: 'run-r7',
        status: 'completed',
        model: 'wifran-product-resolver-v2.0',
        thinkingLevel: 'MEDIUM',
        executionMode: 'flex',
        matchingDatabaseContext: 'DEVELOPMENT_TEST',
        createdAt: '2026-12-08T09:00:00Z',
        updatedAt: '2026-12-08T09:00:00Z',
        requestOrder: [],
        requests: {},
        proposals: {
          [off1.batchOfferKey]: {
            batchOfferKey: off1.batchOfferKey,
            sourceOfferId: off1.sourceOfferId,
            sourcePage: 1,
            leafletId: 'leaflet-001',
            supermarketName: 'Othaim Markets',
            decision: 'existing',
            matchMethod: 'deterministic',
            matchedProductId: existingProdId,
            temporaryId: null,
            confidence: 'medium',
            operatorDecision: 'approved',
            matchedDatabaseContext: 'DEVELOPMENT_TEST',
            validationIssues: [],
            updatedAt: '2026-12-08T09:00:00Z',
            approvedTaxonomyId: taxEggs,
            approvedCategoryId: taxonomyIdToDeterministicUuid(taxEggs),
            wprResolution: {
              resBatchId: `${batchId}_b01`,
              approvedTaxonomyId: taxEggs,
              associationQuality: 'supported',
              scope: 'single',
              coverage: 'complete',
              exactIdentityCandidate: false,
              exactComparisonAllowed: false,
              memberLinks: [
                {
                  targetKind: 'existing',
                  existingProductId: existingProdId,
                  approvedTaxonomyId: taxEggs,
                  quality: 'supported',
                  sub: '1'
                }
              ]
            }
          } as any,
          [off2.batchOfferKey]: {
            batchOfferKey: off2.batchOfferKey,
            sourceOfferId: off2.sourceOfferId,
            sourcePage: 1,
            leafletId: 'leaflet-001',
            supermarketName: 'Othaim Markets',
            decision: 'temporary',
            matchMethod: 'deterministic',
            matchedProductId: null,
            temporaryId: tempA,
            confidence: 'medium',
            operatorDecision: 'approved',
            matchedDatabaseContext: 'DEVELOPMENT_TEST',
            validationIssues: [],
            updatedAt: '2026-12-08T09:00:00Z',
            approvedTaxonomyId: taxPasta,
            approvedCategoryId: taxonomyIdToDeterministicUuid(taxPasta),
            wprResolution: {
              resBatchId: `${batchId}_b01`,
              approvedTaxonomyId: taxPasta,
              associationQuality: 'supported',
              scope: 'assortment',
              coverage: 'complete',
              exactIdentityCandidate: false,
              exactComparisonAllowed: false,
              memberLinks: [
                { targetKind: 'new', reconciledTemporaryKey: tempA, approvedTaxonomyId: taxPasta, quality: 'supported' },
                { targetKind: 'new', reconciledTemporaryKey: tempB, approvedTaxonomyId: taxPasta, quality: 'likely', note: 'Secondary shape' }
              ]
            }
          } as any,
          [off3.batchOfferKey]: {
            batchOfferKey: off3.batchOfferKey,
            sourceOfferId: off3.sourceOfferId,
            sourcePage: 1,
            leafletId: 'leaflet-001',
            supermarketName: 'Othaim Markets',
            decision: 'temporary',
            matchMethod: 'deterministic',
            matchedProductId: null,
            temporaryId: temp13,
            confidence: 'medium',
            operatorDecision: 'approved',
            matchedDatabaseContext: 'DEVELOPMENT_TEST',
            validationIssues: [],
            updatedAt: '2026-12-08T09:00:00Z',
            approvedTaxonomyId: taxPasta,
            approvedCategoryId: taxonomyIdToDeterministicUuid(taxPasta),
            wprResolution: {
              resBatchId: `${batchId}_b01`,
              approvedTaxonomyId: taxPasta,
              associationQuality: 'likely',
              scope: 'assortment',
              coverage: 'partial',
              exactIdentityCandidate: false,
              exactComparisonAllowed: false,
              memberLinks: [
                {
                  targetKind: 'new',
                  reconciledTemporaryKey: temp13,
                  approvedTaxonomyId: taxPasta,
                  quality: 'likely',
                  sub: '1',
                  sourceCorrection: 'Crop shows 400 g individual bags and 3 PCS checkout quantity, not factory multipack.'
                }
              ]
            }
          } as any
        },
        temporaryProducts: {
          [tempA]: {
            temporaryId: tempA,
            brandKey: 'perfetto',
            brandNameEn: 'Perfetto',
            brandNameAr: 'بيرفيتو',
            productNameEn: 'Penne Pasta',
            productNameAr: 'مكرونة بيني',
            variantOrFlavor: null,
            eachSizeValue: 500,
            eachSizeUnit: 'g',
            innerPackCount: 1,
            saleUnitType: 'piece',
            sourceOfferKeys: [off2.batchOfferKey],
            retailers: ['Othaim Markets'],
            operatorDecision: 'proposed',
            validationWarnings: [],
            createdAt: '2026-12-08T09:00:00Z',
            updatedAt: '2026-12-08T09:00:00Z',
            wprIdentityType: 'packaged_product',
            wprIdentityQuality: 'supported',
            wprCategoryId: taxonomyIdToDeterministicUuid(taxPasta),
            wprResolutionBatchId: `${batchId}_b01`
          } as any,
          [tempB]: {
            temporaryId: tempB,
            brandKey: 'perfetto',
            brandNameEn: 'Perfetto',
            brandNameAr: 'بيرفيتو',
            productNameEn: 'Macaroni Assorted',
            productNameAr: 'مكرونة متنوعة',
            variantOrFlavor: null,
            eachSizeValue: 500,
            eachSizeUnit: 'g',
            innerPackCount: 1,
            saleUnitType: 'piece',
            sourceOfferKeys: [off2.batchOfferKey],
            retailers: ['Othaim Markets'],
            operatorDecision: 'proposed',
            validationWarnings: ['PROVISIONAL_IDENTITY_QUALITY'],
            createdAt: '2026-12-08T09:00:00Z',
            updatedAt: '2026-12-08T09:00:00Z',
            wprIdentityType: 'packaged_product',
            wprIdentityQuality: 'provisional',
            wprCategoryId: taxonomyIdToDeterministicUuid(taxPasta),
            wprResolutionBatchId: `${batchId}_b01`
          } as any,
          [temp13]: {
            temporaryId: temp13,
            brandKey: 'wafra',
            brandNameEn: 'Wafra',
            brandNameAr: 'وفرة',
            productNameEn: 'Macaroni',
            productNameAr: 'مكرونة',
            variantOrFlavor: null,
            eachSizeValue: 400,
            eachSizeUnit: 'g',
            innerPackCount: 1,
            saleUnitType: 'piece',
            sourceOfferKeys: [off3.batchOfferKey],
            retailers: ['Othaim Markets'],
            operatorDecision: 'proposed',
            validationWarnings: ['PROVISIONAL_IDENTITY_QUALITY'],
            createdAt: '2026-12-08T09:00:00Z',
            updatedAt: '2026-12-08T09:00:00Z',
            wprIdentityType: 'packaged_product',
            wprIdentityQuality: 'provisional',
            wprCategoryId: taxonomyIdToDeterministicUuid(taxPasta),
            wprResolutionBatchId: `${batchId}_b01`
          } as any
        },
        brandSummaries: {},
        totals: {
          totalExtractedOffers: 3,
          uniqueIdentitiesCount: 4,
          cacheMatchesCount: 0,
          deterministicMatchesCount: 3,
          geminiEvaluatedCount: 0,
          proposedExistingCount: 1,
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
        wprSessionId: 'sess-r7'
      } as any

      const storage = createInMemoryStorageAdapter()
      const pubSvc = new CatalogPublicationService(new VerifiedMatchCacheService(path.join(tmpDir, 'cache1.json')))

      const pubRes = await pubSvc.publishApprovedCatalogBatch({
        manifest,
        offers: [off1, off2, off3],
        context: 'DEVELOPMENT_TEST',
        operatorId: 'r7_tester',
        pgClient: client,
        storageAdapter: storage,
        allowIsolatedTestDb: true,
        attemptJournalPath: path.join(tmpDir, 'journal1.json')
      })

      expect(pubRes.success).toBe(true)
      // All 3 temporary products including NEW-000013 (with sourceCorrection) were created
      expect(pubRes.createdProductsCount).toBe(3)
      expect(pubRes.createdProductMap[temp13]).toBeTruthy()
      // Zero duplicate offers: off1 receives authoritative per-piece unit_price enrichment (updatedOffersCount=1); off2/off3 unchangedNoopCount=2
      expect(pubRes.insertedOffersCount).toBe(0)
      expect(pubRes.updatedOffersCount).toBe(1)
      expect(pubRes.unchangedNoopCount).toBe(2)
      expect(pubRes.skippedDuplicatesCount).toBe(0)
      expect(pubRes.alreadyPublishedBatchOfferKeys?.sort()).toEqual(
        [off2.batchOfferKey, off3.batchOfferKey].sort()
      )
      expect(pubRes.noop).toBe(false)

      // All 4 associations (1 + 2 + 1) persisted cleanly
      const assocRes = await client.query<{ offer_id: string; product_id: string; approved_taxonomy_id: string }>(
        `SELECT offer_id::text, product_id::text, approved_taxonomy_id FROM public.offer_product_associations ORDER BY id`
      )
      expect(assocRes.rows.length).toBe(4)

      // All 3 existing offers enriched with category_id & resolution_batch_id without changing price/dates
      const offCheck = await client.query<{ id: string; category_id: string | null; resolution_batch_id: string | null; offer_price: string }>(
        `SELECT id::text, category_id::text, resolution_batch_id, offer_price::text FROM public.offers WHERE id = ANY($1::uuid[])`,
        [[dbOff1Id, dbOff2Id, dbOff3Id]]
      )
      for (const r of offCheck.rows) {
        expect(r.category_id).toBeTruthy()
        expect(r.resolution_batch_id).toBe(`${batchId}_b01`)
      }

      // Session completion records all 3 alreadyPublishedBatchOfferKeys cleanly
      const batchDir = path.join(tmpDir, 'batches', batchId)
      const wsDir = path.join(batchDir, 'workspaces', 'leaflet-001')
      fs.mkdirSync(wsDir, { recursive: true })
      fs.writeFileSync(
        path.join(wsDir, 'staged-draft.json'),
        JSON.stringify({
          schemaVersion: '1.0',
          leafletId: 'leaflet-001',
          status: 'draft',
          items: [off1, off2, off3].map((o) => ({ sourceOfferId: o.sourceOfferId, pageNumber: 1 }))
        })
      )
      const batchSvc = new BatchOrchestrationService(path.join(tmpDir, 'batches'))
      await batchSvc.saveBatchManifestAtomic({
        schemaVersion: '1.0',
        batchId,
        createdAt: '2026-12-08T09:00:00Z',
        updatedAt: '2026-12-08T09:00:00Z',
        status: 'completed',
        workspaceDir: batchDir,
        leaflets: [
          {
            leafletId: 'leaflet-001',
            fileName: 'othaim.pdf',
            filePath: path.join(tmpDir, 'othaim.pdf'),
            workspacePath: wsDir,
            status: 'completed',
            extractionStatus: 'completed',
            publicationStatus: 'not_published',
            reviewStatus: 'completed',
            pageCount: 1,
            pagesProcessed: 1,
            offersCount: 3,
            publishedOffersCount: 0,
            deferredOffersCount: 3,
            costUsd: 0,
            metadata: {
              supermarketId: OTHAIM_ID,
              supermarketName: 'Othaim Markets',
              locationScope: 'national',
              locationLabel: 'National',
              offerStartDate: '2026-12-02',
              offerEndDate: '2026-12-28',
              verified: true,
              metadataStatus: 'auto_accepted'
            }
          }
        ],
        totals: { totalPdfs: 1, completedPdfs: 1, failedPdfs: 0, cancelledPdfs: 0, totalPages: 1, pagesProcessed: 1, totalOffers: 3, totalCostUsd: 0 },
        publishedOffers: {},
        publicationOperations: []
      } as any)

      const updatedManifest = await batchSvc.recordSelectivePublicationOutcome({
        batchId,
        databaseContext: 'DEVELOPMENT_TEST',
        publishOperationId: pubRes.publishOperationId!,
        publishedBatchOfferKeys: pubRes.publishedBatchOfferKeys || [],
        deferredBatchOfferKeys: pubRes.deferredBatchOfferKeys || [],
        alreadyPublishedBatchOfferKeys: pubRes.alreadyPublishedBatchOfferKeys || [],
        insertedOffersCount: pubRes.insertedOffersCount || 0,
        updatedOffersCount: pubRes.updatedOffersCount || 0,
        sourceOfferIdByKey: pubRes.sourceOfferIdByKey,
        publishedOfferIdByKey: pubRes.publishedOfferIdByKey,
        productIdByKey: pubRes.productIdByKey
      })

      expect(updatedManifest?.publicationStatus).toBe('published')
      expect(updatedManifest?.leaflets[0].publishedOffersCount).toBe(3)
      expect(updatedManifest?.leaflets[0].deferredOffersCount).toBe(0)
      expect(Object.keys(updatedManifest?.publishedOffers || {}).length).toBe(3)
    } finally {
      await client.end?.()
    }
  }, 30000)

  it('demonstrates idempotent, transaction-safe, journaled WPR repair (dry-run preview -> execute -> idempotent replay -> catalog export -> undo)', async () => {
    const { client } = await createIsolated023Db()
    try {
      const batchId = 'batch-r7-repair'
      const crop1 = writeCrop('r1')
      const crop2 = writeCrop('r2')
      const crop3 = writeCrop('r3')

      await client.query(
        `INSERT INTO public.supermarkets (id, name_en, name_ar, slug)
         VALUES ($1, 'Othaim Markets', 'أسواق العثيم', 'othaim-markets')
         ON CONFLICT (id) DO NOTHING`,
        [OTHAIM_ID]
      )
      const srcIns = await client.query<{ id: string }>(
        `INSERT INTO public.offer_sources (
           source_type, supermarket_id, source_document_id, file_name,
           offer_start_date, offer_end_date, location_scope
         ) VALUES ('leaflet_pdf', $1, 'doc_othaim_rep', 'othaim.pdf', '2026-12-02', '2026-12-28', 'national')
         RETURNING id`,
        [OTHAIM_ID]
      )
      const sourceId = srcIns.rows[0].id

      // Seed existing candidate product 646 (no category yet) + already-created generic supported product & provisional product
      const p646Res = await client.query<{ id: string }>(
        `INSERT INTO public.products (
           name_en, name_ar, brand_name, each_size_value, each_size_unit,
           inner_pack_count, sale_unit_type, verification_status, verification_basis
         ) VALUES ('Egg 30Pcs', 'بيض بروتين ٣٠ حبة', 'Protein', 30, 'piece', 1, 'piece', 'candidate', 'auto_extraction_provisional')
         RETURNING id`
      )
      const p646Id = String(p646Res.rows[0].id)

      const taxVeg = 'CAT-0001-002'
      const pGenericRes = await client.query<{ id: string }>(
        `INSERT INTO public.products (
           name_en, name_ar, category_id, sale_unit_type, identity_type, identity_quality,
           verification_status, verification_basis, resolution_source, resolution_batch_id
         ) VALUES (
           'Cucumber', 'خيار', $1::uuid, 'kg', 'generic_product', 'supported',
           'candidate', 'product_resolver_v2_supported', 'wifran_product_resolver_v2', $2
         ) RETURNING id`,
        [taxonomyIdToDeterministicUuid(taxVeg), `${batchId}_b01`]
      )
      const pGenericId = String(pGenericRes.rows[0].id)

      const off1 = makeOffer({
        batchId,
        sourceOfferId: 'leaflet-001_p001_008__2',
        titleEn: 'Egg 30Pcs',
        titleAr: 'بيض بروتين ٣٠ حبة',
        promoPrice: 13.99,
        eachSizeValue: 30,
        eachSizeUnit: 'piece',
        innerPackCount: 1,
        saleUnitType: 'tray',
        cropPath: crop1
      })
      const off2 = makeOffer({
        batchId,
        sourceOfferId: 'leaflet-001_p002_004',
        titleEn: 'Macaroni — Assorted',
        titleAr: 'مكرونة — متنوع',
        promoPrice: 3.99,
        eachSizeValue: 400,
        eachSizeUnit: 'g',
        innerPackCount: 3,
        saleUnitType: 'box',
        assortmentStatus: 'multiple_variants',
        cropPath: crop2
      })
      const off3 = makeOffer({
        batchId,
        sourceOfferId: 'leaflet-001_p002_010',
        titleEn: 'Cucumber',
        titleAr: 'خيار',
        promoPrice: 2.99,
        eachSizeValue: null,
        eachSizeUnit: null,
        innerPackCount: null,
        saleUnitType: 'kg',
        cropPath: crop3
      })

      const insertOffer = async (o: UnifiedBatchOffer, prodId: string | null, catId: string | null) => {
        const sid = computeStableSourceOfferId(o)
        const r = await client.query<{ id: string }>(
          `INSERT INTO public.offers (
             source_id, source_offer_id, source_page_number, source_item_number,
             product_id, category_id, item_domain, title_ar, title_en,
             offer_price, original_price, price_basis, original_price_basis,
             sale_unit_type, inner_pack_count, each_size_value, each_size_unit,
             total_content_value, total_content_unit, is_indivisible_sale_unit,
             assortment_status, promo_mechanic, catalog_match_status, status
           ) VALUES (
             $1, $2, 1, $3,
             $4, $5::uuid, 'grocery', $6, $7,
             $8, $9, 'per_item', 'per_retail_unit',
             $10, $11, $12, $13,
             $12, $13, true,
             $14, 'price_cut', 'candidate_pending_review', 'published'
           ) RETURNING id`,
          [
            sourceId,
            sid,
            o.sourceOfferId,
            prodId ? Number(prodId) : null,
            catId,
            o.titleAr,
            o.titleEn,
            o.promoPrice,
            o.originalPrice,
            o.sale_unit_type,
            o.inner_pack_count,
            o.each_size_value,
            o.each_size_unit,
            o.assortment_status
          ]
        )
        return r.rows[0].id
      }

      const dbOff1Id = await insertOffer(off1, p646Id, null)
      const dbOff2Id = await insertOffer(off2, null, null)
      const dbOff3Id = await insertOffer(off3, pGenericId, taxonomyIdToDeterministicUuid(taxVeg))

      // Simulate offer 3 already having its association, while offer 1 and offer 2 are missing theirs (plus NEW-000013 missing)
      await client.query(
        `INSERT INTO public.offer_product_associations (
           offer_id, product_id, member_order, is_primary, association_quality,
           resolution_scope, resolution_coverage, exact_identity_candidate,
           approved_taxonomy_id, category_id, resolution_batch_id
         ) VALUES ($1::uuid, $2::bigint, 1, true, 'supported', 'single', 'complete', false, $3, $4::uuid, $5)`,
        [dbOff3Id, Number(pGenericId), taxVeg, taxonomyIdToDeterministicUuid(taxVeg), `${batchId}_b01`]
      )

      const taxEggs = 'CAT-0003-010'
      const taxPasta = 'CAT-0005-002'
      const temp13 = `TEMP_${batchId}_b01_NEW-000013`
      const manifest: MatchingRunManifest = {
        schemaVersion: '1.0',
        batchId,
        runId: 'run-rep',
        status: 'completed',
        model: 'wifran-product-resolver-v2.0',
        thinkingLevel: 'MEDIUM',
        executionMode: 'flex',
        matchingDatabaseContext: 'DEVELOPMENT_TEST',
        createdAt: '2026-12-08T09:00:00Z',
        updatedAt: '2026-12-08T09:00:00Z',
        requestOrder: [],
        requests: {},
        proposals: {
          [off1.batchOfferKey]: {
            batchOfferKey: off1.batchOfferKey,
            sourceOfferId: off1.sourceOfferId,
            sourcePage: 1,
            leafletId: 'leaflet-001',
            supermarketName: 'Othaim Markets',
            decision: 'existing',
            matchMethod: 'deterministic',
            matchedProductId: p646Id,
            temporaryId: null,
            confidence: 'medium',
            operatorDecision: 'approved',
            validationIssues: [],
            updatedAt: '2026-12-08T09:00:00Z',
            approvedTaxonomyId: taxEggs,
            approvedCategoryId: taxonomyIdToDeterministicUuid(taxEggs),
            wprResolution: {
              resBatchId: `${batchId}_b01`,
              approvedTaxonomyId: taxEggs,
              associationQuality: 'supported',
              scope: 'single',
              coverage: 'complete',
              exactIdentityCandidate: false,
              exactComparisonAllowed: false,
              memberLinks: [{ targetKind: 'existing', existingProductId: p646Id, approvedTaxonomyId: taxEggs, quality: 'supported' }]
            }
          } as any,
          [off2.batchOfferKey]: {
            batchOfferKey: off2.batchOfferKey,
            sourceOfferId: off2.sourceOfferId,
            sourcePage: 1,
            leafletId: 'leaflet-001',
            supermarketName: 'Othaim Markets',
            decision: 'temporary',
            matchMethod: 'deterministic',
            matchedProductId: null,
            temporaryId: temp13,
            confidence: 'medium',
            operatorDecision: 'approved',
            validationIssues: [],
            updatedAt: '2026-12-08T09:00:00Z',
            approvedTaxonomyId: taxPasta,
            approvedCategoryId: taxonomyIdToDeterministicUuid(taxPasta),
            wprResolution: {
              resBatchId: `${batchId}_b01`,
              approvedTaxonomyId: taxPasta,
              associationQuality: 'likely',
              scope: 'assortment',
              coverage: 'partial',
              exactIdentityCandidate: false,
              exactComparisonAllowed: false,
              memberLinks: [
                {
                  targetKind: 'new',
                  reconciledTemporaryKey: temp13,
                  approvedTaxonomyId: taxPasta,
                  quality: 'likely',
                  sub: '1',
                  sourceCorrection: 'Crop shows 400 g individual bags and 3 PCS checkout quantity, not factory multipack.'
                }
              ]
            }
          } as any,
          [off3.batchOfferKey]: {
            batchOfferKey: off3.batchOfferKey,
            sourceOfferId: off3.sourceOfferId,
            sourcePage: 1,
            leafletId: 'leaflet-001',
            supermarketName: 'Othaim Markets',
            decision: 'existing',
            matchMethod: 'deterministic',
            matchedProductId: pGenericId,
            temporaryId: null,
            confidence: 'high',
            operatorDecision: 'approved',
            validationIssues: [],
            updatedAt: '2026-12-08T09:00:00Z',
            approvedTaxonomyId: taxVeg,
            approvedCategoryId: taxonomyIdToDeterministicUuid(taxVeg),
            wprResolution: {
              resBatchId: `${batchId}_b01`,
              approvedTaxonomyId: taxVeg,
              associationQuality: 'supported',
              scope: 'single',
              coverage: 'complete',
              exactIdentityCandidate: false,
              exactComparisonAllowed: false,
              memberLinks: [{ targetKind: 'existing', existingProductId: pGenericId, approvedTaxonomyId: taxVeg, quality: 'supported' }]
            }
          } as any
        },
        temporaryProducts: {
          [temp13]: {
            temporaryId: temp13,
            brandKey: 'wafra',
            brandNameEn: 'Wafra',
            brandNameAr: 'وفرة',
            productNameEn: 'Macaroni',
            productNameAr: 'مكرونة',
            variantOrFlavor: null,
            eachSizeValue: 400,
            eachSizeUnit: 'g',
            innerPackCount: 1,
            saleUnitType: 'piece',
            sourceOfferKeys: [off2.batchOfferKey],
            retailers: ['Othaim Markets'],
            operatorDecision: 'proposed',
            validationWarnings: ['PROVISIONAL_IDENTITY_QUALITY'],
            createdAt: '2026-12-08T09:00:00Z',
            updatedAt: '2026-12-08T09:00:00Z',
            wprIdentityType: 'packaged_product',
            wprIdentityQuality: 'provisional',
            wprCategoryId: taxonomyIdToDeterministicUuid(taxPasta),
            wprResolutionBatchId: `${batchId}_b01`
          } as any
        },
        brandSummaries: {},
        totals: {
          totalExtractedOffers: 3, uniqueIdentitiesCount: 3, cacheMatchesCount: 0, deterministicMatchesCount: 3,
          geminiEvaluatedCount: 0, proposedExistingCount: 2, proposedTemporaryCount: 1, unresolvedCount: 0,
          validationWarningsCount: 0, actualCostUsd: 0, estimatedCostUsd: 0, geminiRequestsCount: 0,
          inputTokens: 0, outputTokens: 0, thinkingTokens: 0
        },
        wprSessionId: 'sess-rep'
      } as any

      // 1. Dry-run preview makes zero writes
      const preview = await previewWprPublicationRepair({
        batchId,
        manifest,
        offers: [off1, off2, off3],
        context: 'DEVELOPMENT_TEST',
        pgClient: client
      })
      expect(preview.dryRun).toBe(true)
      expect(preview.alreadyComplete).toBe(false)
      expect(preview.summary.missingProductsCount).toBe(1)
      expect(preview.summary.existingProductCategoryUpdatesCount).toBe(1) // p646 missing category
      expect(preview.summary.offerEnrichmentsCount).toBe(3)
      expect(preview.summary.missingAssociationsCount).toBe(2)

      // 2. Execute transactional journaled repair
      const repairRes = await executeWprPublicationRepair({
        batchId,
        manifest,
        offers: [off1, off2, off3],
        context: 'DEVELOPMENT_TEST',
        operatorId: 'r7_repair_tester',
        pgClient: client,
        allowIsolatedTestDb: true
      })
      expect(repairRes.success).toBe(true)
      expect(repairRes.noop).toBe(false)
      expect(repairRes.createdProductsCount).toBe(1)
      expect(repairRes.existingProductCategoryUpdatesCount).toBe(1)
      expect(repairRes.enrichedOffersCount).toBe(3)
      expect(repairRes.insertedAssociationsCount).toBe(2)
      const createdNew13Id = repairRes.createdProductMap[temp13]
      expect(createdNew13Id).toBeTruthy()

      // Verify zero price/date mutation and zero identity promotion
      const checkOffers = await client.query<{ id: string; offer_price: string; override_start_date: string | null; override_end_date: string | null; catalog_match_status: string; product_id: string | null }>(
        `SELECT id::text, offer_price::text, override_start_date::text, override_end_date::text, catalog_match_status, product_id::text
         FROM public.offers ORDER BY source_item_number`
      )
      expect(checkOffers.rows.length).toBe(3)
      for (const r of checkOffers.rows) {
        expect(r.override_start_date).toBeNull()
        expect(r.override_end_date).toBeNull()
        expect(r.catalog_match_status).toBe('candidate_pending_review')
      }
      // Assortment offer2 retains product_id = NULL even after association repair
      const o2Row = checkOffers.rows.find((r) => r.id === dbOff2Id)!
      expect(o2Row.product_id).toBeNull()
      expect(Number(o2Row.offer_price)).toBe(3.99)

      // 3. Subsequent WPR catalog export includes generic supported + provisional products
      const snapshot = await loadActiveCatalogSnapshotFromDb(client)
      const exportedGeneric = snapshot.products.find((p) => String(p.id) === pGenericId)
      const exportedNew13 = snapshot.products.find((p) => String(p.id) === createdNew13Id)
      expect(exportedGeneric).toBeTruthy()
      expect(exportedGeneric?.identity_type).toBe('generic_product')
      expect(exportedGeneric?.identity_quality).toBe('supported')
      expect(exportedGeneric?.verification_status).toBe('candidate')
      expect(exportedNew13).toBeTruthy()
      expect(exportedNew13?.identity_quality).toBe('provisional')
      expect(exportedNew13?.verification_status).toBe('candidate')
      expect(exportedNew13?.category_unique_id).toBe(taxPasta)

      // 4. Idempotent replay (both same key and fresh key)
      const replay1 = await executeWprPublicationRepair({
        batchId,
        manifest,
        offers: [off1, off2, off3],
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true,
        idempotencyKey: repairRes.idempotencyKey
      })
      expect(replay1.idempotentReplay).toBe(true)

      const replayFresh = await executeWprPublicationRepair({
        batchId,
        manifest,
        offers: [off1, off2, off3],
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true
      })
      expect(replayFresh.noop).toBe(true)
      expect(replayFresh.preview.alreadyComplete).toBe(true)

      // 5. Journaled Undo cleanly reverts repair
      const undoRes = await undoLastPublish({
        client,
        operatorId: 'r7_repair_tester',
        reason: 'Verify WPR-006B-R7 journaled repair undo coverage',
        publishOperationId: repairRes.publishOperationId!
      })
      expect(undoRes.blockedReasons).toEqual([])
      expect(undoRes.success).toBe(true)

      const afterUndoAssocs = await client.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.offer_product_associations`)
      expect(Number(afterUndoAssocs.rows[0].c)).toBe(1) // back to the 1 pre-repair association
      const afterUndoProd13 = await client.query(`SELECT id FROM public.products WHERE id = $1`, [Number(createdNew13Id)])
      expect(afterUndoProd13.rows.length).toBe(0)
      const afterUndoOff1 = await client.query<{ category_id: string | null }>(`SELECT category_id FROM public.offers WHERE id = $1::uuid`, [dbOff1Id])
      expect(afterUndoOff1.rows[0].category_id).toBeNull()
    } finally {
      await client.end?.()
    }
  }, 30000)
})
