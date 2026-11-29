import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { PGlite } from '@electric-sql/pglite'
// @ts-expect-error pglite contrib subpath
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { describe, expect, it } from 'vitest'
import type { SqlQueryable } from '../schemaCompatibilityService'
import { assessSchemaCompatibility } from '../schemaCompatibilityService'
import { CatalogPublicationService } from '../catalogPublicationService'
import { VerifiedMatchCacheService } from '../verifiedMatchCacheService'
import { createInMemoryStorageAdapter } from '../../storage/stagedStorageLifecycleService'
import {
  detectItemDomainFromTitle,
  parseAndNormalizeQuantity
} from '../../../shared/utils/priceAndUnitNormalizer'
import { computeAuthoritativeUnitPricing } from '../../../shared/utils/offerCommercialCalculator'
import { evaluateComparisonSafety } from '../../../shared/utils/comparisonSafety'
import { selectDisplayUnitPriceBasis } from '../../../shared/utils/displayUnitPriceBasis'
import { assessOfferPublicationOutcome } from '../../../shared/utils/nonCatalogPublicationPolicy'
import { revalidateOfferItem } from '../../../shared/utils/offerRevalidation'
import {
  buildContractV2FromCanonical,
  mapSqlConsumerViewRowToConsumerDto,
  toConsumerOfferProjection
} from '../../../shared/utils/extractorContractV2Adapter'
import type { CanonicalOffer } from '../../../shared/types/canonicalOffer'
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction'

const DOCS_DIR = path.resolve(process.cwd(), 'project-knowledge/wifran_docs')
const DUKAN_BATCH_DIR = path.resolve(
  process.cwd(),
  'Extracts/batches/batch-2026-11-27T17-35-00-079020'
)

