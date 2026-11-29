// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MultiPdfSelector } from '../MultiPdfSelector'
import { UnifiedBatchPreview } from '../UnifiedBatchPreview'
import { ProductMatchingReview } from '../ProductMatchingReview'
import { ExtractionCostSummaryCard } from '../ExtractionCostSummaryCard'
import { ImportPage } from '../../../pages/ImportPage'
import type { BatchManifest, UnifiedBatchOffer, UnifiedBatchSummary } from '../../../../../shared/types/batchExtraction'
import type { BatchExtractionCostSummary } from '../../../../../shared/types/costAccounting'
import type { MatchingRunManifest } from '../../../../../shared/types/catalogMatching'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function buildMinimalCostSummary(): BatchExtractionCostSummary {
  return {
    schemaVersion: 'wifran.gemini_cost_summary/1.0',
    batchId: 'batch-danube-test',
    latestRunId: 'run-danube-test',
    totalMeasuredCostUsd: 0.03985087,
    categoryBreakdown: {
      b1_full_page: 0.02546212,
      b2_selective_crop: 0.00842325,
      b2_routine_crop: 0,
      hydrogen_high_recovery: 0.00842325,
      catalog_matching: 0.00596550,
      metadata_discovery: 0,
      other_gemini: 0
    },
    failedAndRetriedInformational: { callsCount: 0, measuredCostUsd: 0, unknownCostCallsCount: 0 },
    pagesAttempted: 1,
    pagesCompleted: 1,
    offersExtracted: 12,
    totalApiCalls: 4,
    cacheHitCallsCount: 0,
    failedOrRetriedApiCalls: 0,
    unknownCostRequestsCount: 0,
    hasUnconfirmedCosts: false,
    totalInputTokens: 5000,
    totalOutputTokens: 1200,
    totalThinkingTokens: 800,
    totalCachedInputTokens: 0,
    avgCostPerExtractedOfferUsd: 0.0033,
    avgCostPerCompletedPageUsd: 0.0399,
    priorSessionsCostUsd: 0,
    latestSessionCostUsd: 0.03985087,
    maxAuthorizedSpendingUsd: 0.2567,
    overallBudgetRemainingUsd: 0.21684913,
    overallBudgetReservedOrUncertainUsd: 0,
    overallPreventedRequestsCount: 1,
    overallBudgetExhausted: false,
    auxiliaryAiBudgetUsd: 0.1,
    auxiliaryAiSpentUsd: 0.00842325,
    auxiliaryAiReservedOrUncertainUsd: 0,
    auxiliaryAiRemainingUsd: 0.09157675,
    auxiliaryAiPreventedRequestsCount: 0,
    auxiliaryAiBudgetExhausted: false,
    auxiliaryAiLedgerIntegrityValid: true,
    matchingAiBudgetUsd: 0.5,
    matchingAiSpentUsd: 0.0059655,
    matchingAiReservedOrUncertainUsd: 0,
    matchingAiRemainingUsd: 0.4940345,
    matchingAiPreventedRequestsCount: 0,
    matchingAiBudgetExhausted: false,
    lastCapStopReason: 'OVERALL_BUDGET_CAP_REACHED ($0.0500)',
    unallocatedSharedOrFailedCostUsd: 0,
    perLeaflet: [],
    perPage: [],
    measurementNote: 'Calculated locally from API-reported token usage.',
    updatedAt: '2026-11-26T21:20:00Z'
  }
}

