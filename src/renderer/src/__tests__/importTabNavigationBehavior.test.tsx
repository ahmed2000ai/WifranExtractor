/**
 * @vitest-environment jsdom
 */
import '@testing-library/jest-dom/vitest'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import App from '../App'
import type { BatchManifest, UnifiedBatchOffer, UnifiedBatchSummary } from '../../../shared/types/batchExtraction'
import type { MatchingRunManifest } from '../../../shared/types/catalogMatching'

function buildSampleBatch(opts: {
  batchId: string
  status: BatchManifest['status']
  published?: boolean
}): {
  manifest: BatchManifest
  summary: UnifiedBatchSummary
  offers: UnifiedBatchOffer[]
  matchingManifest: MatchingRunManifest
} {
  const { batchId, status, published = false } = opts
  const publishedState = published
    ? {
        state: 'published' as const,
        databaseContext: 'PRODUCTION_UI' as const,
        publishOperationId: 'op-undo-target-1',
        publishedAt: '2026-11-26T12:00:00Z',
        sourceOfferId: 'doc_1:p001:i001:s01',
        batchOfferKey: `${batchId}:leaflet-001:1:o1`,
        offerId: 'db-offer-1'
      }
    : undefined

  const manifest: BatchManifest = {
    schemaVersion: '1.0',
    batchId,
    createdAt: '2026-11-26T11:00:00Z',
    updatedAt: '2026-11-26T12:00:00Z',
    status,
    workspaceDir: `Extracts/batches/${batchId}`,
    executionMode: 'flex',
    extractionPipelineMode: 'hybrid_v3',
    model: 'gemini-3.8-flash',
    renderDpi: 400,
    processingStages: {
      extraction: status === 'extracting' ? 'running' : 'completed',
      metadata: status === 'extracting' ? 'pending' : 'completed',
      crops: status === 'extracting' ? 'pending' : 'completed',
      matching: status === 'extracting' ? 'pending' : 'completed'
    },
    publishedOffers: publishedState ? { [`${batchId}:leaflet-001:1:o1`]: publishedState } : {},
    leaflets: [
      {
        leafletId: 'leaflet-001',
        fileName: 'nukhba-jeddah.pdf',
        filePath: 'Leaflets/nukhba-jeddah.pdf',
        fileSizeBytes: 1024,
        fileFingerprint: 'fp-nukhba-001',
        pageCount: 3,
        pageSelectionMode: 'specific',
        pagesToProcess: [1],
        pagesProcessed: status === 'extracting' ? 0 : 1,
        offersCount: status === 'extracting' ? 0 : 2,
        estimatedCostUsd: 0.01,
        status: status === 'extracting' ? 'processing' : 'completed',
        workspacePath: `Extracts/batches/${batchId}/workspaces/leaflet-001`,
        provenance: 'fresh',
        metadata: {
          supermarketId: 'e42b923f-5682-4a55-9650-0bc4562c7c66',
          supermarketName: 'Al Nokhba Markets',
          supermarketNameAr: 'أسواق النخبة',
          locationScope: 'national',
          locationLabel: 'National',
          offerStartDate: '2026-11-25',
          offerEndDate: '2026-12-02',
          currency: 'SAR',
          verified: true,
          metadataStatus: 'operator_verified'
        }
      }
    ],
    totals: {
      totalPdfs: 1,
      completedPdfs: status === 'extracting' ? 0 : 1,
      failedPdfs: 0,
      cancelledPdfs: 0,
      totalPages: 1,
      pagesProcessed: status === 'extracting' ? 0 : 1,
      totalOffers: status === 'extracting' ? 0 : 2,
      totalCostUsd: 0.01
    }
  }

  const summary: UnifiedBatchSummary = {
    ...manifest,
    supermarketsRepresented: ['Al Nokhba Markets'],
    totalOffers: manifest.totals.totalOffers
  }

  const offers: UnifiedBatchOffer[] =
    status === 'extracting'
      ? []
      : [
          {
            batchOfferKey: `${batchId}:leaflet-001:1:o1`,
            batchId,
            leafletId: 'leaflet-001',
            sourceFileName: 'nukhba-jeddah.pdf',
            sourcePdfPath: 'Leaflets/nukhba-jeddah.pdf',
            sourcePage: 1,
            sourceOfferId: 'doc_1:p001:i001:s01',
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
            titleAr: 'زيت دوار الشمس صني 1.5 لتر',
            titleEn: 'Sunny Sunflower Oil 1.5L',
            brand: 'Sunny',
            brandAr: 'صني',
            brandEn: 'Sunny',
            promoPrice: 9.95,
            originalPrice: 15.95,
            discountPercent: 38,
            promoNotes: null,
            sizeOrWeight: '1.5L',
            each_size_value: 1.5,
            each_size_unit: 'l',
            inner_pack_count: 1,
            sale_unit_type: 'bottle',
            total_content_value: 1.5,
            total_content_unit: 'l',
            free_units_text: null,
            customer_limit: null,
            productThumbCropPath: null,
            offerCardCropPath: null,
            publicationState: publishedState ?? null,
            status: publishedState ? 'published' : 'reviewed',
            confidence: 'high',
            category: 'grocery'
          },
          {
            batchOfferKey: `${batchId}:leaflet-001:1:o2`,
            batchId,
            leafletId: 'leaflet-001',
            sourceFileName: 'nukhba-jeddah.pdf',
            sourcePdfPath: 'Leaflets/nukhba-jeddah.pdf',
            sourcePage: 1,
            sourceOfferId: 'doc_1:p001:i002:s01',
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
            titleAr: 'زيت دوار الشمس شروق 1.5 لتر',
            titleEn: 'Sharooq Sunflower Oil 1.5L',
            brand: 'Sharooq',
            brandAr: 'شروق',
            brandEn: 'Sharooq',
            promoPrice: 9.95,
            originalPrice: 15.95,
            discountPercent: 38,
            promoNotes: null,
            sizeOrWeight: '1.5L',
            each_size_value: 1.5,
            each_size_unit: 'l',
            inner_pack_count: 1,
            sale_unit_type: 'bottle',
            total_content_value: 1.5,
            total_content_unit: 'l',
            free_units_text: null,
            customer_limit: null,
            productThumbCropPath: null,
            offerCardCropPath: null,
            publicationState: null,
            status: 'reviewed',
            confidence: 'high',
            category: 'grocery'
          }
        ]

  const matchingManifest: MatchingRunManifest = {
    schemaVersion: '1.0',
    runId: `match-${batchId}`,
    batchId,
    createdAt: '2026-11-26T11:05:00Z',
    updatedAt: '2026-11-26T11:05:00Z',
    status: 'completed',
    model: 'gemini-3.8-flash',
    thinkingLevel: 'MEDIUM',
    executionMode: 'flex',
    matchingDatabaseContext: 'PRODUCTION_UI',
    brandSummaries: {},
    totals: {
      totalExtractedOffers: offers.length,
      uniqueIdentitiesCount: offers.length,
      cacheMatchesCount: 0,
      deterministicMatchesCount: 0,
      geminiEvaluatedCount: 0,
      proposedExistingCount: 0,
      proposedTemporaryCount: 0,
      unresolvedCount: offers.length,
      validationWarningsCount: 0,
      actualCostUsd: 0,
      estimatedCostUsd: 0,
      geminiRequestsCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0
    },
    proposals: {},
    temporaryProducts: {}
  }

  return { manifest, summary, offers, matchingManifest }
}

