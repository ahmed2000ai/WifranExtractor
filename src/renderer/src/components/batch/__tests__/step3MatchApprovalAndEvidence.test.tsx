// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { UnifiedBatchPreview } from '../UnifiedBatchPreview'
import { CatalogMatchingWorkspace } from '../CatalogMatchingWorkspace'
import type { UnifiedBatchOffer, UnifiedBatchSummary } from '../../../../../shared/types/batchExtraction'
import type { MatchingRunManifest } from '../../../../../shared/types/catalogMatching'

const OTHAIM_BATCH_ID = 'batch-2026-12-02T14-42-33-39e8b1'
const NESCAFE_KEY = `${OTHAIM_BATCH_ID}:leaflet-001:60:leaflet-001_p060_009`

function makeNescafeOffer(): UnifiedBatchOffer {
  return {
    batchOfferKey: NESCAFE_KEY,
    batchId: OTHAIM_BATCH_ID,
    leafletId: 'leaflet-001',
    sourceFileName: 'othaim-markets-72810911-jeddah.pdf',
    sourcePdfPath: 'F:\\Leaflets\\othaim.pdf',
    sourcePage: 60,
    sourceOfferId: 'leaflet-001_p060_009',
    supermarketId: 'sm-othaim',
    supermarketName: 'Othaim Markets',
    supermarketNameAr: 'أسواق العثيم',
    locationScope: 'national',
    locationLabel: 'National',
    cityId: null,
    regionId: null,
    offerStartDate: '2026-12-02',
    offerEndDate: '2026-12-08',
    metadataVerified: true,
    metadataStatus: 'auto_accepted',
    brand: 'Nescafe',
    brandEn: 'Nescafe',
    brandAr: 'نسكافيه',
    variantOrFlavor: 'Classic',
    titleAr: 'قهوة نسكافيه كلاسيك 190 جم',
    titleEn: 'Nescafé Classic Coffee 190g',
    sizeOrWeight: '190 g',
    each_size_value: 190,
    each_size_unit: 'g',
    inner_pack_count: 1,
    sale_unit_type: 'piece',
    total_content_value: 190,
    total_content_unit: 'g',
    free_units_text: null,
    customer_limit: null,
    promoPrice: 24.95,
    originalPrice: 34.95,
    discountPercent: 29,
    promoNotes: null,
    productThumbCropPath: 'F:\\Crops\\nescafe_thumb.webp',
    offerCardCropPath: 'F:\\Crops\\nescafe_card.webp',
    originalPageImagePath: 'F:\\Pages\\page.60.png',
    status: 'ready_for_publication',
    confidence: 'high'
  }
}

function makeUnresolvedOffer(): UnifiedBatchOffer {
  return {
    ...makeNescafeOffer(),
    batchOfferKey: `${OTHAIM_BATCH_ID}:leaflet-001:12:leaflet-001_p012_002`,
    sourcePage: 12,
    sourceOfferId: 'leaflet-001_p012_002',
    brand: 'Almarai',
    brandEn: 'Almarai',
    brandAr: 'المراعي',
    titleAr: 'زبدة المراعي 200 جم',
    titleEn: 'Almarai Butter 200g',
    each_size_value: 200,
    each_size_unit: 'g',
    promoPrice: 9.95,
    productThumbCropPath: 'F:\\Crops\\butter_thumb.webp',
    offerCardCropPath: 'F:\\Crops\\butter_card.webp',
    originalPageImagePath: 'F:\\Pages\\page.12.png'
  }
}