describe('WIFRAN — Final Streamlined Workflow & 3-Tier Budget UI Acceptance (§10.1 & §10.2)', () => {
  it('MultiPdfSelector discloses 3-tier caps under single Overall Cap without silently adding $0.60', () => {
    const onStart = vi.fn()
    render(
      <MultiPdfSelector
        onStartExtraction={onStart}
        isExtracting={false}
        selectedFiles={[
          {
            name: 'danube-page8.pdf',
            path: 'F:\\Leaflets\\danube.pdf',
            sizeBytes: 2048,
            extension: '.pdf',
            pageCount: 118,
            pageSelectionMode: 'specific',
            pageSelectionInput: '8',
            selectedPages: [8]
          }
        ]}
        onFilesChange={vi.fn()}
      />
    )

    expect(screen.getByText(/\$0\.10 aux sub-cap/i)).toBeInTheDocument()
    expect(screen.getByText(/\$0\.50 matching sub-cap/i)).toBeInTheDocument()
    expect(screen.getByText(/never added on top/i)).toBeInTheDocument()

    const budgetInput = screen.getByLabelText(/Maximum Authorized Spending Cap/i) as HTMLInputElement
    expect(Number(budgetInput.value)).toBeLessThan(0.6)
  })

  it('ExtractionCostSummaryCard shows Overall, Auxiliary ($0.10), Product Matching ($0.50), and stop reason cleanly', () => {
    render(<ExtractionCostSummaryCard costSummary={buildMinimalCostSummary()} batchStatus="completed" />)

    expect(screen.getByText(/Overall Batch Spending Cap/i)).toBeInTheDocument()
    expect(screen.getAllByText(/\$0\.2567 USD/).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText(/\$0\.2168 USD/)).toBeInTheDocument()
    expect(screen.getByText(/Auxiliary AI Budget \(Subset of Total API Cost\)/i)).toBeInTheDocument()
    expect(screen.getByText(/\$0\.0916 USD/)).toBeInTheDocument()
    expect(screen.getByText(/Product Matching Budget \(Separate \$0\.50 Sub-Cap\)/i)).toBeInTheDocument()
    expect(screen.getByText(/\$0\.4940 USD/)).toBeInTheDocument()
    expect(screen.getByText(/Latest Cap Stop Reason: OVERALL_BUDGET_CAP_REACHED/i)).toBeInTheDocument()
  })

  it('Step 3 UnifiedBatchPreview houses Matching controls ($0 deterministic refresh + one-click resume) while Step 4 is pure pre-publication with zero matching controls/dialogs', async () => {
    const startMatchingMock = vi.fn(async () => matchingManifest)
    const refreshDetMock = vi.fn(async () => matchingManifest)
    const retryFailedMock = vi.fn(async () => matchingManifest)
    const preflightPublishMock = vi.fn(async () => ({
      success: true,
      preflightOnly: true,
      targetProjectRef: 'swratbmclahjyekouned',
      confirmationToken: 'tok-1',
      preflight: {
        ready: true,
        totalOffersToPublish: 1,
        reconciliationSummary: { newCount: 1, alreadyPublishedCount: 0, updateCandidateCount: 0, duplicateConflictCount: 0, entries: [] }
      }
    }))

    const offers: UnifiedBatchOffer[] = [
      {
        batchOfferKey: 'b:l1:8:o1',
        batchId: 'b-step34',
        leafletId: 'l1',
        sourceFileName: 'danube.pdf',
        sourcePdfPath: 'danube.pdf',
        sourcePage: 8,
        sourceOfferId: 'o1',
        supermarketId: 'sm-danube',
        supermarketName: 'Danube',
        supermarketNameAr: 'الدانوب',
        locationScope: 'national',
        locationLabel: 'National',
        cityId: null,
        regionId: null,
        offerStartDate: '2026-11-25',
        offerEndDate: '2026-12-05',
        metadataVerified: true,
        metadataStatus: 'operator_verified',
        brand: 'Sunny',
        brandEn: 'Sunny',
        brandAr: 'صني',
        titleEn: 'Sunny Sunflower Oil 1.5L',
        titleAr: 'زيت صني 1.5 لتر',
        sizeOrWeight: '1.5L',
        each_size_value: 1.5,
        each_size_unit: 'L',
        inner_pack_count: 1,
        sale_unit_type: 'piece',
        total_content_value: 1.5,
        total_content_unit: 'L',
        free_units_text: null,
        customer_limit: null,
        promoPrice: 9.95,
        originalPrice: 18.95,
        discountPercent: 47,
        promoNotes: null,
        productThumbCropPath: null,
        offerCardCropPath: null,
        status: 'ready_for_publication',
        confidence: 'high'
      }
    ]

    const matchingManifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      batchId: 'b-step34',
      runId: 'r1',
      createdAt: '2026-11-26T21:15:30Z',
      updatedAt: '2026-11-26T21:20:00Z',
      status: 'stopped_budget_cap',
      matchingDatabaseContext: 'PRODUCTION_UI',
      model: 'gemini-4-hydrogen',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      totals: {
        totalExtractedOffers: 1,
        uniqueIdentitiesCount: 1,
        cacheMatchesCount: 0,
        deterministicMatchesCount: 0,
        geminiEvaluatedCount: 0,
        proposedExistingCount: 0,
        proposedTemporaryCount: 0,
        unresolvedCount: 1,
        validationWarningsCount: 0,
        actualCostUsd: 0.0059,
        estimatedCostUsd: 0.01,
        geminiRequestsCount: 2,
        inputTokens: 1000,
        outputTokens: 100,
        thinkingTokens: 50,
        pendingRequestsCount: 2
      },
      proposals: {
        'b:l1:8:o1': {
          batchOfferKey: 'b:l1:8:o1',
          sourceOfferId: 'o1',
          sourcePage: 8,
          leafletId: 'l1',
          supermarketName: 'Danube',
          decision: 'unresolved',
          matchedProductId: null,
          temporaryId: null,
          confidence: 'low',
          matchMethod: 'deterministic',
          validationIssues: [],
          operatorDecision: 'proposed',
          updatedAt: '2026-11-26T21:20:00Z'
        }
      },
      temporaryProducts: {},
      brandSummaries: {},
      requests: {
        req_pending_1: {
          requestKey: 'req_pending_1',
          batchId: 'b-step34',
          runId: 'r1',
          brandKey: 'sunny',
          brandName: 'Sunny',
          chunkIndex: 2,
          totalChunksInBrand: 2,
          chunkSize: 10,
          identityKeys: ['id1'],
          sourceOfferKeys: ['b:l1:8:o1'],
          sourceIds: ['o1'],
          requestConfig: { model: 'gemini-4-hydrogen', thinkingLevel: 'MEDIUM', executionTier: 'flex', location: 'global', timeoutMs: 120000 },
          executionStatus: 'pending',
          attemptCount: 0,
          attempts: [],
          startedAt: null,
          finishedAt: null,
          error: null,
          usageMetadata: null,
          estimatedCostUsd: 0.0165,
          responseArtifactRef: null,
          validated: false
        },
        req_pending_2: {
          requestKey: 'req_pending_2',
          batchId: 'b-step34',
          runId: 'r1',
          brandKey: 'hayat',
          brandName: 'Hayat',
          chunkIndex: 2,
          totalChunksInBrand: 2,
          chunkSize: 10,
          identityKeys: ['id2'],
          sourceOfferKeys: ['b:l1:8:o1'],
          sourceIds: ['o1'],
          requestConfig: { model: 'gemini-4-hydrogen', thinkingLevel: 'MEDIUM', executionTier: 'flex', location: 'global', timeoutMs: 120000 },
          executionStatus: 'pending',
          attemptCount: 0,
          attempts: [],
          startedAt: null,
          finishedAt: null,
          error: null,
          usageMetadata: null,
          estimatedCostUsd: 0.0165,
          responseArtifactRef: null,
          validated: false
        }
      },
      stoppedReason: 'OVERALL_BUDGET_CAP_REACHED'
    }

    const summary: UnifiedBatchSummary = {
      batchId: 'b-step34',
      status: 'completed',
      createdAt: '2026-11-26T21:15:30Z',
      updatedAt: '2026-11-26T21:20:00Z',
      totals: { totalPdfs: 1, completedPdfs: 1, failedPdfs: 0, cancelledPdfs: 0, totalPages: 1, pagesProcessed: 1, totalOffers: 1, totalCostUsd: 0.0398 },
      costSummary: buildMinimalCostSummary(),
      leaflets: [],
      supermarketsRepresented: ['Danube'],
      totalOffers: 1
    }

    ;(window as any).wifranExtractor = {
      batch: {
        getSummary: vi.fn(async () => summary),
        getUnifiedOffers: vi.fn(async () => offers)
      },
      matching: {
        getStatus: vi.fn(async () => matchingManifest),
        getRetryFailedSummary: vi.fn(async () => null),
        onProgress: vi.fn(() => () => {}),
        start: startMatchingMock,
        retryFailedOnly: retryFailedMock,
        refreshDeterministic: refreshDetMock,
        publishApproved: preflightPublishMock,
        cancelPublishConfirmation: vi.fn(async () => ({ invalidated: true }))
      }
    }

    render(<UnifiedBatchPreview batchId="b-step34" onBack={vi.fn()} />)

    // Historical / normal mount in Step 3 MUST NOT trigger paid matching silently
    await screen.findByText(/Step 3B — Automatic Product Matching/i)
    expect(startMatchingMock).not.toHaveBeenCalled()

    // $0 deterministic refresh works cleanly
    fireEvent.click(screen.getByRole('button', { name: /Refresh Deterministic Matches \(\$0\)/i }))
    await waitFor(() => expect(refreshDetMock).toHaveBeenCalledWith('b-step34'))

    // One-click Resume Pending Matching in Step 3 (ZERO budget modal dialog!)
    fireEvent.click(screen.getByRole('button', { name: /Resume Pending Matching \(2\)/i }))
    await waitFor(() =>
      expect(startMatchingMock).toHaveBeenCalledWith(
        expect.objectContaining({
          batchId: 'b-step34',
          mode: 'resume',
          approvedByOperator: true
        })
      )
    )

    cleanup()

    // Step 4 ProductMatchingReview must contain ZERO matching controls/dialogs and trigger ZERO AI calls
    startMatchingMock.mockClear()
    render(<ProductMatchingReview batchId="b-step34" offers={offers} onBack={vi.fn()} />)
    await screen.findByText(/Step 4 — Pre-Publication Review & Publication/i)
    expect(screen.queryByRole('button', { name: /Match Products/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Resume Pending/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Retry Failed Only/i })).not.toBeInTheDocument()
    expect(startMatchingMock).not.toHaveBeenCalled()

    // Read-only preflight -> Confirm Publication dialog -> Cancel = zero non-preflight calls
    fireEvent.click(screen.getByRole('button', { name: /Publish 1 Ready Offers/i }))
    await screen.findByRole('dialog', { name: /Confirm Publication/i })
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/i }))
    expect(preflightPublishMock).toHaveBeenCalledTimes(1)
    expect(preflightPublishMock).toHaveBeenCalledWith(expect.objectContaining({ preflightOnly: true }))
  })

  it('ImportPage auto-advances ONCE from Step 2 to Step 3 for a newly authorized batch and NEVER runs silent paid calls on historical reopen', async () => {
    const newManifest: BatchManifest = {
      schemaVersion: '1.0',
      batchId: 'batch-auto-1',
      createdAt: '2026-11-27T10:00:00Z',
      updatedAt: '2026-11-27T10:01:00Z',
      status: 'completed',
      workspaceDir: 'C:/tmp/b-auto',
      executionMode: 'flex',
      extractionPipelineMode: 'hybrid_v3',
      model: 'gemini-3.8-flash',
      processingStages: { extraction: 'completed', metadata: 'completed', crops: 'completed', matching: 'completed' },
      leaflets: [],
      totals: { totalPdfs: 1, completedPdfs: 1, failedPdfs: 0, cancelledPdfs: 0, totalPages: 1, pagesProcessed: 1, totalOffers: 2, totalCostUsd: 0.02 }
    }

    const startMatchingSpy = vi.fn()
    ;(window as any).wifranExtractor = {
      refData: { getAll: vi.fn(async () => ({ supermarkets: [], regions: [], cities: [] })) },
      app: { getHealth: vi.fn(async () => ({ databaseEnvironment: { context: 'PRODUCTION_UI' } })) },
      batch: {
        list: vi.fn(async () => [newManifest]),
        getManifest: vi.fn(async () => newManifest),
        getSummary: vi.fn(async () => ({ ...newManifest, supermarketsRepresented: [], totalOffers: 2 })),
        getUnifiedOffers: vi.fn(async () => []),
        create: vi.fn(async () => newManifest),
        start: vi.fn(async () => newManifest),
        setActiveSession: vi.fn(async () => {}),
        onProgress: vi.fn(() => () => {})
      },
      matching: {
        getStatus: vi.fn(async () => null),
        getRetryFailedSummary: vi.fn(async () => null),
        onProgress: vi.fn(() => () => {}),
        start: startMatchingSpy
      }
    }

    render(<ImportPage />)
    fireEvent.click(await screen.findByRole('button', { name: /Review & Verify/i }))
    await screen.findByText(/Step 3 — Matching & Consolidated Review/i)
    expect(startMatchingSpy).not.toHaveBeenCalled()
  })
})
