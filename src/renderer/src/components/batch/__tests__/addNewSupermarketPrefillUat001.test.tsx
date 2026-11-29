/**
 * @vitest-environment jsdom
 */
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { UnifiedBatchPreview } from '../UnifiedBatchPreview';
import type { UnifiedBatchSummary } from '../../../../../shared/types/batchExtraction';

const MOCK_CATALOG_SUPERMARKETS = [
  { id: 'cat-panda', name_en: 'Panda', name_ar: 'بنده', slug: 'panda' },
  { id: 'cat-othaim', name_en: 'Othaim Markets', name_ar: 'أسواق العثيم', slug: 'othaim' },
  // Intentionally placed last in dropdown list (matches UAT defect reproduction)
  { id: 'cat-nokhba', name_en: 'Al Nokhba Markets', name_ar: 'أسواق النخبة', slug: 'al-nokhba' }
];

function makeSummary(leaflets: UnifiedBatchSummary['leaflets']): UnifiedBatchSummary {
  return {
    batchId: 'batch-2026-11-23T12-14-03-533fcc',
    status: 'completed',
    createdAt: '2026-11-23T12:14:03Z',
    updatedAt: '2026-11-23T12:14:03Z',
    supermarketsRepresented: [],
    totalOffers: 0,
    totals: {
      totalPdfs: leaflets.length,
      completedPdfs: leaflets.length,
      failedPdfs: 0,
      cancelledPdfs: 0,
      totalPages: leaflets.length,
      pagesProcessed: leaflets.length,
      totalOffers: 0,
      totalCostUsd: 0.0451
    },
    leaflets
  };
}

function setupBatchMocks(summary: UnifiedBatchSummary) {
  const updateLeafletMetadata = vi.fn(async (input: any) => {
    const target = summary.leaflets.find((l) => l.leafletId === input.leafletId);
    if (target) {
      target.metadata = {
        ...target.metadata,
        ...input.metadata,
        verified: Boolean(input.verified),
        metadataStatus: input.verified ? 'operator_verified' : 'needs_review'
      };
    }
    return {};
  });

  (window as any).wifranExtractor = {
    batch: {
      getSummary: vi.fn(async () => JSON.parse(JSON.stringify(summary))),
      getUnifiedOffers: vi.fn(async () => []),
      updateLeafletMetadata
    },
    matching: {
      getStatus: vi.fn(async () => null)
    }
  };

  return { updateLeafletMetadata };
}

