// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { UnifiedBatchPreview } from '../UnifiedBatchPreview'
import { ProductMatchingReview } from '../ProductMatchingReview'
import type { UnifiedBatchOffer, UnifiedBatchSummary } from '../../../../../shared/types/batchExtraction'
import type { MatchingRunManifest } from '../../../../../shared/types/catalogMatching'
import { WOR_OUTPUT_SCHEMA_VERSION } from '../../../../../shared/types/offerRecoveryV1'

function makeOffer(opts: {
  keySuffix: string
  titleEn: string
  promoPrice: number | null
  quarantineReasons?: string[]
  recoveryOverlayAction?: UnifiedBatchOffer['recoveryOverlayAction']
  recoveryReviewQuestion?: string | null
}): UnifiedBatchOffer {
  const batchOfferKey = `b-wor:l1:5:${opts.keySuffix}`
  return {
    batchOfferKey,
    batchId: 'b-wor',
    leafletId: 'l1',
    sourceDocumentId: 'doc_1',
    sourceFileName: 'panda.pdf',
    sourcePdfPath: 'C:/tmp/panda.pdf',
    sourcePage: 5,
    sourceOfferId: opts.keySuffix,
    sourceOfferAnchor: `anchor_${opts.keySuffix}`,
    supermarketId: 'panda',
    supermarketName: 'Panda',
    locationScope: 'city',
    locationLabel: 'Jeddah',
    cityId: 'jeddah',
    regionId: 'makkah',
    offerStartDate: '2026-12-09',
    offerEndDate: '2026-12-15',
    metadataVerified: true,
    metadataStatus: 'auto_accepted',
    titleEn: opts.titleEn,
    titleAr: opts.titleEn,
    brand: null,
    brandAr: null,
    brandEn: null,
    promoPrice: opts.promoPrice,
    originalPrice: opts.promoPrice ? opts.promoPrice + 5 : null,
    discountPercent: null,
    promoNotes: null,
    sizeOrWeight: '500 g',
    each_size_value: 500,
    each_size_unit: 'g',
    inner_pack_count: 1,
    sale_unit_type: 'pack',
    total_content_value: null,
    total_content_unit: null,
    free_units_text: null,
    bundle_quantity: null,
    customer_limit: null,
    offerCardCropPath: `C:/tmp/${opts.keySuffix}_offer_crop.png`,
    productThumbCropPath: null,
    originalPageImagePath: null,
    conflictCodes: [],
    quarantineReasons: opts.quarantineReasons ?? [],
    blockingErrors: [],
    status: 'extracted',
    confidence: 'high',
    category: 'grocery',
    recoveryOverlayAction: opts.recoveryOverlayAction,
    recoveryReviewQuestion: opts.recoveryReviewQuestion ?? null
  }
}

