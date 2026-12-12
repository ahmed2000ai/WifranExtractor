import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  LEAFLET_AI_CAP_USD,
  GeminiUsageLedgerEntry
} from '../../../shared/types/costAccounting'
import {
  GeminiCostLedgerService,
  allocateProportionalUsd,
  buildLedgerEntryFromProviderCall
} from '../../ocr/geminiCostLedgerService'
import { HybridCostLatencyGovernor } from '../../ocr/hybrid/hybridCostLatencyGovernor'
import { CatalogMatchingOrchestrator } from '../catalogMatchingOrchestrator'
import { BatchOrchestrationService } from '../batchOrchestrationService'
import { GeminiMatchingService } from '../../ocr/geminiMatchingService'
import { BrandGroupingService } from '../../db/brandGroupingService'
import { UnifiedBatchOffer, BatchManifest } from '../../../shared/types/batchExtraction'

function makeUsageEntry(overrides: Partial<GeminiUsageLedgerEntry> & { requestId: string; batchId: string; leafletId: string }): GeminiUsageLedgerEntry {
  const base = buildLedgerEntryFromProviderCall({
    requestId: overrides.requestId,
    batchId: overrides.batchId,
    runId: overrides.runId || 'run_1',
    leafletId: overrides.leafletId,
    documentId: overrides.documentId ?? null,
    fileFingerprint: overrides.fileFingerprint ?? null,
    pageNumber: overrides.pageNumber ?? 1,
    stageCategory: overrides.stageCategory || 'b1_full_page',
    requestPurpose: overrides.requestPurpose || 'b1_full_page',
    modelId: overrides.modelId || 'gemini-3.8-flash',
    apiProvider: overrides.apiProvider || 'vertex_ai',
    requestedTier: 'flex',
    startedAt: overrides.startedAt || '2026-12-02T10:00:00.000Z',
    completedAt: overrides.completedAt || '2026-12-02T10:00:05.000Z',
    durationMs: 5000,
    outcome: overrides.outcome || 'success',
    finishReason: overrides.finishReason ?? 'STOP',
    cacheHit: overrides.cacheHit ?? false,
    usageReported: true,
    usage: {
      promptTokenCount: 1000,
      candidatesTokenCount: 500,
      thoughtsTokenCount: 200,
      totalTokenCount: 1700
    }
  })
  return {
    ...base,
    ...overrides
  }
}

function makeUnifiedOffer(overrides: Partial<UnifiedBatchOffer> & { batchId: string; leafletId: string; sourceOfferId: string }): UnifiedBatchOffer {
  return {
    batchOfferKey: `${overrides.batchId}:${overrides.leafletId}:${overrides.sourcePage ?? 1}:${overrides.sourceOfferId}`,
    sourceFileName: `${overrides.leafletId}.pdf`,
    sourcePdfPath: `${overrides.leafletId}.pdf`,
    sourcePage: 1,
    supermarketId: 'sm-1',
    supermarketName: 'Market',
    supermarketNameAr: 'سوق',
    locationScope: 'national',
    locationLabel: 'National',
    cityId: null,
    regionId: null,
    offerStartDate: '2026-12-01',
    offerEndDate: '2026-12-07',
    metadataVerified: true,
    metadataStatus: 'operator_verified',
    brand: 'Almarai',
    brandEn: 'Almarai',
    brandAr: 'المراعي',
    titleEn: 'Almarai Fresh Milk Full Fat 1L',
    titleAr: 'حليب المراعي طازج كامل الدسم 1 لتر',
    sizeOrWeight: '1L',
    each_size_value: 1,
    each_size_unit: 'L',
    inner_pack_count: 1,
    sale_unit_type: 'piece',
    total_content_value: 1,
    total_content_unit: 'L',
    free_units_text: null,
    customer_limit: null,
    promoPrice: 6.5,
    originalPrice: 8.5,
    discountPercent: 24,
    promoNotes: null,
    productThumbCropPath: null,
    offerCardCropPath: null,
    status: 'ready_for_publication',
    confidence: 'high',
    ...overrides
  }
}

