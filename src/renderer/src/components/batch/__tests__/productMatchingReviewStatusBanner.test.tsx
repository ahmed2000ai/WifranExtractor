/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { ProductMatchingReview } from '../ProductMatchingReview';

describe('ProductMatchingReview preflight blocked banner styling', () => {
  beforeEach(() => {
    const mockManifest = {
      schemaVersion: '1.0',
      batchId: 'b-ui-err',
      runId: 'r-ui-err',
      matchingDatabaseContext: 'PRODUCTION_UI',
      status: 'completed',
      totals: {
        totalExtractedOffers: 1,
        uniqueIdentitiesCount: 1,
        cacheMatchesCount: 0,
        deterministicMatchesCount: 0,
        geminiEvaluatedCount: 0,
        proposedExistingCount: 0,
        proposedTemporaryCount: 1,
        unresolvedCount: 0,
        validationWarningsCount: 0,
        actualCostUsd: 0,
        estimatedCostUsd: 0,
        geminiRequestsCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0
      },
      proposals: {
        'b-ui-err:lf-1:1:off-1': {
          batchOfferKey: 'b-ui-err:lf-1:1:off-1',
          sourceOfferId: 'off-1',
          decision: 'temporary',
          temporaryId: 't_1',
          confidence: 'high',
          matchMethod: 'deterministic',
          operatorDecision: 'proposed'
        }
      },
      temporaryProducts: {
        t_1: {
          temporaryId: 't_1',
          brandKey: 'brand',
          brandNameEn: 'Brand',
          productNameEn: 'Item',
          eachSizeValue: 1,
          eachSizeUnit: 'pcs',
          innerPackCount: 1,
          operatorDecision: 'proposed',
          sourceOfferKeys: ['b-ui-err:lf-1:1:off-1'],
          retailers: ['Hyper Alwafa']
        }
      },
      brandSummaries: {}
    };
    (window as any).wifranExtractor = {
      matching: {
        getStatus: vi.fn().mockResolvedValue(mockManifest),
        getManifest: vi.fn().mockResolvedValue(mockManifest),
        publishApproved: vi.fn().mockResolvedValue({
          success: false,
          preflightOnly: true,
          message: 'Blocked for test',
          preflight: {
            ready: false,
            blockingReasons: ['PRODUCTION_PUBLICATION_BLOCKED: Missing migration 021.']
          }
        })
      },
      batch: {
        getManifest: vi.fn().mockResolvedValue(null)
      }
    };
  });

  it('renders blocked preflight messages as an error alert (rose) rather than green success styling', async () => {
    render(
      <ProductMatchingReview
        batchId="b-ui-err"
        offers={[
          {
            batchOfferKey: 'b-ui-err:lf-1:1:off-1',
            sourceOfferId: 'off-1',
            leafletId: 'lf-1',
            sourcePage: 1,
            retailer: 'Hyper Alwafa',
            supermarketId: 'sm-1',
            brand: 'Brand',
            titleEn: 'Item',
            titleAr: 'منتج',
            promoPrice: 10,
            originalPrice: 12,
            offerStartDate: '2026-11-25',
            offerEndDate: '2026-12-01',
            locationScope: 'national',
            quarantineReasons: [],
            croppedEvidenceLocalPath: '',
            productThumbLocalPath: ''
          } as any
        ]}
        onBack={() => {}}
      />
    );

    const publishBtn = await screen.findByRole('button', { name: /Publish.*Ready Offers/i });
    fireEvent.click(publishBtn);

    await waitFor(() => {
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(/Preflight BLOCKED/i);
      expect(alert.className).toContain('text-rose-200');
      expect(alert.className).not.toContain('text-emerald-200');
    });
  });
});