const ALL_MIGRATIONS_THROUGH_021 = [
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
  '021_wifran_grocery_only_unit_pricing.sql'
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

async function execMigrationFile(db: PGlite, fname: string): Promise<void> {
  const sql = adaptSql(fs.readFileSync(path.join(DOCS_DIR, fname), 'utf8'))
  await db.exec(sql)
}

async function createPGliteWithMigrations(
  filenames: string[]
): Promise<{ db: PGlite; client: SqlQueryable }> {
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

function loadProtectedDukanBatchData(): {
  manifest: any
  stagedDraft: any
  matchingData: any
  offers: UnifiedBatchOffer[]
  tempRoot: string
} {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-uat03a-dukan-'))
  const copyManifestPath = path.join(tempRoot, 'batch-manifest.json')
  const copyStagedPath = path.join(tempRoot, 'staged-draft.json')
  const copyMatchingPath = path.join(tempRoot, 'matching-proposals.json')

  fs.copyFileSync(path.join(DUKAN_BATCH_DIR, 'batch-manifest.json'), copyManifestPath)
  fs.copyFileSync(
    path.join(DUKAN_BATCH_DIR, 'workspaces/leaflet-001_dukan-849807623-jeddah/staged-draft.json'),
    copyStagedPath
  )
  fs.copyFileSync(
    path.join(DUKAN_BATCH_DIR, 'catalog-matching/matching-proposals.json'),
    copyMatchingPath
  )

  const manifest = JSON.parse(fs.readFileSync(copyManifestPath, 'utf8'))
  const stagedDraft = JSON.parse(fs.readFileSync(copyStagedPath, 'utf8'))
  const matchingData = JSON.parse(fs.readFileSync(copyMatchingPath, 'utf8'))

  const leaflet = manifest.leaflets[0]
  const meta = leaflet.metadata
  const offers: UnifiedBatchOffer[] = stagedDraft.items.map((item: any) => {
    const reval = revalidateOfferItem({
      item: { ...item },
      leafletMetadata: {
        offerStartDate: meta.validFrom ?? meta.offerStartDate,
        offerEndDate: meta.validTo ?? meta.offerEndDate
      }
    })
    return {
      batchOfferKey: `${manifest.batchId}:${leaflet.leafletId}:${item.pageNumber}:${item.sourceOfferId}`,
      batchId: manifest.batchId,
      leafletId: leaflet.leafletId,
      sourceFileName: leaflet.fileName,
      sourcePdfPath: leaflet.filePath,
      sourceDocumentId: stagedDraft.documentId,
      fileFingerprint: stagedDraft.leafletHash,
      sourceFileFingerprint: stagedDraft.leafletHash,
      sourcePage: item.pageNumber,
      sourceOfferId: item.sourceOfferId,
      sourceOfferAnchor: item.sourceOfferAnchor ?? null,
      supermarketId: meta.supermarketId,
      supermarketName: meta.supermarketName,
      locationScope: meta.locationScope || 'national',
      locationLabel: meta.locationLabel || 'National',
      cityId: meta.cityId ?? null,
      regionId: meta.regionId ?? null,
      offerStartDate: meta.validFrom ?? meta.offerStartDate,
      offerEndDate: meta.validTo ?? meta.offerEndDate,
      titleAr: item.titleAr ?? null,
      titleEn: item.titleEn ?? null,
      brand: item.brand ?? item.brandEn ?? item.brandAr ?? null,
      brandAr: item.brandAr ?? null,
      brandEn: item.brandEn ?? null,
      variantOrFlavor: item.variantOrFlavor ?? null,
      promoPrice: item.priceAfter,
      originalPrice: item.priceBefore ?? null,
      discountPercent: item.discountPercent ?? null,
      promoNotes: item.promoNotes ?? null,
      promotion_mechanic: item.promotion_mechanic ?? null,
      sizeOrWeight: item.sizeOrWeight ?? null,
      each_size_value: item.each_size_value ?? null,
      each_size_unit: item.each_size_unit ?? null,
      inner_pack_count: item.inner_pack_count ?? null,
      sale_unit_type: item.sale_unit_type ?? null,
      total_content_value: item.total_content_value ?? null,
      total_content_unit: item.total_content_unit ?? null,
      free_units_text: item.free_units_text ?? null,
      customer_limit: item.customer_limit ?? null,
      productThumbCropPath: item.productThumbLocalPath ?? null,
      offerCardCropPath: item.croppedEvidenceLocalPath ?? null,
      status: reval.isValid ? 'ready' : 'quarantined',
      confidence: item.confidence || 'high',
      warnings: reval.warnings,
      blockingErrors: reval.blockingErrors,
      category: item.category ?? null,
      assortment_status: item.assortment_status ?? null,
      canonical: item.canonical,
      price_basis:
        item.canonical?.price_terms?.price_basis ??
        (item.sale_unit_type === 'kg' ? 'per_kg' : 'each'),
      is_indivisible_sale_unit: item.canonical?.quantity_semantics?.is_indivisible_sale_unit ?? true
    }
  })

  return { manifest, stagedDraft, matchingData, offers, tempRoot }
}

describe('WIFRAN UAT-03A: Grocery-Only Commercial Unit Pricing & Product Domain Correction', () => {
  it('1. Domain classification & TypeScript pipeline: fixes all 3 Dukan appliance misclassifications and suppresses all 31 non-grocery unit prices', () => {
    const { offers, matchingData, tempRoot } = loadProtectedDukanBatchData()
    try {
      expect(offers).toHaveLength(31)

      // Exact reproduction of the 3 previously misclassified Dukan items (must now classify as 'appliance' with/without structured domain)
      expect(
        detectItemDomainFromTitle(
          'Single Door Mini Refrigerator',
          'ثلاجة صغيرة بباب واحد',
          'appliance'
        )
      ).toBe('appliance')
      expect(
        detectItemDomainFromTitle('Single Door Mini Refrigerator', 'ثلاجة صغيرة بباب واحد', null)
      ).toBe('appliance')

      expect(
        detectItemDomainFromTitle(
          '1000 Series Toaster 650W',
          'محمصة خبز سلسلة ١٠٠٠ بقدرة ٦٥٠ واط',
          'appliance'
        )
      ).toBe('appliance')
      expect(
        detectItemDomainFromTitle(
          '1000 Series Toaster 650W',
          'محمصة خبز سلسلة ١٠٠٠ بقدرة ٦٥٠ واط',
          null
        )
      ).toBe('appliance')

      expect(
        detectItemDomainFromTitle(
          'KOOLEN CITRUS JUICER 40W BLACK AND ORANGE 1.2 L',
          'كولن عصارة الحمضيات - ٤٠ واط أسود وبرتقالي ١,٢ لتر',
          'appliance'
        )
      ).toBe('appliance')
      expect(
        detectItemDomainFromTitle(
          'KOOLEN CITRUS JUICER 40W BLACK AND ORANGE 1.2 L',
          'كولن عصارة الحمضيات - ٤٠ واط أسود وبرتقالي ١,٢ لتر',
          null
        )
      ).toBe('appliance')

      // Ambiguous / unrecognized title with no reliable domain must NOT silently default to 'grocery'
      expect(detectItemDomainFromTitle('Mystery Item X99', 'منتج غير معروف', null)).toBe('unknown')
      expect(detectItemDomainFromTitle('Mystery Item X99', 'منتج غير معروف', 'unknown')).toBe('unknown')

      // §1 Domain classification safety regression cases: food words MUST NOT override non-grocery goods/evidence
      expect(detectItemDomainFromTitle('Milk frother', 'خفاقة حليب', null)).toBe('appliance')
      expect(detectItemDomainFromTitle('Milk frother', 'خفاقة حليب', 'appliance')).toBe('appliance')
      expect(detectItemDomainFromTitle('Toy milk bottle', 'رضاعة أطفال لعبة', null)).toBe('other_non_grocery')
      expect(detectItemDomainFromTitle('Toy milk bottle', 'رضاعة أطفال لعبة', 'other_non_grocery')).toBe('other_non_grocery')
      expect(detectItemDomainFromTitle('Milk-scented candle', 'شمعة برائحة الحليب', null)).toBe('other_non_grocery')
      expect(detectItemDomainFromTitle('Milk-scented candle', 'شمعة برائحة الحليب', 'household')).toBe('other_non_grocery')
      expect(detectItemDomainFromTitle('Milk Dispenser 1.5L', null, 'appliance')).toBe('appliance')

      // Genuine grocery items & preserved food exceptions
      expect(detectItemDomainFromTitle('Genuine packaged milk 1L', 'حليب طازج ١ لتر', 'grocery')).toBe('grocery')
      expect(detectItemDomainFromTitle('Kettle-cooked chips 150g', 'شيبس مطبوخ على نار هادئة', 'grocery')).toBe('grocery')
      expect(detectItemDomainFromTitle('Kettle-cooked chips 150g', 'شيبس مطبوخ على نار هادئة', null)).toBe('grocery')
      expect(detectItemDomainFromTitle('Galaxy chocolate 90g', 'شوكولاتة جالكسي', null)).toBe('grocery')
      expect(detectItemDomainFromTitle('Apple juice 1L', 'عصير تفاح ١ لتر', null)).toBe('grocery')

      // Contradictory/uncertain evidence suppresses unit pricing without blocking commercially valid offers
      const milkFrotherOffer = {
        ...offers[0],
        batchOfferKey: 'reg_milk_frother',
        sourceOfferId: 'reg_milk_frother',
        titleEn: 'Milk frother 500ml',
        titleAr: 'خفاقة حليب ٥٠٠ مل',
        promoPrice: 49,
        originalPrice: 79,
        each_size_value: 500,
        each_size_unit: 'ml',
        total_content_value: 500,
        total_content_unit: 'ml',
        category: 'appliance',
        canonical: { product: { item_domain: 'appliance' } } as any
      }
      const frotherCalc = computeAuthoritativeUnitPricing(milkFrotherOffer, 49, false)
      expect(frotherCalc.unitPrice).toBeNull()
      expect(frotherCalc.comparisonUnitPrice).toBeNull()
      expect(frotherCalc.basisEstablished).toBe(false)
      const frotherOutcome = assessOfferPublicationOutcome({
        offer: milkFrotherOffer,
        approval: {
          batchOfferKey: 'reg_milk_frother',
          decision: 'approved',
          updatedAt: '2026-11-28T00:00:00Z'
        }
      })
      expect(frotherOutcome.outcome).toBe('approved_non_catalog')
      expect(frotherOutcome.itemDomain).toBe('appliance')
      expect(frotherOutcome.perUnitPricing.unitPrice).toBeNull()

      // Contradictory grocery extractedDomain on a non-grocery item CANNOT authorize grocery unit pricing
      expect(detectItemDomainFromTitle('Milk frother 500ml', 'خفاقة حليب', 'grocery')).toBe('appliance')
      const contradictoryFrotherCalc = computeAuthoritativeUnitPricing(
        { ...milkFrotherOffer, category: 'grocery', canonical: { product: { item_domain: 'grocery' } } as any },
        49,
        false
      )
      expect(contradictoryFrotherCalc.unitPrice).toBeNull()
      expect(contradictoryFrotherCalc.basisEstablished).toBe(false)

      // Uncertain domain alone suppresses unit pricing without unnecessarily quarantining a commercially valid offer
      const uncertainValidOffer = {
        ...milkFrotherOffer,
        batchOfferKey: 'reg_uncertain_valid',
        sourceOfferId: 'reg_uncertain_valid',
        titleEn: 'Mystery Item X99 1L',
        titleAr: 'منتج غير معروف ١ لتر',
        each_size_value: 1,
        each_size_unit: 'l',
        total_content_value: 1,
        total_content_unit: 'l',
        category: null,
        canonical: { product: { item_domain: 'unknown' } } as any
      }
      const uncertainOutcome = assessOfferPublicationOutcome({
        offer: uncertainValidOffer,
        approval: {
          batchOfferKey: 'reg_uncertain_valid',
          decision: 'approved',
          updatedAt: '2026-11-28T00:00:00Z'
        }
      })
      expect(uncertainOutcome.itemDomain).toBe('unknown')
      expect(uncertainOutcome.quarantineReasons).toEqual([])
      expect(uncertainOutcome.outcome).toBe('approved_non_catalog')
      expect(uncertainOutcome.perUnitPricing.unitPrice).toBeNull()
      expect(uncertainOutcome.perUnitPricing.basisEstablished).toBe(false)

      // Replay all 31 Dukan offers through assessOfferPublicationOutcome + calculator + normalizer + comparisonSafety + displayBasis
      const fixedIds = new Set(['leaflet-001_p002_003', 'leaflet-001_p006_002', 'leaflet-001_p007_003'])
      for (const offer of offers) {
        const proposal = matchingData.proposals[offer.batchOfferKey]
        const assessment = assessOfferPublicationOutcome({
          offer,
          proposal,
          temporaryProducts: matchingData.temporaryProducts,
          approval: {
            batchOfferKey: offer.batchOfferKey,
            decision: 'approved',
            category: 'valid_general_merchandise_unresolved_sku',
            updatedAt: '2026-11-28T00:00:00Z'
          }
        })

        // All 31 offers remain publication-eligible (zero CONFLICTING_CATEGORY_EVIDENCE quarantines)
        expect(assessment.outcome).not.toBe('quarantined')
        expect(assessment.quarantineReasons).toEqual([])
        expect(assessment.itemDomain).not.toBe('grocery')
        if (fixedIds.has(offer.sourceOfferId)) {
          expect(assessment.itemDomain).toBe('appliance')
        }

        // All derived commercial unit pricing fields MUST be suppressed to null / false
        expect(assessment.perUnitPricing.unitPrice).toBeNull()
        expect(assessment.perUnitPricing.unitPriceUnit).toBeNull()
        expect(assessment.perUnitPricing.basisEstablished).toBe(false)

        const norm = parseAndNormalizeQuantity({
          size_text: offer.sizeOrWeight,
          title_en: offer.titleEn,
          title_ar: offer.titleAr,
          item_domain: assessment.itemDomain,
          unit_type: offer.sale_unit_type,
          ai_pack_quantity: offer.inner_pack_count,
          ai_each_size_value: offer.each_size_value,
          ai_each_size_unit: offer.each_size_unit,
          offer_price: offer.promoPrice
        })
        expect(norm.comparison_eligible).toBe(false)
        expect(norm.standardized_unit_price).toBeNull()

        const directCalc = computeAuthoritativeUnitPricing(offer, offer.promoPrice!, false)
        expect(directCalc.unitPrice).toBeNull()
        expect(directCalc.comparisonUnitPrice).toBeNull()
        expect(directCalc.basisEstablished).toBe(false)

        const display = selectDisplayUnitPriceBasis({
          offerPrice: offer.promoPrice,
          totalContentValue: offer.total_content_value,
          totalContentUnit: offer.total_content_unit,
          comparisonEligible: true,
          itemDomain: assessment.itemDomain
        })
        expect(display.show_display_unit_price).toBe(false)
        expect(display.display_unit_price).toBeNull()
        expect(['non_grocery_item', 'missing_total_content']).toContain(display.hidden_reason)
      }
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('2. Offline PGlite Replay (Migrations 001..021): publishes all 31 Dukan offers with zero prohibited unit prices, preserves CHiQ TV separation, specs, and consumer DTOs', async () => {
    const { stagedDraft, matchingData, offers, tempRoot } = loadProtectedDukanBatchData()
    const { db, client } = await createPGliteWithMigrations(ALL_MIGRATIONS_THROUGH_021)
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-uat03a-cache-'))

    try {
      // Seed authentic Dukan retailer row (28c193be-05f5-46a2-be97-7ee2f36f26cc)
      await client.query(
        `INSERT INTO public.supermarkets (id, name_ar, name_en, slug, code, is_active)
         VALUES ($1, 'الدكان', 'Dukan', 'dukan', 'dukan', true)
         ON CONFLICT (id) DO NOTHING`,
        [stagedDraft.header.supermarketId]
      )

      // Check schema readiness passes on Migration 021
      const compat = await assessSchemaCompatibility({
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true
      })
      expect(compat.compatible).toBe(true)

      const proposals: Record<string, any> = {}
      const nonCatalogApprovals: Record<string, any> = {}
      const temporaryProducts: Record<string, any> = {}

      // Note: saved matching-proposals.json has 0 persisted nonCatalogApprovals (13 'proposed' temporary groups,
      // 18 'unresolved' offers). The 18 nonCatalogApprovals below are test-generated publish approvals simulating
      // the operator's Step 3 UI approval at publish time; temporaryProducts and proposals remain unmodified as saved.
      for (const [k, p] of Object.entries<any>(matchingData.proposals || {})) {
        proposals[k] = { ...p }
        if (p.decision === 'unresolved') {
          nonCatalogApprovals[k] = {
            batchOfferKey: k,
            decision: 'approved',
            updatedAt: '2026-11-28T00:00:00Z'
          }
        }
      }
      for (const [tid, grp] of Object.entries<any>(matchingData.temporaryProducts || {})) {
        temporaryProducts[tid] = { ...grp }
      }

      const svc = new CatalogPublicationService(new VerifiedMatchCacheService(cacheDir, 'development'))
      const pubResult = await svc.publishApprovedCatalogBatch({
        manifest: {
          batchId: 'batch-2026-11-27T17-35-00-079020',
          proposals,
          temporaryProducts,
          nonCatalogApprovals
        } as any,
        offers,
        context: 'DEVELOPMENT_TEST',
        pgClient: client,
        allowIsolatedTestDb: true,
        enableImageUpload: false,
        storageAdapter: createInMemoryStorageAdapter(),
        operatorId: 'uat03a_offline_replay',
        leafletMetadataById: {
          'leaflet-001': {
            leafletId: 'leaflet-001',
            sourceDocumentId: stagedDraft.documentId,
            pdfSha256: stagedDraft.leafletHash,
            fileName: 'dukan-849807623-jeddah.pdf',
            leafletTitle: 'خربناها بأقوى العروض',
            supermarketId: stagedDraft.header.supermarketId,
            offerStartDate: '2026-11-25',
            offerEndDate: '2026-12-01',
            locationScope: 'national',
            operatorConfirmed: true,
            metadataStatus: 'verified'
          }
        }
      })

      expect(pubResult.success).toBe(true)
      expect(pubResult.publishedOffersCount).toBe(31)
      expect(pubResult.createdProductsCount).toBe(13)

      // Assert DB offers table invariants across all 31 published Dukan rows
      const dbOffersRes = await client.query<any>(
        `SELECT id, source_offer_id, title_en, item_domain, each_size_value::float8 AS each_size_value,
                each_size_unit, offer_price::float8 AS offer_price, original_price::float8 AS original_price,
                unit_price, unit_price_unit, product_id, catalog_match_status
         FROM public.offers
         ORDER BY source_offer_id`
      )
      expect(dbOffersRes.rows).toHaveLength(31)
      for (const row of dbOffersRes.rows) {
        expect(row.item_domain).not.toBe('grocery')
        expect(row.unit_price).toBeNull()
        expect(row.unit_price_unit).toBeNull()
      }

      const byTitle = (pattern: RegExp) =>
        dbOffersRes.rows.find((r) => pattern.test(String(r.title_en || '')))
      expect(byTitle(/Single Door Mini Refrigerator/i)?.item_domain).toBe('appliance')
      expect(byTitle(/1000 Series Toaster/i)?.item_domain).toBe('appliance')
      expect(byTitle(/CITRUS JUICER/i)?.item_domain).toBe('appliance')

      // Check preserved capacity specs & separate CHiQ 55" TVs
      expect(byTitle(/2-in-1 Blender/i)?.each_size_value).toBeCloseTo(1.5, 4)
      expect(byTitle(/2-in-1 Blender/i)?.each_size_unit).toBe('liter')
      expect(byTitle(/Double Door Refrigerator/i)?.each_size_value).toBeCloseTo(138, 4)
      expect(byTitle(/Double Door Refrigerator/i)?.each_size_unit).toBe('liter')
      expect(byTitle(/CITRUS JUICER/i)?.each_size_value).toBeCloseTo(1.2, 4)
      expect(byTitle(/CITRUS JUICER/i)?.each_size_unit).toBe('liter')

      const chiqTvs = dbOffersRes.rows.filter((r) => /55-inch QLED 4K Smart TV/i.test(String(r.title_en || '')))
      expect(chiqTvs).toHaveLength(2)
      expect(chiqTvs[0].id).not.toBe(chiqTvs[1].id)
      expect(chiqTvs[0].source_offer_id).not.toBe(chiqTvs[1].source_offer_id)
      expect(chiqTvs.map((t) => t.original_price).sort((a, b) => a - b)).toEqual([1499, 2099])

      // Assert Consumer view v_consumer_offers & Consumer DTO across all 31 offers
      const viewRes = await client.query<any>(
        `SELECT * FROM public.v_consumer_offers ORDER BY source_offer_id`
      )
      expect(viewRes.rows).toHaveLength(31)
      for (const vrow of viewRes.rows) {
        expect(vrow.exact_identity_status).toBe('unresolved')
        expect(vrow.item_domain).not.toBe('grocery')
        expect(vrow.unit_price).toBeNull()
        expect(vrow.unit_price_unit).toBeNull()
        expect(vrow.effective_price_per_retail_unit).toBeNull()
        expect(vrow.comparison_unit_price).toBeNull()
        expect(vrow.comparison_denominator_qty).toBeNull()
        expect(vrow.comparison_denominator_unit).toBeNull()
        expect(vrow.comparison_denominator_basis).toBe('blocked')
        expect(vrow.informational_inner_unit_price).toBeNull()
        expect(vrow.display_unit_price_label_ar).toBeNull()
        expect(vrow.display_unit_price_label_en).toBeNull()
        expect(vrow.scoped_assessments?.unit_price_calculation).toBe('blocked')
        expect(Number(vrow.offer_price)).toBeGreaterThan(0)

        const dto = mapSqlConsumerViewRowToConsumerDto(vrow)
        expect(dto.display_unit_price).toBeNull()
        expect(dto.display_unit_price_label_ar).toBeNull()
        expect(dto.display_unit_price_label_en).toBeNull()
        expect(dto.assessments.capabilities.unit_price_calculation).toBe('blocked')
        expect(Number(dto.offer_price)).toBeCloseTo(Number(vrow.offer_price), 2)
      }

      // Check discount preservation on discounted Dukan items (e.g. 2-in-1 Blender: 59 vs 149)
      const p1View = viewRes.rows.find((r) => /2-in-1 Blender/i.test(String(r.title_en || '')))
      expect(Number(p1View.offer_price)).toBe(59)
      expect(Number(p1View.source_reported_original_price)).toBe(149)
      expect(Number(p1View.discount_amount)).toBe(90)
      expect(Number(p1View.discount_percentage)).toBeCloseTo(60.4, 1)

      // Negative guard 1: Non-grocery offers CANNOT accept writer-supplied unit_price even on direct SQL INSERT/UPDATE
      const firstOffer = dbOffersRes.rows[0]
      await client.query(
        `UPDATE public.offers SET unit_price = 99.99, unit_price_unit = 'kg' WHERE id = $1`,
        [firstOffer.id]
      )
      const afterBypass = (
        await client.query<any>(
          `SELECT unit_price, unit_price_unit FROM public.offers WHERE id = $1`,
          [firstOffer.id]
        )
      ).rows[0]
      expect(afterBypass.unit_price).toBeNull()
      expect(afterBypass.unit_price_unit).toBeNull()

      // Negative guard 2: Updating linked provisional non-grocery product packaging updates offer specs WITHOUT generating unit prices
      const linkedOffer = dbOffersRes.rows.find((r) => r.product_id != null)
      expect(linkedOffer).toBeTruthy()
      await client.query(
        `UPDATE public.products SET each_size_value = 5, each_size_unit = 'kg' WHERE id = $1`,
        [linkedOffer.product_id]
      )
      const afterProdUpdate = (
        await client.query<any>(
          `SELECT o.each_size_value::float8 AS esv, o.each_size_unit AS esu, o.unit_price, o.unit_price_unit, v.comparison_unit_price, v.scoped_assessments
           FROM public.offers o
           JOIN public.v_consumer_offers v ON v.id = o.id
           WHERE o.id = $1`,
          [linkedOffer.id]
        )
      ).rows[0]
      expect(afterProdUpdate.esv).toBe(5)
      expect(afterProdUpdate.esu).toBe('kg')
      expect(afterProdUpdate.unit_price).toBeNull()
      expect(afterProdUpdate.unit_price_unit).toBeNull()
      expect(afterProdUpdate.comparison_unit_price).toBeNull()
      expect(afterProdUpdate.scoped_assessments?.unit_price_calculation).toBe('blocked')
    } finally {
      await db.close()
      fs.rmSync(tempRoot, { recursive: true, force: true })
      fs.rmSync(cacheDir, { recursive: true, force: true })
    }
  }, 45000)

  it('3. SQL + Consumer Guardrails: blocks household, personal_care, unknown, and omitted item_domain while preserving all grocery unit pricing math & 021 backfill/rollback', async () => {
    // Load up to 020 first so we can test 021 backfill + repair + rollback cleanly
    const pre021 = ALL_MIGRATIONS_THROUGH_021.slice(0, -1)
    const { db, client } = await createPGliteWithMigrations(pre021)
    try {
      const supId = '28c193be-05f5-46a2-be97-7ee2f36f26cc'
      const srcId = 'aaaaaaaa-0000-4000-8000-000000000301'
      await client.query(
        `INSERT INTO public.supermarkets (id, name_ar, name_en, slug, code, is_active)
         VALUES ($1, 'الدكان', 'Dukan', 'dukan', 'dukan', true)`,
        [supId]
      )
      await client.query(
        `INSERT INTO public.offer_sources (id, source_document_id, pdf_sha256, supermarket_id, location_scope, offer_start_date, offer_end_date)
         VALUES ($1, 'doc_uat03a_reg', $2, $3, 'national', '2026-11-25', '2099-12-31')`,
        [srcId, crypto.createHash('sha256').update('uat03a-reg').digest('hex'), supId]
      )

      // Simulate pre-021 stale state: an appliance that inherited unit_price under 020 + a misclassified Dukan toaster ('grocery')
      await client.query(
        `INSERT INTO public.offers (
          id, source_id, source_offer_id, title_en, title_ar, item_domain, offer_price,
          price_basis, sale_unit_type, inner_pack_count, each_size_value, each_size_unit, is_indivisible_sale_unit, status
        ) VALUES
        ('bbbbbbbb-0000-4000-8000-000000000001', $1, 'pre021_blender', 'Blender 1.5L', 'خلاط', 'appliance', 59, 'each', 'piece', 1, 1.5, 'l', true, 'published'),
        ('bbbbbbbb-0000-4000-8000-000000000002', $1, 'pre021_toaster', '1000 Series Toaster 650W', 'محمصة خبز سلسلة ١٠٠٠ بقدرة ٦٥٠ واط', 'grocery', 69, 'each', 'piece', 1, 1, 'piece', true, 'published'),
        ('bbbbbbbb-0000-4000-8000-000000000003', $1, 'pre021_oil', 'Hayat Sunflower Oil 1.5L', 'زيت حياة دوار الشمس ١.٥ لتر', 'grocery', 12.95, 'each', 'piece', 1, 1.5, 'l', true, 'published')`,
        [srcId]
      )

      // Confirm pre-021 bug reproduced (appliance had unit_price = 39.3333)
      const before021 = (
        await client.query<any>(
          `SELECT unit_price::float8 AS up FROM public.offers WHERE id = 'bbbbbbbb-0000-4000-8000-000000000001'`
        )
      ).rows[0]
      expect(before021.up).toBeCloseTo(39.3333, 4)

      // Snapshot Schema 020 v_consumer_offers 111 columns & get_consumer_offers_for_shopping_date definition BEFORE Migration 021
      const viewColsBefore = (
        await client.query<any>(
          `SELECT ordinal_position, column_name, data_type, udt_name
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
           ORDER BY ordinal_position`
        )
      ).rows
      expect(viewColsBefore).toHaveLength(111)
      const rpcDefBefore = (
        await client.query<any>(
          `SELECT pg_get_functiondef(p.oid) AS def
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.proname = 'get_consumer_offers_for_shopping_date'`
        )
      ).rows[0].def

      // Apply forward Migration 021 (pure DDL/function/trigger/view — preserves historical offers rows & journal hashes)
      await execMigrationFile(db, '021_wifran_grocery_only_unit_pricing.sql')

      // Verify all 111 Consumer view columns (names, types, ordering) and RPC definition are 100% preserved
      const viewColsAfter = (
        await client.query<any>(
          `SELECT ordinal_position, column_name, data_type, udt_name
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
           ORDER BY ordinal_position`
        )
      ).rows
      expect(viewColsAfter).toEqual(viewColsBefore)
      const rpcDefAfter = (
        await client.query<any>(
          `SELECT pg_get_functiondef(p.oid) AS def
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.proname = 'get_consumer_offers_for_shopping_date'`
        )
      ).rows[0].def
      expect(rpcDefAfter).toBe(rpcDefBefore)

      // Check consumer view dynamically suppresses pre-existing non-grocery unit pricing even without mutating offers
      const suppressedBlenderView = (
        await client.query<any>(
          `SELECT unit_price, unit_price_unit, comparison_unit_price, comparison_denominator_basis, scoped_assessments
           FROM public.v_consumer_offers WHERE id = 'bbbbbbbb-0000-4000-8000-000000000001'`
        )
      ).rows[0]
      expect(suppressedBlenderView.unit_price).toBeNull()
      expect(suppressedBlenderView.unit_price_unit).toBeNull()
      expect(suppressedBlenderView.comparison_unit_price).toBeNull()
      expect(suppressedBlenderView.comparison_denominator_basis).toBe('blocked')
      expect(suppressedBlenderView.scoped_assessments?.unit_price_calculation).toBe('blocked')

      // Re-saving/re-publishing a misclassified offer with corrected item_domain='appliance' triggers clearing of unit_price
      await client.query(
        `UPDATE public.offers SET item_domain = 'appliance' WHERE id = 'bbbbbbbb-0000-4000-8000-000000000002'`
      )
      const updatedToaster = (
        await client.query<any>(
          `SELECT item_domain, unit_price, unit_price_unit FROM public.offers WHERE id = 'bbbbbbbb-0000-4000-8000-000000000002'`
        )
      ).rows[0]
      expect(updatedToaster.item_domain).toBe('appliance')
      expect(updatedToaster.unit_price).toBeNull()
      expect(updatedToaster.unit_price_unit).toBeNull()

      // Grocery item STILL preserves exact comparison pricing (Hayat Oil 1.5L @ 12.95 -> 8.6333/L, 0.8633/100ml)
      const groceryOil = (
        await client.query<any>(
          `SELECT unit_price::float8 AS up, comparison_unit_price::float8 AS cp, comparison_denominator_qty AS qty, comparison_denominator_unit AS unit, scoped_assessments FROM public.v_consumer_offers WHERE id = 'bbbbbbbb-0000-4000-8000-000000000003'`
        )
      ).rows[0]
      expect(groceryOil.up).toBeCloseTo(8.6333, 4)
      expect(groceryOil.cp).toBeCloseTo(0.8633, 4)
      expect(groceryOil.qty).toBe(100)
      expect(groceryOil.unit).toBe('ml')
      expect(groceryOil.scoped_assessments?.unit_price_calculation).toBe('supported')

      // Test default domain (omitted column -> 'unknown') + household + personal_care + electronics + unknown SQL triggers & consumer view
      await client.query(
        `INSERT INTO public.offers (
          id, source_id, source_offer_id, title_en, offer_price,
          price_basis, sale_unit_type, inner_pack_count, each_size_value, each_size_unit, is_indivisible_sale_unit, status
        ) VALUES (
          'bbbbbbbb-0000-4000-8000-000000000004', $1, 'omitted_domain', 'Ambiguous Unclassified Item 1L', 20, 'each', 'piece', 1, 1, 'l', true, 'published'
        )`,
        [srcId]
      )
      await client.query(
        `INSERT INTO public.offers (
          id, source_id, source_offer_id, title_en, item_domain, offer_price,
          price_basis, sale_unit_type, inner_pack_count, each_size_value, each_size_unit, is_indivisible_sale_unit, status
        ) VALUES
        ('bbbbbbbb-0000-4000-8000-000000000005', $1, 'dom_household', 'Tide Detergent 2.5kg', 'household', 35, 'each', 'piece', 1, 2.5, 'kg', true, 'published'),
        ('bbbbbbbb-0000-4000-8000-000000000006', $1, 'dom_pcare', 'Pampers 64s', 'personal_care', 76.8, 'per_pack', 'pack', 1, 64, 'diaper', true, 'published'),
        ('bbbbbbbb-0000-4000-8000-000000000007', $1, 'dom_multibuy_app', '2 Electric Fans 500W', 'appliance', 99, 'buy_n', 'piece', 1, 1, 'piece', true, 'published')`,
        [srcId]
      ).catch(async () => {
        // buy_n requires retailer_checkout_multibuy_qty >= 2; insert valid buy_n household/appliance test row properly:
        await client.query(
          `INSERT INTO public.offers (
            id, source_id, source_offer_id, title_en, item_domain, offer_price,
            price_basis, retailer_checkout_multibuy_qty, sale_unit_type, inner_pack_count, each_size_value, each_size_unit, is_indivisible_sale_unit, status
          ) VALUES
          ('bbbbbbbb-0000-4000-8000-000000000005', $1, 'dom_household', 'Tide Detergent 2.5kg', 'household', 35, 'each', NULL, 'piece', 1, 2.5, 'kg', true, 'published'),
          ('bbbbbbbb-0000-4000-8000-000000000006', $1, 'dom_pcare', 'Pampers 64s', 'personal_care', 76.8, 'per_pack', NULL, 'pack', 1, 64, 'diaper', true, 'published'),
          ('bbbbbbbb-0000-4000-8000-000000000007', $1, 'dom_multibuy_app', '2 Electric Fans 500W', 'appliance', 99, 'buy_n', 2, 'piece', 1, 1, 'piece', true, 'published')`,
          [srcId]
        )
      })

      const nonGroceryCheck = await client.query<any>(
        `SELECT id, item_domain, unit_price, effective_price_per_retail_unit, comparison_unit_price, comparison_denominator_qty,
                comparison_denominator_unit, comparison_denominator_basis, informational_inner_unit_price, scoped_assessments
         FROM public.v_consumer_offers
         WHERE id IN (
           'bbbbbbbb-0000-4000-8000-000000000004',
           'bbbbbbbb-0000-4000-8000-000000000005',
           'bbbbbbbb-0000-4000-8000-000000000006',
           'bbbbbbbb-0000-4000-8000-000000000007'
         )`
      )
      expect(nonGroceryCheck.rows).toHaveLength(4)
      for (const r of nonGroceryCheck.rows) {
        if (r.id === 'bbbbbbbb-0000-4000-8000-000000000004') {
          expect(r.item_domain).toBe('unknown')
        }
        expect(r.unit_price).toBeNull()
        expect(r.effective_price_per_retail_unit).toBeNull()
        expect(r.comparison_unit_price).toBeNull()
        expect(r.comparison_denominator_qty).toBeNull()
        expect(r.comparison_denominator_unit).toBeNull()
        expect(r.comparison_denominator_basis).toBe('blocked')
        expect(r.informational_inner_unit_price).toBeNull()
        expect(r.scoped_assessments?.unit_price_calculation).toBe('blocked')
      }

      // Full grocery regression scenarios (loose per_kg, multibuy buy_n, factory bonus 2+1, discrete eggs, assortment)
      await client.query(
        `INSERT INTO public.offers (
          id, source_id, source_offer_id, title_en, item_domain, offer_price,
          price_basis, retailer_checkout_multibuy_qty, factory_bonus_paid_qty, factory_bonus_free_qty,
          sale_unit_type, inner_pack_count, each_size_value, each_size_unit, is_indivisible_sale_unit, assortment_status, status
        ) VALUES
        ('bbbbbbbb-0000-4000-8000-000000000008', $1, 'g_loose', 'Fresh Tomatoes', 'grocery', 5.95, 'per_kg', NULL, NULL, NULL, 'kg', NULL, NULL, NULL, false, 'single_item', 'published'),
        ('bbbbbbbb-0000-4000-8000-000000000009', $1, 'g_multibuy', 'Tuna 2 for 10', 'grocery', 10.00, 'buy_n', 2, NULL, NULL, 'piece', 1, 200, 'g', true, 'single_item', 'published'),
        ('bbbbbbbb-0000-4000-8000-000000000010', $1, 'g_bonus', 'Cheese 2+1 Free', 'grocery', 18.00, 'factory_packaged_bonus', NULL, 2, 1, 'pack', 2, 500, 'g', true, 'single_item', 'published'),
        ('bbbbbbbb-0000-4000-8000-000000000011', $1, 'g_eggs', 'Eggs 30s', 'grocery', 19.95, 'each', NULL, NULL, NULL, 'pack', 30, 1, 'egg', true, 'single_item', 'published'),
        ('bbbbbbbb-0000-4000-8000-000000000012', $1, 'g_assort', 'Assorted Chocolates', 'grocery', 15.00, 'each', NULL, NULL, NULL, 'piece', 1, 500, 'g', true, 'multiple_variants', 'published')`,
        [srcId]
      )
      const gRows = (
        await client.query<any>(
          `SELECT id, comparison_unit_price::float8 AS cp, comparison_denominator_qty AS qty, comparison_denominator_unit AS unit, effective_price_per_retail_unit::float8 AS eff, scoped_assessments
           FROM public.v_consumer_offers
           WHERE id >= 'bbbbbbbb-0000-4000-8000-000000000008'
           ORDER BY id`
        )
      ).rows
      expect(gRows[0].cp).toBeCloseTo(5.95, 2)
      expect(gRows[0].unit).toBe('kg')
      expect(gRows[1].cp).toBeCloseTo(2.5, 2) // 10 / 400g = 2.5 / 100g
      expect(gRows[1].eff).toBeCloseTo(5, 2)
      expect(gRows[2].cp).toBeCloseTo(1.2, 2) // 18 / 1500g = 1.2 / 100g
      expect(gRows[3].cp).toBeCloseTo(0.665, 3)
      expect(gRows[3].unit).toBe('egg')
      expect(gRows[4].cp).toBeNull()
      expect(gRows[4].scoped_assessments?.unit_price_calculation).toBe('blocked')

      // Check consumer DTO + ContractV2 guards even if an unknown-domain canonical object is adapted
      const unknownCanonical: CanonicalOffer = {
        schema_version: 'wifran.extractor.offer/2.0',
        source: {
          leaflet_id: 'l1',
          source_page_number: 1,
          source_item_number: '1',
          external_image_id: null
        },
        trusted_context: {
          supermarket_id: supId,
          location_scope: 'national',
          city_id: null,
          region_id: null,
          offer_start_date: '2026-11-25',
          offer_end_date: '2026-12-31'
        },
        product: {
          title_ar: 'صنف',
          title_en: 'Unknown Item',
          brand_text: null,
          category_hint: null,
          item_domain: 'unknown',
          description_ar: null,
          description_en: null
        },
        prices: {
          offer_price: 20,
          original_price: 30,
          currency: 'SAR',
          discount_amount: 10,
          discount_percentage: 33.33,
          price_basis: 'each',
          price_condition_text: null,
          all_price_candidates: []
        },
        content: {
          size_text: '1L',
          pack_quantity: 1,
          bundle_quantity: null,
          each_size_value: 1,
          each_size_unit: 'liter',
          total_content_value: 1,
          total_content_unit: 'liter'
        },
        promotion: {
          mechanic: 'standard_price',
          special_offer: null,
          condition_text: null,
          quantity_limit: null,
          bundle_quantity: null
        },
        comparison: {
          comparison_eligible: true,
          comparison_unit: 'liter',
          comparison_unit_price: 20,
          comparison_confidence: 'high',
          comparison_exclusion_reason: null
        },
        display: {
          show_display_unit_price: true,
          display_unit_price: 20,
          display_unit_basis_value: 1,
          display_unit_basis_unit: 'l',
          display_unit_family: 'volume',
          display_unit_price_label_ar: '20 ر.س / لتر',
          display_unit_price_label_en: '20 SAR / L',
          below_min_display_price_threshold: false,
          min_display_unit_price_sar: 0.5,
          hidden_reason: null
        },
        image: {
          image_bucket: null,
          image_path: null,
          image_url: null,
          thumbnail_path: null,
          thumbnail_url: null,
          image_source_type: 'leaflet_crop'
        },
        quality: {
          publish_decision: 'publish',
          extraction_confidence: 'high',
          validation_confidence: 'high',
          comparison_confidence: 'high',
          blocking_errors: [],
          non_blocking_warnings: []
        },
        style_validation: {
          validation_result: 'pass',
          visual_evidence: {},
          corrected_fields: {},
          style_profile_scope: 'none'
        },
        pre_publish: { preview_eligible: true, display_in_preview: true, preview_group: 'publish' },
        raw: {
          raw_ocr_json: {},
          raw_validation_json: null,
          raw_ocr_text: null,
          raw_attributes: {}
        }
      }
      const safetyUnknown = evaluateComparisonSafety({ canonicalOffer: unknownCanonical })
      expect(safetyUnknown.comparison_eligible).toBe(false)
      expect(safetyUnknown.comparison_exclusion_reason).toBe('unknown_product_domain')

      const v2Unknown = buildContractV2FromCanonical(unknownCanonical)
      expect(v2Unknown.assessments.capabilities.unit_price_calculation).toBe('blocked')
      const dtoUnknown = toConsumerOfferProjection(unknownCanonical)
      expect(dtoUnknown.display_unit_price).toBeNull()
      expect(dtoUnknown.capabilities.unit_price_calculation).toBe('blocked')

      // Verify Schema 020 get_consumer_offers_for_shopping_date behavior: national/city/regional, city->region inference, date filter, deal_score/offer_price ordering
      await client.query(
        `INSERT INTO public.regions (id, name_ar, name_en, code, slug) VALUES ('reg_west', 'الغربية', 'Western', 'WEST', 'western-test') ON CONFLICT (id) DO NOTHING;
         INSERT INTO public.cities (id, region_id, name_ar, name_en, code, slug) VALUES ('city_jed', 'reg_west', 'جدة', 'Jeddah', 'JED', 'jeddah-test') ON CONFLICT (id) DO NOTHING;`
      )
      const regSrcId = 'aaaaaaaa-0000-4000-8000-000000000302'
      await client.query(
        `INSERT INTO public.offer_sources (id, source_document_id, pdf_sha256, supermarket_id, location_scope, region_id, offer_start_date, offer_end_date)
         VALUES ($1, 'doc_uat03a_west', $2, $3, 'region', 'reg_west', '2026-11-25', '2099-12-31')`,
        [regSrcId, crypto.createHash('sha256').update('uat03a-west').digest('hex'), supId]
      )
      await client.query(
        `INSERT INTO public.offers (
          id, source_id, source_offer_id, title_en, item_domain, offer_price,
          price_basis, sale_unit_type, inner_pack_count, each_size_value, each_size_unit, is_indivisible_sale_unit, status
        ) VALUES (
          'bbbbbbbb-0000-4000-8000-000000000013', $1, 'reg_west_offer', 'Regional Milk 1L', 'grocery', 1.50, 'each', 'piece', 1, 1, 'l', true, 'published'
        )`,
        [regSrcId]
      )
      // City lookup ('city_jed') must infer region ('reg_west') and sort by deal_score DESC NULLS LAST, offer_price ASC
      const rpcCityRows = (
        await client.query<any>(
          `SELECT id, location_scope, region_id, offer_price::float8 AS op
           FROM public.get_consumer_offers_for_shopping_date('2026-11-28'::date, 'city_jed', NULL)`
        )
      ).rows
      expect(rpcCityRows.some((r) => r.id === 'bbbbbbbb-0000-4000-8000-000000000013')).toBe(true)
      expect(rpcCityRows[0].id).toBe('bbbbbbbb-0000-4000-8000-000000000013') // lowest offer_price = 1.50 when deal_score is NULL

      // Verify anon & authenticated can read v_consumer_offers + execute RPC, while base tables & journals are denied (42501) in independent transactions
      for (const roleName of ['anon', 'authenticated']) {
        await db.exec('BEGIN')
        await db.exec(`SET LOCAL ROLE ${roleName}`)
        const viewAccess = await db.query<any>(`SELECT COUNT(*)::int AS cnt FROM public.v_consumer_offers`)
        expect(viewAccess.rows[0].cnt).toBeGreaterThan(0)
        const rpcAccess = await db.query<any>(
          `SELECT COUNT(*)::int AS cnt FROM public.get_consumer_offers_for_shopping_date('2026-11-28'::date, NULL, NULL)`
        )
        expect(rpcAccess.rows[0].cnt).toBeGreaterThan(0)
        await db.exec('ROLLBACK')

        for (const deniedTable of ['public.offers', 'public.publication_operations', 'public.publication_journal_mutations']) {
          await db.exec('BEGIN')
          await db.exec(`SET LOCAL ROLE ${roleName}`)
          let errCode: string | null = null
          try {
            await db.query(`SELECT COUNT(*) FROM ${deniedTable}`)
          } catch (err: any) {
            errCode = err?.code || null
          } finally {
            await db.exec('ROLLBACK')
          }
          expect(errCode).toBe('42501')
        }
      }

      // Verify Migration 021 rollback script executes cleanly back to 020 definitions without dropping RPC or view columns
      await execMigrationFile(db, '021_wifran_grocery_only_unit_pricing_rollback.sql')
      const viewColsRollback = (
        await client.query<any>(
          `SELECT ordinal_position, column_name, data_type, udt_name
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
           ORDER BY ordinal_position`
        )
      ).rows
      expect(viewColsRollback).toEqual(viewColsBefore)
      const rpcDefRollback = (
        await client.query<any>(
          `SELECT pg_get_functiondef(p.oid) AS def
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.proname = 'get_consumer_offers_for_shopping_date'`
        )
      ).rows[0].def
      expect(rpcDefRollback).toBe(rpcDefBefore)
      const fnCheckAfterRollback = await client.query<any>(
        `SELECT pg_get_function_identity_arguments(p.oid) AS args
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'compute_authoritative_offer_unit_pricing'`
      )
      expect(fnCheckAfterRollback.rows).toHaveLength(1)
      expect(fnCheckAfterRollback.rows[0].args.split(',').length).toBe(13)
    } finally {
      await db.close()
    }
  }, 45000)
})
