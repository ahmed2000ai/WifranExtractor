import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { SupabaseClient } from '@supabase/supabase-js'
import { assessSchemaCompatibility, type SqlQueryable } from '../schemaCompatibilityService'
import { resolveQuantityAndPromoSemantics, evaluateIdentitySufficiency } from '../productIdentityPolicy'
import { BrandGroupingService } from '../brandGroupingService'
import { CatalogMatchingOrchestrator } from '../../batch/catalogMatchingOrchestrator'
import { VerifiedMatchCacheService } from '../verifiedMatchCacheService'
import { GeminiMatchingService } from '../../ocr/geminiMatchingService'
import { BatchOrchestrationService } from '../../batch/batchOrchestrationService'
import type { MatchingRunManifest } from '../../../shared/types/catalogMatching'
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction'
import { CatalogPublicationService } from '../catalogPublicationService'
import { previewUndoLastPublish, undoLastPublish } from '../publicationJournalAndUndoService'
import { createInMemoryStorageAdapter } from '../../storage/stagedStorageLifecycleService'
import { createIsolatedWifranPostgres } from './isolatedPostgresHarness008'

function makeOffer(overrides: Partial<UnifiedBatchOffer> & { keySuffix: string }): UnifiedBatchOffer {
  const batchId = overrides.batchId || 'batch_freshness_test'
  const leafletId = overrides.leafletId || 'leaflet-001'
  const sourcePage = overrides.sourcePage ?? 1
  return {
    batchOfferKey: `${batchId}:${leafletId}:${sourcePage}:${overrides.keySuffix}`,
    batchId,
    leafletId,
    sourceFileName: 'test-leaflet.pdf',
    sourcePdfPath: '/tmp/test-leaflet.pdf',
    sourcePage,
    sourceOfferId: overrides.keySuffix,
    supermarketId: overrides.supermarketId || '11111111-1111-1111-1111-111111111111',
    supermarketName: overrides.supermarketName || 'Panda Supermarket',
    supermarketNameAr: overrides.supermarketNameAr ?? null,
    retailerPendingCatalogCreation: overrides.retailerPendingCatalogCreation ?? false,
    locationScope: 'national',
    locationLabel: 'National',
    cityId: null,
    regionId: null,
    offerStartDate: overrides.offerStartDate ?? '2026-11-01',
    offerEndDate: overrides.offerEndDate ?? '2026-11-30',
    titleAr: overrides.titleAr ?? 'رقائق الذرة كيلوقز',
    titleEn: overrides.titleEn ?? 'Kelloggs Corn Flakes',
    brand: overrides.brand !== undefined ? overrides.brand : 'Kelloggs',
    brandAr: overrides.brandAr !== undefined ? overrides.brandAr : 'كيلوقز',
    brandEn: overrides.brandEn !== undefined ? overrides.brandEn : 'Kelloggs',
    promoPrice: overrides.promoPrice ?? 14.95,
    originalPrice: overrides.originalPrice ?? 21.5,
    discountPercent: 30,
    promoNotes: overrides.promoNotes ?? null,
    sizeOrWeight: overrides.sizeOrWeight ?? '500g',
    each_size_value: overrides.each_size_value !== undefined ? overrides.each_size_value : 500,
    each_size_unit: overrides.each_size_unit !== undefined ? overrides.each_size_unit : 'g',
    inner_pack_count: overrides.inner_pack_count !== undefined ? overrides.inner_pack_count : 1,
    sale_unit_type: overrides.sale_unit_type ?? 'piece',
    total_content_value: overrides.total_content_value !== undefined ? overrides.total_content_value : 500,
    total_content_unit: overrides.total_content_unit !== undefined ? overrides.total_content_unit : 'g',
    free_units_text: null,
    customer_limit: null,
    price_basis: 'per_piece',
    category: 'groceries',
    assortment_status: overrides.assortment_status ?? 'none',
    productThumbCropPath: overrides.productThumbCropPath ?? null,
    offerCardCropPath: overrides.offerCardCropPath ?? null,
    status: 'extracted',
    confidence: 'high',
    warnings: [],
    blockingErrors: [],
    ...overrides
  }
}

function buildOfflineCatalogSupabaseMock(productsRows: Array<Record<string, any>>): SupabaseClient {
  const mkQuery = (table: string) => {
    const state: { eqs: Record<string, any>; orExpr: string | null; head: boolean; wantCount: boolean } = {
      eqs: {},
      orExpr: null,
      head: false,
      wantCount: false
    }
    const filterRows = (): Array<Record<string, any>> => {
      if (table !== 'products') return []
      let rows = productsRows.slice()
      if (Object.prototype.hasOwnProperty.call(state.eqs, 'is_active')) {
        rows = rows.filter((r) => Boolean(r.is_active ?? true) === Boolean(state.eqs.is_active))
      }
      if (state.orExpr) {
        const expr = state.orExpr.toLowerCase()
        rows = rows.filter((r) => {
          const b = String(r.brand_name || r.brand || '').toLowerCase()
          return b ? expr.includes(b) : false
        })
      }
      return rows
    }
    const makeResult = (rows: Array<Record<string, any>>) => ({
      data: state.head ? null : rows,
      count: state.wantCount ? rows.length : null,
      error: null
    })
    const builder: any = {
      select: (_cols?: string, opts?: { count?: string; head?: boolean }) => {
        state.head = Boolean(opts?.head)
        state.wantCount = Boolean(opts?.count)
        return builder
      },
      eq: (col: string, val: any) => {
        state.eqs[col] = val
        return builder
      },
      neq: () => builder,
      not: () => builder,
      in: () => builder,
      ilike: () => builder,
      filter: () => builder,
      or: (expr: string) => {
        state.orExpr = expr
        return builder
      },
      order: () => builder,
      range: (from: number, to: number) => Promise.resolve(makeResult(filterRows().slice(from, to + 1))),
      limit: (n: number) => Promise.resolve(makeResult(filterRows().slice(0, n))),
      then: (resolve: (val: any) => any, reject?: (err: any) => any) =>
        Promise.resolve(makeResult(filterRows())).then(resolve, reject)
    }
    return builder
  }
  return { from: (table: string) => mkQuery(table) } as unknown as SupabaseClient
}