describe('WIFRAN — Simplified Per-Leaflet $2.50 AI Spending Policy', () => {
  let tmpRoot: string
  let batchesDir: string

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-250-policy-'))
    batchesDir = path.join(tmpRoot, 'batches')
    fs.mkdirSync(batchesDir, { recursive: true })
  })

  afterEach(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    } catch {
      // best effort cleanup
    }
  })

  it('1. Enforces single LEAFLET_AI_CAP_USD = $4.85 across ALL AI stages and ignores obsolete $0.10 / $0.50 / overall caps', () => {
    expect(LEAFLET_AI_CAP_USD).toBe(4.85)
    const ledgerSvc = new GeminiCostLedgerService(batchesDir)
    const batchId = 'batch-single-pool'

    // Primary B1 + Metadata + Split Recovery + B2 Crop + Catalog Matching all draw from the same $2.50 pool
    ledgerSvc.recordEntries([
      makeUsageEntry({
        requestId: 'r_b1',
        batchId,
        leafletId: 'l1',
        stageCategory: 'b1_full_page',
        requestPurpose: 'b1_full_page',
        measuredCostUsd: 0.70
      }),
      makeUsageEntry({
        requestId: 'r_meta',
        batchId,
        leafletId: 'l1',
        stageCategory: 'metadata_discovery',
        requestPurpose: 'metadata_targeted_vision',
        measuredCostUsd: 0.25
      }),
      makeUsageEntry({
        requestId: 'r_crop',
        batchId,
        leafletId: 'l1',
        stageCategory: 'b2_selective_crop',
        requestPurpose: 'b2_selective_crop',
        measuredCostUsd: 0.45 // > obsolete $0.10 aux cap!
      }),
      makeUsageEntry({
        requestId: 'r_match',
        batchId,
        leafletId: 'l1',
        stageCategory: 'catalog_matching',
        requestPurpose: 'catalog_matching_chunk',
        measuredCostUsd: 0.85 // > obsolete $0.50 matching cap!
      })
    ])

    const status = ledgerSvc.getLeafletBudgetStatus({ batchId, leafletId: 'l1' })
    expect(status.capUsd).toBe(LEAFLET_AI_CAP_USD)
    expect(status.measuredUsd).toBeCloseTo(2.25, 6)
    expect(status.remainingUsd).toBeCloseTo(LEAFLET_AI_CAP_USD - 2.25, 6)
    expect(status.exhausted).toBe(false)

    // Obsolete overallCapUsd=0.50 / $0.10 aux / $0.50 matching DO NOT block an affordable $0.20 request
    const auxRes = ledgerSvc.reserveAuxiliaryBudget({
      batchId,
      leafletId: 'l1',
      estimatedCostUsd: 0.20,
      operationName: 'b2_crop_over_old_caps',
      budgetCategory: 'auxiliary',
      overallCapUsd: 0.50
    })
    expect(auxRes.allowed).toBe(true)

    // Exceeding the remaining allowance under LEAFLET_AI_CAP_USD blocks cleanly
    const blockedRes = ledgerSvc.reserveLeafletBudget({
      batchId,
      leafletId: 'l1',
      estimatedCostUsd: Number((LEAFLET_AI_CAP_USD - 2.40).toFixed(2)),
      operationName: 'over_cap_pool'
    })
    expect(blockedRes.allowed).toBe(false)
    expect(blockedRes.blockedBy).toBe('leaflet_cap')
    expect(blockedRes.reason).toContain('LEAFLET_AI_CAP_EXCEEDED')

    // HybridCostLatencyGovernor preserves request/latency caps without obsolete USD spend cap gates
    const governor = new HybridCostLatencyGovernor({
      policy: {
        maxSpendUsdPerPage: 0.001,
        maxSpendUsdPerJob: 0.001,
        maxCropsPerPage: 10,
        maxRequestsPerJob: 20
      } as any
    })
    expect(governor.canDispatchCrop({ priority: 'P0', remainingPendingP0Count: 1 }).allowed).toBe(true)
  })

  it('2. Isolates multi-leaflet spending strictly: exhausting leaflet-001 leaves leaflet-002 untouched ($2.50 remaining)', () => {
    const ledgerSvc = new GeminiCostLedgerService(batchesDir)
    const batchId = 'batch-multi-iso'

    ledgerSvc.recordEntry(
      makeUsageEntry({
        requestId: 'l1_exhaust',
        batchId,
        leafletId: 'leaflet-001',
        measuredCostUsd: LEAFLET_AI_CAP_USD
      })
    )

    const l1 = ledgerSvc.getLeafletBudgetStatus({ batchId, leafletId: 'leaflet-001' })
    const l2 = ledgerSvc.getLeafletBudgetStatus({ batchId, leafletId: 'leaflet-002' })
    expect(l1.exhausted).toBe(true)
    expect(l1.remainingUsd).toBe(0)
    expect(l2.exhausted).toBe(false)
    expect(l2.remainingUsd).toBeCloseTo(LEAFLET_AI_CAP_USD, 6)

    expect(
      ledgerSvc.reserveLeafletBudget({
        batchId,
        leafletId: 'leaflet-001',
        estimatedCostUsd: 0.01,
        operationName: 'blocked_l1'
      }).allowed
    ).toBe(false)

    const l2Res = ledgerSvc.reserveLeafletBudget({
      batchId,
      leafletId: 'leaflet-002',
      estimatedCostUsd: 1.5,
      operationName: 'allowed_l2'
    })
    expect(l2Res.allowed).toBe(true)
  })

  it('3. Persists leaflet lifetime expenditure across batch splits, restarts, page-selection edits, provider changes, and PDF re-imports via documentId & fileFingerprint', () => {
    const shaPdfA = 'pdfsha_' + 'a'.repeat(56)
    const docIdA = 'doc_stable_leaflet_a'

    const ledgerSvc1 = new GeminiCostLedgerService(batchesDir)
    const batch1Dir = path.join(batchesDir, 'batch-run-1')
    fs.mkdirSync(batch1Dir, { recursive: true })
    fs.writeFileSync(
      path.join(batch1Dir, 'batch-manifest.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        batchId: 'batch-run-1',
        leaflets: [
          {
            leafletId: 'leaflet-001',
            documentId: docIdA,
            fileFingerprint: shaPdfA,
            fileName: 'othaim.pdf'
          }
        ]
      })
    )

    ledgerSvc1.recordEntry(
      makeUsageEntry({
        requestId: 'r_run1',
        batchId: 'batch-run-1',
        leafletId: 'leaflet-001',
        documentId: docIdA,
        fileFingerprint: shaPdfA,
        apiProvider: 'vertex_ai',
        measuredCostUsd: 1.80
      })
    )

    // Simulated restart + fresh batch re-importing the same PDF under a new leafletId & different provider
    const ledgerSvcRestarted = new GeminiCostLedgerService(batchesDir)
    const batch2Dir = path.join(batchesDir, 'batch-reimport-2')
    fs.mkdirSync(batch2Dir, { recursive: true })
    fs.writeFileSync(
      path.join(batch2Dir, 'batch-manifest.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        batchId: 'batch-reimport-2',
        leaflets: [
          {
            leafletId: 'leaflet-099',
            documentId: 'doc_other_wrapper',
            fileFingerprint: shaPdfA, // Re-imported same PDF fingerprint!
            fileName: 'othaim-reimported.pdf'
          }
        ]
      })
    )

    const statusAfterReimport = ledgerSvcRestarted.getLeafletBudgetStatus({
      batchId: 'batch-reimport-2',
      leafletId: 'leaflet-099',
      documentId: 'doc_other_wrapper',
      fileFingerprint: shaPdfA
    })
    expect(statusAfterReimport.measuredUsd).toBeCloseTo(1.80, 6)
    expect(statusAfterReimport.remainingUsd).toBeCloseTo(LEAFLET_AI_CAP_USD - 1.80, 6)

    // Even trying to exceed remaining allowance on the re-imported batch is blocked cleanly!
    const overLimit = ledgerSvcRestarted.reserveLeafletBudget({
      batchId: 'batch-reimport-2',
      leafletId: 'leaflet-099',
      documentId: 'doc_other_wrapper',
      fileFingerprint: shaPdfA,
      estimatedCostUsd: Number((LEAFLET_AI_CAP_USD - 1.70).toFixed(2)),
      operationName: 'reimport_gemini_dev_over'
    })
    expect(overLimit.allowed).toBe(false)
    expect(overLimit.status?.remainingUsd).toBeCloseTo(LEAFLET_AI_CAP_USD - 1.80, 6)
  })

  it('4. Allocates shared multi-leaflet matching costs proportionally by represented offer count and excludes unaffordable participants cleanly', async () => {
    const shares = allocateProportionalUsd(0.01, [
      { leafletId: 'l1', offerCount: 1 },
      { leafletId: 'l2', offerCount: 2 },
      { leafletId: 'l3', offerCount: 3 }
    ])
    const sum = shares.reduce((s, x) => s + x.allocatedUsd, 0)
    expect(sum).toBeCloseTo(0.01, 8)
    expect(shares[2].allocatedUsd).toBeGreaterThan(shares[1].allocatedUsd)
    expect(shares[1].allocatedUsd).toBeGreaterThan(shares[0].allocatedUsd)

    // End-to-end offline shared matching chunk test with mock GeminiMatchingService & mock Supabase:
    // Leaflet A is nearly exhausted ($2.499 spent -> cannot cover share), Leaflet B has $2.50 remaining.
    const batchId = 'batch-shared-match'
    const batchDir = path.join(batchesDir, batchId)
    fs.mkdirSync(batchDir, { recursive: true })
    const manifest: BatchManifest = {
      schemaVersion: '1.0',
      batchId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: 'completed',
      workspaceDir: batchDir,
      executionMode: 'flex',
      model: 'gemini-3.8-flash',
      leaflets: [
        {
          leafletId: 'leaflet-A',
          documentId: 'doc-A',
          fileFingerprint: 'fp-A',
          fileName: 'a.pdf',
          filePath: 'a.pdf',
          fileSizeBytes: 100,
          provenance: 'fresh',
          pageCount: 1,
          pagesProcessed: 1,
          offersCount: 1,
          estimatedCostUsd: LEAFLET_AI_CAP_USD,
          status: 'completed',
          workspacePath: path.join(batchDir, 'ws-a'),
          metadata: { supermarketId: 'sm-1', supermarketName: 'Market A' }
        },
        {
          leafletId: 'leaflet-B',
          documentId: 'doc-B',
          fileFingerprint: 'fp-B',
          fileName: 'b.pdf',
          filePath: 'b.pdf',
          fileSizeBytes: 100,
          provenance: 'fresh',
          pageCount: 1,
          pagesProcessed: 1,
          offersCount: 2,
          estimatedCostUsd: 0,
          status: 'completed',
          workspacePath: path.join(batchDir, 'ws-b'),
          metadata: { supermarketId: 'sm-2', supermarketName: 'Market B' }
        }
      ],
      totals: {
        totalPdfs: 2,
        completedPdfs: 2,
        failedPdfs: 0,
        cancelledPdfs: 0,
        totalPages: 2,
        pagesProcessed: 2,
        totalOffers: 3,
        totalCostUsd: LEAFLET_AI_CAP_USD
      }
    }
    fs.writeFileSync(path.join(batchDir, 'batch-manifest.json'), JSON.stringify(manifest, null, 2))

    const ledgerSvc = new GeminiCostLedgerService(batchesDir)
    ledgerSvc.recordEntry(
      makeUsageEntry({
        requestId: 'lA_full',
        batchId,
        leafletId: 'leaflet-A',
        documentId: 'doc-A',
        fileFingerprint: 'fp-A',
        measuredCostUsd: LEAFLET_AI_CAP_USD
      })
    )

    const fakeOffers: UnifiedBatchOffer[] = [
      makeUnifiedOffer({
        batchId,
        leafletId: 'leaflet-A',
        sourceFileName: 'a.pdf',
        sourcePdfPath: 'a.pdf',
        sourceOfferId: 'o1',
        supermarketId: 'sm-1',
        supermarketName: 'Market A',
        promoPrice: 6.5
      }),
      makeUnifiedOffer({
        batchId,
        leafletId: 'leaflet-B',
        sourceFileName: 'b.pdf',
        sourcePdfPath: 'b.pdf',
        sourceOfferId: 'o2',
        supermarketId: 'sm-2',
        supermarketName: 'Market B',
        promoPrice: 6.95
      })
    ]

    let evaluatedItemsSent: any[] = []
    const fakeMatchingSvc = new GeminiMatchingService()
    fakeMatchingSvc.evaluateBatch = (async (req: any) => {
      evaluatedItemsSent = req.items
      const settledLedger = new GeminiCostLedgerService(batchesDir)
      settledLedger.recordEntry(
        makeUsageEntry({
          requestId: `${batchId}:match:${req.requestKey}`,
          batchId,
          leafletId: req.participants[0].leafletId,
          documentId: req.participants[0].documentId,
          fileFingerprint: req.participants[0].fileFingerprint,
          stageCategory: 'catalog_matching',
          requestPurpose: 'catalog_matching_chunk',
          measuredCostUsd: 0.015
        }),
        undefined,
        { resolveReservationId: req.preReservedAttempt1Id }
      )
      return {
        matches: req.items.map((item: any, i: number) => ({
          sourceId: String(i + 1),
          item,
          matchedProductId: null,
          temporaryRef: 't1',
          validationIssues: []
        })),
        recordedAttemptRequestIds: [`${batchId}:match:${req.requestKey}`],
        usage: {
          inputTokens: 500,
          outputTokens: 100,
          thinkingTokens: 50,
          cachedTokens: 0,
          totalTokens: 650,
          actualCostUsd: 0.015,
          modelId: 'gemini-4-hydrogen',
          apiProvider: 'mock',
          executionTier: 'flex'
        },
        latencyMs: 50
      } as any
    }) as any

    const fakeBrandGrouping = new BrandGroupingService()
    fakeBrandGrouping.retrieveBrandCandidates = (async () => ({
      candidates: [
        { id: 'cat-1', nameEn: 'Almarai Fresh Milk 1L Bottle', nameAr: 'حليب المراعي 1 لتر زجاجة', brandName: 'Almarai', sizeValue: 1, sizeUnit: 'L', packCount: 1 },
        { id: 'cat-2', nameEn: 'Almarai Fresh Milk 1L Pouch', nameAr: 'حليب المراعي 1 لتر كيس', brandName: 'Almarai', sizeValue: 1, sizeUnit: 'L', packCount: 1 }
      ] as any,
      totalBrandProducts: 2,
      retrievalCompleteness: 'complete',
      fallbackActions: []
    })) as any
    fakeBrandGrouping.verifyAbsenceInBrandCatalog = (async () => ({
      isExhaustivelyAbsent: false,
      foundCandidate: null,
      coverage: 'partial',
      searchDiagnostics: ['ambiguous_candidates']
    })) as any

    const orchestrator = new CatalogMatchingOrchestrator(
      undefined,
      fakeMatchingSvc,
      fakeBrandGrouping,
      undefined,
      batchesDir
    )

    const resultManifest = await orchestrator.executeMatchingRun({
      batchId,
      offers: fakeOffers,
      supabase: {} as any,
      databaseContext: 'PRODUCTION_UI',
      mode: 'full'
    })

    // Unaffordable leaflet-A was stripped from chunk BEFORE AI dispatch; only leaflet-B ran!
    expect(evaluatedItemsSent).toHaveLength(1)
    expect(evaluatedItemsSent[0].memberOffers.map((m: any) => m.leafletId)).toEqual(['leaflet-B'])
    expect(resultManifest.proposals[`${batchId}:leaflet-B:1:o2`]).toBeDefined()

    // Verify leaflet-A stayed at exact $2.50 (never overcharged) while leaflet-B paid its $0.015
    const afterA = ledgerSvc.getLeafletBudgetStatus({ batchId, leafletId: 'leaflet-A', documentId: 'doc-A', fileFingerprint: 'fp-A' })
    const afterB = ledgerSvc.getLeafletBudgetStatus({ batchId, leafletId: 'leaflet-B', documentId: 'doc-B', fileFingerprint: 'fp-B' })
    expect(afterA.measuredUsd).toBeCloseTo(LEAFLET_AI_CAP_USD, 6)
    expect(afterB.measuredUsd).toBeCloseTo(0.015, 6)
  })

  it('5. Enforces strict atomic concurrency guard so parallel reservations cannot exceed LEAFLET_AI_CAP_USD', async () => {
    const ledgerSvc = new GeminiCostLedgerService(batchesDir)
    const batchId = 'batch-concurrent'
    const stepUsd = 0.40
    const expectedAllowed = Math.floor((LEAFLET_AI_CAP_USD + 1e-9) / stepUsd)

    const attempts = await Promise.all(
      Array.from({ length: expectedAllowed + 4 }, (_, idx) =>
        Promise.resolve().then(() =>
          ledgerSvc.reserveLeafletBudget({
            batchId,
            leafletId: 'l1',
            estimatedCostUsd: stepUsd,
            operationName: `concurrent_${idx}`
          })
        )
      )
    )

    const allowedCount = attempts.filter((a) => a.allowed).length
    expect(allowedCount).toBe(expectedAllowed)
    const st = ledgerSvc.getLeafletBudgetStatus({ batchId, leafletId: 'l1' })
    expect(st.reservedUsd).toBeCloseTo(expectedAllowed * stepUsd, 6)
    expect(st.remainingUsd).toBeCloseTo(LEAFLET_AI_CAP_USD - expectedAllowed * stepUsd, 6)
  })

  it('6. Allows zero-cost deterministic recovery & review on a leaflet exhausted at $2.50', async () => {
    const batchId = 'batch-exhausted-recovery'
    const batchDir = path.join(batchesDir, batchId)
    const wsDir = path.join(batchDir, 'ws-1')
    fs.mkdirSync(wsDir, { recursive: true })
    const draftPath = path.join(wsDir, 'staged-draft.json')
    fs.writeFileSync(
      draftPath,
      JSON.stringify({
        header: { supermarketName: 'Othaim Markets' },
        items: [
          {
            sourceOfferId: 'o1',
            pageNumber: 1,
            brand: 'Almarai',
            brandEn: 'Almarai',
            titleEn: 'Almarai Milk 1L',
            titleAr: 'حليب المراعي 1 لتر',
            sizeOrWeight: '1L',
            each_size_value: 1,
            each_size_unit: 'L',
            promoPrice: 5.5,
            status: 'ready',
            blockingErrors: []
          }
        ]
      })
    )

    const orch = new BatchOrchestrationService(batchesDir)
    await orch.saveBatchManifestAtomic({
      schemaVersion: '1.0',
      batchId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: 'completed_with_errors',
      workspaceDir: batchDir,
      executionMode: 'flex',
      model: 'gemini-3.8-flash',
      leaflets: [
        {
          leafletId: 'leaflet-001',
          fileName: 'othaim.pdf',
          filePath: 'othaim.pdf',
          fileSizeBytes: 100,
          fileFingerprint: 'fp-exhausted',
          provenance: 'fresh',
          pageCount: 1,
          pagesProcessed: 1,
          offersCount: 1,
          estimatedCostUsd: LEAFLET_AI_CAP_USD,
          status: 'completed',
          workspacePath: wsDir,
          metadata: {
            supermarketId: 'sm-othaim',
            supermarketName: 'Othaim Markets',
            offerStartDate: '2026-12-01',
            offerEndDate: '2026-12-07',
            locationScope: 'national'
          }
        }
      ],
      totals: {
        totalPdfs: 1,
        completedPdfs: 1,
        failedPdfs: 0,
        cancelledPdfs: 0,
        totalPages: 1,
        pagesProcessed: 1,
        totalOffers: 1,
        totalCostUsd: LEAFLET_AI_CAP_USD
      }
    })

    const ledgerSvc = new GeminiCostLedgerService(batchesDir)
    ledgerSvc.recordEntry(
      makeUsageEntry({
        requestId: 'full_spend',
        batchId,
        leafletId: 'leaflet-001',
        fileFingerprint: 'fp-exhausted',
        measuredCostUsd: LEAFLET_AI_CAP_USD
      })
    )

    const rec = await orch.runDeterministicBatchRecovery({ batchId })
    expect(rec.paidRequestsDispatched).toBe(0)
    expect(rec.triageSummary.total).toBe(1)
    expect(rec.matchingRequirement.availableMatchingBudgetUsd).toBe(0)
  })

  it('7. Settles shared multi-leaflet matching chunk costs proportionally (2:1) across affordable participants and sums strictly to settled cost', async () => {
    const batchId = 'batch-shared-prop-2to1'
    const batchDir = path.join(batchesDir, batchId)
    fs.mkdirSync(batchDir, { recursive: true })
    fs.writeFileSync(
      path.join(batchDir, 'batch-manifest.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        batchId,
        leaflets: [
          { leafletId: 'leaflet-1', documentId: 'doc-1', fileFingerprint: 'fp-1', fileName: 'l1.pdf' },
          { leafletId: 'leaflet-2', documentId: 'doc-2', fileFingerprint: 'fp-2', fileName: 'l2.pdf' }
        ]
      })
    )

    const offers: UnifiedBatchOffer[] = [
      makeUnifiedOffer({
        batchId,
        leafletId: 'leaflet-1',
        sourceFileName: 'l1.pdf',
        sourcePdfPath: 'l1.pdf',
        sourceOfferId: 'o1',
        supermarketId: 'sm-1',
        supermarketName: 'Market 1',
        brand: 'Nadec',
        brandEn: 'Nadec',
        brandAr: 'نادك',
        titleEn: 'Nadec Milk 1L',
        titleAr: 'حليب نادك 1 لتر',
        promoPrice: 6.0
      }),
      makeUnifiedOffer({
        batchId,
        leafletId: 'leaflet-2',
        sourceFileName: 'l2.pdf',
        sourcePdfPath: 'l2.pdf',
        sourceOfferId: 'o2',
        supermarketId: 'sm-2',
        supermarketName: 'Market 2',
        brand: 'Nadec',
        brandEn: 'Nadec',
        brandAr: 'نادك',
        titleEn: 'Nadec Milk 1L',
        titleAr: 'حليب نادك 1 لتر',
        promoPrice: 6.25
      }),
      makeUnifiedOffer({
        batchId,
        leafletId: 'leaflet-2',
        sourceFileName: 'l2.pdf',
        sourcePdfPath: 'l2.pdf',
        sourcePage: 2,
        sourceOfferId: 'o3',
        supermarketId: 'sm-2',
        supermarketName: 'Market 2',
        brand: 'Nadec',
        brandEn: 'Nadec',
        brandAr: 'نادك',
        titleEn: 'Nadec Milk 1L',
        titleAr: 'حليب نادك 1 لتر',
        promoPrice: 6.5
      })
    ]

    const fakeBrandGrouping = new BrandGroupingService()
    fakeBrandGrouping.retrieveBrandCandidates = (async () => ({
      candidates: [
        { id: 'cat-2a', nameEn: 'Nadec Fresh Milk 1L Bottle', nameAr: 'حليب نادك 1 لتر زجاجة', brandName: 'Nadec', sizeValue: 1, sizeUnit: 'L', packCount: 1 },
        { id: 'cat-2b', nameEn: 'Nadec UHT Milk 1L Carton', nameAr: 'حليب نادك طويل الأجل 1 لتر', brandName: 'Nadec', sizeValue: 1, sizeUnit: 'L', packCount: 1 }
      ] as any,
      totalBrandProducts: 2,
      retrievalCompleteness: 'complete',
      fallbackActions: []
    })) as any
    fakeBrandGrouping.verifyAbsenceInBrandCatalog = (async () => ({
      isExhaustivelyAbsent: false,
      foundCandidate: null,
      coverage: 'partial',
      searchDiagnostics: ['ambiguous_candidates']
    })) as any

    const fakeMatchingSvc = new GeminiMatchingService()
    fakeMatchingSvc.evaluateBatch = (async (req: any) => {
      const ledgerSvc = new GeminiCostLedgerService(batchesDir)
      const measuredShares = allocateProportionalUsd(0.015, req.participants)
      const allocEntries = req.participants.map((p: any, idx: number) =>
        makeUsageEntry({
          requestId: `${batchId}:match:${req.requestKey}:alloc:${p.leafletId}`,
          batchId,
          leafletId: p.leafletId,
          documentId: p.documentId,
          fileFingerprint: p.fileFingerprint,
          stageCategory: 'catalog_matching',
          requestPurpose: 'catalog_matching_chunk',
          allocatedFromRequestId: req.requestKey,
          allocationRepresentedOffers: p.offerCount,
          allocationTotalOffers: 3,
          measuredCostUsd: measuredShares[idx].allocatedUsd
        })
      )
      ledgerSvc.recordEntries(allocEntries)
      ledgerSvc.releaseMultiLeafletReservations(
        batchId,
        req.preReservedAllocations.map((a: any) => a.reservationId)
      )
      return {
        matches: req.items.map((item: any, i: number) => ({
          sourceId: String(i + 1),
          item,
          matchedProductId: null,
          temporaryRef: 't1',
          validationIssues: []
        })),
        recordedAttemptRequestIds: [`${batchId}:match:${req.requestKey}`],
        usage: {
          inputTokens: 300,
          outputTokens: 60,
          thinkingTokens: 30,
          cachedTokens: 0,
          totalTokens: 390,
          actualCostUsd: 0.015,
          modelId: 'gemini-4-hydrogen',
          apiProvider: 'mock',
          executionTier: 'flex'
        },
        latencyMs: 30
      } as any
    }) as any

    const orchestrator = new CatalogMatchingOrchestrator(
      undefined,
      fakeMatchingSvc,
      fakeBrandGrouping,
      undefined,
      batchesDir
    )
    await orchestrator.executeMatchingRun({
      batchId,
      offers,
      supabase: {} as any,
      databaseContext: 'PRODUCTION_UI',
      mode: 'full'
    })

    const ledgerSvc = new GeminiCostLedgerService(batchesDir)
    const st1 = ledgerSvc.getLeafletBudgetStatus({ batchId, leafletId: 'leaflet-1', documentId: 'doc-1', fileFingerprint: 'fp-1' })
    const st2 = ledgerSvc.getLeafletBudgetStatus({ batchId, leafletId: 'leaflet-2', documentId: 'doc-2', fileFingerprint: 'fp-2' })
    expect(st1.measuredUsd).toBeCloseTo(0.005, 6)
    expect(st2.measuredUsd).toBeCloseTo(0.010, 6)
    expect(st1.reservedUsd).toBe(0)
    expect(st2.reservedUsd).toBe(0)
    expect(Number((st1.measuredUsd + st2.measuredUsd).toFixed(8))).toBeCloseTo(0.015, 8)
    const summary = ledgerSvc.computeCostSummary({ batchId })
    expect(summary.totalMeasuredCostUsd).toBeCloseTo(0.015, 8)
    expect(summary.totalApiCalls).toBe(1) // Deduped allocatedFromRequestId physical call
  })

  it('8. Unifies document spending index across normal & explicitLedgerPath matching settlement, preserves DEV/PROD isolation, and accounts extraction, matching, pending & uncertain exposure exactly once on PDF reimport', () => {
    const prodBatchesDir = path.join(tmpRoot, 'prod_batches')
    const devBatchesDir = path.join(tmpRoot, 'dev_batches')
    fs.mkdirSync(prodBatchesDir, { recursive: true })
    fs.mkdirSync(devBatchesDir, { recursive: true })

    const sharedFp = 'fp_reimport_closeout_' + 'c'.repeat(40)
    const batch1Id = 'batch-closeout-1'
    const batch1Dir = path.join(prodBatchesDir, batch1Id)
    fs.mkdirSync(batch1Dir, { recursive: true })
    fs.writeFileSync(
      path.join(batch1Dir, 'batch-manifest.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        batchId: batch1Id,
        leaflets: [
          {
            leafletId: 'leaflet-001',
            documentId: 'doc_closeout_1',
            fileFingerprint: sharedFp,
            fileName: 'panda-closeout.pdf'
          }
        ]
      })
    )

    const prodLedgerSvc = new GeminiCostLedgerService(prodBatchesDir)
    const explicitBatch1LedgerPath = prodLedgerSvc.resolveLedgerPath(batch1Id)

    // 1) Normal extraction cost ($0.55), pending reservation ($0.25), and uncertain exposure ($0.20)
    prodLedgerSvc.recordEntries([
      makeUsageEntry({
        requestId: 'b1_p1',
        batchId: batch1Id,
        leafletId: 'leaflet-001',
        documentId: 'doc_closeout_1',
        fileFingerprint: sharedFp,
        stageCategory: 'b1_full_page',
        requestPurpose: 'b1_full_page',
        measuredCostUsd: 0.55
      }),
      {
        ...makeUsageEntry({
          requestId: 'b1_p3_uncertain',
          batchId: batch1Id,
          leafletId: 'leaflet-001',
          documentId: 'doc_closeout_1',
          fileFingerprint: sharedFp,
          stageCategory: 'b1_full_page',
          requestPurpose: 'b1_full_page',
          outcome: 'outcome_unknown',
          measuredCostUsd: null,
          reservedEstimatedCostUsd: 0.20
        }),
        usageStatus: 'unavailable_unknown',
        measuredCostUsd: null,
        reservedEstimatedCostUsd: 0.20
      }
    ])
    const pendingRes = prodLedgerSvc.reserveLeafletBudget({
      batchId: batch1Id,
      leafletId: 'leaflet-001',
      documentId: 'doc_closeout_1',
      fileFingerprint: sharedFp,
      estimatedCostUsd: 0.25,
      operationName: 'b1_p2_pending',
      isPrimaryB1: true
    })
    expect(pendingRes.allowed).toBe(true)

    // 2) Matching settlement path passing explicitLedgerPath (mirrors catalogMatchingOrchestrator / geminiMatchingService)
    const matchRes = prodLedgerSvc.reserveLeafletBudget({
      batchId: batch1Id,
      leafletId: 'leaflet-001',
      documentId: 'doc_closeout_1',
      fileFingerprint: sharedFp,
      estimatedCostUsd: 0.35,
      operationName: 'catalog_matching:almarai:chunk1',
      budgetCategory: 'matching',
      explicitLedgerPath: explicitBatch1LedgerPath
    })
    expect(matchRes.allowed).toBe(true)

    prodLedgerSvc.recordEntry(
      makeUsageEntry({
        requestId: `${batch1Id}:match:almarai:chunk1:a1`,
        batchId: batch1Id,
        leafletId: 'leaflet-001',
        documentId: 'doc_closeout_1',
        fileFingerprint: sharedFp,
        stageCategory: 'catalog_matching',
        requestPurpose: 'catalog_matching_chunk',
        measuredCostUsd: 0.30
      }),
      explicitBatch1LedgerPath,
      { resolveReservationId: matchRes.reservationId, reservedEstimatedCostUsd: 0.35 }
    )

    // Authoritative index MUST live in shared prodBatchesDir, NOT inside batch1Dir
    expect(fs.existsSync(path.join(prodBatchesDir, '.wifran-document-spending-index.json'))).toBe(true)
    expect(fs.existsSync(path.join(batch1Dir, '.wifran-document-spending-index.json'))).toBe(false)

    // 3) Reimport the same PDF into a brand-new batch-closeout-2 in prodBatchesDir
    const batch2Id = 'batch-closeout-2'
    const batch2Dir = path.join(prodBatchesDir, batch2Id)
    fs.mkdirSync(batch2Dir, { recursive: true })
    fs.writeFileSync(
      path.join(batch2Dir, 'batch-manifest.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        batchId: batch2Id,
        leaflets: [
          {
            leafletId: 'leaflet-reimport',
            documentId: 'doc_closeout_reimported_wrapper',
            fileFingerprint: sharedFp,
            fileName: 'panda-closeout-copy.pdf'
          }
        ]
      })
    )

    const reimportStatus = prodLedgerSvc.getLeafletBudgetStatus({
      batchId: batch2Id,
      leafletId: 'leaflet-reimport',
      fileFingerprint: sharedFp
    })
    // $0.55 B1 + $0.30 matching = $0.85 measured; $0.25 pending + $0.20 uncertain; total $1.30 -> $1.20 remaining
    expect(reimportStatus.measuredUsd).toBeCloseTo(0.85, 6)
    expect(reimportStatus.reservedUsd).toBeCloseTo(0.25, 6)
    expect(reimportStatus.uncertainExposureUsd).toBeCloseTo(0.20, 6)
    expect(reimportStatus.totalExposureUsd).toBeCloseTo(1.30, 6)
    expect(reimportStatus.remainingUsd).toBeCloseTo(LEAFLET_AI_CAP_USD - 1.30, 6)

    // 4) DEV workspace with its own batchesBaseDir stays completely isolated
    const devLedgerSvc = new GeminiCostLedgerService(devBatchesDir)
    const devStatus = devLedgerSvc.getLeafletBudgetStatus({
      batchId: 'dev-batch-1',
      leafletId: 'leaflet-001',
      fileFingerprint: sharedFp
    })
    expect(devStatus.measuredUsd).toBe(0)
    expect(devStatus.remainingUsd).toBeCloseTo(LEAFLET_AI_CAP_USD, 6)
  })

  it('9. Discovers un-migrated historical batch expenditure automatically when an old PDF is reimported (even if an index already exists for other batches)', () => {
    const legacyFp = 'fp_legacy_unopened_' + 'd'.repeat(40)
    const legacyBatchId = 'batch-legacy-historical'
    const legacyDir = path.join(batchesDir, legacyBatchId)
    fs.mkdirSync(legacyDir, { recursive: true })
    fs.writeFileSync(
      path.join(legacyDir, 'batch-manifest.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        batchId: legacyBatchId,
        leaflets: [
          {
            leafletId: 'leaflet-old',
            fileFingerprint: legacyFp,
            fileName: 'old-leaflet.pdf'
          }
        ]
      })
    )
    // Pre-upgrade historical ledger written directly on disk without touching .wifran-document-spending-index.json
    fs.writeFileSync(
      path.join(legacyDir, 'gemini-cost-ledger.json'),
      JSON.stringify({
        schemaVersion: 'wifran.gemini_cost_ledger/1.0',
        batchId: legacyBatchId,
        updatedAt: '2026-11-20T00:00:00.000Z',
        pendingReservations: [],
        entries: [
          makeUsageEntry({
            requestId: 'legacy_b1_p1',
            batchId: legacyBatchId,
            leafletId: 'leaflet-old',
            measuredCostUsd: 1.40
          })
        ]
      })
    )

    // Simulate an existing index created by a different batch (legacy batch was never opened since upgrade)
    const otherBatchId = 'batch-unrelated-newer'
    const ledgerSvc = new GeminiCostLedgerService(batchesDir)
    ledgerSvc.recordEntry(
      makeUsageEntry({
        requestId: 'other_r1',
        batchId: otherBatchId,
        leafletId: 'leaflet-other',
        documentId: 'doc_other',
        fileFingerprint: 'fp_other',
        measuredCostUsd: 0.10
      })
    )

    // Now reimport old-leaflet.pdf into a fresh batch
    const reimportBatchId = 'batch-reimport-legacy'
    const reimportDir = path.join(batchesDir, reimportBatchId)
    fs.mkdirSync(reimportDir, { recursive: true })
    fs.writeFileSync(
      path.join(reimportDir, 'batch-manifest.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        batchId: reimportBatchId,
        leaflets: [
          {
            leafletId: 'leaflet-new',
            fileFingerprint: legacyFp,
            fileName: 'old-leaflet.pdf'
          }
        ]
      })
    )

    const status = ledgerSvc.getLeafletBudgetStatus({
      batchId: reimportBatchId,
      leafletId: 'leaflet-new',
      fileFingerprint: legacyFp
    })
    expect(status.ledgerIntegrityValid).toBe(true)
    expect(status.measuredUsd).toBeCloseTo(1.40, 6)
    expect(status.remainingUsd).toBeCloseTo(LEAFLET_AI_CAP_USD - 1.40, 6)
  })

  it('10. Reconstructs corrupted document spending index deterministically from historical ledgers, and fails closed if reconstruction or sync fails', () => {
    const fp = 'fp_corrupt_test_' + 'e'.repeat(42)
    const b1Id = 'batch-corrupt-1'
    const b1Dir = path.join(batchesDir, b1Id)
    fs.mkdirSync(b1Dir, { recursive: true })
    fs.writeFileSync(
      path.join(b1Dir, 'batch-manifest.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        batchId: b1Id,
        leaflets: [{ leafletId: 'l1', documentId: 'doc_e', fileFingerprint: fp, fileName: 'e.pdf' }]
      })
    )

    const ledgerSvc = new GeminiCostLedgerService(batchesDir)
    ledgerSvc.recordEntry(
      makeUsageEntry({
        requestId: 'r_e1',
        batchId: b1Id,
        leafletId: 'l1',
        documentId: 'doc_e',
        fileFingerprint: fp,
        measuredCostUsd: 0.90
      })
    )

    const idxPath = path.join(batchesDir, '.wifran-document-spending-index.json')
    expect(fs.existsSync(idxPath)).toBe(true)

    // Case A: Index file corrupted, historical batch ledger intact -> reconstructs deterministically!
    fs.writeFileSync(idxPath, '{corrupted_json', 'utf8')
    const recoveredStatus = ledgerSvc.getLeafletBudgetStatus({
      batchId: 'batch-corrupt-2',
      leafletId: 'l2',
      documentId: 'doc_e',
      fileFingerprint: fp
    })
    expect(recoveredStatus.ledgerIntegrityValid).toBe(true)
    expect(recoveredStatus.measuredUsd).toBeCloseTo(0.90, 6)
    expect(recoveredStatus.remainingUsd).toBeCloseTo(LEAFLET_AI_CAP_USD - 0.90, 6)

    // Case B: Index corrupted AND a batch ledger is corrupted -> blocks paid operations fail-closed!
    fs.writeFileSync(idxPath, '{corrupted_json', 'utf8')
    fs.writeFileSync(path.join(b1Dir, 'gemini-cost-ledger.json'), '{corrupt_ledger', 'utf8')
    const blockedStatus = ledgerSvc.getLeafletBudgetStatus({
      batchId: 'batch-corrupt-2',
      leafletId: 'l2',
      documentId: 'doc_e',
      fileFingerprint: fp
    })
    expect(blockedStatus.ledgerIntegrityValid).toBe(false)
    expect(blockedStatus.remainingUsd).toBe(0)
    expect(blockedStatus.exhausted).toBe(true)

    const blockedReserve = ledgerSvc.reserveLeafletBudget({
      batchId: 'batch-corrupt-2',
      leafletId: 'l2',
      documentId: 'doc_e',
      fileFingerprint: fp,
      estimatedCostUsd: 0.05,
      operationName: 'should_block_corrupt_index'
    })
    expect(blockedReserve.allowed).toBe(false)
    expect(blockedReserve.blockedBy).toBe('ledger_corrupt')

    // Case C: Sync write failure when .wifran-document-spending-index.json cannot be written (directory at idxPath) -> blocks paid dispatch!
    const syncFailDir = path.join(tmpRoot, 'sync-fail-batches')
    fs.mkdirSync(syncFailDir, { recursive: true })
    fs.mkdirSync(path.join(syncFailDir, '.wifran-document-spending-index.json'), { recursive: true })
    const failLedgerSvc = new GeminiCostLedgerService(syncFailDir)
    const failReserve = failLedgerSvc.reserveLeafletBudget({
      batchId: 'batch-sync-fail',
      leafletId: 'l1',
      estimatedCostUsd: 0.05,
      operationName: 'should_fail_closed_on_sync_error'
    })
    expect(failReserve.allowed).toBe(false)
    expect(failReserve.blockedBy).toBe('ledger_corrupt')
  })
})
