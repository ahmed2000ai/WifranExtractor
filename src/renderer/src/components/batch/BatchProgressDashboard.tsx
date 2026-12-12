import { useEffect, useState, useRef } from 'react';
import type {
  BatchManifest,
  BatchProcessingStages,
  BatchProgressEvent,
  ProcessingStageStatus
} from '../../../../shared/types/batchExtraction';
import { estimateBatchApiCost } from '../../../../shared/utils/geminiPricingAndCostEstimator';
import { LEAFLET_AI_CAP_USD } from '../../../../shared/types/costAccounting';
import { computeBatchWorkflowState } from '../../../../shared/utils/batchWorkflowState';
import type { WprResolutionSessionState } from '../../../../shared/types/productResolutionV2';
import { BatchWorkflowStepper } from './BatchWorkflowStepper';
import { ExtractionCostSummaryCard } from './ExtractionCostSummaryCard';
import { LiveActivityTraceDrawer } from './LiveActivityTraceDrawer';

interface RefItem {
  id: string;
  name_en?: string | null;
  name_ar?: string | null;
  slug?: string | null;
  region_id?: string | null;
  region_name_en?: string | null;
}

interface BatchProgressDashboardProps {
  batchId: string;
  catalogSupermarkets?: RefItem[];
  catalogRegions?: RefItem[];
  catalogCities?: RefItem[];
  autoAdvanceToStep3OnReady?: boolean;
  onAutoAdvanceToStep3?: () => void;
  onOpenUnifiedPreview: () => void;
  onBackToSelector: () => void;
  onSwitchBatch?: (batchId: string) => void;
}