async function upgradeIsolatedPostgresTo016(pgClient: SqlQueryable): Promise<void> {
  const post013Migrations = [
    'project-knowledge/wifran_docs/014_wifran_decouple_readiness_and_wire_documents.sql',
    'project-knowledge/wifran_docs/015_wifran_v_consumer_offers_derived_projections.sql',
    'project-knowledge/wifran_docs/016_wifran_drop_deprecated_columns_and_tables.sql'
  ]
  for (const rel of post013Migrations) {
    const sql = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8')
    await pgClient.query(sql)
  }
}

function copySavedMakkahBatchToTemp(): { tempBatchesDir: string; batchDir: string; cleanup: () => void } {
  const srcBatchDir = path.resolve(process.cwd(), 'Extracts/batches/batch-2026-11-23T12-14-03-533fcc')
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-makkah-uat-'))
  const tempBatchesDir = path.join(tempRoot, 'batches')
  const destBatchDir = path.join(tempBatchesDir, 'batch-2026-11-23T12-14-03-533fcc')
  fs.cpSync(srcBatchDir, destBatchDir, { recursive: true })

  // Rewrite workspaceDir / workspacePath inside temp copy only so original saved batch is never touched
  const manifestPath = path.join(destBatchDir, 'batch-manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.workspaceDir = destBatchDir
  if (Array.isArray(manifest.leaflets)) {
    for (const leaflet of manifest.leaflets) {
      if (typeof leaflet.workspacePath === 'string') {
        const baseName = path.basename(leaflet.workspacePath)
        leaflet.workspacePath = path.join(destBatchDir, 'workspaces', baseName)
      }
    }
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')

  return {
    tempBatchesDir,
    batchDir: destBatchDir,
    cleanup: () => {
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true })
      } catch {
        // Ignore Windows temp handle cleanup delays
      }
    }
  }
}

