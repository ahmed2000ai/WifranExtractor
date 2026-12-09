// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UnifiedBatchOffer, UnifiedBatchSummary } from '../../../../../shared/types/batchExtraction'
import type { MatchingRunManifest } from '../../../../../shared/types/catalogMatching'
import {
  WPR_OUTPUT_SCHEMA_VERSION,
  WPR_TAXONOMY_SHA256,
  WPR_TAXONOMY_VERSION,
  type WprResolutionSessionState
} from '../../../../../shared/types/productResolutionV2'
import { UnifiedBatchPreview } from '../UnifiedBatchPreview'

function makeOffer(overrides: Partial<UnifiedBatchOffer>): UnifiedBatchOffer {
  return {
    batchOfferKey: 'batch-ui-01:lf-1:1:lf1_001',
    batchId: 'batch-ui-01',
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
    offerStartDate: '2026-12-01',
    offerEndDate: '2026-12-20',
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

describe('WPR-006A Section 13E UI Workflow, Multi-File Import Ordering, Publication Gating & Restart Recovery', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('auto-exports <=800 batches across leaflets, disables Publish while incomplete, rejects invalid JSON, accepts reverse-order multi-file drop, reconciles, and persists across restart', async () => {
    const batchId = 'batch-ui-01'
    const offers: UnifiedBatchOffer[] = [
      makeOffer({
        batchOfferKey: `${batchId}:lf-1:1:lf1_001`,
        leafletId: 'lf-1',
        sourceOfferId: 'lf1_001',
        titleAr: 'حليب المراعي',
        titleEn: 'Almarai Milk 1L'
      }),
      makeOffer({
        batchOfferKey: `${batchId}:lf-1:1:lf1_002`,
        leafletId: 'lf-1',
        sourceOfferId: 'lf1_002',
        titleAr: 'عرض قسيمة شرائية',
        titleEn: 'Win 50 SAR Voucher Banner',
        brand: null,
        brandEn: null,
        brandAr: null,
        promoPrice: 50,
        originalPrice: 100,
        discountPercent: 50
      }),
      makeOffer({
        batchOfferKey: `${batchId}:lf-2:2:lf2_001`,
        leafletId: 'lf-2',
        sourceFileName: 'carrefour.pdf',
        sourcePdfPath: 'carrefour.pdf',
        sourcePage: 2,
        sourceOfferId: 'lf2_001',
        supermarketId: 'sm-crf',
        supermarketName: 'Carrefour',
        supermarketNameAr: 'كارفور',
        titleAr: 'نسكافيه كلاسيك 190 جم',
        titleEn: 'Nescafe Classic Coffee 190g',
        brand: 'Nescafe',
        brandEn: 'Nescafe',
        brandAr: 'نسكافيه',
        sizeOrWeight: '190 g',
        each_size_value: 190,
        each_size_unit: 'g',
        total_content_value: 190,
        total_content_unit: 'g',
        promoPrice: 24.95,
        originalPrice: 34.95,
        discountPercent: 29
      }),
      makeOffer({
        batchOfferKey: `${batchId}:lf-2:2:lf2_002`,
        leafletId: 'lf-2',
        sourceFileName: 'carrefour.pdf',
        sourcePdfPath: 'carrefour.pdf',
        sourcePage: 2,
        sourceOfferId: 'lf2_002',
        supermarketId: 'sm-crf',
        supermarketName: 'Carrefour',
        supermarketNameAr: 'كارفور',
        titleAr: 'قهوة نسكافيه كلاسيك 190 جم',
        titleEn: 'Nescafe Classic Coffee 190g',
        brand: 'Nescafe',
        brandEn: 'Nescafe',
        brandAr: 'نسكافيه',
        sizeOrWeight: '190 g',
        each_size_value: 190,
        each_size_unit: 'g',
        total_content_value: 190,
        total_content_unit: 'g',
        promoPrice: 23.95,
        originalPrice: 34.95,
        discountPercent: 31
      })
    ]

    const summary: UnifiedBatchSummary = {
      batchId,
      status: 'completed',
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:05:00.000Z',
      totals: {
        totalPdfs: 2,
        completedPdfs: 2,
        failedPdfs: 0,
        cancelledPdfs: 0,
        totalPages: 2,
        pagesProcessed: 2,
        totalOffers: 4,
        totalCostUsd: 0.08
      },
      supermarketsRepresented: ['Othaim Markets', 'Carrefour'],
      totalOffers: 4,
      approvedScope: {
        hybridV3Authorized: true,
        hybridV3LiveAuthorized: true,
        totalTargetPages: 2,
        pagesByLeafletId: { 'lf-1': [1], 'lf-2': [2] },
        targetDatabaseContext: 'DEVELOPMENT_TEST',
        authorizedAt: '2026-12-01T10:00:00.000Z'
      },
      leaflets: [
        {
          leafletId: 'lf-1',
          fileName: 'othaim.pdf',
          filePath: 'othaim.pdf',
          fileSizeBytes: 1024,
          fileFingerprint: 'fp-1',
          pageCount: 1,
          pagesProcessed: 1,
          offersCount: 2,
          estimatedCostUsd: 0.04,
          status: 'completed',
          provenance: 'fresh',
          workspacePath: 'ws/lf-1',
          metadata: {
            supermarketId: 'sm-othaim',
            supermarketName: 'Othaim Markets',
            supermarketNameAr: 'أسواق العثيم',
            offerStartDate: '2026-12-01',
            offerEndDate: '2026-12-20',
            locationScope: 'national',
            locationLabel: 'National'
          }
        },
        {
          leafletId: 'lf-2',
          fileName: 'carrefour.pdf',
          filePath: 'carrefour.pdf',
          fileSizeBytes: 1024,
          fileFingerprint: 'fp-2',
          pageCount: 1,
          pagesProcessed: 1,
          offersCount: 2,
          estimatedCostUsd: 0.04,
          status: 'completed',
          provenance: 'fresh',
          workspacePath: 'ws/lf-2',
          metadata: {
            supermarketId: 'sm-crf',
            supermarketName: 'Carrefour',
            supermarketNameAr: 'كارفور',
            offerStartDate: '2026-12-01',
            offerEndDate: '2026-12-20',
            locationScope: 'national',
            locationLabel: 'National'
          }
        }
      ]
    }

    // Simulated persisted disk session & manifest reflecting exact WprResolutionSessionState contract
    let persistedSession: WprResolutionSessionState | null = null
    let persistedManifest: MatchingRunManifest | null = null

    const buildSession = (importedIds: Set<string>, reconciled: boolean): WprResolutionSessionState => {
      const b1Imported = importedIds.has(`${batchId}_wpr_b01`)
      const b2Imported = importedIds.has(`${batchId}_wpr_b02`)
      const valOffers = (b1Imported ? 2 : 0) + (b2Imported ? 2 : 0)
      const valBatches = (b1Imported ? 1 : 0) + (b2Imported ? 1 : 0)
      return {
        schemaVersion: 'wifran.wpr_session/2.0',
        extractionSessionId: 'sess-ui-01',
        batchId,
        databaseContext: 'DEVELOPMENT_TEST',
        createdAt: '2026-12-01T10:05:00.000Z',
        updatedAt: '2026-12-01T10:06:00.000Z',
        totalExtractedOffers: 4,
        totalEligibleOffers: 4,
        excludedOffers: [],
        batches: [
          {
            resBatchId: `${batchId}_wpr_b01`,
            extractionSessionId: 'sess-ui-01',
            parentBatchId: batchId,
            batchIndex: 1,
            totalBatches: 2,
            batchVersion: 1,
            zipFileName: `${batchId}_wpr_b01.zip`,
            zipPath: `C:\\batches\\${batchId}_wpr_b01.zip`,
            offerCount: 2,
            expectedOfferIds: ['uid-1', 'uid-2'],
            offerKeyByUniqueId: { 'uid-1': offers[0].batchOfferKey, 'uid-2': offers[1].batchOfferKey },
            uniqueIdByOfferKey: { [offers[0].batchOfferKey]: 'uid-1', [offers[1].batchOfferKey]: 'uid-2' },
            sourceLeaflets: [{ batch_id: batchId, leaflet_id: 'lf-1', retailer: 'Othaim Markets', offer_count: 2 }],
            inputArchiveSha256: 'sha256b1aaaabbbbccccdddd',
            taxonomySha256: WPR_TAXONOMY_SHA256,
            normalizedOffersSha256: 'normb1',
            catalogSha256: 'cat1',
            catalogSnapshotSha256: 'snap1',
            catalogProductIds: [],
            status: reconciled ? 'reconciled' : b1Imported ? 'imported' : 'exported',
            exportedAt: '2026-12-01T10:05:00.000Z',
            importedAt: b1Imported ? '2026-12-01T10:07:00.000Z' : null,
            importedOperationId: b1Imported ? 'op-b1' : null,
            importedResultSha256: b1Imported ? 'res-sha-b1' : null,
            importedFileName: b1Imported ? 'custom_part_a.json' : null,
            validationResult: b1Imported
              ? { valid: true, errors: [], warnings: [], recalculatedSummary: { input_offers: 2, processed_offers: 2 } as any }
              : null
          },
          {
            resBatchId: `${batchId}_wpr_b02`,
            extractionSessionId: 'sess-ui-01',
            parentBatchId: batchId,
            batchIndex: 2,
            totalBatches: 2,
            batchVersion: 1,
            zipFileName: `${batchId}_wpr_b02.zip`,
            zipPath: `C:\\batches\\${batchId}_wpr_b02.zip`,
            offerCount: 2,
            expectedOfferIds: ['uid-3', 'uid-4'],
            offerKeyByUniqueId: { 'uid-3': offers[2].batchOfferKey, 'uid-4': offers[3].batchOfferKey },
            uniqueIdByOfferKey: { [offers[2].batchOfferKey]: 'uid-3', [offers[3].batchOfferKey]: 'uid-4' },
            sourceLeaflets: [{ batch_id: batchId, leaflet_id: 'lf-2', retailer: 'Carrefour', offer_count: 2 }],
            inputArchiveSha256: 'sha256b2eeeeffff00001111',
            taxonomySha256: WPR_TAXONOMY_SHA256,
            normalizedOffersSha256: 'normb2',
            catalogSha256: 'cat1',
            catalogSnapshotSha256: 'snap1',
            catalogProductIds: [],
            status: reconciled ? 'reconciled' : b2Imported ? 'imported' : 'exported',
            exportedAt: '2026-12-01T10:05:00.000Z',
            importedAt: b2Imported ? '2026-12-01T10:07:00.000Z' : null,
            importedOperationId: b2Imported ? 'op-b2' : null,
            importedResultSha256: b2Imported ? 'res-sha-b2' : null,
            importedFileName: b2Imported ? 'custom_part_z.json' : null,
            validationResult: b2Imported
              ? { valid: true, errors: [], warnings: [], recalculatedSummary: { input_offers: 2, processed_offers: 2 } as any }
              : null
          }
        ],
        imports: [],
        reconciliation: reconciled
          ? {
              reconciledAt: '2026-12-01T10:07:30.000Z',
              totalReconciledOffers: 4,
              mappedOffersCount: 3,
              nonItemOffersCount: 1,
              unidentifiedOffersCount: 0,
              existingMatchesCount: 0,
              newProductDefinitionsTotal: 2,
              newProductsMergedAcrossBatchesCount: 0,
              newProductsDeduplicatedAgainstDbCount: 0,
              supportedNewProductsCount: 2,
              provisionalNewProductsCount: 0,
              newBrandsStagedCount: 2,
              reusedBrandsCount: 0,
              categoryAssignmentsCount: 0,
              publicationReadyOffersCount: 3,
              exceptionalReviewOffersCount: 1,
              decisionsByOfferKey: {},
              warnings: []
            }
          : null,
        completenessGate: {
          totalExtractedOffers: 4,
          totalEligibleOffers: 4,
          excludedOffersCount: 0,
          totalExportedOffers: 4,
          validatedOffersCount: valOffers,
          outstandingOffersCount: 4 - valOffers,
          totalBatchesCount: 2,
          validatedBatchesCount: valBatches,
          outstandingBatchesCount: 2 - valBatches,
          productBearingOffersCount: reconciled ? 3 : 0,
          nonItemPromotionsCount: reconciled ? 1 : 0,
          unidentifiedOffersCount: 0,
          publicationReadyOffersCount: reconciled ? 3 : 0,
          exceptionalReviewOffersCount: reconciled ? 1 : 0,
          allBatchesValidated: valBatches === 2,
          reconciliationComplete: reconciled,
          canContinueToPublication: valBatches === 2 && reconciled,
          blockingReasons: valBatches < 2 ? ['OUTSTANDING_BATCHES_REMAIN'] : []
        }
      }
    }

    const importedSet = new Set<string>()
    const downloadAllSpy = vi.fn().mockResolvedValue({ canceled: false, savedPaths: ['b1.zip', 'b2.zip'] })

    ;(window as any).wifranExtractor = {
      batch: {
        getSummary: vi.fn().mockResolvedValue(summary),
        getUnifiedOffers: vi.fn().mockResolvedValue(offers)
      },
      matching: {
        getStatus: vi.fn().mockImplementation(async () => persistedManifest),
        getRetryFailedSummary: vi.fn().mockResolvedValue(null),
        onProgress: vi.fn().mockReturnValue(() => {})
      },
      productResolution: {
        getSession: vi.fn().mockImplementation(async () => persistedSession),
        exportBatches: vi.fn().mockImplementation(async () => {
          persistedSession = buildSession(importedSet, false)
          return persistedSession
        }),
        downloadBatchZip: vi.fn().mockResolvedValue({ canceled: false, savedPath: 'b1.zip' }),
        downloadAllZips: downloadAllSpy,
        importJsonFiles: vi.fn().mockImplementation(async ({ files }: any) => {
          const results: any[] = []
          for (const f of files) {
            const parsed = JSON.parse(f.rawJsonText)
            if (parsed.checkpoint_version) {
              results.push({
                fileName: f.fileName,
                outcome: 'rejected',
                resBatchId: null,
                errors: ['CHECKPOINT_REJECTED: Upload final output JSON, not checkpoint.'],
                warnings: []
              })
              continue
            }
            if (parsed.schema_version === WPR_OUTPUT_SCHEMA_VERSION && parsed.batch_id) {
              importedSet.add(parsed.batch_id)
              results.push({
                fileName: f.fileName,
                outcome: 'accepted',
                resBatchId: parsed.batch_id,
                errors: [],
                warnings: []
              })
            }
          }
          persistedSession = buildSession(importedSet, false)
          return { results, session: persistedSession }
        }),
        reconcile: vi.fn().mockImplementation(async () => {
          persistedSession = buildSession(importedSet, true)
          persistedManifest = {
            schemaVersion: '1.0',
            batchId,
            runId: 'wpr-v2-ui',
            status: 'completed',
            model: 'product_resolver_v2.0',
            thinkingLevel: 'MEDIUM',
            executionMode: 'flex',
            matchingDatabaseContext: 'DEVELOPMENT_TEST',
            createdAt: '2026-12-01T10:07:30.000Z',
            updatedAt: '2026-12-01T10:07:30.000Z',
            totals: {
              totalExtractedOffers: 4,
              uniqueIdentitiesCount: 2,
              cacheMatchesCount: 0,
              deterministicMatchesCount: 3,
              geminiEvaluatedCount: 0,
              proposedExistingCount: 0,
              proposedTemporaryCount: 2,
              unresolvedCount: 1,
              validationWarningsCount: 0,
              actualCostUsd: 0,
              estimatedCostUsd: 0,
              geminiRequestsCount: 0,
              inputTokens: 0,
              outputTokens: 0,
              thinkingTokens: 0
            },
            proposals: {},
            temporaryProducts: {},
            brandSummaries: {}
          }
          return {
            session: persistedSession,
            matchingManifest: persistedManifest,
            reconciliation: persistedSession.reconciliation!
          }
        })
      }
    }

    // 1. Mount -> auto-exports 2 resolution batches immediately & disables Publish
    const { unmount } = render(<UnifiedBatchPreview batchId={batchId} onBack={vi.fn()} />)
    await waitFor(() => {
      expect(screen.getByText(`${batchId}_wpr_b01`)).toBeInTheDocument()
      expect(screen.getByText(`${batchId}_wpr_b02`)).toBeInTheDocument()
    })

    expect(screen.getByRole('button', { name: /🚀 Publish .* Ready Offers/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Continue to Exceptional Review/i })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /Download All ZIPs/i }))
    await waitFor(() => expect(downloadAllSpy).toHaveBeenCalledTimes(1))

    // 2. Restart simulation #1: unmount & remount while awaiting import
    unmount()
    const { unmount: unmount2 } = render(<UnifiedBatchPreview batchId={batchId} onBack={vi.fn()} />)
    await waitFor(() => {
      expect(screen.getByText(`${batchId}_wpr_b01`)).toBeInTheDocument()
      expect(screen.getByText(`${batchId}_wpr_b02`)).toBeInTheDocument()
    })

    const makeFile = (name: string, content: string) => ({ name, text: async () => content })

    // 3. Reject checkpoint JSON via file input
    const fileInput = screen.getByTestId('wpr-json-file-input') as HTMLInputElement
    fireEvent.change(fileInput, {
      target: {
        files: [makeFile('wpr_checkpoint.json', JSON.stringify({ checkpoint_version: 'wpr.catalog_checkpoint/2.0' }))]
      }
    })
    await waitFor(() => {
      expect(screen.getByText(/CHECKPOINT_REJECTED/i)).toBeInTheDocument()
    })

    // 4. Reverse-order drag-and-drop (Batch 2 then Batch 1) -> matched by JSON batch_id -> auto-reconciles!
    const dropzone = screen.getByTestId('wpr-json-dropzone')
    fireEvent.drop(dropzone, {
      dataTransfer: {
        files: [
          makeFile(
            'custom_part_z.json',
            JSON.stringify({ schema_version: WPR_OUTPUT_SCHEMA_VERSION, taxonomy_version: WPR_TAXONOMY_VERSION, batch_id: `${batchId}_wpr_b02` })
          ),
          makeFile(
            'custom_part_a.json',
            JSON.stringify({ schema_version: WPR_OUTPUT_SCHEMA_VERSION, taxonomy_version: WPR_TAXONOMY_VERSION, batch_id: `${batchId}_wpr_b01` })
          )
        ]
      }
    })

    await waitFor(() => {
      expect(screen.getByText(/All Product Resolution batches validated & reconciled/i)).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: /Continue to Exceptional Review/i })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: /🚀 Publish .* Ready Offers/i })).not.toBeDisabled()

    // 5. Restart simulation #2: reconciled state restored cleanly
    unmount2()
    render(<UnifiedBatchPreview batchId={batchId} onBack={vi.fn()} />)
    await waitFor(() => {
      expect(screen.getByText(/All Product Resolution batches validated & reconciled/i)).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: /🚀 Publish .* Ready Offers/i })).not.toBeDisabled()
  })
})