function buildMatchingManifest(nescafeDecision: 'proposed' | 'approved' | 'rejected'): MatchingRunManifest {
  return {
    schemaVersion: '1.0',
    batchId: OTHAIM_BATCH_ID,
    runId: 'run-othaim-test',
    createdAt: '2026-12-02T22:58:23.052Z',
    updatedAt: '2026-12-02T22:58:23.052Z',
    status: 'completed',
    matchingDatabaseContext: 'PRODUCTION_UI',
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'MEDIUM',
    executionMode: 'flex',
    brandSummaries: {},
    totals: {
      totalExtractedOffers: 2,
      uniqueIdentitiesCount: 2,
      cacheMatchesCount: 0,
      deterministicMatchesCount: 1,
      geminiEvaluatedCount: 0,
      proposedExistingCount: 1,
      proposedTemporaryCount: 1,
      unresolvedCount: 1,
      validationWarningsCount: 0,
      actualCostUsd: 0,
      estimatedCostUsd: 0,
      geminiRequestsCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0
    },
    proposals: {
      [NESCAFE_KEY]: {
        batchOfferKey: NESCAFE_KEY,
        sourceOfferId: 'leaflet-001_p060_009',
        sourcePage: 60,
        leafletId: 'leaflet-001',
        supermarketName: 'Othaim Markets',
        decision: 'existing',
        matchedProductId: '113',
        matchedProduct: {
          id: '113',
          brand: 'Nescafe',
          nameAr: 'كلاسيك قهوة',
          nameEn: 'Classic Coffee',
          variant: 'Classic',
          sizeValue: 190,
          sizeUnit: 'g',
          packCount: 1,
          imageUrl: 'https://example.com/nescafe113.webp'
        },
        matchedDatabaseContext: 'PRODUCTION_UI',
        temporaryId: null,
        confidence: 'high',
        matchMethod: 'deterministic',
        validationIssues: [],
        operatorDecision: nescafeDecision,
        updatedAt: '2026-12-02T22:58:23.052Z'
      },
      [`${OTHAIM_BATCH_ID}:leaflet-001:12:leaflet-001_p012_002`]: {
        batchOfferKey: `${OTHAIM_BATCH_ID}:leaflet-001:12:leaflet-001_p012_002`,
        sourceOfferId: 'leaflet-001_p012_002',
        sourcePage: 12,
        leafletId: 'leaflet-001',
        supermarketName: 'Othaim Markets',
        decision: 'unresolved',
        matchedProductId: null,
        matchedProduct: null,
        temporaryId: null,
        confidence: 'low',
        matchMethod: 'deterministic',
        validationIssues: [],
        operatorDecision: 'proposed',
        updatedAt: '2026-12-02T22:58:23.052Z'
      }
    },
    temporaryProducts: {
      temp_1: {
        temporaryId: 'temp_1',
        brandKey: 'almarai',
        brandNameAr: 'المراعي',
        brandNameEn: 'Almarai',
        productNameEn: 'Almarai Butter 200g',
        productNameAr: 'زبدة المراعي 200 جم',
        variantOrFlavor: null,
        fatContent: null,
        saleUnitType: null,
        productForm: null,
        eachSizeValue: 200,
        eachSizeUnit: 'g',
        innerPackCount: 1,
        retailers: ['Othaim Markets'],
        sourceOfferKeys: [`${OTHAIM_BATCH_ID}:leaflet-001:12:leaflet-001_p012_002`],
        sampleThumbCropPath: null,
        validationWarnings: [],
        operatorDecision: 'proposed',
        createdAt: '2026-12-02T22:58:23.052Z',
        updatedAt: '2026-12-02T22:58:23.052Z'
      }
    },
    requests: {},
    requestOrder: [],
    runHistory: []
  }
}