describe('WIFRAN Pre-Publication Safety Verification', () => {
  const tempDirsToClean: string[] = []
  const tempClosers: Array<() => void> = []

  afterEach(() => {
    while (tempClosers.length > 0) {
      tempClosers.pop()?.()
    }
    while (tempDirsToClean.length > 0) {
      const dir = tempDirsToClean.pop()!
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  })

  it('1. Schema compatibility accepts post-014/016 DB where product_alias_proposals is dropped and check_wifran_schema_readiness reports true', async () => {
    const { client: pgClient } = await createIsolatedWifranPostgres()
    try {
      await upgradeIsolatedPostgresTo016(pgClient)

      // Confirm physical table was dropped by Migration 016 while RPC still reports decoupled flag = true
      const aliasRegRes = await pgClient.query<{ reg: string | null }>(
        `SELECT to_regclass('public.product_alias_proposals')::text AS reg`
      )
      expect(aliasRegRes.rows[0].reg).toBeNull()

      const report = await assessSchemaCompatibility({
        context: 'PRODUCTION_UI',
        pgClient
      })
      expect(report.hasMigration009).toBe(true)
      expect(report.hasMigration010).toBe(true)
      expect(report.hasConsumerView).toBe(true)
      expect(report.hasSourceOfferUniqueIndex).toBe(true)
      expect(report.blockingReasons).toEqual([])
      expect(report.compatible).toBe(true)
    } finally {
      await pgClient.end?.()
    }
  }, 120000)

  it('2. Safeguards distinguish multipacks (30 x 30g, 30 × 30 جم) from physical dimensions (160x220) and allow multi-brand bundles while blocking brand conflicts', () => {
    const groupingService = new BrandGroupingService()

    // 2a. Legitimate multipacks (both explicit inner_pack_count=30 and unpopulated null) must parse pack count=30 without dimension ambiguity
    for (const sizeText of ['30 x 30g', '30 × 30 g', '30 x 30 جم']) {
      for (const packInput of [null, 30]) {
        const offer = makeOffer({
          keySuffix: `mp_${sizeText}_${packInput ?? 'null'}`,
          titleEn: `Assorted Biscuit Pack ${sizeText}`,
          titleAr: `بسكويت ${sizeText}`,
          sizeOrWeight: sizeText,
          each_size_value: 30,
          each_size_unit: 'g',
          inner_pack_count: packInput,
          total_content_value: 900,
          total_content_unit: 'g'
        })
        const qty = resolveQuantityAndPromoSemantics(offer)
        expect(qty.manufacturerPackCount).toBe(30)
        expect(qty.isPackagingAmbiguous).toBe(false)
      }
    }

    // Physical blanket dimensions (160x220) remain single piece (pack=1) and not confused for 160-pack
    const blanket = makeOffer({
      keySuffix: 'blanket_160x220',
      titleEn: 'Trend Super Soft Blanket 160x220cm',
      titleAr: 'بطانية ناعمة 160x220 سم',
      brand: null,
      brandEn: null,
      brandAr: null,
      sizeOrWeight: '160x220 cm',
      each_size_value: null,
      each_size_unit: null,
      inner_pack_count: 1,
      assortment_status: 'unsplit_assortment',
      category: 'home_textiles'
    })
    const blanketQty = resolveQuantityAndPromoSemantics(blanket)
    expect(blanketQty.manufacturerPackCount).toBe(1)
    expect(blanketQty.isPackagingAmbiguous).toBe(false)

    // 2b. Legitimate multi-brand promotional bundle with explicit brand=null must NOT trigger CONFLICTING_BRAND_EVIDENCE
    const bundle = makeOffer({
      keySuffix: 'bundle_pepsi_nestle',
      titleEn: 'Pepsi & Nestle Party Combo 2x1L + 150g',
      titleAr: 'عرض بيبسي و نستله تجمعات',
      brand: null,
      brandEn: null,
      brandAr: null,
      sizeOrWeight: '2x1L + 150g',
      each_size_value: 150,
      each_size_unit: 'g',
      inner_pack_count: 3,
      assortment_status: 'unsplit_assortment'
    })
    const bundleBrand = groupingService.normalizeBrand({
      brandRaw: bundle.brand,
      brandAr: bundle.brandAr,
      brandEn: bundle.brandEn,
      titleAr: bundle.titleAr,
      titleEn: bundle.titleEn
    })
    expect(Boolean(bundleBrand.hasBrandConflict)).toBe(false)
    expect(bundleBrand.status).toBe('multi_brand')

    const bundleGrouped = groupingService.groupOffersByBrand([bundle])
    const bundleItem = bundleGrouped[0].uniqueIdentities[0]
    const bundleSuff = evaluateIdentitySufficiency(bundleItem.normalizedAttrs, bundle, bundleItem.normalizedAttrs.evidenceAnnotation)
    expect(bundleSuff.codes).not.toContain('CONFLICTING_BRAND_EVIDENCE')

    // 2c. Real bilingual brand disagreements must still flag CONFLICTING_BRAND_EVIDENCE
    const conflictUnlabeled = makeOffer({
      keySuffix: 'conflict_almarai_nadec',
      titleEn: 'Almarai Fresh Milk Full Fat 1L',
      titleAr: 'حليب نادك طازج كامل الدسم 1 لتر',
      brand: null,
      brandEn: null,
      brandAr: null,
      sizeOrWeight: '1L',
      each_size_value: 1,
      each_size_unit: 'L'
    })
    const conflictBrandA = groupingService.normalizeBrand({
      brandRaw: conflictUnlabeled.brand,
      brandAr: conflictUnlabeled.brandAr,
      brandEn: conflictUnlabeled.brandEn,
      titleAr: conflictUnlabeled.titleAr,
      titleEn: conflictUnlabeled.titleEn
    })
    expect(conflictBrandA.hasBrandConflict).toBe(true)

    const conflictGroupedA = groupingService.groupOffersByBrand([conflictUnlabeled])[0].uniqueIdentities[0]
    const conflictSuffA = evaluateIdentitySufficiency(
      conflictGroupedA.normalizedAttrs,
      conflictUnlabeled,
      conflictGroupedA.normalizedAttrs.evidenceAnnotation
    )
    expect(conflictSuffA.isSufficient).toBe(false)
    expect(conflictSuffA.codes).toContain('CONFLICTING_BRAND_EVIDENCE')

    const conflictExplicit = makeOffer({
      keySuffix: 'conflict_coke_pepsi',
      titleEn: 'Coca-Cola Bottle 1L',
      titleAr: 'بيبسي عبوة 1 لتر',
      brand: null,
      brandEn: 'Coca-Cola',
      brandAr: 'بيبسي',
      sizeOrWeight: '1L',
      each_size_value: 1,
      each_size_unit: 'L'
    })
    const conflictBrandB = groupingService.normalizeBrand({
      brandRaw: conflictExplicit.brand,
      brandAr: conflictExplicit.brandAr,
      brandEn: conflictExplicit.brandEn,
      titleAr: conflictExplicit.titleAr,
      titleEn: conflictExplicit.titleEn
    })
    expect(conflictBrandB.hasBrandConflict).toBe(true)
  })

  it('3. Matching freshness preserves non-identity approvals, invalidates identity edits & bad prior links, upgrades new catalog matches at $0 cost, and prunes decomposed assortments', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-freshness-'))
    tempDirsToClean.push(tmpDir)
    const batchesDir = path.join(tmpDir, 'batches')
    const cacheDir = path.join(tmpDir, 'cache')
    fs.mkdirSync(batchesDir, { recursive: true })
    fs.mkdirSync(cacheDir, { recursive: true })

    const cacheSvc = new VerifiedMatchCacheService(cacheDir, 'development')
    const orchestrator = new CatalogMatchingOrchestrator(
      cacheSvc,
      new GeminiMatchingService(),
      new BrandGroupingService(),
      undefined,
      batchesDir
    )

    const batchId = 'batch_fresh_01'
    const offer1 = makeOffer({
      batchId,
      keySuffix: 'o1',
      titleEn: 'Kelloggs Corn Flakes 500g',
      titleAr: 'كيلوقز رقائق الذرة 500 جم',
      brand: 'Kelloggs',
      brandEn: 'Kelloggs',
      brandAr: 'كيلوقز',
      sizeOrWeight: '500g',
      each_size_value: 500,
      each_size_unit: 'g',
      inner_pack_count: 1
    })
    const offerParent = makeOffer({
      batchId,
      keySuffix: 'parent_assort',
      titleEn: 'Galaxy Chocolate Bar 36g Assorted',
      titleAr: 'شوكولاتة جالكسي 36 جم متنوع',
      brand: 'Galaxy',
      brandEn: 'Galaxy',
      brandAr: 'جالكسي',
      sizeOrWeight: '36g',
      each_size_value: 36,
      each_size_unit: 'g',
      inner_pack_count: 1,
      assortment_status: 'unsplit_assortment'
    })

    // Step 3a: Initial offline matching run with empty catalog -> both form temporary proposals at $0
    const initialManifest = await orchestrator.executeMatchingRun({
      batchId,
      offers: [offer1, offerParent],
      supabase: buildOfflineCatalogSupabaseMock([]),
      databaseContext: 'DEVELOPMENT_TEST',
      mode: 'full'
    })
    expect(initialManifest.totals.geminiRequestsCount).toBe(0)
    expect(initialManifest.proposals[offer1.batchOfferKey].decision).toBe('temporary')

    // Approve o1 manually and confirm non-identity edit preserves 'approved'
    const approvedTempId = initialManifest.proposals[offer1.batchOfferKey].temporaryId!
    orchestrator.applyOperatorDecision({
      batchId,
      batchOfferKey: offer1.batchOfferKey,
      temporaryId: approvedTempId,
      decision: 'approved'
    })
    const nonIdRes = await orchestrator.rematchUpdatedOffer({
      batchId,
      updatedOffer: { ...offer1, promoPrice: 11.95, promoNotes: 'Weekend Special' },
      allBatchOffers: [offer1, offerParent],
      databaseContext: 'DEVELOPMENT_TEST',
      identityFieldChanged: false,
      priceOrFactChanged: true
    })
    expect(nonIdRes.outcome).toBe('metadata_only_preserved')
    expect(nonIdRes.manifest?.proposals[offer1.batchOfferKey].operatorDecision).toBe('approved')

    // Identity edit invalidates prior approval and rematches cleanly with 0 paid calls
    const idEditRes = await orchestrator.rematchUpdatedOffer({
      batchId,
      updatedOffer: {
        ...offer1,
        sizeOrWeight: '750g',
        each_size_value: 750,
        total_content_value: 750,
        titleEn: 'Kelloggs Corn Flakes 750g'
      },
      allBatchOffers: [offer1, offerParent],
      databaseContext: 'DEVELOPMENT_TEST',
      identityFieldChanged: true
    })
    expect(idEditRes.manifest?.proposals[offer1.batchOfferKey].operatorDecision).toBe('proposed')
    expect(idEditRes.manifest?.totals.geminiRequestsCount).toBe(0)

    // Step 3b: Previously absent catalog product becomes available -> unapproved 'temporary' upgrades to 'existing' at $0 cost
    // Also decompose offerParent into ::s01 & ::s02 -> stale parent key must be pruned from proposals & temporaryProducts
    const offer1RevertedSize = { ...offer1 } // 500g
    // First revert offer1 in manifest to unapproved temporary on 500g
    await orchestrator.rematchUpdatedOffer({
      batchId,
      updatedOffer: offer1RevertedSize,
      allBatchOffers: [offer1RevertedSize, offerParent],
      databaseContext: 'DEVELOPMENT_TEST',
      identityFieldChanged: true
    })

    const sub01 = makeOffer({
      batchId,
      keySuffix: 'parent_assort::s01',
      titleEn: 'Galaxy Smooth Milk Chocolate 36g',
      titleAr: 'شوكولاتة جالكسي بالحليب 36 جم',
      brand: 'Galaxy',
      brandEn: 'Galaxy',
      brandAr: 'جالكسي',
      sizeOrWeight: '36g',
      each_size_value: 36,
      each_size_unit: 'g',
      inner_pack_count: 1
    })
    const sub02 = makeOffer({
      batchId,
      keySuffix: 'parent_assort::s02',
      titleEn: 'Galaxy Caramel Chocolate 36g',
      titleAr: 'شوكولاتة جالكسي كراميل 36 جم',
      brand: 'Galaxy',
      brandEn: 'Galaxy',
      brandAr: 'جالكسي',
      sizeOrWeight: '36g',
      each_size_value: 36,
      each_size_unit: 'g',
      inner_pack_count: 1
    })

    const mockSupabaseWithNewCatalog = buildOfflineCatalogSupabaseMock([
      {
        id: '9001',
        name_en: 'Kelloggs Corn Flakes',
        name_ar: 'كيلوقز رقائق الذرة',
        brand_name: 'Kelloggs',
        variant_or_flavor: null,
        each_size_value: 500,
        each_size_unit: 'g',
        inner_pack_count: 1,
        default_image_url: null,
        is_active: true
      }
    ])

    const upgradedManifest = await orchestrator.executeMatchingRun({
      batchId,
      offers: [offer1RevertedSize, sub01, sub02],
      supabase: mockSupabaseWithNewCatalog,
      databaseContext: 'DEVELOPMENT_TEST',
      mode: 'full'
    })
    expect(upgradedManifest.proposals[offer1RevertedSize.batchOfferKey].decision).toBe('existing')
    expect(upgradedManifest.proposals[offer1RevertedSize.batchOfferKey].matchedProductId).toBe('9001')
    expect(upgradedManifest.proposals[offerParent.batchOfferKey]).toBeUndefined()
    expect(upgradedManifest.proposals[sub01.batchOfferKey]).toBeDefined()
    expect(upgradedManifest.proposals[sub02.batchOfferKey]).toBeDefined()
    for (const grp of Object.values(upgradedManifest.temporaryProducts)) {
      expect(grp.sourceOfferKeys).not.toContain(offerParent.batchOfferKey)
    }

    // Step 3c: Pre-existing approved 'existing' proposal pointing to size-incompatible candidate gets invalidated & approval cleared
    const mForInvalid = orchestrator.loadManifest(batchId) as MatchingRunManifest
    mForInvalid.proposals[offer1RevertedSize.batchOfferKey] = {
      ...mForInvalid.proposals[offer1RevertedSize.batchOfferKey],
      decision: 'existing',
      matchedProductId: '9999',
      operatorDecision: 'approved',
      matchedProduct: {
        id: '9999',
        brand: 'Kelloggs',
        nameEn: 'Kelloggs Corn Flakes Family Box',
        nameAr: 'كيلوقز رقائق الذرة حجم عائلي',
        sizeValue: 1,
        sizeUnit: 'kg',
        packCount: 1,
        variant: null
      }
    }
    orchestrator.saveManifestAtomic(mForInvalid)

    // Revalidation immediately invalidates stale incompatible proposal & clears approval
    const revalidatedInvalid = orchestrator.revalidateSavedManifestProposals(mForInvalid, [
      offer1RevertedSize,
      sub01,
      sub02
    ])!
    const revalProp = revalidatedInvalid.proposals[offer1RevertedSize.batchOfferKey]
    expect(revalProp.decision).toBe('unresolved')
    expect(revalProp.matchedProductId).toBeNull()
    expect(revalProp.operatorDecision).toBe('proposed')
    expect(revalProp.validationIssues.some((v) => v.code === 'PRIOR_MATCH_INVALIDATED_ON_REVALIDATION')).toBe(true)

    // Full matching run also invalidates any stale 'existing' proposal on incompatible size/pack without waiting for revalidation
    const invalidatedManifest = await orchestrator.executeMatchingRun({
      batchId,
      offers: [offer1RevertedSize, sub01, sub02],
      supabase: buildOfflineCatalogSupabaseMock([]),
      databaseContext: 'DEVELOPMENT_TEST',
      mode: 'full'
    })
    const invalidatedProp = invalidatedManifest.proposals[offer1RevertedSize.batchOfferKey]
    expect(invalidatedProp.decision).not.toBe('existing')
    expect(invalidatedProp.matchedProductId).toBeNull()
    expect(invalidatedProp.operatorDecision).toBe('proposed')
  })

  it('4. Saved Makkah batch isolated PGlite lifecycle: selective pub, pending supermarket, 7 provisional candidates, 9 non-catalog, images, v_consumer_offers, duplicate prevention & undo', async () => {
    const batchId = 'batch-2026-11-23T12-14-03-533fcc'
    const copied = copySavedMakkahBatchToTemp()
    tempClosers.push(copied.cleanup)

    const { client: pgClient } = await createIsolatedWifranPostgres()
    try {
      await upgradeIsolatedPostgresTo016(pgClient)

      const batchService = new BatchOrchestrationService(copied.tempBatchesDir)
      const orchestrator = new CatalogMatchingOrchestrator(
        new VerifiedMatchCacheService(path.join(os.tmpdir(), `wifran-cache-${Date.now()}`), 'development'),
        new GeminiMatchingService(),
        new BrandGroupingService(),
        undefined,
        copied.tempBatchesDir
      )
      const pubService = new CatalogPublicationService()
      const storageAdapter = createInMemoryStorageAdapter('https://isolated-test.storage.local', {
        'offer-images': false,
        'product-images': true,
        'offer-display-images': true
      })

      const unifiedOffers = await batchService.getUnifiedBatchOffers(batchId)
      expect(unifiedOffers.length).toBe(16)
      const savedMatchingManifest = orchestrator.loadManifest(batchId)
      expect(savedMatchingManifest).not.toBeNull()

      const proposalList = Object.values(savedMatchingManifest!.proposals)
      const tempProposals = proposalList.filter((p) => p.decision === 'temporary')
      const unresolvedProposals = proposalList.filter((p) => p.decision === 'unresolved')
      expect(tempProposals.length).toBe(7)
      expect(unresolvedProposals.length).toBe(9)

      // Approve 7 of 9 non-catalog offers while leaving the 7 provisional temporary groups as auto-proposed
      // (preserving 'candidate' / 'auto_extraction_provisional' semantics rather than operator-verified SKU promotion),
      // and leave 2 non-catalog offers deferred/rejected for the selective publication test.
      const deferredNonCatalogKeys = unresolvedProposals.slice(0, 2).map((p) => p.batchOfferKey)
      const approvedNonCatalogKeys = unresolvedProposals.slice(2).map((p) => p.batchOfferKey)

      for (const key of approvedNonCatalogKeys) {
        orchestrator.applyOperatorDecision({
          batchId,
          batchOfferKey: key,
          decision: 'approved',
          targetType: 'non_catalog',
          nonCatalogCategory: 'valid_general_merchandise_unresolved_sku'
        })
      }
      for (const key of deferredNonCatalogKeys) {
        orchestrator.applyOperatorDecision({
          batchId,
          batchOfferKey: key,
          decision: 'rejected',
          targetType: 'non_catalog',
          operatorNotes: 'Hold back for second selective wave'
        })
      }

      // First selective wave: load approved manifest and verify historical 2024 dates remain blocked when checked against 2026-11-25
      const manifestWave1 = orchestrator.loadManifest(batchId)!
      const expiredCheck = await pubService.assessPublicationPreflight({
        manifest: manifestWave1,
        offers: unifiedOffers,
        context: 'DEVELOPMENT_TEST',
        referenceDateIso: '2026-11-25',
        enforceMetadataVerification: true,
        pgClient,
        allowIsolatedTestDb: true
      })
      expect(expiredCheck.ready).toBe(false)
      expect(expiredCheck.blockingReasons.some((r) => r.includes('EXPIRED_OFFER_DATES'))).toBe(true)

      const wave1Result = await pubService.publishApprovedCatalogBatch({
        manifest: manifestWave1,
        offers: unifiedOffers,
        context: 'DEVELOPMENT_TEST',
        referenceDateIso: null,
        pgClient,
        allowIsolatedTestDb: true,
        enableImageUpload: true,
        storageAdapter,
        operatorId: 'uat_verifier_wave1'
      })
      expect(wave1Result.success).toBe(true)
      expect(wave1Result.insertedOffersCount).toBe(14)
      expect(wave1Result.createdProductsCount).toBe(7)
      expect((wave1Result.deferredBatchOfferKeys || []).slice().sort()).toEqual(deferredNonCatalogKeys.slice().sort())

      await batchService.recordSelectivePublicationOutcome({
        batchId,
        databaseContext: 'DEVELOPMENT_TEST',
        publishOperationId: wave1Result.publishOperationId!,
        publishedBatchOfferKeys: wave1Result.publishedBatchOfferKeys || [],
        deferredBatchOfferKeys: wave1Result.deferredBatchOfferKeys || [],
        alreadyPublishedBatchOfferKeys: wave1Result.alreadyPublishedBatchOfferKeys || [],
        insertedOffersCount: wave1Result.insertedOffersCount ?? 0,
        updatedOffersCount: wave1Result.updatedOffersCount ?? 0,
        sourceOfferIdByKey: wave1Result.sourceOfferIdByKey,
        publishedOfferIdByKey: wave1Result.publishedOfferIdByKey,
        productIdByKey: wave1Result.productIdByKey
      })

      const batchAfterWave1 = await batchService.loadBatchManifest(batchId)
      expect(batchAfterWave1?.leaflets[0].publishedOffersCount).toBe(14)
      expect(batchAfterWave1?.leaflets[0].deferredOffersCount).toBe(2)
      expect(batchAfterWave1?.leaflets[0].publicationStatus).toBe('partially_published')

      // Second selective wave: reload unified offers (preserving published state from wave 1), approve remaining 2 non-catalog offers -> publish remaining 2
      for (const key of deferredNonCatalogKeys) {
        orchestrator.applyOperatorDecision({
          batchId,
          batchOfferKey: key,
          decision: 'approved',
          targetType: 'non_catalog',
          nonCatalogCategory: 'valid_general_merchandise_unresolved_sku'
        })
      }
      const unifiedOffersWave2 = await batchService.getUnifiedBatchOffers(batchId)
      const manifestWave2 = orchestrator.loadManifest(batchId)!
      const wave2Result = await pubService.publishApprovedCatalogBatch({
        manifest: manifestWave2,
        offers: unifiedOffersWave2,
        context: 'DEVELOPMENT_TEST',
        referenceDateIso: null,
        pgClient,
        allowIsolatedTestDb: true,
        enableImageUpload: true,
        storageAdapter,
        operatorId: 'uat_verifier_wave2'
      })
      expect(wave2Result.success).toBe(true)
      expect(wave2Result.insertedOffersCount).toBe(2)
      expect(wave2Result.unchangedNoopCount).toBe(14)
      expect(wave2Result.createdProductsCount).toBe(0)

      await batchService.recordSelectivePublicationOutcome({
        batchId,
        databaseContext: 'DEVELOPMENT_TEST',
        publishOperationId: wave2Result.publishOperationId!,
        publishedBatchOfferKeys: wave2Result.publishedBatchOfferKeys || [],
        deferredBatchOfferKeys: wave2Result.deferredBatchOfferKeys || [],
        alreadyPublishedBatchOfferKeys: wave2Result.alreadyPublishedBatchOfferKeys || [],
        insertedOffersCount: wave2Result.insertedOffersCount ?? 0,
        updatedOffersCount: wave2Result.updatedOffersCount ?? 0,
        sourceOfferIdByKey: wave2Result.sourceOfferIdByKey,
        publishedOfferIdByKey: wave2Result.publishedOfferIdByKey,
        productIdByKey: wave2Result.productIdByKey
      })

      const batchAfterWave2 = await batchService.loadBatchManifest(batchId)
      expect(batchAfterWave2?.leaflets[0].publishedOffersCount).toBe(16)
      expect(batchAfterWave2?.leaflets[0].deferredOffersCount).toBe(0)

      // Assert pending supermarket created with bilingual names
      const smRes = await pgClient.query<{ id: string; name_en: string; name_ar: string | null }>(
        `SELECT id, name_en, name_ar FROM public.supermarkets WHERE lower(name_en) = lower($1)`,
        ['Makkah Hypermarket']
      )
      expect(smRes.rows.length).toBe(1)
      expect(smRes.rows[0].name_ar).toBe('مكه هايبر ماركت')

      // Assert 1 offer_sources document record created
      const srcRes = await pgClient.query<{ source_document_id: string; file_name: string }>(
        `SELECT source_document_id, file_name FROM public.offer_sources WHERE source_document_id = $1`,
        ['doc_7c9c8747073f9cf5']
      )
      expect(srcRes.rows.length).toBe(1)
      expect(srcRes.rows[0].file_name).toBe('makkah-hypermarket-796804069-jeddah.pdf')

      // Assert 7 provisional candidate products created with correct metadata
      const prodRes = await pgClient.query<{
        id: string
        verification_status: string
        verification_basis: string | null
      }>(
        `SELECT id, verification_status, verification_basis FROM public.products WHERE id = ANY($1::bigint[])`,
        [Object.values(wave1Result.createdProductMap).map((id) => Number(id))]
      )
      expect(prodRes.rows.length).toBe(7)
      for (const row of prodRes.rows) {
        expect(row.verification_status).toBe('candidate')
        expect(row.verification_basis).toBe('auto_extraction_provisional')
      }

      // Assert 16 offers created (7 provisional linked, 9 non-catalog)
      const offersRes = await pgClient.query<{
        id: string
        product_id: string | null
        catalog_match_status: string
        catalog_verification_basis: string | null
      }>(
        `SELECT id, product_id::text, catalog_match_status, catalog_verification_basis
         FROM public.offers
         WHERE supermarket_id = $1`,
        [smRes.rows[0].id]
      )
      expect(offersRes.rows.length).toBe(16)
      expect(offersRes.rows.filter((r) => r.product_id !== null && r.catalog_match_status === 'candidate_pending_review').length).toBe(7)
      expect(
        offersRes.rows.filter(
          (r) => r.product_id === null && (r.catalog_match_status === 'unresolved' || r.catalog_match_status === 'candidate_pending_review')
        ).length
      ).toBe(9)

      // Assert private evidence crops uploaded to private 'offer-images' bucket, valid isolated thumbs routed to public buckets,
      // and NO private 'offer-images/' URL ever leaks into public consumer tables or v_consumer_offers
      const storedKeys = Array.from(storageAdapter.storedObjects.keys())
      const privateKeys = storedKeys.filter((k) => k.startsWith('offer-images/'))
      const publicProductKeys = storedKeys.filter((k) => k.startsWith('product-images/'))
      const publicDisplayKeys = storedKeys.filter((k) => k.startsWith('offer-display-images/'))
      expect(privateKeys.length).toBeGreaterThanOrEqual(16)
      expect(privateKeys.length + publicProductKeys.length + publicDisplayKeys.length).toBe(storedKeys.length)

      const prodImgRes = await pgClient.query<{ public_url: string; approval_status: string }>(
        `SELECT public_url, approval_status FROM public.product_images`
      )
      const dispImgRes = await pgClient.query<{ public_url: string; source_kind: string; approval_status: string }>(
        `SELECT public_url, source_kind, approval_status FROM public.offer_display_images`
      )
      for (const img of prodImgRes.rows) {
        expect(img.public_url).toContain('/product-images/')
        expect(img.public_url).not.toContain('/offer-images/')
      }
      for (const img of dispImgRes.rows) {
        expect(img.public_url).toContain('/offer-display-images/')
        expect(img.public_url).not.toContain('/offer-images/')
      }

      // Assert consumer read-model compatibility via post-016 public.v_consumer_offers
      const viewRes = await pgClient.query<{
        id: string
        product_id: string | null
        exact_identity_status: string
        display_image_url: string | null
        scoped_assessments: Record<string, any>
        reason_codes: string[]
      }>(
        `SELECT id, product_id::text, exact_identity_status, display_image_url, scoped_assessments, reason_codes
         FROM public.v_consumer_offers
         WHERE supermarket_id = $1`,
        [smRes.rows[0].id]
      )
      expect(viewRes.rows.length).toBe(16)
      expect(viewRes.rows.filter((r) => r.product_id !== null).length).toBe(7)
      for (const v of viewRes.rows) {
        expect(v.exact_identity_status).toBe('unresolved')
        expect(v.scoped_assessments?.exact_product_comparison).toBe('blocked')
        expect(v.reason_codes).toContain('COMPARISON_DISABLED_NO_VERIFIED_SKU')
        if (v.display_image_url) {
          expect(v.display_image_url).not.toContain('/offer-images/')
        }
      }

      // Layer 1: Exact idempotent retry (same idempotencyKey) replays wave 2 outcome with zero duplicate mutations
      const unifiedOffersReplay = await batchService.getUnifiedBatchOffers(batchId)
      const replaySameKey = await pubService.publishApprovedCatalogBatch({
        manifest: manifestWave2,
        offers: unifiedOffersReplay,
        context: 'DEVELOPMENT_TEST',
        referenceDateIso: null,
        pgClient,
        allowIsolatedTestDb: true,
        enableImageUpload: false,
        operatorId: 'uat_verifier_replay_same_key'
      })
      expect(replaySameKey.idempotentReplay).toBe(true)
      expect(replaySameKey.publishOperationId).toBe(wave2Result.publishOperationId)

      // Layer 2: Fresh publication attempt with distinct idempotencyKey skips all 16 as no-op via DUP-02
      const replayDistinctKey = await pubService.publishApprovedCatalogBatch({
        manifest: manifestWave2,
        offers: unifiedOffersReplay,
        context: 'DEVELOPMENT_TEST',
        referenceDateIso: null,
        pgClient,
        allowIsolatedTestDb: true,
        enableImageUpload: false,
        idempotencyKey: `makkah_replay_distinct_${Date.now()}`,
        operatorId: 'uat_verifier_replay_distinct'
      })
      expect(replayDistinctKey.insertedOffersCount).toBe(0)
      expect(replayDistinctKey.updatedOffersCount).toBe(0)
      expect(replayDistinctKey.createdProductsCount).toBe(0)
      expect(replayDistinctKey.unchangedNoopCount).toBe(16)

      const countOffersAfterReplay = await pgClient.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public.offers`)
      const countProductsAfterReplay = await pgClient.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public.products`)
      expect(Number(countOffersAfterReplay.rows[0].cnt)).toBe(16)
      expect(Number(countProductsAfterReplay.rows[0].cnt)).toBe(7)

      // Verify journal & execute Undo Last Publish in reverse chronological order (wave 2 then wave 1)
      const opsRes = await pgClient.query<{ publish_operation_id: string; status: string }>(
        `SELECT publish_operation_id, status FROM public.publication_operations ORDER BY started_at ASC`
      )
      expect(opsRes.rows.filter((r) => r.status === 'completed').length).toBe(2)

      const undoWave2 = await undoLastPublish({
        client: pgClient,
        operatorId: 'uat_verifier',
        reason: 'Pre-pub lifecycle verification undo wave 2',
        publishOperationId: wave2Result.publishOperationId,
        storageAdapter
      })
      expect(undoWave2.success).toBe(true)
      await batchService.reconcileUndoPublicationOutcome({
        batchId,
        publishOperationId: wave2Result.publishOperationId!
      })

      const previewWave1 = await previewUndoLastPublish({
        client: pgClient,
        publishOperationId: wave1Result.publishOperationId
      })
      expect(previewWave1.canUndo).toBe(true)

      const undoWave1 = await undoLastPublish({
        client: pgClient,
        operatorId: 'uat_verifier',
        reason: 'Pre-pub lifecycle verification undo wave 1',
        publishOperationId: wave1Result.publishOperationId,
        storageAdapter
      })
      expect(undoWave1.success).toBe(true)
      await batchService.reconcileUndoPublicationOutcome({
        batchId,
        publishOperationId: wave1Result.publishOperationId!
      })

      // Assert clean DB & storage revert
      const finalOffersCount = await pgClient.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public.offers`)
      const finalProductsCount = await pgClient.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public.products`)
      const finalSourcesCount = await pgClient.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public.offer_sources`)
      const finalSmCount = await pgClient.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM public.supermarkets WHERE lower(name_en) = lower($1)`,
        ['Makkah Hypermarket']
      )
      expect(Number(finalOffersCount.rows[0].cnt)).toBe(0)
      expect(Number(finalProductsCount.rows[0].cnt)).toBe(0)
      expect(Number(finalSourcesCount.rows[0].cnt)).toBe(0)
      expect(Number(finalSmCount.rows[0].cnt)).toBe(0)
      expect(storageAdapter.storedObjects.size).toBe(0)

      const finalBatchManifest = await batchService.loadBatchManifest(batchId)
      expect(finalBatchManifest?.leaflets[0].publishedOffersCount).toBe(0)
      expect(finalBatchManifest?.leaflets[0].publicationStatus).toBe('not_published')
    } finally {
      await pgClient.end?.()
    }
  }, 120000)
})