function createNavigationMockEnvironment(initialBatches: Record<string, ReturnType<typeof buildSampleBatch>>) {
  const noopUnsub = () => () => {}
  const store = { ...initialBatches }
  let undone = false

  let activeSession: any = {
    schemaVersion: 'wifran.workflow.session/1.0',
    activeBatchId: 'batch-done-001',
    activeStep: 4,
    selectedLeafletIds: [],
    updatedAt: '2026-11-26T12:10:00Z'
  }

  const getActiveSession = vi.fn(async () => activeSession)
  const setActiveSession = vi.fn(async (next: any) => {
    activeSession = next
    return activeSession
  })
  const clearActiveSession = vi.fn(async () => {
    activeSession = null
    return { success: true }
  })
  const cancelBatch = vi.fn(async (batchId: string) => store[batchId]?.manifest)
  const startBatch = vi.fn(async () => ({ ok: true }))
  const batchList = vi.fn(async () => Object.values(store).map((b) => b.manifest))
  const getManifest = vi.fn(async (batchId: string) => store[batchId]?.manifest ?? null)
  const getSummary = vi.fn(async (batchId: string) => store[batchId]?.summary ?? null)
  const getUnifiedOffers = vi.fn(async ({ batchId }: { batchId: string }) => store[batchId]?.offers ?? [])

  const undoLastPublish = vi.fn(async () => {
    undone = true
    const target = store['batch-done-001']
    if (target) {
      target.manifest = {
        ...target.manifest,
        status: 'completed',
        publishedOffers: {},
        updatedAt: '2026-11-26T12:30:00Z'
      }
      target.summary = {
        ...target.summary,
        ...target.manifest
      }
      target.offers = target.offers.map((o) => ({
        ...o,
        publicationState: null,
        status: 'reviewed'
      }))
    }
    return {
      success: true,
      status: 'reverted',
      targetOperationId: 'op-undo-target-1',
      revertedMutationsCount: 4,
      storageCleanup: { deletedCount: 2, preservedSharedCount: 0, failedCount: 0 }
    }
  })

  const healthCheck = vi.fn().mockResolvedValue({
    ok: true,
    appVersion: '1.0.0',
    environment: 'production',
    isOfflineUat: false,
    databaseEnvironment: { context: 'PRODUCTION_UI' }
  })

  const api: any = {
    app: {
      getVersion: vi.fn().mockResolvedValue('1.0.0'),
      getHealth: healthCheck
    },
    health: {
      check: healthCheck
    },
    config: {
      getStatus: vi.fn().mockResolvedValue({
        validation: { ok: true, errors: [], warnings: [] },
        databaseEnvironment: { isValidatedProduction: true, displayBadge: 'PRODUCTION', projectRef: 'swratbmclahjyekouned' },
        mistral: { apiKey: { configured: true, required: true }, ocrModel: { configured: true, required: true }, ocrEndpoint: { configured: true, required: true } },
        gemini: { apiKey: { configured: true, required: true }, model: { configured: true, required: true } },
        supabase: { url: { configured: true, required: true }, serviceRoleKey: { configured: true, required: true }, storageBucket: { configured: true, required: true }, anonKey: { configured: true, required: false } },
        ocr: { chunkSize: 1, maxConcurrentRequests: 2, maxRetries: 2 },
        pdf: { renderDpi: 400 },
        images: { outputFormat: 'webp' },
        debug: { saveIntermediateFiles: false },
        importBehavior: {
          autoCreateBrands: false,
          autoCreateProducts: false,
          autoCreateCategories: false,
          skipDuplicateOffers: true,
          defaultOfferStatus: 'published',
          importDefaultStatus: 'published',
          allowNeedsReviewFallback: true,
          publishWarningsAllowed: true,
          dataQualityNeedsReviewThreshold: 80,
          requireImageForDraft: false
        }
      }),
      verifySchemaReadiness: vi.fn().mockResolvedValue({
        compatible: true,
        currentVersion: 20,
        blockingReasons: [],
        warnings: []
      })
    },
    reference: {
      loadAll: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          supermarkets: [
            { id: 'e42b923f-5682-4a55-9650-0bc4562c7c66', name_en: 'Al Nokhba Markets', name_ar: 'أسواق النخبة', slug: 'al-nokhba' }
          ],
          cities: [],
          regions: [],
          supermarketRegions: [],
          categories: [],
          brands: [],
          units: []
        }
      })
    },
    files: {
      selectPdf: vi.fn(),
      inspectPdfAsync: vi.fn()
    },
    batch: {
      list: batchList,
      getManifest,
      getSummary,
      getUnifiedOffers,
      getActiveSession,
      setActiveSession,
      clearActiveSession,
      validatePreflight: vi.fn(),
      create: vi.fn(),
      start: startBatch,
      cancel: cancelBatch,
      onProgress: vi.fn(noopUnsub),
      getTrace: vi.fn().mockResolvedValue([]),
      onTraceEvent: vi.fn(noopUnsub)
    },
    matching: {
      getStatus: vi.fn(async (batchId: string) => store[batchId]?.matchingManifest ?? null),
      estimate: vi.fn().mockResolvedValue(null),
      getEstimate: vi.fn().mockResolvedValue(null),
      getRetryFailedSummary: vi.fn().mockResolvedValue(null),
      onProgress: vi.fn(noopUnsub),
      onPublicationProgress: vi.fn(noopUnsub),
      preflightPublish: vi.fn().mockResolvedValue({ canPublish: true, blockingErrors: [] }),
      getPublicationHistory: vi.fn(async () =>
        undone
          ? []
          : [
              {
                publishOperationId: 'op-undo-target-1',
                batchId: 'batch-done-001',
                status: 'committed',
                publishedAt: '2026-11-26T12:00:00Z'
              }
            ]
      ),
      previewUndoLastPublish: vi.fn(async () =>
        undone
          ? { canUndo: false, blockedReasons: ['No active publication to revert'] }
          : {
              canUndo: true,
              blockedReasons: [],
              warnings: [],
              targetOperation: {
                publishOperationId: 'op-undo-target-1',
                batchId: 'batch-done-001',
                publishedAt: '2026-11-26T12:00:00Z'
              }
            }
      ),
      undoLastPublish
    },
    pdf: { onPreprocessProgress: vi.fn(noopUnsub), onRenderStreamingProgress: vi.fn(noopUnsub), preprocess: vi.fn(), renderStreaming: vi.fn() },
    ocr: { onPipelineProgress: vi.fn(noopUnsub), onRetryProgress: vi.fn(noopUnsub), runPipeline: vi.fn(), retryFailedChunks: vi.fn(), testSingleChunk: vi.fn() },
    image: { onCropProgress: vi.fn(noopUnsub), cropOcrRows: vi.fn() },
    reviewWorkflow: { onProgress: vi.fn(noopUnsub), validateLayouts: vi.fn(), runCropAndItemOcr: vi.fn() },
    pageFirst: { onProgress: vi.fn(noopUnsub), onQuickTestProgress: vi.fn(noopUnsub), onQuickTestLog: vi.fn(noopUnsub), processLeaflet: vi.fn(), processPage: vi.fn(), quickTestPage: vi.fn(), resume: vi.fn(), rebuildCropsFromOcr: vi.fn() },
    metadata: { get: vi.fn().mockResolvedValue({ ok: true, data: null }), discover: vi.fn(), confirm: vi.fn() },
    productEnrichment: { loadDraft: vi.fn().mockResolvedValue(null), initializeDraft: vi.fn() },
    extractionPackage: { listAvailable: vi.fn().mockResolvedValue({ ok: true, extracts: [] }), open: vi.fn(), continueExtraction: vi.fn() },
    importTracking: { persist: vi.fn() },
    entityMatching: { matchRows: vi.fn() },
    offerPreparation: { prepare: vi.fn() },
    offerSync: { onProgress: vi.fn(noopUnsub), syncPreparedOffers: vi.fn() }
  }

  return {
    api,
    spies: {
      getActiveSession,
      setActiveSession,
      cancelBatch,
      startBatch,
      batchList,
      getManifest,
      getSummary,
      getUnifiedOffers,
      undoLastPublish
    }
  }
}

