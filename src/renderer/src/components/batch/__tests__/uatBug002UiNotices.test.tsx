// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { UnifiedBatchPreview } from '../UnifiedBatchPreview';
import type { UnifiedBatchOffer, UnifiedBatchSummary } from '../../../../../shared/types/batchExtraction';
import type { MatchingRunManifest } from '../../../../../shared/types/catalogMatching';

function makeSummary(): UnifiedBatchSummary {
  return {
    batchId: 'batch-uat002-ui',
    createdAt: '2026-11-24T12:00:00Z',
    updatedAt: '2026-11-24T12:00:00Z',
    status: 'completed',
    supermarketsRepresented: ['Makkah Hypermarket'],
    totalOffers: 2,
    totals: {
      totalPdfs: 1,
      completedPdfs: 1,
      failedPdfs: 0,
      cancelledPdfs: 0,
      totalPages: 1,
      pagesProcessed: 1,
      totalOffers: 2,
      totalCostUsd: 0.04
    },
    leaflets: [
      {
        leafletId: 'leaflet-001',
        fileName: 'makkah-hypermarket.pdf',
        filePath: 'Leaflets/makkah.pdf',
        fileSizeBytes: 1024,
        fileFingerprint: 'fp-ui-002',
        pageCount: 1,
        pagesProcessed: 1,
        offersCount: 2,
        estimatedCostUsd: 0.04,
        status: 'completed',
        workspacePath: 'C:/tmp/ws-ui',
        provenance: 'fresh',
        metadata: {
          supermarketId: 'sm-makkah',
          supermarketName: 'Makkah Hypermarket',
          supermarketNameAr: 'مكة هايبرماركت',
          locationScope: 'national',
          offerStartDate: '2026-11-18',
          offerEndDate: '2026-11-24',
          verified: true,
          metadataStatus: 'operator_verified'
        }
      }
    ]
  };
}

function makeUiOffers(): UnifiedBatchOffer[] {
  return [
    {
      batchOfferKey: 'batch-uat002-ui:leaflet-001:1:blanket_12',
      batchId: 'batch-uat002-ui',
      leafletId: 'leaflet-001',
      sourceFileName: 'makkah-hypermarket.pdf',
      sourcePdfPath: 'Leaflets/makkah.pdf',
      sourcePage: 1,
      sourceOfferId: 'blanket_12',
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
      metadataVerified: true,
      metadataStatus: 'operator_verified',
      assortment_status: 'unsplit_assortment',
      category: 'textiles_home',
      status: 'reviewed',
      confidence: 'high',
      conflictCodes: [],
      quarantineReasons: []
    },
    {
      batchOfferKey: 'batch-uat002-ui:leaflet-001:1:qty_conflict',
      batchId: 'batch-uat002-ui',
      leafletId: 'leaflet-001',
      sourceFileName: 'makkah-hypermarket.pdf',
      sourcePdfPath: 'Leaflets/makkah.pdf',
      sourcePage: 1,
      sourceOfferId: 'qty_conflict',
      supermarketId: 'sm-makkah',
      supermarketName: 'Makkah Hypermarket',
      locationScope: 'national',
      locationLabel: 'National',
      cityId: null,
      regionId: null,
      offerStartDate: '2026-11-18',
      offerEndDate: '2026-11-24',
      titleAr: 'بسكويت ٦×١٠٠ جم',
      titleEn: 'Sandwich Biscuits 6x540g',
      brand: null,
      brandAr: null,
      brandEn: null,
      promoPrice: 12,
      originalPrice: 16,
      discountPercent: 25,
      promoNotes: null,
      sizeOrWeight: '6x540g',
      each_size_value: 540,
      each_size_unit: 'g',
      inner_pack_count: 1,
      sale_unit_type: 'pack',
      total_content_value: 3240,
      total_content_unit: 'g',
      free_units_text: null,
      customer_limit: null,
      productThumbCropPath: null,
      offerCardCropPath: null,
      metadataVerified: true,
      metadataStatus: 'operator_verified',
      status: 'extracted',
      confidence: 'high',
      conflictCodes: ['EN_AR_WEIGHT_VOLUME_CONFLICT'],
      quarantineReasons: ['EN_AR_WEIGHT_VOLUME_CONFLICT']
    }
  ];
}

