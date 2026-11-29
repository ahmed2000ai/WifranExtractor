import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BatchOrchestrationService } from '../batchOrchestrationService'
import { CatalogMatchingOrchestrator } from '../catalogMatchingOrchestrator'
import { BrandGroupingService } from '../../db/brandGroupingService'
import { CatalogPublicationService } from '../../db/catalogPublicationService'
import { assessOfferPublicationOutcome } from '../../../shared/utils/nonCatalogPublicationPolicy'
import { summarizeBatchReviewTriage } from '../../../shared/utils/reviewTriageClassifier'
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction'
import type { MatchingRunManifest } from '../../../shared/types/catalogMatching'

function buildMockSupabaseZeroProducts(opts?: { countError?: string | null }) {
  return {
    from: vi.fn((_table: string) => {
      const chain: any = {
        select: vi.fn((_cols?: string, selectOpts?: { count?: string; head?: boolean }) => {
          chain._isHead = Boolean(selectOpts?.head)
          return chain
        }),
        or: vi.fn(() => chain),
        in: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        limit: vi.fn(async () => ({ data: [], error: null })),
        then: (resolve: (val: any) => void, reject?: (err: any) => void) => {
          const result = opts?.countError
            ? { count: null, data: null, error: { message: opts.countError } }
            : { count: 0, data: [], error: null }
          return Promise.resolve(result).then(resolve, reject)
        }
      }
      return chain
    })
  } as any
}