export function BatchProgressDashboard({
  batchId,
  catalogSupermarkets: _catalogSupermarkets = [],
  catalogRegions: _catalogRegions = [],
  catalogCities: _catalogCities = [],
  autoAdvanceToStep3OnReady = false,
  onAutoAdvanceToStep3,
  onOpenUnifiedPreview,
  onBackToSelector,
  onSwitchBatch
}: BatchProgressDashboardProps): JSX.Element {
  const [manifest, setManifest] = useState<BatchManifest | null>(null);
  const [wprSession, setWprSession] = useState<WprResolutionSessionState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isCancelling, setIsCancelling] = useState(false);
  const [isResuming, setIsResuming] = useState(false);
  const [selectedLeafletIds, setSelectedLeafletIds] = useState<string[]>([]);
  const [isSplitting, setIsSplitting] = useState(false);
  const [latestProgressMessage, setLatestProgressMessage] = useState<string>('');
  const [liveProcessingStages, setLiveProcessingStages] = useState<BatchProcessingStages | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  const [authHybridFeature, setAuthHybridFeature] = useState(false);
  const [authHybridLive, setAuthHybridLive] = useState(false);
  const [authResumeExpandedScope, setAuthResumeExpandedScope] = useState(false);
  const [isTraceOpen, setIsTraceOpen] = useState(false);
  const [activeExtractionSeconds, setActiveExtractionSeconds] = useState(0);
  const [isRecoveringDeterministic, setIsRecoveringDeterministic] = useState(false);
  const [isReconcilingSplit, setIsReconcilingSplit] = useState(false);
  const [deterministicRecoveryReport, setDeterministicRecoveryReport] = useState<string | null>(null);
  const [showAdvancedDetails, setShowAdvancedDetails] = useState(false);

  // Tracks the batch ID for which initial default selection has been established
  const initializedBatchIdRef = useRef<string | null>(null);
  // Fires at most once per newly authorized batch when extraction finishes or auto-matching begins
  const autoAdvancedBatchIdRef = useRef<string | null>(null);

  const isRunning = Boolean(manifest && (manifest.status === 'extracting' || manifest.status === 'validating'));

  // Active extraction elapsed timer ticker (unconditionally declared at top level to satisfy Rules of Hooks)
  useEffect(() => {
    if (!isRunning) {
      setActiveExtractionSeconds(0);
      return;
    }
    const startMs = Date.now();
    const interval = setInterval(() => {
      setActiveExtractionSeconds(Math.floor((Date.now() - startMs) / 1000));
    }, 1000);
    return () => clearInterval(interval);
  }, [isRunning]);

  const loadManifest = async () => {
    try {
      const data = await window.wifranExtractor.batch.getManifest(batchId);
      if (data) {
        setManifest(data);
        const stillRunning = data.status === 'extracting' || data.status === 'validating';
        if (!stillRunning && window.wifranExtractor?.productResolution?.getSession) {
          window.wifranExtractor.productResolution
            .getSession(batchId)
            .then((sess) => setWprSession(sess ?? null))
            .catch(() => undefined);
        }
        const selectableLeafletIds = data.leaflets
          .filter((l) => l.transferStatus !== 'transferred' && l.publicationStatus !== 'published')
          .map((l) => l.leafletId);

        if (initializedBatchIdRef.current !== batchId) {
          // Intentional initial default ONLY when first opening a different batch
          setSelectedLeafletIds(selectableLeafletIds);
          initializedBatchIdRef.current = batchId;
        } else {
          // Subsequent background refreshes (polling, progress events, rerenders) NEVER re-select deselects!
          // Only prune IDs that are no longer selectable (e.g. transferred or published)
          setSelectedLeafletIds((prev) => {
            const valid = new Set(selectableLeafletIds);
            return prev.filter((id) => valid.has(id));
          });
        }
      }
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadManifest();

    const unsubscribe = window.wifranExtractor.batch.onProgress((event: BatchProgressEvent) => {
      if (event.batchId === batchId) {
        setLatestProgressMessage(event.message);
        if (event.processingStages) {
          setLiveProcessingStages(event.processingStages);
        }
        loadManifest();
      }
    });

    const interval = setInterval(() => {
      loadManifest();
    }, 2000);

    return () => {
      unsubscribe();
      clearInterval(interval);
    };
  }, [batchId]);

  const handleCancel = async () => {
    setIsCancelling(true);
    try {
      const updated = await window.wifranExtractor.batch.cancel(batchId);
      setManifest(updated);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setIsCancelling(false);
    }
  };

  const handleResume = async () => {
    if (!manifest) return;
    const isHybridV3 = manifest.extractionPipelineMode === 'hybrid_v3';
    if (isHybridV3 && (!authHybridFeature || !authHybridLive)) {
      setError('Resuming Hybrid V3 requires explicit re-authorization for feature scope and live Gemini extraction.');
      return;
    }
    setIsResuming(true);
    setError(null);
    try {
      const updated = await window.wifranExtractor.batch.resume({
        batchId,
        autoRunCatalogMatching: manifest.approvedScope?.autoRunCatalogMatching ?? false,
        targetDatabaseContext: manifest.approvedScope?.targetDatabaseContext ?? 'PRODUCTION_UI',
        approvedMaxBudgetUsd: manifest.approvedScope?.approvedMaxBudgetUsd ?? null,
        hybridV3ExplicitAuthorization: isHybridV3 ? authHybridFeature : undefined,
        hybridV3FeatureEnabled: isHybridV3 ? authHybridFeature : undefined,
        hybridV3ExplicitLiveAuthorization: isHybridV3 ? authHybridLive : undefined,
        reauthorizeExpandedScope: authResumeExpandedScope
      });
      setManifest(updated);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setIsResuming(false);
    }
  };

  const handleRetryFailedPages = async (leafletId?: string) => {
    if (!manifest) return;
    const isHybridV3Batch = manifest.extractionPipelineMode === 'hybrid_v3';
    if (isHybridV3Batch && (!authHybridFeature || !authHybridLive)) {
      setError('Retrying failed Hybrid V3 pages requires explicit authorization for feature scope and live Gemini calls.');
      return;
    }
    setIsResuming(true);
    setError(null);
    try {
      const updated = await window.wifranExtractor.batch.retryFailedPages({
        batchId,
        leafletId,
        targetDatabaseContext: manifest.approvedScope?.targetDatabaseContext ?? 'PRODUCTION_UI',
        approvedMaxBudgetUsd: manifest.approvedScope?.approvedMaxBudgetUsd ?? null,
        hybridV3ExplicitAuthorization: isHybridV3Batch ? authHybridFeature : undefined,
        hybridV3FeatureEnabled: isHybridV3Batch ? authHybridFeature : undefined,
        hybridV3ExplicitLiveAuthorization: isHybridV3Batch ? authHybridLive : undefined
      });
      setManifest(updated);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setIsResuming(false);
    }
  };

  // Auto-advance newly authorized batches once into Step 3 ONLY when extraction completes cleanly
  useEffect(() => {
    if (!autoAdvanceToStep3OnReady || !onAutoAdvanceToStep3 || !manifest) return;
    if (manifest.batchId !== batchId) return;
    if (autoAdvancedBatchIdRef.current === batchId) return;

    const effectiveManifest: BatchManifest = liveProcessingStages
      ? { ...manifest, processingStages: liveProcessingStages }
      : manifest;
    const wf = computeBatchWorkflowState({ batchManifest: effectiveManifest, wprSession });

    if (wf.extraction.isComplete && wf.extraction.canEnterStep3) {
      autoAdvancedBatchIdRef.current = batchId;
      onAutoAdvanceToStep3();
    }
  }, [autoAdvanceToStep3OnReady, onAutoAdvanceToStep3, manifest, batchId, liveProcessingStages, wprSession]);

  if (loading && !manifest) {
    return (
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-8 text-center text-slate-400">
        <span className="inline-block animate-spin text-2xl mb-2">⏳</span>
        <p className="text-sm">Loading batch extraction workspace...</p>
      </div>
    );
  }

  if (!manifest) {
    return (
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-8 text-center">
        <p className="text-sm text-rose-400">Batch manifest not found: {batchId}</p>
        <button
          type="button"
          onClick={onBackToSelector}
          className="mt-4 px-4 py-2 bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold rounded-lg"
        >
          ← Back to Leaflet Selection
        </button>
      </div>
    );
  }

  const { totals } = manifest;

  const progressPercent = totals.totalPages > 0
    ? Math.min(100, Math.round((totals.pagesProcessed / totals.totalPages) * 100))
    : totals.totalPdfs > 0
      ? Math.round((totals.completedPdfs / totals.totalPdfs) * 100)
      : 0;

  const workflowManifest: BatchManifest = liveProcessingStages
    ? { ...manifest, processingStages: liveProcessingStages }
    : manifest;
  const workflowState = computeBatchWorkflowState({ batchManifest: workflowManifest, wprSession });
  const canPreview = workflowState.extraction.canEnterStep3;
  const canResume = manifest.status === 'cancelled' || manifest.status === 'completed_with_errors' || manifest.status === 'failed';
  const isPreStart = manifest.status === 'created';
  const isHybridV3 = manifest.extractionPipelineMode === 'hybrid_v3';
  const costEstimate = estimateBatchApiCost({
    targetPageCount: totals.totalPages,
    extractionPipelineMode: manifest.extractionPipelineMode,
    modelId: manifest.model,
    tier: manifest.executionMode
  });
  const maxAuthorizedCapUsd = (
    manifest.approvedScope?.approvedMaxBudgetUsd ?? costEstimate.maxAuthorizedTotalCapUsd
  ).toFixed(4);

  const activeLeaflets = manifest.leaflets.filter((l) => l.transferStatus !== 'transferred');
  const selectableLeaflets = activeLeaflets.filter((l) => l.publicationStatus !== 'published');
  const isAllSelectableSelected =
    selectableLeaflets.length > 0 && selectableLeaflets.every((l) => selectedLeafletIds.includes(l.leafletId));
  const isAllActiveSelected =
    activeLeaflets.length > 0 && activeLeaflets.every((l) => selectedLeafletIds.includes(l.leafletId));
  const isProperSubsetSelected = selectedLeafletIds.length > 0 && !isAllActiveSelected;

  const toggleSelectAll = () => {
    if (isAllSelectableSelected) {
      setSelectedLeafletIds([]);
    } else {
      setSelectedLeafletIds(selectableLeaflets.map((l) => l.leafletId));
    }
  };

  const toggleSelectLeaflet = (leafletId: string) => {
    setSelectedLeafletIds((prev) =>
      prev.includes(leafletId) ? prev.filter((id) => id !== leafletId) : [...prev, leafletId]
    );
  };

  const handleSplitOrContinue = async () => {
    if (!manifest || selectedLeafletIds.length === 0) return;
    if (workflowState.extraction.isRunning || !canPreview) {
      setError(
        workflowState.extraction.blockingReasons.join(', ') ||
          'Extraction must complete cleanly without failed/skipped pages before advancing to Step 3.'
      );
      return;
    }
    if (isAllActiveSelected) {
      onOpenUnifiedPreview();
      return;
    }

    setIsSplitting(true);
    setError(null);
    try {
      const res = await window.wifranExtractor.batch.split({
        sourceBatchId: batchId,
        selectedLeafletIds
      });
      if (res.success && res.newBatchId) {
        if (onSwitchBatch) {
          onSwitchBatch(res.newBatchId);
        } else {
          await loadManifest();
        }
      } else {
        await loadManifest();
      }
    } catch (err: any) {
      setError(`Batch splitting error: ${err.message}`);
    } finally {
      setIsSplitting(false);
    }
  };

  const effectiveStages: BatchProcessingStages = liveProcessingStages ||
    manifest.processingStages || {
      extraction:
        manifest.status === 'completed' || manifest.status === 'completed_with_errors'
          ? 'completed'
          : manifest.status === 'failed'
            ? 'failed'
            : isRunning
              ? 'running'
              : 'pending',
      metadata: manifest.leaflets.every((l) => l.status === 'completed') ? 'completed' : 'pending',
      crops: manifest.leaflets.some((l) => l.offersCount > 0)
        ? 'completed'
        : isRunning
          ? 'running'
          : 'pending',
      matching: (manifest.matchingSummary?.status || 'pending') as ProcessingStageStatus
    };

  const formatDuration = (ms?: number): string | null => {
    if (ms == null || ms <= 0) return null;
    if (ms < 1000) return `${ms}ms`;
    const sec = ms / 1000;
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const min = Math.floor(sec / 60);
    const remSec = Math.floor(sec % 60);
    return `${min}m ${remSec}s`;
  };

  const renderStagePill = (label: string, st: ProcessingStageStatus, durationMs?: number) => {
    const style =
      st === 'completed'
        ? 'bg-emerald-950/70 text-emerald-300 border-emerald-800'
        : st === 'running'
          ? 'bg-indigo-950/80 text-indigo-300 border-indigo-700 animate-pulse'
          : st === 'failed'
            ? 'bg-rose-950/70 text-rose-300 border-rose-800'
            : st === 'skipped'
              ? 'bg-amber-950/50 text-amber-300 border-amber-800/70'
              : 'bg-slate-900 text-slate-400 border-slate-800';
    const durationLabel =
      st === 'running'
        ? activeExtractionSeconds > 0
          ? `${activeExtractionSeconds}s`
          : '...'
        : formatDuration(durationMs);
    return (
      <div className={`px-2.5 py-1.5 rounded-lg border text-[11px] flex items-center justify-between gap-2 ${style}`}>
        <span className="font-semibold">{label}</span>
        <div className="flex items-center gap-1.5">
          {durationLabel && <span className="font-mono text-[10px] text-slate-300">{durationLabel}</span>}
          <span className="uppercase font-mono text-[10px]">{st}</span>
        </div>
      </div>
    );
  };

  const getStatusBadge = (status: string) => {
    switch (status) {
      case 'completed':
        return <span className="px-2 py-0.5 bg-emerald-950 text-emerald-300 border border-emerald-800 rounded text-[11px] font-semibold">Completed</span>;
      case 'processing':
        return <span className="px-2 py-0.5 bg-indigo-950 text-indigo-300 border border-indigo-800 rounded text-[11px] font-semibold animate-pulse">Processing</span>;
      case 'queued':
        return <span className="px-2 py-0.5 bg-slate-800 text-slate-400 border border-slate-700 rounded text-[11px]">Queued</span>;
      case 'cancelled':
        return <span className="px-2 py-0.5 bg-amber-950 text-amber-300 border border-amber-800 rounded text-[11px] font-semibold">Cancelled</span>;
      case 'failed':
        return <span className="px-2 py-0.5 bg-rose-950 text-rose-300 border border-rose-800 rounded text-[11px] font-semibold">Failed</span>;
      default:
        return <span className="px-2 py-0.5 bg-slate-800 text-slate-400 rounded text-[11px]">{status}</span>;
    }
  };

  const getExtractionStatusBadge = (status?: string) => {
    switch (status) {
      case 'completed':
        return <span className="px-1.5 py-0.5 bg-emerald-950 text-emerald-300 border border-emerald-800 rounded text-[10px] font-semibold">Completed</span>;
      case 'in_progress':
        return <span className="px-1.5 py-0.5 bg-blue-950 text-blue-300 border border-blue-800 rounded text-[10px] font-semibold animate-pulse">Extracting</span>;
      case 'partially_extracted':
        return <span className="px-1.5 py-0.5 bg-amber-950 text-amber-300 border border-amber-800 rounded text-[10px] font-semibold">Partial</span>;
      case 'failed':
        return <span className="px-1.5 py-0.5 bg-rose-950 text-rose-300 border border-rose-800 rounded text-[10px] font-semibold">Failed</span>;
      default:
        return <span className="px-1.5 py-0.5 bg-slate-800 text-slate-400 border border-slate-700 rounded text-[10px]">Not Started</span>;
    }
  };

  const getReviewStatusBadge = (status?: string) => {
    switch (status) {
      case 'completed':
        return <span className="px-1.5 py-0.5 bg-emerald-950 text-emerald-300 border border-emerald-800 rounded text-[10px] font-semibold">Reviewed</span>;
      case 'ready':
        return <span className="px-1.5 py-0.5 bg-teal-950 text-teal-300 border border-teal-800 rounded text-[10px] font-semibold">Ready</span>;
      case 'in_review':
        return <span className="px-1.5 py-0.5 bg-blue-950 text-blue-300 border border-blue-800 rounded text-[10px] font-semibold">In Review</span>;
      case 'needs_review':
        return <span className="px-1.5 py-0.5 bg-amber-950 text-amber-300 border border-amber-800 rounded text-[10px] font-semibold">Needs Review</span>;
      default:
        return <span className="px-1.5 py-0.5 bg-slate-800 text-slate-400 border border-slate-700 rounded text-[10px]">Pending</span>;
    }
  };

  const getPublicationStatusBadge = (status?: string) => {
    switch (status) {
      case 'published':
        return <span className="px-1.5 py-0.5 bg-emerald-950 text-emerald-300 border border-emerald-800 rounded text-[10px] font-semibold">Published</span>;
      case 'partially_published':
        return <span className="px-1.5 py-0.5 bg-amber-950 text-amber-300 border border-amber-800 rounded text-[10px] font-semibold">Partial Pub</span>;
      case 'failed':
        return <span className="px-1.5 py-0.5 bg-rose-950 text-rose-300 border border-rose-800 rounded text-[10px] font-semibold">Pub Failed</span>;
      default:
        return <span className="px-1.5 py-0.5 bg-slate-800 text-slate-400 border border-slate-700 rounded text-[10px]">Unpublished</span>;
    }
  };

  const b1Sel = manifest?.b1ModelSelection;
  const rawModel = manifest?.model || '';
  const executionMode = manifest?.executionMode || 'flex';
  const effectiveModel = b1Sel?.model || rawModel || 'gemini-3.8-flash';
  const effectiveThinking = b1Sel?.thinkingLevel || (effectiveModel.includes('hydrogen') ? 'MEDIUM' : 'HIGH');
  const engineLabel = b1Sel
    ? `${b1Sel.label} (Vertex AI ${executionMode.toUpperCase()})`
    : effectiveModel.includes('flash')
      ? `Gemini 3.8 Flash ${effectiveThinking} (Vertex AI ${executionMode.toUpperCase()})`
      : `Gemini 4 Hydrogen ${effectiveThinking} (Vertex AI ${executionMode.toUpperCase()})`;
  const effectiveDpi = manifest.renderDpi || 200;
  const totalSelectedPages = totals.totalPages || 0;
  const completedPagesUnique = Math.min(totalSelectedPages || totals.pagesProcessed, totals.pagesProcessed || 0);
  const failedRetryPagesCount = workflowState.extraction.failedPagesCount || 0;
  const remainingPagesCount = Math.max(0, totalSelectedPages - completedPagesUnique - failedRetryPagesCount);
  const elapsedMinutes = activeExtractionSeconds > 0 ? activeExtractionSeconds / 60 : 0;
  const throughputPagesPerMin =
    completedPagesUnique >= 1 && elapsedMinutes > 0 ? completedPagesUnique / elapsedMinutes : null;
  const etaSeconds =
    isRunning && completedPagesUnique >= 3 && activeExtractionSeconds > 0 && remainingPagesCount > 0
      ? Math.round((activeExtractionSeconds / completedPagesUnique) * remainingPagesCount)
      : null;
  const formatSecondsCompact = (secs: number): string => {
    if (secs < 60) return `${secs}s`;
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${m}m ${s}s`;
  };
  const dimensions = manifest.transmittedImageDimensions ||
    (manifest.leaflets?.[0]?.renderedPageDimensions
      ? {
          width: manifest.leaflets[0].renderedPageDimensions.width,
          height: manifest.leaflets[0].renderedPageDimensions.height
        }
      : null);
  const dimensionsLabel = dimensions
    ? `${dimensions.width} × ${dimensions.height} px`
    : effectiveDpi === 400
      ? '~3305 × 4677 px (A4 @ 400 DPI)'
      : '~1654 × 2339 px (A4 @ 200 DPI)';

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl p-6 shadow-xl space-y-6">
      <BatchWorkflowStepper
        currentStep={2}
        disabledSteps={canPreview ? [] : [3, 4]}
        onStepClick={(step) => {
          if (step === 1) onBackToSelector();
          if (step >= 3 && canPreview) onOpenUnifiedPreview();
        }}
      />
      {/* Top Header */}
      <div className="flex items-center justify-between">
        <div>
          <div className="flex items-center gap-3">
            <h2 className="text-xl font-bold text-white flex items-center gap-2">
              <span>⚡</span> Step 2 — Batch Processing Queue
            </h2>
            <span className="font-mono text-xs px-2.5 py-0.5 bg-slate-800 border border-slate-700 text-indigo-300 rounded-full">
              {manifest.batchId}
            </span>
            {getStatusBadge(manifest.status)}
          </div>
          <p className="text-xs text-slate-400 mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span>Engine: <strong className="text-indigo-300 font-semibold">{engineLabel}</strong></span>
            <span>•</span>
            <span>Selected Pages: <strong className="text-slate-200 font-mono">{totalSelectedPages}</strong></span>
            <button
              type="button"
              onClick={() => setShowAdvancedDetails((v) => !v)}
              className="ml-1 px-2 py-0.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[10px] text-slate-300 rounded"
            >
              {showAdvancedDetails ? '▾ Hide Technical Details' : '▸ Advanced Details'}
            </button>
          </p>
          {showAdvancedDetails && (
            <p className="text-[11px] text-slate-400 mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono">
              <span>Resolution: <strong className="text-cyan-300">{effectiveDpi} DPI ({effectiveDpi === 400 ? 'High-Res' : 'Standard'})</strong></span>
              <span>•</span>
              <span>Dimensions: <strong className="text-amber-200">{dimensionsLabel}</strong></span>
              <span>•</span>
              <span>Pipeline: <strong className="text-slate-300">{manifest.extractionPipelineMode === 'hybrid_v3' ? 'Hybrid V3' : 'Legacy PageFirst'}</strong></span>
            </p>
          )}
        </div>

        <div className="flex items-center gap-3">
          {isRunning && (
            <button
              type="button"
              onClick={handleCancel}
              disabled={isCancelling}
              className="px-3 py-2 bg-rose-900/60 hover:bg-rose-800 text-rose-200 text-xs font-semibold rounded-lg border border-rose-700 transition-all flex items-center gap-1.5"
            >
              <span>⏹</span> {isCancelling ? 'Stopping...' : 'Cancel Batch'}
            </button>
          )}

          {canResume && !isHybridV3 && (
            <button
              type="button"
              onClick={handleResume}
              disabled={isResuming}
              className="px-3 py-2 bg-amber-700 hover:bg-amber-600 text-white text-xs font-semibold rounded-lg transition-all flex items-center gap-1.5"
            >
              <span>↻</span> {isResuming ? 'Resuming...' : 'Resume Unfinished'}
            </button>
          )}

          {canPreview && (
            <button
              type="button"
              onClick={onOpenUnifiedPreview}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold rounded-lg shadow-md transition-all flex items-center gap-2"
            >
              <span>📝</span> Step 3: Consolidated Review ({totals.totalOffers} Offers)
            </button>
          )}

          <button
            type="button"
            onClick={() => setIsTraceOpen(!isTraceOpen)}
            className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-cyan-300 text-xs font-semibold rounded-lg border border-slate-700 transition-all flex items-center gap-1.5 shadow-sm"
          >
            <span className="relative flex h-2 w-2">
              {isRunning && (
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-cyan-400 opacity-75" />
              )}
              <span className={`relative inline-flex rounded-full h-2 w-2 ${isRunning ? 'bg-cyan-500' : 'bg-slate-500'}`} />
            </span>
            <span>Live Activity Trace</span>
          </button>

          <button
            type="button"
            onClick={onBackToSelector}
            className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium rounded-lg transition-all"
          >
            ← Back
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 bg-rose-950/60 border border-rose-800 rounded-lg text-rose-200 text-xs">
          {error}
        </div>
      )}

      {/* Compact status banner if viewing a created/unstarted manifest */}
      {isPreStart && (
        <div className="bg-slate-950/75 border border-indigo-800/70 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div>
            <div className="font-bold text-white flex items-center gap-2">
              <span>⚡</span>
              <span>
                Step 2 — Authorized Scope ({manifest.leaflets.length} Leaflet(s) • {totals.totalPages} Page(s) • Fixed max ${LEAFLET_AI_CAP_USD.toFixed(2)} / leaflet)
              </span>
            </div>
            <p className="text-slate-400 text-[11px] mt-0.5">
              Extraction starts directly from Batch Setup authorization; draft metadata is auto-discovered during extraction.
            </p>
          </div>
          <button
            type="button"
            disabled={isStarting}
            onClick={async () => {
              setIsStarting(true);
              setError(null);
              try {
                const updated = await window.wifranExtractor.batch.start({
                  batchId,
                  autoRunCatalogMatching: manifest.approvedScope?.autoRunCatalogMatching ?? false,
                  targetDatabaseContext: manifest.approvedScope?.targetDatabaseContext ?? 'PRODUCTION_UI',
                  ...(isHybridV3
                    ? {
                        hybridV3ExplicitAuthorization: true,
                        hybridV3FeatureEnabled: true,
                        hybridV3ExplicitLiveAuthorization: true,
                        approvedMaxBudgetUsd: manifest.approvedScope?.approvedMaxBudgetUsd ?? Number(maxAuthorizedCapUsd)
                      }
                    : {
                        approvedMaxBudgetUsd: manifest.approvedScope?.approvedMaxBudgetUsd ?? Number(maxAuthorizedCapUsd)
                      })
                });
                setManifest(updated);
              } catch (err: any) {
                setError(err.message);
              } finally {
                setIsStarting(false);
              }
            }}
            className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white font-bold rounded-lg shadow transition-all"
          >
            {isStarting ? 'Starting Processing...' : '▶ Start Processing'}
          </button>
        </div>
      )}

      {/* Failed / skipped page warning & recovery status */}
      {!workflowState.extraction.isRunning && workflowState.extraction.hasFailedOrSkippedPages && (
        <div
          data-testid="step2-incomplete-extraction-banner"
          className="p-3.5 rounded-xl bg-amber-950/50 border border-amber-700/80 text-xs text-amber-200 space-y-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-bold text-amber-100">
              ⚠ Incomplete Extraction — {workflowState.extraction.failedPagesCount} failed/skipped page(s) across{' '}
              {workflowState.extraction.incompleteLeafletsCount} leaflet(s)
            </div>
            <button
              type="button"
              data-testid="retry-failed-pages-button"
              onClick={() => handleRetryFailedPages()}
              disabled={isResuming || (isHybridV3 && (!authHybridFeature || !authHybridLive))}
              className="px-3 py-1.5 bg-amber-600 hover:bg-amber-500 disabled:opacity-40 text-white font-bold rounded-lg transition-colors"
            >
              {isResuming ? 'Retrying Failed Pages...' : '↻ Retry Failed Pages'}
            </button>
          </div>
          <div className="text-[11px] text-amber-200/90">
            {manifest.leaflets
              .filter((l) => (l.failedPageNumbers?.length ?? 0) > 0)
              .map((l) => `${l.fileName}: failed page(s) [${(l.failedPageNumbers || []).join(', ')}]`)
              .join(' • ') || 'Affected leaflet pages must be retried or resumed before starting WPR.'}
          </div>
          {isHybridV3 && !canResume && (
            <div className="pt-1 space-y-1 text-[11px]">
              <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={authHybridFeature}
                  onChange={(e) => setAuthHybridFeature(e.target.checked)}
                />
                <span>Authorize Hybrid V3 targeted failed-page recovery scope.</span>
              </label>
              <label className="flex items-center gap-2 text-amber-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={authHybridLive}
                  onChange={(e) => setAuthHybridLive(e.target.checked)}
                />
                <span>Authorize paid live Gemini API calls for failed page(s) only.</span>
              </label>
            </div>
          )}
          {!canPreview && (
            <div className="text-[11px] text-rose-200 font-semibold">
              Step 3 (Review / WPR) is locked until extraction completes cleanly or failed pages are recovered.
            </div>
          )}
        </div>
      )}

      {/* Explicit Resume Authorization Gate for paused/cancelled/failed Hybrid V3 batches */}
      {canResume && isHybridV3 && (
        <div className="bg-amber-950/40 border border-amber-700/80 rounded-xl p-4 space-y-2.5 text-xs">
          <h3 className="text-sm font-bold text-amber-200">
            ↻ Authorize Resumption of Interrupted Hybrid V3 Batch
          </h3>
          <p className="text-amber-100/80 text-[11px]">
            Completed leaflet/page checkpoints are preserved. Check both authorizations below to resume only the remaining unfinished pages within approved scope.
          </p>
          <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
            <input
              type="checkbox"
              checked={authHybridFeature}
              onChange={(e) => setAuthHybridFeature(e.target.checked)}
            />
            <span>Re-authorize Hybrid V3 extraction feature &amp; remaining page scope.</span>
          </label>
          <label className="flex items-center gap-2 text-amber-200 cursor-pointer">
            <input
              type="checkbox"
              checked={authHybridLive}
              onChange={(e) => setAuthHybridLive(e.target.checked)}
            />
            <span>Explicitly authorize paid live Gemini API calls for remaining unfinished pages.</span>
          </label>
          <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={authResumeExpandedScope}
              onChange={(e) => setAuthResumeExpandedScope(e.target.checked)}
            />
            <span>Re-authorize expanded page scope (only check if target pages increased since initial start).</span>
          </label>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={handleResume}
              disabled={isResuming || !authHybridFeature || !authHybridLive}
              className="px-4 py-2 bg-amber-600 hover:bg-amber-500 disabled:opacity-40 text-white font-bold rounded-lg"
            >
              {isResuming ? 'Resuming...' : '↻ Resume Authorized Hybrid V3'}
            </button>
          </div>
        </div>
      )}

      {/* Progress Bar & Status message */}
      <div className="space-y-2 bg-slate-950/50 p-4 border border-slate-800 rounded-lg">
        <div className="flex items-center justify-between text-xs">
          <span className="font-medium text-slate-300">
            {isRunning ? (
              <span className="flex items-center gap-2">
                <span className="inline-block animate-spin text-indigo-400">⏳</span>
                <span>{latestProgressMessage || 'Extracting leaflet queue...'}</span>
              </span>
            ) : (
              <span>Extraction {manifest.status.replace(/_/g, ' ')}</span>
            )}
          </span>
          <span className="font-mono font-bold text-indigo-400">{progressPercent}%</span>
        </div>

        <div className="w-full bg-slate-800 rounded-full h-2.5 overflow-hidden">
          <div
            className={`h-2.5 rounded-full transition-all duration-300 ${
              manifest.status === 'completed'
                ? 'bg-emerald-500'
                : manifest.status === 'cancelled'
                  ? 'bg-amber-500'
                  : manifest.status === 'failed'
                    ? 'bg-rose-500'
                    : 'bg-indigo-500'
            }`}
            style={{ width: `${progressPercent}%` }}
          />
        </div>

        {/* Sub-stage pipeline indicators (Extraction -> Metadata Discovery -> Offer Crops) */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2 pt-2">
          {renderStagePill('1. Extraction', effectiveStages.extraction, manifest.stageDurationsMs?.b1Extraction)}
          {renderStagePill('2. Metadata Discovery', effectiveStages.metadata, manifest.stageDurationsMs?.metadata)}
          {renderStagePill('3. Offer Crops', effectiveStages.crops, manifest.stageDurationsMs?.crops)}
        </div>

        {manifest.matchingSummary?.status === 'failed' && manifest.matchingSummary?.error && (
          <div className="mt-2 p-2.5 bg-amber-950/50 border border-amber-800/80 rounded-lg text-[11px] text-amber-200 flex items-center justify-between gap-3">
            <span>
              Catalog matching paused/failed ({manifest.matchingSummary.error}) — completed extractions and crops are preserved for Consolidated Review.
            </span>
            {canPreview && (
              <button
                type="button"
                onClick={onOpenUnifiedPreview}
                className="shrink-0 px-2.5 py-1 bg-indigo-600 hover:bg-indigo-500 text-white rounded text-[10px] font-semibold"
              >
                Open Consolidated Review
              </button>
            )}
          </div>
        )}
      </div>

      {/* Simplified Extraction Progress Summary (FO-05) */}
      <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
        <div className="bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
          <span className="text-[11px] text-slate-400">Selected Pages</span>
          <p className="text-base font-bold text-white mt-0.5 font-mono">{totalSelectedPages}</p>
          <p className="text-[10px] text-slate-500 mt-0.5">{totals.totalPdfs} leaflet(s)</p>
        </div>
        <div className="bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
          <span className="text-[11px] text-emerald-400">Completed Pages</span>
          <p className="text-base font-bold text-emerald-400 mt-0.5 font-mono">{completedPagesUnique}</p>
          <p className="text-[10px] text-slate-500 mt-0.5">{totals.totalOffers} offer(s)</p>
        </div>
        <div className="bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
          <span className="text-[11px] text-indigo-400">{isRunning ? 'Active / Remaining' : 'Remaining'}</span>
          <p className="text-base font-bold text-indigo-300 mt-0.5 font-mono">{remainingPagesCount}</p>
        </div>
        <div className="bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
          <span className="text-[11px] text-rose-400">Failed / Retry</span>
          <p className="text-base font-bold text-rose-400 mt-0.5 font-mono">{failedRetryPagesCount}</p>
        </div>
        <div className="bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
          <span className="text-[11px] text-slate-400">Elapsed / ETA</span>
          <p className="text-sm font-bold text-slate-200 mt-0.5 font-mono">
            {isRunning ? formatSecondsCompact(activeExtractionSeconds) : formatDuration(manifest.stageDurationsMs?.total) || '—'}
            {etaSeconds !== null ? ` · ETA ${formatSecondsCompact(etaSeconds)}` : ''}
          </p>
          <p className="text-[10px] text-slate-500 mt-0.5 font-mono">
            {throughputPagesPerMin !== null ? `${throughputPagesPerMin.toFixed(1)} pg/min` : isRunning ? 'Sampling...' : 'Ready'}
          </p>
        </div>
        <div className="bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
          <span className="text-[11px] text-slate-400">Measured API Cost</span>
          <p className="text-base font-bold text-cyan-400 mt-0.5 font-mono">${totals.totalCostUsd.toFixed(4)}</p>
          <p className="text-[10px] text-slate-400 mt-0.5 font-mono">
            {typeof manifest.costSummary?.totalApiCalls === 'number' ? `${manifest.costSummary.totalApiCalls} call(s) · ` : ''}
            Max ${(manifest.costSummary?.leafletCapUsd ?? LEAFLET_AI_CAP_USD).toFixed(2)} / leaflet
          </p>
        </div>
      </div>

      {/* Collapsible Advanced Cost & Recovery Details */}
      {!isPreStart && manifest.costSummary && showAdvancedDetails && (
        <div className="space-y-3">
          <ExtractionCostSummaryCard
            costSummary={manifest.costSummary}
            batchStatus={manifest.status}
            manifest={manifest}
          />
          {!isRunning && (
            <div className="bg-slate-950/70 border border-slate-800 rounded-lg p-3 text-xs space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-slate-300">
                  <strong>Per-Leaflet AI Limit:</strong>{' '}
                  <span className="font-mono text-emerald-300">Fixed maximum ${(manifest.costSummary?.leafletCapUsd ?? LEAFLET_AI_CAP_USD).toFixed(2)} / leaflet</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {(manifest.parentBatchId || (manifest.splitHistory && manifest.splitHistory.length > 0)) && (
                    <button
                      type="button"
                      disabled={isReconcilingSplit || !window.wifranExtractor?.batch?.reconcileSplitPair}
                      onClick={async () => {
                        setIsReconcilingSplit(true);
                        setError(null);
                        try {
                          const targetParent = manifest.parentBatchId || batchId;
                          const targetChild = manifest.parentBatchId
                            ? batchId
                            : manifest.splitHistory?.[manifest.splitHistory.length - 1]?.splitBatchId;
                          if (!targetChild) return;
                          const recRes = await window.wifranExtractor.batch.reconcileSplitPair({
                            parentBatchId: targetParent,
                            childBatchId: targetChild
                          });
                          setManifest(manifest.parentBatchId ? recRes.childManifest : recRes.parentManifest);
                          setDeterministicRecoveryReport(
                            `Split pair reconciled ($0 paid API): deduped ${recRes.ledgerReconciliation.dedupedArchiveMirrorsCount} archive mirror(s), parent $${recRes.parentManifest.totals.totalCostUsd.toFixed(4)} / child $${recRes.childManifest.totals.totalCostUsd.toFixed(4)}.`
                          );
                        } catch (err: any) {
                          setError(err.message);
                        } finally {
                          setIsReconcilingSplit(false);
                        }
                      }}
                      className="px-2.5 py-1 bg-cyan-900/60 hover:bg-cyan-800/70 border border-cyan-700 text-cyan-200 rounded text-[11px] font-semibold disabled:opacity-40"
                    >
                      {isReconcilingSplit ? 'Reconciling...' : 'Reconcile Split Ledger ($0)'}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={isRecoveringDeterministic || !window.wifranExtractor?.batch?.runDeterministicBatchRecovery}
                    onClick={async () => {
                      setIsRecoveringDeterministic(true);
                      setError(null);
                      try {
                        const res = await window.wifranExtractor.batch.runDeterministicBatchRecovery({ batchId });
                        setManifest(res.manifest);
                        setDeterministicRecoveryReport(
                          `Deterministic Recovery ($0 paid API): ${res.triageSummary.readyCount} Ready, ${res.triageSummary.needsReviewCount} Needs Review, ${res.triageSummary.blockedCount} Blocked, ${res.triageSummary.deferredCount} Deferred (cleared ${res.clearedStaleBlockingErrorsCount} stale blockers). Est. paid AI matching: $${res.matchingRequirement.estimatedCostMaxUsd.toFixed(4)} (${res.matchingRequirement.unresolvedOffersRequiringAiCount} offers).`
                        );
                      } catch (err: any) {
                        setError(err.message);
                      } finally {
                        setIsRecoveringDeterministic(false);
                      }
                    }}
                    className="px-2.5 py-1 bg-emerald-900/60 hover:bg-emerald-800/70 border border-emerald-700 text-emerald-200 rounded text-[11px] font-semibold disabled:opacity-40"
                  >
                    {isRecoveringDeterministic ? 'Recovering...' : 'Deterministic Recovery ($0)'}
                  </button>
                </div>
              </div>
              {deterministicRecoveryReport && (
                <div className="p-2 rounded bg-emerald-950/50 border border-emerald-800/60 text-emerald-200 text-[11px]">
                  {deterministicRecoveryReport}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Per-Leaflet Selection and Queue Table */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-300 flex items-center gap-2">
            <span>Leaflet Extraction &amp; Publication Status</span>
            <span className="text-xs text-slate-500 font-normal">
              ({activeLeaflets.length} active of {manifest.leaflets.length} total)
            </span>
          </h3>

          {/* Action bar for split / continue */}
          <div className="flex items-center gap-3">
            <span className="text-xs text-slate-400">
              Selected: <strong className="text-indigo-300 font-mono">{selectedLeafletIds.length}</strong> / {activeLeaflets.length}
            </span>
            <button
              type="button"
              disabled={selectedLeafletIds.length === 0 || isSplitting || workflowState.extraction.isRunning || !canPreview}
              title={!canPreview ? workflowState.extraction.blockingReasons.join(', ') : undefined}
              onClick={handleSplitOrContinue}
              className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-semibold rounded-lg shadow transition-all flex items-center gap-1.5"
            >
              {isSplitting ? (
                <>⏳ Splitting batch...</>
              ) : isProperSubsetSelected ? (
                <>⚡ Transfer &amp; Split ({selectedLeafletIds.length}) to New Batch</>
              ) : (
                <>Continue with Selected ({selectedLeafletIds.length}) Leaflets →</>
              )}
            </button>
          </div>
        </div>

        <div className="overflow-x-auto border border-slate-800 rounded-lg">
          <table className="w-full text-left text-xs text-slate-300">
            <thead className="bg-slate-950 text-slate-400 border-b border-slate-800 whitespace-nowrap">
              <tr>
                <th className="py-2.5 px-3 w-8">
                  <input
                    type="checkbox"
                    checked={isAllSelectableSelected}
                    onChange={toggleSelectAll}
                    disabled={selectableLeaflets.length === 0}
                    className="rounded bg-slate-900 border-slate-700 text-indigo-600 focus:ring-0 cursor-pointer disabled:cursor-not-allowed"
                    title="Select all active unpublished leaflets"
                  />
                </th>
                <th className="py-2.5 px-3 font-semibold">Retailer / Supermarket</th>
                <th className="py-2.5 px-3 font-semibold">PDF File &amp; ID</th>
                <th className="py-2.5 px-3 font-semibold">Pages (Done / Rem / Tot)</th>
                <th className="py-2.5 px-3 font-semibold">Offers</th>
                <th className="py-2.5 px-3 font-semibold">Extraction</th>
                <th className="py-2.5 px-3 font-semibold">Review</th>
                <th className="py-2.5 px-3 font-semibold">Publication</th>
                <th className="py-2.5 px-3 font-semibold">Offer Breakdown</th>
                <th className="py-2.5 px-3 font-semibold text-right">Cost (USD)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 bg-slate-900/60">
              {manifest.leaflets.map((leaflet) => {
                const meta = leaflet.metadata;
                const isTransferred = leaflet.transferStatus === 'transferred';
                const isPublished = leaflet.publicationStatus === 'published';
                const targetPages = leaflet.pagesToProcess?.length || leaflet.pageCount;
                const remainingPages = Math.max(0, targetPages - leaflet.pagesProcessed);

                return (
                  <tr
                    key={leaflet.leafletId}
                    className={`hover:bg-slate-800/30 transition-colors ${
                      isTransferred ? 'opacity-50 bg-slate-950/40' : ''
                    }`}
                  >
                    <td className="py-2.5 px-3">
                      {isTransferred ? (
                        <span title={`Transferred to ${leaflet.transferredToBatchId}`} className="text-slate-500">
                          ↗️
                        </span>
                      ) : isPublished ? (
                        <span title="Leaflet is fully published (locked)" className="text-emerald-400 text-xs">
                          🔒
                        </span>
                      ) : (
                        <input
                          type="checkbox"
                          checked={selectedLeafletIds.includes(leaflet.leafletId)}
                          onChange={() => toggleSelectLeaflet(leaflet.leafletId)}
                          className="rounded bg-slate-900 border-slate-700 text-indigo-600 focus:ring-0 cursor-pointer"
                        />
                      )}
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {meta.supermarketName ? (
                          <span className="px-1.5 py-0.5 bg-blue-950/80 border border-blue-800/60 text-blue-300 text-[10px] rounded font-semibold">
                            {meta.supermarketName}
                          </span>
                        ) : (
                          <span className="text-[10px] text-amber-300">Unset retailer</span>
                        )}
                        {meta.locationLabel || meta.locationScope ? (
                          <span className="px-1.5 py-0.5 bg-slate-800 border border-slate-700 text-slate-300 text-[10px] rounded">
                            {meta.scopeSource === 'default_national'
                              ? 'National (assumed)'
                              : meta.locationLabel || meta.locationScope}
                          </span>
                        ) : (
                          <span className="text-[10px] text-amber-300">Unset scope</span>
                        )}
                      </div>
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="font-medium text-white truncate max-w-xs" title={leaflet.fileName}>
                        {leaflet.fileName}
                      </div>
                      <div className="font-mono text-[10px] text-slate-400 mt-0.5">
                        {leaflet.leafletId}
                      </div>
                      {isTransferred && (
                        <div className="text-[10px] text-cyan-300 mt-0.5">
                          Transferred to: {leaflet.transferredToBatchId}
                        </div>
                      )}
                      {leaflet.error && (
                        <p className="text-[10px] text-rose-400 mt-0.5 truncate max-w-sm" title={leaflet.error}>
                          ⚠️ {leaflet.error}
                        </p>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-slate-300 whitespace-nowrap">
                      <div>
                        {leaflet.pagesProcessed} done · {remainingPages} rem / {leaflet.pageCount} tot
                      </div>
                      {leaflet.pagesToProcess && leaflet.pagesToProcess.length > 0 && (
                        <div className="text-[10px] text-indigo-300 mt-0.5">
                          Selected: [{leaflet.pagesToProcess.join(', ')}]
                        </div>
                      )}
                      {leaflet.failedPageNumbers && leaflet.failedPageNumbers.length > 0 && (
                        <div className="text-[10px] text-rose-400 mt-0.5 font-semibold">
                          Failed (retryable): [{leaflet.failedPageNumbers.join(', ')}]
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-bold text-amber-300 font-mono">
                      {leaflet.offersCount}
                    </td>
                    <td className="py-2.5 px-3">
                      {getExtractionStatusBadge(
                        leaflet.extractionStatus ||
                          (leaflet.status === 'completed'
                            ? 'completed'
                            : leaflet.status === 'processing'
                              ? 'in_progress'
                              : leaflet.pagesProcessed > 0
                                ? 'partially_extracted'
                                : leaflet.status === 'failed'
                                  ? 'failed'
                                  : 'not_started')
                      )}
                    </td>
                    <td className="py-2.5 px-3">
                      {getReviewStatusBadge(leaflet.reviewStatus || 'pending')}
                    </td>
                    <td className="py-2.5 px-3">
                      {getPublicationStatusBadge(leaflet.publicationStatus || 'not_published')}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-[11px] whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
                        <span title="Published" className="text-emerald-400">
                          P:{leaflet.publishedOffersCount ?? 0}
                        </span>
                        <span title="Ready" className="text-teal-400">
                          R:{leaflet.readyOffersCount ?? 0}
                        </span>
                        <span title="Deferred" className="text-amber-400">
                          D:{leaflet.deferredOffersCount ?? 0}
                        </span>
                        <span title="Blocked" className="text-rose-400">
                          B:{leaflet.blockedOffersCount ?? 0}
                        </span>
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono text-cyan-300">
                      ${leaflet.estimatedCostUsd.toFixed(4)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <LiveActivityTraceDrawer
        isOpen={isTraceOpen}
        onClose={() => setIsTraceOpen(false)}
        batchId={batchId}
        isRunning={isRunning}
      />
    </div>
  );
}