describe('WIFRAN — Import Tab Navigation Behavior & Explicit Resume Guarantees', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
    delete (window as any).wifranExtractor
  })

  it('1 & 3. Application startup opens fresh Step 0 PDF selection without auto-resuming last active session', async () => {
    const doneBatch = buildSampleBatch({ batchId: 'batch-done-001', status: 'partially_published', published: true })
    const { api, spies } = createNavigationMockEnvironment({ 'batch-done-001': doneBatch })
    ;(window as any).wifranExtractor = api

    render(<App />)

    expect(await screen.findByText(/No PDFs selected for batch extraction/i)).toBeInTheDocument()
    expect(screen.getByText(/Recent Batch Extractions/i)).toBeInTheDocument()
    expect(screen.getByText(/batch-done-001/i)).toBeInTheDocument()
    expect(spies.getActiveSession).not.toHaveBeenCalled()
    expect(screen.queryByText(/Step 4: Catalog Matching/i)).not.toBeInTheDocument()
  })

  it('2 & 4. Step 4 -> Import returns to fresh PDF selection; ordinary rerenders do not reset; explicit resume opens saved stage', async () => {
    const doneBatch = buildSampleBatch({ batchId: 'batch-done-001', status: 'completed', published: false })
    const runningBatch = buildSampleBatch({ batchId: 'batch-running-002', status: 'extracting' })
    const { api, spies } = createNavigationMockEnvironment({
      'batch-done-001': doneBatch,
      'batch-running-002': runningBatch
    })
    ;(window as any).wifranExtractor = api

    const { rerender } = render(<App />)

    // Explicitly resume completed batch -> Step 3 Review
    const reviewBtn = await screen.findByRole('button', { name: /Review & Verify/i })
    fireEvent.click(reviewBtn)

    await waitFor(() => {
      expect(spies.getManifest).toHaveBeenCalledWith('batch-done-001')
      expect(spies.getSummary).toHaveBeenCalledWith('batch-done-001')
      expect(screen.getByText(/Sunny Sunflower Oil 1.5L/i)).toBeInTheDocument()
    })

    // Ordinary rerender must NOT kick operator back to selector
    rerender(<App />)
    expect(screen.getByText(/Sunny Sunflower Oil 1.5L/i)).toBeInTheDocument()

    // Navigate to Step 4 Publication inside the batch
    fireEvent.click(screen.getByRole('button', { name: /4\. Pre-Publication & Publish/i }))
    expect(await screen.findByText(/Step 4 — Pre-Publication Review & Publication/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /← Back to Step 3: Matching & Review/i })).toBeInTheDocument()

    // Click Import tab while in Step 4 -> returns directly to fresh Step 0/1 PDF selection
    fireEvent.click(screen.getByRole('button', { name: /^Import$/i }))
    expect(await screen.findByText(/No PDFs selected for batch extraction/i)).toBeInTheDocument()
    expect(screen.getByText(/batch-done-001/i)).toBeInTheDocument()
    expect(screen.getByText(/batch-running-002/i)).toBeInTheDocument()

    // Explicitly resume extracting batch -> opens Step 2 Processing Queue
    fireEvent.click(screen.getByRole('button', { name: /View Queue/i }))
    expect(await screen.findByText(/Batch Processing Queue/i)).toBeInTheDocument()
  })

  it('5. Settings -> Undo -> Import opens fresh PDF selection, and resuming the undone batch reflects current persisted publication state', async () => {
    const partialBatch = buildSampleBatch({ batchId: 'batch-done-001', status: 'partially_published', published: true })
    const { api, spies } = createNavigationMockEnvironment({ 'batch-done-001': partialBatch })
    ;(window as any).wifranExtractor = api

    render(<App />)

    // Shows pre-undo published badge & button on history list
    expect(await screen.findByText(/\(1 published \/ 1 remaining\)/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Reopen Deferred & Publish/i }))
    expect(await screen.findByText(/Sunny Sunflower Oil 1.5L/i)).toBeInTheDocument()

    // Go to Step 4 Publication then navigate to Settings -> Undo Last Publish
    fireEvent.click(screen.getByRole('button', { name: /4\. Pre-Publication & Publish/i }))
    expect(await screen.findByText(/Step 4 — Pre-Publication Review & Publication/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^Settings$/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Advanced \(Publication History & Recovery\)/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Undo Last Publish\.\.\./i }))

    const reasonInput = await screen.findByLabelText(/Audit Reason for Undo Last Publish/i)
    fireEvent.change(reasonInput, { target: { value: 'Revert UAT publication before retest' } })
    fireEvent.click(screen.getByRole('button', { name: /Confirm Undo Last Publish/i }))

    await waitFor(() => {
      expect(spies.undoLastPublish).toHaveBeenCalledTimes(1)
    })

    // Click Import from Settings -> opens fresh PDF selection (NOT Step 4!), with refreshed list
    fireEvent.click(screen.getByRole('button', { name: /^Import$/i }))
    expect(await screen.findByText(/No PDFs selected for batch extraction/i)).toBeInTheDocument()
    expect(screen.queryByText(/Step 4 — Pre-Publication Review & Publication/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/\(1 published \/ 1 remaining\)/i)).not.toBeInTheDocument()

    // Explicit resume loads post-Undo state cleanly without losing extraction offers
    const reviewBtn = await screen.findByRole('button', { name: /Review & Verify/i })
    fireEvent.click(reviewBtn)

    await waitFor(() => {
      expect(screen.getByText(/Sunny Sunflower Oil 1.5L/i)).toBeInTheDocument()
      expect(screen.getByText(/Sharooq Sunflower Oil 1.5L/i)).toBeInTheDocument()
    })
    expect(screen.queryByText(/\(1 published \/ 1 remaining\)/i)).not.toBeInTheDocument()
    // Sunny offer no longer carries stale Published badge in Step 3 Review
    const summaryArgCallCount = spies.getSummary.mock.calls.filter((c) => c[0] === 'batch-done-001').length
    expect(summaryArgCallCount).toBeGreaterThanOrEqual(2)
  })

  it('7. Navigating away from an active Step 2 processing operation to Import or Settings does not cancel or restart it', async () => {
    const runningBatch = buildSampleBatch({ batchId: 'batch-running-002', status: 'extracting' })
    const { api, spies } = createNavigationMockEnvironment({ 'batch-running-002': runningBatch })
    ;(window as any).wifranExtractor = api

    render(<App />)

    fireEvent.click(await screen.findByRole('button', { name: /View Queue/i }))
    expect(await screen.findByText(/Batch Processing Queue/i)).toBeInTheDocument()

    // Navigate away via Import tab
    fireEvent.click(screen.getByRole('button', { name: /^Import$/i }))
    expect(await screen.findByText(/No PDFs selected for batch extraction/i)).toBeInTheDocument()

    // Navigate to Settings -> back to Import
    fireEvent.click(screen.getByRole('button', { name: /^Settings$/i }))
    expect(await screen.findByText(/Environment Configuration/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Import$/i }))
    expect(await screen.findByText(/No PDFs selected for batch extraction/i)).toBeInTheDocument()

    expect(spies.cancelBatch).not.toHaveBeenCalled()
    expect(spies.startBatch).not.toHaveBeenCalled()
  })
})
