import fs from 'fs'
import os from 'os'
import path from 'path'
import { PGlite } from '@electric-sql/pglite'
// @ts-expect-error pglite contrib subpath
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { afterEach, describe, expect, it } from 'vitest'
import { BatchOrchestrationService } from '../../batch/batchOrchestrationService'
import { CatalogMatchingOrchestrator } from '../../batch/catalogMatchingOrchestrator'
import { BrandGroupingService } from '../brandGroupingService'
import { CatalogPublicationService } from '../catalogPublicationService'
import { summarizeBatchReviewTriage } from '../../../shared/utils/reviewTriageClassifier'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  buildCandidateSnapshotFromUnifiedOffer,
  hasSecondaryLogicalConflict
} from '../prePublicationDuplicateReconciler'
import { cleanNonAlternativeSlashes, evaluateIdentitySufficiency, hasSemanticSlash } from '../productIdentityPolicy'
import { previewUndoLastPublish, undoLastPublish } from '../publicationJournalAndUndoService'
import type { SqlQueryable } from '../schemaCompatibilityService'
import { VerifiedMatchCacheService } from '../verifiedMatchCacheService'
import { TargetedMetadataVisionService } from '../../metadata/targetedMetadataVisionService'
import { createInMemoryStorageAdapter } from '../../storage/stagedStorageLifecycleService'
import { assessOfferPublicationOutcome } from '../../../shared/utils/nonCatalogPublicationPolicy'
import {
  computeAuthoritativeUnitPricing,
  resolveEffectiveIndivisibleSaleUnit
} from '../../../shared/utils/offerCommercialCalculator'
import {
  buildPendingSupermarketCatalogEntry,
  findMatchingCatalogSupermarket,
  findNearMatchingCatalogSupermarkets
} from '../../../shared/utils/supermarketCandidateUtils'
import { MASTER_SUPERMARKETS } from '../referenceDataService'
import type { MatchingRunManifest, MatchingTotals } from '../../../shared/types/catalogMatching'
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction'

const REAL_BATCH_ID = 'batch-2026-11-26T11-46-31-4537cc'
const REAL_BATCH_DIR = path.resolve(process.cwd(), 'Extracts', 'batches', REAL_BATCH_ID)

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

async function createIsolatedPost020Db(): Promise<{ db: PGlite; client: SqlQueryable }> {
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

  for (const rel of ALL_MIGRATIONS) {
    const sql = adaptSqlForPGlite(
      fs.readFileSync(path.resolve(process.cwd(), 'project-knowledge', 'wifran_docs', rel), 'utf8')
    )
    await db.exec(sql)
  }

  // Clean core seeded data & ensure Al Nokhba Markets exists accurately as on PROD 020
  await db.exec(`
    DELETE FROM public.offer_display_images;
    DELETE FROM public.offers;
    DELETE FROM public.offer_sources;
    DELETE FROM public.product_images;
    DELETE FROM public.product_aliases;
    DELETE FROM public.products;
    DELETE FROM public.brand_aliases;
    DELETE FROM public.brands;
    DELETE FROM public.publication_duplicate_skips;
    DELETE FROM public.publication_storage_operations;
    DELETE FROM public.publication_journal_mutations;
    DELETE FROM public.publication_operations;
    INSERT INTO public.supermarkets (id, name_en, name_ar, slug, is_active)
    VALUES ('e42b923f-5682-4a55-9650-0bc4562c7c66', 'Al Nokhba Markets', 'أسواق النخبة', 'al-nokhba', true)
    ON CONFLICT (id) DO NOTHING;
  `)

  const client: SqlQueryable = {
    query: async <T = any>(sql: string, params?: any[]): Promise<{ rows: T[] }> => {
      const trimmed = sql.trim().replace(/;+\s*$/, '')
      if ((!params || params.length === 0) && trimmed.includes(';')) {
        const results = await db.exec(sql)
        const lastWithRows = [...results].reverse().find((r) => Array.isArray(r.rows))
        return { rows: (lastWithRows?.rows ?? []) as T[] }
      }
      const res = await db.query(sql, params)
      return { rows: (res.rows ?? []) as T[] }
    }
  }
  return { db, client }
}

const tempRoots: string[] = []
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

/** Copies the saved UAT-01 batch into a temporary directory and rewrites local absolute paths inside temp manifests/drafts cleanly. */
function cloneUat01BatchToTemp(): { tempBatchesDir: string; batchDir: string; service: BatchOrchestrationService } {
  const tempBatchesDir = makeTempDir('wifran-uat01-fixture-')
  const destBatchDir = path.join(tempBatchesDir, REAL_BATCH_ID)
  fs.cpSync(REAL_BATCH_DIR, destBatchDir, { recursive: true })

  // Rewrite path references in JSON files inside the isolated temp copy so image files resolve to the copied temp tree
  const rewriteJsonPaths = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        rewriteJsonPaths(full)
      } else if (ent.name.endsWith('.json')) {
        const raw = fs.readFileSync(full, 'utf8')
        const escapedOrig = REAL_BATCH_DIR.replace(/\\/g, '\\\\')
        const escapedDest = destBatchDir.replace(/\\/g, '\\\\')
        if (raw.includes(REAL_BATCH_DIR) || raw.includes(escapedOrig)) {
          fs.writeFileSync(
            full,
            raw.split(escapedOrig).join(escapedDest).split(REAL_BATCH_DIR).join(destBatchDir),
            'utf8'
          )
        }
      }
    }
  }
  rewriteJsonPaths(destBatchDir)

  // Ensure the isolated temp copy reflects the pre-publication UAT-01 baseline even if the saved batch on disk was later published live.
  const tempManifestPath = path.join(destBatchDir, 'batch-manifest.json')
  if (fs.existsSync(tempManifestPath)) {
    const manifestJson = JSON.parse(fs.readFileSync(tempManifestPath, 'utf8'))
    manifestJson.publishedOffers = {}
    manifestJson.publicationOperations = []
    fs.writeFileSync(tempManifestPath, JSON.stringify(manifestJson, null, 2), 'utf8')
  }
  const tempWorkspacesDir = path.join(destBatchDir, 'workspaces')
  if (fs.existsSync(tempWorkspacesDir)) {
    for (const ent of fs.readdirSync(tempWorkspacesDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const sdPath = path.join(tempWorkspacesDir, ent.name, 'staged-draft.json')
      if (fs.existsSync(sdPath)) {
        const sdJson = JSON.parse(fs.readFileSync(sdPath, 'utf8'))
        if (sdJson.status === 'published') {
          sdJson.status = 'ready'
        }
        if (Array.isArray(sdJson.items)) {
          for (const it of sdJson.items) {
            delete it.publicationState
          }
        }
        fs.writeFileSync(sdPath, JSON.stringify(sdJson, null, 2), 'utf8')
      }
    }
  }

  return {
    tempBatchesDir,
    batchDir: destBatchDir,
    service: new BatchOrchestrationService(tempBatchesDir)
  }
}

