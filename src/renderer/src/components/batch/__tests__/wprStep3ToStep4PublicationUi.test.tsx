// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UnifiedBatchOffer, UnifiedBatchSummary } from '../../../../../shared/types/batchExtraction'
import type { MatchingRunManifest } from '../../../../../shared/types/catalogMatching'
import type { BatchExtractionCostSummary } from '../../../../../shared/types/costAccounting'
import {
  WPR_OUTPUT_SCHEMA_VERSION,
  WPR_TAXONOMY_SHA256,
  WPR_TAXONOMY_VERSION,
  type WprResolutionSessionState
} from '../../../../../shared/types/productResolutionV2'
import { UnifiedBatchPreview } from '../UnifiedBatchPreview'
import { ProductMatchingReview, isSafeWprIdentityOnlyUpdate } from '../ProductMatchingReview'

function makeReusedCostSummary(): BatchExtractionCostSummary {
  return {
    schemaVersion: 'wifran.gemini_cost_summary/1.0',
    batchId: 'batch-wpr-step4-reg',
    latestRunId: null,
    totalMeasuredCostUsd: 0,
    leafletCapUsd: 2.5,
    categoryBreakdown: {
      b1_full_page: 0,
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
    pagesAttempted: 4,
    pagesCompleted: 4,
    offersExtracted: 2,
    totalApiCalls: 0,
    cacheHitCallsCount: 0,
    failedOrRetriedApiCalls: 0,
    unknownCostRequestsCount: 0,
    hasUnconfirmedCosts: false,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalThinkingTokens: 0,
    totalCachedInputTokens: 0,
    avgCostPerExtractedOfferUsd: null,
    avgCostPerCompletedPageUsd: null,
    priorSessionsCostUsd: 2.28954,
    latestSessionCostUsd: 0,
    maxAuthorizedSpendingUsd: null,
    unallocatedSharedOrFailedCostUsd: 0,
    perLeaflet: [],
    perPage: [],
    measurementNote:
      'Reused existing extractions ($0.0000 current-session Gemini API spend; $2.2895 historical prior-session extraction cost preserved separately).',
    updatedAt: '2026-12-07T08:00:00.000Z'
  }
}

function makeOffer(overrides: Partial<UnifiedBatchOffer>): UnifiedBatchOffer {
  return {
    batchOfferKey: 'batch-wpr-step4-reg:lf-1:1:lf1_001',
    batchId: 'batch-wpr-step4-reg',
    leafletId: 'lf-1',
    sourceFileName: 'othaim.pdf',
    sourcePdfPath: 'othaim.pdf',
    sourcePage: 1,
    sourceOfferId: 'lf1_001',
    supermarketId: 'sm-othaim',
    supermarketName: 'Othaim Markets',
    supermarketNameAr: 'أسواق العثيم',
    locationScope: 'national',
    locationLabel: 'National',
    cityId: null,
    regionId: null,
    offerStartDate: '2026-12-02',
    offerEndDate: '2026-12-08',
    currency: 'SAR',
    metadataVerified: true,
    metadataStatus: 'auto_accepted',
    titleAr: 'حليب المراعي',
    titleEn: 'Almarai Milk 1L',
    brand: 'Almarai',
    brandAr: 'المراعي',
    brandEn: 'Almarai',
    variantOrFlavor: null,
    promoPrice: 5.5,
    originalPrice: 7.5,
    discountPercent: 27,
    promoNotes: null,
    sizeOrWeight: '1 L',
    each_size_value: 1000,
    each_size_unit: 'ml',
    inner_pack_count: 1,
    sale_unit_type: 'piece',
    total_content_value: 1000,
    total_content_unit: 'ml',
    free_units_text: null,
    customer_limit: null,
    productThumbCropPath: null,
    offerCardCropPath: 'crop.png',
    originalPageImagePath: 'page.png',
    status: 'ready_for_publication',
    confidence: 'high',
    ...overrides
  }
}

describe('WPR-006B-R1 Step 3 to Step 4 Publication UI & Cost Separation', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('transitions from reconciled Step 3B to Step 4, runs read-only preflight without auto-publishing, renders readiness & cost separation', async () => {
    const batchId = 'batch-wpr-step4-reg'
    const offers: UnifiedBatchOffer[] = [
      makeOffer({
        batchOfferKey: `${batchId}:lf-1:1:lf1_001`,
        leafletId: 'lf-1',
        sourceOfferId: 'lf1_001',
        titleAr: 'حليب المراعي',
        titleEn: 'Almarai Milk 1L'
      }),
      makeOffer({
        batchOfferKey: `${batchId}:lf-2:1:lf2_001`,
        leafletId: 'lf-2',
        sourceFileName: 'carrefour.pdf',
        supermarketId: 'sm-carrefour',
        supermarketName: 'Carrefour',
        supermarketNameAr: 'كارفور',
        sourceOfferId: 'lf2_001',
        titleAr: 'زيت شمس',
        titleEn: 'Shams Sunflower Oil 1.5L'
      })
    ]

    const summary: UnifiedBatchSummary = {
      batchId,
      createdAt: '2026-12-07T07:54:00.000Z',
      updatedAt: '2026-12-07T08:00:00.000Z',
      status: 'completed',
      executionMode: 'flex',
      totalLeaflets: 2,
      totalPages: 4,
      pagesProcessed: 4,
      totalOffers: 2,
      supermarketsRepresented: ['Othaim Markets', 'Carrefour'],
      totals: {
        totalPdfs: 2,
        completedPdfs: 2,
        failedPdfs: 0,
        cancelledPdfs: 0,
        totalPages: 4,
        pagesProcessed: 4,
        totalOffers: 2,
        totalCostUsd: 0
      },
      costSummary: makeReusedCostSummary(),
      leaflets: [
        {
          leafletId: 'lf-1',
          fileName: 'othaim.pdf',
          filePath: 'othaim.pdf',
          fileSizeBytes: 1024,
          fileFingerprint: 'fp-1',
          pageCount: 2,
          pagesProcessed: 2,
          offersCount: 1,
          estimatedCostUsd: 1.12685,
          workspacePath: 'ws-1',
          provenance: 'mixed',
          status: 'completed',
          metadata: {
            supermarketId: 'sm-othaim',
            supermarketName: 'Othaim Markets',
            locationScope: 'national',
            locationLabel: 'National',
            offerStartDate: '2026-12-02',
            offerEndDate: '2026-12-08',
            currency: 'SAR',
            verified: true,
            metadataStatus: 'auto_accepted'
          }
        },
        {
          leafletId: 'lf-2',
          fileName: 'carrefour.pdf',
          filePath: 'carrefour.pdf',
          fileSizeBytes: 1024,
          fileFingerprint: 'fp-2',
          pageCount: 2,
          pagesProcessed: 2,
          offersCount: 1,
          estimatedCostUsd: 1.16269,
          workspacePath: 'ws-2',
          provenance: 'mixed',
          status: 'completed',
          metadata: {
            supermarketId: 'sm-carrefour',
            supermarketName: 'Carrefour',
            locationScope: 'national',
            locationLabel: 'National',
            offerStartDate: '2026-12-02',
            offerEndDate: '2026-12-08',
            currency: 'SAR',
            verified: true,
            metadataStatus: 'auto_accepted'
          }
        }
      ],
      offers
    } as UnifiedBatchSummary

    const reconciledSession: WprResolutionSessionState = {
      schemaVersion: 'wifran.wpr_session/2.0',
      extractionSessionId: 'wpr-sess-001',
      batchId,
      createdAt: '2026-12-07T07:54:00.000Z',
      updatedAt: '2026-12-07T08:00:00.000Z',
      databaseContext: 'PRODUCTION_UI',
      taxonomyVersion: WPR_TAXONOMY_VERSION,
      taxonomySha256: WPR_TAXONOMY_SHA256,
      outputSchemaVersion: WPR_OUTPUT_SCHEMA_VERSION,
      maxOffersPerBatch: 800,
      totalOffers: 2,
      isolatedOfflineTestOnly: false,
      catalogProductCount: 100,
      catalogBrandCount: 25,
      status: 'reconciled',
      excludedOffers: [],
      batches: [
        {
          resBatchId: `${batchId}_wpr_b01`,
          batchIndex: 1,
          totalBatches: 1,
          offerCount: 2,
          sourceLeaflets: [
            { batch_id: batchId, leaflet_id: 'lf-1', retailer: 'Othaim Markets', offer_count: 1 },
            { batch_id: batchId, leaflet_id: 'lf-2', retailer: 'Carrefour', offer_count: 1 }
          ],
          zipFileName: 'batch_01.zip',
          zipPath: 'batch_01.zip',
          inputArchiveSha256: 'abc123def456abc123def456',
          taxonomySha256: WPR_TAXONOMY_SHA256,
          normalizedOffersSha256: 'norm123',
          catalogSha256: 'cat123',
          catalogSnapshotSha256: 'catsnap123',
          catalogProductIds: ['prod-123'],
          status: 'reconciled',
          exportedAt: '2026-12-07T07:55:00.000Z',
          importedAt: '2026-12-07T07:59:00.000Z',
          importedOperationId: 'imp-1',
          importedResultSha256: 'res123',
          importedFileName: 'res_01.json',
          validationResult: {
            valid: true,
            errors: [],
            warnings: []
          }
        }
      ],
      completenessGate: {
        totalExtractedOffers: 2,
        totalEligibleOffers: 2,
        excludedOffersCount: 0,
        totalExportedOffers: 2,
        validatedOffersCount: 2,
        outstandingOffersCount: 0,
        outstandingBatchesCount: 0,
        publicationReadyOffersCount: 2,
        exceptionalReviewOffersCount: 0,
        canContinueToPublication: true,
        blockingReasons: []
      },
      reconciliationSummary: {
        reconciledAt: '2026-12-07T08:00:00.000Z',
        totalReconciledOffers: 2,
        mappedOffersCount: 2,
        nonItemOffersCount: 0,
        unidentifiedOffersCount: 0,
        existingMatchesCount: 1,
        newProductDefinitionsTotal: 1,
        duplicateNewProductsMergedCount: 0
      }
    } as unknown as WprResolutionSessionState

    const reconciledManifest = {
      schemaVersion: '1.0',
      batchId,
      wprSessionId: 'wpr-sess-001',
      runId: 'wpr_run_001',
      status: 'completed',
      model: 'product_resolver_v2.0',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      matchingDatabaseContext: 'PRODUCTION_UI',
      createdAt: '2026-12-07T08:00:00.000Z',
      updatedAt: '2026-12-07T08:00:00.000Z',
      requestOrder: [],
      requests: {},
      proposals: {
        [`${batchId}:lf-1:1:lf1_001`]: {
          batchOfferKey: `${batchId}:lf-1:1:lf1_001`,
          sourceOfferId: 'lf1_001',
          leafletId: 'lf-1',
          sourcePage: 1,
          decision: 'existing',
          matchedProductId: 'prod-123',
          temporaryId: null,
          confidence: 'high',
          validationWarnings: [],
          requiresConfirmation: false,
          operatorDecision: 'approved',
          linkedPermanentProductId: 'prod-123',
          updatedAt: '2026-12-07T08:00:00.000Z'
        } as any,
        [`${batchId}:lf-2:1:lf2_001`]: {
          batchOfferKey: `${batchId}:lf-2:1:lf2_001`,
          sourceOfferId: 'lf2_001',
          leafletId: 'lf-2',
          sourcePage: 1,
          decision: 'temporary',
          matchedProductId: null,
          temporaryId: 'TMP-001',
          confidence: 'high',
          validationWarnings: [],
          requiresConfirmation: false,
          operatorDecision: 'approved',
          linkedPermanentProductId: null,
          updatedAt: '2026-12-07T08:00:00.000Z'
        } as any
      },
      temporaryProducts: {
        'TMP-001': {
          temporaryId: 'TMP-001',
          brandKey: 'shams',
          brandNameAr: 'شمس',
          brandNameEn: 'Shams',
          productNameAr: 'زيت شمس',
          productNameEn: 'Shams Sunflower Oil 1.5L',
          variantOrFlavor: null,
          fatContent: null,
          productForm: null,
          eachSizeValue: 1500,
          eachSizeUnit: 'ml',
          innerPackCount: 1,
          saleUnitType: 'piece',
          sampleThumbCropPath: null,
          validationWarnings: [],
          sourceOfferKeys: [`${batchId}:lf-2:1:lf2_001`],
          retailers: ['Carrefour'],
          operatorDecision: 'approved',
          createdAt: '2026-12-07T08:00:00.000Z',
          updatedAt: '2026-12-07T08:00:00.000Z'
        }
      },
      brandSummaries: {},
      totals: {
        totalExtractedOffers: 2,
        uniqueIdentitiesCount: 2,
        cacheMatchesCount: 0,
        deterministicMatchesCount: 0,
        geminiEvaluatedCount: 0,
        proposedExistingCount: 1,
        proposedTemporaryCount: 1,
        unresolvedCount: 0,
        validationWarningsCount: 0,
        estimatedCostUsd: 0,
        actualCostUsd: 0,
        geminiRequestsCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0
      },
      runHistory: []
    } as unknown as MatchingRunManifest

    const publishApprovedMock = vi.fn(async (input: any) => ({
      success: true,
      targetProjectRef: 'swratbmclahjyekouned',
      confirmationToken: input.preflightOnly ? 'tok-preflight-1' : undefined,
      scopeDigest: 'digest-1',
      preflight: {
        ready: true,
        preflightReady: true,
        totalOffersToPublish: 2,
        existingProductMatchesCount: 1,
        newProductsToCreateCount: 1,
        approvedNonCatalogCount: 0,
        alreadyPublishedOffersCount: 0,
        deferredOffersCount: 0,
        quarantinedOffersCount: 0,
        blockingReasons: [],
        schemaReport: {
          projectRef: 'swratbmclahjyekouned',
          compatible: true
        },
        reconciliationSummary: {
          newCount: 1,
          alreadyPublishedCount: 0,
          updateCandidateCount: 2,
          duplicateConflictCount: 0,
          entries: [
            {
              sourceOfferId: 'lf1_001',
              batchOfferKey: `${batchId}:lf-1:1:lf1_001`,
              classification: 'update_candidate',
              fieldDiffs: [{ field: 'catalog_match_status' }],
              isPotentialCrossProductCollision: false,
              isAmbiguousIdentity: false
            },
            {
              sourceOfferId: 'lf2_001',
              batchOfferKey: `${batchId}:lf-2:1:lf2_001`,
              classification: 'update_candidate',
              fieldDiffs: [
                { field: 'unit_price' },
                { field: 'unit_price_unit' },
                { field: 'catalog_match_status' }
              ],
              isPotentialCrossProductCollision: false,
              isAmbiguousIdentity: false
            }
          ]
        }
      }
    }))

    ;(window as any).wifranExtractor = {
      app: {
        getHealth: vi.fn(async () => ({
          ok: true,
          environment: 'development',
          databaseEnvironment: {
            context: 'PRODUCTION_UI',
            isValidatedProduction: true,
            displayBadge: 'PRODUCTION',
            projectRef: 'swratbmclahjyekouned'
          }
        }))
      },
      batch: {
        getSummary: vi.fn(async () => summary),
        getUnifiedOffers: vi.fn(async () => offers)
      },
      matching: {
        getStatus: vi.fn(async () => reconciledManifest),
        getRetryFailedSummary: vi.fn(async () => null),
        onProgress: vi.fn(() => () => undefined),
        publishApproved: publishApprovedMock,
        cancelPublishConfirmation: vi.fn(async () => ({ success: true })),
        onPublicationProgress: vi.fn(() => () => undefined)
      },
      productResolution: {
        getSession: vi.fn(async () => reconciledSession),
        exportBatches: vi.fn(async () => reconciledSession),
        importJsonFiles: vi.fn(async () => ({ results: [], session: reconciledSession })),
        reconcile: vi.fn(async () => ({ session: reconciledSession }))
      }
    }

    render(<UnifiedBatchPreview batchId={batchId} onBack={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Continue to Exceptional Review & Publish/i })).toBeEnabled()
    })

    fireEvent.click(screen.getByRole('button', { name: /Continue to Exceptional Review & Publish/i }))

    await waitFor(() => {
      expect(screen.getByText(/Step 4 — Pre-Publication Review & Publication/i)).toBeInTheDocument()
    })

    // Safe update auto-authorization triggers synchronized preflight refresh (all read-only preflightOnly: true, 0 commits on navigation)
    await waitFor(() => {
      expect(publishApprovedMock).toHaveBeenCalledTimes(2)
      expect(screen.getByLabelText('Database Preflight Summary')).toBeInTheDocument()
    })
    expect(publishApprovedMock.mock.calls.every((c) => c[0]?.preflightOnly === true)).toBe(true)

    // Verify readiness summary, DB target, preflight result & cost summary inside expandable details
    expect(screen.getByText(/Database Preflight Passed \(Read-Only\)/i)).toBeInTheDocument()
    expect(screen.getByText(/Target DB: Production \(swratbmclahjyekouned\)/i)).toBeInTheDocument()
    expect(screen.getByText('CURRENT SESSION COST: $0.0000 USD')).toBeInTheDocument()
    expect(screen.getByText('Historical Reused Extraction Cost: $2.2895 USD')).toBeInTheDocument()

    // Verify accurate WPR Step 4 labels (no misleading "Cache / Exact Matches")
    expect(screen.getByText('WPR Validated')).toBeInTheDocument()
    expect(screen.getByText('Proposed New Products')).toBeInTheDocument()
    expect(screen.getByText(/Product Resolver v2\.0 reconciliation complete/i)).toBeInTheDocument()
    expect(screen.queryByText('Cache / Exact Matches')).not.toBeInTheDocument()

    // Verify safe WPR identity-only update is auto-authorized (inside collapsed details),
    // while non-null/unknown commercial unit_price diff remains a manual review exception keeping Publish disabled until approved
    const publishBtn = screen.getByRole('button', { name: /Publish to Production \(2 Ready Offers\)/i })
    expect(publishBtn).toBeDisabled()

    const checkboxes = screen.getAllByRole('checkbox')
    expect(checkboxes).toHaveLength(2)
    const manualCheckbox = checkboxes.find((cb) => !cb.hasAttribute('checked') && !(cb as HTMLInputElement).checked) as HTMLInputElement
    const autoCheckbox = checkboxes.find((cb) => (cb as HTMLInputElement).checked) as HTMLInputElement
    expect(autoCheckbox).toBeDefined()
    expect(manualCheckbox).toBeDefined()
    expect(screen.getByText('Auto-Authorized Safe WPR Update')).toBeInTheDocument()
    expect(screen.getByText('Approve Update (Commercial / Review Required)')).toBeInTheDocument()
    expect(screen.getByText(/Genuine Exceptions Requiring Review \(1\)/i)).toBeInTheDocument()
    expect(screen.getAllByText(/Technical IDs & Raw Classification/i)).toHaveLength(2)

    // Approve the manual exception -> triggers automatic synchronized preflight -> enables 1-click Publish
    fireEvent.click(manualCheckbox)
    await waitFor(() => {
      expect(publishApprovedMock).toHaveBeenCalledTimes(3)
      expect(publishBtn).toBeEnabled()
    })
    expect(publishApprovedMock.mock.calls[2][0]).toEqual(
      expect.objectContaining({
        preflightOnly: true,
        approvedUpdateSourceIds: expect.arrayContaining(['lf1_001', 'lf2_001'])
      })
    )

    // 1-click Publish commits directly without a redundant 2nd Confirm Publication dialog
    fireEvent.click(publishBtn)
    await waitFor(() => {
      expect(publishApprovedMock).toHaveBeenCalledTimes(4)
    })
    expect(screen.queryByRole('dialog', { name: /Confirm Publication/i })).not.toBeInTheDocument()
    expect(publishApprovedMock.mock.calls[3][0]).toEqual(
      expect.objectContaining({
        preflightOnly: false,
        operatorAuthorizedProductionPublish: true,
        confirmationToken: 'tok-preflight-1'
      })
    )

    expect(isSafeWprIdentityOnlyUpdate({ classification: 'update_candidate', fieldDiffs: [{ field: 'catalog_match_status' }] })).toBe(true)
    expect(isSafeWprIdentityOnlyUpdate({ classification: 'update_candidate', fieldDiffs: [{ field: 'unit_price' }, { field: 'catalog_match_status' }] })).toBe(false)
    expect(
      isSafeWprIdentityOnlyUpdate({
        classification: 'update_candidate',
        fieldDiffs: [
          { field: 'unit_price', before: null, after: 14.95 },
          { field: 'unit_price_unit', before: null, after: 'SAR/L' }
        ]
      })
    ).toBe(true)
    expect(
      isSafeWprIdentityOnlyUpdate({
        classification: 'update_candidate',
        fieldDiffs: [
          { field: 'unit_price', before: 12.5, after: 14.95 }
        ]
      })
    ).toBe(false)
  })

  it('disables Publish during preflight, auto-authorizes missing unit_price backfill, preserves preflight selectedOfferKeys (preventing STALE_CONFIRMATION_INVALIDATED), and guards against double-clicks & failures', async () => {
    const batchId = 'batch-wpr-r4-single-click'
    const offer1Key = `${batchId}:lf-1:1:lf1_001`
    const offer2Key = `${batchId}:lf-2:1:lf2_001`

    const offers: UnifiedBatchOffer[] = [
      makeOffer({
        batchId,
        batchOfferKey: offer1Key,
        sourceOfferId: 'lf1_001',
        leafletId: 'lf-1',
        supermarketId: 'sm-danube',
        supermarketName: 'Danube',
        supermarketNameAr: 'الدانوب',
        sourceFileName: 'danube_week49.pdf',
        sourcePage: 2,
        titleAr: 'تفاح رويال جالا',
        titleEn: 'Royal Gala Apples 1kg',
        brand: null,
        brandAr: null,
        brandEn: null,
        promoPrice: 9.95,
        originalPrice: 14.95,
        offerStartDate: '2026-12-02',
        offerEndDate: '2026-12-10',
        offerCardCropPath: 'C:/crops/lf1_001.png'
      }),
      makeOffer({
        batchId,
        batchOfferKey: offer2Key,
        sourceOfferId: 'lf2_001',
        leafletId: 'lf-2',
        supermarketId: 'sm-danube',
        supermarketName: 'Danube',
        supermarketNameAr: 'الدانوب',
        sourceFileName: 'danube_week49.pdf',
        sourcePage: 3,
        titleAr: 'زيت زيتون',
        titleEn: 'Olive Oil 1L',
        brand: 'Almarai',
        brandAr: 'المراعي',
        brandEn: 'Almarai',
        promoPrice: 29.95,
        originalPrice: 39.95,
        offerStartDate: '2026-12-02',
        offerEndDate: '2026-12-10',
        offerCardCropPath: 'C:/crops/lf2_001.png'
      })
    ]

    const manifest = {
      schemaVersion: '1.0',
      batchId,
      wprSessionId: 'wpr-sess-r4',
      runId: 'wpr_run_r4',
      status: 'completed',
      model: 'product_resolver_v2.0',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      matchingDatabaseContext: 'PRODUCTION_UI',
      createdAt: '2026-12-07T08:00:00.000Z',
      updatedAt: '2026-12-07T08:00:00.000Z',
      requestOrder: [],
      requests: {},
      proposals: {
        [offer1Key]: {
          batchOfferKey: offer1Key,
          sourceOfferId: 'lf1_001',
          leafletId: 'lf-1',
          sourcePage: 2,
          decision: 'temporary',
          matchedProductId: null,
          temporaryId: 'TMP-SUP-1',
          confidence: 'high',
          validationWarnings: [],
          requiresConfirmation: false,
          operatorDecision: 'approved',
          linkedPermanentProductId: null,
          updatedAt: '2026-12-07T08:00:00.000Z',
          wprResolution: {
            approvedTaxonomyId: 'fresh_produce',
            memberLinks: [{ targetKind: 'new', reconciledTemporaryKey: 'TMP-SUP-1' }]
          }
        },
        [offer2Key]: {
          batchOfferKey: offer2Key,
          sourceOfferId: 'lf2_001',
          leafletId: 'lf-2',
          sourcePage: 3,
          decision: 'existing',
          matchedProductId: '888',
          temporaryId: null,
          confidence: 'high',
          validationWarnings: [],
          requiresConfirmation: false,
          operatorDecision: 'approved',
          linkedPermanentProductId: '888',
          updatedAt: '2026-12-07T08:00:00.000Z',
          wprResolution: {
            approvedTaxonomyId: 'oils',
            memberLinks: [
              { targetKind: 'existing', existingProductId: '888' },
              { targetKind: 'new', reconciledTemporaryKey: 'TMP-PROV-1' }
            ]
          }
        }
      },
      temporaryProducts: {
        'TMP-SUP-1': {
          temporaryId: 'TMP-SUP-1',
          wprIdentityQuality: 'supported',
          brandNameEn: 'Generic',
          productNameEn: 'Royal Gala Apples',
          operatorDecision: 'proposed'
        },
        'TMP-PROV-1': {
          temporaryId: 'TMP-PROV-1',
          wprIdentityQuality: 'provisional',
          brandNameEn: 'Almarai',
          productNameEn: 'Olive Oil Blend',
          operatorDecision: 'proposed'
        }
      },
      brandSummaries: {},
      totals: {
        totalExtractedOffers: 2,
        uniqueIdentitiesCount: 2,
        cacheMatchesCount: 0,
        deterministicMatchesCount: 0,
        geminiEvaluatedCount: 0,
        proposedExistingCount: 1,
        proposedTemporaryCount: 2,
        unresolvedCount: 0,
        validationWarningsCount: 0,
        estimatedCostUsd: 0,
        actualCostUsd: 0,
        geminiRequestsCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0
      },
      runHistory: []
    } as unknown as MatchingRunManifest

    let resolveInitialPreflight!: (val: any) => void
    const deferredInitialPreflight = new Promise((resolve) => {
      resolveInitialPreflight = resolve
    })
    let failFirstCommit = true
    let preflightCallSeq = 0
    const cancelMock = vi.fn(async () => ({ success: true }))

    const makePreflightResponse = (tok: string) => ({
      success: true,
      targetProjectRef: 'swratbmclahjyekouned',
      confirmationToken: tok,
      scopeDigest: `digest-${tok}`,
      preflight: {
        ready: true,
        preflightReady: true,
        totalOffersToPublish: 1,
        existingProductMatchesCount: 1,
        newProductsToCreateCount: 2,
        approvedNonCatalogCount: 0,
        alreadyPublishedOffersCount: 1,
        deferredOffersCount: 0,
        quarantinedOffersCount: 0,
        blockingReasons: [],
        // Note: eligibleOfferKeys excludes already_published offer2Key, exactly like backend preflight!
        eligibleOfferKeys: [offer1Key],
        schemaReport: { projectRef: 'swratbmclahjyekouned', compatible: true },
        reconciliationSummary: {
          newCount: 0,
          alreadyPublishedCount: 1,
          updateCandidateCount: 1,
          duplicateConflictCount: 0,
          entries: [
            {
              sourceOfferId: 'lf1_001',
              batchOfferKey: offer1Key,
              classification: 'update_candidate',
              reason: 'Missing unit price backfilled and resolution provenance added.',
              fieldDiffs: [
                { field: 'unit_price', before: null, after: 9.95 },
                { field: 'unit_price_unit', before: null, after: 'SAR/kg' },
                { field: 'catalog_match_status', before: 'non_catalog', after: 'new_product_proposed' }
              ],
              isPotentialCrossProductCollision: false,
              isAmbiguousIdentity: false
            }
          ]
        }
      }
    })

    const publishApprovedMock = vi.fn(async (input: any) => {
      if (input.preflightOnly) {
        preflightCallSeq++
        if (preflightCallSeq === 1) {
          return deferredInitialPreflight
        }
        return makePreflightResponse(`tok-${preflightCallSeq}`)
      }
      if (failFirstCommit) {
        failFirstCommit = false
        return {
          success: false,
          targetProjectRef: 'swratbmclahjyekouned',
          message: 'STALE_CONFIRMATION_INVALIDATED: Token invalidated during test simulation.'
        }
      }
      return {
        success: true,
        targetProjectRef: 'swratbmclahjyekouned',
        result: {
          success: true,
          transactionOutcome: 'confirmed_commit',
          publishOperationId: 'op-r4-001',
          insertedOffersCount: 0,
          updatedOffersCount: 1,
          unchangedNoopCount: 1,
          createdProductsCount: 2,
          reusedProductsCount: 1,
          publishedNonCatalogOffersCount: 0,
          conflictsCount: 0,
          alreadyPublishedBatchOfferKeys: [offer2Key],
          deferredBatchOfferKeys: [],
          errors: []
        }
      }
    })

    ;(window as any).wifranExtractor = {
      matching: {
        getStatus: vi.fn(async () => manifest),
        onProgress: vi.fn(() => () => undefined),
        publishApproved: publishApprovedMock,
        cancelPublishConfirmation: cancelMock,
        onPublicationProgress: vi.fn(() => () => undefined)
      },
      batch: {
        getSummary: vi.fn(async () => null)
      }
    }

    render(
      <ProductMatchingReview
        batchId={batchId}
        offers={offers}
        costSummary={makeReusedCostSummary()}
        onBack={vi.fn()}
      />
    )

    // 1. While initial read-only preflight is in-flight, Publish button MUST remain disabled!
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Checking Readiness/i })).toBeDisabled()
    })

    // Resolve first preflight -> auto-authorizes missing unit_price backfill -> cancels temp token -> refreshes synchronized preflight
    resolveInitialPreflight(makePreflightResponse('tok-1'))

    await waitFor(() => {
      expect(cancelMock).toHaveBeenCalledWith({ confirmationToken: 'tok-1' })
      expect(screen.getByRole('button', { name: /Publish to Production \(2 Ready Offers\)/i })).toBeEnabled()
    })

    // 2. Verify compact WPR summary breakdowns & zero manual exceptions & collapsed auto-authorized updates
    expect(screen.getByText(/Zero manual exceptions or conflicts require review/i)).toBeInTheDocument()
    expect(screen.getByText(/1 Auto-Authorized Safe Update\(s\)/i)).toBeInTheDocument()
    expect(screen.getByText('New Supported Products:')).toBeInTheDocument()
    expect(screen.getByText('New Provisional Products:')).toBeInTheDocument()
    expect(screen.getByText('Catalog Enrichment Only:')).toBeInTheDocument()

    // 3. Double-click protection + preserved 2-key scope on 1-click commit + rollback failure handling
    const publishBtn = screen.getByRole('button', { name: /Publish to Production \(2 Ready Offers\)/i })
    fireEvent.click(publishBtn)
    fireEvent.click(publishBtn)

    await waitFor(() => {
      expect(screen.getByText(/Status: failed · confirmed_rollback/i)).toBeInTheDocument()
    })
    const commitCallsAfterFirstAttempt = publishApprovedMock.mock.calls.filter((c) => c[0]?.preflightOnly === false)
    expect(commitCallsAfterFirstAttempt).toHaveLength(1)
    expect(commitCallsAfterFirstAttempt[0][0].selectedOfferKeys).toEqual([offer1Key, offer2Key])
    expect(commitCallsAfterFirstAttempt[0][0].confirmationToken).toBe('tok-2')

    // 4. Recover cleanly via Re-check Preflight -> target/scope still valid -> 1-click commit succeeds
    fireEvent.click(screen.getByRole('button', { name: /Re-check Preflight/i }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Publish to Production \(2 Ready Offers\)/i })).toBeEnabled()
    })

    // Switching Target DB invalidates previous token & refreshes preflight before re-enabling
    fireEvent.change(screen.getByLabelText('Publication Target Database'), {
      target: { value: 'DEVELOPMENT_TEST' }
    })
    await waitFor(() => {
      expect(cancelMock).toHaveBeenCalledWith({ confirmationToken: 'tok-3' })
      expect(screen.getByRole('button', { name: /Publish to Dev Test \(2 Ready Offers\)/i })).toBeEnabled()
    })

    // Switch back to PRODUCTION_UI and execute successful 1-click commit
    fireEvent.change(screen.getByLabelText('Publication Target Database'), {
      target: { value: 'PRODUCTION_UI' }
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Publish to Production \(2 Ready Offers\)/i })).toBeEnabled()
    })

    fireEvent.click(screen.getByRole('button', { name: /Publish to Production \(2 Ready Offers\)/i }))
    await waitFor(() => {
      expect(screen.getByText(/Status: committed · confirmed_commit · Op op-r4-001/i)).toBeInTheDocument()
    })
    expect(screen.queryByRole('dialog', { name: /Confirm Publication/i })).not.toBeInTheDocument()
  })
})