describe('WOR v1.0 Simplified Step 3 / Step 4 UI & Exception Review', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('renders single authoritative 7-card summary, collapsed advanced costs, WOR export/import & skip states, and concise exception actions', async () => {
    const readyOffer = makeOffer({ keySuffix: 'p005_001', titleEn: 'Ready Rice 5kg', promoPrice: 29.95 })
    const blockedOffer = makeOffer({
      keySuffix: 'p005_002',
      titleEn: 'Conflicting Pasta Pack',
      promoPrice: 12.5,
      quarantineReasons: ['CONTRADICTORY_QUANTITY_FIELDS']
    })
    const nonItemOffer = makeOffer({ keySuffix: 'p005_003', titleEn: 'Promo Banner', promoPrice: null })
    const reviewOffer = makeOffer({
      keySuffix: 'p005_004',
      titleEn: 'Unclear Bottle Size Oil',
      promoPrice: 19.95,
      recoveryOverlayAction: 'review',
      recoveryReviewQuestion: 'Confirm 500ml vs 750ml label?'
    })

    const offers: UnifiedBatchOffer[] = [readyOffer, blockedOffer, nonItemOffer, reviewOffer]

    const manifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      runId: 'run-ui-1',
      batchId: 'b-wor',
      matchingDatabaseContext: 'PRODUCTION_UI',
      status: 'completed',
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:01:00Z',
      wprSessionId: 'wpr-1',
      model: 'product_resolver_v2.0',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      brandSummaries: {},
      totals: {
        totalExtractedOffers: 4,
        proposedExistingCount: 1,
        proposedTemporaryCount: 0,
        unresolvedCount: 1,
        cacheMatchesCount: 1,
        deterministicMatchesCount: 0,
        geminiRequestsCount: 0,
        geminiMatchesCount: 0,
        failedRequestsCount: 0,
        uncertainRequestsCount: 0,
        actualCostUsd: 0,
        estimatedCostUsd: 0
      } as any,
      temporaryProducts: {},
      proposals: {
        [readyOffer.batchOfferKey]: {
          batchOfferKey: readyOffer.batchOfferKey,
          sourceOfferId: 'p005_001',
          sourcePage: 5,
          leafletId: 'l1',
          supermarketName: 'Panda',
          decision: 'existing',
          matchedProductId: '101',
          temporaryId: null,
          confidence: 'high',
          matchMethod: 'deterministic',
          operatorDecision: 'approved',
          validationIssues: [],
          updatedAt: '2026-12-10T00:01:00Z',
          wprResolution: { status: 'mapped', scope: 'single', coverage: 'complete' }
        } as any,
        [nonItemOffer.batchOfferKey]: {
          batchOfferKey: nonItemOffer.batchOfferKey,
          sourceOfferId: 'p005_003',
          sourcePage: 5,
          leafletId: 'l1',
          supermarketName: 'Panda',
          decision: 'unresolved',
          matchedProductId: null,
          temporaryId: null,
          confidence: 'high',
          matchMethod: 'deterministic',
          operatorDecision: 'proposed',
          validationIssues: [],
          updatedAt: '2026-12-10T00:01:00Z',
          wprResolution: { status: 'non_item', autoExcludedNonItem: true }
        } as any
      }
    } as any

    const summary: UnifiedBatchSummary = {
      batchId: 'b-wor',
      status: 'completed',
      createdAt: '2026-12-10T00:00:00Z',
      updatedAt: '2026-12-10T00:01:00Z',
      totals: {
        totalPdfs: 1,
        completedPdfs: 1,
        failedPdfs: 0,
        cancelledPdfs: 0,
        totalPages: 10,
        pagesProcessed: 10,
        totalOffers: 4,
        totalCostUsd: 0.45
      },
      costSummary: {
        schemaVersion: 'wifran.gemini_cost_summary/1.0',
        batchId: 'b-wor',
        latestRunId: null,
        totalMeasuredCostUsd: 0.45,
        leafletCapUsd: 2.5,
        categoryBreakdown: {
          b1_full_page: 0.45,
          b2_selective_crop: 0,
          catalog_matching: 0,
          metadata_discovery: 0,
          other_gemini: 0
        },
        failedAndRetriedInformational: {
          callsCount: 0,
          measuredCostUsd: 0,
          unknownCostCallsCount: 0
        },
        pagesAttempted: 10,
        pagesCompleted: 10,
        offersExtracted: 4,
        totalApiCalls: 1,
        cacheHitCallsCount: 0,
        failedOrRetriedApiCalls: 0,
        unknownCostRequestsCount: 0,
        hasUnconfirmedCosts: false,
        totalInputTokens: 1000,
        totalOutputTokens: 200,
        totalThinkingTokens: 0,
        totalCachedInputTokens: 0,
        avgCostPerExtractedOfferUsd: 0.1125,
        avgCostPerCompletedPageUsd: 0.045,
        priorSessionsCostUsd: 0,
        latestSessionCostUsd: 0.45,
        maxAuthorizedSpendingUsd: null,
        unallocatedSharedOrFailedCostUsd: 0,
        perLeaflet: [],
        perPage: [],
        measurementNote: 'Measured',
        updatedAt: '2026-12-10T00:01:00Z'
      } as any,
      leaflets: [
        {
          leafletId: 'l1',
          fileName: 'panda.pdf',
          filePath: 'C:/tmp/panda.pdf',
          fileSizeBytes: 1024,
          fileFingerprint: 'fp-l1',
          estimatedCostUsd: 0.45,
          workspacePath: 'C:/tmp/ws-l1',
          provenance: 'fresh',
          status: 'completed',
          extractionStatus: 'completed',
          pageCount: 10,
          pagesProcessed: 10,
          failedPageNumbers: [],
          offersCount: 4,
          metadata: {
            supermarketId: 'panda',
            supermarketName: 'Panda',
            locationScope: 'city',
            cityId: 'jeddah',
            regionId: 'makkah',
            offerStartDate: '2026-12-09',
            offerEndDate: '2026-12-15',
            metadataStatus: 'auto_accepted'
          }
        }
      ],
      supermarketsRepresented: ['Panda'],
      totalOffers: 4
    }

    const applyOperatorActionMock = vi.fn(async () => ({ overlay: null }))
    const exportPackageMock = vi.fn(async () => ({
      exported: true,
      skippedNoCandidates: false,
      message: 'Exported 1 recovery candidate',
      exportRecord: {
        recoveryId: 'wor_001',
        candidateCount: 1,
        excludedNonItemCount: 1,
        inputArchiveSha256: 'abc123',
        zipPath: 'wor.zip',
        zipFileName: 'wor.zip',
        exportedAt: '2026-12-10T00:02:00Z',
        status: 'exported',
        candidateIds: [blockedOffer.batchOfferKey],
        snapshot: {
          extraction_session_id: 's1',
          catalog_epoch_id: 'e1',
          reset_generation: 3,
          state_sha256: 'h1'
        }
      },
      session: {
        schemaVersion: 'wifran.offer_recovery.session/1.0',
        batchId: 'b-wor',
        extractionSessionId: 's1',
        databaseContext: 'PRODUCTION_UI',
        exports: [],
        imports: [],
        activeRecoveryId: 'wor_001',
        candidateSelectionCount: 1,
        skippedNoCandidates: false,
        updatedAt: '2026-12-10T00:02:00Z'
      }
    }))

    ;(window as any).wifranExtractor = {
      batch: {
        getSummary: vi.fn().mockResolvedValue(summary),
        getUnifiedOffers: vi.fn().mockResolvedValue(offers)
      },
      matching: {
        getStatus: vi.fn().mockResolvedValue(manifest),
        getRetryFailedSummary: vi.fn().mockResolvedValue(null),
        onProgress: vi.fn().mockReturnValue(() => {}),
        onPublicationProgress: vi.fn().mockReturnValue(() => {}),
        publishApproved: vi.fn().mockResolvedValue({
          ready: true,
          blockingReasons: [],
          reconciliationSummary: { entries: [] },
          schemaReport: { projectRef: 'swratbmclahjyekouned' },
          totalOffersToPublish: 1
        })
      },
      productResolution: {
        getSession: vi.fn().mockResolvedValue({
          schemaVersion: 'wifran.wpr_session/2.0',
          extractionSessionId: 'ext-wor-ui-1',
          batchId: 'b-wor',
          databaseContext: 'PRODUCTION_UI',
          resetGeneration: 3,
          catalogEpochId: 'e1',
          createdAt: '2026-12-10T00:00:00Z',
          updatedAt: '2026-12-10T00:01:00Z',
          totalExtractedOffers: 4,
          totalEligibleOffers: 4,
          excludedOffers: [],
          batches: [
            {
              resBatchId: 'b-wor_wpr_b01',
              extractionSessionId: 'ext-wor-ui-1',
              parentBatchId: 'b-wor',
              batchIndex: 1,
              totalBatches: 1,
              batchVersion: 1,
              sourceLeaflets: [{ batch_id: 'b-wor', leaflet_id: 'l1' }],
              inputArchiveSha256: 'abc123def4567890',
              status: 'reconciled',
              offerCount: 4,
              expectedOfferIds: offers.map((o) => o.batchOfferKey),
              uniqueIdByOfferKey: Object.fromEntries(offers.map((o) => [o.batchOfferKey, o.sourceOfferId])),
              offerKeyByUniqueId: Object.fromEntries(offers.map((o) => [o.sourceOfferId, o.batchOfferKey])),
              validationResult: { validatedOfferIds: offers.map((o) => o.batchOfferKey), productBearingCount: 1, nonItemPromotionsCount: 1, unidentifiedCount: 0, publicationReadyCount: 2, exceptionalReviewCount: 0, newProductsProposedCount: 0, warnings: [] }
            }
          ],
          completenessGate: {
            allBatchesValidated: true,
            allBatchesReconciled: true,
            idSetCoverageVerified: true,
            reconciliationComplete: true,
            outstandingBatchesCount: 0,
            outstandingOffersCount: 0,
            validatedOffersCount: 4,
            totalEligibleOffers: 4,
            missingOfferIds: [],
            duplicateOfferIds: [],
            extraUnexpectedIds: [],
            canProceedToMatching: true,
            blockingReasons: []
          },
          reconciliation: {
            reconciledAt: '2026-12-10T00:01:00Z',
            totalReconciledOffers: 4,
            decisionsByOfferKey: Object.fromEntries(
              offers.map((o) => [
                o.batchOfferKey,
                {
                  batchOfferKey: o.batchOfferKey,
                  resolutionStatus: o.sourceOfferId === 'p005_003' ? 'non_item' : 'mapped'
                }
              ])
            )
          }
        })
      },
      offerRecovery: {
        getSession: vi.fn().mockResolvedValue({
          schemaVersion: 'wifran.offer_recovery.session/1.0',
          batchId: 'b-wor',
          extractionSessionId: 's1',
          databaseContext: 'PRODUCTION_UI',
          exports: [],
          imports: [],
          activeRecoveryId: null,
          candidateSelectionCount: 1,
          skippedNoCandidates: false,
          updatedAt: '2026-12-10T00:00:00Z'
        }),
        getOverlay: vi.fn().mockResolvedValue(null),
        exportPackage: exportPackageMock,
        previewImport: vi.fn().mockResolvedValue({
          canceled: false,
          fileName: 'out.json',
          rawJsonText: JSON.stringify({ schema_version: WOR_OUTPUT_SCHEMA_VERSION }),
          preview: {
            valid: true,
            outcome: 'ready_to_import',
            recoveryId: 'wor_001',
            errors: [],
            warnings: [],
            counts: {
              decisionsTotal: 1,
              keepCount: 0,
              correctCount: 1,
              splitParentsCount: 0,
              splitChildrenCreatedCount: 0,
              excludeCount: 0,
              reviewCount: 0,
              newProductsAcceptedCount: 0,
              reusedCatalogRefsCount: 0
            },
            candidatePreviews: []
          }
        }),
        importResult: vi.fn().mockResolvedValue({
          outcome: 'accepted',
          recoveryId: 'wor_001',
          importOperationId: 'imp-1',
          errors: [],
          warnings: [],
          counts: {
            decisionsTotal: 1,
            keepCount: 0,
            correctCount: 1,
            splitParentsCount: 0,
            splitChildrenCreatedCount: 0,
            excludeCount: 0,
            reviewCount: 0,
            newProductsAcceptedCount: 0,
            reusedCatalogRefsCount: 0
          },
          session: null,
          overlay: null
        }),
        applyOperatorAction: applyOperatorActionMock
      }
    }

    render(<UnifiedBatchPreview batchId="b-wor" onBack={vi.fn()} />)

    // Verify authoritative summary renders in Step 3
    const summaryStrip = await screen.findByTestId('step3-authoritative-summary')
    expect(summaryStrip).toHaveTextContent('Total Effective')
    expect(summaryStrip).toHaveTextContent('Ready')
    expect(summaryStrip).toHaveTextContent('Needs Review')
    expect(summaryStrip).toHaveTextContent('Excluded')

    // Cost diagnostics stay collapsed by default
    const costDetails = screen.getByText(/Advanced: Extraction Costs/i).closest('details')
    expect(costDetails).not.toHaveAttribute('open')

    // WOR Export ZIP control works cleanly
    const exportBtn = await screen.findByRole('button', { name: /Export WOR Input ZIP/i })
    fireEvent.click(exportBtn)
    await waitFor(() => expect(exportPackageMock).toHaveBeenCalledTimes(1))

    // Switch to concise Exceptions tab -> shows reviewOffer + blockedOffer cleanly with Approve/Correct/Defer/Discard
    fireEvent.click(screen.getByRole('button', { name: /Exceptions \(2\)/i }))
    expect(await screen.findByText('Confirm 500ml vs 750ml label?')).toBeInTheDocument()

    // Edit price on review exception and click Correct
    const priceInput = screen.getByLabelText('Offer Price p005_004')
    fireEvent.change(priceInput, { target: { value: '21.50' } })
    const correctBtns = screen.getAllByRole('button', { name: 'Correct' })
    fireEvent.click(correctBtns[1])
    await waitFor(() => {
      expect(applyOperatorActionMock).toHaveBeenCalledWith(
        expect.objectContaining({
          batchId: 'b-wor',
          batchOfferKey: reviewOffer.batchOfferKey,
          action: 'correct',
          patch: expect.objectContaining({ promoPrice: 21.5 })
        })
      )
    })

    // Render Step 4 (ProductMatchingReview) and verify matching authoritative 7-card summary + collapsed WPR advanced details
    cleanup()
    render(<ProductMatchingReview batchId="b-wor" offers={offers} onBack={vi.fn()} />)
    const step4Strip = await screen.findByTestId('step4-authoritative-summary')
    expect(step4Strip).toHaveTextContent('Total Effective')
    expect(step4Strip).toHaveTextContent('Excluded')
    const advMatching = screen.getByText(/Advanced: Matching Statistics/i).closest('details')
    expect(advMatching).not.toHaveAttribute('open')
  })
})