function zeroTotals(count: number): MatchingTotals {
  return {
    totalExtractedOffers: count,
    uniqueIdentitiesCount: count,
    cacheMatchesCount: 0,
    deterministicMatchesCount: 0,
    geminiEvaluatedCount: 0,
    proposedExistingCount: 0,
    proposedTemporaryCount: 0,
    unresolvedCount: count,
    validationWarningsCount: 0,
    actualCostUsd: 0,
    estimatedCostUsd: 0,
    geminiRequestsCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0
  }
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore transient windows handle lock
    }
  }
})

describe('WIFRAN UAT-01 Corrective Implementation Verification (Offline + Schema 020)', () => {
  it('1 & 2. Publishes Sunny, Sharooq, and Hayat decomposed oil siblings together cleanly and remains idempotent', async () => {
    const { batchDir, service } = cloneUat01BatchToTemp()
    // Reset prior batch publicationState on temp copy so fresh publish evaluates all 7 decomposed siblings
    const batchManifestPath = path.join(batchDir, 'batch-manifest.json')
    const bmRaw = JSON.parse(fs.readFileSync(batchManifestPath, 'utf8'))
    bmRaw.publishedOffers = {}
    fs.writeFileSync(batchManifestPath, JSON.stringify(bmRaw, null, 2), 'utf8')
    const wsDir = path.join(batchDir, 'workspaces')
    for (const wsName of fs.readdirSync(wsDir)) {
      const sdPath = path.join(wsDir, wsName, 'staged-draft.json')
      if (fs.existsSync(sdPath)) {
        const sd = JSON.parse(fs.readFileSync(sdPath, 'utf8'))
        for (const it of sd.items || []) {
          delete it.publicationState
        }
        fs.writeFileSync(sdPath, JSON.stringify(sd, null, 2), 'utf8')
      }
    }

    const offers = await service.getUnifiedBatchOffers(REAL_BATCH_ID)
    const oilThree = offers.filter(
      (o) =>
        o.sourceOfferId.startsWith('leaflet-001_p001_001::') ||
        ['sunny', 'sharooq', 'hayat'].some((b) => (o.brand || o.brandEn || '').toLowerCase().includes(b))
    )
    expect(oilThree.length).toBe(3)

    // Verify all 7 decomposed children are NOT rejected by STRUCTURED_ASSORTMENT_STATUS and preserve representative_assortment
    const decomposedSeven = offers.filter((o) => o.sourceOfferId.includes('::'))
    expect(decomposedSeven.length).toBe(7)
    const grouper = new BrandGroupingService()
    for (const child of decomposedSeven) {
      const attrs = grouper.extractNormalizedAttributes(child)
      const suff = evaluateIdentitySufficiency(attrs, child, null)
      expect(suff.codes).not.toContain('STRUCTURED_ASSORTMENT_STATUS')
      expect(suff.isAssortment).toBe(false)
      expect(child.imageSubjectScope).toBe('representative_assortment')
    }

    const origManifest: MatchingRunManifest = JSON.parse(
      fs.readFileSync(path.join(batchDir, 'catalog-matching', 'matching-proposals.json'), 'utf8')
    )
    const subManifest: MatchingRunManifest = {
      ...origManifest,
      matchingDatabaseContext: 'PRODUCTION_UI',
      proposals: Object.fromEntries(
        decomposedSeven.map((o) => [o.batchOfferKey, origManifest.proposals[o.batchOfferKey]])
      ),
      nonCatalogApprovals: origManifest.nonCatalogApprovals ?? {}
    }

    // Use catalog-resolved Al Nokhba id on temp objects and non-pending Makkah
    const pubOffers = decomposedSeven.map((o) => ({
      ...o,
      supermarketId:
        o.supermarketName === 'Nukhba Markets'
          ? 'e42b923f-5682-4a55-9650-0bc4562c7c66'
          : o.supermarketId,
      supermarketName: o.supermarketName === 'Nukhba Markets' ? 'Al Nokhba Markets' : o.supermarketName,
      retailerPendingCatalogCreation: o.supermarketName === 'Nukhba Markets' ? false : o.retailerPendingCatalogCreation
    }))

    const { db, client } = await createIsolatedPost020Db()
    try {
      const storage = createInMemoryStorageAdapter('https://swratbmclahjyekouned.supabase.co/storage/v1/object/public')
      const pubSvc = new CatalogPublicationService(new VerifiedMatchCacheService(makeTempDir('cache-'), 'production'))
      const selectedKeys = pubOffers.map((o) => o.batchOfferKey)

      const preflight = await pubSvc.assessPublicationPreflight({
        manifest: subManifest,
        offers: pubOffers,
        context: 'PRODUCTION_UI',
        pgClient: client,
        allowIsolatedTestDb: true,
        operatorAuthorizedProductionPublish: true,
        selectedOfferKeys: selectedKeys,
        runDatabaseReconciliation: true,
        bucketChecker: storage.bucketExists
      })
      expect(preflight.blockingReasons).toEqual([])
      expect(preflight.ready).toBe(true)
      expect(preflight.reconciliationSummary?.duplicateConflictCount).toBe(0)
      expect(preflight.reconciliationSummary?.newCount).toBe(7)

      const pubRes = await pubSvc.publishApprovedCatalogBatch({
        manifest: subManifest,
        offers: pubOffers,
        context: 'PRODUCTION_UI',
        operatorId: 'uat01_test',
        pgClient: client,
        storageAdapter: storage,
        allowIsolatedTestDb: true,
        operatorAuthorizedProductionPublish: true,
        selectedOfferKeys: selectedKeys,
        precomputedPreflight: preflight,
        enableImageUpload: true
      })

      expect(pubRes.success).toBe(true)
      expect(pubRes.conflictsCount || 0).toBe(0)
      expect(pubRes.insertedOffersCount).toBe(7)
      expect(pubRes.performanceSummary?.preflightReused).toBe(true)
      expect(pubRes.performanceSummary?.dbReconciliationCallsCount).toBe(1)

      // Representative assortment crops MUST never insert into product_images (only offer_display_images)
      const piCount = await client.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.product_images`)
      expect(Number(piCount.rows[0].c)).toBe(0)
      const odiCount = await client.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.offer_display_images`)
      expect(Number(odiCount.rows[0].c)).toBeGreaterThanOrEqual(3)

      // Idempotency-key replay returns the completed op cleanly; fresh idempotencyKey reconciles all 7 as already_published noop
      const idempReplay = await pubSvc.publishApprovedCatalogBatch({
        manifest: subManifest,
        offers: pubOffers,
        context: 'PRODUCTION_UI',
        operatorId: 'uat01_test',
        pgClient: client,
        storageAdapter: storage,
        allowIsolatedTestDb: true,
        operatorAuthorizedProductionPublish: true,
        selectedOfferKeys: selectedKeys,
        enableImageUpload: true
      })
      expect(idempReplay.errors).toBeUndefined()
      expect(idempReplay.success).toBe(true)
      expect(idempReplay.idempotentReplay).toBe(true)

      const freshNoopReplay = await pubSvc.publishApprovedCatalogBatch({
        manifest: subManifest,
        offers: pubOffers,
        context: 'PRODUCTION_UI',
        operatorId: 'uat01_test',
        idempotencyKey: `fresh-noop-${Date.now()}`,
        pgClient: client,
        storageAdapter: storage,
        allowIsolatedTestDb: true,
        operatorAuthorizedProductionPublish: true,
        selectedOfferKeys: selectedKeys,
        enableImageUpload: true
      })
      if (!freshNoopReplay.noop) {
        const pReplay = await pubSvc.assessPublicationPreflight({
          manifest: subManifest,
          offers: pubOffers,
          context: 'PRODUCTION_UI',
          pgClient: client,
          allowIsolatedTestDb: true,
          operatorAuthorizedProductionPublish: true,
          selectedOfferKeys: selectedKeys,
          runDatabaseReconciliation: true,
          bucketChecker: storage.bucketExists
        })
        console.log('pReplay entries:', JSON.stringify(pReplay.reconciliationSummary?.entries, null, 2))
      }
      expect(freshNoopReplay.success).toBe(true)
      expect(freshNoopReplay.noop).toBe(true)
      expect(freshNoopReplay.conflictsCount || 0).toBe(0)
      expect(freshNoopReplay.alreadyPublishedBatchOfferKeys?.length).toBe(7)

      // Missing brand / differing sale unit / multibuy never falsely collide in hasSecondaryLogicalConflict
      const sunnySnap = buildCandidateSnapshotFromUnifiedOffer(oilThree[0], null, { unitPrice: 6.63, unitPriceUnit: 'l' }, 'unresolved')
      const missingBrandRow = {
        id: 'row-no-brand',
        source_offer_id: 'other-doc:p1:i9:s1',
        supermarket_id: sunnySnap.supermarketId,
        city_id: sunnySnap.cityId,
        region_id: sunnySnap.regionId,
        location_scope: sunnySnap.locationScope,
        offer_start_date: sunnySnap.offerStartDate,
        offer_end_date: sunnySnap.offerEndDate,
        sale_unit_type: sunnySnap.saleUnitType,
        inner_pack_count: sunnySnap.innerPackCount,
        each_size_value: sunnySnap.eachSizeValue,
        each_size_unit: sunnySnap.eachSizeUnit,
        promo_mechanic: sunnySnap.promoMechanic,
        title_en: sunnySnap.titleEn,
        title_ar: sunnySnap.titleAr,
        brand_candidate_text: null
      }
      expect(hasSecondaryLogicalConflict(sunnySnap, missingBrandRow)).toBe(false)
      expect(
        hasSecondaryLogicalConflict(
          { ...sunnySnap, saleUnitType: 'kg' },
          { ...missingBrandRow, brand_candidate_text: sunnySnap.brand, sale_unit_type: 'pack' }
        )
      ).toBe(false)
    } finally {
      await db.close()
    }
  }, 30000)

  it('3 & 4. Distinguishes model slash /F013 from true alternatives and preserves edit delta & originalOcrSnapshot', async () => {
    expect(cleanNonAlternativeSlashes('Single Soild Hot Plate /F013')).toBe('Single Soild Hot Plate')
    expect(hasSemanticSlash('Single Soild Hot Plate /F013')).toBe(false)
    expect(hasSemanticSlash('Fei /F013 Single Soild Hot Plate /F013')).toBe(false)
    expect(hasSemanticSlash('Hot Plate F013 / F014')).toBe(true)
    expect(hasSemanticSlash('Apple / Orange')).toBe(true)
    expect(hasSemanticSlash('طماطم / خيار')).toBe(true)

    const { batchDir, service } = cloneUat01BatchToTemp()
    const offers = await service.getUnifiedBatchOffers(REAL_BATCH_ID)
    const hotPlate = offers.find((o) => o.sourceOfferId === 'leaflet-002_p001_009' || /F013/i.test(o.titleEn))
    expect(hotPlate).toBeTruthy()
    const grouper = new BrandGroupingService()
    const hpAttrs = grouper.extractNormalizedAttributes(hotPlate!)
    const hpSuff = evaluateIdentitySufficiency(hpAttrs, hotPlate!, null)
    expect(hpSuff.codes).not.toContain('MULTI_OPTION_SLASH_TITLE')

    const assess = assessOfferPublicationOutcome({ offer: hotPlate! })
    expect(assess.outcome).not.toBe('quarantined')

    // Reset existing operatorEditedFields on temp item cleanly before verifying minimal delta tracking
    const draft2Path = path.join(
      batchDir,
      'workspaces',
      'leaflet-002_makkah-hypermarket-796807482-jeddah',
      'staged-draft.json'
    )
    const sd2 = JSON.parse(fs.readFileSync(draft2Path, 'utf8'))
    const sdItem = (sd2.items || []).find((i: any) => i.sourceOfferId === hotPlate!.sourceOfferId || /F013/i.test(i.titleEn || ''))
    if (sdItem) {
      sdItem.operatorEditedFields = []
      fs.writeFileSync(draft2Path, JSON.stringify(sd2, null, 2), 'utf8')
    }

    // Operator edits English title and Arabic title ONLY; promoPrice left unchanged -> operatorEditedFields records only changed fields
    const origEn = hotPlate!.titleEn
    const updated = await service.updateBatchOfferFields({
      batchId: REAL_BATCH_ID,
      batchOfferKey: hotPlate!.batchOfferKey,
      operatorId: 'op_test',
      patch: {
        titleEn: 'Fei Solid Hot Plate 1000W Model F013',
        titleAr: 'سخان كهربائي مفرد F013',
        promoPrice: hotPlate!.promoPrice ?? undefined
      }
    })
    expect(updated.titleEn).toBe('Fei Solid Hot Plate 1000W Model F013')
    expect(updated.titleAr).toBe('سخان كهربائي مفرد F013')
    expect((updated as any).originalOcrSnapshot?.titleEn).toBe(origEn)
    expect(updated.operatorEditedFields).toContain('titleEn')
    expect(updated.operatorEditedFields).toContain('titleAr')
    expect(updated.operatorEditedFields).not.toContain('priceAfter')

    // Verify matching-proposals updated title survived reload
    const postManifest = JSON.parse(
      fs.readFileSync(path.join(batchDir, 'catalog-matching', 'matching-proposals.json'), 'utf8')
    )
    expect(postManifest.proposals[hotPlate!.batchOfferKey]).toBeTruthy()
  })

  it('5 & 6. Explicit Jeddah applicability overrides default_national, excludes Opening Soon ads, and flags real multi-city conflicts', async () => {
    const { batchDir, service } = cloneUat01BatchToTemp()
    const visionSvc = new TargetedMetadataVisionService()

    // Case A: Page 1 says offers available in Jeddah; Page 4 Opening Soon Riyadh banner must not contaminate Jeddah
    const makkahVisionRes = (visionSvc as any).processModelResponse(
      {
        candidate_retailer: {
          name: 'Makkah Hypermarket',
          source_page: 1,
          evidence_text: 'MAKKAH HYPERMARKET',
          confidence: 0.98
        },
        validity: {
          start_date: '2026-11-25',
          end_date: '2026-12-01',
          raw_text: 'OFFER VALID FROM NOV 25 TO DEC 1 2026',
          source_page: 1,
          calendar_type: 'gregorian',
          is_general_or_exception: 'general',
          confidence: 0.95
        },
        leaflet_title: { value: 'WINTER CARNIVAL', source_page: 1, evidence_text: 'WINTER CARNIVAL', confidence: 0.9 },
        geographic_scope: {
          scope_level: 'city',
          location_name: 'Jeddah | OPENING SOON Rabwah, Riyadh, Saudi Arabia',
          source_page: 1,
          evidence_text: 'OFFERS AVAILABLE AT MAKKAH HYPERMARKET AR RAWDAH JEDDAH | OPENING SOON Rabwah, Riyadh',
          confidence: 0.95
        },
        currency: 'SAR'
      },
      1
    )
    expect(makkahVisionRes.locationHint?.scope).toBe('city')
    expect(makkahVisionRes.locationHint?.locationSlug).toBe('jeddah')
    expect(makkahVisionRes.detectedCities).toEqual(['Jeddah'])
    expect(makkahVisionRes.geographicNotice ?? null).toBeNull()

    // Reset leaflet-002 to unconfirmed default_national baseline, then apply vision result -> must override default_national with Jeddah
    const bmPath = path.join(batchDir, 'batch-manifest.json')
    const manifest = JSON.parse(fs.readFileSync(bmPath, 'utf8'))
    const leaf2 = manifest.leaflets.find((l: any) => l.leafletId === 'leaflet-002')!
    leaf2.metadata = (service as any).sanitizeLeafletMetadataFields(
      {
        supermarketId: leaf2.metadata?.supermarketId,
        supermarketName: 'Makkah Hypermarket',
        supermarketNameAr: 'مكه هايبر ماركت',
        offerStartDate: '2026-11-25',
        offerEndDate: '2026-12-01',
        currency: 'SAR',
        verified: false
      },
      { fileName: leaf2.fileName, applyDefaults: true }
    )
    fs.writeFileSync(bmPath, JSON.stringify(manifest, null, 2), 'utf8')
    expect(leaf2.metadata?.locationScope).toBe('national')
    expect(leaf2.metadata?.scopeSource).toBe('default_national')

    const appliedManifest = await service.discoverLeafletMetadataWithVision({
      batchId: REAL_BATCH_ID,
      leafletId: 'leaflet-002',
      explicitVisionAuthorization: true,
      forceRefresh: true,
      mockResponsesByPage: {
        1: {
          candidate_retailer: {
            name: 'Makkah Hypermarket',
            source_page: 1,
            evidence_text: 'MAKKAH HYPERMARKET',
            confidence: 0.98
          },
          validity: {
            start_date: '2026-11-25',
            end_date: '2026-12-01',
            raw_text: 'OFFER VALID FROM NOV 25 TO DEC 1 2026',
            source_page: 1,
            calendar_type: 'gregorian',
            is_general_or_exception: 'general',
            confidence: 0.95
          },
          leaflet_title: { value: 'WINTER CARNIVAL', source_page: 1, evidence_text: 'WINTER CARNIVAL', confidence: 0.9 },
          geographic_scope: {
            scope_level: 'city',
            location_name: 'Jeddah | OPENING SOON Rabwah, Riyadh, Saudi Arabia',
            source_page: 1,
            evidence_text: 'OFFERS AVAILABLE AT MAKKAH HYPERMARKET AR RAWDAH JEDDAH | OPENING SOON Rabwah, Riyadh',
            confidence: 0.95
          },
          currency: 'SAR'
        },
        4: {
          geographic_scope: {
            scope_level: 'city',
            location_name: 'OPENING SOON Rabwah, Riyadh, Saudi Arabia',
            source_page: 4,
            evidence_text: 'OPENING SOON Makkah Markets | Rabwah, Riyadh, Saudi Arabia',
            confidence: 0.9
          }
        }
      }
    })
    const applied = appliedManifest.leaflets.find((l) => l.leafletId === 'leaflet-002')!
    expect(applied.metadata?.locationScope).toBe('city')
    expect(applied.metadata?.cityId).toBe('a6f7b140-0002-4444-a000-000000000002')
    expect(applied.metadata?.scopeSource).toBe('explicit_leaflet_evidence')

    // Case B: Genuine multi-city conflict across pages (Page 1 Jeddah vs Page 4 active Riyadh) must clear default_national and never collapse to National
    const conflictVisionRes = (visionSvc as any).processModelResponse(
      {
        candidate_retailer: { name: 'Makkah Hypermarket', source_page: 1, evidence_text: 'Makkah', confidence: 0.95 },
        validity: {
          start_date: '2026-11-25',
          end_date: '2026-12-01',
          raw_text: 'NOV 25 TO DEC 1',
          source_page: 1,
          calendar_type: 'gregorian',
          is_general_or_exception: 'general',
          confidence: 0.95
        },
        geographic_scope: {
          scope_level: 'city',
          location_name: 'Jeddah, Riyadh',
          source_page: 1,
          evidence_text: 'OFFERS AVAILABLE AT JEDDAH AND RIYADH',
          confidence: 0.9
        },
        currency: 'SAR'
      },
      1
    )
    expect(conflictVisionRes.locationHint ?? null).toBeNull()
    expect(conflictVisionRes.geographicNotice).toContain('Multiple cities printed')

    // Revert leaflet-002 to default_national (and fresh fingerprint) before testing multi-page conflict clear
    const m2 = JSON.parse(fs.readFileSync(bmPath, 'utf8'))
    m2.leaflets[1].fileFingerprint = 'f'.repeat(64)
    m2.leaflets[1].metadata.locationScope = 'national'
    m2.leaflets[1].metadata.scopeSource = 'default_national'
    m2.leaflets[1].metadata.cityId = null
    m2.leaflets[1].metadata.detectedCities = []
    m2.leaflets[1].metadata.geographicNotice = null
    fs.writeFileSync(bmPath, JSON.stringify(m2, null, 2), 'utf8')
    const conflictManifest = await service.discoverLeafletMetadataWithVision({
      batchId: REAL_BATCH_ID,
      leafletId: 'leaflet-002',
      explicitVisionAuthorization: true,
      forceRefresh: true,
      mockResponsesByPage: {
        1: {
          candidate_retailer: { name: 'Makkah Hypermarket', source_page: 1, evidence_text: 'Makkah', confidence: 0.95 },
          validity: {
            start_date: '2026-11-25',
            end_date: '2026-12-01',
            raw_text: 'NOV 25 TO DEC 1',
            source_page: 1,
            calendar_type: 'gregorian',
            is_general_or_exception: 'general',
            confidence: 0.95
          },
          geographic_scope: {
            scope_level: 'city',
            location_name: 'Jeddah',
            source_page: 1,
            evidence_text: 'OFFERS AVAILABLE AT JEDDAH BRANCHES',
            confidence: 0.9
          },
          currency: 'SAR'
        },
        4: {
          geographic_scope: {
            scope_level: 'city',
            location_name: 'Riyadh',
            source_page: 4,
            evidence_text: 'OFFERS AVAILABLE AT RIYADH BRANCHES',
            confidence: 0.9
          }
        }
      }
    })
    const conflicted = conflictManifest.leaflets.find((l) => l.leafletId === 'leaflet-002')!
    expect(conflicted.metadata?.locationScope).toBeNull()
    expect(conflicted.metadata?.geographicNotice).toContain('Multiple cities printed')
    expect(conflicted.metadata?.metadataStatus).toBe('needs_review')
  })

  it('7. Prevents duplicate retailer creation for transliteration variants (Nukhba vs Al Nokhba) and guards near-matches', () => {
    const livePlusMaster = [
      ...MASTER_SUPERMARKETS,
      { id: 'e42b923f-5682-4a55-9650-0bc4562c7c66', name_en: 'Al Nokhba Markets', name_ar: 'أسواق النخبة', slug: 'al-nokhba' }
    ]
    const matched = findMatchingCatalogSupermarket(
      { detectedName: 'Nukhba Markets', resolvedNameEn: 'Nukhba Markets', resolvedNameAr: 'أسواق النخبة' },
      livePlusMaster
    )
    expect(matched?.id).toBe('e42b923f-5682-4a55-9650-0bc4562c7c66')
    expect(matched?.slug).toBe('al-nokhba')

    const customCatalog = [
      { id: 'c1', name_en: 'Al Qasr Markets', name_ar: 'أسواق القصر', slug: 'al-qasr' }
    ]
    const nearCheck = findNearMatchingCatalogSupermarkets(
      { detectedName: 'Kasr Supermarket', resolvedNameEn: 'Kasr Supermarket' },
      customCatalog
    )
    expect(nearCheck.exactMatch).toBeUndefined()
    expect(nearCheck.isAmbiguous).toBe(true)
    expect(nearCheck.nearMatches[0].entry.id).toBe('c1')

    const pendingNear = buildPendingSupermarketCatalogEntry({
      detectedName: 'Kasr Supermarket',
      resolvedNameEn: 'Kasr Supermarket',
      resolvedNameAr: '',
      preferExplicitNames: true,
      preserveBlankArabic: true,
      existingCatalog: customCatalog
    })
    expect(pendingNear.alreadyInCatalog).toBe(false)
    expect(pendingNear.nearMatches?.length).toBeGreaterThan(0)
  })

  it('8. Journals newly created & reused brands and supports safe Undo for brands and brand_aliases (deleting exclusive, preserving shared)', async () => {
    const { db, client } = await createIsolatedPost020Db()
    try {
      const storage = createInMemoryStorageAdapter('https://swratbmclahjyekouned.supabase.co/storage/v1/object/public')
      const pubSvc = new CatalogPublicationService(new VerifiedMatchCacheService(makeTempDir('cache-br-'), 'production'))
      const now = new Date().toISOString()

      const makeBrandOffer = (idx: number, brandEn: string, brandAr: string, itemTitle: string): UnifiedBatchOffer => ({
        batchOfferKey: `brand_test:l1:1:o${idx}`,
        batchId: 'brand_test',
        leafletId: 'l1',
        sourceDocumentId: 'doc_brand_shared_leaflet',
        sourceFileName: 'al-nokhba.pdf',
        sourcePdfPath: '/tmp/al-nokhba.pdf',
        sourceFileFingerprint: '9'.repeat(64),
        sourcePage: 1,
        sourceOfferId: `doc_brand_shared_leaflet:p001:i00${idx}:s01`,
        sourceOfferAnchor: `anc_br_${idx}`,
        supermarketId: 'e42b923f-5682-4a55-9650-0bc4562c7c66',
        supermarketName: 'Al Nokhba Markets',
        supermarketNameAr: 'أسواق النخبة',
        locationScope: 'national',
        locationLabel: 'National',
        cityId: null,
        regionId: null,
        offerStartDate: '2026-11-25',
        offerEndDate: '2026-12-02',
        currency: 'SAR',
        metadataVerified: true,
        metadataStatus: 'operator_verified',
        titleEn: itemTitle,
        titleAr: `${brandAr} ${itemTitle}`,
        brand: brandEn,
        brandEn,
        brandAr,
        promoPrice: 12.5,
        originalPrice: 16.0,
        discountPercent: 22,
        promoNotes: null,
        sizeOrWeight: '500g',
        each_size_value: 500,
        each_size_unit: 'g',
        inner_pack_count: 1,
        sale_unit_type: 'piece',
        total_content_value: 500,
        total_content_unit: 'g',
        free_units_text: null,
        customer_limit: null,
        productThumbCropPath: null,
        offerCardCropPath: null,
        status: 'reviewed',
        confidence: 'high',
        category: 'grocery'
      })

      const offExclusive = makeBrandOffer(1, 'Zahara Exclusive', 'زهرة حصري', 'Zahara Olive Oil 500g')
      const offShared = makeBrandOffer(2, 'Sadaf Shared', 'صدف مشترك', 'Sadaf Saffron Rice 500g')

      const manifest: MatchingRunManifest = {
        schemaVersion: '1.0',
        runId: 'run-brand-journal',
        batchId: 'brand_test',
        createdAt: now,
        updatedAt: now,
        status: 'completed',
        model: 'gemini-3.8-flash',
        thinkingLevel: 'MEDIUM',
        executionMode: 'flex',
        matchingDatabaseContext: 'PRODUCTION_UI',
        totals: zeroTotals(2),
        proposals: {
          [offExclusive.batchOfferKey]: {
            batchOfferKey: offExclusive.batchOfferKey,
            sourceOfferId: offExclusive.sourceOfferId,
            sourcePage: 1,
            leafletId: 'l1',
            supermarketName: 'Al Nokhba Markets',
            decision: 'temporary',
            matchedProductId: null,
            temporaryId: 'temp_excl',
            confidence: 'high',
            matchMethod: 'deterministic',
            validationIssues: [],
            operatorDecision: 'approved',
            updatedAt: now
          },
          [offShared.batchOfferKey]: {
            batchOfferKey: offShared.batchOfferKey,
            sourceOfferId: offShared.sourceOfferId,
            sourcePage: 1,
            leafletId: 'l1',
            supermarketName: 'Al Nokhba Markets',
            decision: 'temporary',
            matchedProductId: null,
            temporaryId: 'temp_shared',
            confidence: 'high',
            matchMethod: 'deterministic',
            validationIssues: [],
            operatorDecision: 'approved',
            updatedAt: now
          }
        },
        temporaryProducts: {
          temp_excl: {
            temporaryId: 'temp_excl',
            brandKey: 'zahara_exclusive',
            brandNameEn: 'Zahara Exclusive',
            brandNameAr: 'زهرة حصري',
            productNameEn: 'Zahara Olive Oil 500g',
            productNameAr: 'زيت زيتون زهرة حصري 500 جم',
            eachSizeValue: 500,
            eachSizeUnit: 'g',
            innerPackCount: 1,
            saleUnitType: 'piece',
            sourceOfferKeys: [offExclusive.batchOfferKey],
            retailers: ['e42b923f-5682-4a55-9650-0bc4562c7c66'],
            operatorDecision: 'approved',
            validationWarnings: [],
            createdAt: now,
            updatedAt: now
          } as any,
          temp_shared: {
            temporaryId: 'temp_shared',
            brandKey: 'sadaf_shared',
            brandNameEn: 'Sadaf Shared',
            brandNameAr: 'صدف مشترك',
            productNameEn: 'Sadaf Saffron Rice 500g',
            productNameAr: 'أرز صدف مشترك 500 جم',
            eachSizeValue: 500,
            eachSizeUnit: 'g',
            innerPackCount: 1,
            saleUnitType: 'piece',
            sourceOfferKeys: [offShared.batchOfferKey],
            retailers: ['e42b923f-5682-4a55-9650-0bc4562c7c66'],
            operatorDecision: 'approved',
            validationWarnings: [],
            createdAt: now,
            updatedAt: now
          } as any
        },
        brandSummaries: {}
      }

      const pubRes = await pubSvc.publishApprovedCatalogBatch({
        manifest,
        offers: [offExclusive, offShared],
        context: 'PRODUCTION_UI',
        operatorId: 'uat_op',
        pgClient: client,
        storageAdapter: storage,
        allowIsolatedTestDb: true,
        operatorAuthorizedProductionPublish: true,
        enableImageUpload: false
      })
      expect(pubRes.success).toBe(true)
      expect(pubRes.createdProductsCount).toBe(2)

      const brJournalRes = await client.query<{ record_pk: string; reused_existing: boolean }>(
        `SELECT record_pk, reused_existing FROM public.publication_journal_mutations
         WHERE publish_operation_id = $1 AND table_name = 'brands'`,
        [pubRes.publishOperationId]
      )
      expect(brJournalRes.rows.length).toBe(2)
      expect(brJournalRes.rows.every((r) => r.reused_existing === false)).toBe(true)

      // Link an unrelated external product to `Sadaf Shared` so Undo must preserve `Sadaf Shared` while deleting `Zahara Exclusive`
      const sharedBrandRow = (
        await client.query<{ id: string }>(`SELECT id::text AS id FROM public.brands WHERE name_en = 'Sadaf Shared' LIMIT 1`)
      ).rows[0]
      await client.query(
        `INSERT INTO public.products (name_en, name_ar, brand_id, brand_name, verification_status)
         VALUES ('Sadaf External Sugar 1kg', 'سكر صدف 1 كجم', $1::uuid, 'Sadaf Shared', 'verified')`,
        [sharedBrandRow.id]
      )

      const preview = await previewUndoLastPublish({
        client,
        publishOperationId: pubRes.publishOperationId
      })
      expect(preview.blockedReasons).toEqual([])
      expect(preview.warnings.some((w) => w.includes('Shared brand(') && w.includes('preserved'))).toBe(true)

      const undoRes = await undoLastPublish({
        client,
        storageAdapter: storage,
        operatorId: 'uat_op',
        reason: 'Verify brands Undo cleanup and shared brand preservation',
        publishOperationId: pubRes.publishOperationId
      })
      expect(undoRes.success).toBe(true)

      const remainingBrands = (
        await client.query<{ name_en: string }>(`SELECT name_en FROM public.brands ORDER BY name_en`)
      ).rows.map((r) => r.name_en)
      expect(remainingBrands).toEqual(['Sadaf Shared'])
    } finally {
      await db.close()
    }
  }, 30000)

  it('9 & 10. Preserves multibuy (Roaya 2x500g), multipack (Maggi 12x8g / Americana 12x44g), and original-price comparison rules', async () => {
    const { service } = cloneUat01BatchToTemp()
    const offers = await service.getUnifiedBatchOffers(REAL_BATCH_ID)

    const roaya = offers.find((o) => /roaya/i.test(`${o.brand || ''} ${o.titleEn}`))
    const maggi = offers.find((o) => /maggi/i.test(`${o.brand || ''} ${o.titleEn}`))
    const americana = offers.find((o) => /americana/i.test(`${o.brand || ''} ${o.titleEn}`))

    expect(roaya).toBeTruthy()
    expect(maggi).toBeTruthy()
    expect(americana).toBeTruthy()

    // Multibuy: Roaya 2 x 500g -> basisEstablished + comparisonDenominatorUnit intact
    const roayaCalc = computeAuthoritativeUnitPricing(roaya!, roaya!.promoPrice ?? 0, false)
    expect(roayaCalc.basisEstablished).toBe(true)
    expect(roayaCalc.unitPrice).toBeGreaterThan(0)
    expect(resolveEffectiveIndivisibleSaleUnit(roaya!)).toBe(true)

    // Multipack: Maggi 12x8g & Americana 12x44g -> indivisible pack pricing preserved
    const maggiCalc = computeAuthoritativeUnitPricing(maggi!, maggi!.promoPrice ?? 0, false)
    expect(maggiCalc.basisEstablished).toBe(true)
    expect(maggiCalc.unitPrice).toBeGreaterThan(0)
    const amCalc = computeAuthoritativeUnitPricing(americana!, americana!.promoPrice ?? 0, false)
    expect(amCalc.basisEstablished).toBe(true)
    expect(amCalc.unitPrice).toBeGreaterThan(0)
  })

  it('11. Full 26-offer saved UAT-01 acceptance: consistent 26/26 eligibility, fresh deterministic matching upgrades 7 decomposed children, publishes 26/26 cleanly, and replays idempotently', async () => {
    const { tempBatchesDir, batchDir, service } = cloneUat01BatchToTemp()
    const offers = await service.getUnifiedBatchOffers(REAL_BATCH_ID)
    expect(offers.length).toBe(26)

    const savedManifest: MatchingRunManifest = JSON.parse(
      fs.readFileSync(path.join(batchDir, 'catalog-matching', 'matching-proposals.json'), 'utf8')
    )
    // Verify saved batch starts cleanly with zero manual nonCatalogApprovals
    expect(Object.keys(savedManifest.nonCatalogApprovals || {}).length).toBe(0)

    const initialTriage = summarizeBatchReviewTriage({
      offers,
      manifest: savedManifest,
      targetDatabaseContext: 'PRODUCTION_UI'
    })
    expect(initialTriage.readyCount).toBe(26)
    expect(initialTriage.deferredCount).toBe(0)
    expect(initialTriage.blockedCount).toBe(0)

    const { db, client } = await createIsolatedPost020Db()
    try {
      const storage = createInMemoryStorageAdapter('https://swratbmclahjyekouned.supabase.co/storage/v1/object/public')
      const pubSvc = new CatalogPublicationService(new VerifiedMatchCacheService(makeTempDir('cache-acc-'), 'production'))
      const selectedKeys = offers.map((o) => o.batchOfferKey)

      // 11A. Even BEFORE re-running matching, preflight on the unedited saved batch accounts for ALL 26 selected offers
      const preBeforeRematch = await pubSvc.assessPublicationPreflight({
        manifest: savedManifest,
        offers,
        context: 'PRODUCTION_UI',
        pgClient: client,
        allowIsolatedTestDb: true,
        operatorAuthorizedProductionPublish: true,
        selectedOfferKeys: selectedKeys,
        runDatabaseReconciliation: true,
        bucketChecker: storage.bucketExists
      })
      expect(preBeforeRematch.blockingReasons).toEqual([])
      expect(preBeforeRematch.deferredOfferKeys).toEqual([])
      expect(preBeforeRematch.eligibleOfferKeys?.length).toBe(26)
      expect(preBeforeRematch.reconciliationSummary?.totalEvaluated).toBe(26)
      expect(preBeforeRematch.reconciliationSummary?.newCount).toBe(26)
      expect(preBeforeRematch.reconciliationSummary?.duplicateConflictCount).toBe(0)
      expect(preBeforeRematch.ready).toBe(true)

      // 11B. Normal deterministic matching against empty Schema 020 catalog stub (zero Gemini calls, zero overrides)
      const emptySupabaseQuery = () => {
        const res = { data: [], count: 0, error: null }
        const chain: any = {
          select: () => chain,
          or: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () => chain,
          then: (resolve: any, reject?: any) => Promise.resolve(res).then(resolve, reject)
        }
        return chain
      }
      const emptyCatalogSupabase = { from: () => emptySupabaseQuery() } as unknown as SupabaseClient
      const cacheSvc = new VerifiedMatchCacheService(makeTempDir('cache-orch-'), 'production')
      const orchestrator = new CatalogMatchingOrchestrator(
        cacheSvc,
        undefined,
        new BrandGroupingService(),
        undefined,
        tempBatchesDir
      )
      const matchedManifest = await orchestrator.executeMatchingRun({
        batchId: REAL_BATCH_ID,
        offers,
        supabase: emptyCatalogSupabase,
        databaseContext: 'PRODUCTION_UI',
        mode: 'full',
        approvedMaxBudgetUsd: 0
      })

      expect(matchedManifest.totals.geminiRequestsCount).toBe(0)
      expect(matchedManifest.totals.proposedTemporaryCount).toBe(17)
      expect(matchedManifest.totals.unresolvedCount).toBe(9)
      for (const child of offers.filter((o) => o.sourceOfferId.includes('::'))) {
        expect(matchedManifest.proposals[child.batchOfferKey]?.decision).toBe('temporary')
        expect(child.imageSubjectScope).toBe('representative_assortment')
      }

      // 11C. Preflight + Publish all 26 offers with ZERO injected approvals or conflict overrides
      const preflight = await pubSvc.assessPublicationPreflight({
        manifest: matchedManifest,
        offers,
        context: 'PRODUCTION_UI',
        pgClient: client,
        allowIsolatedTestDb: true,
        operatorAuthorizedProductionPublish: true,
        selectedOfferKeys: selectedKeys,
        runDatabaseReconciliation: true,
        bucketChecker: storage.bucketExists
      })
      expect(preflight.blockingReasons).toEqual([])
      expect(preflight.deferredOfferKeys).toEqual([])
      expect(preflight.eligibleOfferKeys?.length).toBe(26)
      expect(preflight.reconciliationSummary?.totalEvaluated).toBe(26)
      expect(preflight.reconciliationSummary?.newCount).toBe(26)
      expect(preflight.reconciliationSummary?.duplicateConflictCount).toBe(0)
      expect(preflight.ready).toBe(true)

      const pubRes = await pubSvc.publishApprovedCatalogBatch({
        manifest: matchedManifest,
        offers,
        context: 'PRODUCTION_UI',
        operatorId: 'uat01_full_acceptance',
        pgClient: client,
        storageAdapter: storage,
        allowIsolatedTestDb: true,
        operatorAuthorizedProductionPublish: true,
        selectedOfferKeys: selectedKeys,
        precomputedPreflight: preflight,
        enableImageUpload: true
      })

      expect(pubRes.success).toBe(true)
      expect(pubRes.conflictsCount || 0).toBe(0)
      expect(pubRes.insertedOffersCount).toBe(26)
      expect(pubRes.createdProductsCount).toBe(17)
      expect(pubRes.publishedNonCatalogOffersCount).toBe(9)

      const offersCount = await client.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.offers`)
      expect(Number(offersCount.rows[0].c)).toBe(26)

      // Confirm representative_assortment offers (7 decomposed children + assortments) produced ZERO product_images rows
      const piRows = await client.query<{ offer_title: string; role: string }>(
        `SELECT p.name_en AS offer_title, pi.role
         FROM public.product_images pi
         JOIN public.products p ON p.id = pi.product_id`
      )
      for (const row of piRows.rows) {
        expect(row.offer_title).not.toMatch(/Sunny|Sharooq|Hayat|Fresh White Eggs|Fresh Brown Eggs|Chicken Franks|Beef Franks/i)
      }

      const odiCount = await client.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.offer_display_images`)
      expect(Number(odiCount.rows[0].c)).toBeGreaterThanOrEqual(7)

      // 11D. Repeat publication remains strictly idempotent with 0 duplicates
      const repeatPreflight = await pubSvc.assessPublicationPreflight({
        manifest: matchedManifest,
        offers,
        context: 'PRODUCTION_UI',
        pgClient: client,
        allowIsolatedTestDb: true,
        operatorAuthorizedProductionPublish: true,
        selectedOfferKeys: selectedKeys,
        runDatabaseReconciliation: true,
        bucketChecker: storage.bucketExists
      })
      expect(
        (repeatPreflight.reconciliationSummary?.entries || []).filter((e) => e.classification !== 'already_published')
      ).toEqual([])
      const repeatPub = await pubSvc.publishApprovedCatalogBatch({
        manifest: matchedManifest,
        offers,
        context: 'PRODUCTION_UI',
        operatorId: 'uat01_full_acceptance',
        idempotencyKey: `repeat-26-${Date.now()}`,
        pgClient: client,
        storageAdapter: storage,
        allowIsolatedTestDb: true,
        operatorAuthorizedProductionPublish: true,
        selectedOfferKeys: selectedKeys,
        enableImageUpload: true
      })
      expect(repeatPub.errors).toBeUndefined()
      expect(repeatPub.success).toBe(true)
      expect(repeatPub.noop).toBe(true)
      expect(repeatPub.insertedOffersCount).toBe(0)
      expect(repeatPub.conflictsCount || 0).toBe(0)
      const postRepeatCount = await client.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.offers`)
      expect(Number(postRepeatCount.rows[0].c)).toBe(26)
    } finally {
      await db.close()
    }
  }, 45000)
})