describe('UAT Bug 002 UI Notice Separation in UnifiedBatchPreview', () => {
  beforeEach(() => {
    const manifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      runId: 'run_ui_002',
      batchId: 'batch-uat002-ui',
      createdAt: '2026-11-24T12:00:00Z',
      updatedAt: '2026-11-24T12:00:00Z',
      status: 'completed',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      totals: {} as any,
      proposals: {
        'batch-uat002-ui:leaflet-001:1:blanket_12': {
          batchOfferKey: 'batch-uat002-ui:leaflet-001:1:blanket_12',
          sourceOfferId: 'blanket_12',
          sourcePage: 1,
          leafletId: 'leaflet-001',
          supermarketName: 'Makkah Hypermarket',
          decision: 'unresolved',
          matchedProductId: null,
          temporaryId: null,
          confidence: 'low',
          matchMethod: 'deterministic',
          validationIssues: [
            { severity: 'info', code: 'UNKNOWN_BRAND', message: 'Brand identity is missing or unknown.' }
          ],
          operatorDecision: 'proposed',
          updatedAt: '2026-11-24T12:00:00Z'
        },
        'batch-uat002-ui:leaflet-001:1:qty_conflict': {
          batchOfferKey: 'batch-uat002-ui:leaflet-001:1:qty_conflict',
          sourceOfferId: 'qty_conflict',
          sourcePage: 1,
          leafletId: 'leaflet-001',
          supermarketName: 'Makkah Hypermarket',
          decision: 'unresolved',
          matchedProductId: null,
          temporaryId: null,
          confidence: 'low',
          matchMethod: 'deterministic',
          validationIssues: [
            { severity: 'info', code: 'UNKNOWN_BRAND', message: 'Brand identity is missing or unknown.' }
          ],
          operatorDecision: 'proposed',
          updatedAt: '2026-11-24T12:00:00Z'
        }
      },
      temporaryProducts: {},
      brandSummaries: {}
    };

    (window as any).wifranExtractor = {
      batch: {
        getSummary: vi.fn().mockResolvedValue(makeSummary()),
        getUnifiedOffers: vi.fn().mockResolvedValue(makeUiOffers()),
        updateLeafletMetadata: vi.fn(),
        discoverMetadataVision: vi.fn()
      },
      matching: {
        getStatus: vi.fn().mockResolvedValue(manifest)
      },
      getAssetDataUrl: vi.fn().mockResolvedValue(null)
    };
  });

  it('renders informational notice (non-red) for Ready unknown-brand blanket and critical red alert only for real quantity conflict', async () => {
    render(<UnifiedBatchPreview batchId="batch-uat002-ui" onBack={vi.fn()} catalogSupermarkets={[]} />);

    await screen.findByText('Trend Super Soft Blanket 160x220 — Assorted');
    expect(screen.getByText(/Brand: Unidentified \(Non-Catalog\)/i)).toBeInTheDocument();
    expect(screen.queryByText(/Missing Identity/i)).not.toBeInTheDocument();

    // Inspect Ready blanket -> info notice (sky), NOT rose critical error
    const inspectButtons = screen.getAllByRole('button', { name: /Inspect/i });
    fireEvent.click(inspectButtons[0]);

    const noticeTitle = await screen.findByText('Non-Catalog Ready Notice');
    expect(noticeTitle.parentElement?.className).toContain('bg-sky-950/40');
    expect(noticeTitle.parentElement?.className).not.toContain('bg-rose-950');

    // Close modal & inspect genuine quantity conflict offer -> critical red Extraction Conflict
    fireEvent.click(screen.getByRole('button', { name: '✕' }));
    const refreshedInspectButtons = screen.getAllByRole('button', { name: /Inspect/i });
    fireEvent.click(refreshedInspectButtons[1]);

    const conflictNodes = await screen.findAllByText('Extraction Conflict');
    const modalConflictHeading = conflictNodes.find((el) => el.tagName === 'DIV');
    expect(modalConflictHeading).toBeDefined();
    expect(modalConflictHeading!.parentElement?.className).toContain('bg-rose-950/60');
  });
});