describe('WIFRAN — UAT BUG 003: Step 4 Matching State & Publication Eligibility', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    vi.restoreAllMocks()
    for (const d of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(d, { recursive: true, force: true })
    }
  })

  it('1. retrieveBrandCandidates returns retrievalCompleteness="complete" on clean 0-product known-brand lookup and "insufficient" on query error', async () => {
    const svc = new BrandGroupingService()
    const offers: UnifiedBatchOffer[] = [
      {
        batchOfferKey: 'b_ret:l1:1:o1',
        batchId: 'b_ret',
        leafletId: 'l1',
        sourceFileName: 'test.pdf',
        sourcePdfPath: 'test.pdf',
        sourcePage: 1,
        sourceOfferId: 'o1',
        supermarketId: 'sm-1',
        supermarketName: 'Makkah Hypermarket',
        locationScope: 'national',
        locationLabel: 'National',
        cityId: null,
        regionId: null,
        offerStartDate: '2026-11-18',
        offerEndDate: '2026-11-24',
        titleAr: '',
        titleEn: 'Cinar Cooking Oil 1.5L',
        brand: 'Cinar',
        brandAr: 'Cinar',
        brandEn: 'Cinar',
        promoPrice: 12.95,
        originalPrice: 17.95,
        discountPercent: 28,
        promoNotes: null,
        sizeOrWeight: '1.5l',
        each_size_value: 1.5,
        each_size_unit: 'l',
        inner_pack_count: 1,
        sale_unit_type: 'piece',
        total_content_value: 1.5,
        total_content_unit: 'l',
        free_units_text: null,
        customer_limit: null,
        productThumbCropPath: null,
        offerCardCropPath: null,
        status: 'extracted',
        confidence: 'high'
      }
    ]
    const groups = svc.groupOffersByBrand(offers)
    expect(groups).toHaveLength(1)

    const cleanRes = await svc.retrieveBrandCandidates(buildMockSupabaseZeroProducts(), groups[0], 50)
    expect(cleanRes.totalBrandProducts).toBe(0)
    expect(cleanRes.candidates).toEqual([])
    expect(cleanRes.retrievalCompleteness).toBe('complete')

    const errRes = await svc.retrieveBrandCandidates(
      buildMockSupabaseZeroProducts({ countError: 'network timeout' }),
      groups[0],
      50
    )
    expect(errRes.candidates).toEqual([])
    expect(errRes.retrievalCompleteness).toBe('insufficient')
    expect(errRes.fallbackActions[0]).toContain('Lookup error:')
  })

  it('2. Read-only check on saved batch-2026-11-23T12-14-03-533fcc: revalidation refreshes stale fields & routes all 16 offers (7 provisional + 9 non-catalog) cleanly', async () => {
    const batchId = 'batch-2026-11-23T12-14-03-533fcc'
    const batchDir = path.join(process.cwd(), 'Extracts', 'batches', batchId)
    if (!fs.existsSync(batchDir)) return

    const manifestPath = path.join(batchDir, 'catalog-matching', 'matching-proposals.json')
    const beforeRaw = fs.readFileSync(manifestPath, 'utf8')

    const batchSvc = new BatchOrchestrationService()
    const offers = await batchSvc.getUnifiedBatchOffers(batchId)
    expect(offers).toHaveLength(16)

    const orch = new CatalogMatchingOrchestrator()
    const rawManifest = orch.loadManifest(batchId)
    expect(rawManifest).not.toBeNull()

    const reval = orch.revalidateSavedManifestProposals(rawManifest, offers)!
    expect(Object.keys(reval.proposals)).toHaveLength(16)

    // Confirmed supermarketName synced across all 16 proposals & all 7 temporary groups
    for (const prop of Object.values(reval.proposals)) {
      expect(prop.supermarketName).toBe('Makkah Hypermarket')
    }
    for (const tempGroup of Object.values(reval.temporaryProducts)) {
      expect(tempGroup.retailers).toEqual(['Makkah Hypermarket'])
    }

    // Blanket offer no longer retains PACKAGING_SEMANTICS_AMBIGUOUS and non-conflicting UNKNOWN_BRAND is info
    const blanketProp = reval.proposals[`${batchId}:leaflet-001:1:leaflet-001_p001_012`]
    expect(blanketProp.validationIssues.map((i) => i.code)).toEqual(['UNKNOWN_BRAND'])
    expect(blanketProp.validationIssues[0].severity).toBe('info')
    expect(blanketProp.updatedAt).not.toBe('2026-11-24T15:34:53.353Z')

    // Warning count matches warning-severity issues accurately (_007:1, _011:2, _014:2, _015:1 = 6)
    expect(reval.totals.validationWarningsCount).toBe(6)

    // Effective triage & publication routing: 16 Ready, 0 Needs Review, 0 Blocked
    const triage = summarizeBatchReviewTriage({
      offers,
      manifest: reval,
      targetDatabaseContext: 'PRODUCTION_UI'
    })
    expect(triage.readyCount).toBe(16)
    expect(triage.needsReviewCount).toBe(0)
    expect(triage.blockedCount).toBe(0)

    // Decomposed Aywa Wash children (_013::s01, _013::s02) route as catalog_linked provisional candidates
    const aywa1Assessment = assessOfferPublicationOutcome({
      offer: offers.find((o) => o.sourceOfferId === 'leaflet-001_p001_013::s01')!,
      proposal: reval.proposals[`${batchId}:leaflet-001:1:leaflet-001_p001_013::s01`],
      temporaryProducts: reval.temporaryProducts
    })
    const aywa2Assessment = assessOfferPublicationOutcome({
      offer: offers.find((o) => o.sourceOfferId === 'leaflet-001_p001_013::s02')!,
      proposal: reval.proposals[`${batchId}:leaflet-001:1:leaflet-001_p001_013::s02`],
      temporaryProducts: reval.temporaryProducts
    })
    expect(aywa1Assessment.outcome).toBe('catalog_linked')
    expect(aywa2Assessment.outcome).toBe('catalog_linked')

    const pubSvc = new CatalogPublicationService()
    const preflight = await pubSvc.assessPublicationPreflight({
      manifest: reval,
      offers,
      context: 'DEVELOPMENT_TEST',
      referenceDateIso: null,
      enforceMetadataVerification: true
    })
    expect(preflight.ready).toBe(true)
    expect(preflight.existingProductMatchesCount).toBe(0)
    expect(preflight.newProductsToCreateCount).toBe(7)
    expect(preflight.approvedNonCatalogCount).toBe(9)
    expect(preflight.quarantinedOffersCount).toBe(0)
    expect(preflight.readyOffersToPublishCount).toBe(16)

    // Verify zero disk mutation during read-only inspection
    expect(fs.readFileSync(manifestPath, 'utf8')).toBe(beforeRaw)
  })

  it('3. executeMatchingRun (mode="full") persists refreshed supermarketName, timestamps, cleaned warnings, retailers, and complete zero-product brandSummary at $0 AI cost while preserving operator approvals', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-uat003-'))
    tempDirs.push(tmpBase)
    const batchId = 'batch-uat003-rerun'
    const orch = new CatalogMatchingOrchestrator(undefined, undefined, undefined, undefined, tmpBase)

    const offers: UnifiedBatchOffer[] = [
      {
        batchOfferKey: `${batchId}:l1:1:p1`,
        batchId,
        leafletId: 'l1',
        sourceFileName: 'makkah.pdf',
        sourcePdfPath: 'makkah.pdf',
        sourcePage: 1,
        sourceOfferId: 'p1',
        supermarketId: 'sm-makkah',
        supermarketName: 'Makkah Hypermarket',
        locationScope: 'national',
        locationLabel: 'National',
        cityId: null,
        regionId: null,
        offerStartDate: '2026-11-18',
        offerEndDate: '2026-11-24',
        titleAr: '',
        titleEn: 'Cinar Cooking Oil',
        brand: 'Cinar',
        brandAr: 'Cinar',
        brandEn: 'Cinar',
        promoPrice: 12.95,
        originalPrice: 17.95,
        discountPercent: 28,
        promoNotes: null,
        sizeOrWeight: '1.5l',
        each_size_value: 1.5,
        each_size_unit: 'l',
        inner_pack_count: 1,
        sale_unit_type: 'piece',
        total_content_value: 1.5,
        total_content_unit: 'l',
        free_units_text: null,
        customer_limit: null,
        productThumbCropPath: null,
        offerCardCropPath: null,
        status: 'extracted',
        confidence: 'high'
      },
      {
        batchOfferKey: `${batchId}:l1:1:p2`,
        batchId,
        leafletId: 'l1',
        sourceFileName: 'makkah.pdf',
        sourcePdfPath: 'makkah.pdf',
        sourcePage: 1,
        sourceOfferId: 'p2',
        supermarketId: 'sm-makkah',
        supermarketName: 'Makkah Hypermarket',
        locationScope: 'national',
        locationLabel: 'National',
        cityId: null,
        regionId: null,
        offerStartDate: '2026-11-18',
        offerEndDate: '2026-11-24',
        titleAr: '',
        titleEn: 'Trend Super Soft Blanket 160x220 — Assorted',
        brand: null,
        brandAr: null,
        brandEn: null,
        promoPrice: 15,
        originalPrice: 39,
        discountPercent: 62,
        promoNotes: null,
        sizeOrWeight: null,
        each_size_value: null,
        each_size_unit: null,
        inner_pack_count: 1,
        sale_unit_type: 'piece',
        total_content_value: null,
        total_content_unit: null,
        free_units_text: null,
        customer_limit: null,
        productThumbCropPath: null,
        offerCardCropPath: null,
        assortment_status: 'unsplit_assortment',
        category: 'textiles_home',
        status: 'reviewed',
        confidence: 'high'
      }
    ]

    const staleTimestamp = '2026-11-23T12:16:49.000Z'
    const seedManifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      batchId,
      runId: 'run_old',
      createdAt: staleTimestamp,
      updatedAt: staleTimestamp,
      status: 'completed',
      matchingDatabaseContext: 'PRODUCTION_UI',
      model: 'gemini-4-hydrogen',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      totals: {
        totalExtractedOffers: 2,
        uniqueIdentitiesCount: 2,
        cacheMatchesCount: 0,
        deterministicMatchesCount: 0,
        geminiEvaluatedCount: 0,
        proposedExistingCount: 0,
        proposedTemporaryCount: 1,
        unresolvedCount: 1,
        validationWarningsCount: 0,
        actualCostUsd: 0.0123,
        estimatedCostUsd: 0,
        geminiRequestsCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0
      },
      proposals: {
        [`${batchId}:l1:1:p1`]: {
          batchOfferKey: `${batchId}:l1:1:p1`,
          sourceOfferId: 'p1',
          sourcePage: 1,
          leafletId: 'l1',
          supermarketName: null,
          decision: 'temporary',
          matchedProductId: null,
          temporaryId: 't_saved_001',
          confidence: 'medium',
          matchMethod: 'deterministic',
          validationIssues: [
            { severity: 'info', code: 'COVERAGE_EXHAUSTIVELY_ABSENT', message: 'Zero candidates.' }
          ],
          operatorDecision: 'approved',
          updatedAt: staleTimestamp
        },
        [`${batchId}:l1:1:p2`]: {
          batchOfferKey: `${batchId}:l1:1:p2`,
          sourceOfferId: 'p2',
          sourcePage: 1,
          leafletId: 'l1',
          supermarketName: null,
          decision: 'unresolved',
          matchedProductId: null,
          temporaryId: null,
          confidence: 'low',
          matchMethod: 'deterministic',
          validationIssues: [
            { severity: 'warning', code: 'UNKNOWN_BRAND', message: 'Brand missing.' },
            { severity: 'warning', code: 'PACKAGING_SEMANTICS_AMBIGUOUS', message: 'Stale false positive.' }
          ],
          operatorDecision: 'proposed',
          updatedAt: staleTimestamp
        }
      },
      temporaryProducts: {
        t_saved_001: {
          temporaryId: 't_saved_001',
          canonicalFingerprint: 'cinar|oil|1500ml_x1',
          brandKey: 'cinar',
          brandNameAr: 'Cinar',
          brandNameEn: 'Cinar',
          productNameAr: '',
          productNameEn: 'Cinar Cooking Oil',
          variantOrFlavor: null,
          fatContent: null,
          eachSizeValue: 1.5,
          eachSizeUnit: 'l',
          innerPackCount: 1,
          saleUnitType: 'piece',
          productForm: null,
          sourceOfferKeys: [`${batchId}:l1:1:p1`],
          retailers: [],
          sampleThumbCropPath: null,
          operatorDecision: 'approved',
          validationWarnings: [],
          createdAt: staleTimestamp,
          updatedAt: staleTimestamp
        }
      },
      brandSummaries: {},
      requests: {},
      requestOrder: []
    }
    orch.saveManifestAtomic(seedManifest)

    const result = await orch.executeMatchingRun({
      batchId,
      offers,
      supabase: buildMockSupabaseZeroProducts(),
      databaseContext: 'PRODUCTION_UI',
      mode: 'full',
      approvedMaxBudgetUsd: 0.05
    })

    expect(result.status).toBe('completed')
    expect(result.totals.geminiRequestsCount).toBe(0)
    // Historical accumulated cost preserved
    expect(result.totals.actualCostUsd).toBe(0.0123)
    expect(result.totals.validationWarningsCount).toBe(0)

    // Disk state updated cleanly
    const persisted = JSON.parse(fs.readFileSync(orch.getManifestPath(batchId), 'utf8')) as MatchingRunManifest
    expect(persisted.proposals[`${batchId}:l1:1:p1`].supermarketName).toBe('Makkah Hypermarket')
    expect(persisted.proposals[`${batchId}:l1:1:p1`].operatorDecision).toBe('approved')
    expect(persisted.proposals[`${batchId}:l1:1:p1`].temporaryId).toBe('t_saved_001')
    expect(persisted.proposals[`${batchId}:l1:1:p1`].updatedAt).not.toBe(staleTimestamp)

    expect(persisted.proposals[`${batchId}:l1:1:p2`].supermarketName).toBe('Makkah Hypermarket')
    expect(persisted.proposals[`${batchId}:l1:1:p2`].validationIssues.map((i) => i.code)).toEqual(['UNKNOWN_BRAND'])
    expect(persisted.proposals[`${batchId}:l1:1:p2`].validationIssues[0].severity).toBe('info')
    expect(persisted.proposals[`${batchId}:l1:1:p2`].updatedAt).not.toBe(staleTimestamp)

    expect(persisted.temporaryProducts['t_saved_001'].retailers).toEqual(['Makkah Hypermarket'])
    expect(persisted.temporaryProducts['t_saved_001'].operatorDecision).toBe('approved')
    expect(persisted.brandSummaries['cinar'].retrievalCompleteness).toBe('complete')
  })
})