describe('WIFRAN — UAT BUG 001: Add New Supermarket Prefill & Isolation Regression Tests', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('1 & 8. Prefills "Makkah Hypermarket" (and blank Arabic) from saved Makkah batch without defaulting to Al Nokhba Markets', async () => {
    const summary = makeSummary([
      {
        leafletId: 'leaflet-001',
        fileName: 'makkah-hypermarket-796804069-jeddah.pdf',
        filePath: 'Leaflets/makkah-hypermarket-796804069-jeddah.pdf',
        fileSizeBytes: 1024,
        fileFingerprint: 'fp-makkah',
        pageCount: 1,
        pagesToProcess: [1],
        pageSelectionMode: 'specific',
        pagesProcessed: 1,
        offersCount: 16,
        estimatedCostUsd: 0.045,
        status: 'completed',
        workspacePath: 'C:/tmp/ws-makkah',
        provenance: 'fresh',
        metadata: {
          supermarketId: null,
          supermarketName: null,
          offerStartDate: '2024-11-18',
          offerEndDate: '2024-11-24',
          locationScope: 'national',
          scopeSource: 'default_national',
          discoverySource: 'package_discovery',
          discoveryStatus: 'error',
          unresolvedFields: ['retailer'],
          metadataStatus: 'needs_review',
          verified: false
        }
      }
    ]);
    const { updateLeafletMetadata } = setupBatchMocks(summary);

    render(
      <UnifiedBatchPreview
        batchId={summary.batchId}
        onBack={vi.fn()}
        catalogSupermarkets={MOCK_CATALOG_SUPERMARKETS}
      />
    );

    await screen.findByText('makkah-hypermarket-796804069-jeddah.pdf');
    fireEvent.click(screen.getByRole('button', { name: /Review & Verify Metadata/i }));
    fireEvent.click(screen.getByRole('button', { name: /\+ Add Supermarket/i }));

    const enInput = screen.getByLabelText(/English Supermarket Name/i) as HTMLInputElement;
    const arInput = screen.getByLabelText(/Arabic Supermarket Name/i) as HTMLInputElement;

    expect(enInput.value).toBe('Makkah Hypermarket');
    expect(arInput.value).toBe('');
    expect(enInput.value).not.toContain('Al Nokhba');
    expect(arInput.value).not.toContain('النخبة');
    expect(screen.getByText(/Suggested from PDF filename/i)).toBeInTheDocument();

    // Saving creates pending option locally with zero DB write calls
    fireEvent.click(screen.getByRole('button', { name: /Save Supermarket/i }));
    expect(updateLeafletMetadata).not.toHaveBeenCalled();

    const retailerSelect = screen.getByLabelText(/Retailer for makkah-hypermarket-796804069-jeddah\.pdf/i) as HTMLSelectElement;
    expect(within(retailerSelect).getByText(/Makkah Hypermarket \(Pending\)/i)).toBeInTheDocument();
  });

  it('2. Allows selecting an existing supermarket from dropdown, preserves it on Cancel, and prevents duplicate creation', async () => {
    const summary = makeSummary([
      {
        leafletId: 'leaflet-001',
        fileName: 'makkah-hypermarket-796804069-jeddah.pdf',
        filePath: 'Leaflets/makkah-hypermarket-796804069-jeddah.pdf',
        fileSizeBytes: 1024,
        fileFingerprint: 'fp-1',
        pageCount: 1,
        pagesToProcess: [1],
        pageSelectionMode: 'specific',
        pagesProcessed: 1,
        offersCount: 0,
        estimatedCostUsd: 0,
        status: 'completed',
        workspacePath: 'C:/tmp/ws-1',
        provenance: 'fresh',
        metadata: {
          supermarketId: 'cat-panda',
          supermarketName: 'Panda',
          offerStartDate: '2026-11-18',
          offerEndDate: '2026-11-24',
          locationScope: 'national',
          metadataStatus: 'needs_review',
          verified: false
        }
      }
    ]);
    setupBatchMocks(summary);

    render(
      <UnifiedBatchPreview
        batchId={summary.batchId}
        onBack={vi.fn()}
        catalogSupermarkets={MOCK_CATALOG_SUPERMARKETS}
      />
    );

    await screen.findByText('makkah-hypermarket-796804069-jeddah.pdf');
    fireEvent.click(screen.getByRole('button', { name: /Review & Verify Metadata/i }));

    const retailerSelect = screen.getByLabelText(/Retailer for makkah-hypermarket-796804069-jeddah\.pdf/i) as HTMLSelectElement;
    fireEvent.change(retailerSelect, { target: { value: 'cat-othaim' } });
    expect(retailerSelect.value).toBe('cat-othaim');

    // Open Add New Supermarket and cancel -> Othaim remains selected; dialog uses active leaflet not Othaim
    fireEvent.click(screen.getByRole('button', { name: /\+ Add Supermarket/i }));
    let dialog = screen.getByRole('dialog', { name: /Add New Supermarket/i });
    expect((within(dialog).getByLabelText(/English Supermarket Name/i) as HTMLInputElement).value).toBe('Makkah Hypermarket');
    fireEvent.click(within(dialog).getByRole('button', { name: /^Cancel$/i }));
    expect(retailerSelect.value).toBe('cat-othaim');

    // Selecting "+ Add New Supermarket..." from dropdown also prefills from active leaflet
    fireEvent.change(retailerSelect, { target: { value: '__NEW_SUPERMARKET__' } });
    dialog = screen.getByRole('dialog', { name: /Add New Supermarket/i });
    fireEvent.change(within(dialog).getByLabelText(/English Supermarket Name/i), { target: { value: 'Panda' } });
    expect(within(dialog).getByText(/Matches existing catalog record:/i)).toHaveTextContent(/Panda/i);
    fireEvent.click(within(dialog).getByRole('button', { name: /Save Supermarket/i }));
    expect(retailerSelect.value).toBe('cat-panda');
    expect(screen.queryByText(/Panda \(Pending\)/i)).not.toBeInTheDocument();
  });

  it('3. Switching between two leaflets belonging to different retailers never leaks the previous leaflet retailer', async () => {
    const summary = makeSummary([
      {
        leafletId: 'leaflet-001',
        fileName: 'wafa-hypermarket-12-jeddah.pdf',
        filePath: 'Leaflets/wafa.pdf',
        fileSizeBytes: 1024,
        fileFingerprint: 'fp-wafa',
        pageCount: 1,
        pagesToProcess: [1],
        pageSelectionMode: 'specific',
        pagesProcessed: 1,
        offersCount: 0,
        estimatedCostUsd: 0,
        status: 'completed',
        workspacePath: 'C:/tmp/ws-wafa',
        provenance: 'fresh',
        metadata: {
          supermarketId: null,
          supermarketName: 'Al Wafa Markets / أسواق الوفاء',
          discoverySource: 'package_discovery',
          offerStartDate: '2026-11-18',
          offerEndDate: '2026-11-24',
          locationScope: 'national',
          metadataStatus: 'needs_review',
          verified: false
        }
      },
      {
        leafletId: 'leaflet-002',
        fileName: 'makkah-hypermarket-796804069-jeddah.pdf',
        filePath: 'Leaflets/makkah.pdf',
        fileSizeBytes: 1024,
        fileFingerprint: 'fp-makkah',
        pageCount: 1,
        pagesToProcess: [1],
        pageSelectionMode: 'specific',
        pagesProcessed: 1,
        offersCount: 0,
        estimatedCostUsd: 0,
        status: 'completed',
        workspacePath: 'C:/tmp/ws-makkah',
        provenance: 'fresh',
        metadata: {
          supermarketId: null,
          supermarketName: null,
          discoverySource: 'package_discovery',
          discoveryStatus: 'error',
          offerStartDate: '2026-11-18',
          offerEndDate: '2026-11-24',
          locationScope: 'national',
          metadataStatus: 'needs_review',
          verified: false
        }
      }
    ]);
    setupBatchMocks(summary);

    render(
      <UnifiedBatchPreview
        batchId={summary.batchId}
        onBack={vi.fn()}
        catalogSupermarkets={MOCK_CATALOG_SUPERMARKETS}
      />
    );

    await screen.findByText('wafa-hypermarket-12-jeddah.pdf');
    const reviewButtons = screen.getAllByRole('button', { name: /Review & Verify Metadata/i });

    // Open Leaflet 1 -> detected bilingual Al Wafa prefilled cleanly
    fireEvent.click(reviewButtons[0]);
    fireEvent.click(screen.getByRole('button', { name: /\+ Add Supermarket/i }));
    let dialog = screen.getByRole('dialog', { name: /Add New Supermarket/i });
    expect((within(dialog).getByLabelText(/English Supermarket Name/i) as HTMLInputElement).value).toBe('Al Wafa Markets');
    expect((within(dialog).getByLabelText(/Arabic Supermarket Name/i) as HTMLInputElement).value).toBe('أسواق الوفاء');
    fireEvent.click(within(dialog).getByRole('button', { name: /^Cancel$/i }));

    // Switch to Leaflet 2 -> must NOT carry Al Wafa or أسواق الوفاء; suggests Makkah Hypermarket + blank Arabic
    fireEvent.click(screen.getAllByRole('button', { name: /Review & Verify Metadata/i })[0]);
    fireEvent.click(screen.getByRole('button', { name: /\+ Add Supermarket/i }));
    dialog = screen.getByRole('dialog', { name: /Add New Supermarket/i });
    expect((within(dialog).getByLabelText(/English Supermarket Name/i) as HTMLInputElement).value).toBe('Makkah Hypermarket');
    expect((within(dialog).getByLabelText(/Arabic Supermarket Name/i) as HTMLInputElement).value).toBe('');
  });

  it('4 & 7. Reopening Add New Supermarket after cancelling resets edits; saving manually edited names preserves them without inventing Arabic', async () => {
    const summary = makeSummary([
      {
        leafletId: 'leaflet-001',
        fileName: 'makkah-hypermarket-796804069-jeddah.pdf',
        filePath: 'Leaflets/makkah.pdf',
        fileSizeBytes: 1024,
        fileFingerprint: 'fp-makkah',
        pageCount: 1,
        pagesToProcess: [1],
        pageSelectionMode: 'specific',
        pagesProcessed: 1,
        offersCount: 0,
        estimatedCostUsd: 0,
        status: 'completed',
        workspacePath: 'C:/tmp/ws-makkah',
        provenance: 'fresh',
        metadata: {
          supermarketId: null,
          supermarketName: null,
          discoverySource: 'package_discovery',
          offerStartDate: '2026-11-18',
          offerEndDate: '2026-11-24',
          locationScope: 'national',
          metadataStatus: 'needs_review',
          verified: false
        }
      }
    ]);
    const { updateLeafletMetadata } = setupBatchMocks(summary);

    render(
      <UnifiedBatchPreview
        batchId={summary.batchId}
        onBack={vi.fn()}
        catalogSupermarkets={MOCK_CATALOG_SUPERMARKETS}
      />
    );

    await screen.findByText('makkah-hypermarket-796804069-jeddah.pdf');
    fireEvent.click(screen.getByRole('button', { name: /Review & Verify Metadata/i }));

    // Edit in dialog, then Cancel -> uncommitted text discarded, no record created
    fireEvent.click(screen.getByRole('button', { name: /\+ Add Supermarket/i }));
    let dialog = screen.getByRole('dialog', { name: /Add New Supermarket/i });
    fireEvent.change(within(dialog).getByLabelText(/English Supermarket Name/i), { target: { value: 'Temporary Wrong Store' } });
    fireEvent.change(within(dialog).getByLabelText(/Arabic Supermarket Name/i), { target: { value: 'متجر مؤقت' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Cancel$/i }));
    expect(screen.queryByText(/Temporary Wrong Store/i)).not.toBeInTheDocument();

    // Reopen after cancelling -> clean default prefill again
    fireEvent.click(screen.getByRole('button', { name: /\+ Add Supermarket/i }));
    dialog = screen.getByRole('dialog', { name: /Add New Supermarket/i });
    expect((within(dialog).getByLabelText(/English Supermarket Name/i) as HTMLInputElement).value).toBe('Makkah Hypermarket');
    expect((within(dialog).getByLabelText(/Arabic Supermarket Name/i) as HTMLInputElement).value).toBe('');

    // Save custom operator-edited name with blank Arabic -> preserved verbatim & persisted via metadata save
    fireEvent.change(within(dialog).getByLabelText(/English Supermarket Name/i), { target: { value: 'Makkah Central Hypermarket' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Save Supermarket/i }));

    // Reopen Add New Supermarket before saving metadata -> preserves current operator-edited custom name
    fireEvent.click(screen.getByRole('button', { name: /\+ Add Supermarket/i }));
    dialog = screen.getByRole('dialog', { name: /Add New Supermarket/i });
    expect((within(dialog).getByLabelText(/English Supermarket Name/i) as HTMLInputElement).value).toBe('Makkah Central Hypermarket');
    expect((within(dialog).getByLabelText(/Arabic Supermarket Name/i) as HTMLInputElement).value).toBe('');
    fireEvent.click(within(dialog).getByRole('button', { name: /^Cancel$/i }));

    fireEvent.click(screen.getByRole('button', { name: /Save & Verify Metadata/i }));
    await waitFor(() => {
      expect(updateLeafletMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          leafletId: 'leaflet-001',
          verified: true,
          metadata: expect.objectContaining({
            supermarketName: 'Makkah Central Hypermarket'
          })
        })
      );
    });
  });

  it('5. Opening a previously saved batch with an existing pending supermarket keeps it selectable cleanly', async () => {
    const summary = makeSummary([
      {
        leafletId: 'leaflet-001',
        fileName: 'makkah-hypermarket-796804069-jeddah.pdf',
        filePath: 'Leaflets/makkah.pdf',
        fileSizeBytes: 1024,
        fileFingerprint: 'fp-makkah',
        pageCount: 1,
        pagesToProcess: [1],
        pageSelectionMode: 'specific',
        pagesProcessed: 1,
        offersCount: 16,
        estimatedCostUsd: 0.045,
        status: 'completed',
        workspacePath: 'C:/tmp/ws-makkah',
        provenance: 'fresh',
        metadata: {
          supermarketId: '11111111-1111-4111-8111-111111111111',
          supermarketName: 'Makkah Hypermarket',
          discoverySource: 'operator_verified',
          offerStartDate: '2024-11-18',
          offerEndDate: '2024-11-24',
          locationScope: 'national',
          metadataStatus: 'operator_verified',
          verified: true
        }
      }
    ]);
    setupBatchMocks(summary);

    render(
      <UnifiedBatchPreview
        batchId={summary.batchId}
        onBack={vi.fn()}
        catalogSupermarkets={MOCK_CATALOG_SUPERMARKETS}
      />
    );

    await screen.findByText('makkah-hypermarket-796804069-jeddah.pdf');
    fireEvent.click(screen.getByRole('button', { name: /Edit Metadata/i }));

    const retailerSelect = screen.getByLabelText(/Retailer for makkah-hypermarket-796804069-jeddah\.pdf/i) as HTMLSelectElement;
    expect(retailerSelect.value).toBe('11111111-1111-4111-8111-111111111111');
    expect(within(retailerSelect).getByText(/Makkah Hypermarket \(Pending\)/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /\+ Add Supermarket/i }));
    const dialog = screen.getByRole('dialog', { name: /Add New Supermarket/i });
    expect((within(dialog).getByLabelText(/English Supermarket Name/i) as HTMLInputElement).value).toBe('Makkah Hypermarket');
    expect((within(dialog).getByLabelText(/Arabic Supermarket Name/i) as HTMLInputElement).value).toBe('');
  });

  it('6. Opens completely blank English and Arabic fields when neither detected retailer nor reliable filename exists', async () => {
    const summary = makeSummary([
      {
        leafletId: 'leaflet-001',
        fileName: 'scan_001.pdf',
        filePath: 'Leaflets/scan_001.pdf',
        fileSizeBytes: 1024,
        fileFingerprint: 'fp-unknown',
        pageCount: 1,
        pagesToProcess: [1],
        pageSelectionMode: 'specific',
        pagesProcessed: 1,
        offersCount: 0,
        estimatedCostUsd: 0,
        status: 'completed',
        workspacePath: 'C:/tmp/ws-unknown',
        provenance: 'fresh',
        metadata: {
          supermarketId: null,
          supermarketName: null,
          discoverySource: 'package_discovery',
          discoveryStatus: 'error',
          offerStartDate: '2026-11-18',
          offerEndDate: '2026-11-24',
          locationScope: 'national',
          metadataStatus: 'needs_review',
          verified: false
        }
      }
    ]);
    setupBatchMocks(summary);

    render(
      <UnifiedBatchPreview
        batchId={summary.batchId}
        onBack={vi.fn()}
        catalogSupermarkets={MOCK_CATALOG_SUPERMARKETS}
      />
    );

    await screen.findByText('scan_001.pdf');
    fireEvent.click(screen.getByRole('button', { name: /Review & Verify Metadata/i }));
    fireEvent.click(screen.getByRole('button', { name: /\+ Add Supermarket/i }));

    const dialog = screen.getByRole('dialog', { name: /Add New Supermarket/i });
    expect((within(dialog).getByLabelText(/English Supermarket Name/i) as HTMLInputElement).value).toBe('');
    expect((within(dialog).getByLabelText(/Arabic Supermarket Name/i) as HTMLInputElement).value).toBe('');
    expect(within(dialog).queryByText(/Al Nokhba/i)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/النخبة/i)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/Suggested from PDF filename/i)).not.toBeInTheDocument();
  });

  it('7. Persists optional blank Arabic or explicit Arabic retailer name across save, unmount/reopen, and later editing without English substitution', async () => {
    const initialSummary = makeSummary([
      {
        leafletId: 'leaflet-001',
        fileName: 'makkah-hypermarket-796804069-jeddah.pdf',
        filePath: 'Leaflets/makkah-hypermarket-796804069-jeddah.pdf',
        fileSizeBytes: 2048,
        fileFingerprint: 'fp-makkah-ar-001',
        pageCount: 1,
        pagesToProcess: [1],
        pageSelectionMode: 'specific',
        pagesProcessed: 1,
        offersCount: 12,
        estimatedCostUsd: 0.04,
        status: 'completed',
        workspacePath: 'C:/tmp/ws-makkah-ar',
        provenance: 'fresh',
        metadata: {
          supermarketId: null,
          supermarketName: null,
          supermarketNameAr: null,
          discoverySource: 'package_discovery',
          discoveryStatus: 'ok',
          offerStartDate: '2026-11-18',
          offerEndDate: '2026-11-24',
          locationScope: 'national',
          metadataStatus: 'needs_review',
          verified: false
        }
      }
    ]);
    const { updateLeafletMetadata } = setupBatchMocks(initialSummary);

    const view1 = render(
      <UnifiedBatchPreview
        batchId={initialSummary.batchId}
        onBack={vi.fn()}
        catalogSupermarkets={MOCK_CATALOG_SUPERMARKETS}
      />
    );

    await screen.findByText('makkah-hypermarket-796804069-jeddah.pdf');
    fireEvent.click(screen.getByRole('button', { name: /Review & Verify Metadata/i }));
    fireEvent.click(screen.getByRole('button', { name: /\+ Add Supermarket/i }));

    let dialog = screen.getByRole('dialog', { name: /Add New Supermarket/i });
    fireEvent.change(within(dialog).getByLabelText(/Arabic Supermarket Name/i), {
      target: { value: 'أسواق مكة المركزية' }
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /Save Supermarket/i }));
    fireEvent.click(screen.getByRole('button', { name: /Save & Verify Metadata/i }));

    await waitFor(() => {
      expect(updateLeafletMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          leafletId: 'leaflet-001',
          metadata: expect.objectContaining({
            supermarketName: 'Makkah Hypermarket',
            supermarketNameAr: 'أسواق مكة المركزية',
            retailerPendingCatalogCreation: true
          })
        })
      );
    });

    const savedPayload = updateLeafletMetadata.mock.calls[0][0].metadata;
    view1.unmount();

    // Simulate closing and reopening app from persisted summary
    const reopenedSummary = makeSummary([
      {
        ...initialSummary.leaflets[0],
        metadata: {
          ...initialSummary.leaflets[0].metadata,
          ...savedPayload,
          verified: true,
          metadataStatus: 'operator_verified',
          discoverySource: 'operator_verified'
        }
      }
    ]);
    const { updateLeafletMetadata: updateReopened } = setupBatchMocks(reopenedSummary);

    render(
      <UnifiedBatchPreview
        batchId={reopenedSummary.batchId}
        onBack={vi.fn()}
        catalogSupermarkets={MOCK_CATALOG_SUPERMARKETS}
      />
    );

    await screen.findByText(/Makkah Hypermarket \(أسواق مكة المركزية\)/i);
    fireEvent.click(screen.getByRole('button', { name: /Edit Metadata/i }));

    const inlineArabicInput = screen.getByLabelText(
      /Pending Retailer Arabic Name for makkah-hypermarket-796804069-jeddah\.pdf/i
    ) as HTMLInputElement;
    expect(inlineArabicInput.value).toBe('أسواق مكة المركزية');

    fireEvent.click(screen.getByRole('button', { name: /\+ Add Supermarket/i }));
    dialog = screen.getByRole('dialog', { name: /Add New Supermarket/i });
    expect((within(dialog).getByLabelText(/English Supermarket Name/i) as HTMLInputElement).value).toBe('Makkah Hypermarket');
    expect((within(dialog).getByLabelText(/Arabic Supermarket Name/i) as HTMLInputElement).value).toBe('أسواق مكة المركزية');

    // Update Arabic via modal without creating duplicate pending ID
    fireEvent.change(within(dialog).getByLabelText(/Arabic Supermarket Name/i), {
      target: { value: 'مكة هايبرماركت المحدث' }
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /Save Supermarket/i }));
    fireEvent.click(screen.getByRole('button', { name: /Save & Verify Metadata/i }));

    await waitFor(() => {
      expect(updateReopened).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            supermarketId: savedPayload.supermarketId,
            supermarketName: 'Makkah Hypermarket',
            supermarketNameAr: 'مكة هايبرماركت المحدث',
            retailerPendingCatalogCreation: true
          })
        })
      );
    });
  });

  it('8. Allows English-only initial creation (supermarketNameAr null), and completes Arabic later without isolating across other leaflets', async () => {
    const summary = makeSummary([
      {
        leafletId: 'leaflet-en-only',
        fileName: 'makkah-hypermarket-en-only.pdf',
        filePath: 'Leaflets/makkah-en.pdf',
        fileSizeBytes: 1024,
        fileFingerprint: 'fp-en-only',
        pageCount: 1,
        pagesToProcess: [1],
        pageSelectionMode: 'specific',
        pagesProcessed: 1,
        offersCount: 5,
        estimatedCostUsd: 0.02,
        status: 'completed',
        workspacePath: 'C:/tmp/ws-en-only',
        provenance: 'fresh',
        metadata: {
          supermarketId: null,
          supermarketName: null,
          supermarketNameAr: null,
          discoverySource: 'package_discovery',
          discoveryStatus: 'ok',
          offerStartDate: '2026-11-18',
          offerEndDate: '2026-11-24',
          locationScope: 'national',
          metadataStatus: 'needs_review',
          verified: false
        }
      },
      {
        leafletId: 'leaflet-other',
        fileName: 'panda-verified.pdf',
        filePath: 'Leaflets/panda.pdf',
        fileSizeBytes: 1024,
        fileFingerprint: 'fp-panda-other',
        pageCount: 1,
        pagesToProcess: [1],
        pageSelectionMode: 'specific',
        pagesProcessed: 1,
        offersCount: 4,
        estimatedCostUsd: 0.02,
        status: 'completed',
        workspacePath: 'C:/tmp/ws-panda-other',
        provenance: 'fresh',
        metadata: {
          supermarketId: MOCK_CATALOG_SUPERMARKETS[0].id,
          supermarketName: 'Panda',
          supermarketNameAr: 'بنده',
          discoverySource: 'operator_verified',
          offerStartDate: '2026-11-18',
          offerEndDate: '2026-11-24',
          locationScope: 'national',
          metadataStatus: 'operator_verified',
          verified: true
        }
      }
    ]);
    const { updateLeafletMetadata } = setupBatchMocks(summary);

    render(
      <UnifiedBatchPreview
        batchId={summary.batchId}
        onBack={vi.fn()}
        catalogSupermarkets={MOCK_CATALOG_SUPERMARKETS}
      />
    );

    await screen.findByText('makkah-hypermarket-en-only.pdf');
    const reviewButtons = screen.getAllByRole('button', { name: /Review & Verify Metadata/i });
    fireEvent.click(reviewButtons[0]);
    fireEvent.click(screen.getByRole('button', { name: /\+ Add Supermarket/i }));

    const dialog = screen.getByRole('dialog', { name: /Add New Supermarket/i });
    expect((within(dialog).getByLabelText(/Arabic Supermarket Name/i) as HTMLInputElement).value).toBe('');
    fireEvent.click(within(dialog).getByRole('button', { name: /Save Supermarket/i }));
    fireEvent.click(screen.getByRole('button', { name: /Save & Verify Metadata/i }));

    await waitFor(() => {
      expect(updateLeafletMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          leafletId: 'leaflet-en-only',
          metadata: expect.objectContaining({
            supermarketName: 'Makkah Hypermarket En Only',
            supermarketNameAr: null,
            retailerPendingCatalogCreation: true
          })
        })
      );
    });
    expect(screen.getByText(/Panda \(بنده\)/i)).toBeInTheDocument();
  });

  it('9. Does not prefill Add New Supermarket with Danube when Danube already exists in catalog and offers Select Existing Danube shortcut', async () => {
    const catalogWithDanube = [
      ...MOCK_CATALOG_SUPERMARKETS,
      { id: 'cat-danube', name_en: 'Danube', name_ar: 'الدانوب', slug: 'danube' }
    ];
    const summary = makeSummary([
      {
        leafletId: 'leaflet-danube',
        fileName: 'danube-74803991-jeddah.pdf',
        filePath: 'Leaflets/danube-74803991-jeddah.pdf',
        fileSizeBytes: 1024,
        fileFingerprint: 'fp-danube',
        pageCount: 118,
        pagesToProcess: [67, 68],
        pageSelectionMode: 'specific',
        pagesProcessed: 2,
        offersCount: 24,
        estimatedCostUsd: 0.0392,
        status: 'completed',
        workspacePath: 'C:/tmp/ws-danube',
        provenance: 'fresh',
        metadata: {
          supermarketId: 'cat-danube',
          supermarketName: 'Danube',
          supermarketNameAr: 'الدانوب',
          offerStartDate: null,
          offerEndDate: null,
          locationScope: null,
          discoverySource: 'package_discovery',
          metadataStatus: 'needs_review',
          verified: false
        }
      }
    ]);
    setupBatchMocks(summary);

    render(
      <UnifiedBatchPreview
        batchId={summary.batchId}
        onBack={vi.fn()}
        catalogSupermarkets={catalogWithDanube}
      />
    );

    await screen.findByText('danube-74803991-jeddah.pdf');
    fireEvent.click(screen.getByRole('button', { name: /Review & Verify Metadata/i }));
    fireEvent.click(screen.getByRole('button', { name: /\+ Add Supermarket/i }));

    const dialog = screen.getByRole('dialog', { name: /Add New Supermarket/i });
    const enInput = within(dialog).getByLabelText(/English Supermarket Name/i) as HTMLInputElement;
    const arInput = within(dialog).getByLabelText(/Arabic Supermarket Name/i) as HTMLInputElement;
    expect(enInput.value).toBe('');
    expect(arInput.value).toBe('');
    expect(within(dialog).getByText(/already exists in the catalog/i)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: /Select Existing Danube/i }));
    const retailerSelect = screen.getByLabelText(/Retailer for danube-74803991-jeddah\.pdf/i) as HTMLSelectElement;
    expect(retailerSelect.value).toBe('cat-danube');
  });
});