describe('WIFRAN — Step 3 Match Approval Feedback & Evidence Presentation (UI)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  it('1. Renders side-by-side comparison evidence, View Leaflet Page modal, and tab consistency in CatalogMatchingWorkspace', () => {
    const offers = [makeNescafeOffer(), makeUnresolvedOffer()]
    const manifest = buildMatchingManifest('proposed')
    const inspectSpy = vi.fn()

    ;(window as any).wifranExtractor = {
      matching: {
        getStatus: vi.fn().mockResolvedValue(manifest),
        getRetryFailedSummary: vi.fn().mockResolvedValue(null),
        onProgress: vi.fn().mockReturnValue(() => {}),
        saveDecision: vi.fn().mockResolvedValue(buildMatchingManifest('approved'))
      }
    }

    render(
      <CatalogMatchingWorkspace
        batchId={OTHAIM_BATCH_ID}
        offers={offers}
        targetDatabaseContext="PRODUCTION_UI"
        externalManifest={manifest}
        onInspectOffer={inspectSpy}
      />
    )

    // Existing match side-by-side comparison
    expect(screen.getByText('Extracted Offer')).toBeInTheDocument()
    expect(screen.getByText('Existing Catalog Product')).toBeInTheDocument()
    expect(screen.getByText('قهوة نسكافيه كلاسيك 190 جم')).toBeInTheDocument()
    expect(screen.getByText('Nescafé Classic Coffee 190g')).toBeInTheDocument()
    expect(screen.getByText(/Promo: 24\.95 SAR/)).toBeInTheDocument()
    expect(screen.getByText(/othaim-markets-72810911-jeddah\.pdf/)).toBeInTheDocument()
    expect(screen.getByText('p.60')).toBeInTheDocument()
    expect(screen.getByText('Classic Coffee')).toBeInTheDocument()
    expect(screen.getByText('كلاسيك قهوة')).toBeInTheDocument()
    expect(screen.getByText('#113')).toBeInTheDocument()
    expect(screen.getByText(/deterministic \(high\)/)).toBeInTheDocument()

    // View Leaflet Page opens page modal
    fireEvent.click(screen.getByRole('button', { name: /View Leaflet Page/i }))
    expect(screen.getByAltText('Leaflet Page 60')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /✕ Close/i }))

    // Inspect triggers onInspectOffer callback
    fireEvent.click(screen.getByRole('button', { name: 'Inspect' }))
    expect(inspectSpy).toHaveBeenCalledWith(offers[0])

    // New Product Groups tab shows page and crop evidence
    fireEvent.click(screen.getByRole('button', { name: /New Product Groups/i }))
    expect(screen.getByText('p.12')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /View Leaflet Page/i })).toBeInTheDocument()

    // Unresolved Identities tab shows page and crop evidence
    fireEvent.click(screen.getByRole('button', { name: /Unresolved Identities/i }))
    expect(screen.getByText('p.12')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /View Leaflet Page/i })).toBeInTheDocument()
  })

  it('2. Synchronizes individual & bulk approval between CatalogMatchingWorkspace and UnifiedBatchPreview with clear feedback', async () => {
    const offers = [makeNescafeOffer()]
    let liveManifest = buildMatchingManifest('proposed')

    const summary: UnifiedBatchSummary = {
      batchId: OTHAIM_BATCH_ID,
      status: 'completed_with_errors',
      createdAt: '2026-12-02T14:42:33.000Z',
      updatedAt: '2026-12-02T14:42:33.000Z',
      totals: {
        totalPdfs: 1,
        completedPdfs: 0,
        failedPdfs: 1,
        cancelledPdfs: 0,
        totalPages: 60,
        pagesProcessed: 57,
        totalOffers: 1,
        totalCostUsd: 1.12
      },
      leaflets: [],
      supermarketsRepresented: ['Othaim Markets'],
      totalOffers: 1
    }

    const saveDecisionMock = vi.fn(async (input: any) => {
      liveManifest = buildMatchingManifest(input.decision)
      return liveManifest
    })

    ;(window as any).wifranExtractor = {
      batch: {
        getSummary: vi.fn().mockResolvedValue(summary),
        getUnifiedOffers: vi.fn().mockResolvedValue(offers)
      },
      matching: {
        getStatus: vi.fn(async () => liveManifest),
        getRetryFailedSummary: vi.fn().mockResolvedValue(null),
        onProgress: vi.fn().mockReturnValue(() => {}),
        saveDecision: saveDecisionMock
      },
      db: {
        preflightPublish: vi.fn().mockResolvedValue({ ok: true })
      }
    }

    render(<UnifiedBatchPreview batchId={OTHAIM_BATCH_ID} onBack={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Approve Safe Ready Matches \(1\)/i })).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: /Ready \(1\)/i })).toBeInTheDocument()

    // Click individual Approve inside CatalogMatchingWorkspace
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))

    await waitFor(() => {
      expect(screen.getByText(/Approved and saved: Classic Coffee \(#113\)/i)).toBeInTheDocument()
    })
    // Both panes update cleanly: individual row shows Approved + Change Decision; bulk button becomes All safe matches approved; Ready count unchanged
    expect(screen.getByText('✓ Approved')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Change Decision' })).toBeInTheDocument()
    expect(screen.getByText('✓ All safe matches approved')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Approve Safe Ready Matches/i })).toBeNull()
    expect(screen.getByRole('button', { name: /Ready \(1\)/i })).toBeInTheDocument()

    // Change Decision re-exposes Approve/Reject
    fireEvent.click(screen.getByRole('button', { name: 'Change Decision' }))
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()
  })

  it('3. Bulk approval via Approve Safe Ready Matches (1) updates state, shows confirmation, and hides pending button', async () => {
    const offers = [makeNescafeOffer()]
    let liveManifest = buildMatchingManifest('proposed')

    const summary: UnifiedBatchSummary = {
      batchId: OTHAIM_BATCH_ID,
      status: 'completed_with_errors',
      createdAt: '2026-12-02T14:42:33.000Z',
      updatedAt: '2026-12-02T14:42:33.000Z',
      totals: {
        totalPdfs: 1,
        completedPdfs: 0,
        failedPdfs: 1,
        cancelledPdfs: 0,
        totalPages: 60,
        pagesProcessed: 57,
        totalOffers: 1,
        totalCostUsd: 1.12
      },
      leaflets: [],
      supermarketsRepresented: ['Othaim Markets'],
      totalOffers: 1
    }

    ;(window as any).wifranExtractor = {
      batch: {
        getSummary: vi.fn().mockResolvedValue(summary),
        getUnifiedOffers: vi.fn().mockResolvedValue(offers)
      },
      matching: {
        getStatus: vi.fn(async () => liveManifest),
        getRetryFailedSummary: vi.fn().mockResolvedValue(null),
        onProgress: vi.fn().mockReturnValue(() => {}),
        saveDecision: vi.fn(async (input: any) => {
          liveManifest = buildMatchingManifest(input.decision)
          return liveManifest
        })
      },
      db: {
        preflightPublish: vi.fn().mockResolvedValue({ ok: true })
      }
    }

    render(<UnifiedBatchPreview batchId={OTHAIM_BATCH_ID} onBack={vi.fn()} />)

    const bulkBtn = await screen.findByRole('button', { name: /Approve Safe Ready Matches \(1\)/i })
    fireEvent.click(bulkBtn)

    await waitFor(() => {
      expect(screen.getByText(/Approved 1 safe Ready match and persisted decisions/i)).toBeInTheDocument()
    })
    expect(screen.getByText('✓ All safe matches approved')).toBeInTheDocument()
    expect(screen.getByText('✓ Approved')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Approve Safe Ready Matches/i })).toBeNull()
  })
})
