// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { ProductMatchingReview } from '../ProductMatchingReview'
import type { UnifiedBatchOffer } from '../../../../../shared/types/batchExtraction'
import type { MatchingRunManifest } from '../../../../../shared/types/catalogMatching'

describe('WIFRAN — UAT BUG 003: Step 4 Zero-AI Completion Banner & Readiness', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('clearly communicates successful deterministic zero-AI completion without alarming cost styling', async () => {
    const offers: UnifiedBatchOffer[] = [
      {
        batchOfferKey: 'b_ui_003:l1:1:o1',
        batchId: 'b_ui_003',
        leafletId: 'l1',
        sourceFileName: 'makkah.pdf',
        sourcePdfPath: 'makkah.pdf',
        sourcePage: 1,
        sourceOfferId: 'o1',
        supermarketId: 'sm-makkah',
        supermarketName: 'Makkah Hypermarket',
        supermarketNameAr: 'مكه هايبر ماركت',
        locationScope: 'national',
        locationLabel: 'National',
        cityId: null,
        regionId: null,
        offerStartDate: '2024-11-18',
        offerEndDate: '2024-11-24',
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
        confidence: 'high',
        metadataVerified: true,
        metadataStatus: 'operator_verified'
      },
      {
        batchOfferKey: 'b_ui_003:l1:1:o2',
        batchId: 'b_ui_003',
        leafletId: 'l1',
        sourceFileName: 'makkah.pdf',
        sourcePdfPath: 'makkah.pdf',
        sourcePage: 1,
        sourceOfferId: 'o2',
        supermarketId: 'sm-makkah',
        supermarketName: 'Makkah Hypermarket',
        supermarketNameAr: 'مكه هايبر ماركت',
        locationScope: 'national',
        locationLabel: 'National',
        cityId: null,
        regionId: null,
        offerStartDate: '2024-11-18',
        offerEndDate: '2024-11-24',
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
        confidence: 'high',
        metadataVerified: true,
        metadataStatus: 'operator_verified'
      }
    ]

    const manifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      batchId: 'b_ui_003',
      runId: 'run_003',
      createdAt: '2026-11-24T12:00:00Z',
      updatedAt: '2026-11-24T21:03:04Z',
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
        actualCostUsd: 0,
        estimatedCostUsd: 0,
        geminiRequestsCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        completedRequestsCount: 0,
        failedRequestsCount: 0,
        uncertainRequestsCount: 0,
        cancelledRequestsCount: 0,
        pendingRequestsCount: 0
      },
      proposals: {
        'b_ui_003:l1:1:o1': {
          batchOfferKey: 'b_ui_003:l1:1:o1',
          sourceOfferId: 'o1',
          sourcePage: 1,
          leafletId: 'l1',
          supermarketName: 'Makkah Hypermarket',
          decision: 'temporary',
          matchedProductId: null,
          temporaryId: 't_ui_001',
          confidence: 'medium',
          matchMethod: 'deterministic',
          validationIssues: [
            { severity: 'info', code: 'COVERAGE_EXHAUSTIVELY_ABSENT', message: 'Zero products found.' }
          ],
          operatorDecision: 'proposed',
          updatedAt: '2026-11-24T21:03:04Z'
        },
        'b_ui_003:l1:1:o2': {
          batchOfferKey: 'b_ui_003:l1:1:o2',
          sourceOfferId: 'o2',
          sourcePage: 1,
          leafletId: 'l1',
          supermarketName: 'Makkah Hypermarket',
          decision: 'unresolved',
          matchedProductId: null,
          temporaryId: null,
          confidence: 'low',
          matchMethod: 'deterministic',
          validationIssues: [{ severity: 'info', code: 'UNKNOWN_BRAND', message: 'Brand missing.' }],
          operatorDecision: 'proposed',
          updatedAt: '2026-11-24T21:03:04Z'
        }
      },
      temporaryProducts: {
        t_ui_001: {
          temporaryId: 't_ui_001',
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
          sourceOfferKeys: ['b_ui_003:l1:1:o1'],
          retailers: ['Makkah Hypermarket'],
          sampleThumbCropPath: null,
          operatorDecision: 'proposed',
          validationWarnings: [],
          createdAt: '2026-11-24T12:00:00Z',
          updatedAt: '2026-11-24T21:03:04Z'
        }
      },
      brandSummaries: {},
      requests: {},
      requestOrder: []
    }

    ;(window as any).wifranExtractor = {
      batch: {
        getSummary: vi.fn().mockResolvedValue(null)
      },
      matching: {
        getStatus: vi.fn().mockResolvedValue(manifest),
        estimate: vi.fn().mockResolvedValue({
          totalOffers: 2,
          unresolvedUniqueIdentities: 2,
          brandGroupCount: 2,
          approxGeminiRequests: 2,
          estimatedInputTokens: 2680,
          estimatedOutputTokens: 30,
          estimatedThinkingTokens: 600,
          estimatedCostUsd: { min: 0.001, max: 0.002 },
          executionTier: 'flex',
          model: 'gemini-4-hydrogen',
          thinkingLevel: 'MEDIUM'
        }),
        getRetryFailedSummary: vi.fn().mockResolvedValue({
          eligibleCount: 0,
          failedCount: 0,
          uncertainCount: 0,
          cancelledCount: 0,
          completedExcludedCount: 0,
          estimatedRetryInputTokens: 0,
          estimatedRetryOutputTokens: 0,
          estimatedRetryThinkingTokens: 0,
          estimatedRetryCostUsd: { min: 0, max: 0 },
          hasUncertainPreviousAttempts: false,
          uncertainBillingWarning: null,
          failedRequests: []
        }),
        onProgress: vi.fn(() => () => undefined)
      }
    }

    render(<ProductMatchingReview batchId="b_ui_003" offers={offers} onBack={vi.fn()} />)

    await screen.findByText(/Deterministic matching complete — 0 Gemini AI calls required/i)
    expect(screen.getByText('$0 AI Cost')).toBeInTheDocument()
    const costLabel = screen.getByText('$0.0000')
    expect(costLabel.className).toContain('text-emerald-300')
    expect(screen.getByRole('button', { name: /Publish 2 Ready Offers/i })).toBeInTheDocument()
  })
})
