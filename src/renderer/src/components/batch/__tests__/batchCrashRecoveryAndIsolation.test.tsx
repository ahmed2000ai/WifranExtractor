/**
 * @vitest-environment jsdom
 */
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, act } from '@testing-library/react';
import React from 'react';
import { ErrorBoundary } from '../../common/ErrorBoundary';
import { BatchProgressDashboard } from '../BatchProgressDashboard';
import { ExtractionCostSummaryCard } from '../ExtractionCostSummaryCard';
import { LiveActivityTraceDrawer, type LiveTraceEvent } from '../LiveActivityTraceDrawer';
import type { BatchManifest, BatchProgressEvent } from '../../../../../shared/types/batchExtraction';

// Component that intentionally throws to verify ErrorBoundary protection
const CrashingComponent: React.FC<{ shouldCrash: boolean }> = ({ shouldCrash }) => {
  if (shouldCrash) {
    throw new Error('Test crash in renderer with sensitive token=secret_api_key_12345');
  }
  return <div data-testid="normal-view">Normal Component Rendering</div>;
};

describe('WIFRAN — White-Screen Failure Diagnosis, ErrorBoundary & UI Stability', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('ErrorBoundary intercepts unhandled render crashes, strips secrets, and displays recovery UI instead of white screen', () => {
    // Suppress console.error in test output for expected error boundary log
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { rerender } = render(
      <ErrorBoundary fallbackTitle="Workflow View Interrupted">
        <CrashingComponent shouldCrash={false} />
      </ErrorBoundary>
    );

    expect(screen.getByTestId('normal-view')).toBeInTheDocument();

    // Trigger crash
    rerender(
      <ErrorBoundary fallbackTitle="Workflow View Interrupted">
        <CrashingComponent shouldCrash={true} />
      </ErrorBoundary>
    );

    // 1. Must NOT be an empty white DOM
    expect(screen.getByTestId('error-boundary-fallback')).toBeInTheDocument();
    expect(screen.getByText(/Workflow View Interrupted/i)).toBeInTheDocument();

    // 2. Secret must be redacted
    expect(screen.queryByText(/secret_api_key_12345/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/\[REDACTED_CREDENTIAL\]/).length).toBeGreaterThanOrEqual(1);

    // 3. Recovery actions must be present and clickable
    expect(screen.getByRole('button', { name: /Reload View/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Back to Batch Setup/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Copy Diagnostic/i })).toBeInTheDocument();

    consoleSpy.mockRestore();
  });

  it('BatchProgressDashboard executes cleanly across loading -> active transitions without Rules of Hooks violation', async () => {
    const mockManifest: BatchManifest = {
      schemaVersion: '1.0',
      batchId: 'batch-kabayan-test-001',
      createdAt: '2026-11-22T15:27:04Z',
      updatedAt: '2026-11-22T15:27:04Z',
      status: 'extracting',
      workspaceDir: 'Extracts/batches/batch-kabayan-test-001',
      executionMode: 'flex',
      extractionPipelineMode: 'hybrid_v3',
      model: 'gemini-3.8-flash',
      b1ModelSelection: {
        key: 'gemini-3.8-flash:HIGH',
        model: 'gemini-3.8-flash',
        thinkingLevel: 'HIGH',
        tier: 'flex',
        provider: 'gemini_developer',
        label: 'Gemini 3.8 Flash — High',
        description: 'Fast and economical'
      },
      renderDpi: 400,
      leaflets: [
        {
          leafletId: 'leaflet-001',
          documentId: 'doc_kabayan',
          fileName: 'kabayan-hypermarket-647804134-jeddah.pdf',
          filePath: 'Leaflets/kabayan-hypermarket-647804134-jeddah.pdf',
          fileFingerprint: 'mock_fingerprint_kabayan',
          fileSizeBytes: 57714519,
          pageCount: 24,
          pageSelectionMode: 'specific',
          pagesToProcess: [1, 4, 11],
          pagesProcessed: 0,
          offersCount: 0,
          estimatedCostUsd: 0,
          status: 'processing',
          workspacePath: 'Extracts/batches/batch-kabayan-test-001/workspaces/leaflet-001_kabayan',
          provenance: 'fresh',
          renderDpi: 400,
          metadata: {
            supermarketId: null,
            supermarketName: 'Kabayan Hypermarket',
            currency: 'SAR',
            verified: false,
            discoverySource: 'unverified'
          }
        }
      ],
      totals: {
        totalPdfs: 1,
        completedPdfs: 0,
        failedPdfs: 0,
        cancelledPdfs: 0,
        totalPages: 3,
        pagesProcessed: 0,
        totalOffers: 0,
        totalCostUsd: 0
      },
      processingStages: {
        extraction: 'running',
        metadata: 'pending',
        crops: 'pending',
        matching: 'pending'
      }
    };

    let progressCb: ((ev: BatchProgressEvent) => void) | null = null;
    (window as any).wifranExtractor = {
      batch: {
        getManifest: vi.fn().mockResolvedValue(mockManifest),
        onProgress: vi.fn().mockImplementation((cb) => {
          progressCb = cb;
          return () => { progressCb = null; };
        }),
        cancel: vi.fn(),
        split: vi.fn(),
        getTrace: vi.fn().mockResolvedValue([]),
        onTraceEvent: vi.fn().mockReturnValue(() => {})
      }
    };

    render(
      <ErrorBoundary>
        <BatchProgressDashboard
          batchId="batch-kabayan-test-001"
          onOpenUnifiedPreview={vi.fn()}
          onBackToSelector={vi.fn()}
        />
      </ErrorBoundary>
    );

    // Initial load transition: component must display without crashing
    const header = await screen.findByText(/Batch Processing Queue/i);
    expect(header).toBeInTheDocument();
    expect(screen.getByText(/kabayan-hypermarket-647804134-jeddah.pdf/i)).toBeInTheDocument();

    // Trigger an incoming live progress event (simulating rendering page 4)
    const onProgress = progressCb as ((ev: BatchProgressEvent) => void) | null;
    if (onProgress) {
      onProgress({
        batchId: 'batch-kabayan-test-001',
        currentLeafletIndex: 0,
        totalLeaflets: 1,
        stage: 'extracting',
        message: 'Rendered page 4 at 400 DPI',
        totals: mockManifest.totals
      });
    }

    // Must remain stable and re-render without throwing hook count mismatches
    await waitFor(() => {
      expect(screen.getByText(/Batch Processing Queue/i)).toBeInTheDocument();
    });
  });

  it('ExtractionCostSummaryCard correctly shows "Unknown / Not Yet Verified" before provider response and "Verified" after response', () => {
    const unverifiedManifest: BatchManifest = {
      schemaVersion: '1.0',
      batchId: 'batch-unverified-tier',
      createdAt: '2026-11-22T15:27:04Z',
      updatedAt: '2026-11-22T15:27:04Z',
      status: 'extracting',
      workspaceDir: 'C:/tmp',
      executionMode: 'flex',
      extractionPipelineMode: 'hybrid_v3',
      model: 'gemini-3.8-flash',
      renderDpi: 400,
      leaflets: [],
      totals: { totalPdfs: 1, completedPdfs: 0, failedPdfs: 0, cancelledPdfs: 0, totalPages: 3, pagesProcessed: 0, totalOffers: 0, totalCostUsd: 0 },
      costSummary: {
        schemaVersion: 'wifran.gemini_cost_summary/1.0',
        batchId: 'batch-unverified-tier',
        latestRunId: null,
        totalMeasuredCostUsd: 0,
        categoryBreakdown: { b1_full_page: 0, b2_selective_crop: 0, catalog_matching: 0, metadata_discovery: 0, other_gemini: 0 },
        failedAndRetriedInformational: { callsCount: 0, measuredCostUsd: 0, unknownCostCallsCount: 0 },
        pagesAttempted: 0,
        pagesCompleted: 0,
        offersExtracted: 0,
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
        priorSessionsCostUsd: 0,
        latestSessionCostUsd: 0,
        maxAuthorizedSpendingUsd: 1.0,
        unallocatedSharedOrFailedCostUsd: 0,
        perLeaflet: [],
        perPage: [],
        b1Model: 'gemini-3.8-flash',
        thinkingLevel: 'HIGH',
        requestedTier: 'flex',
        actualTier: null, // Unverified initial state!
        renderDpi: 400,
        measurementNote: 'Calculated locally',
        updatedAt: '2026-11-22T15:27:04Z'
      }
    };

    // 1. Initial unverified state
    const { rerender } = render(
      <ExtractionCostSummaryCard
        costSummary={unverifiedManifest.costSummary!}
        batchStatus="extracting"
        manifest={unverifiedManifest}
      />
    );

    expect(screen.getByText(/Unknown \/ Not Yet Verified/i)).toBeInTheDocument();
    expect(screen.getByText(/\(Requested: FLEX\)/i)).toBeInTheDocument();
    expect(screen.queryByText(/✓ Verified/i)).not.toBeInTheDocument();

    // 2. Verified provider response arrives with actualTier = 'flex'
    const verifiedManifest: BatchManifest = {
      ...unverifiedManifest,
      costSummary: {
        ...unverifiedManifest.costSummary!,
        totalMeasuredCostUsd: 0.045,
        actualTier: 'flex'
      }
    };

    rerender(
      <ExtractionCostSummaryCard
        costSummary={verifiedManifest.costSummary!}
        batchStatus="extracting"
        manifest={verifiedManifest}
      />
    );

    expect(screen.queryByText(/Unknown \/ Not Yet Verified/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Developer API FLEX/i)).toBeInTheDocument();
    expect(screen.getByText(/✓ Verified/i)).toBeInTheDocument();
  });

  it('LiveActivityTraceDrawer receives and renders events without dropping matching batchId', async () => {
    let traceListener: ((ev: LiveTraceEvent) => void) | null = null;
    (window as any).wifranExtractor = {
      batch: {
        getTrace: vi.fn().mockResolvedValue([]),
        onTraceEvent: vi.fn().mockImplementation((cb) => {
          traceListener = cb;
          return () => { traceListener = null; };
        }),
        exportTrace: vi.fn()
      }
    };

    render(
      <LiveActivityTraceDrawer
        isOpen={true}
        onClose={vi.fn()}
        batchId="batch-trace-test-001"
        isRunning={true}
      />
    );

    expect(screen.getByText(/Live Activity Trace/i)).toBeInTheDocument();

    // Wait for subscriber setup
    await waitFor(() => {
      expect(traceListener).not.toBeNull();
    });

    // Dispatch a live API dispatch event with matching batchId
    act(() => {
      traceListener!({
        id: 'trace_001',
        timestamp: new Date().toISOString(),
        batchId: 'batch-trace-test-001',
        category: 'api',
        eventType: 'api_dispatched',
        status: 'running',
        message: 'Dispatched B1 to Gemini (gemini-3.8-flash, HIGH, flex)'
      });
    });

    await waitFor(() => {
      expect(screen.getByText(/Dispatched B1 to Gemini/i)).toBeInTheDocument();
    });
  });
});
